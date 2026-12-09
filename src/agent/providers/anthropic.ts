// Anthropic adapter (Messages API streaming).
import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlock,
  Message,
  Provider,
  ProviderConfig,
  ProviderEvent,
  ProviderRequest,
  StopReason,
} from "../provider";

const toAnthropicMessages = (
  messages: Message[],
): Anthropic.MessageParam[] =>
  messages
    .map((message) => {
      // Phase 1 only carries text. Tool blocks are added in Phase 2.
      const blocks: Anthropic.TextBlockParam[] = message.content
        .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
        .map((block) => ({ type: "text", text: block.text }));
      return { role: message.role, content: blocks };
    })
    .filter((message) => message.content.length > 0);

const mapStopReason = (reason: string | null): StopReason => {
  switch (reason) {
    case "end_turn":
      return "end_turn";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
};

export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  private readonly client: Anthropic;

  constructor(config: ProviderConfig) {
    this.client = new Anthropic({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
    });
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const stream = await this.client.messages.create(
      {
        model: req.model,
        system: req.system,
        messages: toAnthropicMessages(req.messages),
        max_tokens: req.maxTokens,
        stream: true,
      },
      { signal: req.signal },
    );

    let stopReason: StopReason = "end_turn";
    let outputTokens = 0;

    for await (const event of stream) {
      switch (event.type) {
        case "message_start": {
          const usage = event.message.usage;
          yield {
            type: "usage",
            inputTokens: usage.input_tokens,
            outputTokens: 0,
            ...(usage.cache_read_input_tokens
              ? { cachedInputTokens: usage.cache_read_input_tokens }
              : {}),
          };
          break;
        }
        case "content_block_delta": {
          if (event.delta.type === "text_delta") {
            yield { type: "text_delta", text: event.delta.text };
          }
          break;
        }
        case "message_delta": {
          stopReason = mapStopReason(event.delta.stop_reason);
          outputTokens = event.usage.output_tokens;
          yield { type: "usage", inputTokens: 0, outputTokens };
          break;
        }
        default:
          break;
      }
    }

    yield { type: "done", stopReason };
  }
}
