# Architecture

Design notes for vaakya: a terminal coding agent where the user brings their own API key, picks any provider/model, and gets a real tool-calling loop.

This document is a **map, not an implementation**. Every section names the file that owns the responsibility. Code sketches are illustrative — the real code is written by hand, phase by phase.

## Goals

- **Bring your own key.** No hardcoded credentials, no proxy service required. Keys come from the environment, never from committed config.
- **Any provider, any model.** Anthropic, OpenAI, OpenRouter, Groq, local llama.cpp/Ollama — selected at runtime.
- **Honest agent loop.** Streaming text, real tool calls, iteration limits, errors surfaced as data instead of crashes.
- **Safe by default.** Project-root path jail, explicit approval for writes and shell, cancellable at any point.
- **Resumable.** Sessions persist to disk and can be replayed, inspected, and continued.
- **Extras, not parity.** Differentiators listed at the bottom; they should be things a general-purpose agent CLI does not do well.

## Non-goals (for now)

- Hosted/SaaS backend, accounts, billing.
- A plugin marketplace.
- Multi-agent orchestration.
- A GUI. Ink or ANSI in the terminal only.

## The one rule that keeps this maintainable

**Provider SDK types never cross the adapter boundary.** The loop, tools, context, and UI only ever see the normalized types in this document. If an `Anthropic.Message` or `OpenAI.ChatCompletionChunk` shows up outside `src/agent/providers/`, the abstraction has leaked and every new provider becomes a refactor.

Same for output: **the loop never writes to stdout.** It emits events; `src/ui/` decides how they look. That is what makes a non-interactive/JSON mode possible later.

## Repo map

| File | Owns | Must not own |
|---|---|---|
| `src/index.ts` | shebang, CLI parsing (commander), wiring, top-level error handling | agent logic, formatting |
| `src/agent/provider.ts` | normalized types, `Provider` interface, provider/config resolution | SDK calls, retries per provider |
| `src/agent/providers/*` | one adapter per wire protocol | looping, permissions |
| `src/agent/loop.ts` | turn orchestration, tool dispatch, iteration cap, cancellation | HTTP, rendering |
| `src/agent/context.ts` | message history, token/cost accounting, truncation, summarization | provider specifics |
| `src/tools/registry.ts` | name → tool map, schema export, validation, dispatch errors | rendering diffs |
| `src/tools/*.ts` | one tool each: `read_file`, `list_dir`, `glob`, `grep`, `write_file`, `edit_file`, `bash` | approvals |
| `src/permissions/permissions.ts` | approval prompts, path jail, read-only vs mutating policy | tool implementation |
| `src/session/store.ts` | session serialization, resume, list/replay | UI |
| `src/ui/` | rendering events: streaming text, tool status, diffs, prompts | business logic |

`src/tools/registry.ts` and `src/agent/loop.ts` are the load-bearing files. `src/ui/` is cosmetic by comparison — build it last.

## Normalized model (the contract)

```ts
export type Role = "user" | "assistant";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface Message {
  role: Role;
  content: ContentBlock[];
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "error";

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "usage"; inputTokens: number; outputTokens: number; cachedInputTokens?: number }
  | { type: "done"; stopReason: StopReason };

export interface Provider {
  readonly id: string;          // "anthropic" | "openai" | "openai-compatible" | ...
  readonly models: readonly string[];
  stream(req: {
    model: string;
    system: string;
    messages: Message[];
    tools: ToolSpec[];
    maxTokens: number;
    signal: AbortSignal;
  }): AsyncIterable<ProviderEvent>;
}
```

Properties this buys you:

- One `for await` loop in `loop.ts`, regardless of provider.
- `signal` is threaded from Ctrl+C through every layer — no orphaned requests.
- Usage is reported as an event, so cost tracking lives in `context.ts` and never in adapters.
- `stopReason` is normalized, so "keep looping" is `stopReason === "tool_use"` and nothing else.

## Provider strategy

| Option | What it is | Verdict |
|---|---|---|
| **A. Adapters per wire protocol** | `anthropic.ts` (Messages API), `openai.ts` (Chat Completions), `gemini.ts`, … | **Recommended.** Each protocol is a genuine dialect; adapters stay ~200 lines and tool fidelity is exact. |
| B. One protocol + shims | Speak OpenAI-compatible everywhere, point `baseURL` at each vendor | Fast start, but vendors that are not wire-compatible lose tools/streaming fidelity. Useful as *one* adapter, not as the architecture. |
| C. Third-party abstraction (AI SDK, etc.) | Delegate normalization to a library | Hides streaming and tool-call semantics exactly where you are trying to learn. Reconsider only after Phase 3 is working. |

Practical shape: `src/agent/providers/anthropic.ts`, `openai.ts`, and `openai-compatible.ts` (the last one parameterized by `baseURL`, covering OpenRouter/Groq/Ollama/llama.cpp). `provider.ts` resolves `{ provider, model, apiKey, baseURL }` from CLI flags → env → config file, in that order.

Configuration precedence (write this down before you code it):

```
--provider / --model / --base-url   (CLI)
VAK_PROVIDER / VAK_MODEL / VAK_BASE_URL, ANTHROPIC_API_KEY, OPENAI_API_KEY   (env)
~/.config/vaakya/config.json   (non-secret only)
```

**Never** read a key from the config file, and never echo a key — redact anything matching `sk-`/`oc_sk_` in logs and error messages.

## The loop

```
user input
  → context.append(user message)
  → provider.stream(...)
      ├─ text_delta  → ui.renderText   (streamed, not buffered)
      ├─ tool_use    → collect
      └─ usage       → context.recordUsage
  → stopReason === "end_turn"  → return
  → stopReason === "tool_use"  → for each tool_use:
        permissions.check(tool, input)   (may deny → tool_result is_error)
        registry.dispatch(name, input)   (throws never; returns isError result)
        context.append(tool_result)
     → increment iteration, loop
```

Rules that prevent the classic bugs:

- **Iteration cap** (e.g. 25) with a clear error, or a model that loops on a failing tool runs forever.
- **Every tool error becomes a `tool_result` with `isError: true`.** The model is allowed to recover; the process is not allowed to crash.
- **Unknown tool name or schema validation failure** is also an `is_error` result — never a throw into the loop.
- **`max_tokens` is not `end_turn`.** Surface it; a truncated tool call must not be executed.
- **Cancellation** aborts the stream, cancels in-flight tools, and still writes the session to disk.

## Tools

```ts
export interface Tool<I> {
  name: string;
  description: string;
  schema: z.ZodType<I>;      // single source of truth
  mutating: boolean;         // drives permission policy
  run(input: I, ctx: ToolContext): Promise<string | ToolResult>;
}
```

- Schemas live in zod and are converted to JSON Schema once (per provider, since Anthropic/OpenAI differ slightly on `$schema` and `additionalProperties`).
- `ToolContext` carries `{ cwd, root, signal, sessionId, approve }` — no tool reaches for globals.
- Output discipline: truncate at a fixed budget with an explicit `[truncated N bytes]` marker. Unbounded `bash` output is how context windows die.
- `edit_file` must fail loudly on 0 matches **and** on multiple matches (your Phase 3 note already says this — keep it strict).
- `bash` gets a timeout, a size cap, and a kill on abort.

## UI

The UI is a subscriber, not a participant:

```ts
export interface UiSink {
  text(delta: string): void;
  toolStart(name: string, input: unknown): void;
  toolEnd(name: string, ok: boolean, summary: string): void;
  prompt(question: string): Promise<boolean>;
  diff(before: string, after: string): void;
}
```

Ladder: plain `readline` + `console.log` → ANSI (spinners, colors, redraw) → optional Ink. Do not start with Ink; it will fight you while the loop is still changing shape.

## Security model

Three trust boundaries, all in `src/permissions/permissions.ts`:

1. **Filesystem.** Canonicalize with `realpath`, then require the target to stay inside the canonical root — for reads, writes, and every search hit. Symlinks and `..` are the attack; string prefix checks are not enough. Files that look like credentials (`.env`, keys, `id_*`) are denied by default and require `--allow-secrets`.
2. **Shell.** `bash` is arbitrary execution by design — so it is always approval-gated, time-boxed, and captured. Never auto-approve in non-interactive mode by default.
3. **Model output.** Tool results are untrusted input; a file can contain "ignore previous instructions". Never let a tool result flip a permission decision, and show the exact command/diff before approval.

Keys: env or OS keychain only. Redact on the way out. If you add a config file, it stores provider names and model ids — never `apiKey`.

## Differentiation candidates

Ideas worth validating before building; each is a real gap a general agent CLI leaves open. Check current OpenCode capabilities first — several may have shipped.

- **Deterministic replay.** Every session is an append-only event log, so `vaakya replay <id>` re-renders a run exactly, including tool outputs.
- **Policy as code.** A `.vaakya/permissions.json` with allow/deny globs per tool, so teams can commit the policy and CI can run unattended.
- **Offline-first.** First-class `openai-compatible` provider pointed at Ollama/llama.cpp; no network required.
- **Cost ledger.** Per-turn, per-session, and per-tool token/cost accounting with a budget that aborts the run.
- **Test-fix loop as a primitive.** `vaakya fix -- bun test` — a first-class loop, not a prompt the user retypes.
- **Auditable diffs.** Every mutation stored as a patch in the session, so undo is data, not git archaeology.

Pick one. Shipping one distinctive thing beats four half-features.

## Open questions (write answers in DECISIONS.md)

1. Is `Message[]` the source of truth, or does `context.ts` own a richer transcript (turns, tool timings, costs) that is *rendered* into `Message[]` per request?
2. Where does retry/backoff live — adapter (per HTTP status) or loop (per turn)? Doing both duplicates logic.
3. Do tool calls stream incrementally (partial JSON) or only after the block completes? Streaming partial tool input is a real UX win and a real bug source.
4. Session format: one JSON file per session, or append-only JSONL? JSONL makes replay and crash recovery trivial.
5. When history is summarized, is the summary shown to the user or silent? Silent summarization is where agents quietly lose the thread.

## Phase mapping

`PLAN.md` Phase 0 is the provider seam; Phases 1–7 are unchanged. Do not start the UI phase until `loop.ts` can complete a multi-turn tool-using run headlessly.
