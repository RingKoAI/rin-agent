import {
  Box,
  Text,
  useApp,
  useBoxMetrics,
  useCursor,
  useInput,
  usePaste,
  useStdout,
  type DOMElement,
} from "ink";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import stringWidth from "string-width";
import { terminalColumns } from "../utils/terminal-layout.ts";
import {
  cleanTerminalText,
  edit,
  editorViewport,
  fitTerminalLine,
  graphemes,
  HISTORY_LIMIT,
  type EditorState,
} from "../utils/editor.ts";
import { hintLine } from "../utils/chrome.ts";
import { matchShortcut, type Shortcut } from "../utils/keybindings.ts";
import { INK_THEME } from "../theme/theme.ts";
import { truncate } from "../state.ts";

export interface PromptCommand {
  readonly name: string;
  readonly description: string;
  readonly aliases?: readonly string[];
  readonly group?: string;
}

export interface PromptInputProps {
  readonly running: boolean;
  readonly editor: EditorState;
  readonly onEdit: (state: EditorState) => void;
  readonly history: readonly string[];
  readonly commands: readonly PromptCommand[];
  readonly onSubmit: (value: string) => void;
  readonly onShortcut: (action: Shortcut) => void;
  readonly onInterrupt: () => void;
  readonly maxEditorLines?: number;
  /** Session title shown inside the top border rule. */
  readonly title?: string;
  /** Cumulative session token count shown above the input box. */
  readonly tokens?: number;
}

const MAX_SUGGESTIONS = 6;
const MAX_EDITOR_LINES = 5;
/** Two Ctrl+C presses within this window exit; the first press only arms exit. */
const EXIT_CTRL_C_WINDOW_MS = 800;
const DEFAULT_ROWS = 24;

function filterCommands(value: string, commands: readonly PromptCommand[]): PromptCommand[] {
  if (!value.startsWith("/") || /\s/.test(value)) return [];
  const query = value.slice(1).toLowerCase();
  if (query.length === 0) return [...commands];
  const prefix: PromptCommand[] = [];
  const rest: PromptCommand[] = [];
  for (const command of commands) {
    const names = [command.name, ...(command.aliases ?? [])].map((name) => name.toLowerCase());
    if (names.some((name) => name.startsWith(query))) prefix.push(command);
    else if (
      names.some((name) => name.includes(query)) ||
      command.description.toLowerCase().includes(query)
    ) {
      rest.push(command);
    }
  }
  return [...prefix, ...rest];
}

/** Sum Yoga layout offsets up to the Ink root (useBoxMetrics is parent-relative). */
function absoluteOffset(node: DOMElement | null): { readonly left: number; readonly top: number } {
  let left = 0;
  let top = 0;
  let current: DOMElement | undefined = node ?? undefined;
  while (current !== undefined) {
    const layout = current.yogaNode?.getComputedLayout();
    if (layout !== undefined) {
      left += layout.left ?? 0;
      top += layout.top ?? 0;
    }
    current = current.parentNode;
  }
  return { left, top };
}

function commandGroupOf(command: PromptCommand): string {
  if (command.group !== undefined && command.group.length > 0) return command.group;
  return "Commands";
}

/**
 * Input composer with thin horizontal rules, grapheme-aware cursor placement,
 * slash-command autocomplete, Shell mode and bottom shortcut hints.
 */
export function PromptInput({
  running,
  editor,
  onEdit,
  history,
  commands,
  onSubmit,
  onShortcut,
  onInterrupt,
  maxEditorLines = MAX_EDITOR_LINES,
  title,
  tokens,
}: PromptInputProps): ReactNode {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [selected, setSelected] = useState(0);
  const [exitArmed, setExitArmed] = useState(false);
  const [dismissed, setDismissed] = useState<string | undefined>(undefined);
  const lastInterrupt = useRef(0);
  // Refs keep fast key bursts coherent even when several input events arrive
  // before React publishes the controlled editor prop from the parent.
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const selectedRef = useRef(0);
  const dismissedRef = useRef<string | undefined>(undefined);
  const historyIndexRef = useRef<number | null>(null);
  const draftRef = useRef("");

  const value = editor.text;
  const rows = stdout.rows ?? DEFAULT_ROWS;
  const maxSuggestions = Math.max(1, Math.min(MAX_SUGGESTIONS, Math.floor((rows - 14) / 2)));
  const columns = terminalColumns(stdout.columns ?? 80);
  const width = Math.max(1, columns - 2);
  const suggestions =
    value !== dismissed && value.startsWith("/") && !/\s/.test(value)
      ? filterCommands(value, commands).slice(0, maxSuggestions)
      : [];
  const active = Math.min(selected, Math.max(0, suggestions.length - 1));
  const recent = history.slice(-HISTORY_LIMIT);

  function select(next: number): void {
    selectedRef.current = next;
    setSelected(next);
  }

  function dismiss(next: string | undefined): void {
    dismissedRef.current = next;
    setDismissed(next);
  }

  function setHistory(index: number | null): void {
    historyIndexRef.current = index;
  }

  function change(action: Parameters<typeof edit>[1], base?: EditorState): void {
    const next = edit(base ?? editorRef.current, action);
    editorRef.current = next;
    onEdit(next);
    dismiss(undefined);
    select(0);
  }

  usePaste((text) => {
    change({ type: "insert", text });
  });

  // The armed hint clears itself once the double-press window lapses.
  useEffect(() => {
    if (!exitArmed) return;
    const timer = setTimeout(() => setExitArmed(false), EXIT_CTRL_C_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [exitArmed]);

  useInput((input, key) => {
    if (key.eventType === "release") return;
    const currentEditor = editorRef.current;
    const currentValue = currentEditor.text;
    const currentSuggestions =
      currentValue !== dismissedRef.current &&
      currentValue.startsWith("/") &&
      !/\s/.test(currentValue)
        ? filterCommands(currentValue, commands).slice(0, maxSuggestions)
        : [];
    const currentActive = Math.min(
      selectedRef.current,
      Math.max(0, currentSuggestions.length - 1),
    );

    if (key.ctrl && input === "c") {
      if (running) {
        lastInterrupt.current = 0;
        setExitArmed(false);
        onInterrupt();
        return;
      }
      const now = Date.now();
      // Second Ctrl+C within the window exits; the first clears/arms.
      if (currentValue.length === 0 && now - lastInterrupt.current < EXIT_CTRL_C_WINDOW_MS) {
        exit();
        return;
      }
      if (currentValue.length > 0) {
        change({ type: "clear" }, currentEditor);
        setHistory(null);
      }
      lastInterrupt.current = now;
      setExitArmed(true);
      return;
    }
    if (exitArmed) {
      lastInterrupt.current = 0;
      setExitArmed(false);
    }
    if (key.ctrl && input === "d") {
      if (!running && currentValue.length === 0) exit();
      else if (!running) change({ type: "delete" }, currentEditor);
      return;
    }
    if (key.escape) {
      if (currentSuggestions.length > 0) dismiss(currentValue);
      else if (running) onInterrupt();
      return;
    }
    const action = matchShortcut(input, key);
    if (action !== undefined) {
      onShortcut(action);
      return;
    }
    if (key.return) {
      if (key.shift || key.meta) {
        change({ type: "insert", text: "\n" }, currentEditor);
        return;
      }
      if (running) return;
      let text = currentValue.trim();
      if (text.length === 0) return;
      const accepted = currentSuggestions[currentActive];
      if (accepted !== undefined) text = `/${accepted.name}`;
      change({ type: "clear" }, currentEditor);
      setHistory(null);
      onSubmit(text);
      return;
    }
    if (key.tab) {
      const chosen = currentSuggestions[currentActive];
      if (chosen !== undefined) change({ type: "replace", text: `/${chosen.name} ` }, currentEditor);
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (currentSuggestions.length > 0) {
        select(Math.max(0, Math.min(currentSuggestions.length - 1, currentActive + (key.upArrow ? -1 : 1))));
        return;
      }
      const chars = graphemes(currentValue);
      if (
        (key.upArrow && chars.slice(0, currentEditor.cursor).includes("\n")) ||
        (key.downArrow && chars.slice(currentEditor.cursor).includes("\n"))
      ) {
        change({ type: key.upArrow ? "up" : "down" }, currentEditor);
        return;
      }
      if (recent.length === 0) return;
      if (historyIndexRef.current === null && key.downArrow) return;
      if (historyIndexRef.current === null) {
        draftRef.current = currentValue;
      }
      const index = Math.max(
        0,
        Math.min(recent.length, (historyIndexRef.current ?? recent.length) + (key.upArrow ? -1 : 1)),
      );
      setHistory(index === recent.length ? null : index);
      change({ type: "replace", text: recent[index] ?? draftRef.current }, currentEditor);
      return;
    }
    if (key.ctrl) {
      const type = (
        { a: "home", e: "end", u: "killStart", k: "killEnd", w: "killWord", b: "left", f: "right" } as const
      )[input as "a" | "e" | "u" | "k" | "w" | "b" | "f"];
      if (type !== undefined) change({ type }, currentEditor);
      return;
    }
    if (key.leftArrow) change({ type: "left" }, currentEditor);
    else if (key.rightArrow) change({ type: "right" }, currentEditor);
    else if (key.home) change({ type: "home" }, currentEditor);
    else if (key.end) change({ type: "end" }, currentEditor);
    else if (key.backspace) change({ type: "backspace" }, currentEditor);
    else if (key.delete) change({ type: "delete" }, currentEditor);
    else if (!key.meta && input.length > 0) change({ type: "insert", text: input }, currentEditor);
  });

  const viewport = editorViewport(editor, Math.max(1, columns - 4), Math.max(1, maxEditorLines));
  const shell = value.startsWith("!");
  // Declare the physical insertion point in terminal cells so full-frame redraws restore the IME anchor.
  const promptBox = useRef<DOMElement | null>(null);
  const box = useBoxMetrics(promptBox);
  const { setCursorPosition } = useCursor();
  const row = viewport.lines.findIndex((line) => line.cursor !== undefined);
  const cursorX = 1 + stringWidth("❯ ") + (row < 0 ? 0 : stringWidth(viewport.lines[row]!.before));
  const offset = absoluteOffset(promptBox.current);
  setCursorPosition(
    box.hasMeasured && row >= 0 && cursorX < box.width && row + 1 < box.height
      ? { x: offset.left + cursorX, y: offset.top + 1 + row }
      : undefined,
  );
  const overflow = [
    viewport.above > 0 ? `↑ ${viewport.above} more` : "",
    viewport.below > 0 ? `↓ ${viewport.below} more` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const border = shell ? INK_THEME.shell : INK_THEME.border;
  const rawTitle = title !== undefined ? cleanTerminalText(title).replace(/s+/g, " ").trim() : "";
  const borderLabel = [shell ? "Shell" : "", overflow, rawTitle].filter(Boolean).join(" · ");
  const fittedTitle = borderLabel.length > 0 ? fitTerminalLine(borderLabel, Math.max(1, columns - 10)) : "";
  const titleWidth = stringWidth(fittedTitle);
  const leadingRule = fittedTitle.length > 0
    ? "─".repeat(Math.max(0, columns - titleWidth - 3))
    : "─".repeat(columns);
  const tokenLabel = tokens !== undefined && Number.isFinite(tokens) && tokens > 0 ? `${Math.floor(tokens)} tokens` : undefined;
  const hints =
    suggestions.length > 0
      ? ["↑/↓ select", "Tab complete", "Enter run", "Esc close"]
      : running
        ? ["Esc interrupt", "Draft kept until idle", "Alt+Enter newline"]
        : shell
          ? ["Enter run shell", "Alt+Enter newline", "Ctrl+C clear"]
          : [
              "Enter send",
              "Alt+Enter newline",
              "/ commands",
              "Ctrl+L models",
              "Ctrl+C twice exits",
            ];

  return (
    <Box ref={promptBox} flexDirection="column" flexShrink={0}>
      {tokenLabel !== undefined ? (
        <Box width={columns} justifyContent="flex-end">
          <Text color={INK_THEME.dim}>{fitTerminalLine(tokenLabel, columns)}</Text>
        </Box>
      ) : null}
      <Text color={border}>
        {leadingRule}
        {fittedTitle.length > 0 ? (
          <>
            <Text color={INK_THEME.dim}>{" "}</Text>
            <Text color={INK_THEME.brand}>{fittedTitle}</Text>
            <Text color={INK_THEME.dim}>{" ─"}</Text>
          </>
        ) : null}
      </Text>
      <Box paddingX={1}>
        <Text color={shell ? INK_THEME.shell : INK_THEME.brand}>{"❯ "}</Text>
        <Box flexGrow={1} flexDirection="column">
          {value.length === 0 ? (
            <Text>
              <Text inverse> </Text>
            </Text>
          ) : (
            viewport.lines.map((line, index) => (
              <Text key={index}>
                {line.before}
                {line.cursor !== undefined ? <Text inverse>{line.cursor}</Text> : null}
                {line.after}
              </Text>
            ))
          )}
        </Box>
      </Box>
      <Text color={border}>{"─".repeat(columns)}</Text>
      {suggestions.length > 0 ? (
        <Box flexDirection="column" paddingX={1}>
          {suggestions.map((command, index) => (
            <Fragment key={command.name}>
              {index === 0 ||
              commandGroupOf(suggestions[index - 1]!) !== commandGroupOf(command) ? (
                <Text color={INK_THEME.dim} bold>
                  {commandGroupOf(command)}
                </Text>
              ) : null}
              <Box>
                <Text color={index === active ? INK_THEME.brand : undefined} bold={index === active}>
                  /{command.name}
                </Text>
                <Text color={INK_THEME.dim}>
                  {"  "}
                  {truncate(command.description, Math.max(1, width - command.name.length - 3))}
                </Text>
              </Box>
            </Fragment>
          ))}
        </Box>
      ) : null}
      {exitArmed ? (
        <Text color={INK_THEME.permission}>{truncate("Press Ctrl+C again to exit", width)}</Text>
      ) : (
        <Text color={INK_THEME.dim}>{hintLine(hints, columns)}</Text>
      )}
    </Box>
  );
}
