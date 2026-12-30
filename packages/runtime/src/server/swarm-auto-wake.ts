import type { WakeupEvent } from "@ringko-ai/event";
import type { AgentHarness } from "../harness.ts";
import type { ServerContext } from "./context.ts";
import { prepareSwarmWakeRun, startChatRun } from "./chat-runner.ts";
import { errorMessageOf } from "./protocol.ts";

const DEFAULT_DEBOUNCE_MS = 50;
const DEFAULT_RETRY_MS = 1000;

export interface SwarmAutoWakeController {
  /** Follow the event bus of the current harness. Replaces any previous subscription. */
  bind(harness: AgentHarness): void;
  /** Ask for a debounced check; repeated requests while one is pending coalesce. */
  schedule(sessionId: string): void;
  /** Forget a pending check, for example before deleting the session. */
  cancel(sessionId: string): void;
  dispose(): void;
}

export interface SwarmAutoWakeOptions {
  readonly debounceMs?: number;
  readonly retryMs?: number;
  /** Returning true suppresses new checks, for example during shutdown or workspace switch. */
  readonly isBlocked?: () => boolean;
}

function positiveDelay(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label} must be a positive finite number.`);
  return Math.floor(value);
}

/**
 * Starts a coordinator turn when a swarm wakeup is queued and the session is idle.
 * The server owns this scheduling so multiple Web clients cannot start duplicate runs.
 */
export function createSwarmAutoWakeController(
  ctx: ServerContext,
  options: SwarmAutoWakeOptions = {},
): SwarmAutoWakeController {
  const debounceMs = positiveDelay(options.debounceMs, DEFAULT_DEBOUNCE_MS, "debounceMs");
  const retryMs = positiveDelay(options.retryMs, DEFAULT_RETRY_MS, "retryMs");
  const isBlocked = options.isBlocked ?? (() => false);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let unsubscribe: (() => void) | undefined;
  let disposed = false;

  const clearTimer = (sessionId: string): void => {
    const timer = timers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(sessionId);
  };

  const scheduleAfter = (sessionId: string, delay: number): void => {
    if (disposed || isBlocked()) return;
    if (timers.has(sessionId)) return;
    const timer = setTimeout(() => {
      timers.delete(sessionId);
      check(sessionId);
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    timers.set(sessionId, timer);
  };

  const check = (sessionId: string): void => {
    if (disposed || isBlocked()) return;
    if (ctx.activeRuns.has(sessionId)) return;
    let meta;
    try {
      meta = ctx.harness.sessions.getMeta(sessionId);
    } catch {
      meta = undefined;
    }
    if (meta === undefined) {
      clearTimer(sessionId);
      return;
    }
    if (meta.archived === true) return;
    const pending = ctx.harness.wakeups.peek(sessionId).some((event: WakeupEvent) => event.source === "swarm");
    if (!pending) return;
    const prepared = prepareSwarmWakeRun(ctx, sessionId);
    if (!prepared.ok) {
      if (prepared.status === 409) return;
      if (prepared.status === 429) {
        scheduleAfter(sessionId, retryMs);
        return;
      }
      if (prepared.status === 404) {
        clearTimer(sessionId);
        return;
      }
      ctx.lastRunErrors.set(sessionId, prepared.error);
      ctx.sync.publish("session", sessionId);
      return;
    }
    try {
      const started = startChatRun(ctx, prepared.run, () => {});
      void started.done.catch(() => {});
    } catch (error) {
      ctx.lastRunErrors.set(sessionId, errorMessageOf(error));
      ctx.sync.publish("session", sessionId);
    }
  };

  const schedule = (sessionId: string): void => {
    scheduleAfter(sessionId, debounceMs);
  };

  const cancel = (sessionId: string): void => {
    clearTimer(sessionId);
  };

  const bind = (harness: AgentHarness): void => {
    if (unsubscribe !== undefined) {
      unsubscribe();
      unsubscribe = undefined;
    }
    if (disposed) return;
    unsubscribe = harness.events.subscribe((event) => {
      if (event.kind !== "wakeup.enqueued") return;
      if (event.source !== "swarm") return;
      if (typeof event.sessionId !== "string" || event.sessionId.length === 0) return;
      schedule(event.sessionId);
    }, { kinds: ["wakeup.enqueued"] });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    if (unsubscribe !== undefined) {
      unsubscribe();
      unsubscribe = undefined;
    }
  };

  return { bind, schedule, cancel, dispose };
}
