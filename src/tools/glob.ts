// Find files by glob pattern. This is how the model explores a repo it has not
// read yet, so results are sorted and capped instead of dumped.
import { glob, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  assertRelativePattern,
  IGNORED_DIRS,
  isIgnoredPath,
  isInsidePath,
  resolveInside,
} from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const globSchema = z.object({
  pattern: z
    .string()
    .describe("Glob pattern relative to the project root, e.g. src/**/*.ts or **/*.json."),
  path: z.string().optional().describe("Directory to search from. Defaults to the root."),
  limit: z
    .number()
    .int()
    .positive()
    .max(1000)
    .optional()
    .describe("Maximum number of paths to return (default 200)."),
});

const DEFAULT_LIMIT = 200;
/** Stop walking once this many paths were collected, so a huge tree stays cheap. */
const MAX_SCAN = 5000;

export const globTool: Tool<typeof globSchema> = {
  name: "glob",
  description:
    "Find files by glob pattern (e.g. src/**/*.ts). node_modules and .git are skipped. Prefer this over listing directories recursively.",
  schema: globSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const base = await resolveInside(ctx.root, input.path ?? ".");
    assertRelativePattern(input.pattern);

    const limit = input.limit ?? DEFAULT_LIMIT;
    const realBase = await realpath(base).catch(() => base);
    const matches: string[] = [];
    let capped = false;

    for await (const entry of glob(input.pattern, { cwd: base, exclude: IGNORED_DIRS })) {
      if (matches.length >= MAX_SCAN) {
        capped = true;
        break;
      }
      const path = entry.split("\\").join("/");
      if (isIgnoredPath(path)) continue;
      // A link inside the tree must not make the listing reach outside it.
      const real = await realpath(join(base, entry)).catch(() => undefined);
      if (!real || !isInsidePath(realBase, real)) continue;
      matches.push(path);
    }

    if (matches.length === 0) {
      return { content: `No files matched ${input.pattern}.` };
    }

    matches.sort((a, b) => a.localeCompare(b));
    const shown = matches.slice(0, limit);
    if (matches.length > limit) {
      shown.push(
        `… (showing ${limit} of ${matches.length}${capped ? "+" : ""} matches; narrow the pattern or raise limit)`,
      );
    }
    return { content: shown.join("\n") };
  },
};
