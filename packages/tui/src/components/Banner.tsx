/**
 * Declarative Ink startup banner in two-column (wide) or stacked (narrow) layout.
 */

import { Box, Text } from "ink";
import type { ReactNode } from "react";
import { THEME_HEX, modeHex } from "../theme/theme.ts";
import type { BannerInfo } from "./helpers.ts";

export interface BannerProps {
  readonly info: BannerInfo;
  readonly columns: number;
  readonly colorEnabled: boolean;
}

const WIDE_BANNER_THRESHOLD = 76;

const TIPS_ROWS: readonly (readonly [string, string])[] = [
  ["/login", "OAuth sign in"],
  ["/connect", "API key provider"],
  ["/model", "switch model"],
  ["/status", "runtime status"],
  ["/mode", "permission mode"],
  ["/workflow", "preset workflow"],
  ["/swarm", "multi-agent run"],
  ["Shift+Tab", "cycle mode"],
  ["Ctrl+L", "model picker"],
];

function BannerIdentity({ info, colorEnabled }: { info: BannerInfo; colorEnabled: boolean }): ReactNode {
  const versionLabel = info.version ? ` v${info.version}` : "";
  const modelLabel = info.model ?? "(unset)";

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={colorEnabled ? THEME_HEX.accent : undefined}>◉ </Text>
        <Text bold>Rin Agent</Text>
        {versionLabel.length > 0 && (
          <Text color={colorEnabled ? THEME_HEX.muted : undefined}>{versionLabel}</Text>
        )}
      </Box>
      <Text> </Text>
      <Box>
        <Text color={colorEnabled ? THEME_HEX.muted : undefined}>{"model     "}</Text>
        <Text color={colorEnabled ? THEME_HEX.secondary : undefined}>{modelLabel}</Text>
      </Box>
      <Box>
        <Text color={colorEnabled ? THEME_HEX.muted : undefined}>{"mode      "}</Text>
        <Text color={colorEnabled ? modeHex(info.mode) : undefined}>{info.mode}</Text>
      </Box>
      <Box>
        <Text color={colorEnabled ? THEME_HEX.muted : undefined}>{"workflow  "}</Text>
        <Text>{info.workflow}</Text>
      </Box>
      <Box>
        <Text color={colorEnabled ? THEME_HEX.muted : undefined}>{"workspace "}</Text>
        <Text dimColor>{info.workspace}</Text>
      </Box>
    </Box>
  );
}

/**
 * Render the rounded welcome banner using Ink `<Box>` and `<Text>`.
 */
export function Banner({ info, columns, colorEnabled }: BannerProps): ReactNode {
  const safeColumns = Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 80;
  const isWide = safeColumns >= WIDE_BANNER_THRESHOLD;
  const borderColor = colorEnabled ? THEME_HEX.border : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const secondaryColor = colorEnabled ? THEME_HEX.secondary : undefined;

  if (isWide) {
    return (
      <Box borderStyle="round" borderColor={borderColor} paddingX={1} flexDirection="row">
        <Box flexGrow={1} flexShrink={1} flexDirection="column" paddingRight={1}>
          <BannerIdentity info={info} colorEnabled={colorEnabled} />
        </Box>
        <Box flexDirection="column" marginRight={1}>
          {TIPS_ROWS.map((_row, idx) => (
            <Text key={idx} color={borderColor}>│</Text>
          ))}
          <Text color={borderColor}>│</Text>
        </Box>
        <Box flexDirection="column" flexShrink={0}>
          <Text bold color={secondaryColor}>Tips</Text>
          {TIPS_ROWS.map(([shortcut, desc]) => (
            <Text key={shortcut} color={mutedColor}>
              {shortcut.padEnd(11)} {desc}
            </Text>
          ))}
        </Box>
      </Box>
    );
  }

  return (
    <Box borderStyle="round" borderColor={borderColor} paddingX={1} flexDirection="column">
      <BannerIdentity info={info} colorEnabled={colorEnabled} />
      <Text> </Text>
      <Text bold color={secondaryColor}>Shortcuts</Text>
      <Text color={mutedColor}>/login · /connect · /model · /status</Text>
      <Text color={mutedColor}>/mode · /workflow · /swarm · Shift+Tab</Text>
    </Box>
  );
}
