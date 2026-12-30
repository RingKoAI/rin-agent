import type { ProviderPresetDef } from "./types.ts";

export const XIAOMI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "xiaomi",
    label: "Xiaomi MiMo",
    transport: "openai-completions",
    baseURL: "https://api.xiaomimimo.com/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "XIAOMI_API_KEY",
  }),
];
