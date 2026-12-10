// OpenAI / OpenAI-compatible adapter (Chat Completions streaming).
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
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

type ChatMessages = OpenAI.Chat.ChatCompletionMessageParam[];

const isText = (block: ContentBlock): block is Extract<ContentBlock, { type: "text" }> =>
  block.type === "text";
const isToolUse = (block: ContentBlock): block is Extract<ContentBlock, { type: "tool_use" }> =>
  block.type === "tool_use";

/** Flatten normalized history into Chat Completions messages. */
export const toChatMessages = (system: string, messages: Message[]): ChatMessages => {
  const out: ChatMessages = system ? [{ role: "system", content: system }] : [];

  for (const message of messages) {
    if (message.role === "assistant") {
      const text = message.content.filter(isText).map((block) => block.text).join("");
      const toolCalls = message.content.filter(isToolUse).map((block) => ({
        id: block.id,
        type: "function" as const,
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      }));
      if (toolCalls.length > 0) {
        out.push({ role: "assistant", content: text || null, tool_calls: toolCalls });
      } else if (text) {
        out.push({ role: "assistant", content: text });
      }
      continue;
    }

    // Tool results must directly follow the assistant message that called them.
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      out.push({
        role: "tool",
        tool_call_id: block.toolUseId,
        content: block.isError ? `Error: ${block.content}` : block.content,
      });
    }

    const text = message.content.filter(isText).map((block) => block.text).join("");
    if (text) out.push({ role: "user", content: text });
  }

  return out;
};

export const toChatTools = (specs: ToolSpec[]): OpenAI.Chat.ChatCompletionTool[] | undefined =>
  specs.length === 0
    ? undefined
    : specs.map((spec) => ({
        type: "function",
        function: {
          name: spec.name,
          description: spec.description,
          parameters: spec.inputSchema as OpenAI.FunctionParameters,
        },
      }));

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

interface PendingCall {
  id: string;
  name: string;
  arguments: string;
}

export class OpenAIProvider implements Provider {
  readonly id: string;
  private readonly client: OpenAI;
  private readonly cacheKey?: string;

  constructor(config: ProviderConfig) {
    this.id = config.provider;
    const isOpencode = config.baseURL?.includes("opencode.ai") ?? false;
    // OpenAI caches prefixes automatically; the key only improves bucketing.
    // Compatible gateways may reject unknown fields, so it stays OpenAI-only.
    this.cacheKey = config.provider === "openai" ? config.sessionId : undefined;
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
    const tools = toChatTools(req.tools);
    // o-series models reject max_tokens and require max_completion_tokens.
    const usesMaxCompletion = /^o\d/.test(req.model);
    const stream = await this.client.chat.completions.create(
      {
        model: req.model,
        messages: toChatMessages(req.system, req.messages),
        ...(usesMaxCompletion
          ? { max_completion_tokens: req.maxTokens }
          : { max_tokens: req.maxTokens }),
        stream: true,
        stream_options: { include_usage: true },
        ...(this.cacheKey ? { prompt_cache_key: this.cacheKey } : {}),
        ...(tools ? { tools } : {}),
      },
      { signal: req.signal },
    );

    let stopReason: StopReason = "end_turn";
    const pending = new Map<number, PendingCall>();

    for await (const chunk of stream) {
      if (chunk.usage) {
        const cached = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
        yield {
          type: "usage",
          inputTokens: chunk.usage.prompt_tokens,
          outputTokens: chunk.usage.completion_tokens,
          ...(cached ? { cachedInputTokens: cached } : {}),
        };
      }

      const choice = chunk.choices[0];
      if (!choice) continue;

      const text = choice.delta?.content;
      if (text) {
        yield { type: "text_delta", text };
      }

      // Reasoning models (DeepSeek, some gateways) stream a separate
      // `reasoning_content` that is progress, not part of the reply.
      const reasoningText = (
        choice.delta as { reasoning_content?: unknown } | undefined
      )?.reasoning_content;
      if (typeof reasoningText === "string" && reasoningText.length > 0) {
        yield { type: "reasoning_delta", text: reasoningText };
      }

      // Tool calls arrive as fragments keyed by index; ids/names come once.
      for (const fragment of choice.delta?.tool_calls ?? []) {
        const index = fragment.index ?? 0;
        const call = pending.get(index) ?? { id: "", name: "", arguments: "" };
        if (fragment.id) call.id = fragment.id;
        if (fragment.function?.name) call.name += fragment.function.name;
        if (fragment.function?.arguments) call.arguments += fragment.function.arguments;
        pending.set(index, call);
      }

      const legacy = choice.delta?.function_call;
      if (legacy) {
        const call = pending.get(0) ?? { id: "", name: "", arguments: "" };
        if (legacy.name) call.name += legacy.name;
        if (legacy.arguments) call.arguments += legacy.arguments;
        pending.set(0, call);
      }

      if (choice.finish_reason) {
        stopReason = mapStopReason(choice.finish_reason);
      }
    }

    for (const [index, call] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
      yield {
        type: "tool_use",
        // Some gateways omit ids; synthetic ones must not repeat across turns.
        id: call.id || `call_${randomUUID().replaceAll("-", "")}`,
        name: call.name,
        input: parseToolArguments(call.arguments),
      };
    }

    yield { type: "done", stopReason };
  }
}
