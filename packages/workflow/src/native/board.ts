import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_ATOMIC_FILE_MODE,
  ensurePrivateDir,
  readFileSafeBounded,
} from "@ringko-ai/configs";
import { MAX_BOARD_KIND_LENGTH, createBoardMessage, type BoardMessageInput } from "../board.ts";
import type { BoardMessage } from "../types.ts";

export const NATIVE_SWARM_MAX_BOARD_BYTES = 16 * 1024 * 1024;
export const NATIVE_SWARM_MAX_BOARD_READ = 2000;
export const NATIVE_SWARM_RECENT_CACHE = 2000;
const MAX_BOARD_TARGETS = 256;

export interface NativeSwarmBoardOptions {
  readonly filePath: string;
  readonly maxBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePersistedMessage(raw: unknown, lineNumber: number): BoardMessage {
  if (!isRecord(raw)) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: expected an object.`);
  }
  const seq = raw.seq;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid seq.`);
  }
  if (raw.id !== `msg-${seq}`) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid message id.`);
  }
  if (typeof raw.from !== "string" || typeof raw.content !== "string") {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid sender or content.`);
  }
  const rawTargets = raw.to;
  if (!Array.isArray(rawTargets) || rawTargets.length > MAX_BOARD_TARGETS || rawTargets.some((item) => typeof item !== "string")) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid recipient list.`);
  }
  if (typeof raw.broadcast !== "boolean") {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid broadcast flag.`);
  }
  if (typeof raw.timestamp !== "string" || raw.timestamp.length === 0) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid timestamp.`);
  }
  const depth = raw.depth ?? 0;
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid depth.`);
  }
  if (raw.kind !== undefined && (typeof raw.kind !== "string" || raw.kind.length === 0 || raw.kind.length > MAX_BOARD_KIND_LENGTH)) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: invalid kind.`);
  }

  let rebuilt: BoardMessage;
  try {
    rebuilt = createBoardMessage(seq, {
      from: raw.from,
      content: raw.content,
      depth,
      to: rawTargets as string[],
      broadcast: raw.broadcast,
      timestamp: raw.timestamp,
      ...(raw.kind !== undefined ? { kind: raw.kind as string } : {}),
    });
  } catch (error) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (rebuilt.to.length !== rawTargets.length || rebuilt.to.some((item, index) => item !== rawTargets[index])) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: recipients do not match the message.`);
  }
  if (rebuilt.broadcast !== raw.broadcast) {
    throw new Error(`Corrupt native swarm board at line ${lineNumber}: broadcast flag does not match the message.`);
  }
  return rebuilt;
}

function readMessagesSync(filePath: string, maxBytes: number): BoardMessage[] {
  const buffer = readFileSafeBounded(filePath, maxBytes);
  if (buffer === undefined) return [];
  const lines = buffer.toString("utf8").split(/\r?\n/);
  const messages: BoardMessage[] = [];
  let lastSeq = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch (error) {
      throw new Error(`Corrupt native swarm board at line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const message = parsePersistedMessage(raw, index + 1);
    if (message.seq <= lastSeq) {
      throw new Error(`Corrupt native swarm board at line ${index + 1}: sequence numbers must increase.`);
    }
    lastSeq = message.seq;
    messages.push(message);
  }
  return messages;
}

function writeAllSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error("Short write while appending native swarm board message.");
    }
    offset += written;
  }
}

/**
 * Append-only JSONL board for a native swarm. Sequence numbers are derived from
 * the file and never reset. Reads are bounded; a small recent cache keeps the
 * common "new messages since my cursor" path off disk.
 */
export class NativeSwarmBoard {
  readonly filePath: string;
  private readonly maxBytes: number;
  private sequence: number;
  private cache: BoardMessage[];

  constructor(options: NativeSwarmBoardOptions) {
    if (typeof options.filePath !== "string" || options.filePath.trim().length === 0) {
      throw new RangeError("Native swarm board filePath must be a non-empty string.");
    }
    const maxBytes = options.maxBytes ?? NATIVE_SWARM_MAX_BOARD_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1024) {
      throw new RangeError(`Invalid native swarm board maxBytes "${String(maxBytes)}".`);
    }
    this.filePath = resolve(options.filePath);
    this.maxBytes = maxBytes;
    const messages = readMessagesSync(this.filePath, this.maxBytes);
    this.sequence = messages.at(-1)?.seq ?? 0;
    this.cache = messages.slice(-NATIVE_SWARM_RECENT_CACHE);
  }

  get head(): number {
    return this.sequence;
  }

  append(input: BoardMessageInput): BoardMessage {
    const message = createBoardMessage(this.sequence + 1, input);
    const line = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
    ensurePrivateDir(dirname(this.filePath));
    const flags =
      fsConstants.O_WRONLY
      | fsConstants.O_CREAT
      | fsConstants.O_APPEND
      | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(this.filePath, flags, DEFAULT_ATOMIC_FILE_MODE);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error("Refusing to append to a non-regular native swarm board file.");
      }
      if (stat.size + line.byteLength > this.maxBytes) {
        throw new RangeError(
          `Native swarm board would exceed its ${this.maxBytes} byte limit; compact or archive the swarm before posting more.`,
        );
      }
      writeAllSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.sequence = message.seq;
    this.cache.push(message);
    if (this.cache.length > NATIVE_SWARM_RECENT_CACHE) {
      this.cache = this.cache.slice(-NATIVE_SWARM_RECENT_CACHE);
    }
    return message;
  }

  readSince(sinceSeq: number, limit = 200): BoardMessage[] {
    if (!Number.isInteger(sinceSeq) || sinceSeq < 0) {
      throw new RangeError(`Invalid native swarm board since "${String(sinceSeq)}".`);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > NATIVE_SWARM_MAX_BOARD_READ) {
      throw new RangeError(`Invalid native swarm board limit "${String(limit)}".`);
    }
    if (sinceSeq >= this.sequence) return [];
    const firstCached = this.cache[0]?.seq;
    if (firstCached !== undefined && firstCached <= sinceSeq + 1) {
      return this.cache.filter((message) => message.seq > sinceSeq).slice(0, limit);
    }
    return readMessagesSync(this.filePath, this.maxBytes)
      .filter((message) => message.seq > sinceSeq)
      .slice(0, limit);
  }

  readTail(limit = 200): BoardMessage[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > NATIVE_SWARM_MAX_BOARD_READ) {
      throw new RangeError(`Invalid native swarm board limit "${String(limit)}".`);
    }
    if (this.cache.length > 0 && this.cache.length >= limit && this.cache[this.cache.length - 1]?.seq === this.sequence) {
      return this.cache.slice(-limit);
    }
    return readMessagesSync(this.filePath, this.maxBytes).slice(-limit);
  }
}

