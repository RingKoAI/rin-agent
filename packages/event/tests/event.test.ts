import { describe, expect, it } from "bun:test";
import {
  EventBus,
  TimerScheduler,
  WakeupQueue,
  formatWakeupPrompt,
  type RinEventEnvelope,
} from "../index.ts";

describe("EventBus", () => {
  it("delivers events matching exact kinds, prefix wildcards, and sessionId", () => {
    const bus = new EventBus();
    const shellEvents: RinEventEnvelope[] = [];
    const sessionEvents: RinEventEnvelope[] = [];

    bus.subscribe((ev) => shellEvents.push(ev), { kinds: ["shell.*"] });
    bus.subscribe((ev) => sessionEvents.push(ev), { sessionId: "s-1" });

    bus.emit({ kind: "shell.started", sessionId: "s-1", payload: { jobId: "j1" } });
    bus.emit({ kind: "shell.exited", sessionId: "s-2", payload: { jobId: "j2", exitCode: 0 } });
    bus.emit({ kind: "todo.updated", sessionId: "s-1", payload: { count: 2 } });

    expect(shellEvents.map((e) => e.kind)).toEqual(["shell.started", "shell.exited"]);
    expect(sessionEvents.map((e) => e.kind)).toEqual(["shell.started", "todo.updated"]);
    expect(bus.lastSeq).toBe(3);
  });

  it("isolates listener errors and supports bounded history with sinceSeq replay", () => {
    const errors: unknown[] = [];
    const bus = new EventBus({
      maxHistory: 3,
      onListenerError: (err) => errors.push(err),
    });

    const received: number[] = [];
    bus.subscribe(() => {
      throw new Error("boom");
    });
    bus.subscribe((ev) => received.push(ev.seq));

    for (let i = 1; i <= 5; i += 1) {
      bus.emit({ kind: "system.notice", payload: i });
    }

    expect(errors.length).toBe(5);
    expect(received).toEqual([1, 2, 3, 4, 5]);
    expect(bus.history().map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(bus.history({ sinceSeq: 3 }).map((e) => e.seq)).toEqual([4, 5]);
    expect(bus.history({ limit: 1 }).map((e) => e.seq)).toEqual([5]);
  });
});

describe("WakeupQueue", () => {
  it("prioritizes urgent/high over normal/low across todo, shell, sub, swarm, and timer sources", () => {
    const bus = new EventBus();
    const busKinds: string[] = [];
    bus.subscribe((ev) => busKinds.push(ev.kind), { kinds: ["wakeup.*"] });

    const queue = new WakeupQueue({ bus });
    queue.enqueue({ sessionId: "s1", source: "todo", priority: "low", summary: "Todo updated" });
    queue.enqueue({ sessionId: "s1", source: "shell", priority: "normal", summary: "Build exited 0", taskId: "sh-1" });
    queue.enqueue({ sessionId: "s1", source: "swarm", priority: "high", summary: "@reviewer found a bug", role: "reviewer" });
    queue.enqueue({ sessionId: "s1", source: "sub", priority: "urgent", summary: "Subagent crashed", role: "backend", taskId: "sub-2" });

    expect(queue.pendingCount("s1")).toBe(4);
    const drained = queue.drain("s1");
    expect(drained.map((e) => `${e.source}:${e.priority}`)).toEqual([
      "sub:urgent",
      "swarm:high",
      "shell:normal",
      "todo:low",
    ]);
    expect(queue.pendingCount("s1")).toBe(0);
    expect(busKinds).toEqual([
      "wakeup.enqueued",
      "wakeup.enqueued",
      "wakeup.enqueued",
      "wakeup.enqueued",
      "wakeup.consumed",
    ]);

    const prompt = formatWakeupPrompt(drained);
    expect(prompt).toContain("[Wakeup Notifications (4)]");
    expect(prompt).toContain("source=sub priority=urgent role=backend taskId=sub-2");
    expect(prompt).toContain("source=swarm priority=high role=reviewer");
  });

  it("wakes reactive waiters immediately on enqueue, and respects abort/timeout/close", async () => {
    const queue = new WakeupQueue();

    const waitPromise = queue.waitForWakeup("s-async");
    setTimeout(() => {
      queue.enqueue({ sessionId: "s-async", source: "timer", summary: "Cron fired" });
    }, 10);
    expect(await waitPromise).toBe(true);
    expect(queue.drain("s-async")[0]?.source).toBe("timer");

    const controller = new AbortController();
    const abortWait = queue.waitForWakeup("s-abort", { signal: controller.signal });
    controller.abort();
    expect(await abortWait).toBe(false);

    expect(await queue.waitForWakeup("s-timeout", { timeoutMs: 10 })).toBe(false);

    const closeWait = queue.waitForWakeup("s-close");
    queue.close();
    expect(await closeWait).toBe(false);
  });

  it("evicts lowest-priority items when session queue exceeds maxPerSession", () => {
    const queue = new WakeupQueue({ maxPerSession: 2 });
    queue.enqueue({ sessionId: "s1", source: "todo", priority: "low", summary: "low-1" });
    queue.enqueue({ sessionId: "s1", source: "shell", priority: "normal", summary: "norm-1" });
    queue.enqueue({ sessionId: "s1", source: "sub", priority: "urgent", summary: "urgent-1" });

    expect(queue.droppedCount).toBe(1);
    const items = queue.drain("s1");
    expect(items.map((i) => i.summary)).toEqual(["urgent-1", "norm-1"]);
  });
});

describe("TimerScheduler", () => {
  it("emits timer.fired on EventBus and enqueues timer wakeups for one-shot and recurring timers", async () => {
    const bus = new EventBus();
    const wakeups = new WakeupQueue({ bus });
    const scheduler = new TimerScheduler({ bus, wakeups });

    const firedEvents: RinEventEnvelope[] = [];
    bus.subscribe((ev) => firedEvents.push(ev), { kinds: ["timer.fired"] });

    try {
      const waitOnce = wakeups.waitForWakeup("s-timer", { timeoutMs: 1000 });
      scheduler.scheduleOnce({
        id: "once-1",
        sessionId: "s-timer",
        delayMs: 10,
        summary: "Check build status",
        priority: "high",
      });
      expect(await waitOnce).toBe(true);
      const onceDrained = wakeups.drain("s-timer");
      expect(onceDrained.length).toBe(1);
      expect(onceDrained[0]?.source).toBe("timer");
      expect(onceDrained[0]?.priority).toBe("high");
      expect(onceDrained[0]?.taskId).toBe("once-1");
      expect(scheduler.activeCount).toBe(0);

      let intervalFires = 0;
      const intervalDone = new Promise<void>((resolve) => {
        scheduler.scheduleInterval({
          id: "int-1",
          sessionId: "s-int",
          intervalMs: 10,
          maxFires: 2,
          summary: "Periodic poll",
          onFire: (entry) => {
            intervalFires = entry.fireCount;
            if (entry.fireCount >= 2) resolve();
          },
        });
      });
      await intervalDone;
      expect(intervalFires).toBe(2);
      expect(scheduler.activeCount).toBe(0);
      expect(wakeups.drain("s-int").length).toBe(2);
      expect(firedEvents.length).toBe(3);
    } finally {
      scheduler.close();
      wakeups.close();
    }
  });
});
