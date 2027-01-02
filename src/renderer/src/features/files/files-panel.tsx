import {
  use,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  useDraggable,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import {
  ArrowRight01Icon,
  CodeIcon,
  FileAddIcon,
  FileUploadIcon,
  Folder01Icon,
  FolderAddIcon,
  MinusSignSquareIcon,
  MoreHorizontalIcon,
  Search01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { filterProjectPaths, projectTurnPaths } from '@shared/file-location'
import {
  clampFilesRailWidth,
  dragFilesRailWidth,
  filesRailWidthBounds,
  isFilesRailWidthClamped,
  resolveFilesRailResizeCommit,
  stepFilesRailWidth,
  type FilesRailMode,
} from '@shared/files-rail-width'
import {
  initialFilesNarrowDrawerOpen,
  nextFilesDrawerOpenOnWidthChange,
  resolveFileSearchTruncationNotice,
  resolveFileSearchView,
  resolveSettledFileSearch,
  type RootFileSearchState,
} from '@shared/files'
import type { ChangeStatus } from '@shared/git'
import { resolveMultiRootOpenFile } from '@shared/multi-root-tree'
import type { ThreadState } from '@shared/thread'
import { onAppEvent } from '@renderer/app/events'
import { beginShellResize } from '@renderer/features/shell/shell-resize'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { chooseFiles } from '@renderer/features/session/composer/attachments'
import { MENTION_LIMIT } from '@renderer/features/session/composer/mentions'
import { turnChanges } from '@renderer/features/session/turn-work'
import { PaneTitleContext, type PaneTitle } from '@renderer/features/shell/pane-title'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PaneSpinner,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { errorMessage, host } from '@renderer/lib/host'
import { formatShortcut, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { fileReviewTabId, useFileReviews } from '@renderer/stores/file-reviews'
import {
  resetFilesRailWidth,
  setFilesRailWidth,
  useFilesRailWidth,
} from '@renderer/stores/files-rail-width'
import {
  type DiffTarget,
  openDiff,
  openFile,
  setHideIgnored,
  showOpenFile,
  useFilesStore,
  watchFiles,
} from '@renderer/stores/files'
import { useGitStore } from '@renderer/stores/git'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useThreadsStore } from '@renderer/stores/threads'
import { usePanelProjectOwner } from '@renderer/stores/panel-owner'
import {
  fileDocsOf,
  type FileDocTab,
  panelSession,
  shownFileTab,
  useViewStore,
} from '@renderer/stores/view'
import { ChangeBadge } from './change-badge'
import { ShownChange } from './shown-change'
import { useFileChanges } from './changes'
import { columnOf, saveColumn, type RailScope, type SearchMode } from './column'
import { finishFileComposerDrag, moveFileComposerDrag, startFileComposerDrag } from './file-drag'
import { useAnchoredFileHover } from './file-hover-anchor'
import { AnchoredFileHoverPopover } from './file-hover-popover'
import { FilePreview, Lines } from './file-preview'
import { FileReviewDock } from './file-review-dock'
import { FileTabBar, RailToggle } from './file-tabbar'
import { FileTree, type TreeEdit } from './file-tree'
import { FileIconProjectContext } from './file-refs'
import { FileTypeIcon } from './file-type-icon'
import { mentionPaths } from './mention-lines'
import {
  mergeFileSearchResults,
  rankMultiRootPaths,
  resolveWorkspaceRoots,
  rootFileTabId,
  type MultiRootPathMatch,
  type WorkspaceRoot,
} from './multi-root'
import { MultiRootFileTree } from './multi-root-tree'
import { openInEditor } from './open-in-editor'
import { toLocalDesktopPath, useIsLocallyOpenablePath } from './wsl-local'
import { collectKnownFolders, folderOf, isWithin, rankPaths, type PathMatch } from './paths'
import { TruncatedListNotice } from './truncated-notice'
import { TruncatedName } from './truncated-name'
import { uploadInto, useUploadDrop, type Incoming } from './upload'
import { ReplacePrompt } from './upload-prompt'
import { useShownFileLists } from './use-shown-file-lists'
import { VirtualRows } from './virtual-rows'

const SEARCH_DELAY_MS = 250
/** Above this width the right file rail docks beside the editor; below it slides as a drawer. */
const WIDE_WORKSPACE_PX = 600
// A single click opens the preview slot; a double click pins the file tab.
const PREVIEW = { preview: true, fromPanel: true }
const KEPT = { fromPanel: true }
// A diff opened from a file's toolbar opens beside the Files surface tab.
const BESIDE = { preview: true, fromPanel: true }

const pointerDefaults = PointerSensor.defaults.activationConstraints
const filteredSensors = [
  PointerSensor.configure({
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

interface FilesPanelProps {
  projectPath: string
  /** The side panel it shows in. */
  panel: string
}

/**
 * Unified Files workspace: full-width open file tab bar across the top, with the directly editable
 * file stage and bottom review dock on the left and a collapsible/resizable file list rail docked
 * on the right (or sliding out as a right drawer below the tab bar on narrow panes that
 * auto-dismisses when clicking file content, blank space, or switching tabs).
 */
export default function FilesPanel(props: FilesPanelProps) {
  return (
    <FileIconProjectContext value={props.projectPath}>
      <FilesWorkspace key={`${props.panel}\0${props.projectPath}`} {...props} />
    </FileIconProjectContext>
  )
}

const turnPathKeys = new WeakMap<ThreadState, Map<string, string>>()

/**
 * The paths of `turnPaths`, each ended by a NUL, kept for each version of the thread: the store
 * changes on every patch of any session, and the pane renders only when the paths do.
 */
function turnPathsKey(replica: ThreadState | null | undefined, projectPath: string): string {
  if (!replica || replica.order.length === 0) return ''
  let byProject = turnPathKeys.get(replica)
  if (!byProject) turnPathKeys.set(replica, (byProject = new Map()))
  let key = byProject.get(projectPath)
  if (key === undefined) {
    key = [...turnPaths(replica, projectPath)].map((path) => `${path}\0`).join('')
    byProject.set(projectPath, key)
  }
  return key
}

function turnPaths(replica: ThreadState, projectPath: string): Set<string> {
  const entries = replica.order.map((id) => replica.byId[id])
  // Walk back to the last user prompt so "This turn" focuses on the latest agent work.
  let start = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.kind === 'user') {
      start = i
      break
    }
  }
  const touched = turnChanges(entries.slice(start))
  return projectTurnPaths(touched, projectPath)
}

/** Paths touched by the agent in the latest turn of `sessionId`, relative to `projectPath`. */
function useAgentTurnPaths(sessionId: string | null, projectPath: string): ReadonlySet<string> {
  const key = useThreadsStore((s) =>
    turnPathsKey(sessionId ? s.replicas[sessionId]?.state : undefined, projectPath),
  )
  return useMemo(() => new Set(key ? key.slice(0, -1).split('\0') : []), [key])
}

function FilesWorkspace({ projectPath, panel }: FilesPanelProps) {
  const { t } = useTranslation(['files', 'common'])
  const columnKey = `${panel}\0${projectPath}`
  const projects = useProjectsStore((s) => s.projects)
  const projectOwner = usePanelProjectOwner(panel)
  const roots = useMemo(
    () => resolveWorkspaceRoots(projectPath, projects, projectOwner),
    [projectPath, projects, projectOwner],
  )
  const rootPathsKey = roots.map((r) => r.path).join('\0')
  const sessionId = panelSession(panel)
  const fileTabs = useViewStore(useShallow((s) => fileDocsOf(s, panel)))
  const activeTab = useViewStore((s) => shownFileTab(s, panel))
  const openPath = activeTab?.id
  const title = use(PaneTitleContext)
  const [docTools, setDocTools] = useState<HTMLElement | null>(null)
  const docTitle = useMemo<PaneTitle | null>(
    () => title && { place: null, tools: docTools },
    [title, docTools],
  )
  const reviews = useFileReviews(panel)
  const changes = useFileChanges(projectPath)
  const rawAgentTurnPaths = useAgentTurnPaths(sessionId, projectPath)
  const projectFiles = useFilesStore((s) => s.byProject[projectPath])
  const hideIgnored = useFilesStore((s) => s.hideIgnored)
  const agentTurnPaths = useMemo<ReadonlySet<string>>(() => {
    if (rawAgentTurnPaths.size === 0 || !projectFiles || projectFiles.error) {
      return rawAgentTurnPaths
    }
    const kept = filterProjectPaths(projectFiles.paths, rawAgentTurnPaths, projectPath)
    const keptIgnored = hideIgnored
      ? []
      : filterProjectPaths(projectFiles.ignored, rawAgentTurnPaths, projectPath)
    return new Set([...kept, ...keptIgnored])
  }, [rawAgentTurnPaths, projectFiles, hideIgnored, projectPath])
  const isRepo = useGitStore((s) => !!s.status[projectPath]?.repo)
  const local = useIsLocallyOpenablePath(projectPath)

  const reviewCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of reviews) {
      const key = fileReviewTabId(item)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }, [reviews])

  const hasOpenFiles = fileTabs.length > 0

  const [railPref, setRailPref] = useState<boolean | null>(() => columnOf(columnKey).railOpen)
  const [drawerOpen, setDrawerOpen] = useState(() => initialFilesNarrowDrawerOpen(hasOpenFiles))
  const [prevHasOpenFiles, setPrevHasOpenFiles] = useState(hasOpenFiles)

  const wsRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLElement>(null)
  const resizerRef = useRef<HTMLDivElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const [wide, setWide] = useState(true)
  const [workspaceWidth, setWorkspaceWidth] = useState(0)
  const prevWideRef = useRef<boolean | null>(null)
  const preferredRailWidth = useFilesRailWidth((s) => s.width)

  if (prevHasOpenFiles !== hasOpenFiles) {
    setPrevHasOpenFiles(hasOpenFiles)
    if (hasOpenFiles && drawerOpen) setDrawerOpen(false)
  }

  const railOpen = wide ? (railPref ?? !hasOpenFiles) : drawerOpen

  const syncWidth = useEffectEvent((nextWide: boolean) => {
    const prevWide = prevWideRef.current
    prevWideRef.current = nextWide
    setWide(nextWide)
    const nextDrawerOpen = nextFilesDrawerOpenOnWidthChange({
      prevWide,
      nextWide,
      drawerOpen,
      railOpen,
      hasOpenFiles,
    })
    if (nextDrawerOpen !== drawerOpen) setDrawerOpen(nextDrawerOpen)
    if (prevWide === null || prevWide === nextWide) return
    if (nextWide) {
      if (drawerOpen) {
        setRailPref(true)
        saveColumn(columnKey, { railOpen: true })
      } else if (hasOpenFiles && railPref === true) {
        // Widening from a closed narrow drawer with open files keeps reading width instead of
        // re-opening an older wide rail preference.
        setRailPref(null)
        saveColumn(columnKey, { railOpen: null })
      }
    }
  })

  useEffect(() => {
    const el = wsRef.current
    if (!el) return
    const check = () => {
      const width = el.clientWidth
      if (width === 0) return
      setWorkspaceWidth((prev) => (prev === width ? prev : width))
      syncWidth(width >= WIDE_WORKSPACE_PX)
    }
    check()
    const observer = new ResizeObserver(() => {
      check()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const toggleRail = () => {
    if (wide) {
      const next = !railOpen
      setRailPref(next)
      saveColumn(columnKey, { railOpen: next })
    } else {
      const next = !drawerOpen
      setDrawerOpen(next)
      if (!next) {
        setRailPref(false)
        saveColumn(columnKey, { railOpen: false })
      }
    }
  }

  // Keep file lists fresh while the Files workspace is shown; multi-folder projects watch every root.
  useEffect(() => {
    const paths = rootPathsKey ? rootPathsKey.split('\0') : [projectPath]
    const stops = paths.map((path) => watchFiles(path))
    return () => {
      for (const stop of stops) stop()
    }
  }, [projectPath, rootPathsKey])

  const [query, setQuery] = useState(() => columnOf(columnKey).query)
  const [searchMode, setSearchMode] = useState<SearchMode>(() => columnOf(columnKey).searchMode)
  const [scope, setScope] = useState<RailScope>(() => columnOf(columnKey).scope)
  const [searching, setSearching] = useState(() => columnOf(columnKey).searching)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const [edit, setEdit] = useState<TreeEdit | null>(null)
  const [collapsed, setCollapsed] = useState(0)

  // 点击对话中的文件夹链接后，打开右侧文件列表并清除可能遮挡该目录的筛选状态。
  const revealRequest = useFilesStore((s) => s.revealedFolder[panel])
  const [workspaceRevealSeq, setWorkspaceRevealSeq] = useState(
    () => columnOf(columnKey).workspaceRevealSeq,
  )
  const matchingReveal =
    revealRequest && roots.some((root) => sameRepoPath(root.path, revealRequest.root))
      ? revealRequest
      : null
  if (matchingReveal && matchingReveal.seq > workspaceRevealSeq) {
    setWorkspaceRevealSeq(matchingReveal.seq)
    setRailPref(true)
    setDrawerOpen(true)
    setQuery('')
    setSearching(false)
    setScope('all')
  }

  useEffect(() => {
    saveColumn(columnKey, { scope, searchMode, query, searching, workspaceRevealSeq })
  }, [columnKey, scope, searchMode, query, searching, workspaceRevealSeq])

  // 若目标目录属于被忽略目录且当前隐藏被忽略项，则自动打开显示忽略文件，确保树中可见。
  useEffect(() => {
    if (!matchingReveal) return
    saveColumn(columnKey, { railOpen: true, workspaceRevealSeq: matchingReveal.seq })
    const state = useFilesStore.getState()
    if (!state.hideIgnored) return
    const files = state.byProject[matchingReveal.root]
    if (!files) return
    const insideIgnored = files.ignoredFolders.some((folder) =>
      isWithin(matchingReveal.path, folder),
    )
    const ignoredOnlyFolder =
      !insideIgnored &&
      files.knownFolders.has(matchingReveal.path) &&
      !collectKnownFolders(files.paths, [...files.folders, ...files.partialFolders]).has(
        matchingReveal.path,
      )
    if (insideIgnored || ignoredOnlyFolder) setHideIgnored(false)
  }, [columnKey, matchingReveal])

  const effectiveScope: RailScope = agentTurnPaths.size > 0 ? scope : 'all'
  const railMode: FilesRailMode = wide ? 'docked' : 'overlay'
  const railBounds = filesRailWidthBounds(workspaceWidth, railMode)
  const railClamped = isFilesRailWidthClamped(preferredRailWidth, workspaceWidth, railMode)
  const [clampedRailWidth, setClampedRailWidth] = useState<number | null>(null)
  const [prevRailClamped, setPrevRailClamped] = useState(railClamped)
  if (prevRailClamped !== railClamped) {
    setPrevRailClamped(railClamped)
    if (!railClamped && clampedRailWidth !== null) setClampedRailWidth(null)
  }
  const clampedRailWidthRef = useRef<number | null>(null)
  const effectiveClampedWidth = railClamped ? clampedRailWidth : null
  const renderedRailWidth = clampFilesRailWidth(
    effectiveClampedWidth ?? preferredRailWidth,
    workspaceWidth,
    railMode,
  )

  useEffect(() => {
    clampedRailWidthRef.current = effectiveClampedWidth
  }, [effectiveClampedWidth])

  useEffect(() => () => dragCleanupRef.current?.(), [])
  useEffect(() => {
    if (!railOpen) dragCleanupRef.current?.()
  }, [railOpen])

  const applyRailDomWidth = (width: number) => {
    if (railRef.current) railRef.current.style.width = `${width}px`
    wsRef.current?.style.setProperty('--files-drawer-width', `${width}px`)
    resizerRef.current?.setAttribute('aria-valuenow', String(width))
  }

  const onRailResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const wsEl = wsRef.current
    const railEl = railRef.current
    const handle = resizerRef.current ?? event.currentTarget
    if (!wsEl || !railEl) return
    const room = wsEl.clientWidth || workspaceWidth
    if (room <= 0) return

    dragCleanupRef.current?.()
    event.preventDefault()
    event.stopPropagation()

    const pointerId = event.pointerId
    handle.setPointerCapture?.(pointerId)

    const wsRect = wsEl.getBoundingClientRect()
    const scale = wsEl.offsetWidth > 0 && wsRect.width > 0 ? wsRect.width / wsEl.offsetWidth : 1
    const modeAtStart: FilesRailMode = room >= WIDE_WORKSPACE_PX ? 'docked' : 'overlay'
    const startX = event.clientX
    const startWidth = railEl.offsetWidth || renderedRailWidth
    const releaseShellResize = beginShellResize(wsEl)

    wsEl.dataset.railResizing = ''
    handle.dataset.separator = 'active'

    let latest = startWidth
    let moved = false
    let finished = false

    const finish = (commit: boolean) => {
      if (finished) return
      finished = true

      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('keydown', onEscape, true)
      dragCleanupRef.current = null

      try {
        if (handle.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture?.(pointerId)
        }
      } catch {
        // Ignore if capture was already released.
      }

      delete wsEl.dataset.railResizing
      delete handle.dataset.separator

      if (commit && moved) {
        const commitRoom = wsEl.clientWidth || room
        const stored = useFilesRailWidth.getState().width
        const decision = resolveFilesRailResizeCommit(
          stored,
          startWidth,
          latest,
          commitRoom,
          modeAtStart,
        )
        if (decision.persistedWidth !== null) {
          setClampedRailWidth(null)
          setFilesRailWidth(decision.persistedWidth)
        } else if (
          isFilesRailWidthClamped(stored, commitRoom, modeAtStart) &&
          decision.renderedWidth !== Math.round(startWidth)
        ) {
          setClampedRailWidth(decision.renderedWidth)
        }
        applyRailDomWidth(decision.renderedWidth)
      } else {
        const restoreRoom = wsEl.clientWidth || room
        const stored = useFilesRailWidth.getState().width
        const restored = clampFilesRailWidth(
          isFilesRailWidthClamped(stored, restoreRoom, modeAtStart) &&
            clampedRailWidthRef.current !== null
            ? clampedRailWidthRef.current
            : stored,
          restoreRoom,
          modeAtStart,
        )
        applyRailDomWidth(restored)
      }

      releaseShellResize()
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.isTrusted && moveEvent.buttons === 0) {
        finish(true)
        return
      }
      const next = dragFilesRailWidth(
        startWidth,
        (moveEvent.clientX - startX) / (scale || 1),
        room,
        modeAtStart,
      )
      if (next === latest) return
      moved = true
      latest = next
      applyRailDomWidth(next)
    }

    const onUp = (upEvent: Event) => {
      if (upEvent instanceof PointerEvent && upEvent.pointerId !== pointerId) return
      finish(true)
    }
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onEscape = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      finish(false)
    }

    dragCleanupRef.current = () => finish(false)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
    window.addEventListener('blur', onUp)
    window.addEventListener('keydown', onEscape, true)
  }

  const onRailResizeDoubleClick = () => {
    dragCleanupRef.current?.()
    setClampedRailWidth(null)
    const next = resetFilesRailWidth()
    const room = wsRef.current?.clientWidth || workspaceWidth
    applyRailDomWidth(clampFilesRailWidth(next, room, railMode))
  }

  const onRailResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const room = wsRef.current?.clientWidth || workspaceWidth
    if (room <= 0) return
    const next = stepFilesRailWidth(renderedRailWidth, room, railMode, event.key, event.shiftKey)
    if (next === undefined) return
    event.preventDefault()
    if (next === null) {
      setClampedRailWidth(null)
      const reset = resetFilesRailWidth()
      applyRailDomWidth(clampFilesRailWidth(reset, room, railMode))
    } else {
      const stored = useFilesRailWidth.getState().width
      const decision = resolveFilesRailResizeCommit(stored, renderedRailWidth, next, room, railMode)
      if (decision.persistedWidth !== null) {
        setClampedRailWidth(null)
        setFilesRailWidth(decision.persistedWidth)
      } else if (
        isFilesRailWidthClamped(stored, room, railMode) &&
        decision.renderedWidth !== renderedRailWidth
      ) {
        setClampedRailWidth(decision.renderedWidth)
      }
      applyRailDomWidth(decision.renderedWidth)
    }
  }

  const pendingFocusRef = useRef(false)
  const [focusTick, setFocusTick] = useState(0)

  const focusSearch = () => {
    if (wide) {
      if (!railOpen) {
        setRailPref(true)
        saveColumn(columnKey, { railOpen: true })
      }
    } else {
      setDrawerOpen(true)
    }
    setSearching(true)
    pendingFocusRef.current = true
    setFocusTick((tick) => tick + 1)
  }

  useEffect(() => {
    if (!pendingFocusRef.current || !railOpen) return
    pendingFocusRef.current = false
    const input = searchInputRef.current
    input?.focus()
    input?.select?.()
  }, [focusTick, railOpen])

  const onFocusSearch = useEffectEvent(() => focusSearch())
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'focus-files-search' && event.panel === panel) onFocusSearch()
      }),
    [panel],
  )

  const dismissNarrowDrawer = () => {
    if (!wide && drawerOpen) setDrawerOpen(false)
  }

  const handleOpenFile = () => {
    if (!wide) {
      setDrawerOpen(false)
    } else if (railPref === null) {
      // Keep the docked wide rail open after opening a file directly from it in the empty state.
      setRailPref(true)
      saveColumn(columnKey, { railOpen: true })
    }
  }

  const stage = (
    <div
      className="kp-files-ws__stage"
      onPointerDownCapture={() => dismissNarrowDrawer()}
      onFocusCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('.cm-panel.cm-search, .km-find')
        ) {
          dismissNarrowDrawer()
        }
      }}
    >
      <div className="kp-files-ws__doc">
        {activeTab ? (
          <PaneTitleContext value={docTitle}>
            <ActiveFileDoc
              key={activeTab.id}
              projectPath={projectPath}
              panel={panel}
              tab={activeTab}
            />
          </PaneTitleContext>
        ) : (
          <div className="kp-files-ws__empty" data-drawer={(!wide && drawerOpen) || undefined}>
            <PaneEmpty
              icon={<PaneIcon icon={Folder01Icon} size={20} />}
              title={t('workspace.emptyTitle')}
              text={t('workspace.emptyDescription', { shortcut: formatShortcut('Mod+P') })}
            >
              {!railOpen && (
                <button type="button" className="kp-btn mt-2" onClick={toggleRail}>
                  {t('rail.show')}
                </button>
              )}
            </PaneEmpty>
          </div>
        )}
      </div>
      <FileReviewDock panel={panel} projectPath={projectPath} />
    </div>
  )

  const rail = (
    <FilesRail
      projectPath={projectPath}
      roots={roots}
      panel={panel}
      sessionId={sessionId}
      columnKey={columnKey}
      openPath={openPath}
      changes={changes.byPath}
      reviewCounts={reviewCounts}
      agentTurnPaths={agentTurnPaths}
      isRepo={isRepo}
      local={local}
      query={query}
      onQueryChange={(next) => {
        if (next.startsWith('?') && searchMode === 'file') {
          setSearchMode('content')
          setQuery(next.slice(1))
        } else {
          setQuery(next)
        }
      }}
      searchMode={searchMode}
      onSearchModeChange={setSearchMode}
      scope={effectiveScope}
      onScopeChange={setScope}
      searching={searching}
      onSearchingChange={setSearching}
      searchInputRef={searchInputRef}
      edit={edit}
      onEdit={setEdit}
      collapsed={collapsed}
      onCollapseAll={() => setCollapsed((count) => count + 1)}
      onOpenFile={handleOpenFile}
    />
  )

  const tabBar = (
    <FileTabBar
      panel={panel}
      projectPath={projectPath}
      tabs={fileTabs}
      activePath={openPath ?? null}
      railOpen={railOpen}
      onToggleRail={toggleRail}
      onSelectTab={dismissNarrowDrawer}
    />
  )

  return (
    <PaneBody data-files-panel={projectPath}>
      <div
        ref={wsRef}
        className="kp-files-ws"
        style={{ '--files-drawer-width': `${renderedRailWidth}px` } as CSSProperties}
      >
        {title ? (
          <PaneContext
            tools={
              <>
                <div ref={setDocTools} className="contents" />
                <RailToggle open={railOpen} onToggle={toggleRail} />
              </>
            }
          >
            {tabBar}
          </PaneContext>
        ) : (
          tabBar
        )}
        <div className="kp-files-ws__body">
          {stage}
          {railOpen && (
            <aside
              ref={railRef}
              className={cn('kp-rail', !wide && 'kp-rail--drawer')}
              style={{ width: renderedRailWidth }}
              aria-label={t('panel.title')}
              onPointerDown={!wide ? (event) => event.stopPropagation() : undefined}
            >
              <div
                ref={resizerRef}
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={t('rail.resize')}
                aria-valuemin={railBounds.min}
                aria-valuemax={railBounds.max}
                aria-valuenow={renderedRailWidth}
                title={t('rail.resizeHint')}
                data-slot="resizable-handle"
                className="kp-rail-resizer app-region-no-drag"
                onMouseDown={(event) => {
                  if (event.button === 0) event.preventDefault()
                }}
                onPointerDown={onRailResizePointerDown}
                onDoubleClick={onRailResizeDoubleClick}
                onKeyDown={onRailResizeKeyDown}
              />
              <PaneTitleContext value={null}>{rail}</PaneTitleContext>
            </aside>
          )}
        </div>
      </div>
      <ReplacePrompt panel={panel} />
    </PaneBody>
  )
}

function ActiveFileDoc({
  projectPath,
  panel,
  tab,
}: {
  projectPath: string
  panel: string
  tab: FileDocTab
}) {
  const file = useFilesStore((s) => s.open[projectPath]?.find((other) => other.path === tab.id))
  const changeRoot = tab.root ?? projectPath
  const relPath = tab.filePath ?? tab.id
  const changes = useFileChanges(changeRoot)
  useEffect(() => {
    showOpenFile(projectPath, tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath, tab.id])
  const change = tab.agent ? undefined : changes.list?.find((other) => other.path === relPath)
  const titled = use(PaneTitleContext) !== null
  const [comparing, setComparing] = useState(false)
  const target: DiffTarget | null = change
    ? {
        path: change.file.path,
        oldPath: change.file.oldPath,
        ref: null,
        projectFile: change.file.status === 'deleted' ? null : change.path,
        ...(tab.root && tab.root !== projectPath && { repoPath: tab.root }),
      }
    : null
  if (titled && comparing && target) {
    return (
      <ShownChange
        projectPath={projectPath}
        panel={panel}
        file={tab}
        target={target}
        onLeave={() => setComparing(false)}
      />
    )
  }

  return (
    <div className="kp-doc">
      {file ? (
        <FilePreview
          projectPath={projectPath}
          panel={panel}
          file={file}
          change={change?.file.status}
          onShowDiff={
            target
              ? () => (titled ? setComparing(true) : openDiff(projectPath, target, BESIDE))
              : undefined
          }
        />
      ) : (
        <Lines />
      )}
    </div>
  )
}

interface FilesRailProps {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  panel: string
  sessionId: string | null
  columnKey: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  reviewCounts: ReadonlyMap<string, number>
  agentTurnPaths: ReadonlySet<string>
  isRepo: boolean
  local: boolean
  query: string
  onQueryChange: (query: string) => void
  searchMode: SearchMode
  onSearchModeChange: (mode: SearchMode) => void
  scope: RailScope
  onScopeChange: (scope: RailScope) => void
  searching: boolean
  onSearchingChange: (searching: boolean) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  edit: TreeEdit | null
  onEdit: (edit: TreeEdit | null) => void
  collapsed: number
  onCollapseAll: () => void
  onOpenFile?: () => void
}

function FilesRail({
  projectPath,
  roots,
  panel,
  sessionId,
  columnKey,
  openPath,
  changes,
  reviewCounts,
  agentTurnPaths,
  isRepo,
  local,
  query,
  onQueryChange,
  searchMode,
  onSearchModeChange,
  scope,
  onScopeChange,
  searching,
  onSearchingChange,
  searchInputRef,
  edit,
  onEdit,
  collapsed,
  onCollapseAll,
  onOpenFile,
}: FilesRailProps) {
  const { t } = useTranslation(['files', 'common'])
  const multiRoot = roots.length > 1
  // The tree of several folders tells itself which of them are open.
  const listsAll = searchMode === 'file' && query.trim() !== ''
  useShownFileLists(multiRoot ? (listsAll ? roots.map((root) => root.path) : []) : [projectPath])
  const hideIgnored = useFilesStore((s) => s.hideIgnored)
  const primaryBare = useFilesStore((s) => {
    const files = s.byProject[projectPath]
    if (!files || files.error) return false
    const { paths, folders, ignored, ignoredFolders, partialFolders, externalSymlinks } = files
    return (
      paths.length +
        folders.length +
        ignored.length +
        ignoredFolders.length +
        partialFolders.length +
        externalSymlinks.length ===
      0
    )
  })
  const hasIgnored = useFilesStore((s) =>
    roots.some((root) => {
      const files = s.byProject[root.path]
      return !!files && files.ignored.length + files.ignoredFolders.length > 0
    }),
  )
  const bare = !multiRoot && primaryBare && edit === null
  const listed = useFilesStore((s) => !!s.byProject[projectPath] && !s.byProject[projectPath].error)

  const stopSearching = () => {
    onQueryChange('')
    onSearchingChange(false)
  }

  const startNew = (type: 'file' | 'folder') => {
    stopSearching()
    onScopeChange('all')
    onEdit({ kind: 'new', folder: '', type })
  }

  const uploadRef = useRef<((incoming: Incoming[]) => void) | null>(null)
  const uploadChosen = (files: File[]) => {
    const incoming = files.map((file) => ({ file, folder: false }))
    if (incoming.length === 0) return
    if (uploadRef.current) return uploadRef.current(incoming)
    stopSearching()
    void uploadInto(projectPath, panel, '', incoming)
  }

  const emptyDrop = useUploadDrop(
    () => '',
    (folder, incoming) => void uploadInto(projectPath, panel, folder, incoming),
  )

  return (
    <>
      <PaneContext
        tools={
          <>
            {listed && (
              <>
                {!multiRoot && (
                  <>
                    <PanelButton label={t('tree.newFile')} onClick={() => startNew('file')}>
                      <PaneIcon icon={FileAddIcon} />
                    </PanelButton>
                    <PanelButton label={t('tree.newFolder')} onClick={() => startNew('folder')}>
                      <PaneIcon icon={FolderAddIcon} />
                    </PanelButton>
                  </>
                )}
                {!bare && !query.trim() && (
                  <PanelButton label={t('tree.collapseAll')} onClick={onCollapseAll}>
                    <PaneIcon icon={MinusSignSquareIcon} />
                  </PanelButton>
                )}
              </>
            )}
            {(!bare || local || (isWeb && listed)) && (
              <DropdownMenu>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <button
                            type="button"
                            aria-label={t('panel.more')}
                            className="kp-tool app-region-no-drag"
                          />
                        }
                      />
                    }
                  >
                    <PaneIcon icon={MoreHorizontalIcon} />
                  </TooltipTrigger>
                  <TooltipContent>{t('panel.more')}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" className="w-56">
                  {isWeb && listed && (
                    <DropdownMenuItem
                      onClick={() => void chooseFiles().then((files) => uploadChosen(files))}
                    >
                      <PaneIcon icon={FileUploadIcon} size={16} />
                      {t('upload.choose')}
                    </DropdownMenuItem>
                  )}
                  {!bare && (
                    <DropdownMenuItem
                      onClick={() => {
                        onSearchingChange(true)
                        requestAnimationFrame(() => searchInputRef.current?.focus())
                      }}
                    >
                      <PaneIcon icon={Search01Icon} size={16} />
                      {t('panel.findFile')}
                      <DropdownMenuShortcut>{formatShortcut('Mod+P')}</DropdownMenuShortcut>
                    </DropdownMenuItem>
                  )}
                  {local && (
                    <DropdownMenuItem
                      onClick={() => {
                        const target = toLocalDesktopPath(projectPath)
                        if (!target) return
                        void openInEditor(target).catch((failure: unknown) =>
                          toast(errorMessage(failure)),
                        )
                      }}
                    >
                      <PaneIcon icon={CodeIcon} size={16} />
                      {t('panel.openInEditor')}
                    </DropdownMenuItem>
                  )}
                  {(isRepo || hasIgnored) && !bare && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuCheckboxItem
                        checked={!hideIgnored}
                        onCheckedChange={(shown) => setHideIgnored(!shown)}
                      >
                        <PaneIcon icon={ViewIcon} size={16} />
                        {t('panel.showIgnored')}
                      </DropdownMenuCheckboxItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        }
      >
        <span className="kp-ctx__place">
          <b>{t('panel.title')}</b>
        </span>
      </PaneContext>

      {!bare && (
        <div className="kp-rail__search">
          <div className="kp-find kp-find--rail" data-active={searching || !!query || undefined}>
            <PaneIcon icon={Search01Icon} size={14} />
            <input
              ref={searchInputRef}
              value={query}
              onFocus={() => onSearchingChange(true)}
              onBlur={() => {
                if (!query) onSearchingChange(false)
              }}
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  stopSearching()
                  event.currentTarget.blur()
                }
              }}
              placeholder={
                searchMode === 'content'
                  ? t('search.contentPlaceholder')
                  : t('search.filePlaceholder')
              }
              aria-label={t('panel.filterLabel')}
              spellCheck={false}
            />
            <div className="kp-find__modes" role="group" aria-label={t('search.modeLabel')}>
              <button
                type="button"
                className="kp-find__mode"
                aria-pressed={searchMode === 'file'}
                onClick={() => {
                  onSearchModeChange('file')
                  searchInputRef.current?.focus()
                }}
              >
                {t('search.fileMode')}
              </button>
              <button
                type="button"
                className="kp-find__mode"
                aria-pressed={searchMode === 'content'}
                onClick={() => {
                  onSearchModeChange('content')
                  searchInputRef.current?.focus()
                }}
              >
                {t('search.contentMode')}
              </button>
            </div>
          </div>
          {!multiRoot && agentTurnPaths.size > 0 && !query.trim() && (
            <div className="kp-rail__scope">
              <SegmentedControl
                aria-label={t('panel.show')}
                variant="tray"
                size="sm"
                value={scope}
                onChange={onScopeChange}
                options={[
                  { value: 'all', label: t('panel.allFiles') },
                  {
                    value: 'turn',
                    label: t('panel.agentTurn'),
                    count: agentTurnPaths.size,
                  },
                ]}
              />
            </div>
          )}
        </div>
      )}

      <div className="kp-body">
        {bare ? (
          <div
            className="kp-tree flex-1"
            data-drop={emptyDrop.over !== null || undefined}
            {...emptyDrop.handlers}
          >
            <PaneEmpty
              icon={<PaneIcon icon={Folder01Icon} size={20} />}
              title={t('panel.emptyTitle')}
              text={t('panel.emptyDescription')}
            />
          </div>
        ) : (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <Browser
              projectPath={projectPath}
              roots={roots}
              panel={panel}
              sessionId={sessionId}
              columnKey={columnKey}
              query={query}
              searchMode={searchMode}
              openPath={openPath}
              changes={changes}
              reviewCounts={reviewCounts}
              onlyPaths={scope === 'turn' ? agentTurnPaths : null}
              local={local}
              edit={edit}
              onEdit={onEdit}
              collapsed={collapsed}
              uploadRef={uploadRef}
              onOpenFile={onOpenFile}
            />
          </div>
        )}
      </div>
    </>
  )
}

/** The tree, the filter's matches or the search's lines, by search mode and typed query. */
function Browser({
  projectPath,
  roots,
  panel,
  sessionId,
  columnKey,
  query,
  searchMode,
  openPath,
  changes,
  reviewCounts,
  onlyPaths,
  local,
  edit,
  onEdit,
  collapsed,
  uploadRef,
  onOpenFile,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  panel: string
  sessionId: string | null
  columnKey: string
  query: string
  searchMode: SearchMode
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  reviewCounts: ReadonlyMap<string, number>
  onlyPaths: ReadonlySet<string> | null
  local: boolean
  edit: TreeEdit | null
  onEdit: (edit: TreeEdit | null) => void
  collapsed: number
  uploadRef: RefObject<((incoming: Incoming[]) => void) | null>
  onOpenFile?: () => void
}) {
  const multiRoot = roots.length > 1
  const files = useFilesStore((s) => s.byProject[projectPath])
  if (!multiRoot) {
    if (!files) return <LoadingRows />
    if (files.error && files.paths.length === 0) {
      return <Message tone="error">{files.error}</Message>
    }
  }
  if (searchMode === 'content' && query.trim()) {
    return (
      <SearchResults
        projectPath={projectPath}
        roots={roots}
        query={query.trim()}
        onOpenFile={onOpenFile}
      />
    )
  }
  if (query.trim()) {
    if (multiRoot) {
      return (
        <MultiRootFilteredList
          projectPath={projectPath}
          roots={roots}
          sessionId={sessionId}
          query={query}
          openPath={openPath}
          changes={changes}
          reviewCounts={reviewCounts}
          onOpenFile={onOpenFile}
        />
      )
    }
    return (
      <FilteredList
        projectPath={projectPath}
        sessionId={sessionId}
        paths={files!.paths}
        truncated={files!.truncated}
        query={query}
        openPath={openPath}
        changes={changes}
        reviewCounts={reviewCounts}
        onOpenFile={onOpenFile}
      />
    )
  }
  if (multiRoot) {
    return (
      <MultiRootFileTree
        projectPath={projectPath}
        roots={roots}
        panel={panel}
        columnKey={columnKey}
        openPath={openPath}
        changes={changes}
        local={local}
        collapsed={collapsed}
        onOpenFile={onOpenFile}
      />
    )
  }
  return (
    <FileTree
      projectPath={projectPath}
      panel={panel}
      columnKey={columnKey}
      files={files!}
      openPath={openPath}
      changes={changes}
      reviewCounts={reviewCounts}
      onlyPaths={onlyPaths}
      local={local}
      edit={edit}
      onEdit={onEdit}
      collapsed={collapsed}
      uploadRef={uploadRef}
      onOpenFile={onOpenFile}
    />
  )
}

function MultiRootFilteredList({
  projectPath,
  roots,
  sessionId,
  query,
  openPath,
  changes,
  reviewCounts,
  onOpenFile,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  sessionId: string | null
  query: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  reviewCounts: ReadonlyMap<string, number>
  onOpenFile?: () => void
}) {
  const { t } = useTranslation(['files', 'composer'])
  const byProject = useFilesStore((s) => s.byProject)
  const typed = useDeferredValue(query)
  const hover = useAnchoredFileHover()
  const openTarget = useMemo(
    () => resolveMultiRootOpenFile(projectPath, openPath, roots),
    [projectPath, openPath, roots],
  )
  const { matches, total } = useMemo(
    () =>
      rankMultiRootPaths(
        typed,
        roots.map((root) => ({ root, paths: byProject[root.path]?.paths ?? [] })),
        MENTION_LIMIT,
      ),
    [typed, roots, byProject],
  )
  const truncatedRoots = useMemo(() => {
    const names: string[] = []
    for (const root of roots) {
      if (byProject[root.path]?.truncated) names.push(root.label)
    }
    return names
  }, [roots, byProject])
  const anyLoaded = roots.some((root) => byProject[root.path] !== undefined)
  if (!anyLoaded) return <LoadingRows />
  if (total === 0) {
    return (
      <div className="kp-tree">
        <TruncatedListNotice
          truncated={truncatedRoots.length > 0}
          truncatedRoots={truncatedRoots}
        />
        <Message>{t('files:browser.noMatch', { query: typed.trim() })}</Message>
      </div>
    )
  }
  const more = total - matches.length

  const onDragStart = (event: DragStartEvent) => {
    const data = event.operation.source?.data as
      { path?: string; rootPath?: string; displayPath?: string } | undefined
    if (!data?.path) return
    startFileComposerDrag(
      {
        sessionId,
        projectPath: data.rootPath ?? projectPath,
        entries: [
          {
            path: data.path,
            folder: false,
            ...(data.displayPath ? { displayPath: data.displayPath } : {}),
          },
        ],
      },
      event.operation.position.current,
    )
  }
  const onDragMove = (event: DragMoveEvent) => {
    moveFileComposerDrag(event.to ?? event.operation.position.current)
  }
  const onDragEnd = (event: DragEndEvent) => {
    finishFileComposerDrag(
      event.canceled,
      event.operation.position.current,
      (targetSessionId, targetProjectPath, entries) => {
        const missed = mentionPaths(targetSessionId, targetProjectPath, entries)
        if (missed === 'no-composer') toast(t('files:tree.noComposer'))
        else if (missed === 'full') toast(t('composer:attachments.limit'))
      },
    )
  }

  return (
    <DragDropProvider
      sensors={filteredSensors}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragEnd={onDragEnd}
    >
      <div className="kp-tree">
        <TruncatedListNotice
          truncated={truncatedRoots.length > 0}
          truncatedRoots={truncatedRoots}
        />
        <VirtualRows count={matches.length} className="flex-1" roving onScrollTop={hover.clear}>
          {(i, tabIndex) => {
            const match = matches[i]!
            const isCurrentRoot = sameRepoPath(match.root.path, projectPath)
            const tabId = rootFileTabId(projectPath, match.root.path, match.path)
            const isSelected =
              openTarget !== null
                ? openTarget.rootPath === match.root.path && openTarget.relativePath === match.path
                : tabId === openPath
            return (
              <FileRow
                key={`${match.root.path}\0${match.path}`}
                projectPath={projectPath}
                root={match.root}
                match={match}
                selected={isSelected}
                change={isCurrentRoot ? changes.get(match.path) : undefined}
                reviewCount={reviewCounts.get(tabId) ?? 0}
                tabIndex={tabIndex}
                onOpenFile={onOpenFile}
                onPointerEnter={(event) =>
                  hover.enter({
                    key: `${match.root.path}\0${match.path}`,
                    element: event.currentTarget,
                    source: { kind: 'project', projectPath: match.root.path, path: match.path },
                    path: isCurrentRoot ? match.path : `${match.root.label}/${match.path}`,
                    onOpen: () => {
                      openFile(projectPath, match.path, null, {
                        ...PREVIEW,
                        root: match.root.path,
                      })
                      onOpenFile?.()
                    },
                  })
                }
                onPointerLeave={hover.leave}
                onPointerDown={hover.clear}
              />
            )
          }}
        </VirtualRows>
        {more > 0 && (
          <p className="kp-tree__more">{t('files:browser.moreMatches', { count: more })}</p>
        )}
      </div>
      <AnchoredFileHoverPopover hover={hover} side="left" />
      <DragOverlay dropAnimation={null}>{null}</DragOverlay>
    </DragDropProvider>
  )
}

function FilteredList({
  projectPath,
  sessionId,
  paths,
  truncated,
  query,
  openPath,
  changes,
  reviewCounts,
  onOpenFile,
}: {
  projectPath: string
  sessionId: string | null
  paths: string[]
  truncated: boolean
  query: string
  openPath: string | undefined
  changes: ReadonlyMap<string, ChangeStatus>
  reviewCounts: ReadonlyMap<string, number>
  onOpenFile?: () => void
}) {
  const { t } = useTranslation(['files', 'composer'])
  const typed = useDeferredValue(query)
  const hover = useAnchoredFileHover()
  const { matches, total } = useMemo(() => rankPaths(typed, paths, MENTION_LIMIT), [typed, paths])

  if (total === 0) {
    return (
      <div className="kp-tree">
        <TruncatedListNotice truncated={truncated} />
        <Message>{t('files:browser.noMatch', { query: typed.trim() })}</Message>
      </div>
    )
  }
  const more = total - matches.length

  const onDragStart = (event: DragStartEvent) => {
    const path = (event.operation.source?.data as { path?: string } | undefined)?.path
    if (!path) return
    startFileComposerDrag(
      { sessionId, projectPath, entries: [{ path, folder: false }] },
      event.operation.position.current,
    )
  }
  const onDragMove = (event: DragMoveEvent) => {
    moveFileComposerDrag(event.to ?? event.operation.position.current)
  }
  const onDragEnd = (event: DragEndEvent) => {
    finishFileComposerDrag(
      event.canceled,
      event.operation.position.current,
      (targetSessionId, targetProjectPath, entries) => {
        const missed = mentionPaths(targetSessionId, targetProjectPath, entries)
        if (missed === 'no-composer') toast(t('files:tree.noComposer'))
        else if (missed === 'full') toast(t('composer:attachments.limit'))
      },
    )
  }

  return (
    <DragDropProvider
      sensors={filteredSensors}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragEnd={onDragEnd}
    >
      <div className="kp-tree">
        <TruncatedListNotice truncated={truncated} />
        <VirtualRows count={matches.length} className="flex-1" roving onScrollTop={hover.clear}>
          {(i, tabIndex) => {
            const match = matches[i]!
            return (
              <FileRow
                key={match.path}
                projectPath={projectPath}
                match={match}
                selected={match.path === openPath}
                change={changes.get(match.path)}
                reviewCount={reviewCounts.get(match.path) ?? 0}
                tabIndex={tabIndex}
                onOpenFile={onOpenFile}
                onPointerEnter={(event) =>
                  hover.enter({
                    key: `${projectPath}\0${match.path}`,
                    element: event.currentTarget,
                    source: { kind: 'project', projectPath, path: match.path },
                    path: match.path,
                    onOpen: () => {
                      openFile(projectPath, match.path, null, PREVIEW)
                      onOpenFile?.()
                    },
                  })
                }
                onPointerLeave={hover.leave}
                onPointerDown={hover.clear}
              />
            )
          }}
        </VirtualRows>
        {more > 0 && (
          <p className="kp-tree__more">{t('files:browser.moreMatches', { count: more })}</p>
        )}
      </div>
      <AnchoredFileHoverPopover hover={hover} side="left" />
      <DragOverlay dropAnimation={null}>{null}</DragOverlay>
    </DragDropProvider>
  )
}

/** A file in a filtered list: draggable into the composer, with matched characters highlighted. */
function FileRow({
  projectPath,
  root,
  match,
  selected,
  change,
  reviewCount,
  tabIndex,
  onOpenFile,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
}: {
  projectPath: string
  /** Set in multi-folder projects to tag the row's owning folder and open against that root. */
  root?: WorkspaceRoot
  match: PathMatch | MultiRootPathMatch
  selected: boolean
  change: ChangeStatus | undefined
  reviewCount: number
  tabIndex: number | undefined
  onOpenFile?: () => void
  onPointerEnter?: (event: MouseEvent<HTMLButtonElement>) => void
  onPointerLeave?: () => void
  onPointerDown?: () => void
}) {
  const { path, positions } = match
  const targetRoot = root?.path
  const displayPath =
    root && !sameRepoPath(root.path, projectPath) ? `${root.label}/${path}` : undefined
  const { ref: dragRef } = useDraggable({
    id: `filtered:${targetRoot ?? ''}\0${path}`,
    data: { path, rootPath: targetRoot, displayPath },
  })
  const nameStart = path.lastIndexOf('/') + 1
  const name = path.slice(nameStart)
  const marked = new Set(positions)
  const folder = folderOf(path)
  return (
    <button
      ref={dragRef}
      type="button"
      tabIndex={tabIndex}
      aria-current={selected || undefined}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      onClick={() => {
        openFile(projectPath, path, null, { ...PREVIEW, ...(targetRoot && { root: targetRoot }) })
        onOpenFile?.()
      }}
      onDoubleClick={() => {
        openFile(projectPath, path, null, { ...KEPT, ...(targetRoot && { root: targetRoot }) })
        onOpenFile?.()
      }}
      style={{ paddingLeft: 8 }}
      className="kp-node"
    >
      <FileTypeIcon path={path} projectPath={targetRoot ?? projectPath} className="size-4" />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
        <TruncatedName text={name} className="max-w-full shrink-0 truncate text-primary">
          {[...name].map((char, i) =>
            marked.has(nameStart + i) ? <mark key={i}>{char}</mark> : char,
          )}
        </TruncatedName>
        {folder && <span className="min-w-0 truncate text-caption text-disabled">{folder}</span>}
      </span>
      {root && <span className="shrink-0 pl-2 text-caption text-disabled">{root.label}</span>}
      {reviewCount > 0 && <span className="kp-node__reviews">{reviewCount}</span>}
      {change && <ChangeBadge status={change} />}
    </button>
  )
}

type SearchState = RootFileSearchState<WorkspaceRoot>

function SearchResults({
  projectPath,
  roots,
  query,
  onOpenFile,
}: {
  projectPath: string
  roots: readonly WorkspaceRoot[]
  query: string
  onOpenFile?: () => void
}) {
  const { t } = useTranslation('files')
  const [state, setState] = useState<SearchState>({ status: 'idle' })
  const multiRoot = roots.length > 1
  const rootsKey = roots.map((r) => r.path).join('\0')
  const scopeKey = `${projectPath}\0${rootsKey}`

  useEffect(() => {
    if (!query) return
    let current = true
    const timer = setTimeout(() => {
      setState({ status: 'searching', query, scopeKey })
      if (!multiRoot) {
        const primary = roots[0]!
        host('files.search', { projectPath, query })
          .then((result) => {
            if (!current) return
            setState({
              status: 'done',
              query,
              scopeKey,
              result: mergeFileSearchResults([{ root: primary, result }]),
              partialError: false,
            })
          })
          .catch((error: unknown) => {
            if (current) {
              setState({ status: 'failed', query, scopeKey, error: errorMessage(error) })
            }
          })
        return
      }
      Promise.allSettled(
        roots.map(async (root) => ({
          root,
          result: await host('files.search', { projectPath: root.path, query }),
        })),
      ).then((settled) => {
        if (!current) return
        setState(resolveSettledFileSearch(query, settled, errorMessage, scopeKey))
      })
    }, SEARCH_DELAY_MS)
    return () => {
      current = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath, rootsKey, query])

  const view = useMemo(
    () => resolveFileSearchView(query, state, scopeKey),
    [query, state, scopeKey],
  )
  const truncationNotice = useMemo(() => resolveFileSearchTruncationNotice(view), [view])

  const rows = useMemo(() => {
    if (view.kind !== 'results') return []
    const out: (
      | { kind: 'file'; root: WorkspaceRoot; path: string }
      | { kind: 'line'; root: WorkspaceRoot; path: string; line: number; text: string }
    )[] = []
    let last = ''
    for (const match of view.matches) {
      const fileKey = `${match.root.path}\0${match.path}`
      if (fileKey !== last) out.push({ kind: 'file', root: match.root, path: match.path })
      last = fileKey
      out.push({ kind: 'line', ...match })
    }
    return out
  }, [view])

  if (view.kind === 'hint') return <Message>{t('browser.searchHint')}</Message>
  if (view.kind === 'failed') return <Message tone="error">{view.error}</Message>
  if (view.kind === 'searching') {
    return (
      <Message>
        <PaneSpinner />
        {t('browser.searching')}
      </Message>
    )
  }
  if (view.kind === 'empty') {
    if (truncationNotice === null && !view.partialError) {
      return <Message>{t('browser.noLine', { query })}</Message>
    }
    return (
      <div className="kp-tree">
        <Message>{t('browser.noLine', { query })}</Message>
        {truncationNotice !== null && (
          <p className="kp-tree__more">{t('browser.searchIncomplete')}</p>
        )}
        {view.partialError && <p className="kp-tree__more">{t('browser.partialSearchError')}</p>}
      </div>
    )
  }
  return (
    <div className="kp-tree">
      <VirtualRows count={rows.length} className="flex-1">
        {(i) => {
          const row = rows[i]!
          if (row.kind === 'file') {
            return (
              <div key={`f:${row.root.path}\0${row.path}`} className="kp-node__group">
                <FileTypeIcon path={row.path} projectPath={row.root.path} className="size-4" />
                <TruncatedName text={row.path} className="min-w-0 flex-1 truncate" />
                {multiRoot && (
                  <span className="shrink-0 pl-2 text-caption font-normal text-disabled">
                    {row.root.label}
                  </span>
                )}
              </div>
            )
          }
          return (
            <Row
              key={`l:${row.root.path}\0${row.path}:${row.line}`}
              title={row.text}
              onClick={() => {
                openFile(projectPath, row.path, row.line, { ...PREVIEW, root: row.root.path })
                onOpenFile?.()
              }}
              onDoubleClick={() => {
                openFile(projectPath, row.path, row.line, { ...KEPT, root: row.root.path })
                onOpenFile?.()
              }}
            >
              <span className="kp-node__line">{row.line}</span>
              <span className="kp-mono truncate text-caption text-secondary">
                <Highlight text={row.text.trim()} query={query} />
              </span>
            </Row>
          )
        }}
      </VirtualRows>
      {truncationNotice === 'limit' && (
        <p className="kp-tree__more">{t('browser.truncated', { count: view.matches.length })}</p>
      )}
      {truncationNotice === 'incomplete' && (
        <p className="kp-tree__more">{t('browser.searchIncomplete')}</p>
      )}
      {view.partialError && <p className="kp-tree__more">{t('browser.partialSearchError')}</p>}
    </div>
  )
}

function Highlight({ text, query }: { text: string; query: string }) {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-xs bg-mark text-primary">{text.slice(at, at + query.length)}</mark>
      {text.slice(at + query.length)}
    </>
  )
}

function Row({
  depth = 0,
  folder = false,
  selected = false,
  title,
  tabIndex,
  treeItem = false,
  onClick,
  onDoubleClick,
  children,
  ...aria
}: {
  depth?: number
  folder?: boolean
  selected?: boolean
  title: string
  tabIndex?: number
  treeItem?: boolean
  onClick: () => void
  onDoubleClick?: () => void
  children: ReactNode
  'aria-expanded'?: boolean
}) {
  return (
    <button
      type="button"
      title={title}
      tabIndex={tabIndex}
      onClick={onClick}
      onDoubleClick={onDoubleClick}
      {...aria}
      {...(treeItem && { role: 'treeitem', 'aria-level': depth + 1, 'aria-selected': selected })}
      style={{ paddingLeft: 8 + depth * 14 }}
      aria-current={selected || undefined}
      className={folder ? 'kp-node kp-node--dir' : 'kp-node'}
    >
      {folder && (
        <span className="kp-node__chev">
          <PaneIcon icon={ArrowRight01Icon} size={12} />
        </span>
      )}
      {children}
    </button>
  )
}

function Message({ tone = 'muted', children }: { tone?: 'muted' | 'error'; children: ReactNode }) {
  return (
    <p className="kp-tree__note" data-tone={tone}>
      {children}
    </p>
  )
}

function LoadingRows() {
  return (
    <div className="flex flex-col gap-2 p-3">
      <Skeleton className="h-3.5 w-3/4" />
      <Skeleton className="h-3.5 w-1/2" />
      <Skeleton className="h-3.5 w-2/3" />
      <Skeleton className="h-3.5 w-3/5" />
    </div>
  )
}
