export const WAKEUP_SOURCE_KINDS = [
  "todo",
  "shell",
  "sub",
  "swarm",
  "ask",
  "approval",
  "timer",
  "plugin",
  "system",
] as const;

export type WakeupSourceKind = (typeof WAKEUP_SOURCE_KINDS)[number];

export const WAKEUP_PRIORITIES = ["low", "normal", "high", "urgent"] as const;

export type WakeupPriority = (typeof WAKEUP_PRIORITIES)[number];

export const WAKEUP_PRIORITY_WEIGHT: Readonly<Record<WakeupPriority, number>> = Object.freeze({
  low: 0,
  normal: 1,
  high: 2,
  urgent: 3,
});

export interface WakeupEvent {
  readonly id: string;
  readonly seq: number;
  readonly timestamp: number;
  readonly sessionId: string;
  readonly source: WakeupSourceKind;
  readonly priority: WakeupPriority;
  readonly summary: string;
  readonly taskId?: string;
  readonly role?: string;
  readonly payload?: unknown;
}

export interface EnqueueWakeupInput {
  readonly sessionId: string;
  readonly source: WakeupSourceKind;
  readonly summary: string;
  readonly priority?: WakeupPriority;
  readonly taskId?: string;
  readonly role?: string;
  readonly payload?: unknown;
}

export const RIN_EVENT_KINDS = [
  "agent.thinking",
  "agent.text",
  "agent.tool_call",
  "agent.tool_result",
  "agent.turn",
  "todo.updated",
  "shell.started",
  "shell.output",
  "shell.exited",
  "sub.started",
  "sub.completed",
  "sub.failed",
  "swarm.message",
  "swarm.role_state",
  "interaction.ask",
  "interaction.ask_closed",
  "interaction.approval",
  "interaction.approval_closed",
  "timer.fired",
  "plugin.event",
  "system.notice",
  "wakeup.enqueued",
  "wakeup.consumed",
] as const;

export type RinEventKind = (typeof RIN_EVENT_KINDS)[number];

export interface RinEventEnvelope<TKind extends RinEventKind = RinEventKind, TPayload = unknown> {
  readonly id: string;
  readonly seq: number;
  readonly timestamp: number;
  readonly kind: TKind;
  readonly sessionId?: string;
  readonly source?: string;
  readonly payload: TPayload;
}

export interface EmitRinEventInput<TKind extends RinEventKind = RinEventKind, TPayload = unknown> {
  readonly kind: TKind;
  readonly sessionId?: string;
  readonly source?: string;
  readonly payload: TPayload;
}

export interface EventFilter {
  /** Exact event kinds or prefix wildcards such as "shell.*", "swarm.*", or "*". */
  readonly kinds?: readonly string[];
  readonly sessionId?: string;
}

export interface EventHistoryOptions extends EventFilter {
  readonly sinceSeq?: number;
  readonly limit?: number;
}

export type EventListener = (event: RinEventEnvelope) => void;
