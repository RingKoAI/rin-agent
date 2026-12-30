import type { SwarmOverview as SwarmOverviewData } from '@/api'
import { useI18n } from '@/i18n'
import {
  swarmAttentionKindKey,
  swarmSeverityKey,
  swarmThreadStateKey,
} from '@/lib/swarm'
import { Badge } from '@/components/ui/badge'

function stateVariant(state: string | undefined): "outline" | "secondary" | "destructive" {
  if (state === 'failed' || state === 'blocked') return 'destructive'
  if (state === 'active') return 'secondary'
  return 'outline'
}

function severityVariant(severity: string | undefined): "outline" | "secondary" | "destructive" {
  if (severity === 'high') return 'destructive'
  if (severity === 'med') return 'secondary'
  return 'outline'
}

export function SwarmOverview({ overview }: { overview: SwarmOverviewData | undefined }) {
  const { t } = useI18n()
  if (overview === undefined) return <p className="text-xs text-muted-foreground">{t('swarm.overview.empty')}</p>
  const threads = overview.threads ?? []
  const attention = overview.attention ?? []

  return (
    <div className="space-y-4">
      {overview.headline ? (
        <p className="text-sm leading-5 font-medium">{overview.headline}</p>
      ) : null}
      {overview.goal ? (
        <section className="space-y-1">
          <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t('swarm.overview.goal')}</h3>
          <p className="text-sm font-medium">{overview.goal.title}</p>
          {overview.goal.line ? (
            <p className="text-xs text-muted-foreground">{overview.goal.line}</p>
          ) : null}
        </section>
      ) : null}
      <section className="space-y-2">
        <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t('swarm.overview.threads')}</h3>
        {threads.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('swarm.overview.threadsEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {threads.map((thread) => (
              <li key={thread.id} className="rounded-lg border p-2.5">
                <div className="flex items-start gap-2">
                  <p className="min-w-0 flex-1 text-xs font-medium">{thread.title}</p>
                  {thread.state === undefined ? null : (
                    <Badge variant={stateVariant(thread.state)}>{t(swarmThreadStateKey(thread.state))}</Badge>
                  )}
                </div>
                {thread.goal ? <p className="mt-1 text-xs text-muted-foreground">{thread.goal}</p> : null}
                {thread.now ? <p className="mt-1 text-xs leading-5">{thread.now}</p> : null}
                <p className="mt-1.5 text-[11px] text-muted-foreground">
                  {thread.members.map((name) => `@${name}`).join(' ')}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="space-y-2">
        <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{t('swarm.overview.attention')}</h3>
        {attention.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('swarm.overview.attentionEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {attention.map((item) => (
              <li key={item.id} className="rounded-lg border p-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{t(swarmAttentionKindKey(item.kind))}</Badge>
                  {item.severity === undefined ? null : (
                    <Badge variant={severityVariant(item.severity)}>{t(swarmSeverityKey(item.severity))}</Badge>
                  )}
                  <p className="min-w-0 flex-1 text-xs font-medium">{item.title}</p>
                </div>
                {item.detail ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{item.detail}</p> : null}
                {item.refs !== undefined && item.refs.length > 0 ? (
                  <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                    {item.refs.map((seq) => `#${seq}`).join(' ')}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="text-[11px] text-muted-foreground">
        {t('swarm.overview.asOf', { seq: overview.asOfSeq })}
      </p>
    </div>
  )
}
