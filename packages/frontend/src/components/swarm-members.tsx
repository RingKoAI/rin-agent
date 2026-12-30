import type { SwarmMember, SwarmMemberStatus } from '@/api'
import { useI18n } from '@/i18n'
import {
  swarmRoleKindKey,
  swarmStatusKey,
  swarmWorkspaceModeKey,
} from '@/lib/swarm'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

function statusVariant(status: SwarmMemberStatus): "outline" | "secondary" | "destructive" {
  if (status === 'failed') return 'destructive'
  if (status === 'working') return 'secondary'
  return 'outline'
}

export function SwarmMembers({ members }: { members: SwarmMember[] }) {
  const { t } = useI18n()
  if (members.length === 0) {
    return <p className="text-xs text-muted-foreground">{t('swarm.members.empty')}</p>
  }
  return (
    <ul className="space-y-2">
      {members.map((member) => (
        <li
          key={member.name}
          className={cn('rounded-lg border p-2.5', member.status === 'killed' && 'opacity-60')}
        >
          <div className="flex items-center gap-2">
            <Badge variant="outline">{t(swarmRoleKindKey(member.roleKind))}</Badge>
            <span className="min-w-0 flex-1 truncate text-xs font-medium">@{member.name}</span>
            <Badge variant={statusVariant(member.status)}>{t(swarmStatusKey(member.status))}</Badge>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            {member.role !== member.roleKind ? (
              <span className="font-mono">{member.role}</span>
            ) : null}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]" title={t('swarm.member.model')}>
              {member.model}
            </code>
            <span title={member.workspace}>
              {t('swarm.member.workspace', { mode: t(swarmWorkspaceModeKey(member.workspaceMode)) })}
            </span>
          </div>
          <p className="mt-1.5 text-[11px] text-muted-foreground">
            {t('swarm.member.turnsPosts', { turns: member.turns, posts: member.posts })}
          </p>
          {member.lastError === undefined ? null : (
            <p className="mt-2 rounded-md bg-destructive/10 p-1.5 text-[11px] leading-4 break-words whitespace-pre-wrap text-destructive">
              {t('swarm.member.lastError')}: {member.lastError}
            </p>
          )}
        </li>
      ))}
    </ul>
  )
}
