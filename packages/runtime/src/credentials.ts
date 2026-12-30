import {
  getApiKey,
  getOAuthAccount,
  oauthDomainForProviderType,
  updateOAuthCredential,
  type OAuthAccount,
  type OAuthCredential,
  type ProviderConfig,
} from "@ringko-ai/configs";
import {
  DEFAULT_BEDROCK_REGION,
  getProviderPreset,
  refreshAnthropicToken,
  refreshGeminiToken,
  refreshOpenAiToken,
  type OAuthTokenResponse,
  type ProviderAuth,
} from "@ringko-ai/sdk";

export const OAUTH_REFRESH_LEEWAY_MS = 60_000;
export const DEFAULT_OAUTH_REFRESH_TIMEOUT_MS = 15_000;
const DEFAULT_EXPIRES_IN_SECONDS = 3600;
const LOCAL_PLACEHOLDER_API_KEY = "local";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const ENV_VARS_BY_PROVIDER_TYPE: Readonly<Record<string, readonly string[]>> = Object.freeze({
  openai: Object.freeze(["OPENAI_API_KEY"]),
  "openai-responses": Object.freeze(["OPENAI_API_KEY"]),
  anthropic: Object.freeze(["ANTHROPIC_API_KEY"]),
  gemini: Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
  google: Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
  deepseek: Object.freeze(["DEEPSEEK_API_KEY"]),
});

export interface ResolveProviderAuthOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly refreshTimeoutMs?: number;
  readonly geminiClientId?: string;
  readonly geminiClientSecret?: string;
  readonly now?: () => number;
}

function isLoopbackBaseUrl(baseURL?: string): boolean {
  if (baseURL === undefined || baseURL.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(baseURL.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isOptionalKeyProviderType(providerType: string): boolean {
  return (
    providerType === "custom"
    || providerType === "openai-compatible"
    || providerType === "custom-responses"
    || providerType === "responses-compatible"
  );
}

function isBedrockProviderType(providerType: string): boolean {
  return (
    providerType === "bedrock"
    || providerType === "aws-bedrock"
    || providerType === "amazon-bedrock"
  );
}

function envVarsForProviderType(providerType: string): readonly string[] {
  const explicit = ENV_VARS_BY_PROVIDER_TYPE[providerType];
  if (explicit !== undefined) return explicit;
  const presetEnv = getProviderPreset(providerType)?.defaultEnvKey;
  return presetEnv !== undefined ? [presetEnv] : [];
}

function resolveEnvApiKey(providerType: string, env: NodeJS.ProcessEnv): string | undefined {
  const candidates = envVarsForProviderType(providerType);
  for (const envVar of candidates) {
    const raw = env[envVar]?.trim();
    if (raw !== undefined && raw.length > 0) {
      return raw;
    }
  }
  return undefined;
}

function buildUpdatedCredential(
  existing: OAuthCredential,
  refreshed: OAuthTokenResponse,
  nowMs: number,
): OAuthCredential {
  const expires =
    typeof refreshed.expiresAt === "number" && Number.isFinite(refreshed.expiresAt) && refreshed.expiresAt > 0
      ? refreshed.expiresAt
      : nowMs + DEFAULT_EXPIRES_IN_SECONDS * 1000;
  const accountId = refreshed.accountId ?? existing.accountId;
  const login = refreshed.login ?? existing.login;

  return {
    type: "oauth",
    access: refreshed.accessToken,
    refresh: refreshed.refreshToken.length > 0 ? refreshed.refreshToken : existing.refresh,
    expires,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(login !== undefined ? { login } : {}),
    ...(existing.avatarUrl !== undefined ? { avatarUrl: existing.avatarUrl } : {}),
  };
}

async function refreshOAuthAccount(
  domain: string,
  account: OAuthAccount,
  providerName: string,
  options: ResolveProviderAuthOptions,
  env: NodeJS.ProcessEnv,
): Promise<OAuthCredential> {
  const timeoutMs = options.refreshTimeoutMs ?? DEFAULT_OAUTH_REFRESH_TIMEOUT_MS;
  const nowMs = (options.now ?? Date.now)();
  let refreshed: OAuthTokenResponse;

  switch (domain) {
    case "openai-oauth":
      refreshed = await refreshOpenAiToken({
        refreshToken: account.credential.refresh,
        timeoutMs,
      });
      break;
    case "anthropic-oauth":
      refreshed = await refreshAnthropicToken({
        refreshToken: account.credential.refresh,
        timeoutMs,
      });
      break;
    case "gemini-oauth": {
      const clientId = (options.geminiClientId ?? env.GEMINI_OAUTH_CLIENT_ID ?? "").trim();
      if (clientId.length === 0) {
        throw new Error(
          `OAuth token for provider "${providerName}" (${domain}) is expired and GEMINI_OAUTH_CLIENT_ID is not configured.`,
        );
      }
      const clientSecret = (options.geminiClientSecret ?? env.GEMINI_OAUTH_CLIENT_SECRET ?? "").trim();
      refreshed = await refreshGeminiToken({
        clientId,
        ...(clientSecret.length > 0 ? { clientSecret } : {}),
        refreshToken: account.credential.refresh,
        timeoutMs,
      });
      break;
    }
    default:
      throw new Error(
        `OAuth token for provider "${providerName}" (${domain}) is expired and automatic refresh is not supported for this domain. Please sign in again.`,
      );
  }

  const updated = buildUpdatedCredential(account.credential, refreshed, nowMs);
  updateOAuthCredential(domain, account.id, updated, env);
  return updated;
}

/**
 * Resolve authentication credentials for a configured provider.
 * Supports OAuth token loading/refresh and API key lookup (auth.json round-robin then env vars).
 * Fails closed with actionable errors when required credentials are missing.
 */
export async function resolveProviderAuth(
  provider: ProviderConfig,
  options: ResolveProviderAuthOptions = {},
): Promise<ProviderAuth> {
  const env = options.env ?? process.env;
  const nowMs = (options.now ?? Date.now)();
  const normalizedType = provider.type.trim().toLowerCase();
  const oauthDomain = oauthDomainForProviderType(normalizedType);

  if (oauthDomain !== undefined) {
    const account = getOAuthAccount(oauthDomain, undefined, env);
    if (!account) {
      throw new Error(
        `No OAuth account signed in for provider "${provider.name}" (${oauthDomain}). Please authenticate before making requests.`,
      );
    }

    const credential = account.credential.expires <= nowMs + OAUTH_REFRESH_LEEWAY_MS
      ? await refreshOAuthAccount(oauthDomain, account, provider.name, options, env)
      : account.credential;

    return {
      type: "oauth",
      accessToken: credential.access,
      ...(credential.accountId !== undefined ? { accountId: credential.accountId } : {}),
    };
  }

  const storedKey = getApiKey(provider.name, env);
  if (storedKey !== undefined) {
    return { type: "apikey", apiKey: storedKey };
  }

  const envKey = resolveEnvApiKey(normalizedType, env);
  if (envKey !== undefined) {
    return { type: "apikey", apiKey: envKey };
  }

  if (isBedrockProviderType(normalizedType)) {
    const accessKeyId = env["AWS_ACCESS_KEY_ID"]?.trim();
    const secretAccessKey = env["AWS_SECRET_ACCESS_KEY"]?.trim();
    if (accessKeyId && secretAccessKey) {
      const sessionToken = env["AWS_SESSION_TOKEN"]?.trim();
      const region =
        provider.region?.trim()
        || env["AWS_REGION"]?.trim()
        || env["AWS_DEFAULT_REGION"]?.trim()
        || DEFAULT_BEDROCK_REGION;
      return {
        type: "aws-sigv4",
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
        region,
      };
    }
  }

  if (isOptionalKeyProviderType(normalizedType) && isLoopbackBaseUrl(provider.baseURL)) {
    return { type: "apikey", apiKey: LOCAL_PLACEHOLDER_API_KEY };
  }

  const expectedEnvVars = envVarsForProviderType(normalizedType);
  const hint = expectedEnvVars !== undefined && expectedEnvVars.length > 0
    ? `Configure a key in auth.json for "${provider.name}" or set ${expectedEnvVars.join(" / ")}.`
    : `Configure an API key in auth.json for "${provider.name}".`;
  throw new Error(`Missing API key for provider "${provider.name}" (${provider.type}). ${hint}`);
}
