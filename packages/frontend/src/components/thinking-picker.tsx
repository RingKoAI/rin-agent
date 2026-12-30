import { Brain, Check } from 'lucide-react'
import { toast } from 'sonner'
import { setThinking } from '@/api'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n, type MessageKey } from '@/i18n'
import { useApp } from '@/store'

const DEFAULT_LEVELS = ['off', 'low', 'high', 'max'] as const
const LEVEL_LABELS: Readonly<Record<string, MessageKey>> = {
  off: 'thinking.off',
  minimal: 'thinking.minimal',
  low: 'thinking.low',
  medium: 'thinking.medium',
  high: 'thinking.high',
  xhigh: 'thinking.xhigh',
  max: 'thinking.max',
}

export function ThinkingPicker() {
  const { t } = useI18n()
  const app = useApp()
  const levels = app.info?.thinkingLevels !== undefined && app.info.thinkingLevels.length > 0
    ? app.info.thinkingLevels
    : [...DEFAULT_LEVELS]
  const current = app.info?.thinking ?? 'high'
  const labelFor = (level: string): string => {
    const key = LEVEL_LABELS[level]
    return key !== undefined ? t(key) : level
  }

  function choose(level: string): void {
    if (level === app.info?.thinking) return
    setThinking(level)
      .then(() => {
        app.refreshInfo()
        toast.success(t('thinking.changed'))
      })
      .catch((cause: unknown) => toast.error(cause instanceof Error ? cause.message : String(cause)))
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" className="gap-1.5 text-muted-foreground" title={t('thinking.title')}>
          <Brain className="size-3.5 shrink-0" />
          <span className="truncate">{labelFor(current)}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">
        {levels.map((level) => (
          <DropdownMenuItem key={level} onClick={() => choose(level)}>
            {labelFor(level)}
            {level === current ? <Check className="ml-auto size-3.5" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
