import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ToolDefinition, ToolResult } from "../../registry.ts";
import { resolveWorkspacePath } from "../path.ts";

export const DEFAULT_TREE_DEPTH = 4;
export const MAX_TREE_DEPTH = 12;
export const MAX_TREE_ENTRIES = 1_000;

const DEFAULT_IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "target"]);

export interface TreeInput {
  readonly path?: string;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly includeHidden?: boolean;
}

export interface TreeEntry {
  readonly path: string;
  readonly kind: "dir" | "file" | "symlink";
  readonly depth: number;
}

export interface TreeResult {
  readonly root: string;
  readonly entries: readonly TreeEntry[];
  readonly truncated: boolean;
}

export function buildWorkspaceTree(workspace: string, input: TreeInput = {}): TreeResult {
  const maxDepth = input.maxDepth ?? DEFAULT_TREE_DEPTH;
  const maxEntries = input.maxEntries ?? MAX_TREE_ENTRIES;
  if (!Number.isInteger(maxDepth) || maxDepth < 0 || maxDepth > MAX_TREE_DEPTH) {
    throw new RangeError(`maxDepth must be an integer between 0 and ${MAX_TREE_DEPTH}.`);
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_TREE_ENTRIES) {
    throw new RangeError(`maxEntries must be an integer between 1 and ${MAX_TREE_ENTRIES}.`);
  }

  const root = resolveWorkspacePath(workspace, input.path ?? ".");
  const rootStat = statSync(root);
  if (!rootStat.isDirectory()) {
    throw new RangeError(`Target "${input.path ?? "."}" is not a directory.`);
  }

  const entries: TreeEntry[] = [];
  let truncated = false;

  const walk = (directory: string, depth: number): void => {
    if (depth > maxDepth || truncated) return;
    const raw = readdirSync(directory, { withFileTypes: true }).sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const dirent of raw) {
      if (!input.includeHidden && dirent.name.startsWith(".")) continue;
      if (dirent.isDirectory() && DEFAULT_IGNORED_DIRS.has(dirent.name)) continue;
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const fullPath = join(directory, dirent.name);
      const relPath = relative(root, fullPath).replace(/\\/g, "/");
      const kind: TreeEntry["kind"] = dirent.isSymbolicLink()
        ? "symlink"
        : dirent.isDirectory()
          ? "dir"
          : "file";
      entries.push({ path: relPath, kind, depth });
      if (kind === "dir" && depth < maxDepth) {
        walk(fullPath, depth + 1);
      }
    }
  };

  walk(root, 1);
  return { root, entries, truncated };
}

export const treeTool: ToolDefinition<TreeInput> = {
  name: "file_tree",
  description: "List a bounded directory tree inside the active workspace.",
  riskLevel: "read",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      maxDepth: { type: "number" },
      maxEntries: { type: "number" },
      includeHidden: { type: "boolean" },
    },
  },
  async execute(input, ctx): Promise<ToolResult> {
    const result = buildWorkspaceTree(ctx.workspace, input);
    const lines = result.entries.map((entry) => {
      const indent = "  ".repeat(entry.depth - 1);
      const suffix = entry.kind === "dir" ? "/" : entry.kind === "symlink" ? "@" : "";
      return `${indent}${entry.path}${suffix}`;
    });
    if (result.truncated) lines.push("... (truncated)");
    return { ok: true, output: lines.join("\n"), data: result };
  },
};
