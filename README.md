# vaakya

A coding agent for your terminal.

Bring your own API key. Chat with any Anthropic or OpenAI-compatible model, then
watch it grow tools, permissions, and a session store.

**Status:** Phase 2 — the model can call tools, and `read_file` is live. Write
tools and permissions are next.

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

In interactive mode: `/clear` resets the conversation, `/exit` quits, and Ctrl+C
cancels the reply that is streaming.

The agent can read files. Ask `what does src/index.ts do?` and it will call
`read_file`, then answer from the actual source. Tool activity is printed as
`● read_file src/index.ts`; failed calls are shown in red and handed back to the
model as recoverable errors rather than aborting the turn.

| Flag | Meaning |
| --- | --- |
| `-p, --provider <name>` | `anthropic`, `openai`, or `openai-compatible` |
| `-m, --model <id>` | model id (default depends on provider) |
| `--base-url <url>` | override the API base URL |
| `--system <prompt>` | replace the default system prompt |
| `--max-tokens <n>` | cap the reply length |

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
- `src/tools/` — tool contract (`types.ts`), registry (`registry.ts`), and one
  file per tool (`read_file.ts`). Zod schemas are the source of truth for both
  validation and the JSON Schema sent to providers.
- `src/index.ts` — CLI parsing and rendering. The agent loop never writes to stdout.

## Evals

_TODO_
