import { randomUUID } from "node:crypto";
import { killProcessTreeAsync } from "../process.ts";

export const MAX_TERMINAL_SESSIONS = 16;

export interface TerminalSessionInfo {
  readonly id: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly pid: number;
  readonly exited: boolean;
  readonly exitCode: number | null;
}

interface InternalSession {
  readonly id: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly proc: ReturnType<typeof Bun.spawn>;
  exited: boolean;
  exitCode: number | null;
}

export class TerminalManager {
  private readonly sessions = new Map<string, InternalSession>();

  start(command: readonly string[], cwd: string): TerminalSessionInfo {
    if (command.length === 0 || !command[0]?.trim()) {
      throw new RangeError("Terminal command argument array must not be empty.");
    }
    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      throw new Error(`Maximum of ${MAX_TERMINAL_SESSIONS} terminal sessions reached.`);
    }
    const id = randomUUID();
    const proc = Bun.spawn([...command], {
      cwd,
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
      windowsHide: true,
    });
    const session: InternalSession = {
      id,
      command: [...command],
      cwd,
      proc,
      exited: false,
      exitCode: null,
    };
    this.sessions.set(id, session);
    void proc.exited.then((code) => {
      session.exited = true;
      session.exitCode = code;
    });
    return this.toInfo(session);
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map((session) => this.toInfo(session));
  }

  async stop(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (!session.exited) {
      await killProcessTreeAsync(session.proc.pid);
    }
    this.sessions.delete(id);
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stop(id)));
  }

  private toInfo(session: InternalSession): TerminalSessionInfo {
    return {
      id: session.id,
      command: session.command,
      cwd: session.cwd,
      pid: session.proc.pid,
      exited: session.exited,
      exitCode: session.exitCode,
    };
  }
}
