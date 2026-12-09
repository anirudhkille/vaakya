#!/usr/bin/env node
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Command } from "commander";
import { Context } from "./agent/context";
import { runTurn } from "./agent/loop";
import { createProvider, resolveProviderConfig } from "./agent/provider";
import type { Provider, ProviderConfig } from "./agent/provider";
import { createDefaultRegistry } from "./tools/registry";
import type { ToolRegistry } from "./tools/registry";

const VERSION = "0.0.1";
const DEFAULT_SYSTEM =
  "You are vaakya, a coding agent in the user's terminal. Be concise and practical. " +
  "Use your tools to check facts in the repository instead of guessing.";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const red = (text: string) => `\x1b[31m${text}\x1b[0m`;
const cyan = (text: string) => `\x1b[36m${text}\x1b[0m`;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "Cancelled.";
    const status = (error as { status?: number }).status;
    if (status === 401) return "Authentication failed. Check your API key.";
    if (status === 403) return "Access denied. Check your API key and model access.";
    if (status === 404) return "Model or endpoint not found. Check --model and --base-url.";
    if (status === 429) return "Rate limited. Wait a moment and try again.";
    if (status && status >= 500) return "The provider had a server error. Try again.";
    return error.message;
  }
  return String(error);
}

interface CliOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  system?: string;
  maxTokens?: number;
}

interface ChatOptions {
  ctx: Context;
  provider: Provider;
  config: ProviderConfig;
  tools: ToolRegistry;
}

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** One short label per tool call, e.g. `read_file src/index.ts`. */
function describeToolInput(input: unknown): string {
  if (typeof input === "object" && input !== null) {
    const fields = input as Record<string, unknown>;
    for (const key of ["command", "path", "pattern"]) {
      const value = fields[key];
      if (typeof value === "string" && value) return truncate(value, 80);
    }
    return truncate(JSON.stringify(input), 80);
  }
  return "";
}

/** The turn currently streaming, if any — Ctrl+C aborts it instead of exiting. */
let activeTurn: AbortController | null = null;

async function turn(
  input: string,
  { ctx, provider, config, tools }: ChatOptions,
): Promise<void> {
  const controller = new AbortController();
  activeTurn = controller;

  let wroteText = false;
  try {
    const result = await runTurn(ctx, input, {
      provider,
      model: config.model,
      maxTokens: config.maxTokens,
      signal: controller.signal,
      tools,
      toolContext: { root: process.cwd(), signal: controller.signal },
      onText: (delta) => {
        wroteText = true;
        stdout.write(delta);
      },
      onToolStart: ({ name, input }) => {
        if (wroteText) {
          stdout.write("\n");
          wroteText = false;
        }
        const label = describeToolInput(input);
        console.log(dim(`● ${name}${label ? ` ${label}` : ""}`));
      },
      onToolEnd: ({ name, result }) => {
        if (!result.isError) return;
        const firstLine = result.content.split("\n")[0] ?? "";
        console.log(red(`✗ ${name}: ${truncate(firstLine, 120)}`));
      },
    });
    if (wroteText) stdout.write("\n");
    if (result.error) console.error(dim(result.error));
    if (result.stopReason === "max_tokens") {
      console.error(dim("(response hit the max token limit)"));
    }
  } catch (error) {
    if (wroteText) stdout.write("\n");
    console.error(red(describeError(error)));
  } finally {
    activeTurn = null;
  }
}

async function chat(options: ChatOptions): Promise<void> {
  const { ctx, config } = options;
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdout.isTTY });

  const onSigint = () => {
    if (activeTurn) {
      activeTurn.abort();
    } else {
      rl.close();
    }
  };

  console.log(dim(`vaakya ${VERSION} · ${config.provider}/${config.model}`));
  console.log(dim("type /exit to quit, /clear to reset the conversation"));
  process.on("SIGINT", onSigint);

  try {
    stdout.write(cyan("› "));
    for await (const line of rl) {
      const input = line.trim();

      if (input === "/exit" || input === "/quit") break;
      if (input === "/clear") {
        ctx.clear();
        console.log(dim("conversation cleared"));
      } else if (input) {
        await turn(input, options);
      }

      stdout.write(cyan("› "));
    }
    stdout.write("\n");
  } finally {
    process.off("SIGINT", onSigint);
    rl.close();
  }
}

async function main(): Promise<void> {
  const program = new Command()
    .name("vaakya")
    .description("A coding agent for your terminal")
    .version(VERSION)
    .argument("[prompt]", "one-shot prompt; omit for interactive chat")
    .option("-p, --provider <name>", "anthropic | openai | openai-compatible")
    .option("-m, --model <id>", "model id")
    .option("--base-url <url>", "override the API base URL")
    .option("--system <prompt>", "system prompt")
    .option("--max-tokens <n>", "max output tokens", Number);

  program.parse();
  const opts = program.opts<CliOptions>();

  let config: ProviderConfig;
  try {
    config = resolveProviderConfig({
      provider: opts.provider,
      model: opts.model,
      baseURL: opts.baseUrl,
      maxTokens: opts.maxTokens,
    });
  } catch (error) {
    console.error(red(describeError(error)));
    process.exitCode = 1;
    return;
  }

  const options: ChatOptions = {
    ctx: new Context(opts.system ?? DEFAULT_SYSTEM),
    provider: createProvider(config),
    config,
    tools: createDefaultRegistry(),
  };

  const prompt = program.args[0];
  if (prompt) {
    const onSigint = () => activeTurn?.abort();
    process.on("SIGINT", onSigint);
    try {
      await turn(prompt, options);
    } finally {
      process.off("SIGINT", onSigint);
    }
    if (process.exitCode === undefined) process.exitCode = 0;
    return;
  }

  await chat(options);
}

main().catch((error) => {
  console.error(red(describeError(error)));
  process.exitCode = 1;
});
