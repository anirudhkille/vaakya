# Roadmap

## Phase 0 — Provider seam

- [x] `Provider` interface: normalized messages, stream events, `stopReason`
- [x] Anthropic adapter (Messages API)
- [x] OpenAI-compatible adapter (parameterized `baseURL`)
- [x] Provider/model/key resolution from CLI flags → env → config

## Phase 1 — Talk to the model

- [x] Single API call
- [x] Streaming responses
- [x] Multi-turn readline chat
- [x] Error handling

## Phase 2 — Agent loop

- [x] `read_file` tool
- [x] Tool registry (moved up from Phase 3)
- [x] Handle `tool_use` and `tool_result` blocks
- [x] While loop until `end_turn`
- [x] Max iterations
- [x] Tool errors returned as `is_error` results

## Phase 3 — Core tools

- [x] `list_dir`
- [x] `glob`
- [x] `grep`
- [x] `write_file`
- [x] `edit_file` (exact match, fail on 0 or multiple matches)
- [x] `bash` with timeout and truncation

## Phase 4 — Safety

- [x] Project-root path restriction (lexical, shared by every file tool)
- [x] Symlink-safe root restriction (`realpath`)
- [x] Permission prompts
- [x] Diff before edit
- [x] Ctrl+C cancel with `AbortController`
- [x] Every `tool_use` gets a `tool_result`, even when a turn is cancelled
- [x] Search tools cannot follow links out of the root
- [x] Secret-file deny list (`--allow-secrets` to override)
- [x] Plan mode

## Phase 5 — Context

- [x] `AGENT.md` loading
- [x] Token and cost tracking
- [x] Truncate big outputs
- [x] Summarize old history
- [x] Prompt caching

## Phase 6 — Workflow

- [ ] Save and resume sessions
- [ ] Slash commands
- [ ] Git integration and undo
- [ ] Test-fix loop
- [ ] Optional ink UI

## Phase 7 — Release

- [ ] Eval suite
- [x] Unit tests
- [x] `bin` and build check (`prepack` builds `dist`)
- [ ] README with demo
- [x] `npm publish`

