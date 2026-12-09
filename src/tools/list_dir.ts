// List one directory, directories first, so the model can orient itself.
import { readdir } from "node:fs/promises";
import { z } from "zod";
import { resolveInside } from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const listDirSchema = z.object({
  path: z
    .string()
    .optional()
    .describe("Directory to list, relative to the project root. Defaults to the root itself."),
});

const MAX_ENTRIES = 500;

export const listDirTool: Tool<typeof listDirSchema> = {
  name: "list_dir",
  description:
    "List the entries in a directory. Directories are shown with a trailing slash. Use this before guessing at file names.",
  schema: listDirSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const path = input.path ?? ".";
    const target = await resolveInside(ctx.root, path);

    let entries;
    try {
      entries = await readdir(target, { withFileTypes: true });
    } catch (error) {
      const code = (error as { code?: string }).code;
      return {
        content:
          code === "ENOENT"
            ? `Directory not found: ${path}`
            : code === "ENOTDIR"
              ? `${path} is a file, not a directory. Use read_file.`
              : `Could not list ${path}: ${(error as Error).message}`,
        isError: true,
      };
    }

    if (entries.length === 0) {
      return { content: `(empty directory: ${path})` };
    }

    const label = (entry: (typeof entries)[number]) =>
      entry.isDirectory() ? `${entry.name}/` : entry.name;
    const sorted = entries
      .map((entry) => ({ name: label(entry), isDir: entry.isDirectory() }))
      .sort((a, b) =>
        a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
      );

    const shown = sorted.slice(0, MAX_ENTRIES).map((entry) => entry.name);
    if (sorted.length > MAX_ENTRIES) {
      const hidden = sorted.length - MAX_ENTRIES;
      shown.push(`… (${hidden} more entries, ${MAX_ENTRIES} of ${sorted.length} shown)`);
    }

    return { content: shown.join("\n") };
  },
};
