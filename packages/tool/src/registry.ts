import {
  isCapabilityAllowed,
  resolveWorkflowPolicy,
  type PermissionMode,
  type WorkflowPreset,
} from "@ringko-ai/configs";
import type { AskUserHandler } from "./ask/ask.ts";

export type ToolRiskLevel = "read" | "write" | "execute";

export interface ToolApprovalRequest {
  readonly toolName: string;
  readonly riskLevel: ToolRiskLevel;
  readonly reason: string;
}

export interface ToolContext {
  readonly workspace: string;
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
  readonly signal?: AbortSignal;
  readonly requestApproval?: (request: ToolApprovalRequest) => Promise<boolean>;
  readonly askUser?: AskUserHandler;
}

export interface ToolResult {
  readonly ok: boolean;
  readonly output: string;
  readonly data?: unknown;
  readonly error?: string;
}

export interface ToolDefinition<TInput = Record<string, unknown>> {
  readonly name: string;
  readonly description: string;
  readonly riskLevel: ToolRiskLevel;
  readonly inputSchema: Record<string, unknown>;
  execute(input: TInput, ctx: ToolContext): Promise<ToolResult>;
}

export function requiresApproval(
  riskLevel: ToolRiskLevel,
  workflow: WorkflowPreset,
  mode?: PermissionMode,
): boolean {
  if (mode === "autopilot") return false;
  const policy = resolveWorkflowPolicy(workflow);
  if (riskLevel === "read") return false;
  if (riskLevel === "write") return policy.requiresApprovalForWrites;
  return policy.requiresApprovalForCommands;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown>>();

  register<TInput>(tool: ToolDefinition<TInput>): this {
    const name = tool.name.trim();
    if (name.length === 0) {
      throw new TypeError("Tool name must not be empty.");
    }
    if (this.tools.has(name)) {
      throw new Error(`Duplicate tool registration: "${name}".`);
    }
    this.tools.set(name, tool as ToolDefinition<unknown>);
    return this;
  }

  get(name: string): ToolDefinition<unknown> | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition<unknown>[] {
    return [...this.tools.values()];
  }

  async execute(
    name: string,
    input: unknown,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, output: "", error: `Unknown tool "${name}".` };
    }
    if (ctx.signal?.aborted) {
      return { ok: false, output: "", error: `Tool "${name}" was cancelled before execution.` };
    }
    if (!isCapabilityAllowed(ctx.mode, tool.riskLevel)) {
      return {
        ok: false,
        output: "",
        error: `Tool "${name}" requires "${tool.riskLevel}" permission, denied in "${ctx.mode}" mode.`,
      };
    }
    if (requiresApproval(tool.riskLevel, ctx.workflow, ctx.mode)) {
      if (!ctx.requestApproval) {
        return {
          ok: false,
          output: "",
          error: `Tool "${name}" requires approval in "${ctx.workflow}" workflow, but no approval handler is configured.`,
        };
      }
      const approved = await ctx.requestApproval({
        toolName: name,
        riskLevel: tool.riskLevel,
        reason: `Execute ${tool.riskLevel} tool "${name}"`,
      });
      if (!approved) {
        return { ok: false, output: "", error: `Approval denied for tool "${name}".` };
      }
    }
    try {
      return await tool.execute(input, ctx);
    } catch (error) {
      return {
        ok: false,
        output: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
