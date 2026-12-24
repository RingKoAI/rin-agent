/**
 * Compact checklist panel displaying TodoItem entries from @ringko-ai/tool.
 */
import type { TodoItem, TodoStatus } from "@ringko-ai/tool";
import { Box, Text, useStdout } from "ink";
import type { ReactNode } from "react";
import { THEME_HEX, visibleWidth } from "../theme/theme.ts";
import { fitTerminalLine } from "../utils/editor.ts";
import { GLYPH } from "../utils/glyphs.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";

export interface TodoPanelProps {
  readonly todos: readonly TodoItem[];
  readonly maxRows?: number;
  readonly colorEnabled?: boolean;
}

const ICONS: Readonly<Record<TodoStatus, string>> = {
  completed: GLYPH.tick,
  in_progress: GLYPH.squareOn,
  pending: GLYPH.squareOff,
  cancelled: GLYPH.cancelled,
};

const RANK: Readonly<Record<TodoStatus, number>> = {
  in_progress: 0,
  pending: 1,
  completed: 2,
  cancelled: 3,
};

export function TodoPanel({
  todos,
  maxRows = 5,
  colorEnabled = true,
}: TodoPanelProps): ReactNode {
  const { stdout } = useStdout();
  if (todos.length === 0 || maxRows <= 0) {
    return null;
  }

  const columns = terminalColumns(stdout.columns ?? 80);
  const padding = columns > 6 ? 1 : 0;
  const width = Math.max(1, columns - padding * 2);
  const completed = todos.filter((todo) => todo.status === "completed").length;
  const inProgress = todos.filter((todo) => todo.status === "in_progress").length;
  const cancelled = todos.filter((todo) => todo.status === "cancelled").length;
  const open = todos.length - completed - inProgress - cancelled;
  const indent = width >= 12 ? "  " : "";
  const overflow = todos.length > maxRows - 1;
  const count = Math.max(0, maxRows - 1 - (overflow ? 1 : 0));
  const visible = overflow
    ? [...todos].sort((a, b) => RANK[a.status] - RANK[b.status]).slice(0, count)
    : todos;

  const headerParts = [`${completed} done`];
  if (inProgress > 0) {
    headerParts.push(`${inProgress} in progress`);
  }
  if (cancelled > 0) {
    headerParts.push(`${cancelled} cancelled`);
  }
  headerParts.push(`${open} open`);
  const header = `${todos.length} step${todos.length === 1 ? "" : "s"} (${headerParts.join(", ")})`;

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;

  return (
    <Box flexDirection="column" paddingX={padding} flexShrink={0}>
      <Text bold color={mutedColor}>
        {fitTerminalLine(`${header}${maxRows === 1 ? " · /todos" : ""}`, width)}
      </Text>
      {visible.map((todo) => {
        const done = todo.status === "completed" || todo.status === "cancelled";
        const active = todo.status === "in_progress";
        const label = active ? `${todo.title}${GLYPH.ellipsis}` : todo.title;
        const prefix = `${indent}${ICONS[todo.status]} `;
        return (
          <Text
            key={todo.id}
            color={active ? accentColor : done ? mutedColor : undefined}
            dimColor={done}
            bold={active}
            strikethrough={done}
          >
            {prefix}
            {fitTerminalLine(label, Math.max(1, width - visibleWidth(prefix)))}
          </Text>
        );
      })}
      {overflow && maxRows > 1 ? (
        <Text color={mutedColor}>
          {fitTerminalLine(`${indent}+${todos.length - visible.length} more · /todos`, width)}
        </Text>
      ) : null}
    </Box>
  );
}
