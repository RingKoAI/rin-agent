/**
 * Tabbed settings and status pane: Status, Config, Usage, Providers, Auth, Tools.
 * Config settings are edited in place; other pages are read-only.
 */
import wrapAnsi from "wrap-ansi";
import { Box, Text, useInput, usePaste, useStdout } from "ink";
import stringWidth from "string-width";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { hintLine } from "../utils/chrome.ts";
import { cleanTerminalText, fitTerminalLine, graphemes } from "../utils/editor.ts";
import { terminalColumns, terminalLayout } from "../utils/terminal-layout.ts";

export const STATUS_TABS = ["Status", "Config", "Usage", "Providers", "Auth", "Tools"] as const;
export type StatusTab = (typeof STATUS_TABS)[number];

export interface StatusEntry {
  readonly label: string;
  readonly value: string;
}

export type StatusSettingKey =
  | "expandThinking"
  | "expandTools"
  | "thinking"
  | "compaction"
  | "mouseTracking"
  | "mode"
  | "workflow";

export interface StatusSetting {
  readonly key: StatusSettingKey;
  readonly label: string;
  readonly value: boolean | string;
  readonly options?: readonly string[];
  readonly disabledReason?: string;
}

export interface StatusPageData {
  readonly entries: readonly StatusEntry[];
  readonly settings?: readonly StatusSetting[];
}

export interface StatusDialogProps {
  readonly load: (tab: StatusTab) => StatusPageData;
  readonly onChange?: (key: StatusSettingKey, value: boolean | string) => Promise<void>;
  readonly initialTab?: StatusTab;
  readonly command?: string;
  readonly onClose: () => void;
  readonly colorEnabled?: boolean;
}

interface Navigation {
  readonly tab: StatusTab;
  readonly offset: number;
  readonly selected: number;
  readonly searching: boolean;
  readonly query: string;
}

const ENTRY_LIMITS = Object.freeze({ entries: 64, labelCharacters: 64, valueCharacters: 8192, lines: 1024 });
const SEARCH_CHARACTERS = 128;
const SAVE_TIMEOUT_MS = 10_000;

function cleanField(text: string): string {
  return cleanTerminalText(text).replace(/\s+/g, " ").trim();
}

/** Aligned label/value columns on wide terminals, stacked fields on narrow ones. */
export function formatStatusEntries(entries: readonly StatusEntry[], columns: number): string[] {
  const width = Math.max(1, Math.floor(columns));
  const labelWidth = Math.min(26, Math.floor(width / 3));
  const lines: string[] = [];
  for (const entry of entries.slice(0, ENTRY_LIMITS.entries)) {
    const rawLabel = cleanField(entry.label.slice(0, ENTRY_LIMITS.labelCharacters)) + ":";
    const prefix =
      width >= 72
        ? fitTerminalLine(rawLabel, labelWidth - 1).padEnd(labelWidth)
        : "  ".slice(0, Math.max(0, width - 1));
    const valueWidth = Math.max(1, width - stringWidth(prefix));
    if (width < 72) {
      lines.push(...wrapAnsi(rawLabel, width, { hard: true, wordWrap: false, trim: false }).split("\n"));
    }
    const value = cleanField(entry.value.slice(0, ENTRY_LIMITS.valueCharacters)) || "—";
    const chunks = wrapAnsi(value, valueWidth, { hard: true, wordWrap: true, trim: false }).split("\n");
    for (const [index, chunk] of chunks.entries()) {
      if (lines.length >= ENTRY_LIMITS.lines) {
        return [...lines.slice(0, ENTRY_LIMITS.lines - 1), fitTerminalLine("[Status output truncated]", width)];
      }
      lines.push((index === 0 ? prefix : " ".repeat(stringWidth(prefix))) + fitTerminalLine(chunk, valueWidth));
    }
  }
  return lines;
}

function formatSettingValue(value: boolean | string): string {
  return typeof value === "boolean" ? (value ? "On" : "Off") : value;
}

function matchesQuery(setting: StatusSetting, query: string): boolean {
  return `${setting.label} ${setting.key}`.toLowerCase().includes(query.toLowerCase());
}

export function StatusDialog({
  load,
  onChange,
  initialTab = "Status",
  command = "status",
  onClose,
  colorEnabled = true,
}: StatusDialogProps): ReactNode {
  const { stdout } = useStdout();
  const columns = terminalColumns(stdout.columns ?? 80);
  const layout = terminalLayout(stdout.rows ?? 24, true);
  const height = layout.height;
  const width = Math.max(1, columns - 2);
  const spacious = height >= 16;
  const overhead = 5 + (spacious ? 2 : 0);
  const count = Math.max(1, height - overhead);

  const [view, setView] = useState<Navigation>({
    tab: initialTab,
    offset: 0,
    selected: 0,
    searching: false,
    query: "",
  });
  const navigation = useRef(view);
  const { tab, offset, selected, searching, query } = view;
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const writeRef = useRef<AbortController | null>(null);

  // One stdin packet may contain several key events before React publishes a
  // frame; the ref keeps navigation coherent across those bursts.
  function move(patch: Partial<Navigation>): void {
    const next = { ...navigation.current, ...patch };
    navigation.current = next;
    setView(next);
  }

  function currentSettings(): StatusSetting[] {
    return (data.settings ?? []).filter((setting) => matchesQuery(setting, navigation.current.query));
  }

  const data = useMemo(() => {
    void revision;
    return load(tab);
  }, [load, tab, revision]);

  const lines = useMemo<string[]>(() => {
    if (tab !== "Config") {
      const entries = data.entries.length > 0 ? data.entries : [{ label: tab, value: "(none)" }];
      return formatStatusEntries(entries, width);
    }
    const formatted = formatStatusEntries(data.entries, width);
    const prefix = [
      ...(searching || query.length > 0
        ? [fitTerminalLine(`Search: ${query || "type to filter"}`, width)]
        : []),
      ...(notice.length > 0 ? formatStatusEntries([{ label: "Result", value: notice }], width) : []),
    ];
    const allRows = (data.settings ?? []).filter((setting) => matchesQuery(setting, query));
    const current = Math.max(0, Math.min(selected, Math.max(0, allRows.length - 1)));
    const reason = allRows[current]?.disabledReason;
    const reasonLines = reason !== undefined ? formatStatusEntries([{ label: "Locked", value: reason }], width) : [];
    const visible = Math.max(1, count - Math.min(prefix.length + reasonLines.length, count - 1));
    const start = Math.max(0, current - visible + 1);
    const settingLines =
      allRows.length > 0
        ? allRows.slice(start, start + visible).map((setting, index) => {
            const active = start + index === current;
            const label = `${setting.label}: ${formatSettingValue(setting.value)}${setting.disabledReason !== undefined ? " (locked)" : ""}`;
            return `${active ? "> " : "  "}${fitTerminalLine(label, Math.max(0, width - 2))}`;
          })
        : [
            fitTerminalLine(
              data.settings === undefined ? "This host does not expose editable settings." : "No matching settings.",
              width,
            ),
          ];
    return [...prefix, ...settingLines, ...reasonLines, ...formatted];
  }, [tab, data, width, searching, query, notice, selected, count]);

  const end = Math.max(0, lines.length - count);
  const activeOffset = Math.min(offset, end);
  const visibleLines = lines.slice(activeOffset, activeOffset + count);

  function refresh(): void {
    setRevision((value) => value + 1);
  }

  function changeSetting(setting: StatusSetting): void {
    if (writeRef.current !== null || onChange === undefined) return;
    if (setting.disabledReason !== undefined) {
      setNotice(setting.disabledReason);
      return;
    }
    const value =
      typeof setting.value === "boolean"
        ? !setting.value
        : setting.options?.[(setting.options.indexOf(setting.value) + 1) % setting.options.length];
    if (value === undefined) return;
    const controller = new AbortController();
    writeRef.current = controller;
    setSaving(true);
    setNotice("Saving…");
    const timer = setTimeout(() => {
      controller.abort();
      if (writeRef.current === controller) {
        writeRef.current = null;
        setSaving(false);
        setNotice("Save not confirmed; R refresh to verify.");
      }
    }, SAVE_TIMEOUT_MS);
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return onChange(setting.key, value);
      })
      .then(() => {
        if (!controller.signal.aborted) {
          setNotice("Saved. Changes apply to subsequent runs.");
          refresh();
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : "Failed to save setting.";
          setNotice(message);
        }
      })
      .finally(() => {
        clearTimeout(timer);
        if (writeRef.current === controller) {
          writeRef.current = null;
          setSaving(false);
        }
      });
  }

  function close(): void {
    writeRef.current?.abort();
    onClose();
  }

  function appendSearch(text: string): void {
    const cleaned = cleanTerminalText(text).replace(/\s+/g, " ");
    move({
      query: (navigation.current.query + cleaned).slice(0, SEARCH_CHARACTERS),
      selected: 0,
      offset: 0,
    });
  }

  usePaste((text) => {
    if (navigation.current.tab !== "Config" || !navigation.current.searching || writeRef.current !== null) return;
    appendSearch(text);
  });

  useInput((input, key) => {
    if (key.eventType === "release") return;
    const current = navigation.current;
    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      if (current.tab === "Config" && (current.searching || current.query.length > 0)) {
        move({ searching: false, query: "", selected: 0, offset: 0 });
        return;
      }
      close();
      return;
    }
    if (writeRef.current !== null) return;
    if (current.searching) {
      if (key.return || key.downArrow) {
        move({ searching: false });
        return;
      }
      if (key.backspace || key.delete) {
        move({ query: graphemes(current.query).slice(0, -1).join(""), selected: 0 });
        return;
      }
      if (!key.ctrl && !key.meta && !key.tab && input.length > 0) {
        appendSearch(input);
        return;
      }
    }
    if (key.tab || key.leftArrow || key.rightArrow) {
      const direction = key.leftArrow || (key.tab && key.shift) ? -1 : 1;
      const next =
        STATUS_TABS[(STATUS_TABS.indexOf(current.tab) + direction + STATUS_TABS.length) % STATUS_TABS.length]!;
      move({ tab: next, offset: 0, selected: 0, searching: false, query: "" });
      setNotice("");
      return;
    }
    if (input.toLowerCase() === "r" && !key.ctrl && !key.meta) {
      move({ offset: 0 });
      refresh();
      return;
    }
    if (current.tab === "Config") {
      if (input === "/") {
        move({ searching: true, offset: 0 });
        return;
      }
      if (key.pageUp) move({ offset: Math.max(0, current.offset - count) });
      else if (key.pageDown) move({ offset: Math.min(end, current.offset + count) });
      else if (key.upArrow) move({ selected: Math.max(0, current.selected - 1) });
      else if (key.downArrow) {
        const rows = currentSettings();
        move({ selected: Math.min(Math.max(0, rows.length - 1), current.selected + 1) });
      } else if (key.home) move({ selected: 0 });
      else if (key.end) move({ selected: Math.max(0, currentSettings().length - 1) });
      else if (key.return || input === " ") {
        const rows = currentSettings();
        const index = Math.max(0, Math.min(current.selected, Math.max(0, rows.length - 1)));
        const setting = rows[index];
        if (setting !== undefined) changeSetting(setting);
      }
      return;
    }
    if (key.upArrow) move({ offset: Math.max(0, current.offset - 1) });
    else if (key.downArrow) move({ offset: Math.min(end, current.offset + 1) });
    else if (key.pageUp) move({ offset: Math.max(0, current.offset - count) });
    else if (key.pageDown) move({ offset: Math.min(end, current.offset + count) });
    else if (key.home) move({ offset: 0 });
    else if (key.end) move({ offset: end });
  });

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const borderColor = colorEnabled ? THEME_HEX.border : undefined;
  const selectedBg = colorEnabled ? THEME_HEX.userBg : undefined;
  const hints =
    tab === "Config"
      ? [
          "Enter change",
          "↑/↓ select",
          "/ search",
          "R refresh",
          ...(end > 0 ? ["PgUp/PgDn"] : []),
          "Tab pages",
          "Esc back",
        ]
      : [
          ...(end > 0
            ? [
                "↑/↓ scroll",
                "PgUp/PgDn",
                `${activeOffset + 1}-${Math.min(lines.length, activeOffset + count)}/${lines.length}`,
              ]
            : []),
          "Tab pages",
          "R refresh",
          "Esc back",
        ];

  return (
    <Box flexDirection="column" height={height} flexShrink={0}>
      <Text>{fitTerminalLine(`❯ /${command}`, columns)}</Text>
      {spacious ? <Text> </Text> : null}
      <Text color={borderColor}>{"─".repeat(Math.max(1, columns))}</Text>
      <Box flexDirection="column" paddingX={columns > 2 ? 1 : 0}>
        <Text wrap="truncate-end">
          <Text bold>Settings  </Text>
          {STATUS_TABS.map((name) => (
            <Text
              key={name}
              bold={tab === name}
              color={tab === name ? accentColor : mutedColor}
              backgroundColor={tab === name ? selectedBg : undefined}
            >
              {` ${name} `}
            </Text>
          ))}
        </Text>
        {spacious ? <Text> </Text> : null}
        <Box flexDirection="column" height={count} overflowY="hidden">
          {visibleLines.map((line, index) => (
            <Text
              key={index}
              bold={tab === "Config" && line.startsWith("> ")}
              color={tab === "Config" && line.startsWith("> ") ? accentColor : undefined}
            >
              {line || " "}
            </Text>
          ))}
        </Box>
        <Text color={mutedColor}>
          {saving ? fitTerminalLine("Saving setting… Esc back.", width) : hintLine(hints, width)}
        </Text>
      </Box>
    </Box>
  );
}
