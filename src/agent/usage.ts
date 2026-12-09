// Token estimation and cost accounting. Provider usage is the source of truth
// for what was billed; estimates are only used for sizing the context window
// and showing the user how full it is.
import type { Message, Usage } from "./provider";

/** Rough English/code ratio. Good enough to decide when to compact. */
const CHARS_PER_TOKEN = 4;

export const estimateTokens = (text: string): number =>
  text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN);

/** Estimated tokens for one message, including role and framing overhead. */
export const messageTokens = (message: Message): number => {
  let total = 4;
  for (const block of message.content) {
    switch (block.type) {
      case "text":
        total += estimateTokens(block.text);
        break;
      case "tool_use":
        total += estimateTokens(block.name) + estimateTokens(JSON.stringify(block.input ?? {}));
        break;
      case "tool_result":
        total += estimateTokens(block.content);
        break;
    }
  }
  return total;
};

/** Estimated size of what will be sent on the next request. */
export const historyTokens = (messages: Message[], system = ""): number =>
  estimateTokens(system) + messages.reduce((sum, message) => sum + messageTokens(message), 0);

export interface Pricing {
  /** USD per million uncached input tokens. */
  input: number;
  /** USD per million output tokens. */
  output: number;
  /** USD per million tokens read from the prompt cache. */
  cachedInput?: number;
  /** USD per million tokens written into the prompt cache. */
  cacheWrite?: number;
}

/**
 * Public list prices per million tokens, matched by model id prefix. Unknown
 * models have no price rather than a guessed one.
 */
const PRICES: Record<string, Pricing> = {
  "claude-opus-4": { input: 15, output: 75, cachedInput: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4": { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  "claude-3-7-sonnet": { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  "claude-3-5-sonnet": { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4": { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },
  "claude-3-5-haiku": { input: 0.8, output: 4, cachedInput: 0.08, cacheWrite: 1 },
  "gpt-4.1-nano": { input: 0.1, output: 0.4, cachedInput: 0.025 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cachedInput: 0.1 },
  "gpt-4.1": { input: 2, output: 8, cachedInput: 0.5 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cachedInput: 0.075 },
  "gpt-4o": { input: 2.5, output: 10, cachedInput: 1.25 },
  "o4-mini": { input: 1.1, output: 4.4, cachedInput: 0.275 },
  "o3": { input: 2, output: 8, cachedInput: 0.5 },
};

const PREFIXES = Object.keys(PRICES).sort((a, b) => b.length - a.length);

export function pricingFor(model: string): Pricing | undefined {
  const id = model.toLowerCase();
  const prefix = PREFIXES.find((candidate) => id.startsWith(candidate));
  return prefix ? PRICES[prefix] : undefined;
}

/**
 * Cost of one or more requests. `inputTokens` is normalized to include tokens
 * served from the cache but not tokens written into it, so nothing is billed
 * twice.
 */
export function estimateCost(usage: Usage, pricing: Pricing | undefined): number | undefined {
  if (!pricing) return undefined;

  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const uncached = Math.max(0, usage.inputTokens - cached);
  const writes = usage.cacheWriteTokens ?? 0;

  const dollars =
    uncached * pricing.input +
    cached * (pricing.cachedInput ?? pricing.input) +
    writes * (pricing.cacheWrite ?? pricing.input) +
    usage.outputTokens * pricing.output;

  return dollars / 1_000_000;
}

export const formatTokens = (tokens: number): string => {
  if (tokens < 1000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
};

export const formatCost = (usd: number): string => {
  if (usd <= 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
};

/** Sum of two usage records, for per-turn deltas. */
export const subtractUsage = (after: Usage, before: Usage): Usage => ({
  inputTokens: after.inputTokens - before.inputTokens,
  outputTokens: after.outputTokens - before.outputTokens,
  cachedInputTokens: (after.cachedInputTokens ?? 0) - (before.cachedInputTokens ?? 0),
  cacheWriteTokens: (after.cacheWriteTokens ?? 0) - (before.cacheWriteTokens ?? 0),
});
