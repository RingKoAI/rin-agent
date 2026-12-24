export const DEFAULT_MAX_LOOP_ITERATIONS = 10;
export const HARD_MAX_LOOP_ITERATIONS = 100;

export interface LoopOptions {
  readonly maxIterations?: number;
  readonly signal?: AbortSignal;
  readonly completionPromise?: string;
}

export interface LoopResult {
  readonly iterations: number;
  readonly completed: boolean;
  readonly cancelled: boolean;
  readonly lastOutput: string;
}

/**
 * Execute an iterative step function with hard iteration bounds, explicit
 * AbortSignal cancellation, and optional completion-promise detection.
 */
export async function runLoop(
  step: (iteration: number) => Promise<string>,
  options: LoopOptions = {},
): Promise<LoopResult> {
  const max = options.maxIterations ?? DEFAULT_MAX_LOOP_ITERATIONS;
  if (!Number.isInteger(max) || max < 1 || max > HARD_MAX_LOOP_ITERATIONS) {
    throw new RangeError(
      `maxIterations must be an integer between 1 and ${HARD_MAX_LOOP_ITERATIONS}.`,
    );
  }
  const marker = options.completionPromise
    ? `<promise>${options.completionPromise}</promise>`
    : undefined;
  let lastOutput = "";
  for (let iteration = 1; iteration <= max; iteration += 1) {
    if (options.signal?.aborted) {
      return { iterations: iteration - 1, completed: false, cancelled: true, lastOutput };
    }
    lastOutput = await step(iteration);
    if (marker && lastOutput.includes(marker)) {
      return { iterations: iteration, completed: true, cancelled: false, lastOutput };
    }
  }
  return { iterations: max, completed: false, cancelled: false, lastOutput };
}
