/**
 * Workspace-scoped file browsing, bounded reads, git diff, uploads, projects
 * registry, and filesystem directory picker endpoints.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  backendKey,
  ensurePrivateDir,
  readJsonSafe,
  rinRoot,
  writeJsonAtomic,
} from "@ringko-ai/configs";
import { killProcessTreeAsync, readStreamBounded } from "@ringko-ai/tool";
import {
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  MAX_WORKSPACE_DIFF_BYTES,
  MAX_WORKSPACE_FILE_BYTES,
  MAX_WORKSPACE_LIST_ENTRIES,
  isPlainRecord,
} from "./protocol.ts";

export interface WorkspaceEntry {
  name: string;
  path: string;
  directory: boolean;
}

export interface WorkspaceListing {
  path: string;
  entries: WorkspaceEntry[];
  truncated: boolean;
}

export interface WorkspaceFileContent {
  path: string;
  content: string;
  binary: boolean;
  truncated: boolean;
}

export interface UploadedFile {
  name: string;
  path: string;
}

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
}

export interface ProjectsResponse {
  projects: ProjectEntry[];
  current: string | null;
  workspace: string;
  project: { id: string; name: string } | null;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  hidden: boolean;
}

export interface DirectoryListing {
  path: string;
  home: string;
  separator: string;
  crumbs: Array<{ name: string; path: string }>;
  entries: DirectoryEntry[];
  truncated: boolean;
}

function normalizeForCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function canonicalWorkspace(workspace: string): string {
  try {
    return realpathSync(resolve(workspace));
  } catch {
    return resolve(workspace);
  }
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(normalizeForCompare(root), normalizeForCompare(candidate));
  return rel.length === 0 || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveContainedWorkspacePath(
  workspace: string,
  rawRelative: string,
): { absolute: string; relativePath: string; root: string } {
  if (rawRelative.includes("\0")) {
    throw new RangeError("Path must not contain NUL bytes.");
  }
  const normalized = rawRelative.replace(/\\/g, "/");
  if (
    normalized.startsWith("/")
    || /^[A-Za-z]:/.test(normalized)
    || normalized.startsWith("~")
  ) {
    throw new RangeError("Path must be relative to the workspace.");
  }
  const segments = normalized.split("/").filter((part) => part.length > 0 && part !== ".");
  if (segments.some((part) => part === "..")) {
    throw new RangeError("Path must not contain parent traversal.");
  }
  const root = canonicalWorkspace(workspace);
  const candidate = resolve(root, ...segments);
  if (!isInside(root, candidate)) {
    throw new RangeError("Path escapes the workspace.");
  }
  let resolvedCandidate = candidate;
  if (existsSync(candidate)) {
    resolvedCandidate = realpathSync(candidate);
    if (!isInside(root, resolvedCandidate)) {
      throw new RangeError("Path resolves outside the workspace.");
    }
  }
  return {
    absolute: resolvedCandidate,
    relativePath: segments.join("/"),
    root,
  };
}

export function listWorkspaceDirectory(workspace: string, rawPath: string): WorkspaceListing {
  const target = resolveContainedWorkspacePath(workspace, rawPath);
  if (!statSync(target.absolute).isDirectory()) {
    throw new RangeError("Path is not a directory.");
  }
  const dirents = readdirSync(target.absolute, { withFileTypes: true });
  const entries: WorkspaceEntry[] = [];
  for (const entry of dirents) {
    if (entries.length >= MAX_WORKSPACE_LIST_ENTRIES) break;
    let directory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        directory = statSync(join(target.absolute, entry.name)).isDirectory();
      } catch {
        continue;
      }
    }
    entries.push({
      name: entry.name,
      path: target.relativePath.length > 0 ? `${target.relativePath}/${entry.name}` : entry.name,
      directory,
    });
  }
  entries.sort((a, b) => {
    if (a.directory !== b.directory) return a.directory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return {
    path: target.relativePath,
    entries,
    truncated: dirents.length > MAX_WORKSPACE_LIST_ENTRIES,
  };
}

export function readWorkspaceFileContent(workspace: string, rawPath: string): WorkspaceFileContent {
  if (rawPath.trim().length === 0) {
    throw new RangeError("File path is required.");
  }
  const target = resolveContainedWorkspacePath(workspace, rawPath);
  const stat = statSync(target.absolute);
  if (!stat.isFile()) {
    throw new RangeError("Path is not a regular file.");
  }
  const limit = MAX_WORKSPACE_FILE_BYTES;
  const buffer = Buffer.alloc(limit + 1);
  const fd = openSync(target.absolute, "r");
  let total = 0;
  try {
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read <= 0) break;
      total += read;
    }
  } finally {
    closeSync(fd);
  }
  const truncated = total > limit;
  const bytes = buffer.subarray(0, Math.min(total, limit));
  const binary = bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0);
  if (binary) {
    return { path: target.relativePath, content: "", binary: true, truncated };
  }
  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { path: target.relativePath, content: "", binary: true, truncated };
  }
  return { path: target.relativePath, content, binary: false, truncated };
}

export async function diffWorkspacePath(
  workspace: string,
  rawPath: string,
  signal?: AbortSignal,
): Promise<{ path: string; content: string }> {
  const target = resolveContainedWorkspacePath(workspace, rawPath);
  const args = ["git", "diff", "--no-color"];
  if (target.relativePath.length > 0) {
    args.push("--", target.relativePath);
  }
  const proc = Bun.spawn(args, {
    cwd: target.root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  let timedOut = false;
  let cancelled = false;
  const kill = () => {
    void killProcessTreeAsync(proc.pid);
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, 10_000);
  timer.unref?.();
  const onAbort = () => {
    cancelled = true;
    kill();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamBounded(proc.stdout, MAX_WORKSPACE_DIFF_BYTES),
      readStreamBounded(proc.stderr, 16 * 1024),
      proc.exited,
    ]);
    if (timedOut || cancelled) {
      throw new Error("Git diff timed out.");
    }
    if (exitCode !== 0) {
      throw new Error(stderr.text.trim() || "Git diff failed.");
    }
    if (stdout.truncated) {
      throw new Error("Git diff exceeds the maximum allowed size.");
    }
    return { path: target.relativePath, content: stdout.text };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function sanitizeUploadName(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "upload.bin";
}

export async function receiveUploads(request: Request, workspace: string): Promise<UploadedFile[]> {
  const contentType = request.headers.get("Content-Type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new RangeError("Expected multipart/form-data upload.");
  }
  const declaredLength = Number.parseInt(request.headers.get("Content-Length") ?? "", 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_TOTAL_BYTES + 2 * 1024 * 1024) {
    throw new RangeError("Uploaded files exceed the maximum allowed total size.");
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new RangeError("Invalid multipart upload body.");
  }
  const rawFiles: File[] = [];
  for (const entry of form.getAll("file")) {
    if (typeof entry === "string") continue;
    rawFiles.push(entry);
    if (rawFiles.length > MAX_UPLOAD_FILES) {
      throw new RangeError(`At most ${MAX_UPLOAD_FILES} attachments are allowed.`);
    }
  }
  if (rawFiles.length === 0) {
    throw new RangeError("No file field was provided.");
  }
  let totalBytes = 0;
  for (const file of rawFiles) {
    if (file.size > MAX_UPLOAD_FILE_BYTES) {
      throw new RangeError("An uploaded file exceeds the maximum allowed size.");
    }
    totalBytes += file.size;
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      throw new RangeError("Uploaded files exceed the maximum allowed total size.");
    }
  }
  const root = canonicalWorkspace(workspace);
  const uploadDir = join(root, ".rin", "uploads");
  ensurePrivateDir(join(root, ".rin"));
  ensurePrivateDir(uploadDir);
  const results: UploadedFile[] = [];
  for (const file of rawFiles) {
    const safeName = sanitizeUploadName(file.name);
    const prefix = `${Date.now()}-${randomUUID().slice(0, 8)}-`;
    let targetPath = join(uploadDir, `${prefix}${safeName}`);
    let relativePath = `.rin/uploads/${prefix}${safeName}`;
    let attempt = 1;
    while (existsSync(targetPath)) {
      targetPath = join(uploadDir, `${prefix}${attempt}-${safeName}`);
      relativePath = `.rin/uploads/${prefix}${attempt}-${safeName}`;
      attempt += 1;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    writeFileSync(targetPath, bytes, { flag: "wx", mode: 0o600 });
    results.push({ name: safeName, path: relativePath });
  }
  return results;
}

function projectsFilePath(env: NodeJS.ProcessEnv): string {
  return join(rinRoot(env), "web", "projects.json");
}

function loadSavedProjectsState(env: NodeJS.ProcessEnv): { exists: boolean; projects: ProjectEntry[] } {
  const filePath = projectsFilePath(env);
  const exists = existsSync(filePath);
  if (!exists) return { exists: false, projects: [] };
  let raw: unknown;
  try {
    raw = readJsonSafe(filePath);
  } catch {
    return { exists: true, projects: [] };
  }
  if (!Array.isArray(raw)) return { exists: true, projects: [] };
  const projects: ProjectEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    if (typeof item.id !== "string" || typeof item.name !== "string" || typeof item.path !== "string") continue;
    const id = item.id.trim();
    const name = item.name.trim();
    const path = item.path.trim();
    if (id.length === 0 || name.length === 0 || path.length === 0) continue;
    if (seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    projects.push({ id, name, path });
  }
  return { exists: true, projects };
}

function saveProjects(env: NodeJS.ProcessEnv, projects: readonly ProjectEntry[]): void {
  writeJsonAtomic(projectsFilePath(env), projects);
}

function workspaceProjectId(workspace: string): string {
  return `proj-${backendKey(workspace).slice(0, 8)}`;
}

function samePath(a: string, b: string): boolean {
  return normalizeForCompare(canonicalWorkspace(a)) === normalizeForCompare(canonicalWorkspace(b));
}

function buildProjectsResponse(
  workspace: string,
  saved: readonly ProjectEntry[],
  fileExists: boolean,
): ProjectsResponse {
  const canonical = canonicalWorkspace(workspace);
  let currentEntry = saved.find((entry) => samePath(entry.path, canonical));
  const projects = [...saved];
  if (currentEntry === undefined && !fileExists) {
    currentEntry = {
      id: workspaceProjectId(canonical),
      name: basename(canonical) || canonical,
      path: canonical,
    };
    projects.unshift(currentEntry);
  }
  return {
    projects,
    current: currentEntry?.id ?? null,
    workspace: canonical,
    project: currentEntry !== undefined ? { id: currentEntry.id, name: currentEntry.name } : null,
  };
}

export function projectsResponse(workspace: string, env: NodeJS.ProcessEnv): ProjectsResponse {
  const state = loadSavedProjectsState(env);
  return buildProjectsResponse(workspace, state.projects, state.exists);
}

export function findProjectById(
  workspace: string,
  env: NodeJS.ProcessEnv,
  id: string,
): ProjectEntry | undefined {
  return projectsResponse(workspace, env).projects.find((entry) => entry.id === id);
}

export function addProject(
  workspace: string,
  env: NodeJS.ProcessEnv,
  rawPath: string,
  rawName: string | undefined,
): ProjectsResponse {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    throw new RangeError("path is required.");
  }
  const target = resolve(trimmed);
  let stat;
  try {
    stat = statSync(target);
  } catch {
    throw new RangeError("path does not exist.");
  }
  if (!stat.isDirectory()) {
    throw new RangeError("path is not a directory.");
  }
  const canonical = canonicalWorkspace(target);
  const state = loadSavedProjectsState(env);
  const saved = state.projects;
  const name = rawName !== undefined && rawName.trim().length > 0 ? rawName.trim().slice(0, 200) : basename(canonical) || canonical;
  const existingIndex = saved.findIndex((entry) => samePath(entry.path, canonical));
  let updated: ProjectEntry[];
  if (existingIndex >= 0) {
    updated = saved.map((entry, index) =>
      index === existingIndex ? { ...entry, name } : entry,
    );
  } else {
    const newEntry: ProjectEntry = {
      id: `proj-${randomUUID().slice(0, 8)}`,
      name,
      path: canonical,
    };
    // Preserve the initial workspace entry on first explicit add so users don't lose it unexpectedly.
    if (!state.exists && !samePath(workspace, canonical)) {
      const canonicalCurrent = canonicalWorkspace(workspace);
      updated = [
        newEntry,
        {
          id: workspaceProjectId(canonicalCurrent),
          name: basename(canonicalCurrent) || canonicalCurrent,
          path: canonicalCurrent,
        },
      ];
    } else {
      updated = [newEntry, ...saved];
    }
  }
  saveProjects(env, updated);
  return buildProjectsResponse(workspace, updated, true);
}

export function renameProject(
  workspace: string,
  env: NodeJS.ProcessEnv,
  id: string,
  rawName: string,
): ProjectsResponse {
  const trimmed = rawName.trim();
  if (trimmed.length === 0 || trimmed.length > 200 || trimmed.includes("\0")) {
    throw new RangeError("name must be between 1 and 200 characters.");
  }
  const canonical = canonicalWorkspace(workspace);
  const state = loadSavedProjectsState(env);
  const currentResponse = buildProjectsResponse(workspace, state.projects, state.exists);
  const target = currentResponse.projects.find((entry) => entry.id === id);
  if (target === undefined) {
    throw new RangeError("Unknown project.");
  }
  if (currentResponse.projects.some((entry) => entry.id !== id && entry.name === trimmed)) {
    throw new Error(`A workspace named "${trimmed}" already exists.`);
  }
  const savedIndex = state.projects.findIndex((entry) => entry.id === id);
  let updated: ProjectEntry[];
  if (savedIndex >= 0) {
    updated = state.projects.map((entry, index) =>
      index === savedIndex ? { ...entry, name: trimmed } : entry,
    );
  } else {
    updated = [
      { id: target.id, name: trimmed, path: canonical },
      ...state.projects,
    ];
  }
  saveProjects(env, updated);
  return buildProjectsResponse(workspace, updated, true);
}

export interface RemoveProjectResult {
  readonly response: ProjectsResponse;
  readonly removedWasCurrent: boolean;
  readonly nextWorkspacePath: string | undefined;
}

export function removeProject(
  workspace: string,
  env: NodeJS.ProcessEnv,
  id: string,
): RemoveProjectResult {
  const canonical = canonicalWorkspace(workspace);
  const state = loadSavedProjectsState(env);
  const index = state.projects.findIndex((entry) => entry.id === id);
  if (index < 0) {
    if (!state.exists && id === workspaceProjectId(canonical)) {
      saveProjects(env, []);
      return {
        response: buildProjectsResponse(workspace, [], true),
        removedWasCurrent: true,
        nextWorkspacePath: undefined,
      };
    }
    throw new RangeError("Unknown project.");
  }
  const entry = state.projects[index]!;
  const removedWasCurrent = samePath(entry.path, canonical);
  const remaining = state.projects.filter((_, position) => position !== index);
  saveProjects(env, remaining);
  return {
    response: buildProjectsResponse(workspace, remaining, true),
    removedWasCurrent,
    nextWorkspacePath: removedWasCurrent ? remaining[0]?.path : undefined,
  };
}

export function setCurrentProject(
  workspace: string,
  env: NodeJS.ProcessEnv,
  id: string,
): ProjectsResponse {
  const state = loadSavedProjectsState(env);
  const response = buildProjectsResponse(workspace, state.projects, state.exists);
  const target = response.projects.find((entry) => entry.id === id);
  if (target === undefined) {
    throw new RangeError("Unknown project.");
  }
  return buildProjectsResponse(target.path, state.projects, state.exists);
}

export function projectForWorkspace(
  workspace: string,
  env: NodeJS.ProcessEnv,
): { id: string; name: string } | null {
  return projectsResponse(workspace, env).project;
}

function crumbsFor(target: string): Array<{ name: string; path: string }> {
  const crumbs: Array<{ name: string; path: string }> = [];
  let current = resolve(target);
  for (;;) {
    const parent = dirname(current);
    crumbs.unshift({ name: basename(current) || current, path: current });
    if (parent === current) break;
    current = parent;
  }
  return crumbs;
}

export function listFilesystemDirectory(rawPath: string | null): DirectoryListing {
  const home = homedir();
  const target = rawPath !== null && rawPath.trim().length > 0 ? resolve(rawPath) : home;
  let dirents;
  try {
    dirents = readdirSync(target, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new RangeError(code === "ENOENT" ? "Directory not found." : "Cannot read this directory.");
  }
  const entries: DirectoryEntry[] = [];
  for (const entry of dirents) {
    let isDirectory = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDirectory = statSync(join(target, entry.name)).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDirectory) continue;
    entries.push({
      name: entry.name,
      path: join(target, entry.name),
      hidden: entry.name.startsWith("."),
    });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return {
    path: target,
    home,
    separator: sep,
    crumbs: crumbsFor(target),
    entries: entries.slice(0, MAX_WORKSPACE_LIST_ENTRIES),
    truncated: entries.length > MAX_WORKSPACE_LIST_ENTRIES,
  };
}

export function createFilesystemDirectory(rawParent: string, rawName: string): string {
  const parent = rawParent.trim();
  const name = rawName;
  if (parent.length === 0 || parent.includes("\0")) {
    throw new RangeError("path is required.");
  }
  const trimmedName = name.trim();
  if (
    trimmedName.length === 0
    || trimmedName === "."
    || trimmedName === ".."
    || trimmedName.includes("/")
    || trimmedName.includes("\\")
    || trimmedName.includes("\0")
    || trimmedName.length > 255
  ) {
    throw new RangeError("name must be a single folder name.");
  }
  const parentPath = resolve(parent);
  let stat;
  try {
    stat = statSync(parentPath);
  } catch {
    throw new RangeError("Parent directory does not exist.");
  }
  if (!stat.isDirectory()) {
    throw new RangeError("Parent path is not a directory.");
  }
  const target = join(parentPath, trimmedName);
  try {
    lstatSync(target);
    throw new RangeError("A folder with that name already exists.");
  } catch (error) {
    if (error instanceof RangeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new RangeError("Cannot create folder.");
    }
  }
  try {
    mkdirSync(target, { recursive: false });
  } catch {
    throw new RangeError("Cannot create folder.");
  }
  return target;
}
