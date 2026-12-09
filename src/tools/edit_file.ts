// Replace an exact snippet in a file. Exact matching keeps edits honest: a
// match that is missing or ambiguous is an error the model must look at, not a
// guess that corrupts the file.
import { readFile, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { displayPath, resolveInside } from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const editFileSchema = z.object({
  path: z.string().describe("File to edit, relative to the project root."),
  old_string: z.string().describe("Exact text to replace. Must appear exactly once unless replace_all is set."),
  new_string: z.string().describe("Replacement text."),
  replace_all: z.boolean().optional().describe("Replace every occurrence instead of exactly one."),
});

const countOccurrences = (content: string, snippet: string): number =>
  content.split(snippet).length - 1;

export const editFileTool: Tool<typeof editFileSchema> = {
  name: "edit_file",
  description:
    "Replace an exact snippet in a file. Include enough surrounding context for old_string to appear exactly once. Fails without changing the file if the snippet is missing or ambiguous.",
  schema: editFileSchema,
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const target = resolveInside(ctx.root, input.path);
    const display = displayPath(ctx.root, target);

    try {
      if ((await stat(target)).isDirectory()) {
        return { content: `${display} is a directory, not a file.`, isError: true };
      }
    } catch {
      return { content: `File not found: ${display}`, isError: true };
    }

    const raw = await readFile(target, "utf8");
    if (raw.includes("\0")) {
      return { content: `${display} looks like a binary file.`, isError: true };
    }
    if (input.old_string === "") {
      return { content: "old_string must not be empty. Use write_file to replace a whole file.", isError: true };
    }

    // Models send \n; Windows checkouts use \r\n. Retry the snippet with the
    // file's line endings before declaring the match missing.
    let oldString = input.old_string;
    let newString = input.new_string;
    if (!raw.includes(oldString) && raw.includes("\r\n")) {
      const crlfOld = oldString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      if (raw.includes(crlfOld)) {
        oldString = crlfOld;
        newString = newString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      }
    }

    const occurrences = countOccurrences(raw, oldString);
    if (occurrences === 0) {
      return {
        content: `old_string was not found in ${display}. Read the file again and copy the exact text.`,
        isError: true,
      };
    }
    if (occurrences > 1 && !input.replace_all) {
      return {
        content: `old_string appears ${occurrences} times in ${display}. Include more surrounding context, or set replace_all.`,
        isError: true,
      };
    }

    const updated = raw.split(oldString).join(newString);
    await writeFile(target, updated, "utf8");

    const replaced = input.replace_all ? occurrences : 1;
    return {
      content: `Edited ${display} (replaced ${replaced} occurrence${replaced === 1 ? "" : "s"}).`,
    };
  },
};
