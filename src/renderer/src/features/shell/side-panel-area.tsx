import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { flushSync } from 'react-dom'
import { SidebarRightIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  useDefaultLayout,
  useGroupRef,
  usePanelRef,
  type Layout,
  type LayoutChangedMeta,
} from 'react-resizable-panels'
import {
  lazyPart,
  lazySoon,
  useReadyValue,
  type LazyPartHandle,
} from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { onAppEvent } from '@renderer/app/events'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { useToastArea } from '@renderer/components/ui/toast'
import { SplitRestingContext } from '@renderer/features/split/pane-context'
import { terminalFolderOptions } from '@renderer/features/terminal/terminal-folders'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { hostOfPath } from '@renderer/lib/host-paths'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { ownSession } from '@renderer/lib/window-role'
import { notePanel } from '@renderer/stores/files'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  PreviewFloatingChatContext,
  resolvePreviewChatSession,
  usePreviewChatStore,
} from '@renderer/stores/preview-chat'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSideWindow } from '@renderer/stores/sides'
import {
  createTerminal,
  finishTerminalLoad,
  loadTerminals,
  trackTerminalOpen,
} from '@renderer/stores/terminals'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { panelProjectOwner } from '@renderer/stores/panel-owner'
import {
  botOfPanel,
  isNewSessionPanel,
  keepSidePanelOpen,
  newSessionPanelHost,
  panelBrowserSession,
  panelSession,
  shownDoc,
  SIDE_NOTICE_KEY,
  type SidePane,
  type TerminalPlacement,
  toggleTerminal,
  useViewStore,
  visibleSidePane,
} from '@renderer/stores/view'
import { artifactKind, type ArtifactKind } from '@renderer/features/artifacts/model'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useNarrowWindow, usePhoneWindow } from './narrow'
import { OverlayBoundaryContext } from './overlay-boundary'
import { RowEndContext } from './corner'
import { SHEET, SHEET_HEAD, SHEET_PANEL, sheetHeadRef } from './sheet'
import { beginShellResize, createShellResizeDeferrer } from './shell-resize'
import {
  buildSidePanelLayout,
  clampRightPanelContentPx,
  computeRightPanelDragPx,
  SIDE_PANEL_KEY_STEP_LARGE_PX,
  SIDE_PANEL_KEY_STEP_PX,
} from './side-panel-resize'
import {
  clearPaneGlideDom,
  finishPaneGlideState,
  initialPaneGlideState,
  nextPaneGlideState,
  preparePaneGlideDom,
  readPaneGlidePosition,
  SIDE_PANEL_GLIDE_MS,
  type PaneGlidePosition,
} from './side-panel-glide'
import { createEdgeMotion, edgePlace, type EdgePlace } from './side-panel-fold'
import { PaneBody, PaneEmpty, PaneIcon } from './panel-button'
import { SURFACE_ICON } from './surface-icons'

const SurfaceTabs = lazySoon(() =>
  import('./surface-tabs').then((module) => ({ default: module.SurfaceTabs })),
)
const SurfacesPane = lazySoon(() =>
  import('./surfaces-pane').then((module) => ({ default: module.SurfacesPane })),
)

const TerminalBottomDock = lazyPart(() =>
  import('@renderer/features/terminal/terminal-bottom-dock').then((module) => ({
    default: module.TerminalBottomDock,
  })),
)
const TerminalPanel = lazyPart(() =>
  import('@renderer/features/terminal/terminal-panel').then((module) => ({
    default: module.TerminalPanel,
  })),
)
const FilesPanel = lazyPart(() => import('@renderer/features/files/files-panel'))
const DocPane = lazyPart(() => import('@renderer/features/files/doc-pane'))
const PreviewFloatingChat = lazyPart(() =>
  import('@renderer/features/files/preview-floating-chat').then((module) => ({
    default: module.PreviewFloatingChat,
  })),
)
const ArtifactViewer = lazyPart(() => import('@renderer/features/artifacts/artifact-viewer'))
const DevicesPane = lazyPart(() => import('@renderer/features/devices/devices-pane'))
const ComputerPane = lazyPart(() => import('@renderer/features/computer/computer-pane'))
const RequestsPane = lazyPart(() => import('@renderer/features/requests/requests-pane'))
const BoardPane = lazyPart(() => import('@renderer/features/board/board-pane'))
const SwarmPane = lazyPart(() => import('@renderer/features/swarm/swarm-pane'))
const GitPane = lazyPart(() => import('@renderer/features/git/pane/git-pane'))
const ArtifactsListPane = lazyPart(() => import('@renderer/features/artifacts/side-list'))
const PluginPane = lazyPart(() => import('@renderer/features/plugin-views/plugin-pane'))
const SideChatPane = lazyPart(() => import('@renderer/features/side-window/side-chat-pane'))
const BrowserPane = lazyPart(() =>
  import('@renderer/features/browser/browser-pane').then((module) => ({
    default: module.BrowserPane,
  })),
)

function sidePaneLazyPart(
  pane: SidePane | undefined,
  panel: string | null,
  projectPath: string | null,
): LazyPartHandle | null {
  if (!pane || !panel) return null
  const hasSession = panelSession(panel) !== null
  switch (pane) {
    case 'terminal':
      return projectPath ? TerminalPanel : null
    case 'files':
    case 'file':
      return projectPath ? FilesPanel : null
    case 'diff':
      return projectPath ? DocPane : null
    case 'git':
      return projectPath ? GitPane : null
    case 'browser':
      return BrowserPane
    case 'devices':
      return hasSession ? DevicesPane : null
    case 'surfaces':
      return SurfacesPane
    case 'computer':
      return hasSession ? ComputerPane : null
    case 'requests':
      return hasSession ? RequestsPane : null
    case 'board':
      return hasSession || projectPath ? BoardPane : null
    case 'swarm':
      return hasSession ? SwarmPane : null
    case 'artifacts':
      return ArtifactsListPane
    case 'plugin':
      return PluginPane
    case 'side':
      return hasSession ? SideChatPane : null
    case 'artifact':
      return ArtifactViewer
    default:
      return null
  }
}

// Stable kebab-case `data-kettu-pane` value for every side-panel pane kind.
const SIDE_PANE_ATTR: Record<SidePane, string> = {
  terminal: 'terminal',
  files: 'files',
  file: 'files',
  diff: 'diff',
  git: 'git',
  browser: 'browser',
  devices: 'devices',
  surfaces: 'surfaces',
  computer: 'computer',
  requests: 'requests',
  artifacts: 'artifacts',
  artifact: 'artifact',
  plugin: 'plugin',
  board: 'board',
  swarm: 'swarm',
  side: 'side-chat',
}

// The content and the panel share one minimum width.
const MIN_WIDTH = 360
/** How long the content takes to be back in full once the drag that faded it ends. */
const UNFADE_MS = 150
// Latest measured pane area width; kept outside React state because it is only read when opening
// an artifact panel and must not re-render the whole workspace on every resize frame.
let lastAreaWidth = 0
// The panel keeps one width whatever tab it shows.
const PANEL = { id: 'side-panel', defaultSize: '480px', minSize: MIN_WIDTH } as const
// An artifact opens the panel at the width tier its kind reads at: the middle one for a canvas, a
// deck or a web page, whose page list, slides and laid-out pages want the room; a document reads
// narrow. Only while the content beside it keeps room to read.
const ARTIFACT_PANEL: Record<ArtifactKind, number | null> = {
  canvas: 648,
  slides: 648,
  web: 648,
  document: null,
  sheet: 648,
  diagram: 648,
}
// The Swarm lanes + board view opens at 640px by default when room allows.
const SWARM_PANEL_WIDTH = 640
const CONTENT_ROOM = 560

/**
 * The pane the side panel holds and how it moves. Opening or closing glides the pane on the
 * compositor; a closed pane stays until its glide ends. Switching panes or sessions, dragging and
 * resizing the window do not glide.
 */
function usePaneGlide(
  panel: string | null,
  projectPath: string | null,
  pane: SidePane | undefined,
  placement: TerminalPlacement,
  maximized: boolean,
  phone: boolean,
) {
  const [state, setState] = useState(() => ({
    glide: initialPaneGlideState(panel, pane, placement, maximized),
    projectPath,
  }))
  const currentHeldPanel = state.glide.heldPanel
  const currentHeldProjectPath = currentHeldPanel === panel ? projectPath : state.projectPath
  const heldRemote =
    currentHeldProjectPath !== null
      ? hostOfPath(currentHeldProjectPath) !== null
      : currentHeldPanel !== null &&
        isNewSessionPanel(currentHeldPanel) &&
        newSessionPanelHost(currentHeldPanel) !== null
  const heldTerminalAllowed = useTerminalAllowed(currentHeldProjectPath)
  const heldSessionId = currentHeldPanel ? panelSession(currentHeldPanel) : null
  const heldBotMain = useSessionsStore(
    (s) =>
      (currentHeldPanel ? botOfPanel(currentHeldPanel) !== null : false) ||
      (heldSessionId ? s.byId[heldSessionId]?.origin === 'bot_main' : false),
  )
  const heldPanelClosed = useViewStore((s) =>
    currentHeldPanel && currentHeldPanel !== panel
      ? visibleSidePane(s, currentHeldPanel, {
          remote: heldRemote,
          terminalAllowed: heldTerminalAllowed,
          phone,
          botMain: heldBotMain,
        }) === undefined
      : false,
  )
  const nextGlide = nextPaneGlideState(state.glide, {
    panel,
    pane,
    placement,
    maximized,
    reducedMotion: prefersReducedMotion(),
    heldPanelClosed,
  })
  const nextProjectPath = nextGlide.heldPanel === panel ? projectPath : state.projectPath
  if (nextGlide !== state.glide || nextProjectPath !== state.projectPath) {
    setState({ glide: nextGlide, projectPath: nextProjectPath })
  }
  const { held, heldPanel, glide, wasMaximized } = nextGlide
  const cancelGlide = useCallback(() => {
    setState((current) => {
      const finished = finishPaneGlideState(current.glide)
      return finished === current.glide ? current : { ...current, glide: finished }
    })
  }, [])
  useEffect(() => {
    if (!glide) return
    const timer = setTimeout(() => {
      setState((current) => {
        const finished = finishPaneGlideState(current.glide)
        return finished === current.glide ? current : { ...current, glide: finished }
      })
    }, SIDE_PANEL_GLIDE_MS)
    return () => clearTimeout(timer)
  }, [glide])
  return {
    held,
    heldPanel,
    heldProjectPath: nextProjectPath,
    glide,
    wasMaximized,
    cancelGlide,
  }
}

/**
 * The main area with the side panel on its right: its session's, or New session's in its project
 * (or in split view, a retained unfocused pane's panel while the focused pane has none), with one
 * row of tabs for everything open there. Opening or closing it glides the content's edge as App
 * Shell's work area does. Maximized, the panel covers the whole area while the layout underneath
 * keeps its sizes. Dragging the edge past the content's minimum folds the content away and
 * maximizes the panel.
 */
export function SidePanelArea({
  projectPath,
  panel,
  focusedProjectPath,
  focusedPanel,
  children,
}: {
  projectPath: string | null
  /** Active side panel key (session id, task/bot panel, or New session draft panel). */
  panel: string | null
  /** Focused pane's working folder when different from a retained split side panel's folder. */
  focusedProjectPath?: string | null
  /** Focused pane's panel key when different from a retained split side panel. */
  focusedPanel?: string | null
  children: ReactNode
}) {
  const dockPanel = focusedPanel !== undefined ? focusedPanel : panel
  const dockProjectPath = focusedProjectPath !== undefined ? focusedProjectPath : projectPath
  const remote =
    projectPath !== null
      ? hostOfPath(projectPath) !== null
      : panel !== null && isNewSessionPanel(panel) && newSessionPanelHost(panel) !== null
  const terminal = useTerminalAllowed(projectPath)
  const dockTerminal = useTerminalAllowed(dockProjectPath)
  useEffect(() => {
    if (panel && projectPath) notePanel(panel, projectPath)
  }, [panel, projectPath])
  useEffect(() => {
    if (dockPanel && dockPanel !== panel && dockProjectPath) notePanel(dockPanel, dockProjectPath)
  }, [dockPanel, dockProjectPath, panel])
  // Narrow windows (< 760 px) and phones have no room for two 360 px panes side by side, so an
  // open side panel overlays the main area instead of squeezing or clipping either column.
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const compactPane = phone || narrow
  const rawPlacement = useViewStore((s) => s.terminalPlacement)
  const placement: TerminalPlacement = phone ? 'side' : rawPlacement
  const panelSessionId = panel ? panelSession(panel) : null
  const panelBotMain = useSessionsStore(
    (s) =>
      (panel ? botOfPanel(panel) !== null : false) ||
      (panelSessionId ? s.byId[panelSessionId]?.origin === 'bot_main' : false),
  )
  // Another host's project has its files, its artifacts and this computer's browser through its
  // connection, and its terminal while the host allows it.
  const rawPane = useViewStore((s) =>
    visibleSidePane(s, panel, { remote, terminalAllowed: terminal, phone, botMain: panelBotMain }),
  )
  // Hold the previous tab on the same open panel while a lazy pane chunk loads so first tab
  // switches never flash a blank panel body; opening from closed still starts its glide at once.
  const paneTarget = useMemo(() => ({ panel, pane: rawPane }), [panel, rawPane])
  const readyPaneTarget = useReadyValue(paneTarget, sidePaneLazyPart(rawPane, panel, projectPath), {
    canHold: (previous, next) => previous.panel === next.panel && previous.pane !== undefined,
  })
  const pane = readyPaneTarget.pane
  const bottomOpen = useViewStore(
    (s) =>
      placement === 'bottom' &&
      !!dockPanel &&
      !!dockProjectPath &&
      dockTerminal &&
      s.bottomTerminalOpen[dockPanel] === true,
  )
  const sidePaneMaximized = useViewStore((s) => s.sidePaneMaximized)
  const maximized = (sidePaneMaximized || compactPane) && !!pane
  const terminalPanel = placement === 'bottom' ? dockPanel : panel
  const terminalProjectPath = placement === 'bottom' ? dockProjectPath : projectPath
  const terminalOpen = placement === 'bottom' ? bottomOpen : pane === 'terminal'
  const { held, heldPanel, heldProjectPath, glide, wasMaximized, cancelGlide } = usePaneGlide(
    panel,
    projectPath,
    pane,
    placement,
    maximized,
    phone,
  )
  const gitMaximized =
    (sidePaneMaximized || (glide === 'close' && wasMaximized)) && !phone && !!held
  const renderPanel = heldPanel
  const renderProjectPath = heldProjectPath
  // The user's use of the panel, its menus or its edge, which an agent's terminal then never closes.
  const touched = () => {
    if (renderPanel) keepSidePanelOpen(renderPanel)
  }
  const doc = useViewStore((s) => shownDoc(s, renderPanel))
  const renderSessionId = renderPanel ? panelSession(renderPanel) : null
  const cannotAskInPanel = useSideWindow(
    renderSessionId ?? '',
    (window) => window.cannotAskHome === 'panel',
  )
  const artifactId = doc?.kind === 'artifact' ? doc.id : undefined
  const artifactWidth = useArtifactsStore((s) => {
    const shown = artifactId ? s.list?.find((a) => a.id === artifactId) : undefined
    return shown ? ARTIFACT_PANEL[artifactKind(shown)] : null
  })
  const desiredWidth = held === 'swarm' ? SWARM_PANEL_WIDTH : artifactWidth
  const minContentRoom = held === 'swarm' ? MIN_WIDTH : CONTENT_ROOM
  const fits =
    desiredWidth !== null && (lastAreaWidth === 0 || lastAreaWidth - desiredWidth >= minContentRoom)
  const openSize = fits ? `${desiredWidth}px` : PANEL.defaultSize
  // Taken once as the panel opens; what it shows next keeps the width it has.
  const [opensAt, setOpensAt] = useState({ open: !!held, size: openSize })
  if (opensAt.open !== !!held) {
    setOpensAt({ open: !!held, size: held ? openSize : opensAt.size })
  }
  const layout = useDefaultLayout({
    id: ownSession() ? 'own-window-side-panel' : 'side-panel',
    panelIds: held ? ['content', PANEL.id] : ['content'],
    storage: layoutStorage,
    onlySaveAfterUserInteractions: true,
  })
  const groupRef = useGroupRef()
  const areaRef = useRef<HTMLDivElement>(null)
  // Behind a page, the area's size says nothing and toasts are the page's.
  const resting = useContext(SplitRestingContext)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || resting) return
    const syncWidth = () => {
      const next = Math.round(area.clientWidth)
      if (next > 0) lastAreaWidth = next
    }
    const resizeDefer = createShellResizeDeferrer(area, syncWidth)
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) lastAreaWidth = Math.round(entry.contentRect.width)
    })
    observer.observe(area)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [resting])
  const contentRef = usePanelRef()
  const contentBox = useRef<HTMLDivElement>(null)
  const sidePanelBox = useRef<HTMLDivElement>(null)
  const paneShellRef = useRef<HTMLDivElement>(null)
  const mainColRef = useRef<HTMLDivElement>(null)
  const [mainCol, setMainCol] = useState<HTMLDivElement | null>(null)
  const setMainColElement = useCallback((node: HTMLDivElement | null) => {
    mainColRef.current = node
    setMainCol(node)
  }, [])
  const paneRef = usePanelRef()
  // The layout before the drag that folds the content, which Restore brings back.
  const settled = useRef<Layout | null>(null)
  const [folded, setFolded] = useState(false)
  const foldedRef = useRef(false)
  // Live flexGrow ratios while the outer divider is dragged so mid-drag re-renders never snap back.
  const liveDragLayoutRef = useRef<Layout | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const resizerRef = useRef<HTMLDivElement>(null)
  useEffect(() => () => dragCleanupRef.current?.(), [])
  useEffect(() => {
    if (!held || maximized) dragCleanupRef.current?.()
  }, [held, maximized])
  useLayoutEffect(() => {
    const live = liveDragLayoutRef.current
    if (!live) return
    if (contentBox.current && live.content !== undefined) {
      contentBox.current.style.flexGrow = String(live.content)
    }
    if (sidePanelBox.current && live[PANEL.id] !== undefined) {
      sidePanelBox.current.style.flexGrow = String(live[PANEL.id])
    }
  })
  const floatingChatSessionId = resolvePreviewChatSession(renderPanel, held, maximized || folded)
  const floatingChatSessionExists = useSessionsStore((s) =>
    floatingChatSessionId ? !!s.byId[floatingChatSessionId] : false,
  )
  const floatingChatActive =
    !!floatingChatSessionId && floatingChatSessionExists && glide !== 'close'
  const floatingChatMode = usePreviewChatStore((s) =>
    renderPanel ? (s.modeByPanel[renderPanel] ?? 'collapsed') : 'collapsed',
  )
  const floatingChatHost = useMemo(
    () => ({
      active: floatingChatActive,
      panel: floatingChatActive ? renderPanel : null,
      sessionId: floatingChatActive ? floatingChatSessionId : null,
    }),
    [floatingChatActive, renderPanel, floatingChatSessionId],
  )
  const overlayGlide = maximized || compactPane || folded || (glide === 'close' && wasMaximized)
  const interruptedGlide = useRef<PaneGlidePosition | null>(null)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || !glide) {
      interruptedGlide.current = null
      clearPaneGlideDom(area)
      return
    }
    const sideEl = sidePanelBox.current
    const paneEl = paneShellRef.current
    const interrupted = interruptedGlide.current
    interruptedGlide.current = null
    // The group gives a panel that has just mounted its size in a render of its own, which follows
    // this effect and comes before the paint: measured here, the panel is a few pixels wide.
    let live = true
    queueMicrotask(() => {
      if (!live) return
      preparePaneGlideDom({
        area,
        content: contentBox.current,
        sidePanel: sideEl,
        glide,
        overlay: overlayGlide,
        gapPx: Number.parseFloat(getComputedStyle(area).getPropertyValue('--sheet-gap')) || 8,
        interrupted,
      })
    })
    return () => {
      live = false
      interruptedGlide.current = readPaneGlidePosition(area, sideEl, paneEl, glide)
      clearPaneGlideDom(area)
    }
  }, [glide, overlayGlide])
  // Toasts centre over the content, clear of the pane's native page; once the pane covers the
  // area they centre over all of it.
  useToastArea('content', contentBox, !maximized && !folded && !resting)
  // Layout changes made here wait a frame, out of the library's own callback.
  const onLayoutChanged = (next: Layout, meta: LayoutChangedMeta) => {
    if (liveDragLayoutRef.current) return
    const collapsed = contentRef.current?.isCollapsed() ?? false
    if (foldedRef.current !== collapsed) {
      foldedRef.current = collapsed
      setFolded(collapsed)
    }
    if (!collapsed) {
      settled.current = next
      layout.onLayoutChanged(next, meta)
      return
    }
    if (meta.isUserInteraction) {
      const back = settled.current
      useViewStore.setState({ sidePaneMaximized: true })
      requestAnimationFrame(() => {
        if (back) groupRef.current?.setLayout(back)
        else contentRef.current?.expand()
      })
      return
    }
    // A narrower window folds it too. While both still fit, the pane gives way instead; otherwise
    // it unfolds once the window grows again.
    requestAnimationFrame(() => {
      if ((paneRef.current?.getSize().inPixels ?? 0) >= MIN_WIDTH * 2) {
        contentRef.current?.resize(MIN_WIDTH)
      }
    })
  }

  // Direct synchronous DOM resize on the outer divider, mirroring AppShell's sidebar resizer:
  // marks `.ui-as-app[data-resizing]` synchronously so the conversation's ResizeObservers defer
  // until release while what the panel shows follows every step, and commits to
  // react-resizable-panels + storage once without per-frame rAF or ARIA-attribute lag.
  const onResizerPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || maximized) return
    if (glide) cancelGlide()
    dragCleanupRef.current?.()
    const area = areaRef.current
    const contentEl = contentBox.current
    const sideEl = sidePanelBox.current
    const handle = resizerRef.current ?? event.currentTarget
    if (!area || !contentEl || !sideEl) return

    const areaRect = area.getBoundingClientRect()
    const scale = area.offsetWidth > 0 && areaRect.width > 0 ? areaRect.width / area.offsetWidth : 1
    const startContentW = contentEl.offsetWidth
    const startSideW = sideEl.offsetWidth
    const available = startContentW + startSideW
    if (available <= 0) return

    event.preventDefault()
    event.stopPropagation()
    handle.setPointerCapture?.(event.pointerId)

    const fallbackStart = buildSidePanelLayout(startContentW, available, PANEL.id)
    const currentGroupLayout = groupRef.current?.getLayout()
    const startLayout: Layout =
      currentGroupLayout &&
      currentGroupLayout.content !== undefined &&
      currentGroupLayout[PANEL.id] !== undefined
        ? currentGroupLayout
        : fallbackStart
    const preDragSettled =
      settled.current ?? (!contentRef.current?.isCollapsed() ? startLayout : null)
    const startFolded = startContentW === 0
    const startX = event.clientX
    const pointerId = event.pointerId

    const releaseShellResize = beginShellResize(area)
    handle.setAttribute('data-dragging', '')

    let lastAppliedContentPx = startContentW
    let lastAppliedLayout: Layout = startLayout
    let moved = false
    let released = false
    let finished = false

    const applyPreview = ({ contentPx, opacity }: EdgePlace): void => {
      const mainEl = mainColRef.current
      if (mainEl) mainEl.style.opacity = opacity < 1 ? String(opacity) : ''
      if (contentPx === lastAppliedContentPx) return
      moved = true
      lastAppliedContentPx = contentPx
      // Narrower than its minimum only on its way in or out, when it holds that width.
      const folding = contentPx < MIN_WIDTH
      area.toggleAttribute('data-folding', folding)
      if (mainEl) mainEl.style.width = folding ? `${MIN_WIDTH}px` : ''
      const nextLayout = buildSidePanelLayout(contentPx, available, PANEL.id)
      lastAppliedLayout = nextLayout
      liveDragLayoutRef.current = nextLayout
      contentEl.style.flexGrow = String(nextLayout.content)
      sideEl.style.flexGrow = String(nextLayout[PANEL.id])
      const nextFolded = contentPx === 0
      if (nextFolded !== foldedRef.current) {
        foldedRef.current = nextFolded
        setFolded(nextFolded)
      }
    }

    const edge = createEdgeMotion(
      { contentPx: startContentW, opacity: startFolded ? 0 : 1 },
      prefersReducedMotion(),
      applyPreview,
    )

    const letGo = (): void => {
      if (released) return
      released = true
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('keydown', onEscape, true)
      if (handle.hasPointerCapture?.(pointerId)) {
        handle.releasePointerCapture?.(pointerId)
      }
      handle.removeAttribute('data-dragging')
    }

    const finish = (commit: boolean): void => {
      if (finished) return
      finished = true
      letGo()
      edge.stop()
      dragCleanupRef.current = null
      liveDragLayoutRef.current = null
      area.removeAttribute('data-folding')
      const mainEl = mainColRef.current
      if (mainEl) {
        const faded = mainEl.style.opacity
        mainEl.style.opacity = ''
        mainEl.style.width = ''
        if (faded && lastAppliedContentPx !== 0 && !prefersReducedMotion()) {
          mainEl.animate({ opacity: [faded, '1'] }, { duration: UNFADE_MS, easing: 'ease-out' })
        }
      }

      if (commit && moved) {
        if (lastAppliedContentPx === 0) {
          const restoreLayout = preDragSettled ?? startLayout
          settled.current = restoreLayout
          contentEl.style.flexGrow = String(restoreLayout.content ?? '')
          sideEl.style.flexGrow = String(restoreLayout[PANEL.id] ?? '')
          handle.setAttribute('aria-valuenow', String(restoreLayout.content ?? ''))
          groupRef.current?.setLayout(restoreLayout)
          // In one go, also from the last frame of the fold: the layout is back under the panel.
          flushSync(() => {
            foldedRef.current = false
            setFolded(false)
            useViewStore.setState({ sidePaneMaximized: true })
          })
        } else if (lastAppliedContentPx !== startContentW) {
          const applied = groupRef.current?.setLayout(lastAppliedLayout) ?? lastAppliedLayout
          contentEl.style.flexGrow = String(applied.content ?? '')
          sideEl.style.flexGrow = String(applied[PANEL.id] ?? '')
          handle.setAttribute('aria-valuenow', String(applied.content ?? ''))
          settled.current = applied
          layout.onLayoutChanged(applied, {
            isUserInteraction: true,
            requestedLayout: lastAppliedLayout,
          })
        } else {
          contentEl.style.flexGrow = String(startLayout.content ?? '')
          sideEl.style.flexGrow = String(startLayout[PANEL.id] ?? '')
          handle.setAttribute('aria-valuenow', String(startLayout.content ?? ''))
        }
      } else if (!commit && moved) {
        contentEl.style.flexGrow = String(startLayout.content ?? '')
        sideEl.style.flexGrow = String(startLayout[PANEL.id] ?? '')
        handle.setAttribute('aria-valuenow', String(startLayout.content ?? ''))
        if (foldedRef.current !== startFolded) {
          foldedRef.current = startFolded
          setFolded(startFolded)
        }
      }

      releaseShellResize()
    }

    const onMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.buttons === 0) {
        onUp()
        return
      }
      const delta = (moveEvent.clientX - startX) / scale
      const nextPx = computeRightPanelDragPx(startContentW, delta, available, MIN_WIDTH)
      edge.to(edgePlace(startContentW + delta, nextPx, MIN_WIDTH))
    }

    // Let go of while it folds, the content is folded once it is out of view.
    const onUp = () => {
      letGo()
      edge.whenAtRest(() => finish(true))
    }
    const onCancel = () => finish(false)
    const onEscape = (keyEvent: KeyboardEvent) => {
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

  const onResizerDoubleClick = () => {
    if (maximized) return
    if (glide) cancelGlide()
    const pane = paneRef.current
    const group = groupRef.current
    if (!pane || !group) return
    pane.resize(opensAt.size)
    const next = group.getLayout()
    if (next.content !== undefined && next[PANEL.id] !== undefined) {
      settled.current = next
      layout.onLayoutChanged(next, { isUserInteraction: true, requestedLayout: next })
    }
  }

  const onResizerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (maximized || event.defaultPrevented) return
    const group = groupRef.current
    const contentEl = contentBox.current
    const sideEl = sidePanelBox.current
    if (!group || !contentEl || !sideEl) return
    const currentContentW = contentEl.offsetWidth
    const currentSideW = sideEl.offsetWidth
    const available = currentContentW + currentSideW
    if (available <= 0) return

    const stepPx = event.shiftKey ? SIDE_PANEL_KEY_STEP_LARGE_PX : SIDE_PANEL_KEY_STEP_PX
    let desiredContentPx: number | null = null
    if (event.key === 'ArrowLeft') {
      desiredContentPx = currentContentW - stepPx
    } else if (event.key === 'ArrowRight') {
      desiredContentPx = currentContentW + stepPx
    } else if (event.key === 'Home') {
      desiredContentPx = MIN_WIDTH
    } else if (event.key === 'End') {
      desiredContentPx = available - MIN_WIDTH
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (glide) cancelGlide()
      const back = settled.current ?? group.getLayout()
      if (back.content !== undefined && back[PANEL.id] !== undefined) {
        settled.current = back
      }
      useViewStore.setState({ sidePaneMaximized: true })
      return
    }
    if (desiredContentPx === null) return

    event.preventDefault()
    if (glide) cancelGlide()
    const clamped = clampRightPanelContentPx(desiredContentPx, available, MIN_WIDTH)
    if (clamped === null || clamped === currentContentW) return
    const nextLayout = buildSidePanelLayout(clamped, available, PANEL.id)
    const applied = group.setLayout(nextLayout)
    settled.current = applied
    layout.onLayoutChanged(applied, { isUserInteraction: true, requestedLayout: nextLayout })
  }
  const previous = useRef({ panel: terminalPanel ?? '', open: terminalOpen })
  // Stays set for a second run of one open, so that run still starts a tab instead of closing.
  const opening = useRef(false)

  // Opening the terminals in a panel without any starts one. One already shown, restored or
  // reached by switching sessions, gives way once the list comes back empty. A list that fails, or
  // that finishes after the panel or pane changed, leaves the pane as it is.
  useEffect(() => {
    const now = { panel: terminalPanel ?? '', open: terminalOpen }
    const tracked = trackTerminalOpen(previous.current, now, opening.current)
    opening.current = tracked.opening
    previous.current = now
    if (!terminalOpen || !terminalPanel || !terminalProjectPath) return
    let stale = false
    const sessionId = panelSession(terminalPanel)
    const extraRoots = sessionId
      ? [
          ...new Set(
            terminalFolderOptions(
              terminalProjectPath,
              useProjectsStore.getState().projects,
              panelProjectOwner(terminalPanel),
            )
              .map((option) => option.targetProjectPath)
              .filter((target) => target !== terminalProjectPath),
          ),
        ]
      : []
    void Promise.all([
      loadTerminals(terminalProjectPath, terminalPanel),
      ...extraRoots.map((root) => loadTerminals(root)),
    ]).then(([loaded]) => {
      finishTerminalLoad(terminalProjectPath, terminalPanel, {
        explicitOpen: tracked.explicitOpen,
        stale,
        loaded,
      })
    })
    return () => {
      stale = true
    }
  }, [terminalProjectPath, terminalPanel, terminalOpen])

  // Whatever the side panel shows, its row lists the terminals the session still has while docked
  // on the side without spawning the local terminal host when no terminals are running yet.
  const listed = placement === 'side' && !!pane && pane !== 'terminal' && terminal && !!projectPath
  useEffect(() => {
    if (!listed || !panel || !projectPath) return
    void loadTerminals(projectPath, undefined, { onlyIfRunning: true })
    if (panelSession(panel)) {
      const extraRoots = [
        ...new Set(
          terminalFolderOptions(
            projectPath,
            useProjectsStore.getState().projects,
            panelProjectOwner(panel),
          )
            .map((option) => option.targetProjectPath)
            .filter((target) => target !== projectPath),
        ),
      ]
      for (const root of extraRoots) void loadTerminals(root, undefined, { onlyIfRunning: true })
    }
  }, [projectPath, panel, listed])

  useEffect(
    () =>
      onAppEvent((event) => {
        const resolveTarget = (requested?: string | null) => {
          if (requested) {
            if (requested === dockPanel && dockTerminal && dockProjectPath) {
              return { panel: dockPanel, projectPath: dockProjectPath }
            }
            if (requested === panel && terminal && projectPath) {
              return { panel, projectPath }
            }
            return null
          }
          if (dockPanel && dockTerminal && dockProjectPath) {
            return { panel: dockPanel, projectPath: dockProjectPath }
          }
          if (panel && terminal && projectPath) return { panel, projectPath }
          return null
        }

        if (event.kind === 'new-terminal') {
          const target = resolveTarget(event.panel)
          if (!target) return
          toggleTerminal(target.panel, true)
          void createTerminal(target.projectPath, target.panel)
        } else if (event.kind === 'run-in-terminal') {
          const target = resolveTarget(event.panel)
          if (!target) return
          toggleTerminal(target.panel, true)
          void createTerminal(target.projectPath, target.panel, undefined, {
            text: event.command,
            run: false,
          })
        } else if (event.kind === 'open-terminal') {
          const target = resolveTarget(event.panel)
          if (!target) return
          toggleTerminal(target.panel, true)
          const targetProject = event.projectPath ?? target.projectPath
          void createTerminal(
            targetProject,
            target.panel,
            undefined,
            event.folder ? { folder: event.folder } : undefined,
          )
        } else if (event.kind === 'sign-in-terminal') {
          const target = resolveTarget(event.panel)
          if (!target) return
          toggleTerminal(target.panel, true)
          void createTerminal(target.projectPath, target.panel, undefined, {
            text: event.command,
            run: true,
            signInAgent: event.agentId,
          })
        }
      }),
    [projectPath, panel, terminal, dockProjectPath, dockPanel, dockTerminal],
  )

  return (
    <ResizablePanelGroup
      orientation="horizontal"
      disabled
      disableCursor
      groupRef={groupRef}
      elementRef={areaRef}
      defaultLayout={layout.defaultLayout}
      onLayoutChanged={onLayoutChanged}
      className="kettu-pane-area relative"
      data-glide={glide ?? undefined}
      style={SHEET_PANEL}
    >
      <ResizablePanel
        id="content"
        panelRef={contentRef}
        elementRef={contentBox}
        minSize={MIN_WIDTH}
        collapsible
        className="min-w-0"
        style={SHEET_PANEL}
      >
        {/* Under the maximized panel, or folded away, the content keeps its state but is not
            rendered, and its sheet's edge gives way to the panel's. */}
        <div
          ref={setMainColElement}
          inert={maximized || folded}
          className={cn('kp-main-col', (maximized || folded) && '[content-visibility:hidden]')}
        >
          {/* 右侧面板展开且主列可见时，向主列内的悬停预览提供边界约束，避免越过中缝覆盖浏览器原生视图。 */}
          <OverlayBoundaryContext value={held && !maximized && !folded ? mainCol : null}>
            {/* A closing glide lays the content out at full width from its first frame, so it holds
                the title row's end while the panel still slides away. */}
            <RowEndContext value={!held || glide === 'close'}>
              <div className="kp-main-col__body">{children}</div>
            </RowEndContext>
          </OverlayBoundaryContext>
          {bottomOpen && dockPanel && dockProjectPath && (
            <PartBoundary>
              <TerminalBottomDock
                panel={dockPanel}
                projectPath={dockProjectPath}
                containerRef={mainColRef}
              />
            </PartBoundary>
          )}
        </div>
        {glide === 'open' && !overlayGlide && (
          <span aria-hidden className="kp-glide-wing-clip">
            <span className="kp-glide-wing" />
          </span>
        )}
        {glide === 'close' && !overlayGlide && <span aria-hidden className="kp-glide-edge" />}
      </ResizablePanel>
      {held && (
        <>
          {/* The desk between the two sheets, with a grip and a wider hit strip. */}
          <ResizableHandle
            withHandle={!maximized}
            elementRef={resizerRef}
            onMouseDown={(event) => {
              if (event.button === 0) event.preventDefault()
            }}
            onPointerDownCapture={touched}
            onKeyDownCapture={touched}
            onPointerDown={onResizerPointerDown}
            onDoubleClick={onResizerDoubleClick}
            onKeyDown={onResizerKeyDown}
            className={cn(
              'kp-resizer w-(--sheet-gap)',
              maximized ? 'pointer-events-none' : 'app-region-no-drag',
            )}
          >
            {!maximized && <span aria-hidden className="kp-resizer__hit" />}
          </ResizableHandle>
          <ResizablePanel
            panelRef={paneRef}
            elementRef={sidePanelBox}
            {...PANEL}
            defaultSize={opensAt.size}
            groupResizeBehavior="preserve-pixel-size"
            className="min-w-0"
            style={SHEET_PANEL}
          >
            {renderPanel && (
              <LinkSessionContext value={panelBrowserSession(renderPanel)}>
                <PreviewFloatingChatContext value={floatingChatHost}>
                  <div
                    ref={paneShellRef}
                    data-kettu-region="side-panel"
                    data-kettu-pane={SIDE_PANE_ATTR[held]}
                    data-side-panel={renderPanel}
                    data-pane={held}
                    data-maximized={maximized || (glide === 'close' && wasMaximized) || undefined}
                    data-floating-chat={floatingChatActive ? floatingChatMode : undefined}
                    className={cn('kp-pane', SHEET)}
                    onPointerDownCapture={touched}
                    onKeyDownCapture={touched}
                    onWheelCapture={touched}
                    onDropCapture={touched}
                  >
                    <PartBoundary
                      fallback={
                        <div
                          ref={sheetHeadRef}
                          className={cn('kp-head kp-head--tabs app-region-drag', SHEET_HEAD)}
                        />
                      }
                    >
                      <SurfaceTabs
                        panel={renderPanel}
                        projectPath={renderProjectPath}
                        maximized={maximized}
                      />
                    </PartBoundary>
                    {held === 'terminal' ? (
                      renderProjectPath ? (
                        <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
                          <TerminalPanel projectPath={renderProjectPath} panel={renderPanel} />
                        </PartBoundary>
                      ) : (
                        <UnavailablePane kind="terminal" reason="noProject" />
                      )
                    ) : (
                      <PartBoundary fallback={<div className="min-h-0 flex-1" />}>
                        {held === 'files' || held === 'file' ? (
                          renderProjectPath ? (
                            <FilesPanel projectPath={renderProjectPath} panel={renderPanel} />
                          ) : (
                            <UnavailablePane kind="files" reason="noProject" />
                          )
                        ) : held === 'diff' ? (
                          renderProjectPath ? (
                            <DocPane projectPath={renderProjectPath} panel={renderPanel} />
                          ) : (
                            <UnavailablePane kind="files" reason="noProject" />
                          )
                        ) : held === 'git' ? (
                          renderProjectPath ? (
                            <GitPane
                              panel={renderPanel}
                              projectPath={renderProjectPath}
                              maximized={gitMaximized}
                            />
                          ) : (
                            <UnavailablePane kind="git" reason="noProject" />
                          )
                        ) : held === 'browser' ? (
                          <BrowserPane panel={renderPanel} maximized={maximized} />
                        ) : held === 'devices' ? (
                          panelSession(renderPanel) ? (
                            <DevicesPane panel={renderPanel} />
                          ) : (
                            <UnavailablePane kind="devices" reason="firstMessage" />
                          )
                        ) : held === 'surfaces' ? (
                          <SurfacesPane panel={renderPanel} projectPath={renderProjectPath} />
                        ) : held === 'computer' ? (
                          panelSession(renderPanel) ? (
                            <ComputerPane panel={renderPanel} />
                          ) : (
                            <UnavailablePane kind="computer" reason="firstMessage" />
                          )
                        ) : held === 'requests' ? (
                          panelSession(renderPanel) ? (
                            <RequestsPane key={renderPanel} panel={renderPanel} />
                          ) : (
                            <UnavailablePane kind="requests" reason="firstMessage" />
                          )
                        ) : held === 'board' ? (
                          panelSession(renderPanel) || renderProjectPath ? (
                            <BoardPane sessionId={renderPanel} projectPath={renderProjectPath} />
                          ) : (
                            <UnavailablePane kind="board" reason="noProject" />
                          )
                        ) : held === 'swarm' ? (
                          panelSession(renderPanel) ? (
                            <SwarmPane
                              key={renderPanel}
                              panel={renderPanel}
                              maximized={maximized}
                            />
                          ) : (
                            <UnavailablePane kind="swarm" reason="firstMessage" />
                          )
                        ) : held === 'artifacts' ? (
                          <ArtifactsListPane panel={renderPanel} projectPath={renderProjectPath} />
                        ) : held === 'plugin' ? (
                          <PluginPane panel={renderPanel} projectPath={renderProjectPath} />
                        ) : held === 'side' ? (
                          renderSessionId && (doc?.kind === 'side' || cannotAskInPanel) ? (
                            <SideChatPane
                              key={doc?.kind === 'side' ? doc.id : SIDE_NOTICE_KEY}
                              panel={renderPanel}
                              sessionId={renderSessionId}
                              sideId={doc?.kind === 'side' ? doc.id : null}
                            />
                          ) : (
                            <UnavailablePane kind="side" reason="firstMessage" />
                          )
                        ) : (
                          artifactId && (
                            <ArtifactViewer
                              key={artifactId}
                              where="panel"
                              projectPath={renderProjectPath}
                              panel={renderPanel}
                              id={artifactId}
                              maximized={maximized}
                            />
                          )
                        )}
                      </PartBoundary>
                    )}
                    {floatingChatActive && floatingChatSessionId && (
                      <PartBoundary>
                        <PreviewFloatingChat
                          panel={renderPanel}
                          sessionId={floatingChatSessionId}
                          paneRef={paneShellRef}
                        />
                      </PartBoundary>
                    )}
                  </div>
                </PreviewFloatingChatContext>
              </LinkSessionContext>
            )}
          </ResizablePanel>
        </>
      )}
    </ResizablePanelGroup>
  )
}

/** Fallback empty state when a side pane requires a selected project or an active session. */
function UnavailablePane({
  kind,
  reason,
}: {
  kind: SidePane
  reason: 'noProject' | 'firstMessage'
}) {
  const { t } = useTranslation('shell')
  const icon =
    kind in SURFACE_ICON ? SURFACE_ICON[kind as keyof typeof SURFACE_ICON] : SidebarRightIcon
  return (
    <PaneBody>
      <div className="kp-body">
        <PaneEmpty
          icon={<PaneIcon icon={icon} size={20} />}
          title={t(
            reason === 'noProject'
              ? 'surfaces.unavailable.noProjectTitle'
              : 'surfaces.unavailable.firstMessageTitle',
          )}
          text={t(
            reason === 'noProject'
              ? 'surfaces.unavailable.noProjectText'
              : 'surfaces.unavailable.firstMessageText',
          )}
        />
      </div>
    </PaneBody>
  )
}
