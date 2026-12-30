import { describe, expect, test } from "bun:test";
import {
  Agent,
  CHARS_PER_TOKEN_ESTIMATE,
  DOOM_LOOP_FAILURE_THRESHOLD,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolsTokens,
  pruneMessagesToBudget,
  type AgentEvent,
  type ToolExecutor,
} from "../agent/index.ts";
import type {
  ChatMessage,
  GenerateRequest,
  GenerateResponse,
  ProviderClient,
  StreamEvent,
  ToolSpec,
} from "../providers/types.ts";

function createFakeClient(
  scripts: readonly (readonly StreamEvent[])[],
  recordedRequests: GenerateRequest[] = [],
  onStream?: (request: GenerateRequest, callIndex: number) => AsyncGenerator<StreamEvent>,
): ProviderClient {
  let callIndex = 0;
  return {
    provider: "fake",
    async generate(): Promise<GenerateResponse> {
      throw new Error("generate() should not be called by Agent.stream()");
    },
    async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
      const current = callIndex;
      callIndex += 1;
      recordedRequests.push(request);
      if (onStream !== undefined) {
        yield* onStream(request, current);
        return;
      }
      const events = scripts[current] ?? [{ type: "done", stopReason: "stop" }];
      for (const event of events) {
        yield event;
      }
    },
  };
}

describe("context token estimation and pruning", () => {
  test("estimateTextTokens rounds up using CHARS_PER_TOKEN_ESTIMATE", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("a")).toBe(1);
    expect(estimateTextTokens("abcd")).toBe(1);
    expect(estimateTextTokens("abcde")).toBe(2);
    expect(estimateTextTokens("x".repeat(CHARS_PER_TOKEN_ESTIMATE * 5 + 1))).toBe(6);
  });

  test("estimateMessageTokens and estimateToolsTokens include metadata", () => {
    const msg: ChatMessage = {
      role: "assistant",
      content: "hello world",
      reasoningContent: "thinking...",
      toolCalls: [{ id: "tc_1", name: "read_file", arguments: '{"path":"a.ts"}' }],
    };
    const tools: readonly ToolSpec[] = [
      {
        name: "read_file",
        description: "Read a file from workspace",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      },
    ];
    expect(estimateMessageTokens(msg)).toBeGreaterThan(estimateTextTokens(msg.content));
    expect(estimateToolsTokens([])).toBe(0);
    expect(estimateToolsTokens(tools)).toBeGreaterThan(estimateTextTokens(tools[0]!.name));
  });

  test("pruneMessagesToBudget keeps leading system messages and atomic tool pairs", () => {
    const systemMsg: ChatMessage = { role: "system", content: "You are helpful." };
    const oldUser: ChatMessage = { role: "user", content: "old question " + "x".repeat(200) };
    const oldAssistant: ChatMessage = { role: "assistant", content: "old answer " + "y".repeat(200) };
    const toolCallAssistant: ChatMessage = {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call_1", name: "echo", arguments: '{"v":1}' }],
    };
    const toolResult: ChatMessage = {
      role: "tool",
      toolCallId: "call_1",
      toolName: "echo",
      content: "result-1",
    };
    const latestUser: ChatMessage = { role: "user", content: "latest" };

    const all = [systemMsg, oldUser, oldAssistant, toolCallAssistant, toolResult, latestUser];
    const tightBudget =
      estimateMessageTokens(systemMsg) +
      estimateMessageTokens(toolCallAssistant) +
      estimateMessageTokens(toolResult) +
      estimateMessageTokens(latestUser);

    const pruned = pruneMessagesToBudget(all, tightBudget);
    expect(pruned[0]).toEqual(systemMsg);
    expect(pruned).toContainEqual(toolCallAssistant);
    expect(pruned).toContainEqual(toolResult);
    expect(pruned).toContainEqual(latestUser);
    expect(pruned).not.toContainEqual(oldUser);
    expect(pruned).not.toContainEqual(oldAssistant);
  });

  test("pruneMessagesToBudget drops orphaned tool results and dangling assistant tool calls", () => {
    const systemMsg: ChatMessage = { role: "system", content: "sys" };
    const orphanTool: ChatMessage = {
      role: "tool",
      toolCallId: "missing",
      toolName: "echo",
      content: "orphan",
    };
    const danglingAssistant: ChatMessage = {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "c1", name: "echo", arguments: "{}" },
        { id: "c2", name: "echo", arguments: "{}" },
      ],
    };
    const partialResult: ChatMessage = {
      role: "tool",
      toolCallId: "c1",
      toolName: "echo",
      content: "partial",
    };
    const finalUser: ChatMessage = { role: "user", content: "continue" };

    const pruned = pruneMessagesToBudget(
      [systemMsg, orphanTool, danglingAssistant, partialResult, finalUser],
      10_000,
    );
    expect(pruned).toEqual([systemMsg, finalUser]);
  });
});

describe("Agent", () => {
  test("executes multi-step tool calling via streamed deltas and emits expected event sequence", async () => {
    const recordedRequests: GenerateRequest[] = [];
    const client = createFakeClient(
      [
        [
          { type: "reasoning_delta", text: "Need to check file." },
          {
            type: "tool_call_delta",
            index: 0,
            id: "call_1",
            name: "echo",
            argumentsDelta: '{"text":',
          },
          {
            type: "tool_call_delta",
            index: 0,
            argumentsDelta: '"hi"}',
          },
          { type: "usage", usage: { inputTokens: 10, outputTokens: 5 } },
          { type: "done", stopReason: "tool_calls" },
        ],
        [
          { type: "text_delta", text: "Echoed: " },
          { type: "text_delta", text: "hi" },
          { type: "usage", usage: { inputTokens: 20, outputTokens: 8, cachedInputTokens: 5 } },
          { type: "done", stopReason: "stop" },
        ],
      ],
      recordedRequests,
    );

    const seenToolCalls: string[] = [];
    const executeTool: ToolExecutor = async (call) => {
      seenToolCalls.push(`${call.name}:${call.arguments}`);
      return { ok: true, output: "hi" };
    };

    const sinkMessages: ChatMessage[] = [];
    const sinkEvents: AgentEvent[] = [];

    const agent = new Agent({
      client,
      model: "fake/model-1",
      systemPrompt: "Be concise.",
      tools: [
        {
          name: "echo",
          description: "Echo text",
          inputSchema: { type: "object" },
        },
      ],
      executeTool,
      sessionSink: {
        onMessage(message) {
          sinkMessages.push(message);
        },
        onEvent(event) {
          sinkEvents.push(event);
        },
      },
    });

    const events: AgentEvent[] = [];
    const generator = agent.stream("Please echo hi");
    let finalResult;
    while (true) {
      const next = await generator.next();
      if (next.done) {
        finalResult = next.value;
        break;
      }
      events.push(next.value);
    }

    expect(finalResult.stopReason).toBe("stop");
    expect(finalResult.turns).toBe(2);
    expect(finalResult.content).toBe("Echoed: hi");
    expect(finalResult.usage).toEqual({
      inputTokens: 30,
      outputTokens: 13,
      cachedInputTokens: 5,
    });
    expect(seenToolCalls).toEqual(['echo:{"text":"hi"}']);
    expect(events.map((e) => e.type)).toEqual([
      "turn_start",
      "reasoning_delta",
      "usage",
      "tool_call",
      "tool_result",
      "turn_end",
      "turn_start",
      "text_delta",
      "text_delta",
      "usage",
      "turn_end",
    ]);
    expect(sinkEvents.length).toBe(events.length);
    expect(sinkMessages.length).toBe(4);
    expect(recordedRequests.length).toBe(2);
    expect(recordedRequests[1]?.messages.some((m) => m.role === "tool")).toBe(true);
  });

  test("stops after a tool result that requests it without another model call", async () => {
    const client = createFakeClient([
      [
        {
          type: "tool_call",
          toolCall: { id: "call_park", name: "park", arguments: "{}" },
        },
        { type: "done", stopReason: "tool_calls" },
      ],
    ]);
    let calls = 0;
    const events: AgentEvent[] = [];
    const agent = new Agent({
      client,
      model: "fake/model-1",
      executeTool: async () => {
        calls += 1;
        return { ok: true, output: "sleeping", stop: true };
      },
    });

    const generator = agent.stream("wait for work");
    let finalResult;
    while (true) {
      const next = await generator.next();
      if (next.done) {
        finalResult = next.value;
        break;
      }
      events.push(next.value);
    }

    expect(finalResult.stopReason).toBe("tool_stop");
    expect(finalResult.turns).toBe(1);
    expect(calls).toBe(1);
    expect(events.map((event) => event.type)).toEqual([
      "turn_start",
      "tool_call",
      "tool_result",
      "turn_end",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "turn_end", stopReason: "tool_stop" });
    expect(finalResult.messages.at(-1)).toMatchObject({
      role: "tool",
      toolCallId: "call_park",
      toolName: "park",
      content: "sleeping",
    });
  });

  test("terminates cleanly with doom_loop after consecutive identical failing tool calls", async () => {
    const repeatedCall: readonly StreamEvent[] = [
      {
        type: "tool_call",
        toolCall: { id: "call_dup", name: "fail_tool", arguments: '{"x":1}' },
      },
      { type: "done", stopReason: "tool_calls" },
    ];
    const scripts = Array.from({ length: DOOM_LOOP_FAILURE_THRESHOLD + 2 }, () => repeatedCall);
    const client = createFakeClient(scripts);
    let invocations = 0;

    const agent = new Agent({
      client,
      model: "fake/model-1",
      executeTool: async () => {
        invocations += 1;
        return { ok: false, output: "", error: "boom" };
      },
    });

    const result = await agent.run("trigger loop");
    expect(result.stopReason).toBe("doom_loop");
    expect(invocations).toBe(DOOM_LOOP_FAILURE_THRESHOLD);
    expect(result.turns).toBe(DOOM_LOOP_FAILURE_THRESHOLD);
  });

  test("fails closed when model emits tool call without executeTool configured", async () => {
    const client = createFakeClient([
      [
        {
          type: "tool_call",
          toolCall: { id: "c1", name: "write_file", arguments: '{"path":"a"}' },
        },
        { type: "done", stopReason: "tool_calls" },
      ],
    ]);

    const agent = new Agent({
      client,
      model: "fake/model-1",
    });

    const events: AgentEvent[] = [];
    const generator = agent.stream("do something");
    let result;
    while (true) {
      const next = await generator.next();
      if (next.done) {
        result = next.value;
        break;
      }
      events.push(next.value);
    }

    expect(result.stopReason).toBe("error");
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  test("enforces maxTurns ceiling cleanly", async () => {
    let counter = 0;
    const client = createFakeClient([], [], async function* () {
      counter += 1;
      yield {
        type: "tool_call",
        toolCall: { id: `c_${counter}`, name: "step", arguments: `{"n":${counter}}` },
      };
      yield { type: "done", stopReason: "tool_calls" };
    });

    const agent = new Agent({
      client,
      model: "fake/model-1",
      maxTurns: 2,
      executeTool: async () => ({ ok: true, output: "ok" }),
    });

    const result = await agent.run("keep going");
    expect(result.stopReason).toBe("max_turns");
    expect(result.turns).toBe(2);
    expect(counter).toBe(2);
  });

  test("stops cleanly with cancelled when AbortSignal is aborted", async () => {
    const controller = new AbortController();
    const client = createFakeClient([], [], async function* () {
      yield { type: "text_delta", text: "partial" };
      controller.abort();
      yield { type: "text_delta", text: "should-not-emit" };
      yield { type: "done", stopReason: "stop" };
    });

    const agent = new Agent({
      client,
      model: "fake/model-1",
    });

    const result = await agent.run("start", { signal: controller.signal });
    expect(result.stopReason).toBe("cancelled");
  });

  test("returns cancelled immediately if signal is already aborted before run", async () => {
    const controller = new AbortController();
    controller.abort();
    const recordedRequests: GenerateRequest[] = [];
    const client = createFakeClient([], recordedRequests);

    const agent = new Agent({
      client,
      model: "fake/model-1",
    });

    const result = await agent.run("never runs", { signal: controller.signal });
    expect(result.stopReason).toBe("cancelled");
    expect(result.turns).toBe(0);
    expect(recordedRequests.length).toBe(0);
  });
});

describe("Agent context compaction toggle", () => {
  test("keeps the full history when contextCompaction is disabled", async () => {
    const history: ChatMessage[] = [];
    for (let index = 0; index < 8; index += 1) {
      history.push({ role: index % 2 === 0 ? "user" : "assistant", content: `message-${index} ` + "x".repeat(200) });
    }
    const run = async (contextCompaction: boolean): Promise<number> => {
      const requests: GenerateRequest[] = [];
      const client = createFakeClient([[{ type: "done", stopReason: "stop" }]], requests);
      const agent = new Agent({
        client,
        model: "fake/model",
        initialMessages: history,
        contextWindow: 64,
        reserveOutputTokens: 0,
        contextCompaction,
      });
      for await (const _event of agent.stream("latest")) {
        // drain
      }
      return requests[0]!.messages.length;
    };
    const prunedCount = await run(true);
    const fullCount = await run(false);
    expect(prunedCount).toBeLessThan(history.length + 1);
    expect(fullCount).toBe(history.length + 1);
  });
});

describe("Agent auto compaction", () => {
  test("summarizes older history near the context budget and emits a compaction event", async () => {
    const history: ChatMessage[] = [];
    for (let index = 0; index < 12; index += 1) {
      history.push({
        role: index % 2 === 0 ? "user" : "assistant",
        content: `message-${index} ` + "x".repeat(1500),
      });
    }
    const summaryRequests: GenerateRequest[] = [];
    const streamRequests: GenerateRequest[] = [];
    const records: Array<{ summary: string; retained: readonly ChatMessage[] }> = [];
    const client: ProviderClient = {
      provider: "fake",
      async generate(request: GenerateRequest): Promise<GenerateResponse> {
        summaryRequests.push(request);
        return { content: "SUMMARY", toolCalls: [], stopReason: "stop", usage: { inputTokens: 1, outputTokens: 1 } };
      },
      async *stream(request: GenerateRequest): AsyncGenerator<StreamEvent> {
        streamRequests.push(request);
        yield { type: "done", stopReason: "stop" };
      },
    };
    const agent = new Agent({
      client,
      model: "fake/model",
      initialMessages: history,
      contextWindow: 1000,
      reserveOutputTokens: 0,
      contextCompaction: true,
      compaction: { ratio: 0.5, keepRecent: 2, margin: 0 },
      sessionSink: { onCompaction: (record) => { records.push(record); } },
    });
    const events: AgentEvent[] = [];
    const generator = agent.stream("next question");
    while (true) {
      const next = await generator.next();
      if (next.done) break;
      events.push(next.value);
    }
    expect(summaryRequests).toHaveLength(1);
    expect(summaryRequests[0]?.tools).toEqual([]);
    expect(events.some((event) => event.type === "compaction")).toBe(true);
    expect(records).toHaveLength(1);
    expect(records[0]?.summary).toBe("SUMMARY");
    expect(records[0]?.retained.length).toBeGreaterThan(0);
    const sent = streamRequests[0]?.messages ?? [];
    expect(sent.some((message) => message.role === "user" && message.content.includes("[Compacted context]\nSUMMARY"))).toBe(true);
    expect(sent.length).toBeLessThan(history.length + 1);
  });
});
