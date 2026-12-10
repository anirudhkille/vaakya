// Anthropic adapter (Messages API streaming).
import Anthropic from "@anthropic-ai/sdk";
import {
  parseToolArguments,
  type ContentBlock,
  type Message,
  type Provider,
  type ProviderConfig,
  type ProviderEvent,
  type ProviderRequest,
  type StopReason,
  type ToolSpec,
} from "../provider";

const toAnthropicBlock = (block: ContentBlock): Anthropic.ContentBlockParam[] => {
  switch (block.type) {
    case "text":
      return block.text ? [{ type: "text", text: block.text }] : [];
    case "tool_use": {
      const input =
        typeof block.input === "object" && block.input !== null && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {};
      return [{ type: "tool_use", id: block.id, name: block.name, input }];
    }
    case "tool_result":
      return [
        {
          type: "tool_result",
          tool_use_id: block.toolUseId,
          content: block.content,
          ...(block.isError ? { is_error: true } : {}),
        },
      ];
  }
};

/** Flatten normalized history into Anthropic messages. */
export const toAnthropicMessages = (
  messages: Message[],
  cacheLast = false,
): Anthropic.MessageParam[] => {
  const out = messages
    .map((message) => ({
      role: message.role,
      content: message.content.flatMap(toAnthropicBlock),
    }))
    .filter((message) => message.content.length > 0);

  // Extend the cache over the whole prefix: each turn re-reads what came before.
  if (cacheLast) {
    const block = out.at(-1)?.content.at(-1);
    if (block && (block.type === "text" || block.type === "tool_use" || block.type === "tool_result")) {
      block.cache_control = { type: "ephemeral" };
    }
  }
  return out;
};

/** Cache the tool definitions and system prompt, which rarely change. */
export const toAnthropicSystem = (system: string): Anthropic.TextBlockParam[] =>
  system ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : [];


export const toAnthropicTools = (specs: ToolSpec[]): Anthropic.Tool[] | undefined =>
  specs.length === 0
    ? undefined
    : specs.map((spec) => ({
        name: spec.name,
        description: spec.description,
        input_schema: spec.inputSchema as Anthropic.Tool.InputSchema,
      }));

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
    case "pause_turn":
      return "pause";
    default:
      return "end_turn";
  }
};

interface PendingToolUse {
  id: string;
  name: string;
  json: string;
}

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
    const tools = toAnthropicTools(req.tools);
    const stream = await this.client.messages.create(
      {
        model: req.model,
        system: toAnthropicSystem(req.system),
        messages: toAnthropicMessages(req.messages, true),
        max_tokens: req.maxTokens,
        stream: true,
        ...(tools ? { tools } : {}),
      },
      { signal: req.signal },
    );

    let stopReason: StopReason = "end_turn";
    let outputTokens = 0;
    const pending = new Map<number, PendingToolUse>();

    for await (const event of stream) {
      switch (event.type) {
        case "message_start": {
          const usage = event.message.usage;
          const cached = usage.cache_read_input_tokens ?? 0;
          const written = usage.cache_creation_input_tokens ?? 0;
          yield {
            type: "usage",
            // Normalize: Anthropic reports cache reads separately from input tokens.
            inputTokens: usage.input_tokens + cached,
            outputTokens: 0,
            ...(cached ? { cachedInputTokens: cached } : {}),
            ...(written ? { cacheWriteTokens: written } : {}),
          };
          break;
        }
        case "content_block_start": {
          if (event.content_block.type === "tool_use") {
            pending.set(event.index, {
              id: event.content_block.id,
              name: event.content_block.name,
              json: "",
            });
          }
          break;
        }
        case "content_block_delta": {
          if (event.delta.type === "text_delta") {
            yield { type: "text_delta", text: event.delta.text };
          } else if (event.delta.type === "thinking_delta") {
            // Extended thinking streams progress that is not part of the reply.
            yield { type: "reasoning_delta", text: event.delta.thinking };
          } else if (event.delta.type === "input_json_delta") {
            const call = pending.get(event.index);
            if (call) call.json += event.delta.partial_json;
          }
          break;
        }
        case "content_block_stop": {
          const call = pending.get(event.index);
          if (call) {
            pending.delete(event.index);
            yield {
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: parseToolArguments(call.json),
            };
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
