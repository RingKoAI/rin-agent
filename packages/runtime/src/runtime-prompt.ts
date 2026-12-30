import { existsSync, readFileSync } from "node:fs";
import { release as osRelease } from "node:os";
import { join } from "node:path";

/** Static product identity; the active model is reported as an environment fact instead. */
export const RIN_IDENTITY = "You are Rin, the coding agent for Rin Agent.";

/** Host-owned working rules appended after the static identity. */
export const RIN_WORKING_RULES = [
  "Use the configured workspace as the default root; file writes and shell execution follow the active permission mode and workflow policy.",
  "Inspect existing code and project instructions before changing anything; use the provided tools for facts instead of guessing.",
  "After changes, run the relevant checks and report what you actually verified. If an action is denied by the host or the user, do not bypass it; explain the limitation and choose a safe alternative.",
  "Match the user's language and the repository's existing conventions.",
].join("\n");

export interface RuntimePromptOptions {
  /** Active provider model id; reported as a model fact, not as the agent identity. */
  readonly modelId?: string;
  readonly workspace: string;
  /** Test seam; production probes `<workspace>/.git`. */
  readonly isGitRepository?: boolean;
  readonly mode?: string;
  readonly workflow?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly release?: string;
  readonly osName?: string;
  readonly now?: Date;
  readonly timeZone?: string;
}

const MAX_FIELD_CHARS = 512;

function cleanField(value: string): string {
  // oxlint-disable-next-line no-control-regex -- stripping control characters from host metadata.
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_FIELD_CHARS);
}

let linuxProductCache: { value?: string } | undefined;

function linuxProductName(): string | undefined {
  if (linuxProductCache) return linuxProductCache.value;
  let value: string | undefined;
  try {
    const text = readFileSync("/etc/os-release", "utf8");
    const line = text.split(/\r?\n/).find((entry) => entry.startsWith("PRETTY_NAME="));
    if (line) {
      const raw = line.slice("PRETTY_NAME=".length).trim();
      const unquoted =
        raw.length >= 2
        && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
          ? raw.slice(1, -1)
          : raw;
      value = cleanField(unquoted) || undefined;
    }
  } catch {
    // Non-Linux or unreadable /etc/os-release.
  }
  linuxProductCache = { value };
  return value;
}

function osLabel(platform: NodeJS.Platform, arch: string, release: string, override?: string): string {
  const friendly = cleanField(override ?? "");
  if (friendly) return `${friendly} (${platform}-${arch})`;
  if (platform === "win32") {
    const build = Number(release.split(".")[2]);
    const family = Number.isFinite(build) && build >= 22_000 ? "Windows 11" : "Windows 10";
    return `${family} (win32-${arch})`;
  }
  if (platform === "darwin") {
    return `macOS (Darwin ${release}; ${arch})`;
  }
  const distro = linuxProductName();
  return distro ? `${distro} (linux-${arch})` : `Linux (kernel ${release}; ${arch})`;
}

function shellLabel(platform: NodeJS.Platform): string {
  if (platform === "win32") return "PowerShell / cmd.exe";
  return "POSIX shell (/bin/sh)";
}

function formatLocalDate(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${map["year"]}-${map["month"]}-${map["day"]} (${timeZone})`;
  } catch {
    const pad = (v: number): string => String(v).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
}

/**
 * Environment facts the agent cannot reliably infer.
 * Uses date-only granularity (and is cached per harness/model) so the system
 * prompt prefix stays byte-identical across turns to maximize KV cache hits.
 */
export function runtimeEnvironmentPrompt(options: RuntimePromptOptions): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isGit =
    options.isGitRepository
    ?? (() => {
      try {
        return existsSync(join(options.workspace, ".git"));
      } catch {
        return false;
      }
    })();
  const modelId = cleanField(options.modelId ?? "");
  const mode = cleanField(options.mode ?? "agent") || "agent";
  const workflow = cleanField(options.workflow ?? "request-review") || "request-review";

  return [
    "# Environment",
    "You have been invoked in the following environment:",
    ` - Primary working directory: ${cleanField(options.workspace) || "(unknown)"}`,
    ` - Is a git repository: ${isGit ? "Yes" : "No"}`,
    ` - Platform: ${platform}`,
    ` - Shell: ${shellLabel(platform)}`,
    ` - OS Version: ${osLabel(platform, arch, options.release ?? osRelease(), options.osName)}`,
    ...(modelId ? [` - You are powered by the model ${modelId}.`] : []),
    ` - Mode: ${mode}; workflow: ${workflow}`,
    ` - Local date: ${formatLocalDate(options.now ?? new Date(), timeZone)}`,
  ].join("\n");
}

/** Static Rin identity, working rules, and cache-stable runtime environment block. */
export function runtimeSystemPrompt(options: RuntimePromptOptions): string {
  return `${RIN_IDENTITY}\n\n${RIN_WORKING_RULES}\n\n${runtimeEnvironmentPrompt(options)}`;
}
