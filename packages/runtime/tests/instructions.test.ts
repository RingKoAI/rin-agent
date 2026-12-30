import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentHarness, type ProviderConfig } from "../index.ts";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sseText(text: string): Response {
  const chunk = (payload: Record<string, unknown>): string => `data: ${JSON.stringify(payload)}\n\n`;
  const body =
    chunk({ choices: [{ delta: { content: text }, finish_reason: null }] }) +
    chunk({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

describe("harness AGENTS.md injection", () => {
  it("passes workspace AGENTS.md as the system prompt and appends an explicit system prompt", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
        bodies.push((await request.json()) as Record<string, unknown>);
        return sseText("ok");
      },
    });
    const home = tempDir("rin-instructions-home-");
    const workspace = tempDir("rin-instructions-ws-");
    mkdirSync(join(workspace, ".git"), { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# Project Rules\nAlways run tests.");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const providers: ProviderConfig[] = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        models: [{ id: "mock-model" }],
      },
    ];
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "turbo",
      model: "local/mock-model",
      providers,
      env,
    });
    try {
      await harness.runPrompt("hello");
      const first = bodies[0]?.["messages"] as Array<Record<string, unknown>>;
      expect(first[0]?.["role"]).toBe("system");
      expect(String(first[0]?.["content"])).toContain("Instructions from:");
      expect(String(first[0]?.["content"])).toContain("Always run tests.");

      await harness.runPrompt("hello", { systemPrompt: "Be concise." });
      const second = bodies[1]?.["messages"] as Array<Record<string, unknown>>;
      expect(second[0]?.["role"]).toBe("system");
      expect(String(second[0]?.["content"])).toContain("Always run tests.");
      expect(String(second[0]?.["content"])).toContain("Be concise.");
    } finally {
      await harness.close();
      server.stop(true);
    }
  });

  it("includes Rin identity and active model in runtime system prompt even without AGENTS.md, and updates on model switch", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
        bodies.push((await request.json()) as Record<string, unknown>);
        return sseText("ok");
      },
    });
    const home = tempDir("rin-instructions-empty-home-");
    const workspace = tempDir("rin-instructions-empty-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const providers: ProviderConfig[] = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        models: [{ id: "mock-model" }, { id: "mock-model-v2" }],
      },
    ];
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "turbo",
      model: "local/mock-model",
      providers,
      env,
    });
    try {
      await harness.runPrompt("hello");
      const firstMessages = bodies[0]?.["messages"] as Array<Record<string, unknown>>;
      const firstSys = String(firstMessages[0]?.["content"] ?? "");
      expect(firstMessages[0]?.["role"]).toBe("system");
      expect(firstSys).toContain("You are Rin, the coding agent for Rin Agent.");
      expect(firstSys).toContain("You are powered by the model local/mock-model.");
      expect(firstSys).not.toContain("Instructions from:");

      harness.setModel("local/mock-model-v2");
      await harness.runPrompt("hello again");
      const secondMessages = bodies[1]?.["messages"] as Array<Record<string, unknown>>;
      const secondSys = String(secondMessages[0]?.["content"] ?? "");
      expect(secondSys).toContain("You are powered by the model local/mock-model-v2.");
    } finally {
      await harness.close();
      server.stop(true);
    }
  });
});
