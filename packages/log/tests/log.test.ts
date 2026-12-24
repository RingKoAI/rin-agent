import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_LOG_LEVEL,
  DEFAULT_MAX_LOG_BYTES,
  LOG_LEVELS,
  Logger,
  MAX_DIAGNOSTIC_ENTRY_BYTES,
  REDACTED_PLACEHOLDER,
  TRUNCATION_SUFFIX,
  diagnosticLogPath,
  formatLogEntry,
  redactSecrets,
  sanitizeLogMessage,
  utf8ByteLength,
  writeDiagnostic,
  type LogEntry,
} from "../index.ts";

describe("redactSecrets", () => {
  test("redacts bearer tokens, sk keys, and Google AIza keys", () => {
    const input =
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig; openai=sk-proj-abc123456; google=AIzaSyTestKey1234567890";
    const output = redactSecrets(input);

    expect(output).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(output).not.toContain("sk-proj-abc123456");
    expect(output).not.toContain("AIzaSyTestKey1234567890");
    expect(output).toContain(REDACTED_PLACEHOLDER);
  });

  test("redacts sensitive JSON, query, and header fields", () => {
    const jsonInput = JSON.stringify({
      apiKey: "secret-api-key",
      api_key: "secret-snake-key",
      "x-api-key": "header-secret-1",
      "x-goog-api-key": "header-secret-2",
      authorization: "Bearer jwt-token-value",
      access_token: "at-secret",
      refresh_token: "rt-secret",
      client_secret: "cs-secret",
      password: "pw-secret",
      safeField: "visible-value",
    });
    const jsonOutput = redactSecrets(jsonInput);
    const parsed = JSON.parse(jsonOutput) as Record<string, string>;

    for (const key of [
      "apiKey",
      "api_key",
      "x-api-key",
      "x-goog-api-key",
      "authorization",
      "access_token",
      "refresh_token",
      "client_secret",
      "password",
    ]) {
      expect(parsed[key]).toBe(REDACTED_PLACEHOLDER);
    }
    expect(parsed.safeField).toBe("visible-value");

    const queryInput = "https://example.com/v1?api_key=qsecret1&access_token=qsecret2&mode=fast";
    const queryOutput = redactSecrets(queryInput);
    expect(queryOutput).toBe(
      `https://example.com/v1?api_key=${REDACTED_PLACEHOLDER}&access_token=${REDACTED_PLACEHOLDER}&mode=fast`,
    );

    const headerInput = "x-api-key: hdr-value\nX-Goog-Api-Key: goog-value\nX-Trace-Id: ok-123";
    const headerOutput = redactSecrets(headerInput);
    expect(headerOutput).not.toContain("hdr-value");
    expect(headerOutput).not.toContain("goog-value");
    expect(headerOutput).toContain("X-Trace-Id: ok-123");

    const numericJson = '{"password": 987654, "apiKey": 123456, "count": 3}';
    const numericOutput = redactSecrets(numericJson);
    expect(numericOutput).not.toContain("987654");
    expect(numericOutput).not.toContain("123456");
    expect(numericOutput).toContain('"count": 3');
  });

  test("neutralizes CR, LF, NUL, and ANSI escape sequences without leaking split keys", () => {
    const injected =
      "hello\r\n[ERROR] forged\x00line\u001b[31mRED\u001b[0m \u001b]0;title\u0007 sk-\u001b[32m12345678";
    const output = redactSecrets(injected);

    expect(output).not.toContain("\r");
    expect(output).not.toContain("\n");
    expect(output).not.toContain("\0");
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("sk-12345678");
    expect(output).toContain("\\r\\n");
    expect(output).toContain("\\0");
    expect(output).toContain("RED");
    expect(output).toContain(REDACTED_PLACEHOLDER);
  });

  test("is idempotent and leaves ordinary identifiers untouched", () => {
    const normal = "Task disk-manager started with getApiKey helper ready";
    expect(redactSecrets(normal)).toBe(normal);

    const once = redactSecrets('{"apiKey":"abc","password":"my\\"secret"}');
    expect(redactSecrets(once)).toBe(once);
  });
});

describe("sanitizeLogMessage", () => {
  test("truncates long UTF-8 messages safely within maxBytes", () => {
    const defaultOversize = "a".repeat(DEFAULT_MAX_LOG_BYTES + 500);
    const defaultSanitized = sanitizeLogMessage(defaultOversize);
    expect(utf8ByteLength(defaultSanitized)).toBeLessThanOrEqual(DEFAULT_MAX_LOG_BYTES);
    expect(defaultSanitized.endsWith(TRUNCATION_SUFFIX)).toBe(true);

    const cjk = "中文测试".repeat(30);
    const sanitizedCjk = sanitizeLogMessage(cjk, 40);
    expect(utf8ByteLength(sanitizedCjk)).toBeLessThanOrEqual(40);
    expect(sanitizedCjk.endsWith(TRUNCATION_SUFFIX)).toBe(true);
    expect(sanitizedCjk).not.toContain("\uFFFD");
  });

  test("handles zero and non-finite maxBytes safely", () => {
    expect(sanitizeLogMessage("hello", 0)).toBe("");
    expect(sanitizeLogMessage("hello\nworld", Number.NaN)).toBe("hello\\nworld");
  });
});

describe("Logger and formatLogEntry", () => {
  test("formats plain-text ISO 8601 entries with zero emoji", () => {
    expect(LOG_LEVELS).toEqual(["debug", "info", "warn", "error"]);
    expect(DEFAULT_LOG_LEVEL).toBe("info");

    const formatted = formatLogEntry({
      timestamp: "2026-12-19T00:00:00.000Z",
      level: "info",
      source: "runtime",
      message: "Backend ready",
    });

    expect(formatted).toBe("[INFO] 2026-12-19T00:00:00.000Z [runtime] Backend ready");
    expect(/\p{Extended_Pictographic}/u.test(formatted)).toBe(false);
  });

  test("filters by minLevel, scopes child sources, and redacts emitted messages", () => {
    const lines: string[] = [];
    const entries: LogEntry[] = [];
    const fixedNow = () => new Date("2026-12-19T01:02:03.456Z");

    const logger = new Logger({
      source: "app",
      minLevel: "info",
      now: fixedNow,
      sink(line, entry) {
        lines.push(line);
        entries.push(entry);
      },
    });

    logger.debug("hidden debug");
    logger.info("hello sk-secret999999");

    const child = logger.child("mcp");
    child.warn("token=ignored; password=supersecret", undefined);
    child.error("override test", "custom");

    expect(entries).toHaveLength(3);
    expect(entries[0]?.source).toBe("app");
    expect(entries[0]?.message).not.toContain("sk-secret999999");
    expect(entries[0]?.message).toContain(REDACTED_PLACEHOLDER);

    expect(entries[1]?.source).toBe("app:mcp");
    expect(entries[1]?.message).not.toContain("supersecret");
    expect(entries[1]?.message).toContain(REDACTED_PLACEHOLDER);

    expect(entries[2]?.source).toBe("custom");
    expect(lines[0]).toBe(`[INFO] 2026-12-19T01:02:03.456Z [app] hello ${REDACTED_PLACEHOLDER}`);
    expect(lines[2]).toBe("[ERROR] 2026-12-19T01:02:03.456Z [custom] override test");
  });
});

describe("diagnostics", () => {
  test("persists redacted bounded JSONL records under RIN_HOME", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "rin-log-test-"));
    try {
      const env = { RIN_HOME: tempHome };
      const target = diagnosticLogPath(env);
      expect(target).toBe(join(tempHome, "logs", "diagnostics.jsonl"));

      const sinkLines: string[] = [];
      writeDiagnostic("runtime", "api_key=sk-1234567890 ok\nnext", (line) => sinkLines.push(line), env);

      const largeMessage = "x".repeat(MAX_DIAGNOSTIC_ENTRY_BYTES * 2);
      writeDiagnostic("runtime", largeMessage, undefined, env);

      const rawLines = readFileSync(target, "utf8").trimEnd().split("\n");
      expect(rawLines).toHaveLength(2);

      const first = JSON.parse(rawLines[0] ?? "") as {
        timestamp: string;
        source: string;
        message: string;
        truncated: boolean;
      };
      expect(first.source).toBe("runtime");
      expect(first.message).not.toContain("sk-1234567890");
      expect(first.message).toContain(REDACTED_PLACEHOLDER);
      expect(first.message).toContain("\\n");
      expect(first.truncated).toBe(false);

      const secondLine = `${rawLines[1] ?? ""}\n`;
      expect(utf8ByteLength(secondLine)).toBeLessThanOrEqual(MAX_DIAGNOSTIC_ENTRY_BYTES);
      const second = JSON.parse(secondLine) as { message: string; truncated: boolean };
      expect(second.truncated).toBe(true);
      expect(second.message.endsWith(TRUNCATION_SUFFIX)).toBe(true);

      expect(sinkLines).toHaveLength(1);
      expect(sinkLines[0]).not.toContain("sk-1234567890");
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test("swallows filesystem errors cleanly and still invokes sink", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "rin-log-fail-"));
    try {
      // Place a regular file where the `logs` directory must be created.
      const blockingFile = join(tempHome, "logs");
      writeFileSync(blockingFile, "not a directory", "utf8");

      const sinkLines: string[] = [];
      expect(() => {
        writeDiagnostic(
          "diag",
          "password=mysecret",
          (line) => sinkLines.push(line),
          { RIN_HOME: tempHome },
        );
      }).not.toThrow();

      expect(sinkLines).toHaveLength(1);
      expect(sinkLines[0]).not.toContain("mysecret");
      expect(sinkLines[0]).toContain(REDACTED_PLACEHOLDER);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
