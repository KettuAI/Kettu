import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { ArtifactPiece, ArtifactWriting } from '@shared/artifacts'
import { agentName } from '@renderer/stores/agents'
import { useHostCloudOff } from '@renderer/stores/host-scope'
import { hostOfSession, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { artifactHost } from '@renderer/lib/host'
import { artifactSharing } from './artifact-host'
import type { CanvasAgent } from './canvas-editor'
import type { Presence } from './use-artifact'

/** The sessions using an artifact that this window knows, with their titles and agents. */
export function usePresentAgents(presence: Presence | null, deleted: boolean): CanvasAgent[] {
  const sessions = useMemo(() => (deleted ? [] : (presence?.sessions ?? [])), [presence, deleted])
  const summaries = useSessionsStore(
    useShallow((s) => {
      const known: Record<string, SessionSummary> = {}
      for (const session of sessions) {
        const summary = s.byId[session.sessionId]
        if (summary) known[session.sessionId] = summary
      }
      return known
    }),
  )
  const { t } = useTranslation('common')
  return useMemo(
    () =>
      sessions
        .filter((s) => summaries[s.sessionId])
        .map((s) => ({
          sessionId: s.sessionId,
          name: summaries[s.sessionId]!.title ?? t('untitledSession'),
          agentId: summaries[s.sessionId]!.agentId,
          hostId: hostOfSession(summaries[s.sessionId]!),
          doing: s.doing ?? (s.editing ? 'write' : 'read'),
          focus: s.focus ?? null,
        })),
    [sessions, summaries, t],
  )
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
  /** Comment thread id this session is actively working on (inferred without guessing), or null. */
  activeThreadId: string | null
  /** Active comment batch id this session is working on, or null. */
  activeBatchId: string | null
}

/**
 * The agent writing the artifact now that this window knows, or null: the one whose call writes
 * now, else the first whose turn wrote it.
 */
export function useWriter(presence: Presence | null, deleted: boolean): Writer | null {
  const sessions = deleted ? [] : (presence?.sessions ?? [])
  const editing =
    sessions.find((s) => s.writing?.live) ??
    sessions.find((s) => s.writing) ??
    sessions.find((s) => s.editing)
  const summary = useSessionsStore((s) => (editing ? (s.byId[editing.sessionId] ?? null) : null))
  return useMemo(() => {
    if (!editing || !summary) return null
    const hostId = hostOfSession(summary)
    return {
      sessionId: editing.sessionId,
      name: agentName(summary.agentId, hostId),
      agentId: summary.agentId,
      hostId,
      pieces: editing.held ?? null,
      writing: editing.writing ?? null,
      activeThreadId: editing.activeThreadId ?? null,
      activeBatchId: editing.activeBatchId ?? null,
    }
  }, [editing, summary])
}

/**
 * The name a note an agent drew shows: its session's title, whether or not the session is still
 * here; `fallback` when this window does not know the session.
 */
export function noteAuthor(
  agents: readonly CanvasAgent[],
  session: string,
  fallback: string,
): string {
  const here = agents.find((a) => a.sessionId === session)
  if (here) return here.name
  const summary = useSessionsStore.getState().byId[session]
  return summary ? sessionTitle(summary) : fallback
}

/** How often the viewer asks again how many people look at its published page. */
const VISITORS_EVERY_MS = 30_000

/**
 * How many people look at the artifact's page on Kettu now, asked while it is shown and `asking`;
 * null when it is not published there or nobody can say.
 */
export function useVisitors(id: string, asking = true): number | null {
  // When the artifact's host turned Kettu cloud off, nothing asks Kettu's service.
  const cloudOff = useHostCloudOff(artifactHost(id))
  const published = artifactSharing(id).useSharingStore(
    (s) =>
      s.status?.published.some((p) => p.id === id && p.target === 'kettu' && !p.otherAccount) ??
      false,
  )
  const onKettu = published && !cloudOff && asking
  const [counted, setCounted] = useState<{ id: string; count: number | null } | null>(null)
  useEffect(() => {
    if (!onKettu) return
    let live = true
    const ask = () =>
      void artifactSharing(id)
        .visitors(id)
        .then((count) => {
          if (live) setCounted({ id, count })
        })
    ask()
    const timer = setInterval(ask, VISITORS_EVERY_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [id, onKettu])
  return onKettu && counted?.id === id ? counted.count : null
}
