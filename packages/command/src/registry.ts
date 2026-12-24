import {
  PERMISSION_MODES,
  WORKFLOW_PRESETS,
  parseModelSelector,
  parsePermissionMode,
  parseWorkflowPreset,
  type PermissionMode,
  type WorkflowPreset,
} from "@ringko-ai/configs";
import type { LocaleCode } from "@ringko-ai/i18n";
import { parseSlashCommand, type ParsedSlashCommand } from "./parser.ts";

export interface CommandContext {
  readonly workspace: string;
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly model?: string;
  readonly locale?: LocaleCode;
}

export type CommandActionType =
  | "set_mode"
  | "set_workflow"
  | "set_model"
  | "clear_session"
  | "show_status"
  | "show_auth"
  | "login"
  | "logout"
  | "connect"
  | "show_todos"
  | "list_sessions"
  | "run_swarm"
  | "help";

export interface CommandAction {
  readonly type: CommandActionType;
  readonly value?: string;
}

export interface CommandResult {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string;
  readonly action?: CommandAction;
}

export interface SlashCommand {
  readonly name: string;
  readonly description: string;
  readonly usage: string;
  readonly aliases?: readonly string[];
  execute(
    parsed: ParsedSlashCommand,
    ctx: CommandContext,
  ): Promise<CommandResult> | CommandResult;
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message.length > 0) {
    return err.message;
  }
  return String(err);
}

/** Registry for slash commands with case-insensitive lookup and alias support. */
export class CommandRegistry {
  private readonly commands = new Map<string, SlashCommand>();
  private readonly aliasMap = new Map<string, string>();

  register(command: SlashCommand): void {
    const normalizedName = command.name.trim().toLowerCase();
    if (normalizedName.length === 0) {
      throw new RangeError("Command name must not be empty.");
    }
    if (this.commands.has(normalizedName) || this.aliasMap.has(normalizedName)) {
      throw new RangeError(`Command "${normalizedName}" is already registered.`);
    }

    const aliases = command.aliases ?? [];
    for (const alias of aliases) {
      const normalizedAlias = alias.trim().toLowerCase();
      if (normalizedAlias.length === 0) {
        throw new RangeError(`Alias for command "${normalizedName}" must not be empty.`);
      }
      if (this.commands.has(normalizedAlias) || this.aliasMap.has(normalizedAlias)) {
        throw new RangeError(
          `Alias "${normalizedAlias}" for command "${normalizedName}" is already registered.`,
        );
      }
    }

    this.commands.set(normalizedName, command);
    for (const alias of aliases) {
      this.aliasMap.set(alias.trim().toLowerCase(), normalizedName);
    }
  }

  get(name: string): SlashCommand | undefined {
    const normalized = name.trim().toLowerCase();
    const direct = this.commands.get(normalized);
    if (direct !== undefined) {
      return direct;
    }
    const target = this.aliasMap.get(normalized);
    return target !== undefined ? this.commands.get(target) : undefined;
  }

  list(): readonly SlashCommand[] {
    return Array.from(this.commands.values());
  }

  async execute(input: string, ctx: CommandContext): Promise<CommandResult> {
    let parsed: ParsedSlashCommand | undefined;
    try {
      parsed = parseSlashCommand(input);
    } catch (err) {
      return {
        ok: false,
        output: "",
        error: errorMessageOf(err),
      };
    }

    if (parsed === undefined) {
      return {
        ok: false,
        output: "",
        error: "Input is not a slash command.",
      };
    }

    const command = this.get(parsed.name);
    if (command === undefined) {
      return {
        ok: false,
        output: "",
        error: `Unknown command: /${parsed.name}. Use /help to list available commands.`,
      };
    }

    try {
      return await command.execute(parsed, ctx);
    } catch (err) {
      return {
        ok: false,
        output: "",
        error: errorMessageOf(err),
      };
    }
  }
}

/** Create a CommandRegistry populated with Rin Agent's built-in slash commands. */
export function createDefaultCommandRegistry(): CommandRegistry {
  const registry = new CommandRegistry();

  registry.register({
    name: "help",
    aliases: ["?"],
    description: "List available slash commands or inspect one command.",
    usage: "/help [command]",
    execute(parsed) {
      const targetName = parsed.args[0];
      if (targetName !== undefined && targetName.length > 0) {
        const cleaned = targetName.startsWith("/") ? targetName.slice(1) : targetName;
        const command = registry.get(cleaned);
        if (command === undefined) {
          return {
            ok: false,
            output: "",
            error: `Unknown command: /${cleaned}.`,
          };
        }
        const aliasSuffix =
          command.aliases !== undefined && command.aliases.length > 0
            ? ` (aliases: ${command.aliases.map((a) => `/${a}`).join(", ")})`
            : "";
        return {
          ok: true,
          output: `${command.usage}${aliasSuffix}\n${command.description}`,
          action: { type: "help", value: command.name },
        };
      }

      const lines = registry
        .list()
        .map((cmd) => `${cmd.usage} - ${cmd.description}`);
      return {
        ok: true,
        output: lines.join("\n"),
        action: { type: "help" },
      };
    },
  });

  registry.register({
    name: "mode",
    description: `Show or switch permission mode (${PERMISSION_MODES.join(", ")}).`,
    usage: `/mode [${PERMISSION_MODES.join("|")}]`,
    execute(parsed, ctx) {
      const requested = parsed.args[0];
      if (requested === undefined || requested.length === 0) {
        return {
          ok: true,
          output: `Current mode: ${ctx.mode}`,
        };
      }

      try {
        const mode = parsePermissionMode(requested);
        return {
          ok: true,
          output: `Mode set to ${mode}.`,
          action: { type: "set_mode", value: mode },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: errorMessageOf(err),
        };
      }
    },
  });

  registry.register({
    name: "workflow",
    description: `Show or switch workflow preset (${WORKFLOW_PRESETS.join(", ")}).`,
    usage: `/workflow [${WORKFLOW_PRESETS.join("|")}]`,
    execute(parsed, ctx) {
      const requested = parsed.args.join(" ").trim();
      if (requested.length === 0) {
        return {
          ok: true,
          output: `Current workflow: ${ctx.workflow}`,
        };
      }

      try {
        const workflow = parseWorkflowPreset(requested);
        return {
          ok: true,
          output: `Workflow set to ${workflow}.`,
          action: { type: "set_workflow", value: workflow },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: errorMessageOf(err),
        };
      }
    },
  });

  registry.register({
    name: "model",
    description: "Show or switch the active model (<provider>/<model-name>).",
    usage: "/model [<provider>/<model-name>]",
    execute(parsed, ctx) {
      const requested = parsed.args[0];
      if (requested === undefined || requested.length === 0) {
        return {
          ok: true,
          output:
            ctx.model !== undefined && ctx.model.length > 0
              ? `Current model: ${ctx.model}`
              : "No active model configured.",
          action: { type: "set_model" },
        };
      }

      try {
        const selector = parseModelSelector(requested);
        return {
          ok: true,
          output: `Model set to ${selector.selector}.`,
          action: { type: "set_model", value: selector.selector },
        };
      } catch (err) {
        return {
          ok: false,
          output: "",
          error: errorMessageOf(err),
        };
      }
    },
  });

  registry.register({
    name: "status",
    description: "Show current workspace, mode, workflow, and model status.",
    usage: "/status",
    execute(_parsed, ctx) {
      const lines = [
        `Workspace: ${ctx.workspace}`,
        `Mode: ${ctx.mode}`,
        `Workflow: ${ctx.workflow}`,
        `Model: ${ctx.model ?? "(unset)"}`,
        ...(ctx.locale !== undefined ? [`Locale: ${ctx.locale}`] : []),
      ];
      return {
        ok: true,
        output: lines.join("\n"),
        action: { type: "show_status" },
      };
    },
  });

  registry.register({
    name: "session",
    aliases: ["sessions"],
    description: "List saved sessions for the current workspace.",
    usage: "/session",
    execute() {
      return {
        ok: true,
        output: "Listing workspace sessions.",
        action: { type: "list_sessions" },
      };
    },
  });

  registry.register({
    name: "auth",
    description: "Show configured provider authentication status.",
    usage: "/auth",
    execute() {
      return {
        ok: true,
        output: "Showing provider authentication status.",
        action: { type: "show_auth" },
      };
    },
  });

  registry.register({
    name: "login",
    aliases: ["signin"],
    description: "Sign in to an OAuth provider or configure an API key.",
    usage: "/login [openai-oauth|anthropic-oauth|gemini-oauth]",
    execute(parsed) {
      const target = parsed.args[0]?.trim();
      return {
        ok: true,
        output: target ? `Starting login for ${target}.` : "Opening login selector.",
        action: target ? { type: "login", value: target } : { type: "login" },
      };
    },
  });

  registry.register({
    name: "logout",
    aliases: ["signout"],
    description: "Sign out of an OAuth provider and clean up orphaned configs.",
    usage: "/logout [domain]",
    execute(parsed) {
      const target = parsed.args[0]?.trim();
      return {
        ok: true,
        output: target ? `Signing out of ${target}.` : "Opening logout selector.",
        action: target ? { type: "logout", value: target } : { type: "logout" },
      };
    },
  });

  registry.register({
    name: "connect",
    description: "Configure an API-key provider and models interactively.",
    usage: "/connect [provider]",
    execute(parsed) {
      const target = parsed.args[0]?.trim();
      return {
        ok: true,
        output: target ? `Connecting provider ${target}.` : "Opening provider setup.",
        action: target ? { type: "connect", value: target } : { type: "connect" },
      };
    },
  });

  registry.register({
    name: "todos",
    aliases: ["todo"],
    description: "Show or toggle the active task checklist.",
    usage: "/todos",
    execute() {
      return {
        ok: true,
        output: "Toggling task checklist.",
        action: { type: "show_todos" },
      };
    },
  });

  registry.register({
    name: "swarm",
    description: "Dispatch a multi-agent swarm task.",
    usage: "/swarm <goal>",
    execute(parsed) {
      const goal = parsed.args.join(" ").trim();
      if (goal.length === 0) {
        return {
          ok: false,
          output: "",
          error: "Usage: /swarm <goal>",
        };
      }
      return {
        ok: true,
        output: `Starting swarm: ${goal}`,
        action: { type: "run_swarm", value: goal },
      };
    },
  });

  registry.register({
    name: "clear",
    description: "Clear the current session transcript.",
    usage: "/clear",
    execute() {
      return {
        ok: true,
        output: "Session cleared.",
        action: { type: "clear_session" },
      };
    },
  });

  return registry;
}
