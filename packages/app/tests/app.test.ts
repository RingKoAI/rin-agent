import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadConfigFile,
  saveConfigFile,
  setOAuthAccount,
} from "@ringko-ai/configs";
import { startBackendServer, type BackendServer } from "@ringko-ai/runtime";
import { parseAppArgs, runApp, type AppIo } from "../index.ts";

interface RecordedRequest {
  readonly model: string;
  readonly messages: Array<Record<string, unknown>>;
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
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

function createCaptureIo(promptFn?: (question: string) => Promise<string>): {
  io: AppIo;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: AppIo = {
    out: (line) => stdout.push(line),
    err: (line) => stderr.push(line),
    ...(promptFn !== undefined ? { prompt: promptFn } : {}),
  };
  return { io, stdout, stderr };
}

const tempDirs: string[] = [];
const activeServers: BackendServer[] = [];
const activeMocks: Array<{ close(): void }> = [];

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
  while (activeMocks.length > 0) {
    activeMocks.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseAppArgs", () => {
  it("parses defaults and all supported commands", () => {
    const defaults = parseAppArgs([]);
    expect(defaults.command).toBe("cli");
    expect(defaults.surface).toBe("cli");
    expect(defaults.mode).toBe("agent");
    expect(defaults.workflow).toBe("request-review");
    expect(defaults.workflowId).toBe("swarm");
    expect(defaults.modeExplicit).toBe(false);
    expect(defaults.workflowExplicit).toBe(false);

    expect(parseAppArgs(["tui"]).command).toBe("tui");
    expect(parseAppArgs(["web"]).surface).toBe("web");
    expect(parseAppArgs(["run", "hello", "world"]).positionals).toEqual(["hello", "world"]);
    expect(parseAppArgs(["swarm", "@coder", "hi"]).command).toBe("swarm");
    expect(parseAppArgs(["service", "status"]).command).toBe("service");
    expect(parseAppArgs(["auth", "status"]).command).toBe("auth");
    expect(parseAppArgs(["config", "show"]).command).toBe("config");
    expect(parseAppArgs(["session", "list"]).command).toBe("session");
    expect(parseAppArgs(["tools"]).command).toBe("tools");
    expect(parseAppArgs(["-h"]).surface).toBe("help");
    expect(parseAppArgs(["--help"]).command).toBe("help");
    expect(parseAppArgs(["help"]).command).toBe("help");
  });

  it("parses all flags cleanly and enforces strict validation", () => {
    const parsed = parseAppArgs([
      "swarm",
      "--mode",
      "orchestrator",
      "--workflow",
      "Turbo",
      "--model",
      "local/coder",
      "--workspace",
      "/tmp/ws",
      "--config",
      "/tmp/config.json",
      "--port",
      "8787",
      "--lang",
      "zh-CN",
      "--session",
      "sess-1",
      "--workflow-id",
      "custom-swarm",
      "--client-id",
      "cid-123",
      "@explorer",
      "inspect",
    ]);

    expect(parsed.command).toBe("swarm");
    expect(parsed.mode).toBe("orchestrator");
    expect(parsed.modeExplicit).toBe(true);
    expect(parsed.workflow).toBe("turbo");
    expect(parsed.workflowExplicit).toBe(true);
    expect(parsed.model).toBe("local/coder");
    expect(parsed.workspace).toBe("/tmp/ws");
    expect(parsed.configPath).toBe("/tmp/config.json");
    expect(parsed.port).toBe(8787);
    expect(parsed.lang).toBe("zh-CN");
    expect(parsed.session).toBe("sess-1");
    expect(parsed.workflowId).toBe("custom-swarm");
    expect(parsed.clientId).toBe("cid-123");
    expect(parsed.positionals).toEqual(["@explorer", "inspect"]);

    expect(() => parseAppArgs(["--port", "0"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--port", "70000"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--port", "abc"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--mode", "godmode"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--workflow", "invalid"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--lang", "fr"])).toThrow(RangeError);
    expect(() => parseAppArgs(["--mode"])).toThrow(TypeError);
    expect(() => parseAppArgs(["--workspace", "--help"])).toThrow(TypeError);
    expect(() => parseAppArgs(["--unknown-flag"])).toThrow(TypeError);
  });

  it("does not misinterpret 'help' inside run prompt positionals as help command", () => {
    const parsed = parseAppArgs(["run", "help", "me", "debug"]);
    expect(parsed.command).toBe("run");
    expect(parsed.positionals).toEqual(["help", "me", "debug"]);
  });
});

describe("app commands", () => {
  it("handles help, tools, config show (no secret leak), and session list", async () => {
    const home = createTempDir("rin-app-home-");
    const workspace = createTempDir("rin-app-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    saveConfigFile(
      {
        mode: "agent",
        workflow: "auto",
        model: "openai/gpt-test",
        providers: [
          {
            name: "openai",
            type: "openai",
            models: [{ id: "gpt-test" }],
          },
        ],
      },
      configPath,
      env,
    );

    const secret = "sk-super-secret-value-9999";
    const setCap = createCaptureIo();
    expect(await runApp(["auth", "set", "openai", secret], setCap.io, { env })).toBe(0);
    expect(setCap.stdout.join("\n")).not.toContain(secret);

    const helpCap = createCaptureIo();
    expect(await runApp(["help"], helpCap.io, { env })).toBe(0);
    expect(helpCap.stdout.join("\n")).toContain("Usage:");

    const toolsCap = createCaptureIo();
    expect(await runApp(["tools", "--config", configPath], toolsCap.io, { env })).toBe(0);
    expect(toolsCap.stdout.join("\n")).toContain("file_write");
    expect(toolsCap.stdout.join("\n")).toContain("file_read");

    const cfgCap = createCaptureIo();
    expect(
      await runApp(["config", "show", "--config", configPath, "--workspace", workspace], cfgCap.io, { env }),
    ).toBe(0);
    const cfgOut = cfgCap.stdout.join("\n");
    expect(cfgOut).toContain("openai");
    expect(cfgOut).not.toContain(secret);

    const sessCap = createCaptureIo();
    expect(
      await runApp(["session", "list", "--config", configPath, "--workspace", workspace], sessCap.io, { env }),
    ).toBe(0);
    expect(sessCap.stdout.join("\n")).toContain("No sessions found.");
  });

  it("fails closed on corrupt config JSON", async () => {
    const home = createTempDir("rin-app-corrupt-");
    const configPath = join(home, "config.json");
    writeFileSync(configPath, "{not valid json", "utf8");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const cap = createCaptureIo();
    const code = await runApp(["config", "show", "--config", configPath], cap.io, { env });
    expect(code).toBe(1);
    expect(cap.stderr.join("\n")).toContain("Failed to load configuration");
  });

  it("runs auth set -> auth status (masked) -> auth logout (removes orphaned OAuth provider)", async () => {
    const home = createTempDir("rin-app-auth-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    saveConfigFile(
      {
        mode: "agent",
        workflow: "auto",
        model: "openai-oauth/codex-mini",
        providers: [
          {
            name: "openai-oauth",
            type: "openai-oauth",
            models: [{ id: "codex-mini" }],
          },
        ],
      },
      configPath,
      env,
    );

    const apiKeySecret = "sk-live-secret-abcdef";
    const oauthAccess = "oa-access-secret-1111";
    const oauthRefresh = "oa-refresh-secret-2222";

    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-1",
        credential: {
          type: "oauth",
          access: oauthAccess,
          refresh: oauthRefresh,
          expires: Date.now() + 3600_000,
          login: "dev@example.com",
        },
        authenticatedAt: Date.now(),
      },
      env,
    );

    const setCap = createCaptureIo();
    expect(await runApp(["auth", "set", "anthropic", apiKeySecret], setCap.io, { env })).toBe(0);

    const statusCap = createCaptureIo();
    expect(await runApp(["auth", "status", "--config", configPath], statusCap.io, { env })).toBe(0);
    const statusOut = statusCap.stdout.join("\n");
    expect(statusOut).toContain("anthropic: ***");
    expect(statusOut).toContain("openai-oauth: acct-1");
    expect(statusOut).not.toContain(apiKeySecret);
    expect(statusOut).not.toContain(oauthAccess);
    expect(statusOut).not.toContain(oauthRefresh);

    const logoutCap = createCaptureIo();
    expect(
      await runApp(["auth", "logout", "openai-oauth", "--config", configPath], logoutCap.io, { env }),
    ).toBe(0);
    const logoutOut = logoutCap.stdout.join("\n");
    expect(logoutOut).toContain("Removed accounts: 1");
    expect(logoutOut).toContain("Removed 1 orphaned provider configuration(s).");

    const updated = loadConfigFile(configPath, env);
    expect(updated.providers).toEqual([]);
    expect(updated.model).toBeUndefined();
  });

  it("executes run end-to-end against a real local SSE mock and writes a file via file_write", async () => {
    const home = createTempDir("rin-app-run-home-");
    const workspace = createTempDir("rin-app-run-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const mock = createMockOpenAiServer((_body, callIndex) => {
      if (callIndex === 0) {
        return createToolCallSseResponse("call_1", "file_write", {
          path: "hello.txt",
          content: "written by rin app test",
        });
      }
      return createTextSseResponse("Created hello.txt.");
    });
    activeMocks.push(mock);

    saveConfigFile(
      {
        mode: "agent",
        workflow: "turbo",
        model: "local/mock-model",
        providers: [
          {
            name: "local",
            type: "openai-compatible",
            baseURL: mock.url,
            models: [{ id: "mock-model" }],
          },
        ],
      },
      configPath,
      env,
    );

    const cap = createCaptureIo();
    const code = await runApp(
      ["run", "--config", configPath, "--workspace", workspace, "Create hello.txt"],
      cap.io,
      { env },
    );

    expect(code).toBe(0);
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("written by rin app test");
    const output = cap.stdout.join("\n");
    expect(output).toContain("Created hello.txt.");
    expect(output).toContain("stopReason=stop");
    expect(output).toContain("session=");
    expect(output).toContain("usage=(");
  });

  it("denies swarm in agent mode and succeeds in orchestrator mode with role aliases", async () => {
    const home = createTempDir("rin-app-swarm-home-");
    const workspace = createTempDir("rin-app-swarm-ws-");
    const configPath = join(home, "config.json");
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
    activeMocks.push(mock);

    saveConfigFile(
      {
        mode: "agent",
        workflow: "turbo",
        model: "local/default-model",
        providers: [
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
        ],
        orchestratorAliases: {
          explorer: "local/explorer-model",
          coder: "local/coder-model",
        },
      },
      configPath,
      env,
    );

    const deniedCap = createCaptureIo();
    const deniedCode = await runApp(
      ["swarm", "--config", configPath, "--workspace", workspace, "@explorer inspect"],
      deniedCap.io,
      { env },
    );
    expect(deniedCode).toBe(1);
    expect(deniedCap.stderr.join("\n")).toContain("orchestrator");

    const okCap = createCaptureIo();
    const okCode = await runApp(
      [
        "swarm",
        "--mode",
        "orchestrator",
        "--config",
        configPath,
        "--workspace",
        workspace,
        "@explorer inspect",
      ],
      okCap.io,
      { env },
    );
    expect(okCode).toBe(0);
    const out = okCap.stdout.join("\n");
    expect(out).toContain("explorer");
    expect(out).toContain("coder");
    expect(out).toContain("Coder finished implementation.");
  });

  it("cancels web duplicate-service prompt cleanly without stopping the existing server", async () => {
    const home = createTempDir("rin-app-web-home-");
    const workspace = createTempDir("rin-app-web-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const existing = startBackendServer({
      workspace,
      configPath,
      mode: "agent",
      workflow: "turbo",
      webuiEnabled: false,
      env,
    });
    activeServers.push(existing);

    let promptedQuestion = "";
    const cap = createCaptureIo(async (question) => {
      promptedQuestion = question;
      return "q";
    });

    const code = await runApp(
      ["web", "--config", configPath, "--workspace", workspace],
      cap.io,
      { env },
    );

    expect(code).toBe(0);
    expect(promptedQuestion).toContain("[a] attach (default), [s] stop and restart, [q] cancel:");
    expect(cap.stdout.join("\n")).toContain("cancelled");

    const healthRes = await fetch(`${existing.url}/api/backend`);
    expect(healthRes.ok).toBe(true);
  });

  it("exits cleanly when tui is launched without an interactive TTY", async () => {
    const home = createTempDir("rin-app-tui-nontty-");
    const workspace = createTempDir("rin-app-tui-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const cap = createCaptureIo();

    const code = await runApp(
      ["tui", "--config", configPath, "--workspace", workspace],
      cap.io,
      { env, interactive: false },
    );

    expect(code).toBe(1);
    expect(cap.stderr.join("\n")).toContain("Interactive TUI requires a TTY terminal");
  });

  it("parses autopilot command and runs continuously until completion promise", async () => {
    const parsed = parseAppArgs(["autopilot", "--max-iterations", "3", "finish", "task"]);
    expect(parsed.command).toBe("autopilot");
    expect(parsed.mode).toBe("autopilot");
    expect(parsed.maxIterations).toBe(3);
    expect(parsed.positionals).toEqual(["finish", "task"]);

    let calls = 0;
    const mock = createMockOpenAiServer((_body, callIndex) => {
      calls = callIndex + 1;
      return createTextSseResponse(
        callIndex === 0 ? "Working on step 1..." : "All done! <promise>TASK_COMPLETE</promise>",
      );
    });
    activeMocks.push(mock);

    const home = createTempDir("rin-app-autopilot-home-");
    const workspace = createTempDir("rin-app-autopilot-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    saveConfigFile(
      {
        mode: "agent",
        workflow: "request-review",
        model: "local/mock-model",
        providers: [
          {
            name: "local",
            type: "openai-compatible",
            baseURL: mock.url,
            models: [{ id: "mock-model" }],
          },
        ],
      },
      configPath,
      env,
    );

    const cap = createCaptureIo();
    const code = await runApp(
      ["autopilot", "--config", configPath, "--workspace", workspace, "--max-iterations", "5", "complete the work"],
      cap.io,
      { env },
    );
    expect(code).toBe(0);
    expect(calls).toBe(2);
    const out = cap.stdout.join("\n");
    expect(out).toContain("[autopilot] iteration 1/5 completed=false");
    expect(out).toContain("[autopilot] iteration 2/5 completed=true");
    expect(out).toContain("iterations=2 completed=true");
  });

  it("lists built-in sub-swarm workflows and supports swarm execution in autopilot mode", async () => {
    const parsedWf = parseAppArgs(["workflows"]);
    expect(parsedWf.command).toBe("workflows");

    const home = createTempDir("rin-app-wf-home-");
    const workspace = createTempDir("rin-app-wf-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const mock = createMockOpenAiServer(() => createTextSseResponse("Explored repository."));
    activeMocks.push(mock);

    saveConfigFile(
      {
        mode: "agent",
        workflow: "request-review",
        model: "local/mock-model",
        providers: [
          {
            name: "local",
            type: "openai-compatible",
            baseURL: mock.url,
            models: [{ id: "mock-model" }],
          },
        ],
      },
      configPath,
      env,
    );

    const wfCap = createCaptureIo();
    const wfCode = await runApp(
      ["workflows", "--config", configPath, "--workspace", workspace],
      wfCap.io,
      { env },
    );
    expect(wfCode).toBe(0);
    const wfOut = wfCap.stdout.join("\n");
    expect(wfOut).toContain("explore | Explore");
    expect(wfOut).toContain("frontend | Frontend");
    expect(wfOut).toContain("orchestrator | Orchestrator");

    const swarmCap = createCaptureIo();
    const swarmCode = await runApp(
      [
        "swarm",
        "--mode",
        "autopilot",
        "--workflow-id",
        "explore",
        "--config",
        configPath,
        "--workspace",
        workspace,
        "Inspect workspace",
      ],
      swarmCap.io,
      { env },
    );
    expect(swarmCode).toBe(0);
    expect(swarmCap.stdout.join("\n")).toContain("[explorer | local/mock-model | ok]");
  });
});
