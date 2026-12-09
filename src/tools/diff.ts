// Diff previews for the approval prompt. Edits replace a contiguous snippet, so
// a line hunk around each match is enough — this is not a general diff engine.
const CONTEXT = 2;
const MAX_LINES = 60;

/** `@@` hunk around every occurrence of a replaced snippet. */
export function describeEdit(
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): string {
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const lines = before.split(eol);
  const oldLines = oldString.split(/\r?\n/);
  const newLines = newString === "" ? [] : newString.split(/\r?\n/);

  const hunks: string[] = [];
  let lastShownEnd = -1;
  let budget = MAX_LINES;

  for (let offset = before.indexOf(oldString); offset !== -1; ) {
    if (!replaceAll && hunks.length === 1) break;
    const line = before.slice(0, offset).split("\n").length - 1;
    const start = Math.max(0, line - CONTEXT);
    const end = Math.min(lines.length, line + oldLines.length + CONTEXT);

    if (start > lastShownEnd) {
      const body: string[] = [`@@ ${start + 1} @@`];
      body.push(...lines.slice(start, Math.max(start, line)).map((text) => ` ${text}`));
      body.push(...oldLines.map((text) => `-${text}`));
      body.push(...newLines.map((text) => `+${text}`));
      body.push(...lines.slice(line + oldLines.length, end).map((text) => ` ${text}`));
      if (body.length > budget) {
        hunks.push("… (preview truncated)");
        break;
      }
      budget -= body.length;
      hunks.push(body.join("\n"));
      lastShownEnd = end;
    }

    offset = before.indexOf(oldString, offset + oldString.length);
    if (hunks.length >= 5 && replaceAll) {
      hunks.push("… (more occurrences)");
      break;
    }
  }

  return hunks.join("\n");
}

/** First lines of a freshly written file, marked as additions. */
export function describeWrite(content: string): string {
  if (content === "") return "(empty file)";
  const lines = content.split(/\r?\n/);
  const shown = lines.slice(0, 30).map((text) => `+${text}`);
  if (lines.length > 30) shown.push(`… (${lines.length - 30} more lines)`);
  return shown.join("\n");
}
