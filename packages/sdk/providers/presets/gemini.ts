import type { ProviderPresetDef } from "./types.ts";

export const GEMINI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "gemini",
    label: "Google Gemini",
    transport: "gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    defaultEnvKey: "GEMINI_API_KEY",
  }),
];
