// Write a whole file. Parent directories are created as needed so the model
// does not have to shell out just to make a folder.
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { describeWrite } from "./diff";
import { displayPath, resolveInside } from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const writeFileSchema = z.object({
  path: z.string().describe("File path, relative to the project root."),
  content: z.string().describe("Full contents to write. This replaces the file if it exists."),
});

export const writeFileTool: Tool<typeof writeFileSchema> = {
  name: "write_file",
  description:
    "Create or replace a file with the given contents. Use edit_file for small changes to an existing file; this tool overwrites it entirely.",
  schema: writeFileSchema,
  mutating: true,
  preview(input): string | undefined {
    return describeWrite(input.content);
  },
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const target = await resolveInside(ctx.root, input.path);
    const display = displayPath(ctx.root, target);

    let existed = false;
    try {
      const info = await stat(target);
      if (info.isDirectory()) {
        return { content: `${display} is a directory, not a file.`, isError: true };
      }
      existed = true;
    } catch {
      existed = false;
    }

    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, input.content, "utf8");
    } catch (error) {
      return {
        content: `Could not write ${display}: ${(error as Error).message}`,
        isError: true,
      };
    }

    const lines =
      input.content === ""
        ? 0
        : input.content.replace(/\r?\n$/, "").split(/\r?\n/).length;
    const bytes = Buffer.byteLength(input.content, "utf8");
    return {
      content: `${existed ? "Overwrote" : "Created"} ${display} (${lines} lines, ${bytes} bytes).`,
    };
  },
};
