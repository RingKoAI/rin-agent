/**
 * Keep shortcut labels intact instead of clipping a key combination mid-token.
 */
import { visibleWidth } from "../theme/theme.ts";
import { cleanTerminalText } from "./editor.ts";

export function hintLine(hints: readonly string[], columns: number): string {
  const limit = Math.max(0, Math.floor(Number.isFinite(columns) ? columns : 0));
  if (limit === 0) {
    return "";
  }
  let line = "";
  for (const hint of hints) {
    const label = cleanTerminalText(hint).replace(/\s+/g, " ").trim();
    if (label.length === 0) {
      continue;
    }
    const next = line.length > 0 ? `${line} · ${label}` : label;
    if (visibleWidth(next) <= limit) {
      line = next;
    }
  }
  return line;
}
