export const PROVIDER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const RESERVED_PROVIDER_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "default",
  "all",
  "none",
]);

export type ReasoningEffortMap = Readonly<Record<string, string>>;

export interface ModelConfig {
  readonly id: string;
  readonly name?: string;
  /** Selectable thinking level -> wire value sent as reasoning_effort. */
  readonly reasoningEfforts?: ReasoningEffortMap;
  /** Override the model context window in tokens (defaults to the SDK default). */
  readonly contextWindow?: number;
}

export interface ProviderConfig {
  readonly name: string;
  readonly type: string;
  readonly baseURL?: string;
  readonly region?: string;
  readonly enabled?: boolean;
  readonly models: readonly ModelConfig[];
}

export interface ParsedModelSelector {
  readonly provider: string;
  readonly model: string;
  readonly selector: string;
}

export function isValidProviderName(name: string): boolean {
  const trimmed = name.trim();
  return (
    trimmed.length > 0
    && PROVIDER_NAME_PATTERN.test(trimmed)
    && !RESERVED_PROVIDER_NAMES.has(trimmed.toLowerCase())
  );
}

export function findDuplicateProviderName(names: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const name of names) {
    const key = name.trim().toLowerCase();
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return undefined;
}

/** Parse a strict "<provider>/<model-name>" selector without a separate provider field. */
export function parseModelSelector(selector: string): ParsedModelSelector {
  const trimmed = selector.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new RangeError(`Invalid model selector "${selector}". Expected "<provider>/<model-name>".`);
  }
  const provider = trimmed.slice(0, slash);
  const model = trimmed.slice(slash + 1);
  if (!isValidProviderName(provider)) {
    throw new RangeError(`Invalid provider name "${provider}" in model selector "${selector}".`);
  }
  if (model.length === 0 || model.includes("\0")) {
    throw new RangeError(`Invalid model id "${model}" in model selector "${selector}".`);
  }
  return { provider, model, selector: `${provider}/${model}` };
}

export function validateProviders(providers: readonly ProviderConfig[]): readonly ProviderConfig[] {
  const names: string[] = [];
  for (const provider of providers) {
    if (!isValidProviderName(provider.name)) {
      throw new RangeError(`Invalid provider name "${provider.name}".`);
    }
    names.push(provider.name);
  }
  const duplicate = findDuplicateProviderName(names);
  if (duplicate !== undefined) {
    throw new RangeError(`Duplicate provider name "${duplicate}" (names must be unique case-insensitively).`);
  }
  return providers;
}

/**
 * Strictly resolve "<provider>/<model-name>" against enabled configured providers.
 * Throws instead of silently falling back to another provider or model.
 */
export function resolveConfiguredModel(
  providers: readonly ProviderConfig[],
  selector: string,
): ParsedModelSelector {
  const parsed = parseModelSelector(selector);
  const provider = providers.find(
    (entry) => entry.name.toLowerCase() === parsed.provider.toLowerCase(),
  );
  if (!provider) {
    throw new RangeError(`Unknown provider "${parsed.provider}" for selector "${parsed.selector}".`);
  }
  if (provider.enabled === false) {
    throw new RangeError(`Provider "${provider.name}" is disabled.`);
  }
  if (!provider.models.some((model) => model.id === parsed.model)) {
    throw new RangeError(`Unknown model "${parsed.model}" for provider "${provider.name}".`);
  }
  return { provider: provider.name, model: parsed.model, selector: `${provider.name}/${parsed.model}` };
}
