# Roadmap

## Phase 0 — Provider seam

- [ ] `Provider` interface: normalized messages, stream events, `stopReason`
- [ ] Anthropic adapter (Messages API)
- [ ] OpenAI-compatible adapter (parameterized `baseURL`)
- [ ] Provider/model/key resolution from CLI flags → env → config

## Phase 1 — Talk to the model

- [ ] Single API call
- [ ] Streaming responses
- [ ] Multi-turn readline chat
- [ ] Error handling

## Phase 2 — Agent loop

- [ ] `read_file` tool
- [ ] Handle `tool_use` and `tool_result` blocks
- [ ] While loop until `end_turn`
- [ ] Max iterations
- [ ] Tool errors returned as `is_error` results

## Phase 3 — Core tools

- [ ] Tool registry
- [ ] `list_dir`
- [ ] `glob`
- [ ] `grep`
- [ ] `write_file`
- [ ] `edit_file` (exact match, fail on 0 or multiple matches)
- [ ] `bash` with timeout and truncation

## Phase 4 — Safety

- [ ] Project-root path restriction
- [ ] Permission prompts
- [ ] Diff before edit
- [ ] Ctrl+C cancel with `AbortController`
- [ ] Plan mode

## Phase 5 — Context

- [ ] `AGENT.md` loading
- [ ] Token and cost tracking
- [ ] Truncate big outputs
- [ ] Summarize old history
- [ ] Prompt caching

## Phase 6 — Workflow

- [ ] Save and resume sessions
- [ ] Slash commands
- [ ] Git integration and undo
- [ ] Test-fix loop
- [ ] Optional ink UI

## Phase 7 — Release

- [ ] Eval suite
- [ ] Unit tests
- [ ] `bin` and build check
- [ ] README with demo
- [ ] `npm publish`
