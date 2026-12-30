export {
  ProviderHttpError,
  buildBearerAuthHeaders,
  collectStream,
  isRecord,
  safeJsonParseObject,
  safeJsonParseUnknown,
  type ChatMessage,
  type ChatRole,
  type GenerateRequest,
  type GenerateResponse,
  type ProviderAuth,
  type ProviderClient,
  type ReasoningEffort,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type ToolSpec,
  type UsageMetrics,
} from "./types.ts";

export {
  MAX_SSE_LINE_BYTES,
  parseSseStream,
  type SseEvent,
} from "./sse.ts";

export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_ERROR_BODY_BYTES,
  joinEndpoint,
  normalizeBaseUrl,
  providerFetch,
  sanitizeErrorText,
  validateEndpointUrl,
  validateHeaderValue,
  type ProviderFetchInit,
} from "./http.ts";

export {
  DEFAULT_OAUTH_CALLBACK_PATH,
  DEFAULT_OAUTH_TIMEOUT_MS,
  exchangeOAuthFormToken,
  generateOAuthState,
  generatePkcePair,
  startLoopbackCallbackServer,
  type LoopbackCallbackOptions,
  type LoopbackCallbackServer,
  type OAuthFormTokenOptions,
  type OAuthTokenResponse,
  type PkcePair,
} from "./oauth2-core.ts";

export {
  createProviderClient,
  type ProviderFactoryOptions,
} from "./factory.ts";

export {
  PROVIDER_PRESETS,
  getProviderPreset,
  type ProviderPresetDef,
  type ProviderTransport,
} from "./presets/index.ts";

export * from "./custom/index.ts";
export * from "./openai/index.ts";
export * from "./anthropic/index.ts";
export * from "./gemini/index.ts";
export * from "./bedrock/index.ts";
export * from "./other/index.ts";
