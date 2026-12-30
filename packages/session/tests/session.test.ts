import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_SESSION_EVENT_BYTES,
  SessionStore,
  replayMessages,
} from "../index.ts";

const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "rin-session-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SessionStore lifecycle", () => {
  it("creates, appends, reads, updates, archives, lists, and deletes sessions", () => {
    const rootDir = createTempRoot();
    const workspace = join(rootDir, "workspace-a");
    const store = new SessionStore({ workspace, rootDir });

    const created = store.create({
      id: "session-001",
      title: "Initial",
      model: "openai/gpt-5",
      mode: "agent",
      workflow: "auto",
    });
    expect(created.eventCount).toBe(0);
    expect(created.archived).toBe(false);

    store.append(created.id, { type: "system", content: "You are helpful." });
    store.append(created.id, { type: "user", content: "Hello" });
    store.append(created.id, { type: "assistant", content: "Calling tool" });
    store.append(created.id, {
      type: "tool_call",
      toolCallId: "tc-1",
      toolName: "read_file",
      arguments: "{\"path\":\"README.md\"}",
    });
    store.append(created.id, {
      type: "tool_result",
      toolCallId: "tc-1",
      toolName: "read_file",
      content: "file contents",
    });
    store.append(created.id, { type: "model_change", model: "deepseek/deepseek-chat" });
    store.append(created.id, { type: "assistant", content: "Done." });

    const snap = store.snapshot(created.id);
    expect(snap.meta.eventCount).toBe(7);
    expect(snap.meta.model).toBe("deepseek/deepseek-chat");
    expect(snap.events.length).toBe(7);
    expect(snap.messages).toEqual([
      { role: "system", content: "You are helpful." },
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: "Calling tool",
        toolCalls: [
          { id: "tc-1", name: "read_file", arguments: "{\"path\":\"README.md\"}" },
        ],
      },
      {
        role: "tool",
        content: "file contents",
        toolCallId: "tc-1",
        toolName: "read_file",
      },
      { role: "assistant", content: "Done." },
    ]);

    const second = store.create({ id: "session-002", title: "Second" });
    const updated = store.updateMeta(created.id, { title: "Renamed", archived: true });
    expect(updated.title).toBe("Renamed");
    expect(updated.archived).toBe(true);

    expect(store.list().map((m) => m.id)).toEqual([second.id]);
    expect(store.list({ includeArchived: true }).map((m) => m.id).sort()).toEqual([
      "session-001",
      "session-002",
    ]);

    expect(store.delete(created.id)).toBe(true);
    expect(store.delete(created.id)).toBe(false);
    expect(store.getMeta(created.id)).toBeUndefined();
  });

  it("exposes a validated directory for auxiliary session state", () => {
    const rootDir = createTempRoot();
    const store = new SessionStore({ workspace: join(rootDir, "ws"), rootDir });
    const meta = store.create({ id: "session-dir" });

    expect(store.directory(meta.id)).toBe(join(store.workspaceDir, meta.id));
    expect(store.directory("session-dir").startsWith(store.workspaceDir)).toBe(true);
    expect(() => store.directory("../escape")).toThrow(RangeError);
    expect(() => store.directory("a/b")).toThrow(RangeError);
  });

  it("isolates sessions per workspace", () => {
    const rootDir = createTempRoot();
    const storeA = new SessionStore({ workspace: join(rootDir, "ws-a"), rootDir });
    const storeB = new SessionStore({ workspace: join(rootDir, "ws-b"), rootDir });

    storeA.create({ id: "shared-name", title: "A" });
    storeB.create({ id: "shared-name", title: "B" });

    expect(storeA.getMeta("shared-name")?.title).toBe("A");
    expect(storeB.getMeta("shared-name")?.title).toBe("B");
    expect(storeA.list().length).toBe(1);
    expect(storeB.list().length).toBe(1);
  });

  it("rejects path traversal and malformed session IDs", () => {
    const rootDir = createTempRoot();
    const store = new SessionStore({ workspace: join(rootDir, "ws"), rootDir });

    const maliciousIds = [
      "",
      "..",
      "../escape",
      "a/../b",
      "a/b",
      "a\\b",
      ".hidden",
      "bad\0id",
      "x".repeat(129),
    ];

    for (const id of maliciousIds) {
      expect(() => store.create({ id })).toThrow(RangeError);
      expect(() => store.getMeta(id)).toThrow(RangeError);
      expect(() => store.delete(id)).toThrow(RangeError);
    }
  });

  it("replays from latest compaction boundary while preserving system message", () => {
    const messages = replayMessages([
      { seq: 1, timestamp: 1, type: "system", content: "Base system prompt" },
      { seq: 2, timestamp: 2, type: "user", content: "Old question" },
      { seq: 3, timestamp: 3, type: "assistant", content: "Old answer" },
      {
        seq: 4,
        timestamp: 4,
        type: "compaction",
        summary: "User asked old question; answered.",
        compactedUpToSeq: 3,
      },
      { seq: 5, timestamp: 5, type: "user", content: "Follow-up" },
      { seq: 6, timestamp: 6, type: "assistant", content: "Follow-up answer" },
    ]);

    expect(messages).toEqual([
      { role: "system", content: "Base system prompt" },
      { role: "user", content: "[Compacted context]\nUser asked old question; answered." },
      { role: "user", content: "Follow-up" },
      { role: "assistant", content: "Follow-up answer" },
    ]);
  });

  it("rejects oversized events and fails closed on corrupt JSONL", () => {
    const rootDir = createTempRoot();
    const store = new SessionStore({ workspace: join(rootDir, "ws"), rootDir });
    const meta = store.create({ id: "corrupt-check" });

    expect(() =>
      store.append(meta.id, { type: "user", content: "a".repeat(MAX_SESSION_EVENT_BYTES + 1) }),
    ).toThrow(RangeError);

    const eventsFile = join(store.workspaceDir, meta.id, "events.jsonl");
    appendFileSync(eventsFile, "{not json\n", "utf8");
    expect(() => store.readEvents(meta.id)).toThrow(/Corrupt JSONL/i);
  });
});
