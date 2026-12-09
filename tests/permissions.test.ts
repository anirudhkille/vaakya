import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalRequest } from "../src/permissions/permissions";
import { bashTool } from "../src/tools/bash";
import { editFileTool } from "../src/tools/edit_file";
import { readFileTool } from "../src/tools/read_file";
import { ToolRegistry, createDefaultRegistry } from "../src/tools/registry";
import type { ToolContext } from "../src/tools/types";
import { writeFileTool } from "../src/tools/write_file";

const workspace = () => {
  const root = mkdtempSync(join(tmpdir(), "vaakya-perm-"));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  return { root, cleanup };
};

const ctxWith = (root: string, approve?: ToolContext["approve"]): ToolContext => ({
  root,
  signal: new AbortController().signal,
  approve,
});

describe("permission gate", () => {
  test("refuses mutating tools when the session cannot ask", async () => {
    const { root, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([writeFileTool]);
      const result = await registry.execute("write_file", { path: "a.txt", content: "x" }, ctxWith(root));

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Permission denied");
      expect(existsSync(join(root, "a.txt"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("a denied request changes nothing", async () => {
    const { root, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([writeFileTool]);
      const result = await registry.execute(
        "write_file",
        { path: "a.txt", content: "x" },
        ctxWith(root, async () => false),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("denied permission");
      expect(existsSync(join(root, "a.txt"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("an approved request runs and reports what it will do", async () => {
    const { root, cleanup } = workspace();
    try {
      writeFileSync(join(root, "a.txt"), "one two\n");
      const registry = new ToolRegistry([editFileTool, writeFileTool]);
      const seen: ApprovalRequest[] = [];

      const result = await registry.execute(
        "edit_file",
        { path: "a.txt", old_string: "one two", new_string: "three two" },
        ctxWith(root, async (request) => {
          seen.push(request);
          return true;
        }),
      );

      expect(result.isError).toBeUndefined();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.tool).toBe("edit_file");
      expect(seen[0]?.summary).toBe("a.txt");
      expect(seen[0]?.preview).toContain("-one two");
      expect(seen[0]?.preview).toContain("+three two");
    } finally {
      cleanup();
    }
  });

  test("an overwrite preview says how much will be replaced", async () => {
    const { root, cleanup } = workspace();
    try {
      writeFileSync(join(root, "a.txt"), "one\ntwo\nthree\n");
      const registry = new ToolRegistry([writeFileTool]);
      let preview: string | undefined;

      await registry.execute(
        "write_file",
        { path: "a.txt", content: "new\n" },
        ctxWith(root, async (request) => {
          preview = request.preview;
          return true;
        }),
      );

      expect(preview).toContain("overwrites 3 lines");
      expect(preview).toContain("+new");
    } finally {
      cleanup();
    }
  });

  test("read-only tools never ask", async () => {
    const { root, cleanup } = workspace();
    try {
      writeFileSync(join(root, "a.txt"), "hello\n");
      let asked = 0;
      const registry = new ToolRegistry([readFileTool]);
      const result = await registry.execute(
        "read_file",
        { path: "a.txt" },
        ctxWith(root, async () => {
          asked += 1;
          return false;
        }),
      );

      expect(result.isError).toBeUndefined();
      expect(asked).toBe(0);
    } finally {
      cleanup();
    }
  });

  test("bash shows the command before asking", async () => {
    const { root, cleanup } = workspace();
    try {
      const registry = new ToolRegistry([bashTool]);
      let preview: string | undefined;
      const result = await registry.execute(
        "bash",
        { command: "echo hi" },
        ctxWith(root, async (request) => {
          preview = request.preview;
          return true;
        }),
      );

      expect(result.content).toContain("hi");
      expect(preview).toContain("$ echo hi");
    } finally {
      cleanup();
    }
  });
});

describe("plan mode", () => {
  test("advertises only read-only tools", async () => {
    const registry = createDefaultRegistry({ readOnly: true });
    expect(registry.names()).toEqual(["read_file", "list_dir", "glob", "grep"]);

    const { root, cleanup } = workspace();
    try {
      const result = await registry.execute("write_file", { path: "a.txt", content: "x" }, ctxWith(root));
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Unknown tool");
    } finally {
      cleanup();
    }
  });

  test("the default registry still has every tool", () => {
    expect(createDefaultRegistry().names()).toEqual([
      "read_file",
      "list_dir",
      "glob",
      "grep",
      "write_file",
      "edit_file",
      "bash",
    ]);
  });
});

describe("symlinked paths", () => {
  test("a link pointing outside the root is refused", async () => {
    const { root, cleanup } = workspace();
    const outside = mkdtempSync(join(tmpdir(), "vaakya-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "secret\n");
      try {
        symlinkSync(outside, join(root, "link"), "junction");
      } catch {
        return; // no symlink permission on this machine; nothing to test
      }

      const registry = new ToolRegistry([readFileTool, writeFileTool]);
      const read = await registry.execute("read_file", { path: "link/secret.txt" }, ctxWith(root));
      expect(read.isError).toBe(true);
      expect(read.content).toContain("symlink");

      const write = await registry.execute(
        "write_file",
        { path: "link/planted.txt", content: "x" },
        ctxWith(root, async () => true),
      );
      expect(write.isError).toBe(true);
      expect(existsSync(join(outside, "planted.txt"))).toBe(false);
    } finally {
      cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
