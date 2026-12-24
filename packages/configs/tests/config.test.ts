import { expect, it } from "bun:test";
import {
  DEFAULT_WORKFLOW_PRESET,
  WORKFLOW_PRESETS,
  parseModelSelector,
  parseRuntimeConfig,
  parseWorkflowPreset,
  resolveWorkflowPolicy,
} from "../index.ts";

it("parses Request Review, Auto, and Turbo workflow presets", () => {
  expect(WORKFLOW_PRESETS).toEqual(["request-review", "auto", "turbo"]);
  expect(parseWorkflowPreset(undefined)).toBe(DEFAULT_WORKFLOW_PRESET);
  expect(parseWorkflowPreset("Request Review")).toBe("request-review");
  expect(parseWorkflowPreset("request-review")).toBe("request-review");
  expect(parseWorkflowPreset("Auto")).toBe("auto");
  expect(parseWorkflowPreset("Turbo")).toBe("turbo");
  expect(() => parseWorkflowPreset("unsafe")).toThrow(RangeError);
});

it("applies distinct approval policies for each workflow preset", () => {
  expect(resolveWorkflowPolicy("request-review")).toMatchObject({
    requiresApprovalForWrites: true,
    requiresApprovalForCommands: true,
    autoProceed: false,
  });
  expect(resolveWorkflowPolicy("auto")).toMatchObject({
    requiresApprovalForWrites: false,
    requiresApprovalForCommands: true,
    autoProceed: true,
  });
  expect(resolveWorkflowPolicy("turbo")).toMatchObject({
    requiresApprovalForWrites: false,
    requiresApprovalForCommands: false,
    autoProceed: true,
  });
});

it("validates providers and resolves orchestrator swarm aliases strictly", () => {
  const providers = [
    { name: "openai", type: "openai", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] },
    { name: "deepseek", type: "deepseek", models: [{ id: "deepseek-chat" }] },
  ];
  const parsed = parseRuntimeConfig({
    mode: "orchestrator",
    workflow: "Auto",
    model: "openai/gpt-5",
    providers,
    orchestratorAliases: {
      explorer: "openai/gpt-5-mini",
      coder: "deepseek/deepseek-chat",
    },
  });
  expect(parsed.mode).toBe("orchestrator");
  expect(parsed.workflow).toBe("auto");
  expect(parsed.model?.selector).toBe("openai/gpt-5");
  expect(parsed.orchestratorAliases.explorer?.selector).toBe("openai/gpt-5-mini");
  expect(parsed.orchestratorAliases.coder?.selector).toBe("deepseek/deepseek-chat");

  expect(() => parseModelSelector("missing-slash")).toThrow(RangeError);
  expect(() => parseRuntimeConfig({
    providers: [
      { name: "OpenAI", type: "openai", models: [{ id: "gpt-5" }] },
      { name: "openai", type: "openai", models: [{ id: "gpt-5" }] },
    ],
  })).toThrow(/Duplicate provider name/);
  expect(() => parseRuntimeConfig({
    providers,
    orchestratorAliases: { coder: "openai/does-not-exist" },
  })).toThrow(/Unknown model/);
});
