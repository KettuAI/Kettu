import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import type { SwarmPendingApproval, SwarmSnapshot } from '@shared/swarm'
import type { PermissionOption, ThreadEntry, ThreadState } from '@shared/thread'
import { toast } from '@renderer/components/ui/toast'
import { entryToInboxItem, isEntryWaiting } from '@renderer/features/inbox/requests-model'
import {
  refreshSessionRequests,
  useInboxRequestsStore,
} from '@renderer/features/inbox/use-requests'
import {
  answeredBy,
  labelText,
  respondToPermission,
  toolLabel,
} from '@renderer/features/session/entries/helpers'
import { errorMessage, host } from '@renderer/lib/host'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { resolveMemberSessionId } from './swarm-model'

interface MemberSessionBinding {
  memberName: string
  sessionId: string
  summary: SessionSummary
  permissionCount: number
  updatedAt: number
  turnStartedAt: number | null
  activityText: string | null
}

const inFlightRequests = new Map<string, string>()

function pickAllowOption(options: readonly PermissionOption[]): PermissionOption | null {
  return (
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    null
  )
}

function pickRejectOption(options: readonly PermissionOption[]): PermissionOption | null {
  return (
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always') ??
    null
  )
}

function extractEntryApproval(
  entry: ThreadEntry,
  binding: MemberSessionBinding,
  askedAtMs: number | undefined,
  fallbackTitle: string,
): SwarmPendingApproval | null {
  if (!isEntryWaiting(entry)) return null
  const inbox = entryToInboxItem(entry, binding.summary, askedAtMs)
  const requestedAt = inbox?.askedAt ?? askedAtMs ?? binding.updatedAt

  if (
    entry.kind === 'tool' &&
    entry.permission &&
    !entry.permission.plan &&
    !entry.permission.elicitation &&
    !entry.permission.questions &&
    entry.question === undefined
  ) {
    const label = toolLabel(entry, binding.summary.projectPath)
    const title =
      labelText(label).trim() || inbox?.title.trim() || entry.title.trim() || fallbackTitle
    const rawDetail =
      entry.permission.reason?.trim() ||
      (entry.toolKind === 'execute' ? entry.rawInput?.trim() : undefined) ||
      undefined
    const ask = rawDetail && rawDetail !== title ? rawDetail : undefined
    const allow = pickAllowOption(entry.permission.options)
    const reject = pickRejectOption(entry.permission.options)
    return {
      memberName: binding.memberName,
      sessionId: binding.sessionId,
      entryId: entry.id,
      requestId: entry.permission.requestId,
      title,
      ...(ask ? { ask } : {}),
      requestedAt,
      approveOptionId: allow?.id ?? null,
      rejectOptionId: reject?.id ?? null,
    }
  }

  if (
    entry.kind === 'bot_work_request' &&
    entry.permission &&
    !entry.permission.plan &&
    !entry.permission.elicitation &&
    !entry.permission.questions
  ) {
    const title = inbox?.title.trim() || entry.toolTitle.trim() || fallbackTitle
    const rawDetail =
      entry.permission.reason?.trim() || entry.reason?.trim() || entry.rawInput?.trim() || undefined
    const ask = rawDetail && rawDetail !== title ? rawDetail : undefined
    const allow = pickAllowOption(entry.permission.options)
    const reject = pickRejectOption(entry.permission.options)
    return {
      memberName: binding.memberName,
      sessionId: binding.sessionId,
      entryId: entry.id,
      requestId: entry.permission.requestId,
      title,
      ...(ask ? { ask } : {}),
      requestedAt,
      approveOptionId: allow?.id ?? null,
      rejectOptionId: reject?.id ?? null,
    }
  }

  return {
    memberName: binding.memberName,
    sessionId: binding.sessionId,
    entryId: entry.id,
    requestId: null,
    title: inbox?.title.trim() || fallbackTitle,
    requestedAt,
    approveOptionId: null,
    rejectOptionId: null,
  }
}

function waitingEntriesFromThread(state: ThreadState | null | undefined): ThreadEntry[] {
  if (!state) return []
  const out: ThreadEntry[] = []
  for (const id of state.order) {
    const entry = state.byId[id]
    if (entry && isEntryWaiting(entry)) out.push(entry)
  }
  return out
}

function fetchMemberRequests(sessionId: string, signature: string): void {
  if (inFlightRequests.get(sessionId) === signature) return
  inFlightRequests.set(sessionId, signature)
  void host('sessions.requests', { sessionId })
    .then((result) => {
      if (inFlightRequests.get(sessionId) !== signature) return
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
    })
    .catch((caught: unknown) => {
      if (inFlightRequests.get(sessionId) !== signature) return
      useInboxRequestsStore.getState().setBucket(sessionId, {
        signature,
        entries: [],
        askedAt: {},
        suggestions: [],
        loaded: true,
        error: errorMessage(caught),
      })
    })
    .finally(() => {
      if (inFlightRequests.get(sessionId) === signature) inFlightRequests.delete(sessionId)
    })
}

// A member that waits is shown with its latest step; of the others only these fields are read.
const sameMember = (a: SessionSummary | null, b: SessionSummary | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.permissionCount === 0 &&
    b.permissionCount === 0 &&
    a.archivedAt === b.archivedAt &&
    a.turnStartedAt === b.turnStartedAt)

function memberSelector(bindingPairs: readonly string[]) {
  const ids = bindingPairs.map((pair) => pair.slice(pair.indexOf('\0') + 1))
  let members: readonly (SessionSummary | null)[] | null = null
  return ({ byId }: { byId: Record<string, SessionSummary> }) => {
    const next = ids.map((id) => byId[id] ?? null)
    if (!members?.every((member, i) => sameMember(member, next[i] ?? null))) members = next
    return members
  }
}

/**
 * Reads live pending approval requests across every member session of a Swarm, reusing Kettu's
 * existing sessions, threads, and inbox-requests stores plus the `sessions.requests` RPC.
 */
export function useSwarmApprovals(
  coordinatorSessionId: string | null,
  snapshot: SwarmSnapshot | null,
): {
  approvals: SwarmPendingApproval[]
  memberTurnStartedAt: Record<string, number>
} {
  const { t } = useTranslation('session')

  // Store flat `memberName\0sessionId` primitives so `useShallow` stays referentially stable.
  const bindingPairs = useSessionsStore(
    useShallow((s): string[] => {
      if (!coordinatorSessionId) return []
      const out: string[] = []
      const seenSessionIds = new Set<string>()
      const addBinding = (memberName: string, sid: string) => {
        if (seenSessionIds.has(sid)) return
        const summary = s.byId[sid]
        if (!summary || summary.archivedAt !== null) return
        seenSessionIds.add(sid)
        out.push(`${memberName}\0${sid}`)
      }

      if (snapshot) {
        for (const member of snapshot.members) {
          const sid = resolveMemberSessionId(member, coordinatorSessionId, s.byId)
          if (sid) addBinding(member.name, sid)
        }
      } else {
        addBinding('coordinator', coordinatorSessionId)
        for (const summary of Object.values(s.byId)) {
          if (!summary || summary.origin !== 'subagent') continue
          if (summary.parentId !== coordinatorSessionId) continue
          const rawName = summary.title?.trim().replace(/^@+/, '') || summary.id
          addBinding(rawName, summary.id)
        }
      }
      return out
    }),
  )

  const memberSummaries = useSessionsStore(
    useMemo(() => memberSelector(bindingPairs), [bindingPairs]),
  )

  const bindings = useMemo<MemberSessionBinding[]>(() => {
    const out: MemberSessionBinding[] = []
    for (let i = 0; i < bindingPairs.length; i++) {
      const pair = bindingPairs[i]!
      const summary = memberSummaries[i]
      if (!summary || summary.archivedAt !== null) continue
      const sep = pair.indexOf('\0')
      const memberName = pair.slice(0, sep)
      const sessionId = pair.slice(sep + 1)
      out.push({
        memberName,
        sessionId,
        summary,
        permissionCount: summary.permissionCount,
        updatedAt: summary.updatedAt,
        turnStartedAt: summary.turnStartedAt ?? null,
        activityText: summary.activity?.detail?.trim() || summary.activity?.title?.trim() || null,
      })
    }
    return out
  }, [bindingPairs, memberSummaries])

  const waitingBindings = useMemo(() => bindings.filter((b) => b.permissionCount > 0), [bindings])
  const waitingIdsKey = useMemo(
    () => waitingBindings.map((b) => b.sessionId).join('\0'),
    [waitingBindings],
  )

  const buckets = useInboxRequestsStore(
    useShallow((s) => {
      if (!waitingIdsKey) return []
      return waitingIdsKey.split('\0').map((id) => s.bySession[id] ?? null)
    }),
  )
  const versions = useInboxRequestsStore(
    useShallow((s) => {
      if (!waitingIdsKey) return []
      return waitingIdsKey.split('\0').map((id) => s.versions[id] ?? 0)
    }),
  )
  const threadStates = useThreadsStore(
    useShallow((s) => {
      if (!waitingIdsKey) return []
      return waitingIdsKey.split('\0').map((id) => s.replicas[id]?.state ?? null)
    }),
  )

  // Fetch `sessions.requests` for waiting member sessions that aren't cached yet at the current version.
  useEffect(() => {
    for (let i = 0; i < waitingBindings.length; i++) {
      const binding = waitingBindings[i]!
      const bucket = buckets[i]
      const version = versions[i] ?? 0
      const signature = `swarm:${binding.permissionCount}:${version}`
      if (bucket && bucket.signature === signature && bucket.loaded) continue
      fetchMemberRequests(binding.sessionId, signature)
    }
  }, [waitingBindings, buckets, versions])

  const fallbackTitle = t('swarm.approval.fallbackTitle')

  const approvals = useMemo<SwarmPendingApproval[]>(() => {
    const out: SwarmPendingApproval[] = []
    for (let i = 0; i < waitingBindings.length; i++) {
      const binding = waitingBindings[i]!
      const bucket = buckets[i]
      const threadState = threadStates[i]
      const fromThread = waitingEntriesFromThread(threadState)
      const entries =
        fromThread.length > 0 ? fromThread : (bucket?.entries.filter(isEntryWaiting) ?? [])
      const askedAt = bucket?.askedAt ?? {}

      let added = 0
      for (const entry of entries) {
        const approval = extractEntryApproval(entry, binding, askedAt[entry.id], fallbackTitle)
        if (approval) {
          out.push(approval)
          added++
        }
      }
      if (added === 0) {
        out.push({
          memberName: binding.memberName,
          sessionId: binding.sessionId,
          entryId: 'pending',
          requestId: null,
          title: binding.activityText || fallbackTitle,
          requestedAt: binding.updatedAt,
          approveOptionId: null,
          rejectOptionId: null,
        })
      }
    }
    return out
  }, [waitingBindings, buckets, threadStates, fallbackTitle])

  const memberTurnStartedAt = useMemo(() => {
    const map: Record<string, number> = {}
    for (const binding of bindings) {
      if (binding.turnStartedAt !== null) {
        map[binding.memberName.trim().toLowerCase()] = binding.turnStartedAt
      }
    }
    return map
  }, [bindings])

  return { approvals, memberTurnStartedAt }
}

/**
 * Answers a pending Swarm member approval inline via Kettu's existing `permissions.respond` IPC.
 * Falls back to opening the member session when the request has no simple allow/reject option.
 */
export async function answerSwarmApproval(
  approval: SwarmPendingApproval,
  approve: boolean,
  openMemberFallback: () => void,
): Promise<void> {
  const optionId = approve ? approval.approveOptionId : approval.rejectOptionId
  if (!approval.requestId || !optionId) {
    openMemberFallback()
    return
  }
  try {
    await respondToPermission(approval.sessionId, approval.requestId, optionId)
    refreshSessionRequests(approval.sessionId)
  } catch (caught: unknown) {
    if (answeredBy(caught) !== undefined) {
      refreshSessionRequests(approval.sessionId)
      return
    }
    toast(errorMessage(caught), undefined, { tone: 'warning' })
  }
}
