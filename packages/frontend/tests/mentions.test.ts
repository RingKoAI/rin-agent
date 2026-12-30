import { describe, expect, test } from 'bun:test'
import { applyMention, extractActiveMention, filterMentions, type MentionItem } from '../src/lib/mentions'

const ITEMS: readonly MentionItem[] = [
  { id: 'explorer', label: 'explorer', kind: 'role', description: 'Read-only explorer', insertText: 'explorer' },
  { id: 'frontend', label: 'frontend', kind: 'role', description: 'UI specialist', insertText: 'frontend' },
  { id: 'backend', label: 'backend', kind: 'role', description: 'Runtime specialist', insertText: 'backend' },
  { id: 'skill:web-perf', label: 'web-perf', kind: 'skill', description: 'Perf audit', insertText: 'skill:web-perf' },
]

describe('composer @ mention helpers', () => {
  test('extracts active @ mention at start or after whitespace and ignores emails', () => {
    expect(extractActiveMention('@')).toEqual({ query: '', start: 0 })
    expect(extractActiveMention('@exp')).toEqual({ query: 'exp', start: 0 })
    expect(extractActiveMention('Ask @front')).toEqual({ query: 'front', start: 4 })
    expect(extractActiveMention('user@example.com')).toBeNull()
    expect(extractActiveMention('Ask @explorer next')).toBeNull()
  })

  test('filters mentions prioritizing prefix matches and applies replacement cleanly', () => {
    expect(filterMentions(ITEMS, '').length).toBe(4)
    expect(filterMentions(ITEMS, 'fr').map(i => i.id)).toEqual(['frontend'])
    expect(filterMentions(ITEMS, 'perf').map(i => i.id)).toEqual(['skill:web-perf'])
    expect(applyMention('Ask @fr', 4, 'frontend')).toBe('Ask @frontend ')
  })
})
