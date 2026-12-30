/**
 * Streaming chat execution: validates run requests, translates Rin Agent
 * events into the WebUI SSE protocol, buffers per-turn tool activity, handles
 * approvals, steering, loops, usage sidecars, and run lifecycle cleanup.
 */
import { randomUUID } from "node:crypto";
import type { AgentEvent } from "@ringko-ai/sdk";
import type { AskUserRequest, AskUserResponse } from "@ringko-ai/tool";
import { DEFAULT_AUTOPILOT_PROMISE, type AgentHarness } from "../harness.ts";
import {
  loadWebPreferences,
  saveWebPreferences,
  appendUsageRecord,
  loadSessionExtras,
  sessionUsageFromExtras,
} from "./web-prefs.ts";
import {
  MAX_ACTIVE_RUNS,
  MAX_APPROVAL_WAIT_MS,
  MAX_CHAT_PROMPT_CHARS,
  addUsage,
  errorMessageOf,
  isPlainRecord,
  parseToolArguments,
  toRkhApproval,
  toSessionUsage,
  todoItemsFromStore,
  type RkhSessionUsage,
} from "./protocol.ts";
import type { RunState, ServerContext } from "./context.ts";

const MAX_LOOP_SAFETY_ITERATIONS = 100;
const MAX_STEERING_QUEUE = 16;

export interface LoopSettings {
  readonly prompt: string;
  readonly maxIterations: number;
  readonly completionPromise?: string;
}

export type LoopParse =
  | { readonly ok: true; readonly loop: LoopSettings }
  | { readonly ok: false; readonly error: string };

function tokenizeLoopArgs(input: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let started = false;
  for (const char of input) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }
  if (quote !== undefined) return undefined;
  if (started) tokens.push(current);
  return tokens;
}

export function parseLoopArgs(arg: string): LoopParse {
  const tokens = tokenizeLoopArgs(arg);
  if (tokens === undefined || tokens.length === 0) {
    return {
      ok: false,
      error: "Usage: /loop <prompt> [--max-iterations N] [--completion-promise TEXT]",
    };
  }
  const promptParts: string[] = [];
  let maxIterations = 0;
  let completionPromise: string | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--max-iterations") {
      const value = tokens[index + 1];
      if (value === undefined || !/^\d+$/.test(value)) {
        return { ok: false, error: "--max-iterations requires a non-negative integer." };
      }
      maxIterations = Number(value);
      if (!Number.isSafeInteger(maxIterations) || maxIterations > MAX_LOOP_SAFETY_ITERATIONS) {
        return { ok: false, error: `--max-iterations must be between 0 and ${MAX_LOOP_SAFETY_ITERATIONS}.` };
      }
      index += 1;
      continue;
    }
    if (token === "--completion-promise") {
      const value = tokens[index + 1];
      if (value === undefined || value.length === 0) {
        return { ok: false, error: "--completion-promise requires text." };
      }
      completionPromise = value;
      index += 1;
      continue;
    }
    if (token.startsWith("--")) {
      return { ok: false, error: `Unknown option "${token}".` };
    }
    promptParts.push(token);
  }
  const prompt = promptParts.join(" ").trim();
  if (prompt.length === 0) {
    return { ok: false, error: "Provide a task prompt for /loop." };
  }
  if (maxIterations === 0 && completionPromise === undefined) {
    return {
      ok: false,
      error: "/loop requires --max-iterations or --completion-promise for a bounded run.",
    };
  }
  return {
    ok: true,
    loop: {
      prompt,
      maxIterations,
      ...(completionPromise !== undefined ? { completionPromise } : {}),
    },
  };
}

function promiseText(content: string): string | undefined {
  const match = /<promise>([\s\S]*?)<\/promise>/.exec(content);
  if (match === null) return undefined;
  const value = (match[1] ?? "").replace(/\s+/g, " ").trim();
  return value.length > 0 ? value : undefined;
}

function loopPrompt(loop: LoopSettings): string {
  if (loop.completionPromise === undefined) return loop.prompt;
  return `${loop.prompt}\n\nWhen and only when this task is genuinely complete, reply with exactly <promise>${loop.completionPromise}</promise>. Do not emit it otherwise.`;
}

export function appendAttachments(prompt: string, attachments: readonly string[]): string {
  if (attachments.length === 0) return prompt;
  return `${prompt}\n\nAttached files (read them if relevant): ${attachments.join(", ")}`;
}

export function parseAttachments(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return undefined;
  const attachments: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0) continue;
    if (item.length > 4096 || item.includes("\0")) return undefined;
    attachments.push(item);
    if (attachments.length > 16) return undefined;
  }
  return attachments;
}

export interface PreparedRun {
  readonly sessionId: string;
  readonly rawPrompt: string;
  readonly attachments: string[];
  readonly loop: LoopSettings | undefined;
  /** Optional stable marker placed before any pending wakeup notifications, such as "[swarm]" for automatic coordinator wakes. */
  readonly promptPrefix?: string;
}

export type PrepareResult =
  | { readonly ok: true; readonly run: PreparedRun }
  | { readonly ok: false; readonly status: number; readonly error: string };

export function prepareChatRun(ctx: ServerContext, body: Record<string, unknown>): PrepareResult {
  const rawPrompt = typeof body.prompt === "string" ? body.prompt : "";
  if (rawPrompt.length > MAX_CHAT_PROMPT_CHARS) {
    return { ok: false, status: 400, error: "Invalid chat message." };
  }
  const trimmed = rawPrompt.trim();
  if (trimmed.length === 0) {
    return { ok: false, status: 400, error: "prompt required." };
  }
  const attachments = parseAttachments(body.attachments);
  if (attachments === undefined) {
    return { ok: false, status: 400, error: "Invalid attachments." };
  }
  let loop: LoopSettings | undefined;
  if (body.loop !== undefined) {
    if (!isPlainRecord(body.loop) || typeof body.loop.args !== "string" || body.loop.args.length > MAX_CHAT_PROMPT_CHARS) {
      return { ok: false, status: 400, error: "Invalid loop request." };
    }
    const parsed = parseLoopArgs(body.loop.args);
    if (!parsed.ok) {
      return { ok: false, status: 400, error: parsed.error };
    }
    loop = parsed.loop;
  } else if (ctx.harness.runtime.mode === "autopilot") {
    loop = {
      prompt: trimmed,
      maxIterations: 10,
      completionPromise: DEFAULT_AUTOPILOT_PROMISE,
    };
  }
  if (ctx.harness.runtime.model === undefined) {
    return {
      ok: false,
      status: 400,
      error: "No model is configured. Add a provider and select a model first.",
    };
  }
  if (ctx.activeRuns.size >= MAX_ACTIVE_RUNS) {
    return {
      ok: false,
      status: 429,
      error: "Too many active sessions. Wait for a running session to finish.",
    };
  }
  let sessionId: string;
  if (body.sessionId !== undefined) {
    if (typeof body.sessionId !== "string" || body.sessionId.length === 0 || body.sessionId.length > 128) {
      return { ok: false, status: 400, error: "Invalid chat message." };
    }
    let meta;
    try {
      meta = ctx.harness.sessions.getMeta(body.sessionId);
    } catch {
      meta = undefined;
    }
    if (meta === undefined) {
      return { ok: false, status: 404, error: "Unknown session." };
    }
    if (ctx.activeRuns.has(meta.id)) {
      return {
        ok: false,
        status: 409,
        error: "This session already has an active run. Queue the message until it finishes.",
      };
    }
    sessionId = meta.id;
    try {
      ctx.harness.sessions.updateMeta(sessionId, {
        model: ctx.harness.runtime.model?.selector ?? null,
      });
    } catch {
      // Metadata refresh is best-effort; the run still records its actual model.
    }
  } else {
    try {
      const created = ctx.harness.sessions.create({
        title: trimmed.slice(0, 80),
        model: ctx.harness.runtime.model?.selector ?? null,
        mode: ctx.harness.runtime.mode,
        workflow: ctx.harness.runtime.workflow,
      });
      sessionId = created.id;
    } catch (error) {
      return { ok: false, status: 500, error: errorMessageOf(error) };
    }
    ctx.sync.publish("session", sessionId);
  }
  return {
    ok: true,
    run: {
      sessionId,
      rawPrompt: trimmed,
      attachments,
      loop,
    },
  };
}

const SWARM_WAKE_PREFIX = "[swarm]";
const SWARM_WAKE_PROMPT = "Board activity needs attention. Read the board, continue the swarm work, and keep the user goal moving.";

/**
 * Prepare an internally triggered coordinator turn for a pending swarm wakeup.
 * Unlike prepareChatRun this never starts an autopilot loop: one wakeup produces one
 * coordinator response unless the response itself starts more work. The turn is recorded
 * as a normal user message marked with the plugin prefix "[swarm]", and the wakeup queue
 * is drained by harness.runPrompt exactly as it is for a user turn.
 */
export function prepareSwarmWakeRun(ctx: ServerContext, sessionId: string): PrepareResult {
  if (ctx.activeRuns.has(sessionId)) {
    return { ok: false, status: 409, error: "This session already has an active run. Queue the message until it finishes." };
  }
  if (ctx.activeRuns.size >= MAX_ACTIVE_RUNS) {
    return { ok: false, status: 429, error: "Too many active sessions. Wait for a running session to finish." };
  }
  if (ctx.harness.runtime.model === undefined) {
    return { ok: false, status: 400, error: "No model is configured. Add a provider and select a model first." };
  }
  let meta;
  try {
    meta = ctx.harness.sessions.getMeta(sessionId);
  } catch {
    meta = undefined;
  }
  if (meta === undefined) {
    return { ok: false, status: 404, error: "Unknown session." };
  }
  try {
    ctx.harness.sessions.updateMeta(sessionId, {
      model: ctx.harness.runtime.model.selector,
    });
  } catch {
    // Metadata refresh is best-effort; the run still records its actual model.
  }
  return {
    ok: true,
    run: {
      sessionId,
      rawPrompt: SWARM_WAKE_PROMPT,
      attachments: [],
      loop: undefined,
      promptPrefix: SWARM_WAKE_PREFIX,
    },
  };
}

export function prepareSteer(
  ctx: ServerContext,
  sessionId: string,
  body: Record<string, unknown>,
): { ok: true; id: string; content: string } | { ok: false; status: number; error: string } {
  if (typeof body.prompt !== "string" || body.prompt.length > MAX_CHAT_PROMPT_CHARS) {
    return { ok: false, status: 400, error: "Invalid steer message." };
  }
  if (
    body.id !== undefined
    && (typeof body.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.id))
  ) {
    return { ok: false, status: 400, error: "Invalid steer id." };
  }
  const raw = body.prompt.trim();
  if (raw.length === 0) {
    return { ok: false, status: 400, error: "prompt required." };
  }
  const attachments = parseAttachments(body.attachments);
  if (attachments === undefined) {
    return { ok: false, status: 400, error: "Invalid attachments." };
  }
  const content = appendAttachments(raw, attachments);
  if (content.length > MAX_CHAT_PROMPT_CHARS) {
    return { ok: false, status: 400, error: "Invalid steer message." };
  }
  const state = ctx.activeRuns.get(sessionId);
  if (state === undefined || !state.busy) {
    return { ok: false, status: 409, error: "No active run for this session." };
  }
  if (state.steering.length >= MAX_STEERING_QUEUE) {
    return { ok: false, status: 400, error: "Steering queue is full." };
  }
  const id = typeof body.id === "string" ? body.id : randomUUID();
  if (!state.steering.some((item) => item.id === id)) {
    state.steering.push({ id, content });
  }
  state.emit?.("steering", { id, content });
  ctx.sync.publish("session", sessionId);
  return { ok: true, id, content };
}

interface ToolResultSummary {
  name: string;
  toolCallId: string;
  content: string;
  error: boolean;
}

interface TurnBuffer {
  number: number;
  content: string;
  reasoning: string;
  toolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  toolResults: ToolResultSummary[];
}

type SendFn = (event: string, data: unknown) => void;

function toolResultContent(result: { ok: boolean; output: string; error?: string }): string {
  if (result.ok) return result.output;
  if (result.error !== undefined && result.error.length > 0) {
    return result.output.length > 0 ? `${result.output}\nError: ${result.error}` : `Error: ${result.error}`;
  }
  return result.output;
}

function modelSelectorForRun(harness: AgentHarness, sessionId: string): { provider: string | null; model: string | null; selector: string | null } {
  const meta = harness.sessions.getMeta(sessionId);
  const selector = meta?.model ?? harness.runtime.model?.selector ?? null;
  if (selector === null) return { provider: null, model: null, selector: null };
  const slash = selector.indexOf("/");
  if (slash <= 0) return { provider: null, model: selector, selector };
  return { provider: selector.slice(0, slash), model: selector.slice(slash + 1), selector };
}

interface SingleRunOutcome {
  status: "ok" | "cancelled" | "error";
  content: string;
  turns: number;
  message?: string;
}

async function waitForApproval(
  ctx: ServerContext,
  state: RunState,
  request: { toolName: string; riskLevel: "read" | "write" | "execute"; reason: string },
  send: SendFn,
): Promise<boolean> {
  if (state.sessionApproved.has(request.toolName) || ctx.globalApprovedTools.has(request.toolName)) {
    return true;
  }
  return await new Promise<boolean>((resolveApproval) => {
    const id = randomUUID();
    const approval = toRkhApproval(request, id, null);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => finish(false);
    const finish = (approved: boolean, scope?: "session" | "saved"): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      state.approvals.delete(id);
      ctx.sync.publish("session", state.sessionId);
      state.abort.signal.removeEventListener("abort", onAbort);
      if (approved) {
        if (scope === "session") state.sessionApproved.add(request.toolName);
        else if (scope === "saved") {
          ctx.globalApprovedTools.add(request.toolName);
          try {
            const prefs = loadWebPreferences(ctx.env);
            saveWebPreferences(ctx.env, {
              ...prefs,
              approvedTools: [...ctx.globalApprovedTools],
            });
          } catch {
            // Persistence is best-effort; the in-memory approval still applies.
          }
        }
      }
      send("approval_closed", { id });
      ctx.harness.events.emit({
        kind: "interaction.approval_closed",
        sessionId: state.sessionId,
        payload: { id, approved, scope },
      });
      resolveApproval(approved);
    };
    state.approvals.set(id, { approval, toolName: request.toolName, resolve: finish });
    ctx.sync.publish("session", state.sessionId);
    send("approval", approval);
    ctx.harness.events.emit({
      kind: "interaction.approval",
      sessionId: state.sessionId,
      payload: approval,
    });
    state.abort.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(false), MAX_APPROVAL_WAIT_MS);
    timer.unref?.();
    if (state.abort.signal.aborted) onAbort();
  });
}

function waitForQuestion(
  ctx: ServerContext,
  state: RunState,
  request: AskUserRequest,
  send: SendFn,
): Promise<AskUserResponse | null> {
  const id = randomUUID();
  return new Promise<AskUserResponse | null>((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (response: AskUserResponse | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      state.abort.signal.removeEventListener("abort", onAbort);
      state.questions.delete(id);
      send("ask_closed", { id });
      ctx.harness.events.emit({
        kind: "interaction.ask_closed",
        sessionId: state.sessionId,
        payload: { id, cancelled: response === null },
      });
      ctx.sync.publish("session", state.sessionId);
      resolvePromise(response);
    };
    const onAbort = (): void => finish(null);
    state.questions.set(id, { id, input: request, resolve: finish });
    send("ask", { id, input: request });
    ctx.harness.events.emit({
      kind: "interaction.ask",
      sessionId: state.sessionId,
      payload: { id, input: request },
    });
    ctx.sync.publish("session", state.sessionId);
    state.abort.signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(null), MAX_APPROVAL_WAIT_MS);
    timer.unref?.();
    if (state.abort.signal.aborted) onAbort();
  });
}

async function runSinglePrompt(
  ctx: ServerContext,
  state: RunState,
  sessionId: string,
  prompt: string,
  send: SendFn,
  promptPrefix?: string,
): Promise<SingleRunOutcome> {
  const harness = ctx.harness;
  const startedAt = Date.now();
  let currentTurn: TurnBuffer | undefined;
  let errorMessage: string | undefined;
  let usageAcc: RkhSessionUsage | null = null;
  state.partial = { content: "", reasoning: "" };
  state.error = null;

  const handleEvent = (event: AgentEvent): void => {
    switch (event.type) {
      case "turn_start": {
        currentTurn = {
          number: event.turn,
          content: "",
          reasoning: "",
          toolCalls: [],
          toolResults: [],
        };
        state.partial = { content: "", reasoning: "" };
        break;
      }
      case "text_delta": {
        if (currentTurn !== undefined) currentTurn.content += event.text;
        state.partial = {
          ...(state.partial ?? { content: "", reasoning: "" }),
          content: (state.partial?.content ?? "") + event.text,
        };
        send("delta", { kind: "text", text: event.text });
        break;
      }
      case "reasoning_delta": {
        if (currentTurn !== undefined) currentTurn.reasoning += event.text;
        state.partial = {
          ...(state.partial ?? { content: "", reasoning: "" }),
          reasoning: (state.partial?.reasoning ?? "") + event.text,
        };
        send("delta", { kind: "reasoning", text: event.text });
        break;
      }
      case "tool_call": {
        if (currentTurn !== undefined) {
          currentTurn.toolCalls.push({
            id: event.toolCall.id,
            name: event.toolCall.name,
            arguments: parseToolArguments(event.toolCall.arguments),
          });
        }
        break;
      }
      case "tool_result": {
        const summary: ToolResultSummary = {
          name: event.name,
          toolCallId: event.toolCallId,
          content: toolResultContent(event.result),
          error: !event.result.ok,
        };
        if (currentTurn !== undefined) {
          currentTurn.toolResults.push(summary);
        } else {
          send("tool", {
            turn: 1,
            name: summary.name,
            toolCallId: summary.toolCallId,
            content: summary.content,
            error: summary.error,
          });
        }
        break;
      }
      case "usage": {
        const next = toSessionUsage(event.usage);
        usageAcc = usageAcc === null ? next : addUsage(usageAcc, next);
        state.usage = usageAcc;
        send("usage", { usage: usageAcc });
        break;
      }
      case "error": {
        errorMessage = event.message;
        state.error = event.message;
        break;
      }
      case "compaction":
      case "turn_end": {
        if (event.type === "turn_end") {
          if (errorMessage === undefined && currentTurn !== undefined) {
            if (
              currentTurn.content.length > 0
              || currentTurn.reasoning.length > 0
              || currentTurn.toolCalls.length > 0
            ) {
              send("assistant", {
                turn: currentTurn.number,
                content: currentTurn.content,
                reasoning: currentTurn.reasoning.length > 0 ? currentTurn.reasoning : null,
                toolCalls: currentTurn.toolCalls,
              });
            }
            for (const result of currentTurn.toolResults) {
              send("tool", {
                turn: currentTurn.number,
                name: result.name,
                toolCallId: result.toolCallId,
                content: result.content,
                error: result.error,
              });
            }
          }
          state.partial = { content: "", reasoning: "" };
          currentTurn = undefined;
        }
        break;
      }
    }
  };

  try {
    const outcome = await harness.runPrompt(prompt, {
      sessionId,
      ...(promptPrefix !== undefined ? { promptPrefix } : {}),
      signal: state.abort.signal,
      requestApproval: async (request) => await waitForApproval(ctx, state, request, send),
      askUser: async (request) => await waitForQuestion(ctx, state, request, send),
      onEvent: handleEvent,
    });
    const durationMs = Date.now() - startedAt;
    if (state.abort.signal.aborted || outcome.result.stopReason === "cancelled") {
      return { status: "cancelled", content: "", turns: outcome.result.turns };
    }
    if (errorMessage === undefined && outcome.result.stopReason === "error") {
      errorMessage = "Run failed.";
    }
    if (errorMessage !== undefined) {
      ctx.lastRunErrors.set(sessionId, errorMessage);
      state.error = errorMessage;
      return { status: "error", content: "", turns: outcome.result.turns, message: errorMessage };
    }
    ctx.lastRunErrors.delete(sessionId);
    state.error = null;
    const metrics = outcome.result.usage;
    if (metrics.inputTokens + metrics.outputTokens > 0) {
      const selector = modelSelectorForRun(harness, sessionId);
      try {
        appendUsageRecord(ctx.env, harness.runtime.workspace, sessionId, {
          time: Date.now(),
          provider: selector.provider,
          model: selector.model,
          kind: "primary",
          durationMs,
          usage: toSessionUsage(metrics, durationMs),
        });
      } catch {
        // Usage accounting is best-effort and must never fail a completed run.
      }
      const cumulative = sessionUsageFromExtras(
        loadSessionExtras(ctx.env, harness.runtime.workspace, sessionId),
      );
      if (cumulative !== null) {
        state.usage = cumulative;
        send("usage", { usage: cumulative });
      }
    }
    return {
      status: "ok",
      content: outcome.result.content,
      turns: outcome.result.turns,
    };
  } catch (error) {
    if (state.abort.signal.aborted) {
      return { status: "cancelled", content: "", turns: 0 };
    }
    const message = errorMessageOf(error);
    ctx.lastRunErrors.set(sessionId, message);
    state.error = message;
    return { status: "error", content: "", turns: 0, message };
  }
}

interface SteeringDrainResult {
  cancelled: boolean;
  error?: string;
  lastContent?: string;
  turns: number;
}

async function drainSteering(
  ctx: ServerContext,
  state: RunState,
  sessionId: string,
  send: SendFn,
): Promise<SteeringDrainResult> {
  let lastContent: string | undefined;
  let turns = 0;
  for (;;) {
    if (state.steering.length === 0) break;
    const queued = state.steering.splice(0, state.steering.length);
    for (const steer of queued) {
      if (state.abort.signal.aborted) return { cancelled: true, turns };
      send("user", { id: steer.id, content: steer.content, turn: turns + 1 });
      const outcome = await runSinglePrompt(ctx, state, sessionId, steer.content, send);
      if (outcome.status === "cancelled") return { cancelled: true, turns };
      if (outcome.status === "error") {
        return { cancelled: false, error: outcome.message ?? "Run failed.", turns };
      }
      lastContent = outcome.content;
      turns += outcome.turns;
    }
  }
  return {
    cancelled: false,
    ...(lastContent !== undefined ? { lastContent } : {}),
    turns,
  };
}

function cleanupRun(ctx: ServerContext, state: RunState): void {
  for (const pending of [...state.approvals.values()]) {
    try {
      pending.resolve(false);
    } catch {
      // Ignore resolver errors during teardown.
    }
  }
  state.approvals.clear();
  for (const pending of state.questions.values()) {
    try {
      pending.resolve(null);
    } catch {
      // Ignore resolver errors during teardown.
    }
  }
  state.questions.clear();
  state.busy = false;
  state.partial = null;
  state.steering = [];
  state.emit = undefined;
  if (ctx.activeRuns.get(state.sessionId) === state) {
    ctx.activeRuns.delete(state.sessionId);
  }
  try {
    ctx.sync.publish("session", state.sessionId);
  } catch {
    // Sync publishing is best-effort during shutdown.
  }
  try {
    ctx.swarmAutoWake.schedule(state.sessionId);
  } catch {
    // Auto-wake scheduling must never block run cleanup.
  }
}

async function runConversation(
  ctx: ServerContext,
  state: RunState,
  run: PreparedRun,
  send: SendFn,
): Promise<void> {
  const { sessionId } = run;
  const unsubscribeTodo = ctx.harness.events.subscribe(
    () => {
      send("todo", { items: todoItemsFromStore(ctx.harness.todos.list()) });
    },
    { kinds: ["todo.updated"] },
  );
  try {
    if (run.loop !== undefined) {
      const loop = run.loop;
      const limit =
        loop.maxIterations > 0
          ? Math.min(loop.maxIterations, MAX_LOOP_SAFETY_ITERATIONS)
          : MAX_LOOP_SAFETY_ITERATIONS;
      for (let iteration = 1; iteration <= limit; iteration += 1) {
        if (state.abort.signal.aborted) {
          send("cancelled", {});
          return;
        }
        send("loop", {
          iteration,
          maxIterations: loop.maxIterations,
          promise: loop.completionPromise ?? null,
        });
        const prompt = appendAttachments(loopPrompt(loop), run.attachments);
        const outcome = await runSinglePrompt(ctx, state, sessionId, prompt, send);
        if (outcome.status === "cancelled") {
          send("cancelled", {});
          return;
        }
        if (outcome.status === "error") {
          send("error", { message: outcome.message ?? "Run failed." });
          return;
        }
        let lastContent = outcome.content;
        let turns = outcome.turns;
        const steered = await drainSteering(ctx, state, sessionId, send);
        if (steered.cancelled) {
          send("cancelled", {});
          return;
        }
        if (steered.error !== undefined) {
          send("error", { message: steered.error });
          return;
        }
        if (steered.lastContent !== undefined) lastContent = steered.lastContent;
        turns += steered.turns;
        const complete =
          loop.completionPromise !== undefined && promiseText(lastContent) === loop.completionPromise;
        if (complete) {
          send("done", { sessionId, content: lastContent, turns });
          return;
        }
        if (loop.maxIterations > 0 && iteration >= loop.maxIterations) {
          send("done", { sessionId, content: lastContent, turns });
          return;
        }
      }
      send("error", {
        message: `Loop stopped after the maximum safety limit of ${MAX_LOOP_SAFETY_ITERATIONS} iterations.`,
      });
      return;
    }

    const prompt = appendAttachments(run.rawPrompt, run.attachments);
    const first = await runSinglePrompt(ctx, state, sessionId, prompt, send, run.promptPrefix);
    if (first.status === "cancelled") {
      send("cancelled", {});
      return;
    }
    if (first.status === "error") {
      send("error", { message: first.message ?? "Run failed." });
      return;
    }
    let lastContent = first.content;
    let turns = first.turns;
    const steered = await drainSteering(ctx, state, sessionId, send);
    if (steered.cancelled) {
      send("cancelled", {});
      return;
    }
    if (steered.error !== undefined) {
      send("error", { message: steered.error });
      return;
    }
    if (steered.lastContent !== undefined) lastContent = steered.lastContent;
    turns += steered.turns;
    send("done", { sessionId, content: lastContent, turns });
  } catch (error) {
    if (state.abort.signal.aborted) {
      send("cancelled", {});
    } else {
      ctx.lastRunErrors.set(sessionId, errorMessageOf(error));
      state.error = errorMessageOf(error);
      send("error", { message: errorMessageOf(error) });
    }
  } finally {
    unsubscribeTodo();
    cleanupRun(ctx, state);
  }
}

export interface StartedRun {
  readonly state: RunState;
  readonly done: Promise<void>;
}

export function startChatRun(
  ctx: ServerContext,
  run: PreparedRun,
  send: SendFn,
): StartedRun {
  const state: RunState = {
    sessionId: run.sessionId,
    abort: new AbortController(),
    busy: true,
    partial: { content: "", reasoning: "" },
    steering: [],
    approvals: new Map(),
    questions: new Map(),
    sessionApproved: new Set(),
    usage: null,
    error: null,
    emit: send,
  };
  ctx.activeRuns.set(run.sessionId, state);
  ctx.lastRunErrors.delete(run.sessionId);
  ctx.sync.publish("session", run.sessionId);
  const done = runConversation(ctx, state, run, send);
  return { state, done };
}

export function stopActiveRun(ctx: ServerContext, sessionId: string): boolean {
  const state = ctx.activeRuns.get(sessionId);
  if (state === undefined) return false;
  state.abort.abort();
  return true;
}
