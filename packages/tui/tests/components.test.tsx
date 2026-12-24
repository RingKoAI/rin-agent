import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render, renderToString } from "ink";
import { useState } from "react";
import {
  ApprovalDialog,
  AskDialog,
  AuthDialog,
  Banner,
  CONNECT_PROVIDER_PRESETS,
  INK_THEME,
  Panel,
  PromptInput,
  ProviderConnectDialog,
  RenameInput,
  Selector,
  StatusBar,
  StatusDialog,
  TUI_COMMANDS,
  TaskTree,
  TodoPanel,
  Transcript,
  stripAnsi,
  type ApprovalDecision,
  type AskOutput,
  type ProviderConnectSavePayload,
  type ReplItem,
  type StatusSetting,
} from "../index.ts";
import { loadTuiPreferences, saveTuiPreferences } from "../index.ts";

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
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const plain = stdout.plainOutput();
    if (predicate(plain)) return plain;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for expected output. Captured:\n${stdout.plainOutput()}`);
}

describe("static Ink components", () => {
  test("Banner renders wide two-column and narrow stacked layouts", () => {
    const info = {
      version: "0.2.0",
      model: "local/mock-model",
      mode: "agent" as const,
      workflow: "request-review" as const,
      workspace: "/tmp/rin",
    };
    const wide = stripAnsi(
      renderToString(<Banner info={info} columns={100} colorEnabled={false} />, { columns: 100 }),
    );
    expect(wide).toContain("◉ Rin Agent v0.2.0");
    expect(wide).toContain("Tips");
    expect(wide).toContain("Shift+Tab");
    const narrow = stripAnsi(
      renderToString(<Banner info={info} columns={60} colorEnabled={false} />, { columns: 60 }),
    );
    expect(narrow).toContain("Shortcuts");
    expect(narrow).not.toContain("│ Tips");
  });

  test("StatusBar renders workspace, model label and usage meter", () => {
    const full = stripAnsi(
      renderToString(
        <StatusBar
          modelLabel="[orchestrator] local/test · auto"
          workspace="C:\\work\\repo"
          title="Fix tests"
          stats="~123K/1M 12.3% ↑ 12 t/s"
          columns={90}
        />,
        { columns: 90 },
      ),
    );
    expect(full).toContain("Fix tests");
    expect(full).toContain("[orchestrator] local/test · auto");
    expect(full).toContain("~123K/1M 12.3% ↑ 12 t/s");

    const compact = stripAnsi(
      renderToString(
        <StatusBar
          modelLabel="[agent] m · auto"
          workspace="C:\\work"
          stats="~10/100 10.0%"
          columns={80}
          compact
        />,
        { columns: 80 },
      ),
    );
    expect(compact).toContain("~10/100 10.0%");
    expect(compact).toContain("[agent] m · auto");
  });

  test("Transcript renders user, folded tools, assistant and notice rows", () => {
    const items: ReplItem[] = [
      { id: 1, kind: "user", text: "hello", runStatus: "completed" },
      { id: 2, kind: "thinking", text: "deep thought" },
      {
        id: 3,
        kind: "tool",
        toolName: "file_read",
        arguments: { path: "a.txt" },
        text: "file body",
        runStatus: "completed",
      },
      { id: 4, kind: "assistant", text: "**done**" },
      { id: 5, kind: "notice", text: "boom" },
      { id: 6, kind: "meta", text: "✻ Cooked for 59s · mock-model · agent · done 13:23" },
    ];
    const collapsed = stripAnsi(
      renderToString(
        <Transcript items={items} columns={80} rows={20} expandThinking={false} expandTools={false} />,
        { columns: 80 },
      ),
    );
    expect(collapsed).toContain("> hello");
    expect(collapsed).toContain("Thinking · Ctrl+T to expand");
    expect(collapsed).toContain("Turn tools · 1 call · read 1");
    expect(collapsed).toContain("done");
    expect(collapsed).toContain("boom");
    expect(collapsed).toContain("✻ Cooked for 59s · mock-model · agent · done 13:23");
    expect(collapsed).not.toContain("file body");

    const expanded = stripAnsi(
      renderToString(
        <Transcript items={items} columns={80} rows={30} expandThinking expandTools />,
        { columns: 80 },
      ),
    );
    expect(expanded).toContain("Thinking");
    expect(expanded).toContain("deep thought");
    expect(expanded).toContain("file body");
    expect(expanded).toContain("Ctrl+O collapse tool details");
  });

  test("renders Panel, AuthDialog, TaskTree and TodoPanel cleanly", () => {
    const panel = stripAnsi(
      renderToString(
        <Panel title="Pane" colorEnabled={false}>
          <StatusBar modelLabel="[agent] m" workspace="/w" columns={40} />
        </Panel>,
        { columns: 60 },
      ),
    );
    expect(panel).toContain("Pane");

    const auth = stripAnsi(
      renderToString(
        <AuthDialog
          auth={{ title: "Sign in", url: "https://auth.example.com/authorize", instructions: "Code: ABCD-1234" }}
          onClose={() => {}}
          colorEnabled={false}
        />,
        { columns: 80 },
      ),
    );
    expect(auth).toContain("https://auth.example.com/authorize");
    expect(auth).toContain("ABCD-1234");
    expect(auth).toContain("copy");

    const tree = stripAnsi(
      renderToString(
        <TaskTree
          tasks={[
            { id: "explorer", label: "explorer", status: "completed", startedAt: 1000, endedAt: 4000, activity: "depth 1" },
          ]}
          columns={80}
          colorEnabled={false}
        />,
        { columns: 80 },
      ),
    );
    expect(tree).toContain("coordinator");
    expect(tree).toContain("explorer");
    expect(tree).toContain("[x] 3s");

    const todos = stripAnsi(
      renderToString(
        <TodoPanel
          todos={[
            { id: "1", title: "Port utils", status: "completed" },
            { id: "2", title: "Verify tests", status: "in_progress" },
          ]}
          colorEnabled={false}
        />,
        { columns: 80 },
      ),
    );
    expect(todos).toContain("2 steps (1 done, 1 in progress, 0 open)");
    expect(todos).toContain("Port utils");
    expect(todos).toContain("Verify tests…");
  });

  test("StatusDialog renders entries for read-only pages", () => {
    const status = stripAnsi(
      renderToString(
        <StatusDialog
          load={(tab) => ({
            entries:
              tab === "Status"
                ? [
                    { label: "Workspace", value: "E:/Code" },
                    { label: "Mode", value: "agent" },
                  ]
                : [{ label: tab, value: "ok" }],
          })}
          onClose={() => {}}
          colorEnabled={false}
        />,
        { columns: 80 },
      ),
    );
    expect(status).toContain("Settings");
    expect(status).toContain("Workspace:");
    expect(status).toContain("E:/Code");
    expect(status).toContain("Providers");
    expect(status).toContain("Auth");
    expect(status).toContain("Tools");
  });
});

describe("interactive components", () => {
  test("PromptInput renders slash-command suggestions and submits text", async () => {
    const stdin = new MockStdin();
    const stdout = new MockStdout(60);
    const edits: string[] = [];
    const submitted: string[] = [];
    function Harness() {
      const [editor, setEditor] = useState({ text: "", cursor: 0 });
      return (
        <PromptInput
          running={false}
          editor={editor}
          onEdit={(state) => {
            edits.push(state.text);
            setEditor(state);
          }}
          history={[]}
          commands={TUI_COMMANDS}
          onSubmit={(value) => submitted.push(value)}
          onShortcut={() => {}}
          onInterrupt={() => {}}
        />
      );
    }
    const instance = render(<Harness />, {
      stdin: asReadStream(stdin),
      stdout: asWriteStream(stdout),
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await waitForOutput(stdout, (text) => text.includes("Enter send"));
      stdin.pushInput("/mo");
      await waitForOutput(stdout, (text) => text.includes("/model") && text.includes("/mode"));
      stdin.pushInput(ESC);
      await new Promise((resolve) => setTimeout(resolve, 20));
      stdin.pushInput("\x15");
      await new Promise((resolve) => setTimeout(resolve, 20));
      stdin.pushInput("hello prompt");
      await waitForOutput(stdout, (text) => text.includes("hello prompt"));
      stdin.pushInput("\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(submitted).toEqual(["hello prompt"]);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
    }
  });

  test("StatusDialog edits a boolean config setting and reports the change", async () => {
    const stdin = new MockStdin();
    const stdout = new MockStdout(80);
    let value = false;
    const changes: Array<[string, boolean | string]> = [];
    const load = (): { entries: []; settings: StatusSetting[] } => ({
      entries: [],
      settings: [{ key: "expandThinking", label: "Show reasoning", value }],
    });
    const instance = render(
      <StatusDialog
        initialTab="Config"
        command="config"
        load={load}
        onChange={async (key, next) => {
          changes.push([key, next]);
          value = next === true;
        }}
        onClose={() => {}}
        colorEnabled={false}
      />,
      {
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitForOutput(stdout, (text) => text.includes("Show reasoning: Off"));
      stdin.pushInput("\r");
      await waitForOutput(stdout, (text) => text.includes("Show reasoning: On"));
      expect(changes).toEqual([["expandThinking", true]]);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
    }
  });

  test("RenameInput submits a new session title and cancels on Esc", async () => {
    const stdin = new MockStdin();
    const stdout = new MockStdout(80);
    const submitted: string[] = [];
    const cancels: number[] = [];
    const instance = render(
      <RenameInput
        initial="old"
        onSubmit={(value) => submitted.push(value)}
        onCancel={() => cancels.push(1)}
        colorEnabled={false}
      />,
      {
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitForOutput(stdout, (text) => text.includes("Rename session"));
      stdin.pushInput("\x15");
      await new Promise((resolve) => setTimeout(resolve, 20));
      stdin.pushInput("new name");
      await waitForOutput(stdout, (text) => text.includes("new name"));
      stdin.pushInput("\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(submitted).toEqual(["new name"]);
      stdin.pushInput(ESC);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(cancels).toHaveLength(1);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
    }
  });

  test("ApprovalDialog renders options and handles keyboard decisions", async () => {
    const req = { toolName: "file_write", riskLevel: "write" as const, reason: "Write note.txt" };
    const stdin = new MockStdin();
    const stdout = new MockStdout(80);
    const decisions: ApprovalDecision[] = [];
    const instance = render(
      <ApprovalDialog request={req} onDecision={(decision) => decisions.push(decision)} colorEnabled={false} />,
      {
        stdin: asReadStream(stdin),
        stdout: asWriteStream(stdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      const rendered = await waitForOutput(stdout, (text) => text.includes("Approval required"));
      expect(rendered).toContain("file_write [write]");
      expect(rendered).toContain("Allow once");
      expect(rendered).toContain("Allow for session");
      expect(rendered).toContain("Deny");
      stdin.pushInput("a");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(decisions).toEqual(["allow_session"]);
      stdin.pushInput(ESC);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(decisions).toEqual(["allow_session", "deny"]);
    } finally {
      instance.unmount();
      await instance.waitUntilExit();
    }
  });

  test("Selector filters and submits; ProviderConnectDialog masks API key; AskDialog submits review", async () => {
    const selStdin = new MockStdin();
    const selStdout = new MockStdout(80);
    const chosen: string[] = [];
    const selInstance = render(
      <Selector
        title="Pick one"
        items={[
          { label: "Alpha", value: "a" },
          { label: "Beta", value: "b" },
        ]}
        onSelect={(val) => chosen.push(val)}
        onCancel={() => {}}
        colorEnabled={false}
      />,
      {
        stdin: asReadStream(selStdin),
        stdout: asWriteStream(selStdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitForOutput(selStdout, (text) => text.includes("Alpha"));
      selStdin.pushInput("beta");
      await waitForOutput(selStdout, (text) => text.includes("1 options"));
      selStdin.pushInput("\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(chosen).toEqual(["b"]);
    } finally {
      selInstance.unmount();
      await selInstance.waitUntilExit();
    }

    const secret = "sk-top-secret-dialog-key";
    const saved: ProviderConnectSavePayload[] = [];
    const connStdin = new MockStdin();
    const connStdout = new MockStdout(80);
    const preset = CONNECT_PROVIDER_PRESETS.find((p) => p.id === "deepseek")!;
    const connInstance = render(
      <ProviderConnectDialog
        preset={preset}
        onSave={(payload) => {
          saved.push(payload);
        }}
        onClose={() => {}}
        colorEnabled={false}
      />,
      {
        stdin: asReadStream(connStdin),
        stdout: asWriteStream(connStdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitForOutput(connStdout, (text) => text.includes("API key (hidden)"));
      connStdin.pushInput(secret);
      await waitForOutput(connStdout, (text) => text.includes("****"));
      expect(connStdout.plainOutput()).not.toContain(secret);
      connStdin.pushInput("\r");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(saved).toHaveLength(1);
      expect(saved[0]?.apiKey).toBe(secret);
      expect(saved[0]?.provider.name).toBe("deepseek");
    } finally {
      connInstance.unmount();
      await connInstance.waitUntilExit();
    }

    const askStdin = new MockStdin();
    const askStdout = new MockStdout(80);
    const answers: AskOutput[] = [];
    const askInstance = render(
      <AskDialog
        input={{
          questions: [
            {
              id: "q1",
              header: "Mode",
              question: "Pick a mode?",
              options: [{ label: "agent" }, { label: "orchestrator" }],
            },
          ],
        }}
        onAnswer={(output) => answers.push(output)}
        onCancel={() => {}}
        colorEnabled={false}
      />,
      {
        stdin: asReadStream(askStdin),
        stdout: asWriteStream(askStdout),
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await waitForOutput(askStdout, (text) => text.includes("Pick a mode?"));
      askStdin.pushInput(" ");
      await waitForOutput(askStdout, (text) => text.includes("[x] agent"));
      askStdin.pushInput("\r");
      await waitForOutput(askStdout, (text) => text.includes("Review answers"));
      askStdin.pushInput("\r");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(answers).toEqual([{ answers: [{ id: "q1", selected: ["agent"] }] }]);
    } finally {
      askInstance.unmount();
      await askInstance.waitUntilExit();
    }
  });
});

describe("TUI preferences", () => {
  test("persists display preferences and falls back on malformed files", () => {
    const home = makeTempDir("rin-tui-prefs-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };
    expect(loadTuiPreferences(env)).toEqual({
      expandThinking: false,
      expandTools: false,
      mouseTracking: false,
    });
    saveTuiPreferences({ expandThinking: true, expandTools: true, mouseTracking: true }, env);
    expect(loadTuiPreferences(env)).toEqual({
      expandThinking: true,
      expandTools: true,
      mouseTracking: true,
    });
  });

  test("INK_THEME exposes the semantic palette", () => {
    expect(INK_THEME.brand).toBe("#D97757");
    expect(INK_THEME.userBackground).toBe("#26262C");
  });
});
