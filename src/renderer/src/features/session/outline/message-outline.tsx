import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import { Copy01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { onAppEvent } from '@renderer/app/events'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@renderer/components/ui/dropdown-menu'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { HoverCard, HoverCardContent } from '@renderer/components/ui/hover-card'
import { MenuGlyph } from '@renderer/features/shell/glyph'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import { askFindMatch, useFindStore } from '@renderer/stores/find'
import type { ThreadJumps } from '../thread'
import { BackgroundDots, TurnDots } from '../turn-dots'
import {
  copyOutlinePrompt,
  hasCopyablePrompt,
  loadedPromptText,
  resolvePromptText,
} from './copy-prompt'
import { filterOutline, queryWords, rowTime } from './filter'
import { markFound } from './found'
import { CARD_CHROME, OutlineCard, type CardAnchor } from './outline-card'
import {
  alignOutlineList,
  dashCount,
  dashOf,
  dashOffset,
  findsByRow,
  LIST_EDGE_INSET,
  LIST_PAD,
  LIST_ROW,
  messageAt,
  messageOffset,
  ReadingTracker,
  restDashAt,
} from './rail'
import { useJumpToMessage } from './use-jump'
import { useOutline, type OutlineRow } from './use-outline'
import { useRailBox } from './use-rail-box'

// How long the pointer stays on the rail before the list opens, so passing over it opens nothing.
const LIST_AFTER_MS = 150
// How long the list stays once the pointer has left both it and the rail.
const LIST_CLOSE_MS = 220
// Exponential smoothing time constant while following along the rail; matches GlideHighlight's
// 200ms ease-out-quart so the highlight moves monotonically with the pointer.
const FOLLOW_TAU_MS = 42
const FOLLOW_EPSILON = 0.5
// Keep the hover list on the rail's right edge and shift vertically rather than flipping alignment.
const LIST_COLLISION = { side: 'none', align: 'shift', fallbackAxisSide: 'none' } as const
// How long the rail stays open after the pointer leaves, so leaving it by a pixel does not fold it.
const FOLD_AFTER_MS = 160
// Dash lengths: at rest, under the pointer and stepping down beside it, and while open.
const REST_LENGTH = 8
const READING_LENGTH = 14
const OPEN_LENGTHS = [20, 15, 12]
const OPEN_LENGTH = 10
const LONGEST = OPEN_LENGTHS[0]!
// While a find is open, at rest: a dash by how many matches its turns hold, one, two or more.
const FOUND_LENGTHS = [10, 14, 20]
const QUIET_LENGTH = 5
// Compact dash lengths when outer gutter room is tight so the docked rail stays clear of prose.
const COMPACT_REST_LENGTH = 6
const COMPACT_READING_LENGTH = 11
const COMPACT_OPEN_LENGTHS = [15, 11, 9]
const COMPACT_OPEN_LENGTH = 7
const COMPACT_FOUND_LENGTHS = [7, 10, 14]
const COMPACT_QUIET_LENGTH = 4
// The keyboard's focus ring reaches this far around the rail at rest.
const KEYS_INSET = 6
// The card keeps this far inside the thread's top edge, and its left edge if the rail is unmounted.
const CARD_INSET = 8
const CARD_GAP = 4

function dashLength(
  open: boolean,
  distance: number | null,
  reading: boolean,
  hits: number | null,
  compact: boolean,
): number {
  const rest = compact ? COMPACT_REST_LENGTH : REST_LENGTH
  const readingLength = compact ? COMPACT_READING_LENGTH : READING_LENGTH
  const openLengths = compact ? COMPACT_OPEN_LENGTHS : OPEN_LENGTHS
  const openLength = compact ? COMPACT_OPEN_LENGTH : OPEN_LENGTH
  const foundLengths = compact ? COMPACT_FOUND_LENGTHS : FOUND_LENGTHS
  const quietLength = compact ? COMPACT_QUIET_LENGTH : QUIET_LENGTH

  if (!open && hits !== null) {
    return hits === 0 ? quietLength : foundLengths[Math.min(hits, foundLengths.length) - 1]!
  }
  const length = !open
    ? rest
    : distance === null
      ? openLength
      : (openLengths[distance] ?? openLength)
  return reading ? Math.max(length, readingLength) : length
}

/** Where the list opens: anchored to the rail, shifted by `offset` and scrolled to `scroll`. */
interface ListPlace {
  anchor: HTMLElement
  offset: number
  scroll: number
}

interface FollowState {
  anchorOffset: number
  baseTop: number
  currentTop: number
  targetTop: number
  currentScroll: number
  targetScroll: number
  frame: number | null
  lastTime: number | null
}

function prefersReducedMotion(): boolean {
  if (
    typeof document !== 'undefined' &&
    document.documentElement?.dataset?.reduceMotion === 'always'
  ) {
    return true
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }
  return false
}

function applyFollow(view: HTMLDivElement, baseTop: number, top: number, scroll: number): void {
  const dy = top - baseTop
  view.style.translate = Math.abs(dy) < 0.05 ? '' : `0 ${dy}px`
  view.scrollTop = scroll
}

interface VirtualAnchor {
  getBoundingClientRect: () => DOMRect
}

function pointAnchor(x: number, y: number): VirtualAnchor {
  const rect = {
    x,
    y,
    left: x,
    top: y,
    right: x,
    bottom: y,
    width: 0,
    height: 0,
    toJSON: () => ({ x, y, left: x, top: y, right: x, bottom: y, width: 0, height: 0 }),
  } as DOMRect
  return { getBoundingClientRect: () => rect }
}

interface PromptMenuState {
  entryId: string
  anchor: VirtualAnchor
  /** Full prompt text once known, or null while fetching an unloaded page entry. */
  text: string | null
  /** True when the message is known to have no copyable text or links. */
  empty: boolean
}

/**
 * The message outline: a rail of dashes at the thread's left edge, one per user message with the
 * reading position marked. It spreads when the pointer comes onto it and opens the list of them
 * beside the pointed dash; a click on a dash or a row jumps there. At narrow widths it docks in
 * compact mode along the left edge instead of hiding. Mod+Shift+J and the keyboard open the list
 * as a card with a filter field.
 */
export const MessageOutline = memo(function MessageOutline({
  sessionId,
  working,
  viewport,
  content,
  jumps,
}: {
  sessionId: string
  /** Whether the session's latest turn runs, which its row shows. */
  working: boolean
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  jumps: ThreadJumps
}) {
  const { t } = useTranslation('session')
  const { rows, opened, refresh } = useOutline(sessionId)
  const { height, density } = useRailBox(viewport, content)
  const { jumpTo, waiting } = useJumpToMessage(sessionId, viewport, content, jumps)
  const focused = usePaneFocused()

  const [tracker] = useState(() => new ReadingTracker())
  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    tracker.attach(view, column)
    return () => tracker.detach()
  }, [tracker, viewport, content])
  useEffect(() => {
    tracker.setMessages(rows.map((row) => row.entryId))
  }, [tracker, rows])
  const reading = useSyncExternalStore(tracker.subscribe, tracker.get)
  const readingIndex = Math.max(
    0,
    rows.findIndex((row) => row.entryId === reading),
  )
  // The open find bar's matches, which the rail maps out.
  const find = useFindStore((s) => s.shown[sessionId])
  const finds = useMemo(
    () => (find ? findsByRow(rows, find.matches, find.currentId) : null),
    [rows, find],
  )
  // The list marks the reader's row, or while a find is open the row of its current match.
  const listReading = finds ? finds.current : readingIndex

  // The card: the list with a filter field. Its place is set when it opens and kept while the
  // filter shortens it.
  const [cardOpen, setCardOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cardAt, setCardAt] = useState<string | null>(null)
  const [cardAnchor, setCardAnchor] = useState<CardAnchor | null>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const onCard = useRef(false)
  const words = useMemo(() => queryWords(query), [query])
  const matches = useMemo(
    () => (cardOpen && words.length > 0 ? filterOutline(rows, words) : null),
    [cardOpen, rows, words],
  )
  // While the filter holds words the rail maps what it kept, as it maps a find's matches.
  const railMap = useMemo(() => {
    if (!matches) return finds
    const counts = rows.map(() => 0)
    for (const match of matches) counts[match.index] = 1
    const at = cardAt === null ? -1 : rows.findIndex((row) => row.entryId === cardAt)
    return { counts, current: at >= 0 && counts[at] ? at : -1 }
  }, [matches, finds, rows, cardAt])

  const [promptMenuOpen, setPromptMenuOpen] = useState(false)
  const [promptMenu, setPromptMenu] = useState<PromptMenuState | null>(null)
  const [trackedSessionId, setTrackedSessionId] = useState(sessionId)

  const menuOpen = useRef(false)
  const onList = useRef(false)
  const menuFetch = useRef<{ entryId: string; promise: Promise<string> } | null>(null)
  const menuSeq = useRef(0)

  // The pointer on the rail: the dash it spread around and the message it points at.
  const rail = useRef<HTMLDivElement | null>(null)
  const [anchor, setAnchor] = useState<number | null>(null)
  const anchorRef = useRef<number | null>(null)
  const [at, setAt] = useState<number | null>(null)
  const pointed = useRef<number | null>(null)
  const foldTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // The list beside the rail. Its place stays after it closes, so it fades out where it was.
  const [listOpen, setListOpen] = useState(false)
  const listOpenRef = useRef(false)
  const [place, setPlace] = useState<ListPlace | null>(null)
  const list = useRef<HTMLDivElement | null>(null)
  const followRef = useRef<FollowState | null>(null)
  const onRail = useRef(false)
  const listTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const stopFollow = (): void => {
    const state = followRef.current
    if (state && state.frame !== null) {
      cancelAnimationFrame(state.frame)
      state.frame = null
      state.lastTime = null
    }
  }

  const settleFollow = (): void => {
    const state = followRef.current
    const view = list.current
    if (!state) return
    if (state.frame !== null) {
      cancelAnimationFrame(state.frame)
      state.frame = null
      state.lastTime = null
    }
    if (view) {
      state.currentTop = state.targetTop
      state.currentScroll = state.targetScroll
      applyFollow(view, state.baseTop, state.targetTop, state.targetScroll)
    }
  }

  if (trackedSessionId !== sessionId) {
    setTrackedSessionId(sessionId)
    if (promptMenuOpen) setPromptMenuOpen(false)
    if (promptMenu !== null) setPromptMenu(null)
    if (cardOpen) setCardOpen(false)
    if (query !== '') setQuery('')
    if (listOpen) setListOpen(false)
    if (anchor !== null) setAnchor(null)
    if (at !== null) setAt(null)
  }

  useEffect(
    () => () => {
      for (const timer of [foldTimer, listTimer, closeTimer]) clearTimeout(timer.current)
      stopFollow()
      followRef.current = null
      anchorRef.current = null
      listOpenRef.current = false
      pointed.current = null
      onRail.current = false
      onList.current = false
      menuOpen.current = false
      menuFetch.current = null
      menuSeq.current++
    },
    [sessionId],
  )

  useLayoutEffect(() => {
    const view = list.current
    if (!listOpen || !place || !view) return
    const state = followRef.current
    if (state) {
      applyFollow(view, state.baseTop, state.currentTop, state.currentScroll)
    } else {
      view.style.translate = ''
      view.scrollTop = place.scroll
    }
  }, [listOpen, place])

  const point = (index: number | null): void => {
    pointed.current = index
    setAt(index)
  }
  const fold = (): void => {
    clearTimeout(listTimer.current)
    point(null)
    foldTimer.current = setTimeout(() => {
      anchorRef.current = null
      setAnchor(null)
    }, FOLD_AFTER_MS)
  }
  const closeList = (): void => {
    if (menuOpen.current) return
    clearTimeout(closeTimer.current)
    stopFollow()
    onList.current = false
    listOpenRef.current = false
    setListOpen(false)
    if (!onRail.current) fold()
  }
  const leaveList = (): void => {
    if (menuOpen.current) return
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(closeList, LIST_CLOSE_MS)
  }

  const openPromptMenu = (event: ReactMouseEvent, row: OutlineRow, index: number): void => {
    event.preventDefault()
    event.stopPropagation()
    clearTimeout(closeTimer.current)
    clearTimeout(foldTimer.current)
    settleFollow()
    point(index)
    menuOpen.current = true
    const seq = ++menuSeq.current
    const anchor = pointAnchor(event.clientX, event.clientY)
    const loaded = loadedPromptText(sessionId, row.entryId)
    if (loaded !== null) {
      menuFetch.current = null
      setPromptMenu({
        entryId: row.entryId,
        anchor,
        text: loaded,
        empty: !hasCopyablePrompt(loaded),
      })
      setPromptMenuOpen(true)
      return
    }
    if (row.label.trim() === '') {
      menuFetch.current = null
      setPromptMenu({
        entryId: row.entryId,
        anchor,
        text: '',
        empty: true,
      })
      setPromptMenuOpen(true)
      return
    }
    const promise = resolvePromptText(sessionId, row.entryId)
    menuFetch.current = { entryId: row.entryId, promise }
    setPromptMenu({
      entryId: row.entryId,
      anchor,
      text: null,
      empty: false,
    })
    setPromptMenuOpen(true)
    void promise
      .then((resolved) => {
        if (menuSeq.current !== seq) return
        setPromptMenu((current) =>
          current && current.entryId === row.entryId
            ? { ...current, text: resolved, empty: !hasCopyablePrompt(resolved) }
            : current,
        )
      })
      .catch(() => {})
  }

  const onPromptMenuOpenChange = (next: boolean, details?: { reason?: string }): void => {
    if (next) return
    menuOpen.current = false
    menuFetch.current = null
    menuSeq.current++
    setPromptMenuOpen(false)
    if (details?.reason === 'outside-press') {
      if (!onList.current && !onRail.current) closeList()
      if (!onCard.current) closeCard()
      return
    }
    if (listOpen && !onList.current && !onRail.current) {
      leaveList()
    }
  }

  const jump = (row: OutlineRow): void => {
    void jumpTo(
      { entryId: row.entryId, pos: row.pos },
      {
        onRevealed: () => {
          closeCard()
          closeList()
        },
      },
    ).then((arrived) => {
      if (arrived && content.current) markFound(content.current, row.entryId)
    })
  }

  // A turn with matches goes to its first one through the find bar, which then follows it.
  const choose = (index: number): void => {
    const match = finds?.first[index]
    if (!match) return jump(rows[index]!)
    askFindMatch(sessionId, match)
    closeCard()
    closeList()
  }

  const visible = rows.length >= 2 && height > 0
  const compact = density === 'compact'
  const maxList = Math.round(height * 0.6)

  function closeCard(): void {
    setCardOpen(false)
    setQuery('')
    setCardAt(null)
    onCard.current = false
  }
  // Beside the rail and centered on it at its full height, or inside the thread's top left corner
  // if the rail is not mounted yet.
  const placeCard = (): CardAnchor => {
    const view = viewport.current?.getBoundingClientRect()
    const top = (view?.top ?? 0) + CARD_INSET
    const box = visible ? rail.current?.getBoundingClientRect() : undefined
    if (!box) return pointAnchor((view?.left ?? 0) + CARD_INSET - CARD_GAP, top)
    const cardHeight = Math.min(maxList, CARD_CHROME + rows.length * LIST_ROW)
    return pointAnchor(box.right, Math.max(top, box.top - cardHeight / 2))
  }
  const openCard = (): void => {
    if (rows.length < 2 || height <= 0) return
    const active = document.activeElement
    returnFocus.current = active instanceof HTMLElement ? active : null
    clearTimeout(listTimer.current)
    if (listOpen) closeList()
    setCardAnchor(placeCard())
    setQuery('')
    setCardOpen(true)
    opened()
  }
  const onCardOpenChange = (next: boolean, details: { cancel: () => void }): void => {
    if (next) return
    if (menuOpen.current) return details.cancel()
    closeCard()
  }
  // Mod+Shift+J in the pane that has focus opens the card or closes it.
  const toggleCard = useRef<() => void>(() => {})
  useEffect(() => {
    toggleCard.current = () => (cardOpen ? closeCard() : openCard())
  })
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind === 'toggle-outline' && focused) toggleCard.current()
      }),
    [focused],
  )

  // What a row ends with: its loading, its find matches, the running turn or when it was sent.
  const rowEnd = (row: OutlineRow, index: number): ReactNode => {
    const hits = finds?.counts[index] ?? 0
    if (waiting === row.entryId) {
      return (
        <span role="img" aria-label={t('thread.outline.loading')} className="ks-outline__state">
          <BackgroundDots />
        </span>
      )
    }
    if (hits > 0) {
      return (
        <span className="ks-outline__hits">{t('thread.outline.matches', { count: hits })}</span>
      )
    }
    if (working && index === rows.length - 1) {
      return (
        <span role="img" aria-label={t('thread.outline.running')} className="ks-outline__state">
          <TurnDots phase="working" />
        </span>
      )
    }
    return row.at !== null ? <span className="ks-outline__time">{rowTime(row.at)}</span> : null
  }

  if (!visible && listOpen) {
    setListOpen(false)
  }
  if (!visible && !cardOpen && promptMenuOpen) {
    setPromptMenuOpen(false)
  }
  useEffect(() => {
    if (!visible) {
      stopFollow()
      followRef.current = null
      listOpenRef.current = false
      anchorRef.current = null
      onRail.current = false
      onList.current = false
    }
    if (!visible && !cardOpen) {
      menuOpen.current = false
      menuFetch.current = null
      menuSeq.current++
    }
  }, [visible, cardOpen])

  const dashes = dashCount(rows.length, height)
  // While a find or the filter is open its current match stands for where the reader is.
  const readingDash = railMap ? -1 : dashOf(readingIndex, rows.length, dashes)
  const dashHits = railMap ? Array.from({ length: dashes }, () => 0) : null
  if (railMap && dashHits) {
    railMap.counts.forEach((count, i) => {
      dashHits[dashOf(i, rows.length, dashes)]! += count
    })
  }
  const foundDash =
    railMap && railMap.current >= 0 ? dashOf(railMap.current, rows.length, dashes) : null
  const pointedDash = at === null ? null : dashOf(at, rows.length, dashes)
  const spread = anchor !== null
  const restHeight = dashOffset(dashes - 1, dashes, null) - dashOffset(0, dashes, null)

  const resolveBounds = (railTop: number, listHeight: number): { top: number; bottom: number } => {
    const winHeight =
      typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
        ? window.innerHeight
        : null
    const viewRect = viewport.current?.getBoundingClientRect()
    const viewHeight = viewRect?.height ?? 0
    let top: number
    let bottom: number
    if (viewRect && viewHeight >= listHeight + 2 * LIST_EDGE_INSET) {
      top = viewRect.top + LIST_EDGE_INSET
      bottom = (viewRect.bottom ?? viewRect.top + viewHeight) - LIST_EDGE_INSET
      if (winHeight !== null) {
        top = Math.max(top, LIST_EDGE_INSET)
        bottom = Math.min(bottom, winHeight - LIST_EDGE_INSET)
      }
    } else if (winHeight !== null) {
      top = LIST_EDGE_INSET
      bottom = winHeight - LIST_EDGE_INSET
    } else {
      top = railTop - height / 2 + LIST_EDGE_INSET
      bottom = railTop + height / 2 - LIST_EDGE_INSET
    }
    if (bottom < top + listHeight && winHeight !== null) {
      top = Math.max(LIST_EDGE_INSET, bottom - listHeight)
    }
    return { top, bottom: Math.max(top + listHeight, bottom) }
  }

  // Opens the list with the pointed row level with its dash, absorbing viewport bounds via scroll.
  const openList = (index: number, around: number): void => {
    const railEl = rail.current
    if (!railEl || rows.length === 0) return
    const railTop = railEl.getBoundingClientRect().top
    const total = 2 * LIST_PAD + rows.length * LIST_ROW
    const listHeight = Math.min(total, maxList)
    const bounds = resolveBounds(railTop, listHeight)
    const targetY = railTop + messageOffset(index, rows.length, dashes, around)
    const aligned = alignOutlineList({
      index,
      rowCount: rows.length,
      maxList,
      targetY,
      boundTop: bounds.top,
      boundBottom: bounds.bottom,
      currentTop: null,
    })
    const offset = aligned.top - railTop
    stopFollow()
    followRef.current = {
      anchorOffset: offset,
      baseTop: aligned.top,
      currentTop: aligned.top,
      targetTop: aligned.top,
      currentScroll: aligned.scroll,
      targetScroll: aligned.scroll,
      frame: null,
      lastTime: null,
    }
    setPlace({ anchor: railEl, offset, scroll: aligned.scroll })
    listOpenRef.current = true
    setListOpen(true)
    refresh()
  }

  // Keeps the pointed row level with the pointer's dash while moving along the rail.
  const followTo = (index: number, around: number): void => {
    if (!listOpenRef.current || !onRail.current || menuOpen.current || cardOpen) return
    const railEl = rail.current
    const view = list.current
    const state = followRef.current
    if (!railEl || !view || !state || rows.length === 0) return

    // Pick up any manual wheel scrolling performed while the pointer was inside the list.
    if (state.frame === null) {
      state.currentScroll = view.scrollTop
    }

    const railTop = railEl.getBoundingClientRect().top
    const baseTop = railTop + state.anchorOffset
    if (baseTop !== state.baseTop) {
      const shift = baseTop - state.baseTop
      state.baseTop = baseTop
      state.currentTop += shift
      state.targetTop += shift
    }

    const total = 2 * LIST_PAD + rows.length * LIST_ROW
    const listHeight = Math.min(total, maxList)
    const bounds = resolveBounds(railTop, listHeight)
    const targetY = railTop + messageOffset(index, rows.length, dashes, around)
    const aligned = alignOutlineList({
      index,
      rowCount: rows.length,
      maxList,
      targetY,
      boundTop: bounds.top,
      boundBottom: bounds.bottom,
      currentTop: state.targetTop,
    })

    state.targetTop = aligned.top
    state.targetScroll = aligned.scroll

    if (
      prefersReducedMotion() ||
      (Math.abs(state.targetTop - state.currentTop) < FOLLOW_EPSILON &&
        Math.abs(state.targetScroll - state.currentScroll) < FOLLOW_EPSILON)
    ) {
      stopFollow()
      state.currentTop = state.targetTop
      state.currentScroll = state.targetScroll
      applyFollow(view, state.baseTop, state.currentTop, state.currentScroll)
      return
    }

    if (state.frame !== null) return
    let done = false
    const step = (now: number): void => {
      const live = followRef.current
      const el = list.current
      if (!live || !el || !listOpenRef.current) {
        if (live) {
          live.frame = null
          live.lastTime = null
        }
        done = true
        return
      }
      let alpha: number
      if (live.lastTime === null) {
        if (now === 0) {
          alpha = 1
        } else {
          live.lastTime = now
          alpha = 1 - Math.exp(-16 / FOLLOW_TAU_MS)
        }
      } else {
        const dt = Math.min(64, Math.max(1, now - live.lastTime))
        live.lastTime = now
        alpha = 1 - Math.exp(-dt / FOLLOW_TAU_MS)
      }
      live.currentTop += (live.targetTop - live.currentTop) * alpha
      live.currentScroll += (live.targetScroll - live.currentScroll) * alpha
      const doneTop = Math.abs(live.targetTop - live.currentTop) < FOLLOW_EPSILON
      const doneScroll = Math.abs(live.targetScroll - live.currentScroll) < FOLLOW_EPSILON
      if (doneTop && doneScroll) {
        live.currentTop = live.targetTop
        live.currentScroll = live.targetScroll
        live.frame = null
        live.lastTime = null
        done = true
        applyFollow(el, live.baseTop, live.currentTop, live.currentScroll)
        return
      }
      applyFollow(el, live.baseTop, live.currentTop, live.currentScroll)
      live.frame = requestAnimationFrame(step)
    }
    const frameId = requestAnimationFrame(step)
    if (!done && followRef.current === state) state.frame = frameId
  }

  const openListRef = useRef<(index: number, around: number) => void>(() => {})
  const followToRef = useRef<(index: number, around: number) => void>(() => {})
  useEffect(() => {
    openListRef.current = openList
    followToRef.current = followTo
  })
  useEffect(() => {
    if (!listOpen || !onRail.current || pointed.current === null || anchorRef.current === null) {
      return
    }
    followToRef.current(pointed.current, anchorRef.current)
  }, [listOpen, maxList, rows.length])

  const below = (clientY: number): number =>
    clientY - (rail.current?.getBoundingClientRect().top ?? 0)
  const onPointerEnter = (event: ReactPointerEvent): void => {
    // The card holds the same list; the rail stays still under it.
    if (cardOpen) return
    onRail.current = true
    clearTimeout(foldTimer.current)
    clearTimeout(closeTimer.current)
    const around = anchorRef.current ?? restDashAt(below(event.clientY), dashes)
    anchorRef.current = around
    setAnchor(around)
    const next = messageAt(below(event.clientY), rows.length, dashes, around)
    point(next)
    if (listOpenRef.current) {
      followTo(next, around)
    } else {
      clearTimeout(listTimer.current)
      listTimer.current = setTimeout(() => {
        if (pointed.current !== null && anchorRef.current !== null) {
          openListRef.current(pointed.current, anchorRef.current)
        }
      }, LIST_AFTER_MS)
    }
  }
  const onPointerMove = (event: ReactPointerEvent): void => {
    const around = anchorRef.current
    if (around === null || cardOpen) return
    const next = messageAt(below(event.clientY), rows.length, dashes, around)
    if (next === pointed.current) return
    point(next)
    followTo(next, around)
  }
  const onPointerLeave = (): void => {
    onRail.current = false
    if (menuOpen.current) return
    if (!listOpenRef.current) return fold()
    leaveList()
  }

  return (
    <>
      {visible && (
        <div
          ref={rail}
          data-open={spread || undefined}
          data-compact={compact || undefined}
          className="ks-outline absolute top-1/2 left-0 z-10"
          onPointerEnter={onPointerEnter}
          onPointerMove={onPointerMove}
          onPointerLeave={onPointerLeave}
          onClick={() => {
            if (at !== null) choose(at)
          }}
        >
          {Array.from({ length: dashes }, (_, i) => {
            const distance = pointedDash === null ? null : Math.abs(i - pointedDash)
            const hits = dashHits?.[i] ?? null
            return (
              <span
                key={i}
                aria-hidden
                data-current={i === readingDash || undefined}
                data-pointed={distance === 0 || undefined}
                data-near={distance === 1 || undefined}
                data-hits={hits ? Math.min(hits, FOUND_LENGTHS.length) : undefined}
                data-quiet={hits === 0 || undefined}
                data-found={i === foundDash || undefined}
                className="ks-outline__row"
                style={{ transform: `translateY(${dashOffset(i, dashes, anchor)}px)` }}
              >
                <span
                  className="ks-outline__dash"
                  style={{
                    transform: `scaleX(${dashLength(spread, distance, i === readingDash, hits, compact) / LONGEST})`,
                  }}
                />
              </span>
            )
          })}
          <button
            type="button"
            aria-label={t('thread.outline.label', { count: rows.length })}
            aria-haspopup="dialog"
            aria-expanded={cardOpen}
            className="ks-outline__keys focus-ring"
            style={{
              top: dashOffset(0, dashes, null) - KEYS_INSET,
              height: restHeight + 2 * KEYS_INSET,
            }}
            onClick={(event) => {
              event.stopPropagation()
              if (cardOpen) closeCard()
              else openCard()
            }}
          />
        </div>
      )}
      {visible && (
        <HoverCard
          open={listOpen}
          onOpenChange={(next, details) => {
            if (!next && menuOpen.current) {
              details?.cancel?.()
              return
            }
            if (!next) closeList()
          }}
        >
          <HoverCardContent
            ref={list}
            anchor={place?.anchor}
            side="right"
            align="start"
            alignOffset={place?.offset ?? 0}
            sideOffset={4}
            collisionPadding={LIST_EDGE_INSET}
            collisionAvoidance={LIST_COLLISION}
            className="relative w-70 max-w-(--available-width) overflow-y-auto p-1.25"
            style={{ maxHeight: maxList }}
            onPointerEnter={() => {
              onList.current = true
              clearTimeout(closeTimer.current)
              settleFollow()
            }}
            onPointerLeave={() => {
              onList.current = false
              if (!menuOpen.current) leaveList()
            }}
          >
            <GlideHighlight />
            {rows.map((row, i) => (
              <button
                key={row.entryId}
                type="button"
                tabIndex={-1}
                data-highlighted={i === at || undefined}
                data-reading={i === listReading || undefined}
                data-hits={finds && finds.counts[i]! > 0 ? '' : undefined}
                data-quiet={finds?.counts[i] === 0 || undefined}
                className="ks-outline__item relative flex h-8 w-full cursor-default items-center gap-2.5 rounded-lg text-left outline-hidden select-none"
                onPointerEnter={() => {
                  if (!menuOpen.current) point(i)
                }}
                onClick={() => choose(i)}
                onContextMenu={(event) => openPromptMenu(event, row, i)}
              >
                <span className="min-w-0 flex-1 truncate">
                  {row.label || t('thread.outline.noText')}
                </span>
                {rowEnd(row, i)}
              </button>
            ))}
          </HoverCardContent>
        </HoverCard>
      )}
      {(cardOpen || rows.length >= 2) && (
        <OutlineCard
          open={cardOpen}
          onOpenChange={onCardOpenChange}
          anchor={cardAnchor}
          rows={rows}
          matches={matches}
          words={words}
          query={query}
          onQueryChange={setQuery}
          readingId={rows[readingIndex]?.entryId ?? null}
          maxHeight={maxList}
          rowEnd={rowEnd}
          onChoose={choose}
          onHighlight={setCardAt}
          onRowContextMenu={openPromptMenu}
          onPointerInside={(inside) => {
            onCard.current = inside
          }}
          finalFocus={() => {
            const back = returnFocus.current
            return back?.isConnected ? back : true
          }}
        />
      )}
      <DropdownMenu open={promptMenuOpen} onOpenChange={onPromptMenuOpenChange}>
        <DropdownMenuContent
          anchor={promptMenu?.anchor}
          side="right"
          align="start"
          alignOffset={4}
          sideOffset={0}
        >
          <DropdownMenuItem
            disabled={!promptMenu || promptMenu.empty}
            onClick={(event) => {
              event.stopPropagation()
              if (!promptMenu || promptMenu.empty) return
              const prefetched =
                promptMenu.text !== null
                  ? promptMenu.text
                  : menuFetch.current?.entryId === promptMenu.entryId
                    ? menuFetch.current.promise
                    : undefined
              void copyOutlinePrompt(
                sessionId,
                promptMenu.entryId,
                t('thread.outline.copiedPrompt'),
                prefetched,
              )
            }}
          >
            <MenuGlyph icon={Copy01Icon} />
            {t('thread.outline.copyPrompt')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
})
