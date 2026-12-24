/** Manual OAuth2 PKCE, loopback callback server, and form-encoded token exchange. */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { providerFetch } from "./http.ts";
import { isRecord } from "./types.ts";

export const DEFAULT_OAUTH_CALLBACK_PATH = "/auth/callback";
export const DEFAULT_OAUTH_TIMEOUT_MS = 120_000;
const DEFAULT_TOKEN_EXPIRY_SECONDS = 3600;
const MAX_OAUTH_ERROR_CODE_CHARS = 64;

const SUCCESS_HTML =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Sign-in Complete</title></head>"
  + "<body><h1>Authentication complete</h1><p>You may close this window and return to Rin Agent.</p></body></html>";

const ERROR_HTML =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Sign-in Failed</title></head>"
  + "<body><h1>Authentication failed</h1><p>Please return to Rin Agent and try again.</p></body></html>";

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
  readonly method: "S256";
}

export interface OAuthTokenResponse {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
  readonly accountId?: string;
  readonly login?: string;
}

export interface LoopbackCallbackOptions {
  readonly expectedState: string;
  readonly callbackPath?: string;
  readonly timeoutMs?: number;
  readonly port?: number;
  readonly signal?: AbortSignal;
}

export interface LoopbackCallbackServer {
  readonly redirectUri: string;
  readonly waitForCode: Promise<string>;
  close(): Promise<void>;
}

export interface OAuthFormTokenOptions {
  readonly tokenUrl: string;
  readonly params: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export function generatePkcePair(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

export function generateOAuthState(): string {
  return randomBytes(24).toString("base64url");
}

function timingSafeEqualString(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

function sanitizeOAuthErrorCode(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, MAX_OAUTH_ERROR_CODE_CHARS);
  return cleaned.length > 0 ? cleaned : "oauth_error";
}

function sendFixedHtml(res: ServerResponse, statusCode: number, body: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
  });
  res.end(body);
}

function normalizeCallbackPath(rawPath?: string): string {
  const candidate = rawPath ?? DEFAULT_OAUTH_CALLBACK_PATH;
  if (candidate.length === 0 || candidate.includes("\0") || candidate.includes("\r") || candidate.includes("\n")) {
    throw new RangeError("OAuth callback path is invalid.");
  }
  return candidate.startsWith("/") ? candidate : `/${candidate}`;
}

/**
 * Start a single-use OAuth2 loopback callback server bound strictly to 127.0.0.1.
 * Validates exact path and constant-time state, never reflects untrusted query strings,
 * and shuts down automatically on receipt, error, timeout, abort, or explicit close.
 */
export async function startLoopbackCallbackServer(
  options: LoopbackCallbackOptions,
): Promise<LoopbackCallbackServer> {
  if (options.expectedState.length === 0) {
    throw new RangeError("OAuth expectedState must not be empty.");
  }
  const callbackPath = normalizeCallbackPath(options.callbackPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const requestedPort = options.port ?? 0;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError("OAuth loopback port must be an integer between 0 and 65535.");
  }

  if (options.signal?.aborted) {
    const reason: unknown = options.signal.reason;
    throw reason instanceof Error ? reason : new DOMException("OAuth flow aborted.", "AbortError");
  }

  let settled = false;
  let closePromise: Promise<void> | undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;

  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Avoid unhandled rejection warnings if the caller closes the server before awaiting waitForCode.
  void waitForCode.catch(() => {});

  const server = createServer();

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    options.signal?.removeEventListener("abort", onAbort);
    closePromise = new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    return closePromise;
  };

  const settleError = (error: Error): void => {
    if (settled) return;
    settled = true;
    rejectCode(error);
    void close();
  };

  const settleSuccess = (code: string): void => {
    if (settled) return;
    settled = true;
    resolveCode(code);
    void close();
  };

  const onAbort = (): void => {
    const reason: unknown = options.signal?.reason;
    const error = reason instanceof Error ? reason : new DOMException("OAuth flow aborted.", "AbortError");
    settleError(error);
  };

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "GET") {
      sendFixedHtml(res, 405, ERROR_HTML);
      return;
    }

    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendFixedHtml(res, 400, ERROR_HTML);
      return;
    }

    if (requestUrl.pathname !== callbackPath) {
      sendFixedHtml(res, 404, ERROR_HTML);
      return;
    }

    const receivedState = requestUrl.searchParams.get("state");
    if (receivedState === null || !timingSafeEqualString(receivedState, options.expectedState)) {
      sendFixedHtml(res, 400, ERROR_HTML);
      settleError(new Error("OAuth callback state verification failed."));
      return;
    }

    const oauthError = requestUrl.searchParams.get("error");
    if (oauthError !== null) {
      sendFixedHtml(res, 400, ERROR_HTML);
      settleError(new Error(`OAuth authorization failed: ${sanitizeOAuthErrorCode(oauthError)}.`));
      return;
    }

    const code = requestUrl.searchParams.get("code");
    if (code === null || code.length === 0) {
      sendFixedHtml(res, 400, ERROR_HTML);
      settleError(new Error("OAuth callback did not contain an authorization code."));
      return;
    }

    sendFixedHtml(res, 200, SUCCESS_HTML);
    settleSuccess(code);
  });

  if (options.signal?.aborted) {
    onAbort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (address === null) {
    await close();
    throw new Error("OAuth loopback server failed to bind an address.");
  }

  if (!settled) {
    timeoutHandle = setTimeout(() => {
      settleError(new Error(`OAuth callback timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
  }

  return {
    redirectUri: `http://127.0.0.1:${address.port}${callbackPath}`,
    waitForCode,
    close: async () => {
      if (!settled) {
        settled = true;
        rejectCode(new Error("OAuth loopback server closed before callback."));
      }
      await close();
    },
  };
}

/** Exchange an OAuth2 authorization code or refresh token using form-encoded POST. */
export async function exchangeOAuthFormToken(
  options: OAuthFormTokenOptions,
): Promise<OAuthTokenResponse> {
  const body = new URLSearchParams(options.params).toString();
  const response = await providerFetch(options.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json",
    },
    body,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    maxRetries: 0,
  });

  const payload: unknown = await response.json();
  if (!isRecord(payload)) {
    throw new Error("OAuth token endpoint returned an invalid payload.");
  }

  const accessToken = payload["access_token"];
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("OAuth token endpoint did not return an access token.");
  }

  const refreshToken = typeof payload["refresh_token"] === "string" ? payload["refresh_token"] : "";
  const rawExpiresIn = payload["expires_in"];
  const expiresInSeconds =
    typeof rawExpiresIn === "number" && Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
      ? rawExpiresIn
      : DEFAULT_TOKEN_EXPIRY_SECONDS;
  const accountId = typeof payload["account_id"] === "string" ? payload["account_id"] : undefined;
  const login = typeof payload["login"] === "string" ? payload["login"] : undefined;

  return {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresInSeconds * 1000,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(login !== undefined ? { login } : {}),
  };
}
