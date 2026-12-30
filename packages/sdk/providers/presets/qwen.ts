import type { ProviderPresetDef } from "./types.ts";

export const QWEN_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "qwen",
    label: "Qwen / DashScope (Intl)",
    transport: "openai-completions",
    baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "DASHSCOPE_API_KEY",
  }),
  Object.freeze({
    id: "qwen-cn",
    label: "Qwen / DashScope (CN)",
    transport: "openai-completions",
    baseURL: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "DASHSCOPE_API_KEY",
  }),
];
