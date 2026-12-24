/**
 * WebUI-only preferences and per-session sidecars (usage log + feedback) kept
 * outside the model transcript so Rin Agent's core session schema stays stable.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  backendKey,
  readJsonSafe,
  rinRoot,
  writeJsonAtomic,
} from "@ringko-ai/configs";
import {
  MAX_USAGE_RECORDS_PER_SESSION,
  isPlainRecord,
  sumSessionUsage,
  type BusyEnterMode,
  type RkhSessionUsage,
} from "./protocol.ts";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_FAVORITE_MODELS = 64;
const MAX_FAVORITE_LENGTH = 256;

export interface WebPreferences {
  expandThinking: boolean;
  expandTools: boolean;
  busyEnter: BusyEnterMode;
  favoriteModels: string[];
  updates: { checkOnStartup: boolean; autoUpdate: boolean };
  approvedTools: string[];
}

export const DEFAULT_WEB_PREFERENCES: WebPreferences = Object.freeze({
  expandThinking: false,
  expandTools: false,
  busyEnter: "queue",
  favoriteModels: [],
  updates: Object.freeze({ checkOnStartup: false, autoUpdate: false }),
  approvedTools: [],
});

export interface UsageRecord {
  time: number;
  provider: string | null;
  model: string | null;
  kind: "primary" | "task" | "compaction" | "metadata" | "unknown";
  durationMs: number | null;
  usage: RkhSessionUsage;
}

export interface SessionExtras {
  feedback: Record<number, "up" | "down">;
  usage: UsageRecord[];
}

const USAGE_KINDS = new Set(["primary", "task", "compaction", "metadata", "unknown"]);

function validateSessionId(id: string): string {
  if (!SESSION_ID_PATTERN.test(id) || id.includes("..")) {
    throw new RangeError(`Invalid session id "${id}".`);
  }
  return id;
}

function webRoot(env: NodeJS.ProcessEnv): string {
  return join(rinRoot(env), "web");
}

function preferencesPath(env: NodeJS.ProcessEnv): string {
  return join(webRoot(env), "preferences.json");
}

function sessionStateDir(env: NodeJS.ProcessEnv, workspace: string): string {
  return join(webRoot(env), backendKey(workspace));
}

function sessionFilePath(env: NodeJS.ProcessEnv, workspace: string, sessionId: string): string {
  return join(sessionStateDir(env, workspace), `${validateSessionId(sessionId)}.json`);
}

function parseFavoriteModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_FAVORITE_LENGTH) continue;
    if (!result.includes(trimmed)) result.push(trimmed);
    if (result.length >= MAX_FAVORITE_MODELS) break;
  }
  return result;
}

function parseApprovedTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 128 || trimmed.includes("\0")) continue;
    if (!result.includes(trimmed)) result.push(trimmed);
    if (result.length >= 256) break;
  }
  return result;
}

export function loadWebPreferences(env: NodeJS.ProcessEnv): WebPreferences {
  let raw: unknown;
  try {
    raw = readJsonSafe(preferencesPath(env));
  } catch {
    return {
      ...DEFAULT_WEB_PREFERENCES,
      favoriteModels: [],
      approvedTools: [],
      updates: { ...DEFAULT_WEB_PREFERENCES.updates },
    };
  }
  if (!isPlainRecord(raw)) {
    return {
      ...DEFAULT_WEB_PREFERENCES,
      favoriteModels: [],
      approvedTools: [],
      updates: { ...DEFAULT_WEB_PREFERENCES.updates },
    };
  }
  const updates = isPlainRecord(raw.updates) ? raw.updates : {};
  return {
    expandThinking: typeof raw.expandThinking === "boolean" ? raw.expandThinking : DEFAULT_WEB_PREFERENCES.expandThinking,
    expandTools: typeof raw.expandTools === "boolean" ? raw.expandTools : DEFAULT_WEB_PREFERENCES.expandTools,
    busyEnter: raw.busyEnter === "steer" ? "steer" : "queue",
    favoriteModels: parseFavoriteModels(raw.favoriteModels),
    updates: {
      checkOnStartup: typeof updates.checkOnStartup === "boolean" ? updates.checkOnStartup : false,
      autoUpdate: typeof updates.autoUpdate === "boolean" ? updates.autoUpdate : false,
    },
    approvedTools: parseApprovedTools(raw.approvedTools),
  };
}

export function saveWebPreferences(env: NodeJS.ProcessEnv, prefs: WebPreferences): void {
  writeJsonAtomic(preferencesPath(env), {
    expandThinking: prefs.expandThinking,
    expandTools: prefs.expandTools,
    busyEnter: prefs.busyEnter,
    favoriteModels: parseFavoriteModels(prefs.favoriteModels),
    updates: {
      checkOnStartup: prefs.updates.checkOnStartup,
      autoUpdate: prefs.updates.autoUpdate,
    },
    approvedTools: parseApprovedTools(prefs.approvedTools),
  });
}

function parseUsageRecord(raw: unknown): UsageRecord | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.time !== "number" || !Number.isFinite(raw.time)) return undefined;
  if (raw.provider !== null && typeof raw.provider !== "string") return undefined;
  if (raw.model !== null && typeof raw.model !== "string") return undefined;
  if (typeof raw.kind !== "string" || !USAGE_KINDS.has(raw.kind)) return undefined;
  if (raw.durationMs !== null && (typeof raw.durationMs !== "number" || !Number.isFinite(raw.durationMs))) return undefined;
  const usage = raw.usage;
  if (!isPlainRecord(usage)) return undefined;
  if (typeof usage.calls !== "number" || !Number.isSafeInteger(usage.calls) || usage.calls < 1) return undefined;
  const nullableCount = (key: string): number | null | undefined => {
    const value = usage[key];
    if (value === null) return null;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    return undefined;
  };
  const inputTokens = nullableCount("inputTokens");
  const outputTokens = nullableCount("outputTokens");
  const totalTokens = nullableCount("totalTokens");
  const cacheReadTokens = nullableCount("cacheReadTokens");
  const cacheWriteTokens = nullableCount("cacheWriteTokens");
  const cacheHitRate = usage.cacheHitRate === null
    ? null
    : typeof usage.cacheHitRate === "number" && usage.cacheHitRate >= 0 && usage.cacheHitRate <= 1
      ? usage.cacheHitRate
      : undefined;
  if (
    inputTokens === undefined
    || outputTokens === undefined
    || totalTokens === undefined
    || cacheReadTokens === undefined
    || cacheWriteTokens === undefined
    || cacheHitRate === undefined
  ) {
    return undefined;
  }
  if (
    typeof usage.cacheReportedCalls !== "number"
    || !Number.isSafeInteger(usage.cacheReportedCalls)
    || usage.cacheReportedCalls < 0
    || usage.cacheReportedCalls > usage.calls
    || typeof usage.partial !== "boolean"
  ) {
    return undefined;
  }
  const parsed: UsageRecord = {
    time: raw.time,
    provider: raw.provider as string | null,
    model: raw.model as string | null,
    kind: raw.kind as UsageRecord["kind"],
    durationMs: raw.durationMs as number | null,
    usage: {
      calls: usage.calls,
      inputTokens,
      outputTokens,
      totalTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitRate,
      cacheReportedCalls: usage.cacheReportedCalls,
      partial: usage.partial,
      ...(typeof usage.outputTokensPerSecond === "number" && Number.isFinite(usage.outputTokensPerSecond)
        ? { outputTokensPerSecond: usage.outputTokensPerSecond }
        : {}),
    },
  };
  return parsed;
}

export function loadSessionExtras(
  env: NodeJS.ProcessEnv,
  workspace: string,
  sessionId: string,
): SessionExtras {
  let raw: unknown;
  try {
    raw = readJsonSafe(sessionFilePath(env, workspace, sessionId));
  } catch {
    return { feedback: {}, usage: [] };
  }
  if (!isPlainRecord(raw)) return { feedback: {}, usage: [] };
  const feedback: Record<number, "up" | "down"> = {};
  if (isPlainRecord(raw.feedback)) {
    for (const [key, value] of Object.entries(raw.feedback)) {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && (value === "up" || value === "down")) {
        feedback[index] = value;
      }
    }
  }
  const usage: UsageRecord[] = [];
  if (Array.isArray(raw.usage)) {
    for (const entry of raw.usage) {
      const parsed = parseUsageRecord(entry);
      if (parsed !== undefined) usage.push(parsed);
    }
  }
  return { feedback, usage };
}

function saveSessionExtras(
  env: NodeJS.ProcessEnv,
  workspace: string,
  sessionId: string,
  extras: SessionExtras,
): void {
  const feedbackEntries: Record<string, "up" | "down"> = {};
  for (const [key, value] of Object.entries(extras.feedback)) {
    feedbackEntries[key] = value;
  }
  writeJsonAtomic(sessionFilePath(env, workspace, sessionId), {
    feedback: feedbackEntries,
    usage: extras.usage.slice(-MAX_USAGE_RECORDS_PER_SESSION),
  });
}

export function appendUsageRecord(
  env: NodeJS.ProcessEnv,
  workspace: string,
  sessionId: string,
  record: UsageRecord,
): void {
  const extras = loadSessionExtras(env, workspace, sessionId);
  extras.usage = [...extras.usage, record].slice(-MAX_USAGE_RECORDS_PER_SESSION);
  saveSessionExtras(env, workspace, sessionId, extras);
}

export function setSessionFeedback(
  env: NodeJS.ProcessEnv,
  workspace: string,
  sessionId: string,
  index: number,
  value: "up" | "down" | null,
): void {
  const extras = loadSessionExtras(env, workspace, sessionId);
  if (value === null) delete extras.feedback[index];
  else extras.feedback[index] = value;
  saveSessionExtras(env, workspace, sessionId, extras);
}

export function deleteSessionExtras(
  env: NodeJS.ProcessEnv,
  workspace: string,
  sessionId: string,
): void {
  const target = sessionFilePath(env, workspace, sessionId);
  if (existsSync(target)) {
    rmSync(target, { force: true });
  }
}

export function sessionUsageFromExtras(extras: SessionExtras): RkhSessionUsage | null {
  return sumSessionUsage(extras.usage.map((record) => record.usage));
}
