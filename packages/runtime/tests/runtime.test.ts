import { afterEach, describe, expect, it } from "bun:test";
import { request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getOAuthDomain,
  loadConfigFile,
  saveConfigFile,
  setApiKey,
  setOAuthAccount,
} from "@ringko-ai/configs";
import type { AgentEvent } from "@ringko-ai/sdk";
import {
  createAgentHarness,
  listBackendRegistrations,
  resolveProviderAuth,
  startBackendServer,
  stopRemoteBackend,
  type BackendServer,
  type ProviderConfig,
} from "../index.ts";

interface RecordedRequest {
  readonly model: string;
  readonly messages: Array<Record<string, unknown>>;
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function createMockOpenAiServer(
  handler: (body: RecordedRequest, callIndex: number) => Response,
): { url: string; requests: RecordedRequest[]; close(): void } {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("Not Found", { status: 404 });
      }
      const raw = (await request.json()) as RecordedRequest;
      requests.push(raw);
      return handler(raw, requests.length - 1);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close(): void {
      server.stop(true);
    },
  };
}

function createTextSseResponse(text: string): Response {
  const body =
    sseChunk({
      choices: [{ delta: { content: text }, finish_reason: null }],
    })
    + sseChunk({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    })
    + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function createToolCallSseResponse(
  id: string,
  name: string,
  args: Record<string, unknown>,
): Response {
  const body =
    sseChunk({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })
    + sseChunk({
      choices: [{ delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    })
    + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

const tempDirs: string[] = [];
const activeServers: BackendServer[] = [];
const activeMockServers: Array<{ close(): void }> = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!;
    await server.stop();
  }
  while (activeMockServers.length > 0) {
    activeMockServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("credentials", () => {
  it("resolves API keys from auth.json, env vars, and loopback placeholder, failing closed when missing", async () => {
    const home = createTempDir("rin-creds-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home, OPENAI_API_KEY: "sk-env-test" };

    setApiKey("primary", "sk-store-1,sk-store-2", env, { providerType: "openai" });

    const storedProvider: ProviderConfig = {
      name: "primary",
      type: "openai",
      models: [{ id: "gpt-test" }],
    };
    expect(await resolveProviderAuth(storedProvider, { env })).toEqual({
      type: "apikey",
      apiKey: "sk-store-1",
    });
    expect(await resolveProviderAuth(storedProvider, { env })).toEqual({
      type: "apikey",
      apiKey: "sk-store-2",
    });

    const envProvider: ProviderConfig = {
      name: "openai-env",
      type: "openai",
      models: [{ id: "gpt-test" }],
    };
    expect(await resolveProviderAuth(envProvider, { env })).toEqual({
      type: "apikey",
      apiKey: "sk-env-test",
    });

    const localProvider: ProviderConfig = {
      name: "local",
      type: "openai-compatible",
      baseURL: "http://127.0.0.1:1234/v1",
      models: [{ id: "local-model" }],
    };
    expect(await resolveProviderAuth(localProvider, { env: { RIN_HOME: home } })).toEqual({
      type: "apikey",
      apiKey: "local",
    });

    const missingProvider: ProviderConfig = {
      name: "missing",
      type: "anthropic",
      models: [{ id: "claude-test" }],
    };
    await expect(resolveProviderAuth(missingProvider, { env: { RIN_HOME: home } })).rejects.toThrow(
      /Missing API key/,
    );
  });
});

describe("AgentHarness", () => {
  it("executes file_write and file_read tool calls and persists/resumes session history", async () => {
    const home = createTempDir("rin-home-");
    const workspace = createTempDir("rin-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const mock = createMockOpenAiServer((_body, callIndex) => {
      if (callIndex === 0) {
        return createToolCallSseResponse("call_w1", "file_write", {
          path: "notes.txt",
          content: "hello from runtime harness",
        });
      }
      if (callIndex === 1) {
        return createToolCallSseResponse("call_r1", "file_read", {
          path: "notes.txt",
        });
      }
      if (callIndex === 2) {
        return createTextSseResponse("Verified notes.txt content.");
      }
      return createTextSseResponse("Resumed session ok.");
    });
    activeMockServers.push(mock);

    const harness = createAgentHarness({
      mode: "agent",
      workflow: "turbo",
      workspace,
      model: "local/mock-model",
      providers: [
        {
          name: "local",
          type: "openai-compatible",
          baseURL: mock.url,
          models: [{ id: "mock-model" }],
        },
      ],
      env,
    });

    const seenEvents: AgentEvent[] = [];
    const first = await harness.runPrompt("Write and verify notes.txt", {
      onEvent: (event) => seenEvents.push(event),
    });

    expect(first.result.stopReason).toBe("stop");
    expect(first.result.content).toBe("Verified notes.txt content.");
    expect(readFileSync(join(workspace, "notes.txt"), "utf8")).toBe("hello from runtime harness");
    expect(seenEvents.some((event) => event.type === "tool_call" && event.toolCall.name === "file_write")).toBe(true);
    expect(seenEvents.some((event) => event.type === "tool_result" && event.name === "file_read")).toBe(true);

    const snapshot = harness.sessions.snapshot(first.sessionId);
    expect(snapshot.events.some((event) => event.type === "user")).toBe(true);
    expect(snapshot.events.some((event) => event.type === "tool_call" && event.toolName === "file_write")).toBe(true);
    expect(snapshot.events.some((event) => event.type === "tool_result" && event.toolName === "file_read")).toBe(true);
    expect(snapshot.events.some((event) => event.type === "assistant")).toBe(true);

    const second = await harness.runPrompt("Continue", { sessionId: first.sessionId });
    expect(second.sessionId).toBe(first.sessionId);
    expect(second.result.content).toBe("Resumed session ok.");

    const resumedRequest = mock.requests[3]!;
    expect(resumedRequest.messages.some((msg) => msg.content === "Verified notes.txt content.")).toBe(true);
    await harness.close();
  });

  it("denies swarm in agent mode and routes multiple roles with distinct model aliases in orchestrator mode", async () => {
    const home = createTempDir("rin-swarm-home-");
    const workspace = createTempDir("rin-swarm-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const mock = createMockOpenAiServer((body) => {
      if (body.model === "explorer-model") {
        return createTextSseResponse("Explorer mapped files. @coder please implement.");
      }
      if (body.model === "coder-model") {
        return createTextSseResponse("Coder finished implementation.");
      }
      return createTextSseResponse(`Default response from ${body.model}`);
    });
    activeMockServers.push(mock);

    const providers: ProviderConfig[] = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: mock.url,
        models: [
          { id: "explorer-model" },
          { id: "coder-model" },
          { id: "default-model" },
        ],
      },
    ];

    const agentHarness = createAgentHarness({
      mode: "agent",
      workflow: "turbo",
      workspace,
      model: "local/default-model",
      providers,
      env,
    });
    await expect(agentHarness.runSwarm("@explorer inspect workspace")).rejects.toThrow(/denied/i);
    await agentHarness.close();

    const orchestratorHarness = createAgentHarness({
      mode: "orchestrator",
      workflow: "turbo",
      workspace,
      model: "local/default-model",
      providers,
      orchestratorAliases: {
        explorer: "local/explorer-model",
        coder: "local/coder-model",
      },
      env,
    });

    const boardMessages: string[] = [];
    const swarmResult = await orchestratorHarness.runSwarm("@explorer inspect workspace", {
      workflowId: "swarm",
      onBoardMessage: (msg) => boardMessages.push(`${msg.from}:${msg.depth}`),
    });

    expect(swarmResult.workflowId).toBe("swarm");
    expect(swarmResult.responses.some((r) => r.role === "explorer" && r.model === "local/explorer-model" && r.ok)).toBe(true);
    expect(swarmResult.responses.some((r) => r.role === "coder" && r.model === "local/coder-model" && r.ok)).toBe(true);
    expect(boardMessages.includes("coordinator:0")).toBe(true);
    expect(boardMessages.includes("explorer:1")).toBe(true);
    await orchestratorHarness.close();
  });
});

describe("startBackendServer", () => {
  it("claims/releases registration, tracks attached clients, enforces auth/CSRF, toggles webui, and stops gracefully", async () => {
    const home = createTempDir("rin-srv-home-");
    const workspace = createTempDir("rin-srv-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const authToken = "test-bearer-token-12345";

    const server = startBackendServer({
      workspace,
      configPath,
      env,
      mode: "agent",
      workflow: "turbo",
      authToken,
      webuiEnabled: false,
      providers: [
        {
          name: "openai-oauth-provider",
          type: "openai-oauth",
          models: [{ id: "gpt-5" }],
        },
      ],
    });
    activeServers.push(server);

    expect(listBackendRegistrations(env).some((reg) => reg.instance === server.instance)).toBe(true);

    // Web UI disabled returns 404 on non-/api routes.
    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(404);

    // Bearer auth required on /api/* endpoints.
    const unauthRes = await fetch(`${server.url}/api/backend`);
    expect(unauthRes.status).toBe(401);

    const authHeaders = {
      Authorization: `Bearer ${authToken}`,
      "Content-Type": "application/json",
    };

    // Cross-origin CSRF blocked on non-GET /api/*.
    const csrfRes = await fetch(`${server.url}/api/backend/clients`, {
      method: "POST",
      headers: { ...authHeaders, Origin: "https://evil.example" },
      body: JSON.stringify({ kind: "cli" }),
    });
    expect(csrfRes.status).toBe(403);

    // Explicit attach/release lifecycle (no expiry).
    const attachRes = await fetch(`${server.url}/api/backend/clients`, {
      method: "POST",
      headers: { ...authHeaders, Origin: server.url },
      body: JSON.stringify({ kind: "cli" }),
    });
    expect(attachRes.status).toBe(201);
    const attached = (await attachRes.json()) as { id: string; instance: string };
    expect(attached.instance).toBe(server.instance);

    const backendInfoRes = await fetch(`${server.url}/api/backend`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(backendInfoRes.status).toBe(200);
    const backendInfo = (await backendInfoRes.json()) as {
      protocol: number;
      lifecycle: { clients: number; cli: number; webui: boolean };
    };
    expect(backendInfo.protocol).toBe(1);
    expect(backendInfo.lifecycle.clients).toBe(1);
    expect(backendInfo.lifecycle.cli).toBe(1);
    expect(backendInfo.lifecycle.webui).toBe(false);

    const detachRes = await fetch(`${server.url}/api/backend/clients/${attached.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    expect(detachRes.status).toBe(200);

    // Test POST /api/auth/remove removing orphaned OAuth providers from config.
    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-1",
        authenticatedAt: Date.now(),
        credential: {
          type: "oauth",
          access: "access-token-secret",
          refresh: "refresh-token-secret",
          expires: Date.now() + 3600_000,
        },
      },
      env,
    );
    saveConfigFile(
      {
        model: "openai-oauth-provider/gpt-5",
        providers: [
          {
            name: "openai-oauth-provider",
            type: "openai-oauth",
            models: [{ id: "gpt-5" }],
          },
        ],
      },
      configPath,
      env,
    );

    const removeAuthRes = await fetch(`${server.url}/api/auth/remove`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ domain: "openai-oauth", accountId: "acct-1" }),
    });
    expect(removeAuthRes.status).toBe(200);
    const removeAuthJson = (await removeAuthRes.json()) as {
      removedAccount: boolean;
      removedProviders: string[];
      providers: unknown[];
    };
    expect(removeAuthJson.removedAccount).toBe(true);
    expect(removeAuthJson.removedProviders).toEqual(["openai-oauth-provider"]);
    expect(removeAuthJson.providers).toEqual([]);
    expect(getOAuthDomain("openai-oauth", env).accounts).toHaveLength(0);
    expect(loadConfigFile(configPath, env).providers).toEqual([]);

    // Graceful stop via remote helper releases registration.
    const stopResult = await stopRemoteBackend(server.url, { authToken });
    expect(stopResult.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(listBackendRegistrations(env).some((reg) => reg.instance === server.instance)).toBe(false);
    activeServers.pop();
  });

  it("serves webui status JSON when webuiEnabled is true", async () => {
    const home = createTempDir("rin-webui-home-");
    const workspace = createTempDir("rin-webui-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const server = startBackendServer({
      workspace,
      env,
      webuiEnabled: true,
    });
    activeServers.push(server);

    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(200);
    const json = (await rootRes.json()) as { service: string; webui: boolean };
    expect(json.service).toBe("rin");
    expect(json.webui).toBe(true);
  });
});

describe("live runtime mutations and TodoStore", () => {
  it("mutates mode, workflow, model, and providers atomically and clears orphaned model", async () => {
    const workspace = createTempDir("rin-live-ws-");
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "request-review",
      providers: [
        {
          name: "local",
          type: "openai-compatible",
          baseURL: "http://127.0.0.1:1234/v1",
          models: [{ id: "m1" }],
        },
      ],
      model: "local/m1",
    });

    try {
      expect(harness.runtime.canUse("orchestrate")).toBe(false);
      harness.setMode("orchestrator");
      expect(harness.runtime.mode).toBe("orchestrator");
      expect(harness.runtime.canUse("orchestrate")).toBe(true);

      harness.setWorkflow("turbo");
      expect(harness.runtime.workflow).toBe("turbo");
      expect(harness.runtime.workflowPolicy.requiresApprovalForWrites).toBe(false);
      expect(harness.runtime.workflowPolicy.requiresApprovalForCommands).toBe(false);

      harness.upsertProvider({
        name: "openai-oauth",
        type: "openai-oauth",
        models: [{ id: "gpt-5" }],
      });
      expect(harness.runtime.providers.some((p) => p.name === "openai-oauth")).toBe(true);

      // Invalid provider name must throw without mutating existing providers.
      const beforeCount = harness.runtime.providers.length;
      expect(() =>
        harness.upsertProvider({
          name: "bad name!",
          type: "openai",
          models: [{ id: "x" }],
        }),
      ).toThrow();
      expect(harness.runtime.providers).toHaveLength(beforeCount);

      harness.setModel("openai-oauth/gpt-5");
      expect(harness.runtime.model?.selector).toBe("openai-oauth/gpt-5");

      // Removing the OAuth domain removes the provider and clears the orphaned model.
      const removed = harness.removeProvidersByDomain("openai-oauth");
      expect(removed).toEqual(["openai-oauth"]);
      expect(harness.runtime.providers.some((p) => p.name === "openai-oauth")).toBe(false);
      expect(harness.runtime.model).toBeUndefined();

      // TodoStore is exposed on harness and validates items.
      expect(harness.todos.list()).toHaveLength(0);
      harness.todos.replace([{ id: "t1", title: "Verify live state", status: "in_progress" }]);
      expect(harness.todos.list()).toHaveLength(1);
    } finally {
      await harness.close();
    }
  });

  it("serves static webuiDir safely and handles settings, auth, provider connect, and session rename/delete", async () => {
    const home = createTempDir("rin-webapi-home-");
    const workspace = createTempDir("rin-webapi-ws-");
    const webuiDir = createTempDir("rin-webapi-dist-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    mkdirSync(join(webuiDir, "assets"), { recursive: true });
    writeFileSync(join(webuiDir, "index.html"), "<!doctype html><html><body>Rin Agent Web</body></html>", "utf8");
    writeFileSync(join(webuiDir, "assets", "app.js"), "console.log('ok');", "utf8");

    const server = startBackendServer({
      workspace,
      configPath,
      env,
      mode: "agent",
      workflow: "request-review",
      webuiEnabled: true,
      webuiDir,
    });
    activeServers.push(server);

    // Static index, hashed asset, SPA fallback, missing asset 404, and traversal rejection.
    const indexRes = await fetch(`${server.url}/`);
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain("Rin Agent Web");

    const assetRes = await fetch(`${server.url}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("Cache-Control")).toContain("immutable");

    const spaRes = await fetch(`${server.url}/sessions/abc`);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain("Rin Agent Web");

    const missingAssetRes = await fetch(`${server.url}/assets/missing.js`);
    expect(missingAssetRes.status).toBe(404);

    const rawStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        { hostname: "127.0.0.1", port: server.port, path: "/%2e%2e/secret.txt", method: "GET" },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on("error", rejectStatus);
      req.end();
    });
    expect([403, 404]).toContain(rawStatus);

    const traversalRes = await fetch(`${server.url}/%2e%2e/secret.txt`);
    expect([403, 404]).toContain(traversalRes.status);

    // POST /api/providers/connect persists provider + API key without echoing the secret.
    const secret = "sk-never-echo-web-connect-42";
    const connectRes = await fetch(`${server.url}/api/providers/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "deepseek",
        type: "deepseek",
        baseURL: "https://api.deepseek.com/v1",
        models: ["deepseek-chat", "deepseek-reasoner"],
        apiKey: secret,
      }),
    });
    expect(connectRes.status).toBe(200);
    const connectRaw = await connectRes.text();
    expect(connectRaw).not.toContain(secret);
    expect(connectRaw).toContain("deepseek-chat");

    // Advanced model entries preserve reasoningEfforts and contextWindow.
    const advancedRes = await fetch(`${server.url}/api/providers/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "local",
        type: "openai-compatible",
        baseURL: "http://127.0.0.1:1234/v1",
        models: [
          {
            id: "qwen4",
            name: "Qwen4",
            contextWindow: 64000,
            reasoningEfforts: { off: "off", low: "low", high: "high", xhigh: "xhigh" },
          },
        ],
      }),
    });
    expect(advancedRes.status).toBe(200);
    const advancedJson = (await advancedRes.json()) as {
      providers: Array<{
        name: string;
        models: Array<{ id: string; reasoningEfforts?: Record<string, string>; contextWindow?: number }>;
      }>;
    };
    const savedLocal = advancedJson.providers.find((provider) => provider.name === "local");
    expect(savedLocal?.models[0]?.reasoningEfforts).toEqual({
      off: "off",
      low: "low",
      high: "high",
      xhigh: "xhigh",
    });
    expect(savedLocal?.models[0]?.contextWindow).toBe(64000);
    expect(loadConfigFile(configPath, env).providers?.find((p) => p.name === "local")?.models[0]?.reasoningEfforts).toEqual({
      off: "off",
      low: "low",
      high: "high",
      xhigh: "xhigh",
    });
    const badModelRes = await fetch(`${server.url}/api/providers/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "bad",
        type: "openai-compatible",
        baseURL: "http://127.0.0.1:1234/v1",
        models: [{ id: "m", reasoningEfforts: { bogus: "x" } }],
      }),
    });
    expect(badModelRes.status).toBe(400);

    // GET /api/auth masks secrets completely.
    const authRes = await fetch(`${server.url}/api/auth`);
    expect(authRes.status).toBe(200);
    const authRaw = await authRes.text();
    expect(authRaw).not.toContain(secret);
    const authJson = JSON.parse(authRaw) as {
      apikeys: Array<{ providerName: string; keyCount: number }>;
    };
    expect(authJson.apikeys.some((entry) => entry.providerName === "deepseek" && entry.keyCount === 1)).toBe(true);

    // PATCH /api/runtime/settings updates live state and persists to config.
    const settingsRes = await fetch(`${server.url}/api/runtime/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "orchestrator",
        workflow: "turbo",
        model: "deepseek/deepseek-reasoner",
      }),
    });
    expect(settingsRes.status).toBe(200);
    expect(server.harness.runtime.mode).toBe("orchestrator");
    expect(server.harness.runtime.workflow).toBe("turbo");
    expect(server.harness.runtime.model?.selector).toBe("deepseek/deepseek-reasoner");
    const persisted = loadConfigFile(configPath, env);
    expect(persisted.mode).toBe("orchestrator");
    expect(persisted.model).toBe("deepseek/deepseek-reasoner");

    // Create, rename, and delete a session via REST.
    const createRes = await fetch(`${server.url}/api/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Initial" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; title: string };

    const renameRes = await fetch(`${server.url}/api/sessions/${created.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Renamed Session" }),
    });
    expect(renameRes.status).toBe(200);
    const renamed = (await renameRes.json()) as { title: string };
    expect(renamed.title).toBe("Renamed Session");

    const delRes = await fetch(`${server.url}/api/sessions/${created.id}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    const delJson = (await delRes.json()) as { ok: boolean; deleted: boolean };
    expect(delJson.deleted).toBe(true);
  });

  it("loads configured plugins from config into AgentHarness and /api/plugins", async () => {
    const home = createTempDir("rin-runtime-plugin-home-");
    const workspace = createTempDir("rin-runtime-plugin-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const pluginDir = join(workspace, "custom-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "runtime-sample",
        name: "Runtime Sample Plugin",
        version: "1.0.0",
        entry: "index.ts",
      }),
      "utf8",
    );
    writeFileSync(
      join(pluginDir, "index.ts"),
      `export function activate(ctx) {
        ctx.registerTool({
          name: "sample_ping",
          description: "Sample plugin tool",
          riskLevel: "read",
          inputSchema: { type: "object", properties: {} },
          async execute() { return { ok: true, output: "sample-ok:" + String(ctx.settings.tag ?? "") }; },
        });
      }`,
      "utf8",
    );

    const configPath = join(home, "config.json");
    saveConfigFile(
      {
        mode: "agent",
        workflow: "request-review",
        plugins: [{ id: "runtime-sample", enabled: true, path: "./custom-plugin", settings: { tag: "v1" } }],
      },
      configPath,
      env,
    );
    const loadedCfg = loadConfigFile(configPath, env);
    const server = await startBackendServer({
      workspace,
      env,
      pluginConfigs: loadedCfg.plugins,
    });
    try {
      await server.harness.loadPlugins();
      expect(server.harness.plugins.get("runtime-sample")?.status).toBe("active");
      const toolResult = await server.harness.tools.execute("sample_ping", {}, {
        workspace,
        mode: "agent",
        workflow: "request-review",
      });
      expect(toolResult).toEqual({ ok: true, output: "sample-ok:v1" });

      const res = await fetch(`${server.url}/api/plugins`);
      expect(res.status).toBe(200);
      const data = (await res.json()) as { plugins: Array<{ id: string; status: string }> };
      expect(data.plugins.some((p) => p.id === "runtime-sample" && p.status === "active")).toBe(true);
    } finally {
      await server.stop();
    }
  });
});
