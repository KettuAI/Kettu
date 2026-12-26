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
import { Comment01Icon, PlusSignIcon, SparklesIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { animate, type AnimationPlaybackControls, type Transition } from 'motion/react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { AgentId } from '@shared/agents'
import type { ArtifactDoing, ArtifactFocus } from '@shared/artifacts'
import { CANVAS_BLANK_PAGE_HASH } from '@shared/artifact-canvas'
import type { PageKey } from '@shared/artifact-runtime/page-messages'
import { countCards, roomBeside, type SideCards } from '@shared/artifact-fit'
import { isFocusWithinArtifactViewer } from '@shared/artifact-left-card-focus'
import { bringIntoSight } from '@shared/artifact-sight'
import { whollyChanged } from '@shared/artifact-change-walk'
import type { Box, CanvasPage } from '@shared/canvas-doc'
import {
  constrainAxis,
  dominantAxis,
  marqueeRect,
  selectInMarquee,
  snapBox,
  unionBoxes,
  type SnapAxis,
} from '@shared/space-geometry'
import { AgentCursorStyles, AgentPointer } from '@renderer/components/affect/agent-cursors'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { dismissToast, undoToast } from '@renderer/components/ui/toast'
import type { ToastId } from '@renderer/components/affect/toaster'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useHostHas } from '@renderer/lib/host-features'
import { cameraGlide, openGlide, viewerCard } from '@renderer/lib/motion'
import { slideClear } from './card-room'
import { cn } from '@renderer/lib/utils'
import { ArtifactIframe } from './artifact-iframe'
import {
  cameraBeforeOpen,
  keepCameraBeforeOpen,
  saveCamera,
  savedCamera,
  setViewerState,
  useViewerState,
  type ViewerMode,
} from '@renderer/stores/artifact-viewer'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  between,
  fitBox,
  landOn,
  livePages,
  NAME_MIN_WIDTH,
  stepLive,
  stepZoom,
  zoomAt,
  type Camera,
  type Size,
} from './camera'
import {
  buildAddFrameOp,
  buildDeleteOps,
  buildFramePropOps,
  buildMoveOps,
  buildTidyOps,
  FRAME_PRESETS,
  NUDGE_PX,
  NUDGE_SHIFT_PX,
  renderGuides,
  SNAP_SCREEN_PX,
  splitDeletableFrames,
  type FramePreset,
  type FramePropPatch,
} from './canvas-arrange'
import { type CanvasControls } from './canvas-controls'
import {
  CanvasTools,
  CanvasZoom,
  FrameActs,
  FrameBar,
  FrameFlag,
  type DocPageActions,
} from './canvas-dock'
import { NoteView, OpenedFrame, OpenedPosition, type Opened } from './canvas-parts'
import { FrameThumb } from './canvas-present'
import { CanvasCommentPins } from './canvas-comment-pins'
import { CanvasFrame } from './canvas-view'
import { TweakCard } from './canvas-editor-panels'
import { contains, docLayout } from './canvas-model'
import { useEditorState, type ArtifactEditor, type EditorFrame } from './editor'
import { type CompareSwitch } from './compare-dock'
import { PagesCard } from './pages-card'
import { readingFit, type Room } from './reading'
import type { CanvasDocState } from './use-canvas-doc'
import { useFrameParams } from './use-frame-params'
import { framePageUrl } from './use-artifact'
import { type DockAsk } from './viewer-dock'
import { ViewerSlot } from './viewer-shell'
import { sideRoom, useShell } from './viewer-shell-context'
import { useFailedFrames } from './frame-failures'
import { PieceFault, StageNote } from './viewer-states'
import { useFollowControl, type AgentFollow } from './agent-follow-model'
import { showHeldLockToast } from './held-lock'
import './canvas-editor.css'

export { NoteView }
export type { DocPageActions }

/** What the viewer knows of the canvas besides its document: who writes which frame, and more. */
export interface CanvasStates {
  /** The frames an agent's running turn holds, which take no direct edit until it ends. */
  held: ReadonlyMap<
    string,
    { sessionId: string; name: string; mark: ReactNode; badge: ReactNode; live: boolean }
  >
  /**
   * The frame an agent's call is writing now, ringed in the writing color, and the session writing
   * it, whose flag stands for it there in place of its pointer.
   */
  writing?: { frame: string; session?: string } | null
  /** Follows the session holding a frame (offered from the held-delete toast). */
  onFollowSession?: (sessionId: string) => void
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
/** Duration of the tidy FLIP transition in milliseconds. */
const TIDY_FLIP_MS = 260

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

const SPACE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], [role="checkbox"], [role="switch"], [role="tab"], [role="treeitem"]'

const ARROW_WIDGET_SELECTOR =
  '[role="tree"], [role="radiogroup"], [role="tablist"], [role="separator"]'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"], [role="listbox"]',
    )
  ) {
    return true
  }
  return false
}

function isSpaceControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(SPACE_CONTROL_SELECTOR))
}

function isArrowWidgetTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(ARROW_WIDGET_SELECTOR))
}

type DragState =
  | {
      kind: 'pan'
      sx: number
      sy: number
      camera: Camera
      moved: boolean
      pick?: { page: string; x: number; y: number; at: { x: number; y: number } }
    }
  | {
      kind: 'frames'
      sx: number
      sy: number
      moved: boolean
      ids: string[]
      origins: Array<{ id: string; x: number; y: number; width: number; height: number }>
      bounds: Box
      others: Box[]
      nodes: HTMLElement[]
      dx: number
      dy: number
      collapseTo?: string
      toggleOff?: string
    }
  | {
      kind: 'marquee'
      sx: number
      sy: number
      start: { x: number; y: number }
      prior: string[]
      beforeMarquee: string[]
      moved: boolean
      lastKey: string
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
  sums = null,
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
  /** Each file's content hash, used to identify empty frames after save. */
  sums?: ReadonlyMap<string, string> | null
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
  const { where, insets, tier, cards, open } = useShell()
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
  const guidesRef = useRef<HTMLDivElement>(null)
  const marqueeRef = useRef<HTMLDivElement>(null)
  const pendingFlipRef = useRef<ReadonlyMap<string, { x: number; y: number }> | null>(null)
  const fitAfterTidyRef = useRef(false)
  const deleteToastsRef = useRef(new Map<number, ToastId>())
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
  const drag = useRef<DragState | null>(null)
  const [panning, setPanning] = useState(false)
  const [draggingFrames, setDraggingFrames] = useState(false)
  const [spaceHeld, setSpaceHeld] = useState(false)
  const spaceHeldRef = useRef(false)
  const [hovered, setHovered] = useState<string | null>(null)
  const [reading, setOpened] = useState<Opened | null>(null)
  const arrangeMode = viewerMode === 'edit' && !focused && !readOnly
  const isBlank = useCallback(
    (p: Pick<CanvasPage, 'file'>) =>
      !files.has(p.file) || sums?.get(p.file) === CANVAS_BLANK_PAGE_HASH,
    [files, sums],
  )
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
  // without real content yet has nothing to load. The others near the view show their pictures.
  const syncLive = useCallback(() => {
    cancelAnimationFrame(liveFrame.current)
    liveFrame.current = requestAnimationFrame(() => {
      const around = livePages(pages, camera.current, view.current)
        .map((i) => pages[i]!)
        .filter((p) => !isBlank(p))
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
  }, [pages, isBlank])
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
    controls.publish({ x, y, zoom: z, fitted: atFit.current })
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
  const fitAllTidied = useCallback(() => {
    if (!layout?.bounds || layout.bounds.width === 0) return
    const beside = roomBeside(countCards(null, covered.current.open), sideRoom(view.current.width))
    moveTo(fitBox(layout.bounds, view.current, top, OPEN_BOTTOM, beside.left, beside.right), false)
  }, [layout, top, moveTo])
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
      : unionBoxes(pages.filter((p) => shownSelection.includes(p.id)))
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
          const box = unionBoxes(pages.filter((p) => shownSelection.includes(p.id)))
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
  const followControl = useFollowControl()
  const followMoved = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    followMoved.current = followControl.following
      ? followControl.stop
      : follow?.following
        ? follow.onMoved
        : undefined
  })

  // Reload loads every live page again, in place.
  const [mountedAt] = useState(reloads)
  useEffect(() => {
    if (reloads === mountedAt) return
    for (const frame of frames.current.values()) frame.setAttribute('src', frame.src)
  }, [reloads, mountedAt])

  useEffect(() => {
    syncLive()
    return () => cancelAnimationFrame(liveFrame.current)
  }, [syncLive])

  useEffect(
    () => () => {
      glideTo.current?.stop()
    },
    [],
  )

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

  // Comment pins comments on any view; Edit edits elements inside an opened frame, while on the
  // whole canvas page Edit arranges frames directly.
  useEffect(() => {
    if (!editor) return
    const next =
      viewerMode === 'comment'
        ? 'comment'
        : viewerMode === 'edit' && !readOnly && focused !== null
          ? 'select'
          : null
    editor.setMode(next)
    if (next === null) editor.clearPick()
  }, [editor, viewerMode, readOnly, focused])
  const mode = editor ? editing.mode : null

  // Arrange actions: add empty frame, tidy rows (with FLIP animation), delete with undo & lock check,
  // and update frame properties from the right card.
  const addFrame = useCallback(
    (preset: FramePreset) => {
      if (!doc || readOnly || !shownKey) return
      const built = buildAddFrameOp(doc, shownKey, preset, t(`canvas.presets.${preset.id}`))
      revealAsked.current = built.id
      atFit.current = false
      canvas.apply([built.op])
      setSelection([built.id])
    },
    [doc, readOnly, shownKey, t, canvas, setSelection],
  )

  const tidyFrames = useCallback(
    (subsetIds?: readonly string[]) => {
      if (readOnly) return
      const targets = subsetIds ? pages.filter((p) => subsetIds.includes(p.id)) : pages
      if (targets.length < 2) return
      const wholePage = !subsetIds || targets.length === pages.length
      const aspect = view.current.height > 0 ? view.current.width / view.current.height : 1.5
      const plan = buildTidyOps(targets, aspect)
      if (plan.ops.length === 0) {
        if (wholePage) fitAllTidied()
        return
      }
      pendingFlipRef.current = plan.movedFrom
      if (wholePage) fitAfterTidyRef.current = true
      canvas.apply(plan.ops)
    },
    [readOnly, pages, canvas, fitAllTidied],
  )

  // Dismiss any delete toast as soon as its deletion step is undone via Cmd+Z or another control.
  useEffect(() => {
    const off = canvas.onStepUndone((stepId) => {
      const toastId = deleteToastsRef.current.get(stepId)
      if (toastId !== undefined) {
        deleteToastsRef.current.delete(stepId)
        dismissToast(toastId)
      }
    })
    return off
  }, [canvas])

  useEffect(
    () => () => {
      for (const toastId of deleteToastsRef.current.values()) dismissToast(toastId)
      deleteToastsRef.current.clear()
    },
    [],
  )

  const deleteFrames = useCallback(
    (ids: readonly string[]) => {
      if (!doc || readOnly || ids.length === 0) return
      const { deletable, blocked } = splitDeletableFrames(ids, pages, states?.held)
      if (blocked.length > 0) {
        const first = blocked[0]!
        const heldEntry = states?.held.get(first.page.id)
        showHeldLockToast(t, {
          agent: first.agent,
          where: blocked.length === 1 ? first.page.name : null,
          live: heldEntry?.live ?? false,
          action: 'delete',
          onFollow:
            heldEntry && states?.onFollowSession
              ? () => states.onFollowSession!(heldEntry.sessionId)
              : null,
        })
      }
      if (deletable.length === 0) return
      const delIds = deletable.map((p) => p.id)
      const delSet = new Set(delIds)
      const stepId = canvas.apply(buildDeleteOps(delIds))
      setSelection(shownSelection.filter((id) => !delSet.has(id)))
      if (focused && delSet.has(focused)) setFocused(null)
      const toastId = undoToast(
        {
          title:
            deletable.length === 1
              ? t('canvas.arrange.deletedOne', { name: deletable[0]!.name })
              : t('canvas.arrange.deletedMany', { count: deletable.length }),
        },
        {
          label: t('board.undo'),
          onClick: () => {
            if (stepId !== null && canvas.undoStep(stepId)) setSelection(delIds)
          },
        },
        {
          onDismiss: () => {
            if (stepId !== null) deleteToastsRef.current.delete(stepId)
          },
        },
      )
      if (stepId !== null) deleteToastsRef.current.set(stepId, toastId)
    },
    [
      doc,
      readOnly,
      pages,
      states?.held,
      states?.onFollowSession,
      t,
      canvas,
      shownSelection,
      setSelection,
      focused,
      setFocused,
    ],
  )

  const updateFrameProps = useCallback(
    (page: CanvasPage, patch: FramePropPatch) => {
      if (readOnly) return
      const ops = buildFramePropOps(page, patch)
      if (ops.length === 0) return
      atFit.current = false
      canvas.apply(ops)
    },
    [readOnly, canvas],
  )

  // FLIP animation after Tidy, and smooth camera fit for whole-page tidy.
  useLayoutEffect(() => {
    const movedFrom = pendingFlipRef.current
    if (movedFrom) {
      pendingFlipRef.current = null
      if (!prefersReducedMotion() && root.current) {
        const byId = new Map(pages.map((p) => [p.id, p]))
        for (const el of root.current.querySelectorAll<HTMLElement>('[data-frame-id]')) {
          const id = el.dataset.frameId
          if (!id) continue
          const from = movedFrom.get(id)
          const now = byId.get(id)
          if (!from || !now) continue
          const dx = from.x - now.x
          const dy = from.y - now.y
          if (dx === 0 && dy === 0) continue
          el.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }], {
            duration: TIDY_FLIP_MS,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          })
        }
      }
    }
    if (fitAfterTidyRef.current) {
      fitAfterTidyRef.current = false
      fitAllTidied()
    }
  }, [pages, fitAllTidied])

  // Keyboard shortcuts for Edit mode on the whole canvas: Undo/Redo, Delete, Select all, Nudge,
  // Esc-cancel drag, and Space-pan. Strictly scoped to focus within this artifact viewer.
  useEffect(() => {
    if (!arrangeMode) {
      spaceHeldRef.current = false
      setSpaceHeld(false)
      return
    }
    // Capture-phase Escape cancels an active frame drag or marquee BEFORE ArtifactViewer's
    // bubble-phase Escape handler can clear selection or close cards.
    const onDragEscapeCapture = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const activeDrag = drag.current
      if (!activeDrag || activeDrag.kind === 'pan') return
      drag.current = null
      setPanning(false)
      setDraggingFrames(false)
      if (activeDrag.kind === 'frames') {
        for (const node of activeDrag.nodes) node.style.translate = ''
        renderGuides(guidesRef.current, [])
      } else if (activeDrag.kind === 'marquee') {
        if (marqueeRef.current) marqueeRef.current.hidden = true
        setSelection(activeDrag.beforeMarquee)
      }
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    const onWinKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (!stage.current || stage.current.offsetParent === null) return

      const active = document.activeElement
      const viewerRoot = root.current?.closest('.avs') ?? root.current
      if (
        !isFocusWithinArtifactViewer({
          where,
          hasActive: Boolean(active),
          activeIsBody: active === document.body,
          activeInsideViewer: Boolean(active && viewerRoot?.contains(active)),
        })
      ) {
        return
      }
      if (isEditableTarget(event.target) || isEditableTarget(active)) return
      const mod = event.metaKey || event.ctrlKey
      if (mod && !event.altKey) {
        const lower = event.key.toLowerCase()
        if (lower === 'z') {
          event.preventDefault()
          if (event.shiftKey) canvas.redo()
          else canvas.undo()
          return
        }
        if (lower === 'y' && !event.metaKey) {
          event.preventDefault()
          canvas.redo()
          return
        }
        if (lower === 'a') {
          event.preventDefault()
          setSelection(pages.map((p) => p.id))
          return
        }
        return
      }
      if (event.altKey) return
      if (event.code === 'Space') {
        if (isSpaceControlTarget(event.target) || isSpaceControlTarget(active)) return
        event.preventDefault()
        if (!spaceHeldRef.current) {
          spaceHeldRef.current = true
          setSpaceHeld(true)
        }
        return
      }
      if ((event.key === 'Backspace' || event.key === 'Delete') && shownSelection.length > 0) {
        event.preventDefault()
        deleteFrames(shownSelection)
        return
      }
      if (event.key === 'Escape' && !following && shownSelection.length > 0) {
        event.preventDefault()
        setSelection([])
        return
      }
      if (event.shiftKey && event.code === 'Digit2' && shownSelection.length > 0) {
        const box = unionBoxes(pages.filter((p) => shownSelection.includes(p.id)))
        if (box) {
          event.preventDefault()
          revealFrame(box)
        }
        return
      }
      if (
        shownSelection.length > 0 &&
        !isArrowWidgetTarget(event.target) &&
        !isArrowWidgetTarget(active) &&
        (event.key === 'ArrowUp' ||
          event.key === 'ArrowDown' ||
          event.key === 'ArrowLeft' ||
          event.key === 'ArrowRight')
      ) {
        const step = event.shiftKey ? NUDGE_SHIFT_PX : NUDGE_PX
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
        const targets = pages.filter((p) => shownSelection.includes(p.id))
        const ops = buildMoveOps(targets, dx, dy)
        if (ops.length > 0) {
          event.preventDefault()
          atFit.current = false
          canvas.apply(ops)
        }
      }
    }
    const onWinKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space' && spaceHeldRef.current) {
        spaceHeldRef.current = false
        setSpaceHeld(false)
      }
    }
    const onWinBlur = () => {
      if (spaceHeldRef.current) {
        spaceHeldRef.current = false
        setSpaceHeld(false)
      }
    }
    window.addEventListener('keydown', onDragEscapeCapture, true)
    window.addEventListener('keydown', onWinKeyDown)
    window.addEventListener('keyup', onWinKeyUp)
    window.addEventListener('blur', onWinBlur)
    return () => {
      window.removeEventListener('keydown', onDragEscapeCapture, true)
      window.removeEventListener('keydown', onWinKeyDown)
      window.removeEventListener('keyup', onWinKeyUp)
      window.removeEventListener('blur', onWinBlur)
    }
  }, [
    arrangeMode,
    where,
    canvas,
    pages,
    following,
    shownSelection,
    setSelection,
    deleteFrames,
    revealFrame,
  ])

  // The page in the middle of the view, for the faces of the user's other devices.
  const lastViewed = useRef<string | null>(null)
  useEffect(() => {
    if (!onViewPage) return
    const timer = setInterval(() => {
      const { x, y, z } = camera.current
      const cx = (view.current.width / 2 - x) / z
      const cy = (view.current.height / 2 - y) / z
      const page = pages.find((p) => contains(p, cx, cy))?.id ?? shownKey ?? null
      if (page !== lastViewed.current) {
        lastViewed.current = page
        onViewPage(page)
      }
    }, 1000)
    return () => clearInterval(timer)
  }, [pages, shownKey, onViewPage])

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

  // Following an agent keeps its frame in view across canvas pages without opening it.
  const followed = following ? agents.find((a) => a.sessionId === following) : undefined
  const followedTarget = useMemo(() => {
    if (!followed || !doc) return null
    const focus = followed.focus
    if (!focus) return null
    return doc.pages.find((p) => (focus.page ? p.id === focus.page : p.file === focus.path)) ?? null
  }, [followed, doc])
  useEffect(() => {
    if (!followedTarget || openedRef.current) return
    if (followedTarget.canvas !== shownKey) {
      revealAsked.current = followedTarget.id
      revealUnder.current = FOLLOW_TOP
      setViewerState(artifactId, { page: followedTarget.canvas, selection: [], opened: null })
      return
    }
    const placed = pages.find((p) => p.id === followedTarget.id)
    if (placed) revealFrame(placed, FOLLOW_TOP)
  }, [followedTarget, shownKey, artifactId, pages, revealFrame])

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
    } else if (key === 'ArrowRight' && !(arrangeMode && shownSelection.length > 0)) {
      stepSelection(1)
    } else if (key === 'ArrowLeft' && !(arrangeMode && shownSelection.length > 0)) {
      stepSelection(-1)
    } else if (key === 'Enter' && shownSelection.length === 1) setFocused(shownSelection[0]!)
    else if (event.shiftKey && event.code === 'Digit1') land()
    else if (event.shiftKey && event.code === 'Digit0') zoomAround(1)
    else if (key === '+' || key === '=') zoomAround(stepZoom(camera.current.z, 1))
    else if (key === '-') zoomAround(stepZoom(camera.current.z, -1))
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const clearDragVisuals = (held: DragState | null): void => {
    if (held?.kind === 'frames') {
      for (const node of held.nodes) node.style.translate = ''
      renderGuides(guidesRef.current, [])
    } else if (held?.kind === 'marquee' && marqueeRef.current) {
      marqueeRef.current.hidden = true
    }
  }

  const onPointerDown = (event: React.PointerEvent): void => {
    if (event.button !== 0 && event.button !== 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    const { sx, sy } = screenPoint(event)
    const at = toCanvas(sx, sy)
    stage.current?.focus({ preventScroll: true })
    if (event.button === 1 || spaceHeldRef.current) {
      drag.current = { kind: 'pan', sx, sy, camera: camera.current, moved: false }
      return
    }
    const under = frameAt(at.x, at.y)
    if (focused) {
      // Outside an opened frame the page comes back, as Esc does.
      drag.current = { kind: 'pan', sx, sy, camera: camera.current, moved: false }
      if (under?.page.id !== focused) setFocused(null)
      return
    }

    if (arrangeMode) {
      editor?.clearPick()
      if (!under) {
        const beforeMarquee = [...shownSelection]
        if (!event.shiftKey) setSelection([])
        drag.current = {
          kind: 'marquee',
          sx,
          sy,
          start: at,
          prior: event.shiftKey ? [...shownSelection] : [],
          beforeMarquee,
          moved: false,
          lastKey: '',
        }
        return
      }
      const { page } = under
      const already = shownSelection.includes(page.id)
      let nextIds: string[]
      let collapseTo: string | undefined
      let toggleOff: string | undefined
      if (event.shiftKey) {
        if (already) {
          // Wait until pointerup to toggle off, so Shift-dragging an already-selected frame
          // locks the drag axis instead of deselecting it first.
          nextIds = [...shownSelection]
          toggleOff = page.id
        } else {
          nextIds = [...shownSelection, page.id]
          setSelection(nextIds)
        }
      } else if (already) {
        nextIds = [...shownSelection]
        if (shownSelection.length > 1) collapseTo = page.id
      } else {
        nextIds = [page.id]
        setSelection(nextIds)
      }
      const idSet = new Set(nextIds)
      const origins = pages
        .filter((p) => idSet.has(p.id))
        .map((p) => ({ id: p.id, x: p.x, y: p.y, width: p.width, height: p.height }))
      const bounds = unionBoxes(origins)
      if (!bounds) {
        drag.current = null
        return
      }
      const others = pages
        .filter((p) => !idSet.has(p.id))
        .map((p) => ({ x: p.x, y: p.y, width: p.width, height: p.height }))
      drag.current = {
        kind: 'frames',
        sx,
        sy,
        moved: false,
        ids: nextIds,
        origins,
        bounds,
        others,
        nodes: [],
        dx: 0,
        dy: 0,
        collapseTo,
        toggleOff,
      }
      return
    }

    drag.current = { kind: 'pan', sx, sy, camera: camera.current, moved: false }
    if (!under) {
      if (!event.shiftKey) setSelection([])
      editor?.clearPick()
      return
    }
    const { page, named } = under
    // Comment picks what is in a frame on release, unless the press pans.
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

    if (held.kind === 'frames') {
      if (!held.moved) {
        if (Math.hypot(sx - held.sx, sy - held.sy) <= DRAG_SLOP) return
        held.moved = true
        const idSet = new Set(held.ids)
        held.nodes = Array.from(
          root.current?.querySelectorAll<HTMLElement>('[data-frame-id]') ?? [],
        ).filter((el) => el.dataset.frameId !== undefined && idSet.has(el.dataset.frameId))
        setDraggingFrames(true)
        followMoved.current?.()
      }
      const z = camera.current.z
      let rawDx = (sx - held.sx) / z
      let rawDy = (sy - held.sy) / z
      let snapAxis: SnapAxis = 'both'
      if (event.shiftKey) {
        snapAxis = dominantAxis(rawDx, rawDy)
        const locked = constrainAxis(rawDx, rawDy)
        rawDx = locked.x
        rawDy = locked.y
      }
      const movedBox: Box = {
        x: held.bounds.x + rawDx,
        y: held.bounds.y + rawDy,
        width: held.bounds.width,
        height: held.bounds.height,
      }
      let dx = rawDx
      let dy = rawDy
      if (event.metaKey || event.ctrlKey || held.others.length === 0) {
        renderGuides(guidesRef.current, [])
      } else {
        const snapped = snapBox(movedBox, held.others, SNAP_SCREEN_PX / z, { axis: snapAxis })
        dx = rawDx + snapped.dx
        dy = rawDy + snapped.dy
        renderGuides(guidesRef.current, snapped.guides)
      }
      held.dx = Math.round(dx)
      held.dy = Math.round(dy)
      const translate = `${held.dx}px ${held.dy}px`
      for (const node of held.nodes) node.style.translate = translate
      return
    }

    if (held.kind === 'marquee') {
      if (!held.moved) {
        if (Math.hypot(sx - held.sx, sy - held.sy) <= DRAG_SLOP) return
        held.moved = true
        followMoved.current?.()
      }
      const nowCanvas = toCanvas(sx, sy)
      const rect = marqueeRect(held.start, nowCanvas)
      const el = marqueeRef.current
      if (el) {
        el.hidden = false
        el.style.left = `${rect.x}px`
        el.style.top = `${rect.y}px`
        el.style.width = `${rect.width}px`
        el.style.height = `${rect.height}px`
      }
      const hits = selectInMarquee(pages, held.start, nowCanvas)
      const next = held.prior.length > 0 ? [...new Set([...held.prior, ...hits])] : hits
      const key = next.join('\0')
      if (key !== held.lastKey) {
        held.lastKey = key
        setSelection(next)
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
    setDraggingFrames(false)
    clearDragVisuals(held)
    if (!held) return
    if (held.kind === 'frames') {
      if (held.moved) {
        const ops = buildMoveOps(held.origins, held.dx, held.dy)
        if (ops.length > 0) {
          atFit.current = false
          canvas.apply(ops)
        }
      } else if (held.toggleOff) {
        setSelection(shownSelection.filter((id) => id !== held.toggleOff))
      } else if (held.collapseTo) {
        setSelection([held.collapseTo])
      }
      return
    }
    if (held.kind === 'pan' && !held.moved && held.pick) {
      setSelection([])
      editorFrames.current.get(held.pick.page)?.pick(held.pick.x, held.pick.y, held.pick.at)
    }
  }

  const onPointerCancel = (): void => {
    const held = drag.current
    drag.current = null
    setPanning(false)
    setDraggingFrames(false)
    clearDragVisuals(held)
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
  const selectedBox = unionBoxes(selectedPages)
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
    !isBlank(p) ? (failedFrames.get(p.file) ?? null) : null
  const faults = new Set(pages.filter((p) => faultOf(p) !== null).map((p) => p.id))
  // The Pages card marks every held or writing frame with its agent's colored mark badge.
  const writingMarks = states
    ? new Map([...states.held].map(([id, w]) => [id, w.badge]))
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
            const blank = isBlank(p)
            const agent = drawing.get(p.id)
            return (
              <div
                key={p.id}
                data-frame-id={p.id}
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
                        : p.name || t('board.page.blank')}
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
          className={cn(
            'k-ce__overlay',
            panning || draggingFrames
              ? 'cursor-grabbing'
              : spaceHeld
                ? 'cursor-grab'
                : 'cursor-default',
          )}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => setHovered(null)}
          onDoubleClick={onDoubleClick}
        />
        {/* What draws over the canvas: names and marks, the selection and its bar, guides, agents. */}
        <div ref={secondLayer} className="k-ce__layer k-ce__ui">
          {pages.map((p) => {
            const count = comments.get(p.id) ?? 0
            // A frame selected alone carries its actions in its own name row.
            const acted = soleSelected === p.id && !focused && !panning && !draggingFrames
            return (
              <div
                key={p.id}
                data-frame-id={p.id}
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
                    editMode={arrangeMode}
                    tweaks={frameParams.has(p.id)}
                    actions={actions}
                    onRetry={faults.has(p.id) ? () => retryFrame(p) : null}
                    onOpen={() => setFocused(p.id)}
                    onTweak={() => {
                      setSelection([p.id])
                      toggleTweaks(true)
                    }}
                    onDelete={arrangeMode ? () => deleteFrames([p.id]) : undefined}
                  />
                )}
                {!acted && states?.held.get(p.id) && (
                  <FrameFlag writer={states.held.get(p.id)!} live={states.held.get(p.id)!.live} />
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
                data-frame-id={p.id}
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
                            icon={<HugeiconsIcon icon={SparklesIcon} size={14} strokeWidth={1.9} />}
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
                data-frame-id={p.id}
                className="k-ce-sel"
                style={{ left: p.x, top: p.y, width: p.width, height: p.height }}
              />
            ))}
          <div ref={guidesRef} className="k-ce-guides" aria-hidden />
          <div ref={marqueeRef} className="k-ce-marquee" hidden aria-hidden />
          {selectedBox &&
            selectedPages.length > 1 &&
            actions &&
            !focused &&
            !panning &&
            !draggingFrames && (
              <FrameBar
                box={selectedBox}
                frames={selectedPages}
                readOnly={readOnly}
                editMode={arrangeMode}
                compact={tier === 'narrow'}
                controls={controls}
                faulted={pages.filter((p) => faults.has(p.id) && !shownSelection.includes(p.id))}
                actions={actions}
                agent={ask?.agent ?? null}
                onTidy={arrangeMode ? () => tidyFrames(shownSelection) : undefined}
              />
            )}
          <div className="ui-agc k-ce-agents">
            {agents.map((agent) => {
              const at = pointerAt(agent)
              const hasHeldFlag =
                states?.writing?.session === agent.sessionId ||
                [...(states?.held.values() ?? [])].some((h) => h.sessionId === agent.sessionId)
              // Readers show only their top-bar face, and writers whose frame already carries
              // a crisp FrameFlag + orange frame outline never overlap it with a giant bubble.
              if (!at || agent.doing === 'read' || hasHeldFlag) {
                return null
              }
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
        {!focused && (
          <CanvasCommentPins
            pages={pages}
            docPages={doc?.pages}
            controls={controls}
            stage={stage}
            version={version}
            commentMode={viewerMode === 'comment' && !readOnly}
            editorFrames={editorFrames}
            onMove={moveTo}
            canvas={shownKey}
            onShowCanvas={(page, at, fitted) => {
              saveCamera(artifactId, page, {
                ...at,
                fitted,
                cards: counted.current,
                width: view.current.width,
              })
              setViewerState(artifactId, { page, selection: [], opened: null })
            }}
          />
        )}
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
            onAddFrame={arrangeMode ? addFrame : undefined}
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
            editMode={arrangeMode}
            selectionCount={shownSelection.length}
            canvasSave={canvas.saveState}
            onRetrySave={() => void canvas.saveNow()}
            onUndo={canvas.canUndo ? canvas.undo : null}
            onUpdateFrame={updateFrameProps}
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
          {arrangeMode && (
            <Button
              size="sm"
              variant="secondary"
              icon={<HugeiconsIcon icon={PlusSignIcon} size={15} strokeWidth={1.9} />}
              onClick={() => addFrame(FRAME_PRESETS[0]!)}
            >
              {t('canvas.arrange.addFrame')}
            </Button>
          )}
          {states?.ask && (
            <Button
              size="sm"
              variant="secondary"
              icon={<HugeiconsIcon icon={SparklesIcon} size={14} strokeWidth={1.9} />}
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
        arrange={
          arrangeMode
            ? {
                canUndo: canvas.canUndo,
                canRedo: canvas.canRedo,
                onUndo: canvas.undo,
                onRedo: canvas.redo,
                save: canvas.saveState,
                onRetrySave: () => void canvas.saveNow(),
                onAddFrame: addFrame,
                canTidy: pages.length > 1,
                onTidy: () => tidyFrames(shownSelection.length > 1 ? shownSelection : undefined),
              }
            : null
        }
        tweaks={
          !readOnly && (!focusedPage || frameParams.has(focusedPage.id))
            ? {
                open: tweaksOpen,
                toggle: () => toggleTweaks(!tweaksOpen),
                label: arrangeMode ? t('canvas.props.title') : undefined,
              }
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
