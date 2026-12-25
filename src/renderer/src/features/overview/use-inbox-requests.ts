// Multi-host fetcher and live store for pending requests shown in the Overview Inbox.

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
import { useSessionsStore, waitingSessionSummaries } from '@renderer/stores/sessions'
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
  /**
   * 每个会话的单调失效版本号：在 permissionCount 经历 1->0->1、新回合启动、
   * 工作流建议卡片新建/状态变化或主机重连时递增，确保不会命中旧缓存签名。
   */
  versions: Record<string, number>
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

const requestQueue = createConcurrencyQueue(6)
const inFlight = new Map<string, string>()
const lastObserved = new Map<
  string,
  { permissionCount: number; turnStartedAt: number | null; archived: boolean }
>()
let mountSeq = 0

export const useInboxRequestsStore = create<InboxRequestsStore>()((set) => ({
  bySession: {},
  versions: {},
  setBucket: (sessionId, bucket) =>
    set((s) => ({ bySession: { ...s.bySession, [sessionId]: bucket } })),
  removeSessions: (keep) =>
    set((s) => {
      let changed = false
      const next: Record<string, SessionRequestsBucket> = {}
      for (const [id, bucket] of Object.entries(s.bySession)) {
        if (keep.has(id)) next[id] = bucket
        else {
          inFlight.delete(id)
          changed = true
        }
      }
      return changed ? { bySession: next } : s
    }),
  invalidateSession: (sessionId, options) => {
    inFlight.delete(sessionId)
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
    for (const id of sessionIds) inFlight.delete(id)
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
          // 缓存已包含同一等待卡片，仅原位刷新内容，不触发重复 RPC。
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

/**
 * 在全局事件入口观察每条 `session.summary`（早于帧合批折叠）：
 * 即使总览页未挂载，也能捕获待处理计数的 `1 -> 0 -> 1` 与新回合启动，及时失效旧缓存。
 */
export function observeInboxSessionSummary(summary: SessionSummary): void {
  const archived = summary.archivedAt !== null
  const turnStartedAt = summary.turnStartedAt ?? null
  const permissionCount = userWaitingCount(summary)
  const prev = lastObserved.get(summary.id)
  lastObserved.set(summary.id, { permissionCount, turnStartedAt, archived })

  const store = useInboxRequestsStore.getState()
  if (archived || permissionCount <= 0) {
    // 只清空旧 bucket 与在途请求而不提前递增 version：避免在帧合批尚未把 permissionCount 刷成 0
    // 之前触发多余 RPC；后续若再回到 1，空 bucket 本身即可保证必定重新拉取。
    if (summary.id in store.bySession || inFlight.has(summary.id)) {
      store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: false })
    }
    return
  }

  if (!prev) return
  const newTurn = turnStartedAt !== null && prev.turnStartedAt !== turnStartedAt
  const becameWaiting = prev.permissionCount <= 0 || prev.archived
  if (newTurn) {
    store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: true })
  } else if (becameWaiting) {
    store.invalidateSession(summary.id, { clearBucket: true, bumpVersion: false })
  } else if (prev.permissionCount !== permissionCount) {
    // 计数变化本身会改变 fetchPlan 签名，此处仅丢弃旧在途请求即可。
    inFlight.delete(summary.id)
  }
}

/** 实时同步 `workflows.suggestion` 推送到总览缓存并触发权威刷新，避免旧卡滞留或新卡不可见。 */
export function receiveInboxSuggestion(suggestion: WorkflowSuggestion): void {
  useInboxRequestsStore.getState().receiveSuggestion(suggestion)
}

/** 会话被删除时清理对应的总览请求缓存与观测记录。 */
export function forgetInboxSession(sessionId: string): void {
  lastObserved.delete(sessionId)
  useInboxRequestsStore.getState().forgetSession(sessionId)
}

/** 主机连接恢复后失效该主机所有待处理会话的请求缓存，防止断线期间遗漏 1->0->1 变更。 */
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

/** 测试辅助：重置模块级请求缓存与观测状态。 */
export function resetInboxRequestsStore(): void {
  inFlight.clear()
  lastObserved.clear()
  mountSeq = 0
  useInboxRequestsStore.setState({ bySession: {}, versions: {} })
}

/** 打开请求所属的会话：Bot 对话切到对应话题并定位卡片，普通/工作会话打开后定位条目。 */
export function openRequestSession(item: InboxRequestItem): void {
  if (item.source === 'task') return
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

/** Forces a fresh `sessions.requests` read for a session (e.g. after an answer settles). */
export function refreshSessionRequests(sessionId: string): void {
  const summary = useSessionsStore.getState().byId[sessionId]
  if (!summary || summary.archivedAt !== null) return
  if (userWaitingCount(summary) <= 0) return
  useInboxRequestsStore.getState().invalidateSession(sessionId, { clearBucket: false })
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
 * with live thread replicas and workflow suggestion updates.
 */
export function useInboxRequests(
  rows: readonly OverviewRow[],
  language: string,
): InboxRequestItem[] {
  const [mountId] = useState(() => ++mountSeq)

  const waitingSessions = useSessionsStore(useShallow((s) => waitingSessionSummaries(s.byId)))
  const hostsStatus = useHostsStore((s) => s.status)
  const buckets = useInboxRequestsStore((s) => s.bySession)
  const versions = useInboxRequestsStore((s) => s.versions)
  const suggestionsById = useSuggestionsStore((s) => s.byId)

  // 仅订阅存在待处理请求的会话 replica，避免无关后台会话流式输出触发 Inbox 重渲染。
  const waitingReplicaStates = useThreadsStore(
    useShallow((s) => waitingSessions.map((summary) => s.replicas[summary.id]?.state)),
  )

  const referencedSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const row of rows) {
      if (row.kind !== 'task' || row.state !== 'you') continue
      if (row.task.needKinds && row.task.needKinds.length > 0) continue
      for (const step of row.task.steps) {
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
  }, [rows, waitingSessions, buckets, waitingReplicaStates])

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

  // Key every waiting session by its permission count, host reachability, invalidation version,
  // and mount generation so streaming text stays quiet while 1->0->1 / re-suggested cards always refresh.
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

      if (bucket) {
        for (const rawEntry of bucket.entries) {
          // Prefer the live replica entry when available so external/local answers settle instantly.
          const liveEntry = replicaState?.byId[rawEntry.id] ?? rawEntry
          // bot_work 的工具权限由 Bot 接管或上报到 bot_main 呈现，此处仅保留非工具直审项（站点/应用/设备/控制等）。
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
          const item = entryToInboxItem(entry, summary, bucket?.askedAt[entry.id], workSummary)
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
      if (!hasOwnTaskNeed(row.task, referencedSessions)) continue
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
  }, [
    waitingSessions,
    buckets,
    waitingReplicaStates,
    suggestionsById,
    referencedSessions,
    rows,
    language,
  ])
}
