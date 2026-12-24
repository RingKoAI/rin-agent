import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKEND_REGISTRY_VERSION,
  OAUTH_DOMAINS,
  authFilePath,
  backendKey,
  backendsDir,
  claimBackendRegistration,
  configFilePath,
  getApiKey,
  getApiKeys,
  getOAuthAccount,
  getOAuthDomain,
  inspectProviderCredential,
  isProcessAlive,
  listBackendRegistrations,
  loadAuth,
  loadConfigFile,
  localBackendOrigin,
  readBackendRegistration,
  readJsonSafe,
  removeApiKey,
  removeBackendRegistration,
  removeOAuthAccount,
  removeProvidersForOAuthDomain,
  saveConfigFile,
  setApiKey,
  setDefaultOAuthAccount,
  setOAuthAccount,
  updateOAuthCredential,
  verifyAuthStoreIntegrity,
  writeBackendRegistration,
  writeJsonAtomic,
} from "../index.ts";

const tempDirs: string[] = [];

function createTestEnv(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "rin-configs-test-"));
  tempDirs.push(dir);
  return { dir, env: { ...process.env, RIN_HOME: dir } };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("atomic JSON persistence", () => {
  it("writes and overwrites JSON atomically and returns undefined for missing files", () => {
    const { dir } = createTestEnv();
    const target = join(dir, "nested", "data.json");

    expect(readJsonSafe(target)).toBeUndefined();

    writeJsonAtomic(target, { version: 1, label: "first" });
    expect(readJsonSafe(target)).toEqual({ version: 1, label: "first" });

    writeJsonAtomic(target, { version: 2, label: "second" });
    expect(readJsonSafe(target)).toEqual({ version: 2, label: "second" });
  });

  it("enforces maxBytes when reading JSON files", () => {
    const { dir } = createTestEnv();
    const target = join(dir, "large.json");
    writeJsonAtomic(target, { payload: "x".repeat(256) });

    expect(() => readJsonSafe(target, 32)).toThrow(RangeError);
  });
});

describe("auth store API keys", () => {
  it("stores multi-key pools and rotates round-robin", () => {
    const { env } = createTestEnv();
    setApiKey("openai", "sk-alpha, sk-beta\nsk-gamma,sk-alpha", env, {
      providerName: "OpenAI",
      providerType: "openai",
    });

    expect(getApiKeys("openai", env)).toEqual(["sk-alpha", "sk-beta", "sk-gamma"]);
    expect(getApiKey("openai", env)).toBe("sk-alpha");
    expect(getApiKey("openai", env)).toBe("sk-beta");
    expect(getApiKey("openai", env)).toBe("sk-gamma");
    expect(getApiKey("openai", env)).toBe("sk-alpha");

    expect(removeApiKey("openai", env)).toBe(true);
    expect(removeApiKey("openai", env)).toBe(false);
    expect(getApiKeys("openai", env)).toEqual([]);
    expect(getApiKey("openai", env)).toBeUndefined();
  });

  it("rejects header injection and prototype-polluting keys", () => {
    const { env } = createTestEnv();
    expect(() => setApiKey("openai", "sk-valid\r\nX-Injected: true", env)).toThrow(RangeError);
    expect(() => setApiKey("openai", "sk-valid\nX-Injected: true", env)).toThrow(RangeError);
    expect(() => setApiKey("openai", "sk-with space", env)).toThrow(RangeError);
    expect(() => setApiKey("openai", "sk-nul\0byte", env)).toThrow(RangeError);
    expect(() => setApiKey("__proto__", "sk-valid", env)).toThrow(RangeError);
    expect(() => setApiKey("constructor", "sk-valid", env)).toThrow(RangeError);
    expect(() => setApiKey("prototype", "sk-valid", env)).toThrow(RangeError);
  });

  it("fails closed on corrupt auth.json without overwriting it", () => {
    const { env } = createTestEnv();
    const path = authFilePath(env);
    writeJsonAtomic(path, { placeholder: true });
    writeFileSync(path, "{not valid json", "utf8");

    expect(() => verifyAuthStoreIntegrity(env)).toThrow(/integrity check failed/i);
    expect(() => loadAuth(env)).toThrow();
    expect(readFileSync(path, "utf8")).toBe("{not valid json");

    writeFileSync(path, JSON.stringify({ oauth: "bad-shape" }), "utf8");
    expect(() => verifyAuthStoreIntegrity(env)).toThrow(/corrupt/i);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify({ oauth: "bad-shape" }));
  });
});

describe("OAuth multi-account CRUD and credential inspection", () => {
  it("manages multiple OAuth accounts and drops empty domains", () => {
    const { env } = createTestEnv();
    expect(OAUTH_DOMAINS).toEqual([
      "openai-oauth",
      "anthropic-oauth",
      "gemini-oauth",
      "github-copilot",
      "xai-oauth",
    ]);

    expect(inspectProviderCredential({ name: "codex", type: "openai-oauth" }, env)).toEqual({
      configured: false,
      source: "none",
      keyCount: 0,
    });

    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-1",
        credential: {
          type: "oauth",
          access: "access-token-1",
          refresh: "refresh-token-1",
          expires: Date.now() + 60_000,
          login: "first-user",
        },
        authenticatedAt: 1000,
      },
      env,
    );
    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-2",
        credential: {
          type: "oauth",
          access: "access-token-2",
          refresh: "refresh-token-2",
          expires: Date.now() + 120_000,
          login: "second-user",
        },
        authenticatedAt: 2000,
      },
      env,
    );

    expect(getOAuthDomain("openai-oauth", env).accounts.length).toBe(2);
    expect(getOAuthAccount("openai-oauth", undefined, env)?.id).toBe("acct-1");
    expect(setDefaultOAuthAccount("openai-oauth", "acct-2", env)).toBe(true);
    expect(setDefaultOAuthAccount("openai-oauth", "missing", env)).toBe(false);
    expect(getOAuthAccount("openai-oauth", undefined, env)?.id).toBe("acct-2");

    expect(inspectProviderCredential({ name: "codex", type: "openai-oauth" }, env)).toEqual({
      configured: true,
      source: "oauth",
      keyCount: 2,
    });

    expect(
      updateOAuthCredential(
        "openai-oauth",
        "acct-2",
        {
          type: "oauth",
          access: "access-token-2-refreshed",
          refresh: "refresh-token-2-refreshed",
          expires: Date.now() + 180_000,
        },
        env,
      ),
    ).toBe(true);
    expect(getOAuthAccount("openai-oauth", "acct-2", env)?.credential.access).toBe(
      "access-token-2-refreshed",
    );

    expect(removeOAuthAccount("openai-oauth", "acct-2", env)).toBe(true);
    expect(getOAuthDomain("openai-oauth", env).defaultAccountId).toBe("acct-1");

    expect(removeOAuthAccount("openai-oauth", "acct-1", env)).toBe(true);
    expect(loadAuth(env).oauth["openai-oauth"]).toBeUndefined();
    expect(inspectProviderCredential({ name: "codex", type: "openai-oauth" }, env)).toEqual({
      configured: false,
      source: "none",
      keyCount: 0,
    });
  });

  it("inspects API key credentials from auth.json and env fallback", () => {
    const { env } = createTestEnv();
    const envWithKey: NodeJS.ProcessEnv = { ...env, OPENAI_API_KEY: "env-secret" };

    expect(
      inspectProviderCredential({ name: "openai", type: "openai", envVar: "OPENAI_API_KEY" }, env),
    ).toEqual({
      configured: false,
      source: "none",
      keyCount: 0,
      envVar: "OPENAI_API_KEY",
    });

    expect(
      inspectProviderCredential(
        { name: "openai", type: "openai", envVar: "OPENAI_API_KEY" },
        envWithKey,
      ),
    ).toEqual({
      configured: true,
      source: "env",
      keyCount: 1,
      envVar: "OPENAI_API_KEY",
    });

    setApiKey("openai", "sk-1,sk-2", envWithKey);
    expect(
      inspectProviderCredential(
        { name: "openai", type: "openai", envVar: "OPENAI_API_KEY" },
        envWithKey,
      ),
    ).toEqual({
      configured: true,
      source: "auth",
      keyCount: 2,
    });
  });

  it("removes orphaned OAuth providers and clears dangling default models only after last account leaves", () => {
    const { env } = createTestEnv();
    const cfgPath = configFilePath(env);

    saveConfigFile(
      {
        mode: "orchestrator",
        workflow: "auto",
        model: "codex/gpt-5",
        small_model: "codex/gpt-5-mini",
        locale: "en",
        providers: [
          { name: "codex", type: "openai-oauth", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] },
          { name: "deepseek", type: "deepseek", models: [{ id: "deepseek-chat" }] },
        ],
        orchestratorAliases: {
          explorer: "codex/gpt-5-mini",
          coder: "deepseek/deepseek-chat",
        },
      },
      cfgPath,
      env,
    );

    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-1",
        credential: { type: "oauth", access: "a1", refresh: "r1", expires: Date.now() + 60_000 },
        authenticatedAt: 1,
      },
      env,
    );
    setOAuthAccount(
      "openai-oauth",
      {
        id: "acct-2",
        credential: { type: "oauth", access: "a2", refresh: "r2", expires: Date.now() + 60_000 },
        authenticatedAt: 2,
      },
      env,
    );

    removeOAuthAccount("openai-oauth", "acct-1", env);
    expect(removeProvidersForOAuthDomain("openai-oauth", { configPath: cfgPath, env })).toEqual([]);
    expect(loadConfigFile(cfgPath, env).providers?.length).toBe(2);

    removeOAuthAccount("openai-oauth", "acct-2", env);
    expect(removeProvidersForOAuthDomain("openai-oauth", { configPath: cfgPath, env })).toEqual([
      "codex",
    ]);

    const after = loadConfigFile(cfgPath, env);
    expect(after.providers?.map((p) => p.name)).toEqual(["deepseek"]);
    expect(after.model).toBeUndefined();
    expect(after.small_model).toBeUndefined();
    expect(after.orchestratorAliases).toEqual({ coder: "deepseek/deepseek-chat" });
    expect(after.locale).toBe("en");
    expect(after.mode).toBe("orchestrator");
    expect(after.workflow).toBe("auto");
  });
});

describe("backend registry", () => {
  it("validates strict loopback HTTP origins only", () => {
    expect(localBackendOrigin("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(localBackendOrigin("http://localhost:80/")).toBe("http://localhost:80");
    expect(localBackendOrigin("http://[::1]:9000")).toBe("http://[::1]:9000");

    expect(() => localBackendOrigin("https://127.0.0.1:8787")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://0.0.0.0:8787")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://example.com:8787")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://127.0.0.1")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://user:pass@127.0.0.1:8787")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://127.0.0.1:8787/api")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://127.0.0.1:8787?x=1")).toThrow(RangeError);
    expect(() => localBackendOrigin("http://127.0.0.1:8787#frag")).toThrow(RangeError);
  });

  it("claims, detects live conflicts, lists, prunes stale/corrupt entries, and removes matching instance only", () => {
    const { dir, env } = createTestEnv();
    const wsA = join(dir, "ws-a");
    const wsB = join(dir, "ws-b");

    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-5)).toBe(false);

    const claimA = claimBackendRegistration(
      {
        workspace: wsA,
        url: "http://127.0.0.1:8787",
        pid: process.pid,
        instance: "inst-a",
        startedAt: 200,
        mode: "web",
      },
      env,
    );
    expect(claimA.version).toBe(BACKEND_REGISTRY_VERSION);

    expect(() =>
      claimBackendRegistration(
        {
          workspace: wsA,
          url: "http://127.0.0.1:8788",
          pid: process.pid,
          instance: "inst-conflict",
          startedAt: 300,
        },
        env,
      ),
    ).toThrow(/conflict/i);

    writeBackendRegistration(
      {
        workspace: wsB,
        url: "http://localhost:8790",
        pid: process.pid,
        instance: "inst-b",
        startedAt: 100,
      },
      env,
    );

    const staleWs = join(dir, "ws-stale");
    writeBackendRegistration(
      {
        workspace: staleWs,
        url: "http://127.0.0.1:8791",
        pid: 999_999_999,
        instance: "inst-stale",
        startedAt: 50,
      },
      env,
    );

    const corruptPath = join(backendsDir(env), "corrupt.json");
    writeFileSync(corruptPath, "{broken", "utf8");

    const listed = listBackendRegistrations(env);
    expect(listed.map((r) => r.instance)).toEqual(["inst-b", "inst-a"]);
    expect(readBackendRegistration(staleWs, undefined, env)).toBeUndefined();

    expect(removeBackendRegistration(wsA, undefined, "wrong-instance", env)).toBe(false);
    expect(readBackendRegistration(wsA, undefined, env)?.instance).toBe("inst-a");

    expect(removeBackendRegistration(wsA, undefined, "inst-a", env)).toBe(true);
    expect(readBackendRegistration(wsA, undefined, env)).toBeUndefined();

    const key1 = backendKey(wsA);
    const key2 = backendKey(wsA, configFilePath(env));
    expect(key1).not.toBe(key2);
  });
});
