import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ModelRequest,
  ModelRequestRaw,
  ModelRequestsOverview,
  RequestTurn,
  RequestsSource,
} from '@shared/model-requests'
import type { SessionView } from '@shared/thread'
import { useSessionView } from '@renderer/features/session/use-thread'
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
  /** Whether turns before these remain to be read. */
  more: boolean
  loadingOlder: boolean
  /** The page before these could not be read; the rows and its cursor stay, for a retry. */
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
  const [attempt, setAttempt] = useState(0)

  const readNewest = useCallback(async () => {
    try {
      const page = await host('sessions.modelRequests', { sessionId })
      if (!page) {
        setState((s) => ({ ...s, available: false, error: null }))
        return
      }
      // The first page sets where older pages start; later reads only refresh the newest.
      const initial = !started.current
      started.current = true
      if (initial) before.current = page.before
      setState((s) => ({
        ...s,
        available: true,
        source: page.source,
        turns: initial ? page.turns : mergeTurns(s.turns, page.turns),
        more: initial ? page.before !== null : s.more,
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
  const missing = state.available === true && state.overview === null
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
        before.current = page?.before ?? null
        setState((s) => ({
          ...s,
          turns: page ? mergeTurns(page.turns, s.turns) : s.turns,
          more: !!page?.before,
          loadingOlder: false,
        }))
      })
      .catch(() => setState((s) => ({ ...s, loadingOlder: false, olderFailed: true })))
      .finally(() => {
        olderInFlight.current = false
      })
  }, [sessionId])

  return { ...state, loadOlder, retry: () => setAttempt((n) => n + 1) }
}

export interface RequestRawState {
  value: ModelRequestRaw | null
  error: string | null
  fullError: string | null
  loadingFull: boolean
  full: () => Promise<ModelRequestRaw>
  showFull: () => void
}

interface RawEntryState {
  key: string | null
  value: ModelRequestRaw | null
  error: string | null
  fullError: string | null
  loadingFull: boolean
}

const EMPTY_RAW: RawEntryState = {
  key: null,
  value: null,
  error: null,
  fullError: null,
  loadingFull: false,
}

/**
 * A request's records as the agent wrote them, read when it opens; whole once asked. Initial
 * preview reads and full-text expansion keep separate error states so a failed expansion never
 * discards an already loaded preview.
 */
export function useRequestRaw(sessionId: string, raw: string | null): RequestRawState {
  const activeKey = raw === null ? null : `${sessionId}\0${raw}`
  const [state, setState] = useState<RawEntryState>(EMPTY_RAW)
  const epochRef = useRef(0)
  const fullInFlightRef = useRef(false)

  useEffect(() => {
    epochRef.current += 1
    fullInFlightRef.current = false
    if (raw === null || activeKey === null) {
      return () => {
        epochRef.current += 1
        fullInFlightRef.current = false
        setState(EMPTY_RAW)
      }
    }
    const requestEpoch = epochRef.current
    const requestKey = activeKey
    host('sessions.modelRequestRaw', { sessionId, raw })
      .then((result) => {
        if (epochRef.current !== requestEpoch) return
        setState((prev) => {
          if (prev.key === requestKey && prev.value !== null && !prev.value.folded) {
            return prev
          }
          return {
            key: requestKey,
            value: result,
            error: null,
            fullError: prev.key === requestKey ? prev.fullError : null,
            loadingFull: prev.key === requestKey ? prev.loadingFull : false,
          }
        })
      })
      .catch((e: unknown) => {
        if (epochRef.current !== requestEpoch) return
        const message = errorMessage(e)
        setState((prev) => {
          if (prev.key === requestKey && prev.value !== null) return prev
          return {
            key: requestKey,
            value: null,
            error: message,
            fullError: null,
            loadingFull: false,
          }
        })
      })
    return () => {
      epochRef.current += 1
      fullInFlightRef.current = false
      setState(EMPTY_RAW)
    }
  }, [activeKey, sessionId, raw])

  const full = useCallback(
    () => host('sessions.modelRequestRaw', { sessionId, raw: raw ?? '', full: true }),
    [sessionId, raw],
  )

  const showFull = useCallback(() => {
    if (raw === null || activeKey === null || fullInFlightRef.current) return
    const requestEpoch = epochRef.current
    const requestKey = activeKey
    fullInFlightRef.current = true
    setState((prev) => ({
      ...(prev.key === requestKey ? prev : { ...EMPTY_RAW, key: requestKey }),
      fullError: null,
      loadingFull: true,
    }))
    full()
      .then((result) => {
        if (epochRef.current !== requestEpoch) return
        setState((prev) => ({
          ...(prev.key === requestKey ? prev : { ...EMPTY_RAW, key: requestKey }),
          value: result,
          error: null,
          fullError: null,
          loadingFull: false,
        }))
      })
      .catch((e: unknown) => {
        if (epochRef.current !== requestEpoch) return
        const message = errorMessage(e)
        setState((prev) => ({
          ...(prev.key === requestKey ? prev : { ...EMPTY_RAW, key: requestKey }),
          fullError: message,
          loadingFull: false,
        }))
      })
      .finally(() => {
        if (epochRef.current === requestEpoch) fullInFlightRef.current = false
      })
  }, [activeKey, raw, full])

  const current = activeKey !== null && state.key === activeKey ? state : EMPTY_RAW
  return {
    value: current.value,
    error: current.error,
    fullError: current.fullError,
    loadingFull: current.loadingFull,
    full,
    showFull,
  }
}
