import type { BoardMessage } from "./types.ts";

export const MAX_BOARD_MESSAGES = 500;
export const MAX_MESSAGE_LENGTH = 32 * 1024;
export const MAX_BOARD_KIND_LENGTH = 64;

const MENTION_PATTERN = /(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_-])/g;
const BOARD_KIND_PATTERN = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]{0,${MAX_BOARD_KIND_LENGTH - 1}}$`);

export interface ParsedMentions {
  readonly targets: string[];
  readonly broadcast: boolean;
}

export interface BoardMessageInput {
  readonly from: string;
  readonly content: string;
  readonly depth?: number;
  readonly to?: readonly string[];
  readonly broadcast?: boolean;
  readonly kind?: string;
}

export interface BoardMessageSeed extends BoardMessageInput {
  readonly timestamp?: string;
}

export type BoardSubscriber = (message: BoardMessage) => void;

export function parseMentions(content: string): ParsedMentions {
  const seen = new Set<string>();
  const targets: string[] = [];
  let broadcast = false;

  MENTION_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null = MENTION_PATTERN.exec(content);
  while (match !== null) {
    const raw = match[1];
    if (raw !== undefined) {
      const normalized = raw.toLowerCase();
      if (normalized === "all") {
        broadcast = true;
      } else if (!seen.has(normalized)) {
        seen.add(normalized);
        targets.push(normalized);
      }
    }
    match = MENTION_PATTERN.exec(content);
  }

  return { targets, broadcast };
}

function normalizeKind(kind: string | undefined): string | undefined {
  if (kind === undefined) return undefined;
  if (typeof kind !== "string") {
    throw new RangeError("Board message kind must be a string when provided.");
  }
  const trimmed = kind.trim();
  if (trimmed.length === 0) return undefined;
  if (!BOARD_KIND_PATTERN.test(trimmed)) {
    throw new RangeError(
      `Invalid board message kind "${trimmed}". Expected a short tag (letters, digits, dot, underscore, hyphen).`,
    );
  }
  return trimmed;
}

/**
 * Validate board input and construct the immutable message for a sequence number.
 * Both the in-memory board and the persistent journal share this so mention routing,
 * size limits, and shape stay identical across backends.
 */
export function createBoardMessage(seq: number, seed: BoardMessageSeed): BoardMessage {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new RangeError(`Invalid board sequence "${seq}". Expected a positive integer.`);
  }
  if (typeof seed.from !== "string" || typeof seed.content !== "string") {
    throw new TypeError("Board message sender and content must be strings.");
  }
  const from = seed.from.trim().toLowerCase();
  if (from.length === 0) {
    throw new RangeError("Board message sender must be a non-empty string.");
  }
  if (seed.content.trim().length === 0) {
    throw new RangeError("Board message content must not be empty.");
  }
  if (seed.content.length > MAX_MESSAGE_LENGTH) {
    throw new RangeError(
      `Board message length ${seed.content.length} exceeds maximum ${MAX_MESSAGE_LENGTH} characters.`,
    );
  }
  const depth = seed.depth ?? 0;
  if (!Number.isInteger(depth) || depth < 0) {
    throw new RangeError(`Invalid board message depth "${depth}". Expected a non-negative integer.`);
  }

  const parsed = parseMentions(seed.content);
  const mergedTargets: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [...(seed.to ?? []), ...parsed.targets]) {
    const normalized = candidate.trim().toLowerCase();
    if (normalized.length === 0) {
      continue;
    }
    if (normalized === "all") {
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      mergedTargets.push(normalized);
    }
  }

  const explicitAll = (seed.to ?? []).some((target) => target.trim().toLowerCase() === "all");
  const broadcast = Boolean(seed.broadcast || parsed.broadcast || explicitAll);
  const kind = normalizeKind(seed.kind);
  const timestamp = seed.timestamp ?? new Date().toISOString();

  return Object.freeze({
    seq,
    id: `msg-${seq}`,
    from,
    to: Object.freeze(mergedTargets),
    broadcast,
    content: seed.content,
    timestamp,
    depth,
    ...(kind !== undefined ? { kind } : {}),
  });
}

export class SwarmMessageBoard {
  private readonly messages: BoardMessage[] = [];
  private readonly subscribers = new Set<BoardSubscriber>();
  private sequence = 0;

  post(input: BoardMessageInput): BoardMessage {
    // Build before advancing so an invalid post cannot consume a sequence number.
    const message = createBoardMessage(this.sequence + 1, input);
    this.sequence += 1;

    this.messages.push(message);
    if (this.messages.length > MAX_BOARD_MESSAGES) {
      this.messages.shift();
    }

    // Copy-then-invoke so subscribers adding/removing listeners cannot disrupt iteration.
    const snapshot = [...this.subscribers];
    for (const handler of snapshot) {
      handler(message);
    }

    return message;
  }

  get head(): number {
    return this.sequence;
  }

  history(limit?: number): BoardMessage[] {
    if (limit === undefined) {
      return [...this.messages];
    }
    if (!Number.isFinite(limit)) {
      throw new RangeError(`Invalid history limit "${limit}". Expected a finite number.`);
    }
    const count = Math.floor(limit);
    if (count <= 0) {
      return [];
    }
    return this.messages.slice(-count);
  }

  messagesFor(name: string): BoardMessage[] {
    const normalized = name.trim().toLowerCase();
    if (normalized.length === 0) {
      return [];
    }
    return this.messages.filter(
      (message) => message.broadcast || message.to.includes(normalized),
    );
  }

  subscribe(handler: BoardSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }
}
