/**
 * Built-in OAuth and API-key provider presets for interactive /login and /connect flows.
 */
import { isValidProviderName, type ProviderConfig } from "@ringko-ai/configs";

export interface OAuthLoginPreset {
  readonly id: "openai-oauth" | "anthropic-oauth" | "gemini-oauth";
  readonly label: string;
  readonly providerName: string;
  readonly defaultModels: readonly string[];
  readonly requiresClientId: boolean;
}

export interface ConnectProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly type: string;
  readonly baseURL?: string;
  readonly apiKeyEnv?: string;
  readonly defaultModels: readonly string[];
}

export const OAUTH_LOGIN_PRESETS: readonly OAuthLoginPreset[] = [
  {
    id: "openai-oauth",
    label: "OpenAI (OAuth / Codex)",
    providerName: "openai-oauth",
    defaultModels: ["gpt-5", "gpt-5-codex", "o4-mini"],
    requiresClientId: false,
  },
  {
    id: "anthropic-oauth",
    label: "Anthropic (Claude OAuth)",
    providerName: "anthropic-oauth",
    defaultModels: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219"],
    requiresClientId: false,
  },
  {
    id: "gemini-oauth",
    label: "Google Gemini (OAuth)",
    providerName: "gemini-oauth",
    defaultModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
    requiresClientId: true,
  },
];

export const CONNECT_PROVIDER_PRESETS: readonly ConnectProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI (API key)",
    type: "openai",
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModels: ["gpt-5", "gpt-4.1", "o4-mini"],
  },
  {
    id: "anthropic",
    label: "Anthropic (API key)",
    type: "anthropic",
    baseURL: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModels: ["claude-sonnet-4-20250514", "claude-3-5-haiku-20241022"],
  },
  {
    id: "gemini",
    label: "Google Gemini (API key)",
    type: "gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    apiKeyEnv: "GEMINI_API_KEY",
    defaultModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "deepseek",
    label: "DeepSeek (API key)",
    type: "deepseek",
    baseURL: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  {
    id: "openai-compatible",
    label: "OpenAI-Compatible (Custom URL)",
    type: "openai-compatible",
    defaultModels: [],
  },
];

export interface ConnectProviderFormInput {
  readonly preset: ConnectProviderPreset;
  readonly name: string;
  readonly baseURL: string;
  readonly modelsText: string;
}

/**
 * Validate interactive /connect form fields and build a normalized ProviderConfig.
 * Never includes or echoes API key material in error messages.
 */
export function buildProviderConfigFromConnect(input: ConnectProviderFormInput): ProviderConfig {
  const name = input.name.trim();
  if (!isValidProviderName(name)) {
    throw new RangeError(
      `Invalid provider name "${name}". Use letters, digits, ".", "_", or "-" starting with an alphanumeric character.`,
    );
  }

  const trimmedUrl = input.baseURL.trim();
  if (input.preset.type === "openai-compatible" && trimmedUrl.length === 0) {
    throw new RangeError("Base URL is required for openai-compatible providers.");
  }

  let validatedUrl: string | undefined;
  if (trimmedUrl.length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      throw new RangeError(`Invalid base URL "${trimmedUrl}".`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new RangeError("Base URL must use http:// or https://.");
    }
    validatedUrl = trimmedUrl;
  }

  const rawModels = input.modelsText
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const modelIds = rawModels.length > 0 ? rawModels : [...input.preset.defaultModels];
  if (modelIds.length === 0) {
    throw new RangeError("Enter at least one model ID (comma separated).");
  }

  const uniqueModelIds = Array.from(new Set(modelIds));
  return {
    name,
    type: input.preset.type,
    ...(validatedUrl !== undefined ? { baseURL: validatedUrl } : {}),
    enabled: true,
    models: uniqueModelIds.map((id) => ({ id })),
  };
}

/**
 * Build a starter ProviderConfig for an OAuth login preset.
 */
export function buildStarterOAuthProvider(preset: OAuthLoginPreset): ProviderConfig {
  return {
    name: preset.providerName,
    type: preset.id,
    enabled: true,
    models: preset.defaultModels.map((id) => ({ id })),
  };
}
