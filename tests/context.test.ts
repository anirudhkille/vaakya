import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactContext, shouldCompact, splitForCompaction } from "../src/agent/compaction";
import { Context } from "../src/agent/context";
import { MAX_INSTRUCTION_BYTES, loadInstructions, renderInstructions } from "../src/agent/instructions";
import type {
  Message,
  Provider,
  ProviderEvent,
  ProviderRequest,
} from "../src/agent/provider";
import { clipText } from "../src/agent/truncate";
import {
  estimateCost,
  estimateTokens,
  formatCost,
  formatTokens,
  historyTokens,
  pricingFor,
  subtractUsage,
} from "../src/agent/usage";

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
});

describe("token estimates and pricing", () => {
  test("estimates tokens from characters", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("a".repeat(40_000))).toBe(10_000);
  });

  test("counts message framing and tool payloads", () => {
    const messages: Message[] = [
      user("abcd"),
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read_file", input: { path: "a.ts" } }] },
    ];
    expect(historyTokens(messages)).toBeGreaterThan(historyTokens([user("abcd")]));
  });

  test("matches prices by longest model prefix", () => {
    expect(pricingFor("claude-sonnet-4-5-20250929")?.input).toBe(3);
    expect(pricingFor("gpt-4.1-mini")?.input).toBe(0.4);
    expect(pricingFor("gpt-4.1")?.input).toBe(2);
    expect(pricingFor("deepseek-v4.1-flash")).toBeUndefined();
  });

  test("prices uncached, cached, and written tokens separately", () => {
    const gpt = pricingFor("gpt-4.1");
    const cost = estimateCost(
      { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000 },
      gpt,
    );
    // 500k uncached * $2 + 500k cached * $0.50 + 100k out * $8, all per million.
    expect(cost).toBeCloseTo(0.5 * 2 + 0.5 * 0.5 + 0.1 * 8, 10);
  });

  test("has no cost for an unknown model", () => {
    expect(estimateCost({ inputTokens: 10, outputTokens: 5 }, pricingFor("mystery"))).toBeUndefined();
  });

  test("formats tokens and costs for the status line", () => {
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1234)).toBe("1.2k");
    expect(formatTokens(45_678)).toBe("46k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(0.42)).toBe("$0.420");
    expect(formatCost(1.5)).toBe("$1.50");
  });

  test("subtracts usage to get a per-turn delta", () => {
    const delta = subtractUsage(
      { inputTokens: 30, outputTokens: 12, cachedInputTokens: 8, cacheWriteTokens: 4 },
      { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, cacheWriteTokens: 1 },
    );
    expect(delta).toEqual({
      inputTokens: 20,
      outputTokens: 7,
      cachedInputTokens: 6,
      cacheWriteTokens: 3,
    });
  });
});

describe("clipText", () => {
  test("leaves short text alone", () => {
    expect(clipText("short", { maxChars: 100 })).toBe("short");
  });

  test("keeps the head and the tail of long text", () => {
    const text = `${"A".repeat(50)}${"B".repeat(500)}${"C".repeat(50)}`;
    const clipped = clipText(text, { maxChars: 200, headChars: 120 });
    expect(clipped.length).toBeLessThan(text.length);
    expect(clipped.startsWith("A".repeat(50))).toBe(true);
    expect(clipped.endsWith("C".repeat(50))).toBe(true);
    expect(clipped).toContain("characters truncated");
    expect(clipped).not.toContain("B".repeat(100));
  });
});

describe("splitForCompaction", () => {
  const history: Message[] = [
    user("first"),
    assistant("one"),
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read_file", input: {} }] },
    { role: "user", content: [{ type: "tool_result", toolUseId: "c1", content: "file" }] },
    assistant("two"),
    user("second"),
    assistant("three"),
  ];

  test("cuts at a whole turn and keeps the requested turns", () => {
    const split = splitForCompaction(history, 1);
    expect(split?.tail.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(split?.head).toHaveLength(5);
  });

  test("never separates a tool result from its call", () => {
    const split = splitForCompaction(history, 1);
    const headIds = new Set(
      split?.head.flatMap((message) =>
        message.content.flatMap((block) => (block.type === "tool_use" ? [block.id] : [])),
      ) ?? [],
    );
    const tailIds = split?.tail.flatMap((message) =>
      message.content.flatMap((block) => (block.type === "tool_result" ? [block.toolUseId] : [])),
    );
    for (const id of tailIds ?? []) expect(headIds.has(id)).toBe(false);
    expect(split?.head.at(-1)?.role).not.toBe("user");
  });

  test("does nothing when there are too few turns", () => {
    expect(splitForCompaction([user("a"), assistant("b")], 2)).toBeUndefined();
  });

  test("compares estimated history against the limit", () => {
    expect(shouldCompact([user("x".repeat(4000))], "sys", { limit: 100 })).toBe(true);
    expect(shouldCompact([user("hi")], "sys", { limit: 100 })).toBe(false);
  });
});

class SummaryProvider implements Provider {
  readonly id = "summary";
  readonly requests: ProviderRequest[] = [];

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(req);
    yield { type: "text_delta", text: "- goal: keep the build green" };
    yield { type: "usage", inputTokens: 100, outputTokens: 12 };
    yield { type: "done", stopReason: "end_turn" };
  }
}

describe("compactContext", () => {
  const seeded = (): Context => {
    const ctx = new Context("system prompt");
    ctx.addUser("old question");
    ctx.addAssistant([{ type: "text", text: "old answer" }]);
    ctx.addUser("middle question");
    ctx.addAssistant([{ type: "text", text: "middle answer" }]);
    ctx.addUser("latest question");
    return ctx;
  };

  test("replaces old turns with a summary and keeps the recent ones", async () => {
    const ctx = seeded();
    const provider = new SummaryProvider();
    const info = await compactContext(ctx, {
      provider,
      model: "test-model",
      maxTokens: 1024,
      signal: new AbortController().signal,
      limit: 1,
      keepTurns: 1,
    });

    expect(info?.summarized).toBe(4);
    expect(info?.before).toBeGreaterThan(info?.after ?? 0);
    expect(ctx.messages).toHaveLength(2);
    const summaryBlock = ctx.messages[0]?.content[0];
    if (summaryBlock?.type !== "text") throw new Error("summary message missing");
    expect(summaryBlock.text).toContain("Earlier conversation");
    expect(summaryBlock.text).toContain("keep the build green");
    expect(ctx.messages[1]).toEqual(user("latest question"));
    expect(ctx.usage.inputTokens).toBe(100);
    expect(ctx.usage.outputTokens).toBe(12);

    const request = provider.requests[0];
    expect(request?.tools).toEqual([]);
    expect(request?.messages.at(-1)?.content[0]).toMatchObject({ type: "text" });
  });

  test("does nothing when there is no turn to cut", async () => {
    const ctx = new Context("sys");
    ctx.addUser("only");
    const info = await compactContext(ctx, {
      provider: new SummaryProvider(),
      model: "test-model",
      maxTokens: 128,
      signal: new AbortController().signal,
      limit: 1,
      keepTurns: 2,
    });
    expect(info).toBeUndefined();
    expect(ctx.messages).toHaveLength(1);
  });
});

describe("project instructions", () => {
  const roots: string[] = [];

  const workspace = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "vaakya-agent-md-"));
    roots.push(dir);
    return dir;
  };

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  test("loads AGENT.md from the project root", async () => {
    const root = await workspace();
    await writeFile(join(root, "AGENT.md"), "Use tabs.\n");

    const instructions = await loadInstructions(root);
    expect(instructions).toEqual({ path: "AGENT.md", text: "Use tabs." });
    expect(renderInstructions(instructions as never)).toContain("AGENT.md");
    expect(renderInstructions(instructions as never)).toContain("Use tabs.");
  });

  test("falls back to .vaakya/AGENT.md", async () => {
    const root = await workspace();
    await mkdir(join(root, ".vaakya"));
    await writeFile(join(root, ".vaakya", "AGENT.md"), "Nested rules.");

    const instructions = await loadInstructions(root);
    expect(instructions?.path).toBe(".vaakya/AGENT.md");
    expect(instructions?.text).toBe("Nested rules.");
  });

  test("returns undefined when there is no instructions file", async () => {
    expect(await loadInstructions(await workspace())).toBeUndefined();
  });

  test("truncates very large instruction files", async () => {
    const root = await workspace();
    await writeFile(join(root, "AGENT.md"), "R".repeat(40_000));

    const instructions = await loadInstructions(root);
    expect(instructions?.text.length).toBe(MAX_INSTRUCTION_BYTES);
    expect((instructions?.text.length ?? 0)).toBeLessThan(40_000);
  });
});
