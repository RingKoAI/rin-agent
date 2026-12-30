import type { ProviderPresetDef } from "./types.ts";

export const MINIMAX_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "minimax",
    label: "MiniMax (Global)",
    transport: "openai-completions",
    baseURL: "https://api.minimax.io/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "MINIMAX_API_KEY",
  }),
  Object.freeze({
    id: "minimax-cn",
    label: "MiniMax (CN)",
    transport: "openai-completions",
    baseURL: "https://api.minimaxi.com/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "MINIMAX_API_KEY",
  }),
];
