import { useState } from 'react'
import { Check, ShieldCheck } from 'lucide-react'
import { toast } from 'sonner'
import { setRuntimeMode, type RuntimeMode } from '@/api'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useI18n, type MessageKey } from '@/i18n'
import { useApp } from '@/store'

const MODES: { value: RuntimeMode; label: MessageKey; description: MessageKey }[] = [
  { value: 'read-only', label: 'access.readOnly', description: 'access.readOnly.desc' },
  { value: 'agent', label: 'access.agent', description: 'access.agent.desc' },
  { value: 'orchestrator', label: 'access.orchestrator', description: 'access.orchestrator.desc' },
  { value: 'autopilot', label: 'access.autopilot', description: 'access.autopilot.desc' },
]

function resolveCurrentMode(info: ReturnType<typeof useApp>['info']): RuntimeMode {
  if (info?.runtimeMode) return info.runtimeMode
  if (info?.permissionPreset === 'read-only') return 'read-only'
  if (info?.permissionPreset === 'full-access') return 'orchestrator'
  return 'agent'
}

export function AccessPicker() {
  const { t } = useI18n()
  const app = useApp()
  const current = resolveCurrentMode(app.info)
  const currentLabel = MODES.find((mode) => mode.value === current)?.label ?? 'access.agent'
  const [confirmingAutopilot, setConfirmingAutopilot] = useState(false)
  const [saving, setSaving] = useState(false)

  function apply(mode: RuntimeMode): void {
    if (saving || mode === current) return
    setSaving(true)
    setRuntimeMode(mode)
      .then(() => {
        app.refreshInfo()
        toast.success(t('access.changed'))
      })
      .catch((cause: unknown) => toast.error(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => setSaving(false))
  }

  function choose(mode: RuntimeMode): void {
    if (mode === 'autopilot' && current !== 'autopilot') {
      setConfirmingAutopilot(true)
      return
    }
    apply(mode)
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" disabled={saving || app.busy || !app.info} className="gap-1.5 text-muted-foreground" title={t('access.title')}>
            <ShieldCheck className="size-3.5 shrink-0" />
            <span className="truncate">{t(currentLabel)}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="w-80">
          {MODES.map((mode) => (
            <DropdownMenuItem key={mode.value} className="items-start gap-2" onClick={() => choose(mode.value)}>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm">{t(mode.label)}</span>
                <span className="text-xs text-muted-foreground">{t(mode.description)}</span>
              </span>
              {mode.value === current ? <Check className="mt-0.5 ml-auto size-3.5 shrink-0" /> : null}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog open={confirmingAutopilot} onOpenChange={setConfirmingAutopilot}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('access.autopilot.confirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('access.autopilot.confirmDesc')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('access.full.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmingAutopilot(false)
                apply('autopilot')
              }}
            >
              {t('access.autopilot.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
