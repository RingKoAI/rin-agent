export type ProviderTransport =
  | "openai-completions"
  | "openai-responses"
  | "anthropic"
  | "gemini"
  | "bedrock";

export interface ProviderPresetDef {
  readonly id: string;
  readonly label: string;
  readonly transport: ProviderTransport;
  readonly baseURL?: string;
  readonly preserveReasoningInMessages?: boolean;
  readonly defaultEnvKey?: string;
  readonly region?: string;
}
