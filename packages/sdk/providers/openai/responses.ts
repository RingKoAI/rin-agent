/** OpenAI Responses / Codex provider adapter. */

import { createResponsesClient } from "../custom/responses.ts";
import type { ProviderClient } from "../types.ts";
import { DEFAULT_OPENAI_BASE_URL, type OpenAiClientOptions } from "./completions.ts";

export const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";

/**
 * Create an OpenAI Responses API client.
 * Automatically targets the ChatGPT Codex backend when using OAuth auth and baseURL is omitted.
 */
export function createOpenAiResponsesClient(options: OpenAiClientOptions): ProviderClient {
  const defaultBaseUrl = options.auth.type === "oauth"
    ? DEFAULT_CODEX_BASE_URL
    : DEFAULT_OPENAI_BASE_URL;
  return createResponsesClient({
    ...options,
    providerName: options.providerName ?? "openai",
    baseURL: options.baseURL ?? defaultBaseUrl,
  });
}
