export interface CompactionSettings {
  readonly enabled: boolean;
  readonly ratio: number;
  readonly keepRecent: number;
  readonly margin: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = Object.freeze({
  enabled: true,
  ratio: 0.8,
  keepRecent: 6,
  margin: 2000,
});

const MAX_KEEP_RECENT = 100;
const MAX_MARGIN = 1_000_000;
const MAX_EXTRA_FIELDS = 4;
void MAX_EXTRA_FIELDS;

/** Validate optional compaction config fields; undefined fields use built-in defaults. */
export function resolveCompactionSettings(
  raw: {
    readonly enabled?: boolean;
    readonly ratio?: number;
    readonly keepRecent?: number;
    readonly margin?: number;
  } | undefined,
): CompactionSettings {
  if (raw === undefined) return DEFAULT_COMPACTION_SETTINGS;
  const enabled = raw.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled;
  const ratio = raw.ratio ?? DEFAULT_COMPACTION_SETTINGS.ratio;
  const keepRecent = raw.keepRecent ?? DEFAULT_COMPACTION_SETTINGS.keepRecent;
  const margin = raw.margin ?? DEFAULT_COMPACTION_SETTINGS.margin;
  if (typeof enabled !== "boolean") {
    throw new RangeError("compaction.enabled must be a boolean.");
  }
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
    throw new RangeError("compaction.ratio must be a number in (0, 1].");
  }
  if (typeof keepRecent !== "number" || !Number.isInteger(keepRecent) || keepRecent < 1 || keepRecent > MAX_KEEP_RECENT) {
    throw new RangeError(`compaction.keepRecent must be an integer in 1..${MAX_KEEP_RECENT}.`);
  }
  if (typeof margin !== "number" || !Number.isInteger(margin) || margin < 0 || margin > MAX_MARGIN) {
    throw new RangeError(`compaction.margin must be an integer in 0..${MAX_MARGIN}.`);
  }
  return { enabled, ratio, keepRecent, margin };
}
