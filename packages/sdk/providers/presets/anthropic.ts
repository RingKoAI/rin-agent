import type { ProviderPresetDef } from "./types.ts";

export const ANTHROPIC_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "anthropic",
    label: "Anthropic",
    transport: "anthropic",
    baseURL: "https://api.anthropic.com/v1",
    defaultEnvKey: "ANTHROPIC_API_KEY",
  }),
];
