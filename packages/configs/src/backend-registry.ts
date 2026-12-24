import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  openSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { ensurePrivateDir, readJsonSafe, writeJsonAtomic } from "./atomic.ts";
import { backendsDir } from "./paths.ts";

export const BACKEND_REGISTRY_VERSION = 1 as const;
export const DEFAULT_BACKEND_PORT = 8787;

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_CLAIM_ATTEMPTS = 4;

export interface BackendRegistration {
  readonly version: typeof BACKEND_REGISTRY_VERSION;
  readonly workspace: string;
  readonly configPath?: string;
  readonly url: string;
  readonly pid: number;
  readonly instance: string;
  readonly startedAt: number;
  readonly mode?: string;
}

export type BackendRegistrationInput = Omit<BackendRegistration, "version">;

function isErrnoCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function tryUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (!isErrnoCode(error, ["ENOENT"])) {
      throw error;
    }
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function registrationPath(
  workspace: string,
  configPath: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return join(backendsDir(env), `${backendKey(workspace, configPath)}.json`);
}

function normalizeRegistration(input: BackendRegistrationInput): BackendRegistration {
  if (typeof input.workspace !== "string" || input.workspace.trim().length === 0) {
    throw new RangeError("Backend registration workspace must be a non-empty string.");
  }
  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    throw new RangeError("Backend registration pid must be a positive integer.");
  }
  if (typeof input.instance !== "string" || input.instance.trim().length === 0) {
    throw new RangeError("Backend registration instance must be a non-empty string.");
  }
  if (typeof input.startedAt !== "number" || !Number.isFinite(input.startedAt)) {
    throw new RangeError("Backend registration startedAt must be a finite number.");
  }
  const url = localBackendOrigin(input.url);
  return {
    version: BACKEND_REGISTRY_VERSION,
    workspace: resolve(input.workspace),
    ...(input.configPath !== undefined && input.configPath.trim().length > 0
      ? { configPath: resolve(input.configPath) }
      : {}),
    url,
    pid: input.pid,
    instance: input.instance,
    startedAt: input.startedAt,
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
  };
}

function parseRegistration(raw: unknown): BackendRegistration | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.version !== BACKEND_REGISTRY_VERSION) {
    return undefined;
  }
  if (
    typeof record.workspace !== "string"
    || typeof record.url !== "string"
    || typeof record.pid !== "number"
    || typeof record.instance !== "string"
    || typeof record.startedAt !== "number"
  ) {
    return undefined;
  }
  if (record.configPath !== undefined && typeof record.configPath !== "string") {
    return undefined;
  }
  if (record.mode !== undefined && typeof record.mode !== "string") {
    return undefined;
  }
  try {
    return normalizeRegistration({
      workspace: record.workspace,
      ...(record.configPath !== undefined ? { configPath: record.configPath } : {}),
      url: record.url,
      pid: record.pid,
      instance: record.instance,
      startedAt: record.startedAt,
      ...(record.mode !== undefined ? { mode: record.mode } : {}),
    });
  } catch {
    return undefined;
  }
}

function readAndMaybePrune(filePath: string): BackendRegistration | undefined {
  let raw: unknown;
  try {
    raw = readJsonSafe(filePath);
  } catch {
    try {
      tryUnlink(filePath);
    } catch {
      // Ignore cleanup error for corrupt registration entry.
    }
    return undefined;
  }
  if (raw === undefined) {
    return undefined;
  }
  const parsed = parseRegistration(raw);
  if (!parsed || !isProcessAlive(parsed.pid)) {
    try {
      tryUnlink(filePath);
    } catch {
      // Ignore cleanup error for stale registration entry.
    }
    return undefined;
  }
  return parsed;
}

export function backendKey(workspace: string, configPath?: string): string {
  const canonWorkspace = canonicalizePath(workspace);
  const canonConfig = configPath !== undefined && configPath.trim().length > 0
    ? canonicalizePath(configPath)
    : "";
  return createHash("sha256")
    .update(`${canonWorkspace}\0${canonConfig}`, "utf8")
    .digest("hex");
}

export function localBackendOrigin(value: string): string {
  if (typeof value !== "string") {
    throw new RangeError("Backend origin must be a string.");
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.includes("?") || trimmed.includes("#")) {
    throw new RangeError(`Invalid local backend origin "${value}".`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`Invalid local backend origin "${value}".`);
  }

  if (parsed.protocol !== "http:") {
    throw new RangeError(`Local backend origin must use http:// protocol: "${value}".`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RangeError(`Local backend origin must not contain credentials: "${value}".`);
  }
  if (parsed.pathname !== "/" || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new RangeError(`Local backend origin must not contain path, query, or hash: "${value}".`);
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new RangeError(`Local backend origin host must be loopback (127.0.0.1, localhost, or [::1]): "${value}".`);
  }

  // Require an explicit numeric port in the raw authority (WHATWG URL clears default port 80).
  const authority = trimmed.slice("http://".length).replace(/\/$/, "");
  const portMatch = authority.match(/:(\d+)$/);
  if (!portMatch || !portMatch[1]) {
    throw new RangeError(`Local backend origin must specify an explicit numeric port: "${value}".`);
  }
  const portNumber = Number.parseInt(portMatch[1], 10);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new RangeError(`Local backend origin port out of range: "${value}".`);
  }

  return `http://${host}:${portNumber}`;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isErrnoCode(error, ["EPERM"]);
  }
}

export function claimBackendRegistration(
  input: BackendRegistrationInput,
  env: NodeJS.ProcessEnv = process.env,
): BackendRegistration {
  const record = normalizeRegistration(input);
  const dir = backendsDir(env);
  ensurePrivateDir(dir);
  const filePath = registrationPath(record.workspace, record.configPath, env);
  const payload = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf8");

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    try {
      const flags =
        fsConstants.O_WRONLY
        | fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | (fsConstants.O_NOFOLLOW ?? 0);
      const fd = openSync(filePath, flags, 0o600);
      try {
        let offset = 0;
        while (offset < payload.byteLength) {
          const written = writeSync(fd, payload, offset, payload.byteLength - offset);
          if (written <= 0) {
            throw new Error("Short write while claiming backend registration.");
          }
          offset += written;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return record;
    } catch (error) {
      if (!isErrnoCode(error, ["EEXIST"])) {
        throw error;
      }

      const existing = readAndMaybePrune(filePath);
      if (existing !== undefined) {
        if (existing.instance === record.instance && existing.pid === record.pid) {
          writeJsonAtomic(filePath, record);
          return record;
        }
        throw new Error(
          `Backend registration conflict for "${record.workspace}": live owner pid=${existing.pid} url=${existing.url}.`,
        );
      }
      // Existing entry was stale or corrupt and has been pruned; retry claim.
    }
  }

  throw new Error(`Failed to claim backend registration for "${record.workspace}" after ${MAX_CLAIM_ATTEMPTS} attempts.`);
}

export function writeBackendRegistration(
  input: BackendRegistrationInput,
  env: NodeJS.ProcessEnv = process.env,
): BackendRegistration {
  const record = normalizeRegistration(input);
  const filePath = registrationPath(record.workspace, record.configPath, env);
  writeJsonAtomic(filePath, record);
  return record;
}

export function readBackendRegistration(
  workspace: string,
  configPath?: string,
  env: NodeJS.ProcessEnv = process.env,
): BackendRegistration | undefined {
  const filePath = registrationPath(workspace, configPath, env);
  return readAndMaybePrune(filePath);
}

export function listBackendRegistrations(
  env: NodeJS.ProcessEnv = process.env,
): BackendRegistration[] {
  const dir = backendsDir(env);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (isErrnoCode(error, ["ENOENT"])) {
      return [];
    }
    throw error;
  }

  const registrations: BackendRegistration[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) {
      continue;
    }
    const parsed = readAndMaybePrune(join(dir, entry));
    if (parsed !== undefined) {
      registrations.push(parsed);
    }
  }

  registrations.sort((a, b) => {
    if (a.startedAt !== b.startedAt) {
      return a.startedAt - b.startedAt;
    }
    const wsCmp = a.workspace.localeCompare(b.workspace);
    return wsCmp !== 0 ? wsCmp : a.instance.localeCompare(b.instance);
  });

  return registrations;
}

export function removeBackendRegistration(
  workspace: string,
  configPath: string | undefined,
  instance: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const filePath = registrationPath(workspace, configPath, env);
  let raw: unknown;
  try {
    raw = readJsonSafe(filePath);
  } catch {
    return false;
  }
  if (raw === undefined) {
    return false;
  }
  const parsed = parseRegistration(raw);
  if (!parsed || parsed.instance !== instance) {
    return false;
  }
  tryUnlink(filePath);
  return true;
}
