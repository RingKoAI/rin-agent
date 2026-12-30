import type { ProviderPresetDef } from "./types.ts";

export const ZAI_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "zai",
    label: "Z.AI / Zhipu (Global)",
    transport: "openai-completions",
    baseURL: "https://api.z.ai/api/paas/v4",
    preserveReasoningInMessages: true,
    defaultEnvKey: "ZAI_API_KEY",
  }),
  Object.freeze({
    id: "zai-coding-cn",
    label: "Z.AI Coding (CN)",
    transport: "openai-completions",
    baseURL: "https://open.bigmodel.cn/api/coding/paas/v4",
    preserveReasoningInMessages: true,
    defaultEnvKey: "ZAI_API_KEY",
  }),
];
