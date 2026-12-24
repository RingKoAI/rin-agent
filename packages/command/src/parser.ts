export const MAX_COMMAND_INPUT_LENGTH = 8192;

const FORBIDDEN_FLAG_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
  readonly raw: string;
}

function assertSafeFlagName(name: string): void {
  if (name.length === 0) {
    throw new RangeError("Flag name must not be empty.");
  }
  if (FORBIDDEN_FLAG_NAMES.has(name)) {
    throw new RangeError(`Disallowed flag name "${name}".`);
  }
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;
  let index = 0;

  while (index < input.length) {
    const ch = input[index];
    if (ch === undefined) {
      break;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      } else {
        current += ch;
      }
      index += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        const next = input[index + 1];
        if (next === undefined) {
          throw new RangeError("Unterminated escape sequence in command input.");
        }
        current += next;
        index += 2;
        continue;
      }
      if (ch === '"') {
        quote = undefined;
      } else {
        current += ch;
      }
      index += 1;
      continue;
    }

    if (ch === "\\" ) {
      const next = input[index + 1];
      if (next === undefined) {
        throw new RangeError("Unterminated escape sequence in command input.");
      }
      current += next;
      inToken = true;
      index += 2;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      index += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      index += 1;
      continue;
    }

    current += ch;
    inToken = true;
    index += 1;
  }

  if (quote !== undefined) {
    throw new RangeError(`Unterminated ${quote === "'" ? "single" : "double"} quote in command input.`);
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Parse a slash command string into its command name, positional args, and flags.
 * Returns `undefined` when the input does not start with a valid `/name`.
 * Throws `RangeError` for oversized inputs, unterminated quotes, or disallowed flag names.
 */
export function parseSlashCommand(input: string): ParsedSlashCommand | undefined {
  if (input.length > MAX_COMMAND_INPUT_LENGTH) {
    throw new RangeError(
      `Command input exceeds maximum length of ${MAX_COMMAND_INPUT_LENGTH} characters.`,
    );
  }

  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return undefined;
  }

  const tokens = tokenize(trimmed);
  const head = tokens[0];
  if (head === undefined || !head.startsWith("/") || head.length < 2) {
    return undefined;
  }

  const name = head.slice(1).toLowerCase();
  const args: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null) as Record<
    string,
    string | boolean
  >;

  let endOfFlags = false;
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) {
      index += 1;
      continue;
    }

    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      index += 1;
      continue;
    }

    if (!endOfFlags && token.startsWith("--") && token.length > 2) {
      const flagBody = token.slice(2);
      const equalsIndex = flagBody.indexOf("=");
      if (equalsIndex >= 0) {
        const flagName = flagBody.slice(0, equalsIndex);
        const flagValue = flagBody.slice(equalsIndex + 1);
        assertSafeFlagName(flagName);
        flags[flagName] = flagValue;
        index += 1;
        continue;
      }

      assertSafeFlagName(flagBody);
      const next = tokens[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[flagBody] = next;
        index += 2;
      } else {
        flags[flagBody] = true;
        index += 1;
      }
      continue;
    }

    args.push(token);
    index += 1;
  }

  return {
    name,
    args,
    flags,
    raw: input,
  };
}
