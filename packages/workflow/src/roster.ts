import {
  parseModelSelector,
  resolveConfiguredModel,
  type ParsedModelSelector,
  type ProviderConfig,
} from "@ringko-ai/configs";
import type { RosterMember, SwarmWorkerState } from "./types.ts";

export const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const RESERVED_WORKER_NAMES = new Set(["all", "coordinator"]);

export interface AddRosterMemberInput {
  readonly name: string;
  readonly role: string;
  readonly model?: string;
  readonly providers?: readonly ProviderConfig[];
  readonly state?: SwarmWorkerState;
  readonly depth?: number;
  readonly turns?: number;
}

export function isValidWorkerName(name: string): boolean {
  return (
    typeof name === "string"
    && name === name.trim()
    && WORKER_NAME_PATTERN.test(name)
    && !RESERVED_WORKER_NAMES.has(name)
  );
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Invalid ${label} "${value}". Expected a non-negative integer.`);
  }
  return value;
}

function cloneMember(member: RosterMember): RosterMember {
  const copy: RosterMember = member.model !== undefined
    ? {
      name: member.name,
      role: member.role,
      model: Object.freeze({ ...member.model }),
      state: member.state,
      depth: member.depth,
      turns: member.turns,
    }
    : {
      name: member.name,
      role: member.role,
      state: member.state,
      depth: member.depth,
      turns: member.turns,
    };
  return Object.freeze(copy);
}

export class SwarmRoster {
  private readonly members = new Map<string, RosterMember>();
  private readonly defaultProviders: readonly ProviderConfig[] | undefined;

  constructor(providers?: readonly ProviderConfig[]) {
    this.defaultProviders = providers;
  }

  add(member: AddRosterMemberInput): RosterMember {
    if (!isValidWorkerName(member.name)) {
      throw new RangeError(
        `Invalid or reserved worker name "${member.name}". Expected lowercase alphanumeric/hyphen/underscore (1-24 chars) and not in reserved set.`,
      );
    }
    if (this.members.has(member.name)) {
      throw new RangeError(`Duplicate worker name "${member.name}".`);
    }
    const role = member.role.trim();
    if (role.length === 0) {
      throw new RangeError(`Worker "${member.name}" must have a non-empty role.`);
    }
    const depth = assertNonNegativeInteger(member.depth ?? 0, "depth");
    const turns = assertNonNegativeInteger(member.turns ?? 0, "turns");

    let resolvedModel: ParsedModelSelector | undefined;
    if (member.model !== undefined) {
      const providers = member.providers ?? this.defaultProviders;
      // Strict resolution: throws on malformed selector or unknown/disabled provider/model.
      resolvedModel = providers !== undefined
        ? resolveConfiguredModel(providers, member.model)
        : parseModelSelector(member.model);
    }

    const entry: RosterMember = resolvedModel !== undefined
      ? {
        name: member.name,
        role,
        model: resolvedModel,
        state: member.state ?? "idle",
        depth,
        turns,
      }
      : {
        name: member.name,
        role,
        state: member.state ?? "idle",
        depth,
        turns,
      };

    const frozen = cloneMember(entry);
    this.members.set(frozen.name, frozen);
    return frozen;
  }

  get(name: string): RosterMember | undefined {
    const entry = this.members.get(name);
    return entry ? cloneMember(entry) : undefined;
  }

  list(): RosterMember[] {
    return [...this.members.values()].map(cloneMember);
  }

  setState(name: string, state: SwarmWorkerState): RosterMember {
    const existing = this.members.get(name);
    if (!existing) {
      throw new RangeError(`Unknown worker "${name}".`);
    }
    const updated = cloneMember({ ...existing, state });
    this.members.set(name, updated);
    return updated;
  }

  recordTurn(name: string): RosterMember {
    const existing = this.members.get(name);
    if (!existing) {
      throw new RangeError(`Unknown worker "${name}".`);
    }
    const updated = cloneMember({ ...existing, turns: existing.turns + 1 });
    this.members.set(name, updated);
    return updated;
  }

  remove(name: string): boolean {
    return this.members.delete(name);
  }
}
