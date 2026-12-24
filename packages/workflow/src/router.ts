import type { SwarmMessageBoard } from "./board.ts";
import type { SwarmRoster } from "./roster.ts";
import type { BoardMessage, RosterMember } from "./types.ts";

export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_MAX_TURNS = 10;

export type SwarmDispatchHandler = (
  target: RosterMember,
  message: BoardMessage,
  signal?: AbortSignal,
) => Promise<void | string> | void | string;

export interface SwarmDispatchOptions {
  readonly signal?: AbortSignal;
}

export interface SwarmSkippedRecipient {
  readonly name: string;
  readonly reason: string;
}

export interface SwarmFailedRecipient {
  readonly name: string;
  readonly error: string;
}

export interface SwarmDispatchResult {
  readonly delivered: readonly string[];
  readonly skipped: readonly SwarmSkippedRecipient[];
  readonly failed: readonly SwarmFailedRecipient[];
  readonly aborted: boolean;
}

export interface SwarmRouterOptions {
  readonly maxDepth?: number;
  readonly maxTurns?: number;
}

function isLiveState(member: RosterMember): boolean {
  return member.state !== "stopped" && member.state !== "failed";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SwarmRouter {
  private readonly roster: SwarmRoster;
  private readonly board: SwarmMessageBoard;
  readonly maxDepth: number;
  readonly maxTurns: number;

  constructor(
    roster: SwarmRoster,
    board: SwarmMessageBoard,
    options: SwarmRouterOptions = {},
  ) {
    const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;

    if (!Number.isInteger(maxDepth) || maxDepth < 0) {
      throw new RangeError(`Invalid maxDepth "${maxDepth}". Expected a non-negative integer.`);
    }
    if (!Number.isInteger(maxTurns) || maxTurns < 1) {
      throw new RangeError(`Invalid maxTurns "${maxTurns}". Expected an integer >= 1.`);
    }

    this.roster = roster;
    this.board = board;
    this.maxDepth = maxDepth;
    this.maxTurns = maxTurns;
  }

  get messageBoard(): SwarmMessageBoard {
    return this.board;
  }

  async dispatch(
    message: BoardMessage,
    handler: SwarmDispatchHandler,
    options: SwarmDispatchOptions = {},
  ): Promise<SwarmDispatchResult> {
    const signal = options.signal;
    const delivered: string[] = [];
    const skipped: SwarmSkippedRecipient[] = [];
    const failed: SwarmFailedRecipient[] = [];

    if (signal?.aborted) {
      return { delivered, skipped, failed, aborted: true };
    }

    const sender = message.from.trim().toLowerCase();
    const candidates = message.broadcast
      ? this.roster.list()
      : message.to
        .map((target) => this.roster.get(target.trim().toLowerCase()))
        .filter((member): member is RosterMember => member !== undefined);

    if (message.depth > this.maxDepth) {
      for (const member of candidates) {
        skipped.push({
          name: member.name,
          reason: `Message depth ${message.depth} exceeds maxDepth ${this.maxDepth}.`,
        });
      }
      return { delivered, skipped, failed, aborted: false };
    }

    let aborted = false;
    const visited = new Set<string>();

    for (const member of candidates) {
      if (visited.has(member.name)) {
        continue;
      }
      visited.add(member.name);

      if (signal?.aborted) {
        aborted = true;
        skipped.push({ name: member.name, reason: "Dispatch cancelled." });
        continue;
      }

      if (member.name === sender) {
        skipped.push({ name: member.name, reason: "Self-routing loop prevented." });
        continue;
      }

      const current = this.roster.get(member.name);
      if (!current) {
        skipped.push({ name: member.name, reason: "Member removed before delivery." });
        continue;
      }

      if (!isLiveState(current)) {
        skipped.push({
          name: current.name,
          reason: `Member is not live (state: ${current.state}).`,
        });
        continue;
      }

      if (current.turns >= this.maxTurns) {
        skipped.push({
          name: current.name,
          reason: `Member reached maxTurns limit (${this.maxTurns}).`,
        });
        continue;
      }

      this.roster.setState(current.name, "working");
      const activeMember = this.roster.recordTurn(current.name);

      try {
        await handler(activeMember, message, signal);
        this.roster.setState(current.name, "waiting");
        delivered.push(current.name);
      } catch (error) {
        this.roster.setState(current.name, "failed");
        failed.push({ name: current.name, error: formatError(error) });
      }

      if (signal?.aborted) {
        aborted = true;
      }
    }

    return { delivered, skipped, failed, aborted };
  }
}
