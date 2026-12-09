// OpenAI / OpenAI-compatible adapter (Chat Completions streaming).
import OpenAI from "openai";
import type {
  ContentBlock,
  Message,
  Provider,
  ProviderConfig,
  ProviderEvent,
  ProviderRequest,
  StopReason,
} from "../provider";

type ChatMessages = OpenAI.Chat.ChatCompletionMessageParam[];

const toChatMessages = (system: string, messages: Message[]): ChatMessages => {
  const out: ChatMessages = system ? [{ role: "system", content: system }] : [];
  for (const message of messages) {
    // Phase 1 only carries text. Tool blocks are added in Phase 2.
    const text = message.content
      .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text) {
      out.push({ role: message.role, content: text });
    }
  }
  return out;
};

const mapStopReason = (reason: string | null | undefined): StopReason => {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
};

export class OpenAIProvider implements Provider {
  readonly id: string;
  private readonly client: OpenAI;

  constructor(config: ProviderConfig) {
    this.id = config.provider;
    const isOpencode = config.baseURL?.includes("opencode.ai") ?? false;
    this.client = new OpenAI({
      apiKey: config.apiKey,
      ...(config.baseURL ? { baseURL: config.baseURL } : {}),
      defaultHeaders: {
        "User-Agent": "vaakya/0.0.1",
        // OpenCode Go routes and caches per conversation; other gateways ignore it.
        ...(isOpencode ? { "x-opencode-session": config.sessionId } : {}),
      },
    });
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const stream = await this.client.chat.completions.create(
      {
        model: req.model,
        messages: toChatMessages(req.system, req.messages),
        max_tokens: req.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      },
      { signal: req.signal },
    );

    let stopReason: StopReason = "end_turn";

    for await (const chunk of stream) {
      if (chunk.usage) {
        yield {
          type: "usage",
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
        };
      }

      const choice = chunk.choices[0];
      if (!choice) continue;

      const text = choice.delta?.content;
      if (text) {
        yield { type: "text_delta", text };
      }

      if (choice.finish_reason) {
        stopReason = mapStopReason(choice.finish_reason);
      }
    }

    yield { type: "done", stopReason };
  }
}
