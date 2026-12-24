import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SUBTASK_MAX_DEPTH,
  createTaskTool,
  type SubtaskRequest,
  type ToolContext,
} from "../index.ts";

function makeContext(mode: ToolContext["mode"]): ToolContext {
  return {
    workspace: "E:/Code/RingKoAI/rin-agent",
    mode,
    workflow: "turbo",
  };
}

describe("createTaskTool", () => {
  test("rejects dispatch in read-only and agent modes", async () => {
    let called = false;
    const tool = createTaskTool(async () => {
      called = true;
      return { ok: true, output: "done" };
    });

    const readOnlyResult = await tool.execute(
      { role: "explorer", prompt: "Inspect files" },
      makeContext("read-only"),
    );
    expect(readOnlyResult.ok).toBe(false);
    expect(readOnlyResult.error).toContain("read-only");

    const agentResult = await tool.execute(
      { role: "explorer", prompt: "Inspect files" },
      makeContext("agent"),
    );
    expect(agentResult.ok).toBe(false);
    expect(agentResult.error).toContain("agent");
    expect(called).toBe(false);
  });

  test("fails closed when no runner is configured", async () => {
    const tool = createTaskTool();
    const result = await tool.execute(
      { role: "coder", prompt: "Implement feature" },
      makeContext("orchestrator"),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("no subtask runner");
  });

  test("enforces maxDepth guardrail", async () => {
    const tool = createTaskTool(
      async () => ({ ok: true, output: "should-not-run" }),
      { currentDepth: DEFAULT_SUBTASK_MAX_DEPTH, maxDepth: DEFAULT_SUBTASK_MAX_DEPTH },
    );

    const result = await tool.execute(
      { role: "coder", prompt: "Nested task" },
      makeContext("orchestrator"),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("exceeds maximum allowed depth");
  });

  test("validates non-empty role, prompt, and model selector syntax", async () => {
    const tool = createTaskTool(async () => ({ ok: true, output: "ok" }));
    const ctx = makeContext("orchestrator");

    const emptyRole = await tool.execute({ role: "  ", prompt: "Work" }, ctx);
    expect(emptyRole.ok).toBe(false);

    const emptyPrompt = await tool.execute({ role: "coder", prompt: "" }, ctx);
    expect(emptyPrompt.ok).toBe(false);

    const badModel = await tool.execute(
      { role: "coder", prompt: "Work", model: "invalid-selector" },
      ctx,
    );
    expect(badModel.ok).toBe(false);
  });

  test("dispatches cleanly in orchestrator mode and returns runner result", async () => {
    let captured: SubtaskRequest | undefined;
    const tool = createTaskTool(
      async (request) => {
        captured = request;
        return { ok: true, output: `completed:${request.role}` };
      },
      { currentDepth: 1, maxDepth: 2 },
    );

    const result = await tool.execute(
      { role: " reviewer ", prompt: " Audit diff ", model: "openai/gpt-4o" },
      makeContext("orchestrator"),
    );

    expect(result).toEqual({ ok: true, output: "completed:reviewer" });
    expect(captured).toEqual({
      role: "reviewer",
      prompt: "Audit diff",
      model: "openai/gpt-4o",
      depth: 2,
      maxDepth: 2,
    });
  });

  test("fails cleanly when cancelled via AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();
    const tool = createTaskTool(async () => ({ ok: true, output: "nope" }));
    const result = await tool.execute(
      { role: "explorer", prompt: "Check" },
      { ...makeContext("orchestrator"), signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("cancelled");
  });
});
