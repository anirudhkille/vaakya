// Search file contents by regular expression. Implemented in-process so the
// agent does not depend on ripgrep being installed.
import { readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { glob } from "node:fs/promises";
import { z } from "zod";
import {
  assertRelativePattern,
  IGNORED_DIRS,
  isIgnoredPath,
  isInsidePath,
  isSensitivePath,
  resolveInside,
} from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const grepSchema = z.object({
  pattern: z.string().describe("Regular expression to search for in each line."),
  path: z.string().optional().describe("Directory to search from. Defaults to the root."),
  glob: z
    .string()
    .optional()
    .describe("Only search files matching this glob, e.g. **/*.ts. Defaults to every file."),
  ignore_case: z.boolean().optional().describe("Match case-insensitively."),
  literal: z.boolean().optional().describe("Treat the pattern as plain text instead of a regex."),
  limit: z
    .number()
    .int()
    .positive()
    .max(500)
    .optional()
    .describe("Maximum number of matching lines to return (default 100)."),
});

const DEFAULT_LIMIT = 100;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 300;
const MAX_FILES = 5000;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const grepTool: Tool<typeof grepSchema> = {
  name: "grep",
  description:
    "Search file contents with a regular expression and return path:line: text. Narrow the search with glob (e.g. **/*.ts) instead of grepping everything.",
  schema: grepSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const base = await resolveInside(ctx.root, input.path ?? ".");
    // Links inside the tree must not lead the search outside it.
    const realBase = await realpath(base).catch(() => base);

    let regex: RegExp;
    try {
      regex = new RegExp(
        input.literal ? escapeRegExp(input.pattern) : input.pattern,
        input.ignore_case ? "i" : "",
      );
    } catch (error) {
      return {
        content: `Invalid regular expression: ${(error as Error).message}`,
        isError: true,
      };
    }

    const filePattern = input.glob ?? "**/*";
    assertRelativePattern(filePattern);

    const limit = input.limit ?? DEFAULT_LIMIT;
    const matches: string[] = [];
    let files = 0;
    let skippedSecrets = 0;
    let exhaustedFiles = false;

    for await (const entry of glob(filePattern, { cwd: base, exclude: IGNORED_DIRS })) {
      if (ctx.signal.aborted) break;
      if (matches.length >= limit) break;
      if (isIgnoredPath(entry)) continue;
      if (++files > MAX_FILES) {
        exhaustedFiles = true;
        break;
      }

      const target = join(base, entry);
      const real = await realpath(target).catch(() => undefined);
      if (!real || !isInsidePath(realBase, real)) continue;
      if (!ctx.allowSecrets && isSensitivePath(entry)) {
        skippedSecrets += 1;
        continue;
      }
      let size: number;
      try {
        const info = await stat(target);
        if (!info.isFile()) continue;
        size = info.size;
      } catch {
        continue;
      }
      if (size > MAX_FILE_BYTES) continue;

      let raw: string;
      try {
        raw = await readFile(target, "utf8");
      } catch {
        continue;
      }
      if (raw.includes("\0")) continue;

      const display = entry.split("\\").join("/");
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? "";
        if (!regex.test(line)) continue;
        matches.push(`${display}:${i + 1}: ${line.trimEnd().slice(0, MAX_LINE_CHARS)}`);
        if (matches.length >= limit) break;
      }
    }

    const scope = input.glob ? `${input.glob}` : "all files";
    const secretNote =
      skippedSecrets > 0 ? ` (skipped ${skippedSecrets} secret-looking file${skippedSecrets === 1 ? "" : "s"})` : "";
    if (matches.length === 0) {
      const note = exhaustedFiles ? " (search stopped after 5000 files)" : "";
      return { content: `No matches for ${input.pattern} in ${scope}.${note}${secretNote}` };
    }

    if (matches.length >= limit) {
      matches.push(`… (stopped after ${limit} matches; narrow the pattern or raise limit)`);
    }
    return { content: matches.join("\n") + (secretNote ? `\n…${secretNote}` : "") };
  },
};
