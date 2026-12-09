// Path handling shared by the file tools. Everything the agent touches must
// resolve inside the project root. The first check is lexical, then the path is
// canonicalized (following symlinks through the deepest existing ancestor) so a
// link cannot be used to reach outside the root.
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && (rel.startsWith("..") || isAbsolute(rel));
}

/** Containment check for two already-canonical paths. */
export function isInsidePath(root: string, target: string): boolean {
  return !isOutside(root, target);
}

/**
 * Real path of `target`, resolving the deepest part that exists and keeping the
 * rest as written. A missing file still gets its existing ancestors checked.
 */
async function canonicalize(target: string): Promise<string> {
  const tail: string[] = [];
  let current = target;

  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = dirname(current);
      if (parent === current) return target;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Resolve `path` against the project root and refuse anything that leaves it,
 * lexically or through a symlink. Returns the lexical path so displays stay
 * readable; the canonical path is what was checked.
 */
export async function resolveInside(root: string, path: string): Promise<string> {
  const target = resolve(root, path);
  if (isOutside(root, target)) {
    throw new Error(`Path escapes the project root: ${path}`);
  }

  const canonicalRoot = await canonicalize(root);
  const canonicalTarget = await canonicalize(target);
  if (isOutside(canonicalRoot, canonicalTarget)) {
    throw new Error(`Path escapes the project root through a symlink: ${path}`);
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

/** Templates that document env vars and are safe to read. */
const ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const SECRET_NAMES = [/^\.npmrc$/i, /^\.netrc$/i, /^\.pgpass$/i, /^id_(rsa|ed25519|ecdsa|dsa)$/i];
const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks"];

/**
 * Files that usually hold credentials. Reading them would copy secrets into the
 * model's context, so they are blocked unless the user opts in.
 */
export function isSensitivePath(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (name === ".env") return true;
  if (name.startsWith(".env.") && !ENV_TEMPLATES.has(name)) return true;
  if (SECRET_NAMES.some((pattern) => pattern.test(name))) return true;
  return SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** Canonical form of a directory, for repeated containment checks. */
export { canonicalize as canonicalPath };
