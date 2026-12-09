// Read a text file with line numbers, optionally a slice of it.
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { Tool, ToolContext, ToolResult } from "./types";

export const readFileSchema = z.object({
  path: z.string().describe("File path, relative to the project root or absolute inside it."),
  offset: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("1-based line number to start reading from."),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Maximum number of lines to return (default 2000)."),
});

const MAX_BYTES = 512 * 1024;
const DEFAULT_LIMIT = 2000;

/** Lexical containment check; symlinks are resolved in the Phase 4 path jail. */
function resolveInside(root: string, path: string): string {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) {
    throw new Error(`Path escapes the project root: ${path}`);
  }
  return target;
}

export const readFileTool: Tool<typeof readFileSchema> = {
  name: "read_file",
  description:
    "Read a UTF-8 text file and return it with line numbers. Use offset/limit to page through large files.",
  schema: readFileSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const target = resolveInside(ctx.root, input.path);

    let size: number;
    try {
      const info = await stat(target);
      if (info.isDirectory()) {
        return {
          content: `${input.path} is a directory. Use list_dir to see its contents.`,
          isError: true,
        };
      }
      size = info.size;
    } catch {
      return { content: `File not found: ${input.path}`, isError: true };
    }

    if (size > MAX_BYTES) {
      return {
        content: `${input.path} is too large (${Math.round(size / 1024)} KB, limit ${MAX_BYTES / 1024} KB). Read it in slices with offset/limit, or use grep to search it.`,
        isError: true,
      };
    }

    const raw = await readFile(target, "utf8");
    if (raw.includes("\0")) {
      return { content: `${input.path} looks like a binary file.`, isError: true };
    }
    if (raw === "") {
      return { content: `(empty file: ${input.path})` };
    }

    const lines = raw.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();

    const start = (input.offset ?? 1) - 1;
    const limit = input.limit ?? DEFAULT_LIMIT;
    if (start >= lines.length) {
      return {
        content: `Offset ${input.offset} is past the end of ${input.path} (${lines.length} lines).`,
        isError: true,
      };
    }

    const end = Math.min(lines.length, start + limit);
    const width = String(end).length;
    const numbered = lines
      .slice(start, end)
      .map((line, index) => `${String(start + index + 1).padStart(width)}\t${line}`)
      .join("\n");

    const shown = end - start;
    if (start > 0 || end < lines.length) {
      const range = `lines ${start + 1}-${end} of ${lines.length}`;
      const more =
        end < lines.length ? ` Use offset=${end + 1} to continue.` : "";
      return { content: `${numbered}\n\n(${range}, ${shown} shown.${more})` };
    }
    return { content: numbered };
  },
};
