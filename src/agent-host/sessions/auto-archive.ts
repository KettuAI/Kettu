// Pure & host helpers for PR 3 auto-archive summary metadata, storage parsing, and atomic unarchive-on-send.

import { backgroundTaskCount, type StillRunning } from '@shared/agent-host'
import type { AgentInboxFinished, AgentInboxFinishedPullRequest } from '@shared/agent-inbox'
import { isWorktreeUnreadable } from '@shared/git'
import type { SessionAutoArchived } from '@shared/session-auto-archive'
import { threadEntries, type QueuedPrompt, type StopReason, type ThreadEntry } from '@shared/thread'
import { turnEndedNotice, turnEndedSoundScenario } from '../attention'
import { HostError, invalidParams } from '../errors'
import type { GitServiceApi } from '../git/api'
import { t } from '../i18n'
import { folderGone } from '../project-move/gone'
import type { StoredThread } from '../threads/model'
import { turnEndText } from './notices'
import { githubReferenceKey, sessionPullRequests } from './pull-requests'
import type { SessionRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import type { Live, Turn } from './live'

export type { SessionAutoArchived }

export interface AutoArchiveSessionHost {
  readonly deps: SessionManagerDeps
  readonly now: () => number
  liveOf(sessionId: string): Live | undefined
  has(sessionId: string): boolean
  recordOf(sessionId: string): SessionRecord
  isArchived(record: SessionRecord): boolean
  isProjectArchived(record: SessionRecord): boolean
  isTeardownPending(sessionId: string): boolean
  refuseWhileHeld(): void
  assertRegisteredOrPreSendRescuable(sessionId: string): void
  checkAgentArchiveAllowed(sessionId: string): { allowed: boolean }
  blockingWaitingCount(live: Live): number
  hasFolderAsk(sessionId: string): boolean
  workLeft(live: Live): string | null
  addInfoNotice(live: Live, title: string, description?: string): void
  pauseQueue(live: Live): void
  readHead(record: SessionRecord): Promise<unknown>
  readThread?(record: SessionRecord): Promise<StoredThread | null>
  revive(sessionId: string): Promise<unknown>
  titleOf(live: Live): string
  stillRunning(live: Live): StillRunning | null
  archive(
    sessionId: string,
    subSessions?: boolean,
    options?: { autoArchive?: { inboxItemId?: string } },
  ): Promise<void>
  unarchive(sessionId: string): Promise<void>
  descendants(sessionId: string): SessionRecord[]
  syncRecordWaitingDecision(record: SessionRecord): void
  syncSessionBusy(sessionId: string): void
  syncSessionIndex(record: SessionRecord): void
  saveRecord(sessionId: string): void
}

/** Whether a queued message is the user's own: typed in the session, or an answer to a card or an Inbox item. */
function isUserFollowUp(item: QueuedPrompt): boolean {
  const event = item.from?.event?.kind
  if (event === 'inbox_answer' || event === 'decision_answer' || event === 'decision_undo') {
    return true
  }
  return !item.approval && !item.kettu && !item.from
}

/** Archives `sessionId` when its running turn ends cleanly, or immediately if idle. */
export function runArchiveWhenIdle(
  host: AutoArchiveSessionHost,
  sessionId: string,
  byAgent: string,
  options?: { inboxItemId?: string },
): void {
  const live = host.liveOf(sessionId)
  if (live?.turn && !live.turn.ended) {
    // Only user follow-ups sent AFTER the agent armed turn-end archive cancel it;
    // user messages already queued before arming still block in `settlePendingTurnEndArchive`.
    live.turn.userInterrupted = false
    live.archiveAfterTurn = {
      byAgent,
      ...(options?.inboxItemId ? { inboxItemId: options.inboxItemId } : {}),
      turnId: live.turn.turnId,
    }
    return
  }
  const policy = host.checkAgentArchiveAllowed(sessionId)
  if (!policy.allowed) {
    if (live && !live.closing) {
      host.addInfoNotice(
        live,
        t('notice.notArchivedByAgent.title', { agent: byAgent }),
        t('notice.notArchivedByAgent.disabledDescription'),
      )
    }
    return
  }
  void runArchiveByAgent(host, sessionId, byAgent, {
    ...(options?.inboxItemId ? { autoArchiveInboxItemId: options.inboxItemId } : {}),
  }).catch((error: unknown) => {
    host.deps.diagnostics.log(
      'warn',
      `Could not archive session ${sessionId}: ${(error as Error).message}`,
    )
  })
}

/** Archives `sessionId` on behalf of an agent, reviving stored thread head first for manual notices. */
export async function runArchiveByAgent(
  host: AutoArchiveSessionHost,
  sessionId: string,
  byAgent: string,
  options?: { autoArchiveInboxItemId?: string },
): Promise<void> {
  const record = host.recordOf(sessionId)
  if (!host.liveOf(sessionId) && host.deps.threads) {
    const stored = await host.readHead(record).catch(() => null)
    if (stored) await host.revive(sessionId)
  }
  if (!options?.autoArchiveInboxItemId) {
    const live = host.liveOf(sessionId)
    if (live) host.addInfoNotice(live, t('notice.archivedByAgent', { agent: byAgent }))
  }
  await host.archive(
    sessionId,
    true,
    options?.autoArchiveInboxItemId
      ? { autoArchive: { inboxItemId: options.autoArchiveInboxItemId } }
      : undefined,
  )
}

/** Evaluates and schedules any pending agent-requested turn-end archive once `turn` finishes. */
export function settlePendingTurnEndArchive(
  host: AutoArchiveSessionHost,
  live: Live,
  turn: Turn,
  stopReason: StopReason | null,
): void {
  const pendingArchive = live.archiveAfterTurn
  if (pendingArchive === null) return
  live.archiveAfterTurn = null
  const { byAgent, inboxItemId } = pendingArchive
  const policy = host.checkAgentArchiveAllowed(live.id)
  const userIntervened =
    turn.userInterrupted === true || live.thread.session.queue.some(isUserFollowUp)
  const cleanEnd = stopReason === 'end_turn' && !turn.cancelRequested
  const hasWaiting =
    host.blockingWaitingCount(live) > 0 ||
    host.hasFolderAsk(live.id) ||
    (live.thread.session.computer?.ask ?? null) !== null
  if (!policy.allowed && !live.closing) {
    queueMicrotask(() => {
      if (host.liveOf(live.id) === live) {
        host.addInfoNotice(
          live,
          t('notice.notArchivedByAgent.title', { agent: byAgent }),
          t('notice.notArchivedByAgent.disabledDescription'),
        )
      }
    })
    return
  }
  if (!cleanEnd || userIntervened || hasWaiting) return
  const left = host.workLeft(live)
  if (left && !live.closing) {
    queueMicrotask(() => {
      if (host.liveOf(live.id) === live) {
        host.addInfoNotice(
          live,
          t('notice.notArchivedByAgent.title', { agent: byAgent }),
          t('notice.notArchivedByAgent.description', { work: left }),
        )
      }
    })
    return
  }
  if (live.closing) return
  turn.autoArchiveScheduled = true
  host.pauseQueue(live)
  const finishedMeta = inboxItemId
    ? buildAutoArchiveFinished(live, turn, host.now(), host.deps.git?.() ?? null)
    : undefined
  queueMicrotask(() => {
    if (inboxItemId && finishedMeta) {
      host.deps.agentInbox?.updateAutoArchiveSummaryMeta?.(inboxItemId, {
        finished: finishedMeta,
      })
    }
    void runArchiveByAgent(host, live.id, byAgent, {
      ...(inboxItemId ? { autoArchiveInboxItemId: inboxItemId } : {}),
    }).then(
      () => {
        turn.autoArchiveNotify?.('archived', inboxItemId)
      },
      (error: unknown) => {
        host.deps.diagnostics.log(
          'warn',
          `Could not archive session ${live.id}: ${(error as Error).message}`,
        )
        turn.autoArchiveNotify?.('failed', inboxItemId)
      },
    )
  })
}

/** Emits the standard `turn-ended` attention event matching `endTurn` formatting and sound routing. */
export function emitTurnEndedAttention(
  host: Pick<AutoArchiveSessionHost, 'deps' | 'titleOf' | 'stillRunning'>,
  live: Live,
  stopReason: StopReason,
  reply: string | null,
  changed: number,
): void {
  const text = reply ?? turnEndText(stopReason)
  const soundScenario = turnEndedSoundScenario(live.record.origin, live.record.startedBy)
  const backgroundTasks = backgroundTaskCount(host.stillRunning(live))
  const { title, meta } = turnEndedNotice(host.titleOf(live), stopReason, reply, {
    changed,
    backgroundTasks,
    soundScenario,
  })
  host.deps.events.attention(
    live.id,
    'turn-ended',
    title,
    changed > 0 ? t('attention.withChanges', { text, count: changed }) : text,
    undefined,
    undefined,
    meta,
  )
}

/**
 * Emits exactly one completion attention notification after an agent-requested turn-end archive
 * settles: on success, uses the Inbox summary title/body/notDone and routes clicks to that Inbox
 * item; on failure, emits the standard turn-ended notification opening the session.
 */
export function emitAutoArchiveOutcomeAttention(
  host: Pick<AutoArchiveSessionHost, 'deps' | 'titleOf' | 'stillRunning'>,
  live: Live,
  stopReason: StopReason,
  reply: string | null,
  changed: number,
  outcome: 'archived' | 'failed',
  inboxItemId?: string,
): void {
  if (outcome === 'archived' && inboxItemId) {
    const summary = host.deps.agentInbox?.get?.(inboxItemId) ?? null
    if (summary) {
      const doneText = summary.context?.trim() || reply?.trim() || ''
      const notDoneText = summary.notDone?.trim()
        ? t('attention.notDone', { text: summary.notDone.trim() })
        : ''
      const body = [doneText, notDoneText].filter(Boolean).join('\n') || summary.title
      const soundScenario = turnEndedSoundScenario(live.record.origin, live.record.startedBy)
      host.deps.events.attention(live.id, 'turn-ended', summary.title, body, undefined, undefined, {
        ...(soundScenario ? { soundScenario } : {}),
        inboxItemId: summary.id,
      })
      return
    }
  }
  emitTurnEndedAttention(host, live, stopReason, reply, changed)
}

const isStoredTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Parses persisted archive timestamps and `autoArchived` metadata together. */
export function parseStoredArchiveFields(
  archivedAt: unknown,
  autoArchived: unknown,
  unarchivedAt: unknown,
): { archivedAt?: number; autoArchived?: SessionAutoArchived; unarchivedAt?: number } {
  const out: { archivedAt?: number; autoArchived?: SessionAutoArchived; unarchivedAt?: number } = {}
  if (isStoredTime(archivedAt)) {
    out.archivedAt = archivedAt
    if (
      archivedAt > 0 &&
      autoArchived &&
      typeof autoArchived === 'object' &&
      !Array.isArray(autoArchived)
    ) {
      const rec = autoArchived as Record<string, unknown>
      if (typeof rec.at === 'number' && Number.isFinite(rec.at) && rec.at > 0) {
        const inboxItemId =
          typeof rec.inboxItemId === 'string' && rec.inboxItemId.trim() !== ''
            ? rec.inboxItemId.trim()
            : undefined
        out.autoArchived = { at: rec.at, ...(inboxItemId ? { inboxItemId } : {}) }
      }
    }
  }
  if (isStoredTime(unarchivedAt)) out.unarchivedAt = unarchivedAt
  return out
}

function collectFinishedPullRequests(
  record: SessionRecord,
  git: GitServiceApi | null,
): AgentInboxFinishedPullRequest[] {
  const prs = sessionPullRequests(record, null, git)
  const out: AgentInboxFinishedPullRequest[] = []
  const seen = new Set<string>()
  for (const pr of prs) {
    const repo = `${pr.owner}/${pr.repo}`
    const key = githubReferenceKey(pr.url) ?? `${repo.toLowerCase()}#${pr.number}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      url: pr.url,
      repo,
      number: pr.number,
      ...(pr.state ? { state: pr.state } : {}),
    })
  }
  return out
}

function summarizeEntriesStats(entries: readonly ThreadEntry[]): {
  steps: number
  durationMs: number
} {
  let steps = 0
  let durationMs = 0
  for (const entry of entries) {
    if (entry.kind === 'tool') steps += 1
    else if (entry.kind === 'turn_end' && Number.isFinite(entry.durationMs)) {
      durationMs += Math.max(0, entry.durationMs)
    }
  }
  return { steps, durationMs }
}

/** Computes step count, elapsed duration, and GitHub PR references for an auto-archive summary. */
export function buildAutoArchiveFinished(
  live: Live,
  turn: Turn,
  now: number,
  git: GitServiceApi | null = null,
): AgentInboxFinished {
  const stats = summarizeEntriesStats(threadEntries(live.thread))
  const durationMs = stats.durationMs + Math.max(0, now - turn.startedAt)
  const pullRequests = collectFinishedPullRequests(live.record, git)
  return {
    steps: Math.max(1, stats.steps),
    durationMs,
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
  }
}

/** Computes finished stats (steps, duration, PRs with state) for any local live or idle session. */
export async function buildAutoArchiveFinishedForSession(
  host: AutoArchiveSessionHost,
  sessionId: string,
  fallbackDurationMs?: number,
): Promise<AgentInboxFinished | undefined> {
  if (!host.has(sessionId)) return undefined
  const record = host.recordOf(sessionId)
  const live = host.liveOf(sessionId)
  let entries: ThreadEntry[] = live ? threadEntries(live.thread) : []
  if (!live && host.readThread) {
    const stored = await host.readThread(record).catch(() => null)
    if (stored) entries = stored.entries.map((item) => item.entry)
  }
  const stats = summarizeEntriesStats(entries)
  const runningMs =
    live?.turn && !live.turn.ended ? Math.max(0, host.now() - live.turn.startedAt) : 0
  const computedDuration = stats.durationMs + runningMs
  const durationMs =
    computedDuration > 0
      ? computedDuration
      : typeof fallbackDurationMs === 'number' &&
          Number.isFinite(fallbackDurationMs) &&
          fallbackDurationMs > 0
        ? Math.round(fallbackDurationMs)
        : 0
  const pullRequests = collectFinishedPullRequests(record, host.deps.git?.() ?? null)
  if (stats.steps === 0 && durationMs === 0 && pullRequests.length === 0) return undefined
  return {
    steps: stats.steps,
    durationMs,
    ...(pullRequests.length > 0 ? { pullRequests } : {}),
  }
}

/**
 * Atomically unarchives `sessionId` (when archived and `unarchive === true`) before running
 * `deliver`, rolling back archive state if `deliver` fails so no half-restored state leaks.
 */
export async function runSendWithOptionalUnarchive<T>(
  host: AutoArchiveSessionHost,
  sessionId: string,
  unarchive: boolean | undefined,
  deliver: () => Promise<T>,
  options?: { skipAgentEnabledCheck?: boolean },
): Promise<T> {
  if (unarchive !== true) return deliver()
  const record = host.recordOf(sessionId)
  if (!host.isArchived(record)) return deliver()

  let target = record
  if (target.archivedAt === undefined) {
    const seen = new Set<string>([target.id])
    let archivedAncestor: SessionRecord | null = null
    while (target.parentId !== null && !seen.has(target.parentId) && host.has(target.parentId)) {
      target = host.recordOf(target.parentId)
      seen.add(target.id)
      if (target.archivedAt !== undefined) archivedAncestor = target
    }
    if (archivedAncestor) target = archivedAncestor
  }

  host.refuseWhileHeld()
  if (record.origin === 'subagent') {
    throw new HostError('restricted', t('session.subagent.noPrompt'))
  }
  if (host.isProjectArchived(record)) {
    throw new HostError('restricted', t('session.projectArchived'))
  }
  if (record.worktree?.removed === 'branch' && isWorktreeUnreadable(record.worktree)) {
    throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
  }
  if (host.isTeardownPending(target.id) || host.isTeardownPending(sessionId)) {
    throw new HostError('conflict', 'Session is currently being removed')
  }
  if (
    !record.scratch &&
    !record.worktree &&
    typeof host.deps.projects.find === 'function' &&
    (await folderGone(record.projectPath, host.deps.platform))
  ) {
    throw new HostError('not_found', t('project.notExist', { path: record.projectPath }))
  }
  if (!options?.skipAgentEnabledCheck) {
    host.assertRegisteredOrPreSendRescuable(sessionId)
    if (!host.deps.agents.has(record.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: record.agentId }))
    }
    host.deps.agents.assertEnabled(record.agentId)
  }

  const prevArchivedAt = target.archivedAt
  const prevAutoArchived = target.autoArchived ? { ...target.autoArchived } : undefined
  const prevUnarchivedAt = target.unarchivedAt
  const prevLeftSubSessions = target.leftSubSessions ? [...target.leftSubSessions] : undefined

  await host.unarchive(sessionId)
  try {
    return await deliver()
  } catch (error) {
    if (host.has(target.id) && prevArchivedAt !== undefined) {
      target.archivedAt = prevArchivedAt
      if (prevAutoArchived) target.autoArchived = prevAutoArchived
      else delete target.autoArchived
      if (prevUnarchivedAt !== undefined) target.unarchivedAt = prevUnarchivedAt
      else delete target.unarchivedAt
      if (prevLeftSubSessions) target.leftSubSessions = prevLeftSubSessions
      host.syncRecordWaitingDecision(target)
      host.syncSessionBusy(target.id)
      host.syncSessionIndex(target)
      host.deps.projects.refreshActivity?.()
      host.saveRecord(target.id)
      host.deps.agentInbox?.setSessionArchived?.(
        [target.id, ...host.descendants(target.id).map((item) => item.id)],
        true,
      )
    }
    throw error
  }
}
