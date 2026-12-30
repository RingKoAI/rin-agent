import { existsSync, lstatSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseModelSelector, readJsonSafe, writeJsonAtomic } from "@ringko-ai/configs";
import { isValidWorkerName } from "../roster.ts";
import type { SwarmCapability } from "../types.ts";
import {
  NATIVE_SWARM_OVERVIEW_MAX_BYTES,
  createNativeSwarmOverview,
  validateNativeSwarmOverview,
  validateNativeSwarmOverviewDraft,
  type NativeSwarmOverview,
  type NativeSwarmOverviewContext,
  type NativeSwarmOverviewDraft,
} from "./overview.ts";
import { NativeSwarmBoard } from "./board.ts";
import {
  NATIVE_SWARM_MAX_BRIEF,
  NATIVE_SWARM_MAX_ERROR,
  NATIVE_SWARM_MAX_MEMBERS,
  NATIVE_SWARM_MAX_MODEL,
  NATIVE_SWARM_MAX_TITLE,
  NATIVE_SWARM_VERSION,
  isNativeSwarmMemberStatus,
  type NativeSwarmMember,
  type NativeSwarmMemberStatus,
  type NativeSwarmMeta,
  type NativeSwarmRoleKind,
  type NativeSwarmRoster,
  type NativeSwarmWakeMode,
  type NativeSwarmWorkspaceMode,
} from "./types.ts";

export const NATIVE_SWARM_META_MAX_BYTES = 256 * 1024;
export const NATIVE_SWARM_ROSTER_MAX_BYTES = 8 * 1024 * 1024;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROLE_KINDS = ["worker", "narrator", "monitor"] as const;
const WORKSPACE_MODES = ["inherit", "share", "branch"] as const;
const WAKE_MODES = ["mentions", "anything"] as const;
const CAPABILITIES = ["read", "write", "execute"] as const;
const ROLE_MAX_LENGTH = 64;
const WORKSPACE_BRANCH_MAX_LENGTH = 200;

export interface NativeSwarmStoreOptions {
  /** Directory of the coordinator session. The swarm lives in its "swarm" child. */
  readonly sessionDir: string;
  readonly coordinatorSessionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf(value: unknown, allowed: readonly string[]): value is string {
  return typeof value === "string" && allowed.includes(value);
}

function requireString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") throw new RangeError(`${label} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new RangeError(`${label} must not be empty.`);
  if (trimmed.length > maxLength) throw new RangeError(`${label} must be at most ${maxLength} characters.`);
  if (trimmed.includes("\0")) throw new RangeError(`${label} must not contain NUL bytes.`);
  return trimmed;
}

function optionalString(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  const text = requireString(value, label, maxLength);
  return text;
}

function requireTimestamp(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative finite number.`);
  }
  return value;
}

function requireCount(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer.`);
  }
  return value;
}

function parseMember(raw: unknown, index: number): NativeSwarmMember {
  if (!isRecord(raw)) throw new RangeError(`Swarm member ${index + 1} must be an object.`);
  const name = raw.name;
  if (typeof name !== "string" || !isValidWorkerName(name)) {
    throw new RangeError(`Swarm member ${index + 1} has an invalid name.`);
  }
  const role = requireString(raw.role, `Swarm member ${name} role`, ROLE_MAX_LENGTH);
  if (!isOneOf(raw.roleKind, ROLE_KINDS)) {
    throw new RangeError(`Swarm member ${name} has invalid roleKind "${String(raw.roleKind)}".`);
  }
  const sessionId = raw.sessionId;
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new RangeError(`Swarm member ${name} has an invalid session id.`);
  }
  const brief = raw.brief;
  if (typeof brief !== "string" || brief.trim().length === 0 || brief.length > NATIVE_SWARM_MAX_BRIEF) {
    throw new RangeError(`Swarm member ${name} has an invalid brief.`);
  }
  const model = requireString(raw.model, `Swarm member ${name} model`, NATIVE_SWARM_MAX_MODEL);
  parseModelSelector(model);
  if (!Array.isArray(raw.capabilities)) {
    throw new RangeError(`Swarm member ${name} capabilities must be an array.`);
  }
  const capabilities: SwarmCapability[] = [];
  const seenCapabilities = new Set<string>();
  for (const rawCapability of raw.capabilities) {
    if (!isOneOf(rawCapability, CAPABILITIES)) {
      throw new RangeError(`Swarm member ${name} has invalid capability "${String(rawCapability)}".`);
    }
    if (!seenCapabilities.has(rawCapability)) {
      seenCapabilities.add(rawCapability);
      capabilities.push(rawCapability as SwarmCapability);
    }
  }
  if (!isOneOf(raw.workspaceMode, WORKSPACE_MODES)) {
    throw new RangeError(`Swarm member ${name} has invalid workspaceMode "${String(raw.workspaceMode)}".`);
  }
  const workspace = raw.workspace;
  if (typeof workspace !== "string" || workspace.trim().length === 0 || workspace.includes("\0") || !isAbsolute(workspace)) {
    throw new RangeError(`Swarm member ${name} has an invalid workspace.`);
  }
  if (typeof raw.workspaceOwned !== "boolean") {
    throw new RangeError(`Swarm member ${name} workspaceOwned must be a boolean.`);
  }
  const workspaceBranch = optionalString(raw.workspaceBranch, `Swarm member ${name} workspaceBranch`, WORKSPACE_BRANCH_MAX_LENGTH);
  if (!isOneOf(raw.wakeMode, WAKE_MODES)) {
    throw new RangeError(`Swarm member ${name} has invalid wakeMode "${String(raw.wakeMode)}".`);
  }
  if (!isNativeSwarmMemberStatus(raw.status)) {
    throw new RangeError(`Swarm member ${name} has invalid status "${String(raw.status)}".`);
  }
  const lastReadSeq = requireCount(raw.lastReadSeq, `Swarm member ${name} lastReadSeq`);
  const lastPostSeq = requireCount(raw.lastPostSeq, `Swarm member ${name} lastPostSeq`);
  const postCount = requireCount(raw.postCount, `Swarm member ${name} postCount`);
  const turns = requireCount(raw.turns, `Swarm member ${name} turns`);
  const createdAt = requireTimestamp(raw.createdAt, `Swarm member ${name} createdAt`);
  const updatedAt = requireTimestamp(raw.updatedAt, `Swarm member ${name} updatedAt`);
  const lastActiveAt = raw.lastActiveAt === undefined ? undefined : requireTimestamp(raw.lastActiveAt, `Swarm member ${name} lastActiveAt`);
  const lastError = optionalString(raw.lastError, `Swarm member ${name} lastError`, NATIVE_SWARM_MAX_ERROR);
  let parent: string | undefined;
  if (raw.parent !== undefined) {
    if (typeof raw.parent !== "string" || !isValidWorkerName(raw.parent)) {
      throw new RangeError(`Swarm member ${name} has an invalid parent.`);
    }
    parent = raw.parent;
  }

  return {
    name,
    role,
    roleKind: raw.roleKind as NativeSwarmRoleKind,
    sessionId,
    brief,
    model,
    capabilities,
    workspaceMode: raw.workspaceMode as NativeSwarmWorkspaceMode,
    workspace,
    workspaceOwned: raw.workspaceOwned,
    ...(workspaceBranch !== undefined ? { workspaceBranch } : {}),
    wakeMode: raw.wakeMode as NativeSwarmWakeMode,
    status: raw.status as NativeSwarmMemberStatus,
    lastReadSeq,
    lastPostSeq,
    postCount,
    turns,
    createdAt,
    updatedAt,
    ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    ...(parent !== undefined ? { parent } : {}),
  };
}

function parseMeta(raw: unknown, expectedSessionId: string): NativeSwarmMeta {
  if (!isRecord(raw)) throw new RangeError("Swarm meta must be an object.");
  if (raw.version !== NATIVE_SWARM_VERSION) {
    throw new RangeError(`Unsupported native swarm version "${String(raw.version)}".`);
  }
  const coordinatorSessionId = raw.coordinatorSessionId;
  if (typeof coordinatorSessionId !== "string" || coordinatorSessionId !== expectedSessionId) {
    throw new RangeError("Swarm meta belongs to a different coordinator session.");
  }
  const title = requireString(raw.title, "Swarm title", NATIVE_SWARM_MAX_TITLE);
  const workspace = raw.workspace;
  if (typeof workspace !== "string" || workspace.trim().length === 0 || workspace.includes("\0") || !isAbsolute(workspace)) {
    throw new RangeError("Swarm workspace must be an absolute path.");
  }
  const createdAt = requireTimestamp(raw.createdAt, "Swarm createdAt");
  const updatedAt = requireTimestamp(raw.updatedAt, "Swarm updatedAt");
  const completedAt = raw.completedAt === undefined ? undefined : requireTimestamp(raw.completedAt, "Swarm completedAt");
  const coordinatorLastReadSeq = requireCount(raw.coordinatorLastReadSeq, "Swarm coordinatorLastReadSeq");
  return {
    version: NATIVE_SWARM_VERSION,
    coordinatorSessionId,
    title,
    workspace,
    createdAt,
    updatedAt,
    ...(completedAt !== undefined ? { completedAt } : {}),
    coordinatorLastReadSeq,
  };
}

function parseRoster(raw: unknown): NativeSwarmRoster {
  if (!isRecord(raw)) throw new RangeError("Swarm roster must be an object.");
  if (raw.version !== NATIVE_SWARM_VERSION) {
    throw new RangeError(`Unsupported native swarm roster version "${String(raw.version)}".`);
  }
  if (!Array.isArray(raw.members)) throw new RangeError("Swarm roster members must be an array.");
  if (raw.members.length > NATIVE_SWARM_MAX_MEMBERS) {
    throw new RangeError(`Swarm roster exceeds the maximum of ${NATIVE_SWARM_MAX_MEMBERS} members.`);
  }
  const members: NativeSwarmMember[] = [];
  const names = new Set<string>();
  const sessions = new Set<string>();
  for (let index = 0; index < raw.members.length; index += 1) {
    const member = parseMember(raw.members[index], index);
    if (names.has(member.name)) throw new RangeError(`Duplicate swarm member name "${member.name}".`);
    if (sessions.has(member.sessionId)) throw new RangeError(`Duplicate swarm member session "${member.sessionId}".`);
    names.add(member.name);
    sessions.add(member.sessionId);
    members.push(member);
  }
  return { version: NATIVE_SWARM_VERSION, members };
}

function assertSessionId(value: string): string {
  if (typeof value !== "string" || !SESSION_ID_PATTERN.test(value)) {
    throw new RangeError("Invalid coordinator session id for a native swarm store.");
  }
  return value;
}

function assertAbsoluteDir(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0") || !isAbsolute(value)) {
    throw new RangeError("Native swarm session directory must be an absolute path.");
  }
  return resolve(value);
}

/**
 * Durable native swarm state kept next to its coordinator session:
 *   <sessionDir>/swarm/{meta.json,members.json,board.jsonl,overview.json}
 * All JSON reads are bounded and every persisted shape is validated before use.
 */
export class NativeSwarmStore {
  readonly coordinatorSessionId: string;
  readonly directory: string;
  private boardInstance: NativeSwarmBoard | undefined;

  constructor(options: NativeSwarmStoreOptions) {
    this.coordinatorSessionId = assertSessionId(options.coordinatorSessionId);
    const sessionDir = assertAbsoluteDir(options.sessionDir);
    this.directory = join(sessionDir, "swarm");
  }

  get metaPath(): string {
    return join(this.directory, "meta.json");
  }

  get membersPath(): string {
    return join(this.directory, "members.json");
  }

  get overviewPath(): string {
    return join(this.directory, "overview.json");
  }

  get board(): NativeSwarmBoard {
    if (this.boardInstance === undefined) {
      this.boardInstance = new NativeSwarmBoard({ filePath: join(this.directory, "board.jsonl") });
    }
    return this.boardInstance;
  }

  exists(): boolean {
    return existsSync(this.metaPath);
  }

  create(meta: NativeSwarmMeta, roster: NativeSwarmRoster): void {
    const validatedMeta = parseMeta(meta, this.coordinatorSessionId);
    const validatedRoster = parseRoster(roster);
    // Members first, meta last: meta is the commit marker for a new swarm.
    writeJsonAtomic(this.membersPath, validatedRoster);
    writeJsonAtomic(this.metaPath, validatedMeta);
  }

  readMeta(): NativeSwarmMeta {
    const raw = readJsonSafe(this.metaPath, NATIVE_SWARM_META_MAX_BYTES);
    if (raw === undefined) throw new Error("Native swarm meta does not exist.");
    return Object.freeze(parseMeta(raw, this.coordinatorSessionId));
  }

  writeMeta(meta: NativeSwarmMeta): void {
    writeJsonAtomic(this.metaPath, parseMeta(meta, this.coordinatorSessionId));
  }

  readRoster(): NativeSwarmRoster {
    const raw = readJsonSafe(this.membersPath, NATIVE_SWARM_ROSTER_MAX_BYTES);
    if (raw === undefined) throw new Error("Native swarm roster does not exist.");
    return Object.freeze(parseRoster(raw));
  }

  writeRoster(roster: NativeSwarmRoster): void {
    writeJsonAtomic(this.membersPath, parseRoster(roster));
  }

  readOverview(context: NativeSwarmOverviewContext): NativeSwarmOverview | undefined {
    const raw = readJsonSafe(this.overviewPath, NATIVE_SWARM_OVERVIEW_MAX_BYTES);
    if (raw === undefined) return undefined;
    return validateNativeSwarmOverview(raw, context);
  }

  writeOverview(overview: NativeSwarmOverview, context: NativeSwarmOverviewContext): NativeSwarmOverview {
    const validated = validateNativeSwarmOverview(overview, context);
    writeJsonAtomic(this.overviewPath, validated);
    return validated;
  }

  writeOverviewDraft(draft: NativeSwarmOverviewDraft, context: NativeSwarmOverviewContext): NativeSwarmOverview {
    const validatedDraft = validateNativeSwarmOverviewDraft(draft, context);
    const overview = createNativeSwarmOverview(validatedDraft, context);
    writeJsonAtomic(this.overviewPath, overview);
    return overview;
  }

  remove(): boolean {
    if (!existsSync(this.directory)) return false;
    let stat;
    try {
      stat = lstatSync(this.directory);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error("Refusing to remove a non-directory native swarm path.");
    }
    rmSync(this.directory, { recursive: true, force: true });
    return true;
  }
}
