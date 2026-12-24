export {
  DEFAULT_MAX_LOG_BYTES,
  REDACTED_PLACEHOLDER,
  TRUNCATION_SUFFIX,
  redactSecrets,
  sanitizeLogMessage,
  truncateUtf8,
  utf8ByteLength,
} from "./src/redact.ts";

export {
  DEFAULT_LOG_LEVEL,
  LOG_LEVELS,
  Logger,
  formatLogEntry,
  type LogEntry,
  type LogLevel,
  type LogSink,
  type LoggerOptions,
} from "./src/logger.ts";

export {
  MAX_DIAGNOSTIC_ENTRY_BYTES,
  diagnosticLogPath,
  writeDiagnostic,
  type DiagnosticRecord,
} from "./src/diagnostics.ts";
