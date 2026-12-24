/**
 * Compact live swarm/subagent activity tree.
 */
import { Box, Text } from "ink";
import { useEffect, useState, type ReactNode } from "react";
import { THEME_HEX, roleHex } from "../theme/theme.ts";
import { fitTerminalLine } from "../utils/editor.ts";
import { GLYPH } from "../utils/glyphs.ts";

export type TaskNodeStatus = "running" | "completed" | "failed" | "cancelled";

export interface TaskNode {
  readonly id: string;
  readonly label: string;
  readonly status: TaskNodeStatus;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly activity?: string;
}

export interface TaskTreeProps {
  readonly tasks: readonly TaskNode[];
  readonly selectedId?: string;
  readonly columns: number;
  readonly maxRows?: number;
  readonly colorEnabled?: boolean;
}

const MAX_VISIBLE = 6;

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  }
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

function statusMarker(status: TaskNodeStatus): string {
  switch (status) {
    case "running":
      return GLYPH.running;
    case "completed":
      return GLYPH.tick;
    case "failed":
      return GLYPH.failed;
    case "cancelled":
      return GLYPH.cancelled;
  }
}

export function TaskTree({
  tasks,
  selectedId,
  columns,
  maxRows = MAX_VISIBLE + 2,
  colorEnabled = true,
}: TaskTreeProps): ReactNode {
  const anyRunning = tasks.some((task) => task.status === "running");
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!anyRunning) {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [anyRunning]);

  if (tasks.length === 0) {
    return null;
  }

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const errorColor = colorEnabled ? THEME_HEX.error : undefined;

  const selected = tasks.find((task) => task.id === selectedId);
  if (maxRows < 3) {
    return (
      <Text color={mutedColor}>
        {fitTerminalLine(
          `${tasks.length} agent${tasks.length === 1 ? "" : "s"} · ${selected ? selected.label : "coordinator"}`,
          columns,
        )}
      </Text>
    );
  }

  const count = Math.max(1, Math.min(MAX_VISIBLE, maxRows - 2));
  const recent = tasks.slice(-count);
  const visible =
    selected && !recent.includes(selected)
      ? [selected, ...(count > 1 ? tasks.slice(-(count - 1)) : [])]
      : recent;
  const width = Math.max(1, columns - 2);
  const mainViewed = selectedId === undefined;

  return (
    <Box flexDirection="column" flexShrink={0} paddingX={1}>
      <Text bold={mainViewed} color={mainViewed ? accentColor : mutedColor}>
        {fitTerminalLine(
          `${mainViewed ? `${GLYPH.pointer} ` : "  "}${mainViewed ? GLYPH.bulletOn : GLYPH.bulletOff} coordinator`,
          width,
        )}
      </Text>
      {visible.map((task, index) => {
        const viewed = selectedId === task.id;
        const marker = statusMarker(task.status);
        const isErr = task.status === "failed" || task.status === "cancelled";
        const color = colorEnabled
          ? isErr
            ? errorColor
            : viewed
              ? accentColor
              : roleHex(task.label)
          : undefined;
        const elapsed = formatElapsed((task.endedAt ?? now) - task.startedAt);
        const activitySuffix = task.activity ? ` · ${task.activity}` : "";
        const branch = index === visible.length - 1 ? GLYPH.last : GLYPH.tee;
        return (
          <Text key={task.id} color={color} bold={viewed}>
            {fitTerminalLine(
              `${viewed ? `${GLYPH.pointer} ` : "  "}${branch} ${viewed ? GLYPH.bulletOn : GLYPH.bulletOff} ${task.label}  ${marker} ${elapsed}${activitySuffix}`,
              width,
            )}
          </Text>
        );
      })}
      {tasks.length > visible.length ? (
        <Text color={mutedColor}>
          {fitTerminalLine(`+${tasks.length - visible.length} older`, width)}
        </Text>
      ) : null}
    </Box>
  );
}
