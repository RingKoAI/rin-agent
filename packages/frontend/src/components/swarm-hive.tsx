import { useId } from 'react'
import type { SwarmSnapshot } from '@/api'
import { useI18n } from '@/i18n'
import {
  buildSwarmHive,
  SWARM_HIVE_HEX_RADIUS,
  SWARM_HIVE_LABEL_MAX_CHARS,
  swarmRoleKindKey,
  swarmStatusKey,
  truncateSwarmLabel,
  type SwarmHiveNode,
} from '@/lib/swarm'
import { cn } from '@/lib/utils'

const HEX_POINTS = Array.from({ length: 6 }, (_, index) => {
  const angle = (Math.PI / 180) * (60 * index + 30)
  return `${(Math.cos(angle) * SWARM_HIVE_HEX_RADIUS).toFixed(2)},${(Math.sin(angle) * SWARM_HIVE_HEX_RADIUS).toFixed(2)}`
}).join(' ')

function nodeStrokeClass(node: SwarmHiveNode): string {
  if (node.roleKind === 'coordinator') return 'fill-primary/15 stroke-primary'
  if (node.status === 'killed') return 'fill-muted/20 stroke-muted-foreground/40'
  if (node.roleKind === 'narrator') return 'fill-amber-500/15 stroke-amber-600'
  if (node.roleKind === 'monitor') return 'fill-violet-500/15 stroke-violet-600'
  switch (node.status) {
    case 'working':
      return 'fill-primary/20 stroke-primary'
    case 'failed':
      return 'fill-destructive/20 stroke-destructive'
    case 'stopped':
      return 'fill-muted/30 stroke-border'
    default:
      return 'fill-card stroke-border'
  }
}

function statusDotClass(status: SwarmHiveNode['status']): string {
  switch (status) {
    case 'working':
      return 'fill-primary'
    case 'failed':
      return 'fill-destructive'
    case 'waiting':
    case 'idle':
      return 'fill-muted-foreground/50'
    case 'stopped':
    case 'killed':
      return 'fill-muted-foreground/25'
    default:
      return 'fill-muted-foreground/25'
  }
}

export function SwarmHive({ snapshot }: { snapshot: Pick<SwarmSnapshot, "members" | "messages"> }) {
  const { t } = useI18n()
  const markerId = `swarm-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const layout = buildSwarmHive(snapshot)

  return (
    <div className="space-y-2">
      <svg
        role="img"
        aria-label={t('swarm.hive.aria')}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="mx-auto block h-auto w-full max-w-[26rem] select-none"
      >
        <defs>
          <marker
            id={markerId}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M0,0 L8,4 L0,8 Z" className="fill-muted-foreground/75" />
          </marker>
        </defs>
        {layout.edges.map((edge) => (
          <line
            key={edge.id}
            x1={edge.x1}
            y1={edge.y1}
            x2={edge.x2}
            y2={edge.y2}
            className="stroke-muted-foreground/65"
            strokeWidth={1.2}
            markerEnd={`url(#${markerId})`}
            vectorEffect="non-scaling-stroke"
          >
            <title>{`#${edge.seq} @${edge.from} -> @${edge.to}`}</title>
          </line>
        ))}
        {layout.nodes.map((node) => {
          const roleLabel = t(swarmRoleKindKey(node.roleKind))
          const statusLabel = node.status === undefined ? undefined : t(swarmStatusKey(node.status))
          const title = `${roleLabel} @${node.name}${statusLabel === undefined ? '' : ` · ${statusLabel}`}`
          const label = node.isCoordinator ? t('swarm.hive.coordinator') : truncateSwarmLabel(node.name, SWARM_HIVE_LABEL_MAX_CHARS)
          const muted = node.status === 'killed' || node.status === 'stopped'
          return (
            <g key={node.id} transform={`translate(${node.x} ${node.y})`}>
              <title>{title}</title>
              <polygon points={HEX_POINTS} className={cn('stroke-[1.5]', nodeStrokeClass(node))} />
              {node.status === undefined ? null : (
                <circle
                  cx={SWARM_HIVE_HEX_RADIUS * 0.56}
                  cy={-SWARM_HIVE_HEX_RADIUS * 0.52}
                  r={2.5}
                  className={statusDotClass(node.status)}
                />
              )}
              <text
                textAnchor="middle"
                dominantBaseline="central"
                fontSize={8}
                className={cn('fill-current', muted ? 'text-muted-foreground' : 'text-foreground')}
              >
                {label}
              </text>
            </g>
          )
        })}
      </svg>
      {snapshot.members.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('swarm.hive.noWorkers')}</p>
      ) : null}
      <p className="text-[11px] leading-4 text-muted-foreground">{t('swarm.hive.note')}</p>
    </div>
  )
}
