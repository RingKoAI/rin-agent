import type { ProviderPresetDef } from "./types.ts";

export const GROQ_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "groq",
    label: "Groq",
    transport: "openai-completions",
    baseURL: "https://api.groq.com/openai/v1",
    defaultEnvKey: "GROQ_API_KEY",
  }),
];
