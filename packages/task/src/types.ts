export type TaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export interface TaskExecutionContext {
  readonly signal: AbortSignal;
  readonly attempt: number;
  readonly results: ReadonlyMap<string, unknown>;
}

export interface TaskNode<TOutput = unknown> {
  readonly id: string;
  readonly title: string;
  readonly dependsOn?: readonly string[];
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
  run(ctx: TaskExecutionContext): Promise<TOutput>;
}

export interface TaskNodeResult {
  readonly id: string;
  readonly status: TaskStatus;
  readonly attempts: number;
  readonly output?: unknown;
  readonly error?: string;
  readonly durationMs: number;
}

export interface TaskGraphEvent {
  readonly timestamp: string;
  readonly nodeId: string;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly message?: string;
}

export interface TaskSchedulerOptions {
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly retryBaseDelayMs?: number;
  readonly onEvent?: (event: TaskGraphEvent) => void;
}
