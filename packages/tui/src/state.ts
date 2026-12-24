// Pure transcript state: display items, live agent events and session replay.
// No terminal dependency, so every reducer is unit-testable.
import type { SessionEvent } from "@ringko-ai/session";

export type TranscriptRunStatus = "running" | "completed" | "cancelled" | "failed";

export interface ReplItem {
  id: number;
  kind: "user" | "assistant" | "tool" | "notice" | "thinking" | "meta";
  text: string;
  toolName?: string;
  toolCallId?: string;
  arguments?: unknown;
  running?: boolean;
  incomplete?: boolean;
  unmatched?: boolean;
  failed?: boolean;
  hasToolCalls?: boolean;
  /** Marks a live streaming block that will be reconciled when the run ends. */
  streaming?: boolean;
  /** Groups every item of one user turn (live run or restored history). */
  runStart?: number;
  runStatus?: TranscriptRunStatus;
}

let counter = 0;

export function nextId(): number {
  counter += 1;
  return counter;
}

export function userItem(text: string, runStart?: number, runStatus?: TranscriptRunStatus): ReplItem {
  return {
    id: nextId(),
    kind: "user",
    text,
    ...(runStart !== undefined ? { runStart } : {}),
    ...(runStatus !== undefined ? { runStatus } : {}),
  };
}

export function noticeItem(text: string): ReplItem {
  return { id: nextId(), kind: "notice", text };
}

function sameRun(item: ReplItem, runStart: number | undefined): boolean {
  return runStart === undefined ? item.runStart === undefined : item.runStart === runStart;
}

/** Append streamed reasoning text to the active thinking block of a run. */
export function appendReasoningDelta(items: readonly ReplItem[], text: string, runStart?: number): ReplItem[] {
  if (text.length === 0) return [...items];
  const next = [...items];
  const last = next.at(-1);
  if (last !== undefined && last.kind === "thinking" && last.streaming === true && sameRun(last, runStart)) {
    next[next.length - 1] = { ...last, text: last.text + text };
    return next;
  }
  next.push({
    id: nextId(),
    kind: "thinking",
    text,
    streaming: true,
    ...(runStart !== undefined ? { runStart } : {}),
  });
  return next;
}

/** Append streamed answer text to the active assistant block of a run. */
export function appendAssistantDelta(items: readonly ReplItem[], text: string, runStart?: number): ReplItem[] {
  if (text.length === 0) return [...items];
  const next = [...items];
  const last = next.at(-1);
  if (last !== undefined && last.kind === "assistant" && last.streaming === true && sameRun(last, runStart)) {
    next[next.length - 1] = { ...last, text: last.text + text };
    return next;
  }
  next.push({
    id: nextId(),
    kind: "assistant",
    text,
    streaming: true,
    ...(runStart !== undefined ? { runStart } : {}),
  });
  return next;
}

function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : raw;
  } catch {
    return raw;
  }
}

/** Record a tool call as running and mark the current model step as having tool calls. */
export function applyToolCall(
  items: readonly ReplItem[],
  call: { readonly id: string; readonly name: string; readonly arguments: string | unknown },
  runStart?: number,
): ReplItem[] {
  const next = [...items];
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const item = next[index]!;
    if (item.kind === "assistant" && sameRun(item, runStart)) {
      next[index] = { ...item, hasToolCalls: true };
      break;
    }
    if (item.kind === "user" && sameRun(item, runStart)) break;
  }
  next.push({
    id: nextId(),
    kind: "tool",
    text: "",
    toolName: call.name,
    toolCallId: call.id,
    arguments: parseToolArguments(call.arguments),
    running: true,
    ...(runStart !== undefined ? { runStart } : {}),
  });
  return next;
}

/** Resolve a running tool call in place; unmatched results stay visible as unmatched. */
export function applyToolResult(
  items: readonly ReplItem[],
  result: {
    readonly toolCallId: string;
    readonly name: string;
    readonly output?: string;
    readonly error?: string;
    readonly ok: boolean;
  },
  runStart?: number,
): ReplItem[] {
  const next = [...items];
  const text = result.ok ? (result.output ?? "") : (result.error ?? result.output ?? "");
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const item = next[index]!;
    if (
      item.kind === "tool" &&
      item.running === true &&
      item.toolCallId === result.toolCallId &&
      (runStart === undefined || item.runStart === undefined || item.runStart === runStart)
    ) {
      next[index] = {
        ...item,
        text,
        running: false,
        failed: !result.ok,
      };
      return next;
    }
  }
  next.push({
    id: nextId(),
    kind: "tool",
    text,
    toolName: result.name,
    toolCallId: result.toolCallId,
    running: false,
    unmatched: true,
    failed: !result.ok,
    ...(runStart !== undefined ? { runStart } : {}),
  });
  return next;
}

/** Ending a host run cannot establish success for a call without a result. */
export function finishPendingTools(items: readonly ReplItem[]): ReplItem[] {
  return items.map((item) =>
    item.running === true
      ? {
          ...item,
          running: false,
          incomplete: true,
          text: item.text.length > 0 ? item.text : "No recorded result.",
        }
      : item,
  );
}

/** Finalize one run: stop streaming flags, settle pending calls and attach the terminal status. */
export function finishRun(
  items: readonly ReplItem[],
  runStart: number,
  status: TranscriptRunStatus,
  final?: { readonly content?: string; readonly reasoning?: string },
): ReplItem[] {
  const settled = finishPendingTools(items);
  let hasThinking = false;
  let lastAssistantIndex = -1;
  let lastToolIndex = -1;
  const next = settled.map((item, index) => {
    if (item.runStart !== runStart) return item;
    if (item.kind === "assistant") lastAssistantIndex = index;
    if (item.kind === "tool") lastToolIndex = index;
    if (item.kind === "thinking") hasThinking = true;
    return item.streaming === true
      ? { ...item, streaming: false, runStatus: status }
      : { ...item, runStatus: status };
  });

  const finalContent = final?.content ?? "";
  if (finalContent.length > 0) {
    const lastAssistant = lastAssistantIndex >= 0 ? next[lastAssistantIndex] : undefined;
    const reusable =
      lastAssistant !== undefined &&
      lastAssistantIndex > lastToolIndex &&
      lastAssistant.hasToolCalls !== true;
    if (reusable) {
      next[lastAssistantIndex] = { ...lastAssistant!, text: finalContent };
    } else {
      next.push({ id: nextId(), kind: "assistant", text: finalContent, runStart, runStatus: status });
    }
  }
  const finalReasoning = final?.reasoning ?? "";
  if (finalReasoning.length > 0 && !hasThinking) {
    const userIndex = next.findIndex((item) => item.kind === "user" && item.runStart === runStart);
    const thinkingItem: ReplItem = {
      id: nextId(),
      kind: "thinking",
      text: finalReasoning,
      runStart,
      runStatus: status,
    };
    next.splice(userIndex >= 0 ? userIndex + 1 : next.length, 0, thinkingItem);
  }
  return next;
}

export interface RestoredTranscript {
  readonly items: ReplItem[];
  readonly history: string[];
}

/**
 * Rebuild the visible transcript and prompt history from persisted session events.
 * System instructions and model-change markers are never displayed.
 */
export function eventsToItems(events: readonly SessionEvent[]): RestoredTranscript {
  let items: ReplItem[] = [];
  const history: string[] = [];
  let currentRun: number | undefined;

  for (const event of events) {
    switch (event.type) {
      case "user": {
        currentRun = event.seq;
        history.push(event.content);
        items.push(userItem(event.content, currentRun, "completed"));
        break;
      }
      case "assistant": {
        if (event.reasoningContent !== undefined && event.reasoningContent.length > 0) {
          items.push({
            id: nextId(),
            kind: "thinking",
            text: event.reasoningContent,
            ...(currentRun !== undefined ? { runStart: currentRun, runStatus: "completed" } : {}),
          });
        }
        if (event.content.length > 0) {
          items.push({
            id: nextId(),
            kind: "assistant",
            text: event.content,
            ...(event.toolCalls !== undefined && event.toolCalls.length > 0 ? { hasToolCalls: true } : {}),
            ...(currentRun !== undefined ? { runStart: currentRun, runStatus: "completed" } : {}),
          });
        }
        break;
      }
      case "tool_call": {
        items = applyToolCall(
          items,
          { id: event.toolCallId, name: event.toolName, arguments: event.arguments },
          currentRun,
        );
        break;
      }
      case "tool_result": {
        items = applyToolResult(
          items,
          {
            toolCallId: event.toolCallId,
            name: event.toolName,
            output: event.content,
            ok: event.isError !== true,
          },
          currentRun,
        );
        break;
      }
      case "compaction":
        items = [noticeItem("Context compacted.")];
        currentRun = undefined;
        break;
      case "system":
      case "model_change":
        break;
    }
  }

  const settled = finishPendingTools(items).map((item) =>
    item.runStart !== undefined && item.runStatus === undefined
      ? { ...item, runStatus: "completed" as const }
      : item,
  );
  return { items: settled, history };
}

/** Tools whose raw result is not shown in the UI (search noise); summarized instead. */
const QUIET_TOOLS = new Set(["file_grep", "file_tree", "grep", "glob"]);

/**
 * The UI-text for a tool result: the raw content, or a short summary for
 * search tools. Returns undefined when the raw content should be shown.
 */
export function toolResultSummary(item: ReplItem): string | undefined {
  if (item.kind !== "tool") return undefined;
  if (item.running === true) return "Running";
  if (item.incomplete === true) return "Outcome unknown";
  try {
    const parsed: unknown = JSON.parse(item.text);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      if (typeof record.exitCode === "number" || record.exitCode === null) {
        const exit = typeof record.exitCode === "number" ? `Exit ${record.exitCode}` : "Exit unknown";
        return `${exit}${record.timedOut === true ? " (timed out)" : ""}${record.truncated === true ? " (truncated)" : ""}`;
      }
      if (item.failed === true) return truncate(item.text, 160) || "Tool failed";
      if (item.toolName !== undefined && QUIET_TOOLS.has(item.toolName)) {
        const truncated = record.truncated === true ? " (truncated)" : "";
        if (Array.isArray(record.matches)) {
          const count = record.matches.length;
          const unit = item.toolName === "file_grep" ? "match" : "file";
          return `${count} ${unit}${count === 1 ? "" : unit === "match" ? "es" : "s"}${truncated}`;
        }
        if (Array.isArray(record.files)) {
          const count = record.files.length;
          return `${count} file${count === 1 ? "" : "s"} matched${truncated}`;
        }
        if (Array.isArray(record.entries)) {
          const files = record.entries.filter((entry) => (entry as { kind?: unknown }).kind === "file").length;
          const dirs = record.entries.length - files;
          return `${dirs} ${dirs === 1 ? "directory" : "directories"} · ${files} file${files === 1 ? "" : "s"}${truncated}`;
        }
      }
      if (typeof record.jobId === "string") return `Background job ${truncate(record.jobId, 64)}`;
      if (typeof record.content === "string") {
        return `${record.content.split("\n").length} lines${record.truncated === true ? " (truncated)" : ""}`;
      }
    }
  } catch {
    // not JSON; fall through
  }
  if (item.failed === true) return truncate(item.text, 160) || "Tool failed";
  if (item.toolName === "shell_exec" || item.toolName === "shell") {
    if (item.text.trim() === "(no output)" || item.text.trim() === "") return "No output";
    return `${item.text.split("\n").length} lines of output`;
  }
  return item.text.length > 0 ? `${item.text.split("\n").length} lines of output` : "Done";
}

export function toolInputText(item: ReplItem): string | undefined {
  if (item.arguments === undefined) return undefined;
  try {
    const input = JSON.stringify(item.arguments, null, 2);
    if (input === undefined) return undefined;
    const limit = 8192;
    return input.length > limit ? `${input.slice(0, limit)}\n[Input preview truncated]` : input;
  } catch {
    return "[Input could not be displayed]";
  }
}

export function toolOutputText(item: ReplItem): string {
  if (item.toolName === "shell" || item.toolName === "shell_exec") {
    try {
      const value: unknown = JSON.parse(item.text);
      if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (typeof record.stdout === "string" || typeof record.stderr === "string") {
          const stdout = typeof record.stdout === "string" ? record.stdout : "";
          const stderr = typeof record.stderr === "string" ? record.stderr : "";
          return [stdout, stderr ? `stderr:\n${stderr}` : ""].filter(Boolean).join("\n") || "(no output)";
        }
      }
    } catch {
      // Plain-text errors remain visible.
    }
  }
  return item.text;
}

function summarizeArgumentValue(value: unknown): string | undefined {
  if (typeof value === "string") return truncate(value, 100);
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
    return truncate(value.join(" "), 100);
  }
  return undefined;
}

/** Identify the operation without dumping arbitrary JSON or tool output. */
export function toolCallSummary(item: ReplItem): string {
  if (typeof item.arguments !== "object" || item.arguments === null) return "";
  const args = item.arguments as Record<string, unknown>;
  for (const key of ["path", "file_path", "pattern", "command", "url", "description", "prompt", "goal"]) {
    const summary = summarizeArgumentValue(args[key]);
    if (summary !== undefined && summary.length > 0) return summary;
  }
  return "";
}

/** Collapse a value to a single line bounded by `max` characters. */
export function truncate(text: string, max: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, Math.max(0, max - 1))}…`;
}
