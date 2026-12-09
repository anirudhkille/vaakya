import { describe, expect, test } from "bun:test";
import { Context } from "../src/agent/context";
import { runTurn } from "../src/agent/loop";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/agent/provider";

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
    expect(ctx.usage).toEqual({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 });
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
