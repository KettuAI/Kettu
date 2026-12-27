import { useCallback, useEffect, useRef, useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import type { TaskLogResult } from '@shared/agent-host'
import {
  EMPTY_REMOTE_LOG,
  LOG_PAGE_BYTES,
  MAX_GAP_BACKFILL_ATTEMPTS,
  joinLogChunks,
  lastLogPages,
  mergeEarlierSlice,
  mergeTailSlice,
  planEarlierMerge,
  shownLogBytes,
  utf8ByteLength,
  type LogBackfillRequest,
  type RemoteLogState,
} from '@shared/board-run-log'
import type { SessionCommandRun } from './command-runs-model'

const POLL_MS = 2_000

export interface CommandLogViewState {
  /** Contiguous displayed log text, including any loaded earlier history pages. */
  text: string
  /** What Copy and Download take: all of a finished command's output, or the loaded log text. */
  copyText: string
  /** Changes when the log was cleared or replaced, so earlier byte offsets no longer apply. */
  generation: number
  /** Starting byte offset of the displayed contiguous range (> 0 when earlier bytes exist). */
  startOffset: number
  /** Ending byte offset of the displayed contiguous range. */
  endOffset: number
  /** Byte count covered by the displayed contiguous range. */
  shownBytes: number
  /** Total byte length reported by the host log source. */
  totalBytes: number
  /** Whether earlier log pages are available to load. */
  hasEarlier: boolean
  /** Display-formatted local log file path, if available. */
  logPath: string | null
  /** Initial load state before any content has arrived. */
  loading: boolean
  /** True while loading an earlier history page. */
  loadingEarlier: boolean
  /** Latest error from initial or live tail reads. */
  error: string | null
  /** Latest error from "Load earlier lines", kept separate from tail polling. */
  earlierError: string | null
  /** Requests the next earlier page of logs. */
  loadEarlier: () => void
}

/**
 * Log reader hook for the Command Runs dialog:
 * - For background tasks with readable output: streams via `sessions.taskLog` (falling back to
 *   `sessions.taskOutput` on older hosts), preserves loaded history across live tail polls, and
 *   bridges byte gaps when tail refreshes race with earlier-page loads.
 * - For inline session shell commands: returns the end of `run.entryOutput`, and one page more of
 *   it for each `loadEarlier`, with no host requests.
 */
export function useCommandLog(
  sessionId: string,
  run: SessionCommandRun | null,
  enabled: boolean,
): CommandLogViewState {
  const canPollRemote = Boolean(
    enabled && run && run.taskId && run.outputReadable && !run.isSchedule,
  )
  const taskId = run?.taskId ?? null
  const activeKey = canPollRemote && taskId ? `${sessionId}:${taskId}` : null
  const live = run?.status === 'running'

  const [remote, setRemote] = useState<RemoteLogState>(EMPTY_REMOTE_LOG)
  const stateRef = useRef<RemoteLogState>(EMPTY_REMOTE_LOG)
  const epochRef = useRef(0)
  const [opened, setOpened] = useState({ runId: '', pages: 1 })

  const applyRemote = useCallback(
    (updater: (cur: RemoteLogState) => RemoteLogState): RemoteLogState => {
      const next = updater(stateRef.current)
      if (next !== stateRef.current) {
        stateRef.current = next
        setRemote(next)
      }
      return next
    },
    [],
  )

  useEffect(() => {
    epochRef.current += 1
    if (stateRef.current.key !== activeKey) {
      stateRef.current = EMPTY_REMOTE_LOG
    }
    return () => {
      epochRef.current += 1
      stateRef.current = EMPTY_REMOTE_LOG
      setRemote(EMPTY_REMOTE_LOG)
    }
  }, [activeKey])

  const fetchSlice = useCallback(
    async (
      targetSessionId: string,
      targetTaskId: string,
      params: { maxBytes?: number; beforeOffset?: number },
    ): Promise<TaskLogResult> => {
      try {
        return await host('sessions.taskLog', {
          sessionId: targetSessionId,
          taskId: targetTaskId,
          ...params,
        })
      } catch (err) {
        // Fall back to `sessions.taskOutput` on older remote hosts for initial/tail reads only.
        if (params.beforeOffset === undefined) {
          const msg = errorMessage(err)
          if (/unknown method|not found|unsupported/i.test(msg)) {
            const fallback = await host('sessions.taskOutput', {
              sessionId: targetSessionId,
              taskId: targetTaskId,
            })
            const bytes = utf8ByteLength(fallback.output)
            return {
              output: fallback.output,
              startOffset: 0,
              endOffset: bytes,
              totalBytes: bytes,
              hasEarlier: fallback.truncated,
              logPath: null,
            }
          }
        }
        throw err
      }
    },
    [],
  )

  useEffect(() => {
    if (!activeKey || !taskId) return
    let active = true
    let inFlight = false
    const pollEpoch = epochRef.current

    const pollTail = () => {
      if (inFlight) return
      inFlight = true
      void (async () => {
        try {
          const res = await fetchSlice(sessionId, taskId, { maxBytes: LOG_PAGE_BYTES })
          if (!active || epochRef.current !== pollEpoch) return

          let backfill: LogBackfillRequest | null = null
          applyRemote((cur) => {
            const outcome = mergeTailSlice(cur, activeKey, res)
            backfill = outcome.backfillRequest
            return outcome.state
          })

          if (backfill !== null) {
            const bridge = await fetchSlice(sessionId, taskId, backfill)
            if (!active || epochRef.current !== pollEpoch) return
            applyRemote((cur) => {
              const afterBridge = mergeTailSlice(cur, activeKey, bridge, {
                allowBackfill: false,
              }).state
              return mergeTailSlice(afterBridge, activeKey, res, { allowBackfill: false }).state
            })
          }
        } catch (err: unknown) {
          if (!active || epochRef.current !== pollEpoch) return
          const msg = errorMessage(err)
          applyRemote((cur) => ({
            ...(cur.key === activeKey ? cur : { ...EMPTY_REMOTE_LOG, key: activeKey }),
            error: msg,
          }))
        } finally {
          inFlight = false
        }
      })()
    }

    let timer: ReturnType<typeof setInterval> | undefined
    const stopPolling = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const startPolling = () => {
      if (!active || !live || timer !== undefined || isPageHidden()) return
      timer = setInterval(pollTail, POLL_MS)
    }

    if (!isPageHidden()) {
      pollTail()
      startPolling()
    }

    const unsubscribeVisibility = subscribePageVisibility((hidden) => {
      if (!active) return
      if (hidden) {
        stopPolling()
        return
      }
      // Catch up immediately once the window returns to view before resuming the live interval.
      const needsCatchUp =
        live || stateRef.current.key !== activeKey || stateRef.current.error !== null
      if (needsCatchUp) pollTail()
      startPolling()
    })

    return () => {
      active = false
      stopPolling()
      unsubscribeVisibility()
    }
  }, [activeKey, sessionId, taskId, live, fetchSlice, applyRemote])

  const loadEarlier = useCallback(() => {
    if (!activeKey || !taskId) return
    const cur = stateRef.current
    if (cur.key !== activeKey || !cur.hasEarlier || cur.loadingEarlier || cur.startOffset <= 0) {
      return
    }

    const requestEpoch = epochRef.current
    const requestGeneration = cur.generation
    // A cleared or replaced log drops the request: its page belongs to the old content.
    const isStale = () =>
      epochRef.current !== requestEpoch || stateRef.current.generation !== requestGeneration
    const initialBeforeOffset = cur.startOffset
    applyRemote((prev) =>
      prev.key === activeKey ? { ...prev, loadingEarlier: true, earlierError: null } : prev,
    )

    void (async () => {
      try {
        let pendingEarlier: TaskLogResult = await fetchSlice(sessionId, taskId, {
          maxBytes: LOG_PAGE_BYTES,
          beforeOffset: initialBeforeOffset,
        })
        if (isStale()) return

        let attempts = 0
        while (true) {
          if (isStale()) return
          const snapshot = stateRef.current
          if (snapshot.key !== activeKey) return

          const plan = planEarlierMerge(snapshot, activeKey, pendingEarlier)
          if (plan.kind === 'merge') {
            applyRemote((prev) => {
              if (prev.key !== activeKey) return prev
              const outcome = mergeEarlierSlice(prev, activeKey, pendingEarlier)
              if (outcome.kind === 'merged') return outcome.state
              return { ...prev, loadingEarlier: false }
            })
            return
          }

          attempts += 1
          if (attempts > MAX_GAP_BACKFILL_ATTEMPTS) {
            applyRemote((prev) =>
              prev.key === activeKey ? { ...prev, loadingEarlier: false } : prev,
            )
            return
          }

          if (plan.discardDisconnected) {
            // Gap exceeds single-slice backfill window: load the contiguous page directly before
            // the current displayed start instead of stitching across a hole.
            pendingEarlier = await fetchSlice(sessionId, taskId, {
              maxBytes: plan.maxBytes,
              beforeOffset: plan.beforeOffset,
            })
            continue
          }

          const bridge = await fetchSlice(sessionId, taskId, {
            maxBytes: plan.maxBytes,
            beforeOffset: plan.beforeOffset,
          })
          if (isStale()) return

          const prevStart = stateRef.current.startOffset
          let bridgeMerged = false
          applyRemote((prev) => {
            if (prev.key !== activeKey) return prev
            const outcome = mergeEarlierSlice(prev, activeKey, bridge, {
              keepLoadingEarlier: true,
            })
            if (outcome.kind === 'merged') {
              bridgeMerged = true
              return outcome.state
            }
            return prev
          })

          if (bridgeMerged && stateRef.current.startOffset >= prevStart) {
            // Host returned no earlier bytes before `plan.beforeOffset`; stop cleanly.
            applyRemote((prev) =>
              prev.key === activeKey ? { ...prev, loadingEarlier: false } : prev,
            )
            return
          }
        }
      } catch (err: unknown) {
        if (isStale()) return
        const msg = errorMessage(err)
        applyRemote((prev) =>
          prev.key === activeKey ? { ...prev, loadingEarlier: false, earlierError: msg } : prev,
        )
      }
    })()
  }, [activeKey, sessionId, taskId, fetchSlice, applyRemote])

  if (!run) {
    return {
      text: '',
      copyText: '',
      generation: 0,
      startOffset: 0,
      endOffset: 0,
      shownBytes: 0,
      totalBytes: 0,
      hasEarlier: false,
      logPath: null,
      loading: false,
      loadingEarlier: false,
      error: null,
      earlierError: null,
      loadEarlier,
    }
  }

  // A digest leaves the output out, so what is left of it is not the output.
  const entryText = run.digestedEntry ? '' : (run.entryOutput ?? '')

  if (activeKey) {
    const matched = remote.key === activeKey
    const current = matched ? remote : EMPTY_REMOTE_LOG
    const mergedRemote = joinLogChunks(current.chunks)
    // Fall back to static transcript output when remote log is not yet flushed or empty.
    const text = mergedRemote !== '' ? mergedRemote : entryText
    const fallbackBytes =
      text !== '' && current.totalBytes === 0 ? utf8ByteLength(text) : current.totalBytes
    const shownBytes =
      mergedRemote !== '' ? shownLogBytes(current) : text !== '' ? utf8ByteLength(text) : 0
    return {
      text,
      copyText: text,
      generation: current.generation,
      startOffset: current.startOffset,
      endOffset: mergedRemote !== '' ? current.endOffset : shownBytes,
      shownBytes,
      totalBytes: fallbackBytes,
      hasEarlier: current.hasEarlier,
      logPath: current.logPath,
      loading: !matched && text === '',
      loadingEarlier: current.loadingEarlier,
      error: current.error,
      earlierError: current.earlierError,
      loadEarlier,
    }
  }

  const pages = opened.runId === run.id ? opened.pages : 1
  const staticText = lastLogPages(entryText, pages)
  const shownBytes = staticText ? utf8ByteLength(staticText) : 0
  const totalBytes = staticText === entryText ? shownBytes : utf8ByteLength(entryText)
  return {
    text: staticText,
    copyText: entryText,
    generation: 0,
    startOffset: totalBytes - shownBytes,
    endOffset: totalBytes,
    shownBytes,
    totalBytes,
    hasEarlier: shownBytes < totalBytes,
    logPath: null,
    loading: false,
    loadingEarlier: false,
    error: null,
    earlierError: null,
    loadEarlier: () => setOpened({ runId: run.id, pages: pages + 1 }),
  }
}
