import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  CircleIcon,
  FlowchartIcon,
  GridViewIcon,
  Image01Icon,
  LayoutTable01Icon,
  Note01Icon,
  PlayIcon,
  ShapesIcon,
  SolidLine01Icon,
  SparklesIcon,
  RectangularIcon,
  SquareIcon,
  TextFontIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import { ARTIFACT_ENTRY } from '@shared/artifact-files'
import {
  DECK_NOTES_CHARS,
  DECK_PICTURE_BYTES,
  DECK_TRACKED,
  mergeDeckKept,
  type DeckBox,
  type DeckEdit,
  type DeckInsert,
  type DeckKept,
  type DeckReport,
  type DeckSaveState,
  type DeckState,
  type DeckTrack,
} from '@shared/artifact-runtime/deck-sheet'
import { RUNTIME_VERSION } from '@shared/artifact-runtime/page-messages'
import type { DiagramRef } from '@shared/diagram-embed'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { Kbd } from '@renderer/components/ui/kbd'
import { toast } from '@renderer/components/ui/toast'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { ArtifactIframe } from './artifact-iframe'
import { stepZoom } from './camera'
import {
  jsonWords,
  jsonWordsSoFar,
  useFollowControl,
  useFollowScroll,
  useFrameFollowStop,
  type AgentFollow,
} from './agent-follow-model'
import { showHeldLockToast } from './held-lock'
import {
  setDeckNotes,
  setDeckSlide,
  useDeckNotes,
  useDeckSlide,
} from '@renderer/stores/artifact-deck'
import {
  dropPendingDeck,
  dropUnsaved,
  keepPendingDeck,
  keepUnsaved,
  unsavedAt,
  useArtifactUnsavedStore,
} from '@renderer/stores/artifact-unsaved'
import { type ViewerMode } from '@renderer/stores/artifact-viewer'
import { prefersReducedMotion } from '@renderer/stores/settings'
import { CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, matchingOpenThread, threadNumbers } from './comment-threads'
import { compareTool, type CompareSwitch } from './compare-dock'
import type { PlaceAsk, SheetWalk } from './change-walk'
import { sheetSave } from './sheet-save'
import { useSheetUnsaved } from './unsaved'
import { CLIENT } from './viewer-edits'
import { RowMarks } from './row-marks'
import { FrameLink } from './frame-link'
import { useModeKeys } from './mode-keys'
import { isEditable } from './keys'
import { Waiting } from './page-frame'
import type { SheetAgent } from './page-sheet'
import { SlidesCard, SlideThumb, type RailEditing } from './slides-card'
import { DiagramPicker } from './diagram-picker'
import { useEmbeddedDiagrams } from './use-embedded-diagrams'
import { pageUrl, type ShownVersion } from './use-artifact'
import { slideAnchor, slideName, type DeckOutline } from './use-deck'
import {
  DockButton,
  DockMenu,
  ViewerDock,
  ViewerZoom,
  type DockAsk,
  type DockTool,
} from './viewer-dock'
import { ViewerSlot } from './viewer-shell'
import { useBarSave, useShell } from './viewer-shell-context'
import { useCardGlide } from './card-room'
import { WriterTag } from './viewer-states'
import './document-sheet.css'
import './deck-sheet.css'

/** Room around the slide: at its sides, above it, and the tools' below. */
const SIDE = 24
const SIDE_NARROW = 12
const TOP = 24
const DOCK = 66
/** The sizes the zoom offers besides fitting the slide, and how far a step goes. */
const ZOOMS = [0.5, 1, 2]
const ZOOM_MIN = 0.1
const ZOOM_MAX = 4
/** The notes strip under the slide, and the gap above it. */
const NOTES_H = 102
/** How long a slide landed on flashes: two pulses. */
const FLASH_MS = 1000
const NOTES_GAP = 12
const PIN = 22
/** The key the agent's element is tracked by, and how much of its words find it. */
const AGENT_KEY = 'agent'
const AGENT_WORDS = 60
const EMPTY_DIAGRAM_REFS: readonly DiagramRef[] = []

/** What the deck does with comments, which the viewer's comment tools take over from here. */
export interface DeckComments {
  threads: CommentThread[] | null
  /** Pins show while comments are on screen: in Comment, or with the comments card open. */
  shown: boolean
  /** The comment being written under an element, pinned to `anchor`, until it saves or `close`. */
  draft: (anchor: CommentAnchor, close: () => void) => ReactNode
  /** What opens under an element for one of its threads, numbered as its pin. */
  thread: (
    thread: CommentThread,
    number: number,
    close: () => void,
    onNewThread?: (() => void) | null,
  ) => ReactNode
}

interface Draft {
  slide: number
  tag: string
  text: string
  box: DeckBox
  point?: { x: number; y: number }
  area?: { x: number; y: number; w: number; h: number }
}

type Save = Extract<DeckReport, { t: 'save' }>

/** Where the slide lies in the room and at what scale. */
interface Place {
  x: number
  y: number
  z: number
}

function slidePlace(
  deck: DeckOutline,
  room: { width: number; height: number },
  inset: { left: number; right: number },
  /** The scale asked for; null fits the slide in the room. */
  zoom: number | null,
  narrow: boolean,
  /** The room the notes take under the slide. */
  below: number,
): Place {
  const side = narrow ? SIDE_NARROW : SIDE
  const x0 = inset.left + side
  const w = Math.max(80, room.width - inset.left - inset.right - 2 * side)
  const h = Math.max(60, room.height - TOP - DOCK - below)
  const z = zoom ?? Math.min(w / deck.width, h / deck.height)
  const shownH = deck.height * z
  return {
    x: x0 + Math.max(0, (w - deck.width * z) / 2),
    y: TOP + Math.max(0, (h - shownH) / 2),
    z,
  }
}

/**
 * A slides artifact in the viewer: one slide on a light gray stage, the slides in the contents card,
 * its speaker notes under it, or every slide in a grid.
 * The slide itself is the deck's own viewer in a frame the window sizes and drives; it reports
 * where the elements pinned lie, an element picked and how a typed change saves, and nothing it
 * reports is more than data.
 */
export function DeckSheet({
  id,
  url,
  shown,
  title,
  reloads,
  since,
  latest,
  mode: modeAsked,
  where,
  deck,
  walk,
  comments,
  agent,
  ask,
  onAsk,
  onPresent,
  asked,
  onAsked,
  focusThread,
  compare,
  writing = null,
  follow = null,
  project = null,
  onOpenDiagram,
}: {
  id: string
  url: string
  shown: ShownVersion
  title: string
  reloads: number
  since: number
  latest: boolean
  mode: ViewerMode
  where: 'main' | 'panel'
  deck: DeckOutline | null
  /** What changed and is not seen yet, which the deck marks. */
  walk: SheetWalk | null
  comments: DeckComments
  agent: SheetAgent | null
  /** Asking about the deck, last among the tools; they ask about the slide shown. */
  ask: DockAsk | null
  /** Asks the agent about a slide, or an element on it. */
  onAsk: ((anchor: CommentAnchor) => void) | null
  onPresent: (slide: number) => void
  /** A slide asked for by a link, a card or the pill, until it is shown. */
  asked: (Pick<PlaceAsk, 'seq' | 'slide'> & { flash?: boolean }) | null
  onAsked: (seq: number) => void
  /** A thread chosen in the comments card, to go to and open. */
  focusThread: { thread: string; seq: number } | null
  /** Before and after, where an agent's version changed the slide shown. */
  compare: CompareSwitch | null
  /** An agent writing it: the slides it holds, or null for every slide, its name, mark, and follow callback. */
  writing?: {
    sessionId: string
    slides: readonly number[] | null
    name: string
    mark: ReactNode
    badge: ReactNode
    live: boolean
    onFollow?: () => void
  } | null
  /** The agent writing it, for its cursor and Follow. */
  follow?: AgentFollow | null
  /** The deck's project folder (or scratch folder), used to scope embedded diagrams. */
  project?: string | null
  /** Opens a referenced diagram artifact, optionally landing on a specific page. */
  onOpenDiagram?: (diagramId: string, page?: string) => void
}) {
  const { t } = useTranslation('artifacts')
  const { tier, insets: shellInsets, leftCard } = useShell()
  const surface = useCommentSurface()
  const narrow = tier === 'narrow'
  const root = useRef<HTMLDivElement>(null)
  const [room, setRoom] = useState({ width: 0, height: 0 })
  const [zoomAsked, setZoomAsked] = useState<number | null>(null)
  // The slide keeps clear of the contents card as it stood when the slide was last fitted, so
  // opening or closing the card moves nothing; the right card it always makes room for.
  const fittedFor = `${room.width}:${room.height}:${zoomAsked}:${leftCard !== null}`
  const [fitted, setFitted] = useState({ for: fittedFor, left: shellInsets.left })
  if (fitted.for !== fittedFor) setFitted({ for: fittedFor, left: shellInsets.left })
  const insets = useMemo(
    () => ({ left: fitted.left, right: shellInsets.right }),
    [fitted.left, shellInsets.right],
  )
  const notesOn = useDeckNotes(id)
  const kept = useDeckSlide(id)
  const count = deck?.slides.length ?? 0
  const current = Math.min(Math.max(1, kept), Math.max(1, count))
  const slide = deck?.slides[current - 1] ?? null
  // Where the agent's call writes: its slide, and the words it replaces, to find its element by.
  const agentPlace = follow?.writing.place
  const agentSlide = agentPlace?.kind === 'slide' ? agentPlace.number : null
  const agentWords = follow ? jsonWords(follow.writing.replacing) : null
  // The words the call has written so far, shown in place of those it replaces while it writes.
  const agentSoFar =
    follow?.writing.live && agentSlide !== null ? jsonWordsSoFar(follow.writing.text) : null
  const agentWriting = useMemo(
    () =>
      agentWords && agentSoFar && agentSlide === current
        ? { from: agentWords, to: agentSoFar }
        : null,
    [agentWords, agentSoFar, agentSlide, current],
  )
  // The slide an agent is writing takes no edit of the user's until its turn ends; comments stay.
  const writesShown =
    !!writing &&
    latest &&
    (writing.slides === null || writing.slides.includes(current) || agentSlide === current)
  const mode: ViewerMode = modeAsked === 'edit' && writesShown ? 'view' : modeAsked
  const version = shown.version
  const [grid, setGrid] = useState(false)
  const [picked, setPicked] = useState<number | null>(null)
  const [diagramPickerOpen, setDiagramPickerOpen] = useState(false)
  const embedded = useEmbeddedDiagrams(id, project, deck?.diagrams ?? EMPTY_DIAGRAM_REFS)

  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const resizeDefer = createShellResizeDeferrer(el, () => {
      setRoom({
        width: Math.round(el.clientWidth),
        height: Math.round(el.clientHeight),
      })
    })
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) {
        setRoom({
          width: Math.round(entry.contentRect.width),
          height: Math.round(entry.contentRect.height),
        })
      }
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  // What changed, marked on the slides that changed.
  const marking = !!walk?.marking && latest && version === walk.to && walk.changes.kind === 'slides'
  const changed = useMemo(
    () =>
      new Set(
        marking && walk.changes.kind === 'slides' ? walk.changes.slides.map((s) => s.number) : [],
      ),
    [marking, walk],
  )
  const marks = marking ? walk.marks : undefined
  const changedIn = walk?.to ?? version
  const [flash, setFlash] = useState<number | null>(null)
  useEffect(() => {
    if (flash === null) return
    const timer = setTimeout(() => setFlash(null), FLASH_MS)
    return () => clearTimeout(timer)
  }, [flash])

  // The deck's frame, loaded once for the artifact; versions come in through the viewer.
  const origin = url.slice(0, -1)
  const [src] = useState(() => pageUrl(url, shown.version))
  const frame = useRef<HTMLIFrameElement | null>(null)
  const link = useMemo(() => new FrameLink(origin, () => {}), [origin])
  const followControl = useFollowControl()
  useModeKeys(link)
  useFrameFollowStop(link)
  const [loaded, setLoaded] = useState(false)
  const [linked, setLinked] = useState(false)
  const [prevReloads, setPrevReloads] = useState(reloads)
  if (reloads !== prevReloads) {
    setPrevReloads(reloads)
    setLoaded(false)
  }

  // Pins: open threads count on the slides list; shown pins follow the active tab (open/resolved).
  const numbered = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) => thread.resolvedAt === null)
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
  }, [comments.threads])
  const visibleNumbered = useMemo(() => {
    const all = comments.threads ?? []
    const numbers = threadNumbers(all)
    return all
      .filter((thread) =>
        surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
      )
      .map((thread) => ({ thread, n: numbers.get(thread.id) ?? 0 }))
  }, [comments.threads, surface.showResolved])
  const bySlide = useMemo(() => {
    const out = new Map<number, number>()
    for (const { thread } of numbered) {
      const at = thread.anchor.page?.number
      if (thread.anchor.path === ARTIFACT_ENTRY && at) out.set(at, (out.get(at) ?? 0) + 1)
    }
    return out
  }, [numbered])
  const pins = useMemo(
    () =>
      comments.shown && latest && !grid
        ? visibleNumbered.filter(
            ({ thread: { anchor } }) =>
              anchor.path === ARTIFACT_ENTRY && anchor.page?.number === current,
          )
        : [],
    [comments.shown, latest, grid, visibleNumbered, current],
  )
  const [draft, setDraft] = useState<Draft | null>(null)
  const [openThread, setOpenThread] = useState<string | null>(null)
  const open = pins.find((p) => p.thread.id === openThread) ?? null

  const track = useMemo<DeckTrack[]>(() => {
    const out: DeckTrack[] = []
    pins.forEach(({ thread: { anchor } }, i) => {
      if (anchor.tag) out.push({ key: `p${i}`, tag: anchor.tag, text: anchor.text })
    })
    if (draft && draft.slide === current && draft.tag)
      out.push({ key: 'draft', tag: draft.tag, text: draft.text })
    if (agentWords && agentSlide === current) {
      out.push({ key: AGENT_KEY, tag: '*', text: agentWords.slice(0, AGENT_WORDS) })
    }
    return out.slice(0, DECK_TRACKED)
  }, [pins, draft, current, agentWords, agentSlide])
  const focusKey = draft ? 'draft' : open ? `p${pins.indexOf(open)}` : null

  // What the viewer reported last.
  const [layout, setLayout] = useState<Extract<DeckReport, { t: 'layout' }> | null>(null)
  const [save, setSave] = useState<Save | null>(null)
  const pendingKeptRef = useRef<readonly DeckKept[] | null>(null)
  const saveStateRef = useRef<DeckSaveState | null>(null)
  const dirtyNotesRef = useRef<{ slide: number; text: string; version: number } | null>(null)
  const { reportSaveState, resetUnsaved } = useSheetUnsaved({
    id,
    slot: 'slides',
    version: Math.max(version, save?.version ?? 0),
    failed: !!save && ['failed', 'conflict', 'refused'].includes(save.state),
    onRetry: () => link.post({ v: RUNTIME_VERSION, kind: 'select-deck-do', do: 'retry' }),
    onDiscard: () => {
      pendingKeptRef.current = null
      saveStateRef.current = null
      dirtyNotesRef.current = null
      setSave(null)
      dropUnsaved(id, 'slides')
    },
  })
  // Texts typed that did not confirm saved before the viewer was left, to verify or restore.
  const keptTexts = useArtifactUnsavedStore((s) => {
    const failed = s.byId[id]?.slides
    if (failed?.kind === 'slides') return failed.kept
    return s.pendingDecks[id] ?? null
  })

  useEffect(() => {
    if (!deck) return
    const state: DeckState = {
      client: CLIENT,
      slide: current,
      mode: latest ? mode : 'view',
      version,
      track,
      focus: focusKey,
      ...(keptTexts && { kept: [...keptTexts] }),
      writing: agentWriting,
    }
    link.post({ v: RUNTIME_VERSION, kind: 'select-deck', channel: link.channel, state })
  }, [link, deck, current, latest, mode, version, track, focusKey, keptTexts, agentWriting])

  useEffect(() => {
    link.post({ v: RUNTIME_VERSION, kind: 'select-diagrams', diagrams: embedded.snapshots })
  }, [link, embedded.snapshots])

  // Keep any in-progress slide or speaker-notes edits as an unmount/reload safety net in case
  // the iframe's flush cannot complete before teardown.
  useEffect(() => {
    pendingKeptRef.current = null
    saveStateRef.current = null
    dirtyNotesRef.current = null
    resetUnsaved()
    return () => {
      const currentState = saveStateRef.current
      const pendingFromFrame =
        pendingKeptRef.current && (currentState === 'editing' || currentState === 'saving')
          ? pendingKeptRef.current.map((item) => ({ ...item, autoSave: true }))
          : null
      const dirtyNotes = dirtyNotesRef.current
      const notesEntry: DeckKept | null = dirtyNotes
        ? {
            path: ['slides', dirtyNotes.slide - 1, 'notes'],
            text: dirtyNotes.text.slice(0, DECK_NOTES_CHARS),
            version: dirtyNotes.version,
            autoSave: true,
          }
        : null
      const merged = mergeDeckKept(pendingFromFrame, notesEntry)
      if (merged.length > 0) keepPendingDeck(id, merged)
    }
  }, [id, reloads, resetUnsaved])

  const onReport = useRef<(report: DeckReport) => void>(() => {})
  useEffect(() => {
    onReport.current = (report) => {
      setLinked(true)
      switch (report.t) {
        case 'layout':
          setLayout(report)
          return
        case 'pick': {
          if (report.tag === '' && deck && deck.width > 0 && deck.height > 0) {
            const clamp01 = (v: number) => Math.max(0, Math.min(1, v))
            const round3 = (v: number) => Math.round(clamp01(v) * 1000) / 1000
            setOpenThread(null)
            if (report.box.width > 0 && report.box.height > 0) {
              setDraft({
                slide: report.slide,
                tag: '',
                text: '',
                box: report.box,
                area: {
                  x: round3(report.box.x / deck.width),
                  y: round3(report.box.y / deck.height),
                  w: Math.max(0.01, round3(report.box.width / deck.width)),
                  h: Math.max(0.01, round3(report.box.height / deck.height)),
                },
              })
            } else {
              setDraft({
                slide: report.slide,
                tag: '',
                text: '',
                box: report.box,
                point: {
                  x: round3(report.box.x / deck.width),
                  y: round3(report.box.y / deck.height),
                },
              })
            }
            return
          }
          const anchor = slideAnchor(
            version,
            report.slide,
            deck?.slides[report.slide - 1]?.title ?? null,
            { tag: report.tag, text: report.text },
          )
          const existing = matchingOpenThread(comments.threads ?? [], anchor, openThread)
          if (existing) {
            setDraft(null)
            setOpenThread(existing.id)
          } else {
            setOpenThread(null)
            setDraft({ slide: report.slide, tag: report.tag, text: report.text, box: report.box })
          }
          return
        }
        case 'save':
          setSave((prev) =>
            prev &&
            prev.state === 'editing' &&
            report.state === 'editing' &&
            prev.version === report.version &&
            prev.undo === report.undo
              ? prev
              : report,
          )
          saveStateRef.current = report.state
          if (report.state === 'saved' && (!report.kept || report.kept.length === 0)) {
            pendingKeptRef.current = null
            dirtyNotesRef.current = null
            dropUnsaved(id, 'slides')
          } else if (report.state === 'saved' && report.kept?.length) {
            pendingKeptRef.current = report.kept
            dropUnsaved(id, 'slides')
          } else if (
            report.state === 'failed' ||
            report.state === 'conflict' ||
            report.state === 'refused'
          ) {
            const unsaved = report.kept?.length ? report.kept : pendingKeptRef.current
            pendingKeptRef.current = unsaved
            dropPendingDeck(id)
            if (unsaved?.length) {
              keepUnsaved(id, {
                kind: 'slides',
                kept: unsaved.map((item) => ({ ...item, autoSave: false })),
              })
            }
          } else if (report.kept !== undefined) {
            if (report.kept.length > 0) pendingKeptRef.current = report.kept
            // Typed on after a save failed: what is kept is the newest.
            if (report.kept.length > 0 && unsavedAt(id, 'slides')) {
              keepUnsaved(id, {
                kind: 'slides',
                kept: report.kept.map((item) => ({ ...item, autoSave: false })),
              })
            }
          }
          reportSaveState(report.state, Boolean(report.kept && report.kept.length > 0), report.held)
          return
        case 'open-diagram':
          onOpenDiagram?.(report.id, report.page)
          return
        case 'restore-diagram':
          void embedded.restore(report.id)
          return
        case 'retry-diagram':
          embedded.retry(report.id)
          return
      }
    }
  })

  // Follow: the agent's slide out of sight points the chip up or down, and a reveal goes to it.
  const followScroll = useFollowScroll(follow)
  const onSight = follow?.onSight
  const agentTitle = agentSlide ? (deck?.slides[agentSlide - 1]?.title ?? null) : null
  useEffect(() => {
    if (!onSight) return
    const label = agentSlide
      ? (agentTitle ?? t('viewer.follow.slide', { number: agentSlide }))
      : null
    onSight(
      agentSlide === null
        ? null
        : agentSlide === current
          ? 'in'
          : agentSlide < current
            ? 'above'
            : 'below',
      label,
    )
  }, [onSight, agentSlide, agentTitle, current, t])
  const movedByUser = followScroll.moved
  const lastCurrent = useRef(current)
  useEffect(() => {
    if (lastCurrent.current === current) return
    lastCurrent.current = current
    movedByUser()
  }, [current, movedByUser])

  // Turning: the slide slides in from its side, as presenting does.
  const slideBox = useRef<HTMLDivElement>(null)
  const notesBox = useRef<HTMLDivElement>(null)
  const currentRef = useRef({ current, grid })
  useLayoutEffect(() => {
    currentRef.current = { current, grid }
  })
  const registerWalkHome = surface.registerWalkHome
  const cancelWalkHome = surface.cancelWalkHome
  useEffect(() => {
    registerWalkHome({
      capture: () => ({ ...currentRef.current }),
      restore: (snap) => {
        const saved = snap as { current: number; grid: boolean } | null
        if (!saved) return
        setGrid(saved.grid)
        setDeckSlide(id, saved.current)
      },
    })
    return () => registerWalkHome(null)
  }, [registerWalkHome, id])

  const go = useCallback(
    (next: number) => {
      if (!deck) return
      const to = Math.min(Math.max(1, next), deck.slides.length)
      if (to === current) return
      cancelWalkHome()
      setDeckSlide(id, to)
      setDraft(null)
      setOpenThread(null)
      const el = slideBox.current
      if (el && !prefersReducedMotion() && !grid) {
        const dir = to > current ? 1 : -1
        el.animate(
          [
            { opacity: 0, transform: `translateX(${dir * 32}px)`, filter: 'blur(8px)' },
            { opacity: 1, transform: 'none', filter: 'blur(0px)' },
          ],
          { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
      }
    },
    [deck, current, id, grid, cancelWalkHome],
  )
  // Each place the viewer asks to follow turns to the agent's slide.
  const followReveal = follow?.reveal ?? ''
  const revealed = followScroll.revealed
  // Only a new ask turns the slide; the agent's slide alone does not.
  const [askedReveal, setAskedReveal] = useState(followReveal)
  if (askedReveal !== followReveal) {
    setAskedReveal(followReveal)
    if (followReveal && agentSlide !== null) {
      setGrid(false)
      if (agentSlide !== current) {
        setDraft(null)
        setOpenThread(null)
      }
    }
  }
  const followAgent = useEffectEvent(() => {
    if (agentSlide === null) return
    revealed()
    if (agentSlide !== current) setDeckSlide(id, agentSlide)
  })
  useEffect(() => {
    if (followReveal) followAgent()
  }, [followReveal])
  const openSlide = useCallback(
    (n: number) => {
      setGrid(false)
      setPicked(null)
      go(n)
    },
    [go],
  )
  const toggleGrid = useCallback(() => {
    setDraft(null)
    setOpenThread(null)
    setGrid((on) => {
      if (!on) setPicked(current)
      return !on
    })
  }, [current])

  // A slide asked for by a card, a link or the pill opens once the deck is read.
  const [askedSeen, setAskedSeen] = useState(0)
  if (asked?.slide && deck && askedSeen !== asked.seq) {
    setAskedSeen(asked.seq)
    setGrid(false)
    if (asked.flash) setFlash(asked.seq)
  }
  const askedSeq = useRef(0)
  useEffect(() => {
    if (!asked?.slide || !deck || askedSeq.current === asked.seq) return
    askedSeq.current = asked.seq
    setDeckSlide(id, Math.min(asked.slide, deck.slides.length))
    onAsked(asked.seq)
  }, [asked, deck, id, onAsked])

  // A thread chosen in the comments card: its slide, with the thread open.
  const [focusSeen, setFocusSeen] = useState(focusThread?.seq ?? 0)
  if (focusThread && focusSeen !== focusThread.seq) {
    setFocusSeen(focusThread.seq)
    const thread = comments.threads?.find((th) => th.id === focusThread.thread)
    const at = thread?.anchor.page?.number
    if (at) {
      setGrid(false)
      setDraft(null)
      setDeckSlide(id, at)
      setOpenThread(thread.id)
    }
  }

  // Leaving Comment puts the comment being written away; a change saved leaves Edit quietly.
  const [modeWas, setModeWas] = useState(mode)
  if (modeWas !== mode) {
    setModeWas(mode)
    if (mode !== 'comment') setDraft(null)
    if (mode !== 'edit' && save && ['saved', 'editing', 'saving'].includes(save.state))
      setSave(null)
  }

  // Keys: the arrows turn, G shows the grid, and in it the arrows pick and Enter opens. Esc lets go
  // of one layer at a time before the viewer's own.
  const carded = shellInsets.left > 0 || shellInsets.right > 0
  const cols = narrow ? 2 : tier === 'middle' || carded ? 3 : 4
  const keys = useRef<(key: string, shift: boolean) => boolean>(() => false)
  const undoKey = useRef<() => boolean>(() => false)
  useEffect(() => {
    undoKey.current = () => {
      if (mode !== 'edit' || !latest || grid || !deck || !save?.undo) return false
      link.post({ v: RUNTIME_VERSION, kind: 'select-deck-do', do: 'undo' })
      return true
    }
  })
  useEffect(() => {
    keys.current = (key, shift) => {
      if (!deck) return false
      if (key === 'Escape') {
        if (draft) setDraft(null)
        else if (openThread) setOpenThread(null)
        else if (grid) setGrid(false)
        else return false
        return true
      }
      if (key === 'g' || key === 'G') {
        toggleGrid()
        return true
      }
      if (grid) {
        const at = picked ?? current
        const move =
          key === 'ArrowRight'
            ? 1
            : key === 'ArrowLeft'
              ? -1
              : key === 'ArrowDown'
                ? cols
                : key === 'ArrowUp'
                  ? -cols
                  : 0
        if (move) {
          setPicked(Math.min(Math.max(1, at + move), count))
          return true
        }
        if (key === 'Enter') {
          openSlide(at)
          return true
        }
        return false
      }
      const back =
        key === 'ArrowLeft' || key === 'ArrowUp' || key === 'PageUp' || (key === ' ' && shift)
      const forth = key === 'ArrowRight' || key === 'ArrowDown' || key === 'PageDown' || key === ' '
      if (back) go(current - 1)
      else if (forth) go(current + 1)
      else if (key === 'Home') go(1)
      else if (key === 'End') go(count)
      else return false
      return true
    }
  })
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (isEditable(event.target)) return
      const target = event.target as Element | null
      if (
        target?.closest?.('[role="menu"], [role="dialog"], [role="radiogroup"], [role="tablist"]')
      )
        return
      const shell = root.current?.closest('.avs')
      const active = document.activeElement
      const mine =
        !!shell &&
        (shell.contains(active) || (where === 'main' && (!active || active === document.body)))
      if (!mine) return
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        !event.isComposing &&
        event.key.toLowerCase() === 'z'
      ) {
        if (undoKey.current()) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      // Buttons and rows take Enter and Space themselves.
      if (
        (event.key === 'Enter' || event.key === ' ') &&
        target?.closest?.('button, [role="option"]')
      )
        return
      if (keys.current(event.key, event.shiftKey)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [where])

  const followControlRef = useRef(followControl)
  useLayoutEffect(() => {
    followControlRef.current = followControl
  })
  useEffect(() => {
    link.open()
    link.decks((report) => onReport.current(report))
    link.keys((key) => {
      if (keys.current(key, false)) return
      if (key === 'Escape' && followControlRef.current.following) followControlRef.current.stop()
    })
    return () => link.dispose()
  }, [link])

  // Edit builds the deck up by hand: the frame makes each change and saves it as a version, and the
  // slide it leaves shows at once.
  const editable = mode === 'edit' && latest && !grid && !!deck
  const sendEdit = useCallback(
    (edit: DeckEdit) => link.post({ v: RUNTIME_VERSION, kind: 'select-deck-edit', edit }),
    [link],
  )
  const isSlideHeld = useCallback(
    (slideNum: number) =>
      !!writing &&
      latest &&
      (writing.slides === null || writing.slides.includes(slideNum) || agentSlide === slideNum),
    [writing, latest, agentSlide],
  )
  const warnHeldSlide = useCallback(
    (slideNum: number, action: 'edit' | 'delete') => {
      if (!writing) return
      const targetSlide = deck?.slides[slideNum - 1]
      showHeldLockToast(t, {
        agent: writing.name,
        where: targetSlide
          ? slideName(targetSlide)
          : t('viewer.follow.slide', { number: slideNum }),
        live: writing.live && (agentSlide === null || agentSlide === slideNum),
        action,
        onFollow: writing.onFollow ?? null,
      })
    },
    [writing, deck, agentSlide, t],
  )
  const railEditing = useMemo<RailEditing | null>(
    () =>
      editable
        ? {
            onAdd: (after) => {
              sendEdit({ op: 'add-slide', after })
              setDeckSlide(id, after + 1)
            },
            onCopy: (n) => {
              sendEdit({ op: 'copy-slide', slide: n })
              setDeckSlide(id, n + 1)
            },
            onRemove: (n) => {
              if (count <= 1) return
              if (isSlideHeld(n)) {
                warnHeldSlide(n, 'delete')
                return
              }
              sendEdit({ op: 'remove-slide', slide: n })
              if (n < current || (n === current && n === count)) setDeckSlide(id, current - 1)
            },
            onMove: (n, to) => {
              if (isSlideHeld(n) || isSlideHeld(to)) {
                warnHeldSlide(isSlideHeld(n) ? n : to, 'edit')
                return
              }
              sendEdit({ op: 'move-slide', slide: n, to })
              const at =
                n === current
                  ? to
                  : n < current && to >= current
                    ? current - 1
                    : n > current && to <= current
                      ? current + 1
                      : current
              if (at !== current) setDeckSlide(id, at)
            },
          }
        : null,
    [editable, sendEdit, id, count, current, isSlideHeld, warnHeldSlide],
  )
  const picker = useRef<HTMLInputElement>(null)
  const insert = useCallback(
    (what: DeckInsert) => {
      if (writesShown) {
        warnHeldSlide(current, 'edit')
        return
      }
      sendEdit({ op: 'insert', slide: current, insert: what })
    },
    [sendEdit, current, writesShown, warnHeldSlide],
  )
  const onPicture = async (file: File | undefined) => {
    if (!file) return
    if (writesShown) {
      warnHeldSlide(current, 'edit')
      return
    }
    if (file.size > DECK_PICTURE_BYTES) {
      toast(t('deck.edit.pictureTooLarge'), undefined, { tone: 'warning' })
      return
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    sendEdit({ op: 'picture', slide: current, bytes })
  }

  // Speaker notes go straight to the deck viewer (which owns the debounce and pagehide flush);
  // local draft keeps the textarea responsive and flushes immediately on slide/mode leave.
  const notesEditable = mode === 'edit' && latest
  const [notesDraft, setNotesDraft] = useState<{ slide: number; text: string } | null>(() => {
    // Notes that did not confirm saved before the viewer was left show as typed.
    const notes = keptTexts?.find(({ path }) => path.length === 3 && path[2] === 'notes')
    return notes && typeof notes.path[1] === 'number'
      ? { slide: notes.path[1] + 1, text: notes.text }
      : null
  })
  const sendNotes = useCallback(
    (at: number, text: string, flush = false) => {
      link.post({
        v: RUNTIME_VERSION,
        kind: 'select-deck-notes',
        slide: at,
        text: text.slice(0, DECK_NOTES_CHARS),
        ...(flush && { flush: true }),
      })
    },
    [link],
  )
  // Flush any dirty speaker notes immediately when switching slides, leaving edit, or hiding notes.
  useEffect(() => {
    const dirty = dirtyNotesRef.current
    if (!dirty) return
    if (dirty.slide !== current || !notesEditable || !notesOn || grid) {
      sendNotes(dirty.slide, dirty.text, true)
    }
  }, [current, notesEditable, notesOn, grid, sendNotes])
  // Once the deck reflects the drafted notes, clear the local override so later edits show through.
  if (notesDraft && notesDraft.slide === current && (slide?.notes ?? '') === notesDraft.text) {
    setNotesDraft(null)
  }
  useEffect(() => {
    const dirty = dirtyNotesRef.current
    if (!dirty || !deck) return
    const saved = deck.slides[dirty.slide - 1]?.notes ?? ''
    if (saved === dirty.text) dirtyNotesRef.current = null
  }, [deck])
  const notesText =
    notesDraft && notesDraft.slide === current ? notesDraft.text : (slide?.notes ?? '')

  const ready = room.width > 0 && !!deck && !!slide
  const notesRoom = notesOn ? NOTES_GAP + NOTES_H : 0
  const place = ready
    ? slidePlace(deck, room, insets, zoomAsked, narrow, notesRoom)
    : { x: 0, y: 0, z: 1 }
  useCardGlide(slideBox, insets.right, { left: place.x, top: place.y, size: place.z })
  useCardGlide(notesBox, insets.right, {
    left: place.x,
    top: place.y + (deck?.height ?? 0) * place.z + NOTES_GAP,
    size: 1,
  })
  const shownW = (deck?.width ?? 0) * place.z
  const shownH = (deck?.height ?? 0) * place.z
  // A slide larger than the room, at its width or its own size, scrolls.
  const contentW = Math.max(room.width, place.x + shownW + SIDE + insets.right)
  const contentH = Math.max(room.height, place.y + shownH + notesRoom + DOCK)
  const railWriting =
    latest && writing
      ? {
          slides:
            writing.slides === null
              ? agentSlide === null
                ? []
                : [agentSlide]
              : agentSlide === null
                ? writing.slides
                : [...writing.slides, agentSlide],
          mark: writing.badge,
        }
      : null

  const agentBox =
    agentSlide === current && layout?.slide === current
      ? (layout.places.find((p) => p.key === AGENT_KEY)?.box ?? null)
      : null

  const anchorOf = (n: number, element: { tag: string; text: string } | null) =>
    slideAnchor(version, n, deck?.slides[n - 1]?.title ?? null, element)

  const placeOf = (i: number) => {
    const key = `p${i}`
    return layout && layout.slide === current
      ? (layout.places.find((p) => p.key === key) ?? null)
      : null
  }

  return (
    <>
      <div
        ref={root}
        className="adk-room"
        // A click on the ground takes focus, so the keys reach a deck beside a session too.
        tabIndex={-1}
        data-grid={grid || undefined}
      >
        <div className="adk-scroll" data-hidden={grid || undefined}>
          <div className="adk-content" style={{ width: contentW, height: contentH }}>
            {writesShown && writing && !agentBox && (
              <WriterTag
                className="adk-writer"
                mark={writing.mark}
                name={t('presence.heldSlideFlag', { agent: writing.name })}
                style={{ left: place.x, top: place.y - 28 }}
              />
            )}
            <div
              ref={slideBox}
              className="adk-slide"
              data-flash={flash !== null || undefined}
              data-writing={(writesShown && !agentBox) || undefined}
              style={{ left: place.x, top: place.y, width: shownW, height: shownH }}
              onPointerDown={() => {
                if (modeAsked === 'edit' && writesShown) warnHeldSlide(current, 'edit')
              }}
            >
              <ArtifactIframe
                iframeRef={(el) => {
                  frame.current = el
                  link.attach(el)
                }}
                src={src}
                reloadSeq={reloads}
                title={slide ? slideName(slide) : title}
                onPortReady={() => link.loaded()}
                onLoad={() => setLoaded(true)}
                className="adk-frame"
                dataLoaded={loaded && ready}
              />
              {modeAsked === 'edit' && writesShown && (
                <div
                  className="adk-held-shield"
                  aria-hidden
                  onPointerDown={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    warnHeldSlide(current, 'edit')
                  }}
                />
              )}
              {agentBox && follow && (
                <>
                  <span
                    className="k-agf-box"
                    data-idle={!follow.writing.live || undefined}
                    style={{
                      left: agentBox.x * place.z - 4,
                      top: agentBox.y * place.z - 4,
                      width: agentBox.width * place.z + 8,
                      height: agentBox.height * place.z + 8,
                    }}
                  />
                  <span
                    className="k-agf-flag"
                    data-idle={!follow.writing.live || undefined}
                    style={{ left: agentBox.x * place.z - 5, top: agentBox.y * place.z - 25 }}
                  >
                    <span aria-hidden className="k-agf-mark">
                      {follow.mark}
                    </span>
                    {follow.name}
                  </span>
                </>
              )}
              {compare?.showingBefore && (
                <span className="k-vt-before__tag" style={{ zIndex: 1 }}>
                  {t('compare.before', { version: compare.from })}
                </span>
              )}
              {(() => {
                const draftArea = draft?.slide === current ? (draft.area ?? null) : null
                const focusId = openThread ?? surface.hoveredThreadId
                const focusArea = focusId
                  ? (pins.find((p) => p.thread.id === focusId)?.thread.anchor.area ?? null)
                  : null
                const area = draftArea ?? focusArea
                if (!area) return null
                return (
                  <div
                    aria-hidden
                    className={draftArea ? 'k-carea k-carea--live' : 'k-carea'}
                    style={{
                      left: area.x * shownW,
                      top: area.y * shownH,
                      width: area.w * shownW,
                      height: area.h * shownH,
                    }}
                  />
                )
              })()}
              {draft && draft.slide === current && (draft.point || draft.area) && (
                <span
                  aria-hidden
                  className="k-cpin"
                  data-active=""
                  style={{
                    left:
                      (draft.area
                        ? (draft.area.x + draft.area.w) * shownW
                        : draft.point!.x * shownW) - 3,
                    top: (draft.area ? draft.area.y * shownH : draft.point!.y * shownH) - PIN + 2,
                  }}
                >
                  {(comments.threads?.length ?? 0) + 1}
                </span>
              )}
              {pins.map(({ thread, n }, i) => {
                // Normalized area/point takes precedence, else matched element box, else top-right corner.
                const area = thread.anchor.area
                const pt = area ? { x: area.x + area.w, y: area.y } : thread.anchor.point
                const found = pt ? null : placeOf(i)
                const lost = pins
                  .slice(0, i)
                  .filter(
                    (p, j) => !p.thread.anchor.point && !p.thread.anchor.area && !placeOf(j),
                  ).length
                const left = pt
                  ? Math.max(0, Math.min(shownW - PIN, pt.x * shownW - 3))
                  : found
                    ? Math.max(
                        0,
                        Math.min(shownW - PIN, (found.box.x + found.box.width) * place.z - 3),
                      )
                    : shownW - PIN - 8
                const topAt = pt
                  ? Math.max(0, Math.min(shownH - PIN, pt.y * shownH - PIN + 2))
                  : found
                    ? Math.max(0, Math.min(shownH - PIN, found.box.y * place.z - PIN + 2))
                    : 8 + lost * (PIN + 4)
                const active = openThread === thread.id
                const baseState = commentPinState(thread, surface.activeThreadIds)
                const pinState =
                  !pt && !found && !!thread.anchor.tag && baseState === 'draft' ? 'gone' : baseState
                return (
                  <CommentPin
                    key={thread.id}
                    thread={thread}
                    n={n}
                    state={pinState}
                    held={surface.heldIds.has(thread.id)}
                    active={active}
                    hovered={surface.hoveredThreadId === thread.id}
                    draggable={surface.canRepin && latest}
                    style={{ left, top: topAt }}
                    onOpen={() => {
                      setDraft(null)
                      setOpenThread(active ? null : thread.id)
                    }}
                    onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
                    onDragDrop={async (cx, cy) => {
                      const rect = slideBox.current?.getBoundingClientRect()
                      if (
                        !rect ||
                        cx < rect.left ||
                        cx > rect.right ||
                        cy < rect.top ||
                        cy > rect.bottom
                      ) {
                        surface.warnNowhereToPin()
                        return false
                      }
                      const point = {
                        x: Math.round(((cx - rect.left) / rect.width) * 1000) / 1000,
                        y: Math.round(((cy - rect.top) / rect.height) * 1000) / 1000,
                      }
                      return surface.repin(thread.id, { ...anchorOf(current, null), point })
                    }}
                  />
                )
              })}
            </div>
            {open &&
              (() => {
                const idx = pins.indexOf(open)
                const area = open.thread.anchor.area
                const pt = area ? { x: area.x + area.w, y: area.y } : open.thread.anchor.point
                const found = pt ? null : placeOf(idx)
                const lost = pins
                  .slice(0, Math.max(0, idx))
                  .filter(
                    (p, j) => !p.thread.anchor.point && !p.thread.anchor.area && !placeOf(j),
                  ).length
                const pinLeft = pt
                  ? Math.max(0, Math.min(shownW - PIN, pt.x * shownW - 3))
                  : found
                    ? Math.max(
                        0,
                        Math.min(shownW - PIN, (found.box.x + found.box.width) * place.z - 3),
                      )
                    : shownW - PIN - 8
                const pinTop = pt
                  ? Math.max(0, Math.min(shownH - PIN, pt.y * shownH - PIN + 2))
                  : found
                    ? Math.max(0, Math.min(shownH - PIN, found.box.y * place.z - PIN + 2))
                    : 8 + lost * (PIN + 4)
                const popW = Math.min(312, Math.max(220, contentW - insets.right - 24))
                const minL = Math.max(8, insets.left + 8)
                const maxL = Math.max(minL, contentW - insets.right - popW - 8)
                const rightSide = place.x + pinLeft + PIN + 10
                const leftSide = place.x + pinLeft - popW - 10
                const x =
                  rightSide <= maxL
                    ? rightSide
                    : leftSide >= minL
                      ? leftSide
                      : Math.max(minL, Math.min(place.x + pinLeft, maxL))
                const y = Math.max(8, Math.min(place.y + pinTop, contentH - 220))
                return (
                  <div className="ads-pop" style={{ top: Math.round(y), left: Math.round(x) }}>
                    {comments.thread(
                      open.thread,
                      open.n,
                      () => setOpenThread(null),
                      () => {
                        const targetSlide = open.thread.anchor.page?.number ?? current
                        setOpenThread(null)
                        setDraft({
                          slide: targetSlide,
                          tag: open.thread.anchor.tag ?? 'div',
                          text: open.thread.anchor.text,
                          box: found?.box ?? { x: 0, y: 0, width: 0, height: 0 },
                        })
                      },
                    )}
                  </div>
                )
              })()}
            {ready && notesOn && (
              <Notes
                box={notesBox}
                slide={current}
                text={notesText}
                editable={notesEditable}
                style={{
                  left: place.x,
                  top: place.y + shownH + NOTES_GAP,
                  width: shownW,
                  height: NOTES_H,
                }}
                onChange={(text) => {
                  setNotesDraft({ slide: current, text })
                  if (text === (slide?.notes ?? '')) {
                    if (dirtyNotesRef.current?.slide === current) dirtyNotesRef.current = null
                  } else {
                    dirtyNotesRef.current = { slide: current, text, version }
                  }
                  sendNotes(current, text, false)
                }}
                onLeave={(text) => {
                  if (dirtyNotesRef.current?.slide === current || text !== (slide?.notes ?? '')) {
                    sendNotes(current, text, true)
                  }
                }}
              />
            )}
            {draft &&
              draft.slide === current &&
              (() => {
                const pinLeft = draft.area
                  ? (draft.area.x + draft.area.w) * shownW - 3
                  : draft.point
                    ? draft.point.x * shownW - 3
                    : (draft.box.x + draft.box.width) * place.z - 3
                const pinTop = draft.area
                  ? draft.area.y * shownH - PIN + 2
                  : draft.point
                    ? draft.point.y * shownH - PIN + 2
                    : draft.box.y * place.z - PIN + 2
                const popW = Math.min(312, Math.max(220, contentW - insets.right - 24))
                const minL = Math.max(8, insets.left + 8)
                const maxL = Math.max(minL, contentW - insets.right - popW - 8)
                const rightSide = place.x + pinLeft + PIN + 10
                const leftSide = draft.area
                  ? place.x + draft.area.x * shownW - popW - 10
                  : place.x + pinLeft - popW - 10
                const x =
                  rightSide <= maxL
                    ? rightSide
                    : leftSide >= minL
                      ? leftSide
                      : Math.max(minL, Math.min(place.x + pinLeft, maxL))
                const y = Math.max(8, Math.min(place.y + Math.max(0, pinTop), contentH - 180))
                return (
                  <div
                    key={`${draft.slide}:${draft.tag}:${draft.text}:${draft.point?.x ?? ''}:${draft.area?.x ?? ''}`}
                    className="ads-pop"
                    style={{ left: Math.round(x), top: Math.round(y) }}
                  >
                    {comments.draft(
                      draft.area
                        ? { ...anchorOf(draft.slide, null), area: draft.area }
                        : draft.point
                          ? { ...anchorOf(draft.slide, null), point: draft.point }
                          : anchorOf(draft.slide, draft),
                      () => setDraft(null),
                    )}
                  </div>
                )
              })()}
          </div>
        </div>
        {grid && deck && (
          <DeckGrid
            artifactId={id}
            deck={deck}
            current={current}
            picked={picked}
            cols={cols}
            insets={insets}
            changed={changed}
            changedIn={changedIn}
            marks={marks}
            comments={bySlide}
            agent={agent}
            diagramKey={embedded.versionKey}
            onPick={setPicked}
            onOpen={openSlide}
            onPresent={onPresent}
            onAsk={onAsk ? (n) => onAsk(anchorOf(n, null)) : null}
          />
        )}
        {!(loaded && deck) && <Waiting since={since} id={id} look="card" />}
        <input
          ref={picker}
          type="file"
          accept="image/png,image/jpeg,image/gif"
          hidden
          onChange={(event) => {
            void onPicture(event.target.files?.[0])
            event.target.value = ''
          }}
        />
      </div>
      {deck && (
        <ViewerSlot slot="left">
          <div className="k-pages">
            <div className="adk-card-rail">
              <SlidesCard
                artifactId={id}
                deck={deck}
                current={current}
                changed={changed}
                changedIn={changedIn}
                marks={marks}
                comments={bySlide}
                onPick={(slideNumber) => {
                  openSlide(slideNumber)
                  if (leftCard?.popped) leftCard.setShown(false)
                }}
                writing={railWriting}
                editing={railEditing}
                diagramKey={embedded.versionKey}
              />
            </div>
            {leftCard?.popped && (
              <div className="k-pages__foot">
                <span className="k-pages__foot-sp" />
                <span>{t('pages.closesOnPick')}</span>
              </div>
            )}
          </div>
        </ViewerSlot>
      )}
      {deck && (
        <DeckTools
          count={count}
          current={current}
          grid={grid}
          notes={notesOn}
          save={
            // A save a later version has passed says nothing about the deck shown.
            save?.state === 'saved' && save.version !== null && save.version < version
              ? null
              : mode === 'edit' || (save && save.state !== 'saved')
                ? save
                : null
          }
          onStep={(d) => go(current + d)}
          onNotes={() => setDeckNotes(id, !notesOn)}
          onGrid={toggleGrid}
          inserting={
            editable
              ? {
                  onInsert: insert,
                  onPicture: () => picker.current?.click(),
                  onDiagram: () => setDiagramPickerOpen(true),
                }
              : null
          }
          ask={ask && (onAsk ? { ...ask, onAsk: () => onAsk(anchorOf(current, null)) } : ask)}
          onRetry={() => link.post({ v: RUNTIME_VERSION, kind: 'select-deck-do', do: 'retry' })}
          onUndo={() => link.post({ v: RUNTIME_VERSION, kind: 'select-deck-do', do: 'undo' })}
          linked={linked}
          compare={grid ? null : compare}
        />
      )}
      {ready && !grid && (
        <ViewerZoom
          label={t('canvas.zoom', { percent: Math.round(place.z * 100) })}
          name={t('tools.zoom')}
          onStep={(direction) =>
            setZoomAsked(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, stepZoom(place.z, direction))))
          }
          items={[
            {
              label: t('tools.fitSlide'),
              checked: zoomAsked === null,
              onSelect: () => setZoomAsked(null),
            },
            ...ZOOMS.map((z, i) => ({
              label: t('canvas.zoom', { percent: z * 100 }),
              divider: i === 0,
              checked: zoomAsked === z,
              onSelect: () => setZoomAsked(z),
            })),
          ]}
        />
      )}
      <DiagramPicker
        open={diagramPickerOpen}
        hostArtifactId={id}
        project={project}
        onOpenChange={setDiagramPickerOpen}
        onPick={(chosen) =>
          sendEdit({
            op: 'diagram',
            slide: current,
            diagram: chosen.id,
            ...(chosen.page ? { page: chosen.page } : {}),
            alt: chosen.title,
          })
        }
      />
    </>
  )
}

/** The speaker notes under the slide, as wide as it; typed in place in Edit. */
function Notes({
  box,
  slide,
  text,
  editable,
  style,
  onChange,
  onLeave,
}: {
  box: Ref<HTMLDivElement>
  slide: number
  text: string
  editable: boolean
  style: CSSProperties
  onChange: (text: string) => void
  onLeave: (text: string) => void
}) {
  const { t } = useTranslation('artifacts')
  return (
    <div ref={box} className="adk-notes" data-edit={editable || undefined} style={style}>
      <span className="adk-notes__head">
        <b>{t('deck.notes')}</b>
        <span>{t('deck.slide', { number: slide })}</span>
      </span>
      {editable ? (
        <textarea
          className="adk-notes__text"
          value={text}
          maxLength={DECK_NOTES_CHARS}
          placeholder={t('deck.notesEmpty')}
          aria-label={t('deck.notesOf', { number: slide })}
          spellCheck
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => onLeave(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              event.currentTarget.blur()
            }
          }}
        />
      ) : (
        <p className="adk-notes__text" data-empty={!text || undefined}>
          {text || t('deck.notesEmpty')}
        </p>
      )}
    </div>
  )
}

/** Every slide at once: a click picks one and shows what to do with it, a double click opens it. */
function DeckGrid({
  artifactId,
  deck,
  current,
  picked,
  cols,
  insets,
  changed,
  changedIn,
  marks,
  comments,
  agent,
  diagramKey,
  onPick,
  onOpen,
  onPresent,
  onAsk,
}: {
  artifactId: string
  deck: DeckOutline
  current: number
  picked: number | null
  cols: number
  /** The room the open cards take at either side, which the grid keeps clear of. */
  insets: { left: number; right: number }
  changed: ReadonlySet<number>
  changedIn: number
  marks: ReadonlyMap<string, number> | undefined
  comments: ReadonlyMap<number, number>
  agent: SheetAgent | null
  diagramKey: string
  onPick: (slide: number) => void
  onOpen: (slide: number) => void
  onPresent: (slide: number) => void
  onAsk: ((slide: number) => void) | null
}) {
  const { t } = useTranslation('artifacts')
  const wall = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const at = picked ?? current
    wall.current
      ?.querySelector<HTMLElement>(`[data-slide="${at}"]`)
      ?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
  }, [picked, current])
  return (
    <div
      className="adk-grid"
      role="listbox"
      aria-label={t('deck.grid')}
      style={
        {
          '--adk-cols': cols,
          '--adk-ratio': `${deck.width} / ${deck.height}`,
          '--adk-inset-l': `${insets.left}px`,
          '--adk-inset-r': `${insets.right}px`,
        } as CSSProperties
      }
    >
      <div ref={wall} className="adk-grid__wall">
        {deck.slides.map((slide) => {
          const on = slide.number === picked
          const count = comments.get(slide.number) ?? 0
          return (
            <div
              key={slide.number}
              className="adk-grid__item"
              data-slide={slide.number}
              data-on={on || undefined}
              data-current={slide.number === current || undefined}
            >
              {on && (
                <div
                  className="k-ce-fbar adk-grid__bar"
                  role="toolbar"
                  aria-label={slideName(slide)}
                >
                  <button
                    type="button"
                    className="k-ce-fbar__btn"
                    data-primary=""
                    onClick={() => onOpen(slide.number)}
                  >
                    {t('frame.open')}
                    <Kbd>↵</Kbd>
                  </button>
                  <button
                    type="button"
                    className="k-ce-fbar__btn"
                    title={t('canvas.presentFrom')}
                    aria-label={t('canvas.presentFrom')}
                    onClick={() => onPresent(slide.number)}
                  >
                    <HugeiconsIcon icon={PlayIcon} size={16} strokeWidth={1.9} />
                  </button>
                  {onAsk && agent && (
                    <button
                      type="button"
                      className="k-ce-fbar__btn"
                      title={t('sheet.ask', { agent: agent.name })}
                      aria-label={t('sheet.ask', { agent: agent.name })}
                      onClick={() => onAsk(slide.number)}
                    >
                      <HugeiconsIcon icon={SparklesIcon} size={16} strokeWidth={1.9} />
                    </button>
                  )}
                </div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={on}
                className="adk-grid__pick"
                onClick={() => onPick(slide.number)}
                onDoubleClick={() => onOpen(slide.number)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  onOpen(slide.number)
                }}
              >
                <span className="adk-grid__label">
                  <b>{slide.number}</b>
                  <span className="adk-grid__name">{slideName(slide)}</span>
                  <RowMarks
                    comments={count}
                    changed={
                      changed.has(slide.number)
                        ? t('pages.version', {
                            version: marks?.get(`${slide.number}`) ?? changedIn,
                          })
                        : null
                    }
                  />
                </span>
                <span className="adk-grid__tile">
                  <SlideThumb
                    artifactId={artifactId}
                    deck={deck}
                    slide={slide}
                    diagramKey={diagramKey}
                  />
                </span>
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** The deck's tools: undo and what Edit adds first, then the pager, the notes and the grid. */
function DeckTools({
  count,
  current,
  grid,
  notes,
  save,
  linked,
  onStep,
  onNotes,
  onGrid,
  inserting,
  ask,
  onRetry,
  onUndo,
  compare,
}: {
  count: number
  current: number
  grid: boolean
  notes: boolean
  save: Save | null
  linked: boolean
  onStep: (direction: 1 | -1) => void
  onNotes: () => void
  onGrid: () => void
  /** In Edit, what puts a new element on the slide. */
  inserting: {
    onInsert: (what: DeckInsert) => void
    onPicture: () => void
    onDiagram: () => void
  } | null
  ask: DockAsk | null
  onRetry: () => void
  onUndo: () => void
  compare: CompareSwitch | null
}) {
  const { t } = useTranslation('artifacts')
  useBarSave(save ? sheetSave(save, t) : null, onRetry)
  const undoOff = !save?.undo || save.state === 'saving' || !linked
  const undoNow = { label: t('doc.undo'), icon: Undo02Icon, disabled: undoOff }
  const shapes: MenuItem[] = (
    [
      ['rect', RectangularIcon],
      ['round-rect', SquareIcon],
      ['ellipse', CircleIcon],
      ['line', SolidLine01Icon],
    ] as const
  ).map(([shape, icon]) => ({
    label: t(`deck.edit.shapes.${shape}`),
    icon,
    onSelect: () => inserting?.onInsert(shape),
  }))
  const plain = (
    id: string,
    group: string,
    label: string,
    icon: IconSvgElement,
    onClick: () => void,
    pressed?: boolean,
  ): DockTool => ({
    id,
    group,
    node: <DockButton label={label} icon={icon} pressed={pressed} onClick={onClick} />,
    more: [{ label, icon, checked: pressed || undefined, onSelect: onClick }],
  })
  const gridTool = plain('grid', 'look', t('deck.gridKey'), GridViewIcon, onGrid, grid)
  if (grid) return <ViewerDock ask={ask} tools={[gridTool]} />
  return (
    <ViewerDock
      ask={ask}
      tools={[
        (inserting || save) && {
          id: 'undo',
          group: 'save',
          node: <DockButton {...undoNow} onClick={onUndo} />,
          more: [{ ...undoNow, onSelect: onUndo }],
        },
        ...(inserting
          ? [
              plain('text', 'insert', t('deck.edit.text'), TextFontIcon, () =>
                inserting.onInsert('text'),
              ),
              plain('picture', 'insert', t('deck.edit.picture'), Image01Icon, inserting.onPicture),
              plain(
                'diagram',
                'insert',
                t('deck.edit.diagram'),
                FlowchartIcon,
                inserting.onDiagram,
              ),
              {
                id: 'shape',
                group: 'insert',
                node: <DockMenu label={t('deck.edit.shape')} icon={ShapesIcon} items={shapes} />,
                more: [{ label: t('deck.edit.shape'), icon: ShapesIcon, submenu: shapes }],
              },
              plain('table', 'insert', t('deck.edit.table'), LayoutTable01Icon, () =>
                inserting.onInsert('table'),
              ),
            ]
          : [
              {
                id: 'pager',
                group: 'pager',
                node: (
                  <>
                    <DockButton
                      label={t('deck.previous')}
                      icon={ArrowLeft01Icon}
                      disabled={current <= 1}
                      onClick={() => onStep(-1)}
                    />
                    <span className="avs-dock__count">
                      {t('canvas.counter', { number: current, count })}
                    </span>
                    <DockButton
                      label={t('deck.next')}
                      icon={ArrowRight01Icon}
                      disabled={current >= count}
                      onClick={() => onStep(1)}
                    />
                  </>
                ),
              },
            ]),
        plain('notes', 'look', t('deck.notes'), Note01Icon, onNotes, notes),
        gridTool,
        compare && compareTool(compare, t),
      ]}
    />
  )
}
