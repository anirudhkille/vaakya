# vaakya

A coding agent for your terminal.

Bring your own API key. Chat with any Anthropic or OpenAI-compatible model, then
watch it grow tools, permissions, and a session store.

**Status:** Phase 5 — context. The agent can read, search, write, edit, and run
shell commands with approval, and it manages its own conversation: project
instructions from `AGENT.md`, token and cost accounting, output clipping,
automatic summarization when the window fills, and prompt caching where the
provider supports it.

## Install

```bash
npm install -g vaakya
```

Or run from source:

```bash
bun install
bun run dev
```

## Usage

```bash
# Pick a provider with the matching key
export ANTHROPIC_API_KEY=sk-ant-...
vaakya

# OpenAI-compatible gateway (OpenRouter, Ollama, OpenCode Go, ...)
export VAK_API_KEY=...
export VAK_BASE_URL=https://opencode.ai/inference/go/v1
export VAK_MODEL=deepseek-v4.1-flash
vaakya "explain what this repo does"
```

In interactive mode: `/clear` resets the conversation, `/cost` prints cumulative
tokens and spend, `/exit` quits, and Ctrl+C cancels the reply that is streaming.
One-shot runs exit non-zero when the turn fails (bad key, cancellation, or the
iteration cap), so scripts and CI can react.

The agent can explore and change the repo. Ask `what does src/index.ts do?` and
it will call `read_file`; ask it to find something and it reaches for `glob` or
`grep`; ask for a fix and it uses `edit_file` or `write_file`, then runs
`bash` to check its work. Tool activity is printed as `● read_file src/index.ts`;
failed calls are shown in red and handed back to the model as recoverable errors
rather than aborting the turn.

| Tool | Purpose |
| --- | --- |
| `read_file` | numbered lines, with `offset`/`limit` paging |
| `list_dir` | one directory, folders first |
| `glob` | find paths by pattern (`src/**/*.ts`), skipping `node_modules`/`.git` |
| `grep` | regex search returning `path:line: text`, with an optional glob filter |
| `write_file` | create or overwrite a file, creating parent directories |
| `edit_file` | replace one exact snippet; fails on 0 or ambiguous matches |
| `bash` | shell command with timeout and head/tail output clipping |

Nothing changes without consent. `write_file`, `edit_file`, and `bash` pause and
show what they are about to do — a diff around the edit, or the command line —
then ask `allow? [y/N/a]`. Answer `a` to allow the rest of the session. Overwrites
also say how many lines they replace, so replacing a long file is visible. Read-only
tools never ask, and without a terminal mutations are refused rather than assumed
(unless you pass `--yes`).

File tools are confined to the project root, both lexically and after resolving
symlinks — including `grep`, so a link in the tree cannot be used to read
something outside it. Reads and searches also skip files that look like
credentials (`.env`, `*.pem`, `id_rsa`, `.npmrc`, ...); pass `--allow-secrets` if
you actually want them inspected. `edit_file` refuses to guess: a missing or
ambiguous snippet leaves the file untouched.

Drop an `AGENT.md` (or `.vaakya/AGENT.md`) in the project root to give the agent
standing instructions — build commands, conventions, things to avoid. It is
appended to the system prompt, and `--no-agent-md` turns it off.

Every reply ends with a dim usage footer (`1.2k in · 340 out`), and `/cost` totals
the session. After each turn the agent estimates how full the context window is:
past 80% of `--context-window` (default 200000) the oldest turns are folded into a
summary while the last two stay verbatim, so a long session keeps going instead of
failing. Tool output beyond 24k characters is clipped head-and-tail, and both
adapters send cache hints (Anthropic `cache_control`, OpenAI `prompt_cache_key`)
so repeated prefixes bill at the cached rate.

Reasoning models (DeepSeek's `reasoning_content`, Anthropic extended thinking)
stream their thinking separately. On a terminal that shows as a dim `thinking…`
line instead of a silent pause, the reasoning is never mixed into the reply, and
if a model exhausts its whole output budget before writing text the turn fails
with a clear message rather than an empty answer.

| Flag | Meaning |
| --- | --- |
| `-p, --provider <name>` | `anthropic`, `openai`, or `openai-compatible` |
| `-m, --model <id>` | model id (default depends on provider) |
| `--base-url <url>` | override the API base URL |
| `--system <prompt>` | replace the default system prompt |
| `--max-tokens <n>` | cap the reply length |
| `--context-window <n>` | context size in tokens (default 200000) |
| `--no-agent-md` | ignore `AGENT.md` project instructions |
| `--allow-secrets` | let `read_file` and `grep` inspect `.env` and key files |
| `-y, --yes` | allow edits and commands without asking |
| `--plan` | read-only: inspect the repo and propose a plan |

Configuration precedence is CLI flag → environment → default. Keys are read from
the environment only (see `.env.example`); they are never written to a config file.

## How it works

- `src/agent/provider.ts` — normalized message/event contract plus provider
  selection. SDK types never cross this seam.
- `src/agent/providers/` — one adapter per wire protocol: Anthropic Messages and
  OpenAI Chat Completions (any `baseURL`).
- `src/agent/loop.ts` — runs a turn: stream the reply, execute any tool calls,
  feed the results back, repeat until the model stops (25 calls max).
- `src/agent/context.ts` — conversation history and token accounting.
- `src/agent/instructions.ts` — finds and renders `AGENT.md`.
- `src/agent/usage.ts` — token estimates, a price table, and formatting for the
  usage footer.
- `src/agent/compaction.ts` — summarizes old turns once the window is nearly full.
- `src/agent/truncate.ts` — head-and-tail clipping for oversized tool output.
- `src/tools/` — tool contract (`types.ts`), registry (`registry.ts`), shared
  path containment (`paths.ts`), diff previews (`diff.ts`), and one file per
  tool. Zod schemas are the source of truth for both validation and the JSON
  Schema sent to providers.
- `src/permissions/` — the approval contract. Mutating tools fail closed when a
  session has no approver.
- `src/ui/` — line input shared by the REPL and approval prompts; the agent loop
  never writes to stdout.
- `src/index.ts` — CLI parsing, provider setup, and rendering.

## Evals

_TODO_
