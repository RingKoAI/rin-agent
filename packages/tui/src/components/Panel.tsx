/**
 * Shared bottom-anchored single-rule command pane (no nested box-in-box borders).
 */
import { Box, Text, useStdout } from "ink";
import type { ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { fitTerminalLine } from "../utils/editor.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";

export interface PanelProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly color?: string;
  readonly colorEnabled?: boolean;
}

export function Panel({
  title,
  children,
  color = THEME_HEX.accent,
  colorEnabled = true,
}: PanelProps): ReactNode {
  const { stdout } = useStdout();
  const columns = terminalColumns(stdout.columns ?? 80);
  const width = Math.max(1, columns - 2);
  const frameColor = colorEnabled ? color : undefined;

  return (
    <Box flexDirection="column" flexShrink={0}>
      <Text color={frameColor}>{"─".repeat(columns)}</Text>
      <Box flexDirection="column" paddingX={columns > 2 ? 1 : 0}>
        <Text bold color={frameColor}>
          {fitTerminalLine(title, width)}
        </Text>
        {children}
      </Box>
    </Box>
  );
}
