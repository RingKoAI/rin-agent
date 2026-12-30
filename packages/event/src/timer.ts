import { randomUUID } from "node:crypto";
import type { EventBus } from "./bus.ts";
import type { WakeupPriority } from "./types.ts";
import type { WakeupQueue } from "./wakeup.ts";

export const DEFAULT_MAX_TIMERS = 128;

export interface TimerEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly summary: string;
  readonly recurring: boolean;
  readonly intervalMs: number;
  readonly priority: WakeupPriority;
  readonly fireCount: number;
  readonly maxFires?: number;
  readonly createdAt: number;
}

export interface ScheduleOnceInput {
  readonly id?: string;
  readonly sessionId: string;
  readonly delayMs: number;
  readonly summary: string;
  readonly priority?: WakeupPriority;
  readonly payload?: unknown;
  readonly onFire?: (entry: TimerEntry) => void;
}

export interface ScheduleIntervalInput {
  readonly id?: string;
  readonly sessionId: string;
  readonly intervalMs: number;
  readonly summary: string;
  readonly maxFires?: number;
  readonly priority?: WakeupPriority;
  readonly payload?: unknown;
  readonly onFire?: (entry: TimerEntry) => void;
}

export interface TimerSchedulerOptions {
  readonly bus?: EventBus;
  readonly wakeups?: WakeupQueue;
  readonly maxTimers?: number;
  readonly onFireError?: (error: unknown, entry: TimerEntry) => void;
}

interface InternalTimer {
  readonly id: string;
  readonly sessionId: string;
  readonly summary: string;
  readonly recurring: boolean;
  readonly intervalMs: number;
  readonly priority: WakeupPriority;
  readonly maxFires: number | undefined;
  readonly payload: unknown;
  readonly onFire: ((entry: TimerEntry) => void) | undefined;
  readonly createdAt: number;
  fireCount: number;
  handle: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>;
}

/**
 * Bounded one-shot and recurring timer scheduler integrated with EventBus and WakeupQueue.
 * Every timer firing emits `timer.fired` and enqueues a `source: "timer"` wakeup notification.
 */
export class TimerScheduler {
  private readonly bus: EventBus | undefined;
  private readonly wakeups: WakeupQueue | undefined;
  private readonly maxTimers: number;
  private readonly onFireError: ((error: unknown, entry: TimerEntry) => void) | undefined;
  private readonly timers = new Map<string, InternalTimer>();
  private closed = false;

  constructor(options: TimerSchedulerOptions = {}) {
    const maxTimers = options.maxTimers ?? DEFAULT_MAX_TIMERS;
    if (!Number.isInteger(maxTimers) || maxTimers < 1) {
      throw new RangeError(`Invalid maxTimers "${maxTimers}". Expected an integer >= 1.`);
    }
    this.bus = options.bus;
    this.wakeups = options.wakeups;
    this.maxTimers = maxTimers;
    this.onFireError = options.onFireError;
  }

  get activeCount(): number {
    return this.timers.size;
  }

  scheduleOnce(input: ScheduleOnceInput): TimerEntry {
    this.assertOpenAndCapacity();
    const sessionId = input.sessionId.trim();
    const summary = input.summary.trim();
    if (sessionId.length === 0) throw new RangeError("Timer sessionId must be non-empty.");
    if (summary.length === 0) throw new RangeError("Timer summary must be non-empty.");
    if (!Number.isFinite(input.delayMs) || input.delayMs < 0) {
      throw new RangeError(`Invalid delayMs "${input.delayMs}". Expected a finite number >= 0.`);
    }
    const id = input.id?.trim() || randomUUID();
    if (this.timers.has(id)) {
      throw new RangeError(`Duplicate timer id "${id}".`);
    }

    const record: InternalTimer = {
      id,
      sessionId,
      summary,
      recurring: false,
      intervalMs: input.delayMs,
      priority: input.priority ?? "normal",
      maxFires: 1,
      payload: input.payload,
      onFire: input.onFire,
      createdAt: Date.now(),
      fireCount: 0,
      handle: setTimeout(() => {
        this.handleFire(record);
      }, input.delayMs),
    };
    record.handle.unref?.();
    this.timers.set(id, record);
    return this.toEntry(record);
  }

  scheduleInterval(input: ScheduleIntervalInput): TimerEntry {
    this.assertOpenAndCapacity();
    const sessionId = input.sessionId.trim();
    const summary = input.summary.trim();
    if (sessionId.length === 0) throw new RangeError("Timer sessionId must be non-empty.");
    if (summary.length === 0) throw new RangeError("Timer summary must be non-empty.");
    if (!Number.isFinite(input.intervalMs) || input.intervalMs < 1) {
      throw new RangeError(`Invalid intervalMs "${input.intervalMs}". Expected a finite number >= 1.`);
    }
    if (input.maxFires !== undefined && (!Number.isInteger(input.maxFires) || input.maxFires < 1)) {
      throw new RangeError(`Invalid maxFires "${input.maxFires}". Expected an integer >= 1.`);
    }
    const id = input.id?.trim() || randomUUID();
    if (this.timers.has(id)) {
      throw new RangeError(`Duplicate timer id "${id}".`);
    }

    const record: InternalTimer = {
      id,
      sessionId,
      summary,
      recurring: true,
      intervalMs: input.intervalMs,
      priority: input.priority ?? "normal",
      maxFires: input.maxFires,
      payload: input.payload,
      onFire: input.onFire,
      createdAt: Date.now(),
      fireCount: 0,
      handle: setInterval(() => {
        this.handleFire(record);
      }, input.intervalMs),
    };
    record.handle.unref?.();
    this.timers.set(id, record);
    return this.toEntry(record);
  }

  cancel(id: string): boolean {
    const record = this.timers.get(id);
    if (record === undefined) return false;
    if (record.recurring) {
      clearInterval(record.handle);
    } else {
      clearTimeout(record.handle);
    }
    this.timers.delete(id);
    return true;
  }

  list(sessionId?: string): TimerEntry[] {
    const filter = sessionId?.trim();
    const entries: TimerEntry[] = [];
    for (const record of this.timers.values()) {
      if (filter !== undefined && record.sessionId !== filter) continue;
      entries.push(this.toEntry(record));
    }
    return entries;
  }

  close(): void {
    this.closed = true;
    for (const id of Array.from(this.timers.keys())) {
      this.cancel(id);
    }
  }

  private assertOpenAndCapacity(): void {
    if (this.closed) {
      throw new Error("TimerScheduler is closed.");
    }
    if (this.timers.size >= this.maxTimers) {
      throw new RangeError(`Maximum active timers (${this.maxTimers}) reached.`);
    }
  }

  private handleFire(record: InternalTimer): void {
    if (this.closed || !this.timers.has(record.id)) {
      return;
    }
    record.fireCount += 1;
    const reachedLimit = !record.recurring || (record.maxFires !== undefined && record.fireCount >= record.maxFires);
    if (reachedLimit) {
      this.cancel(record.id);
    }

    const entry = this.toEntry(record);
    this.bus?.emit({
      kind: "timer.fired",
      sessionId: record.sessionId,
      source: "timer",
      payload: {
        timerId: record.id,
        fireCount: record.fireCount,
        recurring: record.recurring,
        summary: record.summary,
        ...(record.payload !== undefined ? { payload: record.payload } : {}),
      },
    });
    this.wakeups?.enqueue({
      sessionId: record.sessionId,
      source: "timer",
      priority: record.priority,
      summary: record.summary,
      taskId: record.id,
      ...(record.payload !== undefined ? { payload: record.payload } : {}),
    });

    if (record.onFire !== undefined) {
      try {
        record.onFire(entry);
      } catch (error) {
        this.onFireError?.(error, entry);
      }
    }
  }

  private toEntry(record: InternalTimer): TimerEntry {
    return Object.freeze({
      id: record.id,
      sessionId: record.sessionId,
      summary: record.summary,
      recurring: record.recurring,
      intervalMs: record.intervalMs,
      priority: record.priority,
      fireCount: record.fireCount,
      ...(record.maxFires !== undefined ? { maxFires: record.maxFires } : {}),
      createdAt: record.createdAt,
    });
  }
}
