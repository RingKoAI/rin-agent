import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import type { ToolDefinition, ToolResult } from "../../registry.ts";
import { resolveWorkspacePath } from "../path.ts";

export const MAX_WRITE_BYTES = 4 * 1024 * 1024;

export interface WriteFileInput {
  readonly path: string;
  readonly content: string;
}

export function writeWorkspaceFile(
  workspace: string,
  filePath: string,
  content: string,
): ToolResult {
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    return {
      ok: false,
      output: "",
      error: `Content for "${filePath}" exceeds ${MAX_WRITE_BYTES} bytes limit.`,
    };
  }
  const resolved = resolveWorkspacePath(workspace, filePath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    renameSync(tempPath, resolved);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return { ok: true, output: `Wrote ${bytes} bytes to ${filePath}.`, data: { path: resolved, bytes } };
}

export const writeFileTool: ToolDefinition<WriteFileInput> = {
  name: "file_write",
  description: "Atomically write a UTF-8 file inside the active workspace.",
  riskLevel: "write",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  async execute(input, ctx) {
    return writeWorkspaceFile(ctx.workspace, input.path, input.content);
  },
};
