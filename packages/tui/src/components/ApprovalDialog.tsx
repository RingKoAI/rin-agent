/**
 * Interactive Ink tool-approval dialog with cursor navigation and shortcut keys.
 */

import type { ToolApprovalRequest } from "@ringko-ai/tool";
import { Box, Text, useInput } from "ink";
import { useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import type { ApprovalDecision } from "./helpers.ts";

export interface ApprovalDialogProps {
  readonly request: ToolApprovalRequest;
  readonly onDecision: (decision: ApprovalDecision) => void;
  readonly colorEnabled: boolean;
}

interface ApprovalOption {
  readonly decision: ApprovalDecision;
  readonly keyHint: string;
  readonly label: string;
}

const APPROVAL_OPTIONS: readonly ApprovalOption[] = [
  { decision: "allow_once", keyHint: "1/y", label: "Allow once" },
  { decision: "allow_session", keyHint: "2/a", label: "Allow for session" },
  { decision: "deny", keyHint: "3/n/Esc", label: "Deny" },
];

function getRiskColor(
  riskLevel: ToolApprovalRequest["riskLevel"],
  colorEnabled: boolean,
): string | undefined {
  if (!colorEnabled) {
    return undefined;
  }
  if (riskLevel === "execute") {
    return THEME_HEX.error;
  }
  if (riskLevel === "write") {
    return THEME_HEX.warn;
  }
  return THEME_HEX.muted;
}

function getOptionColor(decision: ApprovalDecision, colorEnabled: boolean): string | undefined {
  if (!colorEnabled) {
    return undefined;
  }
  if (decision === "allow_once") {
    return THEME_HEX.success;
  }
  if (decision === "allow_session") {
    return THEME_HEX.secondary;
  }
  return THEME_HEX.error;
}

/**
 * Render an interactive approval prompt supporting arrow keys, Enter, and direct shortcuts.
 */
export function ApprovalDialog({
  request,
  onDecision,
  colorEnabled,
}: ApprovalDialogProps): ReactNode {
  const [selectedIndex, setSelectedIndex] = useState(0);

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      onDecision("deny");
      return;
    }
    if (key.upArrow) {
      setSelectedIndex((prev) => (prev - 1 + APPROVAL_OPTIONS.length) % APPROVAL_OPTIONS.length);
      return;
    }
    if (key.downArrow) {
      setSelectedIndex((prev) => (prev + 1) % APPROVAL_OPTIONS.length);
      return;
    }
    if (key.return) {
      const picked = APPROVAL_OPTIONS[selectedIndex];
      onDecision(picked ? picked.decision : "deny");
      return;
    }
    if (input === "1" || input === "y" || input === "Y") {
      onDecision("allow_once");
      return;
    }
    if (input === "2" || input === "a" || input === "A") {
      onDecision("allow_session");
      return;
    }
    if (input === "3" || input === "n" || input === "N") {
      onDecision("deny");
    }
  });

  const borderColor = colorEnabled ? THEME_HEX.border : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const riskColor = getRiskColor(request.riskLevel, colorEnabled);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
      marginY={0}
    >
      <Text bold color={colorEnabled ? THEME_HEX.secondary : undefined}>
        Approval required
      </Text>
      <Box>
        <Text bold>{request.toolName} </Text>
        <Text color={riskColor}>{`[${request.riskLevel}]`}</Text>
      </Box>
      <Text color={mutedColor}>{request.reason}</Text>
      <Text> </Text>
      <Box flexDirection="column">
        {APPROVAL_OPTIONS.map((option, idx) => {
          const isSelected = idx === selectedIndex;
          const marker = isSelected ? "❯ " : "  ";
          return (
            <Box key={option.decision}>
              <Text color={isSelected ? accentColor : undefined}>{marker}</Text>
              <Text bold={isSelected} color={getOptionColor(option.decision, colorEnabled)}>
                {option.keyHint}
              </Text>
              <Text bold={isSelected}>{` ${option.label}`}</Text>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
