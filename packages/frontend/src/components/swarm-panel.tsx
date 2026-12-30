import { LoaderCircle, Network, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { fetchSwarmSnapshot, type SwarmSnapshot } from '@/api'
import { useI18n, type MessageKey } from '@/i18n'
import { isPendingSessionId } from '@/lib/conversations'
import { summarizeSwarm } from '@/lib/swarm'
import { useApp } from '@/store'
import { SwarmBoard } from '@/components/swarm-board'
import { SwarmHive } from '@/components/swarm-hive'
import { SwarmMembers } from '@/components/swarm-members'
import { SwarmOverview } from '@/components/swarm-overview'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

type SwarmTabId = 'hive' | 'overview' | 'board' | 'members'

const SWARM_TAB_ORDER: readonly SwarmTabId[] = ['hive', 'overview', 'board', 'members']
const SWARM_TAB_LABELS: Record<SwarmTabId, MessageKey> = {
  hive: 'swarm.tab.hive',
  overview: 'swarm.tab.overview',
  board: 'swarm.tab.board',
  members: 'swarm.tab.members',
}
const SWARM_POLL_MS = 2000
const SWARM_HIDDEN_POLL_MS = 10000

function isAbortError(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'name' in cause && (cause as { name?: unknown }).name === 'AbortError'
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function SwarmPanel() {
  const { t } = useI18n()
  const app = useApp()
  const sessionId = app.sessionId !== undefined && !isPendingSessionId(app.sessionId) ? app.sessionId : undefined
  const [snapshot, setSnapshot] = useState<SwarmSnapshot | null | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [revision, setRevision] = useState(0)
  const [tab, setTab] = useState<SwarmTabId>('hive')
  const shownSessionId = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (shownSessionId.current !== sessionId) {
      shownSessionId.current = sessionId
      setSnapshot(undefined)
      setError(undefined)
    }
    if (sessionId === undefined) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    const load = async (): Promise<void> => {
      controller = new AbortController()
      try {
        const next = await fetchSwarmSnapshot(sessionId, controller.signal)
        if (disposed) return
        setSnapshot(next)
        setError(undefined)
      } catch (cause) {
        if (disposed || isAbortError(cause)) return
        setError(errorMessage(cause))
      } finally {
        if (!disposed) {
          const delay = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? SWARM_HIDDEN_POLL_MS : SWARM_POLL_MS
          timer = setTimeout(() => { void load() }, delay)
        }
      }
    }
    void load()
    return () => {
      disposed = true
      controller?.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [sessionId, revision])

  const summary = snapshot === null || snapshot === undefined ? undefined : summarizeSwarm(snapshot)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <Network aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium">{snapshot?.title ?? t('swarm.title')}</p>
          {snapshot !== null && snapshot !== undefined ? (
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <span>{t('swarm.head', { head: snapshot.head })}</span>
              {summary === undefined ? null : (
                <span>
                  {t('swarm.membersSummary', { total: summary.total, working: summary.working })}
                </span>
              )}
              {snapshot.completedAt === undefined ? null : (
                <Badge variant="secondary">{t('swarm.completed')}</Badge>
              )}
            </div>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('swarm.refresh')}
          title={t('swarm.refresh')}
          disabled={sessionId === undefined}
          onClick={() => setRevision((value) => value + 1)}
        >
          <RefreshCw />
        </Button>
      </header>

      {error !== undefined ? (
        <div role="alert" className="shrink-0 border-b px-3 py-2 text-[11px] leading-4 text-destructive">
          <p className="font-medium">{t('swarm.loadFailed')}</p>
          <p className="break-words text-muted-foreground">{error}</p>
        </div>
      ) : null}

      {sessionId === undefined ? (
        <p className="p-3 text-xs text-muted-foreground">{t('swarm.noSession')}</p>
      ) : snapshot === undefined ? (
        error === undefined ? (
          <p className="flex items-center gap-2 p-3 text-xs text-muted-foreground">
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            {t('swarm.loading')}
          </p>
        ) : (
          <div className="p-3">
            <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>
              {t('swarm.retry')}
            </Button>
          </div>
        )
      ) : snapshot === null ? (
        <p className="p-3 text-xs text-muted-foreground">{t('swarm.empty')}</p>
      ) : (
        <>
          <div
            role="tablist"
            aria-label={t('swarm.tabs')}
            className="grid shrink-0 grid-cols-4 gap-1 border-b p-2"
          >
            {SWARM_TAB_ORDER.map((tabId) => (
              <Button
                key={tabId}
                type="button"
                role="tab"
                size="xs"
                variant={tab === tabId ? 'secondary' : 'ghost'}
                aria-selected={tab === tabId}
                aria-controls={`swarm-panel-${tabId}`}
                className="min-w-0"
                onClick={() => setTab(tabId)}
              >
                {t(SWARM_TAB_LABELS[tabId])}
              </Button>
            ))}
          </div>
          <div
            role="tabpanel"
            id={`swarm-panel-${tab}`}
            className="min-h-0 flex-1 overflow-y-auto p-3"
          >
            {tab === 'hive' ? <SwarmHive snapshot={snapshot} /> : null}
            {tab === 'overview' ? <SwarmOverview overview={snapshot.overview} /> : null}
            {tab === 'board' ? <SwarmBoard messages={snapshot.messages} hasMoreMessages={snapshot.hasMoreMessages} /> : null}
            {tab === 'members' ? <SwarmMembers members={snapshot.members} /> : null}
          </div>
        </>
      )}
    </div>
  )
}
