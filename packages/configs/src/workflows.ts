export const WORKFLOW_PRESETS = ["request-review", "auto", "turbo"] as const;

export type WorkflowPreset = (typeof WORKFLOW_PRESETS)[number];

export const DEFAULT_WORKFLOW_PRESET: WorkflowPreset = "request-review";

export interface WorkflowPresetPolicy {
  readonly id: WorkflowPreset;
  readonly label: string;
  readonly description: string;
  readonly requiresApprovalForWrites: boolean;
  readonly requiresApprovalForCommands: boolean;
  readonly autoProceed: boolean;
}

const WORKFLOW_POLICIES: Readonly<Record<WorkflowPreset, WorkflowPresetPolicy>> = {
  "request-review": {
    id: "request-review",
    label: "Request Review",
    description: "Ask for user review before file edits and command execution.",
    requiresApprovalForWrites: true,
    requiresApprovalForCommands: true,
    autoProceed: false,
  },
  auto: {
    id: "auto",
    label: "Auto",
    description: "Automatically apply safe workspace edits while confirming risky commands.",
    requiresApprovalForWrites: false,
    requiresApprovalForCommands: true,
    autoProceed: true,
  },
  turbo: {
    id: "turbo",
    label: "Turbo",
    description: "Fast autonomous execution within the active permission mode boundaries.",
    requiresApprovalForWrites: false,
    requiresApprovalForCommands: false,
    autoProceed: true,
  },
};

export function isWorkflowPreset(value: string): value is WorkflowPreset {
  return (WORKFLOW_PRESETS as readonly string[]).includes(value);
}

/**
 * Parse a workflow preset string (accepting "Request Review" / "request-review",
 * "Auto" / "auto", "Turbo" / "turbo"). Unknown values fail closed.
 */
export function parseWorkflowPreset(value: string | undefined): WorkflowPreset {
  let result: WorkflowPreset = DEFAULT_WORKFLOW_PRESET;
  if (value !== undefined && value.trim().length > 0) {
    const normalized = value.trim().toLowerCase().replace(/\s+/g, "-");
    if (!isWorkflowPreset(normalized)) {
      throw new RangeError(
        `Invalid workflow "${value}". Expected one of: Request Review, Auto, Turbo (${WORKFLOW_PRESETS.join(", ")}).`,
      );
    }
    result = normalized;
  }
  return result;
}

export function resolveWorkflowPolicy(workflow: WorkflowPreset): WorkflowPresetPolicy {
  return WORKFLOW_POLICIES[workflow];
}
