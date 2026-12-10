import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { Context } from "../src/agent/context";
import { runTurn } from "../src/agent/loop";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/agent/provider";
import { ToolRegistry } from "../src/tools/registry";
import type { AnyTool } from "../src/tools/types";

class FakeProvider implements Provider {
  readonly id = "fake";
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly reply: string) {}

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(req);
    yield { type: "text_delta", text: this.reply };
    yield { type: "usage", inputTokens: 10, outputTokens: 5 };
    yield { type: "done", stopReason: "end_turn" };
  }
}

const textOf = (req: ProviderRequest, index: number): string => {
  const message = req.messages[index];
  if (!message) throw new Error(`missing message ${index}`);
  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
};

describe("runTurn", () => {
  test("streams text, records the assistant reply, and accumulates usage", async () => {
    const ctx = new Context("system prompt");
    const provider = new FakeProvider("hello there");
    const deltas: string[] = [];

    const result = await runTurn(ctx, "hi", {
      provider,
      model: "test-model",
      maxTokens: 128,
      signal: new AbortController().signal,
      onText: (delta) => deltas.push(delta),
    });

    expect(result.text).toBe("hello there");
    expect(result.stopReason).toBe("end_turn");
    expect(deltas).toEqual(["hello there"]);
    expect(ctx.messages).toHaveLength(2);
    expect(ctx.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
    });
  });

  test("reports reasoning without storing it as reply text", async () => {
    const ctx = new Context("system prompt");
    const provider: Provider = {
      id: "fake",
      async *stream() {
        yield { type: "reasoning_delta", text: "thinking" };
        yield { type: "text_delta", text: "answer" };
        yield { type: "done", stopReason: "end_turn" };
      },
    };
    const reasoning: string[] = [];

    const result = await runTurn(ctx, "q", {
      provider,
      model: "test-model",
      maxTokens: 64,
      signal: new AbortController().signal,
      onReasoning: (delta) => reasoning.push(delta),
    });

    expect(reasoning).toEqual(["thinking"]);
    expect(result.text).toBe("answer");
    expect(ctx.messages[1]?.content).toEqual([{ type: "text", text: "answer" }]);
  });

  test("sends prior turns on the next request", async () => {
    const ctx = new Context("system prompt");
    const provider = new FakeProvider("reply");
    const options = {
      provider,
      model: "test-model",
      maxTokens: 128,
      signal: new AbortController().signal,
    };

    await runTurn(ctx, "first", options);
    await runTurn(ctx, "second", options);

    expect(provider.requests).toHaveLength(2);
    const second = provider.requests[1];
    if (!second) throw new Error("second request missing");
    expect(second.system).toBe("system prompt");
    expect(second.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(textOf(second, 0)).toBe("first");
    expect(textOf(second, 1)).toBe("reply");
    expect(textOf(second, 2)).toBe("second");
  });
});

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: ProviderRequest[] = [];

  constructor(private readonly rounds: ProviderEvent[][]) {}

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(req);
    for (const event of this.rounds.shift() ?? []) {
      yield event;
    }
  }
}

const echoTool: AnyTool = {
  name: "echo",
  description: "Echo the given text back.",
  schema: z.object({ text: z.string() }),
  async run({ text }) {
    return { content: `echo:${text}` };
  },
};

const toolRound = (id: string, name: string, input: unknown): ProviderEvent[] => [
  { type: "text_delta", text: "checking" },
  { type: "usage", inputTokens: 10, outputTokens: 5 },
  { type: "tool_use", id, name, input },
  { type: "done", stopReason: "tool_use" },
];

const finalRound = (text: string): ProviderEvent[] => [
  { type: "text_delta", text },
  { type: "usage", inputTokens: 12, outputTokens: 3 },
  { type: "done", stopReason: "end_turn" },
];

const baseOptions = {
  model: "test-model",
  maxTokens: 128,
  signal: new AbortController().signal,
};

describe("runTurn tool loop", () => {
  test("executes a tool, feeds the result back, and finishes", async () => {
    const ctx = new Context("system prompt");
    const provider = new ScriptedProvider([
      toolRound("call_1", "echo", { text: "hi" }),
      finalRound("done"),
    ]);
    const tools = new ToolRegistry([echoTool]);
    const started: string[] = [];
    const ended: string[] = [];

    const result = await runTurn(ctx, "go", {
      ...baseOptions,
      provider,
      tools,
      onToolStart: (call) => started.push(call.name),
      onToolEnd: (call) => ended.push(call.result.content),
    });

    expect(result.text).toBe("checkingdone");
    expect(result.stopReason).toBe("end_turn");
    expect(result.iterations).toBe(2);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0]?.result.content).toBe("echo:hi");
    expect(started).toEqual(["echo"]);
    expect(ended).toEqual(["echo:hi"]);

    expect(provider.requests[0]?.tools.map((tool) => tool.name)).toEqual(["echo"]);

    const followUp = provider.requests[1];
    if (!followUp) throw new Error("follow-up request missing");
    expect(followUp.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    const assistant = followUp.messages[1];
    expect(assistant?.content).toEqual([
      { type: "text", text: "checking" },
      { type: "tool_use", id: "call_1", name: "echo", input: { text: "hi" } },
    ]);
    expect(followUp.messages[2]?.content).toEqual([
      { type: "tool_result", toolUseId: "call_1", content: "echo:hi" },
    ]);
  });

  test("leaves a tool_result for every tool_use when the turn is cancelled", async () => {
    const ctx = new Context("system prompt");
    const controller = new AbortController();
    const provider = new ScriptedProvider([
      [
        { type: "tool_use", id: "call_1", name: "slow", input: {} },
        { type: "tool_use", id: "call_2", name: "slow", input: {} },
        { type: "done", stopReason: "tool_use" },
      ],
    ]);
    const slow: AnyTool = {
      name: "slow",
      description: "Cancels the turn while running.",
      schema: z.object({}),
      async run() {
        controller.abort();
        throw new DOMException("Cancelled.", "AbortError");
      },
    };

    await expect(
      runTurn(ctx, "go", {
        model: "test-model",
        maxTokens: 128,
        signal: controller.signal,
        provider,
        tools: new ToolRegistry([slow]),
      }),
    ).rejects.toThrow("Cancelled");

    expect(ctx.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(ctx.messages[1]?.content.map((block) => block.type)).toEqual(["tool_use", "tool_use"]);
    const results = ctx.messages[2]?.content ?? [];
    expect(results.map((block) => (block.type === "tool_result" ? block.toolUseId : block.type))).toEqual([
      "call_1",
      "call_2",
    ]);
    expect(results.every((block) => block.type === "tool_result" && block.isError)).toBe(true);
  });

  test("returns tool failures to the model instead of throwing", async () => {
    const ctx = new Context("system prompt");
    const provider = new ScriptedProvider([
      toolRound("call_1", "missing_tool", {}),
      finalRound("sorry"),
    ]);

    const result = await runTurn(ctx, "go", {
      ...baseOptions,
      provider,
      tools: new ToolRegistry([echoTool]),
    });

    expect(result.toolCalls[0]?.result.isError).toBe(true);
    const followUp = provider.requests[1];
    const toolResult = followUp?.messages[2]?.content[0];
    expect(toolResult).toMatchObject({ type: "tool_result", isError: true });
  });

  test("stops at the iteration cap", async () => {
    const ctx = new Context("system prompt");
    const provider = new ScriptedProvider([
      toolRound("call_1", "echo", { text: "a" }),
      toolRound("call_2", "echo", { text: "b" }),
      toolRound("call_3", "echo", { text: "c" }),
    ]);

    const result = await runTurn(ctx, "loop", {
      ...baseOptions,
      provider,
      tools: new ToolRegistry([echoTool]),
      maxIterations: 2,
    });

    expect(result.stopReason).toBe("error");
    expect(result.iterations).toBe(2);
    expect(result.error).toContain("Stopped after 2 model calls");
    expect(provider.requests).toHaveLength(2);
  });

  test("reports tool calls as errors when no registry is configured", async () => {
    const ctx = new Context("system prompt");
    const provider = new ScriptedProvider([
      toolRound("call_1", "echo", { text: "hi" }),
      finalRound("ok"),
    ]);

    const result = await runTurn(ctx, "go", { ...baseOptions, provider });

    expect(result.toolCalls[0]?.result.isError).toBe(true);
    expect(result.toolCalls[0]?.result.content).toContain("No tools are available");
  });
});

const hugeTool: AnyTool = {
  name: "dump",
  description: "Return a lot of text.",
  schema: z.object({}),
  async run() {
    return { content: "x".repeat(30_000) };
  },
};

describe("context management in the loop", () => {
  test("clips oversized tool results before they enter history", async () => {
    const ctx = new Context("system prompt");
    const provider = new ScriptedProvider([
      toolRound("call_1", "dump", {}),
      finalRound("ok"),
    ]);

    await runTurn(ctx, "go", {
      ...baseOptions,
      provider,
      tools: new ToolRegistry([hugeTool]),
    });

    const block = provider.requests[1]?.messages[2]?.content[0];
    if (block?.type !== "tool_result") throw new Error("tool result missing");
    expect(block.content).toContain("characters truncated");
    expect(block.content.length).toBeLessThan(30_000);
  });

  test("compacts history before a request when it exceeds the budget", async () => {
    const ctx = new Context("system prompt");
    ctx.addUser("old ".repeat(200));
    ctx.addAssistant([{ type: "text", text: "old reply" }]);

    const provider = new ScriptedProvider([
      [
        { type: "text_delta", text: "- summary of the old turn" },
        { type: "usage", inputTokens: 5, outputTokens: 2 },
        { type: "done", stopReason: "end_turn" },
      ],
      finalRound("fresh answer"),
    ]);

    const infos: Array<{ before: number; after: number }> = [];
    const result = await runTurn(ctx, "next", {
      ...baseOptions,
      provider,
      compact: { limit: 100, keepTurns: 1 },
      onCompaction: (info) => infos.push(info),
    });

    expect(result.text).toBe("fresh answer");
    expect(result.iterations).toBe(1);
    expect(infos).toHaveLength(1);
    expect(infos[0]?.after).toBeLessThan(infos[0]?.before ?? 0);

    const request = provider.requests[1];
    const firstBlock = request?.messages[0]?.content[0];
    if (firstBlock?.type !== "text") throw new Error("summary message missing");
    expect(firstBlock.text).toContain("summary of the old turn");
    expect(request?.messages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: "next" }],
    });
  });

  test("keeps going when compaction fails", async () => {
    const ctx = new Context("system prompt");
    ctx.addUser("old ".repeat(200));
    ctx.addAssistant([{ type: "text", text: "old reply" }]);

    class FailingSummary implements Provider {
      readonly id = "failing";
      readonly requests: ProviderRequest[] = [];

      async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
        this.requests.push(req);
        if (this.requests.length === 1) throw new Error("summary endpoint down");
        yield { type: "text_delta", text: "still here" };
        yield { type: "done", stopReason: "end_turn" };
      }
    }

    const provider = new FailingSummary();
    const warnings: string[] = [];
    const result = await runTurn(ctx, "next", {
      ...baseOptions,
      provider,
      compact: { limit: 100, keepTurns: 1 },
      onWarning: (message) => warnings.push(message),
    });

    expect(result.text).toBe("still here");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Could not compact");
  });
});
