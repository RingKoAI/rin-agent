import type { ProviderPresetDef } from "./types.ts";

export const OPENROUTER_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    transport: "openai-completions",
    baseURL: "https://openrouter.ai/api/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "OPENROUTER_API_KEY",
  }),
];
