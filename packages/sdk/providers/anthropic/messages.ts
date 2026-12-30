/** Hand-written Anthropic Messages API adapter (HTTP + SSE). */

import { joinEndpoint, normalizeBaseUrl, providerFetch } from "../http.ts";
import { parseSseStream } from "../sse.ts";
import {
  isRecord,
  safeJsonParseObject,
  safeJsonParseUnknown,
  type GenerateRequest,
  type GenerateResponse,
  type ProviderAuth,
  type ProviderClient,
  type ReasoningEffort,
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type UsageMetrics,
} from "../types.ts";

export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
export const ANTHROPIC_API_VERSION = "2023-06-01";
export const ANTHROPIC_OAUTH_BETA = "oauth-2025-04-20";
export const ANTHROPIC_INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";

const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

const THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 1024,
  medium: 4096,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
};

/** Resolve the Anthropic thinking budget for a configured wire value. */
function anthropicThinkingBudget(effort: ReasoningEffort): number {
  const budget = THINKING_BUDGETS[effort.trim().toLowerCase()];
  if (budget === undefined) {
    throw new RangeError(`Anthropic does not support reasoning effort "${effort}".`);
  }
  return budget;
}

export interface AnthropicClientOptions {
  readonly providerName?: string;
  readonly baseURL?: string;
  readonly auth: ProviderAuth;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly defaultMaxTokens?: number;
}

function mapAnthropicStopReason(raw: unknown): StopReason {
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

function appendAnthropicBeta(headers: Record<string, string>, beta: string): void {
  const existing = headers["anthropic-beta"];
  if (existing === undefined || existing.length === 0) {
    headers["anthropic-beta"] = beta;
    return;
  }
  if (!existing.split(",").map((item) => item.trim()).includes(beta)) {
    headers["anthropic-beta"] = `${existing},${beta}`;
  }
}

function isAnthropicThinkingEnabled(effort: ReasoningEffort | undefined): boolean {
  if (effort === undefined) return false;
  const normalized = effort.trim().toLowerCase();
  return normalized.length > 0 && normalized !== "off" && normalized !== "none";
}

function buildAnthropicHeaders(
  auth: ProviderAuth,
  accept: string,
  extraHeaders?: Readonly<Record<string, string>>,
  interleavedThinking = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers[key] = value;
    }
  }
  headers["anthropic-version"] = ANTHROPIC_API_VERSION;
  headers["Content-Type"] = "application/json";
  headers["Accept"] = accept;

  if (auth.type === "apikey") {
    if (auth.apiKey.length === 0) {
      throw new RangeError("Anthropic API key must not be empty.");
    }
    headers["x-api-key"] = auth.apiKey;
  } else if (auth.type === "oauth") {
    if (auth.accessToken.length === 0) {
      throw new RangeError("Anthropic OAuth access token must not be empty.");
    }
    headers["Authorization"] = `Bearer ${auth.accessToken}`;
    appendAnthropicBeta(headers, ANTHROPIC_OAUTH_BETA);
  } else {
    throw new RangeError(`Anthropic does not support authentication type "${auth.type}".`);
  }
  if (interleavedThinking) {
    appendAnthropicBeta(headers, ANTHROPIC_INTERLEAVED_THINKING_BETA);
  }
  return headers;
}

function pushUserBlocks(
  messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }>,
  blocks: readonly Record<string, unknown>[],
): void {
  if (blocks.length === 0) return;
  const prev = messages[messages.length - 1];
  if (prev !== undefined && prev.role === "user") {
    prev.content.push(...blocks);
  } else {
    messages.push({ role: "user", content: [...blocks] });
  }
}

function buildAnthropicBody(
  request: GenerateRequest,
  stream: boolean,
  defaultMaxTokens: number,
): Record<string, unknown> {
  const systemParts: string[] = [];
  if (request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
    systemParts.push(request.systemPrompt);
  }

  const messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }> = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      if (message.content.length > 0) {
        systemParts.push(message.content);
      }
      continue;
    }
    if (message.role === "user") {
      pushUserBlocks(messages, [{ type: "text", text: message.content }]);
      continue;
    }
    if (message.role === "tool") {
      pushUserBlocks(messages, [
        {
          type: "tool_result",
          tool_use_id: message.toolCallId ?? "",
          content: message.content,
        },
      ]);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (
        message.reasoningContent !== undefined
        && message.reasoningContent.length > 0
        && message.reasoningSignature !== undefined
        && message.reasoningSignature.length > 0
      ) {
        blocks.push({
          type: "thinking",
          thinking: message.reasoningContent,
          signature: message.reasoningSignature,
        });
      }
      if (message.redactedReasoning !== undefined) {
        for (const data of message.redactedReasoning) {
          if (data.length > 0) {
            blocks.push({ type: "redacted_thinking", data });
          }
        }
      }
      if (message.content.length > 0) {
        blocks.push({ type: "text", text: message.content });
      }
      if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: safeJsonParseObject(call.arguments),
          });
        }
      }
      if (blocks.length > 0) {
        messages.push({ role: "assistant", content: blocks });
      }
    }
  }

  // Place a history cache breakpoint on the penultimate message so multi-turn tool loops hit KV cache.
  if (messages.length >= 2) {
    const targetMsg = messages[messages.length - 2];
    const lastBlock = targetMsg?.content[targetMsg.content.length - 1];
    if (lastBlock !== undefined && lastBlock["type"] !== "thinking" && lastBlock["type"] !== "redacted_thinking") {
      lastBlock["cache_control"] = { type: "ephemeral" };
    }
  }

  let maxTokens = request.maxOutputTokens ?? defaultMaxTokens;
  const body: Record<string, unknown> = {
    model: request.model,
    messages,
    stream,
  };

  const thinkingEnabled = isAnthropicThinkingEnabled(request.reasoningEffort);
  if (thinkingEnabled && request.reasoningEffort !== undefined) {
    const budgetTokens = anthropicThinkingBudget(request.reasoningEffort);
    if (maxTokens <= budgetTokens) {
      maxTokens = budgetTokens + 1024;
    }
    body["thinking"] = {
      type: "enabled",
      budget_tokens: budgetTokens,
    };
  }
  body["max_tokens"] = maxTokens;

  if (systemParts.length > 0) {
    body["system"] = [
      {
        type: "text",
        text: systemParts.join("\n\n"),
        cache_control: { type: "ephemeral" },
      },
    ];
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    const lastIndex = request.tools.length - 1;
    body["tools"] = request.tools.map((tool, index) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(index === lastIndex ? { cache_control: { type: "ephemeral" } } : {}),
    }));
  }
  if (request.temperature !== undefined && !thinkingEnabled) {
    body["temperature"] = request.temperature;
  }
  return body;
}

function mergeAnthropicUsage(
  current: UsageMetrics | undefined,
  raw: unknown,
): UsageMetrics | undefined {
  if (!isRecord(raw)) {
    return current;
  }
  const inputTokens =
    typeof raw["input_tokens"] === "number" ? raw["input_tokens"] : (current?.inputTokens ?? 0);
  const outputTokens =
    typeof raw["output_tokens"] === "number" ? raw["output_tokens"] : (current?.outputTokens ?? 0);
  const cachedInputTokens =
    typeof raw["cache_read_input_tokens"] === "number"
      ? raw["cache_read_input_tokens"]
      : current?.cachedInputTokens;
  const cacheCreationInputTokens =
    typeof raw["cache_creation_input_tokens"] === "number"
      ? raw["cache_creation_input_tokens"]
      : current?.cacheCreationInputTokens;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
  };
}

function parseAnthropicResponse(payload: unknown): GenerateResponse {
  if (!isRecord(payload)) {
    throw new Error("Anthropic messages endpoint returned an invalid JSON payload.");
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const signatureParts: string[] = [];
  const redactedReasoning: string[] = [];
  const toolCalls: ToolCall[] = [];
  const contentBlocks = Array.isArray(payload["content"]) ? payload["content"] : [];

  for (const block of contentBlocks) {
    if (!isRecord(block)) continue;
    const blockType = block["type"];
    if (blockType === "text" && typeof block["text"] === "string") {
      textParts.push(block["text"]);
      continue;
    }
    if (blockType === "thinking") {
      if (typeof block["thinking"] === "string") {
        reasoningParts.push(block["thinking"]);
      }
      if (typeof block["signature"] === "string" && block["signature"].length > 0) {
        signatureParts.push(block["signature"]);
      }
      continue;
    }
    if (blockType === "redacted_thinking" && typeof block["data"] === "string" && block["data"].length > 0) {
      redactedReasoning.push(block["data"]);
      continue;
    }
    if (blockType === "tool_use") {
      toolCalls.push({
        id: typeof block["id"] === "string" ? block["id"] : "",
        name: typeof block["name"] === "string" ? block["name"] : "",
        arguments: JSON.stringify(isRecord(block["input"]) ? block["input"] : {}),
      });
    }
  }

  const reasoningContent = reasoningParts.join("");
  const reasoningSignature = signatureParts.join("");
  const usage = mergeAnthropicUsage(undefined, payload["usage"]);
  let stopReason = mapAnthropicStopReason(payload["stop_reason"]);
  if (stopReason === "unknown" && toolCalls.length > 0) {
    stopReason = "tool_calls";
  }

  return {
    content: textParts.join(""),
    ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
    ...(reasoningSignature.length > 0 ? { reasoningSignature } : {}),
    ...(redactedReasoning.length > 0 ? { redactedReasoning } : {}),
    toolCalls,
    stopReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}

/** Create an Anthropic Messages API client supporting both API keys and OAuth Bearer auth. */
export function createAnthropicClient(options: AnthropicClientOptions): ProviderClient {
  const provider = options.providerName ?? "anthropic";
  const baseURL = normalizeBaseUrl(options.baseURL ?? DEFAULT_ANTHROPIC_BASE_URL);
  const defaultMaxTokens = options.defaultMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
  const endpoint = joinEndpoint(baseURL, "/messages");

  const needsInterleavedBeta = (request: GenerateRequest): boolean =>
    isAnthropicThinkingEnabled(request.reasoningEffort)
    && request.tools !== undefined
    && request.tools.length > 0;

  return {
    provider,

    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildAnthropicHeaders(
          options.auth,
          "application/json",
          options.extraHeaders,
          needsInterleavedBeta(request),
        ),
        body: JSON.stringify(buildAnthropicBody(request, false, defaultMaxTokens)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
      const payload: unknown = await response.json();
      return parseAnthropicResponse(payload);
    },

    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildAnthropicHeaders(
          options.auth,
          "text/event-stream",
          options.extraHeaders,
          needsInterleavedBeta(request),
        ),
        body: JSON.stringify(buildAnthropicBody(request, true, defaultMaxTokens)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      if (response.body === null) {
        throw new Error("Anthropic messages stream returned an empty response body.");
      }

      let usage: UsageMetrics | undefined;
      let stopReason: StopReason = "unknown";
      let hasToolCalls = false;
      let doneEmitted = false;

      for await (const sseEvent of parseSseStream(response.body, request.signal)) {
        const payload = safeJsonParseUnknown(sseEvent.data.trim());
        if (!isRecord(payload)) {
          continue;
        }
        const eventType = sseEvent.event ?? (typeof payload["type"] === "string" ? payload["type"] : "");

        switch (eventType) {
          case "message_start": {
            const message = isRecord(payload["message"]) ? payload["message"] : undefined;
            usage = mergeAnthropicUsage(usage, message?.["usage"]);
            break;
          }
          case "content_block_start": {
            const index = typeof payload["index"] === "number" ? payload["index"] : 0;
            const block = isRecord(payload["content_block"]) ? payload["content_block"] : undefined;
            if (block === undefined) break;
            if (block["type"] === "tool_use") {
              hasToolCalls = true;
              const id = typeof block["id"] === "string" ? block["id"] : undefined;
              const name = typeof block["name"] === "string" ? block["name"] : undefined;
              yield {
                type: "tool_call_delta",
                index,
                ...(id !== undefined ? { id } : {}),
                ...(name !== undefined ? { name } : {}),
                argumentsDelta: "",
              };
            } else if (block["type"] === "text" && typeof block["text"] === "string" && block["text"].length > 0) {
              yield { type: "text_delta", text: block["text"] };
            } else if (
              block["type"] === "thinking"
              && typeof block["thinking"] === "string"
              && block["thinking"].length > 0
            ) {
              yield { type: "reasoning_delta", text: block["thinking"] };
            } else if (
              block["type"] === "redacted_thinking"
              && typeof block["data"] === "string"
              && block["data"].length > 0
            ) {
              yield { type: "redacted_reasoning", data: block["data"] };
            }
            break;
          }
          case "content_block_delta": {
            const index = typeof payload["index"] === "number" ? payload["index"] : 0;
            const delta = isRecord(payload["delta"]) ? payload["delta"] : undefined;
            if (delta === undefined) break;
            if (delta["type"] === "text_delta" && typeof delta["text"] === "string" && delta["text"].length > 0) {
              yield { type: "text_delta", text: delta["text"] };
            } else if (
              delta["type"] === "thinking_delta"
              && typeof delta["thinking"] === "string"
              && delta["thinking"].length > 0
            ) {
              yield { type: "reasoning_delta", text: delta["thinking"] };
            } else if (
              delta["type"] === "signature_delta"
              && typeof delta["signature"] === "string"
              && delta["signature"].length > 0
            ) {
              yield { type: "reasoning_signature", signature: delta["signature"] };
            } else if (
              delta["type"] === "input_json_delta"
              && typeof delta["partial_json"] === "string"
            ) {
              hasToolCalls = true;
              yield {
                type: "tool_call_delta",
                index,
                argumentsDelta: delta["partial_json"],
              };
            }
            break;
          }
          case "message_delta": {
            const delta = isRecord(payload["delta"]) ? payload["delta"] : undefined;
            if (delta !== undefined && delta["stop_reason"] !== undefined && delta["stop_reason"] !== null) {
              stopReason = mapAnthropicStopReason(delta["stop_reason"]);
            }
            usage = mergeAnthropicUsage(usage, payload["usage"]);
            break;
          }
          case "message_stop": {
            if (usage !== undefined) {
              yield { type: "usage", usage };
            }
            if (stopReason === "unknown") {
              stopReason = hasToolCalls ? "tool_calls" : "stop";
            }
            yield { type: "done", stopReason };
            doneEmitted = true;
            break;
          }
          case "error": {
            yield { type: "done", stopReason: "error" };
            doneEmitted = true;
            break;
          }
          default:
            break;
        }
      }

      if (!doneEmitted) {
        if (usage !== undefined) {
          yield { type: "usage", usage };
        }
        yield {
          type: "done",
          stopReason: stopReason === "unknown" ? (hasToolCalls ? "tool_calls" : "stop") : stopReason,
        };
      }
    },
  };
}
