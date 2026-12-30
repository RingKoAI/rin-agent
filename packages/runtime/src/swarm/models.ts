/** Quota/capacity-aware model catalog and health tracking for the native swarm. */

import type { ProviderConfig } from "@ringko-ai/configs";
import { sanitizeErrorText } from "@ringko-ai/sdk";

/** Cooldown applied after a capacity failure when no valid override is configured. */
export const DEFAULT_MODEL_CAPACITY_COOLDOWN_MS = 300_000;

const MIN_MODEL_CAPACITY_COOLDOWN_MS = 1;
const MAX_MODEL_CAPACITY_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MAX_CAUSE_DEPTH = 8;
const MAX_FAILURE_REASON_CHARS = 512;
const MAX_FAILURE_SIGNAL_CHARS = 4096;
const MAX_SAFE_TIMESTAMP = Number.MAX_SAFE_INTEGER;
const MIN_HTTP_STATUS = 100;
const MAX_HTTP_STATUS = 599;
const DEFAULT_FAILURE_MESSAGE = "Model request failed.";

const CAPACITY_HTTP_STATUSES: ReadonlySet<number> = new Set([402, 429]);
const AUTH_HTTP_STATUSES: ReadonlySet<number> = new Set([401, 403]);

const FIRST_PRINTABLE_CHAR_CODE = 0x20;
const DELETE_CHAR_CODE = 0x7f;

/** Additional credential shapes beyond the shared SDK error sanitizer. */
const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bya29\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(?:gsk|xai|hf)_[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:token|secret|password|passwd|pwd|credential|credentials|authorization|api[-_]?key|access[-_]?key)\b["']?\s*[:=]\s*["']?[^\s"'&,;]+/gi,
];

const QUOTA_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\bquotas?\b/,
  /\binsufficientquota\b/,
  /\bresource ?exhausted\b/,
  /\bbilling hard limit\b/,
  /\bcredit balance is too low\b/,
];

const RATE_LIMIT_SIGNAL_PATTERNS: readonly RegExp[] = [
  /\brate ?limit(?:s|ing|ed)?\b/,
  /\btoo ?many ?requests?\b/,
  /\bthrottl(?:e|ed|ing)\b/,
];

export interface SwarmModelDescriptor {
  readonly selector: string;
  readonly provider: string;
  readonly model: string;
  readonly name?: string;
  readonly contextWindow?: number;
}

export interface SwarmModelAvailability extends SwarmModelDescriptor {
  readonly available: boolean;
  readonly unavailableUntil?: number;
  readonly reason?: string;
  readonly defaultModel: boolean;
}

export interface SwarmModelFailure {
  readonly capacity: boolean;
  readonly message: string;
  readonly status?: number;
}

interface CauseChainEntry {
  readonly message: string;
  readonly fallbackText: string;
  readonly signals: readonly string[];
  readonly status?: number;
}

interface ModelHealthRecord {
  readonly unavailableUntil: number;
  readonly reason: string;
}

/** Read an untrusted object field without letting a throwing getter abort health updates. */
function readField(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isControlCharCode(code: number): boolean {
  return code < FIRST_PRINTABLE_CHAR_CODE || code === DELETE_CHAR_CODE;
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isControlCharCode(value.charCodeAt(index))) return true;
  }
  return false;
}

function replaceControlChars(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    result += isControlCharCode(value.charCodeAt(index)) ? " " : character;
  }
  return result;
}

function limitedString(value: unknown): string {
  return typeof value === "string" ? value.slice(0, MAX_FAILURE_SIGNAL_CHARS) : "";
}

function parseHttpStatus(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= MIN_HTTP_STATUS && value <= MAX_HTTP_STATUS
      ? value
      : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d{3}$/.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return parsed >= MIN_HTTP_STATUS && parsed <= MAX_HTTP_STATUS ? parsed : undefined;
  }
  return undefined;
}

/** Extract an explicitly reported HTTP status from error text, never an arbitrary number. */
function extractStatusFromText(value: string): number | undefined {
  const bounded = value.slice(0, MAX_FAILURE_SIGNAL_CHARS);
  const explicit = /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*([1-5]\d{2})\b/i.exec(bounded);
  if (explicit !== null) {
    const status = parseHttpStatus(explicit[1]);
    if (status !== undefined) return status;
  }
  const leading = /^\s*([1-5]\d{2})(?:\s|$)/.exec(bounded);
  return leading === null ? undefined : parseHttpStatus(leading[1]);
}

/** Normalize separators and camelCase so codes such as RESOURCE_EXHAUSTED match phrases. */
function normalizeSignalText(value: string): string {
  return replaceControlChars(value.slice(0, MAX_FAILURE_SIGNAL_CHARS))
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_\-./:\\]+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function collectCauseChain(cause: unknown): CauseChainEntry[] {
  const entries: CauseChainEntry[] = [];
  const seen = new Set<object>();
  let current: unknown = cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current === "string") {
      const message = limitedString(current);
      const status = extractStatusFromText(message);
      entries.push({
        message,
        fallbackText: "",
        signals: message.length > 0 ? [message] : [],
        ...(status !== undefined ? { status } : {}),
      });
      break;
    }
    if (typeof current !== "object" || current === null) break;
    if (seen.has(current)) break;
    seen.add(current);

    const message = limitedString(readField(current, "message"));
    const codeValue = readField(current, "code");
    const code = limitedString(codeValue);
    const type = limitedString(readField(current, "type"));
    const name = limitedString(readField(current, "name"));
    const status =
      parseHttpStatus(readField(current, "status"))
      ?? parseHttpStatus(readField(current, "statusCode"))
      ?? parseHttpStatus(codeValue)
      ?? extractStatusFromText(message);
    const signals = [message, code, type, name].filter((signal) => signal.length > 0);
    entries.push({
      message,
      fallbackText: code.length > 0 ? code : type,
      signals,
      ...(status !== undefined ? { status } : {}),
    });
    current = readField(current, "cause");
  }
  return entries;
}

function sanitizeFailureReason(raw: string, fallback: string): string {
  let redacted = raw;
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    redacted = redacted.replace(pattern, "[REDACTED]");
  }
  const sanitized = sanitizeErrorText(redacted);
  if (sanitized.length === 0) return fallback;
  return sanitized.length > MAX_FAILURE_REASON_CHARS
    ? `${sanitized.slice(0, MAX_FAILURE_REASON_CHARS - 3)}...`
    : sanitized;
}

function matchesAnyPattern(patterns: readonly RegExp[], normalized: string): boolean {
  return patterns.some((pattern) => pattern.test(normalized));
}

export function classifySwarmModelFailure(cause: unknown): SwarmModelFailure {
  const entries = collectCauseChain(cause);
  const statuses: number[] = [];
  let hasQuotaSignal = false;
  let hasRateLimitSignal = false;

  for (const entry of entries) {
    if (entry.status !== undefined) statuses.push(entry.status);
    for (const signal of entry.signals) {
      const normalized = normalizeSignalText(signal);
      if (normalized.length === 0) continue;
      if (matchesAnyPattern(QUOTA_SIGNAL_PATTERNS, normalized)) hasQuotaSignal = true;
      if (matchesAnyPattern(RATE_LIMIT_SIGNAL_PATTERNS, normalized)) hasRateLimitSignal = true;
    }
  }

  const hasCapacityStatus = statuses.some((status) => CAPACITY_HTTP_STATUSES.has(status));
  const hasAuthStatus = statuses.some((status) => AUTH_HTTP_STATUSES.has(status));
  // Authentication failures only indicate capacity when the message reports quota exhaustion.
  const capacity =
    hasCapacityStatus
    || (hasAuthStatus ? hasQuotaSignal : hasQuotaSignal || hasRateLimitSignal);
  const status = statuses.find((candidate) => CAPACITY_HTTP_STATUSES.has(candidate)) ?? statuses[0];

  const messageParts: string[] = [];
  const seenMessages = new Set<string>();
  for (const entry of entries) {
    const trimmed = entry.message.trim();
    if (trimmed.length === 0 || seenMessages.has(trimmed)) continue;
    seenMessages.add(trimmed);
    messageParts.push(trimmed);
  }
  let rawMessage = messageParts.join(": ");
  if (messageParts.length === 0) {
    rawMessage = entries.find((entry) => entry.fallbackText.trim().length > 0)?.fallbackText ?? "";
  }
  const fallbackMessage = status !== undefined
    ? `Model request failed with HTTP status ${status}.`
    : DEFAULT_FAILURE_MESSAGE;
  const message = sanitizeFailureReason(rawMessage, fallbackMessage);

  return {
    capacity,
    message,
    ...(status !== undefined ? { status } : {}),
  };
}

function isUsableProviderName(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.trim() === value
    && !value.includes("/")
    && !hasControlChars(value)
  );
}

function isUsableModelId(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.trim() === value
    && !hasControlChars(value)
  );
}

function isUsableSelector(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.trim() !== value || hasControlChars(value)) return false;
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1;
}

function resolveModelName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0 || hasControlChars(value)) return undefined;
  return value;
}

function resolveContextWindow(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function compareModelDescriptors(left: SwarmModelDescriptor, right: SwarmModelDescriptor): number {
  const leftProvider = left.provider.toLowerCase();
  const rightProvider = right.provider.toLowerCase();
  if (leftProvider !== rightProvider) return leftProvider < rightProvider ? -1 : 1;
  if (left.provider !== right.provider) return left.provider < right.provider ? -1 : 1;
  if (left.model !== right.model) return left.model < right.model ? -1 : 1;
  return 0;
}

function resolveCooldownMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_MODEL_CAPACITY_COOLDOWN_MS;
  }
  return Math.min(Math.max(value, MIN_MODEL_CAPACITY_COOLDOWN_MS), MAX_MODEL_CAPACITY_COOLDOWN_MS);
}

function isUsableTimestamp(value: unknown): value is number {
  return (
    typeof value === "number"
    && Number.isFinite(value)
    && value >= -MAX_SAFE_TIMESTAMP
    && value <= MAX_SAFE_TIMESTAMP
  );
}

function computeUnavailableUntil(now: number, cooldownMs: number): number {
  return Math.min(now + cooldownMs, MAX_SAFE_TIMESTAMP);
}

export class SwarmModelHealthTracker {
  private readonly clock: () => number;
  private readonly cooldownMs: number;
  private readonly records = new Map<string, ModelHealthRecord>();

  constructor(options?: { readonly now?: () => number; readonly cooldownMs?: number }) {
    const resolved = options ?? {};
    this.clock = typeof resolved.now === "function" ? resolved.now : Date.now;
    this.cooldownMs = resolveCooldownMs(resolved.cooldownMs);
  }

  recordFailure(
    selector: string,
    cause: unknown,
  ): SwarmModelFailure & { readonly unavailableUntil?: number } {
    const classification = classifySwarmModelFailure(cause);
    if (!classification.capacity || !isUsableSelector(selector)) {
      return classification;
    }
    const now = this.resolveTimestamp();
    const unavailableUntil = computeUnavailableUntil(now, this.cooldownMs);
    this.pruneExpired(now);
    this.records.set(selector, { unavailableUntil, reason: classification.message });
    return { ...classification, unavailableUntil };
  }

  recordSuccess(selector: string): void {
    if (typeof selector === "string") {
      this.records.delete(selector);
    }
  }

  clear(selector?: string): void {
    if (selector === undefined) {
      this.records.clear();
      return;
    }
    if (typeof selector === "string") {
      this.records.delete(selector);
    }
  }

  isAvailable(selector: string, now?: number): boolean {
    if (typeof selector !== "string") return false;
    const at = this.resolveTimestamp(now);
    const record = this.records.get(selector);
    if (record === undefined) return true;
    if (at < record.unavailableUntil) return false;
    this.records.delete(selector);
    return true;
  }

  list(
    providers: readonly ProviderConfig[],
    options?: { readonly defaultSelector?: string },
  ): SwarmModelAvailability[] {
    const rawProviders: readonly unknown[] = Array.isArray(providers) ? providers : [];
    const defaultSelector = options?.defaultSelector;
    const now = this.resolveTimestamp();
    this.pruneExpired(now);

    const descriptors: SwarmModelDescriptor[] = [];
    for (const rawProvider of rawProviders) {
      if (typeof rawProvider !== "object" || rawProvider === null) continue;
      if (readField(rawProvider, "enabled") === false) continue;
      const providerName = readField(rawProvider, "name");
      if (!isUsableProviderName(providerName)) continue;
      const rawModels = readField(rawProvider, "models");
      if (!Array.isArray(rawModels)) continue;
      for (const rawModel of rawModels) {
        if (typeof rawModel !== "object" || rawModel === null) continue;
        const modelId = readField(rawModel, "id");
        if (!isUsableModelId(modelId)) continue;
        const name = resolveModelName(readField(rawModel, "name"));
        const contextWindow = resolveContextWindow(readField(rawModel, "contextWindow"));
        descriptors.push({
          selector: `${providerName}/${modelId}`,
          provider: providerName,
          model: modelId,
          ...(name !== undefined ? { name } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        });
      }
    }

    descriptors.sort(compareModelDescriptors);
    const seen = new Set<string>();
    const availability: SwarmModelAvailability[] = [];
    for (const descriptor of descriptors) {
      if (seen.has(descriptor.selector)) continue;
      seen.add(descriptor.selector);
      const record = this.records.get(descriptor.selector);
      const cooling = record !== undefined && now < record.unavailableUntil;
      availability.push({
        ...descriptor,
        available: !cooling,
        ...(cooling && record !== undefined
          ? { unavailableUntil: record.unavailableUntil, reason: record.reason }
          : {}),
        defaultModel: typeof defaultSelector === "string" && descriptor.selector === defaultSelector,
      });
    }
    return availability;
  }

  private resolveTimestamp(now?: number): number {
    return isUsableTimestamp(now) ? now : this.readNow();
  }

  private readNow(): number {
    let value: unknown;
    try {
      value = this.clock();
    } catch {
      return Date.now();
    }
    return isUsableTimestamp(value) ? value : Date.now();
  }

  private pruneExpired(now: number): void {
    for (const [selector, record] of this.records) {
      if (now >= record.unavailableUntil) {
        this.records.delete(selector);
      }
    }
  }
}
