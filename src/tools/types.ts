// Tool contract. Tools validate their own input with zod and never throw for
// expected failures: a bad path or a missing file is a result with isError, so
// the model can read it and correct itself.
import type { z } from "zod";

export interface ToolContext {
  /** Project root that file tools are confined to. */
  root: string;
  /** Aborted when the user cancels; long-running tools should honour it. */
  signal: AbortSignal;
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
  run(input: z.output<S>, ctx: ToolContext): Promise<ToolResult>;
}

export type AnyTool = Tool<z.ZodType>;
