import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTOPILOT_UNAVAILABLE_ASK_MESSAGE } from "@ringko-ai/tool";
import { createAgentHarness, startBackendServer, type BackendServer } from "../index.ts";

interface RecordedRequest {
  readonly model: string;
  readonly messages: Array<Record<string, unknown>>;
  readonly tools?: Array<{ readonly function?: { readonly name?: string } }>;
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
    const srv = activeServers.pop();
    if (srv) await srv.stop();
  }
  while (activeMocks.length > 0) {
    const mock = activeMocks.pop();
    mock?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Sub-swarm dispatch_task and /api/workflows", () => {
  it("routes dispatch_task presets in orchestrator/autopilot mode with role-scoped capabilities and fails closed in agent mode", async () => {
    const mock = createMockOpenAiServer((body) => {
      const sys = String(body.messages.find((m) => m.role === "system")?.content ?? "");
      if (sys.includes("read-only mode")) {
        return createTextSseResponse("Mapped src/index.ts cleanly.");
      }
      return createTextSseResponse("Implemented frontend view.");
    });
    activeMocks.push(mock);

    const workspace = createTempDir("rin-subswarm-ws-");
    const home = createTempDir("rin-subswarm-home-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const harness = createAgentHarness({
      workspace,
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
      env,
    });

    try {
      const denied = await harness.tools.execute(
        "dispatch_task",
        { role: "explore", prompt: "Inspect workspace" },
        { workspace, mode: harness.runtime.mode, workflow: harness.runtime.workflow },
      );
      expect(denied.ok).toBe(false);
      expect(denied.error).toContain("denied");

      harness.setMode("orchestrator");
      const exploreResult = await harness.tools.execute(
        "dispatch_task",
        { role: "explore", prompt: "Map files" },
        { workspace, mode: harness.runtime.mode, workflow: harness.runtime.workflow },
      );
      expect(exploreResult.ok).toBe(true);
      expect(exploreResult.output).toContain("Mapped src/index.ts");

      const exploreTools = (mock.requests[0]?.tools ?? []).map((t) => t.function?.name);
      expect(exploreTools).toEqual(["ask_user", "file_grep", "file_read", "file_tree", "todo_read"]);

      harness.setMode("autopilot");
      const frontendResult = await harness.tools.execute(
        "dispatch_task",
        { role: "frontend", prompt: "Build header" },
        { workspace, mode: harness.runtime.mode, workflow: harness.runtime.workflow },
      );
      expect(frontendResult.ok).toBe(true);
      expect(frontendResult.output).toContain("Implemented frontend view.");

      const frontendTools = (mock.requests[1]?.tools ?? []).map((t) => t.function?.name);
      expect(frontendTools).toContain("file_write");
      expect(frontendTools).toContain("shell_exec");
    } finally {
      await harness.close();
    }
  });

  it("exposes built-in workflows and role presets on GET /api/workflows", async () => {
    const workspace = createTempDir("rin-wf-api-ws-");
    const home = createTempDir("rin-wf-api-home-");
    const configPath = join(home, "config.json");
    const server = startBackendServer({
      workspace,
      configPath,
      mode: "orchestrator",
      workflow: "request-review",
      webuiEnabled: false,
      env: { RIN_HOME: home },
    });
    activeServers.push(server);

    const res = await fetch(`${server.url}/api/workflows`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workflows: Array<{ id: string }>;
      roles: Array<{ name: string; capabilities: string[] }>;
    };
    const workflowIds = body.workflows.map((wf) => wf.id);
    expect(workflowIds).toContain("explore");
    expect(workflowIds).toContain("frontend");
    expect(workflowIds).toContain("backend");
    expect(workflowIds).toContain("architect");
    expect(workflowIds).toContain("tester");
    expect(workflowIds).toContain("orchestrator");
    expect(body.roles.find((r) => r.name === "explorer")?.capabilities).toEqual(["read"]);
  });

  it("ask_user auto-replies in autopilot mode even with a handler, and delegates interactively in agent mode", async () => {
    const workspace = createTempDir("rin-ask-ws-");
    const home = createTempDir("rin-ask-home-");
    const harness = createAgentHarness({
      workspace,
      mode: "autopilot",
      workflow: "turbo",
      env: { RIN_HOME: home },
    });

    try {
      let handlerCalled = false;
      const autopilotRes = await harness.tools.execute(
        "ask_user",
        { questions: [{ question: "Which framework?" }] },
        {
          workspace,
          mode: "autopilot",
          workflow: "turbo",
          askUser: async () => {
            handlerCalled = true;
            return { answers: [{ id: "q1", selected: ["React"] }] };
          },
        },
      );
      expect(autopilotRes.ok).toBe(true);
      expect(autopilotRes.output).toBe(AUTOPILOT_UNAVAILABLE_ASK_MESSAGE);
      expect(handlerCalled).toBe(false);

      const interactiveRes = await harness.tools.execute(
        "ask_user",
        {
          questions: [
            {
              id: "fw",
              question: "Which framework?",
              options: [{ label: "React" }, { label: "Vue" }],
            },
          ],
        },
        {
          workspace,
          mode: "agent",
          workflow: "request-review",
          askUser: async (req) => {
            expect(req.questions[0]?.id).toBe("fw");
            return { answers: [{ id: "fw", selected: ["React"] }] };
          },
        },
      );
      expect(interactiveRes.ok).toBe(true);
      expect(interactiveRes.output).toContain("fw (Which framework?): React");
    } finally {
      await harness.close();
    }
  });

  it("inherits plugin/custom tools in runSubtask and exposes registered skills on GET /api/skills", async () => {
    const mock = createMockOpenAiServer(() => createTextSseResponse("Done."));
    activeMocks.push(mock);

    const workspace = createTempDir("rin-inherit-ws-");
    const home = createTempDir("rin-inherit-home-");
    const configPath = join(home, "config.json");
    const server = startBackendServer({
      workspace,
      configPath,
      mode: "orchestrator",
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
      webuiEnabled: false,
      env: { RIN_HOME: home },
    });
    activeServers.push(server);

    server.harness.tools.register({
      name: "custom_inspect",
      description: "Custom read tool",
      riskLevel: "read",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { ok: true, output: "ok" };
      },
    });
    server.harness.skills.register({
      name: "demo-skill",
      description: "Demo skill description",
      path: join(workspace, "SKILL.md"),
    });

    const subRes = await server.harness.tools.execute(
      "dispatch_task",
      { role: "explore", prompt: "Inspect" },
      { workspace, mode: "orchestrator", workflow: "turbo" },
    );
    expect(subRes.ok).toBe(true);
    const subTools = (mock.requests[0]?.tools ?? []).map((t) => t.function?.name);
    expect(subTools).toContain("custom_inspect");

    const skillsRes = await fetch(`${server.url}/api/skills`);
    expect(skillsRes.status).toBe(200);
    const skills = (await skillsRes.json()) as Array<{ name: string }>;
    expect(skills.some((s) => s.name === "demo-skill")).toBe(true);

    const todoEvents: string[] = [];
    server.harness.events.subscribe((ev) => todoEvents.push(ev.kind), { kinds: ["todo.*"] });
    const writeTodo = await server.harness.tools.execute(
      "todo_write",
      { items: [{ id: "t1", title: "Finish batch 2", status: "in_progress" }] },
      { workspace, mode: "orchestrator", workflow: "turbo" },
    );
    expect(writeTodo.ok).toBe(true);
    expect(server.harness.todos.list().length).toBe(1);
    expect(todoEvents).toEqual(["todo.updated"]);
    const readTodo = await server.harness.tools.execute(
      "todo_read",
      {},
      { workspace, mode: "read-only", workflow: "request-review" },
    );
    expect(readTodo.ok).toBe(true);
    expect(readTodo.output).toContain("Finish batch 2");
  });

  it("wires TimerScheduler -> WakeupQueue -> runPrompt and emits agent.* events on EventBus", async () => {
    const mock = createMockOpenAiServer(() => createTextSseResponse("Handled wakeup."));
    activeMocks.push(mock);

    const workspace = createTempDir("rin-wakeup-ws-");
    const home = createTempDir("rin-wakeup-home-");
    const harness = createAgentHarness({
      workspace,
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
      env: { RIN_HOME: home },
    });

    try {
      const seenKinds: string[] = [];
      harness.events.subscribe((ev) => seenKinds.push(ev.kind), {
        kinds: ["timer.*", "wakeup.*", "agent.*"],
      });

      const session = harness.sessions.create({ title: "Wakeup test" });
      const waitReady = harness.wakeups.waitForWakeup(session.id, { timeoutMs: 1000 });
      harness.timers.scheduleOnce({
        id: "t-check",
        sessionId: session.id,
        delayMs: 10,
        summary: "Background build finished",
        priority: "high",
      });
      expect(await waitReady).toBe(true);

      const outcome = await harness.runPrompt("Continue", { sessionId: session.id });
      expect(outcome.result.content).toBe("Handled wakeup.");

      const userMsg = mock.requests[0]?.messages.find((m) => m.role === "user");
      expect(String(userMsg?.["content"] ?? "")).toContain("[Wakeup Notifications (1)]");
      expect(String(userMsg?.["content"] ?? "")).toContain("source=timer priority=high taskId=t-check");
      expect(seenKinds).toContain("timer.fired");
      expect(seenKinds).toContain("wakeup.enqueued");
      expect(seenKinds).toContain("wakeup.consumed");
      expect(seenKinds).toContain("agent.turn");
      expect(seenKinds).toContain("agent.text");
    } finally {
      await harness.close();
    }
  });
});
