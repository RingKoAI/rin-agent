/**
 * Launcher that mounts `<TuiApp />` onto Ink and resolves `TuiExitResult` on unmount.
 */

import type { PermissionMode, WorkflowPreset } from "@ringko-ai/configs";
import type { LocaleCode } from "@ringko-ai/i18n";
import type { AgentHarness } from "@ringko-ai/runtime";
import { render, type RenderOptions } from "ink";
import { TuiApp, type TuiExitResult } from "./TuiApp.tsx";

export interface LaunchTuiOptions {
  readonly harness: AgentHarness;
  readonly sessionId?: string;
  readonly model?: string;
  readonly version?: string;
  readonly configPath?: string;
  readonly locale?: LocaleCode;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly signal?: AbortSignal;
  readonly color?: boolean;
  readonly onModeChange?: (mode: PermissionMode) => void;
  readonly onWorkflowChange?: (workflow: WorkflowPreset) => void;
}

/**
 * Mount the interactive Rin Agent Ink TUI and await clean shutdown.
 */
export async function launchTui(options: LaunchTuiOptions): Promise<TuiExitResult> {
  let exitResult: TuiExitResult = {
    ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    turns: 0,
    mode: options.harness.runtime.mode,
    workflow: options.harness.runtime.workflow,
  };

  const renderOptions: RenderOptions = {
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
    ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
    exitOnCtrlC: false,
    alternateScreen: true,
    mouseTracking: true,
    incrementalRendering: true,
    patchConsole: false,
  };

  const instance = render(
    <TuiApp
      harness={options.harness}
      {...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {})}
      {...(options.model !== undefined ? { model: options.model } : {})}
      {...(options.version !== undefined ? { version: options.version } : {})}
      {...(options.configPath !== undefined ? { configPath: options.configPath } : {})}
      {...(options.signal !== undefined ? { signal: options.signal } : {})}
      {...(options.color !== undefined ? { color: options.color } : {})}
      {...(options.onModeChange !== undefined ? { onModeChange: options.onModeChange } : {})}
      {...(options.onWorkflowChange !== undefined ? { onWorkflowChange: options.onWorkflowChange } : {})}
      onExitResult={(result) => {
        exitResult = result;
      }}
    />,
    renderOptions,
  );

  const onAbort = (): void => {
    instance.unmount();
  };

  if (options.signal?.aborted) {
    instance.unmount();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }

  try {
    await instance.waitUntilExit();
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    instance.cleanup();
  }

  return exitResult;
}
