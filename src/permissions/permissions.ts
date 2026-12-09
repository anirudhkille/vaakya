// Permission model. Read-only tools run freely; tools that change the workspace
// set `mutating` and go through an approver before they execute. The default when
// no approver is present is to refuse, so a misconfigured session fails closed.
import type { AnyTool } from "../tools/types";

export interface ApprovalRequest {
  tool: string;
  /** One short line, e.g. `src/agent/loop.ts` or `npm test`. */
  summary: string;
  /** Diff, file preview, or command line shown above the prompt. */
  preview?: string;
  /** Aborted when the user cancels the turn. */
  signal: AbortSignal;
}

export type Approver = (request: ApprovalRequest) => Promise<boolean>;

export type PermissionMode = "ask" | "allow" | "plan";

/** Tools that write files or spawn processes must be approved. */
export function toolNeedsApproval(tool: AnyTool): boolean {
  return tool.mutating === true;
}
