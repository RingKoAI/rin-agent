export const DEFAULT_MAX_LOG_BYTES = 8192;
export const REDACTED_PLACEHOLDER = "[REDACTED]";
export const TRUNCATION_SUFFIX = "... [truncated]";

const SENSITIVE_KEY_SOURCE =
  "(?:api[_]?key|x-api-key|x-goog-api-key|authorization|access_token|refresh_token|client_secret|password)";

const QUOTED_JSON_KV_PATTERN = new RegExp(
  `(["'])(${SENSITIVE_KEY_SOURCE})\\1(\\s*:\\s*)(?:("(?:\\\\.|[^"\\\\\\r\\n])*")|('(?:\\\\.|[^'\\\\\\r\\n])*'))`,
  "gi",
);

const QUOTED_KEY_UNQUOTED_VALUE_KV_PATTERN = new RegExp(
  `(["'])(${SENSITIVE_KEY_SOURCE})\\1(\\s*:\\s*)(?!["'])([^\\r\\n,;}\\]]+)`,
  "gi",
);

const QUOTED_VALUE_KV_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${SENSITIVE_KEY_SOURCE})(?![A-Za-z0-9_-])(\\s*[:=]\\s*)(?:("(?:\\\\.|[^"\\\\\\r\\n])*")|('(?:\\\\.|[^'\\\\\\r\\n])*'))`,
  "gi",
);

const EQUALS_KV_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${SENSITIVE_KEY_SOURCE})(?![A-Za-z0-9_-])(\\s*=\\s*)([^\\s&;,}"'\\r\\n]+)`,
  "gi",
);

const HEADER_KV_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(${SENSITIVE_KEY_SOURCE})(?![A-Za-z0-9_-])(\\s*:\\s*)(?!["'])([^\\r\\n,;}\\]]+)`,
  "gi",
);

const BEARER_TOKEN_PATTERN = /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]+/gi;
const SK_KEY_PATTERN = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{6,}/g;
const AIZA_KEY_PATTERN = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{8,}/g;

const encoder = new TextEncoder();

/**
 * Strip ANSI/VT escape sequences (CSI, OSC, and single-character ESC/C1 codes)
 * without using raw control-character regex literals.
 */
function stripAnsiEscapes(text: string): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const code = text.charCodeAt(i);

    if (code === 0x1b) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI: ESC [ <params> <intermediates> <final 0x40-0x7E>
        i += 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) {
            break;
          }
        }
        continue;
      }
      if (next === 0x5d) {
        // OSC: ESC ] ... (BEL or ST)
        i += 2;
        while (i < text.length) {
          const c = text.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (next >= 0x40 && next <= 0x5f) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (code === 0x9b) {
      // C1 CSI: 0x9B <params> <final 0x40-0x7E>
      i += 1;
      while (i < text.length) {
        const c = text.charCodeAt(i);
        i += 1;
        if (c >= 0x40 && c <= 0x7e) {
          break;
        }
      }
      continue;
    }

    out += text[i];
    i += 1;
  }

  return out;
}

/**
 * Neutralize control characters (CR, LF, NUL, remaining C0/C1/DEL codes)
 * to prevent log forging and terminal injection.
 */
function neutralizeControlCharacters(text: string): string {
  const withoutAnsi = stripAnsiEscapes(text);
  let out = "";

  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x00) {
      out += "\\0";
    } else if (code === 0x09) {
      out += "\t";
    } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
      // Drop remaining C0, DEL, and C1 control bytes.
    } else {
      out += withoutAnsi[i];
    }
  }

  return out;
}

/**
 * Return the UTF-8 encoded byte length of a string.
 */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte characters or UTF-16 surrogate pairs.
 */
export function truncateUtf8(
  text: string,
  maxBytes: number,
  suffix: string = TRUNCATION_SUFFIX,
): { readonly value: string; readonly truncated: boolean } {
  const safeMax = Number.isFinite(maxBytes) && maxBytes >= 0
    ? Math.floor(maxBytes)
    : DEFAULT_MAX_LOG_BYTES;

  if (safeMax === 0) {
    return { value: "", truncated: text.length > 0 };
  }

  if (utf8ByteLength(text) <= safeMax) {
    return { value: text, truncated: false };
  }

  const suffixBytes = utf8ByteLength(suffix);
  const includeSuffix = safeMax > suffixBytes;
  const budget = includeSuffix ? safeMax - suffixBytes : safeMax;

  let used = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) {
      break;
    }
    const charLength = codePoint > 0xffff ? 2 : 1;
    const byteLength =
      codePoint <= 0x7f
        ? 1
        : codePoint <= 0x7ff
          ? 2
          : codePoint <= 0xffff
            ? 3
            : 4;
    if (used + byteLength > budget) {
      break;
    }
    used += byteLength;
    end = i + charLength;
    i = end;
  }

  const prefix = text.slice(0, end);
  return {
    value: includeSuffix ? `${prefix}${suffix}` : prefix,
    truncated: true,
  };
}

/**
 * Redact known API keys, tokens, credentials, and sensitive JSON/query/header
 * values, and neutralize control characters and ANSI escapes to prevent log
 * injection.
 */
export function redactSecrets(text: string): string {
  // Strip ANSI sequences before matching so escape codes cannot split secrets.
  let redacted = stripAnsiEscapes(text);

  redacted = redacted.replace(
    QUOTED_JSON_KV_PATTERN,
    (_match, keyQuote: string, key: string, sep: string, doubleVal?: string) => {
      const valQuote = doubleVal !== undefined ? '"' : "'";
      return `${keyQuote}${key}${keyQuote}${sep}${valQuote}${REDACTED_PLACEHOLDER}${valQuote}`;
    },
  );

  redacted = redacted.replace(
    QUOTED_KEY_UNQUOTED_VALUE_KV_PATTERN,
    (_match, keyQuote: string, key: string, sep: string) =>
      `${keyQuote}${key}${keyQuote}${sep}${REDACTED_PLACEHOLDER}`,
  );

  redacted = redacted.replace(
    QUOTED_VALUE_KV_PATTERN,
    (_match, key: string, sep: string, doubleVal?: string) => {
      const valQuote = doubleVal !== undefined ? '"' : "'";
      return `${key}${sep}${valQuote}${REDACTED_PLACEHOLDER}${valQuote}`;
    },
  );

  redacted = redacted.replace(
    EQUALS_KV_PATTERN,
    (_match, key: string, sep: string) => `${key}${sep}${REDACTED_PLACEHOLDER}`,
  );

  redacted = redacted.replace(
    HEADER_KV_PATTERN,
    (_match, key: string, sep: string) => `${key}${sep}${REDACTED_PLACEHOLDER}`,
  );

  redacted = redacted.replace(BEARER_TOKEN_PATTERN, `Bearer ${REDACTED_PLACEHOLDER}`);
  redacted = redacted.replace(SK_KEY_PATTERN, REDACTED_PLACEHOLDER);
  redacted = redacted.replace(AIZA_KEY_PATTERN, REDACTED_PLACEHOLDER);

  return neutralizeControlCharacters(redacted);
}

/**
 * Neutralize control characters and truncate a log message safely to at most
 * `maxBytes` UTF-8 bytes, appending `... [truncated]` when shortened.
 */
export function sanitizeLogMessage(
  text: string,
  maxBytes: number = DEFAULT_MAX_LOG_BYTES,
): string {
  const safe = neutralizeControlCharacters(text);
  return truncateUtf8(safe, maxBytes, TRUNCATION_SUFFIX).value;
}
