import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MAX_PLUGIN_MANIFEST_BYTES,
  PLUGIN_ALT_MANIFEST_DIR,
  PLUGIN_MANIFEST_FILE,
  parsePluginManifest,
  pluginsDir,
  rinRoot,
  validatePluginRelativePath,
  workspacePluginsDir,
  type PluginConfigEntry,
  type PluginManifest,
} from "@ringko-ai/configs";
import { PluginRegistry } from "./registry.ts";
import type {
  LoadPluginsOptions,
  LoadedPlugin,
  PluginActivationContext,
  PluginLoadTargets,
  PluginModule,
  PluginSource,
} from "./types.ts";

interface DiscoveredCandidate {
  readonly id: string;
  readonly rootDir: string;
  readonly source: PluginSource;
  readonly config?: PluginConfigEntry;
}

const DEFAULT_COMMANDS_DIR = "commands";
const DEFAULT_SKILLS_DIR = "skills";
const SKILL_DOC_FILE = "SKILL.md";
const MAX_DECLARATIVE_FILE_BYTES = 128 * 1024;

function normalizeCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isContained(root: string, candidate: string): boolean {
  const rel = relative(normalizeCompare(root), normalizeCompare(candidate));
  return rel.length === 0 || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveContainedPluginPath(pluginRoot: string, rawRelative: string, label: string): string {
  const cleanRel = validatePluginRelativePath(rawRelative, label);
  const canonicalRoot = realpathSync(resolve(pluginRoot));
  const candidate = resolve(canonicalRoot, ...cleanRel.split("/"));
  if (!isContained(canonicalRoot, candidate)) {
    throw new RangeError(`${label} escapes plugin root directory.`);
  }
  if (!existsSync(candidate)) {
    throw new Error(`${label} "${cleanRel}" does not exist.`);
  }
  const canonicalTarget = realpathSync(candidate);
  if (!isContained(canonicalRoot, canonicalTarget)) {
    throw new RangeError(`${label} resolves outside plugin root directory.`);
  }
  return canonicalTarget;
}

function readBoundedText(filePath: string, maxBytes: number, label: string): string {
  const fd = openSync(filePath, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${label} is not a regular file.`);
    }
    if (stat.size > maxBytes) {
      throw new RangeError(`${label} exceeds ${maxBytes} bytes.`);
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, buf, offset, stat.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function readBoundedJson(filePath: string, label: string): unknown {
  return JSON.parse(readBoundedText(filePath, MAX_PLUGIN_MANIFEST_BYTES, label)) as unknown;
}

function findManifestPath(rootDir: string): string | undefined {
  const direct = join(rootDir, PLUGIN_MANIFEST_FILE);
  if (existsSync(direct)) return direct;
  const nested = join(rootDir, PLUGIN_ALT_MANIFEST_DIR, PLUGIN_MANIFEST_FILE);
  if (existsSync(nested)) return nested;
  return undefined;
}

function parseFrontmatter(markdown: string): { description?: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(markdown);
  if (!match) {
    return { body: markdown.trim() };
  }
  const header = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  let description: string | undefined;
  for (const line of header.split(/\r?\n/)) {
    const kv = /^description:\s*(.+)$/.exec(line.trim());
    if (kv && kv[1]) {
      description = kv[1].trim().replace(/^["']|["']$/g, "");
      break;
    }
  }
  return {
    ...(description !== undefined && description.length > 0 ? { description } : {}),
    body,
  };
}

function resolveNpmPackageDir(
  pkgName: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
): string {
  const anchors = [
    join(resolve(workspace), "package.json"),
    join(rinRoot(env), "package.json"),
  ];
  for (const anchor of anchors) {
    const req = createRequire(anchor);
    try {
      const pkgJson = req.resolve(`${pkgName}/package.json`);
      return dirname(realpathSync(pkgJson));
    } catch {
      try {
        const entry = req.resolve(pkgName);
        let dir = dirname(realpathSync(entry));
        while (true) {
          const candidate = join(dir, "package.json");
          if (existsSync(candidate)) {
            const parsed = readBoundedJson(candidate, `Package "${pkgName}" package.json`) as { name?: unknown };
            if (parsed.name === pkgName) {
              return dir;
            }
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      } catch {
        // Try next anchor.
      }
    }
  }
  throw new Error(`Cannot resolve npm plugin package "${pkgName}" from workspace or rin root.`);
}

function loadManifestForCandidate(candidate: DiscoveredCandidate): PluginManifest {
  const manifestPath = findManifestPath(candidate.rootDir);
  if (manifestPath !== undefined) {
    return parsePluginManifest(readBoundedJson(manifestPath, "Plugin manifest"));
  }
  if (candidate.source === "npm") {
    const pkgJsonPath = join(candidate.rootDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      const rawPkg = readBoundedJson(pkgJsonPath, "Plugin package.json") as Record<string, unknown>;
      return parsePluginManifest({
        id: candidate.id,
        name: typeof rawPkg.name === "string" ? rawPkg.name : candidate.id,
        version: typeof rawPkg.version === "string" ? rawPkg.version : "0.0.0",
        ...(typeof rawPkg.description === "string" ? { description: rawPkg.description } : {}),
        ...(typeof rawPkg.main === "string" ? { entry: rawPkg.main } : {}),
      });
    }
  }
  throw new Error(`Missing "${PLUGIN_MANIFEST_FILE}" in "${candidate.rootDir}".`);
}

function scanPluginDirectory(dirPath: string, source: PluginSource): DiscoveredCandidate[] {
  if (!existsSync(dirPath)) return [];
  let stat;
  try {
    stat = statSync(dirPath);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];

  const candidates: DiscoveredCandidate[] = [];
  for (const dirent of readdirSync(dirPath, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const candidateRoot = join(dirPath, dirent.name);
    if (findManifestPath(candidateRoot) !== undefined) {
      candidates.push({
        id: dirent.name,
        rootDir: resolve(candidateRoot),
        source,
      });
    }
  }
  return candidates;
}

function resolveCandidateMap(options: LoadPluginsOptions): {
  resolved: Map<string, DiscoveredCandidate>;
  earlyErrors: Map<string, { source: PluginSource; rootDir: string; error: string }>;
} {
  const env = options.env ?? process.env;
  const byId = new Map<string, DiscoveredCandidate>();
  const earlyErrors = new Map<string, { source: PluginSource; rootDir: string; error: string }>();

  for (const candidate of scanPluginDirectory(pluginsDir(env), "global")) {
    byId.set(candidate.id.toLowerCase(), candidate);
  }
  for (const candidate of scanPluginDirectory(workspacePluginsDir(options.workspace), "workspace")) {
    byId.set(candidate.id.toLowerCase(), candidate);
  }

  for (const cfg of options.configured ?? []) {
    const key = cfg.id.toLowerCase();
    const existing = byId.get(key);
    if (cfg.package !== undefined) {
      try {
        const pkgDir = resolveNpmPackageDir(cfg.package, options.workspace, env);
        byId.set(key, {
          id: cfg.id,
          rootDir: pkgDir,
          source: "npm",
          config: cfg,
        });
      } catch (err) {
        earlyErrors.set(key, {
          source: "npm",
          rootDir: cfg.package,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (cfg.path !== undefined) {
      const resolvedPath = isAbsolute(cfg.path)
        ? resolve(cfg.path)
        : resolve(options.workspace, cfg.path);
      byId.set(key, {
        id: cfg.id,
        rootDir: resolvedPath,
        source: "configured",
        config: cfg,
      });
    } else if (existing !== undefined) {
      byId.set(key, { ...existing, config: cfg });
    } else {
      byId.set(key, {
        id: cfg.id,
        rootDir: join(pluginsDir(env), cfg.id),
        source: "configured",
        config: cfg,
      });
    }
  }

  return { resolved: byId, earlyErrors };
}

function loadDeclarativeSkills(
  candidate: DiscoveredCandidate,
  manifest: PluginManifest,
  ctx: PluginActivationContext,
): void {
  const relDir = manifest.skillsDir ?? (existsSync(join(candidate.rootDir, DEFAULT_SKILLS_DIR)) ? DEFAULT_SKILLS_DIR : undefined);
  if (relDir === undefined) return;
  const skillsRoot = resolveContainedPluginPath(
    candidate.rootDir,
    relDir,
    `Plugin "${manifest.id}" skillsDir`,
  );
  if (!statSync(skillsRoot).isDirectory()) return;

  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillRel = `${relDir}/${entry.name}`;
    const skillDir = resolveContainedPluginPath(
      candidate.rootDir,
      skillRel,
      `Plugin "${manifest.id}" skill`,
    );
    let description = `Skill ${entry.name} from plugin ${manifest.name}`;
    const docPath = join(skillDir, SKILL_DOC_FILE);
    if (existsSync(docPath)) {
      const safeDoc = resolveContainedPluginPath(
        candidate.rootDir,
        `${skillRel}/${SKILL_DOC_FILE}`,
        `Plugin "${manifest.id}" skill doc`,
      );
      const parsed = parseFrontmatter(readBoundedText(safeDoc, MAX_DECLARATIVE_FILE_BYTES, "SKILL.md"));
      if (parsed.description !== undefined) description = parsed.description;
    }
    ctx.registerSkill({
      name: `${manifest.id}:${entry.name}`,
      description,
      path: skillRel,
    });
  }
}

function loadDeclarativeCommands(
  candidate: DiscoveredCandidate,
  manifest: PluginManifest,
  ctx: PluginActivationContext,
): void {
  const relDir = manifest.commandsDir ?? (existsSync(join(candidate.rootDir, DEFAULT_COMMANDS_DIR)) ? DEFAULT_COMMANDS_DIR : undefined);
  if (relDir === undefined) return;
  const commandsRoot = resolveContainedPluginPath(
    candidate.rootDir,
    relDir,
    `Plugin "${manifest.id}" commandsDir`,
  );
  if (!statSync(commandsRoot).isDirectory()) return;

  for (const entry of readdirSync(commandsRoot, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const cmdRel = `${relDir}/${entry.name}`;
    const safeCmd = resolveContainedPluginPath(
      candidate.rootDir,
      cmdRel,
      `Plugin "${manifest.id}" command`,
    );
    const parsed = parseFrontmatter(readBoundedText(safeCmd, MAX_DECLARATIVE_FILE_BYTES, entry.name));
    const cmdShortName = basename(entry.name, ".md");
    const cmdName = `${manifest.id}:${cmdShortName}`;
    ctx.registerCommand({
      name: cmdName,
      description: parsed.description ?? `Command ${cmdShortName} from plugin ${manifest.name}`,
      usage: `/${cmdName}`,
      execute(commandCtx) {
        const argsText = commandCtx.args.join(" ");
        const rendered = parsed.body.includes("$ARGUMENTS")
          ? parsed.body.replaceAll("$ARGUMENTS", argsText)
          : parsed.body;
        return { ok: true, output: rendered };
      },
    });
  }
}

async function activatePlugin(
  candidate: DiscoveredCandidate,
  manifest: PluginManifest,
  workspace: string,
  targets: PluginLoadTargets | undefined,
): Promise<LoadedPlugin> {
  const tools: string[] = [];
  const commands: string[] = [];
  const workflows: string[] = [];
  const skills: string[] = [];

  const ctx: PluginActivationContext = {
    manifest,
    rootDir: candidate.rootDir,
    workspace,
    settings: candidate.config?.settings ?? {},
    registerTool(tool) {
      targets?.registerTool(tool);
      tools.push(tool.name);
    },
    registerCommand(command) {
      targets?.registerCommand(command);
      commands.push(command.name);
    },
    registerWorkflow(workflow) {
      targets?.registerWorkflow(workflow);
      workflows.push(workflow.id);
    },
    registerSkill(skill) {
      const resolvedPath = skill.path
        ? resolveContainedPluginPath(candidate.rootDir, skill.path, `Plugin "${manifest.id}" skill path`)
        : candidate.rootDir;
      targets?.registerSkill({
        name: skill.name,
        description: skill.description,
        path: resolvedPath,
      });
      skills.push(skill.name);
    },
  };

  loadDeclarativeSkills(candidate, manifest, ctx);
  loadDeclarativeCommands(candidate, manifest, ctx);

  if (manifest.entry !== undefined) {
    const entryPath = resolveContainedPluginPath(
      candidate.rootDir,
      manifest.entry,
      `Plugin "${manifest.id}" entry`,
    );
    const loadedRaw = (await import(pathToFileURL(entryPath).href)) as PluginModule;
    const mod = loadedRaw.default ?? loadedRaw;
    for (const tool of mod.tools ?? []) ctx.registerTool(tool);
    for (const command of mod.commands ?? []) ctx.registerCommand(command);
    for (const workflow of mod.workflows ?? []) ctx.registerWorkflow(workflow);
    for (const skill of mod.skills ?? []) ctx.registerSkill(skill);
    if (typeof mod.activate === "function") {
      await mod.activate(ctx);
    }
  }

  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.description !== undefined ? { description: manifest.description } : {}),
    source: candidate.source,
    rootDir: candidate.rootDir,
    status: "active",
    manifest,
    tools,
    commands,
    workflows,
    skills,
  };
}

export async function discoverAndLoadPlugins(
  options: LoadPluginsOptions,
  registry: PluginRegistry = new PluginRegistry(),
): Promise<PluginRegistry> {
  const { resolved, earlyErrors } = resolveCandidateMap(options);

  for (const [key, errInfo] of earlyErrors) {
    const cfg = options.configured?.find((item) => item.id.toLowerCase() === key);
    const id = cfg?.id ?? key;
    registry.register({
      id,
      name: id,
      version: "0.0.0",
      source: errInfo.source,
      rootDir: errInfo.rootDir,
      status: "error",
      error: errInfo.error,
      tools: [],
      commands: [],
      workflows: [],
      skills: [],
    });
  }

  for (const candidate of resolved.values()) {
    try {
      const manifest = loadManifestForCandidate(candidate);
      const enabled = candidate.config?.enabled ?? manifest.enabledByDefault ?? true;
      if (!enabled) {
        registry.register({
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          ...(manifest.description !== undefined ? { description: manifest.description } : {}),
          source: candidate.source,
          rootDir: candidate.rootDir,
          status: "disabled",
          manifest,
          tools: [],
          commands: [],
          workflows: [],
          skills: [],
        });
        continue;
      }
      const loaded = await activatePlugin(candidate, manifest, options.workspace, options.targets);
      registry.register(loaded);
    } catch (error) {
      registry.register({
        id: candidate.id,
        name: candidate.id,
        version: "0.0.0",
        source: candidate.source,
        rootDir: candidate.rootDir,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        tools: [],
        commands: [],
        workflows: [],
        skills: [],
      });
    }
  }

  return registry;
}
