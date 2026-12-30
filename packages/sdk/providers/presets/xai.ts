import type { ProviderPresetDef } from "./types.ts";

export const XAI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "xai",
    label: "xAI (Grok)",
    transport: "openai-completions",
    baseURL: "https://api.x.ai/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "XAI_API_KEY",
  }),
];
