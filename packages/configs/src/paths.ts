import { homedir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_ROOT_DIR_NAME = ".rin";
const CONFIG_FILE_NAME = "config.json";
const PROVIDERS_FILE_NAME = "providers.json";
const AUTH_FILE_NAME = "auth.json";
const SESSIONS_DIR_NAME = "sessions";
const BACKENDS_DIR_NAME = "backends";
const PLUGINS_DIR_NAME = "plugins";

export function rinRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.RIN_HOME?.trim();
  if (configured !== undefined && configured.length > 0) {
    if (configured.includes("\0")) {
      throw new RangeError("RIN_HOME must not contain NUL bytes.");
    }
    return resolve(configured);
  }
  return join(homedir(), DEFAULT_ROOT_DIR_NAME);
}

export function configFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), CONFIG_FILE_NAME);
}

export function providersFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), PROVIDERS_FILE_NAME);
}

export function authFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), AUTH_FILE_NAME);
}

export function sessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), SESSIONS_DIR_NAME);
}

export function backendsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), BACKENDS_DIR_NAME);
}

export function pluginsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(rinRoot(env), PLUGINS_DIR_NAME);
}

export function workspacePluginsDir(workspace: string): string {
  return join(resolve(workspace), ".rin", PLUGINS_DIR_NAME);
}
