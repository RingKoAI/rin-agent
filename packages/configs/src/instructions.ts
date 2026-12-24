// Ambient instruction files (AGENTS.md / CLAUDE.md), global + project.
//
// One global file (first existing wins) plus the workspace's own file. Parent
// directories are never inherited. AGENTS.md and CLAUDE.md are not stacked
// together; nested AGENTS.md files below the workspace are additive (bounded,
// symlinks skipped).
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { rinRoot } from "./paths.ts";

export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;
export const INSTRUCTION_LIMITS = { fileBytes: 256 * 1024, totalBytes: 1024 * 1024, files: 64 } as const;

const REPOSITORY_MARKERS = [".git", ".hg", ".svn"] as const;

export interface InstructionScanPolicy {
  readonly recursive: boolean;
  readonly excludeDirectories: readonly string[];
  readonly excludeNestedRepositories: boolean;
  readonly maxDepth: number;
  readonly maxDirectories: number;
}

export const INSTRUCTION_SCAN_DEFAULTS: InstructionScanPolicy = Object.freeze({
  recursive: true,
  excludeDirectories: Object.freeze([
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "dist",
    "build",
    "coverage",
    ".next",
    "target",
    "vendor",
    "venv",
    "__pycache__",
    "bower_components",
  ]),
  excludeNestedRepositories: true,
  maxDepth: 12,
  maxDirectories: 4096,
});

export type InstructionScope = "global" | "project";

export interface InstructionFile {
  readonly path: string;
  readonly content: string;
  readonly scope: InstructionScope;
}

export interface LoadInstructionsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** Explicit per-call override for recursive discovery. */
  readonly recursive?: boolean;
  /** Test/host override; omitted fields use the safe built-in defaults. */
  readonly scan?: Partial<InstructionScanPolicy>;
}

function scanPolicy(override?: Partial<InstructionScanPolicy>): InstructionScanPolicy {
  if (override === undefined) return INSTRUCTION_SCAN_DEFAULTS;
  return {
    recursive: override.recursive ?? INSTRUCTION_SCAN_DEFAULTS.recursive,
    excludeDirectories: override.excludeDirectories ?? INSTRUCTION_SCAN_DEFAULTS.excludeDirectories,
    excludeNestedRepositories:
      override.excludeNestedRepositories ?? INSTRUCTION_SCAN_DEFAULTS.excludeNestedRepositories,
    maxDepth: override.maxDepth ?? INSTRUCTION_SCAN_DEFAULTS.maxDepth,
    maxDirectories: override.maxDirectories ?? INSTRUCTION_SCAN_DEFAULTS.maxDirectories,
  };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw new Error(`Cannot inspect instruction file "${path}".`);
  }
}

function readBounded(path: string): string {
  let descriptor: number;
  try {
    descriptor = openSync(path, "r");
  } catch {
    throw new Error(`Cannot read instruction file "${path}".`);
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) throw new Error(`Instruction path is not a regular file: "${path}".`);
    if (stat.size > INSTRUCTION_LIMITS.fileBytes) {
      throw new Error(`Instruction file exceeds ${INSTRUCTION_LIMITS.fileBytes} bytes: "${path}".`);
    }
    const buffer = Buffer.alloc(INSTRUCTION_LIMITS.fileBytes + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(descriptor, buffer, size, buffer.length - size, size);
      if (count === 0) break;
      size += count;
    }
    if (size > INSTRUCTION_LIMITS.fileBytes) {
      throw new Error(`Instruction file exceeds ${INSTRUCTION_LIMITS.fileBytes} bytes: "${path}".`);
    }
    return buffer.subarray(0, size).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

/** Breadth-first `AGENTS.md` discovery below the workspace. Symlinks are skipped. */
function scanAgentsFiles(root: string, policy: InstructionScanPolicy): string[] {
  const start = resolve(root);
  const out: string[] = [];
  const queue: { readonly dir: string; readonly depth: number }[] = [{ dir: start, depth: 0 }];
  const normalize = (path: string): string =>
    process.platform === "win32" ? path.toLowerCase() : path;
  const excludes = new Set(policy.excludeDirectories.map(normalize));
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const { dir, depth } = queue[cursor]!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new Error(`Cannot scan instruction directory "${dir}".`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isFile() && entry.name === "AGENTS.md") {
        if (out.length >= INSTRUCTION_LIMITS.files) throw new Error("Too many instruction files.");
        out.push(join(dir, entry.name));
      }
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        depth >= policy.maxDepth ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      const child = join(dir, entry.name);
      const local = relative(start, child).replace(/\\/g, "/");
      if (excludes.has(normalize(entry.name)) || excludes.has(normalize(local))) continue;
      if (
        policy.excludeNestedRepositories &&
        REPOSITORY_MARKERS.some((marker) => {
          try {
            lstatSync(join(child, marker));
            return true;
          } catch (error) {
            if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
              return false;
            }
            throw new Error(`Cannot inspect instruction repository boundary "${child}".`);
          }
        })
      ) {
        continue;
      }
      if (queue.length >= policy.maxDirectories) {
        throw new Error(
          `Instruction scan exceeds the directory limit (${policy.maxDirectories}).`,
        );
      }
      queue.push({ dir: child, depth: depth + 1 });
    }
  }
  return out;
}

/** Discover ambient instruction files: one global file, then project files. */
export function loadInstructions(options: LoadInstructionsOptions = {}): InstructionFile[] {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const policy = scanPolicy(options.scan);
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  let bytes = 0;

  const append = (path: string, scope: InstructionScope): void => {
    const canonical = realpathSync(path);
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) return;
    if (files.length >= INSTRUCTION_LIMITS.files) throw new Error("Too many instruction files.");
    const content = readBounded(canonical);
    bytes += Buffer.byteLength(content);
    if (bytes > INSTRUCTION_LIMITS.totalBytes) {
      throw new Error(`Instruction context exceeds ${INSTRUCTION_LIMITS.totalBytes} bytes.`);
    }
    seen.add(key);
    files.push({ path, content, scope });
  };

  const globalPath = join(rinRoot(env), "AGENTS.md");
  if (isFile(globalPath)) {
    append(globalPath, "global");
  }

  // Project instructions come only from the workspace itself; parent
  // directories are never inherited. Nested files below the workspace are
  // additive via the bounded scan below.
  const workspace = resolve(cwd);
  for (const name of INSTRUCTION_FILE_NAMES) {
    const candidate = join(workspace, name);
    if (isFile(candidate)) {
      append(candidate, "project");
      break;
    }
  }

  // Nested project instructions are additive: root rules keep precedence while
  // subdirectories can add local guidance.
  if (options.recursive ?? policy.recursive) {
    for (const path of scanAgentsFiles(cwd, policy)) append(path, "project");
  }

  return files;
}

/** Concatenate discovered instructions for the system prompt. */
export function instructionsText(files: readonly InstructionFile[]): string {
  return files
    .filter((file) => file.content.trim().length > 0)
    .map((file) => `Instructions from: ${file.path}\n${file.content.trimEnd()}`)
    .join("\n\n");
}
