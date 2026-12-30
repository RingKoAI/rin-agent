import type { ProviderPresetDef } from "./types.ts";

export const MISTRAL_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "mistral",
    label: "Mistral AI",
    transport: "openai-completions",
    baseURL: "https://api.mistral.ai/v1",
    defaultEnvKey: "MISTRAL_API_KEY",
  }),
];
