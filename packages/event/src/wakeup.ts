import { randomUUID } from "node:crypto";
import type { EventBus } from "./bus.ts";
import {
  WAKEUP_PRIORITIES,
  WAKEUP_PRIORITY_WEIGHT,
  WAKEUP_SOURCE_KINDS,
  type EnqueueWakeupInput,
  type WakeupEvent,
  type WakeupPriority,
  type WakeupSourceKind,
} from "./types.ts";

export const DEFAULT_MAX_WAKEUP_PER_SESSION = 256;

export interface WakeupQueueOptions {
  readonly maxPerSession?: number;
  readonly bus?: EventBus;
}

export interface WaitForWakeupOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function isWakeupSource(value: string): value is WakeupSourceKind {
  return (WAKEUP_SOURCE_KINDS as readonly string[]).includes(value);
}

function isWakeupPriority(value: string): value is WakeupPriority {
  return (WAKEUP_PRIORITIES as readonly string[]).includes(value);
}

function compareWakeups(a: WakeupEvent, b: WakeupEvent): number {
  const diff = WAKEUP_PRIORITY_WEIGHT[b.priority] - WAKEUP_PRIORITY_WEIGHT[a.priority];
  return diff !== 0 ? diff : a.seq - b.seq;
}

/**
 * Format queued wakeup notifications (todo, shell, subagent, swarm, timer, plugin, etc.)
 * into a concise structured prompt block for resuming an agent turn.
 */
export function formatWakeupPrompt(events: readonly WakeupEvent[]): string {
  if (events.length === 0) return "";
  const lines = events.map((event) => {
    const meta = [
      `source=${event.source}`,
      `priority=${event.priority}`,
      ...(event.role !== undefined ? [`role=${event.role}`] : []),
      ...(event.taskId !== undefined ? [`taskId=${event.taskId}`] : []),
    ].join(" ");
    return `- [${meta}] ${event.summary}`;
  });
  return `[Wakeup Notifications (${events.length})]\n${lines.join("\n")}`;
}

/**
 * Reactive per-session wakeup queue supporting prioritized notifications from
 * todo, shell, subagent, swarm, ask, approval, timer, plugin, and system sources.
 * Eliminates polling loops via event-driven waitForWakeup().
 */
export class WakeupQueue {
  private readonly maxPerSession: number;
  private readonly bus: EventBus | undefined;
  private readonly queues = new Map<string, WakeupEvent[]>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private sequence = 0;
  private dropped = 0;
  private closed = false;

  constructor(options: WakeupQueueOptions = {}) {
    const maxPerSession = options.maxPerSession ?? DEFAULT_MAX_WAKEUP_PER_SESSION;
    if (!Number.isInteger(maxPerSession) || maxPerSession < 1) {
      throw new RangeError(`Invalid maxPerSession "${maxPerSession}". Expected an integer >= 1.`);
    }
    this.maxPerSession = maxPerSession;
    this.bus = options.bus;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  enqueue(input: EnqueueWakeupInput): WakeupEvent {
    const sessionId = input.sessionId.trim();
    if (sessionId.length === 0) {
      throw new RangeError("Wakeup sessionId must be a non-empty string.");
    }
    if (!isWakeupSource(input.source)) {
      throw new RangeError(
        `Invalid wakeup source "${String(input.source)}". Expected one of: ${WAKEUP_SOURCE_KINDS.join(", ")}.`,
      );
    }
    const priority: WakeupPriority = input.priority ?? "normal";
    if (!isWakeupPriority(priority)) {
      throw new RangeError(
        `Invalid wakeup priority "${String(priority)}". Expected one of: ${WAKEUP_PRIORITIES.join(", ")}.`,
      );
    }
    const summary = input.summary.trim();
    if (summary.length === 0) {
      throw new RangeError("Wakeup summary must be a non-empty string.");
    }

    this.sequence += 1;
    const event: WakeupEvent = Object.freeze({
      id: randomUUID(),
      seq: this.sequence,
      timestamp: Date.now(),
      sessionId,
      source: input.source,
      priority,
      summary,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
    });

    let list = this.queues.get(sessionId);
    if (list === undefined) {
      list = [];
      this.queues.set(sessionId, list);
    }
    list.push(event);
    list.sort(compareWakeups);

    if (list.length > this.maxPerSession) {
      // Evict the lowest-priority, oldest-tail item so high/urgent wakeups survive backpressure.
      list.pop();
      this.dropped += 1;
    }

    this.bus?.emit({
      kind: "wakeup.enqueued",
      sessionId,
      source: input.source,
      payload: event,
    });

    this.notifyWaiters(sessionId);
    return event;
  }

  peek(sessionId: string): readonly WakeupEvent[] {
    const list = this.queues.get(sessionId.trim());
    return list !== undefined ? [...list] : [];
  }

  pendingCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.queues.get(sessionId.trim())?.length ?? 0;
    }
    let total = 0;
    for (const list of this.queues.values()) {
      total += list.length;
    }
    return total;
  }

  drain(sessionId: string, maxCount?: number): WakeupEvent[] {
    const key = sessionId.trim();
    const list = this.queues.get(key);
    if (list === undefined || list.length === 0) {
      return [];
    }
    let drained: WakeupEvent[];
    if (maxCount !== undefined) {
      if (!Number.isInteger(maxCount) || maxCount < 0) {
        throw new RangeError(`Invalid drain maxCount "${maxCount}". Expected a non-negative integer.`);
      }
      drained = list.splice(0, maxCount);
    } else {
      drained = list.splice(0, list.length);
    }
    if (list.length === 0) {
      this.queues.delete(key);
    }
    if (drained.length > 0) {
      this.bus?.emit({
        kind: "wakeup.consumed",
        sessionId: key,
        payload: { count: drained.length, ids: drained.map((e) => e.id) },
      });
    }
    return drained;
  }

  /**
   * Wait reactively until at least one wakeup event is queued for `sessionId`,
   * or until aborted, timed out, or closed. Returns true if events are available.
   */
  waitForWakeup(sessionId: string, options: WaitForWakeupOptions = {}): Promise<boolean> {
    const key = sessionId.trim();
    if (key.length === 0) {
      return Promise.reject(new RangeError("Wakeup sessionId must be a non-empty string."));
    }
    if (this.pendingCount(key) > 0) {
      return Promise.resolve(true);
    }
    if (this.closed || options.signal?.aborted) {
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolvePromise) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (ready: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const set = this.waiters.get(key);
        if (set !== undefined) {
          set.delete(onNotify);
          if (set.size === 0) this.waiters.delete(key);
        }
        resolvePromise(ready);
      };

      const onNotify = (): void => {
        finish(this.pendingCount(key) > 0);
      };
      const onAbort = (): void => {
        finish(false);
      };

      let set = this.waiters.get(key);
      if (set === undefined) {
        set = new Set();
        this.waiters.set(key, set);
      }
      set.add(onNotify);

      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.timeoutMs !== undefined && options.timeoutMs >= 0) {
        timer = setTimeout(() => finish(this.pendingCount(key) > 0), options.timeoutMs);
        timer.unref?.();
      }
    });
  }

  clear(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.queues.delete(sessionId.trim());
      return;
    }
    this.queues.clear();
  }

  close(): void {
    this.closed = true;
    const allWaiters = Array.from(this.waiters.values());
    this.waiters.clear();
    for (const set of allWaiters) {
      for (const notify of Array.from(set)) {
        notify();
      }
    }
  }

  private notifyWaiters(sessionId: string): void {
    const set = this.waiters.get(sessionId);
    if (set === undefined || set.size === 0) return;
    const snapshot = [...set];
    set.clear();
    this.waiters.delete(sessionId);
    for (const notify of snapshot) {
      notify();
    }
  }
}
