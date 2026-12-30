export {
  MAX_BOARD_KIND_LENGTH,
  MAX_BOARD_MESSAGES,
  MAX_MESSAGE_LENGTH,
  SwarmMessageBoard,
  createBoardMessage,
  parseMentions,
  type BoardMessageInput,
  type BoardMessageSeed,
  type BoardSubscriber,
  type ParsedMentions,
} from "./src/board.ts";

export {
  NATIVE_SWARM_MAX_BOARD_BYTES,
  NATIVE_SWARM_MAX_BOARD_READ,
  NATIVE_SWARM_RECENT_CACHE,
  NativeSwarmBoard,
  type NativeSwarmBoardOptions,
} from "./src/native/board.ts";

export {
  NATIVE_SWARM_META_MAX_BYTES,
  NATIVE_SWARM_ROSTER_MAX_BYTES,
  NativeSwarmStore,
  type NativeSwarmStoreOptions,
} from "./src/native/store.ts";

export {
  NATIVE_SWARM_OVERVIEW_KINDS,
  NATIVE_SWARM_OVERVIEW_MAX_ATTENTION,
  NATIVE_SWARM_OVERVIEW_MAX_BYTES,
  NATIVE_SWARM_OVERVIEW_MAX_THREADS,
  NATIVE_SWARM_OVERVIEW_SEVERITIES,
  NATIVE_SWARM_OVERVIEW_VERSION,
  NATIVE_SWARM_THREAD_STATES,
  createNativeSwarmOverview,
  validateNativeSwarmOverview,
  validateNativeSwarmOverviewDraft,
  type NativeSwarmOverview,
  type NativeSwarmOverviewAttention,
  type NativeSwarmOverviewContext,
  type NativeSwarmOverviewDraft,
  type NativeSwarmOverviewKind,
  type NativeSwarmOverviewSeverity,
  type NativeSwarmOverviewThread,
  type NativeSwarmThreadState,
} from "./src/native/overview.ts";

export {
  NATIVE_SWARM_MAX_BRIEF,
  NATIVE_SWARM_MAX_ERROR,
  NATIVE_SWARM_MAX_MEMBERS,
  NATIVE_SWARM_MAX_MODEL,
  NATIVE_SWARM_MAX_TITLE,
  NATIVE_SWARM_MEMBER_STATUSES,
  NATIVE_SWARM_VERSION,
  countMemberStatuses,
  isNativeSwarmMemberStatus,
  patchMember,
  type MemberStatusCounts,
  type NativeSwarmMember,
  type NativeSwarmMemberPatch,
  type NativeSwarmMemberStatus,
  type NativeSwarmMeta,
  type NativeSwarmRoleKind,
  type NativeSwarmRoster,
  type NativeSwarmWakeMode,
  type NativeSwarmWorkspaceMode,
} from "./src/native/types.ts";

export {
  BUILTIN_ROLE_PRESETS,
  BUILTIN_WORKFLOWS,
  SUBSWARM_REPORTING_RULES,
  WorkflowRegistry,
  getBuiltinRolePreset,
} from "./src/presets.ts";

export {
  RESERVED_WORKER_NAMES,
  SwarmRoster,
  WORKER_NAME_PATTERN,
  isValidWorkerName,
  type AddRosterMemberInput,
} from "./src/roster.ts";

export {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_TURNS,
  SwarmRouter,
  type SwarmDispatchHandler,
  type SwarmDispatchOptions,
  type SwarmDispatchResult,
  type SwarmFailedRecipient,
  type SwarmRouterOptions,
  type SwarmSkippedRecipient,
} from "./src/router.ts";

export type {
  BoardMessage,
  RosterMember,
  SwarmCapability,
  SwarmRoleDef,
  SwarmWorkerState,
  WorkflowDefinition,
} from "./src/types.ts";
