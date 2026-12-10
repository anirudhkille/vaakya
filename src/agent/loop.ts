// Agent loop: stream one model reply, run any tools it asked for, feed the
// results back, and repeat until the model stops asking for tools.
import { compactContext, shouldCompact } from "./compaction";
import type { CompactionInfo, CompactionLimits } from "./compaction";
import type { Context } from "./context";
import type { ContentBlock, Provider, StopReason, ToolSpec } from "./provider";
import type { ToolRegistry } from "../tools/registry";
import type { ToolContext, ToolResult } from "../tools/types";
import { clipText } from "./truncate";

export const DEFAULT_MAX_ITERATIONS = 25;
/** Compactions per turn; the second one only runs if the first was not enough. */
const MAX_COMPACTIONS_PER_TURN = 2;

export interface ToolCallRecord {
  id: string;
  name: string;
  input: unknown;
  result: ToolResult;
}

export interface TurnOptions {
  provider: Provider;
  model: string;
  maxTokens: number;
  signal: AbortSignal;
  /** Tools the model may call. Without a registry, tool calls fail cleanly. */
  tools?: ToolRegistry;
  toolContext?: ToolContext;
  /** Model calls per turn, including the final one. */
  maxIterations?: number;
  /** Summarize old history once it exceeds this token budget. */
  compact?: CompactionLimits;
  /** Called for each streamed text delta. Rendering belongs to the UI layer. */
  onText?: (delta: string) => void;
  /**
   * Called when the model streams internal reasoning. Never stored as reply
   * text; exists so the UI can show that work is happening during a long think.
   */
  onReasoning?: (delta: string) => void;
  onToolStart?: (call: { id: string; name: string; input: unknown }) => void;
  onToolEnd?: (call: ToolCallRecord) => void;
  onCompaction?: (info: CompactionInfo) => void;
  /** Recoverable problems, such as a failed compaction. */
  onWarning?: (message: string) => void;
}

export interface TurnResult {
  stopReason: StopReason;
  text: string;
  iterations: number;
  toolCalls: ToolCallRecord[];
  /** Set when the loop stopped for a reason the model did not choose. */
  error?: string;
}

interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

interface Round {
  stopReason: StopReason;
  text: string;
  calls: ToolCall[];
}

const abortError = () => new DOMException("Cancelled.", "AbortError");

/** One model call: stream text, collect tool calls, report usage. */
async function streamRound(
  ctx: Context,
  options: TurnOptions,
  tools: ToolSpec[],
): Promise<Round> {
  let text = "";
  let stopReason: StopReason = "end_turn";
  const calls: ToolCall[] = [];

  for await (const event of options.provider.stream({
    model: options.model,
    system: ctx.system,
    messages: [...ctx.messages],
    tools,
    maxTokens: options.maxTokens,
    signal: options.signal,
  })) {
    switch (event.type) {
      case "text_delta":
        text += event.text;
        options.onText?.(event.text);
        break;
      case "reasoning_delta":
        options.onReasoning?.(event.text);
        break;
      case "usage":
        ctx.recordUsage(event);
        break;
      case "tool_use":
        calls.push({ id: event.id, name: event.name, input: event.input });
        break;
      case "done":
        stopReason = event.stopReason;
        break;
    }
  }

  return { stopReason, text, calls };
}

/**
 * Run one user turn: append the prompt, then loop `model -> tools -> model`
 * until the model finishes or the iteration cap is hit.
 */
export async function runTurn(
  ctx: Context,
  input: string,
  options: TurnOptions,
): Promise<TurnResult> {
  ctx.addUser(input);

  const maxIterations = Math.max(1, options.maxIterations ?? DEFAULT_MAX_ITERATIONS);
  const specs = options.tools?.specs() ?? [];
  const toolCalls: ToolCallRecord[] = [];
  let text = "";
  let iterations = 0;
  let compactions = 0;
  let stopReason: StopReason = "end_turn";

  for (;;) {
    if (options.signal.aborted) throw abortError();
    if (iterations >= maxIterations) {
      return {
        stopReason: "error",
        text,
        iterations,
        toolCalls,
        error: `Stopped after ${maxIterations} model calls without finishing. Ask a narrower question or continue manually.`,
      };
    }

    if (
      options.compact &&
      compactions < MAX_COMPACTIONS_PER_TURN &&
      shouldCompact(ctx.messages, ctx.system, options.compact)
    ) {
      compactions += 1;
      try {
        await compactContext(ctx, {
          ...options.compact,
          provider: options.provider,
          model: options.model,
          maxTokens: options.maxTokens,
          signal: options.signal,
          ...(options.onCompaction ? { onCompaction: options.onCompaction } : {}),
        });
      } catch (error) {
        if (options.signal.aborted) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        options.onWarning?.(`Could not compact the conversation: ${reason}`);
      }
    }

    iterations += 1;
    const round = await streamRound(ctx, options, specs);
    text += round.text;
    stopReason = round.stopReason;

    const blocks: ContentBlock[] = [];
    if (round.text) blocks.push({ type: "text", text: round.text });
    for (const call of round.calls) {
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
    }
    if (blocks.length > 0) ctx.addAssistant(blocks);

    if (round.calls.length === 0) {
      // `pause` asks for the turn to continue without new input (server tools).
      if (round.stopReason === "pause") continue;
      return { stopReason, text, iterations, toolCalls };
    }

    // Every tool_use must get a tool_result, even when the turn is cancelled or a
    // tool throws: an unpaired call makes the provider reject the next request.
    const results: ContentBlock[] = [];
    let failure: unknown;

    for (const call of round.calls) {
      if (failure !== undefined) {
        results.push(interruptedResult(call.id, "The turn ended before this tool ran."));
        continue;
      }
      if (options.signal.aborted) {
        failure = abortError();
        results.push(interruptedResult(call.id, "The user cancelled the turn before this tool ran."));
        continue;
      }

      options.onToolStart?.(call);

      try {
        const result = options.tools
          ? await options.tools.execute(call.name, call.input, options.toolContext ?? {
              root: process.cwd(),
              signal: options.signal,
            })
          : { content: "No tools are available in this session.", isError: true };

        const record: ToolCallRecord = { ...call, result };
        toolCalls.push(record);
        options.onToolEnd?.(record);

        results.push({
          type: "tool_result",
          toolUseId: call.id,
          content: clipText(result.content),
          ...(result.isError ? { isError: true } : {}),
        });
      } catch (error) {
        failure = error;
        const reason = options.signal.aborted
          ? "The user cancelled the turn while this tool was running."
          : `The tool failed: ${error instanceof Error ? error.message : String(error)}`;
        results.push(interruptedResult(call.id, reason));
      }
    }

    ctx.addToolResults(results);
    if (failure !== undefined) throw failure;
  }
}

/** Outcome for a call that never produced a real result. */
function interruptedResult(toolUseId: string, content: string): ContentBlock {
  return { type: "tool_result", toolUseId, content, isError: true };
}
