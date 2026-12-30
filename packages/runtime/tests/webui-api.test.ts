import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile } from "@ringko-ai/configs";
import { startBackendServer, type BackendServer } from "../index.ts";

interface RecordedBody {
  model: string;
  messages: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function textSse(text: string): Response {
  return new Response(
    sseChunk({ choices: [{ delta: { content: text }, finish_reason: null }] }) +
      sseChunk({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 10 },
      }) +
      "data: [DONE]\n\n",
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

function toolCallSse(id: string, name: string, args: Record<string, unknown>): Response {
  return new Response(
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
    }) +
      sseChunk({
        choices: [{ delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 25, completion_tokens: 15 },
      }) +
      "data: [DONE]\n\n",
    { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
  );
}

async function collectSse(
  response: Response,
  onEvent?: (event: string, data: unknown) => void | Promise<void>,
): Promise<Array<{ event: string; data: unknown }>> {
  const events: Array<{ event: string; data: unknown }> = [];
  const reader = response.body?.getReader();
  if (!reader) return events;
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length === 0) continue;
      const data: unknown = JSON.parse(dataLines.join("\n"));
      events.push({ event, data });
      await onEvent?.(event, data);
    }
  }
  return events;
}

const tempDirs: string[] = [];
const activeServers: BackendServer[] = [];
const activeClosers: Array<() => void> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.stop();
  }
  while (activeClosers.length > 0) {
    activeClosers.pop()!();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("WebUI backend contract", () => {
  it("supports providers, settings, chat streaming, sessions, usage, workspace, projects and uploads", async () => {
    const requests: RecordedBody[] = [];
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/models")) {
          return Response.json({ data: [{ id: "mock-a" }, { id: "mock-b" }] });
        }
        if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
        const body = (await request.json()) as RecordedBody;
        requests.push(body);
        if (body["stream"] === false) {
          return Response.json({
            choices: [
              {
                message: { role: "assistant", content: "Compacted summary from mock." },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 8, completion_tokens: 4 },
          });
        }
        if (String(body.messages.at(-1)?.["content"] ?? "").includes("Summarize the conversation")) {
          return textSse("Compacted summary from mock.");
        }
        return textSse("Hello from mock");
      },
    });
    activeClosers.push(() => mock.stop(true));

    const home = tempDir("rin-webui-home-");
    const workspace = tempDir("rin-webui-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const server = startBackendServer({
      workspace,
      env,
      mode: "agent",
      workflow: "turbo",
      webuiEnabled: true,
      compaction: { keepRecent: 2 },
    });
    activeServers.push(server);
    const base = server.url;
    const jsonHeaders = { "Content-Type": "application/json" };

    // Providers CRUD via the WebUI contract.
    const saveRes = await fetch(`${base}/api/providers`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        model: "local/mock-a",
        small_model: "local/mock-a",
        providers: [
          {
            name: "local",
            type: "openai-compatible",
            baseURL: `http://127.0.0.1:${mock.port}/v1`,
            enabled: true,
            models: [
              {
                id: "mock-a",
                name: "Mock A",
                contextWindow: 32_000,
                reasoningEfforts: { off: "off", low: "low", high: "high", xhigh: "xhigh" },
              },
            ],
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);
    const saveInfo = (await saveRes.json()) as {
      model: string;
      modelId: string;
      thinkingLevels: string[];
      context: { limit: number };
      providers: Array<{ name: string; models: string[] }>;
    };
    expect(saveInfo.modelId).toBe("local/mock-a");
    expect(saveInfo.thinkingLevels).toContain("xhigh");
    expect(saveInfo.context.limit).toBe(32_000);
    expect(saveInfo.providers[0]?.models).toEqual(["mock-a"]);

    const file = (await (await fetch(`${base}/api/providers`)).json()) as {
      providers: Array<{ name: string; models: Array<{ id: string; contextWindow?: number; reasoningEfforts?: Record<string, string> }> }>;
      builtinPresets: unknown[];
    };
    expect(file.providers[0]?.models[0]?.contextWindow).toBe(32_000);
    expect(file.providers[0]?.models[0]?.reasoningEfforts?.["xhigh"]).toBe("xhigh");
    expect(file.builtinPresets.length).toBeGreaterThan(0);

    const presetRes = await fetch(`${base}/api/presets`);
    expect(presetRes.status).toBe(200);
    expect(((await presetRes.json()) as { presets: unknown[] }).presets.length).toBeGreaterThan(0);

    const discoverRes = await fetch(`${base}/api/providers/models`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        type: "openai-compatible",
        baseURL: `http://127.0.0.1:${mock.port}/v1`,
        apiKey: "test-key",
      }),
    });
    expect(discoverRes.status).toBe(200);
    const discovered = (await discoverRes.json()) as { models: Array<{ id: string }> };
    expect(discovered.models.map((model) => model.id)).toEqual(["mock-a", "mock-b"]);

    const contextPreview = await fetch(`${base}/api/providers/context`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ provider: { name: "local", type: "openai-compatible" }, model: { id: "mock-a", name: "Mock A" } }),
    });
    expect(contextPreview.status).toBe(200);
    expect(((await contextPreview.json()) as { automatic: { contextWindow: number } }).automatic.contextWindow).toBe(32_000);

    // Settings endpoints.
    const thinkingRes = await fetch(`${base}/api/thinking`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ level: "xhigh" }),
    });
    expect(thinkingRes.status).toBe(200);
    expect(((await thinkingRes.json()) as { thinking: string }).thinking).toBe("xhigh");

    const uiRes = await fetch(`${base}/api/ui`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ expandTools: true, favoriteModels: ["local/mock-a"] }),
    });
    expect(uiRes.status).toBe(200);
    const uiInfo = (await uiRes.json()) as { expandTools: boolean; favoriteModels: string[] };
    expect(uiInfo.expandTools).toBe(true);
    expect(uiInfo.favoriteModels).toEqual(["local/mock-a"]);

    const accessRes = await fetch(`${base}/api/access`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ preset: "read-only" }),
    });
    expect(accessRes.status).toBe(200);
    expect(server.harness.runtime.mode).toBe("read-only");
    expect(((await accessRes.json()) as { permissionPreset: string }).permissionPreset).toBe("read-only");
    const defaultAccess = await fetch(`${base}/api/access`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ preset: "default" }),
    });
    expect(defaultAccess.status).toBe(200);
    expect(server.harness.runtime.mode).toBe("agent");

    const modeRes = await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ workflow: "turbo" }),
    });
    expect(modeRes.status).toBe(200);
    expect(server.harness.runtime.workflow).toBe("turbo");
    expect(((await modeRes.json()) as { mode: { id: string } }).mode.id).toBe("turbo");

    const modelRes = await fetch(`${base}/api/model`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ model: "local/mock-a" }),
    });
    expect(modelRes.status).toBe(200);
    expect(loadConfigFile(join(home, "config.json"), env).thinking).toBe("xhigh");

    // Chat streaming.
    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "Hello there" }),
    });
    expect(chatRes.status).toBe(200);
    const events = await collectSse(chatRes);
    const sessionEvent = events.find((entry) => entry.event === "session");
    const sessionId = (sessionEvent?.data as { sessionId: string }).sessionId;
    expect(sessionId.length).toBeGreaterThan(0);
    expect(events.some((entry) => entry.event === "delta")).toBe(true);
    expect(events.some((entry) => entry.event === "assistant")).toBe(true);
    expect(events.some((entry) => entry.event === "done")).toBe(true);
    // DSH-style xhigh wire value forwarded verbatim.
    expect(requests.at(-1)?.["reasoning_effort"]).toBe("xhigh");

    const snapRes = await fetch(`${base}/api/sessions/${sessionId}/snapshot`);
    expect(snapRes.status).toBe(200);
    const snapshot = (await snapRes.json()) as {
      id: string;
      busy: boolean;
      messages: Array<{ role: string; content: string }>;
      events: Array<{ type: string }>;
      usage: { calls: number; totalTokens: number | null } | null;
    };
    expect(snapshot.busy).toBe(false);
    expect(snapshot.messages.some((message) => message.role === "user" && message.content === "Hello there")).toBe(true);
    expect(snapshot.messages.some((message) => message.role === "assistant" && message.content === "Hello from mock")).toBe(true);
    expect(snapshot.events.some((entry) => entry.type === "run/completed")).toBe(true);
    expect(snapshot.usage?.calls).toBeGreaterThan(0);

    const sessions = (await (await fetch(`${base}/api/sessions`)).json()) as Array<{ id: string; title: string }>;
    expect(Array.isArray(sessions)).toBe(true);
    expect(sessions.some((session) => session.id === sessionId)).toBe(true);

    const list = (await (await fetch(`${base}/api/sessions/${sessionId}`)).json()) as { messages: unknown[] };
    expect(list.messages.length).toBeGreaterThanOrEqual(2);

    const trajectory = (await (
      await fetch(`${base}/api/sessions/${sessionId}/trajectory`)
    ).json()) as { records: Array<{ kind: string }>; lastSeq: number };
    expect(trajectory.records.some((record) => record.kind === "user")).toBe(true);
    expect(trajectory.records.some((record) => record.kind === "assistant")).toBe(true);
    expect(trajectory.lastSeq).toBeGreaterThan(0);

    const context = (await (await fetch(`${base}/api/sessions/${sessionId}/context`)).json()) as {
      used: number;
      limit: number;
      ratio: number;
    };
    expect(context.limit).toBe(32_000);
    expect(context.ratio).toBeGreaterThanOrEqual(0);

    const feedbackSet = await fetch(`${base}/api/sessions/${sessionId}/feedback`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ index: 1, value: "up" }),
    });
    expect(feedbackSet.status).toBe(200);
    expect(await (await fetch(`${base}/api/sessions/${sessionId}/feedback`)).json()).toEqual({ "1": "up" });

    const renameRes = await fetch(`${base}/api/sessions/${sessionId}/title`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ title: "Renamed" }),
    });
    expect(renameRes.status).toBe(200);
    expect(((await renameRes.json()) as { title: string }).title).toBe("Renamed");

    const archiveRes = await fetch(`${base}/api/sessions/${sessionId}/archive`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ archived: true }),
    });
    expect(archiveRes.status).toBe(200);
    const forkRes = await fetch(`${base}/api/sessions/${sessionId}/fork`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({}),
    });
    expect(forkRes.status).toBe(200);
    const forkId = ((await forkRes.json()) as { sessionId: string }).sessionId;
    expect(forkId).not.toBe(sessionId);
    const forkSnapshot = (await (await fetch(`${base}/api/sessions/${forkId}/snapshot`)).json()) as {
      messages: Array<{ content: string }>;
    };
    expect(forkSnapshot.messages.some((message) => message.content === "Hello from mock")).toBe(true);

    // Manual compaction path (the mock summarizes on the dedicated prompt).
    await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId: forkId, prompt: "Second" }),
    }).then((response) => response.text());
    const compactRes = await fetch(`${base}/api/compact`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ sessionId: forkId }),
    });
    expect(compactRes.status).toBe(200);
    const compacted = (await compactRes.json()) as { compacted: boolean; summary: string | null };
    expect(compacted.compacted).toBe(true);
    expect(compacted.summary).toBe("Compacted summary from mock.");

    const usage = (await (await fetch(`${base}/api/usage?limit=10`)).json()) as {
      total: number;
      summary: { calls: number } | null;
      requests: unknown[];
    };
    expect(usage.total).toBeGreaterThanOrEqual(2);
    expect(usage.summary?.calls).toBeGreaterThanOrEqual(2);
    expect(usage.requests.length).toBeGreaterThanOrEqual(1);

    // Sessions delete.
    const deleteRes = await fetch(`${base}/api/sessions/${forkId}`, { method: "DELETE" });
    expect(deleteRes.status).toBe(200);
    expect(((await deleteRes.json()) as { deleted: boolean }).deleted).toBe(true);

    // Projects, filesystem browser, workspace files and uploads.
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "hello.txt"), "workspace hello", "utf8");
    const projects = (await (await fetch(`${base}/api/projects`)).json()) as {
      current: string;
      projects: Array<{ id: string; path: string }>;
      workspace: string;
    };
    expect(projects.projects.length).toBeGreaterThan(0);
    expect(projects.current).toBeTruthy();

    const otherDir = tempDir("rin-other-project-");
    const addProjectRes = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: otherDir, name: "Other" }),
    });
    expect(addProjectRes.status).toBe(200);
    const afterAdd = (await addProjectRes.json()) as { projects: Array<{ name: string; id: string }> };
    const other = afterAdd.projects.find((entry) => entry.name === "Other");
    expect(other).toBeDefined();

    // Rename project over PATCH /api/projects/:id and reject duplicate names.
    const renameProjectRes = await fetch(`${base}/api/projects/${other!.id}`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ name: "Other Renamed" }),
    });
    expect(renameProjectRes.status).toBe(200);
    const afterRename = (await renameProjectRes.json()) as { projects: Array<{ name: string; id: string }> };
    expect(afterRename.projects.find((entry) => entry.id === other!.id)?.name).toBe("Other Renamed");

    // List sessions scoped to a non-active project without switching.
    const projectSessionsRes = await fetch(`${base}/api/projects/${other!.id}/sessions`);
    expect(projectSessionsRes.status).toBe(200);
    expect(Array.isArray(await projectSessionsRes.json())).toBe(true);

    // Live-switch to the added project and switch back.
    const originalCurrentId = projects.current;
    const switchToOther = await fetch(`${base}/api/projects/${other!.id}/current`, { method: "POST" });
    expect(switchToOther.status).toBe(200);
    expect(((await switchToOther.json()) as { current: string }).current).toBe(other!.id);

    const switchBack = await fetch(`${base}/api/projects/${originalCurrentId}/current`, { method: "POST" });
    expect(switchBack.status).toBe(200);
    expect(((await switchBack.json()) as { current: string }).current).toBe(originalCurrentId);

    const removeProjectRes = await fetch(`${base}/api/projects/${other!.id}`, { method: "DELETE" });
    expect(removeProjectRes.status).toBe(200);

    const listed = (await (await fetch(`${base}/api/fs/list?path=${encodeURIComponent(home)}`)).json()) as {
      path: string;
      entries: unknown[];
    };
    expect(listed.path).toBe(home);
    const mkdirRes = await fetch(`${base}/api/fs/mkdir`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ path: home, name: "created-by-test" }),
    });
    expect(mkdirRes.status).toBe(200);
    expect(existsSync(join(home, "created-by-test"))).toBe(true);

    const workspaceFiles = (await (await fetch(`${base}/api/workspace/files?path=`)).json()) as {
      entries: Array<{ name: string; directory: boolean; path: string }>;
    };
    expect(workspaceFiles.entries.some((entry) => entry.name === "src" && entry.directory)).toBe(true);
    const workspaceFile = (await (
      await fetch(`${base}/api/workspace/file?path=src/hello.txt`)
    ).json()) as { content: string; binary: boolean };
    expect(workspaceFile.content).toBe("workspace hello");
    const traversal = await fetch(`${base}/api/workspace/file?path=../outside.txt`);
    expect(traversal.status).toBe(400);

    const form = new FormData();
    form.append("file", new File(["uploaded body"], "note.txt", { type: "text/plain" }));
    const uploadRes = await fetch(`${base}/api/upload`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as { files: Array<{ name: string; path: string }> };
    expect(uploaded.files[0]?.name).toBe("note.txt");
    expect(uploaded.files[0]?.path.startsWith(".rin/uploads/")).toBe(true);
    expect(readFileSync(join(workspace, uploaded.files[0]!.path), "utf8")).toBe("uploaded body");

    // Sync stream delivers a reset notice and survives authentication-free local mode.
    const syncRes = await fetch(`${base}/api/sync`);
    expect(syncRes.status).toBe(200);
    const syncReader = syncRes.body!.getReader();
    const firstSync = new TextDecoder().decode((await syncReader.read()).value);
    expect(firstSync).toContain("event: sync");
    await syncReader.cancel();
  });

  it("streams tool calls with approval, records tool log, and supports steering", async () => {
    let call = 0;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const mock = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
        const body = (await request.json()) as RecordedBody;
        call += 1;
        const lastContent = String(body.messages.at(-1)?.["content"] ?? "");
        if (
          body.messages.some(
            (message) => message["role"] === "tool" && message["tool_call_id"] === "call_write_1",
          )
        ) {
          return textSse("Approved task done");
        }
        if (lastContent.includes("approval-task")) {
          return toolCallSse("call_write_1", "file_write", {
            path: "approved.txt",
            content: "approved-content",
          });
        }
        if (lastContent.includes("steer-after")) {
          return textSse("Steered answer");
        }
        if (lastContent.includes("initial-task")) {
          // Delay the first stream so the test can submit steering mid-run.
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                const encoder = new TextEncoder();
                controller.enqueue(
                  encoder.encode(sseChunk({ choices: [{ delta: { content: "Working" }, finish_reason: null }] })),
                );
                await firstGate;
                controller.enqueue(
                  encoder.encode(
                    sseChunk({ choices: [{ delta: { content: " done" }, finish_reason: null }] }) +
                      sseChunk({
                        choices: [{ delta: {}, finish_reason: "stop" }],
                        usage: { prompt_tokens: 5, completion_tokens: 3 },
                      }) +
                      "data: [DONE]\n\n",
                  ),
                );
                controller.close();
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
          );
        }
        return textSse("Steered answer");
      },
    });
    activeClosers.push(() => mock.stop(true));

    const home = tempDir("rin-webui-tool-home-");
    const workspace = tempDir("rin-webui-tool-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const server = startBackendServer({
      workspace,
      env,
      mode: "agent",
      workflow: "turbo",
      webuiEnabled: false,
    });
    activeServers.push(server);
    const base = server.url;
    const jsonHeaders = { "Content-Type": "application/json" };
    const saveRes = await fetch(`${base}/api/providers`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({
        model: "local/mock-a",
        providers: [
          {
            name: "local",
            type: "openai-compatible",
            baseURL: `http://127.0.0.1:${mock.port}/v1`,
            models: [{ id: "mock-a" }],
          },
        ],
      }),
    });
    expect(saveRes.status).toBe(200);

    // Request-review workflow requires approval for file writes.
    await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ workflow: "request-review" }),
    });
    const toolChat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "approval-task" }),
    });
    expect(toolChat.status).toBe(200);
    const toolEvents = await collectSse(toolChat, async (event, data) => {
      if (event === "approval") {
        const approval = data as { id: string; toolName: string };
        expect(approval.toolName).toBe("file_write");
        const response = await fetch(`${base}/api/approval`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ id: approval.id, approved: true, scope: "saved" }),
        });
        expect(response.status).toBe(200);
      }
    });
    expect(toolEvents.some((entry) => entry.event === "approval")).toBe(true);
    expect(toolEvents.some((entry) => entry.event === "tool")).toBe(true);
    expect(toolEvents.some((entry) => entry.event === "done")).toBe(true);
    expect(readFileSync(join(workspace, "approved.txt"), "utf8")).toBe("approved-content");
    const sessionId = (toolEvents.find((entry) => entry.event === "session")?.data as { sessionId: string }).sessionId;

    const toolLog = (await (await fetch(`${base}/api/sessions/${sessionId}/tool-log`)).json()) as {
      entries: Array<{ name: string; status: string }>;
    };
    expect(toolLog.entries.some((entry) => entry.name === "file_write" && entry.status === "success")).toBe(true);
    const permissions = (await (await fetch(`${base}/api/permissions`)).json()) as {
      rules: Array<{ tool: string; behavior: string }>;
    };
    expect(permissions.rules.some((rule) => rule.tool === "file_write" && rule.behavior === "allow")).toBe(true);

    // Steering while a run is active.
    await fetch(`${base}/api/mode`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ workflow: "turbo" }),
    });
    const steerChat = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt: "initial-task" }),
    });
    const events: Array<{ event: string; data: unknown }> = [];
    let steered = false;
    const collectPromise = collectSse(steerChat, async (event, data) => {
      events.push({ event, data });
      if (event === "delta" && !steered) {
        steered = true;
        const activeSession = (events.find((entry) => entry.event === "session")?.data as { sessionId: string }).sessionId;
        const steerRes = await fetch(`${base}/api/sessions/${activeSession}/steer`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ id: "steer_1", prompt: "steer-after" }),
        });
        expect(steerRes.status).toBe(200);
      }
    });
    // Wait until the test has queued steering, then release the mock stream.
    for (let attempt = 0; attempt < 100 && !steered; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(steered).toBe(true);
    releaseFirst?.();
    await collectPromise;
    expect(events.some((entry) => entry.event === "user")).toBe(true);
    expect(events.some((entry) => entry.event === "done")).toBe(true);
    const steeredUser = events.find((entry) => entry.event === "user")?.data as { id: string; content: string };
    expect(steeredUser.id).toBe("steer_1");
    expect(events.some((entry) => entry.event === "assistant" && (entry.data as { content: string }).content.includes("Steered answer"))).toBe(true);
  });
});
