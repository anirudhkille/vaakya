// History compaction: when the conversation outgrows its budget, replace the
// oldest turns with a model-written summary. The cut always lands on a whole
// turn boundary, so tool_use/tool_result pairs are never separated.
import type { Context } from "./context";
import type { Message, Provider } from "./provider";
import { historyTokens } from "./usage";

/** Whole user turns kept verbatim. */
export const DEFAULT_KEEP_TURNS = 2;

export interface CompactionLimits {
  /** Compact when estimated history tokens exceed this. */
  limit: number;
  keepTurns?: number;
}

export interface CompactionInfo {
  /** Estimated tokens before and after. */
  before: number;
  after: number;
  /** Messages replaced by the summary. */
  summarized: number;
}

export interface CompactionOptions extends CompactionLimits {
  provider: Provider;
  model: string;
  maxTokens: number;
  signal: AbortSignal;
  onCompaction?: (info: CompactionInfo) => void;
}

const SUMMARY_SYSTEM =
  "You compress conversation history for a coding agent. Reply with the summary only: " +
  "no preamble, no closing remarks.";

const SUMMARY_REQUEST = `Summarize the conversation above so another agent can continue the work. Keep:
- the user's goals, constraints, and preferences
- decisions made and why
- files, paths, and commands touched, with their outcomes
- what is still incomplete or next
Be compact. Use short bullets. Do not invent details.`;

/** A user message that opens a turn rather than delivering tool results. */
export const isUserTurnStart = (message: Message): boolean =>
  message.role === "user" && !message.content.some((block) => block.type === "tool_result");

/**
 * Split history into an old prefix and a recent suffix, cutting only at a user
 * turn boundary. Returns undefined when there is nothing worth compacting.
 */
export function splitForCompaction(
  messages: Message[],
  keepTurns = DEFAULT_KEEP_TURNS,
): { head: Message[]; tail: Message[] } | undefined {
  const starts: number[] = [];
  messages.forEach((message, index) => {
    if (isUserTurnStart(message)) starts.push(index);
  });

  if (starts.length <= keepTurns) return undefined;
  const cut = starts[starts.length - keepTurns];
  if (cut === undefined || cut < 2) return undefined;

  return { head: messages.slice(0, cut), tail: messages.slice(cut) };
}

export const shouldCompact = (
  messages: Message[],
  system: string,
  limits: CompactionLimits,
): boolean => historyTokens(messages, system) > limits.limit;

/**
 * Summarize the old prefix and splice it back in as one message. Usage from the
 * summary call is recorded, so the cost ledger stays honest.
 */
export async function compactContext(
  ctx: Context,
  options: CompactionOptions,
): Promise<CompactionInfo | undefined> {
  const split = splitForCompaction(ctx.messages, options.keepTurns ?? DEFAULT_KEEP_TURNS);
  if (!split) return undefined;

  const before = historyTokens(ctx.messages, ctx.system);
  let summary = "";

  for await (const event of options.provider.stream({
    model: options.model,
    system: SUMMARY_SYSTEM,
    messages: [
      ...split.head,
      { role: "user", content: [{ type: "text", text: SUMMARY_REQUEST }] },
    ],
    tools: [],
    maxTokens: Math.min(options.maxTokens, 2048),
    signal: options.signal,
  })) {
    if (event.type === "text_delta") summary += event.text;
    else if (event.type === "usage") ctx.recordUsage(event);
  }

  summary = summary.trim();
  if (!summary) return undefined;

  ctx.replaceHistory([
    {
      role: "user",
      content: [{ type: "text", text: `Earlier conversation (summarized):\n\n${summary}` }],
    },
    ...split.tail,
  ]);

  const info: CompactionInfo = {
    before,
    after: historyTokens(ctx.messages, ctx.system),
    summarized: split.head.length,
  };
  options.onCompaction?.(info);
  return info;
}
