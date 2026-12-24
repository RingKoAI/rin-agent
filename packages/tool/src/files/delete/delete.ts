import { rmSync, statSync } from "node:fs";
import type { ToolDefinition, ToolResult } from "../../registry.ts";
import { resolveWorkspacePath } from "../path.ts";

export interface DeleteFileInput {
  readonly path: string;
  readonly recursive?: boolean;
}

export function deleteWorkspacePath(
  workspace: string,
  targetPath: string,
  recursive = false,
): ToolResult {
  const resolved = resolveWorkspacePath(workspace, targetPath);
  const root = resolveWorkspacePath(workspace, ".");
  if (resolved === root) {
    return { ok: false, output: "", error: "Refusing to delete the workspace root directory." };
  }
  const stat = statSync(resolved);
  if (stat.isDirectory() && !recursive) {
    return {
      ok: false,
      output: "",
      error: `Target "${targetPath}" is a directory; pass recursive=true to delete it.`,
    };
  }
  rmSync(resolved, { recursive, force: false });
  return { ok: true, output: `Deleted ${targetPath}.`, data: { path: resolved } };
}

export const deleteFileTool: ToolDefinition<DeleteFileInput> = {
  name: "file_delete",
  description: "Delete a file or directory inside the active workspace.",
  riskLevel: "write",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, recursive: { type: "boolean" } },
    required: ["path"],
  },
  async execute(input, ctx) {
    return deleteWorkspacePath(ctx.workspace, input.path, input.recursive === true);
  },
};
