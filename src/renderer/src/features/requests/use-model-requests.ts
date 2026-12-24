import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import type {
  ModelRequest,
  ModelRequestRaw,
  ModelRequestsOverview,
  RequestTurn,
  RequestsSource,
} from '@shared/model-requests'
import { jsonText } from '@shared/json-text'
import type { SessionView } from '@shared/thread'
import { runSliced } from '@shared/time-slices'
import { useSessionView } from '@renderer/features/session/use-thread'
import { copyText } from '@renderer/lib/copy-text'
import { errorMessage, host } from '@renderer/lib/host'

// The newest page is read again this long after the session's latest request changes, so a
// burst of tool calls costs one read.
const REFRESH_MS = 400

export interface ModelRequestsState {
  /** Null until the first page arrives; false when the agent keeps no record Kettu reads. */
  available: boolean | null
  source: RequestsSource | null
  turns: RequestTurn[]
  overview: ModelRequestsOverview | null
  /** Whether the turns are all the source holds, not the pages read of it so far. */
  whole: boolean
  /** Whether the source let go of whole turns before these. */
  latest: boolean
  /** Whether turns before these remain to be read. */
  more: boolean
  loadingOlder: boolean
  /**
   * The page before these could not be read, or held nothing new; the rows and its cursor stay,
   * for a retry.
   */
  olderFailed: boolean
  /** Why the newest page could not be read. */
  error: string | null
}

/**
 * Turns of two pages in order, `older` first: a turn both pages hold, which a page cut in its
 * middle, keeps every request of both, the newer page's copy of one it holds twice.
 */
export function mergeTurns(older: RequestTurn[], newer: RequestTurn[]): RequestTurn[] {
  const byId = new Map(newer.map((turn) => [turn.id, turn]))
  const out: RequestTurn[] = []
  for (const turn of older) {
    const fresh = byId.get(turn.id)
    if (!fresh) {
      out.push(turn)
      continue
    }
    const ids = new Set(fresh.requests.map((r) => r.id))
    const requests: ModelRequest[] = [
      ...turn.requests.filter((r) => !ids.has(r.id)),
      ...fresh.requests,
    ]
    out.push({
      ...fresh,
      index: fresh.index ?? turn.index,
      prompt: fresh.prompt || turn.prompt,
      startedAt: fresh.startedAt ?? turn.startedAt,
      requests,
    })
    byId.delete(turn.id)
  }
  for (const turn of newer) if (byId.has(turn.id)) out.push(turn)
  return out
}

/** How much some turns hold, to tell whether a page added anything. */
const held = (turns: RequestTurn[]): number =>
  turns.reduce((n, turn) => n + 1 + turn.requests.length, 0)

/** What changes with each request the session makes, to read the newest page again on. */
function requestStamp(session: SessionView | undefined): string {
  const last = session?.lastRequest
  return [session?.status, session?.usage?.cache?.lastRequestAt, last?.at, last?.output].join('|')
}

export function useModelRequests(sessionId: string): ModelRequestsState & {
  loadOlder: () => void
  retry: () => void
} {
  const session = useSessionView(sessionId)
  const [state, setState] = useState<ModelRequestsState>({
    available: null,
    source: null,
    turns: [],
    overview: null,
    whole: false,
    latest: false,
    more: false,
    loadingOlder: false,
    olderFailed: false,
    error: null,
  })
  // Where the oldest page read starts, for the page before it.
  const before = useRef<string | null>(null)
  // Whether a page has arrived: an agent may have no record yet when the pane opens.
  const started = useRef(false)
  const olderInFlight = useRef(false)
  // Whether the rows are a source's whole answer, which the next answer replaces.
  const whole = useRef(false)
  // The newest reads asked for, and the latest of them that was taken.
  const asked = useRef(0)
  const taken = useRef(0)
  const [attempt, setAttempt] = useState(0)

  const readNewest = useCallback(async () => {
    const read = ++asked.current
    try {
      const page = await host('sessions.modelRequests', { sessionId })
      if (!page) {
        setState((s) => ({ ...s, available: false, error: null }))
        return
      }
      // Answers may arrive out of order, and an earlier one must not replace a later one.
      if (page.whole && read < taken.current) return
      taken.current = Math.max(taken.current, read)
      // The first page sets where older pages start; later reads only refresh the newest, unless
      // the source answers with all it holds, or did so before this page.
      const replace = !started.current || page.whole === true || whole.current
      started.current = true
      whole.current = page.whole === true
      if (replace) before.current = page.before
      setState((s) => ({
        ...s,
        available: true,
        source: page.source,
        turns: replace ? page.turns : mergeTurns(s.turns, page.turns),
        whole: page.whole === true,
        latest: page.latest === true,
        more: replace ? page.before !== null : s.more,
        olderFailed: replace ? false : s.olderFailed,
        error: null,
      }))
    } catch (error) {
      setState((s) => ({ ...s, error: errorMessage(error) }))
    }
  }, [sessionId])

  const readOverview = useCallback(async () => {
    try {
      const overview = await host('sessions.modelRequestsOverview', { sessionId })
      setState((s) => ({ ...s, overview }))
    } catch {
      // The rows still show; the totals and the system prompt wait for the next read.
    }
  }, [sessionId])

  // The pane is the session's own, so a hook never moves to another session; Retry reads again.
  useEffect(() => {
    void readNewest()
    void readOverview()
  }, [attempt, readNewest, readOverview])

  const stamp = requestStamp(session)
  const status = session?.status

  // An overview that failed to read, as while the host restarts, is read with the next page.
  // So is one of another source, as once the agent's own record takes over from its messages.
  const missing = state.available === true && state.overview?.source !== state.source
  useEffect(() => {
    if (missing) void readOverview()
  }, [missing, stamp, readOverview])
  const first = useRef(true)
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    const timer = setTimeout(() => void readNewest(), REFRESH_MS)
    return () => clearTimeout(timer)
  }, [stamp, readNewest])

  // The request count, the cost and the tools change by the turn, not by the request.
  const wasRunning = useRef(status === 'running')
  useEffect(() => {
    const running = status === 'running'
    if (wasRunning.current && !running) void readOverview()
    wasRunning.current = running
  }, [status, readOverview])

  const loadOlder = useCallback(() => {
    const from = before.current
    if (from === null || olderInFlight.current) return
    olderInFlight.current = true
    setState((s) => ({ ...s, loadingOlder: true, olderFailed: false }))
    host('sessions.modelRequests', { sessionId, before: from })
      .then((page) => {
        // A whole answer has replaced the rows this page goes before.
        if (before.current !== from) {
          setState((s) => ({ ...s, loadingOlder: false }))
          return
        }
        before.current = page?.before ?? null
        setState((s) => {
          const turns = page ? mergeTurns(page.turns, s.turns) : s.turns
          const more = !!page?.before
          return {
            ...s,
            turns,
            more,
            loadingOlder: false,
            // Reading on by itself past a page that added nothing might never end.
            olderFailed: more && held(turns) === held(s.turns),
          }
        })
      })
      .catch(() => {
        const olderFailed = before.current === from
        setState((s) => ({ ...s, loadingOlder: false, olderFailed }))
      })
      .finally(() => {
        olderInFlight.current = false
      })
  }, [sessionId])

  return { ...state, loadOlder, retry: () => setAttempt((n) => n + 1) }
}

/**
 * Reads older pages one at a time while `sentinel`, where they go in, is in view of `scroller` or
 * just above it. An observer reports only changes, and a page may be too short to move the
 * sentinel out, so each page read gets a new observer, which reports where the sentinel is now.
 */
export function useOlderInView(
  scroller: RefObject<Element | null>,
  sentinel: RefObject<Element | null>,
  {
    more,
    loadingOlder,
    olderFailed,
    loadOlder,
  }: Pick<ModelRequestsState, 'more' | 'loadingOlder' | 'olderFailed'> & { loadOlder: () => void },
): void {
  useEffect(() => {
    const root = scroller.current
    const target = sentinel.current
    // A failed page waits for Retry instead of failing again on every scroll.
    if (!root || !target || !more || loadingOlder || olderFailed) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.at(-1)?.isIntersecting) loadOlder()
      },
      { root, rootMargin: '200px 0px 0px 0px' },
    )
    observer.observe(target)
    return () => observer.disconnect()
  }, [scroller, sentinel, more, loadingOlder, olderFailed, loadOlder])
}

/** Why a copy did not happen: its records could not be read, or the clipboard not written. */
export type RequestCopyError = { kind: 'read'; error: string } | { kind: 'write' }

export interface RequestRawState {
  value: ModelRequestRaw | null
  error: string | null
  fullError: string | null
  loadingFull: boolean
  /** Whether a copy waits for the records to be read whole. */
  copying: boolean
  /** Set for a moment once the clipboard holds the records. */
  copied: boolean
  copyError: RequestCopyError | null
  showFull: () => void
  /** Copies the records whole, reading them first when the preview is folded. */
  copy: () => void
}

type RawEntryState = Omit<RequestRawState, 'showFull' | 'copy'> & { key: string | null }

const EMPTY_RAW: RawEntryState = {
  key: null,
  value: null,
  error: null,
  fullError: null,
  loadingFull: false,
  copying: false,
  copied: false,
  copyError: null,
}

const COPIED_MS = 1500

/**
 * A request's records as the agent wrote them, read when it opens; whole once asked. Initial
 * preview reads, full-text expansion and copying keep separate error states so a failure of the
 * latter two never discards an already loaded preview. Both take the whole records from one read.
 */
export function useRequestRaw(sessionId: string, raw: string | null): RequestRawState {
  const activeKey = raw === null ? null : `${sessionId}\0${raw}`
  const [state, setState] = useState<RawEntryState>(EMPTY_RAW)
  const epochRef = useRef(0)
  // The whole records: being read, or read. A failed read is dropped, for a retry to read again.
  const wholeRef = useRef<Promise<ModelRequestRaw> | null>(null)
  const showingRef = useRef(false)
  const copyingRef = useRef(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    const reset = () => {
      epochRef.current += 1
      wholeRef.current = null
      showingRef.current = false
      copyingRef.current = false
      clearTimeout(copiedTimer.current)
    }
    reset()
    if (raw === null || activeKey === null) {
      return () => {
        reset()
        setState(EMPTY_RAW)
      }
    }
    const requestEpoch = epochRef.current
    host('sessions.modelRequestRaw', { sessionId, raw })
      .then((result) => {
        if (epochRef.current !== requestEpoch) return
        setState((prev) => {
          if (prev.key !== activeKey) return { ...EMPTY_RAW, key: activeKey, value: result }
          if (prev.value !== null && !prev.value.folded) return prev
          return { ...prev, value: result, error: null }
        })
      })
      .catch((e: unknown) => {
        if (epochRef.current !== requestEpoch) return
        const message = errorMessage(e)
        setState((prev) =>
          prev.key === activeKey && prev.value !== null
            ? prev
            : { ...EMPTY_RAW, key: activeKey, error: message },
        )
      })
    return () => {
      reset()
      setState(EMPTY_RAW)
    }
  }, [activeKey, sessionId, raw])

  /** Changes the state of the request asked about, unless another has opened since. */
  const patch = useCallback(
    (epoch: number, change: Partial<RawEntryState>) => {
      if (epochRef.current !== epoch) return
      setState((prev) => ({
        ...(prev.key === activeKey ? prev : { ...EMPTY_RAW, key: activeKey }),
        ...change,
      }))
    },
    [activeKey],
  )

  const readWhole = useCallback((): Promise<ModelRequestRaw> => {
    if (wholeRef.current) return wholeRef.current
    const read = host('sessions.modelRequestRaw', { sessionId, raw: raw ?? '', full: true })
    wholeRef.current = read
    read.catch(() => {
      if (wholeRef.current === read) wholeRef.current = null
    })
    return read
  }, [sessionId, raw])

  const showFull = useCallback(() => {
    if (raw === null || showingRef.current) return
    const epoch = epochRef.current
    showingRef.current = true
    patch(epoch, { fullError: null, loadingFull: true })
    readWhole()
      .then(
        (value) => patch(epoch, { value, error: null, fullError: null, loadingFull: false }),
        (e: unknown) => patch(epoch, { fullError: errorMessage(e), loadingFull: false }),
      )
      .finally(() => {
        if (epochRef.current === epoch) showingRef.current = false
      })
  }, [raw, patch, readWhole])

  const shown = activeKey !== null && state.key === activeKey ? state : EMPTY_RAW
  const { value } = shown
  const copy = useCallback(() => {
    if (value === null || copyingRef.current) return
    const epoch = epochRef.current
    copyingRef.current = true
    clearTimeout(copiedTimer.current)
    patch(epoch, { copying: value.folded, copied: false, copyError: null })
    const run = async () => {
      let whole = value
      if (value.folded) {
        try {
          whole = await readWhole()
        } catch (e) {
          patch(epoch, { copying: false, copyError: { kind: 'read', error: errorMessage(e) } })
          return
        }
        // The card closed or moved on while it was read, so nothing asks for the copy any more.
        if (epochRef.current !== epoch) return
      }
      const text = await new Promise<string>((resolve) => {
        runSliced(jsonText(whole.records), resolve)
      })
      if (epochRef.current !== epoch) return
      if (!(await copyText(text))) {
        patch(epoch, { copying: false, copyError: { kind: 'write' } })
        return
      }
      if (epochRef.current !== epoch) return
      patch(epoch, { copying: false, copied: true })
      copiedTimer.current = setTimeout(() => patch(epoch, { copied: false }), COPIED_MS)
    }
    void run().finally(() => {
      if (epochRef.current === epoch) copyingRef.current = false
    })
  }, [value, patch, readWhole])

  return {
    value,
    error: shown.error,
    fullError: shown.fullError,
    loadingFull: shown.loadingFull,
    copying: shown.copying,
    copied: shown.copied,
    copyError: shown.copyError,
    showFull,
    copy,
  }
}
