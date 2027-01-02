// What a session's view and its bars read of the session. Both objects stand while a running turn
// only goes on: its steps, its thoughts and what it uses are read by the parts that show them.

import { useMemo } from 'react'
import type { SessionSummary } from '@shared/agent-host'
import type { SessionView } from '@shared/thread'
import { sameSteady, steadySummary, type SteadySummary } from '@renderer/stores/session-nodes'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'

const HEAD_FIELDS = [
  'id',
  'agentId',
  'projectPath',
  'status',
  'waitingBackground',
  'heldOutside',
  'acpSessionId',
  'config',
  'provider',
  'pendingProvider',
  'subagent',
  'computer',
  'rewound',
  'turnStartedAt',
  'error',
  'pendingInterSession',
  'projectConfigSkipped',
  'restart',
  'restartHint',
] as const satisfies readonly (keyof SessionView)[]

export type SessionHead = Pick<SessionView, (typeof HEAD_FIELDS)[number]>

function headSelector(sessionId: string | null | undefined) {
  let session: SessionView | undefined
  let head: SessionHead | undefined
  return ({ replicas }: ReturnType<typeof useThreadsStore.getState>): SessionHead | undefined => {
    const next = sessionId ? replicas[sessionId]?.state?.session : undefined
    if (next === session) return head
    session = next
    const last = head
    if (!next || !last || HEAD_FIELDS.some((field) => next[field] !== last[field])) head = next
    return head
  }
}

/** The session as its replica knows it, the same object until one of `HEAD_FIELDS` changes. */
export function useSessionHead(sessionId: string | null | undefined): SessionHead | undefined {
  return useThreadsStore(useMemo(() => headSelector(sessionId), [sessionId]))
}

function steadySelector(sessionId: string | null | undefined) {
  let summary: SessionSummary | undefined
  let steady: SteadySummary | undefined
  return ({ byId }: { byId: Record<string, SessionSummary> }): SteadySummary | undefined => {
    const next = sessionId ? byId[sessionId] : undefined
    if (next === summary) return steady
    if (!next || !summary || !sameSteady(summary, next)) steady = next && steadySummary(next)
    summary = next
    return steady
  }
}

/** The session's summary, the same object while a running turn only goes on. */
export function useSteadySummary(sessionId: string | null | undefined): SteadySummary | undefined {
  return useSessionsStore(useMemo(() => steadySelector(sessionId), [sessionId]))
}
