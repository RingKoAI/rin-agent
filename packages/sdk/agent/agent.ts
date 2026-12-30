import type {
  ChatMessage,
  GenerateRequest,
  ProviderClient,
  ReasoningEffort,
  StopReason,
  StreamEvent,
  ToolCall,
  ToolSpec,
  UsageMetrics,
} from "../providers/types.ts";
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_RESERVE_OUTPUT_TOKENS,
  MESSAGE_TOKEN_OVERHEAD,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  pruneMessagesToBudget,
  selectCompactionTail,
  summaryTranscript,
} from "./context.ts";

export const DEFAULT_MAX_TURNS = 25;
export const DOOM_LOOP_FAILURE_THRESHOLD = 3;

export interface ToolExecutionResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
  /** Terminate the agent turn after recording this result instead of asking the model again. */
  readonly stop?: boolean;
}

export type ToolExecutor = (
  call: ToolCall,
  signal?: AbortSignal,
) => Promise<ToolExecutionResult>;

export type AgentEvent =
  | { readonly type: "turn_start"; readonly turn: number }
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | { readonly type: "tool_call"; readonly toolCall: ToolCall }
  | {
      readonly type: "tool_result";
      readonly toolCallId: string;
      readonly name: string;
      readonly result: ToolExecutionResult;
    }
  | { readonly type: "usage"; readonly usage: UsageMetrics }
  | { readonly type: "compaction"; readonly summary: string }
  | { readonly type: "turn_end"; readonly turn: number; readonly stopReason: AgentStopReason }
  | { readonly type: "error"; readonly message: string };

export interface CompactionRecord {
  readonly summary: string;
  /** Non-system messages kept verbatim after the summary (tool pairs intact). */
  readonly retained: readonly ChatMessage[];
}

export interface SessionSink {
  onMessage?(message: ChatMessage): Promise<void> | void;
  onEvent?(event: AgentEvent): Promise<void> | void;
  /** Persist a context compaction summary plus the retained tail. */
  onCompaction?(record: CompactionRecord): Promise<void> | void;
}

export interface AgentOptions {
  readonly client: ProviderClient;
  readonly model: string;
  readonly systemPrompt?: string;
  readonly tools?: readonly ToolSpec[];
  readonly executeTool?: ToolExecutor;
  readonly sessionSink?: SessionSink;
  readonly maxTurns?: number;
  readonly contextWindow?: number;
  readonly reserveOutputTokens?: number;
  /** Prune history to the context budget before each request (default: true). */
  readonly contextCompaction?: boolean;
  /** Auto-compaction thresholds; disabled when contextCompaction is false. */
  readonly compaction?: {
    readonly ratio?: number;
    readonly keepRecent?: number;
    readonly margin?: number;
  };
  readonly temperature?: number;
  readonly reasoningEffort?: ReasoningEffort;
  readonly initialMessages?: readonly ChatMessage[];
}

export type AgentStopReason = StopReason | "max_turns" | "doom_loop" | "cancelled" | "tool_stop";

export interface AgentRunResult {
  readonly content: string;
  readonly reasoningContent?: string;
  readonly turns: number;
  readonly stopReason: AgentStopReason;
  readonly messages: readonly ChatMessage[];
  readonly usage: UsageMetrics;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface MutableUsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  hasCachedInputTokens: boolean;
  reasoningTokens: number;
  hasReasoningTokens: boolean;
}

function createUsageAccumulator(): MutableUsageAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    hasCachedInputTokens: false,
    reasoningTokens: 0,
    hasReasoningTokens: false,
  };
}

function addUsage(target: MutableUsageAccumulator, usage: UsageMetrics): void {
  target.inputTokens += usage.inputTokens;
  target.outputTokens += usage.outputTokens;
  if (usage.cachedInputTokens !== undefined) {
    target.cachedInputTokens += usage.cachedInputTokens;
    target.hasCachedInputTokens = true;
  }
  if (usage.reasoningTokens !== undefined) {
    target.reasoningTokens += usage.reasoningTokens;
    target.hasReasoningTokens = true;
  }
}

function snapshotUsage(acc: MutableUsageAccumulator): UsageMetrics {
  return {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    ...(acc.hasCachedInputTokens ? { cachedInputTokens: acc.cachedInputTokens } : {}),
    ...(acc.hasReasoningTokens ? { reasoningTokens: acc.reasoningTokens } : {}),
  };
}

function finalizeToolCalls(
  deltas: Map<number, ToolCallAccumulator>,
  completedById: Map<string, ToolCall>,
  completedOrder: ToolCall[],
  turn: number,
): ToolCall[] {
  const consumedIds = new Set<string>();
  const toolCalls: ToolCall[] = [];
  const sortedIndices = Array.from(deltas.keys()).sort((a, b) => a - b);

  for (const index of sortedIndices) {
    const acc = deltas.get(index);
    if (acc === undefined) {
      continue;
    }
    const completed = acc.id.length > 0 ? completedById.get(acc.id) : undefined;
    if (completed !== undefined) {
      consumedIds.add(completed.id);
      toolCalls.push(completed);
    } else {
      toolCalls.push({
        id: acc.id.length > 0 ? acc.id : `call_${turn}_${index}`,
        name: acc.name,
        arguments: acc.arguments,
      });
    }
  }

  for (const tc of completedOrder) {
    if (tc.id.length > 0 && consumedIds.has(tc.id)) {
      continue;
    }
    const resolved = tc.id.length > 0 ? (completedById.get(tc.id) ?? tc) : tc;
    toolCalls.push(
      resolved.id.length > 0
        ? resolved
        : {
            id: `call_${turn}_${toolCalls.length}`,
            name: resolved.name,
            arguments: resolved.arguments,
          },
    );
  }

  return toolCalls;
}

function formatToolMessageContent(result: ToolExecutionResult): string {
  if (result.ok) {
    return result.output;
  }
  if (result.error !== undefined && result.error.length > 0) {
    return result.output.length > 0
      ? `${result.output}\nError: ${result.error}`
      : `Error: ${result.error}`;
  }
  return result.output;
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) {
    return err.message;
  }
  return String(err);
}

function buildResult(
  content: string,
  reasoningContent: string,
  turns: number,
  stopReason: AgentStopReason,
  history: readonly ChatMessage[],
  usage: MutableUsageAccumulator,
): AgentRunResult {
  return {
    content,
    ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
    turns,
    stopReason,
    messages: [...history],
    usage: snapshotUsage(usage),
  };
}

/** Bounded ReAct agent loop over a ProviderClient with context pruning and doom-loop detection. */
export class Agent {
  private readonly client: ProviderClient;
  private readonly model: string;
  private readonly systemPrompt: string | undefined;
  private readonly tools: readonly ToolSpec[];
  private readonly executeTool: ToolExecutor | undefined;
  private readonly sessionSink: SessionSink | undefined;
  private readonly maxTurns: number;
  private readonly contextWindow: number;
  private readonly reserveOutputTokens: number;
  private readonly contextCompaction: boolean;
  private readonly compactionRatio: number;
  private readonly compactionKeepRecent: number;
  private readonly compactionMargin: number;
  private readonly temperature: number | undefined;
  private readonly reasoningEffort: ReasoningEffort | undefined;
  private history: ChatMessage[];

  constructor(options: AgentOptions) {
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    const contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const reserveOutputTokens = options.reserveOutputTokens ?? DEFAULT_RESERVE_OUTPUT_TOKENS;

    if (!Number.isInteger(maxTurns) || maxTurns < 1) {
      throw new RangeError(`maxTurns must be a positive integer, got ${maxTurns}.`);
    }
    if (!Number.isInteger(contextWindow) || contextWindow < 1) {
      throw new RangeError(`contextWindow must be a positive integer, got ${contextWindow}.`);
    }
    if (!Number.isInteger(reserveOutputTokens) || reserveOutputTokens < 0) {
      throw new RangeError(
        `reserveOutputTokens must be a non-negative integer, got ${reserveOutputTokens}.`,
      );
    }

    this.client = options.client;
    this.model = options.model;
    this.systemPrompt = options.systemPrompt;
    this.tools = options.tools ?? [];
    this.executeTool = options.executeTool;
    this.sessionSink = options.sessionSink;
    this.maxTurns = maxTurns;
    this.contextWindow = contextWindow;
    this.reserveOutputTokens = reserveOutputTokens;
    this.contextCompaction = options.contextCompaction ?? true;
    this.compactionRatio = options.compaction?.ratio ?? 0.8;
    this.compactionKeepRecent = options.compaction?.keepRecent ?? 6;
    this.compactionMargin = options.compaction?.margin ?? 2000;
    this.temperature = options.temperature;
    this.reasoningEffort = options.reasoningEffort;
    this.history = options.initialMessages ? [...options.initialMessages] : [];
  }

  messages(): readonly ChatMessage[] {
    return [...this.history];
  }

  private async recordMessage(message: ChatMessage): Promise<void> {
    this.history.push(message);
    if (this.sessionSink?.onMessage !== undefined) {
      await this.sessionSink.onMessage(message);
    }
  }

  private async notifyEvent(event: AgentEvent): Promise<AgentEvent> {
    if (this.sessionSink?.onEvent !== undefined) {
      await this.sessionSink.onEvent(event);
    }
    return event;
  }

  private computeMaxInputTokens(): number {
    const systemTokens =
      this.systemPrompt !== undefined && this.systemPrompt.length > 0
        ? estimateTextTokens(this.systemPrompt) + MESSAGE_TOKEN_OVERHEAD
        : 0;
    const toolsTokens = this.tools.length > 0 ? estimateToolsTokens(this.tools) : 0;
    return Math.max(1, this.contextWindow - this.reserveOutputTokens - systemTokens - toolsTokens);
  }

  private estimateRequestTokens(): number {
    let tokens = this.history.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    if (this.systemPrompt !== undefined && this.systemPrompt.length > 0) {
      tokens += estimateTextTokens(this.systemPrompt) + MESSAGE_TOKEN_OVERHEAD;
    }
    tokens += estimateToolsTokens(this.tools);
    return tokens;
  }

  /**
   * Summarize older history when it approaches the context budget. Returns a
   * compaction event when history was replaced; summarizer failures degrade to
   * the regular request-time pruning instead of aborting the run.
   */
  private async compactHistoryIfNeeded(
    signal?: AbortSignal,
  ): Promise<AgentEvent | undefined> {
    if (!this.contextCompaction) return undefined;
    const budget = Math.max(1024, this.computeMaxInputTokens() - this.compactionMargin);
    if (this.estimateRequestTokens() < budget * this.compactionRatio) {
      return undefined;
    }
    const selection = selectCompactionTail(this.history, this.compactionKeepRecent);
    if (selection === undefined) return undefined;
    const transcript = summaryTranscript(selection.shadowed);
    if (transcript.length === 0) return undefined;
    const response = await this.client.generate({
      model: this.model,
      systemPrompt:
        "You compact an agent conversation. Preserve decisions, file paths, code facts, tool outcomes, and open tasks. Be concise and factual; no preamble.",
      messages: [
        {
          role: "user",
          content: `Summarize the conversation so far for continuity.\n\n${transcript}`,
        },
      ],
      tools: [],
      ...(signal !== undefined ? { signal } : {}),
    });
    signal?.throwIfAborted();
    const summary = response.content.trim();
    if (summary.length === 0) return undefined;
    const systems = this.history.filter((message) => message.role === "system");
    const compacted: ChatMessage[] = [
      ...systems,
      { role: "user", content: `[Compacted context]\n${summary}` },
      ...selection.retained,
    ];
    await this.sessionSink?.onCompaction?.({
      summary,
      retained: selection.retained.map((message) => ({ ...message })),
    });
    this.history = compacted;
    return { type: "compaction", summary };
  }

  async *stream(
    prompt: string,
    options?: { readonly signal?: AbortSignal },
  ): AsyncGenerator<AgentEvent, AgentRunResult> {
    const signal = options?.signal;
    const usageTotal = createUsageAccumulator();
    let lastContent = "";
    let lastReasoning = "";
    let turnsCompleted = 0;

    if (signal?.aborted) {
      return buildResult(lastContent, lastReasoning, turnsCompleted, "cancelled", this.history, usageTotal);
    }

    await this.recordMessage({ role: "user", content: prompt });

    let lastFailedCallKey: string | undefined;
    let consecutiveFailures = 0;

    for (let turn = 1; turn <= this.maxTurns; turn += 1) {
      if (signal?.aborted) {
        return buildResult(lastContent, lastReasoning, turnsCompleted, "cancelled", this.history, usageTotal);
      }

      yield await this.notifyEvent({ type: "turn_start", turn });

      let compactionEvent: AgentEvent | undefined;
      try {
        compactionEvent = await this.compactHistoryIfNeeded(signal);
      } catch {
        if (signal?.aborted) {
          return buildResult(lastContent, lastReasoning, turnsCompleted, "cancelled", this.history, usageTotal);
        }
        compactionEvent = undefined;
      }
      if (compactionEvent !== undefined) {
        yield await this.notifyEvent(compactionEvent);
      }

      const prunedMessages = this.contextCompaction
        ? pruneMessagesToBudget(this.history, this.computeMaxInputTokens())
        : [...this.history];
      const request: GenerateRequest = {
        model: this.model,
        messages: prunedMessages,
        ...(this.tools.length > 0 ? { tools: this.tools } : {}),
        ...(this.systemPrompt !== undefined ? { systemPrompt: this.systemPrompt } : {}),
        ...(this.temperature !== undefined ? { temperature: this.temperature } : {}),
        ...(this.reasoningEffort !== undefined ? { reasoningEffort: this.reasoningEffort } : {}),
        ...(signal !== undefined ? { signal } : {}),
      };

      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const signatureParts: string[] = [];
      const redactedReasoning: string[] = [];
      let reasoningItemId: string | undefined;
      let encryptedReasoning: string | undefined;
      const deltas = new Map<number, ToolCallAccumulator>();
      const completedById = new Map<string, ToolCall>();
      const completedOrder: ToolCall[] = [];
      let stopReason: StopReason = "unknown";
      let stopAfterTools = false;

      try {
        const providerStream: AsyncGenerator<StreamEvent> = this.client.stream(request);
        for await (const event of providerStream) {
          if (signal?.aborted) {
            return buildResult(
              lastContent,
              lastReasoning,
              turnsCompleted,
              "cancelled",
              this.history,
              usageTotal,
            );
          }

          switch (event.type) {
            case "text_delta":
              textParts.push(event.text);
              yield await this.notifyEvent({ type: "text_delta", text: event.text });
              break;
            case "reasoning_delta":
              reasoningParts.push(event.text);
              yield await this.notifyEvent({ type: "reasoning_delta", text: event.text });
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
              addUsage(usageTotal, event.usage);
              yield await this.notifyEvent({ type: "usage", usage: event.usage });
              break;
            case "done":
              stopReason = event.stopReason;
              break;
          }
        }
      } catch (err) {
        if (signal?.aborted) {
          return buildResult(lastContent, lastReasoning, turnsCompleted, "cancelled", this.history, usageTotal);
        }
        const message = errorMessageOf(err);
        yield await this.notifyEvent({ type: "error", message });
        yield await this.notifyEvent({ type: "turn_end", turn, stopReason: "error" });
        return buildResult(lastContent, lastReasoning, turn, "error", this.history, usageTotal);
      }

      turnsCompleted = turn;
      lastContent = textParts.join("");
      lastReasoning = reasoningParts.join("");
      const reasoningSignature = signatureParts.join("");
      const reasoningFields = {
        ...(lastReasoning.length > 0 ? { reasoningContent: lastReasoning } : {}),
        ...(reasoningSignature.length > 0 ? { reasoningSignature } : {}),
        ...(redactedReasoning.length > 0 ? { redactedReasoning } : {}),
        ...(reasoningItemId !== undefined ? { reasoningItemId } : {}),
        ...(encryptedReasoning !== undefined ? { encryptedReasoning } : {}),
      };
      const toolCalls = finalizeToolCalls(deltas, completedById, completedOrder, turn);

      if (toolCalls.length === 0) {
        await this.recordMessage({
          role: "assistant",
          content: lastContent,
          ...reasoningFields,
        });
        yield await this.notifyEvent({ type: "turn_end", turn, stopReason });
        return buildResult(lastContent, lastReasoning, turnsCompleted, stopReason, this.history, usageTotal);
      }

      await this.recordMessage({
        role: "assistant",
        content: lastContent,
        ...reasoningFields,
        toolCalls,
      });

      if (this.executeTool === undefined) {
        const message = "Tool call received but no tool executor is configured.";
        yield await this.notifyEvent({ type: "error", message });
        yield await this.notifyEvent({ type: "turn_end", turn, stopReason: "error" });
        return buildResult(lastContent, lastReasoning, turnsCompleted, "error", this.history, usageTotal);
      }

      for (const toolCall of toolCalls) {
        if (signal?.aborted) {
          return buildResult(
            lastContent,
            lastReasoning,
            turnsCompleted,
            "cancelled",
            this.history,
            usageTotal,
          );
        }

        yield await this.notifyEvent({ type: "tool_call", toolCall });

        let result: ToolExecutionResult;
        try {
          result = await this.executeTool(toolCall, signal);
        } catch (err) {
          if (signal?.aborted) {
            return buildResult(
              lastContent,
              lastReasoning,
              turnsCompleted,
              "cancelled",
              this.history,
              usageTotal,
            );
          }
          result = {
            ok: false,
            output: "",
            error: errorMessageOf(err),
          };
        }

        yield await this.notifyEvent({
          type: "tool_result",
          toolCallId: toolCall.id,
          name: toolCall.name,
          result,
        });

        if (result.stop === true) {
          stopAfterTools = true;
        }

        await this.recordMessage({
          role: "tool",
          content: formatToolMessageContent(result),
          toolCallId: toolCall.id,
          toolName: toolCall.name,
        });

        const callKey = `${toolCall.name}\0${toolCall.arguments}`;
        if (!result.ok) {
          if (callKey === lastFailedCallKey) {
            consecutiveFailures += 1;
          } else {
            lastFailedCallKey = callKey;
            consecutiveFailures = 1;
          }
          if (consecutiveFailures >= DOOM_LOOP_FAILURE_THRESHOLD) {
            const message = `Doom loop detected: tool "${toolCall.name}" failed ${consecutiveFailures} consecutive times with identical arguments.`;
            yield await this.notifyEvent({ type: "error", message });
            yield await this.notifyEvent({ type: "turn_end", turn, stopReason: "error" });
            return buildResult(
              lastContent,
              lastReasoning,
              turnsCompleted,
              "doom_loop",
              this.history,
              usageTotal,
            );
          }
        } else {
          lastFailedCallKey = undefined;
          consecutiveFailures = 0;
        }
      }

      if (stopAfterTools) {
        yield await this.notifyEvent({ type: "turn_end", turn, stopReason: "tool_stop" });
        return buildResult(lastContent, lastReasoning, turnsCompleted, "tool_stop", this.history, usageTotal);
      }

      yield await this.notifyEvent({ type: "turn_end", turn, stopReason });
    }

    return buildResult(lastContent, lastReasoning, turnsCompleted, "max_turns", this.history, usageTotal);
  }

  async run(
    prompt: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgentRunResult> {
    const generator = this.stream(prompt, options);
    while (true) {
      const next = await generator.next();
      if (next.done) {
        return next.value;
      }
    }
  }
}
