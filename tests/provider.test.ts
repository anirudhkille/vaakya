import { describe, expect, test } from "bun:test";
import { resolveProviderConfig } from "../src/agent/provider";

describe("resolveProviderConfig", () => {
  test("throws a helpful error when no key is set", () => {
    expect(() => resolveProviderConfig({}, {})).toThrow(/No API key/);
  });

  test("infers anthropic from ANTHROPIC_API_KEY", () => {
    const config = resolveProviderConfig({}, { ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(config.provider).toBe("anthropic");
    expect(config.apiKey).toBe("sk-ant-test");
    expect(config.model).toBe("claude-sonnet-4-5");
  });

  test("infers openai-compatible from VAK_API_KEY", () => {
    const config = resolveProviderConfig({}, { VAK_API_KEY: "test-key" });
    expect(config.provider).toBe("openai-compatible");
    expect(config.apiKey).toBe("test-key");
  });

  test("a CLI provider overrides the environment", () => {
    const config = resolveProviderConfig(
      { provider: "openai" },
      { VAK_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "a", OPENAI_API_KEY: "b" },
    );
    expect(config.provider).toBe("openai");
    expect(config.apiKey).toBe("b");
  });

  test("reads model, base URL, and max tokens from the environment", () => {
    const config = resolveProviderConfig(
      {},
      {
        VAK_API_KEY: "k",
        VAK_MODEL: "some-model",
        VAK_BASE_URL: "https://example.test/v1",
        VAK_MAX_TOKENS: "512",
      },
    );
    expect(config.model).toBe("some-model");
    expect(config.baseURL).toBe("https://example.test/v1");
    expect(config.maxTokens).toBe(512);
  });

  test("CLI flags win over environment values", () => {
    const config = resolveProviderConfig(
      { model: "flag-model", baseURL: "https://flag.test", maxTokens: 64 },
      { VAK_API_KEY: "k", VAK_MODEL: "env-model", VAK_BASE_URL: "https://env.test" },
    );
    expect(config.model).toBe("flag-model");
    expect(config.baseURL).toBe("https://flag.test");
    expect(config.maxTokens).toBe(64);
  });

  test("uses the OpenAI key, not the gateway key, for an explicit openai provider", () => {
    const config = resolveProviderConfig(
      { provider: "openai" },
      {
        OPENAI_API_KEY: "sk-openai",
        VAK_API_KEY: "gateway-key",
        VAK_BASE_URL: "https://gateway.test/v1",
        VAK_MODEL: "gateway-model",
      },
    );
    expect(config.apiKey).toBe("sk-openai");
    expect(config.baseURL).toBeUndefined();
    expect(config.model).toBe("gpt-4.1");
  });

  test("rejects an unknown provider", () => {
    expect(() => resolveProviderConfig({ provider: "nope" }, { VAK_API_KEY: "k" })).toThrow(
      /Unknown provider/,
    );
  });

  test("rejects a non-positive max token count", () => {
    expect(() =>
      resolveProviderConfig({}, { VAK_API_KEY: "k", VAK_MAX_TOKENS: "0" }),
    ).toThrow(/positive number/);
  });
});
