// Path handling shared by the file tools. Everything the agent touches must
// resolve inside the project root. This check is lexical; symlinks that point
// outside the root are closed in Phase 4.
import { isAbsolute, relative, resolve, sep } from "node:path";

export function resolveInside(root: string, path: string): string {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) {
    throw new Error(`Path escapes the project root: ${path}`);
  }
  return target;
}

/** Path as the model should see it: relative to the root, forward slashes. */
export function displayPath(root: string, target: string): string {
  const rel = relative(root, target);
  return rel === "" ? "." : rel.split(sep).join("/");
}

/** Glob patterns are matched under the root, so they must stay under it too. */
export function assertRelativePattern(pattern: string): void {
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
    throw new Error(
      `Pattern must be relative to the project root and stay inside it: ${pattern}`,
    );
  }
}

/** Directories the agent should never crawl. */
export const IGNORED_DIRS = ["node_modules/**", "**/node_modules/**", ".git/**", "**/.git/**"];

/** Belt-and-braces filter for runtimes whose glob does not honour `exclude`. */
export function isIgnoredPath(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((segment) => segment === "node_modules" || segment === ".git");
}
