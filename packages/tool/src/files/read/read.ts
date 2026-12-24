import { readFileSync, statSync } from "node:fs";
import type { ToolDefinition, ToolResult } from "../../registry.ts";
import { resolveWorkspacePath } from "../path.ts";

export const MAX_READ_BYTES = 1024 * 1024;

export interface ReadFileInput {
  readonly path: string;
}

export function readWorkspaceFile(workspace: string, filePath: string): ToolResult {
  const resolved = resolveWorkspacePath(workspace, filePath);
  const stat = statSync(resolved);
  if (!stat.isFile()) {
    return { ok: false, output: "", error: `Target "${filePath}" is not a regular file.` };
  }
  if (stat.size > MAX_READ_BYTES) {
    return {
      ok: false,
      output: "",
      error: `File "${filePath}" exceeds ${MAX_READ_BYTES} bytes limit.`,
    };
  }
  const content = readFileSync(resolved, "utf8");
  return { ok: true, output: content, data: { path: resolved, bytes: stat.size } };
}

export const readFileTool: ToolDefinition<ReadFileInput> = {
  name: "file_read",
  description: "Read a UTF-8 file inside the active workspace.",
  riskLevel: "read",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
  async execute(input, ctx) {
    return readWorkspaceFile(ctx.workspace, input.path);
  },
};
