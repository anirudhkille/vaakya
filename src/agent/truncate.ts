// Clip text that goes into the model's context. Tool output is the main source
// of bloat: a single wide file can cost more tokens than the whole conversation.

export interface ClipOptions {
  /** Total characters kept, head plus tail. */
  maxChars?: number;
  /** Characters kept from the start; the remainder comes from the end. */
  headChars?: number;
}

export const DEFAULT_MAX_CHARS = 24_000;
const DEFAULT_HEAD_CHARS = 16_000;

/**
 * Keep the beginning and the end of a long result, where the useful parts
 * usually are: the first lines and the final error or summary.
 */
export function clipText(
  text: string,
  { maxChars = DEFAULT_MAX_CHARS, headChars = DEFAULT_HEAD_CHARS }: ClipOptions = {},
): string {
  if (text.length <= maxChars) return text;

  const head = Math.min(headChars, maxChars);
  const tail = Math.max(0, maxChars - head);
  const omitted = text.length - head - tail;
  const note = `\n… [${omitted.toLocaleString("en-US")} characters truncated; ask for a smaller range] …\n`;

  return `${text.slice(0, head)}${note}${tail > 0 ? text.slice(-tail) : ""}`;
}
