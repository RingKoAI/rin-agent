import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replayMessages } from "@ringko-ai/session";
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

describe("harness auto compaction persistence", () => {
  it("summarizes old turns into a compaction event plus retained tail events", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        const url = new URL(request.url);
        if (!url.pathname.endsWith("/chat/completions")) return new Response("Not Found", { status: 404 });
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (body.stream !== true) {
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: "SUMMARY TEXT" } }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          });
        }
        return sseText("done");
      },
    });
    const home = tempDir("rin-compaction-home-");
    const workspace = tempDir("rin-compaction-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const providers: ProviderConfig[] = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        models: [{ id: "mock-model", contextWindow: 10000 }],
      },
    ];
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "turbo",
      model: "local/mock-model",
      providers,
      env,
      compaction: { enabled: true, ratio: 0.8, keepRecent: 4, margin: 2000 },
    });
    const session = harness.sessions.create({ title: "long", model: "local/mock-model" });
    for (let index = 0; index < 30; index += 1) {
      harness.sessions.append(session.id, {
        type: index % 2 === 0 ? "user" : "assistant",
        content: `turn-${index} ` + "x".repeat(600),
      });
    }
    try {
      await harness.runPrompt("new question", { sessionId: session.id });
      const events = harness.sessions.readEvents(session.id);
      const compactions = events.filter((event) => event.type === "compaction");
      expect(compactions).toHaveLength(1);
      expect(compactions[0]?.type === "compaction" ? compactions[0].summary : "").toBe("SUMMARY TEXT");
      const replayed = replayMessages(events);
      expect(replayed.some((message) => message.content.includes("[Compacted context]\nSUMMARY TEXT"))).toBe(true);
      expect(replayed.some((message) => message.role === "user" && message.content === "new question")).toBe(true);
      const streamRequests = bodies.filter((body) => body.stream === true);
      expect(streamRequests).toHaveLength(1);
      const messages = streamRequests[0]?.["messages"] as Array<Record<string, unknown>>;
      expect(messages.some((message) => String(message["content"]).includes("[Compacted context]\nSUMMARY TEXT"))).toBe(true);
      expect(messages.length).toBeLessThan(30);
    } finally {
      await harness.close();
      server.stop(true);
    }
  });
});
