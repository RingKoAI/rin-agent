import type { ProviderPresetDef } from "./types.ts";

export const FIREWORKS_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "fireworks",
    label: "Fireworks AI",
    transport: "openai-completions",
    baseURL: "https://api.fireworks.ai/inference/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "FIREWORKS_API_KEY",
  }),
];
