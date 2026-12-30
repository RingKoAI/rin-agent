import { SUPPORTED_LOCALES, type LocaleCode } from "@ringko-ai/i18n";
import {
  PERMISSION_MODES,
  WORKFLOW_PRESETS,
  parsePermissionMode,
  parseWorkflowPreset,
  type PermissionMode,
  type WorkflowPreset,
} from "@ringko-ai/runtime";

export type AppSurface = "cli" | "web" | "help";

export const APP_COMMANDS = [
  "cli",
  "tui",
  "web",
  "run",
  "autopilot",
  "swarm",
  "workflows",
  "service",
  "auth",
  "config",
  "session",
  "tools",
  "help",
] as const;

export type AppCommand = (typeof APP_COMMANDS)[number];

export const DEFAULT_SWARM_WORKFLOW_ID = "swarm";
export const MIN_PORT = 1;
export const MAX_PORT = 65535;

const COMMAND_SET = new Set<string>(APP_COMMANDS);

export interface AppArgs {
  readonly surface: AppSurface;
  readonly command: AppCommand;
  readonly positionals: readonly string[];
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly modeExplicit: boolean;
  readonly workflowExplicit: boolean;
  readonly model?: string;
  readonly workspace?: string;
  readonly configPath?: string;
  readonly port?: number;
  readonly lang?: LocaleCode;
  readonly session?: string;
  readonly workflowId: string;
  readonly clientId?: string;
  readonly maxIterations?: number;
}

export function formatUsage(): string {
  return [
    "Rin Agent - Orchestratable Agent Harness",
    "",
    "Usage: rin [command] [options]",
    "",
    "Commands:",
    "  cli, tui          Launch interactive terminal UI (default)",
    "  web               Start or attach backend with WebUI",
    "  run <prompt>      Run a single prompt non-interactively",
    "  autopilot <prompt> Run continuously in autopilot mode until complete",
    "  swarm <prompt>    Run a multi-agent swarm (orchestrator/autopilot mode)",
    "  workflows         List built-in and plugin swarm workflow presets",
    "  service <action>  start | status | stop | serve",
    "  auth <action>     status | set | login | logout",
    "  config <action>   show | providers",
    "  session list      List saved sessions",
    "  tools             List built-in tools",
    "  help              Show this help",
    "",
    "Options:",
    `  --mode <mode>        ${PERMISSION_MODES.join(" | ")} (default: agent)`,
    `  --workflow <preset>  ${WORKFLOW_PRESETS.join(" | ")} (default: request-review)`,
    "  --model <sel>        <provider>/<model>",
    "  --workspace <dir>    Workspace directory",
    "  --config <path>      Config JSON path",
    `  --port <port>        Loopback port (${MIN_PORT}..${MAX_PORT})`,
    `  --lang <locale>      ${SUPPORTED_LOCALES.map((l) => l.code).join(" | ")}`,
    "  --session <id>       Resume session ID",
    `  --workflow-id <id>   Swarm workflow ID (explore, frontend, backend, architect, tester, orchestrator, swarm, review; default: ${DEFAULT_SWARM_WORKFLOW_ID})`,
    "  --client-id <id>     OAuth client ID (gemini-oauth)",
    "  --max-iterations <n> Max iterations for autopilot mode (1..100, default: 10)",
    "  -h, --help           Show help",
  ].join("\n");
}

function isAppCommand(value: string): value is AppCommand {
  return COMMAND_SET.has(value);
}

function requireFlagValue(argv: readonly string[], flagIndex: number, flagName: string): string {
  const value = argv[flagIndex + 1];
  if (value === undefined || value.length === 0 || value.startsWith("-")) {
    throw new TypeError(`Missing value for ${flagName}.`);
  }
  return value;
}

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`Invalid port "${raw}". Expected an integer between ${MIN_PORT} and ${MAX_PORT}.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < MIN_PORT || parsed > MAX_PORT) {
    throw new RangeError(`Invalid port "${raw}". Expected an integer between ${MIN_PORT} and ${MAX_PORT}.`);
  }
  return parsed;
}

function parseLocaleArg(raw: string): LocaleCode {
  const trimmed = raw.trim();
  const match = SUPPORTED_LOCALES.find(
    (locale) => locale.code.toLowerCase() === trimmed.toLowerCase(),
  );
  if (!match) {
    throw new RangeError(
      `Invalid locale "${raw}". Expected one of: ${SUPPORTED_LOCALES.map((l) => l.code).join(", ")}.`,
    );
  }
  return match.code;
}

function parseMaxIterations(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new RangeError(`Invalid --max-iterations "${raw}". Expected an integer between 1 and 100.`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new RangeError(`Invalid --max-iterations "${raw}". Expected an integer between 1 and 100.`);
  }
  return parsed;
}

function surfaceForCommand(command: AppCommand): AppSurface {
  if (command === "web") {
    return "web";
  }
  if (command === "help") {
    return "help";
  }
  return "cli";
}

function buildAppArgs(input: {
  command: AppCommand;
  positionals: readonly string[];
  rawMode: string | undefined;
  rawWorkflow: string | undefined;
  model: string | undefined;
  workspace: string | undefined;
  configPath: string | undefined;
  port: number | undefined;
  lang: LocaleCode | undefined;
  session: string | undefined;
  workflowId: string;
  clientId: string | undefined;
  maxIterations?: number | undefined;
}): AppArgs {
  const effectiveRawMode =
    input.rawMode === undefined && input.command === "autopilot" ? "autopilot" : input.rawMode;
  return {
    surface: surfaceForCommand(input.command),
    command: input.command,
    positionals: input.positionals,
    mode: parsePermissionMode(effectiveRawMode),
    workflow: parseWorkflowPreset(input.rawWorkflow),
    modeExplicit: input.rawMode !== undefined,
    workflowExplicit: input.rawWorkflow !== undefined,
    workflowId: input.workflowId,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
    ...(input.configPath !== undefined ? { configPath: input.configPath } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
    ...(input.lang !== undefined ? { lang: input.lang } : {}),
    ...(input.session !== undefined ? { session: input.session } : {}),
    ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
    ...(input.maxIterations !== undefined ? { maxIterations: input.maxIterations } : {}),
  };
}

export function parseAppArgs(argv: readonly string[]): AppArgs {
  let command: AppCommand | undefined;
  const positionals: string[] = [];
  let rawMode: string | undefined;
  let rawWorkflow: string | undefined;
  let model: string | undefined;
  let workspace: string | undefined;
  let configPath: string | undefined;
  let port: number | undefined;
  let lang: LocaleCode | undefined;
  let session: string | undefined;
  let workflowId = DEFAULT_SWARM_WORKFLOW_ID;
  let clientId: string | undefined;
  let maxIterations: number | undefined;
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    if (endOfFlags) {
      if (command === undefined) {
        if (isAppCommand(arg)) {
          command = arg;
        } else {
          throw new TypeError(`Unknown command: ${arg}`);
        }
      } else {
        positionals.push(arg);
      }
      continue;
    }

    if (arg === "--") {
      endOfFlags = true;
      continue;
    }

    if (arg === "-h" || arg === "--help") {
      return buildAppArgs({
        command: "help",
        positionals: [],
        rawMode,
        rawWorkflow,
        model,
        workspace,
        configPath,
        port,
        lang,
        session,
        workflowId,
        clientId,
      });
    }

    if (arg === "--mode") {
      rawMode = requireFlagValue(argv, i, "--mode");
      i += 1;
      continue;
    }
    if (arg === "--workflow") {
      rawWorkflow = requireFlagValue(argv, i, "--workflow");
      i += 1;
      continue;
    }
    if (arg === "--model") {
      model = requireFlagValue(argv, i, "--model");
      i += 1;
      continue;
    }
    if (arg === "--workspace") {
      workspace = requireFlagValue(argv, i, "--workspace");
      i += 1;
      continue;
    }
    if (arg === "--config") {
      configPath = requireFlagValue(argv, i, "--config");
      i += 1;
      continue;
    }
    if (arg === "--port") {
      port = parsePort(requireFlagValue(argv, i, "--port"));
      i += 1;
      continue;
    }
    if (arg === "--lang") {
      lang = parseLocaleArg(requireFlagValue(argv, i, "--lang"));
      i += 1;
      continue;
    }
    if (arg === "--session") {
      session = requireFlagValue(argv, i, "--session");
      i += 1;
      continue;
    }
    if (arg === "--workflow-id") {
      workflowId = requireFlagValue(argv, i, "--workflow-id");
      i += 1;
      continue;
    }
    if (arg === "--client-id") {
      clientId = requireFlagValue(argv, i, "--client-id");
      i += 1;
      continue;
    }
    if (arg === "--max-iterations") {
      maxIterations = parseMaxIterations(requireFlagValue(argv, i, "--max-iterations"));
      i += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new TypeError(`Unknown flag: ${arg}`);
    }

    if (command === undefined) {
      if (isAppCommand(arg)) {
        command = arg;
        continue;
      }
      throw new TypeError(`Unknown argument: ${arg}`);
    }

    positionals.push(arg);
  }

  const resolvedCommand: AppCommand = command ?? "cli";
  return buildAppArgs({
    command: resolvedCommand,
    positionals,
    rawMode,
    rawWorkflow,
    model,
    workspace,
    configPath,
    port,
    lang,
    session,
    workflowId,
    clientId,
    maxIterations,
  });
}
