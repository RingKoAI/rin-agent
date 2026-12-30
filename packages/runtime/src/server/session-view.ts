/**
 * Project Rin Agent session events into the transcript, snapshot, trajectory and
 * tool-log shapes consumed by the RKH-derived WebUI.
 */
import type {
  SessionEvent,
  SessionEventInput,
  SessionMeta,
  SessionStore,
} from "@ringko-ai/session";
import {
  clipTrajectoryDetails,
  parseToolArguments,
  previewText,
  type RkhApproval,
  type RkhPartialResponse,
  type RkhPendingSteer,
  type RkhServerMessage,
  type RkhSessionEvent,
  type RkhSessionMeta,
  type RkhSessionSnapshot,
  type RkhSessionUsage,
  type RkhTodoItem,
  type RkhToolLogEntry,
  type RkhTrajectoryPage,
  type RkhTrajectoryRecord,
} from "./protocol.ts";

export interface SessionProjection {
  messages: RkhServerMessage[];
  events: RkhSessionEvent[];
  model: string | null;
  toolLog: RkhToolLogEntry[];
  trajectory: RkhTrajectoryRecord[];
}

interface MessageNode {
  seq: number;
  message: RkhServerMessage;
}

const SYNTHETIC_SEQ_BASE = 1_000_000_000;

function mapToolCalls(
  calls: readonly { id: string; name: string; arguments: string }[] | undefined,
): Array<{ id: string; name: string; arguments: unknown }> | undefined {
  if (calls === undefined || calls.length === 0) return undefined;
  return calls.map((call) => ({
    id: call.id,
    name: call.name,
    arguments: parseToolArguments(call.arguments),
  }));
}

function pushEventDataToolCalls(
  visible: RkhSessionEvent[],
  seq: number,
  calls: Array<{ id: string; name: string; arguments: unknown }>,
): void {
  const event = visible.find((entry) => entry.seq === seq && entry.type === "assistant/message");
  if (event !== undefined) {
    event.data = { content: "", toolCalls: calls };
  }
}

export function projectSessionEvents(events: readonly SessionEvent[]): SessionProjection {
  const nodes: MessageNode[] = [];
  const visible: RkhSessionEvent[] = [];
  let nextSynthetic = SYNTHETIC_SEQ_BASE;
  let runCounter = 0;
  let openRunId: string | undefined;
  let lastModel: string | null = null;

  const closeRun = (time: number): void => {
    if (openRunId === undefined) return;
    visible.push({
      type: "run/completed",
      seq: nextSynthetic++,
      time,
      data: { runId: openRunId },
    });
    openRunId = undefined;
  };
  const startRun = (time: number): void => {
    closeRun(time);
    runCounter += 1;
    openRunId = `run-${runCounter}`;
    visible.push({
      type: "run/started",
      seq: nextSynthetic++,
      time,
      data: { runId: openRunId },
    });
  };

  for (const event of events) {
    switch (event.type) {
      case "user": {
        startRun(event.timestamp);
        nodes.push({
          seq: event.seq,
          message: { role: "user", content: event.content, sourceSeq: event.seq },
        });
        visible.push({
          type: "user/message",
          seq: event.seq,
          time: event.timestamp,
          data: { id: `u-${event.seq}`, content: event.content },
        });
        break;
      }
      case "assistant": {
        const toolCalls = mapToolCalls(event.toolCalls);
        nodes.push({
          seq: event.seq,
          message: {
            role: "assistant",
            content: event.content,
            sourceSeq: event.seq,
            ...(event.reasoningContent !== undefined && event.reasoningContent.length > 0
              ? { reasoning: event.reasoningContent }
              : {}),
            ...(toolCalls !== undefined ? { toolCalls } : {}),
          },
        });
        visible.push({
          type: "assistant/message",
          seq: event.seq,
          time: event.timestamp,
          data: {
            content: event.content,
            ...(event.reasoningContent !== undefined ? { reasoning: event.reasoningContent } : {}),
            ...(toolCalls !== undefined ? { toolCalls } : {}),
          },
        });
        break;
      }
      case "tool_call": {
        const call = {
          id: event.toolCallId,
          name: event.toolName,
          arguments: parseToolArguments(event.arguments),
        };
        const last = nodes[nodes.length - 1];
        const existing = last?.message.toolCalls?.some((entry) => entry.id === call.id) === true;
        if (last !== undefined && last.message.role === "assistant" && last.message.content.length === 0) {
          if (!existing && last.message.toolCalls !== undefined) {
            const merged = [...last.message.toolCalls, call];
            last.message = { ...last.message, toolCalls: merged };
            pushEventDataToolCalls(visible, last.seq, merged);
          }
        } else if (!existing) {
          nodes.push({
            seq: event.seq,
            message: {
              role: "assistant",
              content: "",
              sourceSeq: event.seq,
              toolCalls: [call],
            },
          });
          visible.push({
            type: "assistant/message",
            seq: event.seq,
            time: event.timestamp,
            data: { content: "", toolCalls: [call] },
          });
        }
        break;
      }
      case "tool_result": {
        nodes.push({
          seq: event.seq,
          message: {
            role: "tool",
            content: event.content,
            sourceSeq: event.seq,
            name: event.toolName,
            toolCallId: event.toolCallId,
            ...(event.isError === true ? { failed: true } : {}),
          },
        });
        visible.push({
          type: "tool/result",
          seq: event.seq,
          time: event.timestamp,
          data: {
            content: event.content,
            toolCallId: event.toolCallId,
            name: event.toolName,
            failed: event.isError === true,
          },
        });
        break;
      }
      case "system": {
        nodes.push({
          seq: event.seq,
          message: { role: "system", content: event.content, sourceSeq: event.seq },
        });
        visible.push({
          type: "session/notification",
          seq: event.seq,
          time: event.timestamp,
          data: { content: event.content },
        });
        break;
      }
      case "model_change": {
        lastModel = event.model;
        visible.push({
          type: "model/change",
          seq: event.seq,
          time: event.timestamp,
          data: { model: event.model },
        });
        break;
      }
      case "compaction": {
        closeRun(event.timestamp);
        nodes.length = 0;
        visible.length = 0;
        openRunId = undefined;
        nodes.push({
          seq: event.seq,
          message: {
            role: "system",
            content: `[Compacted context]\n${event.summary}`,
            sourceSeq: event.seq,
          },
        });
        visible.push({
          type: "compaction",
          seq: event.seq,
          time: event.timestamp,
          data: { summary: event.summary },
        });
        break;
      }
    }
  }

  return {
    messages: nodes.map((node) => node.message),
    events: visible,
    model: lastModel,
    toolLog: buildToolLog(events),
    trajectory: buildTrajectory(events),
  };
}

export function finalizeProjection(
  projection: SessionProjection,
  busy: boolean,
  time = Date.now(),
): { messages: RkhServerMessage[]; events: RkhSessionEvent[] } {
  // Close the final open run unless the session is still running. Synthetic
  // sequences are always larger than persisted event sequences.
  const events = [...projection.events];
  let maxSynthetic = SYNTHETIC_SEQ_BASE - 1;
  let openRun: string | undefined;
  for (const event of events) {
    if (event.type === "run/started") {
      const runId = (event.data as { runId?: string } | undefined)?.runId;
      openRun = runId;
    } else if (event.type === "run/completed" || event.type === "run/failed" || event.type === "run/cancelled") {
      openRun = undefined;
    }
    if (event.seq >= SYNTHETIC_SEQ_BASE) maxSynthetic = Math.max(maxSynthetic, event.seq);
  }
  if (!busy && openRun !== undefined) {
    events.push({
      type: "run/completed",
      seq: maxSynthetic + 1,
      time,
      data: { runId: openRun },
    });
  }
  return { messages: projection.messages, events };
}

export function buildToolLog(events: readonly SessionEvent[]): RkhToolLogEntry[] {
  const entries: RkhToolLogEntry[] = [];
  const pendingByCall = new Map<string, RkhToolLogEntry>();
  for (const event of events) {
    if (event.type === "tool_call") {
      const key = event.toolCallId.length > 0 ? event.toolCallId : `call-${event.seq}`;
      const entry: RkhToolLogEntry = {
        id: `${key}:${event.seq}`,
        callId: key,
        name: event.toolName,
        arguments: parseToolArguments(event.arguments),
        turn: null,
        requestedAt: event.timestamp,
        startedAt: event.timestamp,
        completedAt: null,
        status: "pending",
        result: null,
      };
      entries.push(entry);
      pendingByCall.set(key, entry);
    } else if (event.type === "tool_result") {
      const key = event.toolCallId.length > 0 ? event.toolCallId : `result-${event.seq}`;
      const existing = pendingByCall.get(key);
      if (existing !== undefined) {
        existing.completedAt = event.timestamp;
        existing.result = event.content;
        existing.status = event.isError === true ? "error" : "success";
      } else {
        entries.push({
          id: `${key}:result:${event.seq}`,
          callId: key,
          name: event.toolName,
          arguments: {},
          turn: null,
          requestedAt: event.timestamp,
          startedAt: null,
          completedAt: event.timestamp,
          status: event.isError === true ? "error" : "success",
          result: event.content,
        });
      }
    }
  }
  return entries;
}

export function buildTrajectory(events: readonly SessionEvent[]): RkhTrajectoryRecord[] {
  return events.map((event): RkhTrajectoryRecord => {
    const base = {
      seq: event.seq,
      time: event.timestamp,
      turn: null,
      agent: "main" as const,
      durationMs: null,
    };
    switch (event.type) {
      case "user": {
        const clipped = clipTrajectoryDetails(event.content);
        return {
          ...base,
          type: "user/message",
          kind: "user",
          label: "User message",
          preview: previewText(event.content),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
      case "assistant": {
        const details = [
          event.content,
          ...(event.reasoningContent !== undefined && event.reasoningContent.length > 0
            ? [`--- reasoning ---\n${event.reasoningContent}`]
            : []),
        ].join("\n");
        const clipped = clipTrajectoryDetails(details);
        return {
          ...base,
          type: "assistant/message",
          kind: "assistant",
          label: "Assistant response",
          preview: previewText(event.content),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
      case "tool_call": {
        const details = `${event.toolName}\n${event.arguments}`;
        const clipped = clipTrajectoryDetails(details);
        return {
          ...base,
          type: "tool/call",
          kind: "tool",
          label: `Tool call: ${event.toolName}`,
          preview: previewText(event.arguments),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
      case "tool_result": {
        const clipped = clipTrajectoryDetails(event.content);
        return {
          ...base,
          type: "tool/result",
          kind: "tool",
          label: `Tool result: ${event.toolName}`,
          preview: previewText(event.content),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: event.isError === true,
        };
      }
      case "system": {
        const clipped = clipTrajectoryDetails(event.content);
        return {
          ...base,
          type: "session/notification",
          kind: "session",
          label: "Session notice",
          preview: previewText(event.content),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
      case "model_change": {
        const details = event.model;
        const clipped = clipTrajectoryDetails(details);
        return {
          ...base,
          type: "model/change",
          kind: "model",
          label: "Model changed",
          preview: event.model,
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
      case "compaction": {
        const clipped = clipTrajectoryDetails(event.summary);
        return {
          ...base,
          type: "compaction",
          kind: "compaction",
          label: "Context compacted",
          preview: previewText(event.summary),
          details: clipped.details,
          truncated: clipped.truncated,
          failed: false,
        };
      }
    }
  });
}

export function sliceTrajectory(
  records: readonly RkhTrajectoryRecord[],
  options: { before?: number; after?: number; limit?: number },
): RkhTrajectoryPage {
  const limit = Math.min(1000, Math.max(1, options.limit ?? 200));
  const sorted = [...records].sort((a, b) => a.seq - b.seq);
  if (options.after !== undefined) {
    const filtered = sorted.filter((record) => record.seq > options.after!);
    const page = filtered.slice(0, limit);
    return {
      records: page,
      hasOlder: false,
      hasNewer: filtered.length > page.length,
      lastSeq: page.at(-1)?.seq ?? options.after,
    };
  }
  if (options.before !== undefined) {
    const filtered = sorted.filter((record) => record.seq < options.before!);
    const start = Math.max(0, filtered.length - limit);
    const page = filtered.slice(start);
    return {
      records: page,
      hasOlder: start > 0,
      hasNewer: false,
      lastSeq: page.at(-1)?.seq ?? options.before,
    };
  }
  const start = Math.max(0, sorted.length - limit);
  const page = sorted.slice(start);
  return {
    records: page,
    hasOlder: start > 0,
    hasNewer: false,
    lastSeq: page.at(-1)?.seq ?? -1,
  };
}

export function toRkhSessionMeta(meta: SessionMeta, busy: boolean): RkhSessionMeta {
  return {
    id: meta.id,
    createdAt: meta.createdAt,
    cwd: meta.workspace,
    title: meta.title,
    summary: null,
    archived: meta.archived,
    ...(busy ? { busy: true } : {}),
  };
}

export interface SnapshotExtras {
  instance: string;
  revision: number;
  busy: boolean;
  approvals: RkhApproval[];
  steering: RkhPendingSteer[];
  partial: RkhPartialResponse | null;
  error: string | null;
  usage: RkhSessionUsage | null;
  todos: RkhTodoItem[];
  questions?: RkhSessionSnapshot["questions"];
  model?: string | null;
}

export function buildSessionSnapshot(
  meta: SessionMeta,
  events: readonly SessionEvent[],
  extras: SnapshotExtras,
): RkhSessionSnapshot {
  const projection = projectSessionEvents(events);
  const finalized = finalizeProjection(projection, extras.busy);
  return {
    id: meta.id,
    instance: extras.instance,
    revision: extras.revision,
    title: meta.title,
    summary: null,
    archived: meta.archived,
    model: extras.model ?? meta.model ?? projection.model ?? null,
    messages: finalized.messages,
    events: finalized.events,
    busy: extras.busy,
    approvals: extras.approvals,
    questions: extras.questions ?? [],
    tasks: [],
    todos: extras.todos,
    jobs: [],
    steering: extras.steering,
    partial: extras.partial,
    loop: null,
    error: extras.error,
    usage: extras.usage,
  };
}

export function toEventInput(event: SessionEvent): SessionEventInput {
  switch (event.type) {
    case "user":
      return { type: "user", content: event.content };
    case "assistant":
      return {
        type: "assistant",
        content: event.content,
        ...(event.reasoningContent !== undefined ? { reasoningContent: event.reasoningContent } : {}),
        ...(event.toolCalls !== undefined ? { toolCalls: event.toolCalls } : {}),
      };
    case "tool_call":
      return {
        type: "tool_call",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        arguments: event.arguments,
      };
    case "tool_result":
      return {
        type: "tool_result",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        content: event.content,
        ...(event.isError !== undefined ? { isError: event.isError } : {}),
      };
    case "system":
      return { type: "system", content: event.content };
    case "model_change":
      return { type: "model_change", model: event.model };
    case "compaction":
      return {
        type: "compaction",
        summary: event.summary,
        compactedUpToSeq: event.compactedUpToSeq,
      };
  }
}

function copyEventsWithRemappedCompaction(
  store: SessionStore,
  targetId: string,
  events: readonly SessionEvent[],
): void {
  const seqMap = new Map<number, number>();
  for (const event of events) {
    const input = toEventInput(event);
    if (input.type === "compaction") {
      const mapped = seqMap.get(input.compactedUpToSeq);
      const created = store.append(targetId, {
        ...input,
        compactedUpToSeq: mapped ?? 0,
      });
      seqMap.set(event.seq, created.seq);
    } else {
      const created = store.append(targetId, input);
      seqMap.set(event.seq, created.seq);
    }
  }
}

/** Copy a full session or an edited prefix into a new branched session. */
export function forkSessionWithIndex(
  store: SessionStore,
  sourceId: string,
  options: { index?: number; before?: boolean } = {},
): string {
  const meta = store.getMeta(sourceId);
  if (meta === undefined) {
    throw new Error(`Session "${sourceId}" not found.`);
  }
  const events = store.readEvents(sourceId);
  let kept = events;
  if (options.index !== undefined) {
    const projection = projectSessionEvents(events);
    const visibleMessages = projection.messages.filter((message) => message.role !== "system");
    const target = visibleMessages[options.index];
    if (target === undefined) {
      throw new Error("Nothing to branch.");
    }
    if (target.sourceSeq === undefined) {
      throw new Error("Nothing to branch.");
    }
    if (options.before === true && target.role !== "user") {
      throw new Error("Edit target must be a user message.");
    }
    kept = events.filter((event) =>
      options.before === true ? event.seq < target.sourceSeq! : event.seq <= target.sourceSeq!,
    );
  }
  if (kept.length === 0 && options.index !== undefined) {
    throw new Error("Nothing to branch.");
  }
  const created = store.create({
    ...(meta.title !== null ? { title: meta.title } : {}),
    ...(meta.model !== null ? { model: meta.model } : {}),
    ...(meta.mode !== null ? { mode: meta.mode } : {}),
    ...(meta.workflow !== null ? { workflow: meta.workflow } : {}),
  });
  try {
    copyEventsWithRemappedCompaction(store, created.id, kept);
  } catch (error) {
    store.delete(created.id);
    throw error;
  }
  return created.id;
}
