import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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

describe("harness thinking level mapping (DSH-style)", () => {
  it("resolves per-model wire values and omits the parameter for empty off", async () => {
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
    const home = tempDir("rin-thinking-home-");
    const workspace = tempDir("rin-thinking-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const providers: ProviderConfig[] = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        models: [
          {
            id: "mapped-model",
            reasoningEfforts: { off: "", low: "low", high: "high", max: "xhigh" },
          },
          { id: "plain-model" },
        ],
      },
    ];
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "turbo",
      model: "local/mapped-model",
      thinkingLevel: "max",
      providers,
      env,
    });
    try {
      expect(harness.thinkingLevel).toBe("max");
      await harness.runPrompt("hello");
      expect(bodies.at(-1)?.["reasoning_effort"]).toBe("xhigh");

      harness.setThinkingLevel("off");
      await harness.runPrompt("hello");
      expect("reasoning_effort" in bodies.at(-1)!).toBe(false);

      harness.setThinkingLevel("low");
      await harness.runPrompt("hello");
      expect(bodies.at(-1)?.["reasoning_effort"]).toBe("low");

      harness.setModel("local/plain-model");
      harness.setThinkingLevel("max");
      await harness.runPrompt("hello");
      // Undeclared models fall back to sending the level name unchanged.
      expect(bodies.at(-1)?.["reasoning_effort"]).toBe("max");

      expect(() => harness.setThinkingLevel("extreme" as never)).toThrow(/Invalid thinking level/);
    } finally {
      await harness.close();
      server.stop(true);
    }
  });
});
