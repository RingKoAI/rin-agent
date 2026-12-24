import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry } from "@ringko-ai/command";
import { parsePluginManifest, validatePluginConfigs } from "@ringko-ai/configs";
import { SkillRegistry, ToolRegistry } from "@ringko-ai/tool";
import { WorkflowRegistry } from "@ringko-ai/workflow";
import { discoverAndLoadPlugins } from "../index.ts";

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

describe("plugins", () => {
  it("validates manifests and rejects path traversal", () => {
    const ok = parsePluginManifest({
      id: "hello-plugin",
      name: "Hello Plugin",
      version: "1.0.0",
      entry: "index.ts",
    });
    expect(ok).toMatchObject({ id: "hello-plugin", name: "Hello Plugin", entry: "index.ts" });

    expect(() =>
      parsePluginManifest({ id: "bad-plugin", version: "1.0.0", entry: "../escape.ts" }),
    ).toThrow(RangeError);
    expect(() =>
      parsePluginManifest({ id: "Invalid_ID", version: "1.0.0" }),
    ).toThrow(RangeError);

    expect(() =>
      validatePluginConfigs([{ id: "dup", enabled: true }, { id: "DUP", enabled: false }]),
    ).toThrow(RangeError);
    expect(() =>
      validatePluginConfigs([{ id: "bad-npm", package: "../bad" }]),
    ).toThrow(RangeError);
    expect(() =>
      validatePluginConfigs([{ id: "both", path: "./a", package: "pkg-a" }]),
    ).toThrow(RangeError);
  });

  it("discovers, loads, and isolates global, workspace, and configured plugins", async () => {
    const home = makeTempDir("rin-plugins-home-");
    const workspace = makeTempDir("rin-plugins-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    // 1. Valid workspace plugin registering a tool and command
    const wsPluginDir = join(workspace, ".rin", "plugins", "echo-ext");
    mkdirSync(wsPluginDir, { recursive: true });
    writeFileSync(
      join(wsPluginDir, "plugin.json"),
      JSON.stringify({
        id: "echo-ext",
        name: "Echo Extension",
        version: "0.1.0",
        entry: "entry.ts",
      }),
      "utf8",
    );
    writeFileSync(
      join(wsPluginDir, "entry.ts"),
      `export function activate(ctx) {
        ctx.registerTool({
          name: "plugin_echo",
          description: "Echo from plugin",
          riskLevel: "read",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
          async execute(input) {
            return { ok: true, output: String(ctx.settings.prefix ?? "") + String(input?.text ?? "") };
          },
        });
        ctx.registerCommand({
          name: "ping-plugin",
          description: "Ping plugin command",
          usage: "/ping-plugin",
          execute() { return { ok: true, output: "pong" }; },
        });
      }`,
      "utf8",
    );

    // 2. Disabled global plugin
    const disabledDir = join(home, "plugins", "disabled-ext");
    mkdirSync(disabledDir, { recursive: true });
    writeFileSync(
      join(disabledDir, "plugin.json"),
      JSON.stringify({ id: "disabled-ext", version: "0.1.0", entry: "missing.ts" }),
      "utf8",
    );

    // 3. Broken plugin (isolated without crashing valid ones)
    const brokenDir = join(home, "plugins", "broken-ext");
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, "plugin.json"), "{not-valid-json", "utf8");

    const tools = new ToolRegistry();
    const commands = new CommandRegistry();
    const workflows = new WorkflowRegistry();
    const skills = new SkillRegistry();

    const registry = await discoverAndLoadPlugins({
      workspace,
      env,
      configured: [
        { id: "echo-ext", enabled: true, settings: { prefix: "pre:" } },
        { id: "disabled-ext", enabled: false },
      ],
      targets: {
        registerTool: (tool) => { tools.register(tool); },
        registerCommand: (cmd) => { commands.register(cmd); },
        registerWorkflow: (wf) => { workflows.register(wf); },
        registerSkill: (sk) => { skills.register(sk); },
      },
    });

    expect(registry.get("echo-ext")?.status).toBe("active");
    expect(registry.get("echo-ext")?.tools).toEqual(["plugin_echo"]);
    expect(registry.get("echo-ext")?.commands).toEqual(["ping-plugin"]);
    expect(registry.get("disabled-ext")?.status).toBe("disabled");
    expect(registry.get("broken-ext")?.status).toBe("error");
    expect(registry.errors()).toHaveLength(1);

    const toolRes = await tools.execute("plugin_echo", { text: "hi" }, {
      workspace,
      mode: "agent",
      workflow: "request-review",
    });
    expect(toolRes).toEqual({ ok: true, output: "pre:hi" });
    expect(commands.get("ping-plugin")).toBeDefined();
  });

  it("resolves npm package plugins and loads declarative markdown commands and skills", async () => {
    const home = makeTempDir("rin-plugins-npm-home-");
    const workspace = makeTempDir("rin-plugins-npm-ws-");
    const env: NodeJS.ProcessEnv = { RIN_HOME: home };

    const npmPkgDir = join(workspace, "node_modules", "@acme", "rin-commit-pack");
    mkdirSync(join(npmPkgDir, ".rin-plugin"), { recursive: true });
    mkdirSync(join(npmPkgDir, "commands"), { recursive: true });
    mkdirSync(join(npmPkgDir, "skills", "commit-helper"), { recursive: true });

    writeFileSync(
      join(npmPkgDir, "package.json"),
      JSON.stringify({ name: "@acme/rin-commit-pack", version: "1.2.0" }),
      "utf8",
    );
    writeFileSync(
      join(npmPkgDir, ".rin-plugin", "plugin.json"),
      JSON.stringify({ id: "commit-pack", name: "Commit Pack", version: "1.2.0" }),
      "utf8",
    );
    writeFileSync(
      join(npmPkgDir, "commands", "commit.md"),
      "---\ndescription: Commit staged changes\n---\nCreate a conventional commit for: $ARGUMENTS",
      "utf8",
    );
    writeFileSync(
      join(npmPkgDir, "skills", "commit-helper", "SKILL.md"),
      "---\ndescription: Helps write clean commits\n---\nFollow Conventional Commits.",
      "utf8",
    );

    const tools = new ToolRegistry();
    const commands = new CommandRegistry();
    const workflows = new WorkflowRegistry();
    const skills = new SkillRegistry();

    const registry = await discoverAndLoadPlugins({
      workspace,
      env,
      configured: [
        { id: "commit-pack", package: "@acme/rin-commit-pack", enabled: true },
        { id: "missing-npm", package: "@acme/does-not-exist", enabled: true },
      ],
      targets: {
        registerTool: (tool) => { tools.register(tool); },
        registerCommand: (cmd) => { commands.register(cmd); },
        registerWorkflow: (wf) => { workflows.register(wf); },
        registerSkill: (sk) => { skills.register(sk); },
      },
    });

    const loaded = registry.get("commit-pack");
    expect(loaded?.status).toBe("active");
    expect(loaded?.source).toBe("npm");
    expect(loaded?.commands).toEqual(["commit-pack:commit"]);
    expect(loaded?.skills).toEqual(["commit-pack:commit-helper"]);

    const cmd = commands.get("commit-pack:commit");
    expect(cmd?.description).toBe("Commit staged changes");
    expect(
      await commands.execute("/commit-pack:commit feat: add npm plugins", {
        mode: "agent",
        workflow: "request-review",
        workspace,
      }),
    ).toEqual({
      ok: true,
      output: "Create a conventional commit for: feat: add npm plugins",
    });
    expect(skills.get("commit-pack:commit-helper")?.description).toBe("Helps write clean commits");

    expect(registry.get("missing-npm")?.status).toBe("error");
  });
});
