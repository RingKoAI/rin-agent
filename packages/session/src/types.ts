export type SessionRole = "system" | "user" | "assistant" | "tool";

export interface SessionToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface SessionMessage {
  readonly role: SessionRole;
  readonly content: string;
  readonly reasoningContent?: string;
  readonly toolCalls?: readonly SessionToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
}

export interface SessionMeta {
  readonly id: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly workspace: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly mode: string | null;
  readonly workflow: string | null;
  readonly archived: boolean;
  readonly eventCount: number;
}

interface SessionEventBase {
  readonly seq: number;
  readonly timestamp: number;
}

export interface UserSessionEvent extends SessionEventBase {
  readonly type: "user";
  readonly content: string;
}

export interface AssistantSessionEvent extends SessionEventBase {
  readonly type: "assistant";
  readonly content: string;
  readonly reasoningContent?: string;
  readonly toolCalls?: readonly SessionToolCall[];
}

export interface ToolCallSessionEvent extends SessionEventBase {
  readonly type: "tool_call";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: string;
}

export interface ToolResultSessionEvent extends SessionEventBase {
  readonly type: "tool_result";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: string;
  readonly isError?: boolean;
}

export interface SystemSessionEvent extends SessionEventBase {
  readonly type: "system";
  readonly content: string;
}

export interface ModelChangeSessionEvent extends SessionEventBase {
  readonly type: "model_change";
  readonly model: string;
}

export interface CompactionSessionEvent extends SessionEventBase {
  readonly type: "compaction";
  readonly summary: string;
  readonly compactedUpToSeq: number;
}

export type SessionEvent =
  | UserSessionEvent
  | AssistantSessionEvent
  | ToolCallSessionEvent
  | ToolResultSessionEvent
  | SystemSessionEvent
  | ModelChangeSessionEvent
  | CompactionSessionEvent;

export type SessionEventInput =
  | (Omit<UserSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<AssistantSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<ToolCallSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<ToolResultSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<SystemSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<ModelChangeSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number })
  | (Omit<CompactionSessionEvent, "seq" | "timestamp"> & { readonly timestamp?: number });

export interface SessionSnapshot {
  readonly meta: SessionMeta;
  readonly events: readonly SessionEvent[];
  readonly messages: readonly SessionMessage[];
}

export interface CreateSessionInput {
  readonly id?: string;
  readonly title?: string | null;
  readonly model?: string | null;
  readonly mode?: string | null;
  readonly workflow?: string | null;
}

export interface UpdateSessionMetaInput {
  readonly title?: string | null;
  readonly model?: string | null;
  readonly mode?: string | null;
  readonly workflow?: string | null;
  readonly archived?: boolean;
}

export interface SessionStoreOptions {
  readonly workspace: string;
  readonly rootDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}
