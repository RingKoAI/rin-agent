import type { ChatMessage, ToolSpec } from "../providers/types.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_RESERVE_OUTPUT_TOKENS = 4_096;
export const CHARS_PER_TOKEN_ESTIMATE = 4;

export const MESSAGE_TOKEN_OVERHEAD = 4;
const TOOL_SPEC_TOKEN_OVERHEAD = 8;

/** Estimate token count from raw text using a conservative character ratio. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
}

/** Estimate token usage for a single chat message including metadata overhead. */
export function estimateMessageTokens(message: ChatMessage): number {
  let tokens = MESSAGE_TOKEN_OVERHEAD;
  tokens += estimateTextTokens(message.content);
  if (message.reasoningContent !== undefined && message.reasoningContent.length > 0) {
    tokens += estimateTextTokens(message.reasoningContent);
  }
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    tokens += estimateTextTokens(JSON.stringify(message.toolCalls));
  }
  if (message.toolCallId !== undefined && message.toolCallId.length > 0) {
    tokens += estimateTextTokens(message.toolCallId);
  }
  if (message.toolName !== undefined && message.toolName.length > 0) {
    tokens += estimateTextTokens(message.toolName);
  }
  return tokens;
}

/** Estimate token usage for tool specifications sent with a request. */
export function estimateToolsTokens(tools: readonly ToolSpec[]): number {
  if (tools.length === 0) {
    return 0;
  }
  let tokens = 0;
  for (const tool of tools) {
    tokens += TOOL_SPEC_TOKEN_OVERHEAD;
    tokens += estimateTextTokens(tool.name);
    tokens += estimateTextTokens(tool.description);
    tokens += estimateTextTokens(JSON.stringify(tool.inputSchema));
  }
  return tokens;
}

/**
 * Group non-system history messages into atomic units so an assistant tool-call
 * message and its matching tool-result messages are always kept or pruned together.
 * Orphaned tool results and dangling assistant tool-call turns are dropped.
 */
function groupAtomicHistoryTurns(history: readonly ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = [];
  let index = 0;

  while (index < history.length) {
    const message = history[index];
    if (message === undefined) {
      index += 1;
      continue;
    }

    if (message.role === "tool") {
      // Orphaned tool message without a preceding matching assistant tool call.
      index += 1;
      continue;
    }

    if (message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0) {
      const expectedIds = new Set<string>();
      for (const toolCall of message.toolCalls) {
        if (toolCall.id.length > 0) {
          expectedIds.add(toolCall.id);
        }
      }

      const matchedToolMessages: ChatMessage[] = [];
      const matchedIds = new Set<string>();
      let cursor = index + 1;
      while (cursor < history.length) {
        const next = history[cursor];
        if (next === undefined || next.role !== "tool") {
          break;
        }
        if (next.toolCallId !== undefined && expectedIds.has(next.toolCallId)) {
          matchedToolMessages.push(next);
          matchedIds.add(next.toolCallId);
        }
        cursor += 1;
      }

      const allCallsMatched =
        expectedIds.size > 0 &&
        expectedIds.size === message.toolCalls.length &&
        matchedIds.size === expectedIds.size;

      if (allCallsMatched) {
        groups.push([message, ...matchedToolMessages]);
      }
      index = cursor;
      continue;
    }

    groups.push([message]);
    index += 1;
  }

  return groups;
}

function estimateGroupTokens(group: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of group) {
    total += estimateMessageTokens(message);
  }
  return total;
}

/**
 * Prune messages to fit within `maxInputTokens` while keeping leading system
 * messages intact, keeping the newest contiguous turns that fit, and never
 * splitting or orphaning assistant tool-call / tool-result pairs.
 */
export function pruneMessagesToBudget(
  messages: readonly ChatMessage[],
  maxInputTokens: number,
): ChatMessage[] {
  if (messages.length === 0 || maxInputTokens <= 0) {
    return [];
  }

  let leadingSystemCount = 0;
  while (leadingSystemCount < messages.length) {
    const candidate = messages[leadingSystemCount];
    if (candidate === undefined || candidate.role !== "system") {
      break;
    }
    leadingSystemCount += 1;
  }

  const leadingSystem = messages.slice(0, leadingSystemCount);
  const systemTokens = estimateGroupTokens(leadingSystem);
  const remainingBudget = maxInputTokens - systemTokens;
  if (remainingBudget <= 0) {
    return [...leadingSystem];
  }

  const history = messages.slice(leadingSystemCount);
  const atomicGroups = groupAtomicHistoryTurns(history);
  const keptGroupsReversed: ChatMessage[][] = [];
  let usedTokens = 0;

  for (let i = atomicGroups.length - 1; i >= 0; i -= 1) {
    const group = atomicGroups[i];
    if (group === undefined) {
      continue;
    }
    const groupTokens = estimateGroupTokens(group);
    if (usedTokens + groupTokens > remainingBudget) {
      break;
    }
    keptGroupsReversed.push(group);
    usedTokens += groupTokens;
  }

  const result: ChatMessage[] = [...leadingSystem];
  for (let i = keptGroupsReversed.length - 1; i >= 0; i -= 1) {
    const group = keptGroupsReversed[i];
    if (group !== undefined) {
      result.push(...group);
    }
  }
  return result;
}

export interface CompactionSelection {
  readonly shadowed: readonly ChatMessage[];
  readonly retained: readonly ChatMessage[];
}

/**
 * Choose a tool-pairing-safe cut that keeps roughly the newest keepRecent
 * non-system messages verbatim and shadows the older prefix for summarization.
 */
export function selectCompactionTail(
  messages: readonly ChatMessage[],
  keepRecent: number,
): CompactionSelection | undefined {
  const rest = messages.filter((message) => message.role !== "system");
  const keep = Math.max(1, Math.floor(keepRecent));
  if (rest.length <= keep) {
    return undefined;
  }
  const balance: number[] = Array.from({ length: rest.length + 1 }, () => 0);
  for (let index = 0; index < rest.length; index += 1) {
    const message = rest[index]!;
    let delta = 0;
    if (message.role === "assistant") delta = message.toolCalls?.length ?? 0;
    else if (message.role === "tool") delta = -1;
    balance[index + 1] = balance[index]! + delta;
  }
  let cut = rest.length - keep;
  while (cut > 0 && balance[cut] !== 0) {
    cut -= 1;
  }
  if (cut <= 0 || rest.length - cut === 0) {
    return undefined;
  }
  return { shadowed: rest.slice(0, cut), retained: rest.slice(cut) };
}

const SUMMARY_MESSAGE_CHARS = 8_000;
const SUMMARY_TOTAL_CHARS = 200_000;

/** Render shadowed messages into a bounded, plain-text transcript for summarization. */
export function summaryTranscript(messages: readonly ChatMessage[]): string {
  const parts: string[] = [];
  let used = 0;
  for (const message of messages) {
    const role = message.role === "tool" ? `Tool ${message.toolName ?? message.toolCallId ?? ""}`.trim() : message.role;
    let body = message.content;
    if (body.length > SUMMARY_MESSAGE_CHARS) {
      body = `${body.slice(0, SUMMARY_MESSAGE_CHARS)}\n[truncated]`;
    }
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      const calls = message.toolCalls
        .map((call) => `${call.name}(${call.arguments.slice(0, 500)})`)
        .join("; ");
      body = body.length > 0 ? `${body}\nTool calls: ${calls}` : `Tool calls: ${calls}`;
    }
    const entry = `${role}: ${body}`;
    if (used + entry.length > SUMMARY_TOTAL_CHARS) {
      parts.push("[Earlier transcript truncated]");
      break;
    }
    parts.push(entry);
    used += entry.length + 2;
  }
  return parts.join("\n\n");
}
