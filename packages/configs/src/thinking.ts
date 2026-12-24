/**
 * Thinking-level vocabulary and per-model wire mapping (DSH-style).
 *
 * `reasoningEfforts` on a model maps each selectable level to the value the
 * provider receives; the transport forwards that value verbatim. Models that
 * declare no map fall back to offering the legacy levels and sending the
 * level name unchanged.
 */
import type { ModelConfig, ProviderConfig, ReasoningEffortMap } from "./providers.ts";

/** Canonical escalation order, matching DSH's pi-ai vocabulary. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Levels offered when a model declares no `reasoningEfforts` map. */
export const DEFAULT_THINKING_LEVELS = ["off", "low", "high", "max"] as const satisfies readonly ThinkingLevel[];

export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "high";

const LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);
const MAX_WIRE_LENGTH = 64;
const MAX_MAP_ENTRIES = THINKING_LEVELS.length;

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return LEVEL_SET.has(value);
}

/**
 * Parse a thinking level string. Unknown values fail closed with RangeError;
 * missing values return undefined so callers choose between "provider default"
 * and an explicit fallback.
 */
export function parseThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!isThinkingLevel(normalized)) {
    throw new RangeError(
      `Invalid thinking level "${value}". Expected one of: ${THINKING_LEVELS.join(", ")}.`,
    );
  }
  return normalized;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Validate and normalize a model's `reasoningEfforts` map.
 * Keys must be known levels, values non-empty wire strings except the `off`
 * row which may be empty to omit the parameter. At least one non-off level
 * must be declared.
 */
export function normalizeReasoningEfforts(
  raw: unknown,
  context: { readonly provider?: string; readonly model?: string } = {},
): ReasoningEffortMap {
  const where = context.model !== undefined
    ? `model "${context.model}"${context.provider !== undefined ? ` of provider "${context.provider}"` : ""}`
    : "model";
  if (!isPlainRecord(raw)) {
    throw new Error(`Config file is corrupt: ${where} reasoningEfforts must be an object.`);
  }
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.length > MAX_MAP_ENTRIES) {
    throw new Error(`Config file is corrupt: ${where} reasoningEfforts must declare 1-${MAX_MAP_ENTRIES} levels.`);
  }
  const normalized: Record<string, string> = {};
  let thinkingLevels = 0;
  for (const key of keys) {
    if (!isThinkingLevel(key)) {
      throw new Error(
        `Config file is corrupt: ${where} reasoningEfforts level "${key}" is not supported. Expected one of: ${THINKING_LEVELS.join(", ")}.`,
      );
    }
    const value = raw[key];
    if (typeof value !== "string" || value.length > MAX_WIRE_LENGTH) {
      throw new Error(
        `Config file is corrupt: ${where} reasoningEfforts.${key} must be a string of at most ${MAX_WIRE_LENGTH} characters.`,
      );
    }
    if (value.length === 0 && key !== "off") {
      throw new Error(
        `Config file is corrupt: ${where} reasoningEfforts.${key} must not be empty; only "off" may omit the wire value.`,
      );
    }
    if (key !== "off") {
      thinkingLevels += 1;
    }
    normalized[key] = value;
  }
  if (thinkingLevels === 0) {
    throw new Error(
      `Config file is corrupt: ${where} reasoningEfforts must offer at least one level besides "off".`,
    );
  }
  return normalized;
}

/** Selectable levels offered for a model, in canonical escalation order. */
export function modelThinkingLevels(
  model: Pick<ModelConfig, "reasoningEfforts"> | undefined,
): readonly ThinkingLevel[] {
  const efforts = model?.reasoningEfforts;
  if (efforts === undefined) {
    return DEFAULT_THINKING_LEVELS;
  }
  return THINKING_LEVELS.filter((level) => Object.prototype.hasOwnProperty.call(efforts, level));
}

/**
 * Resolve the wire value sent for a selected level.
 * - Declared map: returns its value, or undefined when the level is not offered
 *   or its value is empty (the parameter is omitted).
 * - No declared map: sends the level name unchanged.
 */
export function resolveThinkingWire(
  level: ThinkingLevel | undefined,
  model?: Pick<ModelConfig, "reasoningEfforts">,
): string | undefined {
  if (level === undefined) {
    return undefined;
  }
  const efforts = model?.reasoningEfforts;
  if (efforts !== undefined) {
    const wire = efforts[level];
    return wire === undefined || wire.length === 0 ? undefined : wire;
  }
  return level;
}

/** Find the configured model entry referenced by a `<provider>/<model>` selector. */
export function findModelConfig(
  providers: readonly ProviderConfig[],
  selector: string | undefined,
): ModelConfig | undefined {
  if (selector === undefined) {
    return undefined;
  }
  const slash = selector.indexOf("/");
  if (slash <= 0 || slash === selector.length - 1) {
    return undefined;
  }
  const providerName = selector.slice(0, slash).trim().toLowerCase();
  const modelId = selector.slice(slash + 1);
  const provider = providers.find((entry) => entry.name.toLowerCase() === providerName);
  return provider?.models.find((entry) => entry.id === modelId);
}

/** Convenience wrapper for UIs: reasoning map declared by the selected model. */
export function reasoningEffortsForSelector(
  providers: readonly ProviderConfig[],
  selector: string | undefined,
): ReasoningEffortMap | undefined {
  return findModelConfig(providers, selector)?.reasoningEfforts;
}
