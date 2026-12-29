import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { findScrollContainer } from '@renderer/lib/collapsible-sticky'
import { useFindMatches, useFindRevealedId } from '@renderer/stores/find'
import { canWatch, NEAR_WINDOWS, staysDrawn, watchNear, watchReader } from '../entries/step-window'
import { EntryIdContext, SessionIdContext } from '../media/grants'
import { drewContents } from '../scroll-steady'

// A long reply draws only the chunks near the view. The others leave a space of their height, so
// a reply of 200 KB costs the page no more than the window it shows. The chunks seen last rest
// drawn out of view, where `content-visibility` skips them, so reading back and forth draws none
// of them again. Whatever needs the reply as a whole, such as a find, a comment on a passage or
// the printer, has it drawn whole meanwhile.

/** A reply of more chunks than this, some 200 blocks, draws only those near the view. */
export const WINDOWED_CHUNKS = 8

/** Marks the space a chunk leaves; it is a `.markdown-chunk` all the same. */
export const AWAY_ATTR = 'data-chunk-away'

// Chunks at the end that are always drawn, since a reply being written changes them.
const TAIL_CHUNKS = 2

/** How many chunks rest out of view, some 50 windows of text, in all the replies together. */
const MAX_RESTING = 16

// A chunk near the view for less than this was only flown past, and does not rest.
const SEEN_MS = 250

/** The chunks that rest, the longest unseen first, each with what takes it away. */
const resting = new Map<Element, () => void>()

function rest(chunk: Element, takeAway: () => void): void {
  resting.delete(chunk)
  resting.set(chunk, takeAway)
  if (resting.size <= MAX_RESTING) return
  const [oldest, take] = resting.entries().next().value!
  resting.delete(oldest)
  take()
}

// A guess at a chunk's height until one is drawn to measure by.
const PX_PER_CHARACTER = 0.35

// Drawn wherever they are, for what the rest of the reply takes from them: display formulas count
// the message's equations, and media shows once, under the first mention of its file.
const SHARED =
  /\$\$|(?:`{3,}|~{3,})\s*math\b|!\[|\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|mp4|m4v|mov|webm|mp3|m4a|wav|ogg|flac)\b/i

/** By index, the height of the space of each chunk that is not drawn. */
type Away = ReadonlyMap<number, number>
const NONE: Away = new Map()

/** What was drawn of the replies shown last, which come back as they were left. */
const left = new Map<string, { chunks: number; away: Away; pxPerChar: number; firstLen: number }>()
const MAX_LEFT = 50

function estimatePxPerChar(
  chunks: readonly { text: string }[],
  away: Away,
  fallback: number,
): number {
  let height = 0
  let chars = 0
  for (const [index, h] of away) {
    const len = chunks[index]?.text.length ?? 0
    if (h > 0 && len > 0) {
      height += h
      chars += len
    }
  }
  return chars > 0 ? height / chars : fallback
}

interface Drawer {
  /** Draws the chunk with the next render. */
  draw: (index: number) => void
  /** Draws the reply whole at once, until released. */
  hold: () => () => void
}
const drawers = new WeakMap<Element, Drawer>()

const chunksOf = (message: Element): Element[] => [...message.querySelectorAll('.markdown-chunk')]

/** Has a chunk that is not drawn be drawn with the next render; false when it is already. */
export function drawChunk(chunk: Element): boolean {
  const root = chunk.parentElement
  if (!root || !chunk.hasAttribute(AWAY_ATTR)) return false
  drawers.get(root)?.draw([...root.children].indexOf(chunk))
  return true
}

/** Draws what `message` holds whole, at once, until the returned function is called. */
export function holdWhole(message: Element): () => void {
  const releases = [...message.querySelectorAll('.markdown')].flatMap((root) => {
    const drawer = drawers.get(root)
    return drawer ? [drawer.hold()] : []
  })
  return () => {
    for (const release of releases) release()
  }
}

/**
 * Offsets in the text of `message` that were read with some of its chunks not drawn, as they are
 * in the whole of its text. It draws those chunks, so it is asked for only once it is needed.
 */
export function wholeOffsets(
  message: Element,
  range: Range,
  read: { start: number; end: number },
): () => { start: number; end: number } {
  const before: number[] = []
  const inside: number[] = []
  chunksOf(message).forEach((chunk, i) => {
    if (!chunk.hasAttribute(AWAY_ATTR)) return
    const at = range.comparePoint(chunk, 0)
    if (at < 0) before.push(i)
    else if (at === 0) inside.push(i)
  })
  if (before.length + inside.length === 0) return () => read
  return () => {
    const release = holdWhole(message)
    const chunks = chunksOf(message)
    const lengthOf = (indexes: number[]): number =>
      indexes.reduce((sum, i) => sum + (chunks[i]?.textContent.length ?? 0), 0)
    const start = read.start + lengthOf(before)
    const end = read.end + lengthOf(before) + lengthOf(inside)
    release()
    return { start, end }
  }
}

function guess(chunks: readonly { text: string }[], pxPerCharacter: number): Away {
  const away = new Map<number, number>()
  for (let i = 0; i < chunks.length - TAIL_CHUNKS; i++) {
    const { text } = chunks[i]!
    if (!SHARED.test(text)) away.set(i, Math.max(1, Math.round(text.length * pxPerCharacter)))
  }
  return away
}

const without = (away: Away, index: number): Away => {
  if (!away.has(index)) return away
  const next = new Map(away)
  next.delete(index)
  return next
}

/** The height of the space to leave for each chunk that is not to be drawn now. */
export function useChunkWindow(
  root: RefObject<HTMLElement | null>,
  chunks: readonly { text: string }[],
  wanted: boolean,
): Away {
  const sessionId = useContext(SessionIdContext)
  const entryId = useContext(EntryIdContext)
  const enabled = wanted && chunks.length > WINDOWED_CHUNKS && canWatch()
  const initialWas = enabled && entryId !== null ? left.get(entryId) : undefined
  const pxPerCharRef = useRef(initialWas?.pxPerChar ?? PX_PER_CHARACTER)
  // Chunks that come while the reply is shown are drawn until they are seen to be away.
  const [{ away: kept, guessed }, setState] = useState(() => {
    if (!enabled) return { away: NONE, guessed: false }
    if (initialWas) {
      if (initialWas.chunks === chunks.length) return { away: initialWas.away, guessed: false }
      // Reuse measured heights when an evicted streaming reply appended more chunks while away.
      if (
        chunks.length > initialWas.chunks &&
        initialWas.chunks > TAIL_CHUNKS &&
        (chunks[0]?.text.length ?? 0) === initialWas.firstLen
      ) {
        const next = new Map(initialWas.away)
        for (let i = initialWas.chunks - TAIL_CHUNKS; i < chunks.length - TAIL_CHUNKS; i++) {
          const { text } = chunks[i]!
          if (!SHARED.test(text)) {
            next.set(i, Math.max(1, Math.round(text.length * initialWas.pxPerChar)))
          }
        }
        return { away: next, guessed: false }
      }
    }
    return { away: guess(chunks, PX_PER_CHARACTER), guessed: true }
  })
  const [holds, setHolds] = useState(0)
  // The find bar marks its words in what is drawn, so a reply with a match is.
  const revealedId = useFindRevealedId(sessionId ?? '', enabled)
  const matches = useFindMatches(sessionId ?? '', enabled)
  const found = useMemo(
    () => matches?.some((match) => match.entryId === entryId) ?? false,
    [matches, entryId],
  )
  const whole = !enabled || holds > 0 || found || (revealedId !== null && revealedId === entryId)
  const count = chunks.length
  const away = useMemo(() => {
    if (whole || kept.size === 0) return NONE
    const shown = new Map<number, number>()
    for (const [index, height] of kept) if (index < count - TAIL_CHUNKS) shown.set(index, height)
    return shown
  }, [whole, kept, count])

  const latest = useRef({ chunks, kept })
  useLayoutEffect(() => {
    latest.current = { chunks, kept }
  }, [chunks, kept])

  // Before the first paint: heights by those of the chunks that are drawn, and what is near drawn.
  useLayoutEffect(() => {
    const element = root.current
    if (!element || !guessed) return
    let height = 0
    let characters = 0
    ;[...element.children].forEach((chunk, i) => {
      if (chunk.hasAttribute(AWAY_ATTR)) return
      height += chunk.getBoundingClientRect().height
      characters += latest.current.chunks[i]?.text.length ?? 0
    })
    const measuredPxPerChar = height > 0 && characters > 0 ? height / characters : null
    if (measuredPxPerChar !== null) pxPerCharRef.current = measuredPxPerChar
    setState(({ away }) => ({
      away:
        measuredPxPerChar !== null
          ? new Map(
              [...guess(latest.current.chunks, measuredPxPerChar)].filter(([i]) => away.has(i)),
            )
          : away,
      guessed: false,
    }))
  }, [root, guessed])

  const watching = useRef(new Map<Element, () => void>())
  // Chunks out of view that stay drawn for what the reader has in them, or for being the last.
  const staying = useRef(new Set<Element>())
  const used = useRef(new WeakSet<Element>())
  // The heights of the chunks that rest.
  const rested = useRef(new Map<number, number>())

  // Before the effect that watches, whose new watches its cleanup must not end.
  useLayoutEffect(() => {
    const watched = watching.current
    const stayed = staying.current
    const heights = rested.current
    return () => {
      for (const [chunk, stop] of watched) {
        stop()
        resting.delete(chunk)
      }
      watched.clear()
      stayed.clear()
      if (heights.size === 0) return
      // The reply closes, or its session is kept behind another: it comes back with what is near.
      const kept = new Map([...latest.current.kept, ...heights])
      heights.clear()
      latest.current = { ...latest.current, kept }
      setState((state) => ({ ...state, away: kept }))
    }
  }, [enabled])

  useLayoutEffect(() => {
    const element = root.current
    if (!element || !enabled || guessed) return
    const scroller = findScrollContainer(element)
    const shown = [...element.children]
    const live = new Set(shown)
    for (const [chunk, stop] of watching.current) {
      if (live.has(chunk)) continue
      stop()
      watching.current.delete(chunk)
      staying.current.delete(chunk)
      resting.delete(chunk)
    }
    const draw = (index: number): void =>
      setState((state) => {
        const next = without(state.away, index)
        return next === state.away ? state : { ...state, away: next }
      })
    const drawMany = (indices: readonly number[]): void =>
      setState((state) => {
        let next = state.away
        for (const index of indices) next = without(next, index)
        return next === state.away ? state : { ...state, away: next }
      })
    const watch = (chunk: Element, index: number): void => {
      const isAway = chunk.hasAttribute(AWAY_ATTR)
      let since = performance.now()
      const takeAway = (): void => {
        const height = rested.current.get(index)
        rested.current.delete(index)
        if (height === undefined) return
        if (staysDrawn(chunk)) staying.current.add(chunk)
        else setState((state) => ({ ...state, away: new Map(state.away).set(index, height) }))
      }
      const stopNear = watchNear(chunk, scroller, (near) => {
        if (near) {
          since = performance.now()
          staying.current.delete(chunk)
          resting.delete(chunk)
          rested.current.delete(index)
          draw(index)
          return
        }
        if (isAway || used.current.has(chunk)) return
        const { chunks: now } = latest.current
        if (index >= now.length - TAIL_CHUNKS || staysDrawn(chunk)) {
          staying.current.add(chunk)
          return
        }
        if (SHARED.test(now[index]?.text ?? '')) return
        const { height } = chunk.getBoundingClientRect()
        if (height <= 0) return
        rested.current.set(index, height)
        if (performance.now() - since < SEEN_MS) takeAway()
        else rest(chunk, takeAway)
      })
      const stopReader = isAway ? watchReader(chunk, () => draw(index)) : null
      watching.current.set(chunk, () => {
        stopNear()
        stopReader?.()
      })
    }
    const pendingAway: { chunk: Element; index: number }[] = []
    shown.forEach((chunk, index) => {
      if (watching.current.has(chunk)) return
      if (chunk.hasAttribute(AWAY_ATTR)) {
        pendingAway.push({ chunk, index })
      } else if (scroller) {
        drewContents(scroller, chunk)
      }
      watch(chunk, index)
    })
    // While MessageScroller still waits to apply its initial scroll-to-end (`data-pending-scroll`),
    // scrollTop is transiently 0; scanning now would falsely mount top chunks far from the bottom
    // and force a layout read before scrollToEnd runs. TAIL_CHUNKS are already mounted, and
    // watchNear's IntersectionObserver reveals any other near chunk as soon as scrolling settles.
    if (pendingAway.length > 0 && !scroller?.hasAttribute('data-pending-scroll')) {
      const view = scroller?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight }
      const margin = (view.bottom - view.top) * NEAR_WINDOWS
      const bandTop = view.top - margin
      const bandBottom = view.bottom + margin
      const rootRect = element.getBoundingClientRect()
      if (rootRect.bottom >= bandTop && rootRect.top <= bandBottom) {
        let lo = 0
        let hi = pendingAway.length
        while (lo < hi) {
          const mid = (lo + hi) >> 1
          if (pendingAway[mid]!.chunk.getBoundingClientRect().bottom >= bandTop) hi = mid
          else lo = mid + 1
        }
        const nearIndices: number[] = []
        for (let k = lo; k < pendingAway.length; k++) {
          const box = pendingAway[k]!.chunk.getBoundingClientRect()
          if (box.top > bandBottom) break
          if (box.bottom >= bandTop) nearIndices.push(pendingAway[k]!.index)
        }
        if (nearIndices.length > 0) drawMany(nearIndices)
      }
    }
    // Asks again about those that stayed, now that they may not have to.
    const recheck = (): void => {
      const chunksNow = [...element.children]
      for (const chunk of [...staying.current]) {
        staying.current.delete(chunk)
        watching.current.get(chunk)?.()
        watch(chunk, chunksNow.indexOf(chunk))
      }
    }
    if (staying.current.size > 0) recheck()
    const onSelection = (): void => {
      if (staying.current.size > 0 && document.getSelection()?.isCollapsed !== false) recheck()
    }
    document.addEventListener('selectionchange', onSelection)
    return () => document.removeEventListener('selectionchange', onSelection)
  }, [root, enabled, guessed, away, count])

  useLayoutEffect(() => {
    const element = root.current
    if (!element || !enabled) return
    const chunkOf = (target: EventTarget | null): Element | null => {
      let at = target instanceof Element ? target : null
      while (at && at.parentElement !== element) at = at.parentElement
      return at
    }
    // What the reader opened, sorted or scrolled in a chunk is its own, and would be lost.
    const onUse = (event: Event): void => {
      const { target } = event
      if (event.type === 'click' && !(target as Element).closest('button, summary, input')) return
      const chunk = chunkOf(target)
      if (chunk) used.current.add(chunk)
    }
    const hold = (): (() => void) => {
      flushSync(() => setHolds((n) => n + 1))
      let held = true
      return () => {
        if (held) setHolds((n) => n - 1)
        held = false
      }
    }
    // A copy takes what is selected now, which may not all be drawn yet.
    const onCopy = (): void => {
      const selection = document.getSelection()
      if (!selection || selection.isCollapsed) return
      const reached = [...element.children].flatMap((chunk, i) =>
        chunk.hasAttribute(AWAY_ATTR) && selection.containsNode(chunk, true) ? [i] : [],
      )
      if (reached.length === 0) return
      flushSync(() =>
        setState((state) => ({ ...state, away: reached.reduce(without, state.away) })),
      )
    }
    let printed: (() => void) | null = null
    const onPrint = (): void => {
      printed ??= hold()
    }
    const onPrinted = (): void => {
      printed?.()
      printed = null
    }
    drawers.set(element, {
      draw: (index) => setState((state) => ({ ...state, away: without(state.away, index) })),
      hold,
    })
    element.addEventListener('click', onUse, true)
    element.addEventListener('scroll', onUse, true)
    document.addEventListener('copy', onCopy, true)
    window.addEventListener('beforeprint', onPrint)
    window.addEventListener('afterprint', onPrinted)
    return () => {
      drawers.delete(element)
      element.removeEventListener('click', onUse, true)
      element.removeEventListener('scroll', onUse, true)
      document.removeEventListener('copy', onCopy, true)
      window.removeEventListener('beforeprint', onPrint)
      window.removeEventListener('afterprint', onPrinted)
    }
  }, [root, enabled])

  useEffect(() => {
    if (entryId === null || !enabled) return
    return () => {
      const { chunks: last, kept: drawnLast } = latest.current
      left.delete(entryId)
      left.set(entryId, {
        chunks: last.length,
        away: drawnLast,
        pxPerChar: estimatePxPerChar(last, drawnLast, pxPerCharRef.current),
        firstLen: last[0]?.text.length ?? 0,
      })
      if (left.size > MAX_LEFT) left.delete(left.keys().next().value!)
    }
  }, [entryId, enabled])

  return away
}
