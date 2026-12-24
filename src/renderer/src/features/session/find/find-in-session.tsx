import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { SearchIndexing, SessionFindMatch } from '@shared/agent-host'
import { createImeCompositionGuard, resolveSearchEnterNavigationDelta } from '@shared/ime-guard'
import { longEnough, queryWords } from '@shared/search-fold'
import { onAppEvent } from '@renderer/app/events'
import { IconAction } from '@renderer/components/copy-action'
import { Spinner } from '@renderer/components/ui/spinner'
import { useToastCeiling } from '@renderer/components/ui/toast'
import { usePaneFocused } from '@renderer/features/split/pane-context'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { clearFindReveal, revealFindEntry, showFind, useFindStore } from '@renderer/stores/find'
import { useThreadsStore } from '@renderer/stores/threads'
import { useJumpToMessage } from '../outline/use-jump'
import type { ThreadJumps } from '../thread'
import { drawsDiff, watchDiffs } from './find-diffs'
import { clearMarks, entryMatchesOf, findEntryElement, setMarks } from './find-marks'
import {
  occurrenceCountOf,
  pruneDomCounts,
  resolveCursor,
  sameMatches,
  stepCursor,
  totalOccurrencesOf,
  type FindCursor,
} from './find-occurrences'
import { scheduleFind } from './find-schedule'

/** An answer later than this is slow, and the count shows a spinner. */
const SLOW_MS = 150
/** How often the marks are drawn again while the thread scrolls or changes. */
const MARK_MS = 200
/** A match this near the top or bottom of the view is moved in; the bar covers the top. */
const EDGE = 72
/** The longest line of selected text that fills the field when the bar opens. */
const PREFILL_CHARS = 100
/** Passes a scroll to a match may take, as the messages near it render at their real height. */
const REVEAL_PASSES = 4
/** How long a reveal waits for async expansion or digested tool loading to render the match text. */
const PENDING_REVEAL_MS = 2_000

/** The keys of the thread's items that hold entries of their own: runs, lookups, a folded turn. */
const HOLDS_ENTRIES = /^(?:run|group|turn_steps):/

type Status = 'idle' | 'searching' | 'done' | 'failed' | 'unsupported'

const EMPTY_WORDS: readonly string[] = []

interface Found {
  sessionId: string
  text: string
  words: string[]
  matches: SessionFindMatch[]
  capped: boolean
  indexing: SearchIndexing | null
}

/** The occurrence the thread is taken to; `nonce` lets a step back to the same one scroll again. */
interface Target {
  entryId: string
  pos: number
  occurrence: number
  preferLast: boolean
  nonce: number
}

interface PendingReveal {
  entryId: string
  occurrence: number
  preferLast: boolean
  until: number
}

/** The selected text of the thread when it is one short line. */
function selectedLine(view: HTMLElement | null): string | null {
  const selection = window.getSelection()
  if (!view || !selection || selection.isCollapsed || !view.contains(selection.anchorNode)) {
    return null
  }
  const text = selection.toString().trim()
  return text !== '' && !text.includes('\n') && text.length <= PREFILL_CHARS ? text : null
}

/**
 * Finding in the session on screen, as Mod+F does in a page: a bar over the thread's top right,
 * the host's list of the session's messages that hold the words, and the thread taken to each.
 * The words are marked in the messages near the view. Inside the message scroller.
 */
export function FindInSession({
  sessionId,
  viewport,
  content,
  jumps,
}: {
  sessionId: string
  viewport: RefObject<HTMLDivElement | null>
  content: RefObject<HTMLDivElement | null>
  jumps: ThreadJumps
}) {
  const { t } = useTranslation('session')
  const focused = usePaneFocused()
  const { jumpTo } = useJumpToMessage(sessionId, viewport, content, jumps)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Found | null>(null)
  const [status, setStatus] = useState<Status>('idle')
  const [failure, setFailure] = useState('')
  const [slow, setSlow] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [cursor, setCursor] = useState<FindCursor | null>(null)
  const [domCounts, setDomCounts] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [target, setTarget] = useState<Target | null>(null)
  const [focusTick, setFocusTick] = useState(0)
  const [ime] = useState(createImeCompositionGuard)
  const input = useRef<HTMLInputElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const leftFocus = useRef<HTMLElement | null>(null)
  const nonce = useRef(0)
  const owner = useRef({})
  const foundRef = useRef<Found | null>(null)
  const cursorRef = useRef<FindCursor | null>(null)
  const domCountsRef = useRef<ReadonlyMap<string, number>>(new Map())
  const pendingReveal = useRef<PendingReveal | null>(null)
  const observer = useRef<MutationObserver | null>(null)

  const words = useMemo(() => queryWords(query.trim()), [query])
  const ready = longEnough(words)
  const text = words.join(' ')
  // What a query too short to ask for or belonging to another session leaves behind is not shown.
  const shown = ready && found && found.sessionId === sessionId ? found : null
  const shownStatus: Status = ready ? status : 'idle'
  const matches = shown?.matches
  const activeWords = shown?.words ?? EMPTY_WORDS
  const ids = useMemo(() => new Set((matches ?? []).map((m) => m.entryId)), [matches])
  const effectiveMatches = useMemo(
    () =>
      matches
        ? matches.map((match) => {
            const occurrences = occurrenceCountOf(match, domCounts)
            return match.occurrences === occurrences ? match : { ...match, occurrences }
          })
        : undefined,
    [matches, domCounts],
  )
  const resolved = useMemo(
    () => (matches ? resolveCursor(matches, cursor, domCounts) : null),
    [matches, cursor, domCounts],
  )

  const setActiveCursor = useCallback((next: FindCursor | null) => {
    cursorRef.current = next
    setCursor(next)
  }, [])

  const setActiveDomCounts = useCallback((next: Map<string, number>) => {
    domCountsRef.current = next
    setDomCounts(next)
  }, [])

  const reconcileDomCounts = useCallback(
    (measured: ReadonlyMap<string, number>) => {
      if (measured.size === 0) return
      let changed = false
      const next = new Map(domCountsRef.current)
      for (const [entryId, count] of measured) {
        if (count > 0 && next.get(entryId) !== count) {
          next.set(entryId, count)
          changed = true
        }
      }
      if (!changed) return
      setActiveDomCounts(next)
      const cur = cursorRef.current
      if (cur) {
        const activeCount = next.get(cur.entryId)
        if (activeCount !== undefined && cur.occurrence >= activeCount) {
          setActiveCursor({ entryId: cur.entryId, occurrence: activeCount - 1 })
        }
      }
    },
    [setActiveCursor, setActiveDomCounts],
  )

  const go = useCallback(
    (match: SessionFindMatch, occurrence = 0, preferLast = false) => {
      setActiveCursor({ entryId: match.entryId, occurrence })
      setTarget({
        entryId: match.entryId,
        pos: match.pos,
        occurrence,
        preferLast,
        nonce: ++nonce.current,
      })
    },
    [setActiveCursor],
  )

  const close = useCallback(() => {
    pendingReveal.current = null
    clearFindReveal(sessionId)
    foundRef.current = null
    setOpen(false)
    setQuery('')
    setFound(null)
    setStatus('idle')
    setActiveCursor(null)
    setActiveDomCounts(new Map())
    setTarget(null)
    const back = leftFocus.current
    leftFocus.current = null
    if (back?.isConnected) back.focus()
  }, [sessionId, setActiveCursor, setActiveDomCounts])

  // Mod+F, in the pane in focus.
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.kind !== 'find-in-session' || !focused) return
        if (!open) {
          const active = document.activeElement
          leftFocus.current = active instanceof HTMLElement ? active : null
        }
        const line = selectedLine(viewport.current)
        if (line) setQuery(line)
        setOpen(true)
        setFocusTick((tick) => tick + 1)
      }),
    [focused, open, viewport],
  )
  useEffect(() => {
    if (!open) return
    input.current?.focus()
    input.current?.select()
  }, [open, focusTick])

  // Asks the host once the query rests, and again from time to time while the thread changes.
  useEffect(() => {
    if (!open || !ready) {
      foundRef.current = null
      return
    }
    const schedule = scheduleFind(async (isLive, refresh) => {
      if (!refresh) setStatus((now) => (now === 'done' ? now : 'searching'))
      const slowTimer = setTimeout(() => isLive() && setSlow(true), SLOW_MS)
      try {
        const answer = await host('sessions.find', { sessionId, query: text })
        if (!isLive()) return
        setStatus('done')
        const list = answer.matches
        const indexing = answer.indexing ?? null
        const prevFound = foundRef.current?.text === text ? foundRef.current : null
        if (
          prevFound &&
          prevFound.capped === answer.capped &&
          prevFound.indexing === indexing &&
          sameMatches(prevFound.matches, list)
        ) {
          return
        }
        const nextDomCounts = pruneDomCounts(domCountsRef.current, prevFound?.matches, list)
        setActiveDomCounts(nextDomCounts)
        const nextFound: Found = {
          sessionId,
          text,
          words: text.split(' '),
          matches: list,
          capped: answer.capped,
          indexing,
        }
        foundRef.current = nextFound
        setFound(nextFound)
        // The same query asked again keeps the occurrence the reader is at.
        const cur = cursorRef.current
        const kept = prevFound && cur ? list.find((m) => m.entryId === cur.entryId) : undefined
        if (kept && cur) {
          const maxOccurrence = occurrenceCountOf(kept, nextDomCounts) - 1
          if (cur.occurrence > maxOccurrence) {
            setActiveCursor({ entryId: cur.entryId, occurrence: maxOccurrence })
          }
          return
        }
        const newest = list.at(-1)
        if (newest) go(newest, 0)
        else {
          setActiveCursor(null)
          setTarget(null)
        }
      } catch (error) {
        if (!isLive()) return
        setStatus(errorCode(error) === 'unknown_method' ? 'unsupported' : 'failed')
        setFailure(errorMessage(error))
      } finally {
        clearTimeout(slowTimer)
        if (isLive()) setSlow(false)
      }
    })
    // Read outside of rendering, since a reply being written changes the thread many times a second.
    const versionOf = (state: ReturnType<typeof useThreadsStore.getState>): number => {
      const replica = state.replicas[sessionId]
      return replica?.seq ?? replica?.state?.order.length ?? 0
    }
    const unsubscribe = useThreadsStore.subscribe((state, before) => {
      if (versionOf(state) !== versionOf(before)) schedule.changed()
    })
    return () => {
      unsubscribe()
      schedule.stop()
      setSlow(false)
    }
  }, [open, ready, text, sessionId, attempt, go, setActiveCursor, setActiveDomCounts])

  /**
   * Marks the words in the messages near the view, placing only the single active occurrence in
   * `find-current` and all other occurrences (including siblings in the same message) in
   * `find-match`, while reconciling live rendered occurrence counts for mounted entries.
   */
  const mark = (): void => {
    const view = viewport.current
    const column = content.current
    if (
      !view ||
      !column ||
      !matches ||
      matches.length === 0 ||
      activeWords.length === 0 ||
      !ready
    ) {
      clearMarks(owner.current)
      return
    }
    const box = view.getBoundingClientRect()
    const top = box.top - box.height
    const bottom = box.bottom + box.height
    const others: Range[] = []
    const now: Range[] = []
    const measured = new Map<string, number>()
    const seenEntries = new Set<string>()
    const cur = cursorRef.current
    const currentEntry = cur?.entryId ?? null
    const currentOccurrence = cur?.occurrence ?? 0
    const pending = pendingReveal.current

    const collectEntry = (element: HTMLElement, entryId: string): void => {
      if (seenEntries.has(entryId)) return
      seenEntries.add(entryId)
      watchDiffs(element, observer.current)
      const found = entryMatchesOf(element, activeWords)
      // One whose diff is still to be drawn has more to count.
      if (found.length > 0 && !drawsDiff(element)) measured.set(entryId, found.length)
      if (entryId === currentEntry && found.length > 0) {
        const alignLast = pending?.entryId === entryId && pending.preferLast
        const activeIdx = alignLast
          ? found.length - 1
          : Math.max(0, Math.min(currentOccurrence, found.length - 1))
        for (let i = 0; i < found.length; i++) {
          if (i === activeIdx) now.push(...found[i]!)
          else others.push(...found[i]!)
        }
      } else {
        others.push(...found.flat())
      }
    }

    for (const child of column.children) {
      if (!(child instanceof HTMLElement) || child.childElementCount === 0) continue
      const id = child.dataset.messageId
      if (!id) continue
      if (ids.has(id)) {
        const isCurrent = id === currentEntry
        if (!isCurrent) {
          const rect = child.getBoundingClientRect()
          if (rect.bottom < top || rect.top > bottom) continue
        }
        collectEntry(child, id)
        continue
      }
      if (!HOLDS_ENTRIES.test(id)) continue
      const rect = child.getBoundingClientRect()
      const near = rect.bottom >= top && rect.top <= bottom
      for (const nested of child.querySelectorAll<HTMLElement>('[data-entry-id]')) {
        const entryId = nested.dataset.entryId
        if (!entryId || !ids.has(entryId)) continue
        const isCurrent = entryId === currentEntry
        if (!isCurrent && !near) continue
        collectEntry(nested, entryId)
      }
    }
    setMarks(owner.current, others, now)
    reconcileDomCounts(measured)
  }

  /**
   * Scrolls the active occurrence's text range inside `entryId` into view. Returns true once a
   * text range was located and positioned; otherwise brings the entry container into view and
   * returns false so pending async expansions or digested tool loads can refine the scroll.
   */
  const reveal = (entryId: string, occurrence: number, preferLast = false): boolean => {
    const view = viewport.current
    const column = content.current
    if (!view || !column || activeWords.length === 0) return false
    const item = findEntryElement(column, entryId)
    if (!item) return false
    watchDiffs(item, observer.current)
    const found = entryMatchesOf(item, activeWords)
    if (found.length === 0 || drawsDiff(item)) {
      const rect = item.getBoundingClientRect()
      const box = view.getBoundingClientRect()
      if (rect.height > 0 && (rect.top < box.top + EDGE || rect.bottom > box.bottom - EDGE)) {
        view.scrollTo({
          top: view.scrollTop + rect.top - box.top - box.height / 3,
          behavior: 'instant',
        })
      }
      return false
    }
    reconcileDomCounts(new Map([[entryId, found.length]]))
    const resolvedIndex = preferLast
      ? found.length - 1
      : Math.max(0, Math.min(occurrence, found.length - 1))
    if (cursorRef.current?.entryId === entryId && cursorRef.current.occurrence !== resolvedIndex) {
      setActiveCursor({ entryId, occurrence: resolvedIndex })
    }
    const range = found[resolvedIndex]![0]!
    for (let pass = 0; pass < REVEAL_PASSES; pass++) {
      const rect = range.getBoundingClientRect()
      const box = view.getBoundingClientRect()
      if (rect.height === 0) {
        item.scrollIntoView({ block: 'start', behavior: 'instant' })
        continue
      }
      if (rect.top >= box.top + EDGE && rect.bottom <= box.bottom - EDGE) return true
      view.scrollTo({
        top: view.scrollTop + rect.top - box.top - box.height / 3,
        behavior: 'instant',
      })
    }
    return true
  }

  const latest = useRef({ jumpTo, mark, reveal, matches, activeWords })
  useEffect(() => {
    latest.current = { jumpTo, mark, reveal, matches, activeWords }
  })

  // The outline marks the matches while the bar is open, and may ask for one of them.
  const currentId = cursor?.entryId ?? null
  useEffect(() => {
    showFind(
      sessionId,
      open && effectiveMatches && effectiveMatches.length > 0
        ? { matches: effectiveMatches, currentId }
        : null,
    )
  }, [sessionId, open, effectiveMatches, currentId])
  useEffect(
    () => () => {
      showFind(sessionId, null)
      clearFindReveal(sessionId)
    },
    [sessionId],
  )
  useEffect(() => {
    // An ask from before this bar was mounted is not its own.
    let seen = useFindStore.getState().asked[sessionId]?.nonce ?? 0
    return useFindStore.subscribe((state) => {
      const ask = state.asked[sessionId]
      if (!ask || ask.nonce === seen) return
      seen = ask.nonce
      const match = latest.current.matches?.find((m) => m.entryId === ask.entryId)
      if (match) go(match, 0)
    })
  }, [sessionId, go])

  // Takes the thread to the match: unfolds collapsed plan/tool cards and loads older pages when needed.
  useEffect(() => {
    if (!target) return
    let live = true
    let frame = 0
    revealFindEntry(sessionId, target.entryId, latest.current.activeWords)
    void (async () => {
      const column = content.current
      if (!column || !findEntryElement(column, target.entryId)) {
        const arrived = await latest.current.jumpTo(
          { entryId: target.entryId, pos: target.pos },
          { instant: true },
        )
        if (!live || !arrived) return
      } else {
        // Ends following a reply being written, which would take the thread back to its end.
        await jumps.reveal(target.entryId)
        if (!live) return
      }
      pendingReveal.current = {
        entryId: target.entryId,
        occurrence: target.occurrence,
        preferLast: target.preferLast,
        until: Date.now() + PENDING_REVEAL_MS,
      }
      // Wait one frame for React to commit expanded plan/tool/run subtrees before measuring ranges.
      frame = requestAnimationFrame(() => {
        if (!live) return
        if (latest.current.reveal(target.entryId, target.occurrence, target.preferLast)) {
          pendingReveal.current = null
        }
        latest.current.mark()
      })
    })()
    return () => {
      live = false
      if (frame) cancelAnimationFrame(frame)
    }
  }, [sessionId, target, content, jumps])

  // Keeps the marks drawn as the thread scrolls, renders more and grows.
  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column || !matches || matches.length === 0) {
      clearMarks(owner.current)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const flushPendingReveal = (): void => {
      const pending = pendingReveal.current
      if (!pending) return
      if (Date.now() > pending.until) {
        pendingReveal.current = null
        return
      }
      if (latest.current.reveal(pending.entryId, pending.occurrence, pending.preferLast)) {
        pendingReveal.current = null
        latest.current.mark()
      }
    }
    const schedule = (): void => {
      timer ??= setTimeout(() => {
        timer = null
        latest.current.mark()
      }, MARK_MS)
    }
    const onMutation = (): void => {
      flushPendingReveal()
      schedule()
    }
    const cancelPendingReveal = (): void => {
      pendingReveal.current = null
    }
    view.addEventListener('scroll', schedule, { passive: true })
    view.addEventListener('wheel', cancelPendingReveal, { passive: true })
    view.addEventListener('touchmove', cancelPendingReveal, { passive: true })
    view.addEventListener('pointerdown', cancelPendingReveal, { passive: true })
    const changes = new MutationObserver(onMutation)
    changes.observe(column, { childList: true, subtree: true, characterData: true })
    observer.current = changes
    const by = owner.current
    return () => {
      if (timer) clearTimeout(timer)
      view.removeEventListener('scroll', schedule)
      view.removeEventListener('wheel', cancelPendingReveal)
      view.removeEventListener('touchmove', cancelPendingReveal)
      view.removeEventListener('pointerdown', cancelPendingReveal)
      changes.disconnect()
      observer.current = null
      clearMarks(by)
    }
  }, [viewport, content, matches, activeWords])

  // Redraws highlights immediately whenever the match set or active occurrence changes.
  useEffect(() => {
    latest.current.mark()
  }, [viewport, content, matches, activeWords, cursor])

  const step = (direction: 1 | -1): void => {
    if (!matches || matches.length === 0) return
    const next = stepCursor(matches, cursorRef.current, direction, domCountsRef.current)
    if (next) go(next.match, next.occurrence, next.preferLast)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (ime.isComposingKeyDown(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.target !== input.current) return
    const delta = resolveSearchEnterNavigationDelta(event)
    if (delta === 0) return
    event.preventDefault()
    if (shownStatus === 'failed') setAttempt((count) => count + 1)
    else step(delta)
  }

  useToastCeiling('find', root, open && focused)

  if (!open) return null

  const total = matches ? totalOccurrencesOf(matches, domCounts) : 0
  const currentNumber = resolved ? resolved.globalIndex + 1 : 0
  const count =
    shownStatus === 'failed'
      ? t('find.failed')
      : shown === null
        ? ''
        : total === 0
          ? t('find.none')
          : `${currentNumber} / ${total}${shown.capped ? '+' : ''}`
  const note =
    shownStatus === 'unsupported'
      ? t('find.unsupported')
      : shown?.indexing
        ? t('find.indexing')
        : query.trim() !== '' && !ready
          ? t('find.short')
          : null

  return (
    <div ref={root} role="search" className="ks-find" onKeyDown={onKeyDown}>
      <div className="ks-find__bar">
        <HugeiconsIcon
          icon={Search01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <input
          ref={input}
          value={query}
          placeholder={t('find.placeholder')}
          aria-label={t('find.placeholder')}
          spellCheck={false}
          autoComplete="off"
          className="ks-find__input"
          onChange={(event) => setQuery(event.target.value)}
          onBlur={() => ime.reset()}
          onCompositionStart={() => ime.onCompositionStart()}
          onCompositionEnd={() => ime.onCompositionEnd()}
        />
        <span
          role="status"
          title={shownStatus === 'failed' ? failure : undefined}
          className="ks-find__count"
          data-state={
            shownStatus === 'failed' ? 'failed' : shown && total === 0 ? 'none' : undefined
          }
        >
          {slow && shownStatus === 'searching' ? (
            <Spinner aria-hidden className="size-3.5" />
          ) : (
            count
          )}
        </span>
        <IconAction label={t('find.previous')} disabled={total === 0} onClick={() => step(-1)}>
          <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('find.next')} disabled={total === 0} onClick={() => step(1)}>
          <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
        <IconAction label={t('find.close')} onClick={close}>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.9} aria-hidden />
        </IconAction>
      </div>
      {note && <p className="ks-find__note">{note}</p>}
    </div>
  )
}
