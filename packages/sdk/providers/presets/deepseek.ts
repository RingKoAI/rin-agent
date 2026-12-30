import type { ProviderPresetDef } from "./types.ts";

export const DEEPSEEK_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "deepseek",
    label: "DeepSeek (Chat Completions)",
    transport: "openai-completions",
    baseURL: "https://api.deepseek.com",
    preserveReasoningInMessages: true,
    defaultEnvKey: "DEEPSEEK_API_KEY",
  }),
  Object.freeze({
    id: "deepseek-responses",
    label: "DeepSeek (Responses API)",
    transport: "openai-responses",
    baseURL: "https://api.deepseek.com",
    preserveReasoningInMessages: true,
    defaultEnvKey: "DEEPSEEK_API_KEY",
  }),
];
