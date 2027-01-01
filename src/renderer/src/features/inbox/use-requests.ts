// Multi-host fetcher and live store for pending blocking requests shown in the Request Bar.

import { useEffect, useMemo, useState } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import { userWaitingCount } from '@shared/session-groups'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import type { WorkflowSuggestion } from '@shared/workflow'
import { createConcurrencyQueue } from '@renderer/lib/async-queue'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { errorMessage, host, resolveRecordTargetHost, sessionKeyForHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, useHostsStore } from '@renderer/stores/hosts'
import { revealMessage } from '@renderer/stores/reveal'
import { inOwnWindow, showOwnWindow } from '@renderer/stores/session-windows'
import { useSessionsStore, waitingSessionSummaries } from '@renderer/stores/sessions'
import { openTaskOn } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'
import { openSession, useViewStore } from '@renderer/stores/view'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import {
  entryToInboxItem,
  hasOwnTaskNeed,
  isEntryWaiting,
  sortInboxItems,
  suggestionToInboxItem,
  type InboxRequestItem,
} from './requests-model'

interface SessionRequestsBucket {
  signature: string
  entries: ThreadEntry[]
  askedAt: Record<string, number>
  suggestions: WorkflowSuggestion[]
  loaded: boolean
  error: string | null
}

export interface OptimisticAnsweredRequest {
  sessionId: string
  requestKey: string
  entryId: string | null
}

interface InboxRequestsStore {
  bySession: Record<string, SessionRequestsBucket>
  versions: Record<string, number>
  /** Blocking requests answered locally while awaiting host `session.summary` catch-up. */
  answeredOptimistic: Record<string, OptimisticAnsweredRequest>
  setBucket(sessionId: string, bucket: SessionRequestsBucket): void
  removeSessions(keep: ReadonlySet<string>): void
  invalidateSession(
    sessionId: string,
    options?: { clearBucket?: boolean; bumpVersion?: boolean },
  ): void
  invalidateSessions(sessionIds: readonly string[], options?: { clearBucket?: boolean }): void
  receiveSuggestion(suggestion: WorkflowSuggestion): void
  forgetSession(sessionId: string): void
}

let requestQueue = createConcurrencyQueue(6)
const inFlight = new Map<string, string>()
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
const retryAttempts = new Map<string, number>()
const optimisticTimers = new Map<string, ReturnType<typeof setTimeout>>()
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000] as const
const OPTIMISTIC_TTL_MS = 20_000

function clearSessionRetry(sessionId: string): void {
  const timer = retryTimers.get(sessionId)
  if (timer !== undefined) {
    clearTimeout(timer)
    retryTimers.delete(sessionId)
  }
  retryAttempts.delete(sessionId)
}
const lastObserved = new Map<
  string,
  { permissionCount: number; turnStartedAt: number | null; archived: boolean }
>()
let mountSeq = 0

export const useInboxRequestsStore = create<InboxRequestsStore>()((set) => ({
  bySession: {},
  versions: {},
  answeredOptimistic: {},
  setBucket: (sessionId, bucket) =>
    set((s) => {
      const nextBySession = { ...s.bySession, [sessionId]: bucket }
      // When the host returns an authoritative snapshot for this session, prune ONLY the
      // optimistic entries that the host has confirmed are no longer waiting; keep any other
      // in-flight optimistic entries for this same session hidden so sequential answers never flash.
      if (!bucket.loaded || bucket.error !== null) {
        return { bySession: nextBySession }
      }
      const liveKeys = new Set<string>()
      for (const entry of bucket.entries) {
        if (isEntryWaiting(entry)) liveKeys.add(`${sessionId}:${entry.id}`)
      }
      for (const suggestion of bucket.suggestions) {
        if (suggestion.purpose === 'start' && suggestion.answer.kind === 'waiting') {
          liveKeys.add(`suggestion:${suggestion.id}`)
        }
      }
      let nextOptimistic: Record<string, OptimisticAnsweredRequest> | null = null
      for (const [key, rec] of Object.entries(s.answeredOptimistic)) {
        if (rec.sessionId !== sessionId) continue
        if (liveKeys.has(key)) continue
        const timer = optimisticTimers.get(key)
        if (timer !== undefined) {
          clearTimeout(timer)
          optimisticTimers.delete(key)
        }
        nextOptimistic ??= { ...s.answeredOptimistic }
        delete nextOptimistic[key]
      }
      return nextOptimistic
        ? { bySession: nextBySession, answeredOptimistic: nextOptimistic }
        : { bySession: nextBySession }
    }),
  removeSessions: (keep) =>
    set((s) => {
      let changed = false
      const next: Record<string, SessionRequestsBucket> = {}
      for (const [id, bucket] of Object.entries(s.bySession)) {
        if (keep.has(id)) next[id] = bucket
        else {
          inFlight.delete(id)
          clearSessionRetry(id)
          changed = true
        }
      }
      return changed ? { bySession: next } : s
    }),
  invalidateSession: (sessionId, options) => {
    inFlight.delete(sessionId)
    clearSessionRetry(sessionId)
    const bumpVersion = options?.bumpVersion ?? true
    set((s) => {
      const clearBucket = options?.clearBucket === true && sessionId in s.bySession
      if (!bumpVersion && !clearBucket) return s
      const nextVersions = bumpVersion
        ? { ...s.versions, [sessionId]: (s.versions[sessionId] ?? 0) + 1 }
        : s.versions
      if (clearBucket) {
        const nextBySession = { ...s.bySession }
        delete nextBySession[sessionId]
        return { bySession: nextBySession, versions: nextVersions }
      }
      return { versions: nextVersions }
    })
  },
  invalidateSessions: (sessionIds, options) => {
    if (sessionIds.length === 0) return
    for (const id of sessionIds) {
      inFlight.delete(id)
      clearSessionRetry(id)
    }
    set((s) => {
      const nextVersions = { ...s.versions }
      let nextBySession: Record<string, SessionRequestsBucket> | null = null
      for (const id of sessionIds) {
        nextVersions[id] = (nextVersions[id] ?? 0) + 1
        if (options?.clearBucket && id in s.bySession) {
          nextBySession ??= { ...s.bySession }
          delete nextBySession[id]
        }
      }
      return nextBySession
        ? { bySession: nextBySession, versions: nextVersions }
        : { versions: nextVersions }
    })
  },
  receiveSuggestion: (suggestion) => {
    if (suggestion.purpose !== 'start') return
    const { sessionId } = suggestion
    set((s) => {
      const bucket = s.bySession[sessionId]
      const waiting = suggestion.answer.kind === 'waiting'
      if (waiting) {
        const idx = bucket?.suggestions.findIndex((item) => item.id === suggestion.id) ?? -1
        if (bucket && idx >= 0 && bucket.suggestions[idx]!.answer.kind === 'waiting') {
          const suggestions = [...bucket.suggestions]
          suggestions[idx] = suggestion
          return {
            bySession: { ...s.bySession, [sessionId]: { ...bucket, suggestions } },
          }
        }
        inFlight.delete(sessionId)
        const nextVersions = { ...s.versions, [sessionId]: (s.versions[sessionId] ?? 0) + 1 }
        if (!bucket) return { versions: nextVersions }
        const suggestions =
          idx >= 0
            ? bucket.suggestions.map((item, i) => (i === idx ? suggestion : item))
            : [...bucket.suggestions, suggestion]
        return {
          bySession: { ...s.bySession, [sessionId]: { ...bucket, suggestions } },
          versions: nextVersions,
        }
      }
      inFlight.delete(sessionId)
      if (!bucket || !bucket.suggestions.some((item) => item.id === suggestion.id)) {
        return s
      }
      return {
        bySession: {
          ...s.bySession,
          [sessionId]: {
            ...bucket,
            suggestions: bucket.suggestions.filter((item) => item.id !== suggestion.id),
          },
        },
      }
    })
  },
  forgetSession: (sessionId) => {
    inFlight.delete(sessionId)
    clearSessionRetry(sessionId)
    set((s) => {
      if (!(sessionId in s.bySession) && !(sessionId in s.versions)) return s
      const nextBySession = { ...s.bySession }
      const nextVersions = { ...s.versions }
      delete nextBySession[sessionId]
      delete nextVersions[sessionId]
      return { bySession: nextBySession, versions: nextVersions }
    })
  },
}))

function fetchSessionRequests(sessionId: string, signature: string): void {
  if (inFlight.get(sessionId) === signature) return
  inFlight.set(sessionId, signature)
  void requestQueue.enqueue(
    async () => {
      try {
        const result = await host('sessions.requests', { sessionId })
        if (inFlight.get(sessionId) !== signature) return
        clearSessionRetry(sessionId)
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
          loaded: false,
          error: errorMessage(caught),
        })
        const attempt = retryAttempts.get(sessionId) ?? 0
        if (attempt < RETRY_DELAYS_MS.length && !retryTimers.has(sessionId)) {
          retryAttempts.set(sessionId, attempt + 1)
          const delay = RETRY_DELAYS_MS[attempt]!
          const timer = setTimeout(() => {
            retryTimers.delete(sessionId)
            const summary = useSessionsStore.getState().byId[sessionId]
            if (!summary || summary.archivedAt !== null || userWaitingCount(summary) <= 0) {
              retryAttempts.delete(sessionId)
              return
            }
            inFlight.delete(sessionId)
            useInboxRequestsStore.setState((s) => ({
              versions: { ...s.versions, [sessionId]: (s.versions[sessionId] ?? 0) + 1 },
            }))
          }, delay)
          retryTimers.set(sessionId, timer)
        }
      } finally {
        if (inFlight.get(sessionId) === signature) inFlight.delete(sessionId)
      }
    },
    { hasFallback: true, fallback: undefined },
  )
}

/** Observes every `session.summary` event before frame batching so 1->0->1 transitions never hit stale cache. */
export function observeInboxSessionSummary(summary: SessionSummary): void {
  const archived = summary.archivedAt !== null
  const turnStartedAt = summary.turnStartedAt ?? null
  const permissionCount = userWaitingCount(summary)
  const prev = lastObserved.get(summary.id)
  lastObserved.set(summary.id, { permissionCount, turnStartedAt, archived })

  const store = useInboxRequestsStore.getState()
  if (archived || permissionCount <= 0) {
    clearOptimisticRequestsForSession(summary.id)
    if (summary.id in store.bySession || inFlight.has(summary.id)) {
      store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: false })
    }
    return
  }

  if (!prev) return
  const newTurn = turnStartedAt !== null && prev.turnStartedAt !== turnStartedAt
  const becameWaiting = prev.permissionCount <= 0 || prev.archived
  // Only clear all optimistic entries on a new turn (or when permissionCount drops to 0 above).
  // When permissionCount changes while still > 0 (e.g. answering two requests back-to-back in
  // one session), keep still-in-flight entries intact and let `setBucket` prune only the ones
  // confirmed gone by the host's fresh `sessions.requests` snapshot.
  if (newTurn) {
    clearOptimisticRequestsForSession(summary.id)
  }
  if (newTurn) {
    store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: true })
  } else if (becameWaiting) {
    store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: false })
  } else if (prev.permissionCount !== permissionCount) {
    inFlight.delete(summary.id)
  }
}

/**
 * Optimistically marks a blocking request as answered right on click so slow hosts never leave
 * an orange dot or stale count on the row, badge, tab pill, or pager while RPC settles.
 */
export function markRequestAnsweredOptimistic(
  sessionId: string,
  requestKey: string,
  entryId: string | null,
): void {
  const prevTimer = optimisticTimers.get(requestKey)
  if (prevTimer !== undefined) clearTimeout(prevTimer)
  const timer = setTimeout(() => {
    optimisticTimers.delete(requestKey)
    clearOptimisticRequest(requestKey)
  }, OPTIMISTIC_TTL_MS)
  optimisticTimers.set(requestKey, timer)
  useInboxRequestsStore.setState((s) => ({
    answeredOptimistic: {
      ...s.answeredOptimistic,
      [requestKey]: { sessionId, requestKey, entryId },
    },
  }))
}

export function clearOptimisticRequest(requestKey: string): void {
  const prevTimer = optimisticTimers.get(requestKey)
  if (prevTimer !== undefined) {
    clearTimeout(prevTimer)
    optimisticTimers.delete(requestKey)
  }
  useInboxRequestsStore.setState((s) => {
    if (!(requestKey in s.answeredOptimistic)) return s
    const next = { ...s.answeredOptimistic }
    delete next[requestKey]
    return { answeredOptimistic: next }
  })
}

export function clearOptimisticRequestsForSession(sessionId: string): void {
  const current = useInboxRequestsStore.getState().answeredOptimistic
  const matching = Object.values(current).filter((rec) => rec.sessionId === sessionId)
  if (matching.length === 0) return
  for (const rec of matching) {
    const timer = optimisticTimers.get(rec.requestKey)
    if (timer !== undefined) {
      clearTimeout(timer)
      optimisticTimers.delete(rec.requestKey)
    }
  }
  useInboxRequestsStore.setState((s) => {
    const next = { ...s.answeredOptimistic }
    let changed = false
    for (const rec of matching) {
      if (rec.requestKey in next) {
        delete next[rec.requestKey]
        changed = true
      }
    }
    return changed ? { answeredOptimistic: next } : s
  })
}

/**
 * Computes sessions whose blocking requests have all been optimistically answered locally
 * so Overview/Inbox badges, lists, and pagers decrement immediately before host catch-up.
 */
export function optimisticallyClearedSessions(
  answeredOptimistic: Readonly<Record<string, OptimisticAnsweredRequest>>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  buckets: Readonly<Record<string, SessionRequestsBucket>>,
): ReadonlySet<string> {
  const countBySession = new Map<string, number>()
  for (const rec of Object.values(answeredOptimistic)) {
    countBySession.set(rec.sessionId, (countBySession.get(rec.sessionId) ?? 0) + 1)
  }
  if (countBySession.size === 0) return new Set()
  const cleared = new Set<string>()
  for (const [sessionId, answeredCount] of countBySession) {
    const summary = sessionsById[sessionId]
    const bucket = buckets[sessionId]
    const bucketWaiting = bucket
      ? bucket.entries.filter(isEntryWaiting).length +
        bucket.suggestions.filter((s) => s.purpose === 'start' && s.answer.kind === 'waiting')
          .length
      : 0
    const expected = Math.max(summary ? userWaitingCount(summary) : 0, bucketWaiting, 1)
    if (answeredCount >= expected) {
      cleared.add(sessionId)
    }
  }
  return cleared
}

export function receiveInboxSuggestion(suggestion: WorkflowSuggestion): void {
  useInboxRequestsStore.getState().receiveSuggestion(suggestion)
}

export function forgetInboxSession(sessionId: string): void {
  lastObserved.delete(sessionId)
  clearOptimisticRequestsForSession(sessionId)
  useInboxRequestsStore.getState().forgetSession(sessionId)
}

export function inboxHostOpened(hostId: string | null): void {
  const sessions = useSessionsStore.getState().byId
  const cachedIds = Object.keys(useInboxRequestsStore.getState().bySession)
  const affected = new Set<string>()
  for (const summary of waitingSessionSummaries(sessions)) {
    if (hostOfPath(summary.projectPath) === hostId) affected.add(summary.id)
  }
  for (const id of cachedIds) {
    const summary = sessions[id]
    if (!summary || hostOfPath(summary.projectPath) === hostId) affected.add(id)
  }
  if (affected.size > 0) {
    useInboxRequestsStore.getState().invalidateSessions([...affected], { clearBucket: false })
  }
}

export function resetInboxRequestsStore(): void {
  requestQueue = createConcurrencyQueue(6)
  inFlight.clear()
  for (const timer of retryTimers.values()) clearTimeout(timer)
  retryTimers.clear()
  retryAttempts.clear()
  for (const timer of optimisticTimers.values()) clearTimeout(timer)
  optimisticTimers.clear()
  lastObserved.clear()
  mountSeq = 0
  useInboxRequestsStore.setState({ bySession: {}, versions: {}, answeredOptimistic: {} })
}

/** Folder questions show up in Waiting without counting as blocking requests. */
export function openInboxSession(sessionId: string, projectPath: string): void {
  const waiting = () => useSessionsStore.getState().byId[sessionId]?.folderAsk === 'here'
  if (!waiting()) return openSession(sessionId, projectPath)

  // An own window comes forward on reveal. Show it only once, and only if the user stayed.
  const detached = inOwnWindow(sessionId)
  if (!detached) openSession(sessionId, projectPath)
  const { main } = useViewStore.getState()
  if (!detached && (main.kind !== 'session' || main.sessionId !== sessionId)) return
  const controller = new AbortController()
  if (detached) {
    for (const event of ['blur', 'pointerdown', 'keydown']) {
      window.addEventListener(event, () => controller.abort(), { signal: controller.signal })
    }
  }

  // The card can be outside the loaded pages. Ask the host which one still waits.
  void host('sessions.requests', { sessionId })
    .catch(() => null)
    .then((result) => {
      if (controller.signal.aborted || useViewStore.getState().main !== main) return
      if (inOwnWindow(sessionId) !== detached) return
      const card = result?.entries.find(
        (entry) => entry.kind === 'project_mcp' && isEntryWaiting(entry),
      )
      const live = card && useThreadsStore.getState().replicas[sessionId]?.state?.byId[card.id]
      if (card && waiting() && (!live || isEntryWaiting(live))) {
        revealMessage({ sessionId, entryId: card.id, pos: null, pendingFolder: true })
      } else if (detached) {
        showOwnWindow(sessionId)
      }
    })
    .finally(() => controller.abort())
}

/** Opens the session or task behind a blocking request and scrolls to its entry. */
export function openRequestSession(item: InboxRequestItem): void {
  if (item.source === 'task') {
    openTaskOn(item.task.id, item.hostId)
    return
  }
  const entryId = item.source === 'entry' ? item.entryId : null
  if (item.summary.origin === 'bot_main' && !item.summary.archivedAt && item.summary.bot?.botId) {
    openBotChat(item.summary.bot.botId, item.sessionId, entryId)
    return
  }
  if (item.source === 'entry' && item.entry.kind === 'bot_work_request') {
    const botId = item.summary.bot?.botId
    if (botId) {
      openBotChat(botId, item.sessionId, item.entryId)
      return
    }
  }
  openSession(item.sessionId, item.summary.projectPath)
  if (entryId) {
    revealMessage({ sessionId: item.sessionId, entryId, pos: null })
  }
}

export function refreshSessionRequests(sessionId: string): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (!summary || summary.archivedAt !== null) return
  if (userWaitingCount(summary) <= 0) return
  useInboxRequestsStore.getState().invalidateSession(sessionId, { clearBucket: false })
}

/**
 * Dismisses a stale request entry immediately when the host reports `not_found`, clearing it from
 * the local inbox cache right away and refreshing the session bucket if it is still open and waiting.
 */
export function dismissStaleRequest(sessionId: string, entryId?: string): void {
  const store = useInboxRequestsStore.getState()
  const summary = useSessionsStore.getState().byId[sessionId]
  const bucket = store.bySession[sessionId]
  if (!summary || summary.archivedAt !== null || userWaitingCount(summary) <= 0 || !entryId) {
    store.invalidateSession(sessionId, { clearBucket: true, bumpVersion: true })
    return
  }
  if (bucket) {
    const remaining = bucket.entries.filter((entry) => entry.id !== entryId)
    if (remaining.length !== bucket.entries.length) {
      store.setBucket(sessionId, { ...bucket, entries: remaining })
    }
  }
  store.invalidateSession(sessionId, { clearBucket: false, bumpVersion: true })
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

const waitingEntriesCache = new WeakMap<ThreadState, readonly ThreadEntry[]>()

function waitingEntriesOfReplica(state: ThreadState): readonly ThreadEntry[] {
  const cached = waitingEntriesCache.get(state)
  if (cached) return cached
  const out: ThreadEntry[] = []
  for (const entryId of state.order) {
    const entry = state.byId[entryId]
    if (entry && isEntryWaiting(entry)) out.push(entry)
  }
  waitingEntriesCache.set(state, out)
  return out
}

/**
 * Fetches and reconciles every waiting request across all connected hosts, combining RPC snapshots
 * with live thread replicas, workflow suggestion updates, and tasks waiting directly on the user.
 */
export function useInboxRequests(language: string): InboxRequestItem[] {
  const [mountId] = useState(() => ++mountSeq)

  const waitingSessions = useSessionsStore(useShallow((s) => waitingSessionSummaries(s.byId)))
  const tasks = useTasksStore((s) => s.summaries)
  const hostsStatus = useHostsStore((s) => s.status)
  const buckets = useInboxRequestsStore((s) => s.bySession)
  const versions = useInboxRequestsStore((s) => s.versions)
  const answeredOptimistic = useInboxRequestsStore((s) => s.answeredOptimistic)
  const suggestionsById = useSuggestionsStore((s) => s.byId)

  const waitingReplicaStates = useThreadsStore(
    useShallow((s) => waitingSessions.map((summary) => s.replicas[summary.id]?.state)),
  )

  const referencedSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const task of Object.values(tasks)) {
      if (task.archivedAt !== null || task.status !== 'running' || !task.needsYou) continue
      if (task.needKinds && task.needKinds.length > 0) continue
      for (const step of task.steps) {
        if (step.sessionId) ids.add(step.sessionId)
      }
    }
    for (let i = 0; i < waitingSessions.length; i++) {
      const summary = waitingSessions[i]!
      const summaryHost = hostOfPath(summary.projectPath)
      const bucket = buckets[summary.id]
      const replicaState = waitingReplicaStates[i]
      if (bucket) {
        for (const rawEntry of bucket.entries) {
          const liveEntry = replicaState?.byId[rawEntry.id] ?? rawEntry
          if (liveEntry.kind === 'bot_work_request') {
            const workId = sessionKeyForHost(
              liveEntry.workSessionId,
              resolveRecordTargetHost(summaryHost, liveEntry.workHostId),
            )
            if (workId) ids.add(workId)
          }
        }
      }
      if (replicaState) {
        for (const entry of waitingEntriesOfReplica(replicaState)) {
          if (entry.kind === 'bot_work_request') {
            const workId = sessionKeyForHost(
              entry.workSessionId,
              resolveRecordTargetHost(summaryHost, entry.workHostId),
            )
            if (workId) ids.add(workId)
          }
        }
      }
    }
    return [...ids]
  }, [tasks, waitingSessions, buckets, waitingReplicaStates])

  const referencedSessions = useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary> = {}
      for (const id of referencedSessionIds) {
        const summary = s.byId[id]
        if (summary) map[id] = summary
      }
      return map
    }),
  )

  const fetchPlan = useMemo(
    () =>
      waitingSessions.map((summary) => {
        const hostKey = hostKeyFor(summary, hostsStatus)
        const version = versions[summary.id] ?? 0
        return {
          sessionId: summary.id,
          away: hostKey === 'away',
          signature: `${userWaitingCount(summary)}:${hostKey}:${version}:${mountId}`,
        }
      }),
    [waitingSessions, hostsStatus, versions, mountId],
  )

  const planKey = fetchPlan.map((p) => `${p.sessionId}=${p.signature}`).join('\n')

  useEffect(() => {
    const keep = new Set(fetchPlan.map((p) => p.sessionId))
    useInboxRequestsStore.getState().removeSessions(keep)
    const current = useInboxRequestsStore.getState().bySession
    for (const { sessionId, signature, away } of fetchPlan) {
      if (away) continue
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
      let skippedOptimisticForSession = 0

      if (bucket) {
        for (const rawEntry of bucket.entries) {
          const liveEntry = replicaState?.byId[rawEntry.id] ?? rawEntry
          if (summary.origin === 'bot_work' && liveEntry.kind === 'tool') continue
          if (!isEntryWaiting(liveEntry)) continue
          const workId =
            liveEntry.kind === 'bot_work_request'
              ? sessionKeyForHost(
                  liveEntry.workSessionId,
                  resolveRecordTargetHost(hostOfPath(summary.projectPath), liveEntry.workHostId),
                )
              : null
          const workSummary = workId ? referencedSessions[workId] : undefined
          if (liveEntry.kind === 'bot_work_request' && workSummary?.archivedAt != null) continue
          const item = entryToInboxItem(
            liveEntry,
            summary,
            bucket.askedAt[rawEntry.id],
            workSummary,
          )
          if (!item || seenKeys.has(item.key)) continue
          if (item.key in answeredOptimistic) {
            seenKeys.add(item.key)
            skippedOptimisticForSession++
            continue
          }
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }

        for (const rawSuggestion of bucket.suggestions) {
          const liveSuggestion = suggestionsById[rawSuggestion.id] ?? rawSuggestion
          const item = suggestionToInboxItem(liveSuggestion, summary, language)
          if (!item || seenKeys.has(item.key)) continue
          if (item.key in answeredOptimistic) {
            seenKeys.add(item.key)
            skippedOptimisticForSession++
            continue
          }
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }
      }

      if (replicaState) {
        for (const entry of waitingEntriesOfReplica(replicaState)) {
          const key = `${summary.id}:${entry.id}`
          if (seenKeys.has(key)) continue
          if (summary.origin === 'bot_work' && entry.kind === 'tool') continue
          const workId =
            entry.kind === 'bot_work_request'
              ? sessionKeyForHost(
                  entry.workSessionId,
                  resolveRecordTargetHost(hostOfPath(summary.projectPath), entry.workHostId),
                )
              : null
          const workSummary = workId ? referencedSessions[workId] : undefined
          if (entry.kind === 'bot_work_request' && workSummary?.archivedAt != null) continue
          const item = entryToInboxItem(entry, summary, bucket?.askedAt[entry.id], workSummary)
          if (!item) continue
          if (item.key in answeredOptimistic) {
            seenKeys.add(item.key)
            skippedOptimisticForSession++
            continue
          }
          seenKeys.add(item.key)
          items.push(item)
          addedForSession++
        }
      }

      if (
        addedForSession === 0 &&
        skippedOptimisticForSession === 0 &&
        (!bucket?.loaded || bucket?.error)
      ) {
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
          risk: null,
          monoTitle: false,
          title: summary.title?.trim() || summary.id,
          subtitleSession: summary.title?.trim() || summary.id,
          askedAt: summary.updatedAt,
          error: bucket?.error ?? null,
        })
      }
    }

    for (const task of Object.values(tasks)) {
      if (!hasOwnTaskNeed(task, referencedSessions)) continue
      const key = `task:${task.id}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      items.push({
        source: 'task',
        key,
        task,
        hostId: hostOfPath(task.projectPath),
        projectPath: task.projectPath,
        requestKind: 'task',
        risk: null,
        monoTitle: false,
        title: task.title,
        subtitleSession: task.workflowName,
        askedAt: task.updatedAt,
      })
    }

    return sortInboxItems(items)
  }, [
    waitingSessions,
    buckets,
    answeredOptimistic,
    waitingReplicaStates,
    suggestionsById,
    referencedSessions,
    tasks,
    language,
  ])
}
