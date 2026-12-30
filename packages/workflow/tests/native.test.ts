import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NATIVE_SWARM_MAX_BRIEF,
  NATIVE_SWARM_MAX_MEMBERS,
  NATIVE_SWARM_MEMBER_STATUSES,
  NATIVE_SWARM_VERSION,
  NativeSwarmBoard,
  NativeSwarmStore,
  SwarmMessageBoard,
  countMemberStatuses,
  createBoardMessage,
  createNativeSwarmOverview,
  patchMember,
  validateNativeSwarmOverview,
  validateNativeSwarmOverviewDraft,
  type NativeSwarmMember,
  type NativeSwarmMeta,
  type NativeSwarmRoster,
} from "../index.ts";

const tempDirs: string[] = [];

function createTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "rin-native-swarm-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const COORDINATOR_SESSION = "sess-coordinator";

function createMember(overrides: Partial<NativeSwarmMember> = {}): NativeSwarmMember {
  const workspace = overrides.workspace ?? process.cwd();
  return {
    name: "coder",
    role: "worker",
    roleKind: "worker",
    sessionId: "sess-worker-1",
    brief: "Fix the failing parser test.",
    model: "local/mock-model",
    capabilities: ["read", "write", "execute"],
    workspaceMode: "inherit",
    workspace,
    workspaceOwned: false,
    wakeMode: "mentions",
    status: "waiting",
    lastReadSeq: 0,
    lastPostSeq: 0,
    postCount: 0,
    turns: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function createMeta(workspace = process.cwd(), overrides: Partial<NativeSwarmMeta> = {}): NativeSwarmMeta {
  return {
    version: NATIVE_SWARM_VERSION,
    coordinatorSessionId: COORDINATOR_SESSION,
    title: "Native swarm test",
    workspace,
    createdAt: 1,
    updatedAt: 1,
    coordinatorLastReadSeq: 0,
    ...overrides,
  };
}

function createRoster(members: readonly NativeSwarmMember[] = [createMember()]): NativeSwarmRoster {
  return { version: NATIVE_SWARM_VERSION, members };
}

function createStore(): { store: NativeSwarmStore; sessionDir: string } {
  const root = createTempRoot();
  const sessionDir = join(root, "sessions", COORDINATOR_SESSION);
  return { store: new NativeSwarmStore({ sessionDir, coordinatorSessionId: COORDINATOR_SESSION }), sessionDir };
}

describe("board message model", () => {
  test("adds sequence numbers and optional kinds to in-memory board messages", () => {
    const board = new SwarmMessageBoard();
    const first = board.post({ from: "Coordinator", content: "@coder start", kind: "brief" });
    const second = board.post({ from: "coder", content: "On it" });
    expect(first.seq).toBe(1);
    expect(first.id).toBe("msg-1");
    expect(first.kind).toBe("brief");
    expect(second.seq).toBe(2);
    expect(second.kind).toBeUndefined();
    expect(board.head).toBe(2);
    expect(createBoardMessage(7, { from: "coder", content: "done" }).seq).toBe(7);
  });

  test("rejects invalid sequences and kinds before consuming a board sequence", () => {
    expect(() => createBoardMessage(0, { from: "coder", content: "x" })).toThrow(RangeError);
    expect(() => createBoardMessage(1, { from: "coder", content: "x", kind: "bad kind!" })).toThrow(RangeError);
    const board = new SwarmMessageBoard();
    board.post({ from: "coder", content: "first" });
    expect(() => board.post({ from: "coder", content: "   " })).toThrow(RangeError);
    expect(board.post({ from: "coder", content: "second" }).seq).toBe(2);
  });
});

describe("NativeSwarmBoard", () => {
  test("persists append-only messages and restores sequence cursors", () => {
    const root = createTempRoot();
    const filePath = join(root, "board.jsonl");
    const board = new NativeSwarmBoard({ filePath });
    expect(board.head).toBe(0);
    expect(board.readTail()).toEqual([]);
    expect(board.readSince(0)).toEqual([]);

    const first = board.append({ from: "coordinator", content: "@coder own the parser", to: ["coder"], kind: "brief" });
    const second = board.append({ from: "coder", content: "Started on the parser" });
    const third = board.append({ from: "coder", content: "@coordinator [done] parser fixed" });
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(first).toMatchObject({ id: "msg-1", kind: "brief", to: ["coder"], broadcast: false });
    expect(board.readSince(1).map((message) => message.seq)).toEqual([2, 3]);
    expect(board.readSince(0, 2).map((message) => message.seq)).toEqual([1, 2]);
    expect(board.readTail(2).map((message) => message.seq)).toEqual([2, 3]);
    expect(board.readTail(1)[0]?.content).toContain("[done]");

    const reopened = new NativeSwarmBoard({ filePath });
    expect(reopened.head).toBe(3);
    expect(reopened.readSince(2).map((message) => message.seq)).toEqual([3]);
    expect(reopened.readSince(0).map((message) => message.content)).toEqual([
      "@coder own the parser",
      "Started on the parser",
      "@coordinator [done] parser fixed",
    ]);
    expect(readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(3);
  });

  test("does not advance the sequence when validation or the size limit fails", () => {
    const root = createTempRoot();
    const filePath = join(root, "board.jsonl");
    const board = new NativeSwarmBoard({ filePath });
    board.append({ from: "coder", content: "first" });
    expect(() => board.append({ from: "coder", content: "  " })).toThrow(RangeError);
    expect(board.head).toBe(1);
    expect(board.append({ from: "coder", content: "second" }).seq).toBe(2);

    const limitedPath = join(root, "limited.jsonl");
    const limited = new NativeSwarmBoard({ filePath: limitedPath, maxBytes: 1024 });
    expect(() => limited.append({ from: "coder", content: "x".repeat(2000) })).toThrow(RangeError);
    expect(limited.head).toBe(0);
    expect(limited.readTail()).toEqual([]);
  });

  test("rejects corrupt board files instead of silently dropping messages", () => {
    const root = createTempRoot();
    const filePath = join(root, "board.jsonl");
    const board = new NativeSwarmBoard({ filePath });
    board.append({ from: "coder", content: "first" });
    appendFileSync(filePath, "{not-json}\n");
    expect(() => new NativeSwarmBoard({ filePath })).toThrow("Corrupt native swarm board");

    const outOfOrder = join(root, "out-of-order.jsonl");
    writeFileSync(outOfOrder, `${JSON.stringify(createBoardMessage(2, { from: "coder", content: "second" }))}\n${JSON.stringify(createBoardMessage(1, { from: "coder", content: "first" }))}\n`);
    expect(() => new NativeSwarmBoard({ filePath: outOfOrder })).toThrow("sequence numbers must increase");

    const tampered = join(root, "tampered.jsonl");
    const original = createBoardMessage(1, { from: "coder", content: "first" });
    writeFileSync(tampered, `${JSON.stringify({ ...original, id: "msg-2" })}\n`);
    expect(() => new NativeSwarmBoard({ filePath: tampered })).toThrow("invalid message id");
  });
});

describe("NativeSwarmStore", () => {
  test("creates and reloads meta, roster, board, and overview", () => {
    const workspace = createTempRoot();
    const { store, sessionDir } = createStore();
    expect(store.exists()).toBe(false);
    expect(() => store.readMeta()).toThrow();

    const meta = createMeta(workspace);
    const member = createMember({ workspace });
    store.create(meta, createRoster([member]));
    expect(store.exists()).toBe(true);
    expect(store.readMeta()).toEqual(meta);
    expect(store.readRoster().members).toEqual([member]);
    expect(store.directory).toBe(join(sessionDir, "swarm"));

    const message = store.board.append({ from: "coordinator", content: "@coder go", to: ["coder"] });
    expect(message.seq).toBe(1);
    store.writeRoster(createRoster([patchMember(member, { status: "working", lastReadSeq: 1 })]));
    expect(store.readRoster().members[0]?.status).toBe("working");

    const context = { headSeq: 1, memberNames: new Set(["coder"]) };
    const draft = validateNativeSwarmOverviewDraft({
      headline: "Parser fix underway",
      goal: { title: "Fix parser", line: "Tests are running" },
      threads: [{ id: "t-parser", title: "Parser", members: ["coder"], state: "active" }],
      attention: [{ id: "att-review", kind: "review", title: "Review the parser diff", refs: [1] }],
    }, context);
    const overview = createNativeSwarmOverview(draft, context, 1234);
    store.writeOverview(overview, context);
    expect(store.readOverview(context)).toEqual(overview);
    expect(Number.isFinite(Date.parse(overview.updatedAt))).toBe(true);

    const fresh = new NativeSwarmStore({ sessionDir, coordinatorSessionId: COORDINATOR_SESSION });
    expect(fresh.readMeta()).toEqual(meta);
    expect(fresh.readRoster().members[0]?.name).toBe("coder");
    expect(fresh.board.head).toBe(1);
    expect(fresh.readOverview(context)?.headline).toBe("Parser fix underway");

    expect(store.remove()).toBe(true);
    expect(store.remove()).toBe(false);
  });

  test("validates coordinator ownership, versions, roster shape, and member updates", () => {
    const workspace = createTempRoot();
    const { store } = createStore();
    expect(() => store.create(createMeta(workspace, { coordinatorSessionId: "sess-other" }), createRoster())).toThrow("different coordinator");
    expect(() => store.create(createMeta(workspace), createRoster([createMember({ workspace }), createMember({ workspace })]))).toThrow("Duplicate swarm member name");
    expect(() => store.create(createMeta(workspace), createRoster([createMember({ workspace }), createMember({ workspace, name: "reviewer", sessionId: "sess-worker-1" })]))).toThrow("Duplicate swarm member session");
    expect(() => store.create(createMeta(workspace), createRoster([createMember({ workspace, model: "missing-provider-model" })]))).toThrow();
    expect(() => store.create(createMeta(workspace), createRoster([createMember({ workspace, brief: "x".repeat(NATIVE_SWARM_MAX_BRIEF + 1) })]))).toThrow();
    expect(() => store.create(createMeta(workspace), createRoster([createMember({ workspace, name: "coordinator" })]))).toThrow();

    const tooMany = Array.from({ length: NATIVE_SWARM_MAX_MEMBERS + 1 }, (_, index) =>
      createMember({ workspace, name: `worker-${index}`, sessionId: `sess-worker-${index}` }),
    );
    expect(() => store.create(createMeta(workspace), createRoster(tooMany))).toThrow("maximum");

    store.create(createMeta(workspace), createRoster([createMember({ workspace })]));
    writeFileSync(store.metaPath, JSON.stringify({ ...createMeta(workspace), version: 2 }));
    expect(() => store.readMeta()).toThrow("Unsupported native swarm version");

    const cleared = patchMember(createMember({ workspace, lastError: "quota", lastActiveAt: 5, workspaceBranch: "branch-a" }), {
      lastError: null,
      lastActiveAt: null,
      workspaceBranch: null,
      status: "stopped",
    });
    expect(cleared.lastError).toBeUndefined();
    expect(cleared.lastActiveAt).toBeUndefined();
    expect(cleared.workspaceBranch).toBeUndefined();
    expect(cleared.status).toBe("stopped");
    expect(cleared.updatedAt).toBeGreaterThan(1);
  });

  test("rejects invalid overview data and validates it against the board and roster", () => {
    const context = { headSeq: 5, memberNames: new Set(["coder"]) };
    expect(() => validateNativeSwarmOverviewDraft({ threads: [{ id: "t", title: "T", members: ["ghost"] }] }, context)).toThrow("unknown member");
    expect(() => validateNativeSwarmOverviewDraft({ attention: [{ id: "a", kind: "review", title: "Review", refs: [6] }] }, context)).toThrow("invalid board sequence");
    expect(() => validateNativeSwarmOverviewDraft({ threads: [{ id: "t", title: "One", members: ["coder"] }, { id: "t", title: "Two", members: ["coder"] }] }, context)).toThrow("Duplicate");
    expect(() => validateNativeSwarmOverviewDraft({ attention: [{ id: "a", kind: "not-a-kind", title: "Review" }] }, context)).toThrow("invalid kind");
    const valid = validateNativeSwarmOverviewDraft({ headline: "  Work is moving  " }, context);
    expect(valid.headline).toBe("Work is moving");
    const overview = createNativeSwarmOverview(valid, context);
    expect(overview).toMatchObject({ version: 1, asOfSeq: 5 });
    expect(validateNativeSwarmOverview(overview, context)).toEqual(overview);
    expect(() => validateNativeSwarmOverview({ ...overview, asOfSeq: 6 }, context)).toThrow("asOfSeq");
    expect(() => validateNativeSwarmOverview({ ...overview, updatedAt: "not-a-date" }, context)).toThrow("updatedAt");
  });

  test("counts member statuses without losing any state", () => {
    const members = NATIVE_SWARM_MEMBER_STATUSES.map((status, index) =>
      createMember({ workspace: process.cwd(), name: `worker-${index}`, sessionId: `sess-worker-${index}`, status }),
    );
    const counts = countMemberStatuses(members);
    for (const status of NATIVE_SWARM_MEMBER_STATUSES) {
      expect(counts[status]).toBe(1);
    }
  });
});
