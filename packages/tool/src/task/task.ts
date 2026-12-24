import { isCapabilityAllowed, parseModelSelector } from "@ringko-ai/configs";
import type { ToolContext, ToolDefinition, ToolResult } from "../registry.ts";

export const DEFAULT_SUBTASK_MAX_DEPTH = 2;

export interface TaskToolInput {
  readonly role: string;
  readonly prompt: string;
  readonly model?: string;
}

export interface SubtaskRequest {
  readonly role: string;
  readonly prompt: string;
  readonly model?: string;
  readonly depth: number;
  readonly maxDepth: number;
}

export type SubtaskRunner = (
  request: SubtaskRequest,
  ctx: ToolContext,
) => Promise<ToolResult>;

export interface CreateTaskToolOptions {
  readonly currentDepth?: number;
  readonly maxDepth?: number;
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Invalid ${label} "${value}". Expected a non-negative integer.`);
  }
  return value;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createTaskTool(
  runner?: SubtaskRunner,
  options: CreateTaskToolOptions = {},
): ToolDefinition<TaskToolInput> {
  const currentDepth = assertNonNegativeInteger(options.currentDepth ?? 0, "currentDepth");
  const maxDepth = assertNonNegativeInteger(
    options.maxDepth ?? DEFAULT_SUBTASK_MAX_DEPTH,
    "maxDepth",
  );

  return {
    name: "dispatch_task",
    description:
      "Dispatch a scoped subtask to a sub-agent role. Allowed only in orchestrator mode and bounded by maxDepth.",
    riskLevel: "execute",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["role", "prompt"],
      properties: {
        role: { type: "string", description: "Target sub-agent role name." },
        prompt: { type: "string", description: "Task instructions for the sub-agent." },
        model: {
          type: "string",
          description: "Optional model selector in \"<provider>/<model-name>\" format.",
        },
      },
    },
    async execute(input: TaskToolInput, ctx: ToolContext): Promise<ToolResult> {
      if (ctx.signal?.aborted) {
        return {
          ok: false,
          output: "",
          error: "Task dispatch was cancelled before execution.",
        };
      }

      if (!isCapabilityAllowed(ctx.mode, "orchestrate")) {
        return {
          ok: false,
          output: "",
          error: `Tool "dispatch_task" requires "orchestrate" permission, denied in "${ctx.mode}" mode.`,
        };
      }

      if (typeof input !== "object" || input === null) {
        return {
          ok: false,
          output: "",
          error: "Invalid task dispatch input: expected an object.",
        };
      }

      const role = typeof input.role === "string" ? input.role.trim() : "";
      if (role.length === 0) {
        return {
          ok: false,
          output: "",
          error: "Task dispatch requires a non-empty \"role\".",
        };
      }

      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      if (prompt.length === 0) {
        return {
          ok: false,
          output: "",
          error: "Task dispatch requires a non-empty \"prompt\".",
        };
      }

      let model: string | undefined;
      if (input.model !== undefined) {
        if (typeof input.model !== "string" || input.model.trim().length === 0) {
          return {
            ok: false,
            output: "",
            error: "Task dispatch \"model\" must be a non-empty \"<provider>/<model-name>\" selector.",
          };
        }
        try {
          model = parseModelSelector(input.model).selector;
        } catch (error) {
          return {
            ok: false,
            output: "",
            error: formatError(error),
          };
        }
      }

      const nextDepth = currentDepth + 1;
      if (nextDepth > maxDepth) {
        return {
          ok: false,
          output: "",
          error: `Task dispatch depth ${nextDepth} exceeds maximum allowed depth ${maxDepth}.`,
        };
      }

      if (!runner) {
        return {
          ok: false,
          output: "",
          error: "Task dispatch failed: no subtask runner is configured.",
        };
      }

      const request: SubtaskRequest = model !== undefined
        ? { role, prompt, model, depth: nextDepth, maxDepth }
        : { role, prompt, depth: nextDepth, maxDepth };

      try {
        return await runner(request, ctx);
      } catch (error) {
        return {
          ok: false,
          output: "",
          error: formatError(error),
        };
      }
    },
  };
}
