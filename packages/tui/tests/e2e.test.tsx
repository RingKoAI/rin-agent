import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile, saveConfigFile, setApiKey, setOAuthAccount } from "@ringko-ai/configs";
import { createAgentHarness } from "@ringko-ai/runtime";
import { launchTui, loadTuiPreferences, stripAnsi } from "../index.ts";

const ESC = String.fromCharCode(0x1b);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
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

class MockStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  private readonly queue: string[] = [];
  setRawMode(enabled: boolean): this {
    this.isRaw = enabled;
    return this;
  }
  setEncoding(_encoding: BufferEncoding): this {
    return this;
  }
  resume(): this {
    return this;
  }
  pause(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  read(): string | null {
    return this.queue.shift() ?? null;
  }
  pushInput(chunk: string): void {
    this.queue.push(chunk);
    this.emit("readable");
    this.emit("data", chunk);
  }
}

class MockStdout extends EventEmitter {
  isTTY = true;
  columns: number;
  rows = 30;
  readonly chunks: string[] = [];
  constructor(columns = 90) {
    super();
    this.columns = columns;
  }
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }
  output(): string {
    return this.chunks.join("");
  }
  plainOutput(): string {
    return stripAnsi(this.output());
  }
}

function asReadStream(stream: MockStdin): NodeJS.ReadStream {
  return stream as unknown as NodeJS.ReadStream;
}
function asWriteStream(stream: MockStdout): NodeJS.WriteStream {
  return stream as unknown as NodeJS.WriteStream;
}

async function waitForOutput(
  stdout: MockStdout,
  predicate: (text: string) => boolean,
  timeoutMs = 8000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const plain = stdout.plainOutput();
    if (predicate(plain)) return plain;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for expected output. Captured:\n${stdout.plainOutput()}`);
}

async function waitForChunkOutput(
  stdout: MockStdout,
  startIndex: number,
  predicate: (text: string) => boolean,
  timeoutMs = 8000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const plain = stripAnsi(stdout.chunks.slice(startIndex).join(""));
    if (predicate(plain)) return plain;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for new output after chunk ${startIndex}. Captured:\n${stripAnsi(stdout.chunks.slice(startIndex).join(""))}`,
  );
}

describe("launchTui end-to-end Ink session", () => {
  test("handles Shift+Tab, Ctrl+T, /help, file_write approval via 'a', and /exit", async () => {
    const workspace = makeTempDir("rin-tui-e2e-");
    const targetFile = join(workspace, "hello.txt");
    let requestCount = 0;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        requestCount += 1;
        if (requestCount === 1) {
          const toolArgs = JSON.stringify({ path: "hello.txt", content: "hi from ink tui" });
          const body = [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    reasoning_content: "Planning to write hello.txt.",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_write_1",
                        type: "function",
                        function: { name: "file_write", arguments: toolArgs },
                      },
                    ],
                  },
                },
              ],
            })}`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
            "data: [DONE]",
            "",
          ].join("\n\n");
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        }
        const body = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Wrote hello.txt successfully." } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
          "data: [DONE]",
          "",
        ].join("\n\n");
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });

    const stdin = new MockStdin();
    const stdout = new MockStdout(90);
    const modeChanges: string[] = [];
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "request-review",
      model: "local/mock-model",
      providers: [
        {
          name: "local",
          type: "openai",
          baseURL: `http://127.0.0.1:${server.port}/v1`,
          models: [{ id: "mock-model" }],
        },
      ],
      env: { RIN_HOME: makeTempDir("rin-tui-e2e-home-"), OPENAI_API_KEY: "test-local-key" },
    });

    try {
      const tuiPromise = launchTui({
        harness,
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        color: false,
        version: "0.2.0",
        onModeChange: (nextMode) => modeChanges.push(nextMode),
      });

      await waitForOutput(stdout, (text) => text.includes("Rin Agent v0.2.0"));

      // Shift+Tab cycles agent -> orchestrator
      stdin.pushInput(`${ESC}[Z`);
      await waitForOutput(stdout, (text) => text.includes("Mode switched to orchestrator."));

      // Ctrl+T toggles thinking display -> expanded
      stdin.pushInput("\x14");
      await waitForOutput(stdout, (text) => text.includes("Thinking display: expanded."));

      // /help lists grouped commands
      stdin.pushInput("/help");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Session:"));

      // Prompt triggers file_write -> ApprovalDialog -> 'a' allow_session
      stdin.pushInput("create hello.txt");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Approval required"));
      stdin.pushInput("a");

      await waitForOutput(stdout, (text) => text.includes("Wrote hello.txt successfully."));
      expect(readFileSync(targetFile, "utf8")).toBe("hi from ink tui");

      const transcript = stdout.plainOutput();
      expect(transcript).toContain('Allowed "file_write" for this session.');
      expect(transcript).toContain("Planning to write hello.txt.");
      expect(transcript).toMatch(/✻ Cooked for \d+s · mock-model · orchestrator · done \d{2}:\d{2}/);

      stdin.pushInput("/exit");
      stdin.pushInput("\r");
      const exit = await tuiPromise;
      expect(exit.turns).toBe(1);
      expect(exit.mode).toBe("orchestrator");
      expect(modeChanges).toEqual(["orchestrator"]);
    } finally {
      await harness.close();
      server.stop(true);
    }
  });

  test("handles live /mode, /auth masking, /model selector, /status dialog, and /logout cleanup", async () => {
    const home = makeTempDir("rin-tui-live-home-");
    const workspace = makeTempDir("rin-tui-live-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const apiKeySecret = "sk-never-show-this-key-999";
    const oauthAccessSecret = "oa-never-show-access-888";
    const oauthRefreshSecret = "oa-never-show-refresh-777";

    setApiKey("deepseek", apiKeySecret, env, { providerType: "deepseek" });
    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-main",
        authenticatedAt: Date.now(),
        credential: {
          type: "oauth",
          access: oauthAccessSecret,
          refresh: oauthRefreshSecret,
          expires: Date.now() + 3600_000,
          login: "dev@rin.test",
        },
      },
      env,
    );

    const providers = [
      { name: "openai-oauth", type: "openai-oauth", models: [{ id: "gpt-5" }, { id: "o4-mini" }] },
      {
        name: "deepseek",
        type: "deepseek",
        baseURL: "https://api.deepseek.com/v1",
        models: [{ id: "deepseek-chat" }],
      },
    ];

    saveConfigFile(
      {
        mode: "agent",
        workflow: "request-review",
        model: "openai-oauth/gpt-5",
        providers,
      },
      configPath,
      env,
    );

    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "request-review",
      model: "openai-oauth/gpt-5",
      providers,
      env,
    });

    const stdin = new MockStdin();
    const stdout = new MockStdout(90);

    try {
      const tuiPromise = launchTui({
        harness,
        configPath,
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        color: false,
      });

      await waitForOutput(stdout, (text) => text.includes("Rin Agent"));

      stdin.pushInput("/mode orchestrator");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Mode set to orchestrator."));
      expect(harness.runtime.mode).toBe("orchestrator");

      stdin.pushInput("/auth");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("deepseek: ***"));
      const authOutput = stdout.plainOutput();
      expect(authOutput).toContain("openai-oauth: acct-main");
      expect(authOutput).toContain("dev@rin.test");
      expect(authOutput).not.toContain(apiKeySecret);
      expect(authOutput).not.toContain(oauthAccessSecret);
      expect(authOutput).not.toContain(oauthRefreshSecret);

      stdin.pushInput("/model");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Select model"));
      stdin.pushInput("deepseek-chat");
      await waitForOutput(stdout, (text) => text.includes("1 options"));
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Model set to deepseek/deepseek-chat."));
      expect(harness.runtime.model?.selector).toBe("deepseek/deepseek-chat");

      stdin.pushInput("/status");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Settings") && text.includes("Session ID"));
      const afterStatusChunk = stdout.chunks.length;
      stdin.pushInput(ESC);
      await waitForChunkOutput(stdout, afterStatusChunk, (text) => text.includes("Enter send"));

      stdin.pushInput("/logout openai-oauth");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Signed out of openai-oauth"));
      expect(harness.runtime.providers.some((p) => p.name === "openai-oauth")).toBe(false);
      expect(harness.runtime.providers.some((p) => p.name === "deepseek")).toBe(true);

      stdin.pushInput("/exit");
      stdin.pushInput("\r");
      const exit = await tuiPromise;
      expect(exit.mode).toBe("orchestrator");
    } finally {
      await harness.close();
    }
  });

  test("edits configuration from the Config page and persists mode to the active config file", async () => {
    const home = makeTempDir("rin-tui-config-home-");
    const workspace = makeTempDir("rin-tui-config-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    saveConfigFile({ mode: "agent", workflow: "request-review" }, configPath, env);
    const harness = createAgentHarness({ workspace, mode: "agent", workflow: "request-review", env });
    const stdin = new MockStdin();
    const stdout = new MockStdout(90);
    try {
      const tuiPromise = launchTui({
        harness,
        configPath,
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        color: false,
      });
      await waitForOutput(stdout, (text) => text.includes("Rin Agent"));
      stdin.pushInput("/config");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Permission mode: agent"));
      // Show reasoning(0) -> Expand tools(1) -> Mouse capture(2) -> Thinking effort(3) -> Context compaction(4) -> Permission mode(5)
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Permission mode: orchestrator"));
      await waitForOutput(stdout, (text) => text.includes("Saved. Changes apply to subsequent runs."));
      expect(harness.runtime.mode).toBe("orchestrator");
      expect(loadConfigFile(configPath, env).mode).toBe("orchestrator");
      const beforeCloseChunk = stdout.chunks.length;
      stdin.pushInput(ESC);
      await waitForChunkOutput(stdout, beforeCloseChunk, (text) => text.includes("Enter send"));
      stdin.pushInput("/effort off");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Thinking effort set to off."));
      expect(harness.thinkingLevel).toBe("off");
      expect(loadConfigFile(configPath, env).thinking).toBe("off");
      expect(loadConfigFile(configPath, env).mode).toBe("orchestrator");
      stdin.pushInput("/exit");
      stdin.pushInput("\r");
      const exit = await tuiPromise;
      expect(exit.mode).toBe("orchestrator");
    } finally {
      await harness.close();
    }
  });

  test("restores a saved session, runs a local !shell command, and starts a new session", async () => {
    const home = makeTempDir("rin-tui-session-home-");
    const workspace = makeTempDir("rin-tui-session-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const harness = createAgentHarness({ workspace, mode: "agent", workflow: "request-review", env });
    const seeded = harness.sessions.create({ title: "Seeded", model: "local/mock", mode: "agent" });
    harness.sessions.append(seeded.id, { type: "user", content: "earlier question" });
    harness.sessions.append(seeded.id, { type: "assistant", content: "earlier answer" });

    const stdin = new MockStdin();
    const stdout = new MockStdout(90);
    try {
      const tuiPromise = launchTui({
        harness,
        sessionId: seeded.id,
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        color: false,
      });

      await waitForOutput(stdout, (text) => text.includes("earlier answer"));

      stdin.pushInput("!echo rin-shell");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Exit 0"));
      const afterShellChunk = stdout.chunks.length;
      stdin.pushInput("\x0f"); // Ctrl+O expands tool details
      await waitForChunkOutput(stdout, afterShellChunk, (text) => text.includes("rin-shell"));

      stdin.pushInput("/new");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("What would you like to work on?"));

      const afterNewChunk = stdout.chunks.length;
      stdin.pushInput("/resume");
      stdin.pushInput("\r");
      await waitForChunkOutput(stdout, afterNewChunk, (text) => text.includes("Select a session"));
      stdin.pushInput("Seeded");
      await waitForOutput(stdout, (text) => text.includes("1 options"));
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes(`resumed ${seeded.id}`));
      await waitForOutput(stdout, (text) => text.includes("earlier answer"));

      stdin.pushInput("/exit");
      stdin.pushInput("\r");
      const exit = await tuiPromise;
      expect(exit.sessionId).toBe(seeded.id);
    } finally {
      await harness.close();
    }
  });
test("Ctrl+S saves the highlighted model as default and opens the default settings menu", async () => {
    const home = makeTempDir("rin-tui-defaults-home-");
    const workspace = makeTempDir("rin-tui-defaults-ws-");
    const configPath = join(home, "config.json");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    const providers = [
      {
        name: "local",
        type: "openai-compatible",
        baseURL: "http://127.0.0.1:9/v1",
        models: [{ id: "model-a" }, { id: "model-b" }],
      },
    ];
    saveConfigFile({ mode: "agent", workflow: "request-review", model: "local/model-a", providers }, configPath, env);
    const harness = createAgentHarness({
      workspace,
      mode: "agent",
      workflow: "request-review",
      model: "local/model-a",
      providers,
      env,
    });
    const stdin = new MockStdin();
    const stdout = new MockStdout(90);
    try {
      const tuiPromise = launchTui({
        harness,
        configPath,
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        color: false,
      });
      await waitForOutput(stdout, (text) => text.includes("Rin Agent"));
      stdin.pushInput("\x0c");
      await waitForOutput(stdout, (text) => text.includes("Select model"));
      // Highlight the second model and Ctrl+S it as the default.
      stdin.pushInput("\x1b[B");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.pushInput("\x13");
      await waitForOutput(stdout, (text) => text.includes("Default settings") && text.includes("Default model: local/model-b"));
      expect(loadConfigFile(configPath, env).model).toBe("local/model-b");
      expect(harness.runtime.model?.selector).toBe("local/model-b");
      // Menu rows: Default model, Current model, Thinking effort, Context compaction.
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      stdin.pushInput("\x1b[B");
      await new Promise((resolve) => setTimeout(resolve, 30));
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Context compaction: Off"));
      expect(harness.contextCompaction).toBe(false);
      expect(loadConfigFile(configPath, env).compaction?.enabled).toBe(false);
      const beforeClose = stdout.chunks.length;
      stdin.pushInput(ESC);
      await waitForChunkOutput(stdout, beforeClose, (text) => text.includes("Enter send"));
      stdin.pushInput("/mouse on");
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Mouse capture on"));
      expect(loadTuiPreferences(env).mouseTracking).toBe(true);
      stdin.pushInput("/exit");
      stdin.pushInput("\r");
      await tuiPromise;
    } finally {
      await harness.close();
    }
  });
});
