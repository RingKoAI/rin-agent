import { Text, useInput, usePaste, useStdout } from "ink";
import { useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import {
  cleanTerminalText,
  edit,
  editorLines,
  fitTerminalLine,
  graphemes,
  type EditorState,
} from "../utils/editor.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";
import { Panel } from "./Panel.tsx";

export interface RenameInputProps {
  readonly initial: string;
  readonly onSubmit: (value: string) => void;
  readonly onCancel: () => void;
  readonly colorEnabled?: boolean;
}

/** Single-line editor for renaming a session. Enter saves, Esc cancels. */
export function RenameInput({
  initial,
  onSubmit,
  onCancel,
  colorEnabled = true,
}: RenameInputProps): ReactNode {
  const { stdout } = useStdout();
  const columns = terminalColumns(stdout.columns ?? 80);
  const width = Math.max(1, columns - 4);
  const [editor, setEditor] = useState<EditorState>({
    text: initial,
    cursor: graphemes(initial).length,
  });

  usePaste((text) => {
    setEditor((previous) =>
      edit(previous, { type: "insert", text: cleanTerminalText(text).replace(/[\r\n]+/g, " ") }),
    );
  });

  useInput((input, key) => {
    if (key.eventType === "release") return;
    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      onCancel();
      return;
    }
    if (key.return) {
      const value = editor.text.trim();
      if (value.length > 0) onSubmit(value);
      else onCancel();
      return;
    }
    if (key.backspace || key.delete) {
      setEditor(edit(editor, { type: "backspace" }));
      return;
    }
    if (key.leftArrow) {
      setEditor(edit(editor, { type: "left" }));
      return;
    }
    if (key.rightArrow) {
      setEditor(edit(editor, { type: "right" }));
      return;
    }
    if (key.home) {
      setEditor(edit(editor, { type: "home" }));
      return;
    }
    if (key.end) {
      setEditor(edit(editor, { type: "end" }));
      return;
    }
    if (key.ctrl && input === "u") {
      setEditor(edit(editor, { type: "killStart" }));
      return;
    }
    if (key.ctrl && input === "w") {
      setEditor(edit(editor, { type: "killWord" }));
      return;
    }
    if (!key.ctrl && !key.meta && input.length > 0) {
      setEditor(edit(editor, { type: "insert", text: input }));
    }
  });

  const lines = editorLines(editor, width, 1);
  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  return (
    <Panel title="Rename session" colorEnabled={colorEnabled}>
      {lines.map((line, index) => (
        <Text key={index}>
          <Text color={accentColor}>{"> "}</Text>
          {line.before}
          {line.cursor !== undefined ? <Text inverse>{line.cursor}</Text> : null}
          {line.after}
        </Text>
      ))}
      <Text color={mutedColor}>{fitTerminalLine("Enter save · Esc cancel", width)}</Text>
    </Panel>
  );
}
