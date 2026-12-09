// Tool registry: names tools, exposes their JSON Schemas to providers, and
// runs them with validation. Every failure is reported as an is_error result so
// the model can recover instead of the whole turn blowing up.
import { z } from "zod";
import { INVALID_TOOL_INPUT, type ToolSpec } from "../agent/provider";
import { bashTool } from "./bash";
import { summarizeInput } from "./summary";
import { editFileTool } from "./edit_file";
import { globTool } from "./glob";
import { grepTool } from "./grep";
import { listDirTool } from "./list_dir";
import { readFileTool } from "./read_file";
import type { AnyTool, ToolContext, ToolResult } from "./types";
import { writeFileTool } from "./write_file";

export const toSpec = (tool: AnyTool): ToolSpec => {
  const inputSchema = z.toJSONSchema(tool.schema, {
    io: "input",
    target: "draft-7",
  }) as Record<string, unknown>;
  delete inputSchema.$schema;
  return { name: tool.name, description: tool.description, inputSchema };
};

export class ToolRegistry {
  private readonly tools = new Map<string, AnyTool>();

  constructor(tools: AnyTool[] = []) {
    for (const tool of tools) {
      if (this.tools.has(tool.name)) {
        throw new Error(`Duplicate tool name: ${tool.name}`);
      }
      this.tools.set(tool.name, tool);
    }
  }

  get size(): number {
    return this.tools.size;
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map(toSpec);
  }

  async execute(name: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        content: `Unknown tool "${name}". Available tools: ${this.names().join(", ") || "(none)"}.`,
        isError: true,
      };
    }

    if (typeof input === "object" && input !== null && INVALID_TOOL_INPUT in input) {
      const raw = String((input as Record<string, unknown>)[INVALID_TOOL_INPUT]);
      return {
        content: `Could not parse the arguments for ${name} as JSON: ${raw}`,
        isError: true,
      };
    }

    const parsed = tool.schema.safeParse(input ?? {});
    if (!parsed.success) {
      return {
        content: `Invalid input for ${name}:\n${z.prettifyError(parsed.error)}`,
        isError: true,
      };
    }

    if (tool.mutating) {
      if (!ctx.approve) {
        return {
          content: `Permission denied: ${name} changes the workspace, and this session cannot ask for approval.`,
          isError: true,
        };
      }
      let preview: string | undefined;
      try {
        preview = await tool.preview?.(parsed.data as never, ctx);
      } catch {
        preview = undefined;
      }
      const approved = await ctx.approve({
        tool: name,
        summary: summarizeInput(parsed.data),
        preview,
        signal: ctx.signal,
      });
      if (!approved) {
        return {
          content: `The user denied permission to run ${name}. Do not retry the same action; ask them how they want to proceed.`,
          isError: true,
        };
      }
    }

    try {
      return await tool.run(parsed.data as never, ctx);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return {
        content: `${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      };
    }
  }
}

/** Tools that only read the workspace. */
export const READ_ONLY_TOOLS: AnyTool[] = [readFileTool, listDirTool, globTool, grepTool];

/** Tools that write files or run commands, and therefore need approval. */
export const MUTATING_TOOLS: AnyTool[] = [writeFileTool, editFileTool, bashTool];

export interface RegistryOptions {
  /** Plan mode: advertise only the read-only tools. */
  readOnly?: boolean;
}

/** Tools available to the agent by default. */
export const createDefaultRegistry = ({ readOnly = false }: RegistryOptions = {}): ToolRegistry =>
  new ToolRegistry(readOnly ? [...READ_ONLY_TOOLS] : [...READ_ONLY_TOOLS, ...MUTATING_TOOLS]);
