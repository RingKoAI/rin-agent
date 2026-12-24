/**
 * Explicit human shell commands (`!command`): no model call and no approval
 * prompt, but still constrained by permission mode, output bounds and timeout.
 */
import { isCapabilityAllowed, type PermissionMode } from "@ringko-ai/configs";
import { runShellCommand } from "@ringko-ai/tool";

export const LOCAL_SHELL_TIMEOUT_MS = 300_000;
export const MAX_LOCAL_SHELL_COMMAND_CHARS = 8192;

export interface LocalShellOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly truncated: boolean;
}

export interface RunLocalShellOptions {
  readonly command: string;
  readonly workspace: string;
  readonly mode: PermissionMode;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
}

/** Resolve the platform shell invocation without string interpolation. */
export function shellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "win32") {
    return [env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", command];
  }
  return ["/bin/sh", "-c", command];
}

/** Execute one explicit human command in the active workspace. */
export async function runLocalShell(options: RunLocalShellOptions): Promise<LocalShellOutcome> {
  const command = options.command.trim();
  if (command.length === 0) {
    throw new RangeError("Shell command must not be empty.");
  }
  if (command.length > MAX_LOCAL_SHELL_COMMAND_CHARS) {
    throw new RangeError(
      `Shell command exceeds ${MAX_LOCAL_SHELL_COMMAND_CHARS} characters.`,
    );
  }
  if (!isCapabilityAllowed(options.mode, "execute")) {
    throw new Error(`Shell commands are disabled in "${options.mode}" mode.`);
  }
  if (options.signal?.aborted) {
    throw new DOMException("Shell command cancelled.", "AbortError");
  }
  const result = await runShellCommand({
    command: shellInvocation(command, process.platform, options.env ?? process.env),
    cwd: options.workspace,
    timeoutMs: LOCAL_SHELL_TIMEOUT_MS,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return result;
}
