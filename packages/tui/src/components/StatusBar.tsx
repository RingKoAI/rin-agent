import { Box, Text } from "ink";
import { isAbsolute, relative } from "node:path";
import { homedir } from "node:os";
import stringWidth from "string-width";
import type { ReactNode } from "react";
import { fitTerminalLine } from "../utils/editor.ts";
import { INK_THEME } from "../theme/theme.ts";

export interface StatusBarProps {
  readonly modelLabel: string;
  readonly workspace: string;
  readonly title?: string;
  readonly columns?: number;
  readonly compact?: boolean;
  /** Active self-referential loop status (iteration / promise). */
  readonly loop?: string;
  /** Compact context/speed meter, e.g. `~123K/1M 45.6% ↑ 12 t/s`. */
  readonly stats?: string;
}

/** Collapse the home directory to `~` (like the pi footer). */
function formatCwd(path: string): string {
  const home = homedir();
  const child = relative(home, path);
  if (
    home.length > 0 &&
    !isAbsolute(child) &&
    child !== ".." &&
    !child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
  ) {
    return child.length > 0 ? `~/${child}` : "~";
  }
  return path;
}

/**
 * Footer showing workspace/session identity, mode/model and the usage meter.
 */
export function StatusBar({
  modelLabel,
  workspace,
  title,
  columns = 80,
  compact = false,
  loop,
  stats,
}: StatusBarProps): ReactNode {
  const line1 = title !== undefined && title.length > 0 ? `${formatCwd(workspace)} • ${title}` : formatCwd(workspace);
  const model = fitTerminalLine(modelLabel, Math.max(1, Math.floor(columns / 2)));
  const left = fitTerminalLine(line1, Math.max(1, columns - stringWidth(model) - 2));
  const inline = !compact && columns >= 70;
  const meter = stats !== undefined ? fitTerminalLine(stats, columns) : undefined;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {loop !== undefined ? (
        <Text color={INK_THEME.permission}>{fitTerminalLine(loop, columns)}</Text>
      ) : null}
      {inline ? (
        <Text color={INK_THEME.dim}>
          {left}
          {" ".repeat(Math.max(1, columns - stringWidth(left) - stringWidth(model)))}
          {model}
        </Text>
      ) : (
        <Text color={INK_THEME.dim}>
          {fitTerminalLine(
            `${meter !== undefined ? `${meter} · ` : ""}${modelLabel} · ${line1}`,
            columns,
          )}
        </Text>
      )}
      {inline && meter !== undefined ? <Text color={INK_THEME.dim}>{meter}</Text> : null}
    </Box>
  );
}
