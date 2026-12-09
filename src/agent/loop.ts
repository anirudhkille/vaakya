// Agent loop: calls the model, streams its output, and records the turn.
// Tool execution (Phase 2) will extend this into an iterative loop.
import type { Context } from "./context";
import type { ContentBlock, Provider, StopReason } from "./provider";

export interface TurnOptions {
  provider: Provider;
  model: string;
  maxTokens: number;
  signal: AbortSignal;
  /** Called for each streamed text delta. Rendering belongs to the UI layer. */
  onText?: (delta: string) => void;
}

export interface TurnResult {
  stopReason: StopReason;
  text: string;
}

/** Run one user turn: append the prompt, stream the reply, store it in history. */
export async function runTurn(
  ctx: Context,
  input: string,
  options: TurnOptions,
): Promise<TurnResult> {
  ctx.addUser(input);

  const blocks: ContentBlock[] = [];
  let text = "";
  let stopReason: StopReason = "end_turn";

  for await (const event of options.provider.stream({
    model: options.model,
    system: ctx.system,
    messages: [...ctx.messages],
    tools: [],
    maxTokens: options.maxTokens,
    signal: options.signal,
  })) {
    switch (event.type) {
      case "text_delta":
        text += event.text;
        options.onText?.(event.text);
        break;
      case "usage":
        ctx.recordUsage(event);
        break;
      case "tool_use":
        // Phase 2: collect the call, execute the tool, and loop again.
        break;
      case "done":
        stopReason = event.stopReason;
        break;
    }
  }

  if (text) {
    blocks.push({ type: "text", text });
  }
  ctx.addAssistant(blocks);

  return { stopReason, text };
}
