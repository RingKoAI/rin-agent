import { parseModelSelector } from "@ringko-ai/configs";
import { isValidWorkerName } from "./roster.ts";
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_TURNS } from "./router.ts";
import type { SwarmRoleDef, WorkflowDefinition } from "./types.ts";

const REVIEW_MAX_TURNS = 6;
const SPECIALIST_MAX_TURNS = 12;

export const SUBSWARM_REPORTING_RULES = [
  "Sub-swarm Completion & Reporting Rules:",
  "- Stay strictly within your assigned task scope and tool capabilities; do not edit files outside your assigned boundary.",
  "- Report concisely with: (1) outcome (done or blocked), (2) inspected or modified file paths, (3) verification commands run and real results, and (4) any open risks or blockers.",
  "- If collaborating on a shared board and another role must act next, mention them explicitly with @<role>; otherwise report directly without unnecessary broadcasts.",
].join("\n");

function rolePrompt(instruction: string): string {
  return `${instruction}\n\n${SUBSWARM_REPORTING_RULES}`;
}

export const BUILTIN_ROLE_PRESETS: Readonly<Record<string, SwarmRoleDef>> = Object.freeze({
  explorer: Object.freeze({
    name: "explorer",
    description: "Read-only codebase investigator mapping files, symbols, contracts, and constraints.",
    systemPrompt: rolePrompt(
      "Investigate the codebase in read-only mode. Locate exact file paths, symbol definitions, call paths, and constraints without modifying any files or guessing unread code.",
    ),
    capabilities: Object.freeze(["read"] as const),
  }),
  architect: Object.freeze({
    name: "architect",
    description: "Read-only technical designer defining module boundaries, APIs, and zero-cycle plans.",
    systemPrompt: rolePrompt(
      "Analyze requirements and existing architecture in read-only mode. Produce a concrete implementation plan with module ownership, interface contracts, failure handling, and verification steps.",
    ),
    capabilities: Object.freeze(["read"] as const),
  }),
  frontend: Object.freeze({
    name: "frontend",
    description: "UI and frontend specialist implementing components, layouts, styles, and state flows.",
    systemPrompt: rolePrompt(
      "Implement frontend UI, components, state management, accessibility, and styling changes cleanly within existing design conventions, and run frontend typecheck/build/tests.",
    ),
    capabilities: Object.freeze(["read", "write", "execute"] as const),
  }),
  backend: Object.freeze({
    name: "backend",
    description: "Backend and runtime specialist implementing APIs, storage, CLI, tools, and core logic.",
    systemPrompt: rolePrompt(
      "Implement backend, runtime, CLI, storage, and tool-layer changes cleanly with strong error handling, security boundaries, and targeted typecheck/lint/test verification.",
    ),
    capabilities: Object.freeze(["read", "write", "execute"] as const),
  }),
  tester: Object.freeze({
    name: "tester",
    description: "Testing specialist authoring unit/integration tests and reproducing edge-case failures.",
    systemPrompt: rolePrompt(
      "Write focused, deterministic unit and integration tests covering core behavior, edge cases, and failure paths, run the test suite, and report exact outcomes.",
    ),
    capabilities: Object.freeze(["read", "write", "execute"] as const),
  }),
  coder: Object.freeze({
    name: "coder",
    description: "General implementation worker that edits code and runs verification checks.",
    systemPrompt: rolePrompt(
      "Implement the requested changes cleanly and verify with targeted checks.",
    ),
    capabilities: Object.freeze(["read", "write", "execute"] as const),
  }),
  reviewer: Object.freeze({
    name: "reviewer",
    description: "Quality and security reviewer validating correctness, regressions, and edge cases.",
    systemPrompt: rolePrompt(
      "Audit target changes branch by branch for bugs, regressions, edge cases, concurrency hazards, and security flaws. Run read/verification checks only and report actionable findings by severity.",
    ),
    capabilities: Object.freeze(["read", "execute"] as const),
  }),
});

const ROLE_PRESET_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  explore: "explorer",
  review: "reviewer",
  test: "tester",
});

export function getBuiltinRolePreset(name: string): SwarmRoleDef | undefined {
  const normalized = name.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  const canonical = ROLE_PRESET_ALIASES[normalized] ?? normalized;
  return BUILTIN_ROLE_PRESETS[canonical];
}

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
      BUILTIN_ROLE_PRESETS.explorer!,
      BUILTIN_ROLE_PRESETS.coder!,
      BUILTIN_ROLE_PRESETS.reviewer!,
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
  Object.freeze({
    id: "explore",
    label: "Explore",
    description: "Read-only codebase exploration preset for mapping files, symbols, and call paths.",
    maxTurns: SPECIALIST_MAX_TURNS,
    maxDepth: 0,
    roles: Object.freeze([BUILTIN_ROLE_PRESETS.explorer!]),
  }),
  Object.freeze({
    id: "architect",
    label: "Architect",
    description: "Read-only architecture preset for designing module boundaries and execution plans.",
    maxTurns: REVIEW_MAX_TURNS,
    maxDepth: 0,
    roles: Object.freeze([BUILTIN_ROLE_PRESETS.architect!]),
  }),
  Object.freeze({
    id: "frontend",
    label: "Frontend",
    description: "Frontend specialist preset paired with reviewer verification.",
    maxTurns: SPECIALIST_MAX_TURNS,
    maxDepth: 1,
    roles: Object.freeze([BUILTIN_ROLE_PRESETS.frontend!, BUILTIN_ROLE_PRESETS.reviewer!]),
  }),
  Object.freeze({
    id: "backend",
    label: "Backend",
    description: "Backend and runtime specialist preset paired with reviewer verification.",
    maxTurns: SPECIALIST_MAX_TURNS,
    maxDepth: 1,
    roles: Object.freeze([BUILTIN_ROLE_PRESETS.backend!, BUILTIN_ROLE_PRESETS.reviewer!]),
  }),
  Object.freeze({
    id: "tester",
    label: "Tester",
    description: "Testing preset focused on unit/integration tests and failure reproduction.",
    maxTurns: SPECIALIST_MAX_TURNS,
    maxDepth: 0,
    roles: Object.freeze([BUILTIN_ROLE_PRESETS.tester!]),
  }),
  Object.freeze({
    id: "orchestrator",
    label: "Orchestrator",
    description: "Full multi-specialist swarm coordinating explorer, architect, frontend, backend, tester, and reviewer roles.",
    maxTurns: SPECIALIST_MAX_TURNS,
    maxDepth: DEFAULT_MAX_DEPTH,
    roles: Object.freeze([
      BUILTIN_ROLE_PRESETS.explorer!,
      BUILTIN_ROLE_PRESETS.architect!,
      BUILTIN_ROLE_PRESETS.frontend!,
      BUILTIN_ROLE_PRESETS.backend!,
      BUILTIN_ROLE_PRESETS.tester!,
      BUILTIN_ROLE_PRESETS.reviewer!,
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
