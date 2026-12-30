import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "@ringko-ai/configs";
import {
  BUILTIN_ROLE_PRESETS,
  BUILTIN_WORKFLOWS,
  MAX_BOARD_MESSAGES,
  SwarmMessageBoard,
  SwarmRoster,
  SwarmRouter,
  WorkflowRegistry,
  getBuiltinRolePreset,
  isValidWorkerName,
  parseMentions,
  type BoardMessage,
  type WorkflowDefinition,
} from "../index.ts";

const PROVIDERS: readonly ProviderConfig[] = [
  {
    name: "openai",
    type: "openai-compatible",
    enabled: true,
    models: [{ id: "gpt-4o" }],
  },
  {
    name: "disabled-ai",
    type: "openai-compatible",
    enabled: false,
    models: [{ id: "hidden-1" }],
  },
];

describe("SwarmRoster", () => {
  test("validates worker names and rejects reserved names", () => {
    expect(isValidWorkerName("explorer")).toBe(true);
    expect(isValidWorkerName("coder_1")).toBe(true);
    expect(isValidWorkerName("a".repeat(24))).toBe(true);

    expect(isValidWorkerName("all")).toBe(false);
    expect(isValidWorkerName("coordinator")).toBe(false);
    expect(isValidWorkerName("Explorer")).toBe(false);
    expect(isValidWorkerName("-lead")).toBe(false);
    expect(isValidWorkerName("a".repeat(25))).toBe(false);
    expect(isValidWorkerName("")).toBe(false);
  });

  test("resolves models strictly without silent fallback", () => {
    const roster = new SwarmRoster(PROVIDERS);
    const worker = roster.add({
      name: "coder",
      role: "coder",
      model: "OpenAI/gpt-4o",
    });
    expect(worker.model).toEqual({
      provider: "openai",
      model: "gpt-4o",
      selector: "openai/gpt-4o",
    });

    expect(() =>
      roster.add({ name: "bad1", role: "coder", model: "missing/gpt-4o" }),
    ).toThrow(RangeError);
    expect(() =>
      roster.add({ name: "bad2", role: "coder", model: "disabled-ai/hidden-1" }),
    ).toThrow(RangeError);
    expect(() =>
      roster.add({ name: "bad3", role: "coder", model: "openai/unknown" }),
    ).toThrow(RangeError);
    expect(() =>
      roster.add({ name: "bad4", role: "coder", model: "gpt-4o" }),
    ).toThrow(RangeError);
  });

  test("rejects duplicate workers and parses selector without providers", () => {
    const roster = new SwarmRoster();
    const added = roster.add({
      name: "reviewer",
      role: "reviewer",
      model: "anthropic/claude-3-5-sonnet",
    });
    expect(added.model?.provider).toBe("anthropic");
    expect(() => roster.add({ name: "reviewer", role: "reviewer" })).toThrow(RangeError);
    expect(roster.setState("reviewer", "working").state).toBe("working");
    expect(roster.recordTurn("reviewer").turns).toBe(1);
    expect(roster.remove("reviewer")).toBe(true);
    expect(roster.get("reviewer")).toBeUndefined();
  });
});

describe("SwarmMessageBoard", () => {
  test("parses @name and @all mentions case-insensitively and ignores emails", () => {
    const parsed = parseMentions(
      "Ping @Explorer and @CODER, cc @all, ignore user@example.com and @explorer again",
    );
    expect(parsed.targets).toEqual(["explorer", "coder"]);
    expect(parsed.broadcast).toBe(true);
  });

  test("uses copy-then-invoke subscriber pattern safely", () => {
    const board = new SwarmMessageBoard();
    const received: string[] = [];

    let unsubscribeSecond: () => void = () => {};
    board.subscribe((msg) => {
      received.push(`first:${msg.id}`);
      unsubscribeSecond();
      board.subscribe((nextMsg) => {
        received.push(`late:${nextMsg.id}`);
      });
    });
    unsubscribeSecond = board.subscribe((msg) => {
      received.push(`second:${msg.id}`);
    });

    board.post({ from: "coordinator", content: "@coder start task" });
    expect(received).toEqual(["first:msg-1", "second:msg-1"]);

    board.post({ from: "coordinator", content: "@coder follow up" });
    expect(received).toEqual([
      "first:msg-1",
      "second:msg-1",
      "first:msg-2",
      "late:msg-2",
    ]);
  });

  test("filters messagesFor and caps history at MAX_BOARD_MESSAGES", () => {
    const board = new SwarmMessageBoard();
    for (let i = 0; i < MAX_BOARD_MESSAGES + 5; i += 1) {
      board.post({ from: "coordinator", content: `@coder item ${i}` });
    }
    expect(board.history().length).toBe(MAX_BOARD_MESSAGES);
    expect(board.history(2).length).toBe(2);
    expect(board.messagesFor("explorer").length).toBe(0);
    board.post({ from: "coordinator", content: "@all status check" });
    expect(board.messagesFor("explorer").length).toBe(1);
  });
});

describe("SwarmRouter", () => {
  test("routes mentions and @all while avoiding self-routing loops", async () => {
    const roster = new SwarmRoster();
    const board = new SwarmMessageBoard();
    const router = new SwarmRouter(roster, board, { maxDepth: 2, maxTurns: 3 });

    roster.add({ name: "explorer", role: "explorer" });
    roster.add({ name: "coder", role: "coder" });
    roster.add({ name: "stopped-one", role: "reviewer", state: "stopped" });

    const receivedBy: string[] = [];
    const message = board.post({ from: "explorer", content: "@all please review" });
    const result = await router.dispatch(message, async (target) => {
      receivedBy.push(target.name);
      expect(roster.get(target.name)?.state).toBe("working");
    });

    expect(receivedBy).toEqual(["coder"]);
    expect(result.delivered).toEqual(["coder"]);
    expect(result.skipped.map((entry) => entry.name)).toContain("explorer");
    expect(result.skipped.map((entry) => entry.name)).toContain("stopped-one");
    expect(roster.get("coder")?.state).toBe("waiting");
    expect(roster.get("coder")?.turns).toBe(1);
  });

  test("enforces maxDepth and maxTurns guardrails", async () => {
    const roster = new SwarmRoster();
    const board = new SwarmMessageBoard();
    const router = new SwarmRouter(roster, board, { maxDepth: 1, maxTurns: 1 });

    roster.add({ name: "coder", role: "coder" });

    const calls: BoardMessage[] = [];
    const tooDeep = board.post({ from: "coordinator", content: "@coder too deep", depth: 2 });
    const deepResult = await router.dispatch(tooDeep, async (_target, msg) => {
      calls.push(msg);
    });
    expect(calls.length).toBe(0);
    expect(deepResult.delivered.length).toBe(0);
    expect(deepResult.skipped[0]?.reason).toContain("maxDepth");

    const okMsg = board.post({ from: "coordinator", content: "@coder turn 1", depth: 1 });
    const okResult = await router.dispatch(okMsg, async (_target, msg) => {
      calls.push(msg);
    });
    expect(okResult.delivered).toEqual(["coder"]);

    const overTurnMsg = board.post({ from: "coordinator", content: "@coder turn 2", depth: 1 });
    const overTurnResult = await router.dispatch(overTurnMsg, async (_target, msg) => {
      calls.push(msg);
    });
    expect(calls.length).toBe(1);
    expect(overTurnResult.skipped[0]?.reason).toContain("maxTurns");
  });

  test("transitions failing worker to failed and honors AbortSignal", async () => {
    const roster = new SwarmRoster();
    const board = new SwarmMessageBoard();
    const router = new SwarmRouter(roster, board);
    const controller = new AbortController();

    roster.add({ name: "first", role: "coder" });
    roster.add({ name: "second", role: "reviewer" });

    const msg = board.post({ from: "coordinator", content: "@first @second go" });
    const result = await router.dispatch(
      msg,
      async (target) => {
        if (target.name === "first") {
          controller.abort();
          throw new Error("handler crashed");
        }
      },
      { signal: controller.signal },
    );

    expect(result.aborted).toBe(true);
    expect(result.failed).toEqual([{ name: "first", error: "handler crashed" }]);
    expect(result.skipped).toEqual([{ name: "second", reason: "Dispatch cancelled." }]);
    expect(roster.get("first")?.state).toBe("failed");
    expect(roster.get("second")?.state).toBe("idle");
  });
});

describe("WorkflowRegistry presets", () => {
  test("preloads built-in agent, swarm, review, and specialist sub-swarm presets with no provider field on roles", () => {
    const registry = new WorkflowRegistry();
    expect(registry.list().map((wf) => wf.id)).toEqual([
      "agent",
      "swarm",
      "review",
      "explore",
      "architect",
      "frontend",
      "backend",
      "tester",
      "orchestrator",
    ]);

    const swarm = registry.get("swarm");
    expect(swarm).toBeDefined();
    expect(swarm?.roles.map((role) => role.name)).toEqual(["explorer", "coder", "reviewer"]);

    const orchestrator = registry.get("orchestrator");
    expect(orchestrator).toBeDefined();
    expect(orchestrator?.roles.map((role) => role.name)).toEqual([
      "explorer",
      "architect",
      "frontend",
      "backend",
      "tester",
      "reviewer",
    ]);

    for (const workflow of BUILTIN_WORKFLOWS) {
      for (const role of workflow.roles) {
        expect(Object.prototype.hasOwnProperty.call(role, "provider")).toBe(false);
      }
    }
  });

  test("resolves built-in role presets by canonical name and alias", () => {
    expect(getBuiltinRolePreset("explorer")?.capabilities).toEqual(["read"]);
    expect(getBuiltinRolePreset("EXPLORE")?.name).toBe("explorer");
    expect(getBuiltinRolePreset("architect")?.capabilities).toEqual(["read"]);
    expect(getBuiltinRolePreset("frontend")?.capabilities).toEqual(["read", "write", "execute"]);
    expect(getBuiltinRolePreset("backend")?.capabilities).toEqual(["read", "write", "execute"]);
    expect(getBuiltinRolePreset("test")?.name).toBe("tester");
    expect(getBuiltinRolePreset("review")?.name).toBe("reviewer");
    expect(getBuiltinRolePreset("   ")).toBeUndefined();
    expect(getBuiltinRolePreset("unknown-role")).toBeUndefined();

    for (const role of Object.values(BUILTIN_ROLE_PRESETS)) {
      expect(Object.prototype.hasOwnProperty.call(role, "provider")).toBe(false);
    }
  });

  test("rejects custom workflow role declaring a separate provider field", () => {
    const registry = new WorkflowRegistry();
    const invalidWorkflow = {
      id: "custom-bad",
      label: "Bad",
      description: "Invalid provider field test",
      maxTurns: 4,
      maxDepth: 1,
      roles: [
        {
          name: "worker",
          description: "Bad role",
          provider: "openai",
          model: "openai/gpt-4o",
          systemPrompt: "hi",
          capabilities: ["read"],
        },
      ],
    } as unknown as WorkflowDefinition;

    expect(() => registry.register(invalidWorkflow)).toThrow(/provider/);
  });
});
