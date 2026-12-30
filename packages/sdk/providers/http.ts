/** Safe HTTP helpers with URL/header validation, retries, and bounded error redaction. */

import { ProviderHttpError } from "./types.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_ERROR_BODY_BYTES = 4096;

const BASE_RETRY_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 5_000;
const MAX_ERROR_SUMMARY_CHARS = 512;
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const VALID_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /AWS4-HMAC-SHA256\s+Credential=[^\r\n]+/gi,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{12,}\b/g,
  /("(?:api_?key|access_?token|refresh_?token|client_?secret|secret_?access_?key|session_?token|authorization|x-api-key|x-goog-api-key|x-amz-security-token)"\s*:\s*")[^"]*"/gi,
  /((?:api_?key|access_?token|refresh_?token|client_?secret|Signature)=)[^&\s]+/gi,
];

export interface ProviderFetchInit extends RequestInit {
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1"
    || normalized === "localhost"
    || normalized === "[::1]"
    || normalized === "::1"
  );
}

/**
 * Validate an endpoint URL.
 * Allows https anywhere and http only on loopback hosts.
 * Rejects embedded credentials and unsupported URL schemes.
 */
export function validateEndpointUrl(rawUrl: string): string {
  if (rawUrl.length === 0 || /[\r\n\0]/.test(rawUrl)) {
    throw new RangeError("Endpoint URL must be non-empty and free of control characters.");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RangeError("Endpoint URL is malformed.");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RangeError("Endpoint URL must not contain embedded credentials.");
  }
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
    return parsed.toString();
  }
  throw new RangeError(`Unsupported endpoint URL scheme "${parsed.protocol}" for host "${parsed.hostname}".`);
}

/** Reject CR, LF, and NUL bytes in HTTP header values to prevent header injection. */
export function validateHeaderValue(name: string, value: string): string {
  if (name.length === 0 || !VALID_HEADER_NAME_PATTERN.test(name)) {
    throw new RangeError("HTTP header name contains invalid characters.");
  }
  if (value.includes("\r") || value.includes("\n") || value.includes("\0")) {
    throw new RangeError(`HTTP header "${name}" contains forbidden control characters.`);
  }
  return value;
}

/** Validate a base URL and strip trailing slashes. */
export function normalizeBaseUrl(baseUrl: string): string {
  const validated = validateEndpointUrl(baseUrl.trim());
  const parsed = new URL(validated);
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new RangeError("Provider base URL must not contain query parameters or fragments.");
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/+$/, "");
}

/** Safely join a validated base URL with a relative endpoint path. */
export function joinEndpoint(baseUrl: string, path: string): string {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  if (path.includes("\r") || path.includes("\n") || path.includes("\0")) {
    throw new RangeError("Endpoint path contains forbidden control characters.");
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const pathWithoutQuery = normalizedPath.split("?")[0] ?? normalizedPath;
  const segments = pathWithoutQuery.split("/");
  if (segments.includes("..")) {
    throw new RangeError("Endpoint path must not contain traversal segments.");
  }
  return validateEndpointUrl(`${normalizedBase}${normalizedPath}`);
}

function validateHeaders(headersInit?: HeadersInit): Headers {
  const result = new Headers();
  if (headersInit === undefined) {
    return result;
  }
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, name) => {
      result.set(name, validateHeaderValue(name, value));
    });
    return result;
  }
  if (Array.isArray(headersInit)) {
    for (const [name, value] of headersInit) {
      result.append(name, validateHeaderValue(name, value));
    }
    return result;
  }
  for (const [name, value] of Object.entries(headersInit)) {
    result.set(name, validateHeaderValue(name, value));
  }
  return result;
}

function stripControlChars(input: string): string {
  let result = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      result += " ";
    } else {
      result += input[i] ?? "";
    }
  }
  return result;
}

export function sanitizeErrorText(raw: string): string {
  let cleaned = raw;
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, (match, prefix?: string) => {
      if (prefix !== undefined && match.startsWith(prefix)) {
        return match.endsWith('"') ? `${prefix}[REDACTED]"` : `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  cleaned = stripControlChars(cleaned).replace(/\s+/g, " ").trim();
  if (cleaned.length > MAX_ERROR_SUMMARY_CHARS) {
    return `${cleaned.slice(0, MAX_ERROR_SUMMARY_CHARS)}...`;
  }
  return cleaned;
}

async function readBoundedErrorBody(response: Response): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { value, done } = await reader.read();
      if (done || value === undefined) break;
      const remaining = MAX_ERROR_BODY_BYTES - total;
      const slice = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.length;
      if (value.length > remaining) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    return "";
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return "";
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return sanitizeErrorText(new TextDecoder("utf-8").decode(merged));
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (headerValue === null) return undefined;
  const trimmed = headerValue.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return undefined;
  }
  return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS);
}

function computeRetryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfter = parseRetryAfterMs(retryAfterHeader);
  if (retryAfter !== undefined) {
    return retryAfter;
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function linkAbortSignals(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException(`Provider request timed out after ${timeoutMs}ms.`, "TimeoutError"));
  }, timeoutMs);

  const onCallerAbort = (): void => {
    const reason: unknown = callerSignal?.reason;
    controller.abort(reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError"));
  };

  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/**
 * Perform a validated HTTP request with timeout linking, bounded retries on
 * transient upstream status codes, and safe redacted error reporting.
 */
export async function providerFetch(
  url: string,
  init: ProviderFetchInit = {},
): Promise<Response> {
  const validatedUrl = validateEndpointUrl(url);
  const headers = validateHeaders(init.headers);
  const timeoutMs = init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxRetries = Math.max(0, Math.floor(init.maxRetries ?? DEFAULT_MAX_RETRIES));

  const {
    timeoutMs: _timeoutMs,
    maxRetries: _maxRetries,
    headers: _headers,
    signal: callerSignal,
    redirect,
    ...fetchInit
  } = init;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const linked = linkAbortSignals(callerSignal, timeoutMs);
    let response: Response;
    try {
      response = await fetch(validatedUrl, {
        ...fetchInit,
        headers,
        signal: linked.signal,
        redirect: redirect ?? "error",
      });
    } catch (error) {
      linked.cleanup();
      if (callerSignal?.aborted) {
        throw error;
      }
      if (attempt < maxRetries) {
        await sleepAbortable(computeRetryDelayMs(attempt, null), callerSignal ?? undefined);
        continue;
      }
      const message = error instanceof Error ? sanitizeErrorText(error.message) : "Network request failed.";
      throw new ProviderHttpError(`Provider request failed: ${message}`, 0, { cause: error });
    } finally {
      linked.cleanup();
    }

    if (response.ok) {
      return response;
    }

    if (RETRYABLE_STATUS_CODES.has(response.status) && attempt < maxRetries) {
      const retryAfterHeader = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => {});
      await sleepAbortable(computeRetryDelayMs(attempt, retryAfterHeader), callerSignal ?? undefined);
      continue;
    }

    const detail = await readBoundedErrorBody(response);
    const suffix = detail.length > 0 ? `: ${detail}` : "";
    throw new ProviderHttpError(`Provider HTTP ${response.status}${suffix}`, response.status);
  }

  throw new ProviderHttpError("Provider request exhausted retry attempts.", 0);
}
