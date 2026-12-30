/**
 * Native-swarm git workspace isolation.
 *
 * Workspace modes:
 * - "inherit" reuses the coordinator workspace without Git operations.
 * - "share" creates a Git worktree rooted at the current HEAD of the base repository on a new branch.
 * - "branch" creates an independent local clone of the base repository and checks out a new branch in it.
 *
 * Limitations and ownership rules:
 * - "share" and "branch" require baseWorkspace to be the top level of a Git repository. Repository
 *   subdirectories are rejected instead of being mapped to separate workspaces.
 * - Both modes start from committed HEAD. Uncommitted, staged, and untracked changes in baseWorkspace
 *   are not copied into owned workspaces.
 * - "share" removes the worktree on release but leaves its branch in the base repository.
 * - "branch" removes the clone directory on release. The source repository is never modified.
 * - Ownership is tracked in memory by the manager that created the handle. Handles from another
 *   manager, or handles whose branch does not match the recorded workspace, are refused.
 * - Managed destinations must be direct children of rootDir. Release never removes rootDir or the
 *   base workspace.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensurePrivateDir } from "@ringko-ai/configs";
import { isValidWorkerName, type NativeSwarmWorkspaceMode } from "@ringko-ai/workflow";

export interface SwarmWorkspaceManagerOptions {
  readonly gitBinary?: string;
  readonly timeoutMs?: number;
}

export interface SwarmWorkspaceRequest {
  /** Existing coordinator workspace. */
  readonly baseWorkspace: string;
  /** Managed parent directory for owned copies; it may not exist yet. */
  readonly rootDir: string;
  /** Worker name, validated with the workflow worker-name rules. */
  readonly name: string;
  readonly mode: NativeSwarmWorkspaceMode;
  /** Coordinator session id used to namespace generated branch refs. */
  readonly swarmId: string;
  readonly signal?: AbortSignal;
}

export interface SwarmWorkspaceHandle {
  readonly workspace: string;
  readonly owned: boolean;
  readonly mode: NativeSwarmWorkspaceMode;
  readonly baseWorkspace: string;
  readonly branch?: string;
}

export interface SwarmWorkspaceAdoption {
  readonly baseWorkspace: string;
  readonly rootDir: string;
  readonly name: string;
  readonly mode: OwnedSwarmWorkspaceMode;
  readonly branch: string;
  readonly workspace: string;
}

type OwnedSwarmWorkspaceMode = Exclude<NativeSwarmWorkspaceMode, "inherit">;

interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ManagedWorkspaceRecord {
  readonly rootDir: string;
  readonly canonicalRootDir: string;
  readonly workspace: string;
  readonly baseWorkspace: string;
  readonly name: string;
  readonly mode: OwnedSwarmWorkspaceMode;
  readonly branch: string;
  released: boolean;
}

interface GitExecError extends Error {
  readonly code?: string | number | null;
  readonly killed?: boolean;
}

const DEFAULT_GIT_BINARY = "git";
const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const MAX_GIT_OUTPUT_BYTES = 1024 * 1024;
const MAX_ERROR_DETAIL_CHARS = 2_048;
const MAX_BRANCH_REF_CHARS = 255;
const PRIVATE_DIR_MODE = 0o700;
const BRANCH_NAMESPACE = "rin-swarm";
const BRANCH_NONCE_BYTES = 8;
const MAX_BRANCH_ATTEMPTS = 4;
const MAX_SWARM_ID_REF_CHARS = 32;
const FALLBACK_SWARM_ID = "swarm";
const FILE_REMOVE_MAX_RETRIES = 5;
const FILE_REMOVE_RETRY_DELAY_MS = 100;
const SWARM_WORKSPACE_MODES: readonly NativeSwarmWorkspaceMode[] = ["inherit", "share", "branch"];
const GIT_ENV_OVERRIDES: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};
const ASCII_ESCAPE_CODE = 0x1b;
const ASCII_BELL_CODE = 0x07;
const ASCII_BACKSLASH_CODE = 0x5c;
const ASCII_LEFT_BRACKET_CODE = 0x5b;
const ASCII_RIGHT_BRACKET_CODE = 0x5d;
const ASCII_PRINTABLE_MIN_CODE = 0x20;
const ASCII_DELETE_CODE = 0x7f;
const C1_CONTROL_MIN_CODE = 0x80;
const C1_CONTROL_MAX_CODE = 0x9f;
const ANSI_CSI_FINAL_MIN_CODE = 0x40;
const ANSI_CSI_FINAL_MAX_CODE = 0x7e;
const WHITESPACE_PATTERN = /\s+/g;
const CREDENTIAL_URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi;
const SAFE_BRANCH_CHARACTER_PATTERN = /^[A-Za-z0-9._/-]+$/;

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { readonly code?: unknown }).code === code
  );
}

function lstatIfExists(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

function stripTerminalEscapes(raw: string): string {
  let output = "";
  let index = 0;
  while (index < raw.length) {
    const code = raw.charCodeAt(index);
    if (code !== ASCII_ESCAPE_CODE) {
      output += raw.charAt(index);
      index += 1;
      continue;
    }
    index += 1;
    if (index >= raw.length) break;
    const introducer = raw.charCodeAt(index);
    if (introducer === ASCII_LEFT_BRACKET_CODE) {
      index += 1;
      while (index < raw.length) {
        const current = raw.charCodeAt(index);
        index += 1;
        if (current >= ANSI_CSI_FINAL_MIN_CODE && current <= ANSI_CSI_FINAL_MAX_CODE) break;
      }
      continue;
    }
    if (introducer === ASCII_RIGHT_BRACKET_CODE) {
      index += 1;
      while (index < raw.length) {
        const current = raw.charCodeAt(index);
        index += 1;
        if (current === ASCII_BELL_CODE) break;
        if (
          current === ASCII_ESCAPE_CODE
          && index < raw.length
          && raw.charCodeAt(index) === ASCII_BACKSLASH_CODE
        ) {
          index += 1;
          break;
        }
      }
      continue;
    }
    index += 1;
  }
  return output;
}

function replaceControlCharacters(raw: string): string {
  let output = "";
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    const isControl = code < ASCII_PRINTABLE_MIN_CODE
      || code === ASCII_DELETE_CODE
      || (code >= C1_CONTROL_MIN_CODE && code <= C1_CONTROL_MAX_CODE);
    output += isControl ? " " : raw.charAt(index);
  }
  return output;
}

function sanitizeDiagnostic(raw: string): string {
  const withoutEscapes = stripTerminalEscapes(raw);
  const singleLine = replaceControlCharacters(withoutEscapes)
    .replace(WHITESPACE_PATTERN, " ")
    .trim();
  const redacted = singleLine.replace(CREDENTIAL_URL_PATTERN, "$1***@");
  if (redacted.length <= MAX_ERROR_DETAIL_CHARS) return redacted;
  return `${redacted.slice(0, MAX_ERROR_DETAIL_CHARS)}...`;
}

function diagnosticFromError(error: unknown): string {
  return sanitizeDiagnostic(error instanceof Error ? error.message : String(error));
}

function diagnosticFromGitResult(result: GitResult): string {
  const stderr = sanitizeDiagnostic(result.stderr);
  if (stderr.length > 0) return stderr;
  const stdout = sanitizeDiagnostic(result.stdout);
  if (stdout.length > 0) return stdout;
  return "no diagnostic output";
}

function gitFailureError(context: string, result: GitResult): Error {
  return new Error(`${context} (git exit code ${result.exitCode}): ${diagnosticFromGitResult(result)}`);
}

function describeGitCommand(args: readonly string[]): string {
  return sanitizeDiagnostic(`git ${args.join(" ")}`);
}

function abortError(operation: string): Error {
  const error = new Error(`Swarm workspace ${operation} aborted.`);
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal | undefined, operation: string): void {
  if (signal?.aborted) throw abortError(operation);
}

function appendCleanupIssues(error: unknown, issues: readonly string[]): Error {
  const base = error instanceof Error ? error : new Error(String(error));
  if (issues.length === 0) return base;
  const combined = new Error(`${base.message} Cleanup was incomplete: ${issues.join("; ")}`);
  combined.name = base.name;
  return combined;
}

function requireAbsolutePath(value: unknown, label: string): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string.`);
  if (value.includes("\0")) throw new RangeError(`${label} must not contain NUL characters.`);
  if (!isAbsolute(value)) throw new RangeError(`${label} must be an absolute path.`);
  return resolve(value);
}

function requireWorkerName(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("name must be a string.");
  if (value.includes("\0")) throw new RangeError("name must not contain NUL characters.");
  if (!isValidWorkerName(value)) {
    throw new RangeError(
      `Invalid or reserved worker name "${value}". Expected 1-24 lowercase alphanumeric, hyphen, or underscore characters starting with a letter or digit; "all" and "coordinator" are reserved.`,
    );
  }
  return value;
}

function requireSwarmId(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("swarmId must be a string.");
  if (value.includes("\0")) throw new RangeError("swarmId must not contain NUL characters.");
  return value;
}

function isSwarmWorkspaceMode(value: unknown): value is NativeSwarmWorkspaceMode {
  return typeof value === "string" && (SWARM_WORKSPACE_MODES as readonly string[]).includes(value);
}

function assertBaseDirectory(basePath: string, rawBasePath: string): void {
  let stats: Stats;
  try {
    stats = statSync(basePath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      throw new RangeError(`baseWorkspace "${rawBasePath}" does not exist.`);
    }
    throw new RangeError(`Unable to inspect baseWorkspace "${rawBasePath}": ${diagnosticFromError(error)}`);
  }
  if (!stats.isDirectory()) {
    throw new RangeError(`baseWorkspace "${rawBasePath}" is not a directory.`);
  }
}

function preparePrivateRoot(rootPath: string): void {
  let stats: Stats | undefined;
  try {
    stats = statSync(rootPath);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) {
      throw new Error(`Unable to inspect rootDir "${rootPath}": ${diagnosticFromError(error)}`);
    }
  }
  if (stats !== undefined && !stats.isDirectory()) {
    throw new RangeError(`rootDir "${rootPath}" is not a directory.`);
  }
  try {
    ensurePrivateDir(rootPath, PRIVATE_DIR_MODE);
  } catch (error) {
    throw new Error(`Failed to create managed workspace root "${rootPath}": ${diagnosticFromError(error)}`);
  }
}

function workspaceKey(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(left: string, right: string): boolean {
  return workspaceKey(left) === workspaceKey(right);
}

function isDirectChild(rootPath: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(candidatePath));
  return (
    rel.length > 0
    && rel !== ".."
    && !rel.startsWith(`..${sep}`)
    && !isAbsolute(rel)
    && !rel.includes(sep)
  );
}

function removeOwnedEntry(targetPath: string): void {
  let stats: Stats;
  try {
    stats = lstatSync(targetPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    // Remove the direct child itself; never follow a link to a path outside rootDir.
    try {
      unlinkSync(targetPath);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  } else {
    rmSync(targetPath, {
      recursive: true,
      force: true,
      maxRetries: FILE_REMOVE_MAX_RETRIES,
      retryDelay: FILE_REMOVE_RETRY_DELAY_MS,
    });
  }
  if (lstatIfExists(targetPath) !== undefined) {
    throw new Error(`Path "${targetPath}" still exists after removal.`);
  }
}

function sanitizeSwarmIdForRef(swarmId: string): string {
  const normalized = swarmId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "");
  const truncated = normalized.slice(0, MAX_SWARM_ID_REF_CHARS).replace(/[^a-z0-9]+$/, "");
  return truncated.length > 0 ? truncated : FALLBACK_SWARM_ID;
}

function createSwarmBranchName(swarmId: string, workerName: string): string {
  const nonce = randomBytes(BRANCH_NONCE_BYTES).toString("hex");
  return `${BRANCH_NAMESPACE}/${sanitizeSwarmIdForRef(swarmId)}/${workerName}-${nonce}`;
}

function isSafeBranchRef(branch: string): boolean {
  if (branch.length === 0 || branch.length > MAX_BRANCH_REF_CHARS) return false;
  if (
    branch.startsWith("-")
    || branch.startsWith("/")
    || branch.endsWith("/")
    || branch.endsWith(".")
    || branch.endsWith(".lock")
  ) {
    return false;
  }
  if (branch.includes("..") || branch.includes("@{") || branch.includes("//")) return false;
  if (!SAFE_BRANCH_CHARACTER_PATTERN.test(branch)) return false;
  return branch.split("/").every((part) => (
    part.length > 0 && !part.startsWith("-") && !part.startsWith(".")
  ));
}

/**
 * Prepare and release Git-isolated workspaces for native-swarm workers.
 */
export class SwarmWorkspaceManager {
  private readonly gitBinary: string;
  private readonly timeoutMs: number;
  private readonly managed = new Map<string, ManagedWorkspaceRecord>();
  private readonly pending = new Set<string>();
  private readonly activeReleases = new Map<string, Promise<void>>();

  constructor(options: SwarmWorkspaceManagerOptions = {}) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("SwarmWorkspaceManager options must be an object.");
    }
    const gitBinary = options.gitBinary ?? DEFAULT_GIT_BINARY;
    if (typeof gitBinary !== "string" || gitBinary.trim().length === 0 || gitBinary.includes("\0")) {
      throw new RangeError("gitBinary must be a non-empty string without NUL characters.");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive integer.");
    }
    this.gitBinary = gitBinary;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Prepare an inherited, shared-worktree, or cloned-branch workspace for one worker.
   *
   * Owned destinations must not exist yet. Uncommitted base working-tree changes are not copied.
   */
  async prepare(request: SwarmWorkspaceRequest): Promise<SwarmWorkspaceHandle> {
    if (typeof request !== "object" || request === null) {
      throw new TypeError("Swarm workspace request must be an object.");
    }
    const basePath = requireAbsolutePath(request.baseWorkspace, "baseWorkspace");
    const rootPath = requireAbsolutePath(request.rootDir, "rootDir");
    const name = requireWorkerName(request.name);
    const mode = request.mode;
    if (!isSwarmWorkspaceMode(mode)) {
      throw new RangeError(`Invalid workspace mode "${String(mode)}". Expected "inherit", "share", or "branch".`);
    }
    const swarmId = requireSwarmId(request.swarmId);
    const signal = request.signal;
    throwIfAborted(signal, "preparation");
    assertBaseDirectory(basePath, request.baseWorkspace);
    if (mode === "inherit") {
      const inheritedHandle: SwarmWorkspaceHandle = {
        workspace: request.baseWorkspace,
        owned: false,
        mode,
        baseWorkspace: request.baseWorkspace,
      };
      return Object.freeze(inheritedHandle);
    }
    const destination = resolve(rootPath, name);
    if (!isDirectChild(rootPath, destination) || relative(rootPath, destination) !== name) {
      throw new Error(`Refusing workspace destination "${destination}": it must be a direct child of rootDir "${rootPath}".`);
    }
    if (samePath(destination, basePath)) {
      throw new RangeError(`Workspace destination "${destination}" is the base workspace and cannot be reused.`);
    }
    await this.resolveRepositoryTopLevel(basePath, request.baseWorkspace, mode, signal);
    preparePrivateRoot(rootPath);
    let canonicalRootDir: string;
    try {
      canonicalRootDir = realpathSync(rootPath);
    } catch (error) {
      throw new Error(
        `Unable to resolve managed workspace root "${rootPath}": ${diagnosticFromError(error)}`,
      );
    }
    const key = workspaceKey(destination);
    if (this.pending.has(key)) {
      throw new Error(`Workspace destination "${destination}" is already being prepared.`);
    }
    if (lstatIfExists(destination) !== undefined) {
      throw new RangeError(`Workspace destination "${destination}" already exists; refusing to reuse it.`);
    }
    this.pending.add(key);
    try {
      const branch = await this.chooseBranchName(basePath, swarmId, name, signal);
      throwIfAborted(signal, "preparation");
      if (lstatIfExists(destination) !== undefined) {
        throw new RangeError(`Workspace destination "${destination}" already exists; refusing to reuse it.`);
      }
      if (mode === "share") {
        await this.addShareWorktree(basePath, destination, branch, signal);
      } else {
        await this.cloneBranchWorkspace(basePath, destination, branch, signal);
      }
      const ownedHandle: SwarmWorkspaceHandle = {
        workspace: destination,
        owned: true,
        mode,
        baseWorkspace: request.baseWorkspace,
        branch,
      };
      this.managed.set(key, {
        rootDir: rootPath,
        canonicalRootDir,
        workspace: destination,
        baseWorkspace: basePath,
        name,
        mode,
        branch,
        released: false,
      });
      return Object.freeze(ownedHandle);
    } finally {
      this.pending.delete(key);
    }
  }

  /**
   * Re-register an owned workspace that was created by an earlier manager instance.
   * Only contained direct children of rootDir with matching metadata are accepted; no Git
   * command or directory creation is performed. The re-registered handle can be released
   * with the normal ownership checks, which makes persisted swarms cleanable after restart.
   */
  adopt(request: SwarmWorkspaceAdoption): SwarmWorkspaceHandle {
    if (typeof request !== "object" || request === null) {
      throw new TypeError("Swarm workspace adoption request must be an object.");
    }
    const basePath = requireAbsolutePath(request.baseWorkspace, "baseWorkspace");
    const rootPath = requireAbsolutePath(request.rootDir, "rootDir");
    const workspacePath = requireAbsolutePath(request.workspace, "workspace");
    const name = requireWorkerName(request.name);
    const mode = request.mode;
    if (mode !== "share" && mode !== "branch") {
      throw new RangeError(`Invalid adopted workspace mode "${String(mode)}". Expected "share" or "branch".`);
    }
    if (typeof request.branch !== "string" || !isSafeBranchRef(request.branch)) {
      throw new RangeError(`Invalid adopted workspace branch "${String(request.branch)}".`);
    }
    let rootStats: Stats;
    try {
      rootStats = lstatSync(rootPath);
    } catch (error) {
      throw new Error(`Unable to inspect managed workspace root "${rootPath}": ${diagnosticFromError(error)}`);
    }
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      throw new Error(`Refusing to adopt workspace "${workspacePath}": rootDir "${rootPath}" must be a real directory.`);
    }
    let canonicalRootDir: string;
    try {
      canonicalRootDir = realpathSync(rootPath);
    } catch (error) {
      throw new Error(`Unable to resolve managed workspace root "${rootPath}": ${diagnosticFromError(error)}`);
    }
    const destination = resolve(rootPath, name);
    if (!isDirectChild(rootPath, destination) || relative(rootPath, destination) !== name) {
      throw new Error(`Refusing to adopt workspace "${workspacePath}": it must be a direct child of rootDir "${rootPath}".`);
    }
    if (!samePath(destination, workspacePath)) {
      throw new RangeError(`Adopted workspace "${workspacePath}" does not match the managed destination "${destination}".`);
    }
    if (samePath(destination, basePath)) {
      throw new RangeError(`Adopted workspace "${workspacePath}" cannot be the base workspace.`);
    }
    const key = workspaceKey(destination);
    if (this.pending.has(key)) {
      throw new Error(`Workspace destination "${destination}" is already being prepared.`);
    }
    const existing = this.managed.get(key);
    const handle: SwarmWorkspaceHandle = Object.freeze({
      workspace: destination,
      owned: true,
      mode,
      baseWorkspace: request.baseWorkspace,
      branch: request.branch,
    });
    if (existing !== undefined) {
      if (
        existing.mode !== mode
        || existing.branch !== request.branch
        || !samePath(existing.baseWorkspace, basePath)
        || !samePath(existing.rootDir, rootPath)
        || !samePath(existing.workspace, workspacePath)
      ) {
        throw new Error(`Refusing to adopt workspace "${workspacePath}": existing ownership metadata does not match.`);
      }
      return handle;
    }
    const entry = lstatIfExists(destination);
    if (entry !== undefined && (entry.isSymbolicLink() || !entry.isDirectory())) {
      throw new Error(`Refusing to adopt workspace "${workspacePath}": the managed destination is not a directory.`);
    }
    this.managed.set(key, {
      rootDir: rootPath,
      canonicalRootDir,
      workspace: destination,
      baseWorkspace: basePath,
      name,
      mode,
      branch: request.branch,
      released: false,
    });
    return handle;
  }

  /**
   * Release a workspace created by this manager.
   *
   * Inherited handles are a no-op. Released share branches remain in the base repository.
   * Missing owned workspaces are treated as already released.
   */
  async release(
    handle: SwarmWorkspaceHandle,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    if (typeof handle !== "object" || handle === null) {
      throw new TypeError("Swarm workspace handle must be an object.");
    }
    if (typeof handle.owned !== "boolean") {
      throw new TypeError("Swarm workspace handle owned flag must be a boolean.");
    }
    if (!handle.owned) return;
    const mode = handle.mode;
    if (mode !== "share" && mode !== "branch") {
      throw new RangeError(`Owned swarm workspace handle has invalid mode "${String(mode)}".`);
    }
    const workspacePath = requireAbsolutePath(handle.workspace, "handle.workspace");
    const basePath = requireAbsolutePath(handle.baseWorkspace, "handle.baseWorkspace");
    const branch = handle.branch;
    if (typeof branch !== "string" || branch.length === 0) {
      throw new RangeError("Owned swarm workspace handle must include its branch name.");
    }
    const signal = options?.signal;
    throwIfAborted(signal, "release");
    const key = workspaceKey(workspacePath);
    const record = this.managed.get(key);
    if (record === undefined) {
      throw new Error(
        `Refusing to release workspace "${workspacePath}": it was not prepared by this manager; paths outside the managed root are never removed.`,
      );
    }
    if (
      record.mode !== mode
      || record.branch !== branch
      || !samePath(record.baseWorkspace, basePath)
      || !samePath(record.workspace, workspacePath)
    ) {
      throw new Error(
        `Refusing to release workspace "${workspacePath}": the handle does not match the workspace owned by this manager.`,
      );
    }
    const root = resolve(record.rootDir);
    if (
      !isDirectChild(root, workspacePath)
      || !samePath(join(root, record.name), workspacePath)
      || samePath(workspacePath, basePath)
    ) {
      throw new Error(
        `Refusing to release workspace "${workspacePath}": it is not a managed direct child of rootDir "${root}".`,
      );
    }
    if (record.released) return;
    if (this.pending.has(key)) {
      throw new Error(`Cannot release workspace "${workspacePath}" while its preparation is still in progress.`);
    }
    const activeRelease = this.activeReleases.get(key);
    if (activeRelease !== undefined) {
      await activeRelease;
      return;
    }
    const releaseTask = this.performRelease(record, signal).finally(() => {
      this.activeReleases.delete(key);
    });
    this.activeReleases.set(key, releaseTask);
    await releaseTask;
  }

  private async resolveRepositoryTopLevel(
    basePath: string,
    rawBasePath: string,
    mode: OwnedSwarmWorkspaceMode,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const result = await this.runGit(["-C", basePath, "rev-parse", "--show-toplevel"], signal);
    if (result.exitCode !== 0) {
      throw new Error(
        `Workspace mode "${mode}" requires the workspace root: baseWorkspace "${rawBasePath}" must be the top level of a Git repository, but Git could not resolve a repository root (${diagnosticFromGitResult(result)}). Share and branch workspaces do not map subdirectories.`,
      );
    }
    const topLevel = result.stdout.replace(/(?:\r?\n)+$/, "");
    if (topLevel.length === 0) {
      throw new Error(
        `Workspace mode "${mode}" requires the workspace root: baseWorkspace "${rawBasePath}" resolved to an empty Git repository top level. Share and branch workspaces do not map subdirectories.`,
      );
    }
    let canonicalBase: string;
    let canonicalTopLevel: string;
    try {
      canonicalBase = realpathSync(basePath);
      canonicalTopLevel = realpathSync(topLevel);
    } catch (error) {
      throw new Error(
        `Unable to resolve the repository top level for baseWorkspace "${rawBasePath}": ${diagnosticFromError(error)}`,
      );
    }
    if (!samePath(canonicalBase, canonicalTopLevel)) {
      throw new Error(
        `Workspace mode "${mode}" requires the workspace root: baseWorkspace "${rawBasePath}" is not the top level of its Git repository (the top level is "${topLevel}"). Share and branch workspaces do not map subdirectories.`,
      );
    }
  }

  private async chooseBranchName(
    basePath: string,
    swarmId: string,
    workerName: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    for (let attempt = 0; attempt < MAX_BRANCH_ATTEMPTS; attempt += 1) {
      const branch = createSwarmBranchName(swarmId, workerName);
      if (!isSafeBranchRef(branch)) {
        throw new Error(`Refusing to use an unsafe generated branch name for worker "${workerName}".`);
      }
      const check = await this.runGit(
        ["-C", basePath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
        signal,
      );
      if (check.exitCode === 1) return branch;
      if (check.exitCode !== 0) {
        throw gitFailureError("Failed to check whether the swarm workspace branch already exists", check);
      }
    }
    throw new Error(
      `Unable to allocate a unique workspace branch for worker "${workerName}" after ${MAX_BRANCH_ATTEMPTS} attempts.`,
    );
  }

  private async addShareWorktree(
    basePath: string,
    destination: string,
    branch: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      const result = await this.runGit(
        ["-C", basePath, "worktree", "add", "--quiet", "-b", branch, "--", destination, "HEAD"],
        signal,
      );
      if (result.exitCode !== 0) {
        throw gitFailureError(
          `Failed to create share worktree "${destination}" on branch "${branch}"`,
          result,
        );
      }
      const stats = lstatIfExists(destination);
      if (stats === undefined || !stats.isDirectory()) {
        throw new Error(`Git reported success but the share worktree "${destination}" is missing.`);
      }
    } catch (error) {
      const issues = await this.cleanupSharePreparation(basePath, destination, branch);
      throw appendCleanupIssues(error, issues);
    }
  }

  private async cloneBranchWorkspace(
    basePath: string,
    destination: string,
    branch: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    try {
      const clone = await this.runGit(
        ["-C", basePath, "clone", "--quiet", "--no-hardlinks", "--", basePath, destination],
        signal,
      );
      if (clone.exitCode !== 0) {
        throw gitFailureError(`Failed to clone isolated branch workspace "${destination}"`, clone);
      }
      const checkout = await this.runGit(
        ["-C", destination, "checkout", "--quiet", "-b", branch],
        signal,
      );
      if (checkout.exitCode !== 0) {
        throw gitFailureError(
          `Failed to create branch "${branch}" in cloned workspace "${destination}"`,
          checkout,
        );
      }
      const stats = lstatIfExists(destination);
      if (stats === undefined || !stats.isDirectory()) {
        throw new Error(`Git reported success but the cloned workspace "${destination}" is missing.`);
      }
    } catch (error) {
      const issues: string[] = [];
      try {
        removeOwnedEntry(destination);
      } catch (cleanupError) {
        issues.push(`remove "${destination}": ${diagnosticFromError(cleanupError)}`);
      }
      throw appendCleanupIssues(error, issues);
    }
  }

  private async cleanupSharePreparation(
    basePath: string,
    destination: string,
    branch: string,
  ): Promise<string[]> {
    const issues: string[] = [];
    try {
      const removed = await this.runGit(
        ["-C", basePath, "worktree", "remove", "--force", "--", destination],
        undefined,
      );
      if (removed.exitCode !== 0 && lstatIfExists(destination) !== undefined) {
        issues.push(`git worktree remove failed: ${diagnosticFromGitResult(removed)}`);
      }
    } catch (error) {
      issues.push(`git worktree remove failed: ${diagnosticFromError(error)}`);
    }
    try {
      removeOwnedEntry(destination);
    } catch (error) {
      issues.push(`remove "${destination}": ${diagnosticFromError(error)}`);
    }
    try {
      const deleted = await this.runGit(["-C", basePath, "branch", "-D", branch], undefined);
      if (deleted.exitCode !== 0) {
        const exists = await this.runGit(
          ["-C", basePath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
          undefined,
        );
        if (exists.exitCode === 0) {
          issues.push(`branch "${branch}" still exists: ${diagnosticFromGitResult(deleted)}`);
        } else if (exists.exitCode !== 1) {
          issues.push(`checking branch "${branch}" failed: ${diagnosticFromGitResult(exists)}`);
        }
      }
    } catch (error) {
      issues.push(`delete branch "${branch}" failed: ${diagnosticFromError(error)}`);
    }
    return issues;
  }

  private async performRelease(
    record: ManagedWorkspaceRecord,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (record.mode === "share") {
      await this.releaseShareWorkspace(record, signal);
    } else {
      if (lstatIfExists(record.workspace) !== undefined) this.assertRootIdentity(record);
      try {
        removeOwnedEntry(record.workspace);
      } catch (error) {
        throw new Error(
          `Failed to remove branch workspace "${record.workspace}": ${diagnosticFromError(error)}`,
        );
      }
    }
    record.released = true;
  }

  private assertRootIdentity(record: ManagedWorkspaceRecord): void {
    let currentRoot: string;
    try {
      currentRoot = realpathSync(record.rootDir);
    } catch (error) {
      throw new Error(
        `Refusing to release workspace "${record.workspace}": managed rootDir "${record.rootDir}" is no longer accessible: ${diagnosticFromError(error)}`,
      );
    }
    if (!samePath(currentRoot, record.canonicalRootDir)) {
      throw new Error(
        `Refusing to release workspace "${record.workspace}": managed rootDir "${record.rootDir}" changed identity.`,
      );
    }
  }

  private async releaseShareWorkspace(
    record: ManagedWorkspaceRecord,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const workspace = record.workspace;
    const base = record.baseWorkspace;
    const initial = lstatIfExists(workspace);
    if (initial !== undefined) this.assertRootIdentity(record);
    if (initial !== undefined && (initial.isSymbolicLink() || !initial.isDirectory())) {
      try {
        removeOwnedEntry(workspace);
      } catch (error) {
        throw new Error(
          `Failed to remove unexpected entry at share workspace "${workspace}": ${diagnosticFromError(error)}`,
        );
      }
    }
    let failure: Error | undefined;
    try {
      const result = await this.runGit(
        ["-C", base, "worktree", "remove", "--force", "--", workspace],
        signal,
      );
      if (result.exitCode !== 0) {
        failure = gitFailureError(`Failed to remove share worktree "${workspace}"`, result);
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (failure === undefined) {
      try {
        removeOwnedEntry(workspace);
      } catch (error) {
        throw new Error(
          `Git removed the share worktree but could not remove its directory "${workspace}": ${diagnosticFromError(error)}`,
        );
      }
      return;
    }
    if (lstatIfExists(workspace) === undefined) {
      // Missing owned paths are idempotently released.
      return;
    }
    let removalFailure: unknown;
    try {
      removeOwnedEntry(workspace);
    } catch (error) {
      removalFailure = error;
    }
    if (removalFailure !== undefined) {
      throw new Error(
        `${failure.message} Fallback removal of "${workspace}" failed: ${diagnosticFromError(removalFailure)}`,
      );
    }
    throw failure;
  }

  private async runGit(args: readonly string[], signal: AbortSignal | undefined): Promise<GitResult> {
    throwIfAborted(signal, "Git command");
    return new Promise<GitResult>((resolvePromise, rejectPromise) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...GIT_ENV_OVERRIDES };
      execFile(
        this.gitBinary,
        [...args],
        {
          env,
          windowsHide: true,
          timeout: this.timeoutMs,
          maxBuffer: MAX_GIT_OUTPUT_BYTES,
          encoding: "utf8",
          ...(signal !== undefined ? { signal } : {}),
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            const failure = error as GitExecError;
            if (signal?.aborted || failure.name === "AbortError" || failure.code === "ABORT_ERR") {
              rejectPromise(abortError(`Git command (${describeGitCommand(args)})`));
              return;
            }
            if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
              rejectPromise(
                new Error(`Git output exceeded ${MAX_GIT_OUTPUT_BYTES} bytes while running ${describeGitCommand(args)}.`),
              );
              return;
            }
            if (failure.killed === true) {
              rejectPromise(
                new Error(`Git timed out after ${this.timeoutMs} ms while running ${describeGitCommand(args)}.`),
              );
              return;
            }
            if (typeof failure.code === "number") {
              resolvePromise({ exitCode: failure.code, stdout: String(stdout), stderr: String(stderr) });
              return;
            }
            rejectPromise(
              new Error(`Failed to run ${describeGitCommand(args)}: ${sanitizeDiagnostic(failure.message)}`),
            );
            return;
          }
          resolvePromise({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
  }
}
