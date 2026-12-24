import { describe, expect, test } from "bun:test";
import {
  MAX_COMMAND_INPUT_LENGTH,
  createDefaultCommandRegistry,
  parseSlashCommand,
  type CommandContext,
} from "../index.ts";

const DEFAULT_CTX: CommandContext = {
  workspace: "E:\\Code\\RingKoAI\\rin-agent",
  mode: "agent",
  workflow: "request-review",
  model: "openai/gpt-5",
  locale: "en",
};

describe("parseSlashCommand", () => {
  test("returns undefined for non-slash input and bare slash", () => {
    expect(parseSlashCommand("hello world")).toBeUndefined();
    expect(parseSlashCommand("   plain text")).toBeUndefined();
    expect(parseSlashCommand("/")).toBeUndefined();
    expect(parseSlashCommand("   /  ")).toBeUndefined();
  });

  test("parses lowercased command name, quoted positional args, and flags", () => {
    const parsed = parseSlashCommand(
      '/SWARM "build auth flow" \'with tests\' --dry-run --mode=orchestrator --tag alpha -- escaped\\ arg',
    );
    expect(parsed).toBeDefined();
    expect(parsed?.name).toBe("swarm");
    expect(parsed?.args).toEqual(["build auth flow", "with tests", "escaped arg"]);
    expect(parsed?.flags["dry-run"]).toBe(true);
    expect(parsed?.flags["mode"]).toBe("orchestrator");
    expect(parsed?.flags["tag"]).toBe("alpha");
  });

  test("throws RangeError on unterminated quote or oversized input", () => {
    expect(() => parseSlashCommand('/swarm "unterminated')).toThrow(RangeError);
    expect(() => parseSlashCommand("/" + "a".repeat(MAX_COMMAND_INPUT_LENGTH))).toThrow(RangeError);
  });

  test("rejects prototype-polluting flag names", () => {
    expect(() => parseSlashCommand("/mode --__proto__=polluted")).toThrow(RangeError);
    expect(() => parseSlashCommand("/mode --constructor=bad")).toThrow(RangeError);
    expect(() => parseSlashCommand("/mode --prototype")).toThrow(RangeError);
  });
});

describe("CommandRegistry default commands", () => {
  test("lists and inspects commands including alias lookup", async () => {
    const registry = createDefaultCommandRegistry();
    expect(registry.get("?")?.name).toBe("help");
    expect(registry.get("sessions")?.name).toBe("session");

    const helpAll = await registry.execute("/help", DEFAULT_CTX);
    expect(helpAll.ok).toBe(true);
    expect(helpAll.action).toEqual({ type: "help" });
    expect(helpAll.output).toContain("/mode");
    expect(helpAll.output).toContain("/swarm");

    const helpMode = await registry.execute("/? mode", DEFAULT_CTX);
    expect(helpMode.ok).toBe(true);
    expect(helpMode.action).toEqual({ type: "help", value: "mode" });
  });

  test("validates /mode, /workflow, and /model against @ringko-ai/configs", async () => {
    const registry = createDefaultCommandRegistry();

    const modeOk = await registry.execute("/mode orchestrator", DEFAULT_CTX);
    expect(modeOk.ok).toBe(true);
    expect(modeOk.action).toEqual({ type: "set_mode", value: "orchestrator" });

    const modeBad = await registry.execute("/mode superuser", DEFAULT_CTX);
    expect(modeBad.ok).toBe(false);
    expect(modeBad.error).toContain("Invalid permission mode");

    const wfOk = await registry.execute('/workflow "Request Review"', DEFAULT_CTX);
    expect(wfOk.ok).toBe(true);
    expect(wfOk.action).toEqual({ type: "set_workflow", value: "request-review" });

    const wfBad = await registry.execute("/workflow yolo", DEFAULT_CTX);
    expect(wfBad.ok).toBe(false);
    expect(wfBad.error).toContain("Invalid workflow");

    const modelOk = await registry.execute("/model anthropic/claude-sonnet-4", DEFAULT_CTX);
    expect(modelOk.ok).toBe(true);
    expect(modelOk.action).toEqual({ type: "set_model", value: "anthropic/claude-sonnet-4" });

    const modelBad = await registry.execute("/model no-slash-here", DEFAULT_CTX);
    expect(modelBad.ok).toBe(false);
    expect(modelBad.error).toContain("Invalid model selector");
  });

  test("supports /status, /session, /auth, /swarm, and /clear", async () => {
    const registry = createDefaultCommandRegistry();

    const status = await registry.execute("/status", DEFAULT_CTX);
    expect(status.ok).toBe(true);
    expect(status.action).toEqual({ type: "show_status" });
    expect(status.output).toContain("openai/gpt-5");

    const session = await registry.execute("/session", DEFAULT_CTX);
    expect(session.ok).toBe(true);
    expect(session.action).toEqual({ type: "list_sessions" });

    const auth = await registry.execute("/auth", DEFAULT_CTX);
    expect(auth.ok).toBe(true);
    expect(auth.action).toEqual({ type: "show_auth" });

    const swarmBad = await registry.execute("/swarm", DEFAULT_CTX);
    expect(swarmBad.ok).toBe(false);

    const swarmOk = await registry.execute("/swarm ship parser tests", DEFAULT_CTX);
    expect(swarmOk.ok).toBe(true);
    expect(swarmOk.action).toEqual({ type: "run_swarm", value: "ship parser tests" });

    const clear = await registry.execute("/clear", DEFAULT_CTX);
    expect(clear.ok).toBe(true);
    expect(clear.action).toEqual({ type: "clear_session" });
  });

  test("supports /login, /logout, /connect, /todos, aliases, and bare /model picker action", async () => {
    const registry = createDefaultCommandRegistry();

    expect(registry.get("signin")?.name).toBe("login");
    expect(registry.get("signout")?.name).toBe("logout");
    expect(registry.get("todo")?.name).toBe("todos");

    const bareModel = await registry.execute("/model", DEFAULT_CTX);
    expect(bareModel.ok).toBe(true);
    expect(bareModel.output).toContain("openai/gpt-5");
    expect(bareModel.action).toEqual({ type: "set_model" });

    const loginNoArg = await registry.execute("/login", DEFAULT_CTX);
    expect(loginNoArg.ok).toBe(true);
    expect(loginNoArg.action).toEqual({ type: "login" });

    const loginWithArg = await registry.execute("/signin openai-oauth", DEFAULT_CTX);
    expect(loginWithArg.ok).toBe(true);
    expect(loginWithArg.action).toEqual({ type: "login", value: "openai-oauth" });

    const logoutNoArg = await registry.execute("/logout", DEFAULT_CTX);
    expect(logoutNoArg.ok).toBe(true);
    expect(logoutNoArg.action).toEqual({ type: "logout" });

    const logoutWithArg = await registry.execute("/signout anthropic-oauth", DEFAULT_CTX);
    expect(logoutWithArg.ok).toBe(true);
    expect(logoutWithArg.action).toEqual({ type: "logout", value: "anthropic-oauth" });

    const connectNoArg = await registry.execute("/connect", DEFAULT_CTX);
    expect(connectNoArg.ok).toBe(true);
    expect(connectNoArg.action).toEqual({ type: "connect" });

    const connectWithArg = await registry.execute("/connect deepseek", DEFAULT_CTX);
    expect(connectWithArg.ok).toBe(true);
    expect(connectWithArg.action).toEqual({ type: "connect", value: "deepseek" });

    const todos = await registry.execute("/todo", DEFAULT_CTX);
    expect(todos.ok).toBe(true);
    expect(todos.action).toEqual({ type: "show_todos" });
  });
});
