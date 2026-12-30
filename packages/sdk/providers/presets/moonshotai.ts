import type { ProviderPresetDef } from "./types.ts";

export const MOONSHOTAI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "moonshotai",
    label: "Moonshot AI (Global)",
    transport: "openai-completions",
    baseURL: "https://api.moonshot.ai/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "MOONSHOT_API_KEY",
  }),
  Object.freeze({
    id: "moonshotai-cn",
    label: "Moonshot AI (CN)",
    transport: "openai-completions",
    baseURL: "https://api.moonshot.cn/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "MOONSHOT_API_KEY",
  }),
  Object.freeze({
    id: "kimi-coding",
    label: "Kimi Coding",
    transport: "openai-completions",
    baseURL: "https://api.kimi.com/coding/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "KIMI_API_KEY",
  }),
];
