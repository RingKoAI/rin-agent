/**
 * Pure helper functions, constants, and shared types for Rin Agent Ink components.
 */

import type { SlashCommand } from "@ringko-ai/command";
import { PERMISSION_MODES, type PermissionMode, type WorkflowPreset } from "@ringko-ai/configs";

export const SPINNER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽"] as const;

export type ToolDisplayStatus = "running" | "ok" | "error";

export type ApprovalDecision = "allow_once" | "allow_session" | "deny";

export interface BannerInfo {
  readonly version?: string;
  readonly model?: string;
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly workspace: string;
}

export interface StatusBarState {
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly contextWindow?: number;
  readonly busy?: boolean;
  readonly thinkingExpanded?: boolean;
}

const MAX_ARGS_SUMMARY_CHARS = 80;

/**
 * Format a token count compactly (e.g. `950`, `1.2k`, `128k`).
 */
export function formatTokenCount(count: number): string {
  const value = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (value < 1000) {
    return String(value);
  }
  if (value < 10_000) {
    return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  if (value < 1_000_000) {
    return `${Math.round(value / 1000)}k`;
  }
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

/**
 * Cycle permission modes: `read-only` -> `agent` -> `orchestrator` -> `read-only`.
 */
export function cyclePermissionMode(current: PermissionMode): PermissionMode {
  const idx = PERMISSION_MODES.indexOf(current);
  const nextIdx = idx < 0 ? 0 : (idx + 1) % PERMISSION_MODES.length;
  return PERMISSION_MODES[nextIdx] ?? "read-only";
}

/**
 * Filter registered slash commands when the buffer is a slash command without whitespace.
 */
export function filterSlashSuggestions(
  buffer: string,
  commands: readonly SlashCommand[],
): SlashCommand[] {
  if (!buffer.startsWith("/") || /\s/.test(buffer)) {
    return [];
  }
  const query = buffer.slice(1).toLowerCase();
  if (query.length === 0) {
    return [...commands];
  }

  const prefixMatches: SlashCommand[] = [];
  const substringMatches: SlashCommand[] = [];

  for (const cmd of commands) {
    const name = cmd.name.toLowerCase();
    const aliases = cmd.aliases ?? [];
    if (name.startsWith(query) || aliases.some((a) => a.toLowerCase().startsWith(query))) {
      prefixMatches.push(cmd);
    } else if (
      name.includes(query) ||
      cmd.description.toLowerCase().includes(query) ||
      aliases.some((a) => a.toLowerCase().includes(query))
    ) {
      substringMatches.push(cmd);
    }
  }

  return [...prefixMatches, ...substringMatches];
}

/**
 * Collapse whitespace in raw JSON tool arguments and cap summary length.
 */
export function summarizeToolArgs(rawArgs: string): string {
  const compact = rawArgs.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_ARGS_SUMMARY_CHARS) {
    return compact;
  }
  return `${compact.slice(0, MAX_ARGS_SUMMARY_CHARS - 1)}…`;
}
