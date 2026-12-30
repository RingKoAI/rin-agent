import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  List,
  LoaderCircle,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Plus,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Navigate, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import {
  addProject,
  archiveSession,
  deleteSession,
  fetchProjectSessions,
  fetchProjects,
  forkSession,
  getToken,
  removeProject,
  renameProject,
  renameSession,
  setCurrentProject,
  type ProjectEntry,
  type ProjectsResponse,
  type SessionMeta,
} from '@/api'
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
import { Button } from '@/components/ui/button'
import { DirectoryBrowser } from '@/components/directory-browser'
import { RightSidebar, type RightSidebarTab } from '@/components/right-sidebar'
import { SettingsDialog } from '@/components/settings-dialog'
import { BrandMark } from '@/components/brand-mark'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from '@/components/ui/sidebar'
import { useI18n } from '@/i18n'
import { useApp } from '@/store'
import { cn } from '@/lib/utils'
import { clampSidebarWidth, filterSessions, readSidebarWidth, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_KEY, SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN } from '@/lib/sidebar'

type WorkspaceGroupBy = 'workspace' | 'flat'
type ArchivedFilter = 'default' | 'show' | 'only'

const WORKSPACE_VIEW_KEY = 'rin.workspace.view.v1'
const SESSION_WATERMARK_BASE = 5

interface WorkspaceViewPrefs {
  groupBy: WorkspaceGroupBy
  archivedFilter: ArchivedFilter
}

function readWorkspaceViewPrefs(): WorkspaceViewPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(WORKSPACE_VIEW_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<WorkspaceViewPrefs>
      const groupBy: WorkspaceGroupBy = parsed.groupBy === 'flat' ? 'flat' : 'workspace'
      const archivedFilter: ArchivedFilter =
        parsed.archivedFilter === 'show' || parsed.archivedFilter === 'only' ? parsed.archivedFilter : 'default'
      return { groupBy, archivedFilter }
    }
  } catch {
    // Ignore unavailable storage.
  }
  return { groupBy: 'workspace', archivedFilter: 'default' }
}

function saveWorkspaceViewPrefs(prefs: WorkspaceViewPrefs): void {
  try {
    globalThis.localStorage?.setItem(WORKSPACE_VIEW_KEY, JSON.stringify(prefs))
  } catch {
    // Ignore unavailable storage.
  }
}

function applyArchivedFilter(sessions: readonly SessionMeta[], filter: ArchivedFilter): SessionMeta[] {
  if (filter === 'show') return [...sessions]
  if (filter === 'only') return sessions.filter((session) => session.archived)
  return sessions.filter((session) => !session.archived)
}

function relativeTime(value: number): string {
  const minutes = Math.round((Date.now() - value) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

export function Layout() {
  const { t } = useI18n()
  const app = useApp()
  const navigate = useNavigate()
  const location = useLocation()
  const [viewPrefs, setViewPrefs] = useState<WorkspaceViewPrefs>(readWorkspaceViewPrefs)
  const [searchOpen, setSearchOpen] = useState(false)
  const [renameTarget, setRenameTarget] = useState<SessionMeta | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [renameWorkspaceTarget, setRenameWorkspaceTarget] = useState<ProjectEntry | null>(null)
  const [renameWorkspaceValue, setRenameWorkspaceValue] = useState('')
  const [deleteWorkspaceTarget, setDeleteWorkspaceTarget] = useState<ProjectEntry | null>(null)
  const [projectData, setProjectData] = useState<ProjectsResponse | null>(null)
  const [projectBusy, setProjectBusy] = useState(false)
  const [projectLoadError, setProjectLoadError] = useState(false)
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Record<string, boolean>>({})
  const [watermarks, setWatermarks] = useState<Record<string, number>>({})
  const [projectSessions, setProjectSessions] = useState<Record<string, SessionMeta[]>>({})
  const [rightSidebarOpen, setRightSidebarOpen] = useState(false)
  const [rightSidebarTab, setRightSidebarTab] = useState<RightSidebarTab>('files')
  const [sidebarWidth, setSidebarWidth] = useState(() => readSidebarWidth(globalThis.localStorage))
  const [sessionQuery, setSessionQuery] = useState('')

  const updateViewPrefs = useCallback((patch: Partial<WorkspaceViewPrefs>) => {
    setViewPrefs((prev) => {
      const next = { ...prev, ...patch }
      saveWorkspaceViewPrefs(next)
      return next
    })
  }, [])

  const resizeSidebar = useCallback((value: number) => {
    const next = clampSidebarWidth(value)
    setSidebarWidth(next)
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(next)) } catch { /* Storage may be unavailable; keep the in-memory width. */ }
  }, [])
  const startResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const move = (moveEvent: PointerEvent): void => resizeSidebar(startWidth + (moveEvent.clientX - startX))
    const end = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      document.body.style.removeProperty('cursor')
      document.body.style.removeProperty('user-select')
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }
  const resizeKeys = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 32 : 16
    if (event.key === 'ArrowLeft') resizeSidebar(sidebarWidth - step)
    else if (event.key === 'ArrowRight') resizeSidebar(sidebarWidth + step)
    else if (event.key === 'Home') resizeSidebar(SIDEBAR_WIDTH_MIN)
    else if (event.key === 'End') resizeSidebar(SIDEBAR_WIDTH_MAX)
    else return
    event.preventDefault()
  }

  const needsLogin = app.info?.auth.required === true && getToken() === null
  const loadProjects = useCallback(() => {
    if (app.info === null || needsLogin) return
    fetchProjects()
      .then((data) => {
        setProjectData(data)
        setProjectLoadError(false)
        if (data.current) {
          setExpandedWorkspaces((prev) => (prev[data.current!] === undefined ? { ...prev, [data.current!]: true } : prev))
        }
      })
      .catch((cause: unknown) => {
        setProjectLoadError(true)
        toast.error(cause instanceof Error ? cause.message : String(cause))
      })
  }, [app.info, needsLogin])
  useEffect(loadProjects, [loadProjects])
  useEffect(() => {
    if (app.unauthorized) navigate('/auth/login')
  }, [app.unauthorized, navigate])
  if (needsLogin && location.pathname !== '/auth/login') return <Navigate to="/auth/login" replace />

  const visible = applyArchivedFilter(app.sessions, viewPrefs.archivedFilter)
  const normalizedQuery = sessionQuery.trim()
  const filtered = filterSessions(visible, sessionQuery)
  function openRightSidebar(tab: RightSidebarTab): void {
    setRightSidebarTab(tab)
    setRightSidebarOpen(true)
  }

  function loadSessionsForProject(projectId: string): void {
    if (projectId === projectData?.current) return
    fetchProjectSessions(projectId)
      .then((list) => {
        setProjectSessions((prev) => ({ ...prev, [projectId]: list }))
      })
      .catch(() => {
        // Ignore transient read errors on inactive project listing.
      })
  }

  function toggleWorkspaceExpanded(project: ProjectEntry): void {
    const currentlyExpanded = expandedWorkspaces[project.id] ?? (project.id === projectData?.current)
    const nextExpanded = !currentlyExpanded
    setExpandedWorkspaces((prev) => ({ ...prev, [project.id]: nextExpanded }))
    if (nextExpanded && project.id !== projectData?.current) {
      loadSessionsForProject(project.id)
    }
  }

  async function run(action: () => Promise<unknown>): Promise<void> {
    try {
      await action()
      app.refreshInfo()
      app.refreshSessions()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  function pickProject(): void {
    setBrowserOpen(true)
  }

  async function onBrowserOpen(rawPath: string): Promise<void> {
    setBrowserOpen(false)
    const path = rawPath.trim()
    if (path.length === 0) return
    setProjectBusy(true)
    try {
      const updated = await addProject(path)
      const added = updated.projects.find((entry) => entry.path.toLowerCase() === path.toLowerCase()) ?? updated.projects[0]
      let finalData = updated
      if (added && added.id !== updated.current) {
        try {
          finalData = await setCurrentProject(added.id)
        } catch {
          // Keep added list even if switching is temporarily blocked by an active run.
        }
      }
      setProjectData(finalData)
      if (finalData.current) {
        setExpandedWorkspaces((prev) => ({ ...prev, [finalData.current!]: true }))
      }
      app.clearSession()
      app.refreshInfo()
      app.refreshSessions()
      navigate('/')
      toast.success(t('projects.added'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setProjectBusy(false)
    }
  }

  async function switchProject(id: string, openSessionId?: string): Promise<void> {
    if (projectBusy) return
    if (id === projectData?.current) {
      if (openSessionId) {
        app.openSession(openSessionId)
        navigate(`/${openSessionId}`)
      } else {
        app.newChat()
        navigate('/')
      }
      return
    }
    setProjectBusy(true)
    try {
      const updated = await setCurrentProject(id)
      setProjectData(updated)
      setExpandedWorkspaces((prev) => ({ ...prev, [id]: true }))
      if (openSessionId) {
        app.openSession(openSessionId)
        app.refreshInfo()
        app.refreshSessions()
        navigate(`/${openSessionId}`)
      } else {
        app.clearSession()
        app.refreshInfo()
        app.refreshSessions()
        navigate('/')
      }
      toast.success(t('projects.switched'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setProjectBusy(false)
    }
  }

  const renameWorkspaceTrimmed = renameWorkspaceValue.trim()
  const renameWorkspaceDuplicate =
    renameWorkspaceTarget !== null
    && renameWorkspaceTrimmed.length > 0
    && (projectData?.projects.some(
      (entry) => entry.id !== renameWorkspaceTarget.id && entry.name === renameWorkspaceTrimmed,
    ) ?? false)

  async function submitRenameWorkspace(): Promise<void> {
    if (!renameWorkspaceTarget || renameWorkspaceTrimmed.length === 0 || renameWorkspaceDuplicate) return
    const target = renameWorkspaceTarget
    setRenameWorkspaceTarget(null)
    try {
      const updated = await renameProject(target.id, renameWorkspaceTrimmed)
      setProjectData(updated)
      app.refreshInfo()
      toast.success(t('workspaces.renamed'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  async function confirmDeleteWorkspace(): Promise<void> {
    if (!deleteWorkspaceTarget) return
    const target = deleteWorkspaceTarget
    setDeleteWorkspaceTarget(null)
    setProjectBusy(true)
    try {
      const updated = await removeProject(target.id)
      setProjectData(updated)
      setProjectSessions((prev) => {
        const next = { ...prev }
        delete next[target.id]
        return next
      })
      if (target.id === projectData?.current) {
        app.clearSession()
        navigate('/')
      }
      app.refreshInfo()
      app.refreshSessions()
      toast.success(t('projects.removed'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setProjectBusy(false)
    }
  }

  function submitRename(): void {
    const target = renameTarget
    const title = renameValue.trim()
    if (!target || title.length === 0) return
    setRenameTarget(null)
    void run(() => renameSession(target.id, title))
  }

  function confirmDelete(): void {
    const id = deleteTarget
    if (!id) return
    setDeleteTarget(null)
    void run(async () => {
      await deleteSession(id)
      if (app.sessionId === id) app.clearSession()
    })
  }

  async function fork(id: string): Promise<void> {
    try {
      const { sessionId } = await forkSession(id)
      app.refreshSessions()
      app.openSession(sessionId)
      navigate(`/${sessionId}`)
      toast.success(t('session.forked'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return (
    <SidebarProvider style={{ '--sidebar-width': `${sidebarWidth}px` } as CSSProperties}>
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <div className="flex items-center gap-1 group-data-[collapsible=icon]:justify-center">
            <SidebarMenu className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="lg"
                  onClick={() => {
                    app.newChat()
                    navigate('/')
                  }}
                >
                  <BrandMark className="size-6 shrink-0 text-primary" />
                  <span className="truncate font-medium">{t('app.name')}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
            <SidebarTrigger className="shrink-0" />
          </div>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip={t('sidebar.new')}
                onClick={() => {
                  app.newChat()
                  navigate('/')
                }}
              >
                <Plus />
                <span>{t('sidebar.new')}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <div className="flex items-center justify-between pr-1">
              <SidebarGroupLabel>
                {viewPrefs.groupBy === 'flat' ? t('sidebar.sessions') : t('workspaces.title')}
              </SidebarGroupLabel>
              <div className="flex items-center gap-0.5 group-data-[collapsible=icon]:hidden">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  title={t('projects.add')}
                  aria-label={t('projects.add')}
                  onClick={() => void pickProject()}
                >
                  <FolderPlus className="size-3.5" />
                </Button>
                <Button
                  variant={searchOpen || sessionQuery ? 'secondary' : 'ghost'}
                  size="icon"
                  className="size-6"
                  title={t('workspaces.searchToggle')}
                  aria-label={t('workspaces.searchToggle')}
                  onClick={() => setSearchOpen((open) => !open)}
                >
                  <Search className="size-3.5" />
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-6"
                      title={t('workspaces.viewOptions')}
                      aria-label={t('workspaces.viewOptions')}
                    >
                      <SlidersHorizontal className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                      {t('workspaces.groupBy')}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onClick={() => updateViewPrefs({ groupBy: 'workspace' })}>
                      <Folder className="size-3.5" />
                      <span className="flex-1">{t('workspaces.groupWorkspace')}</span>
                      {viewPrefs.groupBy === 'workspace' ? <Check className="size-3.5" /> : null}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => updateViewPrefs({ groupBy: 'flat' })}>
                      <List className="size-3.5" />
                      <span className="flex-1">{t('workspaces.groupFlat')}</span>
                      {viewPrefs.groupBy === 'flat' ? <Check className="size-3.5" /> : null}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                      {t('workspaces.filterArchived')}
                    </DropdownMenuLabel>
                    <DropdownMenuItem onClick={() => updateViewPrefs({ archivedFilter: 'default' })}>
                      <span className="flex-1">{t('workspaces.hideArchived')}</span>
                      {viewPrefs.archivedFilter === 'default' ? <Check className="size-3.5" /> : null}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => updateViewPrefs({ archivedFilter: 'show' })}>
                      <span className="flex-1">{t('workspaces.showArchived')}</span>
                      {viewPrefs.archivedFilter === 'show' ? <Check className="size-3.5" /> : null}
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => updateViewPrefs({ archivedFilter: 'only' })}>
                      <span className="flex-1">{t('workspaces.onlyArchived')}</span>
                      {viewPrefs.archivedFilter === 'only' ? <Check className="size-3.5" /> : null}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {(searchOpen || sessionQuery.length > 0) ? (
              <div className="relative px-1 pb-1.5 group-data-[collapsible=icon]:hidden">
                <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input
                  value={sessionQuery}
                  onChange={(event) => setSessionQuery(event.target.value)}
                  placeholder={t('sidebar.search')}
                  aria-label={t('sidebar.search')}
                  className="h-8 pr-7 pl-7 text-xs"
                  autoFocus={searchOpen}
                />
                {sessionQuery ? (
                  <button
                    type="button"
                    aria-label={t('sidebar.clearSearch')}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                    onClick={() => setSessionQuery('')}
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            ) : null}

            {viewPrefs.groupBy === 'flat' ? (
              <SidebarMenu>
                {filtered.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-muted-foreground">{normalizedQuery ? t('sidebar.noMatch') : t('sidebar.empty')}</p>
                ) : (
                  filtered.map((session) => (
                    <SidebarMenuItem key={session.id}>
                      <SidebarMenuButton
                        isActive={session.id === app.sessionId && (location.pathname === '/' || location.pathname === `/${session.id}`)}
                        className={cn('max-md:min-h-11', session.archived && 'opacity-60')}
                        tooltip={session.title ?? t('sidebar.untitled')}
                        onClick={() => {
                          app.openSession(session.id)
                          navigate(`/${session.id}`)
                        }}
                      >
                        <MessageSquare />
                        {app.runningSessions.includes(session.id) ? (
                          <span role="status" aria-label={t('session.running')} title={t('session.running')} className="inline-flex shrink-0">
                            <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-primary" />
                          </span>
                        ) : null}
                        <span className="min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
                          <span className="block truncate text-xs">
                            {session.title ?? t('sidebar.untitled')}
                            {session.archived ? ` · ${t('session.archived')}` : ''}
                          </span>
                          <span className="block truncate text-[10px] text-muted-foreground" title={session.summary ?? undefined}>
                            {session.summary ? session.summary : relativeTime(session.createdAt)}
                          </span>
                        </span>
                      </SidebarMenuButton>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <SidebarMenuAction showOnHover title={t('session.actions')} className="[@media(hover:none)]:opacity-100">
                            <MoreHorizontal />
                          </SidebarMenuAction>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent side="right" align="start">
                          <DropdownMenuItem
                            onClick={() => {
                              setRenameTarget(session)
                              setRenameValue(session.title ?? '')
                            }}
                          >
                            <Pencil />
                            {t('session.rename')}
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void fork(session.id)}>
                            <GitBranch />
                            {t('session.fork')}
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => void run(() => archiveSession(session.id, !session.archived))}>
                            {session.archived ? <ArchiveRestore /> : <Archive />}
                            {session.archived ? t('session.unarchive') : t('session.archive')}
                          </DropdownMenuItem>
                          <DropdownMenuItem variant="destructive" onClick={() => setDeleteTarget(session.id)}>
                            <Trash2 />
                            {t('session.delete')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </SidebarMenuItem>
                  ))
                )}
              </SidebarMenu>
            ) : (
              <SidebarMenu role="tree" aria-label={t('workspaces.title')}>
                {projectLoadError ? (
                  <Button variant="ghost" size="sm" className="h-auto justify-start px-2 py-2 text-xs text-destructive" onClick={loadProjects}>
                    {t('projects.loadFailed')} · {t('settings.reload')}
                  </Button>
                ) : !projectData ? (
                  <p className="px-2 py-2 text-xs text-muted-foreground">{t('projects.loading')}</p>
                ) : (
                  <>
                    {projectData.projects.map((project) => {
                      const isCurrent = project.id === projectData.current
                      const expanded = expandedWorkspaces[project.id] ?? isCurrent
                      const rawSessions = isCurrent ? app.sessions : (projectSessions[project.id] ?? [])
                      const filteredSessions = filterSessions(
                        applyArchivedFilter(rawSessions, viewPrefs.archivedFilter),
                        sessionQuery,
                      )
                      const watermark = watermarks[project.id] ?? SESSION_WATERMARK_BASE
                      const visibleSessions = normalizedQuery.length > 0
                        ? filteredSessions
                        : filteredSessions.filter(
                            (session, index) =>
                              index < watermark
                              || (isCurrent && (session.id === app.sessionId || app.runningSessions.includes(session.id))),
                          )
                      const hiddenCount = filteredSessions.length - visibleSessions.length

                      return (
                        <div key={project.id} className="space-y-0.5">
                          <SidebarMenuItem role="treeitem" aria-expanded={expanded}>
                            <SidebarMenuButton
                              isActive={isCurrent && !expanded}
                              disabled={projectBusy}
                              title={project.path}
                              tooltip={`${project.name} · ${project.path}`}
                              className="pr-14"
                              onClick={() => toggleWorkspaceExpanded(project)}
                            >
                              {expanded ? (
                                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden" />
                              ) : (
                                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-data-[collapsible=icon]:hidden" />
                              )}
                              {expanded ? (
                                <FolderOpen className={cn('size-4 shrink-0', isCurrent && 'text-primary')} />
                              ) : (
                                <Folder className={cn('size-4 shrink-0', isCurrent && 'text-primary')} />
                              )}
                              <span className={cn('min-w-0 flex-1 truncate text-xs font-medium group-data-[collapsible=icon]:hidden', isCurrent && 'text-foreground')}>
                                {project.name}
                              </span>
                            </SidebarMenuButton>
                            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/menu-item:opacity-100 focus-within:opacity-100 group-data-[collapsible=icon]:hidden [@media(hover:none)]:opacity-100">
                              <button
                                type="button"
                                className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                                title={t('workspaces.newSessionIn', { name: project.name })}
                                aria-label={t('workspaces.newSessionIn', { name: project.name })}
                                disabled={projectBusy}
                                onClick={(event) => {
                                  event.stopPropagation()
                                  void switchProject(project.id)
                                }}
                              >
                                <Plus className="size-3.5" />
                              </button>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    className="flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                                    title={t('workspaces.actions', { name: project.name })}
                                    aria-label={t('workspaces.actions', { name: project.name })}
                                    onClick={(event) => event.stopPropagation()}
                                  >
                                    <MoreHorizontal className="size-3.5" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent side="right" align="start">
                                  <DropdownMenuItem onClick={() => void switchProject(project.id)}>
                                    <Plus />
                                    {t('sidebar.new')}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setRenameWorkspaceTarget(project)
                                      setRenameWorkspaceValue(project.name)
                                    }}
                                  >
                                    <Pencil />
                                    {t('workspaces.rename')}
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    variant="destructive"
                                    onClick={() => setDeleteWorkspaceTarget(project)}
                                  >
                                    <Trash2 />
                                    {t('workspaces.delete')}
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </SidebarMenuItem>

                          {expanded ? (
                            <div className="space-y-0.5 pl-4 group-data-[collapsible=icon]:hidden">
                              {visibleSessions.length === 0 ? (
                                <p className="px-2 py-1 text-[11px] text-muted-foreground">
                                  {normalizedQuery ? t('sidebar.noMatch') : t('sidebar.empty')}
                                </p>
                              ) : (
                                <>
                                  {visibleSessions.map((session) => {
                                    const active = isCurrent && session.id === app.sessionId
                                    return (
                                      <SidebarMenuItem key={session.id} role="treeitem" aria-selected={active}>
                                        <SidebarMenuButton
                                          isActive={active}
                                          className={cn('h-auto py-1.5 max-md:min-h-10', session.archived && 'opacity-60')}
                                          tooltip={session.title ?? t('sidebar.untitled')}
                                          onClick={() => void switchProject(project.id, session.id)}
                                        >
                                          {isCurrent && app.runningSessions.includes(session.id) ? (
                                            <span role="status" aria-label={t('session.running')} title={t('session.running')} className="inline-flex shrink-0">
                                              <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-primary" />
                                            </span>
                                          ) : null}
                                          <span className="min-w-0 flex-1">
                                            <span className="flex items-center justify-between gap-2 text-xs">
                                              <span className="truncate">
                                                {session.title ?? t('sidebar.untitled')}
                                                {session.archived ? ` · ${t('session.archived')}` : ''}
                                              </span>
                                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                                {relativeTime(session.createdAt)}
                                              </span>
                                            </span>
                                          </span>
                                        </SidebarMenuButton>
                                        {isCurrent ? (
                                          <DropdownMenu>
                                            <DropdownMenuTrigger asChild>
                                              <SidebarMenuAction showOnHover title={t('session.actions')} className="[@media(hover:none)]:opacity-100">
                                                <MoreHorizontal />
                                              </SidebarMenuAction>
                                            </DropdownMenuTrigger>
                                            <DropdownMenuContent side="right" align="start">
                                              <DropdownMenuItem
                                                onClick={() => {
                                                  setRenameTarget(session)
                                                  setRenameValue(session.title ?? '')
                                                }}
                                              >
                                                <Pencil />
                                                {t('session.rename')}
                                              </DropdownMenuItem>
                                              <DropdownMenuItem onClick={() => void fork(session.id)}>
                                                <GitBranch />
                                                {t('session.fork')}
                                              </DropdownMenuItem>
                                              <DropdownMenuItem onClick={() => void run(() => archiveSession(session.id, !session.archived))}>
                                                {session.archived ? <ArchiveRestore /> : <Archive />}
                                                {session.archived ? t('session.unarchive') : t('session.archive')}
                                              </DropdownMenuItem>
                                              <DropdownMenuItem variant="destructive" onClick={() => setDeleteTarget(session.id)}>
                                                <Trash2 />
                                                {t('session.delete')}
                                              </DropdownMenuItem>
                                            </DropdownMenuContent>
                                          </DropdownMenu>
                                        ) : null}
                                      </SidebarMenuItem>
                                    )
                                  })}
                                  {hiddenCount > 0 ? (
                                    <button
                                      type="button"
                                      className="w-full rounded-md px-2 py-1 text-left text-[11px] text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
                                      onClick={() =>
                                        setWatermarks((prev) => ({
                                          ...prev,
                                          [project.id]: (prev[project.id] ?? SESSION_WATERMARK_BASE) + 10,
                                        }))
                                      }
                                    >
                                      {t('workspaces.showMore', { count: hiddenCount })}
                                    </button>
                                  ) : null}
                                </>
                              )}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}

                    {projectData.current === null && filtered.length > 0 ? (
                      <div className="space-y-0.5 pt-1">
                        <div className="px-2 py-1 text-[11px] font-medium text-muted-foreground group-data-[collapsible=icon]:hidden">
                          {t('workspaces.ungrouped')}
                        </div>
                        <div className="space-y-0.5 pl-2 group-data-[collapsible=icon]:hidden">
                          {filtered.map((session) => (
                            <SidebarMenuItem key={session.id} role="treeitem" aria-selected={session.id === app.sessionId}>
                              <SidebarMenuButton
                                isActive={session.id === app.sessionId}
                                className={cn('h-auto py-1.5', session.archived && 'opacity-60')}
                                tooltip={session.title ?? t('sidebar.untitled')}
                                onClick={() => {
                                  app.openSession(session.id)
                                  navigate(`/${session.id}`)
                                }}
                              >
                                <span className="min-w-0 flex-1 truncate text-xs">
                                  {session.title ?? t('sidebar.untitled')}
                                </span>
                              </SidebarMenuButton>
                            </SidebarMenuItem>
                          ))}
                        </div>
                      </div>
                    ) : null}

                    {projectData.projects.length === 0 && filtered.length === 0 ? (
                      <p className="px-2 py-2 text-xs text-muted-foreground">{t('projects.empty')}</p>
                    ) : null}
                  </>
                )}
              </SidebarMenu>
            )}
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild isActive={location.pathname === '/'} tooltip={t('nav.chat')}>
                <NavLink to="/">
                  <MessageSquare />
                  <span>{t('nav.chat')}</span>
                </NavLink>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SettingsDialog>
                <SidebarMenuButton tooltip={t('nav.settings')}>
                  <SettingsIcon />
                  <span>{t('nav.settings')}</span>
                </SidebarMenuButton>
              </SettingsDialog>
            </SidebarMenuItem>
          </SidebarMenu>
          <div
            className="flex min-h-8 items-center gap-2 rounded-md px-2 text-xs text-muted-foreground group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
            title={app.info ? `${t('header.tools', { count: app.info.tools.length })} · ${app.info.access.label}` : undefined}
          >
            <Wrench className="size-4 shrink-0" />
            <span className="truncate group-data-[collapsible=icon]:hidden">
              {app.info ? `${t('header.tools', { count: app.info.tools.length })} · ${app.info.access.label}` : ''}
            </span>
          </div>
        </SidebarFooter>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sidebar.resize')}
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={resizeKeys}
          onDoubleClick={() => resizeSidebar(SIDEBAR_WIDTH_DEFAULT)}
          className="group/resize absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize touch-none select-none outline-none group-data-[collapsible=icon]:hidden after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent hover:after:bg-border focus-visible:after:bg-ring md:block"
        />
      </Sidebar>

      <SidebarInset className="flex h-svh min-w-0 flex-col overflow-hidden">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="md:hidden" />
          <Separator orientation="vertical" className="mr-1 h-4" />
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Folder className="size-3.5 shrink-0" />
            <span className="truncate">
              {app.info?.project ? `${app.info.project.name} · ${app.info.workspace}` : (app.info?.workspace ?? '')}
            </span>
          </span>
          <Button
            className="ml-auto"
            variant={rightSidebarOpen ? 'secondary' : 'ghost'}
            size="icon-sm"
            aria-label={rightSidebarOpen ? t('rightSidebar.close') : t('rightSidebar.title')}
            aria-expanded={rightSidebarOpen}
            title={rightSidebarOpen ? t('rightSidebar.close') : t('rightSidebar.title')}
            onClick={() => setRightSidebarOpen((open) => !open)}
          >
            <PanelRight />
          </Button>
        </header>
        <Outlet context={{ openRightSidebar }} />
      </SidebarInset>
      <RightSidebar
        open={rightSidebarOpen}
        tab={rightSidebarTab}
        onTabChange={setRightSidebarTab}
        onClose={() => setRightSidebarOpen(false)}
      />

      <AlertDialog open={app.approval !== null}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('approval.title', { tool: app.approval?.toolName ?? '' })}</AlertDialogTitle>
            <AlertDialogDescription>{app.approval?.reason}</AlertDialogDescription>
            {app.approval?.target ? (
              <pre className="max-h-40 overflow-auto rounded-md bg-muted/50 p-2 text-xs break-all whitespace-pre-wrap">{app.approval.target}</pre>
            ) : null}
            {app.approval ? (
              <div className="text-[11px] text-muted-foreground">{app.approval.riskKind} · {app.approval.riskLevel}</div>
            ) : null}
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel autoFocus onClick={() => app.decide(false)}>{t('approval.deny')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => app.decide(true)}>{t('approval.approve')}</AlertDialogAction>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline">{t('approval.more')}</Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={() => app.decide(true, 'session')}>{t('approval.session')}</DropdownMenuItem>
                <DropdownMenuItem onClick={() => app.decide(true, 'saved')}>{t('approval.saved')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <Dialog open={renameTarget !== null} onOpenChange={(open) => { if (!open) setRenameTarget(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('session.renameTitle')}</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') submitRename()
            }}
            placeholder={t('session.titlePlaceholder')}
            autoFocus
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button onClick={submitRename} disabled={renameValue.trim().length === 0}>
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DirectoryBrowser open={browserOpen} onOpen={(path) => void onBrowserOpen(path)} onClose={() => setBrowserOpen(false)} />

      <Dialog open={renameWorkspaceTarget !== null} onOpenChange={(open) => { if (!open) setRenameWorkspaceTarget(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('workspaces.rename')}</DialogTitle>
          </DialogHeader>
          <div className="space-y-2">
            <Input
              value={renameWorkspaceValue}
              onChange={(event) => setRenameWorkspaceValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && renameWorkspaceTrimmed.length > 0 && !renameWorkspaceDuplicate) {
                  void submitRenameWorkspace()
                }
              }}
              placeholder={t('projects.name')}
              autoFocus
            />
            {renameWorkspaceDuplicate ? (
              <p role="alert" className="text-xs text-destructive">
                {t('workspaces.renameDuplicate', { name: renameWorkspaceTrimmed })}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameWorkspaceTarget(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              onClick={() => void submitRenameWorkspace()}
              disabled={renameWorkspaceTrimmed.length === 0 || renameWorkspaceDuplicate}
            >
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={deleteWorkspaceTarget !== null} onOpenChange={(open) => { if (!open) setDeleteWorkspaceTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('workspaces.delete')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('workspaces.deleteDesc', { name: deleteWorkspaceTarget?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmDeleteWorkspace()}>
              {t('workspaces.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open) setDeleteTarget(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('session.deleteTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('session.deleteDesc')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDelete}>{t('session.delete')}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SidebarProvider>
  )
}
