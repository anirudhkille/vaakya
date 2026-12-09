# vaakya

A coding agent for your terminal.

Bring your own API key. Chat with any Anthropic or OpenAI-compatible model, then
watch it grow tools, permissions, and a session store.

**Status:** Phase 1 — streaming multi-turn chat works end to end. Tools are next.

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
- `src/agent/loop.ts` — runs a turn: append the prompt, stream the reply, record
  usage. Tool execution joins here in Phase 2.
- `src/agent/context.ts` — conversation history and token accounting.
- `src/index.ts` — CLI parsing and rendering. The agent loop never writes to stdout.

## Evals

_TODO_
