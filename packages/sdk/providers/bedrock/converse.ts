/** Hand-written AWS Bedrock Converse & ConverseStream adapter (SigV4 + Bearer + Prompt Caching). */

import { joinEndpoint, normalizeBaseUrl, providerFetch } from "../http.ts";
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
import { parseAwsEventStream } from "./event-stream.ts";
import { signAwsSigV4 } from "./sigv4.ts";

export const DEFAULT_BEDROCK_REGION = "us-east-1";

const BEDROCK_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16_384,
  xhigh: 24_576,
  max: 32_768,
};

export interface BedrockClientOptions {
  readonly providerName?: string;
  readonly region?: string;
  readonly baseURL?: string;
  readonly auth: ProviderAuth;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

export function defaultBedrockBaseUrl(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

function mapBedrockStopReason(raw: unknown, hasToolCalls: boolean): StopReason {
  if (raw === "tool_use" || hasToolCalls) return "tool_calls";
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "length";
    case "guardrail_intervened":
    case "content_filtered":
      return "content_filter";
    default:
      return "unknown";
  }
}

function parseBedrockUsage(raw: unknown): UsageMetrics | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw["inputTokens"] === "number" ? raw["inputTokens"] : 0;
  const outputTokens = typeof raw["outputTokens"] === "number" ? raw["outputTokens"] : 0;
  const cachedInputTokens =
    typeof raw["cacheReadInputTokens"] === "number" ? raw["cacheReadInputTokens"] : undefined;
  const cacheCreationInputTokens =
    typeof raw["cacheWriteInputTokens"] === "number" ? raw["cacheWriteInputTokens"] : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
  };
}

function resolveThinkingBudget(effort: ReasoningEffort | undefined): number | undefined {
  if (effort === undefined) return undefined;
  const normalized = effort.trim().toLowerCase();
  if (normalized.length === 0 || normalized === "off" || normalized === "none") {
    return undefined;
  }
  if (/^\d+$/.test(normalized)) {
    const parsed = Number.parseInt(normalized, 10);
    return parsed > 0 ? parsed : undefined;
  }
  return BEDROCK_THINKING_BUDGETS[normalized];
}

function pushBedrockUserBlocks(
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

function buildBedrockBody(request: GenerateRequest): Record<string, unknown> {
  const systemParts: string[] = [];
  if (request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
    systemParts.push(request.systemPrompt);
  }

  const messages: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }> = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      if (message.content.length > 0) systemParts.push(message.content);
      continue;
    }
    if (message.role === "user") {
      pushBedrockUserBlocks(messages, [{ text: message.content }]);
      continue;
    }
    if (message.role === "tool") {
      pushBedrockUserBlocks(messages, [
        {
          toolResult: {
            toolUseId: message.toolCallId ?? "",
            content: [{ text: message.content }],
          },
        },
      ]);
      continue;
    }
    if (message.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (message.reasoningContent !== undefined && message.reasoningContent.length > 0) {
        blocks.push({
          reasoningContent: {
            reasoningText: {
              text: message.reasoningContent,
              ...(message.reasoningSignature !== undefined && message.reasoningSignature.length > 0
                ? { signature: message.reasoningSignature }
                : {}),
            },
          },
        });
      }
      if (message.redactedReasoning !== undefined) {
        for (const data of message.redactedReasoning) {
          if (data.length > 0) {
            blocks.push({ reasoningContent: { redactedContent: data } });
          }
        }
      }
      if (message.content.length > 0) {
        blocks.push({ text: message.content });
      }
      if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) {
          blocks.push({
            toolUse: {
              toolUseId: call.id,
              name: call.name,
              input: safeJsonParseObject(call.arguments),
            },
          });
        }
      }
      if (blocks.length > 0) {
        messages.push({ role: "assistant", content: blocks });
      }
    }
  }

  // Place a history cache breakpoint on the penultimate message to maximize multi-turn prefix cache hits.
  if (messages.length >= 2) {
    const targetMsg = messages[messages.length - 2];
    if (targetMsg !== undefined && targetMsg.content.length > 0) {
      targetMsg.content.push({ cachePoint: { type: "default" } });
    }
  }

  const body: Record<string, unknown> = { messages };

  if (systemParts.length > 0) {
    body["system"] = [
      { text: systemParts.join("\n\n") },
      { cachePoint: { type: "default" } },
    ];
  }

  if (request.tools !== undefined && request.tools.length > 0) {
    body["toolConfig"] = {
      tools: [
        ...request.tools.map((tool) => ({
          toolSpec: {
            name: tool.name,
            description: tool.description,
            inputSchema: { json: tool.inputSchema },
          },
        })),
        { cachePoint: { type: "default" } },
      ],
    };
  }

  const thinkingBudget = resolveThinkingBudget(request.reasoningEffort);
  const inferenceConfig: Record<string, unknown> = {};
  if (request.maxOutputTokens !== undefined) {
    inferenceConfig["maxTokens"] =
      thinkingBudget !== undefined && request.maxOutputTokens <= thinkingBudget
        ? thinkingBudget + 1024
        : request.maxOutputTokens;
  }
  if (request.temperature !== undefined && thinkingBudget === undefined) {
    inferenceConfig["temperature"] = request.temperature;
  }
  if (Object.keys(inferenceConfig).length > 0) {
    body["inferenceConfig"] = inferenceConfig;
  }

  if (thinkingBudget !== undefined && request.model.toLowerCase().includes("claude")) {
    body["additionalModelRequestFields"] = {
      thinking: { type: "enabled", budget_tokens: thinkingBudget },
      ...(request.tools !== undefined && request.tools.length > 0
        ? { anthropic_beta: ["interleaved-thinking-2025-05-14"] }
        : {}),
    };
  }

  return body;
}

function buildBedrockHeaders(
  auth: ProviderAuth,
  region: string,
  url: string,
  bodyString: string,
  accept: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const baseHeaders: Record<string, string> = {
    ...extraHeaders,
    "Content-Type": "application/json",
    "Accept": accept,
  };
  if (auth.type === "aws-sigv4") {
    return signAwsSigV4({
      method: "POST",
      url,
      body: bodyString,
      region: auth.region || region,
      service: "bedrock",
      accessKeyId: auth.accessKeyId,
      secretAccessKey: auth.secretAccessKey,
      ...(auth.sessionToken !== undefined ? { sessionToken: auth.sessionToken } : {}),
      headers: baseHeaders,
    });
  }
  const token = auth.type === "apikey" ? auth.apiKey : auth.accessToken;
  if (token.length === 0) {
    throw new RangeError("Bedrock credential token must not be empty.");
  }
  return {
    ...baseHeaders,
    Authorization: `Bearer ${token}`,
  };
}

function parseBedrockConverseResponse(payload: unknown): GenerateResponse {
  if (!isRecord(payload)) {
    throw new Error("Bedrock Converse endpoint returned an invalid JSON payload.");
  }
  const output = isRecord(payload["output"]) ? payload["output"] : undefined;
  const message = output && isRecord(output["message"]) ? output["message"] : undefined;
  const content = message && Array.isArray(message["content"]) ? message["content"] : [];

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const signatureParts: string[] = [];
  const redactedReasoning: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (typeof block["text"] === "string") {
      textParts.push(block["text"]);
    }
    const reasoning = block["reasoningContent"];
    if (isRecord(reasoning)) {
      const rt = reasoning["reasoningText"];
      if (isRecord(rt)) {
        if (typeof rt["text"] === "string") reasoningParts.push(rt["text"]);
        if (typeof rt["signature"] === "string" && rt["signature"].length > 0) {
          signatureParts.push(rt["signature"]);
        }
      }
      if (typeof reasoning["redactedContent"] === "string" && reasoning["redactedContent"].length > 0) {
        redactedReasoning.push(reasoning["redactedContent"]);
      }
    }
    const toolUse = block["toolUse"];
    if (isRecord(toolUse)) {
      toolCalls.push({
        id: typeof toolUse["toolUseId"] === "string" ? toolUse["toolUseId"] : "",
        name: typeof toolUse["name"] === "string" ? toolUse["name"] : "",
        arguments: JSON.stringify(isRecord(toolUse["input"]) ? toolUse["input"] : {}),
      });
    }
  }

  const reasoningContent = reasoningParts.join("");
  const reasoningSignature = signatureParts.join("");
  const usage = parseBedrockUsage(payload["usage"]);
  const stopReason = mapBedrockStopReason(payload["stopReason"], toolCalls.length > 0);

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

/** Create an AWS Bedrock Converse / ConverseStream client supporting SigV4 and Bedrock Bearer keys. */
export function createBedrockClient(options: BedrockClientOptions): ProviderClient {
  const provider = options.providerName ?? "bedrock";
  const region =
    options.region
    ?? (options.auth.type === "aws-sigv4" ? options.auth.region : undefined)
    ?? DEFAULT_BEDROCK_REGION;
  const baseURL = normalizeBaseUrl(options.baseURL ?? defaultBedrockBaseUrl(region));

  return {
    provider,

    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      const endpoint = joinEndpoint(baseURL, `/model/${encodeURIComponent(request.model)}/converse`);
      const bodyString = JSON.stringify(buildBedrockBody(request));
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildBedrockHeaders(
          options.auth,
          region,
          endpoint,
          bodyString,
          "application/json",
          options.extraHeaders,
        ),
        body: bodyString,
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });
      const payload: unknown = await response.json();
      return parseBedrockConverseResponse(payload);
    },

    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const endpoint = joinEndpoint(baseURL, `/model/${encodeURIComponent(request.model)}/converse-stream`);
      const bodyString = JSON.stringify(buildBedrockBody(request));
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildBedrockHeaders(
          options.auth,
          region,
          endpoint,
          bodyString,
          "application/vnd.amazon.eventstream",
          options.extraHeaders,
        ),
        body: bodyString,
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      if (response.body === null) {
        throw new Error("Bedrock ConverseStream returned an empty response body.");
      }

      const decoder = new TextDecoder("utf-8");
      let stopReason: StopReason = "unknown";
      let hasToolCalls = false;

      for await (const frame of parseAwsEventStream(response.body, request.signal)) {
        const eventType = frame.headers[":event-type"] ?? "";
        const payload = safeJsonParseUnknown(decoder.decode(frame.payload));
        if (!isRecord(payload)) continue;

        switch (eventType) {
          case "contentBlockStart": {
            const index = typeof payload["contentBlockIndex"] === "number" ? payload["contentBlockIndex"] : 0;
            const start = isRecord(payload["start"]) ? payload["start"] : undefined;
            const toolUse = start && isRecord(start["toolUse"]) ? start["toolUse"] : undefined;
            if (toolUse !== undefined) {
              hasToolCalls = true;
              const id = typeof toolUse["toolUseId"] === "string" ? toolUse["toolUseId"] : undefined;
              const name = typeof toolUse["name"] === "string" ? toolUse["name"] : undefined;
              yield {
                type: "tool_call_delta",
                index,
                ...(id !== undefined ? { id } : {}),
                ...(name !== undefined ? { name } : {}),
                argumentsDelta: "",
              };
            }
            break;
          }
          case "contentBlockDelta": {
            const index = typeof payload["contentBlockIndex"] === "number" ? payload["contentBlockIndex"] : 0;
            const delta = isRecord(payload["delta"]) ? payload["delta"] : undefined;
            if (delta === undefined) break;
            if (typeof delta["text"] === "string" && delta["text"].length > 0) {
              yield { type: "text_delta", text: delta["text"] };
            }
            const rc = delta["reasoningContent"];
            if (isRecord(rc)) {
              if (typeof rc["text"] === "string" && rc["text"].length > 0) {
                yield { type: "reasoning_delta", text: rc["text"] };
              }
              if (typeof rc["signature"] === "string" && rc["signature"].length > 0) {
                yield { type: "reasoning_signature", signature: rc["signature"] };
              }
              if (typeof rc["redactedContent"] === "string" && rc["redactedContent"].length > 0) {
                yield { type: "redacted_reasoning", data: rc["redactedContent"] };
              }
            }
            const toolUse = delta["toolUse"];
            if (isRecord(toolUse) && typeof toolUse["input"] === "string") {
              hasToolCalls = true;
              yield {
                type: "tool_call_delta",
                index,
                argumentsDelta: toolUse["input"],
              };
            }
            break;
          }
          case "messageStop":
            stopReason = mapBedrockStopReason(payload["stopReason"], hasToolCalls);
            break;
          case "metadata": {
            const usage = parseBedrockUsage(payload["usage"]);
            if (usage !== undefined) {
              yield { type: "usage", usage };
            }
            break;
          }
          default:
            break;
        }
      }

      yield {
        type: "done",
        stopReason: stopReason === "unknown" ? (hasToolCalls ? "tool_calls" : "stop") : stopReason,
      };
    },
  };
}
