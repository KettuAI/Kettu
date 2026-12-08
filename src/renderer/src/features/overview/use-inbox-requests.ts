// Multi-host fetcher and live store for pending requests shown in the Overview Inbox.

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { ThreadEntry } from '@shared/thread'
import type { WorkflowSuggestion } from '@shared/workflow'
import { createConcurrencyQueue } from '@renderer/lib/async-queue'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession } from '@renderer/stores/view'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  entryToInboxItem,
  hasOwnTaskNeed,
  isEntryWaiting,
  sortInboxItems,
  suggestionToInboxItem,
  type InboxRequestItem,
} from './inbox-model'
import type { OverviewRow } from './model'

interface SessionRequestsBucket {
  signature: string
  entries: ThreadEntry[]
  askedAt: Record<string, number>
  suggestions: WorkflowSuggestion[]
  loaded: boolean
  error: string | null
}

interface InboxRequestsStore {
  bySession: Record<string, SessionRequestsBucket>
  setBucket(sessionId: string, bucket: SessionRequestsBucket): void
  removeSessions(keep: ReadonlySet<string>): void
}

export const useInboxRequestsStore = create<InboxRequestsStore>()((set) => ({
  bySession: {},
  setBucket: (sessionId, bucket) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: bucket } })),
  removeSessions: (keep) =>
    set((s) => {
      let changed = false
      const next: Record<string, SessionRequestsBucket> = {}
      for (const [id, bucket] of Object.entries(s.bySession)) {
        if (keep.has(id)) next[id] = bucket
        else changed = true
      }
      return changed ? { bySession: next } : s
    }),
}))

const requestQueue = createConcurrencyQueue(6)
const inFlight = new Map<string, string>()

function fetchSessionRequests(sessionId: string, signature: string): void {
  if (inFlight.get(sessionId) === signature) return
  inFlight.set(sessionId, signature)
  void requestQueue.enqueue(
    async () => {
      try {
        const result = await host('sessions.requests', { sessionId })
        if (inFlight.get(sessionId) !== signature) return
        const suggestions = result.suggestions ?? []
        const receive = useSuggestionsStore.getState().receive
        for (const suggestion of suggestions) receive(suggestion)
        useInboxRequestsStore.getState().setBucket(sessionId, {
          signature,
          entries: result.entries,
          askedAt: result.askedAt ?? {},
          suggestions,
          loaded: true,
          error: null,
        })
      } catch (caught: unknown) {
        if (inFlight.get(sessionId) !== signature) return
        useInboxRequestsStore.getState().setBucket(sessionId, {
          signature,
          entries: [],
          askedAt: {},
          suggestions: [],
          loaded: true,
          error: errorMessage(caught),
        })
      } finally {
        if (inFlight.get(sessionId) === signature) inFlight.delete(sessionId)
      }
    },
    { hasFallback: true, fallback: undefined },
  )
}

/** Opens the session a request belongs to (routing escalated Bot work requests to the Bot chat). */
export function openRequestSession(item: InboxRequestItem): void {
  if (item.source === 'task') return
  if (item.source === 'entry' && item.entry.kind === 'bot_work_request') {
    const botId = item.summary.bot?.botId
    if (botId) {
      openBotChat(botId, item.sessionId, item.entryId)
      return
    }
  }
  openSession(item.sessionId, item.summary.projectPath)
}

/** Forces a fresh `sessions.requests` read for a session (e.g. after an answer settles). */
export function refreshSessionRequests(sessionId: string): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (!summary || summary.archivedAt !== null || summary.origin === 'bot_work') return
  if (summary.permissionCount <= 0) return
  fetchSessionRequests(sessionId, `${summary.permissionCount}:force:${Date.now()}`)
}

function hostKeyFor(
  summary: SessionSummary,
  hostsStatus: ReturnType<typeof useHostsStore.getState>['status'],
): string {
  const hostId = hostOfPath(summary.projectPath)
  if (!hostId) return 'local'
  const remote = hostsStatus?.hosts?.find((h) => h.id === hostId)
  return remote && !isAway(remote.connection) ? 'online' : 'away'
}

/**
 * Fetches and reconciles every waiting request across all connected hosts, combining RPC snapshots
 * with live thread replicas and workflow suggestion updates.
 */
export function useInboxRequests(
  rows: readonly OverviewRow[],
  language: string,
): InboxRequestItem[] {
  const byId = useSessionsStore((s) => s.byId)
  const hostsStatus = useHostsStore((s) => s.status)
  const buckets = useInboxRequestsStore((s) => s.bySession)
  const suggestionsById = useSuggestionsStore((s) => s.byId)

  const waitingSessions = useMemo(
    () =>
      Object.values(byId).filter(
        (summary) =>
          summary.archivedAt === null &&
          summary.origin !== 'bot_work' &&
          summary.permissionCount > 0,
      ),
    [byId],
  )

  // 仅订阅存在待处理请求的会话 replica，避免无关后台会话流式输出触发 Inbox 重渲染。
  const waitingReplicaStates = useThreadsStore(
    useShallow((s) => waitingSessions.map((summary) => s.replicas[summary.id]?.state)),
  )

  // Key every waiting session by its permission count and host reachability so streaming text
  // updates do not refetch `sessions.requests` continuously.
  const fetchPlan = useMemo(
    () =>
      waitingSessions.map((summary) => ({
        sessionId: summary.id,
        signature: `${summary.permissionCount}:${hostKeyFor(summary, hostsStatus)}`,
      })),
    [waitingSessions, hostsStatus],
  )

  const planKey = fetchPlan.map((p) => `${p.sessionId}=${p.signature}`).join('\n')

  useEffect(() => {
    const keep = new Set(fetchPlan.map((p) => p.sessionId))
    useInboxRequestsStore.getState().removeSessions(keep)
    const current = useInboxRequestsStore.getState().bySession
    for (const { sessionId, signature } of fetchPlan) {
      if (signature.endsWith(':away')) continue
      if (current[sessionId]?.signature === signature) continue
      fetchSessionRequests(sessionId, signature)
    }
  }, [planKey]) // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => {
    const items: InboxRequestItem[] = []
    const seenKeys = new Set<string>()

    for (let i = 0; i < waitingSessions.length; i++) {
      const summary = waitingSessions[i]!
      const bucket = buckets[summary.id]
      const replicaState = waitingReplicaStates[i]
      let addedForSession = 0

      if (bucket) {
        for (const rawEntry of bucket.entries) {
          // Prefer the live replica entry when available so external/local answers settle instantly.
          const liveEntry = replicaState?.byId[rawEntry.id] ?? rawEntry
          if (!isEntryWaiting(liveEntry)) continue
          const workSummary =
            liveEntry.kind === 'bot_work_request' ? byId[liveEntry.workSessionId] : undefined
          const item = entryToInboxItem(
            liveEntry,
            summary,
            bucket.askedAt[rawEntry.id],
            workSummary,
          )
          if (!item || seenKeys.has(item.key)) continue
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }

        for (const rawSuggestion of bucket.suggestions) {
          const liveSuggestion = suggestionsById[rawSuggestion.id] ?? rawSuggestion
          const item = suggestionToInboxItem(liveSuggestion, summary, language)
          if (!item || seenKeys.has(item.key)) continue
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }
      }

      // Also include waiting entries present in an already-open live replica if the RPC lags behind.
      if (replicaState) {
        for (const entryId of replicaState.order) {
          const key = `${summary.id}:${entryId}`
          if (seenKeys.has(key)) continue
          const entry = replicaState.byId[entryId]
          if (!entry || !isEntryWaiting(entry)) continue
          const workSummary =
            entry.kind === 'bot_work_request' ? byId[entry.workSessionId] : undefined
          const item = entryToInboxItem(entry, summary, bucket?.askedAt[entryId], workSummary)
          if (!item) continue
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }
      }

      // Keep a brief placeholder row while a waiting session's first RPC read is still in flight.
      if (addedForSession === 0 && !bucket?.loaded) {
        const hostId = hostOfPath(summary.projectPath)
        items.push({
          source: 'loading',
          key: `loading:${summary.id}`,
          sessionId: summary.id,
          summary,
          hostId,
          agentId: summary.agentId,
          agentHostId: hostId,
          projectPath: summary.projectPath,
          requestKind: 'permission',
          filterKind: 'permission',
          risk: null,
          batchEligible: false,
          batchOptions: null,
          monoTitle: false,
          title: summary.title?.trim() || summary.id,
          subtitleSession: summary.title?.trim() || summary.id,
          askedAt: summary.updatedAt,
        })
      }
    }

    // Tasks that wait directly on the user (person step, review, blocked) without a step session wait.
    for (const row of rows) {
      if (row.kind !== 'task' || row.state !== 'you') continue
      if (!hasOwnTaskNeed(row.task, byId)) continue
      const key = row.key
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      items.push({
        source: 'task',
        key,
        task: row.task,
        row,
        hostId: row.hostId,
        requestKind: 'task',
        filterKind: 'task',
        risk: null,
        batchEligible: false,
        batchOptions: null,
        monoTitle: false,
        title: row.task.title,
        subtitleSession: row.task.workflowName,
        askedAt: row.updatedAt,
      })
    }

    return sortInboxItems(items)
  }, [waitingSessions, buckets, waitingReplicaStates, suggestionsById, byId, rows, language])
}
