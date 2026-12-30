/** Core types and stream helpers shared across all provider adapters. */

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  readonly thoughtSignature?: string;
}

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
  readonly reasoningContent?: string;
  readonly reasoningSignature?: string;
  readonly redactedReasoning?: readonly string[];
  readonly reasoningItemId?: string;
  readonly encryptedReasoning?: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface UsageMetrics {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly reasoningTokens?: number;
}

export type StopReason =
  | "stop"
  | "tool_calls"
  | "length"
  | "content_filter"
  | "error"
  | "unknown";

export type ReasoningEffort =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | (string & {});

export type StreamEvent =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | { readonly type: "reasoning_signature"; readonly signature: string }
  | { readonly type: "redacted_reasoning"; readonly data: string }
  | {
      readonly type: "reasoning_metadata";
      readonly itemId?: string;
      readonly encryptedContent?: string;
    }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: "tool_call"; readonly toolCall: ToolCall }
  | { readonly type: "usage"; readonly usage: UsageMetrics }
  | { readonly type: "done"; readonly stopReason: StopReason };

export interface GenerateRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolSpec[];
  readonly systemPrompt?: string;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningEffort?: ReasoningEffort;
  readonly signal?: AbortSignal;
}

export interface GenerateResponse {
  readonly content: string;
  readonly reasoningContent?: string;
  readonly reasoningSignature?: string;
  readonly redactedReasoning?: readonly string[];
  readonly reasoningItemId?: string;
  readonly encryptedReasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly stopReason: StopReason;
  readonly usage?: UsageMetrics;
}

export type ProviderAuth =
  | { readonly type: "apikey"; readonly apiKey: string }
  | { readonly type: "oauth"; readonly accessToken: string; readonly accountId?: string }
  | {
      readonly type: "aws-sigv4";
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly region: string;
    };

export interface ProviderClient {
  readonly provider: string;
  generate(request: GenerateRequest): Promise<GenerateResponse>;
  stream(request: GenerateRequest): AsyncGenerator<StreamEvent>;
  listModels?(signal?: AbortSignal): Promise<string[]>;
}

/** HTTP error thrown by provider requests with a sanitized message and HTTP status. */
export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderHttpError";
    this.status = status;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function safeJsonParseObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function safeJsonParseUnknown(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function buildBearerAuthHeaders(
  auth: ProviderAuth,
  extraHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers[key] = value;
    }
  }
  if (auth.type === "aws-sigv4") {
    throw new RangeError("AWS SigV4 auth cannot be used with Bearer token headers.");
  }
  const token = auth.type === "apikey" ? auth.apiKey : auth.accessToken;
  if (token.length === 0) {
    throw new RangeError("Provider credential must not be empty.");
  }
  headers["Authorization"] = `Bearer ${token}`;
  if (auth.type === "oauth" && auth.accountId !== undefined && auth.accountId.length > 0) {
    headers["ChatGPT-Account-Id"] = auth.accountId;
  }
  return headers;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

/** Fold any provider StreamEvent sequence into a single GenerateResponse. */
export async function collectStream(events: AsyncIterable<StreamEvent>): Promise<GenerateResponse> {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const signatureParts: string[] = [];
  const redactedReasoning: string[] = [];
  let reasoningItemId: string | undefined;
  let encryptedReasoning: string | undefined;
  const deltas = new Map<number, ToolCallAccumulator>();
  const completedById = new Map<string, ToolCall>();
  const completedOrder: ToolCall[] = [];
  let usage: UsageMetrics | undefined;
  let stopReason: StopReason = "unknown";

  for await (const event of events) {
    switch (event.type) {
      case "text_delta":
        textParts.push(event.text);
        break;
      case "reasoning_delta":
        reasoningParts.push(event.text);
        break;
      case "reasoning_signature":
        signatureParts.push(event.signature);
        break;
      case "redacted_reasoning":
        if (event.data.length > 0) redactedReasoning.push(event.data);
        break;
      case "reasoning_metadata":
        if (event.itemId !== undefined && event.itemId.length > 0) {
          reasoningItemId = event.itemId;
        }
        if (event.encryptedContent !== undefined && event.encryptedContent.length > 0) {
          encryptedReasoning = event.encryptedContent;
        }
        break;
      case "tool_call_delta": {
        const existing = deltas.get(event.index) ?? { id: "", name: "", arguments: "" };
        if (event.id !== undefined && event.id.length > 0) {
          existing.id = event.id;
        }
        if (event.name !== undefined && event.name.length > 0) {
          existing.name = event.name;
        }
        existing.arguments += event.argumentsDelta;
        deltas.set(event.index, existing);
        break;
      }
      case "tool_call": {
        const tc = event.toolCall;
        if (tc.id.length > 0) {
          if (!completedById.has(tc.id)) {
            completedOrder.push(tc);
          }
          completedById.set(tc.id, tc);
        } else {
          completedOrder.push(tc);
        }
        break;
      }
      case "usage":
        usage = event.usage;
        break;
      case "done":
        stopReason = event.stopReason;
        break;
    }
  }

  const consumedIds = new Set<string>();
  const toolCalls: ToolCall[] = [];
  const sortedIndices = Array.from(deltas.keys()).sort((a, b) => a - b);
  for (const index of sortedIndices) {
    const acc = deltas.get(index);
    if (acc === undefined) continue;
    const completed = acc.id.length > 0 ? completedById.get(acc.id) : undefined;
    if (completed !== undefined) {
      consumedIds.add(completed.id);
      toolCalls.push(completed);
    } else {
      toolCalls.push({
        id: acc.id,
        name: acc.name,
        arguments: acc.arguments,
      });
    }
  }
  for (const tc of completedOrder) {
    if (tc.id.length > 0 && consumedIds.has(tc.id)) continue;
    toolCalls.push(tc.id.length > 0 ? (completedById.get(tc.id) ?? tc) : tc);
  }

  const reasoningContent = reasoningParts.join("");
  const reasoningSignature = signatureParts.join("");
  return {
    content: textParts.join(""),
    ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
    ...(reasoningSignature.length > 0 ? { reasoningSignature } : {}),
    ...(redactedReasoning.length > 0 ? { redactedReasoning } : {}),
    ...(reasoningItemId !== undefined ? { reasoningItemId } : {}),
    ...(encryptedReasoning !== undefined ? { encryptedReasoning } : {}),
    toolCalls,
    stopReason,
    ...(usage !== undefined ? { usage } : {}),
  };
}
