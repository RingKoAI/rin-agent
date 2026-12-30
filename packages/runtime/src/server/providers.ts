/**
 * Provider configuration, presets, model discovery, and context preview
 * endpoints for the WebUI Providers page.
 */
import {
  getApiKeys,
  inspectProviderCredential,
  isValidProviderName,
  loadConfigFile,
  normalizeReasoningEfforts,
  removeApiKey,
  saveConfigFile,
  setApiKey,
  type ModelConfig,
  type ProviderConfig,
} from "@ringko-ai/configs";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_RESERVE_OUTPUT_TOKENS,
  PROVIDER_PRESETS,
  createProviderClient,
  type ProviderAuth,
} from "@ringko-ai/sdk";
import { resolveProviderAuth } from "../credentials.ts";
import {
  errorMessageOf,
  isPlainRecord,
  type AccessMode,
} from "./protocol.ts";
import type { ServerContext } from "./context.ts";
import { buildInfo, type RkhInfo } from "./settings.ts";

export const SUPPORTED_PROVIDER_TYPES = new Set([
  "openai",
  "openai-responses",
  "openai-oauth",
  "anthropic",
  "anthropic-oauth",
  "gemini",
  "google",
  "gemini-oauth",
  "deepseek",
  "deepseek-responses",
  "bedrock",
  "aws-bedrock",
  "amazon-bedrock",
  "custom-responses",
  "responses-compatible",
  "openai-compatible",
  "custom",
  ...Object.keys(PROVIDER_PRESETS),
]);

const ENV_VARS_BY_TYPE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  openai: ["OPENAI_API_KEY"],
  "openai-responses": ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
});

export interface ProviderPreset {
  id: string;
  label: string;
  type: string;
  builtin?: boolean;
  baseURL?: string;
  defaultBaseURL?: string;
  apiKeyEnv?: string;
  apiKeyUrl?: string;
  auth?: string;
  docs?: string;
  defaultModels?: ReadonlyArray<{ id: string; name: string }>;
}

export const BUILTIN_PRESETS: readonly ProviderPreset[] = Object.freeze([
  {
    id: "deepseek-responses",
    label: "DeepSeek (Responses API)",
    type: "deepseek-responses",
    builtin: true,
    baseURL: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
    defaultModels: [
      { id: "deepseek-flash", name: "DeepSeek Flash" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    type: "deepseek",
    builtin: true,
    baseURL: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
    defaultModels: [
      { id: "deepseek-chat", name: "DeepSeek Chat" },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    type: "openai",
    builtin: true,
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    apiKeyUrl: "https://platform.openai.com/api-keys",
    defaultModels: [
      { id: "gpt-4.1", name: "GPT-4.1" },
      { id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    type: "anthropic",
    builtin: true,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    apiKeyUrl: "https://console.anthropic.com/settings/keys",
    defaultModels: [
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
    ],
  },
  {
    id: "google",
    label: "Google Gemini",
    type: "google",
    builtin: true,
    apiKeyEnv: "GEMINI_API_KEY",
    apiKeyUrl: "https://aistudio.google.com/app/apikey",
    defaultModels: [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    type: "openai-compatible",
    builtin: true,
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    apiKeyUrl: "https://openrouter.ai/keys",
    defaultModels: [],
  },
  {
    id: "lmstudio",
    label: "LM Studio (local)",
    type: "openai-compatible",
    builtin: true,
    baseURL: "http://127.0.0.1:1234/v1",
    defaultModels: [],
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    type: "openai-compatible",
    builtin: true,
    baseURL: "http://127.0.0.1:11434/v1",
    defaultModels: [],
  },
]);

export interface ModelDefinition {
  name: string;
  id: string;
  contextWindow?: number;
  reasoningEfforts?: Record<string, string>;
}

export interface ProviderDefinition {
  name: string;
  presetId?: string;
  enabled?: boolean;
  type?: string;
  baseURL?: string;
  models: ModelDefinition[];
}

export interface ProviderCredentialStatus {
  configured: boolean;
  source: "auth" | "inline" | "env" | "local" | "oauth" | "none";
  keyCount: number;
  envVar?: string;
  envDetected: boolean;
}

export interface ProviderFile {
  model?: string;
  small_model?: string;
  providers: ProviderDefinition[];
  credentials: Record<string, ProviderCredentialStatus>;
  builtinPresets: readonly ProviderPreset[];
}

function credentialStatusFor(
  name: string,
  type: string,
  env: NodeJS.ProcessEnv,
): ProviderCredentialStatus {
  let inspection;
  try {
    inspection = inspectProviderCredential({ name, type }, env);
  } catch {
    inspection = { configured: false, source: "none" as const, keyCount: 0 };
  }
  const envVars = ENV_VARS_BY_TYPE[type.trim().toLowerCase()] ?? [];
  let detectedEnvVar: string | undefined;
  for (const envVar of envVars) {
    if ((env[envVar] ?? "").trim().length > 0) {
      detectedEnvVar = envVar;
      break;
    }
  }
  if (inspection.source === "oauth") {
    return { configured: inspection.configured, source: "oauth", keyCount: inspection.keyCount, envDetected: false };
  }
  if (inspection.source === "auth") {
    return {
      configured: true,
      source: "auth",
      keyCount: inspection.keyCount,
      envDetected: detectedEnvVar !== undefined,
      ...(detectedEnvVar !== undefined ? { envVar: detectedEnvVar } : {}),
    };
  }
  if (detectedEnvVar !== undefined) {
    return { configured: true, source: "env", keyCount: 1, envVar: detectedEnvVar, envDetected: true };
  }
  return { configured: false, source: "none", keyCount: 0, envDetected: false };
}

function toModelDefinition(model: ModelConfig): ModelDefinition {
  return {
    name: model.name ?? model.id,
    id: model.id,
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.reasoningEfforts !== undefined
      ? { reasoningEfforts: { ...model.reasoningEfforts } }
      : {}),
  };
}

function toProviderDefinition(provider: ProviderConfig): ProviderDefinition {
  const lower = provider.name.toLowerCase();
  const preset = BUILTIN_PRESETS.find((entry) => entry.id.toLowerCase() === lower);
  return {
    name: provider.name,
    ...(preset !== undefined ? { presetId: preset.id } : {}),
    enabled: provider.enabled !== false,
    type: provider.type,
    ...(provider.baseURL !== undefined ? { baseURL: provider.baseURL } : {}),
    models: provider.models.map(toModelDefinition),
  };
}

export function providersFile(ctx: ServerContext): ProviderFile {
  let stored;
  try {
    stored = loadConfigFile(ctx.configPath, ctx.env);
  } catch {
    stored = {};
  }
  const credentials: Record<string, ProviderCredentialStatus> = {};
  for (const preset of BUILTIN_PRESETS) {
    credentials[preset.id] = credentialStatusFor(preset.id, preset.type, ctx.env);
  }
  const providers: ProviderDefinition[] = ctx.harness.runtime.providers.map((provider) => {
    credentials[provider.name] = credentialStatusFor(provider.name, provider.type, ctx.env);
    return toProviderDefinition(provider);
  });
  return {
    ...(stored.model !== undefined ? { model: stored.model } : {}),
    ...(stored.small_model !== undefined ? { small_model: stored.small_model } : {}),
    providers,
    credentials,
    builtinPresets: BUILTIN_PRESETS,
  };
}

export type ProviderSaveResult =
  | { readonly ok: true; readonly info: RkhInfo }
  | { readonly ok: false; readonly status: number; readonly error: string };

function parseBaseUrl(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new RangeError("baseURL must be a string.");
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RangeError(`Invalid base URL "${trimmed}".`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RangeError("Base URL must use http:// or https://.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RangeError("Base URL must not contain embedded credentials.");
  }
  return trimmed;
}

function parseProviderModels(raw: unknown, providerName: string): ModelConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new RangeError(`provider "${providerName}": models must be an array.`);
  }
  const models: ModelConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      throw new RangeError(`provider "${providerName}": each model must be an object.`);
    }
    if (typeof item.id !== "string") {
      throw new RangeError(`provider "${providerName}": model id is required.`);
    }
    const id = item.id.trim();
    if (id.length === 0 || id.length > 1024 || id.includes("\0")) {
      throw new RangeError(`provider "${providerName}": invalid model id.`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    let name: string | undefined;
    if (item.name !== undefined) {
      if (typeof item.name !== "string" || item.name.length > 1024) {
        throw new RangeError(`provider "${providerName}": invalid model name for "${id}".`);
      }
      if (item.name.trim().length > 0) name = item.name.trim();
    }
    let reasoningEfforts: Record<string, string> | undefined;
    if (item.reasoningEfforts !== undefined) {
      reasoningEfforts = normalizeReasoningEfforts(item.reasoningEfforts, { provider: providerName, model: id });
    }
    let contextWindow: number | undefined;
    if (item.contextWindow !== undefined) {
      if (
        typeof item.contextWindow !== "number"
        || !Number.isSafeInteger(item.contextWindow)
        || item.contextWindow < 1
      ) {
        throw new RangeError(`provider "${providerName}": model "${id}" contextWindow must be a positive integer.`);
      }
      contextWindow = item.contextWindow;
    }
    models.push({
      id,
      ...(name !== undefined ? { name } : {}),
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  }
  return models;
}

function validateModelSelector(
  selector: string | undefined,
  providers: readonly ProviderConfig[],
): string | undefined {
  if (selector === undefined || selector.trim().length === 0) return undefined;
  const trimmed = selector.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new RangeError(`Invalid model selector "${selector}". Expected "<provider>/<model>".`);
  }
  const providerName = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  const provider = providers.find((entry) => entry.name.toLowerCase() === providerName.toLowerCase());
  if (provider === undefined) {
    throw new RangeError(`Unknown provider "${providerName}" in model selector "${selector}".`);
  }
  if (provider.enabled === false) {
    throw new RangeError(`Provider "${provider.name}" is disabled.`);
  }
  if (!provider.models.some((model) => model.id === modelId)) {
    throw new RangeError(`Unknown model "${modelId}" for provider "${provider.name}".`);
  }
  return `${provider.name}/${modelId}`;
}

export function saveProviders(ctx: ServerContext, body: Record<string, unknown>): ProviderSaveResult {
  if (!Array.isArray(body.providers)) {
    return { ok: false, status: 400, error: "providers must be an array." };
  }
  const removedProviders = new Set<string>();
  if (body.removedProviders !== undefined) {
    if (!Array.isArray(body.removedProviders)) {
      return { ok: false, status: 400, error: "removedProviders must be an array." };
    }
    for (const item of body.removedProviders) {
      if (typeof item === "string" && item.trim().length > 0) removedProviders.add(item.trim());
    }
  }
  const providers: ProviderConfig[] = [];
  const seenNames = new Set<string>();
  const keyUpdates: Array<{ name: string; providerType: string; apiKey: string }> = [];
  const keyRemovals = new Set<string>(removedProviders);
  const keyRenames: Array<{ from: string; to: string; providerType: string }> = [];

  try {
    for (const item of body.providers) {
      if (!isPlainRecord(item)) {
        return { ok: false, status: 400, error: "each provider must be an object." };
      }
      const rawName = typeof item.name === "string" ? item.name.trim() : "";
      if (!isValidProviderName(rawName)) {
        return {
          ok: false,
          status: 400,
          error: `invalid provider name "${rawName}".`,
        };
      }
      const nameKey = rawName.toLowerCase();
      if (seenNames.has(nameKey)) {
        return { ok: false, status: 409, error: `duplicate provider name "${rawName}".` };
      }
      seenNames.add(nameKey);
      const type =
        typeof item.type === "string" && item.type.trim().length > 0
          ? item.type.trim()
          : typeof item.vendor === "string" && item.vendor.trim().length > 0
            ? item.vendor.trim()
            : "openai-compatible";
      if (!SUPPORTED_PROVIDER_TYPES.has(type.toLowerCase())) {
        return { ok: false, status: 400, error: `Unsupported provider type "${type}".` };
      }
      let baseURL: string | undefined;
      try {
        baseURL = parseBaseUrl(item.baseURL ?? item.url);
      } catch (error) {
        return { ok: false, status: 400, error: errorMessageOf(error) };
      }
      if ((type === "openai-compatible" || type === "custom") && baseURL === undefined) {
        return {
          ok: false,
          status: 400,
          error: `Provider "${rawName}" of type "${type}" requires a baseURL.`,
        };
      }
      let models: ModelConfig[];
      try {
        models = parseProviderModels(item.models, rawName);
      } catch (error) {
        return { ok: false, status: 400, error: errorMessageOf(error) };
      }
      const enabled = item.enabled !== false;
      providers.push({
        name: rawName,
        type,
        ...(baseURL !== undefined ? { baseURL } : {}),
        enabled,
        models,
      });

      if (typeof item.apiKey === "string" && item.apiKey.trim().length > 0) {
        keyUpdates.push({ name: rawName, providerType: type, apiKey: item.apiKey.trim() });
      }
      if (item.clearApiKey === true) {
        keyRemovals.add(rawName);
      }
      if (
        typeof item.previousName === "string"
        && item.previousName.trim().length > 0
        && item.previousName.trim() !== rawName
      ) {
        keyRenames.push({ from: item.previousName.trim(), to: rawName, providerType: type });
      }
    }

    let model: string | undefined;
    if (body.model !== undefined) {
      if (typeof body.model !== "string") {
        return { ok: false, status: 400, error: "model must be a string." };
      }
      model = validateModelSelector(body.model, providers);
    } else {
      let stored;
      try {
        stored = loadConfigFile(ctx.configPath, ctx.env);
      } catch {
        stored = {};
      }
      model = validateModelSelector(stored.model, providers);
    }
    let smallModel: string | undefined;
    if (body.small_model !== undefined) {
      if (typeof body.small_model !== "string") {
        return { ok: false, status: 400, error: "small_model must be a string." };
      }
      smallModel = validateModelSelector(body.small_model, providers);
    } else {
      let stored;
      try {
        stored = loadConfigFile(ctx.configPath, ctx.env);
      } catch {
        stored = {};
      }
      smallModel = validateModelSelector(stored.small_model, providers);
    }

    let stored;
    try {
      stored = loadConfigFile(ctx.configPath, ctx.env);
    } catch (error) {
      return { ok: false, status: 500, error: errorMessageOf(error) };
    }

    try {
      for (const rename of keyRenames) {
        if (keyUpdates.some((update) => update.name === rename.to)) {
          removeApiKey(rename.from, ctx.env);
          continue;
        }
        const existingKeys = getApiKeys(rename.from, ctx.env);
        if (existingKeys.length > 0) {
          setApiKey(rename.to, existingKeys.join("\n"), ctx.env, {
            providerName: rename.to,
            providerType: rename.providerType,
          });
          removeApiKey(rename.from, ctx.env);
        }
      }
      for (const removed of keyRemovals) {
        removeApiKey(removed, ctx.env);
      }
      for (const update of keyUpdates) {
        setApiKey(update.name, update.apiKey, ctx.env, {
          providerName: update.name,
          providerType: update.providerType,
        });
      }
    } catch (error) {
      return { ok: false, status: 400, error: errorMessageOf(error) };
    }

    const nextConfig = {
      ...stored,
      providers,
      ...(model !== undefined ? { model } : { model: undefined }),
      ...(smallModel !== undefined ? { small_model: smallModel } : { small_model: undefined }),
    };
    try {
      saveConfigFile(nextConfig, ctx.configPath, ctx.env);
    } catch (error) {
      return { ok: false, status: 500, error: errorMessageOf(error) };
    }
    ctx.harness.replaceProviders(providers);
    ctx.harness.setModel(model);
    ctx.sync.publish("config");
    return { ok: true, info: buildInfo(ctx) };
  } catch (error) {
    return { ok: false, status: 400, error: errorMessageOf(error) };
  }
}

export type ProviderPreviewResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly status: number; readonly error: string };

export function previewModelContext(ctx: ServerContext, body: Record<string, unknown>): ProviderPreviewResult {
  if (!isPlainRecord(body.provider) || !isPlainRecord(body.model)) {
    return { ok: false, status: 400, error: "provider and model are required." };
  }
  const providerInput = body.provider;
  const modelInput = body.model;
  if (typeof providerInput.name !== "string" || !providerInput.name.trim() || providerInput.name.length > 128) {
    return { ok: false, status: 400, error: "Invalid provider name." };
  }
  if (typeof modelInput.id !== "string" || modelInput.id.trim().length === 0 || modelInput.id.length > 1024) {
    return { ok: false, status: 400, error: "Invalid model id." };
  }
  const providerName = providerInput.name.trim();
  const modelId = modelInput.id.trim();
  const existingProvider = ctx.harness.runtime.providers.find(
    (entry) => entry.name.toLowerCase() === providerName.toLowerCase(),
  );
  const existingModel = existingProvider?.models.find((entry) => entry.id === modelId);
  const contextWindow = existingModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  const reserveOutputTokens = DEFAULT_RESERVE_OUTPUT_TOKENS;
  return {
    ok: true,
    data: {
      automatic: {
        contextWindow,
        reserveOutputTokens,
        maxInputTokens: Math.max(1, contextWindow - reserveOutputTokens),
      },
      metadata: null,
    },
  };
}

export async function discoverProviderModels(
  ctx: ServerContext,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ProviderPreviewResult> {
  const type = typeof body.type === "string" ? body.type.trim().toLowerCase() : "";
  if (type.length === 0 || type.length > 64 || !/^[a-z0-9._-]+$/.test(type)) {
    return { ok: false, status: 400, error: "Invalid provider type." };
  }
  if (!SUPPORTED_PROVIDER_TYPES.has(type)) {
    return { ok: false, status: 400, error: `Unsupported provider type "${type}".` };
  }
  let baseURL: string | undefined;
  try {
    baseURL = parseBaseUrl(body.baseURL);
  } catch (error) {
    return { ok: false, status: 400, error: errorMessageOf(error) };
  }
  if ((type === "openai-compatible" || type === "custom") && baseURL === undefined) {
    return { ok: false, status: 400, error: "Base URL is required for compatible providers." };
  }
  const apiKey = typeof body.apiKey === "string" && body.apiKey.trim().length > 0
    ? body.apiKey.trim().slice(0, 16384)
    : undefined;
  const name =
    typeof body.name === "string" && body.name.trim().length > 0
      ? body.name.trim()
      : typeof body.presetId === "string" && body.presetId.trim().length > 0
        ? body.presetId.trim()
        : type;
  const providerConfig: ProviderConfig = {
    name: isValidProviderName(name) ? name : "provider",
    type,
    ...(baseURL !== undefined ? { baseURL } : {}),
    models: [],
  };
  try {
    let auth: ProviderAuth;
    if (apiKey !== undefined) {
      auth = { type: "apikey", apiKey };
    } else {
      auth = await resolveProviderAuth(providerConfig, { env: ctx.env });
    }
    const client = createProviderClient(providerConfig, auth, { timeoutMs: 12_000, maxRetries: 0 });
    if (client.listModels === undefined) {
      return { ok: false, status: 501, error: `Provider type "${type}" does not support model discovery.` };
    }
    const ids = await client.listModels(AbortSignal.any([AbortSignal.timeout(15_000), ...(signal !== undefined ? [signal] : [])]));
    const unique = [...new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0))];
    return {
      ok: true,
      data: {
        models: unique.slice(0, 500).map((id) => ({ id, name: id })),
        truncated: unique.length > 500,
      },
    };
  } catch (error) {
    return { ok: false, status: 502, error: errorMessageOf(error) || "Model discovery failed." };
  }
}
