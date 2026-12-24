import type { PermissionMode } from "@ringko-ai/configs";

/**
 * Color palette and ANSI/CJK layout utilities for the Rin Agent terminal UI.
 */

export const THEME_COLORS = {
  accent: [217, 119, 87],
  secondary: [229, 169, 138],
  muted: [156, 163, 175],
  border: [75, 85, 99],
  success: [74, 222, 128],
  warn: [251, 191, 36],
  error: [248, 113, 113],
  code: [229, 169, 138],
  userBg: [38, 38, 44],
  diffAdded: [74, 222, 128],
  diffRemoved: [248, 113, 113],
  modeReadOnly: [45, 212, 191],
  modeAgent: [217, 119, 87],
  modeOrchestrator: [192, 132, 252],
  modeAutopilot: [251, 191, 36],
  roleExplorer: [56, 189, 248],
  roleCoder: [217, 119, 87],
  roleReviewer: [167, 139, 250],
} as const;

/**
 * Semantic color tokens consumed by Ink `<Text>` props in the full-screen transcript.
 */
export const INK_THEME = {
  brand: "#D97757",
  userBackground: "#26262C",
  userText: "#EEEEEE",
  tool: "#E5A98A",
  selected: "#26262C",
  shell: "magenta",
  error: "#F87171",
  success: "#4ADE80",
  dim: "#9CA3AF",
  secondaryText: "#9CA3AF",
  border: "#4B5563",
  permission: "#FBBF24",
  assistant: undefined,
} as const;

export const THEME_HEX = {
  accent: "#D97757",
  secondary: "#E5A98A",
  muted: "#9CA3AF",
  border: "#4B5563",
  success: "#4ADE80",
  warn: "#FBBF24",
  error: "#F87171",
  userBg: "#26262C",
  modeReadOnly: "#2DD4BF",
  modeAgent: "#D97757",
  modeOrchestrator: "#C084FC",
  modeAutopilot: "#FBBF24",
  roleExplorer: "#38BDF8",
  roleCoder: "#D97757",
  roleReviewer: "#A78BFA",
} as const;

const SUBAGENT_ROLE_PALETTE: readonly RgbTuple[] = [
  [34, 211, 238], // cyan
  [217, 119, 87], // coral
  [167, 139, 250], // violet
  [74, 222, 128], // green
  [251, 191, 36], // amber
  [96, 165, 250], // blue
  [244, 114, 182], // pink
  [248, 113, 113], // red
];

const SUBAGENT_ROLE_HEX_PALETTE: readonly string[] = [
  "#22D3EE", // cyan
  "#D97757", // coral
  "#A78BFA", // violet
  "#4ADE80", // green
  "#FBBF24", // amber
  "#60A5FA", // blue
  "#F472B6", // pink
  "#F87171", // red
];

const MODE_HEX_MAP: Readonly<Record<PermissionMode, string>> = {
  "read-only": THEME_HEX.modeReadOnly,
  agent: THEME_HEX.modeAgent,
  orchestrator: THEME_HEX.modeOrchestrator,
  autopilot: THEME_HEX.modeAutopilot,
};

const PRESET_ROLE_HEX_MAP: Readonly<Record<string, string>> = {
  explorer: THEME_HEX.roleExplorer,
  coder: THEME_HEX.roleCoder,
  reviewer: THEME_HEX.roleReviewer,
};

/**
 * Return the hex foreground color for a permission mode.
 */
export function modeHex(mode: PermissionMode): string {
  return MODE_HEX_MAP[mode];
}

/**
 * Return the deterministic hex foreground color for a subagent role name.
 */
export function roleHex(name: string): string {
  const key = name.toLowerCase();
  const preset = PRESET_ROLE_HEX_MAP[key];
  if (preset !== undefined) {
    return preset;
  }
  const index = hashRoleName(key) % SUBAGENT_ROLE_HEX_PALETTE.length;
  return SUBAGENT_ROLE_HEX_PALETTE[index] ?? THEME_HEX.modeAgent;
}

type RgbTuple = readonly [number, number, number];

const ESC = 0x1b;
const BEL = 0x07;
const RESET = "\x1b[0m";

export type StyleFn = (text: string) => string;

export interface TuiTheme {
  readonly colorEnabled: boolean;
  readonly accent: StyleFn;
  readonly secondary: StyleFn;
  readonly muted: StyleFn;
  readonly border: StyleFn;
  readonly bold: StyleFn;
  readonly dim: StyleFn;
  readonly italic: StyleFn;
  readonly strikethrough: StyleFn;
  readonly code: StyleFn;
  readonly success: StyleFn;
  readonly warn: StyleFn;
  readonly error: StyleFn;
  readonly userBg: StyleFn;
  readonly diffAdded: StyleFn;
  readonly diffRemoved: StyleFn;
  modeColor(mode: PermissionMode): StyleFn;
  role(name: string): StyleFn;
}

export interface CreateThemeOptions {
  readonly color?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

function identity(text: string): string {
  return text;
}

function wrapRgb(rgb: RgbTuple): StyleFn {
  const prefix = `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  return (text: string) => (text.length === 0 ? "" : `${prefix}${text}${RESET}`);
}

function wrapBgRgb(rgb: RgbTuple): StyleFn {
  const prefix = `\x1b[48;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  return (text: string) => (text.length === 0 ? "" : `${prefix}${text}${RESET}`);
}

function hashRoleName(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function wrapSgr(code: string): StyleFn {
  const prefix = `\x1b[${code}m`;
  return (text: string) => (text.length === 0 ? "" : `${prefix}${text}${RESET}`);
}

function shouldEnableColor(options: CreateThemeOptions): boolean {
  if (options.color !== undefined) {
    return options.color;
  }
  const env = options.env ?? process.env;
  const noColor = env.NO_COLOR;
  if (noColor !== undefined && noColor.length > 0) {
    return false;
  }
  const forceColor = env.FORCE_COLOR;
  if (forceColor !== undefined && forceColor.length > 0) {
    return forceColor !== "0" && forceColor.toLowerCase() !== "false";
  }
  return Boolean(process.stdout.isTTY);
}

/**
 * Create a dark-terminal Claude Code-inspired TUI theme.
 */
export function createTheme(options: CreateThemeOptions = {}): TuiTheme {
  const colorEnabled = shouldEnableColor(options);

  if (!colorEnabled) {
    return {
      colorEnabled: false,
      accent: identity,
      secondary: identity,
      muted: identity,
      border: identity,
      bold: identity,
      dim: identity,
      italic: identity,
      strikethrough: identity,
      code: identity,
      success: identity,
      warn: identity,
      error: identity,
      userBg: identity,
      diffAdded: identity,
      diffRemoved: identity,
      modeColor: () => identity,
      role: () => identity,
    };
  }

  const roleStyles: Record<string, StyleFn> = {
    explorer: wrapRgb(THEME_COLORS.roleExplorer),
    coder: wrapRgb(THEME_COLORS.roleCoder),
    reviewer: wrapRgb(THEME_COLORS.roleReviewer),
  };
  const paletteStyles = SUBAGENT_ROLE_PALETTE.map((rgb) => wrapRgb(rgb));
  const modeStyles: Readonly<Record<PermissionMode, StyleFn>> = {
    "read-only": wrapRgb(THEME_COLORS.modeReadOnly),
    agent: wrapRgb(THEME_COLORS.modeAgent),
    orchestrator: wrapRgb(THEME_COLORS.modeOrchestrator),
    autopilot: wrapRgb(THEME_COLORS.modeAutopilot),
  };

  return {
    colorEnabled: true,
    accent: wrapRgb(THEME_COLORS.accent),
    secondary: wrapRgb(THEME_COLORS.secondary),
    muted: wrapRgb(THEME_COLORS.muted),
    border: wrapRgb(THEME_COLORS.border),
    bold: wrapSgr("1"),
    dim: wrapSgr("2"),
    italic: wrapSgr("3"),
    strikethrough: wrapSgr("9"),
    code: wrapRgb(THEME_COLORS.code),
    success: wrapRgb(THEME_COLORS.success),
    warn: wrapRgb(THEME_COLORS.warn),
    error: wrapRgb(THEME_COLORS.error),
    userBg: wrapBgRgb(THEME_COLORS.userBg),
    diffAdded: wrapRgb(THEME_COLORS.diffAdded),
    diffRemoved: wrapRgb(THEME_COLORS.diffRemoved),
    modeColor(mode: PermissionMode): StyleFn {
      return modeStyles[mode];
    },
    role(name: string): StyleFn {
      const key = name.toLowerCase();
      const preset = roleStyles[key];
      if (preset !== undefined) {
        return preset;
      }
      const index = hashRoleName(key) % paletteStyles.length;
      return paletteStyles[index] ?? modeStyles.agent;
    },
  };
}

/**
 * Consume an ANSI escape sequence starting at index `start` (where `text.charCodeAt(start) === ESC`).
 * Returns the index immediately after the sequence.
 */
function skipAnsiSequence(text: string, start: number): number {
  const len = text.length;
  const nextIdx = start + 1;
  if (nextIdx >= len) {
    return len;
  }

  const next = text.charCodeAt(nextIdx);
  // CSI sequence: ESC [ ... (final byte in 0x40..0x7E)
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

  // OSC sequence: ESC ] ... (BEL or ST = ESC \)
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

  // Other two-byte escape sequence.
  return Math.min(len, start + 2);
}

/**
 * Strip ANSI escape sequences using a charCode scanner (avoids control-char regexes).
 */
export function stripAnsi(text: string): string {
  if (text.length === 0) {
    return "";
  }
  let result = "";
  let i = 0;
  let chunkStart = 0;
  const len = text.length;

  while (i < len) {
    if (text.charCodeAt(i) === ESC) {
      if (i > chunkStart) {
        result += text.slice(chunkStart, i);
      }
      i = skipAnsiSequence(text, i);
      chunkStart = i;
    } else {
      i += 1;
    }
  }

  if (chunkStart === 0) {
    return text;
  }
  if (chunkStart < len) {
    result += text.slice(chunkStart);
  }
  return result;
}

/**
 * Compute visible terminal column width of a string, ignoring ANSI codes and respecting CJK width.
 */
export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  if (plain.length === 0) {
    return 0;
  }
  return Bun.stringWidth(plain);
}

interface Token {
  readonly raw: string;
  readonly isAnsi: boolean;
  readonly width: number;
}

function tokenizeAnsiText(text: string): Token[] {
  const tokens: Token[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    if (text.charCodeAt(i) === ESC) {
      const end = skipAnsiSequence(text, i);
      tokens.push({ raw: text.slice(i, end), isAnsi: true, width: 0 });
      i = end;
      continue;
    }
    const cp = text.codePointAt(i);
    if (cp === undefined) {
      break;
    }
    const charLen = cp > 0xffff ? 2 : 1;
    const ch = text.slice(i, i + charLen);
    tokens.push({ raw: ch, isAnsi: false, width: Bun.stringWidth(ch) });
    i += charLen;
  }

  return tokens;
}

function isSgrReset(seq: string): boolean {
  return seq === "\x1b[0m" || seq === "\x1b[m";
}

/**
 * Wrap a single line of text to at most `maxWidth` visible terminal columns.
 * Preserves active ANSI SGR codes across line breaks and handles CJK wide characters.
 */
export function wrapLine(text: string, maxWidth: number): string[] {
  const limit = Math.max(1, Math.floor(maxWidth));
  if (text.length === 0) {
    return [""];
  }

  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normalized.includes("\n")) {
    const out: string[] = [];
    for (const part of normalized.split("\n")) {
      out.push(...wrapLine(part, limit));
    }
    return out;
  }

  if (visibleWidth(normalized) <= limit) {
    return [normalized];
  }

  const tokens = tokenizeAnsiText(normalized);
  const lines: string[] = [];
  let line = "";
  let lineWidth = 0;
  let activeSgr = "";

  for (const token of tokens) {
    if (token.isAnsi) {
      line += token.raw;
      if (isSgrReset(token.raw)) {
        activeSgr = "";
      } else {
        activeSgr += token.raw;
      }
      continue;
    }

    if (lineWidth > 0 && lineWidth + token.width > limit) {
      if (activeSgr.length > 0) {
        line += RESET;
      }
      lines.push(line);
      line = activeSgr;
      lineWidth = 0;
    }

    line += token.raw;
    lineWidth += token.width;
  }

  if (line.length > 0 || lines.length === 0) {
    lines.push(line);
  }

  return lines;
}

/**
 * Right-pad a string with spaces until its visible width reaches `targetWidth`.
 */
export function padRight(text: string, targetWidth: number): string {
  const current = visibleWidth(text);
  if (current >= targetWidth) {
    return text;
  }
  return text + " ".repeat(targetWidth - current);
}

/**
 * Truncate a string to at most `maxWidth` visible terminal columns, adding an ellipsis when cut.
 */
export function truncateWidth(text: string, maxWidth: number): string {
  const limit = Math.max(0, Math.floor(maxWidth));
  if (limit === 0) {
    return "";
  }
  if (visibleWidth(text) <= limit) {
    return text;
  }

  const ellipsis = "…";
  const ellipsisWidth = limit >= 1 ? 1 : 0;
  const target = Math.max(0, limit - ellipsisWidth);
  const tokens = tokenizeAnsiText(text);

  let out = "";
  let width = 0;
  let hasAnsi = false;

  for (const token of tokens) {
    if (token.isAnsi) {
      out += token.raw;
      hasAnsi = true;
      continue;
    }
    if (width + token.width > target) {
      break;
    }
    out += token.raw;
    width += token.width;
  }

  if (hasAnsi) {
    out += RESET;
  }
  return out + ellipsis;
}
