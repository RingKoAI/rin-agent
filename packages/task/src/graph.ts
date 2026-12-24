import type { TaskNode } from "./types.ts";

export const DEFAULT_MAX_CONCURRENCY = 4;
export const HARD_MAX_CONCURRENCY = 32;
export const MAX_TASK_NODES = 500;
export const MAX_NODE_RETRIES = 10;

const COLOR_UNVISITED = 0;
const COLOR_VISITING = 1;
const COLOR_VISITED = 2;

function validateNodeConfig(node: TaskNode): string {
  const id = node.id;
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new RangeError("Task node id must be a non-empty string.");
  }
  if (id !== id.trim()) {
    throw new RangeError(`Task node id "${id}" must not contain leading or trailing whitespace.`);
  }
  if (node.maxRetries !== undefined) {
    if (
      !Number.isInteger(node.maxRetries)
      || node.maxRetries < 0
      || node.maxRetries > MAX_NODE_RETRIES
    ) {
      throw new RangeError(
        `Task node "${id}" has invalid maxRetries "${node.maxRetries}". Expected an integer between 0 and ${MAX_NODE_RETRIES}.`,
      );
    }
  }
  if (node.timeoutMs !== undefined) {
    if (!Number.isFinite(node.timeoutMs) || node.timeoutMs <= 0) {
      throw new RangeError(
        `Task node "${id}" has invalid timeoutMs "${node.timeoutMs}". Expected a positive finite number.`,
      );
    }
  }
  return id;
}

/**
 * Validate a task DAG and return node IDs in topological execution order.
 * Rejects empty/duplicate IDs, missing dependencies, oversized graphs, and cycles.
 */
export function validateTaskGraph(nodes: readonly TaskNode[]): string[] {
  if (nodes.length > MAX_TASK_NODES) {
    throw new RangeError(
      `Task graph contains ${nodes.length} nodes, exceeding maximum ${MAX_TASK_NODES}.`,
    );
  }

  const nodeMap = new Map<string, TaskNode>();
  const depsMap = new Map<string, string[]>();

  for (const node of nodes) {
    const id = validateNodeConfig(node);
    if (nodeMap.has(id)) {
      throw new RangeError(`Duplicate task node id "${id}".`);
    }
    nodeMap.set(id, node);
  }

  for (const [id, node] of nodeMap) {
    const rawDeps = node.dependsOn ?? [];
    const seen = new Set<string>();
    const uniqueDeps: string[] = [];
    for (const dep of rawDeps) {
      if (typeof dep !== "string" || dep.trim().length === 0) {
        throw new RangeError(`Task node "${id}" has an empty dependency id.`);
      }
      if (!nodeMap.has(dep)) {
        throw new RangeError(`Task node "${id}" depends on unknown task "${dep}".`);
      }
      if (!seen.has(dep)) {
        seen.add(dep);
        uniqueDeps.push(dep);
      }
    }
    depsMap.set(id, uniqueDeps);
  }

  const colors = new Map<string, number>();
  const stack: string[] = [];
  const order: string[] = [];

  function visit(nodeId: string): void {
    colors.set(nodeId, COLOR_VISITING);
    stack.push(nodeId);

    const deps = depsMap.get(nodeId) ?? [];
    for (const dep of deps) {
      const state = colors.get(dep) ?? COLOR_UNVISITED;
      if (state === COLOR_VISITING) {
        const cycleStart = stack.indexOf(dep);
        const cyclePath = [...stack.slice(cycleStart), dep];
        throw new RangeError(`Dependency cycle detected: ${cyclePath.join(" -> ")}.`);
      }
      if (state === COLOR_UNVISITED) {
        visit(dep);
      }
    }

    stack.pop();
    colors.set(nodeId, COLOR_VISITED);
    order.push(nodeId);
  }

  for (const id of nodeMap.keys()) {
    if ((colors.get(id) ?? COLOR_UNVISITED) === COLOR_UNVISITED) {
      visit(id);
    }
  }

  return order;
}
