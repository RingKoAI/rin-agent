/** Hand-written OpenAI Responses API adapter (HTTP + SSE). */

import { joinEndpoint, normalizeBaseUrl, providerFetch } from "../http.ts";
import { parseSseStream } from "../sse.ts";
import {
  buildBearerAuthHeaders,
  collectStream,
  isRecord,
  safeJsonParseUnknown,
  type GenerateRequest,
  type GenerateResponse,
  type ProviderClient,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type UsageMetrics,
} from "../types.ts";
import type { OpenAiCompatibleOptions } from "./completions.ts";

function mapResponsesStopReason(status: unknown, hasToolCalls: boolean): StopReason {
  if (status === "failed") return "error";
  if (status === "incomplete") return "length";
  if (hasToolCalls) return "tool_calls";
  if (status === "completed") return "stop";
  return "unknown";
}

function parseResponsesUsage(raw: unknown): UsageMetrics | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = typeof raw["input_tokens"] === "number" ? raw["input_tokens"] : 0;
  const outputTokens = typeof raw["output_tokens"] === "number" ? raw["output_tokens"] : 0;

  let cachedInputTokens: number | undefined;
  const inputDetails = raw["input_tokens_details"];
  if (isRecord(inputDetails) && typeof inputDetails["cached_tokens"] === "number") {
    cachedInputTokens = inputDetails["cached_tokens"];
  }

  let reasoningTokens: number | undefined;
  const outputDetails = raw["output_tokens_details"];
  if (isRecord(outputDetails) && typeof outputDetails["reasoning_tokens"] === "number") {
    reasoningTokens = outputDetails["reasoning_tokens"];
  }

  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

function buildResponsesBody(
  request: GenerateRequest,
  stream: boolean,
  preserveReasoningInMessages: boolean,
  isCodexBackend: boolean,
): Record<string, unknown> {
  const instructionsParts: string[] = [];
  if (request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
    instructionsParts.push(request.systemPrompt);
  }

  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      if (message.content.length > 0) {
        instructionsParts.push(message.content);
      }
      continue;
    }
    if (message.role === "user") {
      input.push({ type: "message", role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      if (
        message.encryptedReasoning !== undefined
        && message.encryptedReasoning.length > 0
        && message.reasoningItemId !== undefined
        && message.reasoningItemId.length > 0
      ) {
        input.push({
          type: "reasoning",
          id: message.reasoningItemId,
          encrypted_content: message.encryptedReasoning,
          summary: [],
        });
      } else if (
        preserveReasoningInMessages
        && message.reasoningContent !== undefined
        && message.reasoningContent.length > 0
      ) {
        input.push({
          type: "reasoning",
          content: [{ type: "reasoning_text", text: message.reasoningContent }],
        });
      }
      if (message.content.length > 0) {
        input.push({ type: "message", role: "assistant", content: message.content });
      }
      if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) {
          input.push({
            type: "function_call",
            call_id: call.id,
            name: call.name,
            arguments: call.arguments,
          });
        }
      }
      continue;
    }
    if (message.role === "tool") {
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId ?? "",
        output: message.content,
      });
    }
  }

  const body: Record<string, unknown> = {
    model: request.model,
    input,
    stream,
  };
  if (isCodexBackend) {
    body["store"] = false;
    body["instructions"] = instructionsParts.join("\n\n");
  } else if (instructionsParts.length > 0) {
    body["instructions"] = instructionsParts.join("\n\n");
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = request.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }));
  }
  if (!isCodexBackend && request.temperature !== undefined) {
    body["temperature"] = request.temperature;
  }
  if (!isCodexBackend && request.maxOutputTokens !== undefined) {
    body["max_output_tokens"] = request.maxOutputTokens;
  }
  if (request.reasoningEffort !== undefined && request.reasoningEffort.length > 0) {
    const effort = request.reasoningEffort.trim().toLowerCase() === "off" ? "none" : request.reasoningEffort;
    body["reasoning"] = { effort };
  }
  return body;
}

function parseResponsesOutputItemToolCall(item: Record<string, unknown>): ToolCall {
  const callId = typeof item["call_id"] === "string" ? item["call_id"] : "";
  const fallbackId = typeof item["id"] === "string" ? item["id"] : "";
  return {
    id: callId.length > 0 ? callId : fallbackId,
    name: typeof item["name"] === "string" ? item["name"] : "",
    arguments: typeof item["arguments"] === "string" ? item["arguments"] : "{}",
  };
}

function parseResponsesJson(payload: unknown): GenerateResponse {
  if (!isRecord(payload)) {
    throw new Error("Responses endpoint returned an invalid JSON payload.");
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  let reasoningItemId: string | undefined;
  let encryptedReasoning: string | undefined;
  const toolCalls: ToolCall[] = [];
  const output = Array.isArray(payload["output"]) ? payload["output"] : [];

  for (const rawItem of output) {
    if (!isRecord(rawItem)) continue;
    const itemType = rawItem["type"];
    if (itemType === "message" && Array.isArray(rawItem["content"])) {
      for (const part of rawItem["content"]) {
        if (isRecord(part) && part["type"] === "output_text" && typeof part["text"] === "string") {
          textParts.push(part["text"]);
        }
      }
      continue;
    }
    if (itemType === "function_call") {
      toolCalls.push(parseResponsesOutputItemToolCall(rawItem));
      continue;
    }
    if (itemType === "reasoning") {
      if (typeof rawItem["id"] === "string" && rawItem["id"].length > 0) {
        reasoningItemId = rawItem["id"];
      }
      if (typeof rawItem["encrypted_content"] === "string" && rawItem["encrypted_content"].length > 0) {
        encryptedReasoning = rawItem["encrypted_content"];
      }
      let extractedFromContent = false;
      if (Array.isArray(rawItem["content"])) {
        for (const part of rawItem["content"]) {
          if (isRecord(part) && part["type"] === "reasoning_text" && typeof part["text"] === "string") {
            reasoningParts.push(part["text"]);
            extractedFromContent = true;
          }
        }
      }
      if (!extractedFromContent && Array.isArray(rawItem["summary"])) {
        for (const summary of rawItem["summary"]) {
          if (isRecord(summary) && summary["type"] === "summary_text" && typeof summary["text"] === "string") {
            reasoningParts.push(summary["text"]);
          }
        }
      }
    }
  }

  const reasoningContent = reasoningParts.join("");
  const usage = parseResponsesUsage(payload["usage"]);
  const stopReason = mapResponsesStopReason(payload["status"], toolCalls.length > 0);

  return {
    content: textParts.join(""),
    ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
    ...(reasoningItemId !== undefined ? { reasoningItemId } : {}),
    ...(encryptedReasoning !== undefined ? { encryptedReasoning } : {}),
    toolCalls,
    stopReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** Create an OpenAI Responses API client (works with API keys and OAuth Bearer tokens). */
export function createResponsesClient(options: OpenAiCompatibleOptions): ProviderClient {
  const provider = options.providerName ?? "custom";
  const baseURL = normalizeBaseUrl(options.baseURL);
  const preserveReasoning = options.preserveReasoningInMessages === true;
  const isCodexBackend = options.isCodexBackend === true;
  const endpoint = joinEndpoint(baseURL, "/responses");
  const modelsEndpoint = joinEndpoint(baseURL, "/models");

  const makeHeaders = (accept: string): Record<string, string> => ({
    ...buildBearerAuthHeaders(options.auth, options.extraHeaders),
    "Content-Type": "application/json",
    "Accept": accept,
  });

  const client: ProviderClient = {
    provider,

    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      if (isCodexBackend) {
        return collectStream(client.stream(request));
      }
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: makeHeaders("application/json"),
        body: JSON.stringify(buildResponsesBody(request, false, preserveReasoning, isCodexBackend)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
      const payload: unknown = await response.json();
      return parseResponsesJson(payload);
    },

    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: makeHeaders("text/event-stream"),
        body: JSON.stringify(buildResponsesBody(request, true, preserveReasoning, isCodexBackend)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      if (response.body === null) {
        throw new Error("Responses stream returned an empty response body.");
      }

      const indexByItemId = new Map<string, number>();
      let nextIndex = 0;
      let hasToolCalls = false;
      let doneEmitted = false;

      for await (const sseEvent of parseSseStream(response.body, request.signal)) {
        const trimmed = sseEvent.data.trim();
        if (trimmed === "[DONE]") {
          break;
        }
        const payload = safeJsonParseUnknown(trimmed);
        if (!isRecord(payload)) {
          continue;
        }
        const eventType = sseEvent.event ?? (typeof payload["type"] === "string" ? payload["type"] : "");

        switch (eventType) {
          case "response.output_text.delta":
            if (typeof payload["delta"] === "string" && payload["delta"].length > 0) {
              yield { type: "text_delta", text: payload["delta"] };
            }
            break;
          case "response.reasoning_text.delta":
          case "response.reasoning_summary_text.delta":
            if (typeof payload["delta"] === "string" && payload["delta"].length > 0) {
              yield { type: "reasoning_delta", text: payload["delta"] };
            }
            break;
          case "response.output_item.added": {
            const item = isRecord(payload["item"]) ? payload["item"] : undefined;
            if (item !== undefined && item["type"] === "function_call") {
              hasToolCalls = true;
              const itemId = typeof item["id"] === "string" ? item["id"] : "";
              const index = typeof payload["output_index"] === "number" ? payload["output_index"] : nextIndex;
              nextIndex = Math.max(nextIndex, index + 1);
              if (itemId.length > 0) {
                indexByItemId.set(itemId, index);
              }
              const callId = typeof item["call_id"] === "string" && item["call_id"].length > 0
                ? item["call_id"]
                : itemId;
              const name = typeof item["name"] === "string" ? item["name"] : undefined;
              yield {
                type: "tool_call_delta",
                index,
                ...(callId.length > 0 ? { id: callId } : {}),
                ...(name !== undefined ? { name } : {}),
                argumentsDelta: "",
              };
            }
            break;
          }
          case "response.function_call_arguments.delta": {
            if (typeof payload["delta"] === "string") {
              hasToolCalls = true;
              const itemId = typeof payload["item_id"] === "string" ? payload["item_id"] : "";
              const mappedIndex = itemId.length > 0 ? indexByItemId.get(itemId) : undefined;
              const index = mappedIndex ?? (typeof payload["output_index"] === "number" ? payload["output_index"] : 0);
              yield {
                type: "tool_call_delta",
                index,
                argumentsDelta: payload["delta"],
              };
            }
            break;
          }
          case "response.output_item.done": {
            const item = isRecord(payload["item"]) ? payload["item"] : undefined;
            if (item !== undefined && item["type"] === "function_call") {
              hasToolCalls = true;
              yield { type: "tool_call", toolCall: parseResponsesOutputItemToolCall(item) };
            } else if (item !== undefined && item["type"] === "reasoning") {
              const itemId = typeof item["id"] === "string" && item["id"].length > 0 ? item["id"] : undefined;
              const encryptedContent =
                typeof item["encrypted_content"] === "string" && item["encrypted_content"].length > 0
                  ? item["encrypted_content"]
                  : undefined;
              if (itemId !== undefined || encryptedContent !== undefined) {
                yield {
                  type: "reasoning_metadata",
                  ...(itemId !== undefined ? { itemId } : {}),
                  ...(encryptedContent !== undefined ? { encryptedContent } : {}),
                };
              }
            }
            break;
          }
          case "response.completed":
          case "response.incomplete": {
            const responseObj = isRecord(payload["response"]) ? payload["response"] : undefined;
            const usage = parseResponsesUsage(responseObj?.["usage"]);
            if (usage !== undefined) {
              yield { type: "usage", usage };
            }
            const fallbackStatus = eventType === "response.incomplete" ? "incomplete" : "completed";
            const status = responseObj?.["status"] ?? fallbackStatus;
            yield { type: "done", stopReason: mapResponsesStopReason(status, hasToolCalls) };
            doneEmitted = true;
            break;
          }
          case "response.failed":
            yield { type: "done", stopReason: "error" };
            doneEmitted = true;
            break;
          default:
            break;
        }
      }

      if (!doneEmitted) {
        yield { type: "done", stopReason: hasToolCalls ? "tool_calls" : "stop" };
      }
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
  return client;
}
