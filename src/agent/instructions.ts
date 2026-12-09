// Project instructions: AGENT.md is read once at startup and appended to the
// system prompt, the same way other coding agents pick up repository conventions.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** Checked in order; the first file with content wins. */
export const INSTRUCTION_FILES = ["AGENT.md", ".vaakya/AGENT.md"] as const;
export const MAX_INSTRUCTION_BYTES = 32 * 1024;

export interface Instructions {
  /** Path as written in the system prompt, relative to the project root. */
  path: string;
  text: string;
}

/**
 * Load AGENT.md from the project root. Missing or unreadable files are not an
 * error: most repositories do not have one.
 */
export async function loadInstructions(
  root: string = process.cwd(),
): Promise<Instructions | undefined> {
  for (const relative of INSTRUCTION_FILES) {
    let raw: string;
    try {
      raw = await readFile(join(root, relative), "utf8");
    } catch {
      continue;
    }

    // Truncate by bytes, not characters: the cap is about prompt size.
    const bytes = Buffer.from(raw, "utf8");
    const text =
      bytes.length > MAX_INSTRUCTION_BYTES
        ? bytes.subarray(0, MAX_INSTRUCTION_BYTES).toString("utf8")
        : raw;

    const trimmed = text.trim();
    if (trimmed) return { path: relative, text: trimmed };
  }
  return undefined;
}

/** Wrap instructions so the model knows where they came from and how to weigh them. */
export const renderInstructions = (instructions: Instructions): string =>
  `Project instructions from ${instructions.path} (follow them unless the user says otherwise):\n\n${instructions.text}`;
