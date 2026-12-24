import { describe, expect, test } from "bun:test";
import {
  MAX_TASK_NODES,
  TaskScheduler,
  validateTaskGraph,
  type TaskGraphEvent,
  type TaskNode,
} from "../index.ts";

describe("validateTaskGraph", () => {
  test("returns topological order with dependencies before dependents", () => {
    const nodes: TaskNode[] = [
      { id: "c", title: "C", dependsOn: ["b"], run: async () => "c" },
      { id: "a", title: "A", run: async () => "a" },
      { id: "b", title: "B", dependsOn: ["a"], run: async () => "b" },
    ];
    const order = validateTaskGraph(nodes);
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"));
  });

  test("rejects empty and whitespace-padded ids", () => {
    expect(() =>
      validateTaskGraph([{ id: "   ", title: "Blank", run: async () => null }]),
    ).toThrow(RangeError);
    expect(() =>
      validateTaskGraph([{ id: " a ", title: "Padded", run: async () => null }]),
    ).toThrow(RangeError);
  });

  test("rejects duplicate ids", () => {
    expect(() =>
      validateTaskGraph([
        { id: "dup", title: "First", run: async () => 1 },
        { id: "dup", title: "Second", run: async () => 2 },
      ]),
    ).toThrow(RangeError);
  });

  test("rejects missing dependency references", () => {
    expect(() =>
      validateTaskGraph([
        { id: "a", title: "A", dependsOn: ["missing"], run: async () => 1 },
      ]),
    ).toThrow(RangeError);
  });

  test("rejects excessive node counts", () => {
    const nodes: TaskNode[] = Array.from({ length: MAX_TASK_NODES + 1 }, (_, index) => ({
      id: `n-${index}`,
      title: `Node ${index}`,
      run: async () => index,
    }));
    expect(() => validateTaskGraph(nodes)).toThrow(RangeError);
  });

  test("detects multi-node cycles and self-cycles with cycle path", () => {
    expect(() =>
      validateTaskGraph([
        { id: "self", title: "Self", dependsOn: ["self"], run: async () => null },
      ]),
    ).toThrow(/self -> self/);

    expect(() =>
      validateTaskGraph([
        { id: "a", title: "A", dependsOn: ["c"], run: async () => null },
        { id: "b", title: "B", dependsOn: ["a"], run: async () => null },
        { id: "c", title: "C", dependsOn: ["b"], run: async () => null },
      ]),
    ).toThrow(/a -> c -> b -> a/);
  });

  test("rejects invalid maxRetries and timeoutMs", () => {
    expect(() =>
      validateTaskGraph([
        { id: "a", title: "A", maxRetries: -1, run: async () => null },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      validateTaskGraph([
        { id: "a", title: "A", maxRetries: 11, run: async () => null },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      validateTaskGraph([
        { id: "a", title: "A", timeoutMs: 0, run: async () => null },
      ]),
    ).toThrow(RangeError);
  });
});

describe("TaskScheduler", () => {
  test("passes upstream results in topological order", async () => {
    const scheduler = new TaskScheduler();
    const events: TaskGraphEvent[] = [];
    const results = await scheduler.run(
      [
        { id: "fetch", title: "Fetch", run: async () => 21 },
        {
          id: "double",
          title: "Double",
          dependsOn: ["fetch"],
          run: async (ctx) => Number(ctx.results.get("fetch")) * 2,
        },
        {
          id: "format",
          title: "Format",
          dependsOn: ["double"],
          run: async (ctx) => `value=${ctx.results.get("double")}`,
        },
      ],
      { onEvent: (event) => events.push(event) },
    );

    expect(results.get("fetch")?.status).toBe("completed");
    expect(results.get("double")?.output).toBe(42);
    expect(results.get("format")?.output).toBe("value=42");
    expect(events.some((event) => event.nodeId === "format" && event.status === "completed")).toBe(true);
    expect(events.every((event) => Number.isFinite(Date.parse(event.timestamp)))).toBe(true);
  });

  test("enforces maxConcurrency bound across independent ready nodes", async () => {
    const scheduler = new TaskScheduler();
    let active = 0;
    let maxObserved = 0;

    const nodes: TaskNode[] = Array.from({ length: 6 }, (_, index) => ({
      id: `job-${index}`,
      title: `Job ${index}`,
      run: async () => {
        active += 1;
        if (active > maxObserved) {
          maxObserved = active;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        active -= 1;
        return index;
      },
    }));

    const results = await scheduler.run(nodes, { maxConcurrency: 2 });
    expect(results.size).toBe(6);
    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(maxObserved).toBe(2);
    for (const result of results.values()) {
      expect(result.status).toBe("completed");
    }
  });

  test("retries transient failures and recovers within maxRetries", async () => {
    const scheduler = new TaskScheduler();
    const seenAttempts: number[] = [];

    const results = await scheduler.run(
      [
        {
          id: "flaky",
          title: "Flaky",
          maxRetries: 2,
          run: async (ctx) => {
            seenAttempts.push(ctx.attempt);
            if (ctx.attempt < 3) {
              throw new Error(`temporary failure ${ctx.attempt}`);
            }
            return "recovered";
          },
        },
      ],
      { retryBaseDelayMs: 5 },
    );

    const flaky = results.get("flaky");
    expect(flaky?.status).toBe("completed");
    expect(flaky?.attempts).toBe(3);
    expect(flaky?.output).toBe("recovered");
    expect(seenAttempts).toEqual([1, 2, 3]);
  });

  test("marks downstream dependents skipped when upstream fails", async () => {
    const scheduler = new TaskScheduler();
    let downstreamExecuted = false;

    const results = await scheduler.run([
      {
        id: "root",
        title: "Root",
        run: async () => {
          throw new Error("boom");
        },
      },
      {
        id: "child",
        title: "Child",
        dependsOn: ["root"],
        run: async () => {
          downstreamExecuted = true;
          return "should-not-run";
        },
      },
      {
        id: "grandchild",
        title: "Grandchild",
        dependsOn: ["child"],
        run: async () => {
          downstreamExecuted = true;
          return "should-not-run";
        },
      },
      {
        id: "independent",
        title: "Independent",
        run: async () => "ok",
      },
    ]);

    expect(downstreamExecuted).toBe(false);
    expect(results.get("root")?.status).toBe("failed");
    expect(results.get("child")?.status).toBe("skipped");
    expect(results.get("grandchild")?.status).toBe("skipped");
    expect(results.get("independent")?.status).toBe("completed");
  });

  test("handles per-node timeout cleanly even if task ignores signal", async () => {
    const scheduler = new TaskScheduler();
    const results = await scheduler.run([
      {
        id: "slow",
        title: "Slow",
        timeoutMs: 30,
        run: async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return "too-late";
        },
      },
      {
        id: "after-slow",
        title: "After Slow",
        dependsOn: ["slow"],
        run: async () => "nope",
      },
    ]);

    expect(results.get("slow")?.status).toBe("failed");
    expect(results.get("slow")?.error).toContain("timed out");
    expect(results.get("after-slow")?.status).toBe("skipped");
  });

  test("propagates outer AbortSignal across running and pending nodes", async () => {
    const scheduler = new TaskScheduler();
    const controller = new AbortController();
    let pendingRan = false;

    const runPromise = scheduler.run(
      [
        {
          id: "first",
          title: "First",
          run: async (ctx) => {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, 500);
              ctx.signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(timer);
                  reject(new Error("aborted"));
                },
                { once: true },
              );
            });
          },
        },
        {
          id: "second",
          title: "Second",
          dependsOn: ["first"],
          run: async () => {
            pendingRan = true;
            return "nope";
          },
        },
      ],
      { signal: controller.signal, maxConcurrency: 1 },
    );

    setTimeout(() => controller.abort(), 20);
    const results = await runPromise;

    expect(pendingRan).toBe(false);
    expect(results.get("first")?.status).toBe("cancelled");
    expect(results.get("second")?.status).toBe("cancelled");
  });

  test("handles pre-aborted signal and empty graph", async () => {
    const scheduler = new TaskScheduler();
    const empty = await scheduler.run([]);
    expect(empty.size).toBe(0);

    const controller = new AbortController();
    controller.abort();
    let executed = false;
    const results = await scheduler.run(
      [{ id: "a", title: "A", run: async () => { executed = true; } }],
      { signal: controller.signal },
    );
    expect(executed).toBe(false);
    expect(results.get("a")?.status).toBe("cancelled");
  });
});
