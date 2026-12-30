// Read-only native swarm snapshot API for the WebUI.

import { BASE, UnauthorizedError, authHeaders } from './http';

export type SwarmMemberStatus = 'idle' | 'working' | 'waiting' | 'stopped' | 'failed' | 'killed';
export type SwarmRoleKind = 'worker' | 'narrator' | 'monitor';
export type SwarmWorkspaceMode = 'inherit' | 'share' | 'branch';
export type SwarmWakeMode = 'mentions' | 'anything';
export type SwarmThreadState = 'queued' | 'active' | 'blocked' | 'review' | 'done' | 'failed';
export type SwarmAttentionKind = 'decision' | 'failure' | 'review' | 'stuck' | 'quota' | 'error' | 'fyi';
export type SwarmSeverity = 'high' | 'med' | 'low';

export interface SwarmMember {
  name: string;
  role: string;
  roleKind: SwarmRoleKind;
  sessionId: string;
  model: string;
  status: SwarmMemberStatus;
  wakeMode: SwarmWakeMode;
  workspaceMode: SwarmWorkspaceMode;
  workspace: string;
  ownedWorkspace: boolean;
  branch?: string;
  turns: number;
  posts: number;
  unread: number;
  lastReadSeq: number;
  lastPostSeq: number;
  active: boolean;
  lastActiveAt?: number;
  lastError?: string;
}

export interface SwarmMessage {
  seq: number;
  id: string;
  from: string;
  to: string[];
  broadcast: boolean;
  content: string;
  timestamp: string;
  depth: number;
  kind?: string;
}

export interface SwarmOverviewThread {
  id: string;
  title: string;
  goal?: string;
  now?: string;
  state?: SwarmThreadState;
  members: string[];
}

export interface SwarmOverviewAttention {
  id: string;
  kind: SwarmAttentionKind;
  severity?: SwarmSeverity;
  title: string;
  detail?: string;
  refs?: number[];
}

export interface SwarmOverview {
  version: number;
  asOfSeq: number;
  updatedAt: string;
  headline?: string;
  goal?: { title: string; line?: string };
  threads?: SwarmOverviewThread[];
  attention?: SwarmOverviewAttention[];
}

export interface SwarmSnapshot {
  coordinatorSessionId: string;
  title: string;
  head: number;
  coordinatorUnread: number;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
  members: SwarmMember[];
  overview?: SwarmOverview;
  messages: SwarmMessage[];
  hasMoreMessages: boolean;
}

export interface SwarmSnapshotResponse {
  swarm: SwarmSnapshot | null;
}

export async function fetchSwarmSnapshot(id: string, signal?: AbortSignal): Promise<SwarmSnapshot | null> {
  const response = await fetch(`${BASE}/api/sessions/${encodeURIComponent(id)}/swarm`, {
    headers: authHeaders(),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (response.status === 401) throw new UnauthorizedError();
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: unknown } | null;
    const message = typeof body?.error === "string" ? body.error : `Swarm request failed (${response.status}).`;
    throw new Error(message);
  }
  const body = (await response.json()) as SwarmSnapshotResponse;
  return body.swarm ?? null;
}
