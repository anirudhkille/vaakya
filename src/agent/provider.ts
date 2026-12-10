// LLM provider seam: normalized messages/events, config resolution, and adapter
// selection. Provider SDK types must never leak past this file's adapters.
import { randomUUID } from "node:crypto";
import { AnthropicProvider } from "./providers/anthropic";
import { OpenAIProvider } from "./providers/openai";

export type Role = "user" | "assistant";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface Message {
  role: Role;
  content: ContentBlock[];
}

export type StopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal" | "pause" | "error";

/** JSON-Schema description of a tool, in the shape every provider accepts. */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Key used by adapters when the model streams tool arguments that are not
 * valid JSON. The registry turns it into a normal is_error result.
 */
export const INVALID_TOOL_INPUT = "__vaakyaInvalidInput";

export const malformedToolInput = (raw: string): Record<string, string> => ({
  [INVALID_TOOL_INPUT]: raw,
});

/** Parse streamed tool arguments, flagging invalid JSON for the tool registry. */
export const parseToolArguments = (raw: string): unknown => {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return malformedToolInput(raw);
  }
};

export interface Usage {
  /** Prompt tokens, including tokens served from the cache but not cache writes. */
  inputTokens: number;
  outputTokens: number;
  /** Of inputTokens, how many came from the prompt cache. */
  cachedInputTokens?: number;
  /** Tokens written into the prompt cache; billed separately from inputTokens. */
  cacheWriteTokens?: number;
}

export type ProviderEvent =
  | { type: "text_delta"; text: string }
  /**
   * Model-internal reasoning that is not part of the reply (DeepSeek
   * `reasoning_content`, Anthropic extended thinking). UI may show it as an
   * activity signal; it must never be stored as assistant text.
   */
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | ({ type: "usage" } & Usage)
  | { type: "done"; stopReason: StopReason };

export interface ProviderRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  maxTokens: number;
  signal: AbortSignal;
}

export interface Provider {
  readonly id: string;
  stream(req: ProviderRequest): AsyncIterable<ProviderEvent>;
}

export type ProviderName = "anthropic" | "openai" | "openai-compatible";

export interface ProviderConfig {
  provider: ProviderName;
  model: string;
  apiKey: string;
  baseURL?: string;
  maxTokens: number;
  /** Stable per-conversation id, sent to gateways that route/cache by session. */
  sessionId: string;
}

const DEFAULT_MODELS: Record<ProviderName, string> = {
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4.1",
  "openai-compatible": "deepseek-v4.1-flash",
};

const isProviderName = (value: string): value is ProviderName =>
  value === "anthropic" || value === "openai" || value === "openai-compatible";

const newSessionId = (): string => `ses_${randomUUID().replaceAll("-", "")}`;

export interface ProviderOverrides {
  provider?: string;
  model?: string;
  baseURL?: string;
  maxTokens?: number;
}

/**
 * Resolve provider settings with the documented precedence:
 * CLI flags -> environment -> defaults. Keys come from the environment only.
 */
export function resolveProviderConfig(
  overrides: ProviderOverrides = {},
  env: Record<string, string | undefined> = process.env,
): ProviderConfig {
  const requested = overrides.provider ?? env.VAK_PROVIDER;
  let provider: ProviderName;

  if (requested) {
    if (!isProviderName(requested)) {
      throw new Error(
        `Unknown provider "${requested}". Use one of: anthropic, openai, openai-compatible.`,
      );
    }
    provider = requested;
  } else if (env.ANTHROPIC_API_KEY) {
    provider = "anthropic";
  } else if (env.VAK_API_KEY) {
    provider = "openai-compatible";
  } else {
    provider = "openai";
  }

  // Provider-specific settings only come from that provider's variables: a
  // gateway URL or key in the environment must not hijack an explicit provider.
  const compatible = provider === "openai-compatible";
  const apiKey =
    provider === "anthropic"
      ? env.ANTHROPIC_API_KEY
      : provider === "openai"
        ? env.OPENAI_API_KEY
        : (env.VAK_API_KEY ?? env.OPENAI_API_KEY);

  if (!apiKey) {
    const expected =
      provider === "anthropic"
        ? "ANTHROPIC_API_KEY"
        : provider === "openai"
          ? "OPENAI_API_KEY"
          : "VAK_API_KEY or OPENAI_API_KEY";
    throw new Error(
      `No API key for provider "${provider}". Set ${expected} in your environment (see .env.example).`,
    );
  }

  const model =
    overrides.model ?? (compatible ? env.VAK_MODEL : undefined) ?? DEFAULT_MODELS[provider];
  const baseURL = overrides.baseURL ?? (compatible ? env.VAK_BASE_URL : undefined);
  const maxTokens = overrides.maxTokens ?? Number(env.VAK_MAX_TOKENS ?? 4096);

  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    throw new Error("maxTokens must be a positive number.");
  }

  return { provider, model, apiKey, baseURL: baseURL || undefined, maxTokens, sessionId: newSessionId() };
}

export function createProvider(config: ProviderConfig): Provider {
  if (config.provider === "anthropic") {
    return new AnthropicProvider(config);
  }
  return new OpenAIProvider(config);
}
