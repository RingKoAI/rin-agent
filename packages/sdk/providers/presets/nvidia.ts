import type { ProviderPresetDef } from "./types.ts";

export const NVIDIA_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "nvidia",
    label: "NVIDIA NIM",
    transport: "openai-completions",
    baseURL: "https://integrate.api.nvidia.com/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "NVIDIA_API_KEY",
  }),
];
