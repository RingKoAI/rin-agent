import { parseModelSelector } from "@ringko-ai/configs";
import { isValidWorkerName } from "./roster.ts";
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_TURNS } from "./router.ts";
import type { SwarmRoleDef, WorkflowDefinition } from "./types.ts";

const REVIEW_MAX_TURNS = 6;

export const BUILTIN_WORKFLOWS: readonly WorkflowDefinition[] = Object.freeze([
  Object.freeze({
    id: "agent",
    label: "Agent",
    description: "Single-worker autonomous workflow without sub-agent spawning.",
    maxTurns: DEFAULT_MAX_TURNS,
    maxDepth: 0,
    roles: Object.freeze([
      Object.freeze({
        name: "worker",
        description: "Primary agent executing the assigned task end to end.",
        systemPrompt: "Complete the assigned task directly, verify changes, and report concise results.",
        capabilities: Object.freeze(["read", "write", "execute"] as const),
      }),
    ]),
  }),
  Object.freeze({
    id: "swarm",
    label: "Swarm",
    description: "Coordinated multi-agent workflow with explorer, coder, and reviewer roles.",
    maxTurns: DEFAULT_MAX_TURNS,
    maxDepth: DEFAULT_MAX_DEPTH,
    roles: Object.freeze([
      Object.freeze({
        name: "explorer",
        description: "Read-only codebase investigator that maps files, contracts, and constraints.",
        systemPrompt: "Inspect the codebase without modifying files and report concrete findings.",
        capabilities: Object.freeze(["read"] as const),
      }),
      Object.freeze({
        name: "coder",
        description: "Implementation worker that edits code and runs verification checks.",
        systemPrompt: "Implement the requested changes cleanly and verify with targeted checks.",
        capabilities: Object.freeze(["read", "write", "execute"] as const),
      }),
      Object.freeze({
        name: "reviewer",
        description: "Quality and security reviewer validating correctness and edge cases.",
        systemPrompt: "Audit changes for bugs, edge cases, regressions, and security risks.",
        capabilities: Object.freeze(["read", "execute"] as const),
      }),
    ]),
  }),
  Object.freeze({
    id: "review",
    label: "Review",
    description: "Read-only review workflow focused on auditing changes and reporting risks.",
    maxTurns: REVIEW_MAX_TURNS,
    maxDepth: 0,
    roles: Object.freeze([
      Object.freeze({
        name: "reviewer",
        description: "Read-only reviewer inspecting code and reporting actionable findings.",
        systemPrompt: "Review the target changes carefully without modifying files.",
        capabilities: Object.freeze(["read"] as const),
      }),
    ]),
  }),
]);

function cloneRole(role: SwarmRoleDef): SwarmRoleDef {
  if (Object.prototype.hasOwnProperty.call(role, "provider")) {
    throw new RangeError(
      `Role "${role.name}" must not declare a separate "provider" field; use "<provider>/<model-name>" in "model".`,
    );
  }
  if (!isValidWorkerName(role.name)) {
    throw new RangeError(`Invalid role name "${role.name}".`);
  }
  if (role.model !== undefined) {
    parseModelSelector(role.model);
  }
  const copy: SwarmRoleDef = role.model !== undefined
    ? {
      name: role.name,
      description: role.description,
      model: role.model,
      systemPrompt: role.systemPrompt,
      capabilities: Object.freeze([...role.capabilities]),
    }
    : {
      name: role.name,
      description: role.description,
      systemPrompt: role.systemPrompt,
      capabilities: Object.freeze([...role.capabilities]),
    };
  return Object.freeze(copy);
}

function validateAndCloneWorkflow(workflow: WorkflowDefinition): WorkflowDefinition {
  const id = workflow.id.trim();
  if (id.length === 0) {
    throw new RangeError("Workflow id must be a non-empty string.");
  }
  if (workflow.label.trim().length === 0) {
    throw new RangeError(`Workflow "${id}" must have a non-empty label.`);
  }
  if (!Number.isInteger(workflow.maxTurns) || workflow.maxTurns < 1) {
    throw new RangeError(`Workflow "${id}" has invalid maxTurns "${workflow.maxTurns}".`);
  }
  if (!Number.isInteger(workflow.maxDepth) || workflow.maxDepth < 0) {
    throw new RangeError(`Workflow "${id}" has invalid maxDepth "${workflow.maxDepth}".`);
  }
  if (workflow.roles.length === 0) {
    throw new RangeError(`Workflow "${id}" must define at least one role.`);
  }

  const seenRoles = new Set<string>();
  const clonedRoles = workflow.roles.map((role) => {
    const cloned = cloneRole(role);
    if (seenRoles.has(cloned.name)) {
      throw new RangeError(`Workflow "${id}" contains duplicate role "${cloned.name}".`);
    }
    seenRoles.add(cloned.name);
    return cloned;
  });

  return Object.freeze({
    id,
    label: workflow.label.trim(),
    description: workflow.description,
    maxTurns: workflow.maxTurns,
    maxDepth: workflow.maxDepth,
    roles: Object.freeze(clonedRoles),
  });
}

export class WorkflowRegistry {
  private readonly workflows = new Map<string, WorkflowDefinition>();

  constructor(initial: readonly WorkflowDefinition[] = BUILTIN_WORKFLOWS) {
    for (const workflow of initial) {
      this.register(workflow);
    }
  }

  register(workflow: WorkflowDefinition): this {
    const validated = validateAndCloneWorkflow(workflow);
    if (this.workflows.has(validated.id)) {
      throw new RangeError(`Duplicate workflow id "${validated.id}".`);
    }
    this.workflows.set(validated.id, validated);
    return this;
  }

  get(id: string): WorkflowDefinition | undefined {
    return this.workflows.get(id);
  }

  list(): WorkflowDefinition[] {
    return [...this.workflows.values()];
  }
}
