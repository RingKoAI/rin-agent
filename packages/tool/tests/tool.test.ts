import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SkillRegistry,
  TerminalManager,
  TodoStore,
  ToolRegistry,
  buildWorkspaceTree,
  createBrowserTools,
  createComputerTools,
  deleteFileTool,
  grepTool,
  grepWorkspace,
  readFileTool,
  resolveWorkspacePath,
  runLoop,
  runShellCommand,
  treeTool,
  validateBrowserUrl,
  writeFileTool,
} from "../index.ts";

it("enforces read-only/agent/orchestrator permissions and workflow approvals", async () => {
  const root = mkdtempSync(join(tmpdir(), "rin-tool-perm-"));
  const registry = new ToolRegistry().register(readFileTool).register(writeFileTool).register(deleteFileTool);
  try {
    const ro = await registry.execute("file_write", { path: "a.txt", content: "hi" }, {
      workspace: root,
      mode: "read-only",
      workflow: "turbo",
    });
    expect(ro.ok).toBe(false);
    expect(ro.error).toContain("read-only");

    const noApproval = await registry.execute("file_write", { path: "a.txt", content: "hi" }, {
      workspace: root,
      mode: "agent",
      workflow: "request-review",
    });
    expect(noApproval.ok).toBe(false);
    expect(noApproval.error).toContain("approval");

    const allowed = await registry.execute("file_write", { path: "nested/a.txt", content: "hello" }, {
      workspace: root,
      mode: "agent",
      workflow: "auto",
    });
    expect(allowed.ok).toBe(true);

    const read = await registry.execute("file_read", { path: "nested/a.txt" }, {
      workspace: root,
      mode: "read-only",
      workflow: "request-review",
    });
    expect(read).toMatchObject({ ok: true, output: "hello" });

    const del = await registry.execute("file_delete", { path: "nested/a.txt" }, {
      workspace: root,
      mode: "agent",
      workflow: "turbo",
    });
    expect(del.ok).toBe(true);

    const autopilotWrite = await registry.execute("file_write", { path: "nested/auto.txt", content: "unattended" }, {
      workspace: root,
      mode: "autopilot",
      workflow: "request-review",
    });
    expect(autopilotWrite.ok).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("blocks workspace path traversal and root deletion", () => {
  const root = mkdtempSync(join(tmpdir(), "rin-tool-path-"));
  try {
    expect(() => resolveWorkspacePath(root, "../outside.txt")).toThrow(RangeError);
    expect(() => resolveWorkspacePath(root, "bad\0path")).toThrow(RangeError);
    expect(resolveWorkspacePath(root, "sub/file.ts")).toContain("sub");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("validates todo, skill, loop, shell, terminal, browser-use, and computer-use", async () => {
  const todos = new TodoStore();
  todos.replace([{ id: "1", title: "Wire tool", status: "in_progress" }]);
  expect(todos.list()).toHaveLength(1);
  expect(() => todos.replace([{ id: "1", title: "a", status: "pending" }, { id: "1", title: "b", status: "pending" }])).toThrow();

  const skills = new SkillRegistry();
  skills.register({ name: "review", description: "Code review", path: "/skills/review" });
  expect(skills.get("review")?.name).toBe("review");

  const loop = await runLoop(async (i) => (i === 2 ? "<promise>done</promise>" : "work"), {
    maxIterations: 5,
    completionPromise: "done",
  });
  expect(loop).toMatchObject({ iterations: 2, completed: true, cancelled: false });

  const shellCommand = process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", "echo ok"]
    : ["/bin/sh", "-c", "echo ok"];
  const shell = await runShellCommand({
    command: shellCommand,
    cwd: tmpdir(),
    timeoutMs: 5_000,
  });
  expect(shell.exitCode).toBe(0);
  expect(shell.stdout.trim()).toBe("ok");

  const terminals = new TerminalManager();
  try {
    const idleCommand = process.platform === "win32"
      ? ["cmd.exe", "/d", "/s", "/c", "ping -n 10 127.0.0.1 >nul"]
      : ["/bin/sh", "-c", "sleep 10"];
    const session = terminals.start(idleCommand, tmpdir());
    expect(terminals.list()).toHaveLength(1);
    expect(await terminals.stop(session.id)).toBe(true);
    expect(terminals.list()).toHaveLength(0);
  } finally {
    await terminals.closeAll();
  }

  expect(validateBrowserUrl("https://example.com")).toBe("https://example.com/");
  expect(() => validateBrowserUrl("file:///etc/passwd")).toThrow(RangeError);
  expect(() => validateBrowserUrl("javascript:alert(1)")).toThrow(RangeError);

  const browserNav = createBrowserTools()[0]!;
  await expect(browserNav.execute({ url: "https://example.com" }, { workspace: tmpdir(), mode: "agent", workflow: "turbo" })).rejects.toThrow("No browser adapter");

  const computerClick = createComputerTools()[1]!;
  await expect(computerClick.execute({ x: -1, y: 0 }, { workspace: tmpdir(), mode: "agent", workflow: "turbo" })).rejects.toThrow(RangeError);
  await expect(computerClick.execute({ x: 10, y: 20 }, { workspace: tmpdir(), mode: "agent", workflow: "turbo" })).rejects.toThrow("No computer adapter");
});

it("lists bounded workspace trees and ignores default directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "rin-tool-tree-"));
  try {
    mkdirSync(join(root, "alpha", "deep"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "alpha", "deep", "nested.ts"), "export const x = 1;\n");
    writeFileSync(join(root, "alpha", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "beta.ts"), "export const b = 2;\n");
    writeFileSync(join(root, ".hidden"), "secret\n");
    writeFileSync(join(root, "node_modules", "pkg", "ignored.js"), "ignored\n");

    const full = buildWorkspaceTree(root);
    expect(full.entries.map((entry) => entry.path)).toEqual([
      "alpha",
      "alpha/deep",
      "alpha/deep/nested.ts",
      "alpha/a.ts",
      "beta.ts",
    ]);
    expect(full.truncated).toBe(false);

    const shallow = buildWorkspaceTree(root, { maxDepth: 1 });
    expect(shallow.entries.map((entry) => entry.path)).toEqual(["alpha", "beta.ts"]);

    const registry = new ToolRegistry().register(treeTool);
    const viaTool = await registry.execute("file_tree", { maxDepth: 2 }, {
      workspace: root,
      mode: "read-only",
      workflow: "request-review",
    });
    expect(viaTool.ok).toBe(true);
    expect(viaTool.output).toContain("alpha/");
    expect(viaTool.output).not.toContain("node_modules");

    expect(() => buildWorkspaceTree(root, { path: "../" })).toThrow(RangeError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("searches workspace text files with literal, case-insensitive, regex, and binary filtering", async () => {
  const root = mkdtempSync(join(tmpdir(), "rin-tool-grep-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "node_modules"), { recursive: true });
    writeFileSync(join(root, "src", "main.ts"), "const Hello = 1;\nconst world = 2;\nconst helloAgain = 3;\n");
    writeFileSync(join(root, "src", "data.bin"), Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77]));
    writeFileSync(join(root, "node_modules", "skip.js"), "hello world\n");

    const literal = grepWorkspace(root, { pattern: "Hello" });
    expect(literal.matches).toEqual([{ file: "src/main.ts", line: 1, text: "const Hello = 1;" }]);
    expect(literal.filesScanned).toBe(1);

    const insensitive = grepWorkspace(root, { pattern: "hello", caseSensitive: false });
    expect(insensitive.matches.map((match) => match.line)).toEqual([1, 3]);

    const regex = grepWorkspace(root, { pattern: "const\\s+w\\w+\\s*=\\s*\\d+", regex: true });
    expect(regex.matches).toEqual([{ file: "src/main.ts", line: 2, text: "const world = 2;" }]);

    const singleFile = grepWorkspace(root, { pattern: "world", path: "src/main.ts" });
    expect(singleFile.matches).toEqual([{ file: "src/main.ts", line: 2, text: "const world = 2;" }]);

    const registry = new ToolRegistry().register(grepTool);
    const viaTool = await registry.execute("file_grep", { pattern: "world" }, {
      workspace: root,
      mode: "read-only",
      workflow: "request-review",
    });
    expect(viaTool.ok).toBe(true);
    expect(viaTool.output).toBe("src/main.ts:2:const world = 2;");

    expect(() => grepWorkspace(root, { pattern: "" })).toThrow(RangeError);
    expect(() => grepWorkspace(root, { pattern: "hello", path: "../" })).toThrow(RangeError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
