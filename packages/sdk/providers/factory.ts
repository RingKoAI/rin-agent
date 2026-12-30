/** Factory dispatching ProviderConfig definitions to concrete ProviderClient adapters. */

import type { ProviderConfig } from "@ringko-ai/configs";

import { createAnthropicClient } from "./anthropic/messages.ts";
import { createBedrockClient } from "./bedrock/converse.ts";
import { createChatCompletionsClient } from "./custom/completions.ts";
import { createResponsesClient } from "./custom/responses.ts";
import { createGeminiClient } from "./gemini/generate-content.ts";
import { createOpenAiCompletionsClient } from "./openai/completions.ts";
import { createOpenAiResponsesClient } from "./openai/responses.ts";
import { createDeepSeekClient } from "./other/deepseek/deepseek.ts";
import { getProviderPreset } from "./presets/index.ts";
import type { ProviderAuth, ProviderClient } from "./types.ts";

export interface ProviderFactoryOptions {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

function assertOAuthAuth(providerType: string, auth: ProviderAuth): void {
  if (auth.type !== "oauth") {
    throw new RangeError(`Provider type "${providerType}" requires OAuth authentication.`);
  }
}

/**
 * Construct a ProviderClient from a validated ProviderConfig and credential payload.
 * Fails closed on unknown provider types or missing required configuration.
 */
export function createProviderClient(
  config: ProviderConfig,
  auth: ProviderAuth,
  options: ProviderFactoryOptions = {},
): ProviderClient {
  const normalizedType = config.type.trim().toLowerCase();
  const baseOptions = {
    providerName: config.name,
    auth,
    ...(config.baseURL !== undefined ? { baseURL: config.baseURL } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.extraHeaders !== undefined ? { extraHeaders: options.extraHeaders } : {}),
  };

  switch (normalizedType) {
    case "openai":
      return createOpenAiCompletionsClient(baseOptions);
    case "openai-oauth":
      assertOAuthAuth(config.type, auth);
      return createOpenAiResponsesClient(baseOptions);
    case "openai-responses":
      return createOpenAiResponsesClient(baseOptions);
    case "anthropic":
      return createAnthropicClient(baseOptions);
    case "anthropic-oauth":
      assertOAuthAuth(config.type, auth);
      return createAnthropicClient(baseOptions);
    case "gemini":
    case "google":
      return createGeminiClient(baseOptions);
    case "gemini-oauth":
      assertOAuthAuth(config.type, auth);
      return createGeminiClient(baseOptions);
    case "deepseek":
      return createDeepSeekClient(baseOptions);
    case "bedrock":
    case "aws-bedrock":
    case "amazon-bedrock":
      return createBedrockClient({
        ...baseOptions,
        ...(config.region !== undefined ? { region: config.region } : {}),
      });
    case "custom-responses":
    case "responses-compatible":
      if (config.baseURL === undefined || config.baseURL.trim().length === 0) {
        throw new RangeError(`Provider "${config.name}" of type "${config.type}" requires a baseURL.`);
      }
      return createResponsesClient({
        ...baseOptions,
        baseURL: config.baseURL,
        preserveReasoningInMessages: true,
      });
    case "openai-compatible":
    case "custom":
      if (config.baseURL === undefined || config.baseURL.trim().length === 0) {
        throw new RangeError(`Provider "${config.name}" of type "${config.type}" requires a baseURL.`);
      }
      return createChatCompletionsClient({
        ...baseOptions,
        baseURL: config.baseURL,
      });
    default: {
      const preset = getProviderPreset(normalizedType);
      if (preset !== undefined) {
        const resolvedBaseUrl = config.baseURL ?? preset.baseURL;
        if (preset.transport === "bedrock") {
          return createBedrockClient({
            ...baseOptions,
            ...(config.region !== undefined
              ? { region: config.region }
              : preset.region !== undefined
                ? { region: preset.region }
                : {}),
          });
        }
        if (resolvedBaseUrl === undefined || resolvedBaseUrl.trim().length === 0) {
          throw new RangeError(`Provider "${config.name}" of type "${config.type}" requires a baseURL.`);
        }
        if (preset.transport === "openai-responses") {
          return createResponsesClient({
            ...baseOptions,
            baseURL: resolvedBaseUrl,
            ...(preset.preserveReasoningInMessages !== undefined
              ? { preserveReasoningInMessages: preset.preserveReasoningInMessages }
              : {}),
          });
        }
        if (preset.transport === "anthropic") {
          return createAnthropicClient({ ...baseOptions, baseURL: resolvedBaseUrl });
        }
        if (preset.transport === "gemini") {
          return createGeminiClient({ ...baseOptions, baseURL: resolvedBaseUrl });
        }
        return createChatCompletionsClient({
          ...baseOptions,
          baseURL: resolvedBaseUrl,
          ...(preset.preserveReasoningInMessages !== undefined
            ? { preserveReasoningInMessages: preset.preserveReasoningInMessages }
            : {}),
        });
      }
      throw new RangeError(`Unsupported provider type "${config.type}" for provider "${config.name}".`);
    }
  }
}
