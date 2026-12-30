import type { ProviderPresetDef } from "./types.ts";

export const META_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "meta",
    label: "Meta Llama API",
    transport: "openai-completions",
    baseURL: "https://api.llama.com/compat/v1",
    defaultEnvKey: "LLAMA_API_KEY",
  }),
];
