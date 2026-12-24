/**
 * Shared ASCII/box status glyphs for TUI tree and checklist surfaces.
 * Status markers stay ASCII so terminals do not render symbol characters as emoji.
 */
export const GLYPH = {
  pointer: ">",
  bulletOn: "●",
  bulletOff: "○",
  running: "[*]",
  paused: "[ ]",
  tick: "[x]",
  failed: "[!]",
  cancelled: "[-]",
  squareOn: "[*]",
  squareOff: "[ ]",
  ellipsis: "…",
  tee: "├─",
  last: "└─",
} as const;
