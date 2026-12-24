import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_THINKING_LEVELS,
  THINKING_LEVELS,
  findModelConfig,
  loadConfigFile,
  modelThinkingLevels,
  normalizeReasoningEfforts,
  parseThinkingLevel,
  reasoningEffortsForSelector,
  resolveThinkingWire,
  saveConfigFile,
  type ProviderConfig,
} from "../index.ts";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rin-configs-thinking-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("DSH-style thinking mapping", () => {
  it("uses canonical escalation order and parses known levels", () => {
    expect(THINKING_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(DEFAULT_THINKING_LEVELS).toEqual(["off", "low", "high", "max"]);
    expect(parseThinkingLevel("HIGH")).toBe("high");
    expect(parseThinkingLevel("")).toBeUndefined();
    expect(() => parseThinkingLevel("extreme")).toThrow(/Invalid thinking level/);
  });

  it("normalizes declared reasoning efforts and validates rejected shapes", () => {
    expect(normalizeReasoningEfforts({ off: "off", low: "low", high: "high", max: "xhigh" })).toEqual({
      off: "off",
      low: "low",
      high: "high",
      max: "xhigh",
    });
    // Off may omit the wire value; other levels must not.
    expect(normalizeReasoningEfforts({ off: "", high: "high" })).toEqual({ off: "", high: "high" });
    expect(() => normalizeReasoningEfforts({ low: "" })).toThrow(/must not be empty/);
    expect(() => normalizeReasoningEfforts({})).toThrow(/must declare/);
    expect(() => normalizeReasoningEfforts({ off: "off" })).toThrow(/at least one level besides "off"/);
    expect(() => normalizeReasoningEfforts({ ultra: "ultra" })).toThrow(/not supported/);
    expect(() => normalizeReasoningEfforts({ high: "x".repeat(65) })).toThrow(/at most 64/);
    expect(() => normalizeReasoningEfforts("high")).toThrow(/must be an object/);
  });

  it("offers declared levels in canonical order and defaults otherwise", () => {
    const declared = { reasoningEfforts: { max: "xhigh", off: "off", low: "low", high: "high" } };
    expect(modelThinkingLevels(declared)).toEqual(["off", "low", "high", "max"]);
    expect(modelThinkingLevels(undefined)).toEqual(["off", "low", "high", "max"]);
    expect(modelThinkingLevels({ reasoningEfforts: { xhigh: "xhigh", minimal: "minimal" } })).toEqual([
      "minimal",
      "xhigh",
    ]);
  });

  it("resolves wire values from the model map and falls back to the level name", () => {
    const model = { reasoningEfforts: { off: "", low: "low", high: "high", max: "xhigh" } };
    expect(resolveThinkingWire("off", model)).toBeUndefined();
    expect(resolveThinkingWire("max", model)).toBe("xhigh");
    expect(resolveThinkingWire("medium", model)).toBeUndefined();
    expect(resolveThinkingWire("high", undefined)).toBe("high");
    expect(resolveThinkingWire(undefined, model)).toBeUndefined();
  });

  it("finds model configs by selector and reads reasoningEfforts from config.json", () => {
    const providers: ProviderConfig[] = [
      {
        name: "llamacpp",
        type: "openai-compatible",
        baseURL: "http://127.0.0.1:9876/v1",
        models: [{ id: "qwen4-35b-a3b", reasoningEfforts: { off: "off", high: "high", max: "xhigh" } }],
      },
    ];
    expect(findModelConfig(providers, "llamacpp/qwen4-35b-a3b")?.id).toBe("qwen4-35b-a3b");
    expect(findModelConfig(providers, "missing/model")).toBeUndefined();
    expect(findModelConfig(providers, "no-slash")).toBeUndefined();
    expect(reasoningEffortsForSelector(providers, "llamacpp/qwen4-35b-a3b")).toEqual({
      off: "off",
      high: "high",
      max: "xhigh",
    });

    const file = join(tempDir(), "config.json");
    saveConfigFile(
      {
        thinking: "max",
        providers,
      },
      file,
    );
    const loaded = loadConfigFile(file);
    expect(loaded.thinking).toBe("max");
    expect(loaded.providers?.[0]?.models[0]?.reasoningEfforts).toEqual({
      off: "off",
      high: "high",
      max: "xhigh",
    });
    expect(resolveThinkingWire("max", loaded.providers?.[0]?.models[0])).toBe("xhigh");
  });

  it("round-trips the context compaction setting and rejects malformed values", () => {
    const file = join(tempDir(), "config.json");
    expect(loadConfigFile(file).compaction).toBeUndefined();
    saveConfigFile({ compaction: { enabled: false } }, file);
    expect(loadConfigFile(file).compaction).toEqual({ enabled: false });
    saveConfigFile({ compaction: { enabled: true } }, file);
    expect(loadConfigFile(file).compaction).toEqual({ enabled: true });
    writeFileSync(file, JSON.stringify({ compaction: false }));
    expect(loadConfigFile(file).compaction).toEqual({ enabled: false });
    writeFileSync(file, JSON.stringify({ compaction: { enabled: "yes" } }));
    expect(() => loadConfigFile(file)).toThrow(/compaction.enabled/);
  });
});
