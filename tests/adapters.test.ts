import { describe, expect, test } from "bun:test";
import type { Message, ProviderEvent, ProviderRequest, ToolSpec } from "../src/agent/provider";
import {
  AnthropicProvider,
  toAnthropicMessages,
  toAnthropicSystem,
  toAnthropicTools,
} from "../src/agent/providers/anthropic";
import {
  OpenAIProvider,
  toChatMessages,
  toChatTools,
} from "../src/agent/providers/openai";

const history: Message[] = [
  { role: "user", content: [{ type: "text", text: "read a.txt" }] },
  {
    role: "assistant",
    content: [
      { type: "text", text: "reading" },
      { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } },
    ],
  },
  {
    role: "user",
    content: [{ type: "tool_result", toolUseId: "call_1", content: "1\thello" }],
  },
];

const readSpec: ToolSpec = {
  name: "read_file",
  description: "Read a file.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};

describe("openai adapter mapping", () => {
  test("serializes assistant tool calls and tool results", () => {
    const messages = toChatMessages("system", history);
    expect(messages[0]).toEqual({ role: "system", content: "system" });
    expect(messages[1]).toEqual({ role: "user", content: "read a.txt" });
    expect(messages[2]).toEqual({
      role: "assistant",
      content: "reading",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: '{"path":"a.txt"}' },
        },
      ],
    });
    expect(messages[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: "1\thello" });
  });

  test("marks failed tool results and drops empty assistant messages", () => {
    const messages = toChatMessages("", [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_2", name: "echo", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "call_2", content: "boom", isError: true },
        ],
      },
    ]);
    expect(messages[0]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_2", type: "function", function: { name: "echo", arguments: "{}" } },
      ],
    });
    expect(messages[1]).toEqual({ role: "tool", tool_call_id: "call_2", content: "Error: boom" });
  });

  test("exposes tools as function definitions", () => {
    expect(toChatTools([])).toBeUndefined();
    expect(toChatTools([readSpec])).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file.",
          parameters: readSpec.inputSchema,
        },
      },
    ]);
  });
});

describe("anthropic adapter mapping", () => {
  test("serializes tool_use and tool_result blocks", () => {
    const messages = toAnthropicMessages(history);
    expect(messages).toEqual([
      { role: "user", content: [{ type: "text", text: "read a.txt" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "reading" },
          { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.txt" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "1\thello" }],
      },
    ]);
  });

  test("passes is_error and drops empty text blocks", () => {
    const messages = toAnthropicMessages([
      { role: "assistant", content: [{ type: "text", text: "" }] },
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "call_9", content: "nope", isError: true }],
      },
    ]);
    expect(messages).toEqual([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_9", content: "nope", is_error: true },
        ],
      },
    ]);
  });

  test("exposes tools with input_schema", () => {
    expect(toAnthropicTools([])).toBeUndefined();
    expect(toAnthropicTools([readSpec])?.[0]).toMatchObject({
      name: "read_file",
      description: "Read a file.",
      input_schema: readSpec.inputSchema,
    });
  });

  test("caches the system prompt and the latest block", () => {
    expect(toAnthropicSystem("")).toEqual([]);
    expect(toAnthropicSystem("be brief")).toEqual([
      { type: "text", text: "be brief", cache_control: { type: "ephemeral" } },
    ]);

    const uncached = toAnthropicMessages(history);
    expect(uncached.at(-1)?.content.at(-1)).not.toHaveProperty("cache_control");

    const cached = toAnthropicMessages(history, true);
    expect(cached.at(-1)?.content.at(-1)).toMatchObject({
      type: "tool_result",
      cache_control: { type: "ephemeral" },
    });
    expect(cached[0]?.content.at(-1)).not.toHaveProperty("cache_control");
  });
});

const request = (model: string): ProviderRequest => ({
  model,
  system: "system",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [],
  maxTokens: 64,
  signal: new AbortController().signal,
});

const collect = async (provider: { stream(req: ProviderRequest): AsyncIterable<ProviderEvent> }, model: string) => {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(request(model))) events.push(event);
  return events;
};

describe("streaming reasoning deltas", () => {
  test("openai adapters forward reasoning_content without mixing it into the reply", async () => {
    const provider = new OpenAIProvider({
      provider: "openai",
      model: "gpt-4.1",
      apiKey: "test",
      maxTokens: 64,
      sessionId: "ses_test",
    });
    // Stub the SDK client: only the streaming shape matters here.
    (provider as unknown as { client: unknown }).client = {
      chat: {
        completions: {
          create: async () =>
            (async function* () {
              yield { choices: [{ delta: { reasoning_content: "pondering " } }] };
              yield { choices: [{ delta: { reasoning_content: "hard" } }] };
              yield { choices: [{ delta: { content: "four" }, finish_reason: "stop" }] };
            })(),
        },
      },
    };

    expect(await collect(provider, "gpt-4.1")).toEqual([
      { type: "reasoning_delta", text: "pondering " },
      { type: "reasoning_delta", text: "hard" },
      { type: "text_delta", text: "four" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  test("anthropic adapters map thinking_delta to reasoning events", async () => {
    const provider = new AnthropicProvider({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: "test",
      maxTokens: 64,
      sessionId: "ses_test",
    });
    (provider as unknown as { client: unknown }).client = {
      messages: {
        create: async () =>
          (async function* () {
            yield {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: "let me think" },
            };
            yield {
              type: "content_block_delta",
              index: 1,
              delta: { type: "text_delta", text: "four" },
            };
            yield { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } };
          })(),
      },
    };

    expect(await collect(provider, "claude-sonnet-4-5")).toEqual([
      { type: "reasoning_delta", text: "let me think" },
      { type: "text_delta", text: "four" },
      { type: "usage", inputTokens: 0, outputTokens: 2 },
      { type: "done", stopReason: "end_turn" },
    ]);
  });
});
