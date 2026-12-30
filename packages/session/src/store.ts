import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_ATOMIC_DIR_MODE,
  DEFAULT_ATOMIC_FILE_MODE,
  backendKey,
  ensurePrivateDir,
  readFileSafeBounded,
  readJsonSafe,
  sessionsDir,
  writeJsonAtomic,
} from "@ringko-ai/configs";
import type {
  CreateSessionInput,
  SessionEvent,
  SessionEventInput,
  SessionMessage,
  SessionMeta,
  SessionSnapshot,
  SessionStoreOptions,
  SessionToolCall,
  UpdateSessionMetaInput,
} from "./types.ts";

export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MAX_SESSION_EVENT_BYTES = 1024 * 1024;
export const MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024;

const META_FILE_NAME = "meta.json";
const EVENTS_FILE_NAME = "events.jsonl";

function isErrnoCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function validateSessionId(id: string): string {
  if (typeof id !== "string" || id.length === 0) {
    throw new RangeError("Session id must be a non-empty string.");
  }
  if (id.includes("\0") || id.includes("/") || id.includes("\\") || id.includes("..")) {
    throw new RangeError(`Invalid session id "${id}": disallowed path characters.`);
  }
  if (!SESSION_ID_PATTERN.test(id)) {
    throw new RangeError(`Invalid session id "${id}".`);
  }
  return id;
}

function resolveContainedSessionDir(workspaceDir: string, id: string): string {
  const safeId = validateSessionId(id);
  const candidate = resolve(workspaceDir, safeId);
  const rel = relative(workspaceDir, candidate);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
    throw new RangeError(`Session id "${id}" escapes workspace session directory.`);
  }
  return candidate;
}

function tryChmod(targetPath: string, mode: number): void {
  try {
    chmodSync(targetPath, mode);
  } catch {
    // Best effort: Windows filesystems may not enforce POSIX mode bits.
  }
}

function generateSessionId(): string {
  return `sess_${Date.now()}_${randomBytes(6).toString("hex")}`;
}

function parseToolCalls(raw: unknown): SessionToolCall[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("Invalid session event: toolCalls must be an array.");
  }
  return raw.map((item) => {
    if (
      !isPlainObject(item)
      || typeof item.id !== "string"
      || typeof item.name !== "string"
      || typeof item.arguments !== "string"
    ) {
      throw new Error("Invalid session event: malformed tool call entry.");
    }
    return { id: item.id, name: item.name, arguments: item.arguments };
  });
}

function parseSessionEvent(raw: unknown): SessionEvent {
  if (!isPlainObject(raw)) {
    throw new Error("Session event must be a JSON object.");
  }
  if (typeof raw.seq !== "number" || !Number.isInteger(raw.seq) || raw.seq <= 0) {
    throw new Error("Session event has invalid seq.");
  }
  if (typeof raw.timestamp !== "number" || !Number.isFinite(raw.timestamp)) {
    throw new Error("Session event has invalid timestamp.");
  }
  const base = { seq: raw.seq, timestamp: raw.timestamp };

  switch (raw.type) {
    case "user":
      if (typeof raw.content !== "string") {
        throw new Error("Session user event requires string content.");
      }
      return { ...base, type: "user", content: raw.content };
    case "assistant": {
      if (typeof raw.content !== "string") {
        throw new Error("Session assistant event requires string content.");
      }
      if (raw.reasoningContent !== undefined && typeof raw.reasoningContent !== "string") {
        throw new Error("Session assistant event reasoningContent must be a string.");
      }
      const toolCalls = parseToolCalls(raw.toolCalls);
      return {
        ...base,
        type: "assistant",
        content: raw.content,
        ...(raw.reasoningContent !== undefined ? { reasoningContent: raw.reasoningContent } : {}),
        ...(toolCalls !== undefined ? { toolCalls } : {}),
      };
    }
    case "tool_call":
      if (
        typeof raw.toolCallId !== "string"
        || typeof raw.toolName !== "string"
        || typeof raw.arguments !== "string"
      ) {
        throw new Error("Session tool_call event has invalid fields.");
      }
      return {
        ...base,
        type: "tool_call",
        toolCallId: raw.toolCallId,
        toolName: raw.toolName,
        arguments: raw.arguments,
      };
    case "tool_result":
      if (
        typeof raw.toolCallId !== "string"
        || typeof raw.toolName !== "string"
        || typeof raw.content !== "string"
      ) {
        throw new Error("Session tool_result event has invalid fields.");
      }
      if (raw.isError !== undefined && typeof raw.isError !== "boolean") {
        throw new Error("Session tool_result event isError must be a boolean.");
      }
      return {
        ...base,
        type: "tool_result",
        toolCallId: raw.toolCallId,
        toolName: raw.toolName,
        content: raw.content,
        ...(raw.isError !== undefined ? { isError: raw.isError } : {}),
      };
    case "system":
      if (typeof raw.content !== "string") {
        throw new Error("Session system event requires string content.");
      }
      return { ...base, type: "system", content: raw.content };
    case "model_change":
      if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
        throw new Error("Session model_change event requires non-empty model.");
      }
      return { ...base, type: "model_change", model: raw.model };
    case "compaction":
      if (
        typeof raw.summary !== "string"
        || typeof raw.compactedUpToSeq !== "number"
        || !Number.isInteger(raw.compactedUpToSeq)
        || raw.compactedUpToSeq < 0
      ) {
        throw new Error("Session compaction event has invalid fields.");
      }
      return {
        ...base,
        type: "compaction",
        summary: raw.summary,
        compactedUpToSeq: raw.compactedUpToSeq,
      };
    default:
      throw new Error(`Unknown session event type "${String(raw.type)}".`);
  }
}

function parseSessionMeta(raw: unknown): SessionMeta {
  if (!isPlainObject(raw)) {
    throw new Error("Session metadata is corrupt: root value must be an object.");
  }
  if (typeof raw.id !== "string") {
    throw new Error("Session metadata is corrupt: missing id.");
  }
  const id = validateSessionId(raw.id);
  if (
    typeof raw.createdAt !== "number"
    || !Number.isFinite(raw.createdAt)
    || typeof raw.updatedAt !== "number"
    || !Number.isFinite(raw.updatedAt)
  ) {
    throw new Error("Session metadata is corrupt: invalid timestamps.");
  }
  if (typeof raw.workspace !== "string" || raw.workspace.length === 0) {
    throw new Error("Session metadata is corrupt: invalid workspace.");
  }
  if (raw.title !== null && typeof raw.title !== "string") {
    throw new Error("Session metadata is corrupt: invalid title.");
  }
  if (raw.model !== null && typeof raw.model !== "string") {
    throw new Error("Session metadata is corrupt: invalid model.");
  }
  if (raw.mode !== null && typeof raw.mode !== "string") {
    throw new Error("Session metadata is corrupt: invalid mode.");
  }
  if (raw.workflow !== null && typeof raw.workflow !== "string") {
    throw new Error("Session metadata is corrupt: invalid workflow.");
  }
  if (typeof raw.archived !== "boolean") {
    throw new Error("Session metadata is corrupt: invalid archived flag.");
  }
  if (typeof raw.eventCount !== "number" || !Number.isInteger(raw.eventCount) || raw.eventCount < 0) {
    throw new Error("Session metadata is corrupt: invalid eventCount.");
  }

  return {
    id,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    workspace: raw.workspace,
    title: raw.title,
    model: raw.model,
    mode: raw.mode,
    workflow: raw.workflow,
    archived: raw.archived,
    eventCount: raw.eventCount,
  };
}

function appendLineSync(filePath: string, line: string): void {
  const payload = Buffer.from(line, "utf8");
  if (payload.byteLength > MAX_SESSION_EVENT_BYTES) {
    throw new RangeError(
      `Session event exceeds maximum allowed size of ${MAX_SESSION_EVENT_BYTES} bytes.`,
    );
  }
  const flags =
    fsConstants.O_WRONLY
    | fsConstants.O_CREAT
    | fsConstants.O_APPEND
    | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags, DEFAULT_ATOMIC_FILE_MODE);
  try {
    let offset = 0;
    while (offset < payload.byteLength) {
      const written = writeSync(fd, payload, offset, payload.byteLength - offset);
      if (written <= 0) {
        throw new Error("Short write while appending session event.");
      }
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  tryChmod(filePath, DEFAULT_ATOMIC_FILE_MODE);
}

/**
 * Reconstruct the active message history from session events.
 * When compaction events are present, replay begins from the latest compaction
 * summary while preserving the latest system message emitted before compaction.
 */
export function replayMessages(events: readonly SessionEvent[]): SessionMessage[] {
  let lastCompactionIdx = -1;
  for (let i = 0; i < events.length; i += 1) {
    if (events[i]?.type === "compaction") {
      lastCompactionIdx = i;
    }
  }

  const messages: SessionMessage[] = [];
  let startIdx = 0;

  if (lastCompactionIdx >= 0) {
    let preservedSystem: string | undefined;
    for (let i = 0; i < lastCompactionIdx; i += 1) {
      const event = events[i];
      if (event?.type === "system") {
        preservedSystem = event.content;
      }
    }
    if (preservedSystem !== undefined) {
      messages.push({ role: "system", content: preservedSystem });
    }
    const compaction = events[lastCompactionIdx];
    if (compaction && compaction.type === "compaction") {
      messages.push({
        role: "user",
        content: `[Compacted context]\n${compaction.summary}`,
      });
    }
    startIdx = lastCompactionIdx + 1;
  }

  for (let i = startIdx; i < events.length; i += 1) {
    const event = events[i];
    if (!event) {
      continue;
    }
    switch (event.type) {
      case "system":
        messages.push({ role: "system", content: event.content });
        break;
      case "user":
        messages.push({ role: "user", content: event.content });
        break;
      case "assistant":
        messages.push({
          role: "assistant",
          content: event.content,
          ...(event.reasoningContent !== undefined ? { reasoningContent: event.reasoningContent } : {}),
          ...(event.toolCalls !== undefined ? { toolCalls: [...event.toolCalls] } : {}),
        });
        break;
      case "tool_call": {
        const call: SessionToolCall = {
          id: event.toolCallId,
          name: event.toolName,
          arguments: event.arguments,
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === "assistant") {
          const existingCalls = prev.toolCalls ?? [];
          if (!existingCalls.some((item) => item.id === call.id)) {
            messages[messages.length - 1] = {
              ...prev,
              toolCalls: [...existingCalls, call],
            };
          }
        } else {
          messages.push({
            role: "assistant",
            content: "",
            toolCalls: [call],
          });
        }
        break;
      }
      case "tool_result":
        messages.push({
          role: "tool",
          content: event.content,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
        });
        break;
      case "model_change":
      case "compaction":
        break;
    }
  }

  return messages;
}

export class SessionStore {
  readonly workspace: string;
  readonly workspaceKey: string;
  readonly workspaceDir: string;

  constructor(options: SessionStoreOptions) {
    if (typeof options.workspace !== "string" || options.workspace.trim().length === 0) {
      throw new RangeError("SessionStore workspace must be a non-empty string.");
    }
    this.workspace = resolve(options.workspace);
    this.workspaceKey = backendKey(this.workspace);
    const baseDir = options.rootDir !== undefined
      ? resolve(options.rootDir)
      : sessionsDir(options.env ?? process.env);
    this.workspaceDir = join(baseDir, this.workspaceKey);
  }

  private sessionDir(id: string): string {
    return resolveContainedSessionDir(this.workspaceDir, id);
  }

  private metaPath(id: string): string {
    return join(this.sessionDir(id), META_FILE_NAME);
  }

  private eventsPath(id: string): string {
    return join(this.sessionDir(id), EVENTS_FILE_NAME);
  }

  create(input: CreateSessionInput = {}): SessionMeta {
    const id = input.id !== undefined ? validateSessionId(input.id) : generateSessionId();
    const dir = this.sessionDir(id);
    ensurePrivateDir(this.workspaceDir, DEFAULT_ATOMIC_DIR_MODE);
    try {
      mkdirSync(dir, { mode: DEFAULT_ATOMIC_DIR_MODE });
    } catch (error) {
      if (isErrnoCode(error, ["EEXIST"])) {
        throw new Error(`Session "${id}" already exists.`);
      }
      throw error;
    }
    tryChmod(dir, DEFAULT_ATOMIC_DIR_MODE);

    const now = Date.now();
    const meta: SessionMeta = {
      id,
      createdAt: now,
      updatedAt: now,
      workspace: this.workspace,
      title: input.title ?? null,
      model: input.model ?? null,
      mode: input.mode ?? null,
      workflow: input.workflow ?? null,
      archived: false,
      eventCount: 0,
    };

    try {
      writeJsonAtomic(join(dir, META_FILE_NAME), meta, DEFAULT_ATOMIC_FILE_MODE);
      const eventsFile = join(dir, EVENTS_FILE_NAME);
      const fd = openSync(
        eventsFile,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
        DEFAULT_ATOMIC_FILE_MODE,
      );
      closeSync(fd);
      tryChmod(eventsFile, DEFAULT_ATOMIC_FILE_MODE);
      return meta;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Absolute directory for a session. The id is validated exactly as it is for
   * every other session operation, so callers can safely keep auxiliary state
   * (for example a native swarm) next to the session events.
   */
  directory(id: string): string {
    return this.sessionDir(id);
  }

  getMeta(id: string): SessionMeta | undefined {
    const raw = readJsonSafe(this.metaPath(id));
    if (raw === undefined) {
      return undefined;
    }
    return parseSessionMeta(raw);
  }

  updateMeta(id: string, patch: UpdateSessionMetaInput): SessionMeta {
    const current = this.getMeta(id);
    if (!current) {
      throw new Error(`Session "${id}" not found.`);
    }
    const updated: SessionMeta = {
      ...current,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.workflow !== undefined ? { workflow: patch.workflow } : {}),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
      updatedAt: Date.now(),
    };
    writeJsonAtomic(this.metaPath(id), updated, DEFAULT_ATOMIC_FILE_MODE);
    return updated;
  }

  append(id: string, eventInput: SessionEventInput): SessionEvent {
    const current = this.getMeta(id);
    if (!current) {
      throw new Error(`Session "${id}" not found.`);
    }
    const seq = current.eventCount + 1;
    const timestamp = eventInput.timestamp ?? Date.now();
    const candidate = { ...eventInput, seq, timestamp };
    const validated = parseSessionEvent(candidate);
    const line = `${JSON.stringify(validated)}\n`;

    appendLineSync(this.eventsPath(id), line);

    const updated: SessionMeta = {
      ...current,
      eventCount: seq,
      updatedAt: timestamp,
      ...(validated.type === "model_change" ? { model: validated.model } : {}),
    };
    writeJsonAtomic(this.metaPath(id), updated, DEFAULT_ATOMIC_FILE_MODE);
    return validated;
  }

  readEvents(id: string): SessionEvent[] {
    const filePath = this.eventsPath(id);
    const buffer = readFileSafeBounded(filePath, MAX_SESSION_FILE_BYTES);
    if (buffer === undefined) {
      return [];
    }
    const text = buffer.toString("utf8");
    const lines = text.split(/\r?\n/);
    const events: SessionEvent[] = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) {
        continue;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(line) as unknown;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Corrupt JSONL in session "${id}" at line ${i + 1}: ${reason}`);
      }
      try {
        events.push(parseSessionEvent(raw));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid event in session "${id}" at line ${i + 1}: ${reason}`);
      }
    }
    return events;
  }

  snapshot(id: string): SessionSnapshot {
    const meta = this.getMeta(id);
    if (!meta) {
      throw new Error(`Session "${id}" not found.`);
    }
    const events = this.readEvents(id);
    return {
      meta,
      events,
      messages: replayMessages(events),
    };
  }

  list(options?: { includeArchived?: boolean }): SessionMeta[] {
    const includeArchived = options?.includeArchived === true;
    let entries: string[];
    try {
      entries = readdirSync(this.workspaceDir);
    } catch (error) {
      if (isErrnoCode(error, ["ENOENT"])) {
        return [];
      }
      throw error;
    }

    const sessions: SessionMeta[] = [];
    for (const entry of entries) {
      if (!SESSION_ID_PATTERN.test(entry) || entry.includes("..")) {
        continue;
      }
      const meta = this.getMeta(entry);
      if (!meta) {
        continue;
      }
      if (!includeArchived && meta.archived) {
        continue;
      }
      sessions.push(meta);
    }

    sessions.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) {
        return b.updatedAt - a.updatedAt;
      }
      return a.id.localeCompare(b.id);
    });
    return sessions;
  }

  delete(id: string): boolean {
    const dir = this.sessionDir(id);
    if (!existsSync(dir)) {
      return false;
    }
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
}
