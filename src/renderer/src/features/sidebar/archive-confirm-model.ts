import type { SessionSummary } from '@shared/agent-host'
import { create } from 'zustand'
import { archivedWith, treeIds } from '@renderer/app/actions'
import { listedSubSessions, sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { workAtStake, type WorkAtStake, type WorkItem } from './running-work'

export interface ArchiveAnswer {
  subSessions: boolean
}

/** A sub-session the question lists, with the first thing archiving it would stop in its tree. */
export interface SubSessionRow {
  summary: SessionSummary
  work: WorkItem | null
  /** True when running work in this sub-session's tree could not be verified. */
  unverified: boolean
}

export type ArchiveQuestion = {
  answer: (answer: ArchiveAnswer | null) => void
} & (
  | {
      /** Whether the sub-sessions go too, which only the user can say. */
      kind: 'subSessions'
      /** The one session's title; null for several. */
      title: string | null
      sessions: number
      subSessions: SubSessionRow[]
      /** Whether each way stops confirmed running work: archiving alone stops the sessions' own. */
      stops: { all: boolean; alone: boolean }
      /** Whether each way includes sessions whose running work could not be verified. */
      unverified: { all: boolean; alone: boolean }
    }
  | {
      /** The archive is decided, and stops these or could not verify whether work is running. */
      kind: 'running'
      /** The one session's title; null for several. */
      title: string | null
      sessions: number
      items: WorkItem[]
      unverified: boolean
      decided: ArchiveAnswer
    }
)

/** Delay before surfacing pending feedback while `sessions.runningWork` is in flight. */
export const ARCHIVE_PENDING_DELAY_MS = 250

const EMPTY_IDS: ReadonlySet<string> = new Set()

export interface ArchiveConfirmStore {
  question: ArchiveQuestion | null
  /** Session IDs with an active `confirmArchive` flow (running-work check or open dialog). */
  checkingIds: ReadonlySet<string>
  /** Session IDs whose running-work check has exceeded `ARCHIVE_PENDING_DELAY_MS`. */
  pendingIds: ReadonlySet<string>
}

export const useArchiveQuestion = create<ArchiveConfirmStore>(() => ({
  question: null,
  checkingIds: EMPTY_IDS,
  pendingIds: EMPTY_IDS,
}))

interface ActiveCheck {
  ids: readonly string[]
  pending: boolean
  timer: ReturnType<typeof setTimeout> | null
}

let nextFlowId = 0
const activeFlows = new Map<number, readonly string[]>()
const activeChecks = new Map<number, ActiveCheck>()

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

function collectIds(groups: Iterable<readonly string[]>): ReadonlySet<string> {
  let out: Set<string> | null = null
  for (const ids of groups) {
    for (const id of ids) {
      out ??= new Set()
      out.add(id)
    }
  }
  return out ?? EMPTY_IDS
}

function syncArchiveState(): void {
  const nextChecking = collectIds(activeFlows.values())
  const pendingGroups: (readonly string[])[] = []
  for (const check of activeChecks.values()) {
    if (check.pending) pendingGroups.push(check.ids)
  }
  const nextPending = collectIds(pendingGroups)
  const current = useArchiveQuestion.getState()
  if (sameIdSet(current.checkingIds, nextChecking) && sameIdSet(current.pendingIds, nextPending)) {
    return
  }
  useArchiveQuestion.setState({
    checkingIds: sameIdSet(current.checkingIds, nextChecking) ? current.checkingIds : nextChecking,
    pendingIds: sameIdSet(current.pendingIds, nextPending) ? current.pendingIds : nextPending,
  })
}

function hasOverlappingFlow(ids: readonly string[], ownFlowId: number): boolean {
  const wanted = new Set(ids)
  for (const [flowId, flowIds] of activeFlows) {
    if (flowId === ownFlowId) continue
    for (const id of flowIds) {
      if (wanted.has(id)) return true
    }
  }
  return false
}

function clearCheck(flowId: number): void {
  const check = activeChecks.get(flowId)
  if (!check) return
  if (check.timer !== null) clearTimeout(check.timer)
  activeChecks.delete(flowId)
  syncArchiveState()
}

/** Whether any of `sessionIds` currently has an active archive check or confirmation flow. */
export function isArchiveChecking(sessionIds: readonly string[]): boolean {
  const { checkingIds } = useArchiveQuestion.getState()
  return sessionIds.some((id) => checkingIds.has(id))
}

/** Narrow selector for whether `sessionId` currently has an active archive confirmation flow. */
export function useArchiveChecking(sessionId: string): boolean {
  return useArchiveQuestion((s) => s.checkingIds.has(sessionId))
}

/** Narrow selector for whether `sessionId` should display delayed archive-pending feedback. */
export function useArchivePending(sessionId: string): boolean {
  return useArchiveQuestion((s) => s.pendingIds.has(sessionId))
}

/** Narrow selector for whether any session in `sessionIds` has an active archive flow. */
export function useAnyArchiveChecking(sessionIds: readonly string[]): boolean {
  return useArchiveQuestion((s) => sessionIds.some((id) => s.checkingIds.has(id)))
}

/** Narrow selector for whether any session in `sessionIds` should display pending feedback. */
export function useAnyArchivePending(sessionIds: readonly string[]): boolean {
  return useArchiveQuestion((s) => sessionIds.some((id) => s.pendingIds.has(id)))
}

/** Resets open questions, in-flight guards, and pending timers; intended for tests. */
export function resetArchiveConfirmState(): void {
  const open = useArchiveQuestion.getState().question
  for (const check of activeChecks.values()) {
    if (check.timer !== null) clearTimeout(check.timer)
  }
  activeChecks.clear()
  activeFlows.clear()
  useArchiveQuestion.setState({
    question: null,
    checkingIds: EMPTY_IDS,
    pendingIds: EMPTY_IDS,
  })
  open?.answer(null)
}

function ask(question: ArchiveQuestion): void {
  useArchiveQuestion.getState().question?.answer(null)
  useArchiveQuestion.setState({ question })
}

/** Reads what archiving these sessions would stop, with the delayed feedback on `covered`. */
async function checkWork(
  flowId: number,
  sessionIds: readonly string[],
  covered: readonly string[],
): Promise<WorkAtStake> {
  const check: ActiveCheck = { ids: covered, pending: false, timer: null }
  check.timer = setTimeout(() => {
    check.timer = null
    if (activeChecks.get(flowId) !== check) return
    check.pending = true
    syncArchiveState()
  }, ARCHIVE_PENDING_DELAY_MS)
  activeChecks.set(flowId, check)
  syncArchiveState()
  try {
    return await workAtStake(sessionIds)
  } finally {
    clearCheck(flowId)
  }
}

/** The answer for a finished check, from the user when archiving stops or may stop work. */
async function answerFor(
  uniqueIds: readonly string[],
  subSessions: boolean | undefined,
  stake: WorkAtStake,
): Promise<ArchiveAnswer | null> {
  const { byId } = useSessionsStore.getState()
  const picked = new Set(uniqueIds)
  const seenSubs = new Set<string>()
  const subs = uniqueIds
    .flatMap((id) => listedSubSessions(byId, id))
    .filter((summary) => {
      if (picked.has(summary.id) || seenSubs.has(summary.id)) return false
      seenSubs.add(summary.id)
      return true
    })
    .sort((a, b) => a.createdAt - b.createdAt)

  const all = stake.items
  const unverifiedSet = new Set(stake.unverifiedSessionIds)
  const closing = new Set(archivedWith(uniqueIds, false))
  const alone = all.filter((item) => item.sessionId !== null && closing.has(item.sessionId))
  const unverifiedAll = stake.unverified
  const unverifiedAlone = stake.unverifiedSessionIds.some((id) => closing.has(id))
  const decided = { subSessions: subs.length === 0 || subSessions !== false }
  const only = uniqueIds.length === 1 ? byId[uniqueIds[0]!] : undefined
  const title = only ? sessionTitle(only) : null
  if (subs.length === 0 || subSessions === false || (all.length === 0 && !unverifiedAll)) {
    const items = decided.subSessions ? all : alone
    const unverified = decided.subSessions ? unverifiedAll : unverifiedAlone
    if (items.length === 0 && !unverified) return decided
    return await new Promise<ArchiveAnswer | null>((answer) =>
      ask({
        kind: 'running',
        title,
        sessions: uniqueIds.length,
        items,
        unverified,
        decided,
        answer,
      }),
    )
  }
  const rows = subs.map((summary) => {
    const tree = new Set(treeIds(summary.id))
    const work = all.find((item) => item.sessionId !== null && tree.has(item.sessionId)) ?? null
    const unverified = [...tree].some((id) => unverifiedSet.has(id))
    return { summary, work, unverified }
  })
  return await new Promise<ArchiveAnswer | null>((answer) =>
    ask({
      kind: 'subSessions',
      title,
      sessions: uniqueIds.length,
      subSessions: rows,
      stops: { all: all.length > 0, alone: alone.length > 0 },
      unverified: { all: unverifiedAll, alone: unverifiedAlone },
      answer,
    }),
  )
}

/**
 * How to archive these sessions, null being not at all. `subSessions` is the menu's choice; without
 * one, sub-sessions archive with their parent immediately when nothing is running and the check is
 * verified, and ask only when archiving would stop running work (or could not verify it).
 *
 * Overlapping calls for any session already in flight return `null` immediately without sending a
 * duplicate `sessions.runningWork` request or stacking confirmation dialogs.
 *
 * The caller archives the trees as they are once this resolves, so sessions that joined them during
 * the check or the question are checked before it does.
 */
export async function confirmArchive(
  sessionIds: readonly string[],
  subSessions?: boolean,
): Promise<ArchiveAnswer | null> {
  const uniqueIds = [...new Set(sessionIds.filter((id) => id.length > 0))]
  if (uniqueIds.length === 0) return null

  const flowId = ++nextFlowId
  let choice = subSessions
  try {
    for (;;) {
      const covered = archivedWith(uniqueIds, choice !== false)
      if (hasOverlappingFlow(covered, flowId)) return null
      activeFlows.set(flowId, covered)
      const coveredSet = new Set(covered)
      const joined = (withSubs: boolean): string[] =>
        archivedWith(uniqueIds, withSubs).filter((id) => !coveredSet.has(id))

      const stake = await checkWork(flowId, uniqueIds, covered)
      if (joined(choice !== false).length > 0) continue

      const answer = await answerFor(uniqueIds, choice, stake)
      if (!answer) return null
      // A subagent's work is its session's, which the answer covers; asking again for each one a
      // running session starts might never end.
      const { byId } = useSessionsStore.getState()
      if (joined(answer.subSessions).every((id) => byId[id]?.origin === 'subagent')) return answer
      choice = answer.subSessions
    }
  } finally {
    activeFlows.delete(flowId)
    syncArchiveState()
  }
}
