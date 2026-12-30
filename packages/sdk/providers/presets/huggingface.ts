import type { ProviderPresetDef } from "./types.ts";

export const HUGGINGFACE_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "huggingface",
    label: "Hugging Face Router",
    transport: "openai-completions",
    baseURL: "https://router.huggingface.co/v1",
    defaultEnvKey: "HF_TOKEN",
  }),
];
