import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_THINKING_LEVEL,
  claimBackendRegistration,
  listBackendRegistrations,
  localBackendOrigin,
  removeBackendRegistration,
  type BackendRegistration,
} from "@ringko-ai/configs";
import { AgentHarness, createAgentHarness, type HarnessOptions } from "./harness.ts";
import { MAX_HTTP_BODY_BYTES, errorMessageOf } from "./server/protocol.ts";
import { SyncHub } from "./server/sync-hub.ts";
import { TerminalSessions, type TerminalSocketData, type TerminalWebSocket } from "./server/terminals.ts";
import { loadWebPreferences } from "./server/web-prefs.ts";
import { handleApiRequest } from "./server/routes.ts";
import type { AttachedClient, ServerContext } from "./server/context.ts";
import { createSwarmAutoWakeController, type SwarmAutoWakeController } from "./server/swarm-auto-wake.ts";

export const BACKEND_PROTOCOL_VERSION = 1 as const;
export const MAX_REQUEST_BODY_BYTES = MAX_HTTP_BODY_BYTES;
const LOOPBACK_HOST = "127.0.0.1";
const ALLOWED_ORIGIN_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export type { AttachedClient };
export type AttachedClientKind = AttachedClient["kind"];

export interface BackendServerOptions extends HarnessOptions {
  readonly harness?: AgentHarness;
  readonly port?: number;
  readonly configPath?: string;
  readonly authToken?: string;
  readonly webuiEnabled?: boolean;
  readonly webuiDir?: string;
  readonly instance?: string;
}

export interface BackendServer {
  readonly url: string;
  readonly port: number;
  readonly instance: string;
  readonly registration: BackendRegistration;
  readonly harness: AgentHarness;
  stop(): Promise<void>;
}

export interface StopRemoteBackendOptions {
  readonly authToken?: string;
  readonly timeoutMs?: number;
}

export interface StopRemoteBackendResult {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackOrigin(originHeader: string): boolean {
  try {
    const parsed = new URL(originHeader);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return ALLOWED_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isLoopbackHostHeader(hostHeader: string): boolean {
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return ALLOWED_ORIGIN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function matchesBearerToken(authHeader: string | null, expectedToken: string): boolean {
  if (authHeader === null || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length);
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (expectedBuf.byteLength !== providedBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

const STATIC_MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json; charset=utf-8",
});

function isContainedPath(canonicalRoot: string, candidate: string): boolean {
  const rel = relative(canonicalRoot, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveWebUiRoot(rawDir: string | undefined): string | undefined {
  if (!rawDir) {
    return undefined;
  }
  const indexCandidate = join(resolve(rawDir), "index.html");
  if (!existsSync(indexCandidate)) {
    return undefined;
  }
  try {
    return realpathSync(resolve(rawDir));
  } catch {
    return undefined;
  }
}

function serveStaticWebUi(canonicalRoot: string, rawPathname: string): Response {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPathname);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return new Response("Bad Request", { status: 400 });
  }

  const trimmed = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const segments = trimmed.split("/").filter((part) => part.length > 0);
  if (segments.some((part) => part === "..")) {
    return new Response("Forbidden", { status: 403 });
  }

  const safeRelative = segments.length === 0 ? "index.html" : segments.join("/");
  const candidate = resolve(canonicalRoot, safeRelative);
  if (!isContainedPath(canonicalRoot, candidate)) {
    return new Response("Forbidden", { status: 403 });
  }

  const sendFile = (filePath: string, isIndex: boolean): Response => {
    const ext = extname(filePath).toLowerCase();
    const contentType = STATIC_MIME_TYPES[ext] ?? "application/octet-stream";
    const isHashedAsset = !isIndex && safeRelative.startsWith("assets/");
    return new Response(Bun.file(filePath), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  };

  try {
    const stat = statSync(candidate);
    if (stat.isFile()) {
      const realTarget = realpathSync(candidate);
      if (!isContainedPath(canonicalRoot, realTarget)) {
        return new Response("Forbidden", { status: 403 });
      }
      return sendFile(realTarget, safeRelative === "index.html");
    }
  } catch {
    // Fall through to SPA fallback check below.
  }

  // Missing asset file (with extension) returns 404 instead of index.html.
  if (extname(safeRelative).length > 0) {
    return new Response("Not Found", { status: 404 });
  }

  const fallbackIndex = resolve(canonicalRoot, "index.html");
  if (existsSync(fallbackIndex)) {
    const realIndex = realpathSync(fallbackIndex);
    if (isContainedPath(canonicalRoot, realIndex)) {
      return sendFile(realIndex, true);
    }
  }
  return new Response("Not Found", { status: 404 });
}

/**
 * Start a local loopback-only HTTP/SSE/WebSocket backend server bound to 127.0.0.1.
 * Claims single-owner workspace registration and releases it on stop().
 */
export function startBackendServer(options: BackendServerOptions = {}): BackendServer {
  if (options.authToken !== undefined && options.authToken.length === 0) {
    throw new RangeError("Backend authToken must not be an empty string.");
  }

  const initialHarness =
    options.harness
    ?? createAgentHarness({
      ...options,
      thinkingLevel: options.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    });
  const registrationWorkspace = initialHarness.runtime.workspace;
  const env = initialHarness.env;
  const webuiEnabled = options.webuiEnabled === true;
  const canonicalWebUiRoot = webuiEnabled ? resolveWebUiRoot(options.webuiDir) : undefined;
  const instance = options.instance ?? randomUUID();
  const authToken = options.authToken;
  const sync = new SyncHub(instance);
  const attachedClients = new Map<string, AttachedClient>();
  const activeRuns = new Map<string, import("./server/context.ts").RunState>();
  let globalApprovedTools = new Set<string>();
  try {
    globalApprovedTools = new Set(loadWebPreferences(env).approvedTools);
  } catch {
    globalApprovedTools = new Set();
  }
  let stopping = false;
  let switchingWorkspace = false;
  let autoWakeImpl: SwarmAutoWakeController | undefined;
  const autoWake: SwarmAutoWakeController = {
    bind: (harness) => autoWakeImpl?.bind(harness),
    schedule: (sessionId) => autoWakeImpl?.schedule(sessionId),
    cancel: (sessionId) => autoWakeImpl?.cancel(sessionId),
    dispose: () => autoWakeImpl?.dispose(),
  };
  const ctx: ServerContext = {
    harness: initialHarness,
    env,
    configPath: options.configPath,
    authToken,
    webuiEnabled,
    instance,
    sync,
    swarmAutoWake: autoWake,
    attachedClients,
    activeRuns,
    terminals: new TerminalSessions(initialHarness.runtime.workspace),
    lastRunErrors: new Map(),
    globalApprovedTools,
    async switchWorkspace(targetPath: string): Promise<void> {
      if (ctx.activeRuns.size > 0) {
        throw new Error("Cannot switch workspace while runs are active.");
      }
      const resolved = resolve(targetPath);
      let stat;
      try {
        stat = statSync(resolved);
      } catch {
        throw new RangeError("Target workspace directory does not exist.");
      }
      if (!stat.isDirectory()) {
        throw new RangeError("Target workspace path is not a directory.");
      }
      let canonicalTarget = resolved;
      try {
        canonicalTarget = realpathSync(resolved);
      } catch {
        // Keep resolved path when realpath is unavailable.
      }
      let canonicalCurrent = resolve(ctx.harness.runtime.workspace);
      try {
        canonicalCurrent = realpathSync(canonicalCurrent);
      } catch {
        // Keep resolved path.
      }
      const same =
        process.platform === "win32"
          ? canonicalTarget.toLowerCase() === canonicalCurrent.toLowerCase()
          : canonicalTarget === canonicalCurrent;
      if (same) return;

      switchingWorkspace = true;
      try {
        const prevHarness = ctx.harness;
        const prevTerminals = ctx.terminals;
        const { harness: _ignoredHarness, ...baseHarnessOptions } = options;
        const nextHarness = createAgentHarness({
          ...baseHarnessOptions,
          workspace: canonicalTarget,
          env,
          mode: prevHarness.runtime.mode,
          workflow: prevHarness.runtime.workflow,
          ...(prevHarness.runtime.model !== undefined ? { model: prevHarness.runtime.model.selector } : {}),
          thinkingLevel: prevHarness.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
          logger: prevHarness.logger,
        });
        await prevTerminals.closeAll().catch(() => {});
        await prevHarness.close().catch(() => {});
        ctx.harness = nextHarness;
        ctx.terminals = new TerminalSessions(nextHarness.runtime.workspace);
        ctx.lastRunErrors.clear();
        void nextHarness.loadPlugins();
        ctx.sync.publish("workspace");
        autoWakeImpl?.bind(nextHarness);
      } finally {
        switchingWorkspace = false;
      }
    },
  };

  autoWakeImpl = createSwarmAutoWakeController(ctx, {
    isBlocked: () => stopping || switchingWorkspace,
  });
  autoWakeImpl.bind(initialHarness);

  let stopPromise: Promise<void> | undefined;
  let serverRef: { stop(closeActiveConnections?: boolean): void } | undefined;

  const shutdown = (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    stopping = true;
    stopPromise = (async () => {
      try {
        ctx.swarmAutoWake.dispose();
        removeBackendRegistration(registrationWorkspace, options.configPath, instance, env);
      } finally {
        for (const state of activeRuns.values()) {
          try {
            state.abort.abort();
          } catch {
            // Already aborted.
          }
        }
        await ctx.terminals.closeAll().catch(() => {});
        if (serverRef !== undefined) {
          serverRef.stop(true);
        }
        await ctx.harness.close();
      }
    })();
    return stopPromise;
  };

  const server = Bun.serve<TerminalSocketData>({
    hostname: LOOPBACK_HOST,
    port: options.port ?? 0,
    async fetch(request, srv): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const method = request.method.toUpperCase();

      if (!pathname.startsWith("/api/")) {
        if (!webuiEnabled) {
          return new Response("Web UI is disabled.", {
            status: 404,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
        if (canonicalWebUiRoot !== undefined) {
          return serveStaticWebUi(canonicalWebUiRoot, pathname);
        }
        return jsonResponse({
          service: "rin",
          webui: true,
          note: "WebUI frontend bundle is not built yet. Run pnpm --filter @ringko-ai/web run build.",
        });
      }

      const hostHeader = request.headers.get("Host");
      if (hostHeader !== null && !isLoopbackHostHeader(hostHeader)) {
        return jsonResponse({ error: "Invalid backend host." }, 403);
      }

      const terminalSocketMatch =
        method === "GET" ? /^\/api\/terminal\/([^/]+)\/socket$/.exec(pathname) : null;
      if (terminalSocketMatch !== null) {
        const origin = request.headers.get("Origin");
        if (origin !== null && !isLoopbackOrigin(origin)) {
          return jsonResponse({ error: "Terminal sockets must come from this server's origin." }, 403);
        }
        let terminalId: string;
        try {
          terminalId = decodeURIComponent(terminalSocketMatch[1] ?? "");
        } catch {
          return jsonResponse({ error: "Invalid terminal session." }, 400);
        }
        if (!ctx.terminals.has(terminalId)) {
          return jsonResponse({ error: "Terminal session is unavailable." }, 404);
        }
        const upgraded = srv.upgrade(request, { data: { terminalId } });
        if (upgraded) {
          return undefined as unknown as Response;
        }
        return jsonResponse({ error: "Could not establish terminal socket." }, 400);
      }

      if (
        authToken !== undefined
        && !(method === "GET" && pathname === "/api/info")
        && !matchesBearerToken(request.headers.get("Authorization"), authToken)
      ) {
        return jsonResponse({ error: "Unauthorized." }, 401);
      }

      if (method !== "GET" && method !== "HEAD") {
        const origin = request.headers.get("Origin");
        if (origin !== null && !isLoopbackOrigin(origin)) {
          return jsonResponse({ error: "Forbidden cross-origin request." }, 403);
        }
      }

      return await handleApiRequest(ctx, request, {
        stopBackend: shutdown,
        isStopping: () => stopping,
        markStopping: () => {
          stopping = true;
        },
      });
    },
    websocket: {
      open(ws) {
        try {
          ctx.terminals.attachSocket(ws.data.terminalId, ws as unknown as TerminalWebSocket);
        } catch (error) {
          try {
            ws.send(JSON.stringify({ type: "error", message: errorMessageOf(error) }));
          } catch {
            // Socket may already be closed.
          }
          try {
            ws.close();
          } catch {
            // Already closed.
          }
        }
      },
      message(ws, message) {
        ctx.terminals.handleMessage(
          ws as unknown as TerminalWebSocket,
          typeof message === "string" ? message : new Uint8Array(message),
        );
      },
      close(ws) {
        ctx.terminals.handleSocketClose(ws as unknown as TerminalWebSocket);
      },
    },
  });

  serverRef = server;
  const boundPort = server.port ?? 0;
  const boundUrl = `http://${LOOPBACK_HOST}:${boundPort}`;

  let registration: BackendRegistration;
  try {
    registration = claimBackendRegistration(
      {
        workspace: registrationWorkspace,
        ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
        url: boundUrl,
        pid: process.pid,
        instance,
        startedAt: Date.now(),
        mode: ctx.harness.runtime.mode,
      },
      env,
    );
  } catch (error) {
    server.stop(true);
    throw error;
  }

  void ctx.harness.loadPlugins();

  return {
    url: boundUrl,
    port: boundPort,
    instance,
    registration,
    get harness() {
      return ctx.harness;
    },
    stop: shutdown,
  };
}

/**
 * Send a graceful stop request to another local loopback backend registered for duplicate-service detection.
 */
export async function stopRemoteBackend(
  url: string,
  options: StopRemoteBackendOptions = {},
): Promise<StopRemoteBackendResult> {
  const origin = localBackendOrigin(url);
  const headers: Record<string, string> = {};
  if (options.authToken !== undefined && options.authToken.length > 0) {
    headers["Authorization"] = `Bearer ${options.authToken}`;
  }
  const controller = new AbortController();
  const timeout = options.timeoutMs ?? 5000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(`${origin}/api/backend/stop`, {
      method: "POST",
      headers,
      signal: controller.signal,
    });
    if (response.ok) {
      return { ok: true, status: response.status };
    }
    let errorText = response.statusText || `HTTP ${response.status}`;
    try {
      const data: unknown = await response.json();
      if (isPlainRecord(data) && typeof data.error === "string") {
        errorText = data.error;
      }
    } catch {
      // Keep HTTP status fallback.
    }
    return { ok: false, status: response.status, error: errorText };
  } catch (error) {
    return { ok: false, status: 0, error: errorMessageOf(error) };
  } finally {
    clearTimeout(timer);
  }
}

export { listBackendRegistrations };
