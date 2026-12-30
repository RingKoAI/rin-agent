import type { ParsedModelSelector } from "@ringko-ai/configs";

export type SwarmWorkerState = "idle" | "working" | "waiting" | "stopped" | "failed";

export type SwarmCapability = "read" | "write" | "execute";

export interface SwarmRoleDef {
  readonly name: string;
  readonly description: string;
  /** Optional "<provider>/<model-name>" selector; never duplicate a separate provider field. */
  readonly model?: string;
  readonly systemPrompt: string;
  readonly capabilities: readonly SwarmCapability[];
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly roles: readonly SwarmRoleDef[];
  readonly maxTurns: number;
  readonly maxDepth: number;
}

export interface RosterMember {
  readonly name: string;
  readonly role: string;
  readonly model?: ParsedModelSelector;
  readonly state: SwarmWorkerState;
  readonly depth: number;
  readonly turns: number;
}

export interface BoardMessage {
  /** Monotonic sequence number (1-based). Also encoded in `id` as `msg-<seq>`. */
  readonly seq: number;
  readonly id: string;
  readonly from: string;
  readonly to: readonly string[];
  readonly broadcast: boolean;
  readonly content: string;
  readonly timestamp: string;
  readonly depth: number;
  /** Optional semantic tag (for example "brief" or "report"). */
  readonly kind?: string;
}
