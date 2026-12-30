export const NATIVE_SWARM_OVERVIEW_VERSION = 1 as const;
export const NATIVE_SWARM_OVERVIEW_MAX_BYTES = 64 * 1024;
export const NATIVE_SWARM_OVERVIEW_MAX_THREADS = 24;
export const NATIVE_SWARM_OVERVIEW_MAX_ATTENTION = 24;

export const NATIVE_SWARM_OVERVIEW_KINDS = [
  "decision",
  "failure",
  "review",
  "stuck",
  "quota",
  "error",
  "fyi",
] as const;

export const NATIVE_SWARM_OVERVIEW_SEVERITIES = ["high", "med", "low"] as const;
export const NATIVE_SWARM_THREAD_STATES = ["queued", "active", "blocked", "review", "done", "failed"] as const;

export type NativeSwarmOverviewKind = (typeof NATIVE_SWARM_OVERVIEW_KINDS)[number];
export type NativeSwarmOverviewSeverity = (typeof NATIVE_SWARM_OVERVIEW_SEVERITIES)[number];
export type NativeSwarmThreadState = (typeof NATIVE_SWARM_THREAD_STATES)[number];

export interface NativeSwarmOverviewDraft {
  readonly headline?: string;
  readonly goal?: { readonly title: string; readonly line?: string };
  readonly threads?: readonly NativeSwarmOverviewThread[];
  readonly attention?: readonly NativeSwarmOverviewAttention[];
}

export interface NativeSwarmOverviewThread {
  readonly id: string;
  readonly title: string;
  readonly goal?: string;
  readonly now?: string;
  readonly state?: NativeSwarmThreadState;
  readonly members: readonly string[];
}

export interface NativeSwarmOverviewAttention {
  readonly id: string;
  readonly kind: NativeSwarmOverviewKind;
  readonly severity?: NativeSwarmOverviewSeverity;
  readonly title: string;
  readonly detail?: string;
  readonly refs?: readonly number[];
}

export interface NativeSwarmOverview extends NativeSwarmOverviewDraft {
  readonly version: typeof NATIVE_SWARM_OVERVIEW_VERSION;
  readonly asOfSeq: number;
  readonly updatedAt: string;
}

export interface NativeSwarmOverviewContext {
  readonly headSeq: number;
  readonly memberNames: ReadonlySet<string>;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_HEADLINE = 400;
const MAX_GOAL_TITLE = 160;
const MAX_GOAL_LINE = 240;
const MAX_THREAD_TITLE = 120;
const MAX_THREAD_LINE = 240;
const MAX_ATTENTION_TITLE = 160;
const MAX_ATTENTION_DETAIL = 500;
const MAX_REFS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOneOf(value: unknown, allowed: readonly string[]): value is string {
  return typeof value === "string" && allowed.includes(value);
}

function requireString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new RangeError(`${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`${label} must not be empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(`${label} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

function optionalString(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new RangeError(`${label} must be a string when provided.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxLength) {
    throw new RangeError(`${label} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

function assertKnownKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new RangeError(`${label} has unknown field "${key}".`);
    }
  }
}

function parseDraft(raw: unknown, context: NativeSwarmOverviewContext): NativeSwarmOverviewDraft {
  if (!isRecord(raw)) {
    throw new RangeError("Swarm overview must be an object.");
  }
  assertKnownKeys(raw, ["headline", "goal", "threads", "attention"], "Swarm overview");

  const headline = optionalString(raw.headline, "Swarm overview headline", MAX_HEADLINE);

  let goal: { title: string; line?: string } | undefined;
  if (raw.goal !== undefined) {
    if (!isRecord(raw.goal)) throw new RangeError("Swarm overview goal must be an object.");
    assertKnownKeys(raw.goal, ["title", "line"], "Swarm overview goal");
    const title = requireString(raw.goal.title, "Swarm overview goal title", MAX_GOAL_TITLE);
    const line = optionalString(raw.goal.line, "Swarm overview goal line", MAX_GOAL_LINE);
    goal = { title, ...(line !== undefined ? { line } : {}) };
  }

  let threads: NativeSwarmOverviewThread[] | undefined;
  if (raw.threads !== undefined) {
    if (!Array.isArray(raw.threads)) throw new RangeError("Swarm overview threads must be an array.");
    if (raw.threads.length > NATIVE_SWARM_OVERVIEW_MAX_THREADS) {
      throw new RangeError(`Swarm overview supports at most ${NATIVE_SWARM_OVERVIEW_MAX_THREADS} threads.`);
    }
    const seen = new Set<string>();
    threads = raw.threads.map((item, index) => {
      if (!isRecord(item)) throw new RangeError(`Swarm overview thread ${index + 1} must be an object.`);
      assertKnownKeys(item, ["id", "title", "goal", "now", "state", "members"], `Swarm overview thread ${index + 1}`);
      const id = requireString(item.id, `Swarm overview thread ${index + 1} id`, 40);
      if (!ID_PATTERN.test(id)) {
        throw new RangeError(`Swarm overview thread id "${id}" must match ^[a-z0-9][a-z0-9-]{0,39}$.`);
      }
      if (seen.has(id)) throw new RangeError(`Duplicate swarm overview thread id "${id}".`);
      seen.add(id);
      const title = requireString(item.title, `Swarm overview thread ${id} title`, MAX_THREAD_TITLE);
      const goalLine = optionalString(item.goal, `Swarm overview thread ${id} goal`, MAX_THREAD_LINE);
      const now = optionalString(item.now, `Swarm overview thread ${id} now`, MAX_THREAD_LINE);
      let state: NativeSwarmThreadState | undefined;
      if (item.state !== undefined) {
        if (!isOneOf(item.state, NATIVE_SWARM_THREAD_STATES)) {
          throw new RangeError(`Swarm overview thread ${id} has invalid state "${String(item.state)}".`);
        }
        state = item.state as NativeSwarmThreadState;
      }
      if (!Array.isArray(item.members) || item.members.length === 0) {
        throw new RangeError(`Swarm overview thread ${id} must list at least one member.`);
      }
      const members: string[] = [];
      const seenMembers = new Set<string>();
      for (const rawName of item.members) {
        if (typeof rawName !== "string") throw new RangeError(`Swarm overview thread ${id} member names must be strings.`);
        const name = rawName.trim().toLowerCase();
        if (!context.memberNames.has(name)) {
          throw new RangeError(`Swarm overview thread ${id} references unknown member "${rawName}".`);
        }
        if (!seenMembers.has(name)) {
          seenMembers.add(name);
          members.push(name);
        }
      }
      if (members.length === 0) throw new RangeError(`Swarm overview thread ${id} must list at least one member.`);
      return {
        id,
        title,
        ...(goalLine !== undefined ? { goal: goalLine } : {}),
        ...(now !== undefined ? { now } : {}),
        ...(state !== undefined ? { state } : {}),
        members,
      };
    });
  }

  let attention: NativeSwarmOverviewAttention[] | undefined;
  if (raw.attention !== undefined) {
    if (!Array.isArray(raw.attention)) throw new RangeError("Swarm overview attention must be an array.");
    if (raw.attention.length > NATIVE_SWARM_OVERVIEW_MAX_ATTENTION) {
      throw new RangeError(`Swarm overview supports at most ${NATIVE_SWARM_OVERVIEW_MAX_ATTENTION} attention items.`);
    }
    const seen = new Set<string>();
    attention = raw.attention.map((item, index) => {
      if (!isRecord(item)) throw new RangeError(`Swarm overview attention ${index + 1} must be an object.`);
      assertKnownKeys(item, ["id", "kind", "severity", "title", "detail", "refs"], `Swarm overview attention ${index + 1}`);
      const id = requireString(item.id, `Swarm overview attention ${index + 1} id`, 40);
      if (!ID_PATTERN.test(id)) {
        throw new RangeError(`Swarm overview attention id "${id}" must match ^[a-z0-9][a-z0-9-]{0,39}$.`);
      }
      if (seen.has(id)) throw new RangeError(`Duplicate swarm overview attention id "${id}".`);
      seen.add(id);
      if (!isOneOf(item.kind, NATIVE_SWARM_OVERVIEW_KINDS)) {
        throw new RangeError(`Swarm overview attention ${id} has invalid kind "${String(item.kind)}".`);
      }
      let severity: NativeSwarmOverviewSeverity | undefined;
      if (item.severity !== undefined) {
        if (!isOneOf(item.severity, NATIVE_SWARM_OVERVIEW_SEVERITIES)) {
          throw new RangeError(`Swarm overview attention ${id} has invalid severity "${String(item.severity)}".`);
        }
        severity = item.severity as NativeSwarmOverviewSeverity;
      }
      const title = requireString(item.title, `Swarm overview attention ${id} title`, MAX_ATTENTION_TITLE);
      const detail = optionalString(item.detail, `Swarm overview attention ${id} detail`, MAX_ATTENTION_DETAIL);
      let refs: number[] | undefined;
      if (item.refs !== undefined) {
        if (!Array.isArray(item.refs) || item.refs.length > MAX_REFS) {
          throw new RangeError(`Swarm overview attention ${id} refs must be an array of at most ${MAX_REFS} sequence numbers.`);
        }
        refs = item.refs.map((seq) => {
          if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1 || seq > context.headSeq) {
            throw new RangeError(`Swarm overview attention ${id} references invalid board sequence "${String(seq)}".`);
          }
          return seq;
        });
      }
      return {
        id,
        kind: item.kind as NativeSwarmOverviewKind,
        ...(severity !== undefined ? { severity } : {}),
        title,
        ...(detail !== undefined ? { detail } : {}),
        ...(refs !== undefined ? { refs } : {}),
      };
    });
  }

  return {
    ...(headline !== undefined ? { headline } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(threads !== undefined ? { threads } : {}),
    ...(attention !== undefined ? { attention } : {}),
  };
}

function serializedSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function validateNativeSwarmOverviewDraft(
  raw: unknown,
  context: NativeSwarmOverviewContext,
): NativeSwarmOverviewDraft {
  const draft = parseDraft(raw, context);
  if (serializedSize(draft) > NATIVE_SWARM_OVERVIEW_MAX_BYTES) {
    throw new RangeError("Swarm overview exceeds the maximum size.");
  }
  return Object.freeze(draft);
}

export function createNativeSwarmOverview(
  draft: NativeSwarmOverviewDraft,
  context: NativeSwarmOverviewContext,
  now: number = Date.now(),
): NativeSwarmOverview {
  const overview: NativeSwarmOverview = {
    version: NATIVE_SWARM_OVERVIEW_VERSION,
    asOfSeq: context.headSeq,
    updatedAt: new Date(now).toISOString(),
    ...draft,
  };
  if (serializedSize(overview) > NATIVE_SWARM_OVERVIEW_MAX_BYTES) {
    throw new RangeError("Swarm overview exceeds the maximum size.");
  }
  return Object.freeze(overview);
}

export function validateNativeSwarmOverview(
  raw: unknown,
  context: NativeSwarmOverviewContext,
): NativeSwarmOverview {
  if (!isRecord(raw)) throw new RangeError("Swarm overview must be an object.");
  assertKnownKeys(raw, ["version", "asOfSeq", "updatedAt", "headline", "goal", "threads", "attention"], "Swarm overview");
  if (raw.version !== NATIVE_SWARM_OVERVIEW_VERSION) {
    throw new RangeError(`Unsupported swarm overview version "${String(raw.version)}".`);
  }
  if (typeof raw.asOfSeq !== "number" || !Number.isInteger(raw.asOfSeq) || raw.asOfSeq < 0 || raw.asOfSeq > context.headSeq) {
    throw new RangeError("Swarm overview asOfSeq is invalid for the current board.");
  }
  if (typeof raw.updatedAt !== "string" || raw.updatedAt.length === 0 || !Number.isFinite(Date.parse(raw.updatedAt))) {
    throw new RangeError("Swarm overview updatedAt must be an ISO timestamp.");
  }
  const draft = parseDraft({
    ...(raw.headline !== undefined ? { headline: raw.headline } : {}),
    ...(raw.goal !== undefined ? { goal: raw.goal } : {}),
    ...(raw.threads !== undefined ? { threads: raw.threads } : {}),
    ...(raw.attention !== undefined ? { attention: raw.attention } : {}),
  }, context);
  const overview: NativeSwarmOverview = {
    version: NATIVE_SWARM_OVERVIEW_VERSION,
    asOfSeq: raw.asOfSeq,
    updatedAt: raw.updatedAt,
    ...draft,
  };
  if (serializedSize(overview) > NATIVE_SWARM_OVERVIEW_MAX_BYTES) {
    throw new RangeError("Swarm overview exceeds the maximum size.");
  }
  return Object.freeze(overview);
}
