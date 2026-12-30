/** Shared names and limits for the native swarm tool surface. */

export const SWARM_TOOL_NAMES = [
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "swarm_view",
] as const;

export const SWARM_WAIT_TOOL = "swarm_wait";

export type SwarmAction = "status" | "models" | "title" | "add" | "kill" | "model";
export const SWARM_ACTIONS: readonly SwarmAction[] = [
  "status",
  "models",
  "title",
  "add",
  "kill",
  "model",
];

export const SWARM_BOARD_DEFAULT_LIMIT = 50;
export const SWARM_BOARD_MAX_LIMIT = 100;
export const SWARM_BOARD_DEFAULT_MAX_CHARS = 40_000;
export const SWARM_STATUS_MAX_ERROR = 512;
export const SWARM_TRIGGER_SNIPPET_CHARS = 240;
export const SWARM_TRIGGER_MAX_MESSAGES = 3;
export const SWARM_WAKE_SUMMARY_MAX = 512;
export const SWARM_TOOL_ERROR_MAX = 4096;
export const SWARM_WORKSPACE_MODES = ["inherit", "share", "branch"] as const;

export const SWARM_SNAPSHOT_DEFAULT_MESSAGES = 100;
export const SWARM_SNAPSHOT_MAX_MESSAGES = 200;
export const SWARM_SNAPSHOT_BOARD_MAX_CHARS = 200_000;

export const SWARM_MONITOR_TICK_MS = 180_000;
export const SWARM_MONITOR_QUIET_MS = 180_000;
export const SWARM_MONITOR_DORMANT_AFTER_MS = 900_000;

export const SWARM_WORKER_MAX_TURNS = 50;
export const SWARM_MONITOR_MAX_TURNS = 8;
export const SWARM_NARRATOR_MAX_TURNS = 8;

export const SWARM_KILL_WAIT_MS = 10_000;
