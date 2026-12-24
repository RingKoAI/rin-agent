/**
 * Shared TUI keyboard shortcuts and help text (aligned with RKH / Pi defaults).
 */
import type { Key } from "ink";

export type Shortcut =
  | "model"
  | "nextModel"
  | "previousModel"
  | "mode"
  | "tools"
  | "thinking"
  | "copy"
  | "sessions"
  | "tasks"
  | "pageUp"
  | "pageDown";

/**
 * Match a keypress against global REPL shortcuts.
 * Shift+Tab cycles the permission mode; Alt+P is the portable reverse-model shortcut.
 */
export function matchShortcut(
  input: string,
  key: Pick<Key, "ctrl" | "meta" | "shift" | "tab" | "pageUp" | "pageDown">,
): Shortcut | undefined {
  if (key.tab && key.shift) {
    return "mode";
  }
  if (key.pageUp) {
    return "pageUp";
  }
  if (key.pageDown) {
    return "pageDown";
  }
  if (input === "p" && key.meta) {
    return "previousModel";
  }
  if (!key.ctrl) {
    return undefined;
  }
  if (input === "p") {
    return key.shift ? "previousModel" : "nextModel";
  }
  return (
    { l: "model", o: "tools", t: "thinking", x: "copy", r: "sessions", g: "tasks" } as const
  )[input as "l" | "o" | "t" | "x" | "r" | "g"];
}

export const SHORTCUT_HELP = [
  "Ctrl+L model · Ctrl+P next · Alt+P previous · Shift+Tab mode",
  "Ctrl+O tools · Ctrl+T thinking · Ctrl+X copy last answer",
  "Ctrl+R sessions · Ctrl+G task tree · PgUp/PgDn history",
  "Esc interrupt · Up/Down input history · Shift+Enter or Alt+Enter newline",
  "Ctrl+A/E line start/end · Ctrl+U/K delete line · Ctrl+W delete word",
  "Ctrl+C clear input / interrupt · Ctrl+C twice to exit · Ctrl+D exit when empty",
].join("\n");
