/**
 * Searchable grouped selector rendered inside a bottom-anchored Panel.
 */
import { Text, useInput, usePaste, useStdout, type Key } from "ink";
import { Fragment, useMemo, useRef, useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { hintLine } from "../utils/chrome.ts";
import { cleanTerminalText, fitTerminalLine, graphemes } from "../utils/editor.ts";
import { filterItems, type SelectorItem } from "../utils/selection.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";
import { Panel } from "./Panel.tsx";

export interface SelectorAction {
  readonly label: string;
  match(input: string, key: Key): boolean;
  trigger(item: SelectorItem): void;
}

export interface SelectorProps {
  readonly title: string;
  readonly items: readonly SelectorItem[];
  readonly onSelect: (value: string) => void;
  readonly onCancel: () => void;
  readonly actions?: readonly SelectorAction[];
  readonly rankedSearch?: boolean;
  readonly searchHint?: string;
  readonly selectHint?: string;
  readonly colorEnabled?: boolean;
}

export function Selector({
  title,
  items,
  onSelect,
  onCancel,
  actions,
  rankedSearch = false,
  searchHint = "type to filter",
  selectHint = "Enter select",
  colorEnabled = true,
}: SelectorProps): ReactNode {
  const { stdout } = useStdout();
  const currentIndex = items.findIndex((item) => item.current);
  const [view, setView] = useState({
    query: "",
    index: currentIndex >= 0 ? currentIndex : 0,
  });
  const navigation = useRef(view);
  const { query, index } = view;

  const move = (patch: Partial<typeof view>): void => {
    navigation.current = { ...navigation.current, ...patch };
    setView(navigation.current);
  };

  const filtered = useMemo(
    () => filterItems(items, query, rankedSearch),
    [items, query, rankedSearch],
  );
  const active = Math.min(index, Math.max(0, filtered.length - 1));
  const count = Math.max(
    1,
    Math.min(rankedSearch ? 6 : 8, Math.floor(Math.max(10, (stdout.rows ?? 24) - 10) / 2)),
  );
  const start = Math.max(0, Math.min(active - Math.floor(count / 2), filtered.length - count));
  const visible = filtered.slice(start, start + count);
  const width = Math.max(1, terminalColumns(stdout.columns ?? 80) - 2);

  const search = (input: string): void => {
    const cleaned = cleanTerminalText(input.slice(0, 1024)).replace(/\s+/g, " ");
    move({
      query: (navigation.current.query + cleaned).slice(0, 256),
      index: 0,
    });
  };

  usePaste(search);

  useInput((input, key) => {
    if (key.eventType === "release") {
      return;
    }
    const current = navigation.current;
    const matches = filterItems(items, current.query, rankedSearch);
    const cursor = Math.min(current.index, Math.max(0, matches.length - 1));

    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      onCancel();
      return;
    }
    if (actions && !key.upArrow && !key.downArrow && !key.pageUp && !key.pageDown) {
      for (const action of actions) {
        if (!action.match(input, key)) {
          continue;
        }
        const selected = matches[cursor];
        if (selected) {
          action.trigger(selected);
        }
        return;
      }
    }
    if (key.upArrow || (key.ctrl && input.toLowerCase() === "p")) {
      move({ index: Math.max(0, cursor - 1) });
    } else if (key.downArrow || (key.ctrl && input.toLowerCase() === "n")) {
      move({ index: Math.max(0, Math.min(matches.length - 1, cursor + 1)) });
    } else if (key.pageUp) {
      move({ index: Math.max(0, cursor - count) });
    } else if (key.pageDown) {
      move({ index: Math.max(0, Math.min(matches.length - 1, cursor + count)) });
    } else if (key.return) {
      const selected = matches[cursor];
      if (selected) {
        onSelect(selected.value);
      }
    } else if (key.backspace || key.delete) {
      move({ query: graphemes(current.query).slice(0, -1).join(""), index: 0 });
    } else if (key.ctrl && input.toLowerCase() === "u") {
      move({ query: "", index: 0 });
    } else if (!key.ctrl && !key.meta && !key.tab && input.length > 0) {
      search(input);
    }
  });

  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const selectedBg = colorEnabled ? THEME_HEX.userBg : undefined;

  return (
    <Panel title={`${title} · ${filtered.length} options`} colorEnabled={colorEnabled}>
      <Text color={query.length > 0 ? undefined : mutedColor}>
        {fitTerminalLine(`Search: ${query || searchHint}`, width)}
      </Text>
      {visible.length === 0 ? (
        <Text color={mutedColor}>No matches. Backspace to edit; Esc to return.</Text>
      ) : null}
      {visible.map((item, row) => {
        const selected = start + row === active;
        const showGroup =
          item.group !== undefined &&
          (row === 0 || visible[row - 1]?.group !== item.group);
        return (
          <Fragment key={item.value}>
            {showGroup ? (
              <Text bold color={mutedColor}>
                {fitTerminalLine(cleanTerminalText(item.group ?? ""), width)}
              </Text>
            ) : null}
            <Text
              color={selected ? accentColor : undefined}
              backgroundColor={selected ? selectedBg : undefined}
              bold={selected}
            >
              {selected ? "> " : "  "}
              {fitTerminalLine(cleanTerminalText(item.label), Math.max(1, width - 12))}
              {item.current ? " [current]" : ""}
            </Text>
          </Fragment>
        );
      })}
      {filtered[active]?.description ? (
        <Text color={mutedColor}>
          {fitTerminalLine(cleanTerminalText(filtered[active]?.description ?? ""), width)}
        </Text>
      ) : null}
      <Text color={mutedColor}>
        {hintLine(
          [
            selectHint,
            "Esc back",
            rankedSearch ? "Type to search" : "↑/↓",
            ...(actions ?? []).map((action) => action.label),
            ...(filtered.length > 0 ? [`${active + 1}/${filtered.length}`] : []),
          ],
          width,
        )}
      </Text>
    </Panel>
  );
}
