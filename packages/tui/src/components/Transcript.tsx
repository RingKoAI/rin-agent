import { Box, Text } from "ink";
import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import stringWidth from "string-width";
import type { ReplItem, TranscriptRunStatus } from "../state.ts";
import { createTranscriptRenderer } from "../transcript-layout.ts";
import { transcriptViewport, type TranscriptViewport } from "../transcript-viewport.ts";
import { fitTerminalLine } from "../utils/editor.ts";
import { hintLine } from "../utils/chrome.ts";
import { INK_THEME } from "../theme/theme.ts";

export interface TranscriptProps {
  readonly items: readonly ReplItem[];
  readonly limit?: number;
  readonly expandThinking?: boolean;
  readonly expandTools?: boolean;
  readonly columns?: number;
  readonly rows?: number;
  readonly offset?: number;
  readonly onOffset?: (offset: number) => void;
  readonly viewKey?: string;
  readonly busy?: boolean;
  readonly runStatus?: TranscriptRunStatus;
}

/**
 * Full-frame transcript viewport: wraps by terminal cells, folds completed tool
 * activity per user turn, and pins the visible rows while reading history.
 */
export function Transcript({
  items,
  limit,
  expandThinking = false,
  expandTools = false,
  columns = 80,
  rows = 20,
  offset = 0,
  onOffset,
  viewKey = "main",
  busy = false,
  runStatus,
}: TranscriptProps): ReactNode {
  const render = useMemo(
    () => createTranscriptRenderer(),
    // A fresh cache per view keeps task/session layouts from leaking into each other.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewKey],
  );
  const lines = useMemo(
    () =>
      render(
        limit === undefined ? items : items.slice(-limit),
        columns,
        expandThinking,
        expandTools,
        { busy, ...(runStatus !== undefined ? { runStatus } : {}) },
      ),
    [items, limit, expandThinking, expandTools, columns, render, busy, runStatus],
  );
  const tools = items.some((item) => item.kind === "tool");
  const previous = useRef<TranscriptViewport | undefined>(undefined);
  const height = Math.max(0, rows - (tools && rows > 2 ? 1 : 0));
  const viewport = transcriptViewport(lines, height, columns, offset, viewKey, previous.current);
  useLayoutEffect(() => {
    previous.current = viewport;
    if (offset !== viewport.offset) onOffset?.(viewport.offset);
  });
  return (
    <Box flexDirection="column" flexShrink={0}>
      {viewport.offset > 0 && height > 0 ? (
        <Text color={viewport.pending ? INK_THEME.brand : INK_THEME.dim}>
          {fitTerminalLine(
            `${viewport.pending ? "New output · " : ""}History · PgDn to latest`,
            columns,
          )}
        </Text>
      ) : null}
      {viewport.page.map((line, index) => (
        <Text
          key={index}
          bold={line.heading === true}
          backgroundColor={line.kind === "user" ? INK_THEME.userBackground : undefined}
          color={
            line.failed === true
              ? INK_THEME.error
              : line.kind === "user"
                ? INK_THEME.userText
                : line.kind === "thinking" || line.kind === "notice" || line.kind === "meta"
                  ? INK_THEME.dim
                  : line.running === true && line.heading === true
                    ? INK_THEME.brand
                    : line.kind === "tool" && line.heading === true
                      ? INK_THEME.tool
                      : undefined
          }
        >
          {line.kind === "user"
            ? line.text + " ".repeat(Math.max(0, columns - stringWidth(line.text)))
            : line.text || " "}
        </Text>
      ))}
      {tools && rows > 2 ? (
        <Text color={INK_THEME.dim}>
          {hintLine(
            [`Ctrl+O ${expandTools ? "collapse" : "expand"} tool details`, "Ctrl+T thinking"],
            columns,
          )}
        </Text>
      ) : null}
    </Box>
  );
}
