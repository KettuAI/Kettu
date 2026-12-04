import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  useDefaultLayout,
  useGroupRef,
  usePanelRef,
  type Layout,
  type LayoutChangedMeta,
} from 'react-resizable-panels'
import { onAppEvent } from '@renderer/app/events'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { useToastArea } from '@renderer/components/ui/toast'
import { TerminalBottomDock } from '@renderer/features/terminal/terminal-bottom-dock'
import { TerminalPanel } from '@renderer/features/terminal/terminal-panel'
import { terminalFolderOptions } from '@renderer/features/terminal/terminal-folders'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { hostOfPath } from '@renderer/lib/host-paths'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { notePanel } from '@renderer/stores/files'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  PreviewFloatingChatContext,
  resolvePreviewChatSession,
  usePreviewChatStore,
} from '@renderer/stores/preview-chat'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  createTerminal,
  finishTerminalLoad,
  loadTerminals,
  trackTerminalOpen,
} from '@renderer/stores/terminals'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  isBoardFloatingNow,
  panelSession,
  shownDoc,
  toggleTerminal,
  useViewStore,
  type SidePane,
  type TerminalPlacement,
} from '@renderer/stores/view'
import { artifactKind, type ArtifactKind } from '@renderer/features/artifacts/model'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { useNarrowWindow, usePhoneWindow } from './narrow'
import { OverlayBoundaryContext } from './overlay-boundary'
import { SHEET, SHEET_PANEL } from './sheet'
import {
  clearPaneGlideDom,
  finishPaneGlideState,
  initialPaneGlideState,
  nextPaneGlideState,
  preparePaneGlideDom,
  readTranslateX,
  SIDE_PANEL_GLIDE_MS,
} from './side-panel-glide'
import { SurfacesPane, SurfaceTabs } from './surface-tabs'

const FilesPanel = lazy(() => import('@renderer/features/files/files-panel'))
const DocPane = lazy(() => import('@renderer/features/files/doc-pane'))
const PreviewFloatingChat = lazy(() =>
  import('@renderer/features/files/preview-floating-chat').then((module) => ({
    default: module.PreviewFloatingChat,
  })),
)
const ArtifactViewer = lazy(() => import('@renderer/features/artifacts/artifact-viewer'))
const DevicesPane = lazy(() => import('@renderer/features/devices/devices-pane'))
const ComputerPane = lazy(() => import('@renderer/features/computer/computer-pane'))
const RequestsPane = lazy(() => import('@renderer/features/requests/requests-pane'))
const BoardPane = lazy(() => import('@renderer/features/board/board-pane'))
const SideChatPane = lazy(() => import('@renderer/features/side-chat/side-chat-rail'))
const GitPane = lazy(() => import('@renderer/features/git/pane/git-pane'))
const BranchGraphPane = lazy(() => import('@renderer/features/git/pane/branch-graph-pane'))
const ArtifactsListPane = lazy(() => import('@renderer/features/artifacts/side-list'))
const PluginPane = lazy(() => import('@renderer/features/plugin-views/plugin-pane'))
const BotWorkPane = lazy(() =>
  import('@renderer/features/bots/bot-work-panel').then((module) => ({
    default: module.BotWorkPane,
  })),
)
const BotMemoryPane = lazy(() =>
  import('@renderer/features/bots/bot-work-panel').then((module) => ({
    default: module.BotMemoryPane,
  })),
)
const BrowserPane = lazy(() =>
  import('@renderer/features/browser/browser-pane').then((module) => ({
    default: module.BrowserPane,
  })),
)

// The content and the panel share one minimum width.
const MIN_WIDTH = 360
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
}
const CONTENT_ROOM = 560

/**
 * The pane the side panel holds and how it moves. Opening or closing glides the pane on the
 * compositor; a closed pane stays until its glide ends. Switching panes or sessions, dragging and
 * resizing the window do not glide.
 */
function usePaneGlide(
  panel: string | null,
  pane: SidePane | undefined,
  placement: TerminalPlacement,
  maximized: boolean,
) {
  const [state, setState] = useState(() => initialPaneGlideState(panel, pane, placement, maximized))
  const next = nextPaneGlideState(state, {
    panel,
    pane,
    placement,
    maximized,
    reducedMotion: prefersReducedMotion(),
  })
  if (next !== state) setState(next)
  const { held, glide, wasMaximized } = next
  const cancelGlide = useCallback(() => {
    setState((current) => finishPaneGlideState(current))
  }, [])
  useEffect(() => {
    if (!glide) return
    const timer = setTimeout(() => {
      setState((current) => finishPaneGlideState(current))
    }, SIDE_PANEL_GLIDE_MS)
    return () => clearTimeout(timer)
  }, [glide])
  return { held, glide, wasMaximized, cancelGlide }
}

/**
 * The main area with the side panel of the pane in focus on its right: its session's, or New
 * session's in its project, with one row of tabs for everything open there. Opening or closing
 * it glides the content's edge as App Shell's work area does. Maximized, the panel covers the whole area while the layout underneath keeps its sizes.
 * Dragging the edge past the content's minimum folds the content away and maximizes the panel.
 */
export function SidePanelArea({
  projectPath,
  panel,
  children,
}: {
  projectPath: string
  /** Null at New session with No project, which has no side panel. */
  panel: string | null
  children: ReactNode
}) {
  const remote = hostOfPath(projectPath) !== null
  const terminal = useTerminalAllowed(projectPath)
  useEffect(() => {
    if (panel) notePanel(panel, projectPath)
  }, [panel, projectPath])
  // Narrow windows (< 760 px) and phones have no room for two 360 px panes side by side, so an
  // open side panel overlays the main area instead of squeezing or clipping either column.
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const compactPane = phone || narrow
  const rawPlacement = useViewStore((s) => s.terminalPlacement)
  const placement: TerminalPlacement = phone ? 'side' : rawPlacement
  // Another host's project has its files, its artifacts and this computer's browser through its
  // connection, and its terminal while the host allows it.
  const pane = useViewStore((s) => {
    const shown = panel ? s.sidePane[panel] : undefined
    if (shown === 'terminal' && placement === 'bottom') return undefined
    if (shown === 'board' && isBoardFloatingNow(s, panel, phone)) return undefined
    if (!remote) return shown
    if (shown === 'devices' || shown === 'computer') return undefined
    return shown === 'terminal' && !terminal ? undefined : shown
  })
  const bottomOpen = useViewStore(
    (s) => placement === 'bottom' && !!panel && terminal && s.bottomTerminalOpen[panel] === true,
  )
  const doc = useViewStore((s) => shownDoc(s, panel))
  const artifactId = doc?.kind === 'artifact' ? doc.id : undefined
  const maximized = (useViewStore((s) => s.sidePaneMaximized) || compactPane) && !!pane
  const terminalOpen = placement === 'bottom' ? bottomOpen : pane === 'terminal'
  const { held, glide, wasMaximized, cancelGlide } = usePaneGlide(panel, pane, placement, maximized)
  const [areaWidth, setAreaWidth] = useState(0)
  const artifactWidth = useArtifactsStore((s) => {
    const shown = artifactId ? s.list?.find((a) => a.id === artifactId) : undefined
    return shown ? ARTIFACT_PANEL[artifactKind(shown)] : null
  })
  const fits = artifactWidth !== null && areaWidth - artifactWidth >= CONTENT_ROOM
  const openSize = fits ? `${artifactWidth}px` : PANEL.defaultSize
  // Taken once as the panel opens; what it shows next keeps the width it has.
  const [opensAt, setOpensAt] = useState({ open: !!held, size: openSize })
  if (opensAt.open !== !!held) {
    setOpensAt({ open: !!held, size: held ? openSize : opensAt.size })
  }
  const layout = useDefaultLayout({
    id: 'side-panel',
    panelIds: held ? ['content', PANEL.id] : ['content'],
    storage: layoutStorage,
    onlySaveAfterUserInteractions: true,
  })
  const groupRef = useGroupRef()
  const areaRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setAreaWidth(Math.round(entry.contentRect.width))
    })
    observer.observe(area)
    return () => observer.disconnect()
  }, [])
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
  const floatingChatSessionId = resolvePreviewChatSession(panel, held, maximized || folded)
  const floatingChatSessionExists = useSessionsStore((s) =>
    floatingChatSessionId ? !!s.byId[floatingChatSessionId] : false,
  )
  const floatingChatActive =
    !!floatingChatSessionId && floatingChatSessionExists && glide !== 'close'
  const floatingChatMode = usePreviewChatStore((s) =>
    panel ? (s.modeByPanel[panel] ?? 'collapsed') : 'collapsed',
  )
  const floatingChatHost = useMemo(
    () => ({
      active: floatingChatActive,
      panel: floatingChatActive ? panel : null,
      sessionId: floatingChatActive ? floatingChatSessionId : null,
    }),
    [floatingChatActive, panel, floatingChatSessionId],
  )
  const overlayGlide = maximized || compactPane || folded || (glide === 'close' && wasMaximized)
  const interruptedTx = useRef<number | null>(null)
  useLayoutEffect(() => {
    const area = areaRef.current
    if (!area || !glide) {
      interruptedTx.current = null
      clearPaneGlideDom(area)
      return
    }
    const sideEl = sidePanelBox.current
    const gapPx = Number.parseFloat(getComputedStyle(area).getPropertyValue('--sheet-gap')) || 8
    const previousTx = interruptedTx.current
    interruptedTx.current = null
    preparePaneGlideDom({
      area,
      content: contentBox.current,
      sidePanel: sideEl,
      glide,
      overlay: overlayGlide,
      gapPx,
      previousTx,
    })
    return () => {
      if (area.dataset.glideReady === 'split' && sideEl) {
        interruptedTx.current = readTranslateX(getComputedStyle(sideEl).transform)
      } else {
        interruptedTx.current = null
      }
      clearPaneGlideDom(area)
    }
  }, [glide, overlayGlide])
  // Toasts centre over the content, clear of the pane's native page; once the pane covers the
  // area they centre over all of it.
  useToastArea('content', contentBox, !maximized && !folded)
  // Layout changes made here wait a frame, out of the library's own callback.
  const onLayoutChanged = (next: Layout, meta: LayoutChangedMeta) => {
    if (!contentRef.current?.isCollapsed()) {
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
  const previous = useRef({ panel: panel ?? '', open: terminalOpen })
  // Stays set for a second run of one open, so that run still starts a tab instead of closing.
  const opening = useRef(false)

  // Opening the terminals in a panel without any starts one. One already shown, restored or
  // reached by switching sessions, gives way once the list comes back empty. A list that fails, or
  // that finishes after the panel or pane changed, leaves the pane as it is.
  useEffect(() => {
    const now = { panel: panel ?? '', open: terminalOpen }
    const tracked = trackTerminalOpen(previous.current, now, opening.current)
    opening.current = tracked.opening
    previous.current = now
    if (!terminalOpen || !panel) return
    let stale = false
    const sessionId = panelSession(panel)
    const extraRoots = sessionId
      ? [
          ...new Set(
            terminalFolderOptions(projectPath, useProjectsStore.getState().projects)
              .map((option) => option.targetProjectPath)
              .filter((target) => target !== projectPath),
          ),
        ]
      : []
    void Promise.all([
      loadTerminals(projectPath, panel),
      ...extraRoots.map((root) => loadTerminals(root)),
    ]).then(([loaded]) => {
      finishTerminalLoad(projectPath, panel, { explicitOpen: tracked.explicitOpen, stale, loaded })
    })
    return () => {
      stale = true
    }
  }, [projectPath, panel, terminalOpen])

  // Whatever the side panel shows, its row lists the terminals the session still has while docked
  // on the side.
  const listed = placement === 'side' && !!pane && pane !== 'terminal' && terminal
  useEffect(() => {
    if (!listed || !panel) return
    void loadTerminals(projectPath)
    if (panelSession(panel)) {
      const extraRoots = [
        ...new Set(
          terminalFolderOptions(projectPath, useProjectsStore.getState().projects)
            .map((option) => option.targetProjectPath)
            .filter((target) => target !== projectPath),
        ),
      ]
      for (const root of extraRoots) void loadTerminals(root)
    }
  }, [projectPath, panel, listed])

  useEffect(
    () =>
      onAppEvent((event) => {
        if (!terminal || !panel) return
        if (event.kind === 'new-terminal') {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel)
        } else if (event.kind === 'run-in-terminal' && event.panel === panel) {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel, undefined, { text: event.command, run: false })
        } else if (event.kind === 'open-terminal' && event.panel === panel) {
          toggleTerminal(panel, true)
          const targetProject = event.projectPath ?? projectPath
          void createTerminal(
            targetProject,
            panel,
            undefined,
            event.folder ? { folder: event.folder } : undefined,
          )
        } else if (event.kind === 'sign-in-terminal' && event.panel === panel) {
          toggleTerminal(panel, true)
          void createTerminal(projectPath, panel, undefined, {
            text: event.command,
            run: true,
            signInAgent: event.agentId,
          })
        }
      }),
    [projectPath, panel, terminal],
  )

  return (
    <ResizablePanelGroup
      orientation="horizontal"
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
        onResize={(size) => setFolded(size.inPixels === 0)}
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
            <div className="kp-main-col__body">{children}</div>
          </OverlayBoundaryContext>
          {bottomOpen && panel && (
            <TerminalBottomDock panel={panel} projectPath={projectPath} containerRef={mainColRef} />
          )}
        </div>
        {glide === 'open' && !overlayGlide && (
          <span aria-hidden className="kp-glide-wing-clip">
            <span className="kp-glide-wing" />
          </span>
        )}
      </ResizablePanel>
      {held && (
        <>
          {/* The desk between the two sheets, with a faint line along it while it is dragged. */}
          <ResizableHandle
            onPointerDown={() => {
              if (glide) cancelGlide()
            }}
            className={cn(
              'kp-resizer app-region-no-drag w-(--sheet-gap)',
              maximized && 'pointer-events-none',
            )}
          />
          <ResizablePanel
            panelRef={paneRef}
            elementRef={sidePanelBox}
            {...PANEL}
            defaultSize={opensAt.size}
            groupResizeBehavior="preserve-pixel-size"
            className="min-w-0"
            style={SHEET_PANEL}
          >
            {panel && (
              <LinkSessionContext value={panelSession(panel)}>
                <PreviewFloatingChatContext value={floatingChatHost}>
                  <div
                    ref={paneShellRef}
                    data-side-panel={panel}
                    data-pane={held}
                    data-maximized={maximized || (glide === 'close' && wasMaximized) || undefined}
                    data-floating-chat={floatingChatActive ? floatingChatMode : undefined}
                    className={cn('kp-pane', SHEET)}
                  >
                    <SurfaceTabs panel={panel} projectPath={projectPath} maximized={maximized} />
                    {held === 'terminal' ? (
                      <TerminalPanel projectPath={projectPath} panel={panel} />
                    ) : (
                      <Suspense fallback={<div className="min-h-0 flex-1" />}>
                        {held === 'files' || held === 'file' ? (
                          <FilesPanel projectPath={projectPath} panel={panel} />
                        ) : held === 'diff' ? (
                          <DocPane projectPath={projectPath} panel={panel} />
                        ) : held === 'git' ? (
                          <GitPane panel={panel} projectPath={projectPath} />
                        ) : held === 'gitGraph' ? (
                          <BranchGraphPane panel={panel} projectPath={projectPath} />
                        ) : held === 'browser' ? (
                          <BrowserPane panel={panel} maximized={maximized} />
                        ) : held === 'devices' ? (
                          <DevicesPane panel={panel} />
                        ) : held === 'surfaces' ? (
                          <SurfacesPane panel={panel} projectPath={projectPath} />
                        ) : held === 'computer' ? (
                          <ComputerPane panel={panel} />
                        ) : held === 'requests' ? (
                          <RequestsPane key={panel} panel={panel} />
                        ) : held === 'board' ? (
                          <BoardPane sessionId={panel} />
                        ) : held === 'sideChat' ? (
                          <SideChatPane key={panel} sessionId={panel} />
                        ) : held === 'artifacts' ? (
                          <ArtifactsListPane panel={panel} projectPath={projectPath} />
                        ) : held === 'plugin' ? (
                          <PluginPane panel={panel} projectPath={projectPath} />
                        ) : held === 'botWork' ? (
                          <BotWorkPane panel={panel} />
                        ) : held === 'botMemory' ? (
                          <BotMemoryPane key={panel} panel={panel} />
                        ) : (
                          artifactId && (
                            <ArtifactViewer
                              key={artifactId}
                              where="panel"
                              projectPath={projectPath}
                              panel={panel}
                              id={artifactId}
                              maximized={maximized}
                            />
                          )
                        )}
                      </Suspense>
                    )}
                    {floatingChatActive && floatingChatSessionId && (
                      <Suspense fallback={null}>
                        <PreviewFloatingChat
                          panel={panel}
                          sessionId={floatingChatSessionId}
                          paneRef={paneShellRef}
                        />
                      </Suspense>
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
