import {
  isCapabilityAllowed,
  oauthDomainForProviderType,
  parseModelSelector,
  parsePermissionMode,
  parseRuntimeConfig,
  parseWorkflowPreset,
  resolvePermissionPolicy,
  resolveWorkflowPolicy,
  validateProviders,
  type ParsedModelSelector,
  type PermissionMode,
  type PermissionModePolicy,
  type PluginConfigEntry,
  type ProviderConfig,
  type RuntimeCapability,
  type RuntimeConfigInput,
  type WorkflowPreset,
  type WorkflowPresetPolicy,
} from "@ringko-ai/configs";

export const ORCHESTRATED_PACKAGES = [
  "configs",
  "log",
  "plugins",
  "sdk",
  "tool",
  "task",
  "workflow",
] as const;

export type OrchestratedPackage = (typeof ORCHESTRATED_PACKAGES)[number];

export type RuntimeState = "idle" | "running" | "stopped";

export interface RuntimeOptions extends RuntimeConfigInput {
  readonly workspace?: string;
}

export interface RinRuntime {
  readonly mode: PermissionMode;
  readonly policy: PermissionModePolicy;
  readonly workflow: WorkflowPreset;
  readonly workflowPolicy: WorkflowPresetPolicy;
  readonly providers: readonly ProviderConfig[];
  readonly model?: ParsedModelSelector;
  readonly orchestratorAliases: Readonly<Record<string, ParsedModelSelector>>;
  readonly plugins: readonly PluginConfigEntry[];
  readonly workspace: string;
  readonly packages: readonly OrchestratedPackage[];
  state(): RuntimeState;
  canUse(capability: RuntimeCapability): boolean;
  resolveRoleModel(alias: string): ParsedModelSelector | undefined;
  setMode(mode: PermissionMode): void;
  setWorkflow(workflow: WorkflowPreset): void;
  setModel(selector: string | undefined): void;
  upsertProvider(provider: ProviderConfig): void;
  replaceProviders(providers: readonly ProviderConfig[]): void;
  removeProvidersByDomain(domain: string): string[];
  start(): void;
  stop(): void;
}

/**
 * Create the single orchestrator runtime, delegating mode, workflow, provider,
 * and swarm alias parsing to @ringko-ai/configs.
 */
export function createRuntime(options: RuntimeOptions = {}): RinRuntime {
  const parsed = parseRuntimeConfig(options);
  const workspace = options.workspace ?? process.cwd();
  let currentState: RuntimeState = "idle";
  let currentMode: PermissionMode = parsed.mode;
  let currentModePolicy: PermissionModePolicy = parsed.modePolicy;
  let currentWorkflow: WorkflowPreset = parsed.workflow;
  let currentWorkflowPolicy: WorkflowPresetPolicy = parsed.workflowPolicy;
  let currentProviders: ProviderConfig[] = [...parsed.providers];
  let currentModel: ParsedModelSelector | undefined = parsed.model;

  return {
    get mode(): PermissionMode {
      return currentMode;
    },
    get policy(): PermissionModePolicy {
      return currentModePolicy;
    },
    get workflow(): WorkflowPreset {
      return currentWorkflow;
    },
    get workflowPolicy(): WorkflowPresetPolicy {
      return currentWorkflowPolicy;
    },
    get providers(): readonly ProviderConfig[] {
      return currentProviders;
    },
    get model(): ParsedModelSelector | undefined {
      return currentModel;
    },
    orchestratorAliases: parsed.orchestratorAliases,
    plugins: parsed.plugins,
    workspace,
    packages: ORCHESTRATED_PACKAGES,
    state(): RuntimeState {
      return currentState;
    },
    canUse(capability: RuntimeCapability): boolean {
      return isCapabilityAllowed(currentMode, capability);
    },
    resolveRoleModel(alias: string): ParsedModelSelector | undefined {
      if (!currentModePolicy.canOrchestrate) return undefined;
      return parsed.orchestratorAliases[alias] ?? currentModel;
    },
    setMode(mode: PermissionMode): void {
      const next = parsePermissionMode(mode);
      currentMode = next;
      currentModePolicy = resolvePermissionPolicy(next);
    },
    setWorkflow(workflow: WorkflowPreset): void {
      const next = parseWorkflowPreset(workflow);
      currentWorkflow = next;
      currentWorkflowPolicy = resolveWorkflowPolicy(next);
    },
    setModel(selector: string | undefined): void {
      if (selector === undefined || selector.trim().length === 0) {
        currentModel = undefined;
        return;
      }
      currentModel = parseModelSelector(selector);
    },
    upsertProvider(provider: ProviderConfig): void {
      const key = provider.name.trim().toLowerCase();
      const idx = currentProviders.findIndex((item) => item.name.toLowerCase() === key);
      const next =
        idx >= 0
          ? currentProviders.map((item, i) => (i === idx ? provider : item))
          : [...currentProviders, provider];
      validateProviders(next);
      currentProviders = next;
    },
    replaceProviders(providers: readonly ProviderConfig[]): void {
      validateProviders(providers);
      currentProviders = [...providers];
      if (currentModel !== undefined) {
        const provider = currentProviders.find(
          (item) => item.name.toLowerCase() === currentModel!.provider.toLowerCase(),
        );
        if (
          provider === undefined
          || provider.enabled === false
          || !provider.models.some((model) => model.id === currentModel!.model)
        ) {
          currentModel = undefined;
        }
      }
    },
    removeProvidersByDomain(domain: string): string[] {
      const target = domain.trim().toLowerCase();
      const removed: string[] = [];
      const removedKeys = new Set<string>();
      const kept: ProviderConfig[] = [];
      for (const provider of currentProviders) {
        const providerDomain = oauthDomainForProviderType(provider.type);
        if (providerDomain !== undefined && providerDomain.toLowerCase() === target) {
          removed.push(provider.name);
          removedKeys.add(provider.name.toLowerCase());
        } else {
          kept.push(provider);
        }
      }
      currentProviders = kept;
      if (currentModel !== undefined && removedKeys.has(currentModel.provider.toLowerCase())) {
        currentModel = undefined;
      }
      return removed;
    },
    start(): void {
      if (currentState === "stopped") {
        throw new Error("Cannot restart a stopped runtime instance.");
      }
      currentState = "running";
    },
    stop(): void {
      currentState = "stopped";
    },
  };
}
