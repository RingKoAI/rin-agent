const IS_WINDOWS = process.platform === "win32";
const TREE_KILL_TIMEOUT_MS = 5_000;

async function runKillCommand(command: string[]): Promise<boolean> {
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    proc = Bun.spawn(command, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    const exited = await Promise.race([
      proc.exited.then((code) => code === 0),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          try { proc?.kill(); } catch { /* already gone */ }
          resolve(false);
        }, TREE_KILL_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return exited;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Terminate a child process tree asynchronously without blocking the event
 * loop. Safe for request handlers and async runtime shutdown paths.
 */
export async function killProcessTreeAsync(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (IS_WINDOWS) {
    const killed = await runKillCommand(["taskkill.exe", "/PID", String(pid), "/T", "/F"]);
    if (!killed) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/** Read up to maxBytes from a ReadableStream without unbounded buffering. */
export async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let truncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const remaining = maxBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        continue;
      }
      if (value.byteLength > remaining) {
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytes = maxBytes;
        truncated = true;
      } else {
        text += decoder.decode(value, { stream: true });
        bytes += value.byteLength;
      }
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, truncated };
}
