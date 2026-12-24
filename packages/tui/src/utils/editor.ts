/**
 * Grapheme-aware text editor state, viewport layout, and terminal sanitization.
 */
import { visibleWidth } from "../theme/theme.ts";

export const INPUT_LIMIT = 65_536;
export const HISTORY_LIMIT = 100;

const ESC = 0x1b;
const BEL = 0x07;
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Split text into user-perceived grapheme clusters.
 */
export function graphemes(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

function isDisallowedControlCode(code: number): boolean {
  if (code === 0x0a) {
    return false;
  }
  if (code >= 0x00 && code <= 0x1f) {
    return true;
  }
  return code >= 0x7f && code <= 0x9f;
}

function skipEscapeSequence(text: string, start: number): number {
  const len = text.length;
  const nextIdx = start + 1;
  if (nextIdx >= len) {
    return len;
  }
  const next = text.charCodeAt(nextIdx);
  // OSC sequence: ESC ] ... (terminated by BEL or ST = ESC \)
  if (next === 0x5d) {
    let i = nextIdx + 1;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === BEL) {
        return i + 1;
      }
      if (code === ESC && i + 1 < len && text.charCodeAt(i + 1) === 0x5c) {
        return i + 2;
      }
      i += 1;
    }
    return len;
  }
  // CSI sequence: ESC [ [0-?]* [ -/]* [@-~]
  if (next === 0x5b) {
    let i = nextIdx + 1;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code >= 0x40 && code <= 0x7e) {
        return i + 1;
      }
      i += 1;
    }
    return len;
  }
  return Math.min(len, start + 2);
}

/**
 * Strip OSC/CSI escape sequences and C0/C1 control codes (preserving newlines)
 * using a charCodeAt scanner to avoid control-character regular expressions.
 */
export function cleanTerminalText(text: string): string {
  if (text.length === 0) {
    return "";
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  let out = "";
  let i = 0;
  let chunkStart = 0;
  const len = normalized.length;

  while (i < len) {
    const code = normalized.charCodeAt(i);
    if (code === ESC) {
      if (i > chunkStart) {
        out += normalized.slice(chunkStart, i);
      }
      i = skipEscapeSequence(normalized, i);
      chunkStart = i;
      continue;
    }
    if (isDisallowedControlCode(code)) {
      if (i > chunkStart) {
        out += normalized.slice(chunkStart, i);
      }
      i += 1;
      chunkStart = i;
      continue;
    }
    i += 1;
  }

  if (chunkStart === 0) {
    return normalized;
  }
  if (chunkStart < len) {
    out += normalized.slice(chunkStart);
  }
  return out;
}

/**
 * Fit a single physical terminal row, respecting CJK wide glyphs and graphemes.
 */
export function fitTerminalLine(text: string, columns: number): string {
  const width = Math.max(0, Math.floor(Number.isFinite(columns) ? columns : 0));
  if (width === 0) {
    return "";
  }
  const label = cleanTerminalText(text).replace(/\s+/g, " ").trim();
  if (visibleWidth(label) <= width) {
    return label;
  }
  if (width === 1) {
    return "…";
  }
  let result = "";
  let used = 0;
  for (const char of graphemes(label)) {
    const cells = visibleWidth(char);
    if (used + cells > width - 1) {
      break;
    }
    result += char;
    used += cells;
  }
  return `${result}…`;
}

export interface EditorState {
  readonly text: string;
  readonly cursor: number;
}

export type EditorAction =
  | { readonly type: "insert" | "replace"; readonly text: string }
  | {
      readonly type:
        | "left"
        | "right"
        | "up"
        | "down"
        | "home"
        | "end"
        | "backspace"
        | "delete"
        | "clear"
        | "killStart"
        | "killEnd"
        | "killWord";
    };

/**
 * Apply an immutable editor action. Cursor counts grapheme clusters rather than UTF-16 units.
 */
export function edit(state: EditorState, action: EditorAction): EditorState {
  if (action.type === "replace") {
    return edit({ text: "", cursor: 0 }, { type: "insert", text: action.text });
  }
  if (action.type === "clear") {
    return { text: "", cursor: 0 };
  }

  const chars = graphemes(state.text);
  const cursor = Math.max(0, Math.min(state.cursor, chars.length));

  if (action.type === "left") {
    return { text: state.text, cursor: Math.max(0, cursor - 1) };
  }
  if (action.type === "right") {
    return { text: state.text, cursor: Math.min(chars.length, cursor + 1) };
  }

  const lineStart = cursor === 0 ? 0 : chars.lastIndexOf("\n", cursor - 1) + 1;
  const newline = chars.indexOf("\n", cursor);
  const lineEnd = newline < 0 ? chars.length : newline;

  if (action.type === "up") {
    if (lineStart === 0) {
      return { text: state.text, cursor };
    }
    const previousStart = lineStart <= 1 ? 0 : chars.lastIndexOf("\n", lineStart - 2) + 1;
    const col = cursor - lineStart;
    return { text: state.text, cursor: Math.min(lineStart - 1, previousStart + col) };
  }

  if (action.type === "down") {
    if (lineEnd === chars.length) {
      return { text: state.text, cursor };
    }
    const nextEnd = chars.indexOf("\n", lineEnd + 1);
    const col = cursor - lineStart;
    return {
      text: state.text,
      cursor: Math.min(nextEnd < 0 ? chars.length : nextEnd, lineEnd + 1 + col),
    };
  }

  if (action.type === "home") {
    return { text: state.text, cursor: lineStart };
  }
  if (action.type === "end") {
    return { text: state.text, cursor: lineEnd };
  }

  if (action.type === "insert") {
    const incoming = graphemes(cleanTerminalText(action.text.slice(0, INPUT_LIMIT * 2)));
    let available = INPUT_LIMIT - state.text.length;
    const accepted: string[] = [];
    for (const char of incoming) {
      if (char.length > available) {
        break;
      }
      accepted.push(char);
      available -= char.length;
    }
    chars.splice(cursor, 0, ...accepted);
    return { text: chars.join(""), cursor: cursor + accepted.length };
  }

  let start = cursor;
  let end = cursor;
  if (action.type === "backspace") {
    start = Math.max(0, cursor - 1);
  } else if (action.type === "delete") {
    end = Math.min(chars.length, cursor + 1);
  } else if (action.type === "killStart") {
    start = lineStart;
  } else if (action.type === "killEnd") {
    end = lineEnd;
  } else if (action.type === "killWord") {
    while (start > 0 && /\s/.test(chars[start - 1] ?? "")) {
      start -= 1;
    }
    while (start > 0 && !/\s/.test(chars[start - 1] ?? "")) {
      start -= 1;
    }
  }

  chars.splice(start, end - start);
  return { text: chars.join(""), cursor: start };
}

export interface EditorLine {
  before: string;
  cursor?: string;
  after: string;
}

export interface EditorViewport {
  readonly lines: EditorLine[];
  readonly above: number;
  readonly below: number;
}

/**
 * Compute a bounded visible window of editor rows keeping the cursor visible.
 */
export function editorViewport(
  state: EditorState,
  columns: number,
  maxRows: number,
): EditorViewport {
  const width = Math.max(2, Math.floor(columns));
  const limitRows = Math.max(1, Math.floor(maxRows));
  const rows: EditorLine[] = [{ before: "", after: "" }];
  let row = 0;
  let used = 0;
  let cursorRow = 0;
  const chars = graphemes(state.text);
  const clampedCursor = Math.max(0, Math.min(state.cursor, chars.length));

  for (let index = 0; index <= chars.length; index += 1) {
    const char = chars[index] ?? " ";
    const cells = char === "\n" ? 1 : visibleWidth(char);
    if (used > 0 && used + cells > width) {
      row += 1;
      rows.push({ before: "", after: "" });
      used = 0;
    }
    const currentRow = rows[row]!;
    if (index === clampedCursor) {
      currentRow.cursor = char === "\n" ? " " : char;
      cursorRow = row;
    } else if (index < clampedCursor) {
      currentRow.before += char === "\n" ? "" : char;
    } else if (index < chars.length) {
      currentRow.after += char === "\n" ? "" : char;
    }
    if (char === "\n") {
      row += 1;
      rows.push({ before: "", after: "" });
      used = 0;
    } else {
      used += cells;
    }
  }

  const start = Math.max(0, cursorRow - limitRows + 1);
  const lines = rows.slice(start, start + limitRows);
  return {
    lines,
    above: start,
    below: Math.max(0, rows.length - start - lines.length),
  };
}

/**
 * Return visible editor lines only.
 */
export function editorLines(
  state: EditorState,
  columns: number,
  maxRows: number,
): EditorLine[] {
  return editorViewport(state, columns, maxRows).lines;
}
