import type { ProviderPresetDef } from "./types.ts";

export const VERCEL_AI_GATEWAY_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "vercel-ai-gateway",
    label: "Vercel AI Gateway",
    transport: "openai-completions",
    baseURL: "https://ai-gateway.vercel.sh/v1",
    preserveReasoningInMessages: true,
    defaultEnvKey: "AI_GATEWAY_API_KEY",
  }),
];
