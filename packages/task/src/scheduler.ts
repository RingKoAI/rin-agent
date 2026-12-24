import {
  DEFAULT_MAX_CONCURRENCY,
  HARD_MAX_CONCURRENCY,
  validateTaskGraph,
} from "./graph.ts";
import type {
  TaskGraphEvent,
  TaskNode,
  TaskNodeResult,
  TaskSchedulerOptions,
  TaskStatus,
} from "./types.ts";

export const DEFAULT_RETRY_BASE_DELAY_MS = 50;
export const MAX_RETRY_DELAY_MS = 30_000;

const CANCELLED_SENTINEL = Symbol("task_cancelled");

function isTerminalStatus(status: TaskStatus): boolean {
  return (
    status === "completed"
    || status === "failed"
    || status === "cancelled"
    || status === "skipped"
  );
}

function resolveMaxConcurrency(raw: number | undefined): number {
  let result = DEFAULT_MAX_CONCURRENCY;
  if (raw !== undefined) {
    if (!Number.isFinite(raw) || raw < 1) {
      throw new RangeError(
        `Invalid maxConcurrency "${raw}". Expected a finite number >= 1.`,
      );
    }
    result = Math.min(HARD_MAX_CONCURRENCY, Math.floor(raw));
  }
  return result;
}

function resolveRetryBaseDelay(raw: number | undefined): number {
  let result = DEFAULT_RETRY_BASE_DELAY_MS;
  if (raw !== undefined) {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new RangeError(
        `Invalid retryBaseDelayMs "${raw}". Expected a non-negative finite number.`,
      );
    }
    result = Math.min(MAX_RETRY_DELAY_MS, raw);
  }
  return result;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emitLifecycleEvent(
  onEvent: ((event: TaskGraphEvent) => void) | undefined,
  nodeId: string,
  status: TaskStatus,
  attempt: number,
  message?: string,
): void {
  if (!onEvent) {
    return;
  }
  const event: TaskGraphEvent = message !== undefined
    ? { timestamp: new Date().toISOString(), nodeId, status, attempt, message }
    : { timestamp: new Date().toISOString(), nodeId, status, attempt };
  onEvent(event);
}

function waitWithSignal(delayMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  if (delayMs <= 0) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface AttemptOutcome {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

async function runSingleAttempt(
  node: TaskNode,
  attempt: number,
  resultsSnapshot: ReadonlyMap<string, unknown>,
  outerSignal?: AbortSignal,
): Promise<AttemptOutcome> {
  if (outerSignal?.aborted) {
    return { ok: false, cancelled: true, error: `Task "${node.id}" was cancelled.` };
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let rejectInterrupt: ((reason: unknown) => void) | undefined;
  const interruptPromise = new Promise<never>((_resolve, reject) => {
    rejectInterrupt = reject;
  });

  const onOuterAbort = (): void => {
    controller.abort(outerSignal?.reason);
    rejectInterrupt?.(CANCELLED_SENTINEL);
  };

  if (outerSignal) {
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
  }

  if (node.timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      const timeoutError = new Error(
        `Task "${node.id}" timed out after ${node.timeoutMs}ms.`,
      );
      controller.abort(timeoutError);
      rejectInterrupt?.(timeoutError);
    }, node.timeoutMs);
  }

  try {
    const executionPromise = Promise.resolve().then(() =>
      node.run({
        signal: controller.signal,
        attempt,
        results: resultsSnapshot,
      }),
    );
    // Prevent unhandled rejections if the timeout or cancel race settles first.
    executionPromise.catch(() => {});

    const output = await Promise.race([executionPromise, interruptPromise]);
    return { ok: true, cancelled: false, output };
  } catch (error) {
    if (error === CANCELLED_SENTINEL || (outerSignal?.aborted && !timedOut)) {
      return {
        ok: false,
        cancelled: true,
        error: `Task "${node.id}" was cancelled.`,
      };
    }
    return {
      ok: false,
      cancelled: false,
      error: formatError(error),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

export class TaskScheduler {
  async run(
    nodes: readonly TaskNode[],
    options: TaskSchedulerOptions = {},
  ): Promise<Map<string, TaskNodeResult>> {
    const maxConcurrency = resolveMaxConcurrency(options.maxConcurrency);
    const retryBaseDelayMs = resolveRetryBaseDelay(options.retryBaseDelayMs);
    const outerSignal = options.signal;
    const onEvent = options.onEvent;

    const order = validateTaskGraph(nodes);
    const results = new Map<string, TaskNodeResult>();
    if (nodes.length === 0) {
      return results;
    }

    const nodeMap = new Map<string, TaskNode>();
    const depsMap = new Map<string, string[]>();
    const dependentsMap = new Map<string, string[]>();
    const remainingDeps = new Map<string, number>();
    const statuses = new Map<string, TaskStatus>();
    const completedOutputs = new Map<string, unknown>();

    for (const node of nodes) {
      nodeMap.set(node.id, node);
      dependentsMap.set(node.id, []);
    }

    for (const node of nodes) {
      const uniqueDeps = [...new Set(node.dependsOn ?? [])];
      depsMap.set(node.id, uniqueDeps);
      remainingDeps.set(node.id, uniqueDeps.length);
      for (const dep of uniqueDeps) {
        dependentsMap.get(dep)?.push(node.id);
      }
    }

    for (const id of order) {
      statuses.set(id, "pending");
      emitLifecycleEvent(onEvent, id, "pending", 0);
    }

    const readyQueue: string[] = [];
    let runningCount = 0;

    function finalizeNode(result: TaskNodeResult): void {
      const current = statuses.get(result.id);
      if (current !== undefined && isTerminalStatus(current)) {
        return;
      }
      statuses.set(result.id, result.status);
      results.set(result.id, result);
      emitLifecycleEvent(onEvent, result.id, result.status, result.attempts, result.error);
    }

    function markDownstreamSkipped(rootId: string, rootStatus: TaskStatus): void {
      const queue = [...(dependentsMap.get(rootId) ?? [])];
      while (queue.length > 0) {
        const depId = queue.shift();
        if (depId === undefined) {
          continue;
        }
        const status = statuses.get(depId);
        if (status === undefined || isTerminalStatus(status) || status === "running") {
          continue;
        }
        finalizeNode({
          id: depId,
          status: "skipped",
          attempts: 0,
          error: `Skipped because upstream task "${rootId}" ended with status "${rootStatus}".`,
          durationMs: 0,
        });
        const nextDependents = dependentsMap.get(depId) ?? [];
        for (const nextId of nextDependents) {
          queue.push(nextId);
        }
      }
    }

    function cancelUnstartedNodes(): void {
      for (const id of order) {
        const status = statuses.get(id);
        if (status === "pending" || status === "ready") {
          finalizeNode({
            id,
            status: "cancelled",
            attempts: 0,
            error: `Task "${id}" was cancelled before execution.`,
            durationMs: 0,
          });
        }
      }
    }

    function enqueueInitiallyReady(): void {
      for (const id of order) {
        if ((remainingDeps.get(id) ?? 0) === 0 && statuses.get(id) === "pending") {
          statuses.set(id, "ready");
          readyQueue.push(id);
          emitLifecycleEvent(onEvent, id, "ready", 0);
        }
      }
    }

    function buildDependencySnapshot(nodeId: string): ReadonlyMap<string, unknown> {
      const snapshot = new Map<string, unknown>();
      for (const dep of depsMap.get(nodeId) ?? []) {
        if (completedOutputs.has(dep)) {
          snapshot.set(dep, completedOutputs.get(dep));
        }
      }
      return snapshot;
    }

    if (outerSignal?.aborted) {
      cancelUnstartedNodes();
      return results;
    }

    enqueueInitiallyReady();

    await new Promise<void>((resolveAll) => {
      let settled = false;

      const finishIfDone = (): void => {
        if (!settled && results.size === nodes.length) {
          settled = true;
          resolveAll();
        }
      };

      const onOuterAbort = (): void => {
        cancelUnstartedNodes();
        finishIfDone();
      };

      outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

      const executeNode = async (node: TaskNode): Promise<void> => {
        const startedAt = Date.now();
        const maxRetries = node.maxRetries ?? 0;
        const maxAttempts = 1 + maxRetries;
        const depsSnapshot = buildDependencySnapshot(node.id);
        let finalOutcome: AttemptOutcome = {
          ok: false,
          cancelled: false,
          error: `Task "${node.id}" did not execute.`,
        };
        let attemptsUsed = 0;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          if (outerSignal?.aborted) {
            finalOutcome = {
              ok: false,
              cancelled: true,
              error: `Task "${node.id}" was cancelled.`,
            };
            break;
          }

          attemptsUsed = attempt;
          statuses.set(node.id, "running");
          emitLifecycleEvent(
            onEvent,
            node.id,
            "running",
            attempt,
            attempt > 1 ? `Retrying task "${node.id}" (attempt ${attempt}/${maxAttempts}).` : undefined,
          );

          finalOutcome = await runSingleAttempt(node, attempt, depsSnapshot, outerSignal);
          if (finalOutcome.ok || finalOutcome.cancelled) {
            break;
          }

          if (attempt < maxAttempts) {
            const delayMs = Math.min(
              MAX_RETRY_DELAY_MS,
              retryBaseDelayMs * 2 ** (attempt - 1),
            );
            const waited = await waitWithSignal(delayMs, outerSignal);
            if (!waited) {
              finalOutcome = {
                ok: false,
                cancelled: true,
                error: `Task "${node.id}" was cancelled during retry backoff.`,
              };
              break;
            }
          }
        }

        const durationMs = Date.now() - startedAt;
        if (finalOutcome.ok) {
          completedOutputs.set(node.id, finalOutcome.output);
          finalizeNode({
            id: node.id,
            status: "completed",
            attempts: attemptsUsed,
            output: finalOutcome.output,
            durationMs,
          });
          for (const depId of dependentsMap.get(node.id) ?? []) {
            if (statuses.get(depId) !== "pending") {
              continue;
            }
            const nextCount = (remainingDeps.get(depId) ?? 1) - 1;
            remainingDeps.set(depId, nextCount);
            if (nextCount === 0) {
              if (outerSignal?.aborted) {
                finalizeNode({
                  id: depId,
                  status: "cancelled",
                  attempts: 0,
                  error: `Task "${depId}" was cancelled before execution.`,
                  durationMs: 0,
                });
              } else {
                statuses.set(depId, "ready");
                readyQueue.push(depId);
                emitLifecycleEvent(onEvent, depId, "ready", 0);
              }
            }
          }
        } else if (finalOutcome.cancelled) {
          finalizeNode({
            id: node.id,
            status: "cancelled",
            attempts: attemptsUsed,
            error: finalOutcome.error,
            durationMs,
          });
          markDownstreamSkipped(node.id, "cancelled");
        } else {
          finalizeNode({
            id: node.id,
            status: "failed",
            attempts: attemptsUsed,
            error: finalOutcome.error,
            durationMs,
          });
          markDownstreamSkipped(node.id, "failed");
        }

        runningCount -= 1;
        pump();
      };

      const pump = (): void => {
        if (outerSignal?.aborted) {
          cancelUnstartedNodes();
          if (runningCount === 0) {
            outerSignal.removeEventListener("abort", onOuterAbort);
            finishIfDone();
          }
          return;
        }

        while (runningCount < maxConcurrency && readyQueue.length > 0) {
          const nextId = readyQueue.shift();
          if (nextId === undefined) {
            break;
          }
          if (statuses.get(nextId) !== "ready") {
            continue;
          }
          const node = nodeMap.get(nextId);
          if (!node) {
            continue;
          }
          runningCount += 1;
          void executeNode(node);
        }

        if (runningCount === 0 && results.size === nodes.length) {
          outerSignal?.removeEventListener("abort", onOuterAbort);
          finishIfDone();
        }
      };

      pump();
    });

    return results;
  }
}
