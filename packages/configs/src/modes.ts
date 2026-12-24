export const PERMISSION_MODES = ["read-only", "agent", "orchestrator", "autopilot"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const DEFAULT_PERMISSION_MODE: PermissionMode = "agent";

export type RuntimeCapability = "read" | "write" | "execute" | "orchestrate";

export interface PermissionModePolicy {
  readonly mode: PermissionMode;
  readonly label: string;
  readonly description: string;
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly canExecute: boolean;
  readonly canOrchestrate: boolean;
}

const PERMISSION_MODE_POLICIES: Readonly<Record<PermissionMode, PermissionModePolicy>> = {
  "read-only": {
    mode: "read-only",
    label: "Read-only",
    description: "Inspect files and state only; writes, execution, and multi-agent dispatch are denied.",
    canRead: true,
    canWrite: false,
    canExecute: false,
    canOrchestrate: false,
  },
  agent: {
    mode: "agent",
    label: "Agent",
    description: "Single-agent workspace mode with controlled read, write, and tool execution.",
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: false,
  },
  orchestrator: {
    mode: "orchestrator",
    label: "Orchestrator",
    description: "Full orchestration mode including multi-agent and swarm workflow dispatch.",
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: true,
  },
  autopilot: {
    mode: "autopilot",
    label: "Autopilot",
    description:
      "Autonomous continuous mode for unattended work: auto-approves workspace tools and iterates until completion.",
    canRead: true,
    canWrite: true,
    canExecute: true,
    canOrchestrate: true,
  },
};

export function isAutopilotMode(mode: PermissionMode): boolean {
  return mode === "autopilot";
}

export function isPermissionMode(value: string): value is PermissionMode {
  return (PERMISSION_MODES as readonly string[]).includes(value);
}

/**
 * Parse a permission mode string. Missing or blank values fall back to
 * DEFAULT_PERMISSION_MODE; unknown values fail closed with a RangeError.
 */
export function parsePermissionMode(value: string | undefined): PermissionMode {
  let result: PermissionMode = DEFAULT_PERMISSION_MODE;
  if (value !== undefined && value.trim().length > 0) {
    const normalized = value.trim().toLowerCase();
    if (!isPermissionMode(normalized)) {
      throw new RangeError(
        `Invalid permission mode "${value}". Expected one of: ${PERMISSION_MODES.join(", ")}.`,
      );
    }
    result = normalized;
  }
  return result;
}

export function resolvePermissionPolicy(mode: PermissionMode): PermissionModePolicy {
  return PERMISSION_MODE_POLICIES[mode];
}

export function isCapabilityAllowed(mode: PermissionMode, capability: RuntimeCapability): boolean {
  const policy = PERMISSION_MODE_POLICIES[mode];
  switch (capability) {
    case "read":
      return policy.canRead;
    case "write":
      return policy.canWrite;
    case "execute":
      return policy.canExecute;
    case "orchestrate":
      return policy.canOrchestrate;
  }
}
