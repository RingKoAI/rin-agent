export type MentionKind = 'role' | 'workflow' | 'skill'

export interface MentionItem {
  readonly id: string
  readonly label: string
  readonly kind: MentionKind
  readonly description?: string
  readonly insertText: string
}

export interface ActiveMention {
  readonly query: string
  readonly start: number
}

const MAX_MENTION_RESULTS = 8

/**
 * Detect an active `@query` token at the end of a draft string.
 * Requires `@` to be at index 0 or preceded by whitespace, and ignores emails.
 */
export function extractActiveMention(draft: string): ActiveMention | null {
  const match = /(?:^|\s)@([A-Za-z0-9_.:-]*)$/.exec(draft)
  if (!match) return null
  const query = match[1] ?? ''
  const atIndex = draft.lastIndexOf('@')
  if (atIndex < 0) return null
  return { query, start: atIndex }
}

export function filterMentions(items: readonly MentionItem[], query: string): MentionItem[] {
  const normalized = query.trim().toLowerCase()
  if (normalized.length === 0) {
    return items.slice(0, MAX_MENTION_RESULTS)
  }
  const prefixMatches: MentionItem[] = []
  const substringMatches: MentionItem[] = []
  for (const item of items) {
    const idLower = item.id.toLowerCase()
    const labelLower = item.label.toLowerCase()
    if (idLower.startsWith(normalized) || labelLower.startsWith(normalized)) {
      prefixMatches.push(item)
    } else if (idLower.includes(normalized) || labelLower.includes(normalized)) {
      substringMatches.push(item)
    }
  }
  return [...prefixMatches, ...substringMatches].slice(0, MAX_MENTION_RESULTS)
}

export function applyMention(draft: string, start: number, insertText: string): string {
  const prefix = draft.slice(0, start)
  return `${prefix}@${insertText} `
}
