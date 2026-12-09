// Replace an exact snippet in a file. Exact matching keeps edits honest: a
// match that is missing or ambiguous is an error the model must look at, not a
// guess that corrupts the file.
import { readFile, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { describeEdit } from "./diff";
import { displayPath, resolveInside } from "./paths";
import type { Tool, ToolContext, ToolResult } from "./types";

export const editFileSchema = z.object({
  path: z.string().describe("File to edit, relative to the project root."),
  old_string: z.string().describe("Exact text to replace. Must appear exactly once unless replace_all is set."),
  new_string: z.string().describe("Replacement text."),
  replace_all: z.boolean().optional().describe("Replace every occurrence instead of exactly one."),
});

interface PreparedEdit {
  target: string;
  display: string;
  before: string;
  oldString: string;
  newString: string;
  occurrences: number;
  updated: string;
}

type Prepared = { ok: true; edit: PreparedEdit } | { ok: false; result: ToolResult };

const countOccurrences = (content: string, snippet: string): number =>
  content.split(snippet).length - 1;

/** Read the file, resolve line endings, and check the match — without writing. */
async function prepareEdit(
  input: z.output<typeof editFileSchema>,
  ctx: ToolContext,
): Promise<Prepared> {
  const target = await resolveInside(ctx.root, input.path);
  const display = displayPath(ctx.root, target);

  try {
    if ((await stat(target)).isDirectory()) {
      return { ok: false, result: { content: `${display} is a directory, not a file.`, isError: true } };
    }
  } catch {
    return { ok: false, result: { content: `File not found: ${display}`, isError: true } };
  }

  const before = await readFile(target, "utf8");
  if (before.includes("\0")) {
    return { ok: false, result: { content: `${display} looks like a binary file.`, isError: true } };
  }
  if (input.old_string === "") {
    return {
      ok: false,
      result: {
        content: "old_string must not be empty. Use write_file to replace a whole file.",
        isError: true,
      },
    };
  }

  // Models send \n; Windows checkouts use \r\n. Retry the snippet with the
  // file's line endings before declaring the match missing.
  let oldString = input.old_string;
  let newString = input.new_string;
  if (!before.includes(oldString) && before.includes("\r\n")) {
    const crlfOld = oldString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
    if (before.includes(crlfOld)) {
      oldString = crlfOld;
      newString = newString.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
    }
  }

  const occurrences = countOccurrences(before, oldString);
  if (occurrences === 0) {
    return {
      ok: false,
      result: {
        content: `old_string was not found in ${display}. Read the file again and copy the exact text.`,
        isError: true,
      },
    };
  }
  if (occurrences > 1 && !input.replace_all) {
    return {
      ok: false,
      result: {
        content: `old_string appears ${occurrences} times in ${display}. Include more surrounding context, or set replace_all.`,
        isError: true,
      },
    };
  }

  return {
    ok: true,
    edit: {
      target,
      display,
      before,
      oldString,
      newString,
      occurrences,
      updated: before.split(oldString).join(newString),
    },
  };
}

export const editFileTool: Tool<typeof editFileSchema> = {
  name: "edit_file",
  description:
    "Replace an exact snippet in a file. Include enough surrounding context for old_string to appear exactly once. Fails without changing the file if the snippet is missing or ambiguous.",
  schema: editFileSchema,
  mutating: true,
  async preview(input, ctx): Promise<string | undefined> {
    const prepared = await prepareEdit(input, ctx);
    if (!prepared.ok) return undefined;
    const { before, oldString, newString, occurrences } = prepared.edit;
    const diff = describeEdit(before, oldString, newString, input.replace_all === true);
    return occurrences > 1 ? `(replaces ${occurrences} occurrences)\n${diff}` : diff;
  },
  async run(input, ctx: ToolContext): Promise<ToolResult> {
    const prepared = await prepareEdit(input, ctx);
    if (!prepared.ok) return prepared.result;

    const { target, display, occurrences, updated } = prepared.edit;
    await writeFile(target, updated, "utf8");

    const replaced = input.replace_all ? occurrences : 1;
    return {
      content: `Edited ${display} (replaced ${replaced} occurrence${replaced === 1 ? "" : "s"}).`,
    };
  },
};
