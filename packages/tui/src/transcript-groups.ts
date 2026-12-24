// Display-only grouping: one user turn folds its completed tool activity.
import type { ReplItem, TranscriptRunStatus } from "./state.ts";

export type ToolActivityKind = "read" | "search" | "write" | "commands" | "tasks" | "tools";

export interface TranscriptGroup {
  items: readonly ReplItem[];
  tools: readonly ReplItem[];
  foldable: boolean;
  running: boolean;
}

export interface TranscriptRunView {
  busy?: boolean;
  runStatus?: TranscriptRunStatus;
}

interface TranscriptTurn {
  start: number;
  end: number;
  userIndex?: number;
  runStart?: number;
  status?: TranscriptRunStatus;
}

/** Split display items into turns at each user message or run boundary. */
export function transcriptTurns(items: readonly ReplItem[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let start = 0;
  let turnRunStart: number | undefined;
  let userIndex: number | undefined;
  let turnRunning = false;

  const flush = (end: number): void => {
    const members = items.slice(start, end);
    let status: TranscriptRunStatus | undefined;
    for (let index = members.length - 1; index >= 0; index -= 1) {
      if (members[index]?.runStatus !== undefined) {
        status = members[index]!.runStatus;
        break;
      }
    }
    turns.push({
      start,
      end,
      ...(userIndex !== undefined ? { userIndex } : {}),
      ...(turnRunStart !== undefined ? { runStart: turnRunStart } : {}),
      ...(status !== undefined ? { status } : {}),
    });
  };

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const boundary =
      index > start &&
      (item.kind === "user" ||
        (item.runStart !== undefined
          ? turnRunStart !== undefined && item.runStart !== turnRunStart
          : turnRunStart !== undefined && !turnRunning));
    if (boundary) {
      flush(index);
      start = index;
      turnRunStart = undefined;
      userIndex = undefined;
      turnRunning = false;
    }
    if (item.kind === "user" && userIndex === undefined) userIndex = index;
    if (turnRunStart === undefined && item.runStart !== undefined) turnRunStart = item.runStart;
    if (item.runStatus === "running" || item.running === true) turnRunning = true;
  }
  if (items.length > 0) flush(items.length);
  return turns;
}

export function toolActivityKind(name: string): ToolActivityKind {
  const key = name.toLowerCase();
  if (key === "file_read" || key === "read" || key === "read_file") return "read";
  if (
    key === "file_grep" ||
    key === "file_tree" ||
    key === "grep" ||
    key === "glob" ||
    key === "tree" ||
    key === "ls"
  ) {
    return "search";
  }
  if (key === "file_write" || key === "file_delete" || key === "edit" || key === "write") return "write";
  if (key === "shell_exec" || key === "shell" || key === "bash") return "commands";
  if (key === "dispatch_task" || key === "task") return "tasks";
  return "tools";
}

/** Render-only user turns; full expanded calls remain in their original message order. */
export function transcriptGroups(
  items: readonly ReplItem[],
  view: TranscriptRunView = {},
): TranscriptGroup[] {
  const turns = transcriptTurns(items);
  return turns.map((turn, ordinal) => {
    const members = items.slice(turn.start, turn.end);
    const tools = members.filter((item) => item.kind === "tool");
    const status = turn.status ?? (ordinal === turns.length - 1 ? view.runStatus : undefined);
    const running =
      members.some((item) => item.running === true) ||
      status === "running" ||
      (status === undefined && view.busy === true && ordinal === turns.length - 1);
    const lastTool = members.findLastIndex((item) => item.kind === "tool");
    const answer = members.findLastIndex(
      (item) =>
        item.kind === "assistant" &&
        item.hasToolCalls !== true &&
        item.failed !== true &&
        item.text.trim().length > 0,
    );
    const complete = status === "completed" || (status === undefined && answer > lastTool);
    return {
      items: members,
      tools,
      running,
      foldable:
        tools.length > 0 &&
        !running &&
        complete &&
        !members.some(
          (item) =>
            item.failed === true ||
            item.incomplete === true ||
            item.unmatched === true ||
            item.running === true,
        ) &&
        (turn.userIndex !== undefined || turn.runStart !== undefined || view.runStatus !== undefined),
    };
  });
}

export function turnToolsLabel(group: TranscriptGroup): string {
  const names = new Map<ToolActivityKind, number>();
  for (const item of group.tools) {
    const name = toolActivityKind(item.toolName ?? "tool");
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return `Turn tools · ${group.tools.length} call${group.tools.length === 1 ? "" : "s"} · ${[...names]
    .map(([name, count]) => `${name} ${count}`)
    .join(" · ")}${group.running ? " · Running" : ""}`;
}
