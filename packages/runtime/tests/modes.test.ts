import { expect, it } from "bun:test";
import {
  DEFAULT_PERMISSION_MODE,
  ORCHESTRATED_PACKAGES,
  PERMISSION_MODES,
  createRuntime,
  parsePermissionMode,
  resolvePermissionPolicy,
} from "../index.ts";

it("defaults to agent mode and parses all four permission modes", () => {
  expect(PERMISSION_MODES).toEqual(["read-only", "agent", "orchestrator", "autopilot"]);
  expect(parsePermissionMode(undefined)).toBe(DEFAULT_PERMISSION_MODE);
  expect(parsePermissionMode("   ")).toBe(DEFAULT_PERMISSION_MODE);
  expect(parsePermissionMode("READ-ONLY")).toBe("read-only");
  expect(parsePermissionMode("agent")).toBe("agent");
  expect(parsePermissionMode("orchestrator")).toBe("orchestrator");
  expect(parsePermissionMode("AUTOPILOT")).toBe("autopilot");
});

it("fails closed on unknown permission modes", () => {
  expect(() => parsePermissionMode("yolo")).toThrow(RangeError);
  expect(() => parsePermissionMode("full")).toThrow(RangeError);
});

it("enforces distinct capabilities for each default permission mode", () => {
  expect(resolvePermissionPolicy("read-only")).toMatchObject({
    canRead: true,
    canWrite: false,
    canExecute: false,
    canOrchestrate: false,
  });
  expect(resolvePermissionPolicy("agent")).toMatchObject({
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: false,
  });
  expect(resolvePermissionPolicy("orchestrator")).toMatchObject({
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: true,
  });
  expect(resolvePermissionPolicy("autopilot")).toMatchObject({
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: true,
  });
});

it("tracks runtime lifecycle and rejects restart after stop", () => {
  const runtime = createRuntime({ mode: "orchestrator", workspace: "E:\\Code" });
  expect(runtime.state()).toBe("idle");
  expect(runtime.packages).toEqual(ORCHESTRATED_PACKAGES);
  expect(runtime.canUse("orchestrate")).toBe(true);
  runtime.start();
  expect(runtime.state()).toBe("running");
  runtime.stop();
  expect(runtime.state()).toBe("stopped");
  expect(() => runtime.start()).toThrow("stopped");
});

it("resolves swarm role aliases only in orchestrator mode", () => {
  const providers = [
    { name: "openai", type: "openai", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] },
  ];
  const agentRuntime = createRuntime({
    mode: "agent",
    workflow: "Request Review",
    model: "openai/gpt-5",
    providers,
    orchestratorAliases: { explorer: "openai/gpt-5-mini" },
  });
  expect(agentRuntime.workflow).toBe("request-review");
  expect(agentRuntime.resolveRoleModel("explorer")).toBeUndefined();

  const orchestratorRuntime = createRuntime({
    mode: "orchestrator",
    workflow: "Turbo",
    model: "openai/gpt-5",
    providers,
    orchestratorAliases: { explorer: "openai/gpt-5-mini" },
  });
  expect(orchestratorRuntime.workflow).toBe("turbo");
  expect(orchestratorRuntime.resolveRoleModel("explorer")?.selector).toBe("openai/gpt-5-mini");
  expect(orchestratorRuntime.resolveRoleModel("reviewer")?.selector).toBe("openai/gpt-5");
});
