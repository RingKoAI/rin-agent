/** Hand-written Google Gemini generateContent adapter (HTTP + SSE). */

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
  type StopReason,
  type StreamEvent,
  type ToolCall,
  type UsageMetrics,
} from "../types.ts";

export const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

export interface GeminiClientOptions {
  readonly providerName?: string;
  readonly baseURL?: string;
  readonly auth: ProviderAuth;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

function mapGeminiFinishReason(raw: unknown, hasToolCalls: boolean): StopReason {
  if (hasToolCalls) {
    return "tool_calls";
  }
  switch (raw) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return "unknown";
  }
}

function buildGeminiHeaders(
  auth: ProviderAuth,
  accept: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers[key] = value;
    }
  }
  headers["Content-Type"] = "application/json";
  headers["Accept"] = accept;

  if (auth.type === "apikey") {
    if (auth.apiKey.length === 0) {
      throw new RangeError("Gemini API key must not be empty.");
    }
    // Always transmit API keys via header instead of URL query parameters.
    headers["x-goog-api-key"] = auth.apiKey;
  } else if (auth.type === "oauth") {
    if (auth.accessToken.length === 0) {
      throw new RangeError("Gemini OAuth access token must not be empty.");
    }
    headers["Authorization"] = `Bearer ${auth.accessToken}`;
  } else {
    throw new RangeError(`Gemini does not support authentication type "${auth.type}".`);
  }
  return headers;
}

function encodeGeminiModel(model: string): string {
  const trimmed = model.trim();
  const normalized = trimmed.startsWith("models/") ? trimmed.slice("models/".length) : trimmed;
  if (normalized.length === 0 || normalized.includes("\0")) {
    throw new RangeError("Gemini model identifier must be non-empty.");
  }
  return encodeURIComponent(normalized);
}

const GEMINI_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16_384,
  xhigh: 24_576,
  max: 32_768,
};

function buildGeminiThinkingConfig(effort: string | undefined): Record<string, unknown> | undefined {
  if (effort === undefined) return undefined;
  const normalized = effort.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  if (normalized === "off" || normalized === "none") {
    return { thinkingBudget: 0, includeThoughts: false };
  }
  if (/^\d+$/.test(normalized)) {
    const budget = Number.parseInt(normalized, 10);
    return { thinkingBudget: budget, includeThoughts: budget > 0 };
  }
  const budget = GEMINI_THINKING_BUDGETS[normalized];
  if (budget !== undefined) {
    return { thinkingBudget: budget, includeThoughts: true };
  }
  return { includeThoughts: true };
}

function pushGeminiUserParts(
  contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }>,
  parts: readonly Record<string, unknown>[],
): void {
  if (parts.length === 0) return;
  const prev = contents[contents.length - 1];
  if (prev !== undefined && prev.role === "user") {
    prev.parts.push(...parts);
  } else {
    contents.push({ role: "user", parts: [...parts] });
  }
}

function buildGeminiBody(request: GenerateRequest): Record<string, unknown> {
  const systemParts: string[] = [];
  if (request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
    systemParts.push(request.systemPrompt);
  }

  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];
  for (const message of request.messages) {
    if (message.role === "system") {
      if (message.content.length > 0) {
        systemParts.push(message.content);
      }
      continue;
    }
    if (message.role === "user") {
      pushGeminiUserParts(contents, [{ text: message.content }]);
      continue;
    }
    if (message.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (message.content.length > 0) {
        parts.push({ text: message.content });
      }
      if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) {
          const part: Record<string, unknown> = {
            functionCall: {
              ...(call.id.length > 0 ? { id: call.id } : {}),
              name: call.name,
              args: safeJsonParseObject(call.arguments),
            },
          };
          if (call.thoughtSignature !== undefined && call.thoughtSignature.length > 0) {
            part["thoughtSignature"] = call.thoughtSignature;
          }
          parts.push(part);
        }
      }
      if (parts.length > 0) {
        contents.push({ role: "model", parts });
      }
      continue;
    }
    if (message.role === "tool") {
      const functionName = message.toolName ?? message.toolCallId ?? "tool";
      pushGeminiUserParts(contents, [
        {
          functionResponse: {
            ...(message.toolCallId !== undefined && message.toolCallId.length > 0
              ? { id: message.toolCallId }
              : {}),
            name: functionName,
            response: { content: message.content },
          },
        },
      ]);
    }
  }

  const body: Record<string, unknown> = { contents };
  if (systemParts.length > 0) {
    body["systemInstruction"] = {
      parts: [{ text: systemParts.join("\n\n") }],
    };
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    body["tools"] = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        })),
      },
    ];
  }

  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) {
    generationConfig["temperature"] = request.temperature;
  }
  if (request.maxOutputTokens !== undefined) {
    generationConfig["maxOutputTokens"] = request.maxOutputTokens;
  }
  const thinkingConfig = buildGeminiThinkingConfig(request.reasoningEffort);
  if (thinkingConfig !== undefined) {
    generationConfig["thinkingConfig"] = thinkingConfig;
  }
  if (Object.keys(generationConfig).length > 0) {
    body["generationConfig"] = generationConfig;
  }
  return body;
}

function parseGeminiUsage(raw: unknown): UsageMetrics | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const inputTokens = typeof raw["promptTokenCount"] === "number" ? raw["promptTokenCount"] : 0;
  const outputTokens = typeof raw["candidatesTokenCount"] === "number" ? raw["candidatesTokenCount"] : 0;
  const cachedInputTokens =
    typeof raw["cachedContentTokenCount"] === "number" ? raw["cachedContentTokenCount"] : undefined;
  const reasoningTokens =
    typeof raw["thoughtsTokenCount"] === "number" ? raw["thoughtsTokenCount"] : undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

interface ParsedGeminiChunk {
  readonly textParts: string[];
  readonly reasoningParts: string[];
  readonly toolCalls: ToolCall[];
  readonly finishReason: unknown;
  readonly usage: UsageMetrics | undefined;
}

function parseGeminiChunk(payload: unknown, nextCallId: () => string): ParsedGeminiChunk {
  if (!isRecord(payload)) {
    return {
      textParts: [],
      reasoningParts: [],
      toolCalls: [],
      finishReason: undefined,
      usage: undefined,
    };
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  const candidates = Array.isArray(payload["candidates"]) ? payload["candidates"] : [];
  const firstCandidate = isRecord(candidates[0]) ? candidates[0] : undefined;
  const content = firstCandidate && isRecord(firstCandidate["content"]) ? firstCandidate["content"] : undefined;
  const parts = content && Array.isArray(content["parts"]) ? content["parts"] : [];

  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (typeof part["text"] === "string" && part["text"].length > 0) {
      if (part["thought"] === true) {
        reasoningParts.push(part["text"]);
      } else {
        textParts.push(part["text"]);
      }
    }
    const fnCall = part["functionCall"];
    if (isRecord(fnCall)) {
      const id = typeof fnCall["id"] === "string" && fnCall["id"].length > 0 ? fnCall["id"] : nextCallId();
      const name = typeof fnCall["name"] === "string" ? fnCall["name"] : "";
      const args = isRecord(fnCall["args"]) ? fnCall["args"] : {};
      const thoughtSignature =
        typeof part["thoughtSignature"] === "string" && part["thoughtSignature"].length > 0
          ? part["thoughtSignature"]
          : undefined;
      toolCalls.push({
        id,
        name,
        arguments: JSON.stringify(args),
        ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
      });
    }
  }

  return {
    textParts,
    reasoningParts,
    toolCalls,
    finishReason: firstCandidate?.["finishReason"],
    usage: parseGeminiUsage(payload["usageMetadata"]),
  };
}

/** Create a Google Gemini generateContent client using header-based auth (never query-string keys). */
export function createGeminiClient(options: GeminiClientOptions): ProviderClient {
  const provider = options.providerName ?? "gemini";
  const baseURL = normalizeBaseUrl(options.baseURL ?? DEFAULT_GEMINI_BASE_URL);

  return {
    provider,

    async generate(request: GenerateRequest): Promise<GenerateResponse> {
      const modelPath = `/models/${encodeGeminiModel(request.model)}:generateContent`;
      const endpoint = joinEndpoint(baseURL, modelPath);
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildGeminiHeaders(options.auth, "application/json", options.extraHeaders),
        body: JSON.stringify(buildGeminiBody(request)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      const payload: unknown = await response.json();
      if (!isRecord(payload)) {
        throw new Error("Gemini generateContent endpoint returned an invalid JSON payload.");
      }

      let callSeq = 0;
      const parsed = parseGeminiChunk(payload, () => `call_${callSeq++}`);
      const reasoningContent = parsed.reasoningParts.join("");
      return {
        content: parsed.textParts.join(""),
        ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
        toolCalls: parsed.toolCalls,
        stopReason: mapGeminiFinishReason(parsed.finishReason, parsed.toolCalls.length > 0),
        ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
      };
    },

    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const modelPath = `/models/${encodeGeminiModel(request.model)}:streamGenerateContent?alt=sse`;
      const endpoint = joinEndpoint(baseURL, modelPath);
      const response = await providerFetch(endpoint, {
        method: "POST",
        headers: buildGeminiHeaders(options.auth, "text/event-stream", options.extraHeaders),
        body: JSON.stringify(buildGeminiBody(request)),
        signal: request.signal,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
      });

      if (response.body === null) {
        throw new Error("Gemini streamGenerateContent returned an empty response body.");
      }

      let callSeq = 0;
      let hasToolCalls = false;
      let finishReason: unknown;
      let latestUsage: UsageMetrics | undefined;

      for await (const sseEvent of parseSseStream(response.body, request.signal)) {
        const trimmed = sseEvent.data.trim();
        if (trimmed === "[DONE]" || trimmed.length === 0) {
          continue;
        }
        const chunk = safeJsonParseUnknown(trimmed);
        if (!isRecord(chunk)) {
          continue;
        }
        const parsed = parseGeminiChunk(chunk, () => `call_${callSeq++}`);
        for (const reasoning of parsed.reasoningParts) {
          yield { type: "reasoning_delta", text: reasoning };
        }
        for (const text of parsed.textParts) {
          yield { type: "text_delta", text };
        }
        for (const toolCall of parsed.toolCalls) {
          hasToolCalls = true;
          yield { type: "tool_call", toolCall };
        }
        if (parsed.finishReason !== undefined) {
          finishReason = parsed.finishReason;
        }
        if (parsed.usage !== undefined) {
          latestUsage = parsed.usage;
        }
      }

      if (latestUsage !== undefined) {
        yield { type: "usage", usage: latestUsage };
      }
      const mapped = mapGeminiFinishReason(finishReason, hasToolCalls);
      yield {
        type: "done",
        stopReason: mapped === "unknown" ? (hasToolCalls ? "tool_calls" : "stop") : mapped,
      };
    },
  };
}
