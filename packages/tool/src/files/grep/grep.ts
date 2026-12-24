import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ToolDefinition, ToolResult } from "../../registry.ts";
import { resolveWorkspacePath } from "../path.ts";

export const MAX_GREP_MATCHES = 200;
export const MAX_GREP_FILES = 2_000;
export const MAX_GREP_FILE_BYTES = 512 * 1024;
export const MAX_GREP_PATTERN_LENGTH = 512;

const DEFAULT_IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "target"]);

export interface GrepInput {
  readonly pattern: string;
  readonly path?: string;
  readonly regex?: boolean;
  readonly caseSensitive?: boolean;
  readonly maxMatches?: number;
}

export interface GrepMatch {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

export interface GrepResult {
  readonly matches: readonly GrepMatch[];
  readonly filesScanned: number;
  readonly truncated: boolean;
}

function buildMatcher(input: GrepInput): (line: string) => boolean {
  if (input.pattern.length === 0 || input.pattern.length > MAX_GREP_PATTERN_LENGTH) {
    throw new RangeError(
      `Grep pattern must be between 1 and ${MAX_GREP_PATTERN_LENGTH} characters.`,
    );
  }
  const caseSensitive = input.caseSensitive ?? true;
  if (input.regex) {
    const flags = caseSensitive ? "" : "i";
    const compiled = new RegExp(input.pattern, flags);
    return (line: string) => compiled.test(line);
  }
  const needle = caseSensitive ? input.pattern : input.pattern.toLowerCase();
  return caseSensitive
    ? (line: string) => line.includes(needle)
    : (line: string) => line.toLowerCase().includes(needle);
}

export function grepWorkspace(workspace: string, input: GrepInput): GrepResult {
  const maxMatches = input.maxMatches ?? MAX_GREP_MATCHES;
  if (!Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > MAX_GREP_MATCHES) {
    throw new RangeError(`maxMatches must be an integer between 1 and ${MAX_GREP_MATCHES}.`);
  }
  const isMatch = buildMatcher(input);
  const root = resolveWorkspacePath(workspace, input.path ?? ".");
  const baseStat = statSync(root);
  const matches: GrepMatch[] = [];
  let filesScanned = 0;
  let truncated = false;

  const scanFile = (filePath: string, displayBase: string): void => {
    if (truncated) return;
    if (filesScanned >= MAX_GREP_FILES) {
      truncated = true;
      return;
    }
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return;
    const buffer = readFileSync(filePath);
    if (buffer.subarray(0, 8192).includes(0)) return;
    filesScanned += 1;
    const rel = relative(displayBase, filePath).replace(/\\/g, "/") || filePath;
    const lines = buffer.toString("utf8").split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const lineText = lines[index] ?? "";
      if (!isMatch(lineText)) continue;
      if (matches.length >= maxMatches) {
        truncated = true;
        return;
      }
      matches.push({ file: rel, line: index + 1, text: lineText });
    }
  };

  if (baseStat.isFile()) {
    scanFile(root, resolveWorkspacePath(workspace, "."));
    return { matches, filesScanned, truncated };
  }

  const walk = (directory: string): void => {
    if (truncated) return;
    const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        walk(fullPath);
      } else if (entry.isFile()) {
        scanFile(fullPath, root);
      }
    }
  };

  walk(root);
  return { matches, filesScanned, truncated };
}

export const grepTool: ToolDefinition<GrepInput> = {
  name: "file_grep",
  description: "Search UTF-8 files inside the active workspace with bounded matches.",
  riskLevel: "read",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string" },
      regex: { type: "boolean" },
      caseSensitive: { type: "boolean" },
      maxMatches: { type: "number" },
    },
    required: ["pattern"],
  },
  async execute(input, ctx): Promise<ToolResult> {
    const result = grepWorkspace(ctx.workspace, input);
    const output = result.matches
      .map((match) => `${match.file}:${match.line}:${match.text}`)
      .join("\n");
    return { ok: true, output, data: result };
  },
};
