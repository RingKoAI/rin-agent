/**
 * Shared HTTP helpers for the WebUI backend.
 */
import { MAX_HTTP_BODY_BYTES, isPlainRecord } from "./protocol.ts";

export function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

export function encodeSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export type JsonBodyResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response };

export async function readJsonBody(request: Request): Promise<JsonBodyResult> {
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_HTTP_BODY_BYTES) {
      return { ok: false, response: json({ error: "Request body exceeds maximum allowed size." }, 413) };
    }
  }

  let totalBytes = 0;
  const chunks: Uint8Array[] = [];
  const reader = request.body?.getReader();
  if (!reader) {
    return { ok: true, data: {} };
  }
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_HTTP_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, response: json({ error: "Request body exceeds maximum allowed size." }, 413) };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, response: json({ error: "Failed to read request body." }, 400) };
  }
  if (totalBytes === 0) {
    return { ok: true, data: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON request body." }, 400) };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, response: json({ error: "Request body must be a JSON object." }, 400) };
  }
  return { ok: true, data: parsed };
}
