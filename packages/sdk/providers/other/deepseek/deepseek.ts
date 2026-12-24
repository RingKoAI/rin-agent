/**
 * DeepSeek provider adapter built on the OpenAI-compatible Chat Completions core.
 *
 * Note: DeepSeek's browser login uses a private first-party dsh protocol rather than
 * a public OAuth2 flow, so this adapter uses API key authentication by default.
 */

import {
  createChatCompletionsClient,
  type OpenAiCompatibleOptions,
} from "../../custom/completions.ts";
import type { ProviderClient } from "../../types.ts";

export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export type DeepSeekClientOptions = Omit<
  OpenAiCompatibleOptions,
  "baseURL" | "providerName" | "preserveReasoningInMessages"
> & {
  readonly baseURL?: string;
  readonly providerName?: string;
  readonly preserveReasoningInMessages?: boolean;
};

/**
 * Create a DeepSeek client.
 * Preserves reasoning_content on outbound assistant messages by default because
 * deepseek-reasoner requires it across multi-turn tool-call conversations.
 */
export function createDeepSeekClient(options: DeepSeekClientOptions): ProviderClient {
  return createChatCompletionsClient({
    ...options,
    providerName: options.providerName ?? "deepseek",
    baseURL: options.baseURL ?? DEFAULT_DEEPSEEK_BASE_URL,
    preserveReasoningInMessages: options.preserveReasoningInMessages ?? true,
  });
}
