import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_LOCAL_SHELL_COMMAND_CHARS,
  runLocalShell,
  shellInvocation,
} from "../index.ts";

describe("local shell", () => {
  it("resolves platform invocations without shell interpolation", () => {
    expect(shellInvocation("git status", "win32", { ComSpec: "C:\\cmd.exe" })).toEqual([
      "C:\\cmd.exe",
      "/d",
      "/s",
      "/c",
      "git status",
    ]);
    expect(shellInvocation("git status", "linux")).toEqual(["/bin/sh", "-c", "git status"]);
  });

  it("rejects empty or excessive commands and read-only mode", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "rin-local-shell-"));
    try {
      await expect(
        runLocalShell({ command: "   ", workspace, mode: "agent" }),
      ).rejects.toThrow(/must not be empty/);
      await expect(
        runLocalShell({
          command: "x".repeat(MAX_LOCAL_SHELL_COMMAND_CHARS + 1),
          workspace,
          mode: "agent",
        }),
      ).rejects.toThrow(/exceeds/);
      await expect(
        runLocalShell({ command: "echo hi", workspace, mode: "read-only" }),
      ).rejects.toThrow(/disabled in "read-only" mode/);
      const controller = new AbortController();
      controller.abort();
      await expect(
        runLocalShell({ command: "echo hi", workspace, mode: "agent", signal: controller.signal }),
      ).rejects.toThrow();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("executes explicit shell commands and retains exit status", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "rin-local-shell-"));
    try {
      const command = process.platform === "win32" ? "echo rin-shell" : "echo rin-shell";
      const result = await runLocalShell({ command, workspace, mode: "agent" });
      expect(result.exitCode).toBe(0);
      expect(result.cancelled).toBe(false);
      expect(result.timedOut).toBe(false);
      expect(result.stdout).toContain("rin-shell");
      const failure = await runLocalShell({
        command: process.platform === "win32" ? "exit 3" : "exit 3",
        workspace,
        mode: "agent",
      });
      expect(failure.exitCode).toBe(3);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 15_000);
});
