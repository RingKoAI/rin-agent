/** Hand-written OpenAI-compatible Chat Completions adapter (HTTP + SSE). */

import { joinEndpoint, normalizeBaseUrl, providerFetch } from "../http.ts";
import { parseSseStream } from "../sse.ts";
import {
  buildBearerAuthHeaders,
  isRecord,
  safeJsonParseUnknown,
  type GenerateRequest,
  type GenerateResponse,
  type ProviderAuth,
  type ProviderClient,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type UsageMetrics,
} from "../types.ts";

export interface OpenAiCompatibleOptions {
  readonly providerName?: string;
  readonly baseURL: string;
  readonly auth: ProviderAuth;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly preserveReasoningInMessages?: boolean;
  readonly useMaxCompletionTokensForReasoning?: boolean;
  readonly omitTemperatureForReasoning?: boolean;
  readonly isCodexBackend?: boolean;
}

function mapChatStopReason(raw: unknown): StopReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function parseChatUsage(raw: unknown): UsageMetrics | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = typeof raw["prompt_tokens"] === "number" ? raw["prompt_tokens"] : 0;
  const outputTokens = typeof raw["completion_tokens"] === "number" ? raw["completion_tokens"] : 0;

  let cachedInputTokens: number | undefined;
  const promptDetails = raw["prompt_tokens_details"];
  if (isRecord(promptDetails) && typeof promptDetails["cached_tokens"] === "number") {
    cachedInputTokens = promptDetails["cached_tokens"];
  } else if (typeof raw["prompt_cache_hit_tokens"] === "number") {
    cachedInputTokens = raw["prompt_cache_hit_tokens"];
  }

  let reasoningTokens: number | undefined;
  const completionDetails = raw["completion_tokens_details"];
  if (isRecord(completionDetails) && typeof completionDetails["reasoning_tokens"] === "number") {
    reasoningTokens = completionDetails["reasoning_tokens"];
  }

  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function serializeChatMessages(
  request: GenerateRequest,
  preserveReasoningInMessages: boolean,
): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  if (request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
    result.push({ role: "system", content: request.systemPrompt });
  }

  for (const message of request.messages) {
    if (message.role === "assistant") {
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: message.toolCalls && message.toolCalls.length > 0 && message.content.length === 0
          ? null
          : message.content,
      };
      if (
        preserveReasoningInMessages
        && message.reasoningContent !== undefined
        && message.reasoningContent.length > 0
      ) {
        entry["reasoning_content"] = message.reasoningContent;
      }
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        entry["tool_calls"] = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: {
            name: call.name,
            arguments: call.arguments,
          },
        }));
      }
      result.push(entry);
      continue;
    }

    if (message.role === "tool") {
      result.push({
        role: "tool",
        content: message.content,
        tool_call_id: message.toolCallId ?? "",
      });
      continue;
    }

    result.push({
      role: message.role,
      content: message.content,
    });
  }

  return result;
}

function buildChatBody(
  request: GenerateRequest,
  stream: boolean,
  options: {
    readonly preserveReasoningInMessages: boolean;
    readonly useMaxCompletionTokensForReasoning: boolean;
    readonly omitTemperatureForReasoning: boolean;
  },
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: serializeChatMessages(request, options.preserveReasoningInMessages),
    stream,
  };
  if (stream) {
    body["stream_options"] = { include_usage: true };
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
  }
  const hasReasoningEffort =
    request.reasoningEffort !== undefined && request.reasoningEffort.trim().length > 0;
  const reasoningActive =
    hasReasoningEffort && request.reasoningEffort!.trim().toLowerCase() !== "off";
  if (request.temperature !== undefined && !(options.omitTemperatureForReasoning && reasoningActive)) {
    body["temperature"] = request.temperature;
  }
  if (request.maxOutputTokens !== undefined) {
    if (options.useMaxCompletionTokensForReasoning && reasoningActive) {
      body["max_completion_tokens"] = request.maxOutputTokens;
    } else {
      body["max_tokens"] = request.maxOutputTokens;
    }
  }
  if (hasReasoningEffort) {
    // The configured model/profile maps local levels to the endpoint's own
    // spelling (DSH-style reasoningEfforts), so the transport forwards it verbatim.
    body["reasoning_effort"] = request.reasoningEffort;
  }
  return body;
}

function parseChatToolCalls(rawToolCalls: unknown): ToolCall[] {
  if (!Array.isArray(rawToolCalls)) {
    return [];
  }
  const calls: ToolCall[] = [];
  for (const item of rawToolCalls) {
    if (!isRecord(item)) continue;
    const fn = item["function"];
    if (!isRecord(fn)) continue;
    const name = typeof fn["name"] === "string" ? fn["name"] : "";
    const args = typeof fn["arguments"] === "string" ? fn["arguments"] : "{}";
    const id = typeof item["id"] === "string" ? item["id"] : "";
    calls.push({ id, name, arguments: args });
  }
  return calls;
}

function parseChatCompletionResponse(payload: unknown): GenerateResponse {
  if (!isRecord(payload)) {
    throw new Error("Chat completions endpoint returned an invalid JSON payload.");
  }
  const choices = Array.isArray(payload["choices"]) ? payload["choices"] : [];
  const firstChoice = isRecord(choices[0]) ? choices[0] : undefined;
  const message = firstChoice && isRecord(firstChoice["message"]) ? firstChoice["message"] : undefined;

  const content = message && typeof message["content"] === "string" ? message["content"] : "";
  const rawReasoning =
    message && typeof message["reasoning_content"] === "string" && message["reasoning_content"].length > 0
      ? message["reasoning_content"]
      : message && typeof message["reasoning"] === "string" && message["reasoning"].length > 0
        ? message["reasoning"]
        : undefined;
  const reasoningContent = rawReasoning;
  const toolCalls = message ? parseChatToolCalls(message["tool_calls"]) : [];
  let stopReason = mapChatStopReason(firstChoice?.["finish_reason"]);
  if (stopReason === "unknown" && toolCalls.length > 0) {
    stopReason = "tool_calls";
  }
  const usage = parseChatUsage(payload["usage"]);

  return {
    content,
    ...(reasoningContent !== undefined ? { reasoningContent } : {}),
    toolCalls,
    stopReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** Create an OpenAI-compatible Chat Completions client. */
export function createChatCompletionsClient(options: OpenAiCompatibleOptions): ProviderClient {
  const provider = options.providerName ?? "custom";
  const baseURL = normalizeBaseUrl(options.baseURL);
  const bodyOptions = {
    preserveReasoningInMessages: options.preserveReasoningInMessages === true,
    useMaxCompletionTokensForReasoning: options.useMaxCompletionTokensForReasoning === true,
    omitTemperatureForReasoning: options.omitTemperatureForReasoning === true,
  };
  const endpoint = joinEndpoint(baseURL, "/chat/completions");
  const modelsEndpoint = joinEndpoint(baseURL, "/models");

  const makeHeaders = (accept: string): Record<string, string> => ({
    ...buildBearerAuthHeaders(options.auth, options.extraHeaders),
    "Content-Type": "application/json",
    "Accept": accept,
  });

  return {
    provider,

    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: makeHeaders("application/json"),
        body: JSON.stringify(buildChatBody(request, false, bodyOptions)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
      const payload: unknown = await response.json();
      return parseChatCompletionResponse(payload);
    },

    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: makeHeaders("text/event-stream"),
        body: JSON.stringify(buildChatBody(request, true, bodyOptions)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      if (response.body === null) {
        throw new Error("Chat completions stream returned an empty response body.");
      }

      let stopReason: StopReason = "unknown";
      let emittedToolCall = false;

      for await (const sseEvent of parseSseStream(response.body, request.signal)) {
        const trimmed = sseEvent.data.trim();
        if (trimmed === "[DONE]") {
          break;
        }
        const chunk = safeJsonParseUnknown(trimmed);
        if (!isRecord(chunk)) {
          continue;
        }

        const usage = parseChatUsage(chunk["usage"]);
        if (usage !== undefined) {
          yield { type: "usage", usage };
        }

        const choices = Array.isArray(chunk["choices"]) ? chunk["choices"] : [];
        const choice = isRecord(choices[0]) ? choices[0] : undefined;
        if (choice === undefined) {
          continue;
        }

        const delta = isRecord(choice["delta"]) ? choice["delta"] : undefined;
        if (delta !== undefined) {
          const deltaReasoning =
            typeof delta["reasoning_content"] === "string" && delta["reasoning_content"].length > 0
              ? delta["reasoning_content"]
              : typeof delta["reasoning"] === "string" && delta["reasoning"].length > 0
                ? delta["reasoning"]
                : undefined;
          if (deltaReasoning !== undefined) {
            yield { type: "reasoning_delta", text: deltaReasoning };
          }
          if (typeof delta["content"] === "string" && delta["content"].length > 0) {
            yield { type: "text_delta", text: delta["content"] };
          }
          const deltaCalls = delta["tool_calls"];
          if (Array.isArray(deltaCalls)) {
            for (const entry of deltaCalls) {
              if (!isRecord(entry)) continue;
              emittedToolCall = true;
              const index = typeof entry["index"] === "number" ? entry["index"] : 0;
              const id = typeof entry["id"] === "string" ? entry["id"] : undefined;
              const fn = isRecord(entry["function"]) ? entry["function"] : undefined;
              const name = fn && typeof fn["name"] === "string" ? fn["name"] : undefined;
              const argumentsDelta = fn && typeof fn["arguments"] === "string" ? fn["arguments"] : "";
              yield {
                type: "tool_call_delta",
                index,
                ...(id !== undefined ? { id } : {}),
                ...(name !== undefined ? { name } : {}),
                argumentsDelta,
              };
            }
          }
        }

        const finishReason = choice["finish_reason"];
        if (finishReason !== undefined && finishReason !== null) {
          stopReason = mapChatStopReason(finishReason);
        }
      }

      if (stopReason === "unknown") {
        stopReason = emittedToolCall ? "tool_calls" : "stop";
      }
      yield { type: "done", stopReason };
    },

    async listModels(signal?: AbortSignal): Promise<string[]> {
      const response = await providerFetch(modelsEndpoint, {
        method: "GET",
        headers: {
          ...buildBearerAuthHeaders(options.auth, options.extraHeaders),
          "Accept": "application/json",
        },
        signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
      const payload: unknown = await response.json();
      if (!isRecord(payload) || !Array.isArray(payload["data"])) {
        return [];
      }
      const models: string[] = [];
      for (const entry of payload["data"]) {
        if (isRecord(entry) && typeof entry["id"] === "string" && entry["id"].length > 0) {
          models.push(entry["id"]);
        }
      }
      return models;
    },
  };
}
