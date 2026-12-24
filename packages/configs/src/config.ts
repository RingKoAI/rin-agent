import {
  DEFAULT_PERMISSION_MODE,
  parsePermissionMode,
  resolvePermissionPolicy,
  type PermissionMode,
  type PermissionModePolicy,
} from "./modes.ts";
import {
  isValidProviderName,
  parseModelSelector,
  resolveConfiguredModel,
  validateProviders,
  type ParsedModelSelector,
  type ProviderConfig,
} from "./providers.ts";
import {
  DEFAULT_WORKFLOW_PRESET,
  parseWorkflowPreset,
  resolveWorkflowPolicy,
  type WorkflowPreset,
  type WorkflowPresetPolicy,
} from "./workflows.ts";
import { validatePluginConfigs, type PluginConfigEntry } from "./plugins.ts";

export interface RuntimeConfigInput {
  readonly mode?: string;
  readonly workflow?: string;
  readonly model?: string;
  readonly providers?: readonly ProviderConfig[];
  /** Optional swarm / sub-agent alias map: alias -> "<provider>/<model-name>". */
  readonly orchestratorAliases?: Readonly<Record<string, string>>;
  readonly plugins?: readonly PluginConfigEntry[];
}

export interface ParsedRuntimeConfig {
  readonly mode: PermissionMode;
  readonly modePolicy: PermissionModePolicy;
  readonly workflow: WorkflowPreset;
  readonly workflowPolicy: WorkflowPresetPolicy;
  readonly providers: readonly ProviderConfig[];
  readonly model?: ParsedModelSelector;
  readonly orchestratorAliases: Readonly<Record<string, ParsedModelSelector>>;
  readonly plugins: readonly PluginConfigEntry[];
}

/**
 * Parse and validate runtime mode, workflow preset, model providers, default
 * model selector, and orchestrator swarm role aliases.
 */
export function parseRuntimeConfig(input: RuntimeConfigInput = {}): ParsedRuntimeConfig {
  const mode = parsePermissionMode(input.mode ?? DEFAULT_PERMISSION_MODE);
  const modePolicy = resolvePermissionPolicy(mode);
  const workflow = parseWorkflowPreset(input.workflow ?? DEFAULT_WORKFLOW_PRESET);
  const workflowPolicy = resolveWorkflowPolicy(workflow);
  const providers = validateProviders(input.providers ?? []);
  const plugins = input.plugins !== undefined ? validatePluginConfigs(input.plugins) : [];

  const model = input.model !== undefined && input.model.trim().length > 0
    ? (providers.length > 0 ? resolveConfiguredModel(providers, input.model) : parseModelSelector(input.model))
    : undefined;

  const aliases: Record<string, ParsedModelSelector> = {};
  if (input.orchestratorAliases) {
    for (const [alias, rawSelector] of Object.entries(input.orchestratorAliases)) {
      if (!isValidProviderName(alias)) {
        throw new RangeError(`Invalid orchestrator alias "${alias}".`);
      }
      aliases[alias] = providers.length > 0
        ? resolveConfiguredModel(providers, rawSelector)
        : parseModelSelector(rawSelector);
    }
  }

  return {
    mode,
    modePolicy,
    workflow,
    workflowPolicy,
    providers,
    ...(model ? { model } : {}),
    orchestratorAliases: aliases,
    plugins,
  };
}
