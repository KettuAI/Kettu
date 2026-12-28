import { useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { ArtifactPiece, ArtifactWriting } from '@shared/artifacts'
import { shownAccess } from '@shared/sharing'
import { agentName } from '@renderer/stores/agents'
import { useHostCloudOff } from '@renderer/stores/host-scope'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { artifactHost } from '@renderer/lib/host'
import { isPageHidden, subscribePageVisibility } from '@renderer/lib/page-visibility'
import { artifactSharing } from './artifact-host'
import type { CanvasAgent } from './canvas-editor'
import type { RunningCommentBatch } from './use-agent-work'
import type { Presence } from './use-artifact'

/** One agent session currently on the artifact, with both its agent name and session title. */
export interface PresentAgent extends CanvasAgent {
  /** Agent brand name (e.g. "Claude Code", "Codex"). */
  agentName: string
  /** Session title for telling apart multiple sessions of the same agent. */
  sessionTitle: string
  /** True while this session is writing the artifact or running a comment batch on it. */
  writingNow: boolean
  /** True while its call is actively streaming or executing a comment batch. */
  liveWriting: boolean
  /** Pieces held by this session's current turn, or null when none/unknown. */
  held: readonly ArtifactPiece[] | null
  /** Live or most recent streamed write place this turn, or null. */
  writing: ArtifactWriting | null
  /** Comment thread id actively being changed by this session, or null. */
  activeThreadId: string | null
  /** Comment batch id actively being executed by this session, or null. */
  activeBatchId: string | null
  /** Ordering rank: 0 = active batch / live writing, 1 = other writing, 2 = reading. */
  rank: 0 | 1 | 2
}

/**
 * The sessions using an artifact that this window knows, merged with any active comment batch so
 * one session always produces one face, sorted writers-first (live/batch → other writers → readers).
 */
export function usePresentAgents(
  presence: Presence | null,
  deleted: boolean,
  runningBatch?: RunningCommentBatch | null,
): PresentAgent[] {
  const sessions = useMemo(() => (deleted ? [] : (presence?.sessions ?? [])), [presence, deleted])
  const batchSessionId = !deleted && runningBatch ? runningBatch.sessionId : null
  const summaries = useSessionsStore(
    useShallow((s) => {
      const known: Record<string, SessionSummary> = {}
      for (const session of sessions) {
        const summary = s.byId[session.sessionId]
        if (summary) known[session.sessionId] = summary
      }
      if (batchSessionId) {
        const summary = s.byId[batchSessionId]
        if (summary) known[batchSessionId] = summary
      }
      return known
    }),
  )
  return useMemo(() => {
    const byId = new Map<string, PresentAgent>()
    const order: string[] = []
    for (const s of sessions) {
      const summary = summaries[s.sessionId]
      if (!summary) continue
      const hostId = hostOfSession(summary)
      const brand = agentName(summary.agentId, hostId)
      const title = summary.title?.trim() ?? ''
      const isBatch = batchSessionId === s.sessionId
      const liveWriting = isBatch || s.writing?.live === true
      const writingNow =
        liveWriting ||
        s.editing ||
        s.writing != null ||
        (s.held != null && s.held.length > 0) ||
        s.activeBatchId != null
      const rank: 0 | 1 | 2 = liveWriting ? 0 : writingNow ? 1 : 2
      order.push(s.sessionId)
      byId.set(s.sessionId, {
        sessionId: s.sessionId,
        name: brand,
        agentName: brand,
        sessionTitle: title,
        agentId: summary.agentId,
        hostId,
        doing: writingNow ? (s.doing === 'read' ? 'write' : (s.doing ?? 'write')) : 'read',
        focus: s.focus ?? null,
        writingNow,
        liveWriting,
        held: s.held ?? null,
        writing: s.writing ?? null,
        activeThreadId:
          s.activeThreadId ?? (isBatch ? (runningBatch?.activeThread?.id ?? null) : null),
        activeBatchId: s.activeBatchId ?? (isBatch ? (runningBatch?.batch.id ?? null) : null),
        rank,
      })
    }
    if (batchSessionId && !byId.has(batchSessionId)) {
      const summary = summaries[batchSessionId]
      if (summary) {
        const hostId = hostOfSession(summary)
        const brand = agentName(summary.agentId, hostId)
        const title = summary.title?.trim() ?? ''
        order.unshift(batchSessionId)
        byId.set(batchSessionId, {
          sessionId: batchSessionId,
          name: brand,
          agentName: brand,
          sessionTitle: title,
          agentId: summary.agentId,
          hostId,
          doing: 'write',
          focus: null,
          writingNow: true,
          liveWriting: true,
          held: null,
          writing: null,
          activeThreadId: runningBatch?.activeThread?.id ?? null,
          activeBatchId: runningBatch?.batch.id ?? null,
          rank: 0,
        })
      }
    }
    const index = new Map(order.map((sid, i) => [sid, i]))
    return [...byId.values()].sort(
      (a, b) => a.rank - b.rank || (index.get(a.sessionId) ?? 0) - (index.get(b.sessionId) ?? 0),
    )
  }, [sessions, summaries, batchSessionId, runningBatch])
}

/** An agent whose running turn writes the artifact, and the pieces it holds while it does. */
export interface Writer {
  sessionId: string
  /** The agent's name, as the agent menu shows it. */
  name: string
  agentId: SessionSummary['agentId']
  hostId: string | null
  /** What it holds; null from a host that holds nothing, where only the whole is known. */
  pieces: readonly ArtifactPiece[] | null
  /** Where its call writes now or wrote last this turn; null from a host that does not say. */
  writing: ArtifactWriting | null
  /** Last known focus (page/file) reported by the host for this writing session. */
  focus: CanvasAgent['focus']
  /** Comment thread id this session is actively working on (inferred without guessing), or null. */
  activeThreadId: string | null
  /** Active comment batch id this session is working on, or null. */
  activeBatchId: string | null
}

/** Every agent currently writing or holding pieces of the artifact, sorted live-first. */
export function useWriters(
  presence: Presence | null,
  deleted: boolean,
  runningBatch?: RunningCommentBatch | null,
): Writer[] {
  const agents = usePresentAgents(presence, deleted, runningBatch)
  return useMemo(
    () =>
      agents
        .filter((a) => a.writingNow)
        .map((a) => ({
          sessionId: a.sessionId,
          name: a.agentName,
          agentId: a.agentId,
          hostId: a.hostId,
          pieces: a.held,
          writing: a.writing,
          focus: a.focus,
          activeThreadId: a.activeThreadId,
          activeBatchId: a.activeBatchId,
        })),
    [agents],
  )
}

/**
 * The primary agent writing the artifact now that this window knows, or null: the one whose call
 * writes now, else the first whose turn wrote it.
 */
export function useWriter(
  presence: Presence | null,
  deleted: boolean,
  runningBatch?: RunningCommentBatch | null,
): Writer | null {
  const writers = useWriters(presence, deleted, runningBatch)
  return writers[0] ?? null
}

/**
 * The name a note an agent drew shows: its session's title, whether or not the session is still
 * here; `fallback` when this window does not know the session.
 */
export function noteAuthor(
  agents: readonly (CanvasAgent | PresentAgent)[],
  session: string,
  fallback: string,
): string {
  const here = agents.find((a) => a.sessionId === session)
  if (here) {
    if ('sessionTitle' in here && here.sessionTitle) return here.sessionTitle
    return here.name
  }
  const summary = useSessionsStore.getState().byId[session]
  return summary ? sessionTitle(summary) : fallback
}

/** How often the viewer asks again how many people look at its published page. */
const VISITORS_EVERY_MS = 30_000

/**
 * How many people look at the artifact's page on Kettu now, asked while it is shown and `asking`;
 * null immediately when it is unpublished, set to private, or nobody can say.
 */
export function useVisitors(id: string, asking = true): number | null {
  // When the artifact's host turned Kettu cloud off, nothing asks Kettu's service.
  const cloudOff = useHostCloudOff(artifactHost(id))
  const published = artifactSharing(id).useSharingStore(
    (s) =>
      s.status?.published.some(
        (p) =>
          p.id === id && p.target === 'kettu' && !p.otherAccount && shownAccess(p) !== 'private',
      ) ?? false,
  )
  const onKettu = published && !cloudOff && asking
  const [counted, setCounted] = useState<{ id: string; count: number | null } | null>(null)
  useEffect(() => {
    if (!onKettu) return
    let live = true
    let timer: ReturnType<typeof setInterval> | null = null
    const ask = () =>
      void artifactSharing(id)
        .visitors(id)
        .then((count) => {
          if (live) setCounted({ id, count })
        })
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    }
    const start = () => {
      if (timer !== null || isPageHidden()) return
      ask()
      timer = setInterval(ask, VISITORS_EVERY_MS)
    }
    const unsub = subscribePageVisibility((hidden) => {
      if (hidden) stop()
      else start()
    })
    start()
    return () => {
      live = false
      unsub()
      stop()
      setCounted(null)
    }
  }, [id, onKettu])
  return onKettu && counted?.id === id ? counted.count : null
}
