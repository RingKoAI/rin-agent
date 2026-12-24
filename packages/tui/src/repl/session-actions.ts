/**
 * TUI-side session lifecycle helpers built on the existing SessionStore API.
 */
import type { SessionEvent, SessionEventInput, SessionStore } from "@ringko-ai/session";
import { eventsToItems, type RestoredTranscript } from "../state.ts";
import { HISTORY_LIMIT } from "../utils/editor.ts";

export interface RestoredSession extends RestoredTranscript {
  readonly title?: string;
}

/** Load persisted events into display items and prompt history. */
export function loadSessionTranscript(store: SessionStore, sessionId: string): RestoredSession {
  const meta = store.getMeta(sessionId);
  if (meta === undefined) {
    throw new Error(`Session "${sessionId}" not found.`);
  }
  const restored = eventsToItems(store.readEvents(sessionId));
  return {
    items: restored.items,
    history: restored.history.slice(-HISTORY_LIMIT),
    ...(meta.title !== null ? { title: meta.title } : {}),
  };
}

function toEventInput(event: SessionEvent): SessionEventInput {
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

/** Copy a session into a new branch. Cleans up the partial copy if any append fails. */
export function forkSessionCopy(store: SessionStore, sourceId: string): string {
  const meta = store.getMeta(sourceId);
  if (meta === undefined) {
    throw new Error(`Session "${sourceId}" not found.`);
  }
  const events = store.readEvents(sourceId);
  const created = store.create({
    ...(meta.title !== null ? { title: meta.title } : {}),
    ...(meta.model !== null ? { model: meta.model } : {}),
    ...(meta.mode !== null ? { mode: meta.mode } : {}),
    ...(meta.workflow !== null ? { workflow: meta.workflow } : {}),
  });
  try {
    for (const event of events) {
      store.append(created.id, toEventInput(event));
    }
  } catch (error) {
    store.delete(created.id);
    throw error;
  }
  return created.id;
}
