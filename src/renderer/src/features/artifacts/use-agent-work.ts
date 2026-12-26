// Shared agent-work & comment-batch state for an artifact.
// Designed for reuse across both comment workflows (pins, progress pill, review bar) and presence /
// follow features (active agent indicators, outline marks, tab badges) without coupling them to
// comment-only UI components.

import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import {
  commentStatus,
  isBatchActive,
  type CommentBatch,
  type CommentThread,
} from '@shared/artifact-comments'
import type { ArtifactPiece, ArtifactWriting } from '@shared/artifacts'
import { artifactHost, host } from '@renderer/lib/host'
import { agentName } from '@renderer/stores/agents'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useArtifactHostConnected, useArtifactRecord } from './artifact-host'
import type { Presence } from './use-artifact'

/** Structured live work state for one agent session operating on an artifact. */
export interface AgentWorkSession {
  sessionId: string
  agentId: SessionSummary['agentId']
  hostId: string | null
  name: string
  editing: boolean
  held: readonly ArtifactPiece[] | null
  writing: ArtifactWriting | null
  /** Comment thread id this agent is strictly inferred to be changing right now; null if unknown. */
  activeThreadId: string | null
  activeThread: CommentThread | null
  /** Comment batch id this agent is currently executing or queued on; null if none. */
  activeBatchId: string | null
  activeBatch: CommentBatch | null
}

/** Active (running or queued) comment batch summary for progress UI. */
export interface RunningCommentBatch {
  batch: CommentBatch
  sessionId: string
  agentId: SessionSummary['agentId'] | null
  hostId: string | null
  agentName: string | null
  /** Number of items in this batch already settled (`changed` or `asked`). */
  done: number
  total: number
  /** Strictly inferred active thread being modified now; null when not determinable (never guessed). */
  activeThread: CommentThread | null
  /** Additional batches queued behind this one on the artifact. */
  queuedCount: number
}

/** Paused comment batches still sitting in a session's paused prompt queue. */
export interface PausedCommentQueue {
  count: number
  sessionId: string
  batches: CommentBatch[]
}

/** Finished un-dismissed comment review round aggregating ALL threads awaiting user look-over. */
export interface ReviewCommentBatch {
  /** Latest finished batch used for dismissal persistence. */
  batch: CommentBatch
  /** All open threads across the artifact waiting for user look-over (`changed` or `asks`). */
  threads: CommentThread[]
  changedThreads: CommentThread[]
  asksThreads: CommentThread[]
  /** Latest artifact version produced by any finished batch, when one was written. */
  version: number | null
}

/** Agent currently modifying a specific comment thread, for rendering its name flag on the pin. */
export interface ActiveThreadAgent {
  sessionId: string
  agentId: SessionSummary['agentId']
  hostId: string | null
  name: string
}

export interface ArtifactAgentWork {
  /** All active sessions working on this artifact, with inferred active comment/batch context. */
  sessions: readonly AgentWorkSession[]
  /** Thread ids currently being modified by any active session (never guessed). */
  activeThreadIds: ReadonlySet<string>
  /** Agent metadata keyed by active comment thread id (never guessed). */
  activeThreadAgents: ReadonlyMap<string, ActiveThreadAgent>
  /** Running (or unpaused queued) comment batch for this artifact, or null when idle or paused. */
  runningBatch: RunningCommentBatch | null
  /** Queued batches waiting in a paused session queue (shown with Resume when nothing is running). */
  pausedQueue: PausedCommentQueue | null
  /** Aggregated review summary for all open `changed` or `asks` threads when idle. */
  reviewBatch: ReviewCommentBatch | null
}

const EMPTY_BATCHES: CommentBatch[] = []

/**
 * Fetches and subscribes to the artifact's comment batches. Returns an empty array on older hosts
 * that do not advertise the `'commentBatches'` record.
 */
export function useCommentBatches(id: string | null): CommentBatch[] {
  const [state, setState] = useState<{ id: string | null; list: CommentBatch[] }>({
    id: null,
    list: EMPTY_BATCHES,
  })
  const connected = useArtifactHostConnected(id)
  const supported = useArtifactRecord(id ?? '', 'commentBatches')
  const artifactHostId = id === null ? null : artifactHost(id)

  useEffect(() => {
    if (!connected || id === null || !supported) return
    let live = true
    let reading = false
    let again = false
    const read = (): void => {
      if (reading) {
        again = true
        return
      }
      reading = true
      host('artifacts.commentBatches', { id })
        .then(
          (next) => {
            if (live) setState({ id, list: next })
          },
          () => {
            // Older host or transient error: keep last known batches.
          },
        )
        .finally(() => {
          reading = false
          if (again && live) {
            again = false
            read()
          }
        })
    }
    read()
    const off = onArtifactEvent((event, hostId) => {
      if (hostId !== artifactHost(id)) return
      if (event.type === 'artifacts.commentBatch' && event.id === id) {
        setState((prev) => {
          const base = prev.id === id ? prev.list : []
          const idx = base.findIndex((b) => b.id === event.batch.id)
          if (idx >= 0) {
            const copy = [...base]
            copy[idx] = event.batch
            return { id, list: copy }
          }
          return { id, list: [event.batch, ...base] }
        })
        return
      }
      if (
        (event.type === 'artifacts.comments' || event.type === 'artifacts.version') &&
        event.id === id
      ) {
        read()
      }
    })
    return () => {
      live = false
      off()
    }
  }, [id, connected, supported, artifactHostId])

  return id !== null && supported && state.id === id ? state.list : EMPTY_BATCHES
}

/**
 * Derives unified agent-work state for an artifact: which sessions are editing/reading, which
 * specific comment thread each agent is currently changing (without guessing), the running batch
 * progress, and any finished batch waiting for one-by-one review.
 */
export function useArtifactAgentWork(
  presence: Presence | null | undefined,
  threads: readonly CommentThread[] | null,
  batches: readonly CommentBatch[],
  deleted = false,
): ArtifactAgentWork {
  const presenceSessions = useMemo(
    () => (deleted ? [] : (presence?.sessions ?? [])),
    [presence, deleted],
  )
  const sessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const s of presenceSessions) ids.add(s.sessionId)
    for (const b of batches) if (isBatchActive(b)) ids.add(b.sessionId)
    return [...ids]
  }, [presenceSessions, batches])

  const summaries = useSessionsStore(
    useShallow((store) => {
      const map: Record<string, SessionSummary> = {}
      for (const sid of sessionIds) {
        const s = store.byId[sid]
        if (s) map[sid] = s
      }
      return map
    }),
  )

  return useMemo(() => {
    const list = threads ?? []
    const threadById = new Map(list.map((t) => [t.id, t]))
    const batchById = new Map(batches.map((b) => [b.id, b]))

    const activeThreadIds = new Set<string>()
    const activeThreadAgents = new Map<string, ActiveThreadAgent>()
    const sessions: AgentWorkSession[] = []

    for (const s of presenceSessions) {
      const summary = summaries[s.sessionId]
      const activeThreadId = s.activeThreadId ?? null
      const activeBatchId = s.activeBatchId ?? null
      if (activeThreadId && threadById.has(activeThreadId)) {
        activeThreadIds.add(activeThreadId)
      }
      if (!summary) continue
      const hostId = hostOfSession(summary)
      const name = agentName(summary.agentId, hostId)
      if (activeThreadId && threadById.has(activeThreadId)) {
        activeThreadAgents.set(activeThreadId, {
          sessionId: s.sessionId,
          agentId: summary.agentId,
          hostId,
          name,
        })
      }
      sessions.push({
        sessionId: s.sessionId,
        agentId: summary.agentId,
        hostId,
        name,
        editing: s.editing,
        held: s.held ?? null,
        writing: s.writing ?? null,
        activeThreadId,
        activeThread: activeThreadId ? (threadById.get(activeThreadId) ?? null) : null,
        activeBatchId,
        activeBatch: activeBatchId ? (batchById.get(activeBatchId) ?? null) : null,
      })
    }

    const activeBatches = deleted ? [] : batches.filter(isBatchActive)
    const runningCandidate = activeBatches.find((b) => b.status === 'running') ?? null
    const unpausedQueued =
      activeBatches.find((b) => b.status === 'queued' && !b.queuePaused) ?? null
    const primaryBatch = runningCandidate ?? unpausedQueued

    let runningBatch: RunningCommentBatch | null = null
    if (primaryBatch) {
      const summary = summaries[primaryBatch.sessionId] ?? null
      const hostId = summary ? hostOfSession(summary) : null
      const matchedSession = sessions.find((s) => s.sessionId === primaryBatch.sessionId) ?? null
      const activeThread =
        matchedSession?.activeThread &&
        primaryBatch.items.some((item) => item.threadId === matchedSession.activeThread!.id)
          ? matchedSession.activeThread
          : null
      const done = primaryBatch.items.filter(
        (item) => item.outcome === 'changed' || item.outcome === 'asked',
      ).length
      runningBatch = {
        batch: primaryBatch,
        sessionId: primaryBatch.sessionId,
        agentId: summary?.agentId ?? null,
        hostId,
        agentName: summary ? agentName(summary.agentId, hostId) : null,
        done,
        total: primaryBatch.items.length,
        activeThread,
        queuedCount: Math.max(0, activeBatches.length - 1),
      }
    }

    let pausedQueue: PausedCommentQueue | null = null
    if (!deleted && !runningBatch) {
      const paused = activeBatches.filter((b) => b.status === 'queued' && b.queuePaused)
      if (paused.length > 0) {
        pausedQueue = {
          count: paused.length,
          sessionId: paused[0]!.sessionId,
          batches: paused,
        }
      }
    }

    // Aggregate ALL open threads waiting for the user (`changed` + `asks`) across all batches so
    // finishing a second batch never hides still-unreviewed items from an earlier batch.
    let reviewBatch: ReviewCommentBatch | null = null
    if (!deleted && !runningBatch && !pausedQueue) {
      const finished = batches.filter((b) => b.status === 'completed' || b.status === 'stopped')
      const latestFinished = finished[0] ?? null
      if (latestFinished && latestFinished.reviewDismissedAt === null) {
        const waiting = list.filter((t) => {
          const s = commentStatus(t)
          return s === 'changed' || s === 'asks'
        })
        if (waiting.length > 0) {
          const changedThreads = waiting.filter((t) => commentStatus(t) === 'changed')
          const asksThreads = waiting.filter((t) => commentStatus(t) === 'asks')
          const latestVersion =
            finished.reduce<number | null>(
              (max, b) =>
                b.afterVersion !== null && (max === null || b.afterVersion > max)
                  ? b.afterVersion
                  : max,
              null,
            ) ?? latestFinished.afterVersion
          reviewBatch = {
            batch: latestFinished,
            threads: waiting,
            changedThreads,
            asksThreads,
            version: latestVersion,
          }
        }
      }
    }

    return {
      sessions,
      activeThreadIds,
      activeThreadAgents,
      runningBatch,
      pausedQueue,
      reviewBatch,
    }
  }, [presenceSessions, summaries, threads, batches, deleted])
}
