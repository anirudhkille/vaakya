import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INVALID_TOOL_INPUT } from "../src/agent/provider";
import { ToolRegistry, toSpec } from "../src/tools/registry";
import { readFileTool } from "../src/tools/read_file";
import type { ToolContext } from "../src/tools/types";

const workspace = (): { root: string; ctx: ToolContext; cleanup: () => void } => {
  const root = mkdtempSync(join(tmpdir(), "vaakya-"));
  return {
    root,
    ctx: { root, signal: new AbortController().signal },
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
