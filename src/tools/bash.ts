// Run a shell command in the project root. Output is clipped head-and-tail so a
// noisy build cannot flood the context window.
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { resolveInside } from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const bashSchema = z.object({
  command: z.string().describe("Shell command to run (cmd.exe on Windows, /bin/sh elsewhere)."),
  cwd: z.string().optional().describe("Working directory, relative to the project root."),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(600_000)
    .optional()
    .describe("Kill the command after this many milliseconds (default 120000)."),
});

const execAsync = promisify(exec);

const MAX_OUTPUT = 30_000;
const HEAD = 20_000;
const TAIL = 8_000;
const DEFAULT_TIMEOUT = 120_000;

function clip(text: string): string {
  if (text.length <= MAX_OUTPUT) return text;
  const dropped = text.length - HEAD - TAIL;
  return `${text.slice(0, HEAD)}\n… [${dropped} characters truncated] …\n${text.slice(-TAIL)}`;
}

function combine(stdout: string, stderr: string): string {
  return [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
}

export const bashTool: Tool<typeof bashSchema> = {
  name: "bash",
  description:
    "Run a shell command in the project root and return its combined output. Prefer the file tools for reading and editing; use this for builds, tests, and git. A timeout kills the shell itself; processes it started may survive.",
  schema: bashSchema,
  mutating: true,
  preview(input): string | undefined {
    return `$ ${input.command}${input.cwd ? `  (in ${input.cwd})` : ""}`;
  },
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const cwd = await resolveInside(ctx.root, input.cwd ?? ".");
    const timeout = input.timeout_ms ?? DEFAULT_TIMEOUT;

    try {
      const { stdout, stderr } = await execAsync(input.command, {
        cwd,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        signal: ctx.signal,
        windowsHide: true,
      });
      return { content: clip(combine(stdout, stderr)) || "(no output)" };
    } catch (error) {
      if (ctx.signal.aborted) throw error;

      const failure = error as {
        code?: number | string;
        killed?: boolean;
        signal?: string;
        stdout?: string;
        stderr?: string;
        message: string;
      };
      const output = clip(combine(failure.stdout ?? "", failure.stderr ?? ""));

      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return {
          content: `${output ? `${output}\n\n` : ""}(output exceeded the 10 MB buffer; narrow the command)`,
          isError: true,
        };
      }

      if (failure.killed || failure.signal === "SIGTERM") {
        return {
          content: `${output ? `${output}\n\n` : ""}(command timed out after ${timeout} ms)`,
          isError: true,
        };
      }

      const code = failure.code ?? "unknown";
      return {
        content: `${output ? `${output}\n\n` : ""}(exit code ${code})`,
        isError: true,
      };
    }
  },
};
