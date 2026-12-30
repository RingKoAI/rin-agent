import { describe, expect, it } from "bun:test";
import type { ProviderConfig } from "@ringko-ai/configs";
import { ProviderHttpError } from "@ringko-ai/sdk";
import {
  DEFAULT_MODEL_CAPACITY_COOLDOWN_MS,
  SwarmModelHealthTracker,
  classifySwarmModelFailure,
} from "../src/swarm/models.ts";

interface TestModel {
  readonly id: string;
  readonly name?: string;
  readonly contextWindow?: number;
}

function providerConfig(
  name: string,
  models: readonly TestModel[],
  enabled?: boolean,
): ProviderConfig {
  return {
    name,
    type: "openai",
    ...(enabled !== undefined ? { enabled } : {}),
    models,
  };
}

const MAX_REASON_CHARS = 512;

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

describe("classifySwarmModelFailure", () => {
  it("classifies HTTP 429 and 402 failures as capacity failures and extracts the status", () => {
    const rateLimited = classifySwarmModelFailure(
      new ProviderHttpError("Provider HTTP 429: slow down", 429),
    );
    expect(rateLimited).toMatchObject({ capacity: true, status: 429 });
    expect(rateLimited.message).toContain("slow down");

    const paymentRequired = classifySwarmModelFailure({ status: 402, message: "Payment Required" });
    expect(paymentRequired).toMatchObject({ capacity: true, status: 402 });
  });

  it("classifies quota exhaustion and rate-limit signals case-insensitively", () => {
    const causes: unknown[] = [
      "insufficient_quota: You exceeded your current quota",
      "RESOURCE_EXHAUSTED",
      "Too Many Requests",
      "rate limit exceeded",
      "Request was throttled",
      { code: "insufficient_quota" },
      { message: "Quota exceeded" },
      { type: "rate_limit_error", message: "slow down" },
    ];
    for (const cause of causes) {
      expect(classifySwarmModelFailure(cause).capacity).toBe(true);
    }
  });

  it("does not treat authentication failures as capacity failures unless quota is reported", () => {
    expect(classifySwarmModelFailure(new ProviderHttpError("Unauthorized", 401))).toMatchObject({
      capacity: false,
      status: 401,
    });
    expect(classifySwarmModelFailure({ status: 403, message: "Forbidden" })).toMatchObject({
      capacity: false,
      status: 403,
    });
    expect(classifySwarmModelFailure({ status: 403, message: "rate limit exceeded" }).capacity).toBe(false);
    expect(
      classifySwarmModelFailure({ status: 403, message: "Insufficient quota for this project" }),
    ).toMatchObject({ capacity: true, status: 403 });
    expect(
      classifySwarmModelFailure({ status: 401, message: "API key has no remaining quota" }),
    ).toMatchObject({ capacity: true, status: 401 });
  });

  it("walks nested cause chains and stops on cycles and excessive depth", () => {
    const nested = new Error("outer wrapper", {
      cause: new Error("middle layer", {
        cause: { status: 429, message: "Too Many Requests" },
      }),
    });
    const classified = classifySwarmModelFailure(nested);
    expect(classified).toMatchObject({ capacity: true, status: 429 });
    expect(classified.message).toContain("outer wrapper");
    expect(classified.message).toContain("Too Many Requests");

    const cyclic = new Error("rate limit exceeded");
    cyclic.cause = cyclic;
    expect(classifySwarmModelFailure(cyclic).capacity).toBe(true);

    let deep: unknown = { status: 429, message: "Too Many Requests" };
    for (let depth = 0; depth < 20; depth += 1) {
      deep = new Error("layer " + String(depth), { cause: deep });
    }
    expect(classifySwarmModelFailure(deep).capacity).toBe(false);
  });

  it("classifies string causes and explicit HTTP status text", () => {
    const rateLimited = classifySwarmModelFailure("rate limit exceeded");
    expect(rateLimited).toMatchObject({ capacity: true });
    expect(rateLimited).not.toHaveProperty("status");
    expect(classifySwarmModelFailure("HTTP 429 Too Many Requests")).toMatchObject({
      capacity: true,
      status: 429,
    });
  });

  it("returns a bounded fallback for unknown causes without throwing", () => {
    for (const cause of [undefined, null, 42, true, {}] as const) {
      const failure = classifySwarmModelFailure(cause);
      expect(failure.capacity).toBe(false);
      expect(failure.message.length).toBeGreaterThan(0);
      expect(failure.message.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
      expect(failure.status).toBeUndefined();
    }
  });

  it("redacts credentials, strips control characters, and bounds failure messages", () => {
    const githubToken = "ghp_" + "a".repeat(36);
    const hostile =
      "Bearer super-secret-token sk-1234567890abcdef token=topsecret-value "
      + githubToken
      + "\u0007  "
      + "x".repeat(5000);
    const failure = classifySwarmModelFailure({ status: 429, message: hostile });
    expect(failure.message).not.toContain("super-secret-token");
    expect(failure.message).not.toContain("sk-1234567890abcdef");
    expect(failure.message).not.toContain("topsecret-value");
    expect(failure.message).not.toContain(githubToken);
    expect(containsControlCharacter(failure.message)).toBe(false);
    expect(failure.message.length).toBeLessThanOrEqual(MAX_REASON_CHARS);

    const whitespace = classifySwarmModelFailure({ message: "  line one\n\tline two  " });
    expect(whitespace.message).toBe("line one line two");
  });
});

describe("SwarmModelHealthTracker", () => {
  it("lists enabled provider models in deterministic order with metadata", () => {
    const providers = [
      providerConfig("Zeta", [
        { id: "z-model" },
        { id: "a-model", name: "A Model", contextWindow: 128000 },
      ]),
      providerConfig("alpha", [{ id: "beta" }, { id: "alpha" }]),
      providerConfig("disabled", [{ id: "x" }], false),
      providerConfig("empty", []),
    ];
    const rows = new SwarmModelHealthTracker().list(providers);
    expect(rows.map((row) => row.selector)).toEqual([
      "alpha/alpha",
      "alpha/beta",
      "Zeta/a-model",
      "Zeta/z-model",
    ]);
    const zetaModel = rows.find((row) => row.selector === "Zeta/a-model");
    expect(zetaModel).toEqual({
      selector: "Zeta/a-model",
      provider: "Zeta",
      model: "a-model",
      name: "A Model",
      contextWindow: 128000,
      available: true,
      defaultModel: false,
    });
    const plain = rows.find((row) => row.selector === "Zeta/z-model");
    expect(plain).toBeDefined();
    if (plain === undefined) return;
    expect("name" in plain).toBe(false);
    expect("contextWindow" in plain).toBe(false);
    expect("unavailableUntil" in plain).toBe(false);
    expect("reason" in plain).toBe(false);
  });

  it("marks only the exact configured default selector", () => {
    const providers = [providerConfig("Provider", [{ id: "model-a" }, { id: "model-b" }])];
    const tracker = new SwarmModelHealthTracker();
    const rows = tracker.list(providers, { defaultSelector: "Provider/model-b" });
    expect(rows.filter((row) => row.defaultModel).map((row) => row.selector)).toEqual([
      "Provider/model-b",
    ]);
    expect(
      tracker.list(providers, { defaultSelector: "provider/model-b" }).some((row) => row.defaultModel),
    ).toBe(false);
    expect(
      tracker.list(providers, { defaultSelector: "Provider/missing" }).some((row) => row.defaultModel),
    ).toBe(false);
  });

  it("returns an empty catalog for empty, disabled-only, and malformed providers", () => {
    const tracker = new SwarmModelHealthTracker();
    expect(tracker.list([])).toEqual([]);
    expect(tracker.list([providerConfig("disabled", [{ id: "x" }], false)])).toEqual([]);

    const malformed = [
      null,
      { name: "missing-models", type: "openai" },
      { name: "  ", type: "openai", models: [{ id: "ignored" }] },
      { name: "bad-models", type: "openai", models: "not-an-array" },
      {
        name: "openai",
        type: "openai",
        models: [null, { id: "" }, { id: "ok" }, { id: "ok", name: "duplicate" }],
      },
    ] as unknown as ProviderConfig[];
    const rows = tracker.list(malformed);
    expect(rows.map((row) => row.selector)).toEqual(["openai/ok"]);
    expect(rows[0]?.name).toBeUndefined();
  });

  it("starts a capacity cooldown with the injected clock and expires it at the boundary", () => {
    let now = 1_000;
    const tracker = new SwarmModelHealthTracker({ now: () => now, cooldownMs: 1_000 });
    const failure = tracker.recordFailure(
      "provider/model",
      new ProviderHttpError("Too Many Requests", 429),
    );
    expect(failure).toMatchObject({ capacity: true, status: 429, unavailableUntil: 2_000 });
    expect(tracker.isAvailable("provider/model")).toBe(false);
    expect(tracker.isAvailable("provider/model", 1_500)).toBe(false);
    now = 1_999;
    expect(tracker.isAvailable("provider/model")).toBe(false);
    now = 2_000;
    expect(tracker.isAvailable("provider/model")).toBe(true);
  });

  it("uses the default cooldown for missing or invalid overrides", () => {
    const defaulted = new SwarmModelHealthTracker({ now: () => 0 });
    const failure = defaulted.recordFailure("provider/model", { status: 429, message: "rate limit" });
    expect(failure.unavailableUntil).toBe(DEFAULT_MODEL_CAPACITY_COOLDOWN_MS);

    for (const cooldownMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const tracker = new SwarmModelHealthTracker({ now: () => 0, cooldownMs });
      expect(tracker.recordFailure("provider/model", { status: 429 }).unavailableUntil).toBe(
        DEFAULT_MODEL_CAPACITY_COOLDOWN_MS,
      );
    }
  });

  it("clamps cooldown arithmetic to the safe timestamp range", () => {
    const tracker = new SwarmModelHealthTracker({
      now: () => Number.MAX_SAFE_INTEGER - 1,
      cooldownMs: Number.MAX_SAFE_INTEGER,
    });
    const failure = tracker.recordFailure("provider/model", { status: 429 });
    expect(failure.unavailableUntil).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("does not mark non-capacity failures unavailable and keeps an existing cooldown", () => {
    let now = 0;
    const tracker = new SwarmModelHealthTracker({ now: () => now, cooldownMs: 1_000 });
    const unauthorized = tracker.recordFailure(
      "provider/model",
      new ProviderHttpError("Unauthorized", 401),
    );
    expect(unauthorized).toMatchObject({ capacity: false, status: 401 });
    expect(unauthorized.unavailableUntil).toBeUndefined();
    expect(tracker.isAvailable("provider/model")).toBe(true);

    tracker.recordFailure("provider/model", { status: 429, message: "rate limit" });
    now = 500;
    const forbidden = tracker.recordFailure("provider/model", new ProviderHttpError("Forbidden", 403));
    expect(forbidden.capacity).toBe(false);
    expect(forbidden.unavailableUntil).toBeUndefined();
    expect(tracker.isAvailable("provider/model")).toBe(false);

    const rows = tracker.list([providerConfig("provider", [{ id: "model" }])]);
    expect(rows[0]).toMatchObject({
      available: false,
      unavailableUntil: 1_000,
      reason: "rate limit",
    });
  });

  it("clears a cooldown on success or clear and clears all records when selector is omitted", () => {
    const now = 0;
    const tracker = new SwarmModelHealthTracker({ now: () => now, cooldownMs: 1_000 });
    tracker.recordFailure("provider/a", { status: 429, message: "rate limit" });
    tracker.recordFailure("provider/b", { status: 429, message: "rate limit" });
    tracker.recordSuccess("provider/a");
    expect(tracker.isAvailable("provider/a")).toBe(true);
    expect(tracker.isAvailable("provider/b")).toBe(false);

    tracker.clear("provider/b");
    expect(tracker.isAvailable("provider/b")).toBe(true);

    tracker.recordFailure("provider/a", { status: 429, message: "rate limit" });
    tracker.recordFailure("provider/b", { status: 429, message: "rate limit" });
    tracker.clear();
    expect(tracker.isAvailable("provider/a")).toBe(true);
    expect(tracker.isAvailable("provider/b")).toBe(true);
  });

  it("reports cooldown details from list and omits them after expiry", () => {
    let now = 100;
    const tracker = new SwarmModelHealthTracker({ now: () => now, cooldownMs: 50 });
    const providers = [providerConfig("Provider", [{ id: "model" }])];
    tracker.recordFailure("Provider/model", { status: 429, message: "quota exhausted" });
    let rows = tracker.list(providers);
    expect(rows[0]).toMatchObject({
      selector: "Provider/model",
      available: false,
      unavailableUntil: 150,
      reason: "quota exhausted",
      defaultModel: false,
    });
    now = 149;
    expect(tracker.isAvailable("Provider/model")).toBe(false);
    now = 150;
    rows = tracker.list(providers);
    expect(rows[0]?.available).toBe(true);
    expect(rows[0]?.unavailableUntil).toBeUndefined();
    expect(rows[0]?.reason).toBeUndefined();
    if (rows[0] === undefined) return;
    expect("unavailableUntil" in rows[0]).toBe(false);
    expect("reason" in rows[0]).toBe(false);
  });

  it("stores a sanitized and bounded cooldown reason", () => {
    const tracker = new SwarmModelHealthTracker({ now: () => 0, cooldownMs: 1_000 });
    tracker.recordFailure("Provider/model", {
      status: 429,
      message: "Bearer secret-token " + "y".repeat(2_000),
    });
    const rows = tracker.list([providerConfig("Provider", [{ id: "model" }])]);
    const reason = rows[0]?.reason ?? "";
    expect(reason.length).toBeGreaterThan(0);
    expect(reason.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
    expect(reason).not.toContain("secret-token");
  });

  it("ignores unusable selectors when recording capacity failures", () => {
    const tracker = new SwarmModelHealthTracker({ now: () => 0, cooldownMs: 1_000 });
    const failure = tracker.recordFailure("missing-slash", { status: 429, message: "rate limit" });
    expect(failure.capacity).toBe(true);
    expect(failure.unavailableUntil).toBeUndefined();
    expect(tracker.isAvailable("missing-slash")).toBe(true);
  });
});
