/** Manual WHATWG-compatible Server-Sent Events parser with strict line size bounds. */

export const MAX_SSE_LINE_BYTES = 1024 * 1024;

const LF_BYTE = 0x0a;
const CR_BYTE = 0x0d;

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly id?: string;
}

function createAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.length === 0) return second;
  if (second.length === 0) return first;
  const merged = new Uint8Array(first.length + second.length);
  merged.set(first, 0);
  merged.set(second, first.length);
  return merged;
}

function stripTrailingCr(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 0 && bytes[bytes.length - 1] === CR_BYTE) {
    return bytes.subarray(0, bytes.length - 1);
  }
  return bytes;
}

function assertLineSize(byteLength: number): void {
  if (byteLength > MAX_SSE_LINE_BYTES) {
    throw new RangeError(`SSE line exceeds maximum allowed size of ${MAX_SSE_LINE_BYTES} bytes.`);
  }
}

interface SseState {
  eventName?: string;
  eventId?: string;
  dataLines: string[];
  hasData: boolean;
}

function processLine(line: string, state: SseState): SseEvent | undefined {
  if (line.length === 0) {
    if (!state.hasData) {
      state.eventName = undefined;
      state.eventId = undefined;
      return undefined;
    }
    const dispatched: SseEvent = {
      ...(state.eventName !== undefined ? { event: state.eventName } : {}),
      ...(state.eventId !== undefined ? { id: state.eventId } : {}),
      data: state.dataLines.join("\n"),
    };
    state.eventName = undefined;
    state.eventId = undefined;
    state.dataLines = [];
    state.hasData = false;
    return dispatched;
  }

  // Ignore SSE comment lines.
  if (line.startsWith(":")) {
    return undefined;
  }

  const colonIndex = line.indexOf(":");
  const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
  let value = colonIndex === -1 ? "" : line.slice(colonIndex + 1);
  if (value.startsWith(" ")) {
    value = value.slice(1);
  }

  switch (field) {
    case "data":
      state.dataLines.push(value);
      state.hasData = true;
      break;
    case "event":
      state.eventName = value;
      break;
    case "id":
      if (!value.includes("\0")) {
        state.eventId = value;
      }
      break;
    default:
      break;
  }

  return undefined;
}

/**
 * Parse a byte stream into SSE events.
 * Supports CRLF and LF line endings, comments, multi-line data fields, EOF flush,
 * bounded line sizes, and clean cancellation on abort or early generator return.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  if (signal?.aborted) {
    await stream.cancel().catch(() => {});
    throw createAbortError(signal);
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  const state: SseState = { dataLines: [], hasData: false };
  let pending: Uint8Array = new Uint8Array(0);
  let completed = false;

  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }

      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }

      if (done) {
        completed = true;
        break;
      }

      if (value === undefined || value.length === 0) {
        continue;
      }

      let offset = 0;
      while (offset < value.length) {
        const lfIndex = value.indexOf(LF_BYTE, offset);
        if (lfIndex === -1) {
          const remainder = value.subarray(offset);
          const nextLength = pending.length + remainder.length;
          // Allow one extra byte solely for a trailing CR before the upcoming LF.
          if (nextLength > MAX_SSE_LINE_BYTES + 1) {
            assertLineSize(nextLength);
          }
          pending = concatBytes(pending, remainder);
          break;
        }

        const chunkPart = value.subarray(offset, lfIndex);
        const lineBytes = stripTrailingCr(concatBytes(pending, chunkPart));
        pending = new Uint8Array(0);
        assertLineSize(lineBytes.length);

        const decodedLine = decoder.decode(lineBytes);
        const event = processLine(decodedLine, state);
        if (event !== undefined) {
          yield event;
        }
        offset = lfIndex + 1;
      }
    }

    if (pending.length > 0) {
      const trailingBytes = stripTrailingCr(pending);
      pending = new Uint8Array(0);
      assertLineSize(trailingBytes.length);
      const trailingEvent = processLine(decoder.decode(trailingBytes), state);
      if (trailingEvent !== undefined) {
        yield trailingEvent;
      }
    }

    const flushed = processLine("", state);
    if (flushed !== undefined) {
      yield flushed;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
