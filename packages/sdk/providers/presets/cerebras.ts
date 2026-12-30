import type { ProviderPresetDef } from "./types.ts";

export const CEREBRAS_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "cerebras",
    label: "Cerebras",
    transport: "openai-completions",
    baseURL: "https://api.cerebras.ai/v1",
    defaultEnvKey: "CEREBRAS_API_KEY",
  }),
];
