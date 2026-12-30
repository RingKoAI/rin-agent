import { randomUUID } from "node:crypto";
import type {
  EmitRinEventInput,
  EventFilter,
  EventHistoryOptions,
  EventListener,
  RinEventEnvelope,
  RinEventKind,
} from "./types.ts";

export const DEFAULT_MAX_EVENT_HISTORY = 1000;

export interface EventBusOptions {
  readonly maxHistory?: number;
  readonly onListenerError?: (error: unknown, event: RinEventEnvelope) => void;
}

interface Subscription {
  readonly listener: EventListener;
  readonly filter?: EventFilter;
}

function matchesKindPattern(kind: string, pattern: string): boolean {
  const normalized = pattern.trim();
  if (normalized === "*") return true;
  if (normalized.endsWith(".*")) {
    const prefix = normalized.slice(0, -1);
    return kind.startsWith(prefix);
  }
  return kind === normalized;
}

function matchesFilter(event: RinEventEnvelope, filter?: EventFilter): boolean {
  if (filter === undefined) return true;
  if (filter.sessionId !== undefined && event.sessionId !== filter.sessionId) {
    return false;
  }
  if (filter.kinds !== undefined && filter.kinds.length > 0) {
    return filter.kinds.some((pattern) => matchesKindPattern(event.kind, pattern));
  }
  return true;
}

/**
 * In-process typed event bus with bounded ring-buffer history, wildcard topic
 * filtering, copy-then-invoke subscriber iteration, and per-listener error isolation.
 */
export class EventBus {
  private readonly maxHistory: number;
  private readonly onListenerError: ((error: unknown, event: RinEventEnvelope) => void) | undefined;
  private readonly subscriptions = new Set<Subscription>();
  private readonly ring: RinEventEnvelope[] = [];
  private sequence = 0;

  constructor(options: EventBusOptions = {}) {
    const maxHistory = options.maxHistory ?? DEFAULT_MAX_EVENT_HISTORY;
    if (!Number.isInteger(maxHistory) || maxHistory < 0) {
      throw new RangeError(`Invalid maxHistory "${maxHistory}". Expected a non-negative integer.`);
    }
    this.maxHistory = maxHistory;
    this.onListenerError = options.onListenerError;
  }

  get lastSeq(): number {
    return this.sequence;
  }

  get listenerCount(): number {
    return this.subscriptions.size;
  }

  emit<TKind extends RinEventKind, TPayload>(
    input: EmitRinEventInput<TKind, TPayload>,
  ): RinEventEnvelope<TKind, TPayload> {
    this.sequence += 1;
    const event: RinEventEnvelope<TKind, TPayload> = Object.freeze({
      id: randomUUID(),
      seq: this.sequence,
      timestamp: Date.now(),
      kind: input.kind,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      payload: input.payload,
    });

    if (this.maxHistory > 0) {
      this.ring.push(event);
      if (this.ring.length > this.maxHistory) {
        this.ring.shift();
      }
    }

    // Copy-then-invoke so subscribe/unsubscribe inside callbacks never mutates active iteration.
    const snapshot = [...this.subscriptions];
    for (const sub of snapshot) {
      if (!matchesFilter(event, sub.filter)) continue;
      try {
        sub.listener(event);
      } catch (error) {
        this.onListenerError?.(error, event);
      }
    }

    return event;
  }

  subscribe(listener: EventListener, filter?: EventFilter): () => void {
    const sub: Subscription = filter !== undefined ? { listener, filter } : { listener };
    this.subscriptions.add(sub);
    return () => {
      this.subscriptions.delete(sub);
    };
  }

  history(options: EventHistoryOptions = {}): RinEventEnvelope[] {
    const sinceSeq = options.sinceSeq ?? 0;
    const matched = this.ring.filter(
      (event) => event.seq > sinceSeq && matchesFilter(event, options),
    );
    if (options.limit === undefined) {
      return matched;
    }
    if (!Number.isInteger(options.limit) || options.limit < 0) {
      throw new RangeError(`Invalid history limit "${options.limit}". Expected a non-negative integer.`);
    }
    if (options.limit === 0) return [];
    return matched.slice(-options.limit);
  }

  clear(): void {
    this.ring.length = 0;
  }
}
