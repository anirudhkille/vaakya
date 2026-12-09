import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INVALID_TOOL_INPUT } from "../src/agent/provider";
import { ToolRegistry, toSpec } from "../src/tools/registry";
import { bashTool } from "../src/tools/bash";
import { editFileTool } from "../src/tools/edit_file";
import { globTool } from "../src/tools/glob";
import { grepTool } from "../src/tools/grep";
import { listDirTool } from "../src/tools/list_dir";
import { readFileTool } from "../src/tools/read_file";
import { writeFileTool } from "../src/tools/write_file";
import type { ToolContext } from "../src/tools/types";

const workspace = (): { root: string; ctx: ToolContext; cleanup: () => void } => {
  const root = mkdtempSync(join(tmpdir(), "vaakya-"));
  return {
    root,
    ctx: {
      root,
      signal: new AbortController().signal,
      approve: async () => true,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
};

describe("read_file", () => {
  test("returns numbered lines and slices with offset/limit", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\nfour\n");
      const registry = new ToolRegistry([readFileTool]);

      const all = await registry.execute("read_file", { path: "a.txt" }, ctx);
      expect(all.isError).toBeUndefined();
      expect(all.content).toBe("1\tone\n2\ttwo\n3\tthree\n4\tfour");

      const slice = await registry.execute(
        "read_file",
        { path: "a.txt", offset: 2, limit: 2 },
        ctx,
      );
      expect(slice.content).toContain("2\ttwo\n3\tthree");
      expect(slice.content).toContain("(lines 2-3 of 4, 2 shown. Use offset=4 to continue.)");
    } finally {
      cleanup();
    }
  });

  test("reports missing files, directories, binaries, and escape attempts", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
      const registry = new ToolRegistry([readFileTool]);

      expect((await registry.execute("read_file", { path: "nope.txt" }, ctx)).isError).toBe(true);
      expect((await registry.execute("read_file", { path: "sub" }, ctx)).content).toContain(
        "is a directory",
      );
      expect((await registry.execute("read_file", { path: "bin.dat" }, ctx)).content).toContain(
        "binary",
      );
      expect((await registry.execute("read_file", { path: "../outside.txt" }, ctx)).content).toContain(
        "escapes the project root",
      );
    } finally {
      cleanup();
    }
  });

  test("rejects invalid input with a readable message", async () => {
    const { ctx, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([readFileTool]);
      const result = await registry.execute("read_file", {}, ctx);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Invalid input for read_file");
    } finally {
      cleanup();
    }
  });

  test("slices files that are larger than the whole-file limit", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      const lines = Array.from({ length: 60_000 }, (_, index) => `line ${index + 1}`);
      writeFileSync(join(root, "big.txt"), lines.join("\n"));
      const registry = new ToolRegistry([readFileTool]);

      const whole = await registry.execute("read_file", { path: "big.txt" }, ctx);
      expect(whole.isError).toBe(true);
      expect(whole.content).toContain("Pass offset and limit");

      const slice = await registry.execute(
        "read_file",
        { path: "big.txt", offset: 100, limit: 3 },
        ctx,
      );
      expect(slice.isError).toBeUndefined();
      expect(slice.content).toContain("100\tline 100");
      expect(slice.content).toContain("line 102");
      expect(slice.content).toContain("Use offset=103 to continue.");
    } finally {
      cleanup();
    }
  });

  test("blocks secret-looking files unless the session allows them", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, ".env"), "VAK_API_KEY=super-secret\n");
      writeFileSync(join(root, ".env.example"), "VAK_API_KEY=\n");
      const registry = new ToolRegistry([readFileTool]);

      const blocked = await registry.execute("read_file", { path: ".env" }, ctx);
      expect(blocked.isError).toBe(true);
      expect(blocked.content).toContain("secret file");

      const example = await registry.execute("read_file", { path: ".env.example" }, ctx);
      expect(example.isError).toBeUndefined();

      const allowed = await registry.execute("read_file", { path: ".env" }, {
        ...ctx,
        allowSecrets: true,
      });
      expect(allowed.content).toContain("super-secret");
    } finally {
      cleanup();
    }
  });
});

describe("list_dir", () => {
  test("lists directories first, and explains file and missing paths", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, "empty"));
      writeFileSync(join(root, "b.txt"), "b");
      writeFileSync(join(root, "a.txt"), "a");
      const registry = new ToolRegistry([listDirTool]);

      const result = await registry.execute("list_dir", {}, ctx);
      expect(result.isError).toBeUndefined();
      expect(result.content.split("\n")).toEqual(["empty/", "src/", "a.txt", "b.txt"]);

      expect((await registry.execute("list_dir", { path: "empty" }, ctx)).content).toContain(
        "(empty directory: empty)",
      );
      expect((await registry.execute("list_dir", { path: "a.txt" }, ctx)).content).toContain(
        "is a file, not a directory",
      );
      expect((await registry.execute("list_dir", { path: "nope" }, ctx)).content).toContain(
        "Directory not found",
      );
    } finally {
      cleanup();
    }
  });
});

describe("glob", () => {
  test("matches patterns, skips vendor directories, and rejects escapes", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      mkdirSync(join(root, "src", "nested"), { recursive: true });
      mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(root, "src", "a.ts"), "");
      writeFileSync(join(root, "src", "nested", "b.ts"), "");
      writeFileSync(join(root, "src", "c.js"), "");
      writeFileSync(join(root, "node_modules", "pkg", "d.ts"), "");
      const registry = new ToolRegistry([globTool]);

      const ts = await registry.execute("glob", { pattern: "**/*.ts" }, ctx);
      expect(ts.content.split("\n")).toEqual(["src/a.ts", "src/nested/b.ts"]);

      const js = await registry.execute("glob", { pattern: "**/*.js" }, ctx);
      expect(js.content).toBe("src/c.js");

      const scoped = await registry.execute("glob", { pattern: "**/*.ts", path: "src/nested" }, ctx);
      expect(scoped.content).toBe("b.ts");

      expect((await registry.execute("glob", { pattern: "**/*.md" }, ctx)).content).toContain(
        "No files matched",
      );
      expect((await registry.execute("glob", { pattern: "../**/*" }, ctx)).content).toContain(
        "relative to the project root",
      );
    } finally {
      cleanup();
    }
  });
});

describe("grep", () => {
  test("finds matching lines with paths and line numbers", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, "a.ts"), "const x = 1;\nfunction hello() {}\n");
      writeFileSync(join(root, "b.md"), "hello world\nHELLO again\n");
      const registry = new ToolRegistry([grepTool]);

      const matches = await registry.execute("grep", { pattern: "hello" }, ctx);
      expect(matches.content).toContain("a.ts:2: function hello() {}");
      expect(matches.content).toContain("b.md:1: hello world");
      expect(matches.content).not.toContain("b.md:2");

      const insensitive = await registry.execute(
        "grep",
        { pattern: "hello", ignore_case: true },
        ctx,
      );
      expect(insensitive.content).toContain("b.md:2: HELLO again");

      const scoped = await registry.execute("grep", { pattern: "hello", glob: "**/*.ts" }, ctx);
      expect(scoped.content).toContain("a.ts:2");
      expect(scoped.content).not.toContain("b.md");

      const literal = await registry.execute(
        "grep",
        { pattern: "const x = 1;", literal: true },
        ctx,
      );
      expect(literal.content).toContain("a.ts:1");

      expect((await registry.execute("grep", { pattern: "zzz" }, ctx)).content).toContain(
        "No matches",
      );
      const invalid = await registry.execute("grep", { pattern: "(" }, ctx);
      expect(invalid.isError).toBe(true);
      expect(invalid.content).toContain("Invalid regular expression");
    } finally {
      cleanup();
    }
  });

  test("skips secret files unless the session allows them", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, "private.pem"), "TOKEN=super-secret\n");
      writeFileSync(join(root, "app.ts"), "const token = 1;\n");
      const registry = new ToolRegistry([grepTool]);

      const hidden = await registry.execute("grep", { pattern: "super-secret", literal: true }, ctx);
      expect(hidden.content).toContain("No matches");
      expect(hidden.content).toContain("skipped 1 secret-looking file");

      const allowed = await registry.execute("grep", { pattern: "super-secret", literal: true }, {
        ...ctx,
        allowSecrets: true,
      });
      expect(allowed.content).toContain("private.pem:1:");
      expect(allowed.content).toContain("super-secret");
    } finally {
      cleanup();
    }
  });

  test("does not read through a link that leaves the root", async () => {
    const { root, ctx, cleanup } = workspace();
    const outside = mkdtempSync(join(tmpdir(), "vaakya-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "TOKEN=super-secret\n");
      try {
        symlinkSync(outside, join(root, "leak"), "junction");
      } catch {
        return; // no symlink permission on this machine; nothing to test
      }
      const registry = new ToolRegistry([grepTool]);
      const result = await registry.execute("grep", { pattern: "TOKEN=", literal: true }, ctx);
      expect(result.content).toContain("No matches");
    } finally {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("write_file", () => {
  test("creates missing directories and reports overwrites", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([writeFileTool]);

      const created = await registry.execute(
        "write_file",
        { path: "nested/deep/x.txt", content: "one\ntwo\n" },
        ctx,
      );
      expect(created.isError).toBeUndefined();
      expect(created.content).toBe("Created nested/deep/x.txt (2 lines, 8 bytes).");
      expect(readFileSync(join(root, "nested", "deep", "x.txt"), "utf8")).toBe("one\ntwo\n");

      const overwritten = await registry.execute(
        "write_file",
        { path: "nested/deep/x.txt", content: "changed" },
        ctx,
      );
      expect(overwritten.content).toContain("Overwrote nested/deep/x.txt");

      mkdirSync(join(root, "adir"));
      expect(
        (await registry.execute("write_file", { path: "adir", content: "x" }, ctx)).content,
      ).toContain("is a directory");
      expect(
        (await registry.execute("write_file", { path: "../escape.txt", content: "x" }, ctx)).content,
      ).toContain("escapes the project root");
    } finally {
      cleanup();
    }
  });
});

describe("edit_file", () => {
  test("replaces a unique snippet and refuses missing or ambiguous ones", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, "e.txt"), "alpha\nbeta\ngamma\n");
      const registry = new ToolRegistry([editFileTool]);

      const edited = await registry.execute(
        "edit_file",
        { path: "e.txt", old_string: "beta", new_string: "BETA" },
        ctx,
      );
      expect(edited.content).toBe("Edited e.txt (replaced 1 occurrence).");
      expect(readFileSync(join(root, "e.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n");

      const missing = await registry.execute(
        "edit_file",
        { path: "e.txt", old_string: "delta", new_string: "x" },
        ctx,
      );
      expect(missing.isError).toBe(true);
      expect(missing.content).toContain("was not found");

      writeFileSync(join(root, "dup.txt"), "x\nx\n");
      const ambiguous = await registry.execute(
        "edit_file",
        { path: "dup.txt", old_string: "x", new_string: "y" },
        ctx,
      );
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content).toContain("appears 2 times");

      const all = await registry.execute(
        "edit_file",
        { path: "dup.txt", old_string: "x", new_string: "y", replace_all: true },
        ctx,
      );
      expect(all.content).toContain("replaced 2 occurrences");
      expect(readFileSync(join(root, "dup.txt"), "utf8")).toBe("y\ny\n");
    } finally {
      cleanup();
    }
  });

  test("matches CRLF files when the model sends LF", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      writeFileSync(join(root, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n");
      const registry = new ToolRegistry([editFileTool]);

      const edited = await registry.execute(
        "edit_file",
        { path: "crlf.txt", old_string: "alpha\nbeta", new_string: "ALPHA\nBETA" },
        ctx,
      );
      expect(edited.isError).toBeUndefined();
      expect(readFileSync(join(root, "crlf.txt"), "utf8")).toBe("ALPHA\r\nBETA\r\ngamma\r\n");
    } finally {
      cleanup();
    }
  });
});

describe("bash", () => {
  test("runs commands in the root and reports exit codes", async () => {
    const { root, ctx, cleanup } = workspace();
    try {
      mkdirSync(join(root, "sub"));
      const registry = new ToolRegistry([bashTool]);

      const ok = await registry.execute("bash", { command: "echo vaakya-ok" }, ctx);
      expect(ok.isError).toBeUndefined();
      expect(ok.content).toContain("vaakya-ok");

      const failed = await registry.execute("bash", { command: "exit 3" }, ctx);
      expect(failed.isError).toBe(true);
      expect(failed.content).toContain("exit code 3");

      const cwd = await registry.execute(
        "bash",
        { command: `node -p "process.cwd()"`, cwd: "sub" },
        ctx,
      );
      expect(cwd.content.trim().endsWith("sub")).toBe(true);
    } finally {
      cleanup();
    }
  });
});

describe("ToolRegistry", () => {
  test("exposes a JSON schema without the draft meta key", () => {
    const spec = toSpec(readFileTool);
    expect(spec.name).toBe("read_file");
    expect(spec.inputSchema.type).toBe("object");
    expect(spec.inputSchema).not.toHaveProperty("$schema");
    expect(spec.inputSchema.required).toEqual(["path"]);
  });

  test("unknown tools and malformed JSON become error results", async () => {
    const { ctx, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([readFileTool]);

      const unknown = await registry.execute("nope", {}, ctx);
      expect(unknown.isError).toBe(true);
      expect(unknown.content).toContain('Unknown tool "nope"');
      expect(unknown.content).toContain("read_file");

      const malformed = await registry.execute(
        "read_file",
        { [INVALID_TOOL_INPUT]: "{path:" },
        ctx,
      );
      expect(malformed.isError).toBe(true);
      expect(malformed.content).toContain("Could not parse");
    } finally {
      cleanup();
    }
  });
});
