/**
 * Server-sent synchronization notices for WebUI watchers.
 * Events carry a monotonically increasing revision and optional session id.
 */
export const MAX_SYNC_SUBSCRIBERS = 64;
export const SYNC_HEARTBEAT_MS = 15_000;

export type SyncKind = "session" | "activity" | "config" | "workspace" | "reset";

export interface SyncNotice {
  instance: string;
  revision: number;
  sessionId?: string;
  kind: SyncKind;
}

interface Subscriber {
  send(notice: SyncNotice): void;
  close(): void;
}

export class SyncHub {
  readonly instance: string;
  private currentRevision = 0;
  private readonly subscribers = new Set<Subscriber>();

  constructor(instance: string) {
    this.instance = instance;
  }

  get revision(): number {
    return this.currentRevision;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(kind: SyncKind, sessionId?: string): void {
    this.currentRevision += 1;
    const notice: SyncNotice = {
      instance: this.instance,
      revision: this.currentRevision,
      kind,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
    for (const subscriber of [...this.subscribers]) {
      subscriber.send(notice);
    }
  }

  stream(request: Request): Response {
    if (this.subscribers.size >= MAX_SYNC_SUBSCRIBERS) {
      return new Response(JSON.stringify({ error: "Too many synchronization subscribers." }), {
        status: 503,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    const encoder = new TextEncoder();
    let subscriber: Subscriber | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;

    const cleanup = (closeController: boolean, controller?: ReadableStreamDefaultController<Uint8Array>) => {
      if (closed) return;
      closed = true;
      if (heartbeat !== undefined) clearInterval(heartbeat);
      if (subscriber !== undefined) this.subscribers.delete(subscriber);
      request.signal.removeEventListener("abort", onAbort);
      if (closeController && controller !== undefined) {
        try {
          controller.close();
        } catch {
          // Controller already closed.
        }
      }
    };

    let activeController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const onAbort = () => cleanup(true, activeController);

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        activeController = controller;
        const write = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup(false);
          }
        };
        subscriber = {
          send: (notice) => write(`event: sync\ndata: ${JSON.stringify(notice)}\n\n`),
          close: () => cleanup(true, controller),
        };
        this.subscribers.add(subscriber);
        subscriber.send({ instance: this.instance, revision: this.currentRevision, kind: "reset" });
        heartbeat = setInterval(() => write(": heartbeat\n\n"), SYNC_HEARTBEAT_MS);
        heartbeat.unref?.();
        request.signal.addEventListener("abort", onAbort, { once: true });
        if (request.signal.aborted) onAbort();
      },
      cancel: () => cleanup(false),
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }
}
