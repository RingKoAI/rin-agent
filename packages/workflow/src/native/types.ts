import type { SwarmCapability } from "../types.ts";

export const NATIVE_SWARM_VERSION = 1 as const;
export const NATIVE_SWARM_MAX_TITLE = 120;
export const NATIVE_SWARM_MAX_BRIEF = 32 * 1024;
export const NATIVE_SWARM_MAX_MODEL = 256;
export const NATIVE_SWARM_MAX_ERROR = 2048;
export const NATIVE_SWARM_MAX_MEMBERS = 32;

export type NativeSwarmRoleKind = "worker" | "narrator" | "monitor";

export type NativeSwarmMemberStatus =
  | "idle"
  | "working"
  | "waiting"
  | "stopped"
  | "failed"
  | "killed";

export type NativeSwarmWakeMode = "mentions" | "anything";
export type NativeSwarmWorkspaceMode = "inherit" | "share" | "branch";

export interface NativeSwarmMeta {
  readonly version: typeof NATIVE_SWARM_VERSION;
  readonly coordinatorSessionId: string;
  readonly title: string;
  readonly workspace: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt?: number;
  readonly coordinatorLastReadSeq: number;
}

export interface NativeSwarmMember {
  readonly name: string;
  readonly role: string;
  readonly roleKind: NativeSwarmRoleKind;
  readonly sessionId: string;
  readonly brief: string;
  readonly model: string;
  readonly capabilities: readonly SwarmCapability[];
  readonly workspaceMode: NativeSwarmWorkspaceMode;
  readonly workspace: string;
  readonly workspaceOwned: boolean;
  readonly workspaceBranch?: string;
  readonly wakeMode: NativeSwarmWakeMode;
  readonly status: NativeSwarmMemberStatus;
  readonly lastReadSeq: number;
  readonly lastPostSeq: number;
  readonly postCount: number;
  readonly turns: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastActiveAt?: number;
  readonly lastError?: string;
  readonly parent?: string;
}

export interface NativeSwarmRoster {
  readonly version: typeof NATIVE_SWARM_VERSION;
  readonly members: readonly NativeSwarmMember[];
}

export const NATIVE_SWARM_MEMBER_STATUSES: readonly NativeSwarmMemberStatus[] = [
  "idle",
  "working",
  "waiting",
  "stopped",
  "failed",
  "killed",
];

export type MemberStatusCounts = Readonly<Record<NativeSwarmMemberStatus, number>>;

export function countMemberStatuses(members: readonly NativeSwarmMember[]): MemberStatusCounts {
  const counts: Record<NativeSwarmMemberStatus, number> = {
    idle: 0,
    working: 0,
    waiting: 0,
    stopped: 0,
    failed: 0,
    killed: 0,
  };
  for (const member of members) {
    counts[member.status] += 1;
  }
  return counts;
}

export function isNativeSwarmMemberStatus(value: unknown): value is NativeSwarmMemberStatus {
  return typeof value === "string" && (NATIVE_SWARM_MEMBER_STATUSES as readonly string[]).includes(value);
}

export interface NativeSwarmMemberPatch {
  readonly status?: NativeSwarmMemberStatus;
  readonly wakeMode?: NativeSwarmWakeMode;
  readonly lastReadSeq?: number;
  readonly lastPostSeq?: number;
  readonly postCount?: number;
  readonly turns?: number;
  readonly model?: string;
  readonly lastActiveAt?: number | null;
  readonly lastError?: string | null;
  readonly workspace?: string;
  readonly workspaceMode?: NativeSwarmWorkspaceMode;
  readonly workspaceOwned?: boolean;
  readonly workspaceBranch?: string | null;
}

export function patchMember(member: NativeSwarmMember, patch: NativeSwarmMemberPatch): NativeSwarmMember {
  const next: NativeSwarmMember = {
    ...member,
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.wakeMode !== undefined ? { wakeMode: patch.wakeMode } : {}),
    ...(patch.lastReadSeq !== undefined ? { lastReadSeq: patch.lastReadSeq } : {}),
    ...(patch.lastPostSeq !== undefined ? { lastPostSeq: patch.lastPostSeq } : {}),
    ...(patch.postCount !== undefined ? { postCount: patch.postCount } : {}),
    ...(patch.turns !== undefined ? { turns: patch.turns } : {}),
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.lastActiveAt !== undefined ? { lastActiveAt: patch.lastActiveAt ?? undefined } : {}),
    ...(patch.lastError !== undefined ? { lastError: patch.lastError ?? undefined } : {}),
    ...(patch.workspace !== undefined ? { workspace: patch.workspace } : {}),
    ...(patch.workspaceMode !== undefined ? { workspaceMode: patch.workspaceMode } : {}),
    ...(patch.workspaceOwned !== undefined ? { workspaceOwned: patch.workspaceOwned } : {}),
    ...(patch.workspaceBranch !== undefined ? { workspaceBranch: patch.workspaceBranch ?? undefined } : {}),
    updatedAt: Date.now(),
  };
  return Object.freeze(next);
}