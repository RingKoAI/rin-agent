import { Check, FolderOpen, FolderPlus, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  addProject,
  fetchProjects,
  removeProject,
  setCurrentProject,
  type ProjectsResponse,
} from '@/api'
import { DirectoryBrowser } from '@/components/directory-browser'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useI18n } from '@/i18n'
import { useApp } from '@/store'

export interface ProjectsPanelProps {
  /** Runs after a successful add, remove, or switch so hosts can refresh their own project data. */
  onProjectsChanged?(): void
}

function directoryName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? ''
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function ProjectsPanel({ onProjectsChanged }: ProjectsPanelProps) {
  const { t } = useI18n()
  const app = useApp()
  const [data, setData] = useState<ProjectsResponse | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [browserOpen, setBrowserOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    setLoadError(false)
    fetchProjects()
      .then(setData)
      .catch((cause: unknown) => {
        setLoadError(true)
        toast.error(errorMessage(cause))
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  async function run(action: () => Promise<ProjectsResponse>, message: string): Promise<boolean> {
    setBusy(true)
    try {
      setData(await action())
      app.refreshInfo()
      app.refreshSessions()
      onProjectsChanged?.()
      toast.success(message)
      return true
    } catch (cause) {
      toast.error(errorMessage(cause))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function add(): Promise<void> {
    const value = path.trim()
    if (value.length === 0) return
    if (!(await run(() => addProject(value, name.trim() || undefined), t('projects.added')))) return
    setPath('')
    setName('')
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t('projects.name')}
          aria-label={t('projects.name')}
          className="sm:w-44"
        />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder={t('projects.path')}
            aria-label={t('projects.path')}
            className="flex-1 font-mono text-xs"
          />
          <Button type="button" variant="outline" size="sm" onClick={() => setBrowserOpen(true)}>
            <FolderOpen data-icon="inline-start" />
            {t('browser.title')}
          </Button>
        </div>
        <Button onClick={() => void add()} disabled={busy || path.trim().length === 0}>
          <FolderPlus data-icon="inline-start" />
          {t('projects.add')}
        </Button>
      </div>

      <DirectoryBrowser
        open={browserOpen}
        onClose={() => setBrowserOpen(false)}
        onOpen={(selectedPath) => {
          setBrowserOpen(false)
          setPath(selectedPath)
          setName((prev) => (prev.trim().length > 0 ? prev : directoryName(selectedPath)))
        }}
      />

      {loadError && data === null ? (
        <Button
          variant="ghost"
          size="sm"
          className="h-auto justify-start px-2 py-2 text-xs text-destructive"
          onClick={load}
        >
          {t('projects.loadFailed')} · {t('settings.reload')}
        </Button>
      ) : data === null ? (
        <p className="text-sm text-muted-foreground">{t('projects.loading')}</p>
      ) : data.projects.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('projects.empty')}</p>
      ) : (
        <div className="space-y-2">
          {data.projects.map((project) => {
            const current = data.current === project.id
            return (
              <div key={project.id} className="flex items-center justify-between gap-3 rounded-lg border p-3">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium">{project.name}</span>
                    {current ? <Badge className="shrink-0">{t('projects.current')}</Badge> : null}
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground">{project.path}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {current ? (
                    <Check className="size-4 text-primary" aria-hidden="true" />
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      aria-label={`${t('projects.use')} ${project.name}`}
                      onClick={() => void run(() => setCurrentProject(project.id), t('projects.switched'))}
                    >
                      {t('projects.use')}
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    disabled={busy}
                    title={`${t('projects.remove')} ${project.name}`}
                    aria-label={`${t('projects.remove')} ${project.name}`}
                    onClick={() => void run(() => removeProject(project.id), t('projects.removed'))}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
