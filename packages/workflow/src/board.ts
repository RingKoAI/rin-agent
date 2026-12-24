import type { BoardMessage } from "./types.ts";

export const MAX_BOARD_MESSAGES = 500;
export const MAX_MESSAGE_LENGTH = 32 * 1024;

const MENTION_PATTERN = /(?<![A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_-])/g;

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

export class SwarmMessageBoard {
  private readonly messages: BoardMessage[] = [];
  private readonly subscribers = new Set<BoardSubscriber>();
  private sequence = 0;

  post(input: BoardMessageInput): BoardMessage {
    const from = input.from.trim().toLowerCase();
    if (from.length === 0) {
      throw new RangeError("Board message sender must be a non-empty string.");
    }
    if (input.content.trim().length === 0) {
      throw new RangeError("Board message content must not be empty.");
    }
    if (input.content.length > MAX_MESSAGE_LENGTH) {
      throw new RangeError(
        `Board message length ${input.content.length} exceeds maximum ${MAX_MESSAGE_LENGTH} characters.`,
      );
    }
    const depth = input.depth ?? 0;
    if (!Number.isInteger(depth) || depth < 0) {
      throw new RangeError(`Invalid board message depth "${depth}". Expected a non-negative integer.`);
    }

    const parsed = parseMentions(input.content);
    const mergedTargets: string[] = [];
    const seen = new Set<string>();
    for (const candidate of [...(input.to ?? []), ...parsed.targets]) {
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

    const explicitAll = (input.to ?? []).some((target) => target.trim().toLowerCase() === "all");
    const broadcast = Boolean(input.broadcast || parsed.broadcast || explicitAll);

    this.sequence += 1;
    const message: BoardMessage = Object.freeze({
      id: `msg-${this.sequence}`,
      from,
      to: Object.freeze(mergedTargets),
      broadcast,
      content: input.content,
      timestamp: new Date().toISOString(),
      depth,
    });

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
