// One short label for a tool call, shared by the CLI and the approval prompt.
const MAX = 80;

export function summarizeInput(input: unknown): string {
  if (typeof input !== "object" || input === null) return "";
  const fields = input as Record<string, unknown>;
  for (const key of ["command", "path", "pattern"]) {
    const value = fields[key];
    if (typeof value === "string" && value) return clip(value);
  }
  const json = JSON.stringify(input);
  return json ? clip(json) : "";
}

function clip(text: string): string {
  return text.length <= MAX ? text : `${text.slice(0, MAX - 1)}…`;
}
