import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  AiMagicIcon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Comment01Icon,
  Download04Icon,
  Link01Icon,
  MoreHorizontalIcon,
  PlayIcon,
  ArrowReloadHorizontalIcon,
  SlidersHorizontalIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { animate, type AnimationPlaybackControls, type Transition } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { AgentId } from '@shared/agents'
import type { ArtifactDoing, ArtifactFocus } from '@shared/artifacts'
import type { PageKey } from '@shared/artifact-runtime/page-messages'
import { clampArtifactScrollPosition, type ArtifactScrollTarget } from '@shared/artifact-scroll'
import { countCards, roomBeside, type SideCards } from '@shared/artifact-fit'
import { bringIntoSight } from '@shared/artifact-sight'
import { artifactLink } from '@shared/artifact-links'
import { whollyChanged } from '@shared/artifact-change-walk'
import { strokePath } from '@shared/canvas-stroke'
import {
  joinedEnds,
  noteBox,
  type Box,
  type CanvasNote,
  type CanvasPage,
  type ShapeNote,
} from '@shared/canvas-doc'
import { AgentCursorStyles, AgentPointer } from '@renderer/components/affect/agent-cursors'
import { Dropdown } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Kbd } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { copyOrTell } from '@renderer/lib/clipboard'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useHostHas } from '@renderer/lib/host-features'
import { cameraGlide, openGlide, viewerCard } from '@renderer/lib/motion'
import { slideClear } from './card-room'
import { cn } from '@renderer/lib/utils'
import { ArtifactIframe } from './artifact-iframe'
import {
  cameraBeforeOpen,
  keepCameraBeforeOpen,
  saveArtifactScroll,
  saveCamera,
  savedArtifactScroll,
  savedCamera,
  setViewerState,
  useViewerState,
  type FitMode,
  type ViewerMode,
} from '@renderer/stores/artifact-viewer'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  between,
  landOn,
  livePages,
  NAME_MIN_WIDTH,
  stepLive,
  stepZoom,
  zoomAt,
  type Camera,
  type Size,
} from './camera'
import { useCanvasState, type CanvasControls } from './canvas-controls'
import { FrameThumb } from './canvas-present'
import { CanvasFrame, PickLayer } from './canvas-view'
import { TweakCard } from './canvas-editor-panels'
import { contains, docLayout } from './canvas-model'
import { useEditorState, type ArtifactEditor, type EditorFrame } from './editor'
import { compareTool, type CompareSwitch } from './compare-dock'
import { fitItems } from './fit-items'
import { useKeyedFrame } from './live-frame'
import { PagesCard } from './pages-card'
import { PositionBar } from './position-bar'
import { readingFit, type Reading, type Room } from './reading'
import type { CanvasDocState } from './use-canvas-doc'
import { useFrameParams } from './use-frame-params'
import { framePageUrl } from './use-artifact'
import { NOTE_COLOR_VAR } from './canvas-tools'
import { DockButton, ViewerDock, ViewerZoom, type DockAsk } from './viewer-dock'
import { ViewerSlot } from './viewer-shell'
import { sideRoom, useShell } from './viewer-shell-context'
import { useFailedFrames } from './frame-failures'
import { PieceFault, StageNote } from './viewer-states'
import type { AgentFollow } from './agent-follow-model'
import { TurnDots } from '@renderer/features/session/turn-dots'
import './canvas-editor.css'

/** What the viewer knows of the canvas besides its document: who writes which frame, and more. */
export interface CanvasStates {
  /** The frames an agent's running turn holds, which take no direct edit until it ends. */
  held: ReadonlyMap<string, { name: string; mark: ReactNode }>
  /**
   * The frame an agent's call is writing now, ringed in the writing color, and the session writing
   * it, whose flag stands for it there in place of its pointer.
   */
  writing?: { frame: string; session?: string } | null
  /** What a frame not loaded says while the computer is offline, or null while it answers. */
  waitingFor: string | null
  /** Asking the agent: the whole canvas, or to repair a frame that cannot show; null for none. */
  ask: {
    agent: string
    mark: ReactNode
    whole: () => void
    repair: (file: string, reason: string) => void
  } | null
}

/** An agent working on the artifact, as its pointer shows it. */
export interface CanvasAgent {
  sessionId: string
  name: string
  agentId: AgentId
  /** The host the session is on, null for this computer. */
  hostId: string | null
  doing: ArtifactDoing | null
  focus: ArtifactFocus | null
}

/** What a page's actions do, from the editor. */
export interface DocPageActions {
  download: ((page: CanvasPage) => void) | null
  present: (page: CanvasPage) => void
  handOff: (ids: string[]) => void
}

const DRAG_SLOP = 3
/** The band above a frame, in screen pixels, where its name selects the whole frame. */
const LABEL_BAND = 24
/** The live frames at most, nearest the middle first; the others near the view show pictures. */
const LIVE_MAX = 16
/** Room kept around an opened frame. */
const OPEN_SIDE = 32
const OPEN_TOP = 24
/** The view's top a followed frame is kept clear of, for the floating controls over it. */
const FOLLOW_TOP = 56
/** Room an opened frame keeps under a pill at the content's top. */
const OPEN_PILL = 44
const OPEN_BOTTOM = 72
/** How long the frames of a page that is left take to fade, and those of the next to rise. */
const PAGE_OUT_MS = 140
/** How long a frame landed on flashes: two pulses. */
const FLASH_MS = 1000
const RISE_MS = 320
const RISE_STAGGER = 16

/** The ground's dots, 22 canvas pixels apart, doubled until they are at least 12 px apart. */
function dotGap(z: number): number {
  let gap = 22 * z
  while (gap < 12) gap *= 2
  return gap
}

/** Hides a frame's name row where the frame is too narrow on screen for it, unless it is selected. */
function fitLabels(layer: HTMLElement | undefined, z: number): void {
  if (!layer) return
  for (const label of layer.querySelectorAll<HTMLElement>('.k-ce-label')) {
    const narrow = Number(label.dataset.width) * z < NAME_MIN_WIDTH
    const visibility = narrow && label.dataset.selected === undefined ? 'hidden' : ''
    if (label.style.visibility !== visibility) label.style.visibility = visibility
  }
}

/** The most room the selected frame's bar takes over the frame, in screen pixels: wide, narrow, up. */
const FBAR_WIDE = 380
const FBAR_NARROW = 220
const FBAR_RISE = 70

function union(boxes: Box[]): Box | null {
  if (boxes.length === 0) return null
  const left = Math.min(...boxes.map((b) => b.x))
  const top = Math.min(...boxes.map((b) => b.y))
  const right = Math.max(...boxes.map((b) => b.x + b.width))
  const bottom = Math.max(...boxes.map((b) => b.y + b.height))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** One note, drawn on the canvas at its own place. */
export function NoteView({
  note,
  pages,
  doneBy,
}: {
  note: CanvasNote
  pages: readonly CanvasPage[]
  doneBy: string | null
}) {
  const color = NOTE_COLOR_VAR[note.color]
  switch (note.kind) {
    case 'text':
      return (
        <div
          className="k-ce-text"
          style={{ left: note.x, top: note.y, fontSize: note.size, color }}
        >
          {note.text}
        </div>
      )
    case 'sticky':
      return (
        <div
          className="k-ce-sticky"
          data-done={note.done ? '' : undefined}
          style={{ left: note.x, top: note.y, width: note.width, minHeight: noteBox(note).height }}
        >
          {note.text}
          {doneBy && <div className="k-ce-sticky__by">{doneBy}</div>}
          {note.done && (
            <span className="k-ce-sticky__done">
              <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2.2} />
            </span>
          )}
        </div>
      )
    case 'pen':
      return (
        <svg className="k-ce-note" style={{ left: 0, top: 0 }} width={1} height={1} aria-hidden>
          <path
            d={strokePath(note.points, note.width, note.marker)}
            fill={color}
            opacity={note.marker ? 0.35 : 1}
          />
        </svg>
      )
    default: {
      const shape = note as ShapeNote
      const ends = joinedEnds(shape, pages)
      const w = shape.width
      const head = `head-${note.id}`
      return (
        <svg className="k-ce-note" style={{ left: 0, top: 0 }} width={1} height={1} aria-hidden>
          {shape.kind === 'arrow' && (
            <defs>
              <marker
                id={head}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="4"
                markerHeight="4"
                orient="auto-start-reverse"
              >
                <path d="M0 0L10 5 0 10z" fill={color} />
              </marker>
            </defs>
          )}
          {shape.kind === 'rect' && (
            <rect
              x={Math.min(ends.x1, ends.x2)}
              y={Math.min(ends.y1, ends.y2)}
              width={Math.abs(ends.x2 - ends.x1)}
              height={Math.abs(ends.y2 - ends.y1)}
              rx={6}
              fill="none"
              stroke={color}
              strokeWidth={w}
            />
          )}
          {shape.kind === 'ellipse' && (
            <ellipse
              cx={(ends.x1 + ends.x2) / 2}
              cy={(ends.y1 + ends.y2) / 2}
              rx={Math.abs(ends.x2 - ends.x1) / 2}
              ry={Math.abs(ends.y2 - ends.y1) / 2}
              fill="none"
              stroke={color}
              strokeWidth={w}
            />
          )}
          {(shape.kind === 'line' || shape.kind === 'arrow') && (
            <line
              x1={ends.x1}
              y1={ends.y1}
              x2={ends.x2}
              y2={ends.y2}
              stroke={color}
              strokeWidth={w}
              strokeLinecap="round"
              markerEnd={shape.kind === 'arrow' ? `url(#${head})` : undefined}
            />
          )}
        </svg>
      )
    }
  }
}

/** An opened frame at reading size: where it lies on screen and the camera that puts it there. */
interface Opened extends Reading {
  id: string
  camera: Camera
  /** The room below the frame that the dock keeps, which a long frame scrolls clear of. */
  bottom: number
  viewHeight: number
}

type Phase = 'out' | 'in' | null

/**
 * A canvas document's page on screen: its frames as pictures on a ground that pans and zooms,
 * one camera at three distances, the page, a selected frame and an opened one at reading size.
 * Its Pages card, tweaks and dock go into the viewer's left card, right card and dock.
 */
export const CanvasEditor = memo(function CanvasEditor({
  artifactId,
  panel,
  url,
  version,
  loadFrom,
  title,
  canvas,
  files,
  readOnly,
  mode: viewerMode,
  controls,
  top = 0,
  pill = false,
  editor,
  actions,
  agents,
  following,
  onViewPage,
  sessionName,
  reloads,
  show = null,
  onShown,
  changed,
  marking,
  marks,
  comments,
  compare = null,
  states = null,
  ask,
  follow = null,
}: {
  artifactId: string
  /** Session or panel identifier used to isolate saved scroll positions. */
  panel: string
  url: string
  version: number
  /** The version each page file's frame loads, as the shown version keeps it. */
  loadFrom: ReadonlyMap<string, number>
  title: string
  canvas: CanvasDocState
  /** The files of the version on screen; a page whose file is missing shows blank. */
  files: ReadonlySet<string>
  readOnly: boolean
  /** The viewer's mode: View looks, Comment pins comments, Edit picks elements to change. */
  mode: ViewerMode
  controls: CanvasControls
  top?: number
  /** A notice shows at the content's top, which a frame opened now starts below. */
  pill?: boolean
  editor?: ArtifactEditor
  actions: DocPageActions | null
  agents: readonly CanvasAgent[]
  /** The session whose agent the view follows. */
  following: string | null
  /** The page in the middle of the view, for the others' faces. */
  onViewPage?: (page: string | null) => void
  /** The name of the session that drew a note. */
  sessionName: (sessionId: string) => string
  reloads: number
  /**
   * A page to bring into view, as a frame on a thread's card asks; `open` opens it at reading
   * size, and `flash` flashes its outline once it is there.
   */
  show?: { pageId: string; seq: number; open?: boolean; flash?: boolean } | null
  /** The page asked for is in view, or not in this version. */
  onShown?: (seq: number) => void
  /** The frames that count as changed, by id. */
  changed: ReadonlySet<string>
  /** Whether they are marked: until the user has seen them, and while the history is open. */
  marking: boolean
  /** The version that last changed each changed frame, when not this one. */
  marks?: ReadonlyMap<string, number>
  /** The open comment threads on each frame, by id. */
  comments: ReadonlyMap<string, number>
  /** The version an agent wrote and the one before it, which a frame it changed compares with. */
  compare?: { before: number; after: number } | null
  states?: CanvasStates | null
  /** Asking an agent about the whole canvas; the tools ask about the selected frames. */
  ask: DockAsk | null
  /** The agent writing a frame, which the view tells the place of and follows when asked. */
  follow?: AgentFollow | null
}) {
  const { t } = useTranslation('artifacts')
  const doc = canvas.doc
  const { insets, tier, cards, open } = useShell()
  const activeCanvas = useViewerState(artifactId, (s) => s.page)
  const selection = useViewerState(artifactId, (s) => s.selection)
  const focused = useViewerState(artifactId, (s) => s.opened)
  const fit = useViewerState(artifactId, (s) => s.fit)
  const tweaksOpen = useViewerState(artifactId, (s) => s.right === 'tweaks') && !readOnly
  const setSelection = useCallback(
    (ids: readonly string[]) =>
      setViewerState(artifactId, (s) =>
        s.selection.length === 0 && ids.length === 0 ? {} : { selection: ids },
      ),
    [artifactId],
  )
  const setFocused = useCallback(
    (id: string | null) =>
      setViewerState(artifactId, id ? { opened: id, selection: [id] } : { opened: null }),
    [artifactId],
  )
  const toggleTweaks = (open: boolean) =>
    setViewerState(artifactId, (s) => ({
      right: open ? 'tweaks' : s.right === 'tweaks' ? null : s.right,
    }))
  // A page asked for shows on its own canvas.
  const askedSeq = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!show || !doc || askedSeq.current === show.seq) return
    askedSeq.current = show.seq
    const page = doc.pages.find((p) => p.id === show.pageId)
    if (!page) return
    setViewerState(
      artifactId,
      show.open
        ? { page: page.canvas, opened: page.id, selection: [page.id] }
        : { page: page.canvas, opened: null },
    )
  }, [show, doc, artifactId])
  const canvasKey = doc?.canvases.some((c) => c.id === activeCanvas)
    ? activeCanvas!
    : (doc?.canvases[0]?.id ?? '')

  // The page on screen lags the one chosen while the old page's frames fade out.
  const [shownKey, setShownKey] = useState(canvasKey)
  const [chosenKey, setChosenKey] = useState(canvasKey)
  const [phase, setPhase] = useState<Phase>(null)
  if (chosenKey !== canvasKey) {
    setChosenKey(canvasKey)
    if (prefersReducedMotion()) setShownKey(canvasKey)
    else setPhase('out')
  }
  useEffect(() => {
    if (phase !== 'out') return
    const timer = setTimeout(() => {
      setShownKey(canvasKey)
      setPhase('in')
    }, PAGE_OUT_MS)
    return () => clearTimeout(timer)
  }, [phase, canvasKey])
  useEffect(() => {
    if (phase !== 'in') return
    const timer = setTimeout(() => setPhase(null), RISE_MS + RISE_STAGGER * 16)
    return () => clearTimeout(timer)
  }, [phase])

  const layout = useMemo(() => (doc ? docLayout(doc, shownKey) : null), [doc, shownKey])
  const pages = useMemo(() => layout?.pages ?? [], [layout])
  const pageName = doc?.canvases.find((c) => c.id === shownKey)?.name ?? ''
  const pageNumber = (doc?.canvases.findIndex((c) => c.id === shownKey) ?? 0) + 1

  const root = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const layers = useRef<HTMLDivElement[]>([])
  const camera = useRef<Camera>({ x: 0, y: 0, z: 1 })
  const view = useRef<Size>({ width: 0, height: 0 })
  /** Tells the viewer where the frame an agent writes lies from the view; set once pages are laid out. */
  const tellSight = useRef<() => void>(() => {})
  const fitted = useRef(false)
  const [measured, setMeasured] = useState(false)
  const atFit = useRef(false)
  /** The cards the last fit counted. */
  const counted = useRef<SideCards | null>(null)
  const glideTo = useRef<AnimationPlaybackControls | null>(null)
  const liveFrame = useRef(0)
  const [live, setLive] = useState<ReadonlySet<string>>(new Set())
  const [near, setNear] = useState<ReadonlySet<string>>(new Set())
  const liveNow = useRef(live)
  // The live pages that have loaded, or loaded long enough for the next to start.
  const settled = useRef(new Set<string>())
  const frames = useRef(new Map<string, HTMLIFrameElement>())
  const editorFrames = useRef(new Map<string, EditorFrame>())
  const editing = useEditorState(editor)
  const [located, setLocated] = useState<Record<string, Box | null>>({})
  const drag = useRef<{
    sx: number
    sy: number
    camera: Camera
    moved: boolean
    pick?: { page: string; x: number; y: number; at: { x: number; y: number } }
  } | null>(null)
  const [panning, setPanning] = useState(false)
  const [hovered, setHovered] = useState<string | null>(null)
  const [reading, setOpened] = useState<Opened | null>(null)
  // The reading place counts only for the frame still open.
  const opened = reading && reading.id === focused ? reading : null
  const openedRef = useRef(opened)
  useEffect(() => {
    openedRef.current = opened
  })
  const scroller = useRef<HTMLDivElement | null>(null)
  const restorableOpenedRef = useRef<{ panel: string; frameId: string | null } | null>(null)
  useLayoutEffect(() => {
    if (restorableOpenedRef.current === null) {
      restorableOpenedRef.current = { panel, frameId: show ? null : focused }
      return
    }
    if (restorableOpenedRef.current.panel !== panel) {
      restorableOpenedRef.current = { panel, frameId: show ? null : focused }
      return
    }
    if (show || restorableOpenedRef.current.frameId !== focused) {
      restorableOpenedRef.current = { panel, frameId: null }
    }
  }, [panel, focused, show])
  // Bumped when the view's size changes while a frame is open, which sizes it again.
  const [resized, setResized] = useState(0)
  // A pinch out of an opened frame leaves it where the camera is instead of going back.
  const leaveInPlace = useRef(false)
  const thumbnails = useHostHas('partThumbnails') === true

  const shownSelection = useMemo(
    () => selection.filter((id) => pages.some((p) => p.id === id)),
    [pages, selection],
  )
  const focusedPage = focused ? pages.find((p) => p.id === focused) : undefined
  // The frame Tweak changes: the opened one, or the one selected.
  const tweakPage =
    focusedPage ??
    (shownSelection.length === 1 ? pages.find((p) => p.id === shownSelection[0]) : undefined)
  const frameParams = useFrameParams(artifactId, version, pages, tweakPage?.id ?? null)
  const indexInDoc = useCallback(
    (id: string) => (doc ? doc.pages.findIndex((q) => q.id === id) : -1),
    [doc],
  )

  // Live pages follow the camera, nearest first, one more each time the last has settled; a page
  // without its file yet has nothing to load. The others near the view show their pictures.
  const syncLive = useCallback(() => {
    cancelAnimationFrame(liveFrame.current)
    liveFrame.current = requestAnimationFrame(() => {
      const around = livePages(pages, camera.current, view.current)
        .map((i) => pages[i]!)
        .filter((p) => files.has(p.file))
        .map((p) => p.id)
      setNear((was) =>
        was.size === around.length && around.every((id) => was.has(id)) ? was : new Set(around),
      )
      const next = stepLive(liveNow.current, around.slice(0, LIVE_MAX), settled.current)
      if (next === liveNow.current) return
      for (const id of settled.current) if (!next.has(id)) settled.current.delete(id)
      liveNow.current = next
      setLive(next)
    })
  }, [pages, files])
  const pageSettled = useCallback(
    (id: string) => {
      if (settled.current.has(id) || !liveNow.current.has(id)) return
      settled.current.add(id)
      syncLive()
    },
    [syncLive],
  )

  const draw = useCallback(() => {
    const { x, y, z } = camera.current
    if (fitted.current && !openedRef.current)
      saveCamera(artifactId, shownKey, {
        ...camera.current,
        fitted: atFit.current,
        cards: counted.current,
        width: view.current.width,
      })
    for (const el of layers.current) {
      if (!el) continue
      el.style.transform = `translate(${x}px, ${y}px) scale(${z})`
      el.style.setProperty('--unscale', String(1 / z))
    }
    fitLabels(layers.current[1], z)
    const ground = root.current
    if (ground) {
      const gap = dotGap(z)
      ground.style.setProperty('--ce-dots', `${gap}px`)
      ground.style.setProperty('--ce-dots-x', `${x % gap}px`)
      ground.style.setProperty('--ce-dots-y', `${y % gap}px`)
    }
    controls.publish({ zoom: z, fitted: atFit.current })
    tellSight.current()
    syncLive()
    editor?.recomputeAnchor()
  }, [controls, syncLive, artifactId, shownKey, editor])

  const place = useCallback(
    (next: Camera, fit = false) => {
      glideTo.current?.stop()
      atFit.current = fit
      camera.current = next
      draw()
    },
    [draw],
  )

  const moveTo = useCallback(
    (target: Camera, fit = false, transition: Transition = cameraGlide, done?: () => void) => {
      glideTo.current?.stop()
      if (prefersReducedMotion()) {
        place(target, fit)
        done?.()
        return
      }
      atFit.current = fit
      const from = camera.current
      glideTo.current = animate(0, 1, {
        ...transition,
        onUpdate: (k) => {
          camera.current = between(from, target, k, view.current)
          draw()
        },
        onComplete: done,
      })
    },
    [place, draw],
  )

  // What covers the view's sides and top now, read when something is brought into sight: a card or
  // a notice that comes or goes moves nothing by itself.
  const covered = useRef({ left: 0, right: 0, top: OPEN_TOP, open })
  useLayoutEffect(() => {
    covered.current = {
      left: insets.left,
      right: insets.right,
      top: OPEN_TOP + (pill ? OPEN_PILL : 0),
      open,
    }
  }, [insets.left, insets.right, pill, open])

  // Where the page lands, counting the cards open now, or those `last` counted.
  const landing = useCallback(
    (last: SideCards | null = null): Camera => {
      counted.current = countCards(last, covered.current.open)
      const beside = roomBeside(counted.current, sideRoom(view.current.width))
      return landOn(layout?.bounds, view.current, top, beside)
    },
    [layout, top],
  )
  const land = useCallback(() => moveTo(landing(), true), [landing, moveTo])
  // A view still fitted as its size changes goes on fitting the way it did.
  const refit = useCallback(() => place(landing(counted.current), true), [landing, place])
  useLayoutEffect(() => {
    if (atFit.current && counted.current?.left === null && open.left !== null) refit()
  }, [open.left, refit])

  const zoomAround = useCallback(
    (z: number) => {
      const { width, height } = view.current
      moveTo(zoomAt(camera.current, z, width / 2, height / 2))
    },
    [moveTo],
  )

  // The cards over the view's sides hide what lies under them, so a frame is brought out beside them.
  // `under` keeps that much of the view's top clear as well, as for a frame's name and flag.
  const revealFrame = useCallback(
    (box: Box, under = 0) => {
      // On its way somewhere the view is not at its fit yet, and stops for the frame.
      const gliding = glideTo.current?.state === 'running'
      const at = { camera: camera.current, fitted: atFit.current && !gliding }
      const to = bringIntoSight(at, box, view.current, { ...covered.current, top: under })
      if (to !== at || gliding) moveTo(to.camera, to.fitted)
    },
    [moveTo],
  )

  // A card that opens on the right moves the canvas only where it would cover what is selected, or
  // the frame open: sideways, just far enough, at the same zoom. Closing it moves nothing.
  const cardWas = useRef(cards.right)
  useEffect(() => {
    const card = cards.right
    const opens = card !== null && cardWas.current === null
    cardWas.current = card
    if (!opens) return
    const at = camera.current
    const now = openedRef.current
    const box = now
      ? pages.find((p) => p.id === now.id)
      : union(pages.filter((p) => shownSelection.includes(p.id)))
    if (!box) return
    const over = {
      x: view.current.width - insets.right,
      y: 0,
      width: insets.right,
      height: card.offsetTop + card.offsetHeight,
    }
    const by = slideClear(box, at, over, insets.left)
    if (by === 0) return
    const target = { ...at, x: at.x - by }
    if (now) {
      openedRef.current = null
      const next = { ...now, x: now.x - by, camera: { ...now.camera, x: now.camera.x - by } }
      moveTo(target, false, viewerCard, () => setOpened(next))
    } else moveTo(target, false, viewerCard)
    // Only a card that opens asks; a selection made beside one is brought into sight on its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards.right])

  // The camera the page was left at, when the viewer showed it before, else the landing.
  const restore = useCallback(() => {
    const saved = savedCamera(artifactId, shownKey)
    if (saved && !saved.fitted) {
      const shift = saved.width ? (view.current.width - saved.width) / 2 : 0
      place({ x: saved.x + shift, y: saved.y, z: saved.z })
    } else {
      counted.current = saved?.cards ?? null
      refit()
    }
  }, [artifactId, shownKey, place, refit])

  // The room an opened frame is read in: the view less the cards, the top and the dock.
  const readingRoom = useCallback((): Room => {
    const { left, right, top: clear } = covered.current
    return {
      x: left + OPEN_SIDE,
      y: top + clear,
      width: Math.max(1, view.current.width - left - right - 2 * OPEN_SIDE),
      height: Math.max(1, view.current.height - top - clear - OPEN_BOTTOM),
    }
  }, [top])

  // Moves the camera in to a frame at reading size; the live frame takes over once it is there.
  const openAt = useCallback(
    (page: CanvasPage, transition: Transition | null) => {
      const room = readingRoom()
      const reading = readingFit(page, room, fit)
      const target = {
        z: reading.z,
        x: reading.x - page.x * reading.z,
        y: reading.y - page.y * reading.z,
      }
      const next: Opened = {
        ...reading,
        id: page.id,
        camera: target,
        bottom: view.current.height - room.y - room.height,
        viewHeight: view.current.height,
      }
      if (!transition) {
        place(target)
        setOpened(next)
        return
      }
      openedRef.current = null
      moveTo(target, false, transition, () => setOpened(next))
    },
    [readingRoom, fit, place, moveTo],
  )

  useLayoutEffect(() => {
    const el = stage.current
    if (!el) return
    const syncSize = (width: number, height: number) => {
      if (width === view.current.width && height === view.current.height) return
      const wider = width - view.current.width
      view.current = { width, height }
      if (!fitted.current && width > 0) {
        fitted.current = true
        setMeasured(true)
        restore()
      } else if (openedRef.current) setResized((n) => n + 1)
      else if (atFit.current) refit()
      else {
        // The middle of the view stays the middle, whatever its width becomes.
        const { x, y, z } = camera.current
        place({ x: x + wider / 2, y, z })
      }
    }
    const resizeDefer = createShellResizeDeferrer(el, () => {
      syncSize(el.clientWidth, el.clientHeight)
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (!entry) return
      syncSize(entry.contentRect.width, entry.contentRect.height)
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [refit, place, restore])

  // Another page takes the camera it was left at, or lands on its frames.
  const lastCanvas = useRef(shownKey)
  useEffect(() => {
    if (lastCanvas.current === shownKey) return
    lastCanvas.current = shownKey
    if (fitted.current) restore()
  }, [shownKey, restore])

  // Opening a frame moves the camera in; closing it goes back to where the camera was.
  const lastOpened = useRef<string | null>(null)
  // Before and after, on the frame opened or else the one selected, when the agent's latest
  // version changed it; leaving the frame keeps it selected, so what shows stays.
  const compareSelection = useMemo(
    () => (shownSelection.length === 1 ? pages.find((p) => p.id === shownSelection[0]) : undefined),
    [shownSelection, pages],
  )
  // A page all of whose frames changed says so itself, and none of them.
  const marked = useMemo<ReadonlySet<string>>(() => {
    if (!marking || !doc) return new Set()
    const whole = whollyChanged(doc.pages, changed)
    return new Set(
      doc.pages.filter((p) => changed.has(p.id) && !whole.has(p.canvas)).map((p) => p.id),
    )
  }, [marking, doc, changed])
  const comparePage = focusedPage ?? compareSelection
  const comparing = !!compare && !!comparePage && changed.has(comparePage.id)
  const [before, setBefore] = useState<string | null>(null)
  // Another frame, or none, lets go of the earlier version: coming back shows the latest.
  const [compared, setCompared] = useState(comparePage?.id ?? null)
  if ((comparePage?.id ?? null) !== compared) {
    setCompared(comparePage?.id ?? null)
    setBefore(null)
  }
  const showingBefore = comparing && before === comparePage?.id
  const compareSwitch: CompareSwitch | null =
    comparing && compare && comparePage
      ? {
          from: compare.before,
          to: compare.after,
          showingBefore,
          onChange: (on) => setBefore(on ? comparePage.id : null),
        }
      : null
  useEffect(() => {
    if (!measured) return
    if (focused && !focusedPage) {
      // A frame on a page still coming in waits for it; one no page has is let go.
      if (doc && !doc.pages.some((p) => p.id === focused)) setFocused(null)
      return
    }
    const was = lastOpened.current
    lastOpened.current = focused
    if (focused === was) return
    if (focusedPage) {
      if (!was) {
        const way = { fitted: atFit.current, cards: counted.current }
        keepCameraBeforeOpen(artifactId, shownKey, { ...camera.current, ...way })
      }
      openAt(focusedPage, was ? cameraGlide : openGlide)
      return
    }
    const back = cameraBeforeOpen(artifactId, shownKey)
    keepCameraBeforeOpen(artifactId, shownKey, null)
    if (leaveInPlace.current) {
      leaveInPlace.current = false
      return
    }
    if (back) counted.current = back.cards ?? null
    if (back) moveTo({ x: back.x, y: back.y, z: back.z }, back.fitted, openGlide)
    else moveTo(landing(), true, openGlide)
    requestAnimationFrame(() => stage.current?.focus({ preventScroll: true }))
  }, [
    focused,
    focusedPage,
    measured,
    doc,
    artifactId,
    shownKey,
    openAt,
    moveTo,
    landing,
    setFocused,
  ])

  // An opened frame keeps its reading size as the fit or the window changes.
  const refitKey = `${fit}:${top}:${resized}`
  const lastRefit = useRef(refitKey)
  useEffect(() => {
    if (lastRefit.current === refitKey) return
    lastRefit.current = refitKey
    if (focusedPage && lastOpened.current === focusedPage.id) openAt(focusedPage, cameraGlide)
  }, [refitKey, focusedPage, openAt])

  useEffect(() => {
    draw()
  }, [draw, layout])

  const stepOpened = useCallback(
    (step: 1 | -1) => {
      const at = pages.findIndex((p) => p.id === openedRef.current?.id || p.id === focused)
      const next = pages[at + step]
      if (next) setFocused(next.id)
    },
    [pages, focused, setFocused],
  )

  // Left and right walk the page's frames: the selection, or the opened frame.
  const stepSelection = useCallback(
    (step: 1 | -1) => {
      const at = pages.findIndex((p) => p.id === shownSelection[0])
      const next = pages[at < 0 ? (step > 0 ? 0 : pages.length - 1) : at + step]
      if (!next) return
      setSelection([next.id])
      revealFrame(next)
    },
    [pages, shownSelection, setSelection, revealFrame],
  )

  useEffect(
    () =>
      controls.attach({
        zoomStep: (direction) => zoomAround(stepZoom(camera.current.z, direction)),
        fitAll: land,
        fitSelected: () => {
          const box = union(pages.filter((p) => shownSelection.includes(p.id)))
          if (box) revealFrame(box)
        },
        actualSize: () => zoomAround(1),
        focus: (index) => setFocused(index === null ? null : (pages[index]?.id ?? null)),
      }),
    [controls, zoomAround, land, revealFrame, pages, shownSelection, setFocused],
  )

  useEffect(() => {
    controls.publish({
      count: pages.length,
      selected: Math.max(
        0,
        pages.findIndex((p) => p.id === shownSelection[0]),
      ),
      focused: focusedPage ? pages.indexOf(focusedPage) : null,
    })
  }, [controls, pages, shownSelection, focusedPage])

  const [flash, setFlash] = useState<{ id: string; seq: number } | null>(null)
  const [flashedFor, setFlashedFor] = useState(0)
  if (show?.flash && flashedFor !== show.seq && measured) {
    const page = layout?.pages.find((p) => p.id === show.pageId)
    if (page) {
      setFlashedFor(show.seq)
      setFlash({ id: page.id, seq: show.seq })
    }
  }
  // A page asked for is brought into view once the view has a size and its canvas is shown; one
  // this version lacks is done with at once.
  const shownAsked = useRef<number | null>(null)
  useEffect(() => {
    if (!show || !doc || shownAsked.current === show.seq) return
    const page = layout?.pages.find((p) => p.id === show.pageId)
    const elsewhere = doc.pages.some((p) => p.id === show.pageId)
    if ((!page && elsewhere) || (page && !measured)) return
    shownAsked.current = show.seq
    // An opened frame is moved in by the opening itself.
    if (page && !show.open) revealFrame(page)
    onShown?.(show.seq)
  }, [show, doc, layout, measured, revealFrame, onShown])
  useEffect(() => {
    if (!flash) return
    const timer = setTimeout(() => setFlash(null), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash])

  // A frame chosen on another page in the Pages card is brought into view once that page is in.
  const revealAsked = useRef<string | null>(null)
  const revealUnder = useRef(0)
  useEffect(() => {
    const id = revealAsked.current
    if (!id || phase === 'out' || !measured) return
    const page = pages.find((p) => p.id === id)
    if (!page) return
    revealAsked.current = null
    revealFrame(page, revealUnder.current)
    revealUnder.current = 0
  }, [pages, phase, measured, revealFrame])

  // Following an agent's write: each place the viewer asks for is brought into view, on its own
  // page when it is on another; and the viewer is told where the frame lies, for its chip.
  const writingFrame = follow?.writing.place?.kind === 'frame' ? follow.writing.place.id : null
  const onSight = follow?.onSight
  useLayoutEffect(() => {
    tellSight.current = () => {
      if (!onSight) return
      const page = writingFrame ? doc?.pages.find((p) => p.id === writingFrame) : undefined
      if (!doc || !page) return onSight(null, null)
      if (page.canvas !== shownKey) {
        return onSight('away', doc.canvases.find((c) => c.id === page.canvas)?.name ?? null)
      }
      const placed = pages.find((p) => p.id === page.id)
      if (focused || !placed || !measured) {
        return onSight(!focused || focused === page.id ? 'in' : 'away', page.name)
      }
      const { x, y, z } = camera.current
      const { width, height } = view.current
      const box = { left: x + placed.x * z, top: y + placed.y * z }
      const right = box.left + placed.width * z
      const bottom = box.top + placed.height * z
      const sight =
        bottom < top
          ? 'above'
          : box.top > height
            ? 'below'
            : right < covered.current.left || box.left > width - covered.current.right
              ? 'away'
              : 'in'
      onSight(sight, page.name)
    }
  })
  useEffect(() => tellSight.current(), [writingFrame, shownKey, pages, focused, measured, onSight])
  const followReveal = follow?.reveal ?? ''
  useEffect(() => {
    if (!followReveal || !writingFrame || !doc) return
    const page = doc.pages.find((p) => p.id === writingFrame)
    if (!page) return
    if (page.canvas !== shownKey || (focused && focused !== page.id)) {
      revealAsked.current = page.id
      revealUnder.current = FOLLOW_TOP
      setViewerState(artifactId, { page: page.canvas, selection: [], opened: null })
      return
    }
    const placed = pages.find((p) => p.id === page.id)
    if (placed && !focused) revealFrame(placed, FOLLOW_TOP)
    // Only a new ask moves the view; the frame's place alone does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followReveal])
  const followMoved = useRef(follow?.onMoved)
  useLayoutEffect(() => {
    followMoved.current = follow?.following ? follow.onMoved : undefined
  })

  // Reload loads every live page again, in place.
  const [mountedAt] = useState(reloads)
  useEffect(() => {
    if (reloads === mountedAt) return
    for (const frame of frames.current.values()) frame.setAttribute('src', frame.src)
  }, [reloads, mountedAt])

  useEffect(() => {
    syncLive()
    return () => {
      glideTo.current?.stop()
      cancelAnimationFrame(liveFrame.current)
    }
  }, [syncLive])

  // The wheel pans, and zooms with Mod or a pinch; over an opened frame it scrolls a long one, and
  // a pinch leaves it for the page where the camera is.
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      followMoved.current?.()
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.current.height : 1
      const current = camera.current
      const zooming = event.ctrlKey || event.metaKey
      if (openedRef.current && !zooming) {
        scroller.current?.scrollBy({ top: event.deltaY * unit })
        return
      }
      if (zooming) {
        if (openedRef.current) {
          leaveInPlace.current = true
          setFocused(null)
        }
        const rect = el.getBoundingClientRect()
        const delta = Math.max(-50, Math.min(50, event.deltaY * unit))
        place(
          zoomAt(
            current,
            current.z * Math.exp(-delta * 0.01),
            event.clientX - rect.left,
            event.clientY - rect.top,
          ),
        )
      } else {
        place({
          ...current,
          x: current.x - event.deltaX * unit,
          y: current.y - event.deltaY * unit,
        })
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [place, setFocused])

  // Comment pins comments and Edit picks elements, in the frames on the page and in an opened one.
  useEffect(() => {
    if (!editor) return
    editor.setMode(
      viewerMode === 'comment' ? 'comment' : viewerMode === 'edit' && !readOnly ? 'select' : null,
    )
  }, [editor, viewerMode, readOnly])
  const mode = editor ? editing.mode : null

  // The page in the middle of the view, for the faces of the user's other devices.
  const lastViewed = useRef<string | null>(null)
  useEffect(() => {
    if (!onViewPage) return
    const timer = setInterval(() => {
      const { x, y, z } = camera.current
      const cx = (view.current.width / 2 - x) / z
      const cy = (view.current.height / 2 - y) / z
      const page = pages.find((p) => contains(p, cx, cy))?.id ?? null
      if (page !== lastViewed.current) {
        lastViewed.current = page
        onViewPage(page)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [pages, onViewPage])

  // Where each agent's pointer rests: on the element its write changed, else on its page.
  const agentPages = useMemo(() => {
    const out = new Map<string, CanvasPage>()
    for (const agent of agents) {
      const focus = agent.focus
      if (!focus) continue
      const page = pages.find((p) => (focus.page ? p.id === focus.page : p.file === focus.path))
      if (page) out.set(agent.sessionId, page)
    }
    return out
  }, [agents, pages])
  const locateKey = agents
    .map(
      (a) =>
        `${a.sessionId}:${a.focus?.path}:${a.focus?.offset}:${live.has(agentPages.get(a.sessionId)?.id ?? '')}`,
    )
    .join('|')
  useEffect(() => {
    let current = true
    for (const agent of agents) {
      const page = agentPages.get(agent.sessionId)
      const offset = agent.focus?.offset
      const frame = page && editorFrames.current.get(page.id)
      if (!page || offset === null || offset === undefined || !frame) continue
      void frame.locate(offset).then((box) => {
        if (current) setLocated((was) => ({ ...was, [agent.sessionId]: box }))
      })
    }
    return () => {
      current = false
    }
    // Located again when an agent's focus or its page's frame changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateKey])

  const pointerAt = useCallback(
    (agent: CanvasAgent): { x: number; y: number; box: Box | null } | null => {
      const page = agentPages.get(agent.sessionId)
      if (!page) return null
      const box = agent.focus?.offset != null ? (located[agent.sessionId] ?? null) : null
      if (box) {
        const inPage = {
          x: page.x + box.x,
          y: page.y + box.y,
          width: box.width,
          height: box.height,
        }
        return {
          x: inPage.x + Math.min(inPage.width * 0.6, inPage.width - 4),
          y: inPage.y + inPage.height * 0.6,
          box: inPage,
        }
      }
      return { x: page.x + 28, y: page.y + 24, box: null }
    },
    [agentPages, located],
  )

  // Following an agent keeps its page in view.
  const followed = following ? agents.find((a) => a.sessionId === following) : undefined
  const followedPage = followed ? agentPages.get(followed.sessionId) : undefined
  useEffect(() => {
    if (!followedPage || openedRef.current) return
    revealFrame(followedPage, FOLLOW_TOP)
  }, [followedPage, revealFrame])

  /** A spot on the screen in canvas pixels. */
  const toCanvas = (sx: number, sy: number): { x: number; y: number } => {
    const { x, y, z } = camera.current
    return { x: (sx - x) / z, y: (sy - y) / z }
  }
  const screenPoint = (event: React.PointerEvent | React.MouseEvent) => {
    const rect = stage.current!.getBoundingClientRect()
    return { sx: event.clientX - rect.left, sy: event.clientY - rect.top }
  }

  /** The frame under a canvas point, or its name band above it. */
  const frameAt = (x: number, y: number): { page: CanvasPage; named: boolean } | null => {
    const band = LABEL_BAND / camera.current.z
    for (let i = pages.length - 1; i >= 0; i--) {
      const p = pages[i]!
      if (contains(p, x, y)) return { page: p, named: false }
      if (contains({ ...p, y: p.y - band, height: band }, x, y)) return { page: p, named: true }
    }
    return null
  }

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.target !== event.currentTarget) return
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const key = event.key
    if (opened || focused) {
      if (key === 'ArrowRight') stepOpened(1)
      else if (key === 'ArrowLeft') stepOpened(-1)
      else return
    } else if (key === 'ArrowRight') stepSelection(1)
    else if (key === 'ArrowLeft') stepSelection(-1)
    else if (key === 'Enter' && shownSelection.length === 1) setFocused(shownSelection[0]!)
    else if (event.shiftKey && event.code === 'Digit1') land()
    else if (event.shiftKey && event.code === 'Digit0') zoomAround(1)
    else if (key === '+' || key === '=') zoomAround(stepZoom(camera.current.z, 1))
    else if (key === '-') zoomAround(stepZoom(camera.current.z, -1))
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const onPointerDown = (event: React.PointerEvent): void => {
    if (event.button !== 0 && event.button !== 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const { sx, sy } = screenPoint(event)
    const at = toCanvas(sx, sy)
    stage.current?.focus({ preventScroll: true })
    drag.current = { sx, sy, camera: camera.current, moved: false }
    if (event.button === 1) return
    const under = frameAt(at.x, at.y)
    if (focused) {
      // Outside an opened frame the page comes back, as Esc does.
      if (under?.page.id !== focused) setFocused(null)
      return
    }
    if (!under) {
      if (!event.shiftKey) setSelection([])
      editor?.clearPick()
      return
    }
    const { page, named } = under
    // Comment and Edit pick what is in a frame on release, unless the press pans.
    if (mode && !named && !event.shiftKey) {
      drag.current.pick = {
        page: page.id,
        x: at.x - page.x,
        y: at.y - page.y,
        at: { x: event.clientX, y: event.clientY },
      }
      return
    }
    editor?.clearPick()
    setSelection(
      event.shiftKey
        ? shownSelection.includes(page.id)
          ? shownSelection.filter((s) => s !== page.id)
          : [...shownSelection, page.id]
        : [page.id],
    )
  }

  const onPointerMove = (event: React.PointerEvent): void => {
    const held = drag.current
    const { sx, sy } = screenPoint(event)
    if (!held) {
      const point = toCanvas(sx, sy)
      const id = focused ? null : (frameAt(point.x, point.y)?.page.id ?? null)
      if (id !== hovered) setHovered(id)
      // Outlining what is under the pointer inside a frame, as the editor's modes do.
      if (mode && !focused) {
        const at = toCanvas(sx, sy)
        const page = pages.find((p) => contains(p, at.x, at.y))
        for (const [pid, frame] of editorFrames.current) if (pid !== page?.id) frame.leave()
        if (page) editorFrames.current.get(page.id)?.point(at.x - page.x, at.y - page.y)
      }
      return
    }
    if (!held.moved && Math.hypot(sx - held.sx, sy - held.sy) > DRAG_SLOP) {
      held.moved = true
      setPanning(true)
      followMoved.current?.()
      if (focused) {
        leaveInPlace.current = true
        setFocused(null)
      }
    }
    if (!held.moved) return
    place({
      ...held.camera,
      x: held.camera.x + (sx - held.sx),
      y: held.camera.y + (sy - held.sy),
    })
  }

  const onPointerUp = (): void => {
    const held = drag.current
    drag.current = null
    setPanning(false)
    if (held && !held.moved && held.pick) {
      setSelection([])
      editorFrames.current.get(held.pick.page)?.pick(held.pick.x, held.pick.y, held.pick.at)
    }
  }

  const onDoubleClick = (event: React.MouseEvent): void => {
    if (viewerMode === 'comment' || focused) return
    const { sx, sy } = screenPoint(event)
    const at = toCanvas(sx, sy)
    const under = frameAt(at.x, at.y)
    if (under) setFocused(under.page.id)
  }

  // Until the shown page is one of the document's, its empty layout says nothing about the board.
  const empty =
    layout !== null &&
    layout.pages.length === 0 &&
    layout.notes.length === 0 &&
    (doc!.canvases.length === 0 || doc!.canvases.some((c) => c.id === shownKey))
  const { failed: failedFrames, forget: forgetFailed } = useFailedFrames(url)
  // Retry loads a failed frame again, in a new frame.
  const [retries, setRetries] = useState<ReadonlyMap<string, number>>(() => new Map())
  const retryFrame = (p: { id: string; file: string }) => {
    forgetFailed(p.file)
    setRetries((was) => new Map(was).set(p.id, (was.get(p.id) ?? 0) + 1))
  }
  const selectedPages = pages.filter((p) => shownSelection.includes(p.id))
  const flashedPage = flash ? pages.find((p) => p.id === flash.id) : undefined
  const selectedBox = union(selectedPages)
  const soleSelected = selectedPages.length === 1 ? selectedPages[0]!.id : null
  const writingPages = new Set([
    ...(agents
      .filter((a) => a.doing && a.doing !== 'read')
      .map((a) => agentPages.get(a.sessionId)?.id)
      .filter(Boolean) as string[]),
    ...(states?.held.keys() ?? []),
  ])
  // A frame whose file the host answered with an error: it says why in its place.
  const faultOf = (p: { file: string }): number | null =>
    files.has(p.file) ? (failedFrames.get(p.file) ?? null) : null
  const faults = new Set(pages.filter((p) => faultOf(p) !== null).map((p) => p.id))
  // The Pages card marks a frame the agent's call writes now with the turn's dots, else its mark.
  const writingMarks = states
    ? new Map(
        [...states.held].map(([id, w]) => [
          id,
          states.writing?.frame === id ? <TurnDots phase="working" /> : w.mark,
        ]),
      )
    : undefined
  const drawing = new Map<string, CanvasAgent>()
  for (const a of agents) {
    const p = agentPages.get(a.sessionId)
    if (a.doing === 'draw' && p) drawing.set(p.id, a)
  }
  const openedPage = opened ? pages.find((p) => p.id === opened.id) : undefined
  const openedAt = focusedPage ? pages.indexOf(focusedPage) : -1

  // Pages added or resized since the camera last moved.
  useLayoutEffect(() => fitLabels(layers.current[1], camera.current.z))

  const firstLayer = useCallback((el: HTMLDivElement | null) => {
    if (el) layers.current[0] = el
  }, [])
  const secondLayer = useCallback((el: HTMLDivElement | null) => {
    if (el) layers.current[1] = el
  }, [])

  const onFrameKey = useCallback(
    (key: PageKey) => {
      if (key === 'ArrowRight') stepOpened(1)
      else if (key === 'ArrowLeft') stepOpened(-1)
      else if (key === 'Escape' && !editor?.escape()) setFocused(null)
    },
    [stepOpened, editor, setFocused],
  )

  return (
    <div
      ref={root}
      className="k-ce"
      data-narrow={tier === 'narrow' ? '' : undefined}
      data-phase={phase ?? undefined}
      data-opened={focused ? '' : undefined}
    >
      <AgentCursorStyles />
      <div
        ref={stage}
        tabIndex={0}
        role="region"
        aria-roledescription={t('canvas.role')}
        aria-label={title}
        onKeyDown={onKeyDown}
        className="k-ce__stage"
      >
        {/* The frames and notes; they take no pointer, but their scripts keep running. */}
        <div ref={firstLayer} inert className="k-ce__layer">
          {pages.map((p, i) => {
            const blank = !files.has(p.file)
            const agent = drawing.get(p.id)
            return (
              <div
                key={p.id}
                className="k-ce-page"
                data-working={writingPages.has(p.id) ? '' : undefined}
                data-changed={marked.has(p.id) ? '' : undefined}
                data-hover={hovered === p.id && !focused ? '' : undefined}
                data-writing={states?.writing?.frame === p.id ? '' : undefined}
                data-dim={focused && focused !== p.id ? '' : undefined}
                style={
                  {
                    left: p.x,
                    top: p.y,
                    width: p.width,
                    height: p.height,
                    '--i': Math.min(i, 16),
                  } as React.CSSProperties
                }
              >
                {blank ? (
                  <div className="k-ce-page__blank" data-agent={agent ? '' : undefined}>
                    <b>
                      {agent
                        ? t('board.page.drawing', { agent: agent.name })
                        : t('board.page.blank')}
                    </b>
                    {!agent && <span>{t('board.page.blankHint')}</span>}
                  </div>
                ) : live.has(p.id) && faultOf(p) === null ? (
                  <CanvasFrame
                    key={retries.get(p.id) ?? 0}
                    src={framePageUrl(
                      url,
                      { version, loadFrom },
                      { group: 0, index: 1, file: p.file },
                    )}
                    title={p.name}
                    width={p.width}
                    height={p.height}
                    editor={editor}
                    page={indexInDoc(p.id)}
                    onSettled={() => pageSettled(p.id)}
                    register={(frame) => {
                      if (frame) frames.current.set(p.id, frame)
                      else frames.current.delete(p.id)
                    }}
                    registerEditor={(frame) => {
                      if (frame) editorFrames.current.set(p.id, frame)
                      else editorFrames.current.delete(p.id)
                    }}
                  />
                ) : thumbnails && near.has(p.id) ? (
                  <div className="k-ce-page__thumb">
                    <FrameThumb artifactId={artifactId} version={version} frame={p.id} />
                  </div>
                ) : (
                  <div className="k-ce-page__idle">
                    {faultOf(p) === null && (states?.waitingFor ?? p.name)}
                  </div>
                )}
                {showingBefore && compare && comparePage?.id === p.id && !focused && (
                  <div className="k-vt-before" data-unscaled="">
                    <ArtifactIframe
                      src={framePageUrl(
                        url,
                        { version: compare.before, loadFrom: new Map() },
                        { group: 0, index: 1, file: p.file },
                      )}
                      title={t('compare.beforeTitle', { name: p.name, version: compare.before })}
                      style={{ width: p.width, height: p.height }}
                    />
                    <span className="k-vt-before__tag">
                      {t('compare.before', { version: compare.before })}
                    </span>
                  </div>
                )}
              </div>
            )
          })}
          {layout?.notes.map((n) => (
            <NoteView
              key={n.id}
              note={n}
              pages={pages}
              doneBy={n.kind === 'sticky' && n.by ? sessionName(n.by) : null}
            />
          ))}
        </div>
        <div
          aria-hidden
          className={cn('k-ce__overlay', panning ? 'cursor-grabbing' : 'cursor-default')}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            drag.current = null
            setPanning(false)
          }}
          onPointerLeave={() => setHovered(null)}
          onDoubleClick={onDoubleClick}
        />
        {/* What draws over the canvas: names and marks, the selection and its bar, the agents. */}
        <div ref={secondLayer} className="k-ce__layer k-ce__ui">
          {pages.map((p) => {
            const count = comments.get(p.id) ?? 0
            // A frame selected alone carries its actions in its own name row.
            const acted = soleSelected === p.id && !focused && !panning
            return (
              <div
                key={p.id}
                className="k-ce-label"
                data-width={p.width}
                data-selected={shownSelection.includes(p.id) ? '' : undefined}
                data-dim={focused && focused !== p.id ? '' : undefined}
                style={{
                  left: p.x,
                  top: `calc(${p.y}px - 24px * var(--unscale))`,
                  width: p.width,
                }}
              >
                <span className="k-ce-label__name">{p.name}</span>
                {hovered === p.id && !acted && (
                  <span className="k-ce-label__size">{`${p.width} × ${p.height}`}</span>
                )}
                {count > 0 && (
                  <span className="k-ce-label__mark">
                    <HugeiconsIcon icon={Comment01Icon} size={11} strokeWidth={2} />
                    {count}
                  </span>
                )}
                {marked.has(p.id) && !acted && (
                  <span className="k-ce-label__changed">
                    {t('pages.version', { version: marks?.get(p.id) ?? version })}
                  </span>
                )}
                {acted && actions && (
                  <FrameActs
                    artifactId={artifactId}
                    frame={p}
                    readOnly={readOnly}
                    tweaks={frameParams.has(p.id)}
                    actions={actions}
                    onRetry={faults.has(p.id) ? () => retryFrame(p) : null}
                    onOpen={() => setFocused(p.id)}
                    onTweak={() => {
                      setSelection([p.id])
                      toggleTweaks(true)
                    }}
                  />
                )}
                {states?.held.get(p.id) && (
                  <FrameFlag
                    writer={states.held.get(p.id)!}
                    live={states.writing?.frame === p.id}
                  />
                )}
              </div>
            )
          })}
          {pages.map((p) => {
            const status = faultOf(p)
            if (status === null) return null
            const reason = t('viewer.frameFailedWhy', { file: p.file, version })
            return (
              <div
                key={`fault:${p.id}`}
                className="k-ce-fault"
                style={{ left: p.x, top: p.y, width: p.width, height: p.height }}
              >
                <div
                  className="k-ce-fault__screen"
                  style={{
                    width: `calc(${p.width}px / var(--unscale))`,
                    height: `calc(${p.height}px / var(--unscale))`,
                  }}
                >
                  <PieceFault
                    title={t('viewer.frameFailed')}
                    retry={{ label: t('viewer.retry'), run: () => retryFrame(p) }}
                    reason={status === 503 ? t('viewer.error.unavailable') : reason}
                    actions={
                      <>
                        <Button size="sm" variant="secondary" onClick={() => retryFrame(p)}>
                          {t('viewer.retry')}
                        </Button>
                        {states?.ask && (
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<span className="aps-ask__mark">{states.ask.mark}</span>}
                            onClick={() => states.ask!.repair(p.file, reason)}
                          >
                            {t('sheet.ask', { agent: states.ask.agent })}
                          </Button>
                        )}
                      </>
                    }
                  />
                </div>
              </div>
            )
          })}
          {flashedPage && (
            <span
              key={flash!.seq}
              aria-hidden
              className="k-ce-flash"
              style={{
                left: flashedPage.x,
                top: flashedPage.y,
                width: flashedPage.width,
                height: flashedPage.height,
              }}
            />
          )}
          {!focused &&
            selectedPages.map((p) => (
              <div
                key={p.id}
                className="k-ce-sel"
                style={{ left: p.x, top: p.y, width: p.width, height: p.height }}
              />
            ))}
          {selectedBox && selectedPages.length > 1 && actions && !focused && !panning && (
            <FrameBar
              box={selectedBox}
              frames={selectedPages}
              readOnly={readOnly}
              compact={tier === 'narrow'}
              controls={controls}
              faulted={pages.filter((p) => faults.has(p.id) && !shownSelection.includes(p.id))}
              actions={actions}
            />
          )}
          <div className="ui-agc k-ce-agents">
            {agents.map((agent) => {
              const at = pointerAt(agent)
              if (!at || states?.writing?.session === agent.sessionId) return null
              return (
                <div key={agent.sessionId}>
                  {at.box && agent.doing === 'write' && (
                    <span
                      className="k-ce-working"
                      style={{
                        left: at.box.x,
                        top: at.box.y,
                        width: at.box.width,
                        height: at.box.height,
                      }}
                    />
                  )}
                  <div
                    className="k-ce-pointer"
                    style={{ transform: `translate(${at.x}px, ${at.y}px) scale(var(--unscale))` }}
                  >
                    <AgentPointer
                      agent={{
                        id: agent.sessionId,
                        name: agent.name,
                        avatar: <AgentMark agent={agent.agentId} size={12} hostId={agent.hostId} />,
                      }}
                      x={0}
                      y={0}
                      doing={doingText(t, agent, agentPages.get(agent.sessionId)?.name ?? null)}
                      dim={following !== null && following !== agent.sessionId}
                    />
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        {opened && openedPage && focused === opened.id && faultOf(openedPage) === null && (
          <OpenedFrame
            key={openedPage.id}
            page={openedPage}
            opened={opened}
            src={framePageUrl(
              url,
              { version, loadFrom },
              { group: 0, index: 1, file: openedPage.file },
            )}
            origin={url.slice(0, -1)}
            editor={editor}
            index={indexInDoc(openedPage.id)}
            mode={mode}
            reloads={reloads}
            scroller={scroller}
            scrollTarget={{ panel, artifactId, version, page: `frame:${openedPage.id}` }}
            shouldRestore={() => restorableOpenedRef.current?.frameId === openedPage.id}
            onRestored={() => {
              if (restorableOpenedRef.current?.frameId === openedPage.id) {
                restorableOpenedRef.current = { panel, frameId: null }
              }
            }}
            onScroll={(scrolled) => {
              place({ ...opened.camera, y: opened.camera.y - scrolled })
              editor?.recomputeAnchor()
            }}
            onKey={onFrameKey}
            onPicked={() => stage.current?.focus({ preventScroll: true })}
            before={
              showingBefore && compare
                ? {
                    version: compare.before,
                    src: framePageUrl(
                      url,
                      { version: compare.before, loadFrom: new Map() },
                      { group: 0, index: 1, file: openedPage.file },
                    ),
                  }
                : null
            }
          />
        )}
      </div>

      {doc && (
        <ViewerSlot slot="left">
          <PagesCard
            doc={doc}
            canvasKey={canvasKey}
            selection={shownSelection}
            opened={focused}
            changed={changed}
            marking={marking}
            marks={marks}
            comments={comments}
            faults={faults}
            writing={writingMarks}
            artifactId={artifactId}
            version={version}
            onPage={(id) => setViewerState(artifactId, { page: id, selection: [], opened: null })}
            onFrame={(frame) => {
              const page = doc.pages.find((p) => p.id === frame)
              if (!page) return
              revealAsked.current = frame
              setViewerState(artifactId, (s) => ({
                page: page.canvas,
                selection: [frame],
                opened: s.opened && page.canvas === canvasKey ? frame : null,
              }))
              if (page.canvas === shownKey && !focused) {
                revealAsked.current = null
                const placed = pages.find((p) => p.id === frame)
                if (placed) revealFrame(placed)
              }
            }}
            onOpen={(frame) => {
              const page = doc.pages.find((p) => p.id === frame)
              if (page)
                setViewerState(artifactId, { page: page.canvas, selection: [frame], opened: frame })
            }}
          />
        </ViewerSlot>
      )}
      {layout && tweaksOpen && (
        <ViewerSlot slot="right">
          <TweakCard
            artifactId={artifactId}
            version={version}
            page={tweakPage ?? null}
            params={tweakPage ? (frameParams.get(tweakPage.id) ?? null) : null}
            frameOf={() => (tweakPage ? (editorFrames.current.get(tweakPage.id) ?? null) : null)}
            readOnly={readOnly}
          />
        </ViewerSlot>
      )}
      {empty && !readOnly && (
        <StageNote
          kind={null}
          title={t('viewer.noFrames')}
          text={
            states?.ask
              ? t('viewer.noFramesHint', { agent: states.ask.agent })
              : t('viewer.noFramesHintAny')
          }
        >
          {states?.ask && (
            <Button
              size="sm"
              variant="secondary"
              icon={<span className="aps-ask__mark">{states.ask.mark}</span>}
              onClick={states.ask.whole}
            >
              {t('sheet.ask', { agent: states.ask.agent })}
            </Button>
          )}
        </StageNote>
      )}
      <CanvasTools
        opened={
          focusedPage
            ? {
                where: t('present.position', {
                  name: `${pageNumber} ${pageName}`,
                  number: openedAt + 1,
                  count: pages.length,
                }),
                first: openedAt <= 0,
                last: openedAt >= pages.length - 1,
                onStep: stepOpened,
                onBack: () => setFocused(null),
              }
            : null
        }
        frames={
          !focusedPage && pages.length > 1
            ? {
                count: pages.length,
                at:
                  shownSelection.length === 1
                    ? pages.findIndex((p) => p.id === shownSelection[0])
                    : null,
                onStep: stepSelection,
              }
            : null
        }
        tweaks={
          !readOnly && (!focusedPage || frameParams.has(focusedPage.id))
            ? { open: tweaksOpen, toggle: () => toggleTweaks(!tweaksOpen) }
            : null
        }
        compare={compareSwitch}
        ask={
          ask &&
          (shownSelection.length > 0 && actions?.handOff
            ? { ...ask, onAsk: () => actions.handOff(shownSelection) }
            : ask)
        }
      />
      <CanvasZoom
        controls={controls}
        fit={focusedPage ? fit : null}
        onFit={(next) => setViewerState(artifactId, { fit: next })}
        onZoom={(direction) => zoomAround(stepZoom(camera.current.z, direction))}
        onWidth={land}
        onScale={(z) => zoomAround(z)}
      />
      {opened && opened.long && openedPage && (
        <OpenedPosition opened={opened} page={openedPage} scroller={scroller} />
      )}
    </div>
  )
})

/**
 * An opened frame, live, at reading size over its picture on the canvas: a long one scrolls in
 * place, which moves the camera with it, so the page around stays where the frame is.
 */
function OpenedFrame({
  page,
  opened,
  src,
  origin,
  editor,
  index,
  mode,
  reloads,
  scroller,
  scrollTarget,
  shouldRestore,
  onRestored,
  onScroll,
  onKey,
  onPicked,
  before,
}: {
  page: CanvasPage
  opened: Opened
  src: string
  origin: string
  editor: ArtifactEditor | undefined
  index: number
  mode: 'select' | 'comment' | null
  reloads: number
  scroller: React.RefObject<HTMLDivElement | null>
  scrollTarget: ArtifactScrollTarget
  shouldRestore: () => boolean
  onRestored: () => void
  onScroll: (scrolled: number) => void
  onKey: (key: PageKey) => void
  onPicked: () => void
  /** The version before, shown over the frame instead of it. */
  before: { version: number; src: string } | null
}) {
  const { t } = useTranslation('artifacts')
  const { frame, ref: frameRef, onLoad } = useKeyedFrame(editor, index, origin, onKey)
  const [loaded, setLoaded] = useState(false)
  const width = page.width * opened.z
  const height = page.height * opened.z
  const scrollTargetRef = useRef(scrollTarget)
  const onScrollRef = useRef(onScroll)
  const shouldRestoreRef = useRef(shouldRestore)
  const onRestoredRef = useRef(onRestored)
  const initializedPanelRef = useRef<string | null>(null)
  const prevVersionRef = useRef(scrollTarget.version)
  useLayoutEffect(() => {
    scrollTargetRef.current = scrollTarget
    onScrollRef.current = onScroll
    shouldRestoreRef.current = shouldRestore
    onRestoredRef.current = onRestored
  })
  const maxScroll = Math.max(0, opened.y + height + opened.bottom - opened.viewHeight)
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const target: ArtifactScrollTarget = {
      panel: scrollTarget.panel,
      artifactId: scrollTarget.artifactId,
      version: scrollTarget.version,
      page: scrollTarget.page,
    }
    if (initializedPanelRef.current === null) {
      initializedPanelRef.current = target.panel
      prevVersionRef.current = target.version
      if (!shouldRestoreRef.current()) return
      const saved = savedArtifactScroll(target)
      onRestoredRef.current()
      if (!saved) return
      const clamped = clampArtifactScrollPosition(saved, { maxX: 0, maxY: maxScroll })
      el.scrollTo({ top: clamped.y, behavior: 'instant' })
      onScrollRef.current(el.scrollTop)
      return
    }
    if (initializedPanelRef.current !== target.panel) {
      saveArtifactScroll(
        {
          panel: initializedPanelRef.current,
          artifactId: target.artifactId,
          version: prevVersionRef.current,
          page: target.page,
        },
        { x: 0, y: el.scrollTop },
      )
      initializedPanelRef.current = target.panel
      prevVersionRef.current = target.version
      const saved = savedArtifactScroll(target)
      onRestoredRef.current()
      const clamped = clampArtifactScrollPosition(saved ?? { x: 0, y: 0 }, {
        maxX: 0,
        maxY: maxScroll,
      })
      el.scrollTo({ top: clamped.y, behavior: 'instant' })
      onScrollRef.current(el.scrollTop)
      return
    }
    if (prevVersionRef.current !== target.version) {
      saveArtifactScroll(
        {
          panel: target.panel,
          artifactId: target.artifactId,
          version: prevVersionRef.current,
          page: target.page,
        },
        { x: 0, y: el.scrollTop },
      )
      prevVersionRef.current = target.version
    }
  }, [
    scroller,
    scrollTarget.panel,
    scrollTarget.artifactId,
    scrollTarget.version,
    scrollTarget.page,
    maxScroll,
  ])
  useEffect(() => {
    const el = scroller.current
    return () => {
      if (el) saveArtifactScroll(scrollTargetRef.current, { x: 0, y: el.scrollTop })
    }
  }, [scroller])
  return (
    <div
      ref={scroller}
      className="k-ce-open"
      style={{ left: opened.x, width }}
      onScroll={(event) => {
        const top = event.currentTarget.scrollTop
        saveArtifactScroll(scrollTargetRef.current, { x: 0, y: top })
        onScroll(top)
      }}
    >
      <div style={{ height: Math.max(opened.viewHeight, opened.y + height + opened.bottom) }}>
        <div className="k-ce-open__frame" style={{ top: opened.y, width, height }}>
          <ArtifactIframe
            iframeRef={frameRef}
            src={src}
            reloadSeq={reloads}
            title={page.name}
            onPortReady={onLoad}
            onLoad={() => setLoaded(true)}
            style={{
              width: page.width,
              height: page.height,
              transform: `scale(${opened.z})`,
              opacity: loaded ? 1 : 0,
            }}
          />
          {mode && frame && !before && (
            <PickLayer frame={frame} scale={opened.z} mode={mode} onDone={onPicked} />
          )}
          {before && (
            <div className="k-vt-before">
              <ArtifactIframe
                src={before.src}
                title={t('compare.beforeTitle', { name: page.name, version: before.version })}
                style={{
                  width: page.width,
                  height: page.height,
                  transform: `scale(${opened.z})`,
                }}
              />
              <span className="k-vt-before__tag">
                {t('compare.before', { version: before.version })}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** How far down a long opened frame is, beside it. */
function OpenedPosition({
  opened,
  page,
  scroller,
}: {
  opened: Opened
  page: CanvasPage
  scroller: React.RefObject<HTMLDivElement | null>
}) {
  const [scrolled, setScrolled] = useState(0)
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const onScroll = () => setScrolled(el.scrollTop)
    const frame = requestAnimationFrame(onScroll)
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('scroll', onScroll)
    }
  }, [scroller, opened])
  const height = page.height * opened.z
  const viewHeight = opened.viewHeight
  return (
    <PositionBar
      left={opened.x + page.width * opened.z + 8}
      top={opened.y}
      track={viewHeight - opened.y - opened.bottom}
      view={viewHeight}
      range={opened.y + height + opened.bottom - viewHeight}
      scrolled={scrolled}
    />
  )
}

function doingText(
  t: TFunction<'artifacts'>,
  agent: CanvasAgent,
  page: string | null,
): string | null {
  switch (agent.doing) {
    case 'read':
      return page ? t('board.agent.reading', { page }) : t('board.agent.readingArtifact')
    case 'write':
      return page ? t('board.agent.writing', { page }) : t('board.agent.writingArtifact')
    case 'draw':
      return page ? t('board.agent.drawing', { page }) : t('board.agent.writingArtifact')
    case 'move':
      return page ? t('board.agent.moving', { page }) : t('board.agent.writingArtifact')
    default:
      return null
  }
}

/** The bar over frames selected together: how many, and asking an agent about them. */
function FrameBar({
  box,
  frames,
  readOnly,
  compact,
  controls,
  faulted,
  actions,
}: {
  box: Box
  frames: CanvasPage[]
  readOnly: boolean
  /** Narrow: the bar is as short as it gets, so it fits over a frame in the side panel. */
  compact: boolean
  controls: CanvasControls
  /** The other frames that cannot show, whose marks the bar leaves in sight. */
  faulted: readonly Box[]
  actions: DocPageActions
}) {
  const { t } = useTranslation('artifacts')
  const { zoom } = useCanvasState(controls)
  // Over the selection, the bar would cover a frame that cannot show: it goes under instead.
  const below = faulted.some(
    (p) =>
      p.x < box.x + (compact ? FBAR_NARROW : FBAR_WIDE) / zoom &&
      p.x + p.width > box.x &&
      p.y < box.y &&
      p.y + p.height > box.y - FBAR_RISE / zoom,
  )
  return (
    <div
      className="k-ce-fbar"
      onPointerDown={(event) => event.stopPropagation()}
      data-below={below ? '' : undefined}
      style={{
        left: box.x,
        top: below
          ? `calc(${box.y + box.height}px + 8px * var(--unscale))`
          : `calc(${box.y}px - 30px * var(--unscale))`,
      }}
    >
      <span className="k-ce-fbar__count">{t('frame.count', { count: frames.length })}</span>
      {!readOnly && (
        <BarAct
          label={t('frame.ask')}
          icon={AiMagicIcon}
          onClick={() => actions.handOff(frames.map((f) => f.id))}
        >
          {t('frame.ask')}
        </BarAct>
      )}
    </div>
  )
}

/**
 * A frame's actions at the end of its own name row while it is selected alone: Open, Present,
 * Copy link and the rest under More, so nothing floats over the frames around it.
 */
function FrameActs({
  artifactId,
  frame,
  readOnly,
  tweaks,
  actions,
  onRetry,
  onOpen,
  onTweak,
}: {
  artifactId: string
  frame: CanvasPage
  readOnly: boolean
  tweaks: boolean
  actions: DocPageActions
  /** Loads the frame again, when it could not show. */
  onRetry: (() => void) | null
  onOpen: () => void
  onTweak: () => void
}) {
  const { t } = useTranslation('artifacts')
  const copyLink = () => {
    void copyOrTell(artifactLink(artifactId, { kind: 'frame', id: frame.id }), () =>
      toast(t('frame.linkCopied', { name: frame.name })),
    )
  }
  const more = [
    ...(onRetry
      ? [{ label: t('viewer.retry'), icon: ArrowReloadHorizontalIcon, onSelect: onRetry }]
      : []),
    ...(!readOnly
      ? [{ label: t('frame.ask'), icon: AiMagicIcon, onSelect: () => actions.handOff([frame.id]) }]
      : []),
    ...(!readOnly && tweaks
      ? [{ label: t('board.page.tweak'), icon: SlidersHorizontalIcon, onSelect: onTweak }]
      : []),
    ...(actions.download
      ? [
          {
            label: t('canvas.downloadPng'),
            icon: Download04Icon,
            onSelect: () => actions.download?.(frame),
          },
        ]
      : []),
  ]
  return (
    <span className="k-ce-acts" onPointerDown={(event) => event.stopPropagation()}>
      <button
        type="button"
        className="k-ce-acts__btn"
        data-primary=""
        title={t('frame.open')}
        onClick={onOpen}
      >
        {t('frame.open')}
        <kbd className="k-ce-acts__kbd" aria-hidden>
          ↵
        </kbd>
      </button>
      <button
        type="button"
        className="k-ce-acts__btn"
        aria-label={t('canvas.presentFrom')}
        title={t('canvas.presentFrom')}
        onClick={() => actions.present(frame)}
      >
        <HugeiconsIcon icon={PlayIcon} size={16} strokeWidth={1.9} />
      </button>
      <button
        type="button"
        className="k-ce-acts__btn"
        aria-label={t('frame.copyLink')}
        title={t('frame.copyLink')}
        onClick={copyLink}
      >
        <HugeiconsIcon icon={Link01Icon} size={16} strokeWidth={1.9} />
      </button>
      {more.length > 0 && (
        <Dropdown
          side="bottom"
          align="end"
          items={more}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="k-ce-acts__btn"
              aria-label={t('frame.more', { name: frame.name })}
              title={t('viewer.more')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <HugeiconsIcon icon={MoreHorizontalIcon} size={16} strokeWidth={1.9} />
            </button>
          )}
        />
      )}
    </span>
  )
}

function BarAct({
  label,
  icon,
  primary,
  children,
  onClick,
}: {
  label: string
  icon?: IconSvgElement
  primary?: boolean
  children?: React.ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="k-ce-fbar__btn"
      data-primary={primary ? '' : undefined}
      aria-label={children ? undefined : label}
      title={label}
      onClick={onClick}
    >
      {icon && <HugeiconsIcon icon={icon} size={16} strokeWidth={1.9} />}
      {children}
    </button>
  )
}

/** The tools under a canvas: the opened frame's neighbours and the way back, then the tweaks. */
function CanvasTools({
  opened,
  frames,
  tweaks,
  compare,
  ask,
}: {
  opened: {
    where: string
    first: boolean
    last: boolean
    onStep: (step: 1 | -1) => void
    onBack: () => void
  } | null
  /** The whole page's frames, walked one by one; `at` is the only one selected, from 0. */
  frames: { count: number; at: number | null; onStep: (step: 1 | -1) => void } | null
  tweaks: { open: boolean; toggle: () => void } | null
  compare: CompareSwitch | null
  ask: DockAsk | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()
  return (
    <ViewerDock
      ask={ask}
      tools={[
        frames && {
          id: 'frames',
          group: 'pager',
          node: (
            <>
              <DockButton
                label={t('canvas.previousFrame')}
                icon={ArrowLeft01Icon}
                disabled={frames.at === 0}
                onClick={() => frames.onStep(-1)}
              />
              {/* As wide as the longer of the two, so walking the frames moves nothing. */}
              <span className="avs-dock__count avs-dock__either" aria-live="polite">
                <span hidden={frames.at !== null}>
                  {t('pages.frames', { count: frames.count })}
                </span>
                <span hidden={frames.at === null}>
                  {t('canvas.counter', { number: (frames.at ?? 0) + 1, count: frames.count })}
                </span>
              </span>
              <DockButton
                label={t('canvas.nextFrame')}
                icon={ArrowRight01Icon}
                disabled={frames.at === frames.count - 1}
                onClick={() => frames.onStep(1)}
              />
            </>
          ),
        },
        opened && {
          id: 'pager',
          group: 'pager',
          node: (
            <>
              <DockButton
                label={t('canvas.previous')}
                icon={ArrowLeft01Icon}
                disabled={opened.first}
                onClick={() => opened.onStep(-1)}
              />
              <span className="avs-dock__count">{opened.where}</span>
              <DockButton
                label={t('canvas.next')}
                icon={ArrowRight01Icon}
                disabled={opened.last}
                onClick={() => opened.onStep(1)}
              />
            </>
          ),
        },
        opened && {
          id: 'back',
          group: 'back',
          node: (
            <DockButton label={t('frame.back')} onClick={opened.onBack}>
              {tier === 'narrow' ? t('frame.backShort') : t('frame.back')}
              {tier === 'wide' && <Kbd>Esc</Kbd>}
            </DockButton>
          ),
        },
        compare && compareTool(compare, t),
        tweaks && {
          id: 'tweaks',
          group: 'tweaks',
          node: (
            <DockButton
              label={t('board.top.tweaks')}
              icon={SlidersHorizontalIcon}
              pressed={tweaks.open}
              onClick={tweaks.toggle}
            />
          ),
          more: [
            { label: t('board.top.tweaks'), icon: SlidersHorizontalIcon, onSelect: tweaks.toggle },
          ],
        },
      ]}
    />
  )
}

/** The canvas's zoom; an opened frame has the ways it can fit the view instead. */
function CanvasZoom({
  controls,
  fit,
  onFit,
  onZoom,
  onWidth,
  onScale,
}: {
  controls: CanvasControls
  /** How the opened frame fits; null while none is open. */
  fit: FitMode | null
  onFit: (fit: FitMode) => void
  onZoom: (direction: 1 | -1) => void
  onWidth: () => void
  onScale: (zoom: number) => void
}) {
  const { t } = useTranslation('artifacts')
  const { zoom } = useCanvasState(controls)
  const label = t('canvas.zoom', { percent: Math.round(zoom * 100) })
  if (fit !== null) {
    return (
      <ViewerZoom label={label} name={t('reading.fit.label')} items={fitItems(fit, onFit, t)} />
    )
  }
  return (
    <ViewerZoom
      label={label}
      name={t('tools.zoom')}
      onStep={onZoom}
      items={[
        { label: t('canvas.fitWidth'), onSelect: onWidth },
        ...[0.5, 1, 2].map((z, i) => ({
          label: t('canvas.zoom', { percent: z * 100 }),
          divider: i === 0,
          checked: Math.round(zoom * 100) === z * 100,
          onSelect: () => onScale(z),
        })),
      ]}
    />
  )
}

/**
 * The name flag of the agent writing a frame, on the frame's top right edge after its label's
 * marks: the turn's dots while its call writes the frame, its mark and name.
 */
function FrameFlag({ writer, live }: { writer: { name: string; mark: ReactNode }; live: boolean }) {
  return (
    <span className="k-agf-flag k-ce-label__flag" data-idle={live ? undefined : ''}>
      {live && <TurnDots phase="working" className="text-(--on-fill)" />}
      <span aria-hidden className="k-agf-mark">
        {writer.mark}
      </span>
      {writer.name}
    </span>
  )
}
