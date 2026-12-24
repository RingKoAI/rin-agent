import { readJsonSafe, writeJsonAtomic } from "./atomic.ts";
import { getApiKeys, getOAuthDomain } from "./auth.ts";
import { configFilePath } from "./paths.ts";
import { validatePluginConfigs, type PluginConfigEntry } from "./plugins.ts";
import {
  validateProviders,
  type ModelConfig,
  type ProviderConfig,
} from "./providers.ts";
import { normalizeReasoningEfforts } from "./thinking.ts";

export const OAUTH_DOMAIN_BY_TYPE: Readonly<Record<string, string>> = Object.freeze({
  "openai-oauth": "openai-oauth",
  "anthropic-oauth": "anthropic-oauth",
  "gemini-oauth": "gemini-oauth",
  "github-copilot": "github-copilot",
  "xai-oauth": "xai-oauth",
});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface CompactionConfig {
  readonly enabled?: boolean;
  readonly ratio?: number;
  readonly keepRecent?: number;
  readonly margin?: number;
}

export interface StoredConfig {
  readonly mode?: string;
  readonly workflow?: string;
  readonly model?: string;
  readonly small_model?: string;
  /** Reasoning depth: "off" | "low" | "high" | "max"; omitted = provider default. */
  readonly thinking?: string;
  /** Context-window compaction (history pruning); omitted = enabled. */
  readonly compaction?: CompactionConfig;
  readonly providers?: readonly ProviderConfig[];
  readonly orchestratorAliases?: Readonly<Record<string, string>>;
  readonly locale?: string;
  readonly plugins?: readonly PluginConfigEntry[];
}

export interface CredentialInspection {
  readonly configured: boolean;
  readonly source: "oauth" | "auth" | "env" | "none";
  readonly keyCount: number;
  readonly envVar?: string;
}

export interface ProviderCredentialTarget {
  readonly name: string;
  readonly type: string;
  readonly envVar?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function oauthDomainForProviderType(rawType: string): string | undefined {
  const normalized = rawType.trim().toLowerCase();
  if (!Object.hasOwn(OAUTH_DOMAIN_BY_TYPE, normalized)) {
    return undefined;
  }
  return OAUTH_DOMAIN_BY_TYPE[normalized];
}

function normalizeModels(raw: unknown, providerName: string): ModelConfig[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Config file is corrupt: provider "${providerName}" models must be an array.`);
  }
  return raw.map((item) => {
    if (!isPlainObject(item) || typeof item.id !== "string" || item.id.trim().length === 0) {
      throw new Error(`Config file is corrupt: invalid model entry for provider "${providerName}".`);
    }
    const reasoningEfforts =
      item.reasoningEfforts !== undefined
        ? normalizeReasoningEfforts(item.reasoningEfforts, { provider: providerName, model: item.id })
        : undefined;
    if (
      item.contextWindow !== undefined &&
      (typeof item.contextWindow !== "number" || !Number.isInteger(item.contextWindow) || item.contextWindow < 1)
    ) {
      throw new Error(`Config file is corrupt: model "${item.id}" contextWindow must be a positive integer.`);
    }
    const model: ModelConfig = {
      id: item.id,
      ...(item.name !== undefined && typeof item.name === "string" ? { name: item.name } : {}),
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(item.contextWindow !== undefined ? { contextWindow: item.contextWindow } : {}),
    };
    return model;
  });
}

function normalizeProviders(raw: unknown): ProviderConfig[] {
  if (!Array.isArray(raw)) {
    throw new Error("Config file is corrupt: \"providers\" must be an array.");
  }
  const providers = raw.map((item): ProviderConfig => {
    if (!isPlainObject(item) || typeof item.name !== "string" || typeof item.type !== "string") {
      throw new Error("Config file is corrupt: invalid provider entry.");
    }
    return {
      name: item.name,
      type: item.type,
      ...(typeof item.baseURL === "string" ? { baseURL: item.baseURL } : {}),
      ...(typeof item.enabled === "boolean" ? { enabled: item.enabled } : {}),
      models: normalizeModels(item.models ?? [], item.name),
    };
  });
  validateProviders(providers);
  return providers;
}

function normalizeAliases(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error("Config file is corrupt: \"orchestratorAliases\" must be an object.");
  }
  const aliases: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new Error(`Config file is corrupt: forbidden alias key "${key}".`);
    }
    const value = raw[key];
    if (typeof value !== "string") {
      throw new Error(`Config file is corrupt: alias "${key}" must map to a string selector.`);
    }
    aliases[key] = value;
  }
  return aliases;
}

function selectorMatchesRemovedProvider(
  selector: string | undefined,
  removedLowerNames: ReadonlySet<string>,
): boolean {
  if (!selector) {
    return false;
  }
  const slash = selector.indexOf("/");
  if (slash <= 0) {
    return false;
  }
  const providerName = selector.slice(0, slash).trim().toLowerCase();
  return removedLowerNames.has(providerName);
}

function normalizeCompaction(raw: unknown): CompactionConfig {
  if (typeof raw === "boolean") {
    return { enabled: raw };
  }
  if (!isPlainObject(raw)) {
    throw new Error("Config file is corrupt: \"compaction\" must be a boolean or an object.");
  }
  const result: {
    enabled?: boolean;
    ratio?: number;
    keepRecent?: number;
    margin?: number;
  } = {};
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw new Error("Config file is corrupt: \"compaction.enabled\" must be a boolean.");
    }
    result.enabled = raw.enabled;
  }
  if (raw.ratio !== undefined) {
    if (typeof raw.ratio !== "number" || !Number.isFinite(raw.ratio) || raw.ratio <= 0 || raw.ratio > 1) {
      throw new Error("Config file is corrupt: \"compaction.ratio\" must be a number in (0, 1].");
    }
    result.ratio = raw.ratio;
  }
  if (raw.keepRecent !== undefined) {
    if (typeof raw.keepRecent !== "number" || !Number.isInteger(raw.keepRecent) || raw.keepRecent < 1 || raw.keepRecent > 100) {
      throw new Error("Config file is corrupt: \"compaction.keepRecent\" must be an integer in 1..100.");
    }
    result.keepRecent = raw.keepRecent;
  }
  if (raw.margin !== undefined) {
    if (typeof raw.margin !== "number" || !Number.isInteger(raw.margin) || raw.margin < 0 || raw.margin > 1_000_000) {
      throw new Error("Config file is corrupt: \"compaction.margin\" must be an integer in 0..1000000.");
    }
    result.margin = raw.margin;
  }
  return result;
}

export function loadConfigFile(
  filePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): StoredConfig {
  const target = filePath ?? configFilePath(env);
  const raw = readJsonSafe(target);
  if (raw === undefined) {
    return {};
  }
  if (!isPlainObject(raw)) {
    throw new Error("Config file is corrupt: root value must be a JSON object.");
  }

  return {
    ...(typeof raw.mode === "string" ? { mode: raw.mode } : {}),
    ...(typeof raw.workflow === "string" ? { workflow: raw.workflow } : {}),
    ...(typeof raw.model === "string" ? { model: raw.model } : {}),
    ...(typeof raw.small_model === "string" ? { small_model: raw.small_model } : {}),
    ...(typeof raw.thinking === "string" ? { thinking: raw.thinking } : {}),
    ...(raw.compaction !== undefined ? { compaction: normalizeCompaction(raw.compaction) } : {}),
    ...(raw.providers !== undefined ? { providers: normalizeProviders(raw.providers) } : {}),
    ...(raw.orchestratorAliases !== undefined
      ? { orchestratorAliases: normalizeAliases(raw.orchestratorAliases) }
      : {}),
    ...(typeof raw.locale === "string" ? { locale: raw.locale } : {}),
    ...(raw.plugins !== undefined ? { plugins: validatePluginConfigs(raw.plugins) } : {}),
  };
}

export function saveConfigFile(
  config: StoredConfig,
  filePath?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = filePath ?? configFilePath(env);
  if (config.providers !== undefined) {
    validateProviders(config.providers);
  }
  const next: Record<string, unknown> = {};
  if (config.mode !== undefined) {
    next.mode = config.mode;
  }
  if (config.workflow !== undefined) {
    next.workflow = config.workflow;
  }
  if (config.model !== undefined) {
    next.model = config.model;
  }
  if (config.small_model !== undefined) {
    next.small_model = config.small_model;
  }
  if (config.thinking !== undefined) {
    next.thinking = config.thinking;
  }
  if (config.compaction !== undefined) {
    next.compaction = {
      ...(config.compaction.enabled !== undefined ? { enabled: config.compaction.enabled } : {}),
      ...(config.compaction.ratio !== undefined ? { ratio: config.compaction.ratio } : {}),
      ...(config.compaction.keepRecent !== undefined ? { keepRecent: config.compaction.keepRecent } : {}),
      ...(config.compaction.margin !== undefined ? { margin: config.compaction.margin } : {}),
    };
  }
  if (config.providers !== undefined) {
    next.providers = config.providers;
  }
  if (config.orchestratorAliases !== undefined) {
    next.orchestratorAliases = normalizeAliases(config.orchestratorAliases);
  }
  if (config.locale !== undefined) {
    next.locale = config.locale;
  }
  if (config.plugins !== undefined) {
    next.plugins = validatePluginConfigs(config.plugins);
  }
  writeJsonAtomic(target, next);
}

export function inspectProviderCredential(
  provider: ProviderCredentialTarget,
  env: NodeJS.ProcessEnv = process.env,
): CredentialInspection {
  const oauthDomain = oauthDomainForProviderType(provider.type);
  if (oauthDomain !== undefined) {
    const domain = getOAuthDomain(oauthDomain, env);
    const count = domain.accounts.length;
    return count > 0
      ? { configured: true, source: "oauth", keyCount: count }
      : { configured: false, source: "none", keyCount: 0 };
  }

  const keys = getApiKeys(provider.name, env);
  if (keys.length > 0) {
    return { configured: true, source: "auth", keyCount: keys.length };
  }

  if (provider.envVar !== undefined && provider.envVar.trim().length > 0) {
    const envVar = provider.envVar.trim();
    const envValue = env[envVar]?.trim();
    if (envValue !== undefined && envValue.length > 0) {
      return { configured: true, source: "env", keyCount: 1, envVar };
    }
    return { configured: false, source: "none", keyCount: 0, envVar };
  }

  return { configured: false, source: "none", keyCount: 0 };
}

export function removeProvidersForOAuthDomain(
  domain: string,
  options?: { configPath?: string; env?: NodeJS.ProcessEnv },
): string[] {
  const env = options?.env ?? process.env;
  const normalizedDomain = oauthDomainForProviderType(domain) ?? domain.trim().toLowerCase();
  if (getOAuthDomain(normalizedDomain, env).accounts.length > 0) {
    return [];
  }

  const config = loadConfigFile(options?.configPath, env);
  const existingProviders = config.providers ?? [];
  const removedNames: string[] = [];
  const removedLowerNames = new Set<string>();
  const keptProviders: ProviderConfig[] = [];

  for (const provider of existingProviders) {
    if (oauthDomainForProviderType(provider.type) === normalizedDomain) {
      removedNames.push(provider.name);
      removedLowerNames.add(provider.name.trim().toLowerCase());
    } else {
      keptProviders.push(provider);
    }
  }

  if (removedNames.length === 0) {
    return [];
  }

  const clearModel = selectorMatchesRemovedProvider(config.model, removedLowerNames);
  const clearSmallModel = selectorMatchesRemovedProvider(config.small_model, removedLowerNames);

  let nextAliases: Record<string, string> | undefined;
  if (config.orchestratorAliases !== undefined) {
    nextAliases = {};
    for (const key of Object.keys(config.orchestratorAliases)) {
      const selector = config.orchestratorAliases[key];
      if (selector !== undefined && !selectorMatchesRemovedProvider(selector, removedLowerNames)) {
        nextAliases[key] = selector;
      }
    }
  }

  const updated: StoredConfig = {
    ...(config.mode !== undefined ? { mode: config.mode } : {}),
    ...(config.workflow !== undefined ? { workflow: config.workflow } : {}),
    ...(!clearModel && config.model !== undefined ? { model: config.model } : {}),
    ...(!clearSmallModel && config.small_model !== undefined ? { small_model: config.small_model } : {}),
    providers: keptProviders,
    ...(nextAliases !== undefined ? { orchestratorAliases: nextAliases } : {}),
    ...(config.locale !== undefined ? { locale: config.locale } : {}),
  };

  saveConfigFile(updated, options?.configPath, env);
  return removedNames;
}
