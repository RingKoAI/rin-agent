import { closeSync, constants, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { redactSecrets, sanitizeLogMessage, truncateUtf8, utf8ByteLength } from "./redact.ts";

export const MAX_DIAGNOSTIC_ENTRY_BYTES = 16 * 1024;

const DIAGNOSTIC_DIR_MODE = 0o700;
const DIAGNOSTIC_FILE_MODE = 0o600;
const MAX_DIAGNOSTIC_SOURCE_BYTES = 256;
const DEFAULT_DIAGNOSTIC_SOURCE = "rin";

export interface DiagnosticRecord {
  readonly timestamp: string;
  readonly source: string;
  readonly message: string;
  readonly truncated: boolean;
}

/**
 * Resolve the path to the persistent JSONL diagnostic log file.
 * Uses `env.RIN_HOME` when set and valid, otherwise `<homedir>/.rin`.
 */
export function diagnosticLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.RIN_HOME?.trim();
  const root =
    configured && configured.length > 0 && !configured.includes("\0")
      ? configured
      : join(homedir(), ".rin");
  return join(root, "logs", "diagnostics.jsonl");
}

function serializeBoundedDiagnostic(
  timestamp: string,
  source: string,
  message: string,
): { readonly line: string; readonly record: DiagnosticRecord } {
  const fullRecord: DiagnosticRecord = {
    timestamp,
    source,
    message,
    truncated: false,
  };
  const fullLine = `${JSON.stringify(fullRecord)}\n`;
  if (utf8ByteLength(fullLine) <= MAX_DIAGNOSTIC_ENTRY_BYTES) {
    return { line: fullLine, record: fullRecord };
  }

  // Binary search the largest UTF-8 safe prefix whose JSONL line fits within
  // MAX_DIAGNOSTIC_ENTRY_BYTES after accounting for JSON string escaping.
  let low = 0;
  let high = Math.min(utf8ByteLength(message), MAX_DIAGNOSTIC_ENTRY_BYTES);
  let bestRecord: DiagnosticRecord = {
    timestamp,
    source,
    message: truncateUtf8(message, 0).value,
    truncated: true,
  };
  let bestLine = `${JSON.stringify(bestRecord)}\n`;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = truncateUtf8(message, mid).value;
    const record: DiagnosticRecord = {
      timestamp,
      source,
      message: candidate,
      truncated: true,
    };
    const line = `${JSON.stringify(record)}\n`;
    if (utf8ByteLength(line) <= MAX_DIAGNOSTIC_ENTRY_BYTES) {
      bestRecord = record;
      bestLine = line;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return { line: bestLine, record: bestRecord };
}

/**
 * Append a redacted, size-bounded diagnostic record to `diagnostics.jsonl`.
 * Filesystem errors are swallowed safely so diagnostic logging never crashes
 * the host process. Optionally emits the redacted plain-text line to `sink`.
 */
export function writeDiagnostic(
  source: string,
  message: string,
  sink?: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const timestamp = new Date().toISOString();
  const safeSource =
    sanitizeLogMessage(redactSecrets(source.trim()), MAX_DIAGNOSTIC_SOURCE_BYTES) ||
    DEFAULT_DIAGNOSTIC_SOURCE;
  const safeMessage = redactSecrets(message);
  const { line, record } = serializeBoundedDiagnostic(timestamp, safeSource, safeMessage);

  try {
    const logPath = diagnosticLogPath(env);
    mkdirSync(dirname(logPath), { recursive: true, mode: DIAGNOSTIC_DIR_MODE });
    const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollowFlag;
    const fd = openSync(logPath, openFlags, DIAGNOSTIC_FILE_MODE);
    try {
      writeSync(fd, line, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Diagnostic persistence must never crash the host process.
  }

  if (sink) {
    sink(`[DIAG] ${record.timestamp} [${record.source}] ${record.message}`);
  }
}
