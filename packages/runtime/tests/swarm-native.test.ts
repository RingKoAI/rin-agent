import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode, WorkflowPreset } from "@ringko-ai/configs";
import { NativeSwarmStore } from "@ringko-ai/workflow";
import { createAgentHarness, startBackendServer } from "../index.ts";

interface RecordedRequest {
  readonly model?: string;
  readonly messages: Array<{ readonly role?: string; readonly content?: unknown }>;
  readonly tools?: Array<{ readonly function?: { readonly name?: string } }>;
}

interface MockServer {
  readonly url: string;
  readonly requests: RecordedRequest[];
  close(): void;
}

interface TestHarnessOptions {
  readonly mode?: PermissionMode;
  readonly workflow?: WorkflowPreset;
  readonly workspace?: string;
  readonly home?: string;
  readonly swarm?: {
    readonly monitorTickMs?: number;
    readonly monitorQuietMs?: number;
    readonly monitorDormantAfterMs?: number;
  };
}

const tempDirs: string[] = [];
const activeHarnesses: Array<ReturnType<typeof createAgentHarness>> = [];
const activeMocks: MockServer[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sseChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function textResponse(text: string): Response {
  const body = sseChunk({ choices: [{ delta: { content: text }, finish_reason: null }] })
    + sseChunk({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } })
    + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function toolCallResponse(id: string, name: string, args: Record<string, unknown>): Response {
  const body = sseChunk({
    choices: [{
      delta: {
        tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
      finish_reason: null,
    }],
  })
    + sseChunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 20, completion_tokens: 10 } })
    + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

function quotaResponse(): Response {
  return new Response(
    JSON.stringify({ error: { message: "Rate limit exceeded: quota exhausted", type: "insufficient_quota" } }),
    { status: 429, headers: { "Content-Type": "application/json" } },
  );
}

function createMockOpenAiServer(
  handler: (body: RecordedRequest, callIndex: number) => Response,
): MockServer {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
      const raw = (await request.json()) as RecordedRequest;
      requests.push(raw);
      return handler(raw, requests.length - 1);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close(): void { server.stop(true); },
  };
}

function createSwarmHarness(mock: MockServer, options: TestHarnessOptions = {}) {
  const workspace = options.workspace ?? createTempDir("rin-native-swarm-ws-");
  const home = options.home ?? createTempDir("rin-native-swarm-home-");
  const harness = createAgentHarness({
    workspace,
    mode: options.mode ?? "orchestrator",
    workflow: options.workflow ?? "turbo",
    model: "local/mock-model",
    providers: [{
      name: "local",
      type: "openai-compatible",
      baseURL: mock.url,
      models: [{ id: "mock-model" }, { id: "quota-model" }],
    }],
    env: { RIN_HOME: home },
    providerMaxRetries: 0,
    ...(options.swarm !== undefined ? { swarm: options.swarm } : {}),
  });
  activeHarnesses.push(harness);
  return { harness, workspace, home };
}

function createCoordinatorSession(harness: ReturnType<typeof createAgentHarness>): string {
  return harness.sessions.create({
    title: "Native swarm test",
    model: harness.runtime.model?.selector ?? null,
    mode: harness.runtime.mode,
    workflow: harness.runtime.workflow,
  }).id;
}

function systemText(request: RecordedRequest | undefined): string {
  if (request === undefined) return "";
  return request.messages
    .filter((message) => message.role === "system")
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
}

function userTexts(request: RecordedRequest | undefined): string[] {
  if (request === undefined) return [];
  return request.messages
    .filter((message) => message.role === "user")
    .map((message) => (typeof message.content === "string" ? message.content : ""));
}

function toolNames(request: RecordedRequest | undefined): string[] {
  if (request === undefined) return [];
  return (request.tools ?? []).flatMap((tool) => {
    const name = tool.function?.name;
    return typeof name === "string" ? [name] : [];
  });
}

function isWorkerRequest(request: RecordedRequest | undefined, name: string): boolean {
  return systemText(request).includes(`You are @${name}, a worker in a native swarm.`);
}

function isNarratorRequest(request: RecordedRequest | undefined): boolean {
  return systemText(request).includes("You are the swarm narrator.");
}

function isMonitorRequest(request: RecordedRequest | undefined): boolean {
  return systemText(request).includes("You are the swarm stall monitor.");
}

function isCoordinatorRequest(request: RecordedRequest | undefined): boolean {
  return systemText(request).includes("Native swarm capability");
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for native swarm state.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop();
    if (harness !== undefined) await harness.close();
  }
  while (activeMocks.length > 0) {
    activeMocks.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("native swarm harness integration", () => {
  it("injects coordinator swarm tools and guidance only in orchestrate mode and keeps the base registry clean", async () => {
    const mock = createMockOpenAiServer(() => textResponse("ok"));
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);

    await harness.runPrompt("Check available tools.");
    const orchestrateRequest = mock.requests[0];
    expect(orchestrateRequest).toBeDefined();
    const orchestrateTools = toolNames(orchestrateRequest);
    expect(orchestrateTools).toContain("swarm");
    expect(orchestrateTools).toContain("post_message");
    expect(orchestrateTools).toContain("read_board");
    expect(systemText(orchestrateRequest)).toContain("Native swarm capability");
    expect(harness.tools.list().map((tool) => tool.name)).not.toContain("swarm");

    const workerRegistry = harness.createSwarmWorkerToolRegistry(["read"]);
    const workerTools = workerRegistry.list().map((tool) => tool.name);
    expect(workerTools).not.toContain("swarm");
    expect(workerTools).not.toContain("dispatch_task");
    expect(workerTools).not.toContain("ask_user");
    expect(workerTools).toContain("file_read");

    harness.setMode("agent");
    await harness.runPrompt("Check available tools again.");
    const agentRequest = mock.requests[1];
    expect(agentRequest).toBeDefined();
    expect(toolNames(agentRequest)).not.toContain("swarm");
    expect(toolNames(agentRequest)).not.toContain("post_message");
    expect(systemText(agentRequest)).not.toContain("Native swarm capability");
  });

  it("runs a worker in its own session, posts its report, and queues a coordinator wakeup", async () => {
    let alphaRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "alpha")) {
        alphaRequests += 1;
        if (alphaRequests === 1) {
          return toolCallResponse("call_alpha_post", "post_message", { text: "@coordinator alpha finished the check" });
        }
        return textResponse("alpha is done for now");
      }
      return textResponse("coordinator acknowledged");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, {
      name: "alpha",
      brief: "Check the workspace and report one fact.",
    });
    await waitFor(() => {
      const member = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "alpha");
      const snapshot = harness.swarm.getSnapshot(coordinatorId);
      return member?.status === "waiting" && snapshot?.messages.some((message) => message.from === "alpha") === true;
    });

    const status = harness.swarm.getStatus(coordinatorId);
    const alpha = status?.members.find((entry) => entry.name === "alpha");
    expect(alpha).toBeDefined();
    expect(alpha?.roleKind).toBe("worker");
    expect(alpha?.status).toBe("waiting");
    expect(alpha?.posts).toBe(1);
    expect(alpha?.lastPostSeq).toBe(2);
    expect(alphaRequests).toBe(2);

    const workerSession = harness.sessions.getMeta(alpha?.sessionId ?? "");
    expect(workerSession).toBeDefined();
    expect(workerSession?.id).not.toBe(coordinatorId);
    expect(workerSession?.archived).toBe(true);
    expect(harness.sessions.readEvents(workerSession?.id ?? "").length).toBeGreaterThan(0);

    const workerRequests = mock.requests.filter((request) => isWorkerRequest(request, "alpha"));
    expect(workerRequests).toHaveLength(2);
    const workerToolNames = toolNames(workerRequests[0]);
    expect(workerToolNames).toContain("post_message");
    expect(workerToolNames).toContain("read_board");
    expect(workerToolNames).toContain("swarm_wait");
    expect(workerToolNames).not.toContain("swarm");
    expect(systemText(workerRequests[0])).not.toContain("Native swarm capability");

    const pending = harness.wakeups.peek(coordinatorId);
    expect(pending.some((event) => event.source === "swarm" && event.summary.includes("@alpha"))).toBe(true);

    await harness.runPrompt("Continue.", { sessionId: coordinatorId });
    const coordinatorRequest = mock.requests.find((request) => isCoordinatorRequest(request));
    expect(coordinatorRequest).toBeDefined();
    expect(toolNames(coordinatorRequest)).toContain("swarm");
    expect(userTexts(coordinatorRequest).some((content) => content.includes("Wakeup Notifications") && content.includes("Swarm message #"))).toBe(true);
  });

  it("parks a worker on swarm_wait without another model request", async () => {
    let betaRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "beta")) {
        betaRequests += 1;
        if (betaRequests === 1) {
          return toolCallResponse("call_beta_wait", "swarm_wait", { mentions_only: true });
        }
        return textResponse("unexpected second model call");
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, { name: "beta", brief: "Wait for a follow-up." });
    await waitFor(() => harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "beta")?.status === "waiting");

    const beta = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "beta");
    expect(betaRequests).toBe(1);
    expect(beta?.turns).toBe(1);
    expect(beta?.wakeMode).toBe("mentions");
    const snapshot = harness.swarm.getSnapshot(coordinatorId);
    expect(snapshot?.head).toBe(1);
    expect(snapshot?.messages.filter((message) => message.from === "beta")).toHaveLength(0);
  });

  it("falls back to posting a worker final text when it did not use post_message", async () => {
    let gammaRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "gamma")) {
        gammaRequests += 1;
        if (gammaRequests === 1) return textResponse("Gamma completed the task but did not call post_message.");
        return textResponse("unexpected extra call");
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, { name: "gamma", brief: "Report the result." });
    await waitFor(() => {
      const member = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "gamma");
      const snapshot = harness.swarm.getSnapshot(coordinatorId);
      return member?.status === "waiting" && snapshot?.messages.some((message) => message.from === "gamma") === true;
    });

    const snapshot = harness.swarm.getSnapshot(coordinatorId);
    const reports = snapshot?.messages.filter((message) => message.from === "gamma") ?? [];
    expect(gammaRequests).toBe(1);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.kind).toBe("report");
    expect(reports[0]?.content.startsWith("@coordinator ")).toBe(true);
    expect(harness.wakeups.peek(coordinatorId).some((event) => event.source === "swarm")).toBe(true);
  });

  it("lets the narrator write a validated overview", async () => {
    let narratorRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isNarratorRequest(body)) {
        narratorRequests += 1;
        if (narratorRequests === 1) {
          return toolCallResponse("call_narrator_view", "swarm_view", {
            view: { headline: "Narrator check", goal: { title: "Test goal" } },
          });
        }
        return textResponse("No overview change needed.");
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, {
      name: "narrator",
      brief: "Keep the user-facing overview current.",
    });
    await waitFor(() => {
      const member = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "narrator");
      return member?.status === "waiting" && harness.swarm.getOverview(coordinatorId)?.headline === "Narrator check";
    });

    const narrator = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "narrator");
    expect(narrator?.roleKind).toBe("narrator");
    expect(narratorRequests).toBe(2);
    const overview = harness.swarm.getOverview(coordinatorId);
    expect(overview?.headline).toBe("Narrator check");
    expect(overview?.goal?.title).toBe("Test goal");
    const narratorRequest = mock.requests.find((request) => isNarratorRequest(request));
    expect(toolNames(narratorRequest)).toContain("swarm_view");
    expect(toolNames(narratorRequest)).toContain("read_board");
    expect(toolNames(narratorRequest)).not.toContain("post_message");
    expect(toolNames(narratorRequest)).not.toContain("swarm_wait");
  });

  it("wakes the monitor on a timer while ordinary workers are idle", async () => {
    let monitorRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isMonitorRequest(body)) {
        monitorRequests += 1;
        return textResponse("No nudge needed.");
      }
      if (isWorkerRequest(body, "theta")) {
        return toolCallResponse("call_theta_wait", "swarm_wait", { mentions_only: true });
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock, {
      swarm: { monitorTickMs: 50, monitorQuietMs: 50, monitorDormantAfterMs: 2000 },
    });
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, { name: "theta", brief: "Wait for a follow-up." });
    await waitFor(() => harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "theta")?.status === "waiting");
    await harness.swarm.addWorker(coordinatorId, {
      name: "monitor",
      brief: "Watch for stalls and nudge the coordinator only when needed.",
    });
    await waitFor(() => monitorRequests >= 2, 8000);

    const monitorRequestsLog = mock.requests.filter((request) => isMonitorRequest(request));
    expect(monitorRequestsLog.length).toBeGreaterThanOrEqual(2);
    const monitorTools = toolNames(monitorRequestsLog[0]);
    expect(monitorTools).toContain("read_board");
    expect(monitorTools).toContain("post_message");
    expect(monitorTools).not.toContain("swarm_wait");
    expect(monitorTools).not.toContain("swarm");
    expect(userTexts(monitorRequestsLog[1]).some((content) => content.includes("Scheduled stall check"))).toBe(true);
  });

  it("recovers from quota failures with a model cooldown and rejects another worker on that model", async () => {
    const mock = createMockOpenAiServer((body) => {
      if (body.model === "quota-model") return quotaResponse();
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const coordinatorId = createCoordinatorSession(harness);

    await harness.swarm.addWorker(coordinatorId, {
      name: "quota",
      brief: "Try the quota model and report.",
      model: "local/quota-model",
    });
    await waitFor(() => harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "quota")?.status === "failed", 8000);

    const failed = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "quota");
    expect(failed?.lastError).toBeDefined();
    const quoted = harness.swarm.listModels().models.find((model) => model.selector === "local/quota-model");
    expect(quoted?.available).toBe(false);
    expect(quoted?.unavailableUntil).toBeNumber();
    await expect(harness.swarm.addWorker(coordinatorId, {
      name: "quota2",
      brief: "Should be rejected while the model is cooling down.",
      model: "local/quota-model",
    })).rejects.toThrow(/cooling down/);

    const switched = await harness.swarm.setWorkerModel(coordinatorId, "quota", "local/mock-model");
    const revived = switched.members.find((entry) => entry.name === "quota");
    expect(revived?.model).toBe("local/mock-model");
    expect(revived?.status).toBe("waiting");
    expect(revived?.sessionId).toBe(failed?.sessionId);
    expect(harness.sessions.readEvents(revived?.sessionId ?? "").length).toBeGreaterThan(0);
  });

  it("rejects write-capable workers when the workflow requires approval", async () => {
    const mock = createMockOpenAiServer(() => textResponse("ok"));
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock, { workflow: "request-review" });
    const coordinatorId = createCoordinatorSession(harness);

    await expect(harness.swarm.addWorker(coordinatorId, {
      name: "writer",
      brief: "Edit the workspace.",
    })).rejects.toThrow(/approval/i);
    expect(harness.swarm.getStatus(coordinatorId)).toBeUndefined();
  });

  it("serves swarm snapshots and auto-wakes the coordinator from a worker post", async () => {
    let deltaRequests = 0;
    let coordinatorRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "delta")) {
        deltaRequests += 1;
        if (deltaRequests === 1) {
          return toolCallResponse("call_delta_post", "post_message", { text: "@coordinator delta finished the check" });
        }
        return textResponse("delta is done for now");
      }
      if (isCoordinatorRequest(body)) {
        coordinatorRequests += 1;
        return textResponse("Coordinator integrated the delta report.");
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const server = startBackendServer({ harness, webuiEnabled: false });
    const tracked = activeHarnesses.indexOf(harness);
    if (tracked >= 0) activeHarnesses.splice(tracked, 1);
    try {
      const coordinatorId = createCoordinatorSession(harness);
      const idle = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm`);
      expect(idle.status).toBe(200);
      expect(await idle.json()).toEqual({ swarm: null });
      const badLimit = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm?messages=0`);
      expect(badLimit.status).toBe(400);

      await harness.swarm.addWorker(coordinatorId, {
        name: "delta",
        brief: "Check and report to the coordinator.",
      });
      await waitFor(async () => {
        if (coordinatorRequests === 0) return false;
        const snapshotResponse = await fetch(`${server.url}/api/sessions/${coordinatorId}/snapshot`);
        if (!snapshotResponse.ok) return false;
        const snapshot = (await snapshotResponse.json()) as { busy?: boolean };
        return snapshot.busy === false;
      }, 8000);

      const coordinatorRequest = mock.requests.find((request) => isCoordinatorRequest(request));
      expect(coordinatorRequest).toBeDefined();
      const wakeupText = userTexts(coordinatorRequest).find((content) => content.includes("Wakeup Notifications") && content.includes("Swarm message #"));
      expect(wakeupText).toBeDefined();
      expect(wakeupText?.startsWith("[swarm]\n\n")).toBe(true);
      expect(wakeupText?.includes("[Native swarm]")).toBe(false);
      const wakeEvent = harness.sessions.readEvents(coordinatorId).find((event) => event.type === "user" && event.content.startsWith("[swarm]\n\n"));
      expect(wakeEvent).toBeDefined();

      const response = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        swarm: {
          members: Array<{ name: string; status: string }>;
          messages: Array<{ from: string; content: string }>;
          head: number;
        } | null;
      };
      expect(body.swarm).not.toBeNull();
      expect(body.swarm?.members.some((member) => member.name === "delta")).toBe(true);
      expect(body.swarm?.messages.some((message) => message.from === "delta" && message.content.includes("delta finished"))).toBe(true);
      expect(body.swarm?.head).toBeGreaterThanOrEqual(2);

      const sinceResponse = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm?since=1&messages=10`);
      expect(sinceResponse.status).toBe(200);
      const sinceBody = (await sinceResponse.json()) as { swarm: { messages: Array<{ seq: number; from: string }> } | null };
      expect(sinceBody.swarm?.messages.map((message) => message.seq)).toEqual([2]);
      expect(sinceBody.swarm?.messages[0]?.from).toBe("delta");
      const badSince = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm?since=999`);
      expect(badSince.status).toBe(400);
    } finally {
      await server.stop();
    }
  }, 15_000);

  it("deletes a coordinator swarm and its worker sessions", async () => {
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "worker")) {
        return toolCallResponse("call_worker_wait", "swarm_wait", { mentions_only: true });
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const { harness } = createSwarmHarness(mock);
    const server = startBackendServer({ harness, webuiEnabled: false });
    const tracked = activeHarnesses.indexOf(harness);
    if (tracked >= 0) activeHarnesses.splice(tracked, 1);
    try {
      const coordinatorId = createCoordinatorSession(harness);
      await harness.swarm.addWorker(coordinatorId, {
        name: "worker",
        brief: "Wait for a follow-up.",
      });
      await waitFor(() => harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "worker")?.status === "waiting");
      const workerSessionId = harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "worker")?.sessionId;
      expect(workerSessionId).toBeDefined();

      const response = await fetch(`${server.url}/api/sessions/${coordinatorId}`, { method: "DELETE" });
      expect(response.status).toBe(200);
      expect(harness.sessions.getMeta(coordinatorId)).toBeUndefined();
      expect(harness.sessions.getMeta(workerSessionId ?? "")).toBeUndefined();
      const missing = await fetch(`${server.url}/api/sessions/${coordinatorId}/swarm`);
      expect(missing.status).toBe(404);
    } finally {
      await server.stop();
    }
  }, 15_000);

  it("restores persisted swarm state and wakes a stopped worker after restart", async () => {
    let deltaRequests = 0;
    const mock = createMockOpenAiServer((body) => {
      if (isWorkerRequest(body, "delta")) {
        deltaRequests += 1;
        if (deltaRequests === 1) {
          return toolCallResponse("call_delta_wait", "swarm_wait", { mentions_only: true });
        }
        return textResponse("delta resumed after restart");
      }
      return textResponse("ok");
    });
    activeMocks.push(mock);
    const first = createSwarmHarness(mock);
    let coordinatorId = "";
    let workerSessionId: string | undefined;
    let sessionDir = "";
    try {
      coordinatorId = createCoordinatorSession(first.harness);
      await first.harness.swarm.addWorker(coordinatorId, {
        name: "delta",
        brief: "Wait for a follow-up.",
      });
      await waitFor(() => first.harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "delta")?.status === "waiting");
      workerSessionId = first.harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "delta")?.sessionId;
      expect(workerSessionId).toBeDefined();
      sessionDir = first.harness.sessions.directory(coordinatorId);
    } finally {
      await first.harness.close();
      const tracked = activeHarnesses.indexOf(first.harness);
      if (tracked >= 0) activeHarnesses.splice(tracked, 1);
    }

    const store = new NativeSwarmStore({ sessionDir, coordinatorSessionId: coordinatorId });
    const roster = store.readRoster();
    store.writeRoster({
      ...roster,
      members: roster.members.map((member) => (
        member.name === "delta" ? { ...member, status: "working" as const } : member
      )),
    });

    const second = createSwarmHarness(mock, { workspace: first.workspace, home: first.home });
    const restored = second.harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "delta");
    expect(restored?.status).toBe("stopped");
    expect(restored?.turns).toBe(1);
    expect(second.harness.sessions.getMeta(workerSessionId ?? "")?.archived).toBe(true);

    await second.harness.swarm.postMessage(coordinatorId, undefined, "@delta resume after restart");
    await waitFor(() => {
      const delta = second.harness.swarm.getStatus(coordinatorId)?.members.find((entry) => entry.name === "delta");
      return delta?.turns === 2 && delta.status === "waiting";
    });
    expect(deltaRequests).toBe(2);
  });
});
