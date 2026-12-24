import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "@ringko-ai/session";
import { forkSessionCopy, loadSessionTranscript } from "../index.ts";

function withStore(run: (store: SessionStore, workspace: string) => void): void {
  const workspace = mkdtempSync(join(tmpdir(), "rin-session-actions-"));
  const rootDir = mkdtempSync(join(tmpdir(), "rin-session-store-"));
  try {
    run(new SessionStore({ workspace, rootDir }), workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(rootDir, { recursive: true, force: true });
  }
}

describe("session actions", () => {
  it("restores visible items, prompt history and title from persisted events", () => {
    withStore((store) => {
      const created = store.create({ title: "Fix tests", model: "local/mock" });
      store.append(created.id, { type: "user", content: "please fix" });
      store.append(created.id, {
        type: "tool_call",
        toolCallId: "c1",
        toolName: "file_read",
        arguments: JSON.stringify({ path: "a.ts" }),
      });
      store.append(created.id, {
        type: "tool_result",
        toolCallId: "c1",
        toolName: "file_read",
        content: "content",
      });
      store.append(created.id, { type: "assistant", content: "fixed" });

      const restored = loadSessionTranscript(store, created.id);
      expect(restored.title).toBe("Fix tests");
      expect(restored.history).toEqual(["please fix"]);
      expect(restored.items.map((item) => item.kind)).toEqual([
        "user",
        "tool",
        "assistant",
      ]);
      expect(restored.items[1]!.text).toBe("content");
      expect(restored.items.every((item) => item.runStatus === "completed")).toBe(true);
    });
  });

  it("rejects unknown sessions", () => {
    withStore((store) => {
      expect(() => loadSessionTranscript(store, "missing")).toThrow(/not found/);
    });
  });

  it("forks a session into an independent copy with the same events", () => {
    withStore((store) => {
      const source = store.create({ title: "Original", model: "local/mock", mode: "agent" });
      store.append(source.id, { type: "user", content: "one" });
      store.append(source.id, { type: "assistant", content: "two" });
      const child = forkSessionCopy(store, source.id);
      expect(child).not.toBe(source.id);
      expect(store.readEvents(child).map((event) => event.type)).toEqual(["user", "assistant"]);
      store.append(child, { type: "user", content: "only child" });
      expect(store.readEvents(source.id)).toHaveLength(2);
      expect(store.getMeta(child)?.title).toBe("Original");
      expect(store.getMeta(child)?.model).toBe("local/mock");
    });
  });
});
