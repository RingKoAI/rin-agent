import { killProcessTreeAsync, readStreamBounded } from "../process.ts";
import type { ToolDefinition, ToolResult } from "../registry.ts";

export const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
export const MAX_SHELL_OUTPUT_BYTES = 256 * 1024;

export interface ShellRunOptions {
  readonly command: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
}

export interface ShellRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly truncated: boolean;
}

/**
 * Execute a command argument array directly (no shell string concatenation)
 * with windowsHide, bounded output, AbortSignal, and async tree kill on timeout.
 */
export async function runShellCommand(options: ShellRunOptions): Promise<ShellRunResult> {
  if (options.command.length === 0 || !options.command[0]?.trim()) {
    throw new RangeError("Shell command argument array must not be empty.");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const maxBytes = options.maxOutputBytes ?? MAX_SHELL_OUTPUT_BYTES;
  if (options.signal?.aborted) {
    return { exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: true, truncated: false };
  }

  const proc = Bun.spawn([...options.command], {
    cwd: options.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });

  let timedOut = false;
  let cancelled = false;
  const killOnce = (): void => {
    void killProcessTreeAsync(proc.pid);
  };
  const onAbort = (): void => {
    cancelled = true;
    killOnce();
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killOnce();
  }, timeoutMs);
  timer.unref?.();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdoutResult, stderrResult, exitCode] = await Promise.all([
      readStreamBounded(proc.stdout, maxBytes),
      readStreamBounded(proc.stderr, maxBytes),
      proc.exited,
    ]);
    return {
      exitCode: timedOut || cancelled ? null : exitCode,
      stdout: stdoutResult.text,
      stderr: stderrResult.text,
      timedOut,
      cancelled,
      truncated: stdoutResult.truncated || stderrResult.truncated,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export interface ShellToolInput {
  readonly command: readonly string[];
  readonly timeoutMs?: number;
}

export const shellTool: ToolDefinition<ShellToolInput> = {
  name: "shell_exec",
  description: "Execute a command argument array in the workspace with timeout and bounded output.",
  riskLevel: "execute",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "array", items: { type: "string" } },
      timeoutMs: { type: "number" },
    },
    required: ["command"],
  },
  async execute(input, ctx): Promise<ToolResult> {
    const result = await runShellCommand({
      command: input.command,
      cwd: ctx.workspace,
      timeoutMs: input.timeoutMs,
      signal: ctx.signal,
    });
    const combined = [result.stdout, result.stderr].filter(Boolean).join("\n");
    if (result.cancelled) return { ok: false, output: combined, error: "Command cancelled.", data: result };
    if (result.timedOut) return { ok: false, output: combined, error: "Command timed out.", data: result };
    return { ok: result.exitCode === 0, output: combined, data: result };
  },
};
