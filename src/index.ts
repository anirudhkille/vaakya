#!/usr/bin/env node
import { stdin, stdout } from "node:process";
import { Command } from "commander";
import pkg from "../package.json";
import { Context } from "./agent/context";
import { loadInstructions, renderInstructions } from "./agent/instructions";
import type { Instructions } from "./agent/instructions";
import { runTurn } from "./agent/loop";
import { createProvider, resolveProviderConfig } from "./agent/provider";
import type { Provider, ProviderConfig, Usage } from "./agent/provider";
import {
  estimateCost,
  formatCost,
  formatTokens,
  historyTokens,
  pricingFor,
  subtractUsage,
} from "./agent/usage";
import type { ApprovalRequest, Approver, PermissionMode } from "./permissions/permissions";
import { createDefaultRegistry } from "./tools/registry";
import type { ToolRegistry } from "./tools/registry";
import { summarizeInput } from "./tools/summary";
import { LineReader } from "./ui/input";

const VERSION = pkg.version;
const DEFAULT_CONTEXT_WINDOW = 200_000;
/** Compact once history fills this share of the window. */
const COMPACT_AT = 0.8;
const DEFAULT_SYSTEM =
  "You are vaakya, a coding agent in the user's terminal. Be concise and practical. " +
  "Use your tools to check facts in the repository instead of guessing.";
const PLAN_SYSTEM =
  "You are in plan mode: read the repository, then propose a concrete plan. " +
  "You cannot edit files or run commands, so do not try; say what you would change and why.";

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
  contextWindow?: number;
  agentMd?: boolean;
  allowSecrets?: boolean;
  yes?: boolean;
  plan?: boolean;
}

interface ChatOptions {
  ctx: Context;
  provider: Provider;
  config: ProviderConfig;
  tools: ToolRegistry;
  approver: Approver;
  mode: PermissionMode;
  /** Project instructions already folded into ctx.system. */
  instructions?: Instructions;
  contextWindow: number;
  /** Let read tools inspect .env and key material. */
  allowSecrets: boolean;
}

const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** Cumulative tokens, cost, and how full the context window is. */
function describeUsage(ctx: Context, window: number, model: string): string {
  const usage = ctx.usage;
  const cached = usage.cachedInputTokens ?? 0;
  const part: string[] = [`${formatTokens(usage.inputTokens)} in`];
  if (cached > 0) part.push(`${formatTokens(cached)} cached`);
  if ((usage.cacheWriteTokens ?? 0) > 0) {
    part.push(`${formatTokens(usage.cacheWriteTokens ?? 0)} cache writes`);
  }
  part.push(`${formatTokens(usage.outputTokens)} out`);

  const cost = estimateCost(usage, pricingFor(model));
  if (cost !== undefined) part.push(formatCost(cost));

  const used = historyTokens(ctx.messages, ctx.system);
  const percent = window > 0 ? Math.min(100, Math.round((used / window) * 100)) : 0;
  return `${part.join(" · ")}\ncontext ~${formatTokens(used)} / ${formatTokens(window)} tokens (${percent}%)`;
}

/**
 * Ask before anything mutates the workspace. `a` allows the rest of the session;
 * without a terminal (piped stdin, CI) the answer is no unless --yes was passed.
 */
function createApprover(reader: LineReader, mode: PermissionMode): Approver {
  let always = mode === "allow";
  const interactive = Boolean(stdin.isTTY && stdout.isTTY);

  return async (request: ApprovalRequest): Promise<boolean> => {
    if (always) return true;
    if (!interactive) {
      console.log(
        red(`✗ ${request.tool}: needs approval, but stdin is not a terminal. Pass --yes to allow.`),
      );
      return false;
    }
    if (request.preview) {
      for (const line of request.preview.split("\n")) console.log(dim(`  ${line}`));
    }
    stdout.write(cyan("  allow? [y/N/a] "));
    const answer = (await reader.next(request.signal))?.trim().toLowerCase() ?? "";
    if (answer === "a" || answer === "all") {
      always = true;
      console.log(dim("  allowing changes for the rest of this session"));
      return true;
    }
    return answer === "y" || answer === "yes";
  };
}

/** The turn currently streaming, if any — Ctrl+C aborts it instead of exiting. */
let activeTurn: AbortController | null = null;

/** Run one turn; false means it did not complete cleanly. */
async function turn(input: string, options: ChatOptions): Promise<boolean> {
  const { ctx, provider, config, tools, approver, contextWindow } = options;
  const controller = new AbortController();
  activeTurn = controller;
  const usageBefore: Usage = { ...ctx.usage };
  let ok = true;

  let wroteText = false;
  let announcedThinking = false;
  const interactive = Boolean(stdout.isTTY);
  const note = (text: string) => {
    if (wroteText) {
      stdout.write("\n");
      wroteText = false;
    }
    console.log(dim(text));
  };

  try {
    const result = await runTurn(ctx, input, {
      provider,
      model: config.model,
      maxTokens: config.maxTokens,
      signal: controller.signal,
      tools,
      toolContext: {
        root: process.cwd(),
        signal: controller.signal,
        approve: approver,
        allowSecrets: options.allowSecrets,
      },
      compact: { limit: Math.floor(contextWindow * COMPACT_AT), keepTurns: 2 },
      onText: (delta) => {
        wroteText = true;
        stdout.write(delta);
      },
      onReasoning: () => {
        // Reasoning models can think for many seconds before any visible text.
        // Say so once, on a terminal, instead of looking stalled.
        if (announcedThinking || wroteText || !interactive) return;
        announcedThinking = true;
        stdout.write(`\r\x1b[2K${dim("thinking…")}\n`);
      },
      onToolStart: ({ name, input }) => {
        if (wroteText) {
          stdout.write("\n");
          wroteText = false;
        }
        const label = summarizeInput(input);
        console.log(dim(`● ${name}${label ? ` ${label}` : ""}`));
      },
      onToolEnd: ({ name, result }) => {
        if (!result.isError) return;
        const firstLine = result.content.split("\n")[0] ?? "";
        console.log(red(`✗ ${name}: ${truncate(firstLine, 120)}`));
      },
      onCompaction: ({ before, after }) => {
        note(`compacted ${formatTokens(before)} → ${formatTokens(after)} tokens of context`);
      },
      onWarning: (message) => note(`! ${message}`),
    });
    if (wroteText) stdout.write("\n");
    if (result.error) {
      console.error(dim(result.error));
      ok = false;
    }
    if (result.stopReason === "max_tokens") {
      if (result.text.trim()) {
        console.error(dim("(response hit the max token limit)"));
      } else {
        console.error(
          red(
            `The model spent its entire ${config.maxTokens}-token budget on reasoning before writing any text. ` +
              "Raise --max-tokens or choose a model without a reasoning pass.",
          ),
        );
        ok = false;
      }
    }

    const delta = subtractUsage(ctx.usage, usageBefore);
    if (delta.inputTokens > 0 || delta.outputTokens > 0) {
      const cached = delta.cachedInputTokens ?? 0;
      const parts = [
        cached > 0
          ? `${formatTokens(delta.inputTokens)} in (${formatTokens(cached)} cached)`
          : `${formatTokens(delta.inputTokens)} in`,
        `${formatTokens(delta.outputTokens)} out`,
      ];
      const cost = estimateCost(delta, pricingFor(config.model));
      if (cost !== undefined) parts.push(formatCost(cost));
      console.log(dim(parts.join(" · ")));
    }
  } catch (error) {
    if (wroteText) stdout.write("\n");
    console.error(red(describeError(error)));
    ok = false;
  } finally {
    activeTurn = null;
  }
  return ok;
}

async function chat(options: ChatOptions, reader: LineReader): Promise<void> {
  const { ctx, config } = options;

  const onSigint = () => {
    if (activeTurn) activeTurn.abort();
    else reader.close();
  };

  const source = options.instructions ? ` · ${options.instructions.path}` : "";
  console.log(dim(`vaakya ${VERSION} · ${config.provider}/${config.model}${source}`));
  console.log(dim("type /exit to quit, /clear to reset, /cost for usage"));
  process.on("SIGINT", onSigint);

  try {
    stdout.write(cyan("› "));
    for (;;) {
      const line = await reader.next();
      if (line === null) break;

      const input = line.trim();
      if (input === "/exit" || input === "/quit") break;
      if (input === "/clear") {
        ctx.clear();
        console.log(dim("conversation cleared"));
      } else if (input === "/cost" || input === "/usage") {
        console.log(dim(describeUsage(ctx, options.contextWindow, config.model)));
      } else if (input) {
        await turn(input, options);
      }

      stdout.write(cyan("› "));
    }
    stdout.write("\n");
  } finally {
    process.off("SIGINT", onSigint);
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
    .option("--max-tokens <n>", "max output tokens", Number)
    .option("--context-window <n>", "context window in tokens", Number)
    .option("--no-agent-md", "ignore AGENT.md project instructions")
    .option("--allow-secrets", "let read_file and grep read .env and key files")
    .option("-y, --yes", "allow file edits and commands without asking")
    .option("--plan", "read-only: inspect and propose a plan, change nothing");

  program.parse();
  const opts = program.opts<CliOptions>();

  if (opts.plan && opts.yes) {
    console.error(red("Choose one: --plan changes nothing, --yes changes everything."));
    process.exitCode = 1;
    return;
  }
  const mode: PermissionMode = opts.plan ? "plan" : opts.yes ? "allow" : "ask";

  const contextWindow =
    opts.contextWindow ?? Number(process.env.VAK_CONTEXT_WINDOW ?? DEFAULT_CONTEXT_WINDOW);
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    console.error(red("--context-window must be a positive number of tokens."));
    process.exitCode = 1;
    return;
  }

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

  const instructions = opts.agentMd === false ? undefined : await loadInstructions();
  const system = [
    opts.system ?? DEFAULT_SYSTEM,
    mode === "plan" ? PLAN_SYSTEM : "",
    instructions ? renderInstructions(instructions) : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const reader = new LineReader(stdin, stdout, Boolean(stdout.isTTY));
  const options: ChatOptions = {
    ctx: new Context(system),
    provider: createProvider(config),
    config,
    tools: createDefaultRegistry({ readOnly: mode === "plan" }),
    approver: createApprover(reader, mode),
    mode,
    ...(instructions ? { instructions } : {}),
    contextWindow,
    allowSecrets: opts.allowSecrets === true,
  };

  try {
    const prompt = program.args[0];
    if (mode === "plan") console.log(dim("plan mode: read-only, nothing will be changed"));
    if (prompt) {
      const onSigint = () => activeTurn?.abort();
      process.on("SIGINT", onSigint);
      let ok = false;
      try {
        ok = await turn(prompt, options);
      } finally {
        process.off("SIGINT", onSigint);
      }
      process.exitCode = ok ? 0 : 1;
      return;
    }

    await chat(options, reader);
  } finally {
    reader.close();
  }
}

main().catch((error) => {
  console.error(red(describeError(error)));
  process.exitCode = 1;
});
