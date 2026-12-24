/**
 * TUI-only display preferences persisted under the rin root.
 * Never stores credentials or session content.
 */
import { join } from "node:path";
import { readJsonSafe, rinRoot, writeJsonAtomic } from "@ringko-ai/configs";

export interface TuiPreferences {
  readonly expandThinking: boolean;
  readonly expandTools: boolean;
  /** Terminal mouse capture: off keeps native drag-to-select/copy working. */
  readonly mouseTracking: boolean;
}

export const DEFAULT_TUI_PREFERENCES: TuiPreferences = Object.freeze({
  expandThinking: false,
  expandTools: false,
  mouseTracking: false,
});

const PREFERENCES_FILE_NAME = "tui-preferences.json";

function preferencesPath(env: NodeJS.ProcessEnv): string {
  return join(rinRoot(env), PREFERENCES_FILE_NAME);
}

/** Load display preferences; malformed or missing files fall back to defaults. */
export function loadTuiPreferences(env: NodeJS.ProcessEnv = process.env): TuiPreferences {
  try {
    const raw = readJsonSafe(preferencesPath(env), 4096);
    if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return DEFAULT_TUI_PREFERENCES;
    }
    const record = raw as Record<string, unknown>;
    return {
      expandThinking:
        typeof record.expandThinking === "boolean"
          ? record.expandThinking
          : DEFAULT_TUI_PREFERENCES.expandThinking,
      expandTools:
        typeof record.expandTools === "boolean"
          ? record.expandTools
          : DEFAULT_TUI_PREFERENCES.expandTools,
      mouseTracking:
        typeof record.mouseTracking === "boolean"
          ? record.mouseTracking
          : DEFAULT_TUI_PREFERENCES.mouseTracking,
    };
  } catch {
    return DEFAULT_TUI_PREFERENCES;
  }
}

/** Persist display preferences atomically; failures propagate to the caller. */
export function saveTuiPreferences(
  preferences: TuiPreferences,
  env: NodeJS.ProcessEnv = process.env,
): void {
  writeJsonAtomic(preferencesPath(env), {
    expandThinking: preferences.expandThinking === true,
    expandTools: preferences.expandTools === true,
    mouseTracking: preferences.mouseTracking === true,
  });
}
