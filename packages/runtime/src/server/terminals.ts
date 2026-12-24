/**
 * WebSocket-backed interactive shell sessions for the WebUI terminal panel.
 * Processes are spawned directly (never through a shell string) with bounded
 * output buffering, explicit dispose, and async tree termination.
 */
import { randomUUID } from "node:crypto";
import { killProcessTreeAsync } from "@ringko-ai/tool";
import { MAX_TERMINAL_SESSIONS } from "./protocol.ts";

const MAX_BUFFER_CHARS = 262_144;
const MIN_DIMENSION = 1;
const MAX_DIMENSION = 1000;

export interface TerminalSocketData {
  terminalId: string;
}

export interface TerminalWebSocket {
  readonly data: TerminalSocketData;
  send(data: string): number;
  close(code?: number, reason?: string): void;
}

interface TerminalSession {
  readonly id: string;
  readonly proc: ReturnType<typeof Bun.spawn>;
  socket: TerminalWebSocket | undefined;
  exited: boolean;
  exitCode: number | null;
  buffer: string;
  pumpStarted: boolean;
  disposed: boolean;
  cols: number;
  rows: number;
}

class TerminalError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "TerminalError";
    this.status = status;
  }
}

function shellCommand(): string[] {
  if (process.platform === "win32") {
    const comspec = process.env.ComSpec?.trim();
    return [comspec !== undefined && comspec.length > 0 ? comspec : "cmd.exe"];
  }
  const shell = process.env.SHELL?.trim();
  return [shell !== undefined && shell.length > 0 ? shell : "/bin/sh"];
}

function validateDimension(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_DIMENSION || value > MAX_DIMENSION) {
    throw new TerminalError("Terminal dimensions must be integers between 1 and 1000.", 400);
  }
  return value;
}

export class TerminalSessions {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly workspace: string;

  constructor(workspace: string) {
    this.workspace = workspace;
  }

  get count(): number {
    let active = 0;
    for (const session of this.sessions.values()) {
      if (!session.exited) active += 1;
    }
    return active;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  create(rawCols: unknown, rawRows: unknown): { id: string } {
    const cols = validateDimension(rawCols);
    const rows = validateDimension(rawRows);
    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      for (const [id, session] of [...this.sessions.entries()]) {
        if (session.exited) this.sessions.delete(id);
      }
    }
    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      throw new TerminalError(`Maximum of ${MAX_TERMINAL_SESSIONS} terminal sessions reached.`, 429);
    }
    const command = shellCommand();
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(command, {
        cwd: this.workspace,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: process.env,
        windowsHide: true,
      });
    } catch (error) {
      throw new TerminalError(
        error instanceof Error && error.message.length > 0 ? `Cannot start terminal: ${error.message}` : "Cannot start terminal.",
        500,
      );
    }
    const id = randomUUID();
    const session: TerminalSession = {
      id,
      proc,
      socket: undefined,
      exited: false,
      exitCode: null,
      buffer: "",
      pumpStarted: false,
      disposed: false,
      cols,
      rows,
    };
    this.sessions.set(id, session);
    this.startPumps(session);
    return { id };
  }

  private output(session: TerminalSession, text: string): void {
    if (session.disposed || text.length === 0) return;
    if (session.socket !== undefined) {
      try {
        session.socket.send(JSON.stringify({ type: "output", data: text }));
        return;
      } catch {
        session.socket = undefined;
      }
    }
    session.buffer += text;
    if (session.buffer.length > MAX_BUFFER_CHARS) {
      session.buffer = session.buffer.slice(session.buffer.length - MAX_BUFFER_CHARS);
    }
  }

  private startPumps(session: TerminalSession): void {
    if (session.pumpStarted) return;
    session.pumpStarted = true;
    const pump = async (stream: ReadableStream<Uint8Array> | undefined): Promise<void> => {
      if (stream === undefined) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (!session.disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          this.output(session, text);
        }
        const tail = decoder.decode();
        if (tail.length > 0) this.output(session, tail);
      } catch {
        // Stream closed by process exit or dispose.
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Already released.
        }
      }
    };
    void pump(session.proc.stdout as ReadableStream<Uint8Array> | undefined);
    void pump(session.proc.stderr as ReadableStream<Uint8Array> | undefined);
    void session.proc.exited.then((code) => {
      session.exited = true;
      session.exitCode = code;
      if (session.disposed) return;
      const socket = session.socket;
      if (socket !== undefined) {
        try {
          socket.send(JSON.stringify({ type: "exit", exitCode: code }));
        } catch {
          // Socket already gone.
        }
      }
    });
  }

  attachSocket(id: string, socket: TerminalWebSocket): void {
    const session = this.sessions.get(id);
    if (session === undefined || session.exited || session.disposed) {
      throw new TerminalError("Terminal session is unavailable.", 404);
    }
    if (session.socket !== undefined) {
      throw new TerminalError("Terminal session already has a socket.", 409);
    }
    session.socket = socket;
    if (session.buffer.length > 0) {
      const buffered = session.buffer;
      session.buffer = "";
      try {
        socket.send(JSON.stringify({ type: "output", data: buffered }));
      } catch {
        session.socket = undefined;
      }
    }
  }

  handleMessage(socket: TerminalWebSocket, raw: string | Uint8Array): void {
    const id = socket.data.terminalId;
    const session = this.sessions.get(id);
    if (session === undefined) return;
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;
    if (record.type === "input" && typeof record.data === "string") {
      this.write(session, record.data);
    } else if (record.type === "resize") {
      if (
        typeof record.cols === "number"
        && Number.isInteger(record.cols)
        && record.cols >= MIN_DIMENSION
        && record.cols <= MAX_DIMENSION
        && typeof record.rows === "number"
        && Number.isInteger(record.rows)
        && record.rows >= MIN_DIMENSION
        && record.rows <= MAX_DIMENSION
      ) {
        session.cols = record.cols;
        session.rows = record.rows;
      }
    } else if (record.type === "dispose") {
      void this.dispose(id);
    }
  }

  private write(session: TerminalSession, data: string): void {
    if (session.exited || session.disposed) return;
    const stdin = session.proc.stdin as { write?: (chunk: string) => unknown; flush?: () => unknown } | undefined;
    if (stdin === undefined || typeof stdin.write !== "function") return;
    try {
      stdin.write(data);
      stdin.flush?.();
    } catch {
      // Process may have exited between checks.
    }
  }

  handleSocketClose(socket: TerminalWebSocket): void {
    const id = socket.data.terminalId;
    const session = this.sessions.get(id);
    if (session !== undefined && session.socket === socket) {
      session.socket = undefined;
      void this.dispose(id);
    }
  }

  async dispose(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (session === undefined) return false;
    this.sessions.delete(id);
    session.disposed = true;
    const socket = session.socket;
    session.socket = undefined;
    if (socket !== undefined) {
      try {
        socket.close(1000, "disposed");
      } catch {
        // Already closed.
      }
    }
    if (!session.exited) {
      try {
        await killProcessTreeAsync(session.proc.pid);
      } catch {
        // Process already gone.
      }
    }
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.dispose(id)));
  }
}

export { TerminalError };
