export {
  MAX_BOARD_MESSAGES,
  MAX_MESSAGE_LENGTH,
  SwarmMessageBoard,
  parseMentions,
  type BoardMessageInput,
  type BoardSubscriber,
  type ParsedMentions,
} from "./src/board.ts";

export {
  BUILTIN_WORKFLOWS,
  WorkflowRegistry,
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
