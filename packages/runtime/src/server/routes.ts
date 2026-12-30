/**
 * API router for the rewritten Rin Agent WebUI backend. Implements the RKH-derived
 * frontend contract over Rin Agent's AgentHarness, SessionStore, configs, and
 * local workspace without introducing a second agent runtime.
 */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  inspectProviderCredential,
  isValidProviderName,
  loadAuth,
  loadConfigFile,
  normalizeReasoningEfforts,
  parsePermissionMode,
  parseWorkflowPreset,
  removeOAuthAccount,
  removeProvidersForOAuthDomain,
  saveConfigFile,
  setApiKey,
  setDefaultOAuthAccount,
  type ModelConfig,
  type ProviderConfig,
} from "@ringko-ai/configs";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_RESERVE_OUTPUT_TOKENS,
  estimateMessageTokens,
  estimateToolsTokens,
  type ChatMessage,
  type ToolSpec,
} from "@ringko-ai/sdk";
import { SessionStore, replayMessages } from "@ringko-ai/session";
import { BUILTIN_ROLE_PRESETS } from "@ringko-ai/workflow";
import { SWARM_SNAPSHOT_MAX_MESSAGES } from "../swarm/protocol.ts";
import type { ServerContext } from "./context.ts";
import { resolveApprovalForContext, resolveQuestionForContext } from "./context.ts";
import {
  WEB_PROTOCOL_VERSION,
  errorMessageOf,
  isPlainRecord,
  todoItemsFromStore,
  type RkhSessionSnapshot,
} from "./protocol.ts";
import { json, readJsonBody } from "./http.ts";
import {
  buildSessionSnapshot,
  buildToolLog,
  buildTrajectory,
  finalizeProjection,
  forkSessionWithIndex,
  projectSessionEvents,
  sliceTrajectory,
  toRkhSessionMeta,
} from "./session-view.ts";
import {
  buildInfo,
  reloadSetting,
  setAccessSetting,
  setModeSetting,
  setModelSetting,
  setThinkingSetting,
  setUiSetting,
  setUpdatesSetting,
  type SettingsResult,
} from "./settings.ts";
import {
  BUILTIN_PRESETS,
  discoverProviderModels,
  previewModelContext,
  providersFile,
  saveProviders,
} from "./providers.ts";
import {
  deleteSessionExtras,
  loadSessionExtras,
  loadWebPreferences,
  saveWebPreferences,
  sessionUsageFromExtras,
  setSessionFeedback,
} from "./web-prefs.ts";
import {
  prepareChatRun,
  prepareSteer,
  startChatRun,
  stopActiveRun,
} from "./chat-runner.ts";
import {
  addProject,
  createFilesystemDirectory,
  diffWorkspacePath,
  findProjectById,
  listFilesystemDirectory,
  listWorkspaceDirectory,
  projectsResponse,
  readWorkspaceFileContent,
  receiveUploads,
  removeProject,
  renameProject,
} from "./workspace.ts";
import { buildUsageStatistics, parseUsageQuery } from "./usage.ts";
import { TerminalError } from "./terminals.ts";

export interface ApiDependencies {
  stopBackend(): Promise<void>;
  isStopping(): boolean;
  markStopping(): void;
}

const STATIC_UNAVAILABLE = "This feature is not available in this Rin Agent backend.";

function settingsResponse(result: SettingsResult): Response {
  return result.ok ? json(result.info) : json({ error: result.error }, result.status);
}

function isClientKind(value: unknown): value is "cli" | "web" | "ide" {
  return value === "cli" || value === "web" || value === "ide";
}

function legacyInspect(provider: ProviderConfig, env: NodeJS.ProcessEnv) {
  return inspectProviderCredential(provider, env);
}

function legacySanitizeProvider(provider: ProviderConfig, env: NodeJS.ProcessEnv) {
  return {
    name: provider.name,
    type: provider.type,
    ...(provider.baseURL !== undefined ? { baseURL: provider.baseURL } : {}),
    ...(provider.enabled !== undefined ? { enabled: provider.enabled } : {}),
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.name !== undefined ? { name: model.name } : {}),
      ...(model.reasoningEfforts !== undefined ? { reasoningEfforts: model.reasoningEfforts } : {}),
      ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    })),
    credential: legacyInspect(provider, env),
  };
}

function sanitizeAuthStore(env: NodeJS.ProcessEnv) {
  const store = loadAuth(env);
  const oauth = Object.keys(store.oauth)
    .sort()
    .map((domain) => {
      const entry = store.oauth[domain]!;
      return {
        domain,
        ...(entry.defaultAccountId !== undefined ? { defaultAccountId: entry.defaultAccountId } : {}),
        accounts: entry.accounts.map((account) => ({
          id: account.id,
          ...(account.credential.login !== undefined ? { login: account.credential.login } : {}),
          expires: account.credential.expires,
          authenticatedAt: account.authenticatedAt,
        })),
      };
    });
  const apikeys = Object.keys(store.apikeys)
    .sort()
    .map((providerName) => {
      const entry = store.apikeys[providerName]!;
      const keyCount = entry.keys && entry.keys.length > 0 ? entry.keys.length : 1;
      return {
        providerName,
        ...(entry.providerType !== undefined ? { providerType: entry.providerType } : {}),
        keyCount,
      };
    });
  return { oauth, apikeys };
}

function authStatus(env: NodeJS.ProcessEnv) {
  const store = loadAuth(env);
  const domains = Object.keys(store.oauth)
    .sort()
    .map((domain) => {
      const entry = store.oauth[domain]!;
      return {
        domain,
        defaultAccountId: entry.defaultAccountId ?? null,
        accounts: entry.accounts.map((account) => ({
          id: account.id,
          uuid: account.id,
          login: account.credential.login ?? domain,
          avatarUrl: account.credential.avatarUrl ?? null,
          authenticatedAt: account.authenticatedAt,
          isDefault: entry.defaultAccountId === account.id,
          reauthRequired: false,
        })),
      };
    });
  return domains;
}

function validateHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`Invalid base URL "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RangeError("Base URL must use http:// or https://.");
  }
  return trimmed;
}

function toolSpecsFor(ctx: ServerContext): ToolSpec[] {
  return ctx.harness.tools.list().map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

function estimateHistoryTokens(ctx: ServerContext, events: readonly Parameters<typeof replayMessages>[0][number][]): number {
  const history: ChatMessage[] = replayMessages(events).map((message) => ({
    role: message.role,
    content: message.content,
    ...(message.reasoningContent !== undefined ? { reasoningContent: message.reasoningContent } : {}),
    ...(message.toolCalls !== undefined
      ? { toolCalls: message.toolCalls.map((call) => ({ ...call })) }
      : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
  }));
  let tokens = 0;
  for (const message of history) tokens += estimateMessageTokens(message);
  try {
    tokens += estimateToolsTokens(toolSpecsFor(ctx));
  } catch {
    // Tool schema estimation is optional for the context display.
  }
  return tokens;
}

function sessionContextUsage(ctx: ServerContext, sessionId: string) {
  const meta = ctx.harness.sessions.getMeta(sessionId);
  if (meta === undefined) return undefined;
  const events = ctx.harness.sessions.readEvents(sessionId);
  const selector = meta.model ?? ctx.harness.runtime.model?.selector;
  const providerName = selector?.split("/", 1)[0]?.toLowerCase();
  const modelId = selector !== undefined && selector.includes("/") ? selector.slice(selector.indexOf("/") + 1) : undefined;
  const provider = ctx.harness.runtime.providers.find(
    (entry) => entry.name.toLowerCase() === providerName,
  );
  const modelConfig = provider?.models.find((model) => model.id === modelId);
  const limit = modelConfig?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const used = estimateHistoryTokens(ctx, events);
  return { used, limit, ratio: limit > 0 ? Math.min(1, used / limit) : 0 };
}

function readSessionIdParam(raw: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (
    decoded.length === 0
    || decoded.length > 128
    || decoded.includes("/")
    || decoded.includes("\\")
    || decoded.includes("..")
    || decoded.includes("\0")
  ) {
    return undefined;
  }
  return decoded;
}

async function handleLegacyConnect(ctx: ServerContext, body: Record<string, unknown>): Promise<Response> {
  const env = ctx.env;
  const rawName = typeof body.name === "string" ? body.name.trim() : "";
  const rawType = typeof body.type === "string" ? body.type.trim() : "";
  if (!isValidProviderName(rawName)) {
    return json(
      { error: "Provider name must be a valid ASCII identifier (letters, digits, '.', '_', '-')." },
      400,
    );
  }
  if (rawType.length === 0) {
    return json({ error: "Provider type is required." }, 400);
  }
  let validatedBaseUrl: string | undefined;
  if (typeof body.baseURL === "string" && body.baseURL.trim().length > 0) {
    try {
      validatedBaseUrl = validateHttpBaseUrl(body.baseURL);
    } catch (error) {
      return json({ error: errorMessageOf(error) }, 400);
    }
  } else if (rawType === "openai-compatible") {
    return json({ error: "Base URL is required for openai-compatible providers." }, 400);
  }
  if (!Array.isArray(body.models)) {
    return json({ error: "models must be an array of model IDs or model objects." }, 400);
  }
  const models: ModelConfig[] = [];
  const seenIds = new Set<string>();
  try {
    for (const item of body.models) {
      let id: string;
      let name: string | undefined;
      let reasoningEfforts: Record<string, string> | undefined;
      let contextWindow: number | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (isPlainRecord(item)) {
        id = typeof item.id === "string" ? item.id.trim() : "";
        if (typeof item.name === "string" && item.name.trim().length > 0) {
          name = item.name.trim();
        }
        if (item.reasoningEfforts !== undefined) {
          reasoningEfforts = normalizeReasoningEfforts(item.reasoningEfforts, {
            provider: rawName,
            model: id,
          });
        }
        if (item.contextWindow !== undefined) {
          if (
            typeof item.contextWindow !== "number"
            || !Number.isInteger(item.contextWindow)
            || item.contextWindow < 1
          ) {
            throw new Error(`Model "${id}" contextWindow must be a positive integer.`);
          }
          contextWindow = item.contextWindow;
        }
      } else {
        continue;
      }
      if (id.length === 0 || seenIds.has(id)) continue;
      seenIds.add(id);
      models.push({
        id,
        ...(name !== undefined ? { name } : {}),
        ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
      });
    }
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
  if (models.length === 0) {
    return json({ error: "At least one model ID is required." }, 400);
  }
  const provider: ProviderConfig = {
    name: rawName,
    type: rawType,
    ...(validatedBaseUrl !== undefined ? { baseURL: validatedBaseUrl } : {}),
    enabled: true,
    models,
  };
  try {
    if (typeof body.apiKey === "string" && body.apiKey.trim().length > 0) {
      setApiKey(rawName, body.apiKey.trim(), env, { providerType: rawType });
    }
    ctx.harness.upsertProvider(provider);
    const stored = loadConfigFile(ctx.configPath, env);
    const existing = stored.providers ?? [];
    const lower = rawName.toLowerCase();
    const idx = existing.findIndex((item) => item.name.toLowerCase() === lower);
    const nextProviders =
      idx >= 0
        ? existing.map((item, i) => (i === idx ? provider : item))
        : [...existing, provider];
    const defaultSelector = `${provider.name}/${models[0]!.id}`;
    const nextModel = ctx.harness.runtime.model?.selector ?? stored.model ?? defaultSelector;
    if (ctx.harness.runtime.model === undefined) {
      ctx.harness.setModel(nextModel);
    }
    saveConfigFile(
      {
        ...stored,
        providers: nextProviders,
        model: nextModel,
      },
      ctx.configPath,
      env,
    );
    ctx.sync.publish("config");
    return json({
      provider: legacySanitizeProvider(provider, env),
      providers: ctx.harness.runtime.providers.map((item) => legacySanitizeProvider(item, env)),
      model: ctx.harness.runtime.model?.selector,
    });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

function handleInfo(ctx: ServerContext): Response {
  return json(buildInfo(ctx));
}

function handleSessionsList(ctx: ServerContext): Response {
  const sessions = ctx.harness.sessions.list({ includeArchived: true });
  return json(
    sessions.map((meta) => toRkhSessionMeta(meta, ctx.activeRuns.has(meta.id))),
  );
}

async function handleCreateSession(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const title =
    typeof body.data.title === "string" && body.data.title.trim().length > 0
      ? body.data.title.trim().slice(0, 512)
      : undefined;
  try {
    const created = ctx.harness.sessions.create({
      ...(title !== undefined ? { title } : {}),
      model: ctx.harness.runtime.model?.selector ?? null,
      mode: ctx.harness.runtime.mode,
      workflow: ctx.harness.runtime.workflow,
    });
    ctx.sync.publish("session", created.id);
    return json(toRkhSessionMeta(created, false), 201);
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

function handleGetSession(ctx: ServerContext, id: string): Response {
  const meta = ctx.harness.sessions.getMeta(id);
  if (meta === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const events = ctx.harness.sessions.readEvents(id);
  const busy = ctx.activeRuns.has(id);
  const projection = projectSessionEvents(events);
  const finalized = finalizeProjection(projection, busy);
  const extras = loadSessionExtras(ctx.env, ctx.harness.runtime.workspace, id);
  return json({
    id,
    title: meta.title,
    summary: null,
    archived: meta.archived,
    messages: finalized.messages,
    events: finalized.events,
    tasks: [],
    todos: todoItemsFromStore(ctx.harness.todos.list()),
    usage: sessionUsageFromExtras(extras),
    jobs: [],
    meta,
  });
}

function handleSnapshot(ctx: ServerContext, id: string): Response {
  const meta = ctx.harness.sessions.getMeta(id);
  if (meta === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const events = ctx.harness.sessions.readEvents(id);
  const state = ctx.activeRuns.get(id);
  const busy = state !== undefined && state.busy;
  const extras = loadSessionExtras(ctx.env, ctx.harness.runtime.workspace, id);
  const snapshot: RkhSessionSnapshot = buildSessionSnapshot(meta, events, {
    instance: ctx.instance,
    revision: ctx.sync.revision,
    busy,
    approvals: state !== undefined ? [...state.approvals.values()].map((pending) => pending.approval) : [],
    questions: state !== undefined
      ? [...state.questions.values()].map((pending) => ({
          id: pending.id,
          input: { questions: pending.input.questions.map((q) => ({ ...q })) },
        }))
      : [],
    steering: state !== undefined ? [...state.steering] : [],
    partial: state !== undefined && state.busy ? state.partial : null,
    error: state?.error ?? (busy ? null : ctx.lastRunErrors.get(id) ?? null),
    usage: sessionUsageFromExtras(extras),
    todos: todoItemsFromStore(ctx.harness.todos.list()),
    model: meta.model ?? ctx.harness.runtime.model?.selector ?? null,
  });
  return json(snapshot);
}

function handleSwarmSnapshot(ctx: ServerContext, id: string, url: URL): Response {
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  let messageLimit: number | undefined;
  let since: number | undefined;
  const rawMessages = url.searchParams.get("messages");
  if (rawMessages !== null) {
    if (!/^[1-9]\d*$/.test(rawMessages)) {
      return json({ error: `messages must be an integer between 1 and ${SWARM_SNAPSHOT_MAX_MESSAGES}.` }, 400);
    }
    const parsed = Number(rawMessages);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > SWARM_SNAPSHOT_MAX_MESSAGES) {
      return json({ error: `messages must be an integer between 1 and ${SWARM_SNAPSHOT_MAX_MESSAGES}.` }, 400);
    }
    messageLimit = parsed;
  }
  const rawSince = url.searchParams.get("since");
  if (rawSince !== null) {
    if (!/^(?:0|[1-9]\d*)$/.test(rawSince)) {
      return json({ error: "since must be a non-negative integer." }, 400);
    }
    const parsed = Number(rawSince);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return json({ error: "since must be a non-negative integer." }, 400);
    }
    since = parsed;
  }
  try {
    const swarm = ctx.harness.swarm.getSnapshot(id, {
      ...(messageLimit !== undefined ? { messageLimit } : {}),
      ...(since !== undefined ? { since } : {}),
    });
    return json({ swarm: swarm ?? null });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, error instanceof RangeError ? 400 : 500);
  }
}

async function handleDeleteSession(ctx: ServerContext, id: string): Promise<Response> {
  if (ctx.activeRuns.has(id)) {
    return json({ error: "Cannot delete a running session." }, 409);
  }
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  try {
    ctx.swarmAutoWake.cancel(id);
    await ctx.harness.swarm.disposeSwarm(id);
    const deleted = ctx.harness.sessions.delete(id);
    deleteSessionExtras(ctx.env, ctx.harness.runtime.workspace, id);
    ctx.lastRunErrors.delete(id);
    ctx.sync.publish("session", id);
    return json({ ok: true, deleted });
  } catch (error) {
    const message = errorMessageOf(error);
    return json({ error: message }, message.includes("still stopping") ? 409 : 400);
  }
}

async function handleRenameSession(
  ctx: ServerContext,
  id: string,
  request: Request,
  viaPatch: boolean,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const rawTitle = body.data.title;
  if (typeof rawTitle !== "string") {
    return json({ error: "title must be a string." }, 400);
  }
  const title = rawTitle.trim();
  const maxLength = viaPatch ? 200 : 512;
  if (title.length === 0 || title.length > maxLength) {
    return json({ error: `title must be between 1 and ${maxLength} characters.` }, 400);
  }
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  if (ctx.activeRuns.has(id)) {
    return json({ error: "Cannot rename a running session." }, 409);
  }
  try {
    const updated = ctx.harness.sessions.updateMeta(id, { title });
    ctx.sync.publish("session", id);
    return json(viaPatch ? updated : { id, title: updated.title });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

async function handleArchiveSession(ctx: ServerContext, id: string, request: Request): Promise<Response> {
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  if (ctx.activeRuns.has(id)) {
    return json({ error: "Cannot archive a running session." }, 409);
  }
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const archived = body.data.archived === undefined ? true : body.data.archived === true;
  try {
    ctx.harness.sessions.updateMeta(id, { archived });
    ctx.sync.publish("session", id);
    return json({ id, archived });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

async function handleForkSession(ctx: ServerContext, id: string, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const index =
    typeof body.data.index === "number" && Number.isInteger(body.data.index) && body.data.index >= 0
      ? body.data.index
      : undefined;
  const before = body.data.before === true;
  if (before && index === undefined) {
    return json({ error: "Editing requires a message index." }, 400);
  }
  try {
    const sessionId = forkSessionWithIndex(ctx.harness.sessions, id, {
      ...(index !== undefined ? { index } : {}),
      ...(before ? { before } : {}),
    });
    ctx.sync.publish("session", sessionId);
    return json({ sessionId });
  } catch (error) {
    const message = errorMessageOf(error);
    if (message === "Nothing to branch." || message === "Edit target must be a user message.") {
      return json({ error: message }, 400);
    }
    return json({ error: "Could not fork session." }, 500);
  }
}

function handleGetSessionFeedback(ctx: ServerContext, id: string): Response {
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const extras = loadSessionExtras(ctx.env, ctx.harness.runtime.workspace, id);
  return json(extras.feedback);
}

async function handleSetSessionFeedback(
  ctx: ServerContext,
  id: string,
  request: Request,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const index = body.data.index;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
    return json({ error: "Invalid index." }, 400);
  }
  const value = body.data.value;
  if (value !== "up" && value !== "down" && value !== null && value !== undefined) {
    return json({ error: "Invalid value." }, 400);
  }
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  try {
    setSessionFeedback(
      ctx.env,
      ctx.harness.runtime.workspace,
      id,
      index,
      value === "up" || value === "down" ? value : null,
    );
    ctx.sync.publish("session", id);
    return json({ ok: true });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 500);
  }
}

function parseOptionalCursor(params: URLSearchParams, key: string): number | undefined | null {
  if (!params.has(key)) return undefined;
  const raw = params.get(key) ?? "";
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function handleTrajectory(ctx: ServerContext, id: string, url: URL): Response {
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const before = parseOptionalCursor(url.searchParams, "before");
  const after = parseOptionalCursor(url.searchParams, "after");
  const limit = parseOptionalCursor(url.searchParams, "limit");
  if (before === null || after === null || limit === null) {
    return json({ error: "Invalid trajectory page." }, 400);
  }
  const events = ctx.harness.sessions.readEvents(id);
  const records = buildTrajectory(events);
  return json(
    sliceTrajectory(records, {
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  );
}

function handleToolLog(ctx: ServerContext, id: string, url: URL): Response {
  if (ctx.harness.sessions.getMeta(id) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  const rawOffset = url.searchParams.get("offset") ?? "0";
  const rawLimit = url.searchParams.get("limit") ?? "50";
  if (!/^\d+$/.test(rawOffset) || !/^\d+$/.test(rawLimit)) {
    return json({ error: "Invalid tool log page." }, 400);
  }
  const offset = Number(rawOffset);
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return json({ error: "Invalid tool log page." }, 400);
  }
  const events = ctx.harness.sessions.readEvents(id);
  const entries = buildToolLog(events).reverse();
  return json({ entries: entries.slice(offset, offset + limit), total: entries.length });
}

function handleContext(ctx: ServerContext, id: string): Response {
  const usage = sessionContextUsage(ctx, id);
  if (usage === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  return json(usage);
}

async function handleApproval(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const id = body.data.id;
  const approved = body.data.approved;
  const scope = body.data.scope;
  if (typeof id !== "string" || id.length === 0 || id.length > 128) {
    return json({ error: "valid id required" }, 400);
  }
  if (typeof approved !== "boolean" || (scope !== undefined && scope !== "session" && scope !== "saved")) {
    return json({ error: "Invalid approval decision." }, 400);
  }
  const resolved = resolveApprovalForContext(
    ctx,
    id,
    approved,
    scope === "session" || scope === "saved" ? scope : undefined,
  );
  if (!resolved) {
    return json({ error: "no pending approval" }, 404);
  }
  return json({ ok: true });
}

async function handleAsk(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const id = body.data.id;
  if (typeof id !== "string" || id.length === 0) {
    return json({ error: "Question id required." }, 400);
  }
  if (body.data.cancel === true) {
    const resolved = resolveQuestionForContext(ctx, id, null);
    if (!resolved) return json({ error: "No pending question." }, 404);
    return json({ ok: true });
  }
  const output = body.data.output;
  if (!isPlainRecord(output) || !Array.isArray(output.answers)) {
    return json({ error: "Question output with answers array required." }, 400);
  }
  const answers = output.answers
    .filter((entry): entry is Record<string, unknown> => isPlainRecord(entry) && typeof entry.id === "string")
    .map((entry) => ({
      id: String(entry.id),
      selected: Array.isArray(entry.selected)
        ? entry.selected.filter((item): item is string => typeof item === "string")
        : [],
      ...(typeof entry.custom === "string" ? { custom: entry.custom } : {}),
    }));
  const resolved = resolveQuestionForContext(ctx, id, { answers });
  if (!resolved) {
    return json({ error: "No pending question." }, 404);
  }
  return json({ ok: true });
}

function handlePermissionRules(ctx: ServerContext, url: URL): Response {
  const sessionId = url.searchParams.get("sessionId") ?? "";
  if (sessionId.length > 128) {
    return json({ error: "Invalid session id." }, 400);
  }
  const rules = [...ctx.globalApprovedTools].map((tool) => ({ tool, behavior: "allow" as const }));
  const state = sessionId.length > 0 ? ctx.activeRuns.get(sessionId) : undefined;
  const sessionRules =
    state !== undefined
      ? [...state.sessionApproved].map((tool) => ({ tool, behavior: "allow" as const }))
      : [];
  return json({ workspace: ctx.harness.runtime.workspace, rules, sessionRules });
}

async function handleRemovePermissionRule(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const { workspace, tool, behavior } = body.data;
  if (
    typeof workspace !== "string"
    || typeof tool !== "string"
    || typeof behavior !== "string"
    || (body.data.target !== undefined && typeof body.data.target !== "string")
  ) {
    return json({ error: "Invalid permission rule." }, 400);
  }
  if (workspace !== ctx.harness.runtime.workspace) {
    return json({ error: "Workspace changed; refresh permissions." }, 409);
  }
  const scope = body.data.scope ?? "saved";
  if (scope !== "saved" && scope !== "session") {
    return json({ error: "Invalid permission scope." }, 400);
  }
  const sessionId = typeof body.data.sessionId === "string" ? body.data.sessionId : "";
  if (scope === "session" && sessionId.length === 0) {
    return json({ error: "Invalid session id." }, 400);
  }
  if (scope === "saved") {
    if (!ctx.globalApprovedTools.delete(tool)) {
      return json({ error: "Permission rule not found." }, 404);
    }
    try {
      const prefs = loadWebPreferences(ctx.env);
      saveWebPreferences(ctx.env, { ...prefs, approvedTools: [...ctx.globalApprovedTools] });
    } catch {
      // Best-effort persistence.
    }
    return json({ ok: true });
  }
  const state = ctx.activeRuns.get(sessionId);
  if (state === undefined || !state.sessionApproved.delete(tool)) {
    return json({ error: "Permission rule not found." }, 404);
  }
  return json({ ok: true });
}

function handleAuthGet(ctx: ServerContext): Response {
  const legacy = sanitizeAuthStore(ctx.env);
  return json({
    domains: authStatus(ctx.env),
    ...legacy,
  });
}

async function handleAuthRemove(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const domain = body.data.domain;
  const accountId = body.data.accountId;
  if (typeof domain !== "string" || domain.trim().length === 0) {
    return json({ error: "domain must be a non-empty string." }, 400);
  }
  if (typeof accountId !== "string" || accountId.trim().length === 0) {
    return json({ error: "accountId must be a non-empty string." }, 400);
  }
  try {
    const removedAccount = removeOAuthAccount(domain, accountId, ctx.env);
    const removedProviders = removeProvidersForOAuthDomain(domain, {
      ...(ctx.configPath !== undefined ? { configPath: ctx.configPath } : {}),
      env: ctx.env,
    });
    ctx.harness.removeProvidersByDomain(domain);
    ctx.sync.publish("config");
    return json({
      removedAccount,
      removedProviders,
      providers: ctx.harness.runtime.providers.map((provider) => legacySanitizeProvider(provider, ctx.env)),
      domains: authStatus(ctx.env),
    });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

async function handleAuthDefault(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const domain = body.data.domain;
  const accountId = body.data.accountId;
  if (typeof domain !== "string" || typeof accountId !== "string" || domain.length === 0 || accountId.length === 0) {
    return json({ error: "domain and accountId are required." }, 400);
  }
  try {
    const changed = setDefaultOAuthAccount(domain, accountId, ctx.env);
    if (!changed) {
      return json({ error: "Unknown OAuth account." }, 404);
    }
    return json({ domains: authStatus(ctx.env) });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

async function handleCompact(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const sessionId = typeof body.data.sessionId === "string" ? body.data.sessionId : "";
  if (sessionId.length === 0) {
    return json({ error: "sessionId is required." }, 400);
  }
  if (body.data.instructions !== undefined && typeof body.data.instructions !== "string") {
    return json({ error: "instructions must be a string." }, 400);
  }
  const instructions =
    typeof body.data.instructions === "string" && body.data.instructions.trim().length > 0
      ? body.data.instructions.trim().slice(0, 16_384)
      : undefined;
  if (ctx.activeRuns.has(sessionId)) {
    return json({ error: "Session is busy." }, 409);
  }
  if (ctx.harness.sessions.getMeta(sessionId) === undefined) {
    return json({ error: "Unknown session." }, 404);
  }
  try {
    const result = await ctx.harness.compactSession(sessionId, instructions);
    ctx.sync.publish("session", sessionId);
    return json(result);
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 500);
  }
}

async function handleLegacyRuntimeSettings(ctx: ServerContext, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  try {
    const stored = loadConfigFile(ctx.configPath, ctx.env);
    let nextMode = stored.mode;
    let nextWorkflow = stored.workflow;
    let nextModel = stored.model;

    if (body.data.mode !== undefined) {
      if (typeof body.data.mode !== "string") {
        return json({ error: "mode must be a string." }, 400);
      }
      const parsedMode = parsePermissionMode(body.data.mode);
      ctx.harness.setMode(parsedMode);
      nextMode = parsedMode;
    }
    if (body.data.workflow !== undefined) {
      if (typeof body.data.workflow !== "string") {
        return json({ error: "workflow must be a string." }, 400);
      }
      const parsedWorkflow = parseWorkflowPreset(body.data.workflow);
      ctx.harness.setWorkflow(parsedWorkflow);
      nextWorkflow = parsedWorkflow;
    }
    if (body.data.model !== undefined) {
      if (body.data.model === null || body.data.model === "") {
        ctx.harness.setModel(undefined);
        nextModel = undefined;
      } else if (typeof body.data.model === "string") {
        ctx.harness.setModel(body.data.model);
        nextModel = ctx.harness.runtime.model?.selector;
      } else {
        return json({ error: "model must be a string or null." }, 400);
      }
    }
    saveConfigFile(
      {
        ...stored,
        ...(nextMode !== undefined ? { mode: nextMode } : {}),
        ...(nextWorkflow !== undefined ? { workflow: nextWorkflow } : {}),
        ...(nextModel !== undefined ? { model: nextModel } : { model: undefined }),
      },
      ctx.configPath,
      ctx.env,
    );
    ctx.sync.publish("config");
    return json({
      mode: ctx.harness.runtime.mode,
      workflow: ctx.harness.runtime.workflow,
      ...(ctx.harness.runtime.model !== undefined ? { model: ctx.harness.runtime.model.selector } : {}),
    });
  } catch (error) {
    return json({ error: errorMessageOf(error) }, 400);
  }
}

function handleStatus(ctx: ServerContext): Response {
  return json({
    version: null,
    entries: [
      { label: "cwd", value: ctx.harness.runtime.workspace },
      { label: "permission mode", value: ctx.harness.runtime.mode },
      { label: "workflow", value: ctx.harness.runtime.workflow },
      { label: "model", value: ctx.harness.runtime.model?.selector ?? "(none)" },
      { label: "providers", value: String(ctx.harness.runtime.providers.length) },
      { label: "tools", value: String(ctx.harness.tools.list().length) },
      { label: "active sessions", value: String(ctx.activeRuns.size) },
      { label: "backend authentication", value: ctx.authToken !== undefined ? "Token required" : "Not required" },
    ],
  });
}

export async function handleApiRequest(
  ctx: ServerContext,
  request: Request,
  deps: ApiDependencies,
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method.toUpperCase();

  if (deps.isStopping()) {
    return json({ error: "Backend is closing." }, 503);
  }

  if (method === "GET" && pathname === "/api/info") {
    return handleInfo(ctx);
  }

  if (method === "GET" && pathname === "/api/backend") {
    let cli = 0;
    let web = 0;
    let ide = 0;
    for (const client of ctx.attachedClients.values()) {
      if (client.kind === "cli") cli += 1;
      else if (client.kind === "web") web += 1;
      else if (client.kind === "ide") ide += 1;
    }
    return json({
      protocol: WEB_PROTOCOL_VERSION,
      instance: ctx.instance,
      workspace: ctx.harness.runtime.workspace,
      configPath: ctx.configPath !== undefined ? resolve(ctx.configPath) : null,
      lifecycle: {
        version: 1,
        managed: false,
        clients: ctx.attachedClients.size,
        cli,
        web,
        ide,
        webui: ctx.webuiEnabled,
      },
    });
  }

  if (method === "POST" && pathname === "/api/backend/clients") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const kind = body.data.kind;
    if (!isClientKind(kind)) {
      return json({ error: "Client kind must be one of: cli, web, ide." }, 400);
    }
    const id = randomUUID();
    ctx.attachedClients.set(id, { kind, attachedAt: Date.now() });
    return json({ id, instance: ctx.instance, ttlMs: 15_000, heartbeatMs: 3_000 }, 201);
  }

  if (pathname.startsWith("/api/backend/clients/") && (method === "DELETE" || method === "PUT")) {
    const id = pathname.slice("/api/backend/clients/".length);
    if (id.length === 0 || id.includes("/")) {
      return json({ error: "Invalid client id." }, 400);
    }
    if (method === "DELETE") {
      ctx.attachedClients.delete(id);
      return json({ ok: true });
    }
    if (!ctx.attachedClients.has(id)) {
      return json({ error: "Frontend lease expired or was released." }, 404);
    }
    return json({ id, instance: ctx.instance, ttlMs: 15_000, heartbeatMs: 3_000 });
  }

  if (method === "POST" && pathname === "/api/backend/persist") {
    return json({ ok: true });
  }

  if (method === "POST" && pathname === "/api/backend/stop") {
    if (ctx.activeRuns.size > 0) {
      return json(
        { error: "Cannot stop backend while active runs are in progress.", activeRuns: ctx.activeRuns.size },
        409,
      );
    }
    if (!deps.isStopping()) {
      deps.markStopping();
      setTimeout(() => {
        void deps.stopBackend();
      }, 10);
    }
    return json({ ok: true });
  }

  if (method === "GET" && pathname === "/api/status") {
    return handleStatus(ctx);
  }

  if (method === "GET" && pathname === "/api/sync") {
    return ctx.sync.stream(request);
  }

  if (method === "POST" && pathname === "/api/runs") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const prepared = prepareChatRun(ctx, body.data);
    if (!prepared.ok) {
      return json({ error: prepared.error }, prepared.status);
    }
    const started = startChatRun(ctx, prepared.run, () => {});
    void started.done.catch(() => {});
    return json({ sessionId: prepared.run.sessionId }, 202);
  }

  if (method === "POST" && pathname === "/api/chat") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const prepared = prepareChatRun(ctx, body.data);
    if (!prepared.ok) {
      return json({ error: prepared.error }, prepared.status);
    }
    const run = prepared.run;
    const encoder = new TextEncoder();
    let closed = false;
    let abortRequested = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown): void => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
          }
        };
        send("session", { sessionId: run.sessionId });
        const started = startChatRun(ctx, run, send);
        void started.done.finally(() => {
          if (abortRequested || closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
        });
      },
      cancel() {
        // Per WebUI semantics, a disconnected stream does not cancel the run;
        // clients synchronize through /api/sync and /snapshot, and stop explicitly.
        closed = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  if (method === "GET" && pathname === "/api/sessions") {
    return handleSessionsList(ctx);
  }

  if (method === "POST" && pathname === "/api/sessions") {
    return await handleCreateSession(ctx, request);
  }

  if (pathname.startsWith("/api/sessions/")) {
    const rest = pathname.slice("/api/sessions/".length);
    const slash = rest.indexOf("/");
    const rawId = slash >= 0 ? rest.slice(0, slash) : rest;
    const action = slash >= 0 ? rest.slice(slash + 1) : "";
    const id = readSessionIdParam(rawId);
    if (id === undefined) {
      return json({ error: "Invalid session id." }, 400);
    }
    if (action.length === 0) {
      if (method === "GET") return handleGetSession(ctx, id);
      if (method === "PATCH") return await handleRenameSession(ctx, id, request, true);
      if (method === "DELETE") return await handleDeleteSession(ctx, id);
      return json({ error: "Not found." }, 404);
    }
    if (!action.includes("/")) {
      if (action === "snapshot" && method === "GET") return handleSnapshot(ctx, id);
      if (action === "swarm" && method === "GET") return handleSwarmSnapshot(ctx, id, url);
      if (action === "swarm" && method === "GET") return handleSwarmSnapshot(ctx, id, url);
      if (action === "title" && method === "POST") return await handleRenameSession(ctx, id, request, false);
      if (action === "archive" && method === "POST") return await handleArchiveSession(ctx, id, request);
      if (action === "fork" && method === "POST") return await handleForkSession(ctx, id, request);
      if (action === "feedback" && method === "GET") return handleGetSessionFeedback(ctx, id);
      if (action === "feedback" && method === "POST") return await handleSetSessionFeedback(ctx, id, request);
      if (action === "trajectory" && method === "GET") return handleTrajectory(ctx, id, url);
      if (action === "tool-log" && method === "GET") return handleToolLog(ctx, id, url);
      if (action === "context" && method === "GET") return handleContext(ctx, id);
      if (action === "stop" && method === "POST") {
        if (ctx.harness.sessions.getMeta(id) === undefined) {
          return json({ error: "Unknown session." }, 404);
        }
        stopActiveRun(ctx, id);
        return json({ ok: true });
      }
      if (action === "steer" && method === "POST") {
        if (ctx.harness.sessions.getMeta(id) === undefined) {
          return json({ error: "Unknown session." }, 404);
        }
        const body = await readJsonBody(request);
        if (!body.ok) return body.response;
        const prepared = prepareSteer(ctx, id, body.data);
        if (!prepared.ok) {
          return json({ error: prepared.error }, prepared.status);
        }
        return json({ ok: true, id: prepared.id });
      }
      if (action === "task-detail" && method === "GET") {
        return json({ error: "Unknown task in this session." }, 404);
      }
      if (action === "task-cancel" && method === "POST") {
        return json({ error: "Unknown task in this run." }, 404);
      }
      if (action === "jobs" && method === "POST") {
        return json({ error: "Unknown job in this session." }, 404);
      }
      if (action === "shell" && method === "POST") {
        const body = await readJsonBody(request);
        if (!body.ok) return body.response;
        if (typeof body.data.command !== "string" || body.data.command.trim().length === 0) {
          return json({ error: "A shell command is required." }, 400);
        }
        return json(
          { error: "Shell jobs are not available in this Rin Agent backend. Ask the agent to run commands instead." },
          501,
        );
      }
    }
    return json({ error: "Not found." }, 404);
  }

  if (method === "POST" && pathname === "/api/approval") {
    return await handleApproval(ctx, request);
  }

  if (method === "POST" && pathname === "/api/ask") {
    return await handleAsk(ctx, request);
  }

  if (method === "GET" && pathname === "/api/permissions") {
    return handlePermissionRules(ctx, url);
  }

  if (method === "DELETE" && pathname === "/api/permissions") {
    return await handleRemovePermissionRule(ctx, request);
  }

  if (method === "GET" && pathname === "/api/presets") {
    return json({ presets: BUILTIN_PRESETS });
  }

  if (method === "GET" && pathname === "/api/providers") {
    return json(providersFile(ctx));
  }

  if (method === "PUT" && pathname === "/api/providers") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const result = saveProviders(ctx, body.data);
    return result.ok ? json(result.info) : json({ error: result.error }, result.status);
  }

  if (method === "POST" && pathname === "/api/providers/context") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const result = previewModelContext(ctx, body.data);
    return result.ok ? json(result.data) : json({ error: result.error }, result.status);
  }

  if (method === "POST" && pathname === "/api/providers/models") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const result = await discoverProviderModels(ctx, body.data, request.signal);
    return result.ok ? json(result.data) : json({ error: result.error }, result.status);
  }

  if (method === "POST" && pathname === "/api/providers/connect") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return await handleLegacyConnect(ctx, body.data);
  }

  if (method === "POST" && pathname === "/api/model") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setModelSetting(ctx, body.data));
  }

  if (method === "POST" && pathname === "/api/thinking") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setThinkingSetting(ctx, body.data));
  }

  if (method === "POST" && pathname === "/api/ui") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setUiSetting(ctx, body.data));
  }

  if (method === "POST" && pathname === "/api/updates") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setUpdatesSetting(ctx, body.data));
  }

  if (method === "POST" && (pathname === "/api/access" || pathname === "/api/permission")) {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setAccessSetting(ctx, body.data));
  }

  if (method === "POST" && pathname === "/api/mode") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    return settingsResponse(setModeSetting(ctx, body.data));
  }

  if (method === "POST" && pathname === "/api/compact") {
    return await handleCompact(ctx, request);
  }

  if (method === "POST" && pathname === "/api/reload") {
    return settingsResponse(reloadSetting(ctx));
  }

  if (method === "PATCH" && pathname === "/api/runtime/settings") {
    return await handleLegacyRuntimeSettings(ctx, request);
  }

  if (method === "GET" && pathname === "/api/usage") {
    let parsed;
    try {
      parsed = parseUsageQuery(url.searchParams);
    } catch {
      return json({ error: "Invalid usage statistics filters." }, 400);
    }
    if (!parsed.ok) {
      return json({ error: parsed.error }, 400);
    }
    try {
      return json(buildUsageStatistics(ctx, parsed.query));
    } catch {
      return json({ error: "Could not read workspace usage statistics." }, 500);
    }
  }

  if (method === "GET" && pathname === "/api/auth") {
    return handleAuthGet(ctx);
  }

  if (method === "POST" && pathname === "/api/auth/remove") {
    return await handleAuthRemove(ctx, request);
  }

  if (method === "POST" && pathname === "/api/auth/default") {
    return await handleAuthDefault(ctx, request);
  }

  if (method === "POST" && pathname === "/api/auth/oauth") {
    return json(
      { error: "Interactive OAuth sign-in is not available in this backend. Configure API-key providers in Settings > Providers." },
      501,
    );
  }

  if (method === "GET" && pathname.startsWith("/api/auth/oauth/")) {
    return json({ error: "OAuth flow not found." }, 404);
  }

  if (method === "GET" && pathname === "/api/auth/quota") {
    return json({ tiers: [] });
  }

  if (method === "GET" && pathname === "/api/projects") {
    return json(projectsResponse(ctx.harness.runtime.workspace, ctx.env));
  }

  if (method === "POST" && pathname === "/api/projects") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const rawPath = typeof body.data.path === "string" ? body.data.path : "";
    const rawName = typeof body.data.name === "string" ? body.data.name : undefined;
    try {
      const response = addProject(ctx.harness.runtime.workspace, ctx.env, rawPath, rawName);
      ctx.sync.publish("workspace");
      return json(response);
    } catch (error) {
      return json({ error: errorMessageOf(error) }, 400);
    }
  }

  if (pathname.startsWith("/api/projects/")) {
    const rest = pathname.slice("/api/projects/".length);
    const slash = rest.indexOf("/");
    const rawId = slash >= 0 ? rest.slice(0, slash) : rest;
    const action = slash >= 0 ? rest.slice(slash + 1) : "";
    let id: string;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      return json({ error: "Invalid project id." }, 400);
    }
    if (action === "" && method === "PATCH") {
      const body = await readJsonBody(request);
      if (!body.ok) return body.response;
      const rawName = typeof body.data.name === "string" ? body.data.name : "";
      try {
        const response = renameProject(ctx.harness.runtime.workspace, ctx.env, id, rawName);
        ctx.sync.publish("workspace");
        return json(response);
      } catch (error) {
        const message = errorMessageOf(error);
        if (message === "Unknown project.") return json({ error: message }, 404);
        return json({ error: message }, error instanceof RangeError ? 400 : 409);
      }
    }
    if (action === "" && method === "DELETE") {
      try {
        const removed = removeProject(ctx.harness.runtime.workspace, ctx.env, id);
        if (removed.removedWasCurrent && removed.nextWorkspacePath !== undefined && ctx.activeRuns.size === 0) {
          try {
            await ctx.switchWorkspace(removed.nextWorkspacePath);
          } catch {
            // Keep current workspace if next path is no longer accessible.
          }
        }
        ctx.sync.publish("workspace");
        return json(projectsResponse(ctx.harness.runtime.workspace, ctx.env));
      } catch (error) {
        const message = errorMessageOf(error);
        return json({ error: message }, message === "Unknown project." ? 404 : 409);
      }
    }
    if (action === "current" && method === "POST") {
      const target = findProjectById(ctx.harness.runtime.workspace, ctx.env, id);
      if (target === undefined) {
        return json({ error: "Unknown project." }, 404);
      }
      try {
        await ctx.switchWorkspace(target.path);
        return json(projectsResponse(ctx.harness.runtime.workspace, ctx.env));
      } catch (error) {
        const message = errorMessageOf(error);
        return json({ error: message }, error instanceof RangeError ? 400 : 409);
      }
    }
    if (action === "sessions" && method === "GET") {
      const target = findProjectById(ctx.harness.runtime.workspace, ctx.env, id);
      if (target === undefined) {
        return json({ error: "Unknown project." }, 404);
      }
      const isActive =
        (process.platform === "win32"
          ? target.path.toLowerCase() === ctx.harness.runtime.workspace.toLowerCase()
          : target.path === ctx.harness.runtime.workspace);
      const store = isActive
        ? ctx.harness.sessions
        : new SessionStore({ workspace: target.path, env: ctx.env });
      const sessions = store.list({ includeArchived: true });
      return json(
        sessions.map((meta) => toRkhSessionMeta(meta, isActive && ctx.activeRuns.has(meta.id))),
      );
    }
    return json({ error: "Not found." }, 404);
  }

  if (method === "GET" && pathname === "/api/fs/list") {
    try {
      return json(listFilesystemDirectory(url.searchParams.get("path")));
    } catch (error) {
      return json({ error: errorMessageOf(error) }, 400);
    }
  }

  if (method === "POST" && pathname === "/api/fs/mkdir") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    const parent = typeof body.data.path === "string" ? body.data.path : "";
    const name = typeof body.data.name === "string" ? body.data.name : "";
    try {
      return json({ path: createFilesystemDirectory(parent, name) });
    } catch (error) {
      return json({ error: errorMessageOf(error) }, 400);
    }
  }

  if (method === "GET" && pathname === "/api/workspace/files") {
    try {
      return json(listWorkspaceDirectory(ctx.harness.runtime.workspace, url.searchParams.get("path") ?? ""));
    } catch {
      return json(
        { error: "Cannot inspect this workspace path. It must be a regular directory inside the workspace." },
        400,
      );
    }
  }

  if (method === "GET" && pathname === "/api/workspace/file") {
    try {
      return json(readWorkspaceFileContent(ctx.harness.runtime.workspace, url.searchParams.get("path") ?? ""));
    } catch {
      return json(
        { error: "Cannot inspect this workspace path. It must be a regular file inside the workspace." },
        400,
      );
    }
  }

  if (method === "GET" && pathname === "/api/workspace/diff") {
    try {
      return json(
        await diffWorkspacePath(ctx.harness.runtime.workspace, url.searchParams.get("path") ?? "", request.signal),
      );
    } catch {
      return json(
        { error: "Git diff is unavailable for this path. Ensure git is installed and the workspace is a Git repository." },
        400,
      );
    }
  }

  if (method === "POST" && pathname === "/api/upload") {
    try {
      const files = await receiveUploads(request, ctx.harness.runtime.workspace);
      return json({ files });
    } catch (error) {
      return json({ error: errorMessageOf(error) }, error instanceof RangeError ? 400 : 500);
    }
  }

  if (method === "POST" && pathname === "/api/terminal") {
    const body = await readJsonBody(request);
    if (!body.ok) return body.response;
    try {
      return json(ctx.terminals.create(body.data.cols, body.data.rows));
    } catch (error) {
      if (error instanceof TerminalError) {
        return json({ error: error.message }, error.status);
      }
      return json({ error: "Cannot start terminal." }, 500);
    }
  }

  if (method === "DELETE" && pathname.startsWith("/api/terminal/")) {
    const id = pathname.slice("/api/terminal/".length);
    if (id.length === 0 || id.includes("/")) {
      return json({ error: "Invalid terminal session." }, 400);
    }
    await ctx.terminals.dispose(id);
    return json({ ok: true });
  }

  if (pathname === "/api/mcp" || pathname.startsWith("/api/mcp/")) {
    if (method === "GET" && pathname === "/api/mcp") {
      return json({ servers: [], map: {} });
    }
    if (method === "GET" && pathname === "/api/mcp/connected") {
      return json({ servers: [], errors: [] });
    }
    return json({ error: `MCP connectors are not supported by this Rin Agent backend. ${STATIC_UNAVAILABLE}` }, 501);
  }

  if (pathname === "/api/skills" || pathname.startsWith("/api/skills/")) {
    if (method === "GET" && pathname === "/api/skills") {
      await ctx.harness.loadPlugins();
      return json(ctx.harness.skills.list());
    }
    return json({ error: `Skill management is not available in this Rin Agent backend. ${STATIC_UNAVAILABLE}` }, 501);
  }

  if (pathname === "/api/plugins" || pathname.startsWith("/api/plugins/")) {
    if (method === "GET" && pathname === "/api/plugins") {
      await ctx.harness.loadPlugins();
      const list = ctx.harness.plugins.list();
      return json({
        plugins: list.filter((p) => p.status !== "error"),
        candidates: list,
        errors: ctx.harness.plugins.errors(),
      });
    }
    return json({ error: `Plugin management is not available in this Rin Agent backend. ${STATIC_UNAVAILABLE}` }, 501);
  }

  if (pathname === "/api/workflows" || pathname.startsWith("/api/workflows/")) {
    if (method === "GET" && pathname === "/api/workflows") {
      await ctx.harness.loadPlugins();
      return json({
        workflows: ctx.harness.workflows.list(),
        roles: Object.values(BUILTIN_ROLE_PRESETS),
      });
    }
    return json({ error: `Workflow mutation is not available in this Rin Agent backend. ${STATIC_UNAVAILABLE}` }, 501);
  }

  return json({ error: "Not found." }, 404);
}
