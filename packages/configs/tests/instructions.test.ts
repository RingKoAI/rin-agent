import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTRUCTION_LIMITS, instructionsText, loadInstructions } from "../index.ts";

function withTemp(run: (root: string, env: NodeJS.ProcessEnv) => void): void {
  const root = mkdtempSync(join(tmpdir(), "rin-instructions-"));
  const env: NodeJS.ProcessEnv = { RIN_HOME: join(root, "home") };
  try {
    run(root, env);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("AGENTS.md instruction loading", () => {
  it("loads global and project rules with AGENTS.md precedence and CLAUDE.md fallback", () => {
    withTemp((root, env) => {
      const cwd = join(root, "project");
      mkdirSync(join(cwd, ".git"), { recursive: true });
      mkdirSync(env.RIN_HOME!, { recursive: true });
      writeFileSync(join(env.RIN_HOME!, "AGENTS.md"), "Global rules");
      writeFileSync(join(cwd, "AGENTS.md"), "Project rules");
      writeFileSync(join(cwd, "CLAUDE.md"), "Fallback rules");
      expect(loadInstructions({ cwd, env }).map((file) => file.content)).toEqual([
        "Global rules",
        "Project rules",
      ]);
      const text = instructionsText(loadInstructions({ cwd, env }));
      expect(text).toContain("Instructions from:");
      expect(text).toContain("Global rules");
      expect(text).toContain("Project rules");
      rmSync(join(cwd, "AGENTS.md"));
      expect(loadInstructions({ cwd, env }).at(-1)?.content).toBe("Fallback rules");
    });
  });

  it("does not inherit parent AGENTS.md and discovers nested files in stable order", () => {
    withTemp((root, env) => {
      const project = join(root, "project");
      mkdirSync(join(project, ".git"), { recursive: true });
      writeFileSync(join(project, "AGENTS.md"), "Root rules");
      const pkg = join(project, "packages", "app");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(project, "packages", "AGENTS.md"), "Packages rules");
      writeFileSync(join(pkg, "AGENTS.md"), "App rules");
      mkdirSync(join(project, "node_modules", "ignored"), { recursive: true });
      writeFileSync(join(project, "node_modules", "ignored", "AGENTS.md"), "Ignored rules");
      // Starting from a nested directory never walks up to the parent's file.
      expect(loadInstructions({ cwd: pkg, env }).map((file) => file.content)).toEqual(["App rules"]);
      // Starting at the workspace root includes its own file plus nested ones.
      expect(loadInstructions({ cwd: project, env }).map((file) => file.content)).toEqual([
        "Root rules",
        "Packages rules",
        "App rules",
      ]);
      expect(loadInstructions({ cwd: project, env, recursive: false }).map((file) => file.content)).toEqual([
        "Root rules",
      ]);
    });
  });

  it("does not duplicate a file discovered in both global and project scopes", () => {
    withTemp((root, env) => {
      const cwd = join(env.RIN_HOME!);
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, "AGENTS.md"), "Single policy");
      expect(loadInstructions({ cwd, env })).toHaveLength(1);
    });
  });

  it("rejects excessive aggregate instructions instead of truncating policies", () => {
    withTemp((root, env) => {
      const workspace = join(root, "workspace");
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, "AGENTS.md"), "x".repeat(INSTRUCTION_LIMITS.fileBytes));
      for (let index = 0; index < 4; index += 1) {
        const child = join(workspace, `child-${index}`);
        mkdirSync(child, { recursive: true });
        writeFileSync(join(child, "AGENTS.md"), "x".repeat(INSTRUCTION_LIMITS.fileBytes));
      }
      expect(() => loadInstructions({ cwd: workspace, env })).toThrow("Instruction context exceeds");
    });
  });

  it("skips independent nested repositories and honors directory budgets", () => {
    withTemp((root, env) => {
      const cwd = join(root, "project");
      mkdirSync(join(cwd, ".git"), { recursive: true });
      writeFileSync(join(cwd, "AGENTS.md"), "Root");
      mkdirSync(join(cwd, "pkg"));
      writeFileSync(join(cwd, "pkg", "AGENTS.md"), "Package");
      const nested = join(cwd, "Example", "git-repo");
      mkdirSync(join(nested, ".git"), { recursive: true });
      writeFileSync(join(nested, "AGENTS.md"), "Nested repo");
      expect(loadInstructions({ cwd, env }).map((file) => file.content)).toEqual(["Root", "Package"]);
      expect(
        loadInstructions({ cwd, env, scan: { excludeNestedRepositories: false } }).map(
          (file) => file.content,
        ),
      ).toContain("Nested repo");
      expect(() => loadInstructions({ cwd, env, scan: { maxDirectories: 2 } })).toThrow(
        "directory limit",
      );
    });
  });
});
