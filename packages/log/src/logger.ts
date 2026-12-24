import { DEFAULT_MAX_LOG_BYTES, redactSecrets, sanitizeLogMessage } from "./redact.ts";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

const DEFAULT_SOURCE = "rin";
const MAX_SOURCE_BYTES = 256;

const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly source: string;
  readonly message: string;
}

export type LogSink = (line: string, entry: LogEntry) => void;

export interface LoggerOptions {
  readonly source?: string;
  readonly minLevel?: LogLevel;
  readonly maxBytes?: number;
  readonly sink?: LogSink;
  readonly now?: () => Date;
}

function defaultSink(line: string, entry: LogEntry): void {
  if (entry.level === "warn" || entry.level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function cleanSource(source: string): string {
  const trimmed = source.trim();
  const safe = sanitizeLogMessage(redactSecrets(trimmed), MAX_SOURCE_BYTES);
  return safe.length > 0 ? safe : DEFAULT_SOURCE;
}

/**
 * Format a structured log entry as a plain-text ISO 8601 line without emoji.
 * Example: `[INFO] 2026-12-19T00:00:00.000Z [source] message`
 */
export function formatLogEntry(entry: LogEntry): string {
  const timestamp = sanitizeLogMessage(redactSecrets(entry.timestamp));
  const source = cleanSource(entry.source);
  const message = sanitizeLogMessage(redactSecrets(entry.message));
  return `[${entry.level.toUpperCase()}] ${timestamp} [${source}] ${message}`;
}

/**
 * Structured logger with level filtering, child source scoping, automatic
 * secret redaction, and message size bounds.
 */
export class Logger {
  readonly source: string;
  readonly minLevel: LogLevel;
  private readonly maxBytes: number;
  private readonly sink: LogSink;
  private readonly now: () => Date;

  constructor(options: LoggerOptions = {}) {
    this.source = cleanSource(options.source ?? DEFAULT_SOURCE);
    this.minLevel = options.minLevel ?? DEFAULT_LOG_LEVEL;
    this.maxBytes =
      options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes >= 0
        ? Math.floor(options.maxBytes)
        : DEFAULT_MAX_LOG_BYTES;
    this.sink = options.sink ?? defaultSink;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Create a child logger scoped under `<parent>:<subSource>` sharing the
   * parent's level threshold, byte limit, clock, and output sink.
   */
  child(subSource: string): Logger {
    const cleaned = sanitizeLogMessage(redactSecrets(subSource.trim()), MAX_SOURCE_BYTES);
    const nextSource = cleaned.length > 0 ? `${this.source}:${cleaned}` : this.source;
    return new Logger({
      source: nextSource,
      minLevel: this.minLevel,
      maxBytes: this.maxBytes,
      sink: this.sink,
      now: this.now,
    });
  }

  debug(message: string, sourceOverride?: string): void {
    this.emit("debug", message, sourceOverride);
  }

  info(message: string, sourceOverride?: string): void {
    this.emit("info", message, sourceOverride);
  }

  warn(message: string, sourceOverride?: string): void {
    this.emit("warn", message, sourceOverride);
  }

  error(message: string, sourceOverride?: string): void {
    this.emit("error", message, sourceOverride);
  }

  private emit(level: LogLevel, message: string, sourceOverride?: string): void {
    if (LOG_LEVEL_RANK[level] < LOG_LEVEL_RANK[this.minLevel]) {
      return;
    }

    const entry: LogEntry = {
      timestamp: this.now().toISOString(),
      level,
      source: sourceOverride !== undefined ? cleanSource(sourceOverride) : this.source,
      message: sanitizeLogMessage(redactSecrets(message), this.maxBytes),
    };

    const line = `[${entry.level.toUpperCase()}] ${entry.timestamp} [${entry.source}] ${entry.message}`;
    this.sink(line, entry);
  }
}
