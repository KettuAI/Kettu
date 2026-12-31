// What keeps an idle agent running, and when it may stop.

import type { ContextBreakdown } from '@shared/agent-host'
import { type AgentId, type SessionStatus, harnessOf } from '@shared/thread'
import type { SideTurnSteerHandle } from '../connection'
import { missedCache } from '../idle-release'
import type { SessionRecord } from '../storage'
import type { SideChatQueue } from '../side-chat'
import type { RequestCache } from '../session-updates'
import type { IdleCompacts } from './idle-compact'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { ACCOUNT_CHANGED_REASON, PER_SESSION_IDLE_HARNESSES } from './constants'
import { cacheExpiresAt } from './usage-values'
import type { ToolReminders } from './tool-reminders'
import type { UserActions } from './user-actions'

/** What it needs of the session manager. */
export interface IdleHoldsHost {
  readonly historyEdits: Map<string, Promise<void>>
  readonly branchSwitches: Map<string, Promise<void>>
  readonly turnUndos: Map<string, Promise<void>>
  readonly contextRuns: Map<string, Promise<ContextBreakdown | null>>
  readonly sideRuns: Map<
    string,
    {
      controller: AbortController
      entryId: string
      agentId: AgentId
      model: string | null
      effort: string | null
      fast: boolean | null
      steerHandle: SideTurnSteerHandle | null
      pendingSteers: Set<Promise<unknown>>
    }
  >
  readonly sideQueues: SideChatQueue
  readonly deps: SessionManagerDeps
  readonly reportsOwed: Map<string, number>
  readonly userActions: UserActions
  readonly releasing: Map<string, Promise<void>>
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly idleCompacts: IdleCompacts
  readonly toolReminders: ToolReminders
  readonly idleReleased: Set<string>
  waitsForWorktreeSetup(live: Live): boolean
  nonDecisionWaitingCount(live: Live, now?: number): number
  hasOpenProblemReport(live: Live): boolean
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  workPending(record: SessionRecord, status: SessionStatus): boolean
  stopped(): boolean
  inFront(sessionId: string): boolean
  release(live: Live, why: string): void
  refreshRelease(from: Live): void
}

/** Says why a session needs its agent, and stops the ones past the limit. */
export class IdleHolds {
  /** A look at the idle limit is due once the current work is done. */
  private limitCheck = false

  constructor(private readonly host: IdleHoldsHost) {}

  holdReason(
    live: Live,
    options?: { ignorePromptSubmitHold?: boolean; ignoreScheduledHold?: boolean },
  ): string | null {
    const { status } = live.thread.session
    if (status !== 'ready' && status !== 'closed') return status
    if (live.turn || live.agentTurn) return 'turn'
    if (live.record.goal?.status === 'active') return 'goal'
    // 保护待发首条消息及工作树初始化阶段，防止内存高压（limit: 0）下在首轮发出前被提前驱逐。
    if (
      live.first ||
      live.heldFirst ||
      (!options?.ignorePromptSubmitHold && live.promptSubmitHolds > 0) ||
      this.host.waitsForWorktreeSetup(live)
    ) {
      return 'first prompt'
    }
    if (live.opening || live.attaching) return 'attach'
    if (live.detaching) return 'detach'
    if (live.restart) return 'restart'
    if (live.deliveringInterSession || live.interSessionTimer !== null) return 'inter-session'
    if (live.rewinding || this.host.historyEdits.has(live.id)) return 'rewind'
    if (live.handoff) return 'handoff'
    if (live.switchingBranch || this.host.branchSwitches.has(live.id)) return 'branch'
    if (this.host.turnUndos.has(live.id)) return 'turn undo'
    if (live.unloadedStoredRetry) return 'unsaved thread'
    if (live.background || live.thread.session.waitingBackground === true) return 'background'
    if (!options?.ignoreScheduledHold && live.scheduled > 0) return 'scheduled'
    // Non-blocking decision cards survive idle release; only blocking or other waits hold the agent.
    if (this.host.nonDecisionWaitingCount(live) > 0) return 'waiting'
    // 未发送的 problem_report 草稿卡同样保活会话，避免用户切走后丢失草稿。
    if (this.host.hasOpenProblemReport(live)) return 'problem report'
    if (this.host.contextRuns.has(live.id)) return 'context'
    if (live.proactiveCompact) return 'compact'
    if (this.host.sideRuns.has(live.id) || this.host.sideQueues.has(live.id)) return 'side question'
    const [first] = this.host.workingSubagents(live)
    if (first) return first.waiting ? 'subagent waiting' : 'subagent'
    if (this.host.deps.botMainHasActiveWork?.(live.id)) return 'bot work'
    if (
      (live.record.origin === 'bot_work' || live.record.origin === 'routine') &&
      this.host.deps.botWorkHasActiveRequest?.(live.id)
    ) {
      return 'bot work'
    }
    if (
      live.record.origin === 'routine' &&
      this.host.deps.routine?.current?.isRunActive?.(live.id)
    ) {
      return 'routine'
    }
    if (this.host.workPending(live.record, status)) return 'bot work'
    if (this.host.reportsOwed.has(live.id)) return 'report'
    if (this.host.deps.workflowStepActive?.(live.id)) return 'workflow step'
    return null
  }

  holdsAgent(
    live: Live,
    options?: { ignorePromptSubmitHold?: boolean; ignoreScheduledHold?: boolean },
  ): boolean {
    return this.holdReason(live, options) !== null || this.host.userActions.has(live.id)
  }

  /** Whether an idle scheduled timer must not block an Antigravity account-switch reconnect. */
  ignoresScheduledHoldForAccountSwitch(live: Live): boolean {
    return (
      live.releaseAfterIdle === ACCOUNT_CHANGED_REASON &&
      harnessOf(live.record.agentId) === 'antigravity'
    )
  }

  /** Its version lost the cache on resumes, so it keeps its agent until the cache expires. */
  cacheGuarded(live: Live): boolean {
    const idle = this.host.deps.idleRelease
    if (!idle || idle.memoryState() === 'critical') return false
    return idle.guard.holds(live.harnessVersion)
  }

  /** A per-session CLI session whose agent runs and is idle, which the idle limit counts. */
  private idleProcess(live: Live): boolean {
    return (
      live.record.origin !== 'subagent' &&
      PER_SESSION_IDLE_HARNESSES.has(harnessOf(live.record.agentId)) &&
      live.saved &&
      !live.prepared &&
      !live.closing &&
      !this.host.releasing.has(live.id) &&
      live.connection !== null &&
      live.thread.session.status === 'ready' &&
      !this.holdsAgent(live)
    )
  }

  checkIdleLimitSoon(): void {
    if (this.limitCheck) return
    this.limitCheck = true
    queueMicrotask(() => {
      this.limitCheck = false
      this.checkIdleLimit()
    })
  }

  /**
   * Over the rule's limit, the least recently used idle sessions let their agent go: those out of
   * view by when they left it or went idle, then those in view by how long they have been idle.
   */
  private checkIdleLimit(): void {
    const limit = this.host.deps.idleRelease?.rule()?.limit
    if (limit === null || limit === undefined || this.host.stopped()) return
    const idle = [...this.host.live.values()].filter((live) => this.idleProcess(live))
    let over = idle.length - limit
    if (over <= 0) return
    const now = this.host.now()
    const order = (live: Live): [number, number] =>
      this.host.inFront(live.id)
        ? [1, live.idleSince ?? now]
        : [0, Math.max(live.idleSince ?? now, live.hiddenSince ?? now)]
    idle.sort((a, b) => {
      const [frontA, atA] = order(a)
      const [frontB, atB] = order(b)
      return frontA - frontB || atA - atB
    })
    for (const live of idle) {
      if (over <= 0) break
      if (
        harnessOf(live.record.agentId) === 'claude-code' &&
        this.cacheGuarded(live) &&
        (cacheExpiresAt(live) ?? 0) > now
      ) {
        continue
      }
      over--
      this.host.release(live, 'over limit')
    }
  }

  /** The idle rule, the memory state or a fallback changed: every idle session is armed again. */
  idleRulesChanged(): void {
    for (const live of this.host.live.values()) {
      if (live.record.origin !== 'subagent') this.host.refreshRelease(live)
    }
    // One whose agent was let go keeps the time it had.
    for (const id of this.host.idleCompacts.ids()) {
      if (!this.host.live.has(id)) this.host.idleCompacts.schedule(id)
    }
  }

  /** Keeps idle-release memory polling active only while at least one local session has a connection. */
  syncIdleRelease(): void {
    const idle = this.host.deps.idleRelease
    if (!idle) return
    for (const live of this.host.live.values()) {
      if (live.connection !== null) {
        idle.setActive(true)
        return
      }
    }
    idle.setActive(false)
  }

  /**
   * Notes the harness version a session attached on, and for a resume within its prompt cache's
   * lifetime, that its first request is to say how much of the cache it read.
   */
  attachedOn(live: Live, version: string | undefined, resumed: boolean): void {
    if (resumed) this.host.toolReminders.mark(live, 'resume')
    live.resumeRead = null
    if (version === undefined) return
    live.harnessVersion = version
    const idle = this.host.deps.idleRelease
    if (!idle) return
    if (idle.guard.seen(live.record.agentId, version)) {
      this.host.deps.diagnostics.log(
        'info',
        `Claude Code is now ${version}: the cache fallback ended`,
      )
      idle.notify()
    }
    // A session the quit let go, not an idle release, says nothing about releasing: across runs
    // the agent may start with other servers and instructions.
    const released = this.host.idleReleased.delete(live.id)
    const usage = live.thread.session.usage
    const cache = usage?.cache
    if (!resumed || !released || !cache || !usage.used) return
    const expiresAt = cacheExpiresAt(live)
    if (expiresAt !== null && expiresAt > this.host.now()) {
      live.resumeRead = { before: usage.used, lastRequestAt: cache.lastRequestAt, expiresAt }
    }
  }

  /**
   * The first request after a resume within the cache's lifetime: one that read under half the
   * context the session had is a miss, and two in a row on a version put it in fallback.
   */
  checkResumeRead(live: Live, cache: RequestCache | undefined): void {
    const check = live.resumeRead
    live.resumeRead = null
    const idle = this.host.deps.idleRelease
    const version = live.harnessVersion
    if (!check || !cache || !idle || version === null) return
    const now = this.host.now()
    if (now >= check.expiresAt) return
    const missed = missedCache({ before: check.before, ...cache })
    this.host.deps.diagnostics.event(
      live.record.agentId,
      missed ? 'cache missed after resume' : 'cache read after resume',
      `${live.id}: Claude Code ${version}, ${Math.round((now - check.lastRequestAt) / 1000)} s ` +
        `after the last request, read ${cache.read} and wrote ${cache.written} tokens of ` +
        `${check.before} before`,
    )
    idle.guard.noteRead(
      live.record.agentId,
      live.record.provider?.providerId ?? null,
      version,
      missed,
    )
    if (!idle.guard.resumed(version, missed)) return
    this.host.deps.diagnostics.log(
      'warn',
      `Claude Code ${version} lost the prompt cache on two resumes in a row: its idle sessions ` +
        'keep their agent until the cache expires',
    )
    idle.notify()
  }
}
