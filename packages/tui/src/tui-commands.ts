/**
 * TUI-side slash command metadata, input parsing and help text.
 * The backend CommandRegistry remains the authority for backend-only commands.
 */
import type { PromptCommand } from "./components/PromptInput.tsx";

export interface TuiCommand extends PromptCommand {
  readonly usage: string;
  readonly group: string;
}

export const TUI_COMMANDS: readonly TuiCommand[] = [
  { name: "help", aliases: ["?"], group: "General", usage: "/help [command]", description: "list available slash commands or inspect one" },
  { name: "shortcuts", aliases: ["keys"], group: "General", usage: "/shortcuts", description: "show keyboard shortcuts" },
  { name: "status", group: "Settings", usage: "/status", description: "open Settings overview" },
  { name: "config", group: "Settings", usage: "/config", description: "open interactive configuration" },
  { name: "usage", group: "Settings", usage: "/usage", description: "show usage reported by this terminal" },
  { name: "model", group: "Model & providers", usage: "/model [<provider>/<model-name>]", description: "select the active model" },
  { name: "connect", group: "Model & providers", usage: "/connect [provider]", description: "configure an API-key provider" },
  { name: "login", aliases: ["signin"], group: "Model & providers", usage: "/login [openai-oauth|anthropic-oauth|gemini-oauth]", description: "sign in with OAuth or configure an API key" },
  { name: "logout", aliases: ["signout"], group: "Model & providers", usage: "/logout [domain]", description: "sign out of an OAuth provider" },
  { name: "auth", group: "Model & providers", usage: "/auth", description: "show configured provider authentication status" },
  { name: "mode", group: "Permissions & workflow", usage: "/mode [read-only|agent|orchestrator]", description: "show or switch the permission mode" },
  { name: "workflow", group: "Permissions & workflow", usage: "/workflow [request-review|auto|turbo]", description: "show or switch the workflow preset" },
  { name: "thinking", group: "Display", usage: "/thinking [on|off]", description: "toggle showing model reasoning" },
  { name: "effort", group: "Display", usage: "/effort [off|low|high|max]", description: "set the model reasoning depth" },
  { name: "mouse", group: "Display", usage: "/mouse [on|off]", description: "toggle terminal mouse capture (off allows native text selection)" },
  { name: "resume", group: "Session", usage: "/resume", description: "resume a previous session" },
  { name: "new", group: "Session", usage: "/new", description: "start a new session" },
  { name: "clear", group: "Session", usage: "/clear", description: "clear the transcript and start a fresh session" },
  { name: "session", aliases: ["sessions"], group: "Session", usage: "/session", description: "list saved sessions for this workspace" },
  { name: "exit", aliases: ["quit", "q"], group: "Session", usage: "/exit", description: "quit the REPL" },
  { name: "todos", aliases: ["todo"], group: "Plan & agents", usage: "/todos", description: "browse active plan steps" },
  { name: "swarm", group: "Plan & agents", usage: "/swarm <goal>", description: "dispatch a multi-agent swarm task" },
  { name: "workspace", group: "Workspace", usage: "/workspace", description: "show the workspace root" },
  { name: "tools", group: "Workspace", usage: "/tools", description: "list registered tools" },
];

export type ParsedTuiInput =
  | { readonly kind: "prompt"; readonly value: string }
  | { readonly kind: "shell"; readonly value: string }
  | { readonly kind: "command"; readonly name: string; readonly arg: string }
  | { readonly kind: "unknown"; readonly name: string };

/**
 * Parse one submitted line: leading `!` is a local shell command, leading `/`
 * is a slash command, and a bare `/` stays a prompt.
 */
export function parseTuiInput(input: string): ParsedTuiInput {
  const trimmed = input.trim();
  if (trimmed.startsWith("!")) {
    return { kind: "shell", value: input.slice(input.indexOf("!") + 1) };
  }
  if (trimmed === "/") {
    return { kind: "prompt", value: trimmed };
  }
  const match = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (match !== null) {
    const name = match[1]!.toLowerCase();
    if (findTuiCommand(name) === undefined) {
      return { kind: "unknown", name };
    }
    return { kind: "command", name, arg: (match[2] ?? "").trim() };
  }
  if (trimmed.startsWith("/")) {
    const name = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
    return { kind: "unknown", name };
  }
  return { kind: "prompt", value: trimmed };
}

export function findTuiCommand(name: string): TuiCommand | undefined {
  const normalized = name.trim().toLowerCase().replace(/^\//, "");
  return TUI_COMMANDS.find(
    (command) =>
      command.name === normalized ||
      (command.aliases ?? []).some((alias) => alias.toLowerCase() === normalized),
  );
}

export function commandGroup(name: string): string {
  return findTuiCommand(name)?.group ?? "Commands";
}

/** Grouped help output generated from the same registry used for completion. */
export function helpText(filterName?: string): string {
  if (filterName !== undefined && filterName.length > 0) {
    const command = findTuiCommand(filterName);
    if (command === undefined) return `Unknown command: /${filterName.replace(/^\//, "")}.`;
    const aliases =
      command.aliases !== undefined && command.aliases.length > 0
        ? ` (aliases: ${command.aliases.map((alias) => `/${alias}`).join(", ")})`
        : "";
    return `${command.usage}${aliases}\n${command.description}`;
  }
  const groups = new Map<string, TuiCommand[]>();
  for (const command of TUI_COMMANDS) {
    const list = groups.get(command.group) ?? [];
    list.push(command);
    groups.set(command.group, list);
  }
  const lines: string[] = [];
  for (const [group, commands] of groups) {
    lines.push(`${group}:`);
    for (const command of commands) {
      lines.push(`  ${command.usage} - ${command.description}`);
    }
  }
  lines.push("Shell: !<command> runs directly in the workspace without calling the model.");
  return lines.join("\n");
}
