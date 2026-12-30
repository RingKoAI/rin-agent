import type { ProviderPresetDef } from "./types.ts";

export const BEDROCK_PRESETS: readonly ProviderPresetDef[] = [
  Object.freeze({
    id: "bedrock",
    label: "AWS Bedrock (Converse)",
    transport: "bedrock",
    region: "us-east-1",
    defaultEnvKey: "AWS_BEARER_TOKEN_BEDROCK",
  }),
];
