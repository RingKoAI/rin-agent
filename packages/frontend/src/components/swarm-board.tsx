import { ArrowRight } from 'lucide-react'
import { useState } from 'react'
import type { SwarmMessage } from '@/api'
import { useI18n } from '@/i18n'
import { swarmMessageKindKey, swarmTextPreview } from '@/lib/swarm'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'

export function SwarmBoard({ messages, hasMoreMessages }: { messages: SwarmMessage[]; hasMoreMessages: boolean }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set())

  function toggle(seq: number): void {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(seq)) next.delete(seq)
      else next.add(seq)
      return next
    })
  }

  if (messages.length === 0) {
    return <p className="text-xs text-muted-foreground">{t('swarm.board.empty')}</p>
  }

  return (
    <div className="space-y-2">
      {hasMoreMessages ? (
        <p className="text-[11px] text-muted-foreground">{t('swarm.board.more')}</p>
      ) : null}
      <ol className="space-y-2">
        {messages.map((message) => {
          const preview = swarmTextPreview(message.content)
          const full = expanded.has(message.seq)
          const canExpand = message.content !== preview
          const kindKey = swarmMessageKindKey(message.kind)
          const kindLabel = kindKey === undefined ? (message.kind ?? t('swarm.board.kind.message')) : t(kindKey)
          return (
            <li key={message.id} className="rounded-lg border p-2.5">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <span className="font-mono text-[11px] text-muted-foreground">#{message.seq}</span>
                <span className="text-xs font-medium">@{message.from}</span>
                {message.broadcast || message.to.length > 0 ? (
                  <ArrowRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
                ) : null}
                {message.to.map((name) => (
                  <span key={name} className="text-[11px] text-muted-foreground">@{name}</span>
                ))}
                {message.broadcast ? (
                  <span className="text-[11px] text-muted-foreground">@{t('swarm.board.broadcast')}</span>
                ) : null}
                <Badge variant="outline" className="ml-auto">
                  {kindLabel}
                </Badge>
              </div>
              <p className="mt-1.5 text-xs leading-5 break-words whitespace-pre-wrap">
                {full ? message.content : preview}
              </p>
              {canExpand ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="mt-1 h-6 px-0 text-[11px] text-muted-foreground"
                  aria-expanded={full}
                  onClick={() => toggle(message.seq)}
                >
                  {full ? t('swarm.board.collapse') : t('swarm.board.expand')}
                </Button>
              ) : null}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
