import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SwarmWorkspaceManager,
  type SwarmWorkspaceHandle,
} from "../src/swarm/workspaces.ts";

const GIT_BINARY = "git";
const tempDirs: string[] = [];

function detectGit(): boolean {
  try {
    execFileSync(GIT_BINARY, ["--version"], { stdio: "ignore", windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const GIT_AVAILABLE = detectGit();
const GIT_TEST_TIMEOUT_MS = 120_000;

function gitTest(name: string, fn: () => Promise<void>): void {
  it.skipIf(!GIT_AVAILABLE)(name, fn, GIT_TEST_TIMEOUT_MS);
}

function runGit(cwd: string, args: readonly string[]): string {
  return String(execFileSync(GIT_BINARY, [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }));
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RepoFixture {
  readonly repo: string;
  readonly rootDir: string;
  readonly tempDir: string;
}

function createRepoFixture(prefix: string): RepoFixture {
  const tempDir = createTempDir(prefix);
  const repo = join(tempDir, "repo");
  mkdirSync(repo);
  runGit(repo, ["init", "--quiet"]);
  runGit(repo, ["config", "user.name", "Rin Swarm Test"]);
  runGit(repo, ["config", "user.email", "rin-swarm-test@example.com"]);
  runGit(repo, ["config", "core.autocrlf", "false"]);
  runGit(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "tracked.txt"), "committed", "utf8");
  runGit(repo, ["add", "tracked.txt"]);
  runGit(repo, ["commit", "--quiet", "-m", "initial commit"]);
  return { repo, rootDir: join(tempDir, "workspaces"), tempDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

describe("SwarmWorkspaceManager", () => {
  it("inherits the coordinator workspace without Git or creating rootDir", async () => {
    const tempDir = createTempDir("rin-swarm-inherit-");
    const base = join(tempDir, "base");
    mkdirSync(base);
    writeFileSync(join(base, "note.txt"), "hello\n", "utf8");
    const rootDir = join(tempDir, "owned");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: base,
      rootDir,
      name: "worker",
      mode: "inherit",
      swarmId: "session-1",
    });
    expect(handle.workspace).toBe(base);
    expect(handle.owned).toBe(false);
    expect(handle.mode).toBe("inherit");
    expect(handle.baseWorkspace).toBe(base);
    expect(handle.branch).toBeUndefined();
    expect(existsSync(rootDir)).toBe(false);
    expect(readFileSync(join(handle.workspace, "note.txt"), "utf8")).toBe("hello\n");
    await manager.release(handle);
    expect(existsSync(base)).toBe(true);
  });

  gitTest("rejects share and branch modes outside a Git repository root", async () => {
    const tempDir = createTempDir("rin-swarm-nongit-");
    const plain = join(tempDir, "plain");
    mkdirSync(plain);
    const rootDir = join(tempDir, "owned");
    const manager = new SwarmWorkspaceManager();
    for (const mode of ["share", "branch"] as const) {
      await expect(manager.prepare({
        baseWorkspace: plain,
        rootDir,
        name: "worker",
        mode,
        swarmId: "session-1",
      })).rejects.toThrow(/requires the workspace root/);
      expect(existsSync(join(rootDir, "worker"))).toBe(false);
    }
    expect(existsSync(rootDir)).toBe(false);

    const fixture = createRepoFixture("rin-swarm-subdir-");
    const subdir = join(fixture.repo, "nested");
    mkdirSync(subdir);
    for (const mode of ["share", "branch"] as const) {
      await expect(manager.prepare({
        baseWorkspace: subdir,
        rootDir: fixture.rootDir,
        name: "worker",
        mode,
        swarmId: "session-1",
      })).rejects.toThrow(/requires the workspace root/);
      expect(existsSync(join(fixture.rootDir, "worker"))).toBe(false);
    }
    expect(existsSync(fixture.rootDir)).toBe(false);
  });

  gitTest("share creates a worktree at HEAD on a new branch and releases it", async () => {
    const fixture = createRepoFixture("rin-swarm-share-");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "share",
      swarmId: "Session/1:test",
    });
    expect(handle.owned).toBe(true);
    expect(handle.mode).toBe("share");
    expect(handle.workspace).toBe(resolve(fixture.rootDir, "worker"));
    expect(handle.baseWorkspace).toBe(fixture.repo);
    expect(handle.branch).toMatch(/^rin-swarm\/session-1-test\/worker-[0-9a-f]{16}$/);
    const branch = handle.branch ?? "";
    expect(readFileSync(join(handle.workspace, "tracked.txt"), "utf8")).toBe("committed");
    expect(runGit(handle.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(branch);
    expect(runGit(handle.workspace, ["rev-parse", "HEAD"]).trim()).toBe(
      runGit(fixture.repo, ["rev-parse", "HEAD"]).trim(),
    );
    if (process.platform !== "win32") {
      expect(statSync(fixture.rootDir).mode & 0o777).toBe(0o700);
    }
    await manager.release(handle);
    expect(existsSync(handle.workspace)).toBe(false);
    expect(existsSync(fixture.repo)).toBe(true);
    expect(() => runGit(fixture.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]))
      .not.toThrow();
    await manager.release(handle);
    expect(existsSync(handle.workspace)).toBe(false);
  });

  gitTest("share starts from HEAD without uncommitted or untracked base changes", async () => {
    const fixture = createRepoFixture("rin-swarm-share-dirty-");
    writeFileSync(join(fixture.repo, "tracked.txt"), "staged\n", "utf8");
    runGit(fixture.repo, ["add", "tracked.txt"]);
    writeFileSync(join(fixture.repo, "untracked.txt"), "untracked\n", "utf8");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "share",
      swarmId: "session-1",
    });
    expect(readFileSync(join(handle.workspace, "tracked.txt"), "utf8")).toBe("committed");
    expect(existsSync(join(handle.workspace, "untracked.txt"))).toBe(false);
    await manager.release(handle);
    expect(readFileSync(join(fixture.repo, "tracked.txt"), "utf8")).toBe("staged\n");
    expect(existsSync(join(fixture.repo, "untracked.txt"))).toBe(true);
  });

  gitTest("branch creates an independent clone on a new branch and releases it", async () => {
    const fixture = createRepoFixture("rin-swarm-branch-");
    writeFileSync(join(fixture.repo, "tracked.txt"), "dirty\n", "utf8");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "branch",
      swarmId: "session-1",
    });
    expect(handle.owned).toBe(true);
    expect(handle.mode).toBe("branch");
    expect(handle.workspace).toBe(resolve(fixture.rootDir, "worker"));
    expect(handle.branch).toMatch(/^rin-swarm\/session-1\/worker-[0-9a-f]{16}$/);
    const branch = handle.branch ?? "";
    expect(statSync(join(handle.workspace, ".git")).isDirectory()).toBe(true);
    expect(readFileSync(join(handle.workspace, "tracked.txt"), "utf8")).toBe("committed");
    expect(runGit(handle.workspace, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(branch);
    expect(() => runGit(fixture.repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]))
      .toThrow();
    writeFileSync(join(handle.workspace, "tracked.txt"), "clone-only\n", "utf8");
    expect(readFileSync(join(fixture.repo, "tracked.txt"), "utf8")).toBe("dirty\n");
    await manager.release(handle);
    expect(existsSync(handle.workspace)).toBe(false);
    expect(existsSync(fixture.repo)).toBe(true);
    expect(readFileSync(join(fixture.repo, "tracked.txt"), "utf8")).toBe("dirty\n");
    await manager.release(handle);
  });

  gitTest("releases missing share and branch workspaces idempotently", async () => {
    const fixture = createRepoFixture("rin-swarm-missing-");
    const manager = new SwarmWorkspaceManager();
    const shareHandle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "shared",
      mode: "share",
      swarmId: "session-1",
    });
    rmSync(shareHandle.workspace, { recursive: true, force: true });
    await manager.release(shareHandle);
    expect(existsSync(shareHandle.workspace)).toBe(false);
    const shareWorktrees = runGit(fixture.repo, ["worktree", "list", "--porcelain"])
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "));
    expect(shareWorktrees.length).toBe(1);
    await manager.release(shareHandle);

    const branchHandle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "cloned",
      mode: "branch",
      swarmId: "session-1",
    });
    rmSync(branchHandle.workspace, { recursive: true, force: true });
    await manager.release(branchHandle);
    expect(existsSync(branchHandle.workspace)).toBe(false);
    await manager.release(branchHandle);
  });

  gitTest("removes a share directory and reports Git failure when worktree metadata is inconsistent", async () => {
    const fixture = createRepoFixture("rin-swarm-share-corrupt-");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "share",
      swarmId: "session-1",
    });
    rmSync(join(handle.workspace, ".git"), { force: true });
    await expect(manager.release(handle)).rejects.toThrow(/Failed to remove share worktree/);
    expect(existsSync(handle.workspace)).toBe(false);
    await manager.release(handle);
    expect(existsSync(handle.workspace)).toBe(false);
  });

  gitTest("rejects invalid worker names, unsafe paths, and occupied destinations", async () => {
    const fixture = createRepoFixture("rin-swarm-invalid-");
    const manager = new SwarmWorkspaceManager();
    const baseRequest = {
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      swarmId: "session-1",
    };
    const invalidNames = [
      "",
      "Worker",
      "-lead",
      "a".repeat(25),
      "all",
      "coordinator",
      "bad name",
      "bad/name",
      "../escape",
      "a.b",
    ];
    for (const name of invalidNames) {
      await expect(manager.prepare({ ...baseRequest, name, mode: "share" }))
        .rejects.toThrow(/Invalid or reserved worker name/);
    }
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "inherit",
      baseWorkspace: "relative/base",
    })).rejects.toThrow(/baseWorkspace must be an absolute path/);
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "inherit",
      baseWorkspace: join(fixture.repo, "bad\0path"),
    })).rejects.toThrow(/NUL/);
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "inherit",
      baseWorkspace: join(fixture.tempDir, "missing"),
    })).rejects.toThrow(/does not exist/);
    const fileBase = join(fixture.tempDir, "file-base");
    writeFileSync(fileBase, "not a directory\n", "utf8");
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "inherit",
      baseWorkspace: fileBase,
    })).rejects.toThrow(/not a directory/);
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "share",
      rootDir: "relative-root",
    })).rejects.toThrow(/rootDir must be an absolute path/);
    await expect(manager.prepare({
      ...baseRequest,
      name: "worker",
      mode: "share",
      rootDir: join(fixture.tempDir, "bad\0root"),
    })).rejects.toThrow(/NUL/);
    mkdirSync(join(fixture.rootDir, "worker"), { recursive: true });
    writeFileSync(join(fixture.rootDir, "worker", "keep.txt"), "keep\n", "utf8");
    await expect(manager.prepare({ ...baseRequest, name: "worker", mode: "share" }))
      .rejects.toThrow(/already exists/);
    expect(readFileSync(join(fixture.rootDir, "worker", "keep.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(join(fixture.tempDir, "escape"))).toBe(false);
  });

  gitTest("refuses to release handles outside the managed root or from another manager", async () => {
    const fixture = createRepoFixture("rin-swarm-outside-");
    const manager = new SwarmWorkspaceManager();
    const handle = await manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "branch",
      swarmId: "session-1",
    });
    const victim = join(fixture.tempDir, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "keep\n", "utf8");
    const forgedOutside: SwarmWorkspaceHandle = { ...handle, workspace: victim };
    await expect(manager.release(forgedOutside)).rejects.toThrow(/Refusing to release workspace/);
    expect(readFileSync(join(victim, "keep.txt"), "utf8")).toBe("keep\n");
    const forgedBase: SwarmWorkspaceHandle = { ...handle, workspace: handle.baseWorkspace };
    await expect(manager.release(forgedBase)).rejects.toThrow(/Refusing to release workspace/);
    expect(existsSync(join(fixture.repo, "tracked.txt"))).toBe(true);
    const unmanaged = join(fixture.rootDir, "unmanaged");
    mkdirSync(unmanaged);
    const forgedInside: SwarmWorkspaceHandle = { ...handle, workspace: unmanaged };
    await expect(manager.release(forgedInside)).rejects.toThrow(/Refusing to release workspace/);
    expect(existsSync(unmanaged)).toBe(true);
    await expect(new SwarmWorkspaceManager().release(handle)).rejects.toThrow(/Refusing to release workspace/);
    expect(existsSync(handle.workspace)).toBe(true);
    await manager.release(handle);
    expect(existsSync(handle.workspace)).toBe(false);
  });

  gitTest("refuses to prepare an owned workspace when the signal is already aborted", async () => {
    const fixture = createRepoFixture("rin-swarm-abort-");
    const controller = new AbortController();
    controller.abort();
    const manager = new SwarmWorkspaceManager();
    await expect(manager.prepare({
      baseWorkspace: fixture.repo,
      rootDir: fixture.rootDir,
      name: "worker",
      mode: "share",
      swarmId: "session-1",
      signal: controller.signal,
    })).rejects.toThrow(/aborted/);
    expect(existsSync(join(fixture.rootDir, "worker"))).toBe(false);
    expect(existsSync(fixture.rootDir)).toBe(false);
  });

  it("re-registers an existing owned workspace after restart and releases it", async () => {
    const tempDir = createTempDir("rin-swarm-adopt-");
    const base = join(tempDir, "base");
    mkdirSync(base);
    const rootDir = join(tempDir, "workspaces");
    mkdirSync(rootDir);
    const workspace = join(rootDir, "worker");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "keep.txt"), "keep\n", "utf8");
    const branch = "rin-swarm/session-1/worker-0123456789abcdef";
    const manager = new SwarmWorkspaceManager();
    expect(() => manager.adopt({
      baseWorkspace: base,
      rootDir,
      name: "worker",
      mode: "branch",
      branch,
      workspace: join(rootDir, "other"),
    })).toThrow(/does not match/);
    const handle = manager.adopt({
      baseWorkspace: base,
      rootDir,
      name: "worker",
      mode: "branch",
      branch,
      workspace,
    });
    expect(handle.owned).toBe(true);
    expect(handle.mode).toBe("branch");
    expect(handle.branch).toBe(branch);
    expect(handle.workspace).toBe(workspace);
    expect(() => manager.adopt({
      baseWorkspace: base,
      rootDir,
      name: "worker",
      mode: "branch",
      branch: "rin-swarm/session-1/different-branch",
      workspace,
    })).toThrow(/does not match/);
    await manager.release(handle);
    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(rootDir)).toBe(true);
  });
});