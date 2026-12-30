import type {
  SwarmAttentionKind,
  SwarmMemberStatus,
  SwarmRoleKind,
  SwarmSeverity,
  SwarmSnapshot,
  SwarmThreadState,
  SwarmWorkspaceMode,
} from '@/api/swarm'
import type { MessageKey } from '@/i18n'

export const SWARM_HIVE_LATTICE_SIZE = 28
export const SWARM_HIVE_HEX_RADIUS = 23
export const SWARM_HIVE_LABEL_MAX_CHARS = 9

const SWARM_HIVE_PADDING = 14
const SWARM_HIVE_MIN_WIDTH = 220
const SWARM_HIVE_MIN_HEIGHT = 200
const SWARM_HIVE_MAX_EDGES = 48
const SWARM_HIVE_EDGE_PADDING = SWARM_HIVE_HEX_RADIUS * 0.86
const SWARM_BOARD_PREVIEW_CHARS = 320

const RING_DIRECTIONS: readonly (readonly [number, number])[] = [
  [-1, 1],
  [-1, 0],
  [0, -1],
  [1, -1],
  [1, 0],
  [0, 1],
]

const STATUS_KEYS: Record<SwarmMemberStatus, MessageKey> = {
  idle: 'swarm.status.idle',
  working: 'swarm.status.working',
  waiting: 'swarm.status.waiting',
  stopped: 'swarm.status.stopped',
  failed: 'swarm.status.failed',
  killed: 'swarm.status.killed',
}

const ROLE_KIND_KEYS: Record<SwarmRoleKind | 'coordinator', MessageKey> = {
  worker: 'swarm.roleKind.worker',
  narrator: 'swarm.roleKind.narrator',
  monitor: 'swarm.roleKind.monitor',
  coordinator: 'swarm.roleKind.coordinator',
}

const THREAD_STATE_KEYS: Record<SwarmThreadState, MessageKey> = {
  queued: 'swarm.threadState.queued',
  active: 'swarm.threadState.active',
  blocked: 'swarm.threadState.blocked',
  review: 'swarm.threadState.review',
  done: 'swarm.threadState.done',
  failed: 'swarm.threadState.failed',
}

const ATTENTION_KIND_KEYS: Record<SwarmAttentionKind, MessageKey> = {
  decision: 'swarm.attentionKind.decision',
  failure: 'swarm.attentionKind.failure',
  review: 'swarm.attentionKind.review',
  stuck: 'swarm.attentionKind.stuck',
  quota: 'swarm.attentionKind.quota',
  error: 'swarm.attentionKind.error',
  fyi: 'swarm.attentionKind.fyi',
}

const SEVERITY_KEYS: Record<SwarmSeverity, MessageKey> = {
  high: 'swarm.severity.high',
  med: 'swarm.severity.med',
  low: 'swarm.severity.low',
}

const WORKSPACE_MODE_KEYS: Record<SwarmWorkspaceMode, MessageKey> = {
  inherit: 'swarm.workspace.inherit',
  share: 'swarm.workspace.share',
  branch: 'swarm.workspace.branch',
}

const MESSAGE_KIND_KEYS: Record<string, MessageKey> = {
  brief: 'swarm.board.kind.brief',
  report: 'swarm.board.kind.report',
  message: 'swarm.board.kind.message',
}

export function swarmStatusKey(status: SwarmMemberStatus): MessageKey {
  return STATUS_KEYS[status]
}

export function swarmRoleKindKey(roleKind: SwarmRoleKind | 'coordinator'): MessageKey {
  return ROLE_KIND_KEYS[roleKind]
}

export function swarmThreadStateKey(state: SwarmThreadState): MessageKey {
  return THREAD_STATE_KEYS[state]
}

export function swarmAttentionKindKey(kind: SwarmAttentionKind): MessageKey {
  return ATTENTION_KIND_KEYS[kind]
}

export function swarmSeverityKey(severity: SwarmSeverity): MessageKey {
  return SEVERITY_KEYS[severity]
}

export function swarmWorkspaceModeKey(mode: SwarmWorkspaceMode): MessageKey {
  return WORKSPACE_MODE_KEYS[mode]
}

export function swarmMessageKindKey(kind: string | undefined): MessageKey | undefined {
  if (kind === undefined) return undefined
  return MESSAGE_KIND_KEYS[kind]
}

export interface SwarmSummary {
  total: number
  idle: number
  working: number
  waiting: number
  stopped: number
  failed: number
  killed: number
}

export function summarizeSwarm(snapshot: Pick<SwarmSnapshot, "members">): SwarmSummary {
  const summary: SwarmSummary = { total: snapshot.members.length, idle: 0, working: 0, waiting: 0, stopped: 0, failed: 0, killed: 0 }
  for (const member of snapshot.members) summary[member.status] += 1
  return summary
}

export function truncateSwarmLabel(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value
  if (maxChars <= 1) return value.slice(0, Math.max(0, maxChars))
  return `${value.slice(0, maxChars - 1)}…`
}

export function swarmTextPreview(value: string, maxChars = SWARM_BOARD_PREVIEW_CHARS): string {
  const collapsed = value.replace(/\s+/g, " ").trim()
  return truncateSwarmLabel(collapsed, maxChars)
}

export interface SwarmHiveNode {
  id: string
  name: string
  role: string
  roleKind: SwarmRoleKind | 'coordinator'
  status?: SwarmMemberStatus
  x: number
  y: number
  ring: number
  isCoordinator: boolean
}

export interface SwarmHiveEdge {
  id: string
  from: string
  to: string
  seq: number
  x1: number
  y1: number
  x2: number
  y2: number
}

export interface SwarmHiveLayout {
  nodes: SwarmHiveNode[]
  edges: SwarmHiveEdge[]
  width: number
  height: number
}

function workerSlots(count: number): Array<{ q: number; r: number; ring: number }> {
  const slots: Array<{ q: number; r: number; ring: number }> = []
  let radius = 1
  while (slots.length < count && radius <= 6) {
    let q = radius
    let r = 0
    for (const [dq, dr] of RING_DIRECTIONS) {
      for (let step = 0; step < radius; step += 1) {
        slots.push({ q, r, ring: radius })
        q += dq
        r += dr
      }
    }
    radius += 1
  }
  return slots
}

function axialToPixel(q: number, r: number): { x: number; y: number } {
  return {
    x: Math.sqrt(3) * SWARM_HIVE_LATTICE_SIZE * (q + r / 2),
    y: 1.5 * SWARM_HIVE_LATTICE_SIZE * r,
  }
}

export function buildSwarmHive(snapshot: Pick<SwarmSnapshot, "members" | "messages">): SwarmHiveLayout {
  const slotList = workerSlots(snapshot.members.length)
  const rawNodes: SwarmHiveNode[] = [
    {
      id: 'coordinator',
      name: 'coordinator',
      role: 'coordinator',
      roleKind: 'coordinator',
      x: 0,
      y: 0,
      ring: 0,
      isCoordinator: true,
    },
  ]
  snapshot.members.forEach((member, index) => {
    const slot = slotList[index]
    if (slot === undefined) return
    const position = axialToPixel(slot.q, slot.r)
    rawNodes.push({
      id: member.name,
      name: member.name,
      role: member.role,
      roleKind: member.roleKind,
      status: member.status,
      x: position.x,
      y: position.y,
      ring: slot.ring,
      isCoordinator: false,
    })
  })

  const halfWidth = (Math.sqrt(3) / 2) * SWARM_HIVE_HEX_RADIUS
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const node of rawNodes) {
    minX = Math.min(minX, node.x - halfWidth)
    maxX = Math.max(maxX, node.x + halfWidth)
    minY = Math.min(minY, node.y - SWARM_HIVE_HEX_RADIUS)
    maxY = Math.max(maxY, node.y + SWARM_HIVE_HEX_RADIUS)
  }
  const contentWidth = maxX - minX
  const contentHeight = maxY - minY
  const width = Math.ceil(Math.max(SWARM_HIVE_MIN_WIDTH, contentWidth + SWARM_HIVE_PADDING * 2))
  const height = Math.ceil(Math.max(SWARM_HIVE_MIN_HEIGHT, contentHeight + SWARM_HIVE_PADDING * 2))
  const offsetX = (width - contentWidth) / 2 - minX
  const offsetY = (height - contentHeight) / 2 - minY
  const nodes = rawNodes.map((node) => ({ ...node, x: node.x + offsetX, y: node.y + offsetY }))
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const edges: SwarmHiveEdge[] = []
  const seen = new Set<string>()
  for (let index = snapshot.messages.length - 1; index >= 0 && edges.length < SWARM_HIVE_MAX_EDGES; index -= 1) {
    const message = snapshot.messages[index]
    if (message === undefined) continue
    const source = nodeById.get(message.from)
    if (source === undefined) continue
    for (const targetName of message.to) {
      if (targetName === message.from) continue
      const target = nodeById.get(targetName)
      if (target === undefined) continue
      const key = `${message.from}->${targetName}`
      if (seen.has(key)) continue
      const dx = target.x - source.x
      const dy = target.y - source.y
      const distance = Math.hypot(dx, dy)
      if (distance <= SWARM_HIVE_EDGE_PADDING * 2 + 1) continue
      const unitX = dx / distance
      const unitY = dy / distance
      seen.add(key)
      edges.push({
        id: key,
        from: message.from,
        to: targetName,
        seq: message.seq,
        x1: source.x + unitX * SWARM_HIVE_EDGE_PADDING,
        y1: source.y + unitY * SWARM_HIVE_EDGE_PADDING,
        x2: target.x - unitX * SWARM_HIVE_EDGE_PADDING,
        y2: target.y - unitY * SWARM_HIVE_EDGE_PADDING,
      })
      if (edges.length >= SWARM_HIVE_MAX_EDGES) break
    }
  }
  edges.sort((left, right) => left.seq - right.seq || left.id.localeCompare(right.id))
  return { nodes, edges, width, height }
}
