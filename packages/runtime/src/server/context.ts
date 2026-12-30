/**
 * Shared request context for the rewritten WebUI backend.
 */
import type { AskUserRequest, AskUserResponse } from "@ringko-ai/tool";
import type { AgentHarness } from "../harness.ts";
import type { SyncHub } from "./sync-hub.ts";
import type { TerminalSessions } from "./terminals.ts";
import type { SwarmAutoWakeController } from "./swarm-auto-wake.ts";
import type {
  RkhApproval,
  RkhPartialResponse,
  RkhPendingSteer,
  RkhSessionUsage,
} from "./protocol.ts";

export interface AttachedClient {
  readonly kind: "cli" | "web" | "ide";
  readonly attachedAt: number;
}

export interface PendingApprovalRecord {
  readonly approval: RkhApproval;
  readonly toolName: string;
  readonly resolve: (approved: boolean, scope?: "session" | "saved") => void;
}

export interface PendingQuestionRecord {
  readonly id: string;
  readonly input: AskUserRequest;
  readonly resolve: (response: AskUserResponse | null) => void;
}

export interface RunState {
  readonly sessionId: string;
  readonly abort: AbortController;
  busy: boolean;
  partial: RkhPartialResponse | null;
  steering: RkhPendingSteer[];
  readonly approvals: Map<string, PendingApprovalRecord>;
  readonly questions: Map<string, PendingQuestionRecord>;
  readonly sessionApproved: Set<string>;
  usage: RkhSessionUsage | null;
  error: string | null;
  emit?: (event: string, data: unknown) => void;
}

export interface ServerContext {
  harness: AgentHarness;
  readonly env: NodeJS.ProcessEnv;
  readonly configPath: string | undefined;
  readonly authToken: string | undefined;
  readonly webuiEnabled: boolean;
  readonly instance: string;
  readonly sync: SyncHub;
  /** Server-owned coordinator auto-run scheduler for native swarm wakeups. */
  readonly swarmAutoWake: SwarmAutoWakeController;
  readonly attachedClients: Map<string, AttachedClient>;
  readonly activeRuns: Map<string, RunState>;
  terminals: TerminalSessions;
  readonly lastRunErrors: Map<string, string>;
  readonly globalApprovedTools: Set<string>;
  switchWorkspace(targetPath: string): Promise<void>;
}

export function safeEmit(state: RunState, event: string, data: unknown): void {
  state.emit?.(event, data);
}

export function resolveApprovalForContext(
  ctx: ServerContext,
  id: string,
  approved: boolean,
  scope?: "session" | "saved",
): boolean {
  for (const state of ctx.activeRuns.values()) {
    const pending = state.approvals.get(id);
    if (pending !== undefined) {
      pending.resolve(approved, scope);
      return true;
    }
  }
  return false;
}

export function resolveQuestionForContext(
  ctx: ServerContext,
  id: string,
  response: AskUserResponse | null,
): boolean {
  for (const state of ctx.activeRuns.values()) {
    const pending = state.questions.get(id);
    if (pending !== undefined) {
      pending.resolve(response);
      return true;
    }
  }
  return false;
}
