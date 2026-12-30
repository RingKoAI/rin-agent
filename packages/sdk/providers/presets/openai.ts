import type { ProviderPresetDef } from "./types.ts";

export const OPENAI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "openai",
    label: "OpenAI",
    transport: "openai-completions",
    baseURL: "https://api.openai.com/v1",
    defaultEnvKey: "OPENAI_API_KEY",
  }),
  Object.freeze({
    id: "openai-responses",
    label: "OpenAI Responses",
    transport: "openai-responses",
    baseURL: "https://api.openai.com/v1",
    defaultEnvKey: "OPENAI_API_KEY",
  }),
  Object.freeze({
    id: "openai-codex",
    label: "OpenAI Codex (OAuth)",
    transport: "openai-responses",
    baseURL: "https://chatgpt.com/backend-api/codex",
  }),
];
