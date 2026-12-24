/**
 * Usage statistics aggregation from WebUI per-session usage sidecars.
 */
import type { ServerContext } from "./context.ts";
import { loadSessionExtras } from "./web-prefs.ts";
import {
  addUsage,
  sumSessionUsage,
  type RkhSessionUsage,
  type RkhUsageBucket,
  type RkhUsageRequest,
} from "./protocol.ts";

export interface UsageStatisticsQuery {
  start?: number;
  end?: number;
  sessionId?: string;
  provider?: string;
  model?: string;
  kind?: "primary" | "task" | "compaction" | "metadata" | "unknown";
  offset?: number;
  limit?: number;
}

export interface RkhUsageStatistics {
  workspace: string;
  generatedAt: number;
  summary: RkhSessionUsage | null;
  averageDurationMs: number | null;
  timedCalls: number;
  sessions: number;
  providers: RkhUsageBucket[];
  models: RkhUsageBucket[];
  trend: RkhUsageBucket[];
  grain: "day" | "month";
  requests: RkhUsageRequest[];
  total: number;
  offset: number;
  limit: number;
  options: { providers: string[]; models: string[] };
  coverage: {
    scannedSessions: number;
    unreportedSessions: number;
    skippedSessions: number;
    deduplicatedCalls: number;
    limited: boolean;
  };
}

const USAGE_KINDS = new Set(["primary", "task", "compaction", "metadata", "unknown"]);
const MAX_USAGE_LIMIT = 200;

export type UsageQueryParse =
  | { readonly ok: true; readonly query: UsageStatisticsQuery }
  | { readonly ok: false; readonly error: string };

function parseOptionalNumber(params: URLSearchParams, key: string): number | undefined | null {
  const raw = params.get(key);
  if (raw === null || raw.length === 0) return undefined;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function parseUsageQuery(params: URLSearchParams): UsageQueryParse {
  const start = parseOptionalNumber(params, "start");
  const end = parseOptionalNumber(params, "end");
  const offset = parseOptionalNumber(params, "offset");
  const limit = parseOptionalNumber(params, "limit");
  if (start === null || end === null || offset === null || limit === null) {
    return { ok: false, error: "Invalid usage statistics filters." };
  }
  if (start !== undefined && end !== undefined && start > end) {
    return { ok: false, error: "Invalid usage statistics range." };
  }
  const rawKind = params.get("kind");
  if (rawKind !== null && rawKind.length > 0 && !USAGE_KINDS.has(rawKind)) {
    return { ok: false, error: "Invalid usage call kind." };
  }
  const sessionId = params.get("sessionId") ?? undefined;
  if (sessionId !== undefined && (sessionId.length > 128 || sessionId.includes("\0"))) {
    return { ok: false, error: "Invalid session id." };
  }
  const provider = params.get("provider") ?? undefined;
  const model = params.get("model") ?? undefined;
  if ((provider !== undefined && provider.length > 256) || (model !== undefined && model.length > 256)) {
    return { ok: false, error: "Invalid usage filter." };
  }
  return {
    ok: true,
    query: {
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined ? { end } : {}),
      ...(sessionId !== undefined && sessionId.length > 0 ? { sessionId } : {}),
      ...(provider !== undefined && provider.length > 0 ? { provider } : {}),
      ...(model !== undefined && model.length > 0 ? { model } : {}),
      ...(rawKind !== null && rawKind.length > 0 ? { kind: rawKind as UsageStatisticsQuery["kind"] } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit: Math.min(MAX_USAGE_LIMIT, Math.max(1, limit)) } : {}),
    },
  };
}

function splitSelector(selector: string | null): { provider: string | null; model: string | null } {
  if (selector === null) return { provider: null, model: null };
  const slash = selector.indexOf("/");
  if (slash <= 0) return { provider: null, model: selector };
  return { provider: selector.slice(0, slash), model: selector.slice(slash + 1) };
}

function bucket(key: string, requests: readonly RkhUsageRequest[]): RkhUsageBucket {
  const usage = sumSessionUsage(requests.map((request) => request.usage));
  const durations = requests
    .map((request) => request.durationMs)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  return {
    key,
    usage,
    averageDurationMs:
      durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
    timedCalls: durations.length,
  };
}

function groupBuckets(
  requests: readonly RkhUsageRequest[],
  keyOf: (request: RkhUsageRequest) => string,
): RkhUsageBucket[] {
  const groups = new Map<string, RkhUsageRequest[]>();
  for (const request of requests) {
    const key = keyOf(request);
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [request]);
    else list.push(request);
  }
  return [...groups.entries()]
    .map(([key, list]) => bucket(key, list))
    .sort((a, b) => {
      const aTokens = a.usage?.totalTokens ?? 0;
      const bTokens = b.usage?.totalTokens ?? 0;
      if (aTokens !== bTokens) return bTokens - aTokens;
      return a.key.localeCompare(b.key);
    });
}

function localDayKey(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function localMonthKey(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function buildUsageStatistics(ctx: ServerContext, query: UsageStatisticsQuery): RkhUsageStatistics {
  const { harness, env } = ctx;
  const workspace = harness.runtime.workspace;
  const sessions = harness.sessions.list({ includeArchived: true });
  const allRequests: RkhUsageRequest[] = [];
  let unreportedSessions = 0;
  for (const meta of sessions) {
    let extras;
    try {
      extras = loadSessionExtras(env, workspace, meta.id);
    } catch {
      continue;
    }
    if (extras.usage.length === 0) {
      unreportedSessions += 1;
      continue;
    }
    const fallback = splitSelector(meta.model);
    extras.usage.forEach((record, index) => {
      allRequests.push({
        id: `${meta.id}:${index}`,
        sessionId: meta.id,
        sessionTitle: meta.title,
        time: record.time,
        provider: record.provider ?? fallback.provider,
        model: record.model ?? fallback.model,
        kind: record.kind,
        durationMs: record.durationMs,
        usage: record.usage,
      });
    });
  }
  const filtered = allRequests.filter((request) => {
    if (query.start !== undefined && request.time < query.start) return false;
    if (query.end !== undefined && request.time >= query.end) return false;
    if (query.sessionId !== undefined && request.sessionId !== query.sessionId) return false;
    if (query.provider !== undefined && (request.provider ?? "") !== query.provider) return false;
    if (query.model !== undefined && (request.model ?? "") !== query.model) return false;
    if (query.kind !== undefined && request.kind !== query.kind) return false;
    return true;
  });
  filtered.sort((a, b) => b.time - a.time);
  const offset = Math.max(0, query.offset ?? 0);
  const limit = Math.min(MAX_USAGE_LIMIT, Math.max(1, query.limit ?? 25));
  const page = filtered.slice(offset, offset + limit);

  let summary: RkhSessionUsage | null = null;
  for (const request of filtered) {
    summary = summary === null ? { ...request.usage } : addUsage(summary, request.usage);
  }
  const durations = filtered
    .map((request) => request.durationMs)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  const times = filtered.map((request) => request.time);
  const minTime = times.length > 0 ? Math.min(...times) : 0;
  const maxTime = times.length > 0 ? Math.max(...times) : 0;
  const grain: "day" | "month" = maxTime - minTime > 60 * 24 * 60 * 60 * 1000 ? "month" : "day";
  const trend = groupBuckets(filtered, (request) =>
    grain === "month" ? localMonthKey(request.time) : localDayKey(request.time),
  ).sort((a, b) => a.key.localeCompare(b.key));

  const sessionIds = new Set(filtered.map((request) => request.sessionId));
  const allProviders = [...new Set(allRequests.map((request) => request.provider ?? "").filter((value) => value.length > 0))].sort();
  const allModels = [...new Set(allRequests.map((request) => request.model ?? "").filter((value) => value.length > 0))].sort();

  return {
    workspace,
    generatedAt: Date.now(),
    summary,
    averageDurationMs:
      durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) / durations.length : null,
    timedCalls: durations.length,
    sessions: sessionIds.size,
    providers: groupBuckets(filtered, (request) => request.provider ?? ""),
    models: groupBuckets(filtered, (request) => request.model ?? ""),
    trend,
    grain,
    requests: page,
    total: filtered.length,
    offset,
    limit,
    options: { providers: allProviders, models: allModels },
    coverage: {
      scannedSessions: sessions.length,
      unreportedSessions,
      skippedSessions: 0,
      deduplicatedCalls: 0,
      limited: false,
    },
  };
}
