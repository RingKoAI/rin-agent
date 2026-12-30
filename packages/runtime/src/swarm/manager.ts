import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveConfiguredModel, type ParsedModelSelector } from "@ringko-ai/configs";
import type { AgentEvent, AgentRunResult } from "@ringko-ai/sdk";
import { requiresApproval, type ToolDefinition } from "@ringko-ai/tool";
import {
  MAX_MESSAGE_LENGTH,
  NATIVE_SWARM_MAX_BRIEF,
  NATIVE_SWARM_MAX_ERROR,
  NATIVE_SWARM_MAX_MEMBERS,
  NATIVE_SWARM_MAX_MODEL,
  NATIVE_SWARM_MAX_TITLE,
  NATIVE_SWARM_VERSION,
  NativeSwarmStore,
  isValidWorkerName,
  parseMentions,
  patchMember,
  validateNativeSwarmOverviewDraft,
  type BoardMessage,
  type NativeSwarmBoard,
  type NativeSwarmMember,
  type NativeSwarmMeta,
  type NativeSwarmOverview,
  type NativeSwarmOverviewDraft,
  type NativeSwarmRoleKind,
  type NativeSwarmRoster,
  type NativeSwarmWakeMode,
  type NativeSwarmWorkspaceMode,
  type SwarmCapability,
} from "@ringko-ai/workflow";
import {
  SWARM_BOARD_DEFAULT_LIMIT,
  SWARM_BOARD_DEFAULT_MAX_CHARS,
  SWARM_BOARD_MAX_LIMIT,
  SWARM_KILL_WAIT_MS,
  SWARM_MONITOR_DORMANT_AFTER_MS,
  SWARM_MONITOR_MAX_TURNS,
  SWARM_MONITOR_QUIET_MS,
  SWARM_MONITOR_TICK_MS,
  SWARM_NARRATOR_MAX_TURNS,
  SWARM_SNAPSHOT_BOARD_MAX_CHARS,
  SWARM_SNAPSHOT_DEFAULT_MESSAGES,
  SWARM_SNAPSHOT_MAX_MESSAGES,
  SWARM_STATUS_MAX_ERROR,
  SWARM_WAIT_TOOL,
  SWARM_WAKE_SUMMARY_MAX,
  SWARM_WORKER_MAX_TURNS,
} from "./protocol.ts";
import { buildSwarmWakePrompt, type SwarmWakeReason } from "./prompts.ts";
import { resolveNativeSwarmRole } from "./roles.ts";
import {
  SwarmModelHealthTracker,
  type SwarmModelAvailability,
} from "./models.ts";
import { SwarmWorkspaceManager, type SwarmWorkspaceHandle } from "./workspaces.ts";
import {
  createCoordinatorSwarmTools,
  createWorkerSwarmTools,
  type SwarmWorkerTurnState,
} from "./tools.ts";
import type { AgentHarness } from "../harness.ts";

export interface SwarmStatusMember {
  readonly name: string;
  readonly role: string;
  readonly roleKind: NativeSwarmRoleKind;
  readonly sessionId: string;
  readonly model: string;
  readonly status: NativeSwarmMember["status"];
  readonly wakeMode: NativeSwarmWakeMode;
  readonly workspaceMode: NativeSwarmWorkspaceMode;
  readonly workspace: string;
  readonly ownedWorkspace: boolean;
  readonly branch?: string;
  readonly turns: number;
  readonly posts: number;
  readonly unread: number;
  readonly lastReadSeq: number;
  readonly lastPostSeq: number;
  readonly active: boolean;
  readonly lastActiveAt?: number;
  readonly lastError?: string;
}

export interface SwarmStatus {
  readonly coordinatorSessionId: string;
  readonly title: string;
  readonly head: number;
  readonly coordinatorUnread: number;
  readonly completedAt?: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly members: readonly SwarmStatusMember[];
}

export interface SwarmSnapshot extends SwarmStatus {
  readonly overview?: NativeSwarmOverview;
  readonly messages: readonly BoardMessage[];
  readonly hasMoreMessages: boolean;
}

export interface SwarmModelsResult {
  readonly defaultModel: string | null;
  readonly models: readonly SwarmModelAvailability[];
}

export interface SwarmAddWorkerInput {
  readonly name: string;
  readonly brief: string;
  readonly role?: string;
  readonly model?: string;
  readonly workspace?: NativeSwarmWorkspaceMode;
}

export interface SwarmPostResult {
  readonly message: BoardMessage;
  readonly head: number;
}

export interface SwarmBoardReadRequest {
  readonly since?: number;
  readonly limit?: number;
  readonly status?: boolean;
  readonly maxChars?: number;
}

export interface SwarmBoardReadResult {
  readonly role: "coordinator" | NativeSwarmRoleKind;
  readonly name: string | null;
  readonly title: string;
  readonly head: number;
  readonly cursor: number;
  readonly messages: readonly BoardMessage[];
  readonly hasMore: boolean;
  readonly members?: readonly SwarmStatusMember[];
}

export interface SwarmParkResult {
  readonly name: string;
  readonly wakeMode: NativeSwarmWakeMode;
  readonly cursor: number;
  readonly head: number;
}

export interface SwarmManagerOptions {
  readonly workspaceManager?: SwarmWorkspaceManager;
  readonly modelHealth?: SwarmModelHealthTracker;
  readonly monitorTickMs?: number;
  readonly monitorQuietMs?: number;
  readonly monitorDormantAfterMs?: number;
  readonly now?: () => number;
}

type SwarmWake = {
  readonly reason: SwarmWakeReason;
  readonly messages: readonly BoardMessage[];
};

interface MemberRun {
  readonly abort: AbortController;
  promise: Promise<void>;
  wakeHead: number;
}

interface SwarmInstance {
  readonly coordinatorSessionId: string;
  readonly store: NativeSwarmStore;
  readonly board: NativeSwarmBoard;
  meta: NativeSwarmMeta;
  readonly members: Map<string, NativeSwarmMember>;
  readonly runs: Map<string, MemberRun>;
  persisted: boolean;
  closed: boolean;
  monitorTimer: ReturnType<typeof setTimeout> | undefined;
  lastProgressAt: number;
}

const DEFAULT_TITLE = "Swarm";
const DONE_MARKER = "[done]";
const LEADING_MENTIONS_PATTERN = /^(?:\s*@[A-Za-z0-9][A-Za-z0-9_-]{0,23})+\s*/;

function positiveMs(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${label} must be a positive finite number.`);
  return Math.floor(value);
}

function collapseInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function boundedText(value: string, maxChars: number): string {
  const collapsed = collapseInline(value);
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 3) return collapsed.slice(0, maxChars);
  return `${collapsed.slice(0, maxChars - 3)}...`;
}

function comparePath(value: string): string {
  let canonical = value;
  try {
    canonical = realpathSync(value);
  } catch {
    canonical = resolve(value);
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function sameWorkspace(left: string, right: string): boolean {
  return comparePath(left) === comparePath(right);
}

function capMessageContent(value: string): string {
  if (value.length <= MAX_MESSAGE_LENGTH) return value;
  const marker = "\n[truncated]";
  return value.slice(0, MAX_MESSAGE_LENGTH - marker.length) + marker;
}

function isDoneMessage(content: string): boolean {
  return content.trimStart().replace(LEADING_MENTIONS_PATTERN, "").toLowerCase().startsWith(DONE_MARKER);
}

function withCoordinatorMention(content: string): string {
  const parsed = parseMentions(content);
  if (parsed.broadcast || parsed.targets.includes("coordinator")) return content;
  return "@coordinator " + content;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeWorkerName(value: unknown): string {
  if (typeof value !== "string") throw new RangeError("Worker name must be a string.");
  const name = value.trim().toLowerCase();
  if (name.length === 0) throw new RangeError("Worker name must not be empty.");
  if (!isValidWorkerName(name)) {
    throw new RangeError("Worker names must be 1-24 lowercase letters, digits, underscore, or hyphen, start with a letter or digit, and not be a reserved name (all, coordinator).");
  }
  return name;
}

async function waitForPromise(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class SwarmManager {
  private readonly harness: AgentHarness;
  private readonly workspaceManager: SwarmWorkspaceManager;
  private readonly modelHealth: SwarmModelHealthTracker;
  private readonly monitorTickMs: number;
  private readonly monitorQuietMs: number;
  private readonly monitorDormantAfterMs: number;
  private readonly now: () => number;
  private readonly instances = new Map<string, SwarmInstance>();
  private closed = false;

  constructor(harness: AgentHarness, options: SwarmManagerOptions = {}) {
    this.harness = harness;
    this.now = options.now ?? Date.now;
    this.monitorTickMs = positiveMs(options.monitorTickMs, SWARM_MONITOR_TICK_MS, "monitorTickMs");
    this.monitorQuietMs = positiveMs(options.monitorQuietMs, SWARM_MONITOR_QUIET_MS, "monitorQuietMs");
    this.monitorDormantAfterMs = positiveMs(options.monitorDormantAfterMs, SWARM_MONITOR_DORMANT_AFTER_MS, "monitorDormantAfterMs");
    if (this.monitorQuietMs > this.monitorDormantAfterMs) {
      throw new RangeError("monitorQuietMs must not exceed monitorDormantAfterMs.");
    }
    this.workspaceManager = options.workspaceManager ?? new SwarmWorkspaceManager();
    this.modelHealth = options.modelHealth ?? new SwarmModelHealthTracker({ now: () => this.now() });
  }

  /** Whether this session has a persisted swarm. Does not create loaded state. */
  hasSwarm(sessionId: string): boolean {
    if (this.instances.has(sessionId)) return true;
    try {
      return new NativeSwarmStore({
        sessionDir: this.harness.sessions.directory(sessionId),
        coordinatorSessionId: sessionId,
      }).exists();
    } catch {
      return false;
    }
  }

  private warn(message: string): void {
    try {
      this.harness.logger.warn(message, "swarm");
    } catch {
      // Logging must never break a swarm transition.
    }
  }

  private requireSession(sessionId: string) {
    const session = this.harness.sessions.getMeta(sessionId);
    if (session === undefined) throw new Error(`Session "${sessionId}" not found.`);
    if (!sameWorkspace(session.workspace, this.harness.runtime.workspace)) {
      throw new Error("This session belongs to a different workspace than the active runtime.");
    }
    return session;
  }

  private makeStore(sessionId: string): NativeSwarmStore {
    return new NativeSwarmStore({
      sessionDir: this.harness.sessions.directory(sessionId),
      coordinatorSessionId: sessionId,
    });
  }

  private hasResidualState(store: NativeSwarmStore): boolean {
    return existsSync(store.membersPath)
      || existsSync(store.overviewPath)
      || existsSync(join(store.directory, "board.jsonl"));
  }

  private loadInstance(sessionId: string): SwarmInstance | undefined {
    const loaded = this.instances.get(sessionId);
    if (loaded !== undefined) return loaded;
    const session = this.requireSession(sessionId);
    const store = this.makeStore(sessionId);
    if (!store.exists()) return undefined;
    const meta = store.readMeta();
    if (!sameWorkspace(meta.workspace, session.workspace)) {
      throw new Error("Stored swarm workspace does not match its coordinator session.");
    }
    const roster = store.readRoster();
    const members = new Map<string, NativeSwarmMember>();
    let normalized = false;
    for (const member of roster.members) {
      let next = member;
      if (member.status === "working") {
        next = patchMember(member, { status: "stopped" });
        normalized = true;
      }
      members.set(member.name, next);
    }
    const instance: SwarmInstance = {
      coordinatorSessionId: sessionId,
      store,
      board: store.board,
      meta,
      members,
      runs: new Map(),
      persisted: true,
      closed: false,
      monitorTimer: undefined,
      lastProgressAt: this.now(),
    };
    if (normalized) {
      store.writeRoster({ version: NATIVE_SWARM_VERSION, members: [...members.values()] });
    }
    this.instances.set(sessionId, instance);
    return instance;
  }

  private ensureInstance(sessionId: string): SwarmInstance {
    const loaded = this.loadInstance(sessionId);
    if (loaded !== undefined) return loaded;
    const session = this.requireSession(sessionId);
    const store = this.makeStore(sessionId);
    if (this.hasResidualState(store)) {
      throw new Error("Native swarm state is incomplete (meta.json is missing while other state exists); refusing to create a new swarm in this session.");
    }
    const now = this.now();
    const meta: NativeSwarmMeta = {
      version: NATIVE_SWARM_VERSION,
      coordinatorSessionId: sessionId,
      title: DEFAULT_TITLE,
      workspace: session.workspace,
      createdAt: now,
      updatedAt: now,
      coordinatorLastReadSeq: 0,
    };
    const instance: SwarmInstance = {
      coordinatorSessionId: sessionId,
      store,
      board: store.board,
      meta,
      members: new Map(),
      runs: new Map(),
      persisted: false,
      closed: false,
      monitorTimer: undefined,
      lastProgressAt: now,
    };
    this.instances.set(sessionId, instance);
    return instance;
  }

  private rosterOf(instance: SwarmInstance): NativeSwarmRoster {
    return { version: NATIVE_SWARM_VERSION, members: [...instance.members.values()] };
  }

  private ensurePersisted(instance: SwarmInstance): void {
    if (instance.persisted) return;
    instance.store.create(instance.meta, this.rosterOf(instance));
    instance.persisted = true;
  }

  private persistMeta(instance: SwarmInstance): void {
    if (!instance.persisted) {
      this.ensurePersisted(instance);
      return;
    }
    instance.store.writeMeta(instance.meta);
  }

  private persistRoster(instance: SwarmInstance): void {
    if (!instance.persisted) {
      this.ensurePersisted(instance);
      return;
    }
    instance.store.writeRoster(this.rosterOf(instance));
  }

  private touchMeta(instance: SwarmInstance): void {
    instance.meta = { ...instance.meta, updatedAt: this.now() };
  }

  private setCompletion(instance: SwarmInstance, completed: boolean): void {
    if (completed) {
      instance.meta = { ...instance.meta, completedAt: this.now(), updatedAt: this.now() };
    } else {
      instance.meta = { ...instance.meta, completedAt: undefined, updatedAt: this.now() };
    }
  }

  /** Build the tool definitions exposed to the user-facing coordinator session. */
  createCoordinatorTools(sessionId: string): ToolDefinition<unknown>[] {
    return createCoordinatorSwarmTools(this, sessionId);
  }

  private requireOrchestrate(): void {
    if (!this.harness.runtime.canUse("orchestrate")) {
      throw new Error("Native swarm tools require orchestrator or autopilot mode.");
    }
  }

  private defaultModel(): ParsedModelSelector {
    const current = this.harness.runtime.model;
    if (current === undefined) throw new Error("No model is configured for this workspace.");
    return resolveConfiguredModel(this.harness.runtime.providers, current.selector);
  }

  private resolveModelInput(model: string | undefined): ParsedModelSelector {
    if (model === undefined) return this.defaultModel();
    if (typeof model !== "string") throw new RangeError("Swarm model must be a string.");
    const trimmed = model.trim();
    if (trimmed.length === 0) throw new RangeError("Swarm model must not be empty when provided.");
    if (trimmed.length > NATIVE_SWARM_MAX_MODEL) {
      throw new RangeError(`Swarm model selector must be at most ${NATIVE_SWARM_MAX_MODEL} characters.`);
    }
    return resolveConfiguredModel(this.harness.runtime.providers, trimmed);
  }

  private assertModelAvailable(selector: string): void {
    const defaultSelector = this.harness.runtime.model?.selector;
    if (selector === defaultSelector) return;
    if (this.modelHealth.isAvailable(selector)) return;
    const models = this.modelHealth.list(
      this.harness.runtime.providers,
      defaultSelector !== undefined ? { defaultSelector } : undefined,
    );
    const entry = models.find((item) => item.selector === selector);
    const reason = entry?.reason !== undefined ? boundedText(entry.reason, 160) : "capacity failure";
    const until = entry?.unavailableUntil !== undefined
      ? " until " + new Date(entry.unavailableUntil).toISOString()
      : "";
    throw new Error(`Model "${selector}" is cooling down after ${reason}${until}. Choose another configured model.`);
  }

  private capabilitiesNeedApproval(capabilities: readonly SwarmCapability[]): boolean {
    for (const capability of capabilities) {
      if (requiresApproval(capability, this.harness.runtime.workflow, this.harness.runtime.mode)) {
        return true;
      }
    }
    return false;
  }

  private memberView(instance: SwarmInstance, member: NativeSwarmMember): SwarmStatusMember {
    const head = instance.board.head;
    return {
      name: member.name,
      role: member.role,
      roleKind: member.roleKind,
      sessionId: member.sessionId,
      model: member.model,
      status: member.status,
      wakeMode: member.wakeMode,
      workspaceMode: member.workspaceMode,
      workspace: member.workspace,
      ownedWorkspace: member.workspaceOwned,
      ...(member.workspaceBranch !== undefined ? { branch: member.workspaceBranch } : {}),
      turns: member.turns,
      posts: member.postCount,
      unread: Math.max(0, head - member.lastReadSeq),
      lastReadSeq: member.lastReadSeq,
      lastPostSeq: member.lastPostSeq,
      active: instance.runs.has(member.name),
      ...(member.lastActiveAt !== undefined ? { lastActiveAt: member.lastActiveAt } : {}),
      ...(member.lastError !== undefined
        ? { lastError: boundedText(member.lastError, SWARM_STATUS_MAX_ERROR) }
        : {}),
    };
  }

  private buildStatus(instance: SwarmInstance): SwarmStatus {
    const head = instance.board.head;
    return {
      coordinatorSessionId: instance.coordinatorSessionId,
      title: instance.meta.title,
      head,
      coordinatorUnread: Math.max(0, head - instance.meta.coordinatorLastReadSeq),
      ...(instance.meta.completedAt !== undefined ? { completedAt: instance.meta.completedAt } : {}),
      createdAt: instance.meta.createdAt,
      updatedAt: instance.meta.updatedAt,
      members: [...instance.members.values()].map((member) => this.memberView(instance, member)),
    };
  }

  getStatus(sessionId: string): SwarmStatus | undefined {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) return undefined;
    return this.buildStatus(instance);
  }

  listModels(): SwarmModelsResult {
    const defaultSelector = this.harness.runtime.model?.selector ?? null;
    return {
      defaultModel: defaultSelector,
      models: this.modelHealth.list(
        this.harness.runtime.providers,
        defaultSelector !== null ? { defaultSelector } : undefined,
      ),
    };
  }

  setTitle(sessionId: string, title: string): SwarmStatus {
    this.requireOrchestrate();
    if (typeof title !== "string") throw new RangeError("Swarm title must be a string.");
    const trimmed = title.trim();
    if (trimmed.length === 0 || trimmed.length > NATIVE_SWARM_MAX_TITLE) {
      throw new RangeError(`Swarm title must be between 1 and ${NATIVE_SWARM_MAX_TITLE} characters.`);
    }
    const instance = this.ensureInstance(sessionId);
    instance.meta = { ...instance.meta, title: trimmed, updatedAt: this.now() };
    this.persistMeta(instance);
    return this.buildStatus(instance);
  }

  private assertCanAdd(instance: SwarmInstance | undefined, name: string, roleKind: NativeSwarmRoleKind): void {
    if (instance === undefined) return;
    if (instance.members.size >= NATIVE_SWARM_MAX_MEMBERS) {
      throw new Error(`A swarm can have at most ${NATIVE_SWARM_MAX_MEMBERS} members.`);
    }
    if (instance.members.has(name)) {
      throw new Error(`Worker name "@${name}" is already used; killed names are not reusable.`);
    }
    if (roleKind !== "worker") {
      for (const member of instance.members.values()) {
        if (member.roleKind === roleKind && member.status !== "killed") {
          throw new Error(`A ${roleKind} is already active; kill it before adding another.`);
        }
      }
    }
  }

  private async cleanupPreparedWorker(
    workerSessionId: string | undefined,
    handle: SwarmWorkspaceHandle | undefined,
  ): Promise<void> {
    if (workerSessionId !== undefined) {
      try {
        this.harness.sessions.delete(workerSessionId);
      } catch (error) {
        this.warn(`Failed to remove prepared swarm worker session: ${errorMessageOf(error)}`);
      }
    }
    if (handle !== undefined && handle.owned) {
      try {
        await this.workspaceManager.release(handle);
      } catch (error) {
        this.warn(`Failed to release prepared swarm workspace: ${errorMessageOf(error)}`);
      }
    }
  }

  async addWorker(sessionId: string, input: SwarmAddWorkerInput): Promise<SwarmStatus> {
    this.requireOrchestrate();
    this.requireSession(sessionId);
    if (typeof input !== "object" || input === null) throw new RangeError("Invalid swarm add request.");
    const name = normalizeWorkerName(input.name);
    if (typeof input.brief !== "string") throw new RangeError("Worker brief must be a string.");
    const brief = input.brief.trim();
    if (brief.length === 0 || brief.length > NATIVE_SWARM_MAX_BRIEF) {
      throw new RangeError(`Worker brief must be between 1 and ${NATIVE_SWARM_MAX_BRIEF} characters.`);
    }
    const briefContent = `@${name} ${brief}`;
    if (briefContent.length > MAX_MESSAGE_LENGTH) {
      throw new RangeError(`Worker brief plus its mention must not exceed ${MAX_MESSAGE_LENGTH} characters.`);
    }
    if (input.role !== undefined && typeof input.role !== "string") throw new RangeError("Swarm role must be a string.");
    const role = resolveNativeSwarmRole(input.role, name);
    const workspaceMode = input.workspace ?? "inherit";
    if (workspaceMode !== "inherit" && workspaceMode !== "share" && workspaceMode !== "branch") {
      throw new RangeError("Swarm workspace mode must be inherit, share, or branch.");
    }
    if (role.roleKind !== "worker" && workspaceMode !== "inherit") {
      throw new RangeError("Narrator and monitor roles must use the inherited workspace.");
    }
    if (role.roleKind === "worker" && this.capabilitiesNeedApproval(role.capabilities)) {
      throw new Error(`Role "${role.name}" needs approval for its worker capabilities, but background workers cannot answer approval prompts under workflow "${this.harness.runtime.workflow}" in mode "${this.harness.runtime.mode}". Use a read-only role or switch to a workflow without write or execute approval.`);
    }
    const model = this.resolveModelInput(input.model);
    this.assertModelAvailable(model.selector);
    this.assertCanAdd(this.loadInstance(sessionId), name, role.roleKind);

    const rootDir = join((this.instances.get(sessionId)?.store ?? this.makeStore(sessionId)).directory, "workspaces");
    let handle: SwarmWorkspaceHandle | undefined;
    let workerSessionId: string | undefined;
    let instance: SwarmInstance | undefined;
    let memberAdded = false;
    let committed = false;
    try {
      handle = await this.workspaceManager.prepare({
        baseWorkspace: this.harness.runtime.workspace,
        rootDir,
        name,
        mode: workspaceMode,
        swarmId: sessionId,
      });
      const workerSession = this.harness.sessions.create({
        title: `Swarm ${role.roleKind} @${name}`,
        model: model.selector,
        mode: this.harness.runtime.mode,
        workflow: this.harness.runtime.workflow,
      });
      workerSessionId = workerSession.id;
      this.harness.sessions.updateMeta(workerSessionId, { archived: true });

      instance = this.ensureInstance(sessionId);
      this.assertCanAdd(instance, name, role.roleKind);

      instance.meta = { ...instance.meta, completedAt: undefined, updatedAt: this.now() };
      this.persistMeta(instance);

      const briefMessage = instance.board.append({
        from: "coordinator",
        content: briefContent,
        to: [name],
        kind: "brief",
      });
      const now = this.now();
      const member: NativeSwarmMember = {
        name,
        role: role.name,
        roleKind: role.roleKind,
        sessionId: workerSessionId,
        brief,
        model: model.selector,
        capabilities: role.capabilities,
        workspaceMode,
        workspace: handle.workspace,
        workspaceOwned: handle.owned,
        ...(handle.branch !== undefined ? { workspaceBranch: handle.branch } : {}),
        wakeMode: role.roleKind === "narrator" ? "anything" : "mentions",
        status: "waiting",
        lastReadSeq: briefMessage.seq,
        lastPostSeq: 0,
        postCount: 0,
        turns: 0,
        createdAt: now,
        updatedAt: now,
      };
      instance.members.set(name, member);
      memberAdded = true;
      this.persistRoster(instance);
      committed = true;

      this.emitRoleState(instance, member);
      instance.lastProgressAt = this.now();
      this.ensureMonitorTimer(instance);
      try {
        this.announceBoardMessage(instance, briefMessage);
      } catch (error) {
        this.warn(`Failed to announce a swarm brief: ${errorMessageOf(error)}`);
      }
      return this.buildStatus(instance);
    } catch (error) {
      if (!committed) {
        instance?.members.delete(name);
        if (memberAdded && instance?.persisted === true) {
          try {
            instance.store.writeRoster(this.rosterOf(instance));
          } catch (rollbackError) {
            this.warn(`Failed to roll back a partially added swarm member: ${errorMessageOf(rollbackError)}`);
          }
        }
        await this.cleanupPreparedWorker(workerSessionId, handle);
      }
      throw error;
    }
  }

  private async releaseMemberWorkspace(instance: SwarmInstance, name: string): Promise<void> {
    const member = instance.members.get(name);
    if (member === undefined || !member.workspaceOwned) return;
    if (member.workspaceMode === "inherit") return;
    if (member.workspaceBranch === undefined) {
      throw new Error(`Owned workspace for @${member.name} is missing its branch metadata.`);
    }
    const handle = this.workspaceManager.adopt({
      baseWorkspace: this.harness.runtime.workspace,
      rootDir: join(instance.store.directory, "workspaces"),
      name: member.name,
      mode: member.workspaceMode,
      branch: member.workspaceBranch,
      workspace: member.workspace,
    });
    await this.workspaceManager.release(handle);
    const current = instance.members.get(name);
    if (current === undefined || !current.workspaceOwned) return;
    const next = { ...current, workspaceOwned: false, updatedAt: this.now() };
    instance.members.set(name, next);
    try {
      this.persistRoster(instance);
    } catch (error) {
      this.warn(`Released a swarm workspace but could not persist the roster: ${errorMessageOf(error)}`);
    }
  }

  async killWorker(sessionId: string, name: string): Promise<SwarmStatus> {
    this.requireOrchestrate();
    const normalized = normalizeWorkerName(name);
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    const member = instance.members.get(normalized);
    if (member === undefined) throw new Error(`Unknown swarm member "@${normalized}".`);
    const run = instance.runs.get(normalized);
    if (member.status === "killed") {
      if (run === undefined && member.workspaceOwned) {
        try {
          await this.releaseMemberWorkspace(instance, normalized);
        } catch (error) {
          this.warn(`Failed to clean up killed worker @${normalized}: ${errorMessageOf(error)}`);
        }
      }
      this.ensureMonitorTimer(instance);
      return this.buildStatus(instance);
    }
    const next = patchMember(member, { status: "killed", lastActiveAt: this.now() });
    instance.members.set(normalized, next);
    this.persistRoster(instance);
    this.emitRoleState(instance, next);
    if (run !== undefined) {
      run.abort.abort();
      const settled = await waitForPromise(run.promise, SWARM_KILL_WAIT_MS);
      if (!settled) {
        this.warn(`Kill of @${normalized} was requested but its run has not stopped yet; cleanup will continue when it does.`);
      }
    } else {
      try {
        await this.releaseMemberWorkspace(instance, normalized);
      } catch (error) {
        this.warn(`Failed to release the workspace of killed worker @${normalized}: ${errorMessageOf(error)}`);
      }
    }
    this.ensureMonitorTimer(instance);
    return this.buildStatus(instance);
  }

  async setWorkerModel(sessionId: string, name: string, modelSelector: string): Promise<SwarmStatus> {
    this.requireOrchestrate();
    this.requireSession(sessionId);
    const normalized = normalizeWorkerName(name);
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    const member = instance.members.get(normalized);
    if (member === undefined) throw new Error(`Unknown swarm member "@${normalized}".`);
    if (member.status === "killed") throw new Error(`Worker @${normalized} is killed and cannot change model.`);
    if (instance.runs.has(normalized) || member.status === "working") {
      throw new Error(`Worker @${normalized} is working; switch its model while it is waiting.`);
    }
    const resolved = this.resolveModelInput(modelSelector);
    this.assertModelAvailable(resolved.selector);
    const workerSession = this.harness.sessions.getMeta(member.sessionId);
    if (workerSession === undefined) throw new Error(`The session for worker @${normalized} is missing.`);
    this.harness.sessions.updateMeta(member.sessionId, { model: resolved.selector });
    const next = patchMember(member, {
      model: resolved.selector,
      ...(member.status === "failed" ? { status: "waiting", lastError: null } : {}),
    });
    instance.members.set(normalized, next);
    this.persistRoster(instance);
    this.emitRoleState(instance, next);
    if (next.roleKind === "monitor") {
      this.ensureMonitorTimer(instance);
    } else {
      this.scheduleUnread(instance, next, "resume");
    }
    return this.buildStatus(instance);
  }

  async postMessage(sessionId: string, memberName: string | undefined, text: string): Promise<SwarmPostResult> {
    if (typeof text !== "string") throw new RangeError("Board message must be a string.");
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    if (memberName === undefined) {
      this.requireOrchestrate();
      return this.postAsCoordinator(instance, text);
    }
    const name = normalizeWorkerName(memberName);
    const member = instance.members.get(name);
    if (member === undefined) throw new Error(`Unknown swarm member "@${name}".`);
    return this.postAsMember(instance, member, text, "message");
  }

  private postAsCoordinator(instance: SwarmInstance, text: string): SwarmPostResult {
    if (instance.closed || this.closed) throw new Error("The native swarm is shutting down.");
    const message = instance.board.append({ from: "coordinator", content: text, kind: "message" });
    const done = isDoneMessage(text);
    if (done) {
      this.setCompletion(instance, true);
    } else if (instance.meta.completedAt !== undefined) {
      this.setCompletion(instance, false);
    } else {
      this.touchMeta(instance);
    }
    this.persistMeta(instance);
    if (done) this.stopMonitorTimer(instance);
    this.announceBoardMessage(instance, message);
    return { message, head: instance.board.head };
  }

  private postAsMember(
    instance: SwarmInstance,
    member: NativeSwarmMember,
    text: string,
    kind: "message" | "report",
  ): SwarmPostResult {
    if (instance.closed || this.closed) throw new Error("The native swarm is shutting down.");
    if (member.status === "killed") throw new Error(`Worker @${member.name} is killed and cannot post.`);
    if (member.status !== "working") {
      throw new Error(`Worker @${member.name} is not currently working and cannot post.`);
    }
    if (member.roleKind === "narrator") {
      throw new Error("The narrator does not post to the board; use swarm_view to update the overview.");
    }
    const message = instance.board.append({ from: member.name, content: text, kind });
    const now = this.now();
    const next = patchMember(member, {
      postCount: member.postCount + 1,
      lastPostSeq: message.seq,
      ...(member.lastReadSeq === message.seq - 1 ? { lastReadSeq: message.seq } : {}),
      lastActiveAt: now,
    });
    instance.members.set(member.name, next);
    this.persistRoster(instance);
    this.emitRoleState(instance, next);
    this.announceBoardMessage(instance, message);
    return { message, head: instance.board.head };
  }

  readBoard(
    sessionId: string,
    memberName: string | undefined,
    request: SwarmBoardReadRequest = {},
  ): SwarmBoardReadResult {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    if (instance.closed || this.closed) throw new Error("The native swarm is shutting down.");
    if (typeof request !== "object" || request === null) throw new RangeError("Invalid board read request.");
    if (request.status !== undefined && typeof request.status !== "boolean") {
      throw new RangeError("Board status must be a boolean.");
    }
    let actorRole: "coordinator" | NativeSwarmRoleKind;
    let actorName: string | null;
    let member: NativeSwarmMember | undefined;
    if (memberName === undefined) {
      actorRole = "coordinator";
      actorName = null;
    } else {
      const name = normalizeWorkerName(memberName);
      const found = instance.members.get(name);
      if (found === undefined) throw new Error(`Unknown swarm member "@${name}".`);
      if (found.status === "killed") throw new Error(`Worker @${name} is killed and cannot read the board.`);
      member = found;
      actorRole = found.roleKind;
      actorName = name;
    }
    const head = instance.board.head;
    const rawCursor = member !== undefined ? member.lastReadSeq : instance.meta.coordinatorLastReadSeq;
    let cursor = Math.min(rawCursor, head);

    if (request.status === true) {
      const members = [...instance.members.values()].map((entry) => this.memberView(instance, entry));
      return {
        role: actorRole,
        name: actorName,
        title: instance.meta.title,
        head,
        cursor,
        messages: [],
        hasMore: false,
        members,
      };
    }

    const limit = request.limit ?? SWARM_BOARD_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > SWARM_BOARD_MAX_LIMIT) {
      throw new RangeError(`Board read limit must be an integer between 1 and ${SWARM_BOARD_MAX_LIMIT}.`);
    }
    const requestedMaxChars = request.maxChars ?? SWARM_BOARD_DEFAULT_MAX_CHARS;
    if (!Number.isInteger(requestedMaxChars) || requestedMaxChars < 1) {
      throw new RangeError("Board read maxChars must be a positive integer.");
    }
    const maxChars = Math.min(Math.max(requestedMaxChars, MAX_MESSAGE_LENGTH), SWARM_BOARD_DEFAULT_MAX_CHARS);

    let since: number;
    if (request.since !== undefined) {
      if (!Number.isInteger(request.since) || request.since < 0 || request.since > head) {
        throw new RangeError(`Board read since must be an integer between 0 and the board head (${head}).`);
      }
      since = request.since;
    } else {
      since = cursor;
    }

    const raw = instance.board.readSince(since, limit + 1);
    let hasMore = raw.length > limit;
    const messages: BoardMessage[] = [];
    let usedChars = 0;
    for (let index = 0; index < raw.length && index < limit; index += 1) {
      const message = raw[index];
      if (message === undefined) break;
      if (messages.length > 0 && usedChars + message.content.length > maxChars) {
        hasMore = true;
        break;
      }
      messages.push(message);
      usedChars += message.content.length;
    }
    const lastIncluded = messages[messages.length - 1];
    if (lastIncluded !== undefined && lastIncluded.seq > cursor) {
      cursor = lastIncluded.seq;
      if (member !== undefined) {
        const current = instance.members.get(member.name) ?? member;
        if (cursor > current.lastReadSeq) {
          const next = patchMember(current, { lastReadSeq: cursor, lastActiveAt: this.now() });
          instance.members.set(current.name, next);
          this.persistRoster(instance);
        }
      } else if (cursor > instance.meta.coordinatorLastReadSeq) {
        instance.meta = {
          ...instance.meta,
          coordinatorLastReadSeq: cursor,
          updatedAt: this.now(),
        };
        this.persistMeta(instance);
      }
    }
    return {
      role: actorRole,
      name: actorName,
      title: instance.meta.title,
      head,
      cursor,
      messages,
      hasMore,
    };
  }

  parkWorker(
    sessionId: string,
    memberName: string,
    options: { readonly mentionsOnly?: boolean; readonly since?: number } = {},
  ): SwarmParkResult {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    const name = normalizeWorkerName(memberName);
    const member = instance.members.get(name);
    if (member === undefined) throw new Error(`Unknown swarm member "@${name}".`);
    if (member.status === "killed") throw new Error(`Worker @${name} is killed and cannot park.`);
    if (member.roleKind !== "worker") {
      throw new Error("Only ordinary workers can wait for mentions.");
    }
    if (options.mentionsOnly !== undefined && typeof options.mentionsOnly !== "boolean") {
      throw new RangeError("swarm_wait mentions_only must be a boolean.");
    }
    const head = instance.board.head;
    if (options.since !== undefined) {
      if (!Number.isInteger(options.since) || options.since < 0 || options.since > head) {
        throw new RangeError(`swarm_wait since must be an integer between 0 and the board head (${head}).`);
      }
    }
    const wakeMode: NativeSwarmWakeMode = options.mentionsOnly === false ? "anything" : "mentions";
    const lastReadSeq = options.since !== undefined
      ? Math.max(member.lastReadSeq, options.since)
      : member.lastReadSeq;
    const next = patchMember(member, { wakeMode, lastReadSeq, lastActiveAt: this.now() });
    instance.members.set(name, next);
    this.persistRoster(instance);
    this.emitRoleState(instance, next);
    return { name, wakeMode, cursor: Math.min(lastReadSeq, head), head };
  }

  writeOverview(
    sessionId: string,
    memberName: string,
    draft: unknown,
  ): NativeSwarmOverview {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) throw new Error("No swarm has been started in this conversation.");
    const name = normalizeWorkerName(memberName);
    const member = instance.members.get(name);
    if (member === undefined) throw new Error(`Unknown swarm member "@${name}".`);
    if (member.status === "killed") throw new Error(`Worker @${name} is killed and cannot update the overview.`);
    if (member.roleKind !== "narrator") {
      throw new Error("Only the swarm narrator can update the overview.");
    }
    const context = {
      headSeq: instance.board.head,
      memberNames: new Set<string>(["coordinator", ...instance.members.keys()]),
    };
    const validatedDraft: NativeSwarmOverviewDraft = validateNativeSwarmOverviewDraft(draft, context);
    return instance.store.writeOverviewDraft(validatedDraft, context);
  }

  private wakeReasonFor(member: NativeSwarmMember, message: BoardMessage): SwarmWakeReason | undefined {
    if (message.from === member.name) return undefined;
    if (member.roleKind === "narrator") return "narrator";
    if (member.roleKind === "monitor") {
      return message.to.includes(member.name) ? "mention" : undefined;
    }
    if (message.to.includes(member.name)) return "mention";
    if (message.broadcast) return "broadcast";
    if (member.wakeMode === "anything") return "anything";
    return undefined;
  }

  private mergedWakeReason(member: NativeSwarmMember, messages: readonly BoardMessage[]): SwarmWakeReason {
    if (member.roleKind === "narrator") return "narrator";
    if (member.roleKind === "monitor") return "mention";
    let broadcast = false;
    let anything = false;
    for (const message of messages) {
      if (message.to.includes(member.name)) return "mention";
      if (message.broadcast) broadcast = true;
      if (member.wakeMode === "anything") anything = true;
    }
    if (broadcast) return "broadcast";
    if (anything) return "anything";
    return "resume";
  }

  private triggerMessagesAfter(instance: SwarmInstance, member: NativeSwarmMember, wakeHead: number): BoardMessage[] {
    const threshold = Math.max(wakeHead, member.lastReadSeq);
    if (threshold >= instance.board.head) return [];
    const raw = instance.board.readSince(threshold, SWARM_BOARD_MAX_LIMIT);
    return raw.filter((message) => this.wakeReasonFor(member, message) !== undefined);
  }

  private emitMessage(instance: SwarmInstance, message: BoardMessage): void {
    try {
      this.harness.events.emit({
        kind: "swarm.message",
        sessionId: instance.coordinatorSessionId,
        source: message.from,
        payload: { title: instance.meta.title, message },
      });
    } catch (error) {
      this.warn(`Failed to emit a swarm message event: ${errorMessageOf(error)}`);
    }
  }

  private emitRoleState(instance: SwarmInstance, member: NativeSwarmMember): void {
    try {
      this.harness.events.emit({
        kind: "swarm.role_state",
        sessionId: instance.coordinatorSessionId,
        source: member.name,
        payload: { title: instance.meta.title, member: this.memberView(instance, member) },
      });
    } catch (error) {
      this.warn(`Failed to emit a swarm role state event: ${errorMessageOf(error)}`);
    }
  }

  private enqueueCoordinatorWakeup(
    instance: SwarmInstance,
    summary: string,
    priority: "low" | "normal" | "high" | "urgent" = "normal",
    payload?: unknown,
  ): void {
    if (instance.meta.completedAt !== undefined) return;
    try {
      this.harness.wakeups.enqueue({
        sessionId: instance.coordinatorSessionId,
        source: "swarm",
        summary: boundedText(summary, SWARM_WAKE_SUMMARY_MAX),
        priority,
        ...(payload !== undefined ? { payload } : {}),
      });
    } catch (error) {
      this.warn(`Failed to enqueue a swarm coordinator wakeup: ${errorMessageOf(error)}`);
    }
  }

  private announceBoardMessage(instance: SwarmInstance, message: BoardMessage): void {
    if (instance.closed || this.closed) return;
    const sender = instance.members.get(message.from);
    if (sender?.roleKind !== "monitor") instance.lastProgressAt = this.now();
    this.emitMessage(instance, message);

    for (const member of instance.members.values()) {
      const reason = this.wakeReasonFor(member, message);
      if (reason === undefined) continue;
      if (member.roleKind === "monitor" && instance.meta.completedAt !== undefined) continue;
      this.scheduleWorker(instance, member.name, { reason, messages: [message] });
    }

    const addressesCoordinator = message.broadcast || message.to.includes("coordinator");
    if (message.from !== "coordinator" && addressesCoordinator) {
      const summary = `Swarm message #${message.seq} from @${message.from}: ${message.content}`;
      this.enqueueCoordinatorWakeup(
        instance,
        summary,
        message.to.includes("coordinator") ? "high" : "normal",
        { sequence: message.seq, from: message.from },
      );
    }
    this.ensureMonitorTimer(instance);
  }

  private scheduleUnread(instance: SwarmInstance, member: NativeSwarmMember, fallbackReason: SwarmWakeReason): boolean {
    if (member.status === "killed" || instance.runs.has(member.name)) return false;
    if (member.lastReadSeq >= instance.board.head) return false;
    const raw = instance.board.readSince(member.lastReadSeq, SWARM_BOARD_MAX_LIMIT);
    const triggers = raw.filter((message) => this.wakeReasonFor(member, message) !== undefined);
    if (triggers.length === 0) return false;
    const reason = this.mergedWakeReason(member, triggers) || fallbackReason;
    return this.scheduleWorker(instance, member.name, { reason, messages: triggers });
  }

  private scheduleWorker(instance: SwarmInstance, name: string, wake: SwarmWake): boolean {
    if (this.closed || instance.closed) return false;
    const member = instance.members.get(name);
    if (member === undefined || member.status === "killed" || member.status === "working") return false;
    if (instance.runs.has(name)) return false;
    if (
      member.status === "failed"
      && wake.reason !== "mention"
      && wake.reason !== "resume"
      && wake.reason !== "first"
    ) {
      return false;
    }
    if (instance.meta.completedAt !== undefined && member.roleKind === "monitor") return false;

    const now = this.now();
    const next = patchMember(member, { status: "working", lastActiveAt: now, lastError: null });
    instance.members.set(name, next);
    try {
      this.persistRoster(instance);
    } catch (error) {
      instance.members.set(name, member);
      this.warn(`Failed to persist a swarm member wake: ${errorMessageOf(error)}`);
      return false;
    }
    this.emitRoleState(instance, next);
    if (next.roleKind === "worker") instance.lastProgressAt = now;

    const entry: MemberRun = {
      abort: new AbortController(),
      promise: Promise.resolve(),
      wakeHead: instance.board.head,
    };
    instance.runs.set(name, entry);
    entry.promise = this.trackWorkerRun(instance, name, wake, entry);
    this.ensureMonitorTimer(instance);
    return true;
  }

  private async trackWorkerRun(
    instance: SwarmInstance,
    name: string,
    wake: SwarmWake,
    entry: MemberRun,
  ): Promise<void> {
    try {
      await this.workerLifecycle(instance, name, wake, entry);
    } catch (error) {
      this.handleWorkerCrash(instance, name, error);
    } finally {
      if (instance.runs.get(name) === entry) instance.runs.delete(name);
    }
    try {
      await this.afterWorkerRun(instance, name, entry);
    } catch (error) {
      this.warn(`Failed to settle swarm worker @${name}: ${errorMessageOf(error)}`);
    }
  }

  private async workerLifecycle(
    instance: SwarmInstance,
    name: string,
    wake: SwarmWake,
    entry: MemberRun,
  ): Promise<void> {
    const member = instance.members.get(name);
    if (member === undefined || member.status !== "working" || instance.closed || this.closed) return;
    const role = resolveNativeSwarmRole(member.role, member.name);
    if (role.roleKind !== member.roleKind) {
      throw new Error(`Swarm member @${member.name} has an inconsistent role kind.`);
    }
    entry.wakeHead = instance.board.head;
    const first = member.turns === 0;
    const prompt = buildSwarmWakePrompt({
      roleKind: role.roleKind,
      reason: first ? "first" : wake.reason,
      brief: member.brief,
      head: entry.wakeHead,
      messages: wake.messages,
    });
    const next = patchMember(member, {
      turns: member.turns + 1,
      lastActiveAt: this.now(),
      ...(first ? { lastReadSeq: entry.wakeHead } : {}),
    });
    instance.members.set(name, next);
    this.persistRoster(instance);

    const registry = this.harness.createSwarmWorkerToolRegistry(next.capabilities);
    const turnState: SwarmWorkerTurnState = { posted: false };
    for (const tool of createWorkerSwarmTools(this, instance.coordinatorSessionId, name, role.roleKind, turnState)) {
      registry.register(tool);
    }
    const stopTools = role.roleKind === "worker" ? [SWARM_WAIT_TOOL] : [];
    const maxTurns = role.roleKind === "worker"
      ? SWARM_WORKER_MAX_TURNS
      : role.roleKind === "narrator"
        ? SWARM_NARRATOR_MAX_TURNS
        : SWARM_MONITOR_MAX_TURNS;
    let runErrorText: string | undefined;
    try {
      const result = await this.harness.runSwarmWorkerTurn({
        sessionId: member.sessionId,
        prompt,
        modelSelector: member.model,
        rolePrompt: role.systemPrompt,
        workspace: member.workspace,
        tools: registry,
        signal: entry.abort.signal,
        maxTurns,
        stopTools,
        onEvent: (event: AgentEvent) => {
          if (event.type === "error") runErrorText = event.message;
        },
      });
      this.finishWorker(instance, name, turnState, { result, errorText: runErrorText });
    } catch (error) {
      this.finishWorker(instance, name, turnState, { error });
    }
  }

  private finishWorker(
    instance: SwarmInstance,
    name: string,
    turnState: SwarmWorkerTurnState,
    outcome: { readonly result?: AgentRunResult; readonly error?: unknown; readonly errorText?: string },
  ): void {
    let member = instance.members.get(name);
    if (member === undefined) return;
    if (member.status === "killed") return;

    if (this.closed || instance.closed) {
      if (member.status === "working") {
        const next = patchMember(member, { status: "stopped", lastActiveAt: this.now() });
        instance.members.set(name, next);
        try {
          this.persistRoster(instance);
        } catch (error) {
          this.warn(`Failed to persist swarm shutdown state: ${errorMessageOf(error)}`);
        }
      }
      return;
    }

    const result = outcome.result;
    let failureCause: unknown;
    let failureText: string | undefined;
    let success = false;
    if (result === undefined) {
      failureCause = outcome.error ?? new Error("Worker run failed.");
      failureText = errorMessageOf(failureCause);
    } else if (result.stopReason === "error") {
      failureText = outcome.errorText ?? "Worker run ended with an error.";
      failureCause = failureText;
    } else if (result.stopReason === "cancelled") {
      failureText = "Worker run was cancelled.";
      failureCause = failureText;
    } else if (result.stopReason === "max_turns" || result.stopReason === "doom_loop") {
      failureText = `Worker stopped before finishing (${result.stopReason}).`;
      failureCause = failureText;
    } else {
      success = true;
    }

    if (success && result !== undefined && member.roleKind === "worker" && !turnState.posted) {
      const finalText = result.content.trim();
      if (finalText.length > 0) {
        const content = capMessageContent(withCoordinatorMention(finalText));
        try {
          this.postAsMember(instance, member, content, "report");
          turnState.posted = true;
          member = instance.members.get(name) ?? member;
        } catch (error) {
          success = false;
          failureCause = error;
          failureText = `Could not post the worker final report: ${errorMessageOf(error)}`;
        }
      }
    }

    member = instance.members.get(name) ?? member;
    let next: NativeSwarmMember;
    let failure: { readonly message: string; readonly capacity: boolean } | undefined;
    if (success) {
      this.modelHealth.recordSuccess(member.model);
      const keepWakeMode = result !== undefined && result.stopReason === "tool_stop";
      const resetWakeMode = member.roleKind === "worker" && !keepWakeMode;
      next = patchMember(member, {
        status: "waiting",
        lastError: null,
        lastActiveAt: this.now(),
        ...(resetWakeMode ? { wakeMode: "mentions" } : {}),
      });
    } else {
      const classified = this.modelHealth.recordFailure(
        member.model,
        failureCause ?? failureText ?? new Error("Worker run failed."),
      );
      failure = { message: classified.message, capacity: classified.capacity };
      next = patchMember(member, {
        status: "failed",
        lastError: classified.message.slice(0, NATIVE_SWARM_MAX_ERROR),
        lastActiveAt: this.now(),
        ...(member.roleKind === "worker" ? { wakeMode: "mentions" } : {}),
      });
    }
    instance.members.set(name, next);
    this.persistRoster(instance);
    this.emitRoleState(instance, next);
    if (next.roleKind === "worker") instance.lastProgressAt = this.now();
    this.ensureMonitorTimer(instance);
    if (failure !== undefined) {
      this.notifyWorkerFailure(instance, next, failure.message, failure.capacity);
    }
  }

  private notifyWorkerFailure(
    instance: SwarmInstance,
    member: NativeSwarmMember,
    message: string,
    capacity: boolean,
  ): void {
    if (instance.meta.completedAt !== undefined) return;
    const reason = capacity ? " (model capacity or rate limit; switch model or wait)" : "";
    const summary = `Swarm ${member.roleKind} @${member.name} failed${reason}: ${message}`;
    this.enqueueCoordinatorWakeup(instance, summary, "high", {
      member: member.name,
      capacity,
    });
  }

  private handleWorkerCrash(instance: SwarmInstance, name: string, error: unknown): void {
    const member = instance.members.get(name);
    if (member === undefined || member.status === "killed") return;
    if (this.closed || instance.closed) {
      if (member.status === "working") {
        const next = patchMember(member, { status: "stopped", lastActiveAt: this.now() });
        instance.members.set(name, next);
        try {
          this.persistRoster(instance);
        } catch (persistError) {
          this.warn(`Failed to persist swarm shutdown state: ${errorMessageOf(persistError)}`);
        }
      }
      return;
    }
    const classified = this.modelHealth.recordFailure(member.model, error);
    const next = patchMember(member, {
      status: "failed",
      lastError: classified.message.slice(0, NATIVE_SWARM_MAX_ERROR),
      lastActiveAt: this.now(),
      ...(member.roleKind === "worker" ? { wakeMode: "mentions" } : {}),
    });
    instance.members.set(name, next);
    try {
      this.persistRoster(instance);
    } catch (persistError) {
      this.warn(`Failed to persist a crashed swarm worker: ${errorMessageOf(persistError)}`);
    }
    this.emitRoleState(instance, next);
    if (member.roleKind === "worker") instance.lastProgressAt = this.now();
    this.ensureMonitorTimer(instance);
    this.notifyWorkerFailure(instance, next, classified.message, classified.capacity);
  }

  private async afterWorkerRun(instance: SwarmInstance, name: string, entry: MemberRun): Promise<void> {
    if (this.closed || instance.closed) return;
    const member = instance.members.get(name);
    if (member === undefined) return;
    if (member.status === "killed") {
      if (member.workspaceOwned) {
        try {
          await this.releaseMemberWorkspace(instance, name);
        } catch (error) {
          this.warn(`Failed to release the workspace of killed worker @${name}: ${errorMessageOf(error)}`);
        }
      }
      return;
    }
    if (member.status === "failed") return;
    if (instance.meta.completedAt !== undefined && member.roleKind !== "narrator") return;

    if (member.roleKind === "monitor") {
      const threshold = Math.max(entry.wakeHead, member.lastReadSeq);
      if (threshold >= instance.board.head) return;
      const raw = instance.board.readSince(threshold, SWARM_BOARD_MAX_LIMIT);
      const triggers = raw.filter((message) => message.from !== member.name && message.to.includes(member.name));
      if (triggers.length > 0) {
        this.scheduleWorker(instance, name, { reason: "mention", messages: triggers });
      }
      return;
    }

    const triggers = this.triggerMessagesAfter(instance, member, entry.wakeHead);
    if (triggers.length === 0) return;
    const reason = this.mergedWakeReason(member, triggers);
    this.scheduleWorker(instance, name, { reason, messages: triggers });
  }

  private activeMonitor(instance: SwarmInstance): NativeSwarmMember | undefined {
    for (const member of instance.members.values()) {
      if (member.roleKind === "monitor" && member.status !== "killed") return member;
    }
    return undefined;
  }

  private hasOrdinaryWorkers(instance: SwarmInstance): boolean {
    for (const member of instance.members.values()) {
      if (member.roleKind === "worker" && member.status !== "killed") return true;
    }
    return false;
  }

  private ordinaryWorkerRunning(instance: SwarmInstance): boolean {
    for (const name of instance.runs.keys()) {
      const member = instance.members.get(name);
      if (member?.roleKind === "worker") return true;
    }
    return false;
  }

  private stopMonitorTimer(instance: SwarmInstance): void {
    if (instance.monitorTimer === undefined) return;
    clearTimeout(instance.monitorTimer);
    instance.monitorTimer = undefined;
  }

  private ensureMonitorTimer(instance: SwarmInstance): void {
    if (this.closed || instance.closed) {
      this.stopMonitorTimer(instance);
      return;
    }
    const monitor = this.activeMonitor(instance);
    if (
      instance.meta.completedAt !== undefined
      || monitor === undefined
      || monitor.status === "failed"
      || !this.hasOrdinaryWorkers(instance)
    ) {
      this.stopMonitorTimer(instance);
      return;
    }
    if (instance.monitorTimer !== undefined) return;
    const timer = setTimeout(() => {
      instance.monitorTimer = undefined;
      this.monitorTick(instance);
    }, this.monitorTickMs);
    (timer as { unref?: () => void }).unref?.();
    instance.monitorTimer = timer;
  }

  private monitorTick(instance: SwarmInstance): void {
    try {
      if (this.closed || instance.closed) return;
      const monitor = this.activeMonitor(instance);
      if (
        instance.meta.completedAt !== undefined
        || monitor === undefined
        || monitor.status === "failed"
        || !this.hasOrdinaryWorkers(instance)
      ) {
        this.stopMonitorTimer(instance);
        return;
      }
      if (this.ordinaryWorkerRunning(instance) || instance.runs.has(monitor.name)) {
        this.ensureMonitorTimer(instance);
        return;
      }
      const quietFor = this.now() - instance.lastProgressAt;
      if (quietFor > this.monitorDormantAfterMs) {
        this.stopMonitorTimer(instance);
        return;
      }
      if (quietFor >= this.monitorQuietMs) {
        this.scheduleWorker(instance, monitor.name, { reason: "monitor", messages: [] });
      }
      this.ensureMonitorTimer(instance);
    } catch (error) {
      this.warn(`Swarm monitor tick failed: ${errorMessageOf(error)}`);
      this.ensureMonitorTimer(instance);
    }
  }

  getOverview(sessionId: string): NativeSwarmOverview | undefined {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) return undefined;
    try {
      return instance.store.readOverview({
        headSeq: instance.board.head,
        memberNames: new Set<string>(["coordinator", ...instance.members.keys()]),
      });
    } catch (error) {
      this.warn(`Failed to read the swarm overview: ${errorMessageOf(error)}`);
      return undefined;
    }
  }

  /**
   * Read-only snapshot for the Web UI: roster, overview, and a bounded board page.
   * Without since it returns the newest page. With since it returns messages after
   * that sequence without advancing any read cursor; hasMoreMessages marks truncation.
   */
  getSnapshot(
    sessionId: string,
    options: { readonly messageLimit?: number; readonly since?: number } = {},
  ): SwarmSnapshot | undefined {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) return undefined;
    const limit = options.messageLimit ?? SWARM_SNAPSHOT_DEFAULT_MESSAGES;
    if (!Number.isInteger(limit) || limit < 1 || limit > SWARM_SNAPSHOT_MAX_MESSAGES) {
      throw new RangeError(`Swarm snapshot messageLimit must be an integer between 1 and ${SWARM_SNAPSHOT_MAX_MESSAGES}.`);
    }
    const head = instance.board.head;
    const status = this.buildStatus(instance);
    const overview = this.getOverview(sessionId);
    let selected: BoardMessage[] = [];
    let hasMoreMessages: boolean;
    if (options.since !== undefined) {
      if (!Number.isInteger(options.since) || options.since < 0 || options.since > head) {
        throw new RangeError(`Swarm snapshot since must be an integer between 0 and the board head (${head}).`);
      }
      const raw = instance.board.readSince(options.since, limit + 1);
      let used = 0;
      let budgetCut = false;
      for (let index = 0; index < raw.length && index < limit; index += 1) {
        const message = raw[index];
        if (message === undefined) break;
        if (selected.length > 0 && used + message.content.length > SWARM_SNAPSHOT_BOARD_MAX_CHARS) {
          budgetCut = true;
          break;
        }
        selected.push(message);
        used += message.content.length;
      }
      hasMoreMessages = raw.length > limit || budgetCut;
    } else {
      const tail = instance.board.readTail(limit);
      let used = 0;
      for (let index = tail.length - 1; index >= 0; index -= 1) {
        const message = tail[index];
        if (message === undefined) continue;
        if (selected.length > 0 && used + message.content.length > SWARM_SNAPSHOT_BOARD_MAX_CHARS) break;
        selected.push(message);
        used += message.content.length;
      }
      selected.reverse();
      hasMoreMessages = selected.length < head;
    }
    return {
      ...status,
      ...(overview !== undefined ? { overview } : {}),
      messages: selected,
      hasMoreMessages,
    };
  }

  /**
   * Best-effort cleanup before the coordinator session is deleted: stop worker runs,
   * release owned workspaces, delete worker sessions, and remove persisted swarm state.
   * The coordinator session itself is deleted by its owner after this returns.
   */
  async disposeSwarm(sessionId: string): Promise<void> {
    const instance = this.loadInstance(sessionId);
    if (instance === undefined) return;
    instance.closed = true;
    this.stopMonitorTimer(instance);
    const runs = [...instance.runs.values()];
    if (runs.length > 0) {
      for (const run of runs) run.abort.abort();
      const settled = await waitForPromise(
        Promise.allSettled(runs.map((run) => run.promise)).then(() => undefined),
        SWARM_KILL_WAIT_MS,
      );
      if (!settled) {
        throw new Error("Native swarm workers are still stopping; try deleting the session again.");
      }
    }
    for (const member of instance.members.values()) {
      if (!member.workspaceOwned || member.workspaceMode === "inherit") continue;
      try {
        await this.releaseMemberWorkspace(instance, member.name);
      } catch (error) {
        this.warn(`Failed to release the workspace of @${member.name} while deleting the swarm: ${errorMessageOf(error)}`);
      }
    }
    for (const member of instance.members.values()) {
      if (member.sessionId === sessionId) continue;
      try {
        this.harness.sessions.delete(member.sessionId);
      } catch (error) {
        this.warn(`Failed to delete swarm worker session for @${member.name}: ${errorMessageOf(error)}`);
      }
    }
    try {
      instance.store.remove();
    } catch (error) {
      this.warn(`Failed to remove native swarm state while deleting the session: ${errorMessageOf(error)}`);
    }
    if (this.instances.get(sessionId) === instance) {
      this.instances.delete(sessionId);
    }
  }

  /** Stop all local swarm work before the harness tears down. Persisted work is kept for the next start. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending: Promise<void>[] = [];
    for (const instance of this.instances.values()) {
      instance.closed = true;
      this.stopMonitorTimer(instance);
      let changed = false;
      for (const [name, member] of instance.members) {
        if (member.status !== "working") continue;
        instance.members.set(name, patchMember(member, { status: "stopped" }));
        changed = true;
      }
      if (changed) {
        try {
          this.persistRoster(instance);
        } catch (error) {
          this.warn(`Failed to persist swarm shutdown status: ${errorMessageOf(error)}`);
        }
      }
      for (const run of instance.runs.values()) {
        run.abort.abort();
        pending.push(run.promise);
      }
    }
    if (pending.length > 0) {
      await waitForPromise(Promise.allSettled(pending).then(() => undefined), SWARM_KILL_WAIT_MS);
    }
    this.instances.clear();
  }
}

