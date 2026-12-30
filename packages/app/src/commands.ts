import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import {
  getOAuthDomain,
  inspectProviderCredential,
  loadAuth,
  loadConfigFile,
  parseThinkingLevel,
  resolveCompactionSettings,
  removeOAuthAccount,
  removeProvidersForOAuthDomain,
  setApiKey,
  setOAuthAccount,
  type BackendRegistration,
  type CompactionSettings,
  type ProviderConfig,
  type StoredConfig,
  type ThinkingLevel,
} from "@ringko-ai/configs";
import { createTranslator, normalizeLocale, type Translator } from "@ringko-ai/i18n";
import { Logger } from "@ringko-ai/log";
import {
  createAgentHarness,
  createDefaultToolRegistry,
  isCapabilityAllowed,
  listBackendRegistrations,
  parsePermissionMode,
  parseWorkflowPreset,
  startBackendServer,
  stopRemoteBackend,
  type AgentHarness,
  type PermissionMode,
  type WorkflowPreset,
} from "@ringko-ai/runtime";
import {
  loginAnthropicOAuth,
  loginGeminiOAuth,
  loginOpenAiOAuth,
  type OAuthTokenResponse,
} from "@ringko-ai/sdk";
import { launchTui } from "@ringko-ai/tui";
import { formatUsage, type AppArgs } from "./args.ts";

export interface AppIo {
  out(line: string): void;
  err(line: string): void;
  prompt?(question: string): Promise<string>;
}

export interface ExecuteCommandOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly interactive?: boolean;
}

const MASKED_SECRET = "***";
const SUPPORTED_OAUTH_LOGIN_PROVIDERS = [
  "openai-oauth",
  "anthropic-oauth",
  "gemini-oauth",
] as const;

type OAuthLoginProvider = (typeof SUPPORTED_OAUTH_LOGIN_PROVIDERS)[number];

interface EffectiveConfig {
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly thinking?: ThinkingLevel;
  /** Auto-compaction settings (enabled by default). */
  readonly compaction: CompactionSettings;
  readonly model?: string;
  readonly workspace: string;
  readonly providers: readonly ProviderConfig[];
  readonly orchestratorAliases: Readonly<Record<string, string>>;
  readonly stored: StoredConfig;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function canonicalWorkspaceKey(workspacePath: string): string {
  const resolved = resolve(workspacePath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isInteractiveSession(options: ExecuteCommandOptions): boolean {
  if (options.interactive !== undefined) {
    return options.interactive;
  }
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function resolvePromptFn(
  io: AppIo,
  options: ExecuteCommandOptions,
): ((question: string) => Promise<string>) | undefined {
  if (io.prompt !== undefined) {
    return io.prompt.bind(io);
  }
  if (!isInteractiveSession(options)) {
    return undefined;
  }
  return async (question: string): Promise<string> => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      return await rl.question(question);
    } finally {
      rl.close();
    }
  };
}

function denyInNonInteractive(): Promise<boolean> {
  return Promise.resolve(false);
}

function waitForShutdownSignal(externalSignal?: AbortSignal): Promise<void> {
  if (externalSignal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      process.removeListener("SIGINT", onSigInt);
      process.removeListener("SIGTERM", onSigTerm);
      externalSignal?.removeEventListener("abort", onAbort);
      resolvePromise();
    };
    const onSigInt = () => finish();
    const onSigTerm = () => finish();
    const onAbort = () => finish();

    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
    externalSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

function sanitizeProviderSummary(provider: ProviderConfig, env: NodeJS.ProcessEnv) {
  return {
    name: provider.name,
    type: provider.type,
    ...(provider.baseURL !== undefined ? { baseURL: provider.baseURL } : {}),
    enabled: provider.enabled !== false,
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.name !== undefined ? { name: model.name } : {}),
      ...(model.reasoningEfforts !== undefined ? { reasoningEfforts: model.reasoningEfforts } : {}),
    })),
    credential: inspectProviderCredential(provider, env),
  };
}

function resolveEffectiveConfig(args: AppArgs, stored: StoredConfig): EffectiveConfig {
  const mode = args.modeExplicit ? args.mode : parsePermissionMode(stored.mode);
  const workflow = args.workflowExplicit ? args.workflow : parseWorkflowPreset(stored.workflow);
  const model = args.model ?? stored.model;
  const thinking = parseThinkingLevel(stored.thinking);
  const compaction = resolveCompactionSettings(stored.compaction);
  const workspace = resolve(args.workspace ?? process.cwd());
  return {
    mode,
    workflow,
    ...(thinking !== undefined ? { thinking } : {}),
    compaction,
    workspace,
    providers: stored.providers ?? [],
    orchestratorAliases: stored.orchestratorAliases ?? {},
    stored,
    ...(model !== undefined ? { model } : {}),
  };
}

function buildHarness(
  effective: EffectiveConfig,
  logger: Logger,
  env: NodeJS.ProcessEnv,
): AgentHarness {
  return createAgentHarness({
    workspace: effective.workspace,
    mode: effective.mode,
    workflow: effective.workflow,
    providers: effective.providers,
    orchestratorAliases: effective.orchestratorAliases,
    logger,
    env,
    ...(effective.stored.plugins !== undefined ? { pluginConfigs: effective.stored.plugins } : {}),
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(effective.thinking !== undefined ? { thinkingLevel: effective.thinking } : {}),
    compaction: effective.compaction,
  });
}

function formatBackendList(registrations: readonly BackendRegistration[]): string {
  return registrations
    .map((entry) => `  - pid=${entry.pid} url=${entry.url} mode=${entry.mode ?? "unknown"} workspace=${entry.workspace}`)
    .join("\n");
}

function isOAuthLoginProvider(value: string): value is OAuthLoginProvider {
  return (SUPPORTED_OAUTH_LOGIN_PROVIDERS as readonly string[]).includes(value);
}

async function handleAuthLogin(
  provider: string,
  args: AppArgs,
  io: AppIo,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<number> {
  if (!isOAuthLoginProvider(provider)) {
    io.err(
      `Unsupported OAuth login provider "${provider}". Expected one of: ${SUPPORTED_OAUTH_LOGIN_PROVIDERS.join(", ")}.`,
    );
    return 2;
  }

  const openBrowser = (authorizeUrl: string): void => {
    io.out(`Authorize URL: ${authorizeUrl}`);
  };

  let token: OAuthTokenResponse;
  if (provider === "openai-oauth") {
    token = await loginOpenAiOAuth({
      openBrowser,
      ...(args.clientId !== undefined ? { clientId: args.clientId } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  } else if (provider === "anthropic-oauth") {
    token = await loginAnthropicOAuth({
      openBrowser,
      ...(args.clientId !== undefined ? { clientId: args.clientId } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  } else {
    if (args.clientId === undefined || args.clientId.trim().length === 0) {
      io.err("Missing required --client-id for gemini-oauth login.");
      return 2;
    }
    token = await loginGeminiOAuth({
      clientId: args.clientId.trim(),
      openBrowser,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  const accountId = token.accountId ?? token.login ?? "default";
  setOAuthAccount(
    provider,
    {
      id: accountId,
      credential: {
        type: "oauth",
        access: token.accessToken,
        refresh: token.refreshToken,
        expires: token.expiresAt,
        ...(token.accountId !== undefined ? { accountId: token.accountId } : {}),
        ...(token.login !== undefined ? { login: token.login } : {}),
      },
      authenticatedAt: Date.now(),
    },
    env,
  );
  io.out(`Signed in to ${provider} (account: ${accountId}).`);
  return 0;
}

async function handleAuth(
  args: AppArgs,
  io: AppIo,
  env: NodeJS.ProcessEnv,
  translator: Translator,
  signal: AbortSignal | undefined,
): Promise<number> {
  const subcommand = args.positionals[0] ?? "status";

  if (subcommand === "status") {
    const store = loadAuth(env);
    const oauthDomains = Object.keys(store.oauth).sort();
    const apiKeyIds = Object.keys(store.apikeys).sort();

    if (oauthDomains.length === 0 && apiKeyIds.length === 0) {
      io.out(translator.t("auth.noCredentials", { provider: "any provider" }));
      return 0;
    }

    if (oauthDomains.length > 0) {
      io.out("OAuth Accounts:");
      for (const domain of oauthDomains) {
        const entry = store.oauth[domain];
        if (!entry) {
          continue;
        }
        const defaultId = entry.defaultAccountId;
        for (const account of entry.accounts) {
          const isDefault = account.id === defaultId ? " [default]" : "";
          const login = account.credential.login ? ` login=${account.credential.login}` : "";
          const expires = new Date(account.credential.expires).toISOString();
          io.out(`  - ${domain}: ${account.id}${isDefault}${login} expires=${expires}`);
        }
      }
    }

    if (apiKeyIds.length > 0) {
      io.out("API Keys:");
      for (const providerId of apiKeyIds) {
        const entry = store.apikeys[providerId];
        if (!entry) {
          continue;
        }
        const keyCount = entry.keys && entry.keys.length > 0 ? entry.keys.length : 1;
        io.out(`  - ${providerId}: ${MASKED_SECRET} (${keyCount} key(s))`);
      }
    }
    return 0;
  }

  if (subcommand === "set") {
    const providerId = args.positionals[1];
    const keyValue = args.positionals[2];
    if (!providerId || !keyValue) {
      io.err("Usage: rin auth set <provider> <key>");
      return 2;
    }
    setApiKey(providerId, keyValue, env);
    io.out(`Stored API key for "${providerId}" (${MASKED_SECRET}).`);
    return 0;
  }

  if (subcommand === "login") {
    const provider = args.positionals[1];
    if (!provider) {
      io.err(
        `Usage: rin auth login <${SUPPORTED_OAUTH_LOGIN_PROVIDERS.join("|")}>`,
      );
      return 2;
    }
    return handleAuthLogin(provider, args, io, env, signal);
  }

  if (subcommand === "logout") {
    const domain = args.positionals[1];
    if (!domain) {
      io.err("Usage: rin auth logout <domain> [accountId]");
      return 2;
    }
    const targetAccountId = args.positionals[2];
    let removedAccounts = 0;

    if (targetAccountId !== undefined) {
      if (removeOAuthAccount(domain, targetAccountId, env)) {
        removedAccounts = 1;
      }
    } else {
      const existing = getOAuthDomain(domain, env);
      for (const account of existing.accounts) {
        if (removeOAuthAccount(domain, account.id, env)) {
          removedAccounts += 1;
        }
      }
    }

    const removedProviders = removeProvidersForOAuthDomain(domain, {
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
      env,
    });

    if (removedAccounts === 0 && removedProviders.length === 0) {
      io.out(translator.t("auth.noCredentials", { provider: domain }));
      return 0;
    }

    io.out(translator.t("auth.loggedOut", { provider: domain }));
    io.out(`Removed accounts: ${removedAccounts}`);
    io.out(translator.t("auth.providersRemoved", { count: removedProviders.length }));
    return 0;
  }

  io.err(`Unknown auth subcommand "${subcommand}". Expected status, set, login, or logout.`);
  return 2;
}

function handleConfig(
  args: AppArgs,
  effective: EffectiveConfig,
  io: AppIo,
  env: NodeJS.ProcessEnv,
): number {
  const subcommand = args.positionals[0] ?? "show";
  const providers = effective.providers.map((provider) => sanitizeProviderSummary(provider, env));

  if (subcommand === "show") {
    const sanitized = {
      mode: effective.mode,
      workflow: effective.workflow,
      ...(effective.model !== undefined ? { model: effective.model } : {}),
      ...(effective.thinking !== undefined ? { thinking: effective.thinking } : {}),
      compaction: effective.compaction,
      ...(effective.stored.small_model !== undefined ? { small_model: effective.stored.small_model } : {}),
      ...(effective.stored.locale !== undefined ? { locale: effective.stored.locale } : {}),
      workspace: effective.workspace,
      orchestratorAliases: effective.orchestratorAliases,
      providers,
    };
    io.out(JSON.stringify(sanitized, null, 2));
    return 0;
  }

  if (subcommand === "providers") {
    if (providers.length === 0) {
      io.out("No providers configured.");
      return 0;
    }
    for (const provider of providers) {
      const cred = provider.credential;
      const status = cred.configured
        ? `configured (${cred.source}, count=${cred.keyCount})`
        : "not configured";
      io.out(
        `${provider.name} [${provider.type}] enabled=${String(provider.enabled)} models=${provider.models.length} credential=${status}`,
      );
    }
    return 0;
  }

  io.err(`Unknown config subcommand "${subcommand}". Expected show or providers.`);
  return 2;
}

async function handleService(
  args: AppArgs,
  effective: EffectiveConfig,
  io: AppIo,
  env: NodeJS.ProcessEnv,
  logger: Logger,
  translator: Translator,
  signal: AbortSignal | undefined,
): Promise<number> {
  const subcommand = args.positionals[0] ?? "status";

  if (subcommand === "status") {
    const registrations = listBackendRegistrations(env);
    if (registrations.length === 0) {
      io.out("No active Rin Agent backend services found.");
      return 0;
    }
    io.out(`Active Rin Agent backend services (${registrations.length}):`);
    io.out(formatBackendList(registrations));
    return 0;
  }

  if (subcommand === "stop") {
    const registrations = listBackendRegistrations(env);
    const targetKey = canonicalWorkspaceKey(effective.workspace);
    const match = registrations.find(
      (entry) => canonicalWorkspaceKey(entry.workspace) === targetKey,
    );
    if (!match) {
      io.err(`No active Rin Agent backend found for workspace "${effective.workspace}".`);
      return 1;
    }
    const result = await stopRemoteBackend(match.url);
    if (!result.ok) {
      io.err(
        `Failed to stop backend at ${match.url} (status ${result.status}): ${result.error ?? "unknown error"}`,
      );
      return 1;
    }
    io.out(translator.t("backend.stopped", { pid: match.pid }));
    return 0;
  }

  if (subcommand === "serve" || subcommand === "start") {
    const server = startBackendServer({
      workspace: effective.workspace,
      mode: effective.mode,
      workflow: effective.workflow,
      providers: effective.providers,
      orchestratorAliases: effective.orchestratorAliases,
      logger,
      env,
      webuiEnabled: false,
      ...(effective.model !== undefined ? { model: effective.model } : {}),
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
      ...(args.port !== undefined ? { port: args.port } : {}),
    });
    io.out(translator.t("backend.started", { url: server.url, pid: process.pid }));
    await waitForShutdownSignal(signal);
    await server.stop();
    io.out(translator.t("backend.stopped", { pid: process.pid }));
    return 0;
  }

  io.err(`Unknown service subcommand "${subcommand}". Expected start, status, stop, or serve.`);
  return 2;
}

async function handleWeb(
  args: AppArgs,
  effective: EffectiveConfig,
  io: AppIo,
  env: NodeJS.ProcessEnv,
  logger: Logger,
  translator: Translator,
  options: ExecuteCommandOptions,
): Promise<number> {
  const registrations = listBackendRegistrations(env);
  const promptFn = resolvePromptFn(io, options);
  const currentKey = canonicalWorkspaceKey(effective.workspace);

  if (registrations.length > 0 && promptFn !== undefined) {
    io.out(`Running Rin Agent backend(s) detected (${registrations.length}):`);
    io.out(formatBackendList(registrations));

    const sameWorkspace = registrations.find(
      (entry) => canonicalWorkspaceKey(entry.workspace) === currentKey,
    );

    if (sameWorkspace !== undefined) {
      const answer = (
        await promptFn("[a] attach (default), [s] stop and restart, [q] cancel: ")
      ).trim().toLowerCase();

      if (answer === "q" || answer === "quit" || answer === "cancel") {
        io.out(translator.t("error.cancelled"));
        return 0;
      }

      if (answer === "s" || answer === "stop") {
        const stopResult = await stopRemoteBackend(sameWorkspace.url);
        if (!stopResult.ok) {
          io.err(
            `Failed to stop existing backend at ${sameWorkspace.url} (status ${stopResult.status}): ${stopResult.error ?? "unknown error"}`,
          );
          return 1;
        }
      } else {
        io.out(translator.t("backend.attached", { url: sameWorkspace.url }));
        return 0;
      }
    } else {
      const answer = (
        await promptFn("Other Rin Agent backend(s) are already running. Stop them first? [y/N]: ")
      ).trim().toLowerCase();

      if (answer === "y" || answer === "yes") {
        for (const entry of registrations) {
          const stopResult = await stopRemoteBackend(entry.url);
          if (!stopResult.ok) {
            io.err(
              `Failed to stop backend at ${entry.url} (status ${stopResult.status}): ${stopResult.error ?? "unknown error"}`,
            );
            return 1;
          }
        }
      }
    }
  }

  const candidateDirs = [
    resolve(dirname(fileURLToPath(import.meta.url)), "../../frontend/dist"),
    resolve(dirname(fileURLToPath(import.meta.url)), "../../web/dist"),
    resolve(process.cwd(), "packages/frontend/dist"),
    resolve(process.cwd(), "packages/web/dist"),
  ];
  const webuiDir = candidateDirs.find((dir) => existsSync(join(dir, "index.html")));

  const server = startBackendServer({
    workspace: effective.workspace,
    mode: effective.mode,
    workflow: effective.workflow,
    providers: effective.providers,
    orchestratorAliases: effective.orchestratorAliases,
    ...(effective.thinking !== undefined ? { thinkingLevel: effective.thinking } : {}),
    compaction: effective.compaction,
    logger,
    env,
    webuiEnabled: true,
    ...(webuiDir !== undefined ? { webuiDir } : {}),
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
    ...(args.port !== undefined ? { port: args.port } : {}),
  });

  io.out(translator.t("backend.started", { url: server.url, pid: process.pid }));
  if (webuiDir !== undefined) {
    io.out(`Rin Agent WebUI: ${server.url}`);
  } else {
    io.out("Note: WebUI bundle not found. Run \"pnpm --filter @ringko-ai/web run build\" to build it.");
  }

  if (options.signal !== undefined || isInteractiveSession(options)) {
    await waitForShutdownSignal(options.signal);
  }
  await server.stop();
  return 0;
}

async function handleCliSurface(
  args: AppArgs,
  effective: EffectiveConfig,
  io: AppIo,
  env: NodeJS.ProcessEnv,
  logger: Logger,
  translator: Translator,
  options: ExecuteCommandOptions,
): Promise<number> {
  const interactive = isInteractiveSession(options);
  if (!interactive && options.signal === undefined) {
    io.err(
      'Interactive TUI requires a TTY terminal. Use "rin run <prompt>" for non-interactive runs or "rin web" for the backend server.',
    );
    return 1;
  }

  const server = startBackendServer({
    workspace: effective.workspace,
    mode: effective.mode,
    workflow: effective.workflow,
    providers: effective.providers,
    orchestratorAliases: effective.orchestratorAliases,
    logger,
    env,
    webuiEnabled: false,
    ...(effective.model !== undefined ? { model: effective.model } : {}),
    ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
    ...(args.port !== undefined ? { port: args.port } : {}),
  });

  if (options.signal !== undefined) {
    io.out(translator.t("backend.started", { url: server.url, pid: process.pid }));
    io.out(`mode=${effective.mode} workflow=${effective.workflow} workspace=${effective.workspace}`);
    try {
      await waitForShutdownSignal(options.signal);
      return 0;
    } finally {
      await server.stop();
    }
  }

  const harness = buildHarness(effective, logger, env);
  try {
    await launchTui({
      harness,
      ...(args.session !== undefined ? { sessionId: args.session } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
      locale: normalizeLocale(args.lang ?? effective.stored.locale),
    });
    return 0;
  } finally {
    await harness.close();
    await server.stop();
  }
}

export async function executeAppCommand(
  args: AppArgs,
  io: AppIo,
  options: ExecuteCommandOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;

  if (args.command === "help") {
    io.out(formatUsage());
    return 0;
  }

  let stored: StoredConfig;
  try {
    stored = loadConfigFile(args.configPath, env);
  } catch (error) {
    io.err(`Failed to load configuration: ${errorMessageOf(error)}`);
    return 1;
  }

  let effective: EffectiveConfig;
  try {
    effective = resolveEffectiveConfig(args, stored);
  } catch (error) {
    io.err(`Invalid configuration: ${errorMessageOf(error)}`);
    return 1;
  }

  const logger = new Logger({
    source: "app",
    minLevel: "warn",
    sink: (line, entry) => {
      if (entry.level === "warn" || entry.level === "error") {
        io.err(line);
      } else {
        io.out(line);
      }
    },
  });
  const translator = createTranslator(args.lang ?? stored.locale);

  try {
    switch (args.command) {
      case "workflows": {
        const harness = buildHarness(effective, logger, env);
        try {
          await harness.loadPlugins();
          for (const wf of harness.workflows.list()) {
            const roleList = wf.roles
              .map((role) => `${role.name}[${role.capabilities.join(",")}]`)
              .join(", ");
            io.out(`${wf.id} | ${wf.label} | maxDepth=${wf.maxDepth} | roles=${roleList} — ${wf.description}`);
          }
          return 0;
        } finally {
          await harness.close();
        }
      }

      case "tools": {
        const registry = createDefaultToolRegistry();
        for (const tool of registry.list()) {
          io.out(`${tool.name} [${tool.riskLevel}]`);
        }
        return 0;
      }

      case "config":
        return handleConfig(args, effective, io, env);

      case "session": {
        const subcommand = args.positionals[0] ?? "list";
        if (subcommand !== "list") {
          io.err(`Unknown session subcommand "${subcommand}". Expected list.`);
          return 2;
        }
        const harness = buildHarness(effective, logger, env);
        try {
          const sessions = harness.sessions.list();
          if (sessions.length === 0) {
            io.out("No sessions found.");
            return 0;
          }
          for (const item of sessions) {
            const updated = new Date(item.updatedAt).toISOString();
            io.out(
              `${item.id} | ${item.title} | model=${item.model ?? "none"} | mode=${item.mode ?? "unknown"} | updated=${updated}`,
            );
          }
          return 0;
        } finally {
          await harness.close();
        }
      }

      case "auth":
        return await handleAuth(args, io, env, translator, options.signal);

      case "run":
      case "autopilot": {
        const prompt = args.positionals.join(" ").trim();
        if (prompt.length === 0) {
          io.err(args.command === "autopilot" ? "Usage: rin autopilot <prompt>" : "Usage: rin run <prompt>");
          return 2;
        }
        const runEffective =
          args.command === "autopilot" ? { ...effective, mode: "autopilot" as const } : effective;
        const harness = buildHarness(runEffective, logger, env);
        try {
          if (runEffective.mode === "autopilot") {
            const outcome = await harness.runAutopilot(prompt, {
              ...(args.session !== undefined ? { sessionId: args.session } : {}),
              ...(args.model !== undefined ? { model: args.model } : {}),
              ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
              requestApproval: denyInNonInteractive,
              onIteration: (info) => {
                io.out(
                  `[autopilot] iteration ${info.iteration}/${info.maxIterations} completed=${info.completed} stopReason=${info.stopReason}`,
                );
              },
            });
            if (outcome.result.content.length > 0) {
              io.out(outcome.result.content);
            }
            const usageSummary = `input=${outcome.totalUsage.inputTokens} output=${outcome.totalUsage.outputTokens} total=${outcome.totalUsage.inputTokens + outcome.totalUsage.outputTokens}`;
            io.out(
              `session=${outcome.sessionId} iterations=${outcome.iterations} completed=${outcome.completed} stopReason=${outcome.result.stopReason} usage=(${usageSummary})`,
            );
            return outcome.result.stopReason === "error" ? 1 : 0;
          }

          const outcome = await harness.runPrompt(prompt, {
            ...(args.session !== undefined ? { sessionId: args.session } : {}),
            ...(args.model !== undefined ? { model: args.model } : {}),
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            requestApproval: denyInNonInteractive,
          });
          if (outcome.result.content.length > 0) {
            io.out(outcome.result.content);
          }
          const usage = outcome.result.usage;
          const usageSummary = usage
            ? `input=${usage.inputTokens} output=${usage.outputTokens} total=${usage.inputTokens + usage.outputTokens}`
            : "unavailable";
          io.out(`session=${outcome.sessionId} stopReason=${outcome.result.stopReason} usage=(${usageSummary})`);
          return outcome.result.stopReason === "error" ? 1 : 0;
        } finally {
          await harness.close();
        }
      }

      case "swarm": {
        const prompt = args.positionals.join(" ").trim();
        if (prompt.length === 0) {
          io.err("Usage: rin swarm <prompt>");
          return 2;
        }
        if (!isCapabilityAllowed(effective.mode, "orchestrate")) {
          io.err(
            `Swarm execution requires "orchestrator" or "autopilot" mode (current mode: "${effective.mode}"). Pass --mode orchestrator.`,
          );
          return 1;
        }
        const harness = buildHarness(effective, logger, env);
        try {
          const swarmResult = await harness.runSwarm(prompt, {
            workflowId: args.workflowId,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
            requestApproval: denyInNonInteractive,
          });
          for (const response of swarmResult.responses) {
            const status = response.ok ? "ok" : "error";
            io.out(`[${response.role} | ${response.model} | ${status}] ${response.content}`);
          }
          io.out(`summary:\n${swarmResult.summary}`);
          return 0;
        } finally {
          await harness.close();
        }
      }

      case "service":
        return await handleService(args, effective, io, env, logger, translator, options.signal);

      case "web":
        return await handleWeb(args, effective, io, env, logger, translator, options);

      case "cli":
      case "tui":
        return await handleCliSurface(args, effective, io, env, logger, translator, options);

      default:
        io.err(translator.t("command.unknown", { command: String(args.command) }));
        return 2;
    }
  } catch (error) {
    io.err(errorMessageOf(error));
    return 1;
  }
}
