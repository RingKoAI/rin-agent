/**
 * Wire shapes consumed by the Rin Agent WebUI. These mirror the RKH frontend's
 * browser contracts while the backing state comes from Rin Agent's own runtime,
 * session store, and configuration.
 */
import type { UsageMetrics } from "@ringko-ai/sdk";
import type { SessionEvent, SessionMessage } from "@ringko-ai/session";

export const WEB_PROTOCOL_VERSION = 1 as const;
export const MAX_HTTP_BODY_BYTES = 1024 * 1024;
export const MAX_CHAT_PROMPT_CHARS = 65_536;
export const MAX_ACTIVE_RUNS = 16;
export const MAX_APPROVAL_WAIT_MS = 10 * 60_000;
export const MAX_TERMINAL_SESSIONS = 16;
export const MAX_WORKSPACE_LIST_ENTRIES = 2000;
export const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;
export const MAX_WORKSPACE_DIFF_BYTES = 1024 * 1024;
export const MAX_UPLOAD_FILES = 16;
export const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 32 * 1024 * 1024;
export const MAX_USAGE_RECORDS_PER_SESSION = 2000;

export type AccessMode = "approval" | "assist" | "full";
export type PermissionPreset = "read-only" | "default" | "full-access";
export type BusyEnterMode = "queue" | "steer";

export interface RkhServerMessage {
  sourceSeq?: number;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCallId?: string;
  failed?: boolean;
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
  reasoning?: string;
}

export interface RkhSessionEvent {
  type: string;
  seq: number;
  time: number;
  data?: unknown;
  ignorable?: boolean;
}

export interface RkhApproval {
  id: string;
  toolName: string;
  riskLevel: "low" | "medium" | "high";
  riskKind: "safe" | "workspace_file" | "workspace_write" | "external_file" | "network" | "shell";
  reason: string;
  target: string | null;
}

export interface RkhPendingSteer {
  id: string;
  content: string;
}

export interface RkhSessionUsage {
  calls: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheHitRate: number | null;
  cacheReportedCalls: number;
  partial: boolean;
  outputTokensPerSecond?: number | null;
}

export interface RkhPartialResponse {
  content: string;
  reasoning: string;
  toolInputs?: Array<{ id: string; name: string; text: string; complete: boolean; truncated: boolean }>;
}

export interface RkhTodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export interface RkhSessionMeta {
  id: string;
  createdAt: number;
  cwd: string | null;
  title?: string | null;
  summary?: string | null;
  archived?: boolean;
  busy?: boolean;
}

export interface RkhSessionSnapshot {
  id: string;
  instance: string;
  revision: number;
  title: string | null;
  summary: string | null;
  archived: boolean;
  model?: string | null;
  messages: RkhServerMessage[];
  events: RkhSessionEvent[];
  busy: boolean;
  approvals: RkhApproval[];
  questions: Array<{ id: string; input: { questions: Array<Record<string, unknown>> } }>;
  tasks: unknown[];
  todos: RkhTodoItem[];
  jobs: unknown[];
  steering?: RkhPendingSteer[];
  partial: RkhPartialResponse | null;
  loop: null;
  error: string | null;
  usage?: RkhSessionUsage | null;
}

export interface RkhToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface RkhToolLogEntry {
  id: string;
  callId: string;
  name: string;
  arguments: unknown;
  turn: number | null;
  requestedAt: number;
  startedAt: number | null;
  completedAt: number | null;
  status: "pending" | "success" | "error";
  result: string | null;
}

export type RkhTrajectoryKind = "user" | "assistant" | "model" | "tool" | "task" | "compaction" | "session";

export interface RkhTrajectoryRecord {
  seq: number;
  time: number;
  type: string;
  kind: RkhTrajectoryKind;
  turn: number | null;
  taskId?: string;
  agent?: "main" | "subagent";
  label: string;
  preview: string;
  details: string;
  truncated: boolean;
  failed: boolean;
  durationMs: number | null;
}

export interface RkhTrajectoryPage {
  records: RkhTrajectoryRecord[];
  hasOlder: boolean;
  hasNewer: boolean;
  lastSeq: number;
}

export interface RkhUsageRequest {
  id: string;
  sessionId: string;
  sessionTitle: string | null;
  time: number;
  provider: string | null;
  model: string | null;
  kind: "primary" | "task" | "compaction" | "metadata" | "unknown";
  durationMs: number | null;
  usage: RkhSessionUsage;
}

export interface RkhUsageBucket {
  key: string;
  usage: RkhSessionUsage | null;
  averageDurationMs: number | null;
  timedCalls: number;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseToolArguments(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) || Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw: raw.slice(0, 4096) };
  }
}

export function toSessionUsage(usage: UsageMetrics, durationMs: number | null = null): RkhSessionUsage {
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  const cached = usage.cachedInputTokens;
  const hasCache = cached !== undefined;
  return {
    calls: 1,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadTokens: hasCache ? cached : null,
    cacheWriteTokens: null,
    cacheHitRate: hasCache && inputTokens > 0 ? Math.min(1, cached / inputTokens) : null,
    cacheReportedCalls: hasCache ? 1 : 0,
    partial: false,
    outputTokensPerSecond:
      durationMs !== null && durationMs > 0 && outputTokens >= 0
        ? outputTokens / (durationMs / 1000)
        : null,
  };
}

export function addUsage(target: RkhSessionUsage, next: RkhSessionUsage): RkhSessionUsage {
  const input = (target.inputTokens ?? 0) + (next.inputTokens ?? 0);
  const output = (target.outputTokens ?? 0) + (next.outputTokens ?? 0);
  const cacheRead =
    target.cacheReadTokens === null && next.cacheReadTokens === null
      ? null
      : (target.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0);
  const calls = target.calls + next.calls;
  const cacheReportedCalls = target.cacheReportedCalls + next.cacheReportedCalls;
  return {
    calls,
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: null,
    cacheHitRate:
      cacheRead !== null && cacheReportedCalls > 0 && input > 0
        ? Math.min(1, cacheRead / input)
        : null,
    cacheReportedCalls,
    partial: target.partial || next.partial,
  };
}

export function sumSessionUsage(usages: readonly RkhSessionUsage[]): RkhSessionUsage | null {
  if (usages.length === 0) return null;
  let total: RkhSessionUsage | null = null;
  for (const usage of usages) {
    total = total === null ? { ...usage } : addUsage(total, usage);
  }
  return total;
}

function clip(value: string, limit: number): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

export function previewText(value: string, limit = 140): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length > limit ? `${single.slice(0, limit)}…` : single;
}

export function clipTrajectoryDetails(value: string, limit = 24_000): { details: string; truncated: boolean } {
  const result = clip(value, limit);
  return { details: result.text, truncated: result.truncated };
}

export function toRkhApproval(request: {
  readonly toolName: string;
  readonly riskLevel: "read" | "write" | "execute";
  readonly reason: string;
}, id: string, target: string | null = null): RkhApproval {
  const riskLevel = request.riskLevel === "read" ? "low" : request.riskLevel === "write" ? "medium" : "high";
  const riskKind = request.riskLevel === "read" ? "safe" : request.riskLevel === "write" ? "workspace_write" : "shell";
  return {
    id,
    toolName: request.toolName,
    riskLevel,
    riskKind,
    reason: request.reason,
    target,
  };
}

export function todoItemsFromStore(
  items: ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }>,
): RkhTodoItem[] {
  return items.map((item) => ({
    content: item.title,
    status: item.status === "in_progress" ? "in_progress" : item.status === "pending" ? "pending" : "completed",
  }));
}

export function isSessionNotFound(error: unknown): boolean {
  return errorMessageOf(error).includes("not found");
}

export function assertNeverCheck(_value: never): void {
  // Compile-time exhaustiveness guard used by switch statements.
}

export type { SessionEvent, SessionMessage };
