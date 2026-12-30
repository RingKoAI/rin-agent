/** Zero-dependency AWS binary Event Stream (application/vnd.amazon.eventstream) frame decoder. */

export const MAX_EVENT_STREAM_FRAME_BYTES = 4 * 1024 * 1024;
const PRELUDE_BYTES = 12;
const TRAILER_CRC_BYTES = 4;
const MIN_FRAME_BYTES = PRELUDE_BYTES + TRAILER_CRC_BYTES;

export interface AwsEventStreamFrame {
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
}

function parseHeaders(bytes: Uint8Array, offset: number, length: number): Record<string, string> {
  const decoder = new TextDecoder("utf-8");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headers: Record<string, string> = {};
  let cursor = offset;
  const end = offset + length;

  while (cursor < end) {
    const nameLen = bytes[cursor] ?? 0;
    cursor += 1;
    if (cursor + nameLen + 1 > end) break;
    const name = decoder.decode(bytes.subarray(cursor, cursor + nameLen));
    cursor += nameLen;

    const valueType = bytes[cursor] ?? 0;
    cursor += 1;

    switch (valueType) {
      case 0: // bool true
        headers[name] = "true";
        break;
      case 1: // bool false
        headers[name] = "false";
        break;
      case 2: // byte
        cursor += 1;
        break;
      case 3: // short
        cursor += 2;
        break;
      case 4: // int
        cursor += 4;
        break;
      case 5: // long
      case 8: // timestamp
        cursor += 8;
        break;
      case 6: { // bytes
        if (cursor + 2 > end) return headers;
        const len = view.getUint16(cursor, false);
        cursor += 2 + len;
        break;
      }
      case 7: { // utf-8 string
        if (cursor + 2 > end) return headers;
        const len = view.getUint16(cursor, false);
        cursor += 2;
        if (cursor + len > end) return headers;
        headers[name] = decoder.decode(bytes.subarray(cursor, cursor + len));
        cursor += len;
        break;
      }
      case 9: // uuid
        cursor += 16;
        break;
      default:
        return headers;
    }
  }
  return headers;
}

/**
 * Decode an AWS Event Stream binary ReadableStream into structured frames.
 */
export async function* parseAwsEventStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<AwsEventStreamFrame> {
  const reader = body.getReader();
  let buffer: Uint8Array<ArrayBufferLike> = new Uint8Array(0);

  const onAbort = (): void => {
    void reader.cancel(signal?.reason);
  };
  if (signal !== undefined) {
    if (signal.aborted) {
      await reader.cancel(signal.reason);
      throw signal.reason instanceof Error ? signal.reason : new Error("Stream aborted.");
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value !== undefined && value.byteLength > 0) {
        const merged = new Uint8Array(buffer.byteLength + value.byteLength);
        merged.set(buffer, 0);
        merged.set(value, buffer.byteLength);
        buffer = merged;
      }

      while (buffer.byteLength >= PRELUDE_BYTES) {
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const totalLength = view.getUint32(0, false);
        const headersLength = view.getUint32(4, false);

        if (totalLength < MIN_FRAME_BYTES || totalLength > MAX_EVENT_STREAM_FRAME_BYTES) {
          throw new RangeError(`Invalid AWS EventStream frame length: ${totalLength}.`);
        }
        if (PRELUDE_BYTES + headersLength + TRAILER_CRC_BYTES > totalLength) {
          throw new RangeError(`Invalid AWS EventStream headers length: ${headersLength}.`);
        }
        if (buffer.byteLength < totalLength) {
          break;
        }

        const frame = buffer.subarray(0, totalLength);
        const headers = parseHeaders(frame, PRELUDE_BYTES, headersLength);
        const payloadStart = PRELUDE_BYTES + headersLength;
        const payloadEnd = totalLength - TRAILER_CRC_BYTES;
        const payload = frame.slice(payloadStart, payloadEnd);

        buffer = buffer.slice(totalLength);
        yield { headers, payload };
      }

      if (done) {
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/** Encode a single AWS EventStream frame (useful for unit testing Bedrock streaming). */
export function encodeAwsEventStreamFrame(
  headers: Readonly<Record<string, string>>,
  payload: Uint8Array | string,
): Uint8Array {
  const encoder = new TextEncoder();
  const payloadBytes = typeof payload === "string" ? encoder.encode(payload) : payload;

  const headerChunks: Uint8Array[] = [];
  let headersLength = 0;
  for (const [name, value] of Object.entries(headers)) {
    const nameBytes = encoder.encode(name);
    const valueBytes = encoder.encode(value);
    const chunk = new Uint8Array(1 + nameBytes.byteLength + 1 + 2 + valueBytes.byteLength);
    const view = new DataView(chunk.buffer);
    chunk[0] = nameBytes.byteLength;
    chunk.set(nameBytes, 1);
    chunk[1 + nameBytes.byteLength] = 7; // utf-8 string
    view.setUint16(2 + nameBytes.byteLength, valueBytes.byteLength, false);
    chunk.set(valueBytes, 4 + nameBytes.byteLength);
    headerChunks.push(chunk);
    headersLength += chunk.byteLength;
  }

  const totalLength = PRELUDE_BYTES + headersLength + payloadBytes.byteLength + TRAILER_CRC_BYTES;
  const frame = new Uint8Array(totalLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLength, false);
  view.setUint32(4, headersLength, false);
  view.setUint32(8, 0, false); // prelude CRC placeholder

  let cursor = PRELUDE_BYTES;
  for (const chunk of headerChunks) {
    frame.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  frame.set(payloadBytes, cursor);
  return frame;
}
