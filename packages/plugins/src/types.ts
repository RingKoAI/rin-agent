import type { SlashCommand } from "@ringko-ai/command";
import type { PluginConfigEntry, PluginManifest } from "@ringko-ai/configs";
import type { SkillMetadata, ToolDefinition } from "@ringko-ai/tool";
import type { WorkflowDefinition } from "@ringko-ai/workflow";

export type PluginSource = "global" | "workspace" | "configured" | "npm";
export type PluginStatus = "active" | "disabled" | "error";

export interface PluginActivationContext {
  readonly manifest: PluginManifest;
  readonly rootDir: string;
  readonly workspace: string;
  readonly settings: Readonly<Record<string, unknown>>;
  registerTool<TInput>(tool: ToolDefinition<TInput>): void;
  registerCommand(command: SlashCommand): void;
  registerWorkflow(workflow: WorkflowDefinition): void;
  registerSkill(skill: Omit<SkillMetadata, "path"> & { readonly path?: string }): void;
}

export interface PluginModule {
  readonly activate?: (ctx: PluginActivationContext) => void | Promise<void>;
  readonly tools?: ReadonlyArray<ToolDefinition<unknown>>;
  readonly commands?: ReadonlyArray<SlashCommand>;
  readonly workflows?: ReadonlyArray<WorkflowDefinition>;
  readonly skills?: ReadonlyArray<Omit<SkillMetadata, "path"> & { readonly path?: string }>;
  readonly default?: PluginModule;
}

export interface LoadedPlugin {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly source: PluginSource;
  readonly rootDir: string;
  readonly status: PluginStatus;
  readonly error?: string;
  readonly manifest?: PluginManifest;
  readonly tools: readonly string[];
  readonly commands: readonly string[];
  readonly workflows: readonly string[];
  readonly skills: readonly string[];
}

export interface PluginLoadTargets {
  registerTool<TInput>(tool: ToolDefinition<TInput>): void;
  registerCommand(command: SlashCommand): void;
  registerWorkflow(workflow: WorkflowDefinition): void;
  registerSkill(skill: SkillMetadata): void;
}

export interface LoadPluginsOptions {
  readonly workspace: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly configured?: readonly PluginConfigEntry[];
  readonly targets?: PluginLoadTargets;
}
