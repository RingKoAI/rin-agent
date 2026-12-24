/**
 * Multi-question interactive prompt dialog rendered inside a Panel.
 */
import { Text, useInput, usePaste, useStdout } from "ink";
import { useState, type ReactNode } from "react";
import { THEME_HEX, wrapLine } from "../theme/theme.ts";
import { hintLine } from "../utils/chrome.ts";
import { cleanTerminalText, fitTerminalLine, graphemes } from "../utils/editor.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";
import { Panel } from "./Panel.tsx";

export const MAX_ASK_ANSWER_CHARS = 2048;

export interface AskOption {
  readonly label: string;
  readonly description?: string;
}

export interface AskQuestion {
  readonly id: string;
  readonly header?: string;
  readonly question: string;
  readonly detail?: string;
  readonly options?: readonly AskOption[];
  readonly multiSelect?: boolean;
}

export interface AskInput {
  readonly questions: readonly AskQuestion[];
}

export interface AskAnswer {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface AskOutput {
  readonly answers: readonly AskAnswer[];
}

export interface AskDialogProps {
  readonly input: AskInput;
  readonly onAnswer: (output: AskOutput) => void;
  readonly onCancel: () => void;
  readonly colorEnabled?: boolean;
}

interface Draft {
  readonly selected: readonly string[];
  readonly custom: string;
}

function emptyDraft(): Draft {
  return { selected: [], custom: "" };
}

export function AskDialog({
  input,
  onAnswer,
  onCancel,
  colorEnabled = true,
}: AskDialogProps): ReactNode {
  const { stdout } = useStdout();
  const width = Math.max(1, terminalColumns(stdout.columns ?? 80) - 4);
  const optionCount = Math.max(1, Math.min(6, (stdout.rows ?? 24) - 12));

  const [index, setIndex] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [editing, setEditing] = useState(!input.questions[0]?.options?.length);
  const [drafts, setDrafts] = useState<Draft[]>(() => input.questions.map(emptyDraft));
  const [feedback, setFeedback] = useState("");
  const [done, setDone] = useState(false);
  const [detailOffset, setDetailOffset] = useState(0);

  const reviewing = index >= input.questions.length;
  const question = input.questions[index];
  const options = question?.options ?? [];
  const draft = drafts[index] ?? emptyDraft();
  const optionStart = Math.max(0, Math.min(cursor - Math.floor(optionCount / 2), options.length - optionCount));
  const focused = options[cursor];

  const detailSource = reviewing
    ? input.questions
        .map((item, position) => {
          const itemDraft = drafts[position] ?? emptyDraft();
          const joined = itemDraft.selected.join(", ");
          const customSuffix = itemDraft.custom ? ` · ${itemDraft.custom}` : "";
          return `${position + 1}. ${item.header || item.question}: ${joined}${customSuffix}`;
        })
        .join("\n")
    : [
        question?.question,
        question?.detail,
        focused ? `${focused.label}${focused.description ? ` — ${focused.description}` : ""}` : undefined,
      ]
        .filter((part): part is string => Boolean(part))
        .join("\n");

  const detailLines = wrapLine(cleanTerminalText(detailSource), width);
  const visibleCount = reviewing ? Math.max(1, Math.min(8, (stdout.rows ?? 24) - 8)) : 2;
  const detailStart = Math.min(detailOffset, Math.max(0, detailLines.length - visibleCount));

  const updateDraft = (change: (prev: Draft) => Draft): void => {
    setDrafts((prev) => prev.map((item, pos) => (pos === index ? change(item) : item)));
    setFeedback("");
  };

  const appendCustom = (text: string): void => {
    updateDraft((prev) => ({
      ...prev,
      custom: (prev.custom + cleanTerminalText(text)).slice(0, MAX_ASK_ANSWER_CHARS),
    }));
  };

  const visit = (next: number): void => {
    setIndex(next);
    setDetailOffset(0);
    setFeedback("");
    const target = input.questions[next];
    if (target) {
      const saved = drafts[next] ?? emptyDraft();
      const matched = target.options?.findIndex((option) => option.label === saved.selected[0]) ?? -1;
      setCursor(Math.max(0, matched));
      setEditing(!target.options?.length);
    } else {
      setEditing(false);
    }
  };

  const advance = (): void => {
    if (draft.selected.length === 0 && draft.custom.trim().length === 0) {
      setFeedback("Choose an option or enter a custom answer before continuing.");
      return;
    }
    visit(index + 1);
  };

  usePaste((text) => {
    if (!reviewing && !done) {
      setEditing(true);
      appendCustom(text);
    }
  });

  useInput((text, key) => {
    if (key.eventType === "release" || done) {
      return;
    }
    if (key.pageUp) {
      setDetailOffset(Math.max(0, detailStart - visibleCount));
      return;
    }
    if (key.pageDown) {
      setDetailOffset(Math.min(Math.max(0, detailLines.length - visibleCount), detailStart + visibleCount));
      return;
    }
    if (key.escape || (key.ctrl && text.toLowerCase() === "c")) {
      setDone(true);
      onCancel();
      return;
    }
    if (reviewing) {
      if (key.leftArrow || key.backspace) {
        visit(Math.max(0, index - 1));
      } else if (key.return) {
        setDone(true);
        const answers: AskAnswer[] = input.questions.map((item, position) => {
          const itemDraft = drafts[position] ?? emptyDraft();
          const trimmedCustom = itemDraft.custom.trim();
          return {
            id: item.id,
            selected: itemDraft.selected,
            ...(trimmedCustom.length > 0 ? { custom: trimmedCustom } : {}),
          };
        });
        onAnswer({ answers });
      }
      return;
    }
    if (key.tab) {
      setEditing((prev) => !prev);
      setFeedback("");
      return;
    }
    if (editing) {
      if (key.return) {
        advance();
      } else if (key.backspace || key.delete) {
        updateDraft((prev) => ({
          ...prev,
          custom: graphemes(prev.custom).slice(0, -1).join(""),
        }));
      } else if (!key.ctrl && !key.meta && text.length > 0) {
        appendCustom(text);
      }
      return;
    }
    if (key.leftArrow && index > 0) {
      visit(index - 1);
      return;
    }
    if (key.upArrow) {
      setCursor((prev) => Math.max(0, prev - 1));
      return;
    }
    if (key.downArrow) {
      setCursor((prev) => Math.min(options.length, prev + 1));
      return;
    }
    if (cursor === options.length) {
      if (key.return || text === " ") {
        setEditing(true);
        setFeedback("");
      }
      return;
    }
    const chosen = options[cursor];
    if (
      chosen !== undefined &&
      (text === " " || (key.return && !question?.multiSelect && draft.selected[0] !== chosen.label))
    ) {
      updateDraft((prev) => ({
        ...prev,
        selected: question?.multiSelect
          ? prev.selected.includes(chosen.label)
            ? prev.selected.filter((value) => value !== chosen.label)
            : [...prev.selected, chosen.label]
          : [chosen.label],
      }));
      return;
    }
    if (key.return) {
      advance();
    }
  });

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;

  if (reviewing) {
    return (
      <Panel title="Review answers" colorEnabled={colorEnabled}>
        {detailLines.slice(detailStart, detailStart + visibleCount).map((line, row) => (
          <Text key={row}>{line}</Text>
        ))}
        <Text color={mutedColor}>
          {hintLine(["Enter submit", "Esc cancel", "Left edit", "PgUp/PgDn details"], width)}
        </Text>
      </Panel>
    );
  }

  return (
    <Panel
      title={`Question ${index + 1}/${input.questions.length}${question?.header ? ` · ${question.header}` : ""}`}
      colorEnabled={colorEnabled}
    >
      {detailLines.slice(detailStart, detailStart + visibleCount).map((line, row) => (
        <Text key={row}>{line}</Text>
      ))}
      {options.slice(optionStart, optionStart + optionCount).map((option, row) => {
        const optionIndex = optionStart + row;
        const isSelected = draft.selected.includes(option.label);
        const isFocused = !editing && optionIndex === cursor;
        return (
          <Text key={option.label} color={isFocused ? accentColor : undefined}>
            {fitTerminalLine(
              `${isFocused ? ">" : " "} ${isSelected ? "[x]" : "[ ]"} ${option.label}${option.description ? ` — ${option.description}` : ""}`,
              width,
            )}
          </Text>
        );
      })}
      <Text color={editing || cursor === options.length ? accentColor : mutedColor}>
        {fitTerminalLine(
          `${!editing && cursor === options.length ? ">" : " "} Custom: ${draft.custom || (editing ? "Type your answer" : "Enter/Tab to type")}`,
          width,
        )}
      </Text>
      {feedback.length > 0 ? (
        <Text color={accentColor}>{fitTerminalLine(feedback, width)}</Text>
      ) : null}
      <Text color={mutedColor}>
        {hintLine(
          [
            ...(question?.multiSelect ? ["Space toggle"] : []),
            "Enter next",
            "Esc cancel",
            "↑/↓ select",
            "Tab custom",
            "PgUp/PgDn details",
          ],
          width,
        )}
      </Text>
    </Panel>
  );
}
