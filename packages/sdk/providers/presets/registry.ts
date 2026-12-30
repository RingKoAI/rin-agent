import { ANTHROPIC_PRESETS } from "./anthropic.ts";
import { BEDROCK_PRESETS } from "./bedrock.ts";
import { CEREBRAS_PRESETS } from "./cerebras.ts";
import { DEEPSEEK_PRESETS } from "./deepseek.ts";
import { FIREWORKS_PRESETS } from "./fireworks.ts";
import { GEMINI_PRESETS } from "./gemini.ts";
import { GROQ_PRESETS } from "./groq.ts";
import { HUGGINGFACE_PRESETS } from "./huggingface.ts";
import { META_PRESETS } from "./meta.ts";
import { MINIMAX_PRESETS } from "./minimax.ts";
import { MISTRAL_PRESETS } from "./mistral.ts";
import { MOONSHOTAI_PRESETS } from "./moonshotai.ts";
import { NVIDIA_PRESETS } from "./nvidia.ts";
import { OPENAI_PRESETS } from "./openai.ts";
import { OPENROUTER_PRESETS } from "./openrouter.ts";
import { QWEN_PRESETS } from "./qwen.ts";
import { TOGETHER_PRESETS } from "./together.ts";
import type { ProviderPresetDef } from "./types.ts";
import { VERCEL_AI_GATEWAY_PRESETS } from "./vercel-ai-gateway.ts";
import { XAI_PRESETS } from "./xai.ts";
import { XIAOMI_PRESETS } from "./xiaomi.ts";
import { ZAI_PRESETS } from "./zai.ts";

const ALL_PRESET_LIST: readonly ProviderPresetDef[] = [
  ...OPENAI_PRESETS,
  ...ANTHROPIC_PRESETS,
  ...GEMINI_PRESETS,
  ...BEDROCK_PRESETS,
  ...XAI_PRESETS,
  ...MISTRAL_PRESETS,
  ...META_PRESETS,
  ...DEEPSEEK_PRESETS,
  ...MOONSHOTAI_PRESETS,
  ...MINIMAX_PRESETS,
  ...ZAI_PRESETS,
  ...QWEN_PRESETS,
  ...XIAOMI_PRESETS,
  ...OPENROUTER_PRESETS,
  ...GROQ_PRESETS,
  ...CEREBRAS_PRESETS,
  ...FIREWORKS_PRESETS,
  ...TOGETHER_PRESETS,
  ...NVIDIA_PRESETS,
  ...HUGGINGFACE_PRESETS,
  ...VERCEL_AI_GATEWAY_PRESETS,
];

function buildPresetMap(list: readonly ProviderPresetDef[]): Readonly<Record<string, ProviderPresetDef>> {
  const map: Record<string, ProviderPresetDef> = {};
  for (const preset of list) {
    map[preset.id] = preset;
  }
  return Object.freeze(map);
}

export const PROVIDER_PRESETS: Readonly<Record<string, ProviderPresetDef>> = buildPresetMap(ALL_PRESET_LIST);

export function getProviderPreset(id: string): ProviderPresetDef | undefined {
  const normalized = id.trim().toLowerCase();
  if (normalized.length === 0) return undefined;
  return PROVIDER_PRESETS[normalized];
}
