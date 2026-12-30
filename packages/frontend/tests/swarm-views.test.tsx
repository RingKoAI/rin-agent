import { describe, expect, it } from 'bun:test'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SwarmMember, SwarmMessage, SwarmSnapshot } from '../src/api'
import { SwarmBoard } from '../src/components/swarm-board'
import { SwarmHive } from '../src/components/swarm-hive'
import { SwarmMembers } from '../src/components/swarm-members'
import { SwarmOverview } from '../src/components/swarm-overview'
import { I18nProvider } from '../src/i18n'
import {
  buildSwarmHive,
  summarizeSwarm,
  swarmMessageKindKey,
  swarmTextPreview,
  truncateSwarmLabel,
} from '../src/lib/swarm'

function member(name: string, overrides: Partial<SwarmMember> = {}): SwarmMember {
  return {
    name,
    role: 'worker',
    roleKind: 'worker',
    sessionId: `sess_${name}`,
    model: 'local/test-model',
    status: 'waiting',
    wakeMode: 'mentions',
    workspaceMode: 'inherit',
    workspace: '/workspace',
    ownedWorkspace: false,
    turns: 1,
    posts: 0,
    unread: 0,
    lastReadSeq: 0,
    lastPostSeq: 0,
    active: false,
    ...overrides,
  }
}

function message(
  seq: number,
  from: string,
  to: string[],
  content: string,
  extra: Partial<SwarmMessage> = {},
): SwarmMessage {
  return {
    seq,
    id: `msg-${seq}`,
    from,
    to,
    broadcast: false,
    content,
    timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    depth: 0,
    ...extra,
  }
}

function render(node: ReactNode): string {
  return renderToStaticMarkup(<I18nProvider>{node}</I18nProvider>)
}

describe("native swarm web view model", () => {
  it("builds a hexagonal hive and only draws recent direct-mention edges", () => {
    const members = [member('alpha'), member('beta', { status: 'working' }), member('narrator', { role: 'narrator', roleKind: 'narrator' }), member('monitor', { role: 'monitor', roleKind: 'monitor', status: 'failed', lastError: 'boom' }), member('gone', { status: 'killed' })]
    const messages = [
      message(1, 'coordinator', ['alpha'], '@alpha start', { kind: 'brief' }),
      message(2, 'alpha', ['coordinator'], '@coordinator done'),
      message(3, 'coordinator', [], '@all hello', { broadcast: true }),
      message(4, 'alpha', ['beta', 'ghost', 'alpha'], '@beta @ghost @alpha'),
      message(5, 'narrator', [], 'narrator notes'),
    ]
    const layout = buildSwarmHive({ members, messages })
    expect(layout.nodes).toHaveLength(6)
    expect(layout.nodes[0]?.id).toBe('coordinator')
    expect(layout.nodes[0]?.ring).toBe(0)
    expect(layout.edges.map((edge) => edge.id)).toEqual([
      'coordinator->alpha',
      'alpha->coordinator',
      'alpha->beta',
    ])
    expect(new Set(layout.nodes.map((node) => `${node.x},${node.y}`)).size).toBe(layout.nodes.length)
    for (const node of layout.nodes) {
      expect(node.x).toBeGreaterThan(0)
      expect(node.x).toBeLessThan(layout.width)
      expect(node.y).toBeGreaterThan(0)
      expect(node.y).toBeLessThan(layout.height)
    }
    for (const edge of layout.edges) {
      expect(edge.x1).toBeGreaterThan(0)
      expect(edge.x2).toBeLessThan(layout.width)
      expect(edge.y1).toBeGreaterThan(0)
      expect(edge.y2).toBeLessThan(layout.height)
    }
  })

  it("places 32 workers without overlap and summarizes their states", () => {
    const members = Array.from({ length: 32 }, (_, index) => member(`worker-${index}`))
    const layout = buildSwarmHive({ members, messages: [] })
    expect(layout.nodes).toHaveLength(33)
    expect(new Set(layout.nodes.map((node) => `${node.x},${node.y}`)).size).toBe(33)
    expect(Math.max(...layout.nodes.map((node) => node.ring))).toBe(3)
    expect(layout.width).toBeGreaterThan(300)
    expect(layout.height).toBeGreaterThan(250)
    const summary = summarizeSwarm({ members: [member('a', { status: 'working' }), member('b', { status: 'failed' }), member('c'), member('d', { status: 'waiting' }), member('e', { status: 'killed' })] })
    expect(summary).toEqual({ total: 5, idle: 0, working: 1, waiting: 2, stopped: 0, failed: 1, killed: 1 })
  })

  it("formats board previews and maps known message kinds", () => {
    expect(swarmTextPreview('  one\n\n two ', 20)).toBe('one two')
    expect(truncateSwarmLabel('abcdefghij', 5)).toBe('abcd…')
    expect(swarmMessageKindKey('brief')).toBe('swarm.board.kind.brief')
    expect(swarmMessageKindKey('report')).toBe('swarm.board.kind.report')
    expect(swarmMessageKindKey('custom-note')).toBeUndefined()
  })
})

describe("native swarm web components", () => {
  it("renders a labeled SVG hive with member cells and mention arrows", () => {
    const members = [member('alpha'), member('beta', { status: 'working' })]
    const messages = [
      message(1, 'coordinator', ['alpha'], '@alpha start', { kind: 'brief' }),
      message(2, 'alpha', ['coordinator'], '@coordinator done'),
    ]
    const html = render(<SwarmHive snapshot={{ members, messages }} />)
    expect(html).toContain('role="img"')
    expect(html).toContain('aria-label="Native swarm hive showing live member status and recent direct mentions."')
    expect(html.match(/<polygon/g)).toHaveLength(3)
    expect(html.match(/<line/g)).toHaveLength(2)
    expect(html).toContain('Coord')
    expect(html).toContain('alpha')
    expect(html).toContain('Hexes show role and status; arrows show recent direct mentions.')
  })

  it("renders overview, board, and member details with readable labels", () => {
    const overview: NonNullable<SwarmSnapshot["overview"]> = {
      version: 1,
      asOfSeq: 3,
      updatedAt: new Date(1_700_000_000_000).toISOString(),
      headline: 'All threads are healthy',
      goal: { title: 'Ship the swarm', line: 'Verification remains' },
      threads: [{ id: 'thread-1', title: 'Implement the hive', goal: 'Make it observable', now: 'Rendering nodes', state: 'active', members: ['alpha'] }],
      attention: [{ id: 'attn-1', kind: 'review', severity: 'high', title: 'Needs a review', detail: 'Check edge cases', refs: [2, 3] }],
    }
    const overviewHtml = render(<SwarmOverview overview={overview} />)
    expect(overviewHtml).toContain('Work threads')
    expect(overviewHtml).toContain('Implement the hive')
    expect(overviewHtml).toContain('Needs attention')
    expect(overviewHtml).toContain('Needs a review')
    expect(overviewHtml).toContain('#2 #3')

    const longContent = 'A'.repeat(400)
    const messages = [message(1, 'coordinator', ['alpha'], longContent, { kind: 'brief' })]
    const boardHtml = render(<SwarmBoard messages={messages} hasMoreMessages />)
    expect(boardHtml).toContain('Earlier board entries are not shown.')
    expect(boardHtml).toContain('Brief')
    expect(boardHtml).toContain('Show full message')
    expect(boardHtml).toContain('aria-expanded="false"')

    const members = [member('alpha', { role: 'coder' }), member('beta', { role: 'monitor', roleKind: 'monitor', status: 'failed', lastError: 'Quota exhausted' })]
    const membersHtml = render(<SwarmMembers members={members} />)
    expect(membersHtml).toContain('@alpha')
    expect(membersHtml).toContain('coder')
    expect(membersHtml).toContain('1 turns · 0 posts')
    expect(membersHtml).toContain('Quota exhausted')
    expect(membersHtml).toContain('Last error')
  })
})
