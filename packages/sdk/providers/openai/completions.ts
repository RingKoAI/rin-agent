/** OpenAI Chat Completions provider adapter. */

import {
  createChatCompletionsClient,
  type OpenAiCompatibleOptions,
} from "../custom/completions.ts";
import type { ProviderClient } from "../types.ts";

export const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";

export type OpenAiClientOptions = Omit<OpenAiCompatibleOptions, "baseURL" | "providerName"> & {
  readonly baseURL?: string;
  readonly providerName?: string;
};

/** Create an OpenAI Chat Completions client defaulting to the official OpenAI API base URL. */
export function createOpenAiCompletionsClient(options: OpenAiClientOptions): ProviderClient {
  return createChatCompletionsClient({
    ...options,
    providerName: options.providerName ?? "openai",
    baseURL: options.baseURL ?? DEFAULT_OPENAI_BASE_URL,
    useMaxCompletionTokensForReasoning: options.useMaxCompletionTokensForReasoning ?? true,
    omitTemperatureForReasoning: options.omitTemperatureForReasoning ?? true,
  });
}
