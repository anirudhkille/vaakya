// Tool contract. Tools validate their own input with zod and never throw for
// expected failures: a bad path or a missing file is a result with isError, so
// the model can read it and correct itself.
import type { z } from "zod";
import type { Approver } from "../permissions/permissions";

export interface ToolContext {
  /** Project root that file tools are confined to. */
  root: string;
  /** Aborted when the user cancels; long-running tools should honour it. */
  signal: AbortSignal;
  /** Required to run mutating tools; called before they touch the workspace. */
  approve?: Approver;
  /** Allow reading files that look like credentials (off by default). */
  allowSecrets?: boolean;
}

export interface ToolResult {
  /** Text handed back to the model. */
  content: string;
  isError?: boolean;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  /** Source of truth for both validation and the JSON Schema sent to providers. */
  schema: S;
  /** True for tools that write files or run commands; they need approval. */
  mutating?: boolean;
  /** Diff or command preview shown to the user before approval. */
  preview?(input: z.output<S>, ctx: ToolContext): string | undefined | Promise<string | undefined>;
  run(input: z.output<S>, ctx: ToolContext): Promise<ToolResult>;
}

export type AnyTool = Tool<z.ZodType>;
