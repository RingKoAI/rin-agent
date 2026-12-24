/**
 * Interactive API-key provider configuration form rendered inside a Panel.
 * API key input is always masked and never echoed into transcript or error output.
 */
import type { ProviderConfig } from "@ringko-ai/configs";
import { Text, useInput, usePaste, useStdout } from "ink";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { THEME_HEX } from "../theme/theme.ts";
import { hintLine } from "../utils/chrome.ts";
import {
  cleanTerminalText,
  edit,
  editorLines,
  fitTerminalLine,
  graphemes,
  type EditorAction,
  type EditorState,
} from "../utils/editor.ts";
import {
  buildProviderConfigFromConnect,
  type ConnectProviderPreset,
} from "../utils/provider-presets.ts";
import { terminalColumns } from "../utils/terminal-layout.ts";
import { Panel } from "./Panel.tsx";

const FIELDS = ["name", "baseURL", "apiKey", "models"] as const;
type FieldKey = (typeof FIELDS)[number];

const LABELS: Readonly<Record<FieldKey, string>> = {
  name: "Provider name",
  baseURL: "Base URL",
  apiKey: "API key (hidden)",
  models: "Model IDs (comma separated)",
};

const FIELD_LIMITS: Readonly<Record<FieldKey, number>> = {
  name: 128,
  baseURL: 1024,
  apiKey: 4096,
  models: 16_384,
};

type FormState = Record<FieldKey, EditorState>;

export interface ProviderConnectSavePayload {
  readonly provider: ProviderConfig;
  readonly apiKey?: string;
}

export interface ProviderConnectDialogProps {
  readonly preset: ConnectProviderPreset;
  readonly initial?: ProviderConfig;
  readonly onSave: (payload: ProviderConnectSavePayload, signal: AbortSignal) => Promise<void> | void;
  readonly onClose: () => void;
  readonly colorEnabled?: boolean;
}

function makeField(text: string): EditorState {
  return { text, cursor: graphemes(text).length };
}

export function ProviderConnectDialog({
  preset,
  initial,
  onSave,
  onClose,
  colorEnabled = true,
}: ProviderConnectDialogProps): ReactNode {
  const { stdout } = useStdout();
  const width = Math.max(1, terminalColumns(stdout.columns ?? 80) - 2);
  const compact = (stdout.rows ?? 24) < 22;

  const initialModels =
    initial?.models && initial.models.length > 0
      ? initial.models.map((model) => model.id).join(", ")
      : preset.defaultModels.join(", ");

  const [form, setForm] = useState<FormState>(() => ({
    name: makeField(initial?.name ?? preset.id),
    baseURL: makeField(initial?.baseURL ?? preset.baseURL ?? ""),
    apiKey: makeField(""),
    models: makeField(initialModels),
  }));

  const firstField = preset.type === "openai-compatible" && !form.baseURL.text ? 1 : 2;
  const formRef = useRef(form);
  const posRef = useRef(firstField);
  const pendingRef = useRef<AbortController | null>(null);

  const [selected, setSelected] = useState(firstField);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => () => {
    pendingRef.current?.abort();
  }, []);

  const select = (index: number): void => {
    const next = (index + FIELDS.length) % FIELDS.length;
    posRef.current = next;
    setSelected(next);
  };

  const applyEdit = (action: EditorAction): void => {
    if (pendingRef.current) {
      return;
    }
    const key = FIELDS[posRef.current]!;
    const nextValue = edit(formRef.current[key], action);
    if (nextValue.text.length > FIELD_LIMITS[key]) {
      setMessage(`${LABELS[key]} exceeds its length limit.`);
      return;
    }
    const nextForm: FormState = { ...formRef.current, [key]: nextValue };
    formRef.current = nextForm;
    setForm(nextForm);
    setMessage("");
  };

  const insertText = (text: string): void => {
    const key = FIELDS[posRef.current]!;
    if (text.length > FIELD_LIMITS[key]) {
      setMessage(`${LABELS[key]} exceeds its length limit.`);
      return;
    }
    const sanitized = cleanTerminalText(text).replace(/[\r\n]+/g, " ");
    applyEdit({ type: "insert", text: sanitized });
  };

  const submitSave = (): void => {
    if (pendingRef.current) {
      return;
    }
    const values = formRef.current;
    let provider: ProviderConfig;
    try {
      provider = buildProviderConfigFromConnect({
        preset,
        name: values.name.text,
        baseURL: values.baseURL.text,
        modelsText: values.models.text,
      });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Invalid provider settings.");
      return;
    }

    const trimmedKey = values.apiKey.text.trim();
    const controller = new AbortController();
    pendingRef.current = controller;
    setSaving(true);
    setMessage("Saving provider…");

    void Promise.resolve()
      .then(() =>
        onSave(
          {
            provider,
            ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
          },
          controller.signal,
        ),
      )
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setMessage(
            error instanceof Error ? error.message : "Could not save provider configuration.",
          );
        }
      })
      .finally(() => {
        if (pendingRef.current === controller) {
          pendingRef.current = null;
          setSaving(false);
        }
      });
  };

  usePaste(insertText);

  useInput((input, key) => {
    if (key.eventType === "release") {
      return;
    }
    if (key.escape || (key.ctrl && input.toLowerCase() === "c")) {
      pendingRef.current?.abort();
      onClose();
      return;
    }
    if (pendingRef.current) {
      return;
    }
    if (key.ctrl && input.toLowerCase() === "s") {
      submitSave();
      return;
    }
    if (key.tab) {
      select(posRef.current + (key.shift ? -1 : 1));
      return;
    }
    if (key.upArrow || key.downArrow) {
      select(posRef.current + (key.upArrow ? -1 : 1));
      return;
    }
    if (key.return) {
      if (posRef.current === FIELDS.length - 1 || posRef.current === 2) {
        submitSave();
      } else {
        select(posRef.current + 1);
      }
      return;
    }

    const lower = input.toLowerCase();
    const action: EditorAction["type"] | undefined = key.backspace
      ? "backspace"
      : key.delete
        ? "delete"
        : key.leftArrow
          ? "left"
          : key.rightArrow
            ? "right"
            : key.home
              ? "home"
              : key.end
                ? "end"
                : key.ctrl && lower === "u"
                  ? "killStart"
                  : key.ctrl && lower === "w"
                    ? "killWord"
                    : undefined;

    if (action) {
      applyEdit({ type: action });
    } else if (!key.ctrl && !key.meta && input.length > 0) {
      insertText(input);
    }
  });

  const activeKey = FIELDS[selected]!;
  const accentColor = colorEnabled ? THEME_HEX.accent : undefined;
  const mutedColor = colorEnabled ? THEME_HEX.muted : undefined;
  const errorColor = colorEnabled ? THEME_HEX.error : undefined;

  const fieldHint =
    activeKey === "apiKey"
      ? `Stored in auth.json (never echoed). Leave empty to keep saved/env${preset.apiKeyEnv ? ` (${preset.apiKeyEnv})` : ""}.`
      : activeKey === "baseURL"
        ? "API base URL (e.g. https://api.openai.com/v1)."
        : activeKey === "models"
          ? "Comma-separated model IDs exposed in /model."
          : "Unique ASCII name used in <provider>/<model>.";

  const visibleFields = compact ? [activeKey] : FIELDS;

  return (
    <Panel title={`Connect ${preset.label}`} colorEnabled={colorEnabled}>
      <Text color={mutedColor}>
        {fitTerminalLine(`${preset.type} · field ${selected + 1}/${FIELDS.length}`, width)}
      </Text>
      {visibleFields.map((fieldKey) => {
        const value = form[fieldKey];
        const active = fieldKey === activeKey;
        const displayState: EditorState =
          fieldKey === "apiKey"
            ? { text: "*".repeat(graphemes(value.text).length), cursor: value.cursor }
            : value;
        if (!active) {
          const summary =
            fieldKey === "apiKey"
              ? value.text.length > 0
                ? "********"
                : "(saved / env)"
              : value.text || "(empty)";
          return (
            <Text key={fieldKey} color={mutedColor}>
              {fitTerminalLine(`${LABELS[fieldKey]}: ${summary}`, width)}
            </Text>
          );
        }
        return (
          <Text key={fieldKey}>
            <Text bold color={accentColor}>
              {fitTerminalLine(LABELS[fieldKey], width)}
            </Text>
            {"\n"}
            <Text color={accentColor}>{"> "}</Text>
            {editorLines(displayState, Math.max(1, width - 2), 1).map((line, idx) => (
              <Text key={idx}>
                {line.before}
                <Text inverse>{line.cursor ?? " "}</Text>
                {line.after}
              </Text>
            ))}
          </Text>
        );
      })}
      <Text color={mutedColor}>{fitTerminalLine(fieldHint, width)}</Text>
      {message.length > 0 ? (
        <Text color={saving ? mutedColor : errorColor}>{fitTerminalLine(message, width)}</Text>
      ) : null}
      <Text color={mutedColor}>
        {hintLine(
          saving
            ? ["Esc cancel", "Saving…"]
            : ["Enter save/next", "Tab fields", "Ctrl+S save", "Esc cancel"],
          width,
        )}
      </Text>
    </Panel>
  );
}
