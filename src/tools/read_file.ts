// Read a text file with line numbers, optionally a slice of it.
import { readFile, stat } from "node:fs/promises";
import { z } from "zod";
import { isSensitivePath, resolveInside } from "./paths";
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

/** Whole-file reads must fit in memory comfortably; slices may be larger. */
const MAX_BYTES = 512 * 1024;
const MAX_SLICE_BYTES = 8 * 1024 * 1024;
const DEFAULT_LIMIT = 2000;

export const readFileTool: Tool<typeof readFileSchema> = {
  name: "read_file",
  description:
    "Read a UTF-8 text file and return it with line numbers. Use offset/limit to page through large files.",
  schema: readFileSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const target = await resolveInside(ctx.root, input.path);

    if (!ctx.allowSecrets && isSensitivePath(input.path)) {
      return {
        content: `${input.path} looks like a secret file. Reads are blocked by default; the user can pass --allow-secrets to inspect it.`,
        isError: true,
      };
    }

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

    const sliced = input.offset !== undefined || input.limit !== undefined;
    if (size > MAX_SLICE_BYTES) {
      return {
        content: `${input.path} is too large to open (${Math.round(size / 1024 / 1024)} MB, limit ${MAX_SLICE_BYTES / 1024 / 1024} MB). Use grep to find what you need.`,
        isError: true,
      };
    }
    if (size > MAX_BYTES && !sliced) {
      return {
        content: `${input.path} is too large (${Math.round(size / 1024)} KB, limit ${MAX_BYTES / 1024} KB). Pass offset and limit to read a slice.`,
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
