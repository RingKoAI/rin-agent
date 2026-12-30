import { CommandRegistry, createDefaultCommandRegistry, type CommandResult } from "@ringko-ai/command";
import {
  DEFAULT_COMPACTION_SETTINGS,
  instructionsText,
  isCapabilityAllowed,
  isThinkingLevel,
  loadInstructions,
  resolveConfiguredModel,
  resolveCompactionSettings,
  resolveThinkingWire,
  type CompactionSettings,
  type PermissionMode,
  type PluginConfigEntry,
  type ProviderConfig,
  type ThinkingLevel,
  type WorkflowPreset,
} from "@ringko-ai/configs";
import { EventBus, TimerScheduler, WakeupQueue, formatWakeupPrompt } from "@ringko-ai/event";
import { Logger } from "@ringko-ai/log";
import { PluginRegistry, discoverAndLoadPlugins } from "@ringko-ai/plugins";
import {
  Agent,
  DEFAULT_CONTEXT_WINDOW,
  createProviderClient,
  estimateMessageTokens,
  safeJsonParseObject,
  selectCompactionTail,
  summaryTranscript,
  type AgentEvent,
  type AgentRunResult,
  type ChatMessage,
  type CompactionRecord,
  type ProviderClient,
  type ToolSpec,
} from "@ringko-ai/sdk";
import { SessionStore, replayMessages, type SessionMessage } from "@ringko-ai/session";
import { TaskScheduler } from "@ringko-ai/task";
import {
  DEFAULT_MAX_LOOP_ITERATIONS,
  HARD_MAX_LOOP_ITERATIONS,
  SkillRegistry,
  TodoStore,
  ToolRegistry,
  askUserTool,
  createTaskTool,
  createTodoTools,
  deleteFileTool,
  grepTool,
  readFileTool,
  runLoop,
  shellTool,
  treeTool,
  writeFileTool,
  type SubtaskRequest,
  type SubtaskRunner,
  type TodoItem,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "@ringko-ai/tool";
import {
  SUBSWARM_REPORTING_RULES,
  SwarmMessageBoard,
  SwarmRoster,
  SwarmRouter,
  WorkflowRegistry,
  getBuiltinRolePreset,
  type BoardMessage,
  type RosterMember,
  type SwarmCapability,
  type SwarmRoleDef,
} from "@ringko-ai/workflow";
import { resolveProviderAuth } from "./credentials.ts";
import { createRuntime, type RinRuntime, type RuntimeOptions } from "./orchestrator.ts";
import { runtimeSystemPrompt } from "./runtime-prompt.ts";
import { NATIVE_SWARM_COORDINATOR_GUIDE } from "./swarm/prompts.ts";
import { SwarmManager, type SwarmManagerOptions } from "./swarm/manager.ts";

export interface DefaultToolRegistryOptions {
  readonly taskRunner?: SubtaskRunner;
  readonly currentDepth?: number;
  readonly maxDepth?: number;
  readonly todos?: TodoStore;
  readonly onTodoChange?: (items: readonly TodoItem[]) => void;
}

/**
 * Create a ToolRegistry populated with Rin Agent's standard workspace, shell, and subtask tools.
 */
export function createDefaultToolRegistry(
  options: DefaultToolRegistryOptions = {},
): ToolRegistry {
  const registry = new ToolRegistry();
  const [todoReadTool, todoWriteTool] = createTodoTools(
    options.todos ?? new TodoStore(),
    options.onTodoChange,
  );
  registry
    .register(readFileTool)
    .register(writeFileTool)
    .register(deleteFileTool)
    .register(treeTool)
    .register(grepTool)
    .register(shellTool)
    .register(askUserTool)
    .register(todoReadTool)
    .register(todoWriteTool)
    .register(
      createTaskTool(options.taskRunner, {
        ...(options.currentDepth !== undefined ? { currentDepth: options.currentDepth } : {}),
        ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
      }),
    );
  return registry;
}

export interface SwarmRoleResponse {
  readonly role: string;
  readonly model: string;
  readonly content: string;
  readonly ok: boolean;
}

export interface SwarmRunResult {
  readonly workflowId: string;
  readonly summary: string;
  readonly responses: ReadonlyArray<SwarmRoleResponse>;
}

export interface HarnessOptions extends RuntimeOptions {
  readonly runtime?: RinRuntime;
  readonly logger?: Logger;
  readonly sessions?: SessionStore;
  readonly todos?: TodoStore;
  readonly tools?: ToolRegistry;
  readonly commands?: CommandRegistry;
  readonly scheduler?: TaskScheduler;
  readonly workflows?: WorkflowRegistry;
  readonly events?: EventBus;
  readonly wakeups?: WakeupQueue;
  readonly timers?: TimerScheduler;
  readonly pluginRegistry?: PluginRegistry;
  readonly skills?: SkillRegistry;
  readonly pluginConfigs?: readonly PluginConfigEntry[];
  readonly env?: NodeJS.ProcessEnv;
  readonly providerTimeoutMs?: number;
  readonly providerMaxRetries?: number;
  /** Native swarm timers and injected dependencies; defaults are production settings. */
  readonly swarm?: SwarmManagerOptions;
  /** Selected thinking level; mapped per model via reasoningEfforts, omitted for provider default. */
  readonly thinkingLevel?: ThinkingLevel;
  /** Auto-compaction / context pruning settings (enabled by default). */
  readonly compaction?: Partial<CompactionSettings>;
  /** Legacy shorthand for compaction.enabled. */
  readonly contextCompaction?: boolean;
}

export interface ResolvedClient {
  readonly client: ProviderClient;
  readonly model: string;
  readonly provider: string;
}

export interface RunPromptOptions {
  readonly sessionId?: string;
  readonly model?: string;
  readonly systemPrompt?: string;
  /** Optional stable marker placed at the start of the recorded user message, before pending wakeup notifications. */
  readonly promptPrefix?: string;
  readonly maxTurns?: number;
  readonly signal?: AbortSignal;
  readonly requestApproval?: ToolContext["requestApproval"];
  readonly askUser?: ToolContext["askUser"];
  readonly onEvent?: (event: AgentEvent) => void;
}

export const DEFAULT_AUTOPILOT_PROMISE = "TASK_COMPLETE";

export interface RunPromptResult {
  readonly sessionId: string;
  readonly result: AgentRunResult;
}

interface SessionAgentTurnOptions {
  readonly sessionId: string;
  readonly prompt: string;
  readonly resolved: ResolvedClient;
  readonly systemPrompt?: string;
  readonly tools: ToolRegistry;
  readonly workspace: string;
  readonly maxTurns?: number;
  readonly signal?: AbortSignal;
  readonly requestApproval?: ToolContext["requestApproval"];
  readonly askUser?: ToolContext["askUser"];
  readonly stopTools?: ReadonlySet<string>;
  readonly onEvent?: (event: AgentEvent) => void;
}

export interface SwarmWorkerTurnRequest {
  readonly sessionId: string;
  readonly prompt: string;
  readonly modelSelector: string;
  readonly rolePrompt: string;
  readonly workspace: string;
  readonly tools: ToolRegistry;
  readonly signal?: AbortSignal;
  readonly maxTurns?: number;
  readonly stopTools?: readonly string[];
  readonly onEvent?: (event: AgentEvent) => void;
}

export const DEFAULT_SWARM_WORKER_MAX_TURNS = 50;

export interface AutopilotIterationInfo {
  readonly iteration: number;
  readonly maxIterations: number;
  readonly completed: boolean;
  readonly stopReason: AgentRunResult["stopReason"];
}

export interface AutopilotRunOptions extends RunPromptOptions {
  readonly maxIterations?: number;
  readonly completionPromise?: string;
  readonly onIteration?: (info: AutopilotIterationInfo) => void;
}

export interface AutopilotRunOutcome {
  readonly sessionId: string;
  readonly result: AgentRunResult;
  readonly iterations: number;
  readonly completed: boolean;
  readonly cancelled: boolean;
  readonly totalUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
  };
}

export interface RunSwarmOptions {
  readonly workflowId?: string;
  readonly signal?: AbortSignal;
  readonly requestApproval?: ToolContext["requestApproval"];
  readonly askUser?: ToolContext["askUser"];
  readonly onBoardMessage?: (msg: BoardMessage) => void;
}

function toToolSpec(tool: ToolDefinition<unknown>): ToolSpec {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}

function toSortedToolSpecs(tools: readonly ToolDefinition<unknown>[]): ToolSpec[] {
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toToolSpec);
}

function toChatMessages(messages: readonly SessionMessage[]): ChatMessage[] {
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
    ...(msg.reasoningContent !== undefined ? { reasoningContent: msg.reasoningContent } : {}),
    ...(msg.toolCalls !== undefined ? { toolCalls: msg.toolCalls } : {}),
    ...(msg.toolCallId !== undefined ? { toolCallId: msg.toolCallId } : {}),
    ...(msg.toolName !== undefined ? { toolName: msg.toolName } : {}),
  }));
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findProviderConfig(
  providers: readonly ProviderConfig[],
  providerName: string,
): ProviderConfig | undefined {
  const lower = providerName.toLowerCase();
  return providers.find((item) => item.name.toLowerCase() === lower);
}

function filterToolsByCapabilities(
  registry: ToolRegistry,
  capabilities: readonly SwarmCapability[],
): ToolDefinition<unknown>[] {
  const allowed = new Set<SwarmCapability>(capabilities);
  return registry.list().filter((tool) => allowed.has(tool.riskLevel));
}

function buildSwarmSummary(workflowId: string, responses: readonly SwarmRoleResponse[]): string {
  if (responses.length === 0) {
    return `Swarm workflow "${workflowId}" finished with no role responses.`;
  }
  const lines = responses.map((entry) => {
    const status = entry.ok ? "ok" : "error";
    const preview = entry.content.trim().length > 0 ? entry.content.trim() : "(no output)";
    return `[${entry.role} | ${entry.model} | ${status}] ${preview}`;
  });
  return lines.join("\n");
}

/**
 * Runtime execution harness wiring configuration, credentials, sessions, tools,
 * commands, task scheduling, and multi-agent swarm workflows.
 */
export class AgentHarness {
  readonly runtime: RinRuntime;
  readonly logger: Logger;
  readonly sessions: SessionStore;
  readonly todos: TodoStore;
  readonly tools: ToolRegistry;
  readonly commands: CommandRegistry;
  readonly scheduler: TaskScheduler;
  readonly workflows: WorkflowRegistry;
  readonly events: EventBus;
  readonly wakeups: WakeupQueue;
  readonly timers: TimerScheduler;
  readonly plugins: PluginRegistry;
  readonly skills: SkillRegistry;
  readonly env: NodeJS.ProcessEnv;
  /** Native swarm lifecycle: persistent board, roster, worker runs, and monitor timers. */
  readonly swarm: SwarmManager;
  /** Tool names present before plugin loading; native swarm workers only inherit these. */
  private readonly coreToolNames: ReadonlySet<string>;
  thinkingLevel: ThinkingLevel | undefined;
  private compactionSettings: CompactionSettings;
  private readonly pluginConfigs: readonly PluginConfigEntry[] | undefined;
  private pluginsLoadPromise: Promise<PluginRegistry> | undefined;

  private readonly providerTimeoutMs: number | undefined;
  private readonly providerMaxRetries: number | undefined;
  private readonly startedAt: Date;

  constructor(options: HarnessOptions = {}) {
    this.startedAt = new Date();
    this.env = options.env ?? process.env;
    this.runtime = options.runtime ?? createRuntime(options);
    this.logger = options.logger ?? new Logger({ minLevel: "info" });
    this.sessions = options.sessions ?? new SessionStore({
      workspace: this.runtime.workspace,
      env: this.env,
    });
    this.todos = options.todos ?? new TodoStore();
    this.events = options.events ?? new EventBus();
    this.wakeups = options.wakeups ?? new WakeupQueue({ bus: this.events });
    this.timers = options.timers ?? new TimerScheduler({ bus: this.events, wakeups: this.wakeups });
    this.tools = options.tools ?? createDefaultToolRegistry({
      taskRunner: (request, ctx) => this.runSubtask(request, ctx),
      todos: this.todos,
      onTodoChange: (items) => {
        this.events.emit({
          kind: "todo.updated",
          source: "todo_write",
          payload: { items },
        });
      },
    });
    this.coreToolNames = new Set(this.tools.list().map((tool) => tool.name));
    this.commands = options.commands ?? createDefaultCommandRegistry();
    this.scheduler = options.scheduler ?? new TaskScheduler();
    this.workflows = options.workflows ?? new WorkflowRegistry();
    this.plugins = options.pluginRegistry ?? new PluginRegistry();
    this.skills = options.skills ?? new SkillRegistry();
    this.pluginConfigs = options.pluginConfigs;
    this.providerTimeoutMs = options.providerTimeoutMs;
    this.providerMaxRetries = options.providerMaxRetries;
    if (options.thinkingLevel !== undefined && !isThinkingLevel(options.thinkingLevel)) {
      throw new RangeError(`Invalid thinking level "${String(options.thinkingLevel)}".`);
    }
    this.thinkingLevel = options.thinkingLevel;
    this.compactionSettings = resolveCompactionSettings({
      ...DEFAULT_COMPACTION_SETTINGS,
      ...options.compaction,
      ...(options.contextCompaction !== undefined ? { enabled: options.contextCompaction } : {}),
    });
    this.swarm = new SwarmManager(this, options.swarm);
  }

  /**
   * Load Rin runtime identity/environment, ambient AGENTS.md/CLAUDE.md instructions,
   * loaded skills, and an explicit prompt. The workspace override lets a swarm worker
   * describe its isolated worktree/clone without changing the harness workspace.
   */
  private buildSystemPrompt(
    explicit?: string,
    modelId?: string,
    workspace = this.runtime.workspace,
    coordinatorSwarm = false,
  ): string {
    const runtimeBlock = runtimeSystemPrompt({
      workspace,
      mode: this.runtime.mode,
      workflow: this.runtime.workflow,
      ...(modelId !== undefined ? { modelId } : {}),
      now: this.startedAt,
    });
    const projectInstructions = instructionsText(
      loadInstructions({ cwd: workspace, env: this.env }),
    );
    const loadedSkills = [...this.skills.list()].sort((a, b) => a.name.localeCompare(b.name));
    const skillsSection =
      loadedSkills.length > 0
        ? [
            "Available Skills (read SKILL.md when relevant):",
            ...loadedSkills.map((skill) => `- ${skill.name}: ${skill.description} (${skill.path})`),
          ].join("\n")
        : "";
    const swarmSection = coordinatorSwarm ? NATIVE_SWARM_COORDINATOR_GUIDE : "";
    return [runtimeBlock, projectInstructions, skillsSection, swarmSection, explicit ?? ""]
      .filter((part) => part.trim().length > 0)
      .join("\n\n");
  }

  /** Configured model context window, or the SDK default when unset. */
  private contextWindowFor(providerName: string, modelId: string): number {
    const provider = this.runtime.providers.find(
      (entry) => entry.name.toLowerCase() === providerName.toLowerCase(),
    );
    const model = provider?.models.find((entry) => entry.id === modelId);
    return model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  private appendRetainedEvents(sessionId: string, retained: readonly ChatMessage[]): void {
    for (const message of retained) {
      if (message.role === "user") {
        this.sessions.append(sessionId, { type: "user", content: message.content });
      } else if (message.role === "assistant") {
        this.sessions.append(sessionId, {
          type: "assistant",
          content: message.content,
          ...(message.reasoningContent !== undefined ? { reasoningContent: message.reasoningContent } : {}),
          ...(message.toolCalls !== undefined ? { toolCalls: message.toolCalls } : {}),
        });
        for (const call of message.toolCalls ?? []) {
          this.sessions.append(sessionId, {
            type: "tool_call",
            toolCallId: call.id,
            toolName: call.name,
            arguments: call.arguments,
          });
        }
      } else if (message.role === "tool") {
        this.sessions.append(sessionId, {
          type: "tool_result",
          toolCallId: message.toolCallId ?? "",
          toolName: message.toolName ?? "tool",
          content: message.content,
        });
      }
    }
  }

  /** Map the selected thinking level to the active model's configured wire value. */
  private wireForModel(providerName: string, modelId: string): string | undefined {
    if (this.thinkingLevel === undefined) return undefined;
    const provider = this.runtime.providers.find(
      (entry) => entry.name.toLowerCase() === providerName.toLowerCase(),
    );
    const model = provider?.models.find((entry) => entry.id === modelId);
    return resolveThinkingWire(this.thinkingLevel, model);
  }

  /**
   * Discover and load configured, workspace, and global plugins into this harness.
   * Safe to call multiple times; subsequent calls return the cached load unless reload is true.
   */
  async loadPlugins(reload = false): Promise<PluginRegistry> {
    if (!reload && this.pluginsLoadPromise !== undefined) {
      return this.pluginsLoadPromise;
    }
    if (reload) {
      this.plugins.clear();
    }
    const configured = this.pluginConfigs ?? this.runtime.plugins;
    this.pluginsLoadPromise = discoverAndLoadPlugins(
      {
        workspace: this.runtime.workspace,
        env: this.env,
        configured,
        targets: {
          registerTool: (tool) => {
            this.tools.register(tool);
          },
          registerCommand: (command) => {
            this.commands.register(command);
          },
          registerWorkflow: (workflow) => {
            this.workflows.register(workflow);
          },
          registerSkill: (skill) => {
            this.skills.register(skill);
          },
        },
      },
      this.plugins,
    ).then((registry) => {
      for (const err of registry.errors()) {
        this.logger.warn(`Plugin "${err.id}" failed to load: ${err.error}`);
      }
      return registry;
    });
    return this.pluginsLoadPromise;
  }

  /**
   * Resolve a model selector against configured providers and construct a live ProviderClient.
   */
  async createClient(selector?: string): Promise<ResolvedClient> {
    const rawSelector = selector ?? this.runtime.model?.selector;
    if (rawSelector === undefined || rawSelector.trim().length === 0) {
      throw new Error("No model selector provided and no default model is configured.");
    }

    const resolved = resolveConfiguredModel(this.runtime.providers, rawSelector);
    const providerConfig = findProviderConfig(this.runtime.providers, resolved.provider);
    if (!providerConfig) {
      throw new Error(`Provider "${resolved.provider}" is not configured.`);
    }

    const auth = await resolveProviderAuth(providerConfig, { env: this.env });
    const client = createProviderClient(providerConfig, auth, {
      ...(this.providerTimeoutMs !== undefined ? { timeoutMs: this.providerTimeoutMs } : {}),
      ...(this.providerMaxRetries !== undefined ? { maxRetries: this.providerMaxRetries } : {}),
    });

    return {
      client,
      model: resolved.model,
      provider: providerConfig.name,
    };
  }

  /** Run one Agent turn against an existing session with a caller-supplied tool registry. */
  private async runSessionAgentTurn(options: SessionAgentTurnOptions): Promise<AgentRunResult> {
    const { sessionId, resolved, tools, workspace } = options;
    const initialMessages = toChatMessages(replayMessages(this.sessions.readEvents(sessionId)));
    this.sessions.append(sessionId, { type: "user", content: options.prompt });

    const toolSpecs = toSortedToolSpecs(tools.list());
    const reasoningEffort = this.wireForModel(resolved.provider, resolved.model);
    const agent = new Agent({
      client: resolved.client,
      model: resolved.model,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      tools: toolSpecs,
      initialMessages,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      contextWindow: this.contextWindowFor(resolved.provider, resolved.model),
      contextCompaction: this.compactionSettings.enabled,
      compaction: {
        ratio: this.compactionSettings.ratio,
        keepRecent: this.compactionSettings.keepRecent,
        margin: this.compactionSettings.margin,
      },
      executeTool: async (call, signal) => {
        const ctx: ToolContext = {
          workspace,
          mode: this.runtime.mode,
          workflow: this.runtime.workflow,
          ...(signal ?? options.signal ? { signal: signal ?? options.signal } : {}),
          ...(options.requestApproval !== undefined ? { requestApproval: options.requestApproval } : {}),
          ...(options.askUser !== undefined ? { askUser: options.askUser } : {}),
        };
        const result = await tools.execute(call.name, safeJsonParseObject(call.arguments), ctx);
        const stop = result.ok && options.stopTools?.has(call.name) === true;
        return {
          ok: result.ok,
          output: result.output,
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(stop ? { stop: true } : {}),
        };
      },
      sessionSink: {
        onCompaction: (record: CompactionRecord) => {
          const meta = this.sessions.getMeta(sessionId);
          this.sessions.append(sessionId, {
            type: "compaction",
            summary: record.summary,
            compactedUpToSeq: meta?.eventCount ?? 0,
          });
          this.appendRetainedEvents(sessionId, record.retained);
        },
        onEvent: (event) => {
          if (event.type === "turn_start" || event.type === "turn_end") {
            this.events.emit({
              kind: "agent.turn",
              sessionId,
              payload: event,
            });
          } else if (event.type === "reasoning_delta") {
            this.events.emit({
              kind: "agent.thinking",
              sessionId,
              payload: { text: event.text },
            });
          } else if (event.type === "text_delta") {
            this.events.emit({
              kind: "agent.text",
              sessionId,
              payload: { text: event.text },
            });
          } else if (event.type === "tool_call") {
            this.events.emit({
              kind: "agent.tool_call",
              sessionId,
              payload: event.toolCall,
            });
            this.sessions.append(sessionId, {
              type: "tool_call",
              toolCallId: event.toolCall.id,
              toolName: event.toolCall.name,
              arguments: event.toolCall.arguments,
            });
          } else if (event.type === "tool_result") {
            this.events.emit({
              kind: "agent.tool_result",
              sessionId,
              payload: {
                toolCallId: event.toolCallId,
                name: event.name,
                ok: event.result.ok,
              },
            });
            this.sessions.append(sessionId, {
              type: "tool_result",
              toolCallId: event.toolCallId,
              toolName: event.name,
              content: event.result.ok ? event.result.output : (event.result.error ?? event.result.output),
              isError: !event.result.ok,
            });
          }
          options.onEvent?.(event);
        },
      },
    });

    const result = await agent.run(
      options.prompt,
      options.signal !== undefined ? { signal: options.signal } : undefined,
    );

    // A tool-requested stop ends with tool results and no final assistant message.
    if (result.stopReason !== "tool_stop") {
      this.sessions.append(sessionId, {
        type: "assistant",
        content: result.content,
        ...(result.reasoningContent !== undefined ? { reasoningContent: result.reasoningContent } : {}),
      });
    }

    return result;
  }

  /**
   * Run a single-agent prompt, resuming or creating a persistent session and recording events.
   */
  async runPrompt(
    prompt: string,
    options: RunPromptOptions = {},
  ): Promise<RunPromptResult> {
    await this.loadPlugins();
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new RangeError("Prompt must be a non-empty string.");
    }

    const resolved = await this.createClient(options.model);
    const selector = `${resolved.provider}/${resolved.model}`;

    let sessionId: string;
    if (options.sessionId !== undefined) {
      const existing = this.sessions.getMeta(options.sessionId);
      if (!existing) {
        throw new Error("Session \"" + options.sessionId + "\" not found.");
      }
      sessionId = existing.id;
    } else {
      const created = this.sessions.create({
        title: prompt.trim().slice(0, 80),
        model: selector,
        mode: this.runtime.mode,
        workflow: this.runtime.workflow,
      });
      sessionId = created.id;
    }

    const pendingWakeups = this.wakeups.drain(sessionId);
    const promptPrefix = options.promptPrefix?.trim();
    const promptSections: string[] = [];
    if (promptPrefix !== undefined && promptPrefix.length > 0) {
      promptSections.push(promptPrefix);
    }
    if (pendingWakeups.length > 0) {
      promptSections.push(formatWakeupPrompt(pendingWakeups));
    }
    promptSections.push(prompt);
    const effectivePrompt = promptSections.join("\n\n");
    const canOrchestrate = this.runtime.canUse("orchestrate");
    const systemPrompt = this.buildSystemPrompt(
      options.systemPrompt,
      selector,
      this.runtime.workspace,
      canOrchestrate,
    );
    const toolsForRun = canOrchestrate ? this.coordinatorToolRegistry(sessionId) : this.tools;

    const result = await this.runSessionAgentTurn({
      sessionId,
      prompt: effectivePrompt,
      resolved,
      systemPrompt,
      tools: toolsForRun,
      workspace: this.runtime.workspace,
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.requestApproval !== undefined ? { requestApproval: options.requestApproval } : {}),
      ...(options.askUser !== undefined ? { askUser: options.askUser } : {}),
      ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
    });

    return { sessionId, result };
  }

  /**
   * Per-run tool registry for the main conversation. Swarm tools are added only here,
   * never to the shared harness registry, so dispatch_task sub-agents never inherit them.
   */
  private coordinatorToolRegistry(sessionId: string): ToolRegistry {
    const registry = new ToolRegistry();
    for (const tool of this.tools.list()) registry.register(tool);
    if (this.runtime.canUse("orchestrate")) {
      for (const tool of this.swarm.createCoordinatorTools(sessionId)) registry.register(tool);
    }
    return registry;
  }

  /**
   * Tools a swarm worker inherits from the base registry: pre-plugin core tools only,
   * filtered by the role capabilities. Sub-agents and user prompts are excluded because
   * background workers have no approval or user interaction channel of their own.
   */
  createSwarmWorkerToolRegistry(capabilities: readonly SwarmCapability[]): ToolRegistry {
    const allowed = new Set<SwarmCapability>(capabilities);
    const registry = new ToolRegistry();
    for (const tool of this.tools.list()) {
      if (!this.coreToolNames.has(tool.name)) continue;
      if (tool.name === "ask_user" || tool.name === "dispatch_task") continue;
      if (!allowed.has(tool.riskLevel)) continue;
      registry.register(tool);
    }
    return registry;
  }

  /**
   * Run one turn for a native swarm worker. The worker owns its session history and
   * workspace; this method resolves its model, builds the role prompt from the session
   * and workspace, and records events in the worker session.
   */
  async runSwarmWorkerTurn(request: SwarmWorkerTurnRequest): Promise<AgentRunResult> {
    if (typeof request.prompt !== "string" || request.prompt.trim().length === 0) {
      throw new RangeError("Swarm worker prompt must be a non-empty string.");
    }
    if (typeof request.rolePrompt !== "string" || request.rolePrompt.trim().length === 0) {
      throw new RangeError("Swarm worker role prompt must be a non-empty string.");
    }
    if (typeof request.workspace !== "string" || request.workspace.trim().length === 0 || request.workspace.includes("\0")) {
      throw new RangeError("Swarm worker workspace must be a non-empty path without NUL bytes.");
    }
    if (this.sessions.getMeta(request.sessionId) === undefined) {
      throw new Error("Session \"" + request.sessionId + "\" not found.");
    }

    await this.loadPlugins();
    const resolved = await this.createClient(request.modelSelector);
    const selector = `${resolved.provider}/${resolved.model}`;
    const systemPrompt = this.buildSystemPrompt(request.rolePrompt, selector, request.workspace);
    const stopTools = new Set(request.stopTools ?? []);

    return await this.runSessionAgentTurn({
      sessionId: request.sessionId,
      prompt: request.prompt,
      resolved,
      systemPrompt,
      tools: request.tools,
      workspace: request.workspace,
      maxTurns: request.maxTurns ?? DEFAULT_SWARM_WORKER_MAX_TURNS,
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(stopTools.size > 0 ? { stopTools } : {}),
      ...(request.onEvent !== undefined ? { onEvent: request.onEvent } : {}),
    });
  }

  /**
   * Execute a task continuously across bounded iterations until the completion
   * promise is emitted, an error/cancellation occurs, or maxIterations is reached.
   */
  async runAutopilot(
    prompt: string,
    options: AutopilotRunOptions = {},
  ): Promise<AutopilotRunOutcome> {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new RangeError("Autopilot prompt must be a non-empty string.");
    }
    const maxIterations = options.maxIterations ?? DEFAULT_MAX_LOOP_ITERATIONS;
    if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > HARD_MAX_LOOP_ITERATIONS) {
      throw new RangeError(
        `maxIterations must be an integer between 1 and ${HARD_MAX_LOOP_ITERATIONS}.`,
      );
    }
    const completionPromise = (options.completionPromise ?? DEFAULT_AUTOPILOT_PROMISE).trim();
    if (completionPromise.length === 0) {
      throw new RangeError("completionPromise must not be empty.");
    }

    const promiseMarker = `<promise>${completionPromise}</promise>`;
    const loopAbort = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = (): void => {
      loopAbort.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        loopAbort.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let activeSessionId = options.sessionId;
    let lastOutcome: RunPromptResult | undefined;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let errorStopped = false;

    try {
      const loopResult = await runLoop(
        async (iteration) => {
          const iterPrompt =
            iteration === 1
              ? `${prompt}\n\n[Autopilot Mode] Work autonomously and continuously until the task is genuinely complete and verified. Do not stop to ask for confirmation. When and only when the entire task is complete, include ${promiseMarker} in your response.`
              : `[Autopilot Mode — Iteration ${iteration}/${maxIterations}] Continue making progress on the task from where you left off. Verify your work and include ${promiseMarker} only when the entire task is genuinely complete.`;

          const outcome = await this.runPrompt(iterPrompt, {
            ...(activeSessionId !== undefined ? { sessionId: activeSessionId } : {}),
            ...(options.model !== undefined ? { model: options.model } : {}),
            ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
            ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
            signal: loopAbort.signal,
            ...(options.requestApproval !== undefined ? { requestApproval: options.requestApproval } : {}),
            ...(options.askUser !== undefined ? { askUser: options.askUser } : {}),
            ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
          });

          activeSessionId = outcome.sessionId;
          lastOutcome = outcome;
          totalInputTokens += outcome.result.usage.inputTokens;
          totalOutputTokens += outcome.result.usage.outputTokens;

          const completed = outcome.result.content.includes(promiseMarker);
          options.onIteration?.({
            iteration,
            maxIterations,
            completed,
            stopReason: outcome.result.stopReason,
          });

          if (outcome.result.stopReason === "error") {
            errorStopped = true;
            loopAbort.abort();
          }
          return outcome.result.content;
        },
        {
          maxIterations,
          signal: loopAbort.signal,
          completionPromise,
        },
      );

      if (lastOutcome === undefined) {
        return {
          sessionId: activeSessionId ?? "",
          result: {
            content: "",
            stopReason: "cancelled",
            turns: 0,
            messages: [],
            usage: { inputTokens: 0, outputTokens: 0 },
          },
          iterations: 0,
          completed: false,
          cancelled: true,
          totalUsage: { inputTokens: 0, outputTokens: 0 },
        };
      }

      return {
        sessionId: activeSessionId ?? lastOutcome.sessionId,
        result: lastOutcome.result,
        iterations: loopResult.iterations,
        completed: loopResult.completed,
        cancelled: !errorStopped && loopResult.cancelled,
        totalUsage: {
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
        },
      };
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** Resolve a subtask role from built-in presets, registered workflows, or a scoped default. */
  resolveSubtaskRole(roleName: string): SwarmRoleDef {
    const preset = getBuiltinRolePreset(roleName);
    if (preset !== undefined) {
      return preset;
    }
    const normalized = roleName.trim().toLowerCase();
    for (const workflow of this.workflows.list()) {
      const match = workflow.roles.find((role) => role.name.toLowerCase() === normalized);
      if (match !== undefined) {
        return match;
      }
    }
    return {
      name: normalized,
      description: `Scoped subtask worker "${normalized}".`,
      systemPrompt: `Execute the assigned "${normalized}" subtask cleanly within your workspace boundaries.\n\n${SUBSWARM_REPORTING_RULES}`,
      capabilities: ["read", "write", "execute"],
    };
  }

  /**
   * Execute a scoped sub-agent task dispatched via `dispatch_task` in orchestrator or autopilot mode.
   */
  async runSubtask(request: SubtaskRequest, ctx: ToolContext): Promise<ToolResult> {
    await this.loadPlugins();
    if (ctx.signal?.aborted) {
      return { ok: false, output: "", error: "Subtask cancelled before execution." };
    }
    if (!isCapabilityAllowed(ctx.mode, "orchestrate")) {
      return {
        ok: false,
        output: "",
        error: `Subtask dispatch is denied in "${ctx.mode}" mode.`,
      };
    }

    const roleDef = this.resolveSubtaskRole(request.role);
    const modelSelector =
      request.model
      ?? this.runtime.resolveRoleModel(roleDef.name)?.selector
      ?? roleDef.model
      ?? this.runtime.model?.selector;
    if (modelSelector === undefined) {
      return {
        ok: false,
        output: "",
        error: `No model configured for subtask role "${roleDef.name}".`,
      };
    }

    let resolved: ResolvedClient;
    try {
      resolved = await this.createClient(modelSelector);
    } catch (error) {
      return { ok: false, output: "", error: errorMessageOf(error) };
    }

    const childRegistry = new ToolRegistry();
    for (const tool of this.tools.list()) {
      if (tool.name !== "dispatch_task") {
        childRegistry.register(tool);
      }
    }
    childRegistry.register(
      createTaskTool((nextRequest, nextCtx) => this.runSubtask(nextRequest, nextCtx), {
        currentDepth: request.depth,
        maxDepth: request.maxDepth,
      }),
    );
    const allowedTools = filterToolsByCapabilities(childRegistry, roleDef.capabilities);
    const allowedNames = new Set(allowedTools.map((tool) => tool.name));
    const roleEffort = this.wireForModel(resolved.provider, resolved.model);
    const roleSystemPrompt = this.buildSystemPrompt(
      roleDef.systemPrompt,
      `${resolved.provider}/${resolved.model}`,
    );
    this.events.emit({
      kind: "sub.started",
      source: roleDef.name,
      payload: { role: roleDef.name, model: `${resolved.provider}/${resolved.model}`, depth: request.depth },
    });

    try {
      const agent = new Agent({
        client: resolved.client,
        model: resolved.model,
        ...(roleSystemPrompt !== undefined ? { systemPrompt: roleSystemPrompt } : {}),
        tools: toSortedToolSpecs(allowedTools),
        ...(roleEffort !== undefined ? { reasoningEffort: roleEffort } : {}),
        contextWindow: this.contextWindowFor(resolved.provider, resolved.model),
        contextCompaction: this.compactionSettings.enabled,
        compaction: {
          ratio: this.compactionSettings.ratio,
          keepRecent: this.compactionSettings.keepRecent,
          margin: this.compactionSettings.margin,
        },
        executeTool: async (call, callSignal) => {
          if (!allowedNames.has(call.name)) {
            return {
              ok: false,
              output: "",
              error: `Tool "${call.name}" is not allowed for role "${roleDef.name}".`,
            };
          }
          const childCtx: ToolContext = {
            workspace: ctx.workspace,
            mode: ctx.mode,
            workflow: ctx.workflow,
            ...(callSignal ?? ctx.signal ? { signal: callSignal ?? ctx.signal } : {}),
            ...(ctx.requestApproval !== undefined ? { requestApproval: ctx.requestApproval } : {}),
            ...(ctx.askUser !== undefined ? { askUser: ctx.askUser } : {}),
          };
          const result = await childRegistry.execute(
            call.name,
            safeJsonParseObject(call.arguments),
            childCtx,
          );
          return {
            ok: result.ok,
            output: result.output,
            ...(result.error !== undefined ? { error: result.error } : {}),
          };
        },
      });

      const runResult = await agent.run(
        request.prompt,
        ctx.signal !== undefined ? { signal: ctx.signal } : undefined,
      );
      const ok = runResult.stopReason !== "error" && runResult.stopReason !== "cancelled";
      const modelName = `${resolved.provider}/${resolved.model}`;
      const data = {
        role: roleDef.name,
        model: modelName,
        stopReason: runResult.stopReason,
        depth: request.depth,
      };
      if (!ok) {
        this.events.emit({
          kind: "sub.failed",
          source: roleDef.name,
          payload: { ...data, error: `Subtask "${roleDef.name}" stopped (${runResult.stopReason}).` },
        });
        return {
          ok: false,
          output: runResult.content,
          error: `Subtask "${roleDef.name}" stopped (${runResult.stopReason}).`,
          data,
        };
      }
      this.events.emit({
        kind: "sub.completed",
        source: roleDef.name,
        payload: data,
      });
      return {
        ok: true,
        output: runResult.content,
        data,
      };
    } catch (error) {
      const msg = errorMessageOf(error);
      this.events.emit({
        kind: "sub.failed",
        source: roleDef.name,
        payload: { role: roleDef.name, depth: request.depth, error: msg },
      });
      return { ok: false, output: "", error: msg };
    }
  }

  /**
   * Execute a multi-agent swarm workflow using SwarmRoster, SwarmMessageBoard, and SwarmRouter.
   * Denied unless the runtime permission mode allows "orchestrate".
   */
  async runSwarm(
    prompt: string,
    options: RunSwarmOptions = {},
  ): Promise<SwarmRunResult> {
    await this.loadPlugins();
    if (!this.runtime.canUse("orchestrate")) {
      throw new Error(
        `Swarm orchestration is denied in "${this.runtime.mode}" mode. Switch to "orchestrator" mode to run swarms.`,
      );
    }
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new RangeError("Swarm prompt must be a non-empty string.");
    }

    const workflowId = options.workflowId ?? "swarm";
    const workflow = this.workflows.get(workflowId);
    if (!workflow) {
      throw new Error(`Unknown workflow "${workflowId}".`);
    }

    const roster = new SwarmRoster(this.runtime.providers);
    const board = new SwarmMessageBoard();
    const router = new SwarmRouter(roster, board, {
      maxDepth: workflow.maxDepth,
      maxTurns: workflow.maxTurns,
    });

    const unsubscribe = board.subscribe((msg) => {
      this.events.emit({
        kind: "swarm.message",
        source: msg.from,
        payload: { workflowId, message: msg },
      });
      options.onBoardMessage?.(msg);
    });

    const roleByName = new Map(workflow.roles.map((role) => [role.name, role]));
    for (const role of workflow.roles) {
      const modelSelector =
        this.runtime.resolveRoleModel(role.name)?.selector
        ?? role.model
        ?? this.runtime.model?.selector;
      if (modelSelector === undefined) {
        throw new Error(
          `No model configured for swarm role "${role.name}" in workflow "${workflowId}".`,
        );
      }
      roster.add({
        name: role.name,
        role: role.name,
        model: modelSelector,
      });
    }

    const responses: SwarmRoleResponse[] = [];
    const dispatchMessage = async (message: BoardMessage): Promise<void> => {
      await router.dispatch(
        message,
        async (member: RosterMember, incoming: BoardMessage, signal?: AbortSignal) => {
          const roleDef = roleByName.get(member.name);
          if (!roleDef) {
            throw new Error(`Missing role definition for "${member.name}".`);
          }
          const modelSelector = member.model?.selector ?? this.runtime.model?.selector;
          if (modelSelector === undefined) {
            throw new Error(`Missing model for swarm role "${member.name}".`);
          }

          try {
            const resolved = await this.createClient(modelSelector);
            const allowedTools = filterToolsByCapabilities(this.tools, roleDef.capabilities);
            const allowedNames = new Set(allowedTools.map((tool) => tool.name));
            const roleEffort = this.wireForModel(resolved.provider, resolved.model);
            const roleSystemPrompt = this.buildSystemPrompt(
              roleDef.systemPrompt,
              `${resolved.provider}/${resolved.model}`,
            );
            const agent = new Agent({
              client: resolved.client,
              model: resolved.model,
              ...(roleSystemPrompt !== undefined ? { systemPrompt: roleSystemPrompt } : {}),
              tools: toSortedToolSpecs(allowedTools),
              maxTurns: workflow.maxTurns,
              ...(roleEffort !== undefined ? { reasoningEffort: roleEffort } : {}),
              contextWindow: this.contextWindowFor(resolved.provider, resolved.model),
              contextCompaction: this.compactionSettings.enabled,
              compaction: {
                ratio: this.compactionSettings.ratio,
                keepRecent: this.compactionSettings.keepRecent,
                margin: this.compactionSettings.margin,
              },
              executeTool: async (call, callSignal) => {
                if (!allowedNames.has(call.name)) {
                  return {
                    ok: false,
                    output: "",
                    error: `Tool "${call.name}" is not allowed for role "${roleDef.name}".`,
                  };
                }
                const ctx: ToolContext = {
                  workspace: this.runtime.workspace,
                  mode: this.runtime.mode,
                  workflow: this.runtime.workflow,
                  ...(callSignal ?? signal ? { signal: callSignal ?? signal } : {}),
                  ...(options.requestApproval !== undefined ? { requestApproval: options.requestApproval } : {}),
                  ...(options.askUser !== undefined ? { askUser: options.askUser } : {}),
                };
                const result = await this.tools.execute(
                  call.name,
                  safeJsonParseObject(call.arguments),
                  ctx,
                );
                return {
                  ok: result.ok,
                  output: result.output,
                  ...(result.error !== undefined ? { error: result.error } : {}),
                };
              },
            });

            const runResult = await agent.run(
              incoming.content,
              options.signal !== undefined ? { signal: options.signal } : undefined,
            );
            const ok = runResult.stopReason !== "error" && runResult.stopReason !== "cancelled";
            responses.push({
              role: member.name,
              model: `${resolved.provider}/${resolved.model}`,
              content: runResult.content,
              ok,
            });

            if (runResult.content.trim().length > 0) {
              const reply = board.post({
                from: member.name,
                content: runResult.content,
                depth: incoming.depth + 1,
              });
              if (reply.depth <= router.maxDepth && (reply.to.length > 0 || reply.broadcast)) {
                await dispatchMessage(reply);
              }
            }
          } catch (error) {
            responses.push({
              role: member.name,
              model: modelSelector,
              content: errorMessageOf(error),
              ok: false,
            });
            throw error;
          }
        },
        options.signal !== undefined ? { signal: options.signal } : undefined,
      );
    };

    try {
      const hasExplicitMention = /(?:^|\s)@[A-Za-z0-9][A-Za-z0-9_-]{0,23}/.test(prompt);
      const initial = board.post({
        from: "coordinator",
        content: prompt,
        depth: 0,
        broadcast: !hasExplicitMention,
      });
      await dispatchMessage(initial);
    } finally {
      unsubscribe?.();
    }

    return {
      workflowId,
      summary: buildSwarmSummary(workflowId, responses),
      responses,
    };
  }

  /**
   * Dispatch a slash command through the harness CommandRegistry.
   */
  async executeSlashCommand(input: string, sessionId?: string): Promise<CommandResult> {
    await this.loadPlugins();
    if (sessionId !== undefined) {
      const existing = this.sessions.getMeta(sessionId);
      if (!existing) {
        return {
          ok: false,
          output: "",
          error: `Session "${sessionId}" not found.`,
        };
      }
    }
    return this.commands.execute(input, {
      workspace: this.runtime.workspace,
      mode: this.runtime.mode,
      workflow: this.runtime.workflow,
      ...(this.runtime.model !== undefined ? { model: this.runtime.model.selector } : {}),
    });
  }

  /**
   * Update the active permission mode live on the underlying runtime.
   */
  setMode(mode: PermissionMode): void {
    this.runtime.setMode(mode);
  }

  /**
   * Update the active workflow preset live on the underlying runtime.
   */
  setWorkflow(workflow: WorkflowPreset): void {
    this.runtime.setWorkflow(workflow);
  }

  /**
   * Update or clear the active model selector live on the underlying runtime.
   */
  setModel(selector: string | undefined): void {
    this.runtime.setModel(selector);
  }

  /**
   * Update the live thinking level for subsequent runs; the wire value is
   * resolved per model from its configured reasoningEfforts map.
   */
  setThinkingLevel(level: ThinkingLevel | undefined): void {
    if (level !== undefined && !isThinkingLevel(level)) {
      throw new RangeError(`Invalid thinking level "${String(level)}".`);
    }
    this.thinkingLevel = level;
  }

  /** Whether auto-compaction / context pruning is enabled. */
  get contextCompaction(): boolean {
    return this.compactionSettings.enabled;
  }

  /** Toggle context compaction for subsequent runs. */
  setContextCompaction(enabled: boolean): void {
    if (typeof enabled !== "boolean") {
      throw new TypeError("contextCompaction must be a boolean.");
    }
    this.compactionSettings = { ...this.compactionSettings, enabled };
  }

  /** Resolved compaction settings (enabled, ratio, keepRecent, margin). */
  get compaction(): CompactionSettings {
    return this.compactionSettings;
  }

  setCompactionSettings(settings: Partial<CompactionSettings>): void {
    this.compactionSettings = resolveCompactionSettings({ ...this.compactionSettings, ...settings });
  }

  /**
   * Add or replace a provider configuration atomically on the live runtime.
   */
  upsertProvider(provider: ProviderConfig): void {
    this.runtime.upsertProvider(provider);
  }

  /** Replace the full provider list atomically on the live runtime. */
  replaceProviders(providers: readonly ProviderConfig[]): void {
    this.runtime.replaceProviders(providers);
  }

  /**
   * Summarize and compact a session's persisted history manually (e.g. the
   * WebUI /compact command). Refuses sessions with nothing older to shadow.
   */
  async compactSession(
    sessionId: string,
    instructions?: string,
  ): Promise<{ readonly compacted: boolean; readonly summary: string | null; readonly tokens: number }> {
    const meta = this.sessions.getMeta(sessionId);
    if (meta === undefined) {
      throw new Error(`Session "${sessionId}" not found.`);
    }
    const history = toChatMessages(replayMessages(this.sessions.readEvents(sessionId)));
    const estimate = (messages: readonly ChatMessage[]): number =>
      messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    const selection = selectCompactionTail(history, this.compactionSettings.keepRecent);
    if (selection === undefined) {
      return { compacted: false, summary: null, tokens: estimate(history) };
    }
    const transcript = summaryTranscript(selection.shadowed);
    if (transcript.length === 0) {
      return { compacted: false, summary: null, tokens: estimate(history) };
    }
    const resolved = await this.createClient(meta.model ?? undefined);
    const extra = instructions !== undefined && instructions.trim().length > 0
      ? `\n\nAdditional instructions:\n${instructions.trim()}`
      : "";
    const response = await resolved.client.generate({
      model: resolved.model,
      systemPrompt:
        "You compact an agent conversation. Preserve decisions, file paths, code facts, tool outcomes, and open tasks. Be concise and factual; no preamble.",
      messages: [
        {
          role: "user",
          content: `Summarize the conversation so far for continuity.${extra}\n\n${transcript}`,
        },
      ],
      tools: [],
    });
    const summary = response.content.trim();
    if (summary.length === 0) {
      return { compacted: false, summary: null, tokens: estimate(history) };
    }
    this.sessions.append(sessionId, {
      type: "compaction",
      summary,
      compactedUpToSeq: meta.eventCount,
    });
    this.appendRetainedEvents(sessionId, selection.retained);
    const compacted: ChatMessage[] = [
      ...history.filter((message) => message.role === "system"),
      { role: "user", content: `[Compacted context]\n${summary}` },
      ...selection.retained,
    ];
    return { compacted: true, summary, tokens: estimate(compacted) };
  }

  /**
   * Remove providers belonging to the given OAuth domain from the live runtime.
   */
  removeProvidersByDomain(domain: string): string[] {
    return this.runtime.removeProvidersByDomain(domain);
  }

  async close(): Promise<void> {
    await this.swarm.close();
    this.timers.close();
    this.wakeups.close();
    if (this.runtime.state() !== "stopped") {
      this.runtime.stop();
    }
  }
}

export function createAgentHarness(options: HarnessOptions = {}): AgentHarness {
  return new AgentHarness(options);
}
