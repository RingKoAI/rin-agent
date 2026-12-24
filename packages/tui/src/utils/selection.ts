/**
 * Selector filtering, ranking, and model list builders.
 */
import type { ProviderConfig } from "@ringko-ai/configs";

export interface SelectorItem {
  readonly label: string;
  readonly value: string;
  readonly current?: boolean;
  readonly group?: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
}

function compactText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function searchableText(item: SelectorItem): string {
  return `${item.group ?? ""} ${item.label} ${item.value} ${item.description ?? ""} ${(item.aliases ?? []).join(" ")}`.toLowerCase();
}

/**
 * Filter selector items by whitespace-delimited query words, optionally ranking exact/prefix matches first.
 */
export function filterItems(
  items: readonly SelectorItem[],
  query: string,
  ranked: boolean = false,
): SelectorItem[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return [...items];
  }
  if (!ranked) {
    return items.filter((item) => {
      const haystack = searchableText(item);
      return words.every((word) => haystack.includes(word));
    });
  }

  const needle = compactText(query);
  const compactWords = words.map(compactText);
  const scored: Array<{ item: SelectorItem; index: number; score: number }> = [];

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    const haystack = searchableText(item);
    const names = [item.label, ...(item.aliases ?? []), item.value].map(compactText);
    let score: number | undefined;

    if (needle.length > 0 && names.includes(needle)) {
      score = 0;
    } else if (needle.length > 0 && names.some((name) => name.startsWith(needle))) {
      score = 1;
    } else if (
      needle.length > 0 &&
      compactWords.every((word) => names.some((name) => name.includes(word)))
    ) {
      score = 2;
    } else if (words.every((word) => haystack.includes(word))) {
      score = 3;
    }

    if (score !== undefined) {
      scored.push({ item, index, score });
    }
  }

  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

/**
 * Flatten configured enabled providers into grouped `<provider>/<model>` selector items.
 */
export function modelItems(
  providers: readonly ProviderConfig[],
  current?: string,
): SelectorItem[] {
  const sorted = [...providers]
    .filter((provider) => provider.enabled !== false)
    .sort((a, b) => a.name.localeCompare(b.name));

  const items: SelectorItem[] = [];
  for (const provider of sorted) {
    for (const model of provider.models) {
      const value = `${provider.name}/${model.id}`;
      items.push({
        group: provider.name,
        label: model.name && model.name.length > 0 ? model.name : model.id,
        description: model.id,
        value,
        current: current !== undefined && value === current,
      });
    }
  }
  return items;
}

/**
 * Step forward or backward across a list of selector items with wrap-around.
 */
export function nextModel(
  items: readonly SelectorItem[],
  current: string | undefined,
  direction: 1 | -1,
): string | undefined {
  if (items.length === 0) {
    return undefined;
  }
  const index = current === undefined ? -1 : items.findIndex((item) => item.value === current);
  if (index < 0) {
    return items[direction === 1 ? 0 : items.length - 1]?.value;
  }
  return items[(index + direction + items.length) % items.length]?.value;
}
