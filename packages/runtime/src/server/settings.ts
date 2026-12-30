/**
 * Info, runtime settings, access mapping, UI preferences, and reload handlers.
 */
import {
  DEFAULT_COMPACTION_SETTINGS,
  DEFAULT_THINKING_LEVEL,
  WORKFLOW_PRESETS,
  findModelConfig,
  isThinkingLevel,
  loadConfigFile,
  modelThinkingLevels,
  parsePermissionMode,
  parseRuntimeConfig,
  parseThinkingLevel,
  parseWorkflowPreset,
  resolveWorkflowPolicy,
  saveConfigFile,
  type PermissionMode,
  type StoredConfig,
  type WorkflowPreset,
} from "@ringko-ai/configs";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_RESERVE_OUTPUT_TOKENS,
  estimateToolsTokens,
  type ToolSpec,
} from "@ringko-ai/sdk";
import {
  MAX_ACTIVE_RUNS,
  WEB_PROTOCOL_VERSION,
  errorMessageOf,
  isPlainRecord,
  type AccessMode,
  type BusyEnterMode,
  type PermissionPreset,
} from "./protocol.ts";
import type { ServerContext } from "./context.ts";
import { loadWebPreferences, saveWebPreferences } from "./web-prefs.ts";
import { projectForWorkspace } from "./workspace.ts";

export interface RkhInfo {
  workspace: string;
  version: string | null;
  license: string | null;
  project: { id: string; name: string } | null;
  auth: { required: boolean };
  access: { id: string; label: string; summary: string };
  accessMode: AccessMode;
  permissionPreset: PermissionPreset | "custom";
  runtimeMode: PermissionMode;
  sandboxMode: "read-only" | "workspace-write" | "danger-full-access";
  permission: AccessMode;
  mode: { id: string; label: string; description: string | null };
  workflows: Array<{ id: string; label: string; description: string | null }>;
  context: { used: number; limit: number };
  thinking: string | null;
  thinkingLevels: string[];
  expandThinking: boolean;
  expandTools: boolean;
  busyEnter: BusyEnterMode;
  favoriteModels: string[];
  updates: { checkOnStartup: boolean; autoUpdate: boolean };
  model: string | null;
  modelId: string | null;
  providers: Array<{ name: string; type: string | null; models: string[] }>;
  tools: string[];
  backend: { protocol: number; instance: string };
}

export type SettingsResult =
  | { readonly ok: true; readonly info: RkhInfo }
  | { readonly ok: false; readonly status: number; readonly error: string };

export function accessModeForWorkflow(workflow: WorkflowPreset): AccessMode {
  if (workflow === "request-review") return "approval";
  if (workflow === "auto") return "assist";
  return "full";
}

export function workflowForAccessMode(mode: AccessMode): WorkflowPreset {
  if (mode === "approval") return "request-review";
  if (mode === "assist") return "auto";
  return "turbo";
}

export function permissionPresetForMode(mode: PermissionMode): PermissionPreset {
  if (mode === "read-only") return "read-only";
  if (mode === "orchestrator" || mode === "autopilot") return "full-access";
  return "default";
}

export function modeForPermissionPreset(preset: PermissionPreset): PermissionMode {
  if (preset === "read-only") return "read-only";
  if (preset === "full-access") return "orchestrator";
  return "agent";
}

export function accessInfo(mode: AccessMode): { id: string; label: string; summary: string } {
  if (mode === "approval") {
    return { id: "approval", label: "Approval", summary: "Ask for review before writes and command execution." };
  }
  if (mode === "assist") {
    return {
      id: "assist",
      label: "Assist",
      summary: "Apply workspace edits automatically while confirming risky commands.",
    };
  }
  return {
    id: "full",
    label: "Full access",
    summary: "Operate autonomously within the active permission mode boundaries.",
  };
}

export function buildInfo(ctx: ServerContext): RkhInfo {
  const harness = ctx.harness;
  const runtime = harness.runtime;
  const selector = runtime.model?.selector ?? null;
  const prefs = loadWebPreferences(ctx.env);
  const workflowPolicy = runtime.workflowPolicy;
  const accessMode = accessModeForWorkflow(runtime.workflow);
  const tools = harness.tools.list();
  const toolSpecs: ToolSpec[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  const modelConfig = findModelConfig(runtime.providers, selector ?? undefined);
  const limit = modelConfig?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  let used = 0;
  try {
    used = estimateToolsTokens(toolSpecs);
  } catch {
    used = 0;
  }
  const thinking = harness.thinkingLevel ?? null;
  return {
    workspace: runtime.workspace,
    version: null,
    license: null,
    project: projectForWorkspace(runtime.workspace, ctx.env),
    auth: { required: ctx.authToken !== undefined },
    access: accessInfo(accessMode),
    accessMode,
    permissionPreset: permissionPresetForMode(runtime.mode),
    runtimeMode: runtime.mode,
    sandboxMode: runtime.mode === "read-only" ? "read-only" : "workspace-write",
    permission: accessMode,
    mode: {
      id: workflowPolicy.id,
      label: workflowPolicy.label,
      description: workflowPolicy.description,
    },
    workflows: WORKFLOW_PRESETS.map((id) => {
      const policy = resolveWorkflowPolicy(id);
      return { id, label: policy.label, description: policy.description };
    }),
    context: { used, limit },
    thinking,
    thinkingLevels: [...modelThinkingLevels(modelConfig)],
    expandThinking: prefs.expandThinking,
    expandTools: prefs.expandTools,
    busyEnter: prefs.busyEnter,
    favoriteModels: prefs.favoriteModels,
    updates: prefs.updates,
    model: selector,
    modelId: selector,
    providers: runtime.providers
      .filter((provider) => provider.enabled !== false)
      .map((provider) => ({
        name: provider.name,
        type: provider.type ?? null,
        models: provider.models.map((model) => model.id),
      })),
    tools: tools.map((tool) => tool.name),
    backend: { protocol: WEB_PROTOCOL_VERSION, instance: ctx.instance },
  };
}

function loadStoredConfig(ctx: ServerContext): StoredConfig {
  return loadConfigFile(ctx.configPath, ctx.env);
}

export function setModelSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  const target = typeof body.model === "string" ? body.model.trim() : "";
  if (target.length === 0) {
    return { ok: false, status: 400, error: 'model must be "<provider>/<model-id>".' };
  }
  const slash = target.indexOf("/");
  if (slash <= 0 || slash === target.length - 1) {
    return { ok: false, status: 400, error: 'model must be "<provider>/<model-id>".' };
  }
  const providerName = target.slice(0, slash);
  const modelId = target.slice(slash + 1);
  const provider = ctx.harness.runtime.providers.find((entry) => entry.name === providerName);
  if (provider === undefined) {
    return { ok: false, status: 400, error: `unknown provider "${providerName}".` };
  }
  if (provider.enabled === false) {
    return { ok: false, status: 400, error: `provider "${providerName}" is disabled.` };
  }
  if (!provider.models.some((entry) => entry.id === modelId)) {
    return { ok: false, status: 400, error: `unknown model "${modelId}" for provider "${providerName}".` };
  }
  try {
    const stored = loadStoredConfig(ctx);
    saveConfigFile({ ...stored, model: target }, ctx.configPath, ctx.env);
    ctx.harness.setModel(target);
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function setThinkingSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  const level = typeof body.level === "string" ? body.level.trim().toLowerCase() : "";
  if (!isThinkingLevel(level)) {
    return { ok: false, status: 400, error: "Invalid thinking level." };
  }
  try {
    const stored = loadStoredConfig(ctx);
    saveConfigFile({ ...stored, thinking: level }, ctx.configPath, ctx.env);
    ctx.harness.setThinkingLevel(level);
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function setUiSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  if (body.busyEnter !== undefined && body.busyEnter !== "queue" && body.busyEnter !== "steer") {
    return { ok: false, status: 400, error: 'busyEnter must be "queue" or "steer".' };
  }
  if (body.expandThinking !== undefined && typeof body.expandThinking !== "boolean") {
    return { ok: false, status: 400, error: "expandThinking must be a boolean." };
  }
  if (body.expandTools !== undefined && typeof body.expandTools !== "boolean") {
    return { ok: false, status: 400, error: "expandTools must be a boolean." };
  }
  let favoriteModels: string[] | undefined;
  if (body.favoriteModels !== undefined) {
    if (
      !Array.isArray(body.favoriteModels)
      || body.favoriteModels.length > 64
      || body.favoriteModels.some(
        (item) =>
          typeof item !== "string"
          || item.trim().length === 0
          || item.length > 256
          || item.includes("\0"),
      )
    ) {
      return { ok: false, status: 400, error: "favoriteModels must be an array of up to 64 model IDs." };
    }
    favoriteModels = [...new Set(body.favoriteModels.map((item) => (item as string).trim()))];
  }
  try {
    const prefs = loadWebPreferences(ctx.env);
    saveWebPreferences(ctx.env, {
      ...prefs,
      ...(typeof body.expandThinking === "boolean" ? { expandThinking: body.expandThinking } : {}),
      ...(typeof body.expandTools === "boolean" ? { expandTools: body.expandTools } : {}),
      ...(body.busyEnter === "queue" || body.busyEnter === "steer" ? { busyEnter: body.busyEnter } : {}),
      ...(favoriteModels !== undefined ? { favoriteModels } : {}),
    });
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function setUpdatesSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  const keys = Object.keys(body);
  if (
    keys.length === 0
    || keys.some((key) => (key !== "checkOnStartup" && key !== "autoUpdate") || typeof body[key] !== "boolean")
  ) {
    return { ok: false, status: 400, error: "Expected checkOnStartup and/or autoUpdate boolean settings." };
  }
  try {
    const prefs = loadWebPreferences(ctx.env);
    saveWebPreferences(ctx.env, {
      ...prefs,
      updates: {
        checkOnStartup:
          typeof body.checkOnStartup === "boolean" ? body.checkOnStartup : prefs.updates.checkOnStartup,
        autoUpdate:
          typeof body.autoUpdate === "boolean" ? body.autoUpdate : prefs.updates.autoUpdate,
      },
    });
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function setAccessSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  if (body.runtimeMode !== undefined) {
    if (typeof body.runtimeMode !== "string") {
      return {
        ok: false,
        status: 400,
        error: 'runtimeMode must be "read-only" | "agent" | "orchestrator" | "autopilot".',
      };
    }
    let parsedMode: PermissionMode;
    try {
      parsedMode = parsePermissionMode(body.runtimeMode);
    } catch (error) {
      return { ok: false, status: 400, error: errorMessageOf(error) };
    }
    if (ctx.activeRuns.size > 0) {
      return {
        ok: false,
        status: 409,
        error: "Finish active runs before changing permissions.",
      };
    }
    try {
      const stored = loadStoredConfig(ctx);
      saveConfigFile({ ...stored, mode: parsedMode }, ctx.configPath, ctx.env);
      ctx.harness.setMode(parsedMode);
      ctx.sync.publish("config");
      return { ok: true, info: buildInfo(ctx) };
    } catch (error) {
      return { ok: false, status: 500, error: errorMessageOf(error) };
    }
  }
  if (body.preset !== undefined) {
    if (
      body.preset !== "read-only"
      && body.preset !== "default"
      && body.preset !== "full-access"
    ) {
      return {
        ok: false,
        status: 400,
        error: 'preset must be "read-only" | "default" | "full-access", without legacy mode fields.',
      };
    }
    if (body.mode !== undefined || body.permission !== undefined) {
      return {
        ok: false,
        status: 400,
        error: 'preset must be "read-only" | "default" | "full-access", without legacy mode fields.',
      };
    }
    if (ctx.activeRuns.size > 0) {
      return {
        ok: false,
        status: 409,
        error: "Finish active runs before changing permissions.",
      };
    }
    const mode = modeForPermissionPreset(body.preset);
    try {
      const stored = loadStoredConfig(ctx);
      saveConfigFile({ ...stored, mode }, ctx.configPath, ctx.env);
      ctx.harness.setMode(mode);
      ctx.sync.publish("config");
      return { ok: true, info: buildInfo(ctx) };
    } catch (error) {
      return { ok: false, status: 500, error: errorMessageOf(error) };
    }
  }
  const permission = body.permission ?? body.mode;
  if (permission !== "approval" && permission !== "assist" && permission !== "full") {
    return { ok: false, status: 400, error: 'permission must be "approval" | "assist" | "full".' };
  }
  const workflow = workflowForAccessMode(permission);
  try {
    const stored = loadStoredConfig(ctx);
    saveConfigFile({ ...stored, workflow }, ctx.configPath, ctx.env);
    ctx.harness.setWorkflow(workflow);
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function setModeSetting(ctx: ServerContext, body: Record<string, unknown>): SettingsResult {
  const raw = typeof (body.workflow ?? body.mode) === "string" ? String(body.workflow ?? body.mode).trim() : "";
  if (raw.length === 0) {
    return { ok: false, status: 400, error: "workflow is required." };
  }
  let workflow: WorkflowPreset;
  try {
    workflow = parseWorkflowPreset(raw);
  } catch (error) {
    return { ok: false, status: 400, error: errorMessageOf(error) };
  }
  try {
    const stored = loadStoredConfig(ctx);
    saveConfigFile({ ...stored, workflow }, ctx.configPath, ctx.env);
    ctx.harness.setWorkflow(workflow);
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}

export function reloadSetting(ctx: ServerContext): SettingsResult {
  if (ctx.activeRuns.size > 0 || ctx.terminals.count > 0) {
    return {
      ok: false,
      status: 409,
      error: "Finish active runs and terminals before reloading configuration.",
    };
  }
  try {
    const stored = loadStoredConfig(ctx);
    const current = ctx.harness.runtime;
    const providers = stored.providers ?? current.providers;
    const parsed = parseRuntimeConfig({
      mode: stored.mode ?? current.mode,
      workflow: stored.workflow ?? current.workflow,
      providers,
      ...(stored.model !== undefined ? { model: stored.model } : {}),
      ...(stored.orchestratorAliases !== undefined
        ? { orchestratorAliases: stored.orchestratorAliases }
        : {}),
    });
    ctx.harness.replaceProviders(parsed.providers);
    ctx.harness.setMode(parsed.mode);
    ctx.harness.setWorkflow(parsed.workflow);
    if (stored.model !== undefined) {
      ctx.harness.setModel(stored.model);
    }
    const thinking =
      stored.thinking !== undefined
        ? (parseThinkingLevel(stored.thinking) ?? DEFAULT_THINKING_LEVEL)
        : DEFAULT_THINKING_LEVEL;
    ctx.harness.setThinkingLevel(thinking);
    ctx.harness.setCompactionSettings({
      ...DEFAULT_COMPACTION_SETTINGS,
      ...(stored.compaction ?? {}),
    });
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 500, error: errorMessageOf(error) };
  }
}
