import type { ProviderPresetDef } from "./types.ts";

export const TOGETHER_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "together",
    label: "Together AI",
    transport: "openai-completions",
    baseURL: "https://api.together.xyz/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "TOGETHER_API_KEY",
  }),
];
