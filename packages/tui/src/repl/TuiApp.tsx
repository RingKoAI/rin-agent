/**
 * Main React + Ink application for the Rin Agent interactive terminal UI.
 * Full-frame alternate-screen layout: transcript viewport, pinned panels and
 * one active input layer at a time.
 */
import {
  DEFAULT_THINKING_LEVEL,
  PERMISSION_MODES,
  WORKFLOW_PRESETS,
  findModelConfig,
  getOAuthDomain,
  modelThinkingLevels,
  reasoningEffortsForSelector,
  inspectProviderCredential,
  loadAuth,
  loadConfigFile,
  isThinkingLevel,
  parsePermissionMode,
  parseThinkingLevel,
  parseWorkflowPreset,
  removeOAuthAccount,
  removeProvidersForOAuthDomain,
  saveConfigFile,
  setApiKey,
  setOAuthAccount,
  type PermissionMode,
  type ProviderConfig,
  type ThinkingLevel,
  type WorkflowPreset,
} from "@ringko-ai/configs";
import type { AgentHarness } from "@ringko-ai/runtime";
import {
  DEFAULT_CONTEXT_WINDOW,
  loginAnthropicOAuth,
  loginGeminiOAuth,
  loginOpenAiOAuth,
  type AgentEvent,
  type OAuthTokenResponse,
} from "@ringko-ai/sdk";
import type { TodoItem, ToolApprovalRequest } from "@ringko-ai/tool";
import { Box, Text, measureElement, useApp, useBoxMetrics, useInput, useStdout, type DOMElement } from "ink";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ApprovalDialog,
  AuthDialog,
  Banner,
  PromptInput,
  ProviderConnectDialog,
  RenameInput,
  Selector,
  Spinner,
  StatusBar,
  StatusDialog,
  TaskTree,
  TodoPanel,
  Transcript,
  cyclePermissionMode,
  type ApprovalDecision,
  type AuthBox,
  type BannerInfo,
  type ProviderConnectSavePayload,
  type SelectorAction,
  type StatusPageData,
  type StatusSetting,
  type StatusSettingKey,
  type StatusTab,
  type TaskNode,
} from "../components/index.ts";
import { createTheme } from "../theme/theme.ts";
import { openExternalUrl } from "../utils/browser.ts";
import { copyToClipboard } from "../utils/clipboard.ts";
import { HISTORY_LIMIT, type EditorState } from "../utils/editor.ts";
import { SHORTCUT_HELP, type Shortcut } from "../utils/keybindings.ts";
import {
  CONNECT_PROVIDER_PRESETS,
  OAUTH_LOGIN_PRESETS,
  buildStarterOAuthProvider,
  type ConnectProviderPreset,
  type OAuthLoginPreset,
} from "../utils/provider-presets.ts";
import { modelItems, nextModel, type SelectorItem } from "../utils/selection.ts";
import { terminalColumns, terminalLayout } from "../utils/terminal-layout.ts";
import { usageMeter } from "../utils/usage-meter.ts";
import { cookedFooter, modelIdFromSelector } from "../utils/cooked.ts";
import {
  loadTuiPreferences,
  saveTuiPreferences,
  type TuiPreferences,
} from "../utils/preferences.ts";
import { runLocalShell } from "../local-shell.ts";
import {
  appendAssistantDelta,
  appendReasoningDelta,
  applyToolCall,
  applyToolResult,
  finishRun,
  nextId,
  noticeItem,
  userItem,
  type ReplItem,
  type TranscriptRunStatus,
} from "../state.ts";
import {
  findTuiCommand,
  helpText,
  parseTuiInput,
  TUI_COMMANDS,
} from "../tui-commands.ts";
import { forkSessionCopy, loadSessionTranscript } from "./session-actions.ts";

export interface TuiExitResult {
  readonly sessionId?: string;
  readonly turns: number;
  readonly mode: PermissionMode;
  readonly workflow: WorkflowPreset;
}

export interface TuiAppProps {
  readonly harness: AgentHarness;
  readonly sessionId?: string;
  readonly model?: string;
  readonly version?: string;
  readonly configPath?: string;
  readonly signal?: AbortSignal;
  readonly color?: boolean;
  readonly onModeChange?: (mode: PermissionMode) => void;
  readonly onWorkflowChange?: (workflow: WorkflowPreset) => void;
  readonly onExitResult?: (result: TuiExitResult) => void;
}

interface PendingApproval {
  readonly request: ToolApprovalRequest;
  readonly resolve: (allowed: boolean) => void;
}

interface SelectorState {
  readonly title: string;
  readonly items: readonly SelectorItem[];
  readonly onSelect: (value: string) => void;
  readonly onCancel?: () => void;
  readonly actions?: readonly SelectorAction[];
  readonly rankedSearch?: boolean;
  readonly searchHint?: string;
  readonly selectHint?: string;
}

interface SessionUsageTotals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokensPerSecond?: number;
}

const EMPTY_USAGE: SessionUsageTotals = {
  calls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const WHEEL_ROWS = 3;
const MOUSE_CAPTURE_ON = "[?1006h[?1000h";
const MOUSE_CAPTURE_OFF = "[?1000l[?1006l";
const MASKED_SECRET = "***";
const MAX_SESSION_TITLE_CHARS = 200;
const EMPTY_EDITOR: EditorState = { text: "", cursor: 0 };
const API_KEY_CONNECT_CHOICE = "__connect_api_key__";

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function formatAuthLines(harness: AgentHarness): string[] {
  const store = loadAuth(harness.env);
  const lines: string[] = [];
  const oauthDomains = Object.keys(store.oauth).sort();
  const apiKeyIds = Object.keys(store.apikeys).sort();
  if (oauthDomains.length > 0) {
    lines.push("OAuth Accounts:");
    for (const domain of oauthDomains) {
      const entry = store.oauth[domain];
      if (!entry) continue;
      for (const account of entry.accounts) {
        const defaultTag = account.id === entry.defaultAccountId ? " [default]" : "";
        const loginTag = account.credential.login ? ` (${account.credential.login})` : "";
        const expires = new Date(account.credential.expires).toISOString();
        lines.push(`  - ${domain}: ${account.id}${defaultTag}${loginTag} expires=${expires}`);
      }
    }
  }
  if (apiKeyIds.length > 0) {
    lines.push("API Keys:");
    for (const providerId of apiKeyIds) {
      const entry = store.apikeys[providerId];
      if (!entry) continue;
      const keyCount = entry.keys && entry.keys.length > 0 ? entry.keys.length : 1;
      lines.push(`  - ${providerId}: ${MASKED_SECRET} (${keyCount} key(s))`);
    }
  }
  if (lines.length === 0) {
    return ["No credentials configured. Use /login or /connect to add a provider."];
  }
  return lines;
}

function formatAuthEntries(harness: AgentHarness): StatusPageData["entries"] {
  const store = loadAuth(harness.env);
  const entries: Array<{ label: string; value: string }> = [];
  for (const domain of Object.keys(store.oauth).sort()) {
    const entry = store.oauth[domain];
    if (!entry) continue;
    for (const account of entry.accounts) {
      const defaultTag = account.id === entry.defaultAccountId ? " [default]" : "";
      const loginTag = account.credential.login ? ` (${account.credential.login})` : "";
      const expires = new Date(account.credential.expires).toISOString();
      entries.push({
        label: domain,
        value: `${account.id}${defaultTag}${loginTag} expires=${expires}`,
      });
    }
  }
  for (const providerId of Object.keys(store.apikeys).sort()) {
    const entry = store.apikeys[providerId];
    if (!entry) continue;
    const keyCount = entry.keys && entry.keys.length > 0 ? entry.keys.length : 1;
    entries.push({ label: providerId, value: `${MASKED_SECRET} (${keyCount} key(s))` });
  }
  if (entries.length === 0) {
    return [
      {
        label: "Credentials",
        value: "No credentials configured. Use /login or /connect to add a provider.",
      },
    ];
  }
  return entries;
}

function upsertStoredProvider(
  provider: ProviderConfig,
  configPath: string | undefined,
  env: NodeJS.ProcessEnv,
  defaultModel?: string,
): void {
  const current = loadConfigFile(configPath, env);
  const existing = current.providers ?? [];
  const key = provider.name.trim().toLowerCase();
  const idx = existing.findIndex((item) => item.name.toLowerCase() === key);
  const nextProviders =
    idx >= 0 ? existing.map((item, i) => (i === idx ? provider : item)) : [...existing, provider];
  saveConfigFile(
    {
      ...current,
      providers: nextProviders,
      ...(current.model === undefined && defaultModel !== undefined ? { model: defaultModel } : {}),
    },
    configPath,
    env,
  );
}

function persistConfigPatch(
  configPath: string | undefined,
  env: NodeJS.ProcessEnv,
  patch: {
    readonly mode?: PermissionMode;
    readonly workflow?: WorkflowPreset;
    readonly thinking?: ThinkingLevel;
    readonly model?: string;
    readonly compaction?: boolean;
  },
): void {
  const current = loadConfigFile(configPath, env);
  saveConfigFile(
    {
      ...current,
      ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
      ...(patch.workflow !== undefined ? { workflow: patch.workflow } : {}),
      ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.compaction !== undefined
        ? { compaction: { ...current.compaction, enabled: patch.compaction } }
        : {}),
    },
    configPath,
    env,
  );
}

/**
 * Interactive Rin Agent REPL built declaratively on React 19 and Ink 7.
 */
export function TuiApp({
  harness,
  sessionId: initialSessionId,
  model: initialModel,
  version,
  configPath,
  signal,
  color,
  onModeChange,
  onWorkflowChange,
  onExitResult,
}: TuiAppProps): ReactNode {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const theme = useMemo(() => createTheme({ color }), [color]);
  const colorEnabled = theme.colorEnabled;

  const [size, setSize] = useState({
    columns: terminalColumns(stdout.columns ?? DEFAULT_COLUMNS),
    rows: stdout.rows ?? DEFAULT_ROWS,
  });
  useEffect(() => {
    const update = (): void => {
      setSize({
        columns: terminalColumns(stdout.columns ?? DEFAULT_COLUMNS),
        rows: stdout.rows ?? DEFAULT_ROWS,
      });
    };
    stdout.on("resize", update);
    return () => {
      stdout.off("resize", update);
    };
  }, [stdout]);

  const initialPrefs = useMemo<TuiPreferences>(() => loadTuiPreferences(harness.env), [harness]);
  const prefsRef = useRef<TuiPreferences>(initialPrefs);
  const [expandThinking, setExpandThinkingState] = useState(initialPrefs.expandThinking);
  const [expandTools, setExpandToolsState] = useState(initialPrefs.expandTools);
  const [mouseCapture, setMouseCaptureState] = useState(initialPrefs.mouseTracking);

  const resolvedInitialModel = initialModel ?? harness.runtime.model?.selector;
  const [mode, setMode] = useState<PermissionMode>(harness.runtime.mode);
  const [workflow, setWorkflow] = useState<WorkflowPreset>(harness.runtime.workflow);
  const [model, setModel] = useState<string | undefined>(resolvedInitialModel);
  const [defaultModel, setDefaultModel] = useState<string | undefined>(() => {
    try {
      return loadConfigFile(configPath, harness.env).model ?? resolvedInitialModel;
    } catch {
      return resolvedInitialModel;
    }
  });
  const defaultModelRef = useRef<string | undefined>(defaultModel);
  const initialEffort = harness.thinkingLevel;
  const [thinkingLevel, setThinkingLevel] = useState<ThinkingLevel>(
    initialEffort !== undefined && isThinkingLevel(initialEffort)
      ? initialEffort
      : DEFAULT_THINKING_LEVEL,
  );
  const thinkingLevelRef = useRef<ThinkingLevel>(thinkingLevel);
  const [compactionEnabled, setCompactionEnabled] = useState(harness.contextCompaction);
  const compactionRef = useRef(harness.contextCompaction);
  const [sessionId, setSessionIdState] = useState<string | undefined>(initialSessionId);
  const [title, setTitle] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<readonly ReplItem[]>([]);
  const [history, setHistory] = useState<readonly string[]>([]);
  const [todos, setTodos] = useState<readonly TodoItem[]>([]);
  const [tasks, setTasks] = useState<readonly TaskNode[]>([]);
  const [showTasks, setShowTasks] = useState(true);
  const [running, setRunning] = useState(false);
  const [editor, setEditor] = useState<EditorState>(EMPTY_EDITOR);
  const [pendingApproval, setPendingApproval] = useState<PendingApproval | undefined>(undefined);
  const [selector, setSelector] = useState<SelectorState | undefined>(undefined);
  const [authBox, setAuthBox] = useState<AuthBox | undefined>(undefined);
  const [connectState, setConnectState] = useState<
    { readonly preset: ConnectProviderPreset; readonly initial?: ProviderConfig } | undefined
  >(undefined);
  const [statusState, setStatusState] = useState<
    { readonly tab: StatusTab; readonly command: string } | undefined
  >(undefined);
  const [renameTarget, setRenameTarget] = useState<
    { readonly id: string; readonly title: string } | undefined
  >(undefined);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [usageTotals, setUsageTotals] = useState<SessionUsageTotals>(EMPTY_USAGE);
  const [contextUsage, setContextUsage] = useState<{ used: number; limit: number } | null>(null);

  // Refs keep synchronous state coherent across async turns and rapid key bursts.
  const busyRef = useRef(false);
  const modeRef = useRef<PermissionMode>(harness.runtime.mode);
  const workflowRef = useRef<WorkflowPreset>(harness.runtime.workflow);
  const modelRef = useRef<string | undefined>(resolvedInitialModel);
  const sessionIdRef = useRef<string | undefined>(initialSessionId);
  const turnsRef = useRef(0);
  const exitingRef = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const authAbortRef = useRef<AbortController | undefined>(undefined);
  const sessionAllowedToolsRef = useRef<Set<string>>(new Set<string>());
  const pendingResolveRef = useRef<((allowed: boolean) => void) | undefined>(undefined);
  const transcriptBox = useRef<DOMElement | null>(null);
  const transcriptSize = useBoxMetrics(transcriptBox);

  const activeSelector = model ?? harness.runtime.model?.selector;
  const modelReasoningMap = reasoningEffortsForSelector(harness.runtime.providers, activeSelector);
  const availableThinkingLevels = modelThinkingLevels(
    modelReasoningMap !== undefined ? { reasoningEfforts: modelReasoningMap } : undefined,
  );

  const modal =
    pendingApproval !== undefined ||
    authBox !== undefined ||
    connectState !== undefined ||
    selector !== undefined ||
    statusState !== undefined ||
    renameTarget !== undefined;
  const layout = terminalLayout(size.rows, modal);
  const sessionStarted = items.length > 0 || sessionId !== undefined;

  function emitNotice(text: string): void {
    setItems((previous) => [...previous, noticeItem(text)]);
  }

  function updateSessionId(next: string | undefined): void {
    sessionIdRef.current = next;
    setSessionIdState(next);
  }

  function refreshTodos(): void {
    setTodos([...harness.todos.list()]);
  }

  function applyModeChange(nextMode: PermissionMode, message?: string): void {
    harness.setMode(nextMode);
    modeRef.current = nextMode;
    setMode(nextMode);
    onModeChange?.(nextMode);
    if (message !== undefined && message.length > 0) emitNotice(message);
  }

  function applyWorkflowChange(nextWorkflow: WorkflowPreset, message?: string): void {
    harness.setWorkflow(nextWorkflow);
    workflowRef.current = nextWorkflow;
    setWorkflow(nextWorkflow);
    onWorkflowChange?.(nextWorkflow);
    if (message !== undefined && message.length > 0) emitNotice(message);
  }

  function applyModelChange(nextModel: string | undefined, message?: string): void {
    harness.setModel(nextModel);
    modelRef.current = nextModel;
    setModel(nextModel);
    if (message !== undefined && message.length > 0) emitNotice(message);
  }

  function applyThinkingLevel(next: ThinkingLevel, message?: string): void {
    persistConfigPatch(configPath, harness.env, { thinking: next });
    harness.setThinkingLevel(next);
    thinkingLevelRef.current = next;
    setThinkingLevel(next);
    if (message !== undefined && message.length > 0) emitNotice(message);
  }

  function saveDefaultModel(value: string): boolean {
    try {
      persistConfigPatch(configPath, harness.env, { model: value });
    } catch (error) {
      emitNotice(`Could not save default model: ${formatErrorMessage(error)}`);
      return false;
    }
    defaultModelRef.current = value;
    setDefaultModel(value);
    return true;
  }

  function applyCompactionChange(next: boolean, message?: string): void {
    persistConfigPatch(configPath, harness.env, { compaction: next });
    harness.setContextCompaction(next);
    compactionRef.current = next;
    setCompactionEnabled(next);
    if (message !== undefined && message.length > 0) emitNotice(message);
  }

  function persistPreferences(next: TuiPreferences): boolean {
    prefsRef.current = next;
    try {
      saveTuiPreferences(next, harness.env);
      return true;
    } catch (error) {
      emitNotice(`display changed, but saving failed: ${formatErrorMessage(error)}`);
      return false;
    }
  }

  function toggleThinkingDisplay(force?: boolean, announce = true): void {
    const current = prefsRef.current;
    const next = force ?? !current.expandThinking;
    const updated = { ...current, expandThinking: next };
    setExpandThinkingState(next);
    persistPreferences(updated);
    if (announce) emitNotice(`Thinking display: ${next ? "expanded" : "collapsed"}.`);
  }

  function toggleToolsDisplay(force?: boolean, announce = false): void {
    const current = prefsRef.current;
    const next = force ?? !current.expandTools;
    const updated = { ...current, expandTools: next };
    setExpandToolsState(next);
    persistPreferences(updated);
    if (announce) emitNotice(`Tool details: ${next ? "expanded" : "collapsed"}.`);
  }

  function applyMouseCapture(next: boolean, announce = true): void {
    const updated = { ...prefsRef.current, mouseTracking: next };
    prefsRef.current = updated;
    setMouseCaptureState(next);
    persistPreferences(updated);
    try {
      stdout.write(next ? MOUSE_CAPTURE_ON : MOUSE_CAPTURE_OFF);
    } catch {
      // Terminal stream unavailable; preference still applies on next launch.
    }
    if (announce) {
      emitNotice(
        next
          ? "Mouse capture on — wheel scrolls the transcript (hold Shift to select text)."
          : "Mouse capture off — drag to select/copy terminal text; /mouse on re-enables wheel scroll.",
      );
    }
  }

  function loadRestored(id: string, announce: string): void {
    const restored = loadSessionTranscript(harness.sessions, id);
    updateSessionId(id);
    setItems(restored.items);
    setHistory(restored.history);
    setTitle(restored.title);
    setScrollOffset(0);
    setUsageTotals(EMPTY_USAGE);
    setContextUsage(null);
    setTasks([]);
    refreshTodos();
    emitNotice(announce);
  }

  function resumeSession(id: string): void {
    if (sessionIdRef.current === id) {
      emitNotice("this session is already active.");
      return;
    }
    try {
      loadRestored(id, `resumed ${id}`);
    } catch (error) {
      emitNotice(`cannot resume session: ${formatErrorMessage(error)}`);
    }
  }

  function newSession(announcement?: string): void {
    updateSessionId(undefined);
    setItems([]);
    setHistory([]);
    setTitle(undefined);
    setScrollOffset(0);
    setTasks([]);
    setUsageTotals(EMPTY_USAGE);
    setContextUsage(null);
    setEditor(EMPTY_EDITOR);
    refreshTodos();
    if (announcement !== undefined) emitNotice(announcement);
  }

  function finishApp(): void {
    if (exitingRef.current) return;
    exitingRef.current = true;
    abortRef.current?.abort();
    authAbortRef.current?.abort();
    pendingResolveRef.current?.(false);
    onExitResult?.({
      ...(sessionIdRef.current !== undefined ? { sessionId: sessionIdRef.current } : {}),
      turns: turnsRef.current,
      mode: modeRef.current,
      workflow: workflowRef.current,
    });
    exit();
  }

  // Restore an explicitly requested session and load todos once on mount.
  useEffect(() => {
    if (initialSessionId !== undefined) {
      try {
        const restored = loadSessionTranscript(harness.sessions, initialSessionId);
        setItems(restored.items);
        setHistory(restored.history);
        setTitle(restored.title);
      } catch (error) {
        setItems([noticeItem(`cannot resume session: ${formatErrorMessage(error)}`)]);
      }
    }
    setTodos([...harness.todos.list()]);
    if (!prefsRef.current.mouseTracking) {
      try {
        stdout.write(MOUSE_CAPTURE_OFF);
      } catch {
        // Ignore unavailable terminal stream.
      }
    }
    return () => {
      abortRef.current?.abort();
      authAbortRef.current?.abort();
      pendingResolveRef.current?.(false);
    };
    // Mount-only bootstrap for the given harness and requested session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [harness, initialSessionId]);

  useEffect(() => {
    if (signal === undefined) return;
    if (signal.aborted) {
      finishApp();
      return;
    }
    const onAbort = (): void => finishApp();
    signal.addEventListener("abort", onAbort, { once: true });
    return () => {
      signal.removeEventListener("abort", onAbort);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finishApp, signal]);

  function requestApproval(request: ToolApprovalRequest): Promise<boolean> {
    if (sessionAllowedToolsRef.current.has(request.toolName)) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      pendingResolveRef.current = resolve;
      setPendingApproval({ request, resolve });
    });
  }

  function handleApprovalDecision(decision: ApprovalDecision): void {
    const current = pendingApproval;
    if (current === undefined) return;
    pendingResolveRef.current = undefined;
    setPendingApproval(undefined);
    if (decision === "allow_session") {
      sessionAllowedToolsRef.current.add(current.request.toolName);
      emitNotice(`Allowed "${current.request.toolName}" for this session.`);
      current.resolve(true);
      return;
    }
    if (decision === "allow_once") {
      current.resolve(true);
      return;
    }
    emitNotice(`Denied tool "${current.request.toolName}".`);
    current.resolve(false);
  }

  function closeSelector(): void {
    const current = selector;
    setSelector(undefined);
    current?.onCancel?.();
  }

  function levelsForCurrentModel(): readonly ThinkingLevel[] {
    const currentSelector = modelRef.current ?? harness.runtime.model?.selector;
    const map = reasoningEffortsForSelector(harness.runtime.providers, currentSelector);
    return modelThinkingLevels(map !== undefined ? { reasoningEfforts: map } : undefined);
  }

  function openDefaultSettingsMenu(): void {
    const currentSelector = modelRef.current ?? harness.runtime.model?.selector ?? "(unset)";
    const map = reasoningEffortsForSelector(harness.runtime.providers, currentSelector);
    const level = thinkingLevelRef.current;
    const wire = map !== undefined && map[level] !== undefined && map[level] !== "" ? map[level] : level;
    const items: SelectorItem[] = [
      {
        group: "Defaults",
        value: "default-model",
        label: `Default model: ${defaultModelRef.current ?? "(unset)"}`,
        description: "saved in config.json (Ctrl+S in model list saves the highlighted model)",
      },
      {
        group: "Defaults",
        value: "current-model",
        label: `Current model: ${currentSelector}`,
        description: "session only; not written to config",
      },
      {
        group: "Defaults",
        value: "thinking",
        label: `Thinking effort: ${level}`,
        description: `wire value: ${wire}`,
      },
      {
        group: "Defaults",
        value: "compaction",
        label: `Context compaction: ${compactionRef.current ? "On" : "Off"}`,
        description: "prune old messages to fit the model context window",
      },
    ];
    setSelector({
      title: "Default settings",
      items,
      searchHint: "filter settings",
      selectHint: "Enter change",
      onSelect: (value) => {
        if (value === "default-model") {
          openModelSelector("default");
          return;
        }
        if (value === "current-model") {
          openModelSelector("select");
          return;
        }
        if (value === "thinking") {
          const options = levelsForCurrentModel();
          if (options.length === 0) return;
          const index = options.indexOf(thinkingLevelRef.current);
          const next = options[(index + 1) % options.length]!;
          if (next !== thinkingLevelRef.current) {
            try {
              applyThinkingLevel(next, `Thinking effort set to ${next}.`);
            } catch (error) {
              setSelector(undefined);
              emitNotice(formatErrorMessage(error));
              return;
            }
          }
          openDefaultSettingsMenu();
          return;
        }
        if (value === "compaction") {
          try {
            applyCompactionChange(!compactionRef.current);
          } catch (error) {
            setSelector(undefined);
            emitNotice(formatErrorMessage(error));
            return;
          }
          openDefaultSettingsMenu();
        }
      },
    });
  }

  function openModelSelector(purpose: "select" | "default" = "select"): void {
    const allItems = modelItems(harness.runtime.providers, modelRef.current);
    if (allItems.length === 0) {
      setSelector(undefined);
      emitNotice("No models configured. Use /login or /connect to add a provider.");
      return;
    }
    const chooseAsDefault = (value: string): void => {
      if (!saveDefaultModel(value)) {
        setSelector(undefined);
        return;
      }
      applyModelChange(value, `Default model set to ${value}.`);
      openDefaultSettingsMenu();
    };
    setSelector({
      title: purpose === "default" ? "Select default model" : "Select model",
      items: allItems,
      rankedSearch: true,
      searchHint: "filter provider or model",
      actions: [
        {
          label: "Ctrl+S set default",
          match: (input, key) => key.ctrl && input.toLowerCase() === "s",
          trigger: (item) => chooseAsDefault(item.value),
        },
      ],
      onSelect: (value) => {
        if (purpose === "default") {
          chooseAsDefault(value);
          return;
        }
        setSelector(undefined);
        applyModelChange(value, `Model set to ${value}.`);
      },
      onCancel: purpose === "default" ? () => openDefaultSettingsMenu() : undefined,
    });
  }

  function showSessionPicker(): void {
    const sessions = harness.sessions.list();
    if (sessions.length === 0) {
      setSelector(undefined);
      emitNotice("no sessions to resume");
      return;
    }
    const itemsList: SelectorItem[] = sessions.map((session) => ({
      value: session.id,
      label: session.title || session.id,
      description: `${session.model ?? "unset"} · ${new Date(session.updatedAt).toISOString()}`,
      current: session.id === sessionIdRef.current,
    }));
    const actions: SelectorAction[] = [
      {
        label: "Ctrl+R rename",
        match: (input, key) => key.ctrl && input.toLowerCase() === "r",
        trigger: (item) => {
          setSelector(undefined);
          setRenameTarget({ id: item.value, title: item.label === item.value ? "" : item.label });
        },
      },
      {
        label: "Ctrl+F fork",
        match: (input, key) => key.ctrl && input.toLowerCase() === "f",
        trigger: (item) => {
          setSelector(undefined);
          try {
            const child = forkSessionCopy(harness.sessions, item.value);
            emitNotice(`forked ${item.value} into ${child}`);
            loadRestored(child, `resumed ${child}`);
          } catch (error) {
            emitNotice(`fork failed: ${formatErrorMessage(error)}`);
          }
        },
      },
      {
        label: "Ctrl+D delete",
        match: (input, key) => key.ctrl && input.toLowerCase() === "d",
        trigger: (item) => {
          if (item.value === sessionIdRef.current) {
            emitNotice("cannot delete the active session.");
            return;
          }
          try {
            emitNotice(harness.sessions.delete(item.value) ? `deleted ${item.value}` : "unknown session");
          } catch (error) {
            emitNotice(`delete failed: ${formatErrorMessage(error)}`);
          }
          showSessionPicker();
        },
      },
    ];
    setSelector({
      title: "Select a session",
      items: itemsList,
      actions,
      onSelect: (value) => {
        setSelector(undefined);
        resumeSession(value);
      },
    });
  }

  function applyRename(value: string): void {
    const target = renameTarget;
    setRenameTarget(undefined);
    if (target === undefined) return;
    const bounded = value.trim().slice(0, MAX_SESSION_TITLE_CHARS);
    if (bounded.length === 0) return;
    try {
      harness.sessions.updateMeta(target.id, { title: bounded });
      if (sessionIdRef.current === target.id) setTitle(bounded);
      emitNotice(`renamed ${target.id} to "${bounded}"`);
    } catch (error) {
      emitNotice(`rename failed: ${formatErrorMessage(error)}`);
    }
  }

  function openTodosPicker(): void {
    const current = harness.todos.list();
    if (current.length === 0) {
      emitNotice("No plan steps.");
      return;
    }
    setSelector({
      title: "Plan",
      items: current.map((todo, index) => ({
        value: String(index),
        label: todo.title,
        group: todo.status,
      })),
      onSelect: (value) => {
        const todo = current[Number(value)];
        setSelector(undefined);
        if (todo !== undefined) emitNotice(`${todo.status}: ${todo.title}`);
      },
    });
  }

  function openStatus(tab: StatusTab, command: string): void {
    setStatusState({ tab, command });
  }

  function openConnectDialog(preset: ConnectProviderPreset): void {
    const existing = harness.runtime.providers.find(
      (item) => item.name.toLowerCase() === preset.id.toLowerCase(),
    );
    setConnectState({ preset, ...(existing !== undefined ? { initial: existing } : {}) });
  }

  function openConnectSelector(requested?: string): void {
    if (requested !== undefined && requested.length > 0) {
      const match = CONNECT_PROVIDER_PRESETS.find(
        (preset) => preset.id.toLowerCase() === requested.toLowerCase(),
      );
      if (match === undefined) {
        emitNotice(
          `Unknown provider preset "${requested}". Choose one of: ${CONNECT_PROVIDER_PRESETS.map((p) => p.id).join(", ")}.`,
        );
        return;
      }
      openConnectDialog(match);
      return;
    }
    setSelector({
      title: "Connect API-key provider",
      items: CONNECT_PROVIDER_PRESETS.map((preset) => ({
        value: preset.id,
        label: preset.label,
        description: preset.baseURL ?? "Custom OpenAI-compatible endpoint",
      })),
      onSelect: (value) => {
        const match = CONNECT_PROVIDER_PRESETS.find((preset) => preset.id === value);
        if (match !== undefined) openConnectDialog(match);
        else setSelector(undefined);
      },
    });
  }

  async function handleConnectSave(
    payload: ProviderConnectSavePayload,
    _signal?: AbortSignal,
  ): Promise<void> {
    if (payload.apiKey !== undefined && payload.apiKey.length > 0) {
      setApiKey(payload.provider.name, payload.apiKey, harness.env, {
        providerType: payload.provider.type,
      });
    }
    const firstModel = payload.provider.models[0]?.id;
    const defaultSelector = firstModel ? `${payload.provider.name}/${firstModel}` : undefined;
    upsertStoredProvider(payload.provider, configPath, harness.env, defaultSelector);
    harness.upsertProvider(payload.provider);
    if (modelRef.current === undefined && defaultSelector !== undefined) {
      applyModelChange(defaultSelector);
    }
    setConnectState(undefined);
    emitNotice(
      `Connected provider "${payload.provider.name}" (${payload.provider.models.length} model(s)).`,
    );
  }

  function closeAuth(): void {
    authAbortRef.current?.abort();
    authAbortRef.current = undefined;
    setAuthBox(undefined);
  }

  function startOAuthLogin(preset: OAuthLoginPreset): void {
    if (preset.requiresClientId) {
      const clientId = harness.env.GEMINI_OAUTH_CLIENT_ID?.trim();
      if (!clientId) {
        closeAuth();
        emitNotice(
          `Gemini OAuth requires GEMINI_OAUTH_CLIENT_ID or running "rin auth login gemini-oauth --client-id <id>".`,
        );
        return;
      }
    }
    authAbortRef.current?.abort();
    const controller = new AbortController();
    authAbortRef.current = controller;

    const updateAuthBox = (authorizeUrl: string): void => {
      const openResult = openExternalUrl(authorizeUrl);
      const instructions = openResult.opened
        ? "Browser opened automatically. Complete sign-in to continue."
        : "Press o to open browser or c to copy the URL.";
      setAuthBox({
        title: `Sign in · ${preset.label}`,
        url: authorizeUrl,
        instructions,
        status: "Waiting for OAuth callback…",
      });
    };

    setAuthBox({
      title: `Sign in · ${preset.label}`,
      url: "",
      status: "Starting local OAuth callback listener…",
    });

    const flow: Promise<OAuthTokenResponse> =
      preset.id === "openai-oauth"
        ? loginOpenAiOAuth({ openBrowser: updateAuthBox, signal: controller.signal })
        : preset.id === "anthropic-oauth"
          ? loginAnthropicOAuth({ openBrowser: updateAuthBox, signal: controller.signal })
          : loginGeminiOAuth({
              clientId: harness.env.GEMINI_OAUTH_CLIENT_ID!.trim(),
              openBrowser: updateAuthBox,
              signal: controller.signal,
            });

    void flow
      .then((token) => {
        if (controller.signal.aborted) return;
        const accountId = token.accountId ?? token.login ?? "default";
        setOAuthAccount(
          preset.id,
          {
            id: accountId,
            credential: {
              type: "oauth",
              access: token.accessToken,
              refresh: token.refreshToken,
              expires: token.expiresAt,
              ...(token.accountId !== undefined ? { accountId: token.accountId } : {}),
              ...(token.login !== undefined ? { login: token.login } : {}),
            },
            authenticatedAt: Date.now(),
          },
          harness.env,
        );
        const starter = buildStarterOAuthProvider(preset);
        const existing = harness.runtime.providers.find(
          (item) => item.name.toLowerCase() === starter.name.toLowerCase(),
        );
        const targetProvider = existing ?? starter;
        const firstModel = targetProvider.models[0]?.id;
        const defaultSelector = firstModel ? `${targetProvider.name}/${firstModel}` : undefined;
        upsertStoredProvider(targetProvider, configPath, harness.env, defaultSelector);
        harness.upsertProvider(targetProvider);
        if (modelRef.current === undefined && defaultSelector !== undefined) {
          applyModelChange(defaultSelector);
        }
        authAbortRef.current = undefined;
        setAuthBox(undefined);
        emitNotice(`Signed in to ${preset.id} (account: ${accountId}).`);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        authAbortRef.current = undefined;
        setAuthBox(undefined);
        emitNotice(`OAuth login failed: ${formatErrorMessage(error)}`);
      });
  }

  function openLoginFlow(requested?: string): void {
    if (requested !== undefined && requested.length > 0) {
      const lower = requested.toLowerCase();
      if (lower === "apikey" || lower === "api-key" || lower === "connect") {
        openConnectSelector();
        return;
      }
      const preset = OAUTH_LOGIN_PRESETS.find((item) => item.id === lower);
      if (preset === undefined) {
        emitNotice(
          `Unsupported login target "${requested}". Use: ${OAUTH_LOGIN_PRESETS.map((p) => p.id).join(", ")}, or /connect.`,
        );
        return;
      }
      startOAuthLogin(preset);
      return;
    }
    const itemsList: SelectorItem[] = [
      ...OAUTH_LOGIN_PRESETS.map((preset) => ({
        group: "OAuth",
        value: preset.id,
        label: preset.label,
        description: preset.requiresClientId
          ? "Requires GEMINI_OAUTH_CLIENT_ID"
          : "Opens browser for OAuth 2.0 PKCE login",
      })),
      {
        group: "API Key",
        value: API_KEY_CONNECT_CHOICE,
        label: "Connect API-key provider",
        description: "OpenAI, Anthropic, Gemini, DeepSeek, or custom URL",
      },
    ];
    setSelector({
      title: "Sign in",
      items: itemsList,
      onSelect: (value) => {
        if (value === API_KEY_CONNECT_CHOICE) {
          openConnectSelector();
          return;
        }
        const preset = OAUTH_LOGIN_PRESETS.find((item) => item.id === value);
        if (preset !== undefined) startOAuthLogin(preset);
        else setSelector(undefined);
      },
    });
  }

  function performLogout(domain: string): void {
    const normalized = domain.trim().toLowerCase();
    const existing = getOAuthDomain(normalized, harness.env);
    let removedAccounts = 0;
    for (const account of existing.accounts) {
      if (removeOAuthAccount(normalized, account.id, harness.env)) removedAccounts += 1;
    }
    const removedStored = removeProvidersForOAuthDomain(normalized, {
      ...(configPath !== undefined ? { configPath } : {}),
      env: harness.env,
    });
    const removedLive = harness.removeProvidersByDomain(normalized);
    const removedNames = Array.from(new Set([...removedStored, ...removedLive]));
    if (modelRef.current !== undefined && harness.runtime.model === undefined) {
      modelRef.current = undefined;
      setModel(undefined);
    }
    if (removedAccounts === 0 && removedNames.length === 0) {
      emitNotice(`No stored OAuth accounts or providers found for "${normalized}".`);
      return;
    }
    const providerNote =
      removedNames.length > 0 ? ` Removed provider(s): ${removedNames.join(", ")}.` : "";
    emitNotice(
      `Signed out of ${normalized} (removed ${removedAccounts} account(s)).${providerNote}`,
    );
  }

  function openLogoutFlow(requested?: string): void {
    if (requested !== undefined && requested.length > 0) {
      performLogout(requested);
      return;
    }
    const store = loadAuth(harness.env);
    const domains = Object.keys(store.oauth)
      .filter((domain) => (store.oauth[domain]?.accounts.length ?? 0) > 0)
      .sort();
    if (domains.length === 0) {
      emitNotice("No active OAuth accounts to sign out.");
      return;
    }
    setSelector({
      title: "Sign out",
      items: domains.map((domain) => ({
        value: domain,
        label: domain,
        description: `${store.oauth[domain]?.accounts.length ?? 0} account(s)`,
      })),
      onSelect: (value) => {
        setSelector(undefined);
        performLogout(value);
      },
    });
  }

  function interrupt(): void {
    abortRef.current?.abort();
  }

  async function runPrompt(prompt: string): Promise<void> {
    const runStart = nextId();
    setItems((previous) => [...previous, userItem(prompt, runStart, "running")]);
    busyRef.current = true;
    setRunning(true);
    setScrollOffset(0);
    const controller = new AbortController();
    abortRef.current = controller;
    const startedAt = Date.now();
    let lastInputTokens = 0;
    let lastOutputTokens = 0;
    const contextLimitFor = (): number => {
      const selector = modelRef.current ?? harness.runtime.model?.selector;
      return findModelConfig(harness.runtime.providers, selector)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    };

    const onEvent = (event: AgentEvent): void => {
      switch (event.type) {
        case "text_delta":
          setItems((previous) => appendAssistantDelta(previous, event.text, runStart));
          break;
        case "reasoning_delta":
          setItems((previous) => appendReasoningDelta(previous, event.text, runStart));
          break;
        case "tool_call":
          setItems((previous) => applyToolCall(previous, event.toolCall, runStart));
          break;
        case "tool_result":
          setItems((previous) =>
            applyToolResult(
              previous,
              {
                toolCallId: event.toolCallId,
                name: event.name,
                output: event.result.output,
                ...(event.result.error !== undefined ? { error: event.result.error } : {}),
                ok: event.result.ok,
              },
              runStart,
            ),
          );
          break;
        case "usage": {
          lastInputTokens = event.usage.inputTokens;
          lastOutputTokens = event.usage.outputTokens;
          const cached = event.usage.cachedInputTokens ?? 0;
          setUsageTotals((previous) => ({
            ...previous,
            calls: previous.calls + 1,
            inputTokens: previous.inputTokens + event.usage.inputTokens,
            outputTokens: previous.outputTokens + event.usage.outputTokens,
            cachedInputTokens: previous.cachedInputTokens + cached,
          }));
          if (lastInputTokens + lastOutputTokens > 0) {
            setContextUsage({
              used: lastInputTokens + lastOutputTokens,
              limit: contextLimitFor(),
            });
          }
          break;
        }
        case "compaction":
          setContextUsage(null);
          setItems((previous) => [...previous, noticeItem("Context compacted.")]);
          break;
        case "error":
          setItems((previous) => [
            ...previous,
            {
              id: nextId(),
              kind: "assistant",
              text: `error: ${event.message}`,
              failed: true,
            },
          ]);
          break;
        case "turn_start":
        case "turn_end":
          break;
      }
    };

    try {
      const run =
        modeRef.current === "autopilot"
          ? await harness.runAutopilot(prompt, {
              ...(sessionIdRef.current !== undefined ? { sessionId: sessionIdRef.current } : {}),
              signal: controller.signal,
              requestApproval,
              onEvent,
              onIteration: (info) => {
                setItems((previous) => [
                  ...previous,
                  noticeItem(
                    `[autopilot] iteration ${info.iteration}/${info.maxIterations} (${info.completed ? "complete" : info.stopReason})`,
                  ),
                ]);
              },
            })
          : await harness.runPrompt(prompt, {
              ...(sessionIdRef.current !== undefined ? { sessionId: sessionIdRef.current } : {}),
              signal: controller.signal,
              requestApproval,
              onEvent,
            });
      updateSessionId(run.sessionId);
      const meta = harness.sessions.getMeta(run.sessionId);
      if (meta?.title !== null && meta?.title !== undefined) setTitle(meta.title);
      turnsRef.current += 1;

      const stop = run.result.stopReason;
      const status: TranscriptRunStatus =
        stop === "cancelled" ? "cancelled" : stop === "error" ? "failed" : "completed";
      const finishedAt = new Date();
      const elapsedMs = finishedAt.getTime() - startedAt;
      const activeSelector = modelRef.current ?? harness.runtime.model?.selector;
      setItems((previous) => {
        const next = finishRun(previous, runStart, status, {
          content: run.result.content,
          reasoning: run.result.reasoningContent ?? "",
        });
        if (stop === "cancelled") {
          next.push({
            id: nextId(),
            kind: "assistant",
            text: "interrupted",
            failed: true,
            runStart,
            runStatus: "cancelled",
          });
        } else if (stop === "error") {
          next.push({
            id: nextId(),
            kind: "assistant",
            text: "error: turn stopped due to an error.",
            failed: true,
            runStart,
            runStatus: "failed",
          });
        } else if (stop === "max_turns") {
          next.push(noticeItem("Stopped at the maximum number of turns."));
        } else if (stop === "doom_loop") {
          next.push(noticeItem("Stopped: repeated identical tool failures."));
        }
        if (status === "completed") {
          next.push({
            id: nextId(),
            kind: "meta",
            text: cookedFooter(modelIdFromSelector(activeSelector), modeRef.current, elapsedMs, finishedAt),
            runStart,
            runStatus: "completed",
          });
        }
        return next;
      });

      const elapsedSeconds = Math.max(0.001, elapsedMs / 1000);
      const runOutputTokens = run.result.usage.outputTokens;
      if (runOutputTokens > 0) {
        const speed = runOutputTokens / elapsedSeconds;
        setUsageTotals((previous) => ({ ...previous, outputTokensPerSecond: speed }));
      }
      const runTotal = run.result.usage.inputTokens + run.result.usage.outputTokens;
      if (lastInputTokens === 0 && lastOutputTokens === 0 && runTotal > 0) {
        setContextUsage({ used: runTotal, limit: contextLimitFor() });
      }
      refreshTodos();
    } catch (error) {
      const aborted = controller.signal.aborted;
      setItems((previous) => {
        const next = finishRun(previous, runStart, aborted ? "cancelled" : "failed");
        next.push({
          id: nextId(),
          kind: "assistant",
          text: aborted ? "interrupted" : `error: ${formatErrorMessage(error)}`,
          failed: true,
          runStart,
          runStatus: aborted ? "cancelled" : "failed",
        });
        return next;
      });
    } finally {
      busyRef.current = false;
      setRunning(false);
      abortRef.current = undefined;
    }
  }

  async function runShellCommandInput(rawCommand: string): Promise<void> {
    const command = rawCommand.trim();
    if (command.length === 0) {
      emitNotice("Usage: !command (for example !git status)");
      return;
    }
    const shellItemId = nextId();
    setItems((previous) => [
      ...previous,
      {
        id: shellItemId,
        kind: "tool",
        toolName: "shell",
        arguments: { command },
        text: "",
        running: true,
      },
    ]);
    busyRef.current = true;
    setRunning(true);
    setScrollOffset(0);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await runLocalShell({
        command,
        workspace: harness.runtime.workspace,
        mode: modeRef.current,
        signal: controller.signal,
        env: harness.env,
      });
      setItems((previous) =>
        previous.map((item) =>
          item.id === shellItemId
            ? {
                ...item,
                running: false,
                failed: result.exitCode !== 0 || result.timedOut === true || result.cancelled === true,
                text: JSON.stringify(result),
              }
            : item,
        ),
      );
    } catch (error) {
      const aborted = controller.signal.aborted;
      setItems((previous) =>
        previous.map((item) =>
          item.id === shellItemId
            ? {
                ...item,
                running: false,
                failed: true,
                text: aborted ? "Interrupted" : formatErrorMessage(error),
              }
            : item,
        ),
      );
    } finally {
      busyRef.current = false;
      setRunning(false);
      abortRef.current = undefined;
    }
  }

  async function runSwarmGoal(goal: string): Promise<void> {
    const controller = new AbortController();
    abortRef.current = controller;
    busyRef.current = true;
    setRunning(true);
    setShowTasks(true);
    setTasks([]);
    const startedAt = Date.now();
    const taskMap = new Map<string, TaskNode>();

    try {
      const result = await harness.runSwarm(goal, {
        signal: controller.signal,
        requestApproval,
        onBoardMessage: (msg) => {
          if (msg.from === "coordinator") return;
          const existing = taskMap.get(msg.from);
          taskMap.set(msg.from, {
            id: msg.from,
            label: msg.from,
            status: "completed",
            startedAt: existing?.startedAt ?? startedAt,
            endedAt: Date.now(),
            activity: `depth ${msg.depth}`,
          });
          setTasks(Array.from(taskMap.values()));
        },
      });
      setTasks(
        result.responses.map((entry) => ({
          id: entry.role,
          label: entry.role,
          status: entry.ok ? "completed" : "failed",
          startedAt,
          endedAt: Date.now(),
          activity: entry.model,
        })),
      );
      if (result.responses.length === 0) {
        emitNotice(result.summary);
        return;
      }
      setItems((previous) => [
        ...previous,
        ...result.responses.flatMap((entry): ReplItem[] => [
          noticeItem(`@${entry.role} · ${entry.model} · ${entry.ok ? "ok" : "error"}`),
          {
            id: nextId(),
            kind: "assistant",
            text: entry.content.trim().length > 0 ? entry.content : "(no output)",
            failed: !entry.ok,
          },
        ]),
      ]);
      refreshTodos();
    } catch (error) {
      emitNotice(formatErrorMessage(error));
    } finally {
      busyRef.current = false;
      setRunning(false);
      abortRef.current = undefined;
    }
  }

  async function handleCommand(name: string, arg: string, raw: string): Promise<void> {
    const command = findTuiCommand(name);
    if (command === undefined) {
      emitNotice(`Unknown command: /${name} (try /help)`);
      return;
    }
    switch (command.name) {
      case "help":
        emitNotice(helpText(arg.length > 0 ? arg : undefined));
        return;
      case "shortcuts":
        emitNotice(SHORTCUT_HELP);
        return;
      case "exit":
        finishApp();
        return;
      case "status":
        openStatus("Status", "status");
        return;
      case "config":
        openStatus("Config", "config");
        return;
      case "usage":
        openStatus("Usage", "usage");
        return;
      case "thinking": {
        const lower = arg.toLowerCase();
        if (lower === "on") toggleThinkingDisplay(true);
        else if (lower === "off") toggleThinkingDisplay(false);
        else toggleThinkingDisplay();
        return;
      }
      case "effort": {
        if (arg.length === 0) {
          setSelector({
            title: "Thinking effort",
            items: availableThinkingLevels.map((level) => ({
              value: level,
              label: level,
              description:
                level === "off"
                  ? "disable model reasoning"
                  : `${level} reasoning depth (wire value: ${modelReasoningMap?.[level] || level})`,
              current: level === thinkingLevel,
            })),
            onSelect: (value) => {
              setSelector(undefined);
              try {
                const next = parseThinkingLevel(value);
                if (next !== undefined) applyThinkingLevel(next, `Thinking effort set to ${next}.`);
              } catch (error) {
                emitNotice(formatErrorMessage(error));
              }
            },
          });
          return;
        }
        try {
          const next = parseThinkingLevel(arg);
          if (next === undefined) {
            emitNotice(
              `Invalid thinking level "${arg}". Expected one of: ${availableThinkingLevels.join(", ")}.`,
            );
            return;
          }
          if (!availableThinkingLevels.includes(next)) {
            emitNotice(
              `Model does not offer thinking level "${next}". Available: ${availableThinkingLevels.join(", ")}.`,
            );
            return;
          }
          applyThinkingLevel(next, `Thinking effort set to ${next}.`);
        } catch (error) {
          emitNotice(formatErrorMessage(error));
        }
        return;
      }
      case "mouse": {
        const lower = arg.toLowerCase();
        if (lower === "on") applyMouseCapture(true);
        else if (lower === "off") applyMouseCapture(false);
        else applyMouseCapture(!prefsRef.current.mouseTracking);
        return;
      }
      case "new":
        newSession();
        return;
      case "clear":
        newSession("Session cleared.");
        return;
      case "resume":
      case "session":
        showSessionPicker();
        return;
      case "todos":
        openTodosPicker();
        return;
      case "workspace":
        emitNotice(harness.runtime.workspace);
        return;
      case "tools":
        emitNotice(
          harness.tools
            .list()
            .map((tool) => `${tool.name} [${tool.riskLevel}] — ${tool.description}`)
            .join("\n"),
        );
        return;
      case "model":
        if (arg.length === 0) {
          openModelSelector();
          return;
        }
        break;
      case "mode":
        if (arg.length === 0) {
          emitNotice(`Current mode: ${modeRef.current}`);
          return;
        }
        try {
          const next = parsePermissionMode(arg);
          applyModeChange(next, `Mode set to ${next}.`);
        } catch (error) {
          emitNotice(formatErrorMessage(error));
        }
        return;
      case "workflow":
        if (arg.length === 0) {
          emitNotice(`Current workflow: ${workflowRef.current}`);
          return;
        }
        try {
          const next = parseWorkflowPreset(arg);
          applyWorkflowChange(next, `Workflow set to ${next}.`);
        } catch (error) {
          emitNotice(formatErrorMessage(error));
        }
        return;
      default:
        break;
    }

    const result = await harness.executeSlashCommand(raw, sessionIdRef.current);
    if (!result.ok) {
      emitNotice(result.error ?? "Command failed.");
      return;
    }
    const action = result.action;
    if (action?.type === "set_mode" && action.value !== undefined) {
      applyModeChange(action.value as PermissionMode, result.output);
      return;
    }
    if (action?.type === "set_workflow" && action.value !== undefined) {
      applyWorkflowChange(action.value as WorkflowPreset, result.output);
      return;
    }
    if (action?.type === "set_model") {
      if (action.value !== undefined) applyModelChange(action.value, result.output);
      else openModelSelector();
      return;
    }
    if (action?.type === "show_auth") {
      emitNotice(formatAuthLines(harness).join("\n"));
      return;
    }
    if (action?.type === "login") {
      openLoginFlow(action.value);
      return;
    }
    if (action?.type === "logout") {
      openLogoutFlow(action.value);
      return;
    }
    if (action?.type === "connect") {
      openConnectSelector(action.value);
      return;
    }
    if (action?.type === "show_status") {
      openStatus("Status", "status");
      return;
    }
    if (action?.type === "list_sessions") {
      showSessionPicker();
      return;
    }
    if (action?.type === "show_todos") {
      openTodosPicker();
      return;
    }
    if (action?.type === "clear_session") {
      newSession(result.output || "Session cleared.");
      return;
    }
    if (action?.type === "run_swarm" && action.value !== undefined) {
      await runSwarmGoal(action.value);
      return;
    }
    if (result.output.length > 0) {
      emitNotice(result.output);
    }
  }

  function submit(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || busyRef.current) return;
    setHistory((previous) =>
      [...previous.filter((value) => value !== trimmed), trimmed].slice(-HISTORY_LIMIT),
    );
    const parsed = parseTuiInput(rawLine.trim());
    if (parsed.kind === "shell") {
      void runShellCommandInput(parsed.value);
      return;
    }
    if (parsed.kind === "unknown") {
      emitNotice(`Unknown command: /${parsed.name} (try /help)`);
      return;
    }
    if (parsed.kind === "command") {
      const raw = `/${parsed.name}${parsed.arg.length > 0 ? ` ${parsed.arg}` : ""}`;
      void handleCommand(parsed.name, parsed.arg, raw);
      return;
    }
    setEditor(EMPTY_EDITOR);
    void runPrompt(parsed.value);
  }

  function handleShortcut(action: Shortcut): void {
    if (action === "pageUp" || action === "pageDown") {
      const page = Math.max(1, Math.floor(transcriptSize.height) - 2);
      setScrollOffset((previous) =>
        Math.max(0, previous + (action === "pageUp" ? page : -page)),
      );
      return;
    }
    if (action === "tools") {
      toggleToolsDisplay();
      return;
    }
    if (action === "thinking") {
      toggleThinkingDisplay();
      return;
    }
    if (action === "tasks") {
      setShowTasks((previous) => !previous);
      return;
    }
    if (action === "copy") {
      const last = [...items].reverse().find((item) => item.kind === "assistant");
      if (last !== undefined) {
        copyToClipboard(last.text);
        emitNotice("last answer sent to clipboard.");
      } else {
        emitNotice("no assistant answer to copy.");
      }
      return;
    }
    if (busyRef.current) {
      emitNotice("wait for the current operation, or press Esc to interrupt.");
      return;
    }
    if (action === "mode") {
      const nextMode = cyclePermissionMode(modeRef.current);
      applyModeChange(nextMode, `Mode switched to ${nextMode}.`);
      return;
    }
    if (action === "model") {
      openModelSelector();
      return;
    }
    if (action === "sessions") {
      showSessionPicker();
      return;
    }
    if (action === "nextModel" || action === "previousModel") {
      const next = nextModel(
        modelItems(harness.runtime.providers, modelRef.current),
        modelRef.current,
        action === "nextModel" ? 1 : -1,
      );
      if (next !== undefined) applyModelChange(next, `Model set to ${next}.`);
      else openModelSelector();
    }
  }

  async function changeStatusSetting(key: StatusSettingKey, value: boolean | string): Promise<void> {
    if (busyRef.current) {
      throw new Error("Wait for the current run to finish before changing settings.");
    }
    if (key === "expandThinking") {
      const next = value === true;
      saveTuiPreferences({ ...prefsRef.current, expandThinking: next }, harness.env);
      prefsRef.current = { ...prefsRef.current, expandThinking: next };
      setExpandThinkingState(next);
      return;
    }
    if (key === "expandTools") {
      const next = value === true;
      saveTuiPreferences({ ...prefsRef.current, expandTools: next }, harness.env);
      prefsRef.current = { ...prefsRef.current, expandTools: next };
      setExpandToolsState(next);
      return;
    }
    if (key === "thinking") {
      const next = parseThinkingLevel(String(value));
      if (next === undefined) throw new Error("Invalid thinking level.");
      if (!availableThinkingLevels.includes(next)) {
        throw new Error(`Model does not offer thinking level "${next}".`);
      }
      persistConfigPatch(configPath, harness.env, { thinking: next });
      harness.setThinkingLevel(next);
      thinkingLevelRef.current = next;
      setThinkingLevel(next);
      return;
    }
    if (key === "compaction") {
      const next = value === true;
      persistConfigPatch(configPath, harness.env, { compaction: next });
      harness.setContextCompaction(next);
      compactionRef.current = next;
      setCompactionEnabled(next);
      return;
    }
    if (key === "mouseTracking") {
      applyMouseCapture(value === true, false);
      return;
    }
    if (key === "mode") {
      const next = parsePermissionMode(String(value));
      persistConfigPatch(configPath, harness.env, { mode: next });
      applyModeChange(next);
      return;
    }
    if (key === "workflow") {
      const next = parseWorkflowPreset(String(value));
      persistConfigPatch(configPath, harness.env, { workflow: next });
      applyWorkflowChange(next);
    }
  }

  function loadStatusPage(tab: StatusTab): StatusPageData {
    switch (tab) {
      case "Status":
        return {
          entries: [
            { label: "Version", value: version ?? "Not provided by host" },
            { label: "Session name", value: title ?? "(unnamed)" },
            { label: "Session ID", value: sessionIdRef.current ?? "(not started)" },
            { label: "Workspace", value: harness.runtime.workspace },
            { label: "Mode", value: modeRef.current },
            { label: "Workflow", value: workflowRef.current },
            { label: "Thinking", value: thinkingLevel },
            { label: "Context compaction", value: compactionEnabled ? "On" : "Off" },
            { label: "Model", value: harness.runtime.model?.selector ?? "(unset)" },
            { label: "Session kind", value: "interactive" },
            { label: "Peer address", value: "Embedded runtime" },
          ],
        };
      case "Config": {
        const settings: StatusSetting[] = [
          { key: "expandThinking", label: "Show reasoning", value: prefsRef.current.expandThinking },
          { key: "expandTools", label: "Expand tool details", value: prefsRef.current.expandTools },
          {
            key: "mouseTracking",
            label: "Mouse capture (wheel scroll)",
            value: mouseCapture,
          },
          {
            key: "thinking",
            label: "Thinking effort",
            value: thinkingLevel,
            options: availableThinkingLevels,
          },
          { key: "compaction", label: "Context compaction", value: compactionEnabled },
          {
            key: "mode",
            label: "Permission mode",
            value: modeRef.current,
            options: PERMISSION_MODES,
          },
          {
            key: "workflow",
            label: "Workflow preset",
            value: workflowRef.current,
            options: WORKFLOW_PRESETS,
          },
        ];
        return {
          settings,
          entries: [
            { label: "Workspace", value: harness.runtime.workspace },
            { label: "Model", value: harness.runtime.model?.selector ?? "(unset)" },
            {
              label: "Configuration",
              value: configPath ?? "user settings",
            },
          ],
        };
      }
      case "Usage": {
        if (usageTotals.calls === 0) {
          return {
            entries: [
              {
                label: "Recorded usage",
                value: "Not reported yet by this terminal",
              },
            ],
          };
        }
        const total = usageTotals.inputTokens + usageTotals.outputTokens;
        const entries = [
          { label: "Reported model calls", value: String(usageTotals.calls) },
          { label: "Input tokens", value: usageTotals.inputTokens.toLocaleString("en-US") },
          { label: "Output tokens", value: usageTotals.outputTokens.toLocaleString("en-US") },
          { label: "Total tokens", value: total.toLocaleString("en-US") },
          { label: "Cache read tokens", value: usageTotals.cachedInputTokens.toLocaleString("en-US") },
          ...(usageTotals.outputTokensPerSecond !== undefined
            ? [
                {
                  label: "Last output rate",
                  value: `${usageTotals.outputTokensPerSecond.toFixed(1)} tokens/s`,
                },
              ]
            : []),
          {
            label: "Coverage",
            value: "Reported by this terminal for the current session since launch",
          },
        ];
        return { entries };
      }
      case "Providers": {
        if (harness.runtime.providers.length === 0) {
          return {
            entries: [
              { label: "Providers", value: "No providers configured. Use /login or /connect." },
            ],
          };
        }
        return {
          entries: harness.runtime.providers.map((provider) => {
            const credential = inspectProviderCredential(provider, harness.env);
            const label = credential.configured
              ? `configured (${credential.source})`
              : "missing credential";
            return {
              label: provider.name,
              value: `[${provider.type}] · ${provider.models.length} model(s) · ${label}`,
            };
          }),
        };
      }
      case "Auth":
        return { entries: formatAuthEntries(harness) };
      case "Tools":
        return {
          entries: harness.tools.list().map((tool) => ({
            label: tool.name,
            value: `[${tool.riskLevel}] — ${tool.description}`,
          })),
        };
    }
  }

  useInput(
    () => {},
    {
      onMouseWheel(x, y, direction) {
        if (modal || transcriptBox.current === null || !prefsRef.current.mouseTracking) return;
        const box = measureElement(transcriptBox.current);
        if (x < box.x || x >= box.x + box.width || y < box.y || y >= box.y + box.height) return;
        setScrollOffset((previous) => Math.max(0, previous - direction * WHEEL_ROWS));
      },
    },
  );

  const bannerInfo = useMemo<BannerInfo>(
    () => ({
      ...(version !== undefined ? { version } : {}),
      ...(model !== undefined ? { model } : {}),
      mode,
      workflow,
      workspace: harness.runtime.workspace,
    }),
    [harness.runtime.workspace, mode, model, version, workflow],
  );

  const modelLabel = `[${mode}] ${model ?? harness.runtime.model?.selector ?? "(no model)"} · ${workflow}`;
  const footerStats = usageMeter(contextUsage, usageTotals.outputTokensPerSecond);

  if (
    statusState !== undefined &&
    pendingApproval === undefined &&
    authBox === undefined &&
    selector === undefined &&
    connectState === undefined &&
    renameTarget === undefined
  ) {
    return (
      <Box flexDirection="column" width={size.columns} height={layout.height}>
        <StatusDialog
          load={(tab) => loadStatusPage(tab)}
          onChange={changeStatusSetting}
          initialTab={statusState.tab}
          command={statusState.command}
          onClose={() => setStatusState(undefined)}
          colorEnabled={colorEnabled}
        />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={size.columns} height={layout.height}>
      {!sessionStarted ? (
        <Banner info={bannerInfo} columns={size.columns} colorEnabled={colorEnabled} />
      ) : null}
      <Box
        ref={transcriptBox}
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
        justifyContent={!sessionStarted ? "flex-start" : "flex-end"}
        overflowY="hidden"
      >
        <Transcript
          viewKey={sessionId ?? "new"}
          items={items}
          expandThinking={expandThinking}
          expandTools={expandTools}
          columns={size.columns}
          rows={Math.floor(transcriptSize.height)}
          offset={scrollOffset}
          onOffset={setScrollOffset}
          busy={running}
        />
        {!sessionStarted ? (
          <Box flexDirection="column" paddingX={2} marginTop={1} marginBottom={1}>
            <Text bold color={colorEnabled ? "#D97757" : undefined}>
              What would you like to work on?
            </Text>
            <Text color={colorEnabled ? "#9CA3AF" : undefined}>
              /connect providers · /model models · /resume sessions
            </Text>
            <Text color={colorEnabled ? "#9CA3AF" : undefined}>
              Ctrl+L models · Shift+Tab mode · /shortcuts keyboard help
            </Text>
          </Box>
        ) : null}
      </Box>
      <Box flexDirection="column" flexShrink={0}>
      {running ? <Spinner label="Running" colorEnabled={colorEnabled} /> : null}
      <TodoPanel todos={todos} maxRows={layout.todoRows} colorEnabled={colorEnabled} />
      {layout.jobRows > 0 && showTasks && tasks.length > 0 && !modal ? (
        <TaskTree
          tasks={tasks}
          columns={size.columns}
          maxRows={layout.compact ? 1 : Math.min(4, Math.floor(layout.height / 6) + 1)}
          colorEnabled={colorEnabled}
        />
      ) : null}
      {pendingApproval !== undefined ? (
        <ApprovalDialog
          request={pendingApproval.request}
          onDecision={handleApprovalDecision}
          colorEnabled={colorEnabled}
        />
      ) : authBox !== undefined ? (
        <AuthDialog
          auth={authBox}
          onCopied={(label) => emitNotice(`Copied ${label} to clipboard.`)}
          onClose={closeAuth}
          colorEnabled={colorEnabled}
        />
      ) : connectState !== undefined ? (
        <ProviderConnectDialog
          preset={connectState.preset}
          {...(connectState.initial !== undefined ? { initial: connectState.initial } : {})}
          onSave={handleConnectSave}
          onClose={() => setConnectState(undefined)}
          colorEnabled={colorEnabled}
        />
      ) : renameTarget !== undefined ? (
        <RenameInput
          initial={renameTarget.title}
          onSubmit={applyRename}
          onCancel={() => setRenameTarget(undefined)}
          colorEnabled={colorEnabled}
        />
      ) : selector !== undefined ? (
        <Selector
          key={selector.title}
          title={selector.title}
          items={selector.items}
          onSelect={selector.onSelect}
          onCancel={closeSelector}
          {...(selector.actions !== undefined ? { actions: selector.actions } : {})}
          {...(selector.rankedSearch !== undefined ? { rankedSearch: selector.rankedSearch } : {})}
          {...(selector.searchHint !== undefined ? { searchHint: selector.searchHint } : {})}
          {...(selector.selectHint !== undefined ? { selectHint: selector.selectHint } : {})}
          colorEnabled={colorEnabled}
        />
      ) : (
        <PromptInput
          maxEditorLines={layout.inputRows}
          running={running}
          editor={editor}
          onEdit={setEditor}
          history={history}
          commands={TUI_COMMANDS}
          onSubmit={submit}
          onShortcut={handleShortcut}
          onInterrupt={interrupt}
          {...(title !== undefined ? { title } : {})}
          tokens={usageTotals.inputTokens + usageTotals.outputTokens}
        />
      )}
      <StatusBar
        modelLabel={modelLabel}
        workspace={harness.runtime.workspace}
        {...(title !== undefined ? { title } : {})}
        columns={size.columns}
        compact={layout.compact || modal}
        {...(footerStats !== undefined ? { stats: footerStats } : {})}
      />
      </Box>
    </Box>
  );
}

