/**
 * Interactive OAuth authorization panel showing URL, optional code copy, and safe browser launch.
 */
import { Text, useInput, useStdout } from "ink";
import { useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { openExternalUrl } from "../utils/browser.ts";
import { copyToClipboard } from "../utils/clipboard.ts";
import { fitTerminalLine } from "../utils/editor.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";
import { Panel } from "./Panel.tsx";

export interface AuthBox {
  readonly title: string;
  readonly url: string;
  readonly instructions?: string;
  readonly status?: string;
}

export interface AuthDialogProps {
  readonly auth: AuthBox;
  readonly onCopied?: (label: string) => void;
  readonly onOpenUrl?: (url: string) => { opened: boolean; error?: string };
  readonly onClose: () => void;
  readonly colorEnabled?: boolean;
}

const CODE_PATTERN = /\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/;

export function AuthDialog({
  auth,
  onCopied,
  onOpenUrl = openExternalUrl,
  onClose,
  colorEnabled = true,
}: AuthDialogProps): ReactNode {
  const { stdout } = useStdout();
  const width = Math.max(1, terminalColumns(stdout.columns ?? 80) - 4);
  const [feedback, setFeedback] = useState<string | undefined>(undefined);

  useInput((input, key) => {
    if (key.eventType === "release") {
      return;
    }
    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      onClose();
      return;
    }
    const lower = input.toLowerCase();
    if (lower === "c" && !key.ctrl && !key.meta) {
      const code = auth.instructions?.match(CODE_PATTERN)?.[0];
      if (code) {
        copyToClipboard(code);
        setFeedback("Copied verification code.");
        onCopied?.("code");
      } else if (auth.url.length > 0) {
        copyToClipboard(auth.url);
        setFeedback("Copied authorization URL.");
        onCopied?.("URL");
      }
      return;
    }
    if (lower === "o" && !key.ctrl && !key.meta && auth.url.length > 0) {
      const result = onOpenUrl(auth.url);
      setFeedback(result.opened ? "Opened browser." : (result.error ?? "Could not open browser."));
    }
  });

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const warnColor = colorEnabled ? THEME_HEX.warn : undefined;

  return (
    <Panel title={auth.title} color={THEME_HEX.warn} colorEnabled={colorEnabled}>
      {auth.url.length > 0 ? (
        <Text color={accentColor}>{fitTerminalLine(auth.url, width)}</Text>
      ) : null}
      {auth.instructions ? (
        <Text color={mutedColor}>{fitTerminalLine(auth.instructions, width)}</Text>
      ) : null}
      <Text color={warnColor}>
        {fitTerminalLine(feedback ?? auth.status ?? "Waiting for authorization…", width)}
      </Text>
      <Text>
        c <Text color={mutedColor}>copy</Text> · o <Text color={mutedColor}>open browser</Text> · esc{" "}
        <Text color={mutedColor}>cancel</Text>
      </Text>
    </Panel>
  );
}
