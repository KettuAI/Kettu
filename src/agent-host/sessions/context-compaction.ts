// Compacting the context: by itself, while idle and when it overflows.

import { randomUUID } from 'node:crypto'
import type { HarnessId } from '@shared/agents'
import { antigravityAutoCompactThreshold } from '@shared/settings'
import {
  type Patch,
  type UserContent,
  type InterSessionKind,
  type SessionView,
  harnessOf,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { agentError } from '../agent-manager/errors'
import type { AgentConnection, PromptResult } from '../connection'
import {
  effectiveAgyContextUsage,
  shouldTriggerAgyAutoCompact,
  recordAgyAutoCompactAttempt,
} from '../acp/agy-compact'
import { backgroundCompactionEndPatches, cancelProactiveCompactRun } from './outside-tail'
import { supportsCompactCommand } from '../context-overflow'
import type { SessionRecord } from '../storage'
import type { BackgroundCompactTrigger, BackgroundCompactOutcome } from './compact-usage'
import {
  type IdleCompacts,
  type IdleCompactPolicy,
  resolveIdleCompactPolicy,
  idleCompactPlan,
  IDLE_COMPACT_MIN_LEFT_MS,
} from './idle-compact'
import { isUncontinuedOneOff } from './one-off'
import { recordRows } from '../usage/record'
import { type Live, type Turn, type ProactiveCompactRun, resetWaitSegment } from './live'
import type { SessionManagerDeps } from './deps'
import { contextOverflowNotice } from './notices'
import { usageModelOf, knownUsed } from './usage-values'
import type { Suggestions } from './suggestions'
import type { ContextUsage } from './context-usage'

/** What it needs of the session manager. */
export interface ContextCompactionHost {
  readonly deps: SessionManagerDeps
  readonly idleCompacts: IdleCompacts
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly now: () => number
  readonly suggestions: Suggestions
  readonly contextUsage: ContextUsage
  stopped(): boolean
  waitsForWorktree(live: Live): boolean
  canStartBackgroundCompact(live: Live): boolean
  holdReason(
    live: Live,
    options?: { ignorePromptSubmitHold?: boolean; ignoreScheduledHold?: boolean },
  ): string | null
  isArchived(record: SessionRecord): boolean
  waitingCountOf(live: Live, now?: number): number
  recordOf(sessionId: string): SessionRecord
  mayAttachUnasked(record: SessionRecord): boolean
  attachable(live: Live | undefined): boolean
  revive(sessionId: string): Promise<Live>
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
  refreshRelease(from: Live): void
  isLiveCurrent(sessionId: string, live: Live): boolean
  persist(live: Live): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  usesTailBaseline(harness: HarnessId): boolean
  noteOutsideTail(record: SessionRecord): Promise<void>
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  openTurn(
    live: Live,
    now: number,
    content: UserContent[],
    entryId: string | null,
    portId: string | null,
    byAgent: boolean,
    interSession?: false | InterSessionKind,
    recoverGoneWorktree?: boolean,
    retryNoticeId?: string | null,
  ): Turn
  runTurn(live: Live, turn: Turn): Promise<void>
  nextId(live: Live, prefix?: string): string
  emitWaitingTurnEnd(live: Live, turn: Turn, now: number): void
  steerUntilTurnEnds(
    turn: Turn,
    sent: Promise<'injected' | 'promptRequired'>,
  ): Promise<'injected' | 'promptRequired'>
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
}

/** Compacts a session before its context runs out. */
export class ContextCompaction {
  /** Sessions looked at for such a compaction right now, their agent attaching perhaps. */
  private readonly idleCompactChecks = new Set<string>()

  constructor(private readonly host: ContextCompactionHost) {}

  /** Whether Kettu may run an automatic `/compact` turn to recover from context overflow. */
  canAutoCompact(live: Live): boolean {
    if (
      this.host.stopped() ||
      live.closing ||
      live.removing ||
      live.record.origin === 'subagent' ||
      live.record.rewound !== undefined ||
      live.contextOverflowCompactTried ||
      this.host.waitsForWorktree(live)
    ) {
      return false
    }
    const { agentId } = live.record
    if (!this.host.deps.agents.has(agentId) || this.host.deps.agents.isDisabled(agentId))
      return false
    if (live.connection?.supportsCompact === false) return false
    const version = this.host.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Whether the session's agent supports `/compact` at all, for actionable overflow guidance. */
  agentSupportsCompact(live: Live): boolean {
    if (live.connection?.supportsCompact === false) return false
    const { agentId } = live.record
    const version = this.host.deps.agents.has(agentId)
      ? (this.host.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion)
      : live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Triggers a post-turn threshold `/compact` for Antigravity if all gates and guards pass. */
  maybeStartProactiveAgyAutoCompact(live: Live): boolean {
    if (harnessOf(live.record.agentId) !== 'antigravity') return false
    const thresholdPercent = antigravityAutoCompactThreshold(this.host.deps.settings())
    if (thresholdPercent === null) return false
    if (!this.host.canStartBackgroundCompact(live)) return false
    const usage = effectiveAgyContextUsage(
      live.thread.session.usage,
      live.thread.session.context?.breakdown,
    )
    if (!shouldTriggerAgyAutoCompact(live.agyAutoCompact, usage, { thresholdPercent }) || !usage) {
      return false
    }
    const state = live.agyAutoCompact
    const turnCount = state.cleanTurnCount
    state.eligibleTurn = null
    this.startBackgroundCompact(
      live,
      'threshold',
      `Threshold Antigravity /compact (${usage.used}/${usage.size})`,
      {
        settled: (outcome) =>
          recordAgyAutoCompactAttempt(live.agyAutoCompact, {
            turnCount,
            outcome,
            preUsage: usage,
            postUsage: effectiveAgyContextUsage(
              live.thread.session.usage,
              live.thread.session.context?.breakdown,
            ),
            thresholdPercent: antigravityAutoCompactThreshold(this.host.deps.settings()),
          }),
      },
    )
    return true
  }

  // The user's setting: an idle session is compacted once, just before its prompt cache expires.

  idleCompactOn(): boolean {
    return !this.host.stopped() && this.host.deps.settings().idleSessions?.compact === true
  }

  idleCompactPolicy(): IdleCompactPolicy {
    return resolveIdleCompactPolicy(this.host.deps.settings().idleSessions)
  }

  /** Sets the time an idle session is looked at, by its context and cache as they are now. */
  scheduleIdleCompact(live: Live): void {
    if (!this.host.idleCompacts.has(live.id)) return
    this.host.idleCompacts.schedule(live.id, {
      agentId: live.record.agentId,
      usage: live.thread.session.usage,
    })
  }

  /** Something that kept the session from being compacted is gone, and there may still be time. */
  rescheduleIdleCompact(sessionId: string): void {
    const live = this.host.live.get(sessionId)
    if (!live) this.host.idleCompacts.schedule(sessionId)
    else if (this.host.holdReason(live) === null) this.scheduleIdleCompact(live)
  }

  /** What rules a compaction out whether or not the session's agent runs. */
  private mayIdleCompact(sessionId: string): boolean {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    return (
      record !== undefined &&
      this.idleCompactOn() &&
      this.host.idleCompacts.has(sessionId) &&
      !this.host.isArchived(record) &&
      !isUncontinuedOneOff(record) &&
      (record.queue?.length ?? 0) === 0 &&
      (record.draftedOn?.length ?? 0) === 0
    )
  }

  /** The session's cache is about to expire: compacts it if it is idle and nothing speaks against. */
  async idleCompactDue(sessionId: string): Promise<void> {
    if (this.idleCompactChecks.has(sessionId) || !this.mayIdleCompact(sessionId)) return
    this.idleCompactChecks.add(sessionId)
    try {
      const live = this.host.live.get(sessionId)?.connection
        ? this.host.live.get(sessionId)!
        : await this.attachForIdleCompact(sessionId)
      if (!live || !this.mayIdleCompact(sessionId)) return
      const { agentId } = live.record
      const usage = live.thread.session.usage
      const plan = idleCompactPlan(agentId, usage, this.idleCompactPolicy())
      const now = this.host.now()
      // The computer may have slept past it, which leaves no cache to read.
      if (!usage || !plan || plan.expiresAt - now < IDLE_COMPACT_MIN_LEFT_MS) return
      if (now < plan.due) {
        this.scheduleIdleCompact(live)
        return
      }
      if (
        this.host.holdReason(live) !== null ||
        this.host.waitingCountOf(live) > 0 ||
        this.host.suggestions.nearPlanLimit(live) ||
        !this.host.canStartBackgroundCompact(live)
      ) {
        return
      }
      this.host.idleCompacts.disarm(sessionId)
      // What the next request reads is the summary, which says nothing about the resume.
      live.resumeRead = null
      const { untold } = live
      this.startBackgroundCompact(live, 'idle', `Idle /compact (${usage.used}/${usage.size})`, {
        settled: (outcome, result) => {
          if (result) this.recordIdleCompactUsage(live, result)
          // What was still to be told came with its count, or is lost with it.
          const counts = result && [result.tokens, ...result.models.map((model) => model.tokens)]
          const told = counts ? counts.some((count) => count?.total) : outcome === 'failed'
          if (told && live.untold === untold) live.untold = undefined
          if (outcome === 'succeeded') this.host.contextUsage.refreshContext(live, 0, true)
        },
      })
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not look at idle session ${sessionId} to compact it: ${agentError(error).message}`,
      )
    } finally {
      this.idleCompactChecks.delete(sessionId)
    }
  }

  /**
   * Brings back a session whose agent was let go, only when the latest resume like it read the
   * cache: otherwise the compaction would write the whole context again, which it is to save.
   */
  private async attachForIdleCompact(sessionId: string): Promise<Live | null> {
    const idle = this.host.deps.idleRelease
    const record = this.host.recordOf(sessionId)
    const providerId = record.provider?.providerId ?? null
    const confirmed = (): boolean => idle?.guard.confirmed(record.agentId, providerId) === true
    const memory = idle?.memoryState()
    if (memory === 'tight' || memory === 'critical') return null
    if (!confirmed() || !this.host.mayAttachUnasked(record)) return null
    if (!this.host.attachable(this.host.live.get(sessionId))) return null
    const live = await this.host.revive(sessionId)
    if (!this.mayIdleCompact(sessionId) || !this.host.attachable(live)) return null
    await this.host.attachClosed(live)
    // The agent may have been updated since.
    return confirmed() ? live : null
  }

  /** Counts what a compaction of an idle session used, which no turn does. */
  private recordIdleCompactUsage(live: Live, { tokens, models }: PromptResult): void {
    if (!this.host.deps.usage || (!tokens && models.length === 0)) return
    this.host.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: live.record.agentId,
        project: live.record.projectPath,
        turnEntryId: `idle-compact-${randomUUID()}`,
        at: this.host.now(),
        tokens,
        models,
        model: usageModelOf(live.thread.session.config),
      }),
    )
  }

  /**
   * Sends an internal background `/compact` (post-turn threshold or idle cache-expiry) without
   * entering a user-visible `running` turn or emitting completion/error notifications. `settled`
   * hears how it went, once.
   */
  private startBackgroundCompact(
    live: Live,
    trigger: BackgroundCompactTrigger,
    label: string,
    { settled }: { settled(outcome: BackgroundCompactOutcome, result: PromptResult | null): void },
  ): void {
    const connection = live.connection
    const acpSessionId = live.record.acpSessionId
    if (!connection || connection.isClosed || acpSessionId === '') return
    this.host.suggestions.stopSuggesting(live.id)
    const failedCompactions = (): string[] =>
      live.thread.order.filter((id) => {
        const entry = live.thread.byId[id]
        return entry?.kind === 'compaction' && entry.status === 'failed'
      })
    const failedBefore = new Set(failedCompactions())
    const run: ProactiveCompactRun = {
      trigger,
      connection,
      acpSessionId,
      aborted: false,
      cancelling: false,
      entryIds: new Set(),
      promise: Promise.resolve(),
    }
    live.proactiveCompact = run
    live.backgroundCompactInFlight++
    this.host.refreshRelease(live)
    run.promise = (async () => {
      let outcome: BackgroundCompactOutcome = 'aborted'
      let result: PromptResult | null = null
      try {
        if (
          run.aborted ||
          this.host.stopped() ||
          live.closing ||
          live.removing ||
          live.connection !== connection ||
          connection.isClosed ||
          live.turn !== null
        ) {
          return
        }
        result = await connection.prompt(acpSessionId, [{ type: 'text', text: '/compact' }])
        const failed =
          [...run.entryIds].some((id) => {
            const entry = live.thread.byId[id]
            return entry?.kind === 'compaction' && ['failed', 'cancelled'].includes(entry.status)
          }) || failedCompactions().some((id) => !failedBefore.has(id))
        if (result.stopReason === 'end_turn' && !failed) {
          outcome = 'succeeded'
          this.host.deps.diagnostics.log('info', `${label} completed for session ${live.id}`)
          if (
            !run.aborted &&
            live.proactiveCompact === run &&
            !this.host.stopped() &&
            this.host.isLiveCurrent(live.id, live)
          ) {
            this.host.persist(live)
            this.host.checkpoint(live)
          }
        } else if (!run.aborted && result.stopReason !== 'cancelled') {
          outcome = 'failed'
          this.host.deps.diagnostics.log(
            'warn',
            `${label} did not complete for session ${live.id} (stopReason=${result.stopReason})`,
          )
        }
      } catch (error) {
        if (run.aborted || this.host.stopped() || live.closing || live.removing) return
        outcome = 'failed'
        this.host.deps.diagnostics.log(
          'warn',
          `${label} failed for session ${live.id}: ${agentError(error).message}`,
        )
      } finally {
        if (outcome !== 'succeeded') this.endBackgroundCompactions(live, run, outcome)
        if (
          result !== null &&
          !run.aborted &&
          !this.host.stopped() &&
          this.host.isLiveCurrent(live.id, live) &&
          this.host.usesTailBaseline(harnessOf(live.record.agentId))
        ) {
          await this.host.noteOutsideTail(live.record).catch(() => {})
        }
        settled(outcome, result)
        if (live.proactiveCompact === run) live.proactiveCompact = null
        live.backgroundCompactInFlight = Math.max(0, live.backgroundCompactInFlight - 1)
        if (!this.host.stopped() && this.host.live.get(live.id) === live && !live.closing) {
          this.host.refreshRelease(live)
        }
      }
    })()
  }

  /** Ends only the dividers belonging to `run` that did not finish, which no turn's end does. */
  endBackgroundCompactions(
    live: Live,
    run: ProactiveCompactRun,
    outcome: 'failed' | 'aborted',
  ): void {
    if (this.host.live.get(live.id) !== live) return
    const patches = backgroundCompactionEndPatches(live, run, outcome)
    if (patches.length > 0) this.host.emit(live, patches)
  }

  /** Synchronously signals an in-flight proactive `/compact` to abort and cancel upstream. */
  cancelProactiveCompact(live: Live): void {
    cancelProactiveCompactRun(live)
  }

  /** Whether the session has active background commands, timers, or running subagents. */
  hasRealBackgroundWork(live: Live): boolean {
    return (
      live.background ||
      live.scheduled > 0 ||
      this.host.workingSubagents(live).length > 0 ||
      (live.thread.session.background?.some((task) => task.status === 'running') ?? false)
    )
  }

  /** Starts a Kettu-initiated `/compact` turn to recover from context overflow. */
  startAutoCompact(live: Live, options: NonNullable<Turn['autoCompact']> = {}): void {
    live.contextOverflowCompactTried = true
    live.used = true
    live.userTurn = false
    live.channelTurn = false
    const now = this.host.now()
    const turn = this.host.openTurn(
      live,
      now,
      [{ type: 'text', text: '/compact' }],
      null,
      null,
      false,
      false,
    )
    turn.autoCompact = options
    void this.host.runTurn(live, turn)
  }

  /** Emits an actionable context-overflow notice once per overflow episode, reusing an id if given. */
  emitContextOverflowNotice(
    live: Live,
    options: {
      compactFailed: boolean
      detail?: string | null
      noticeId?: string | null
      retryable?: boolean
    },
  ): void {
    const agentName = this.host.deps.agents.name(live.record.agentId)
    const notice = contextOverflowNotice(agentName, {
      compactSupported: this.agentSupportsCompact(live),
      compactFailed: options.compactFailed,
      detail: options.detail,
      retryable: options.retryable === true,
    })
    const reuseId =
      options.noticeId && live.thread.byId[options.noticeId]?.kind === 'notice'
        ? options.noticeId
        : null
    if (!reuseId && live.contextOverflowNoticeShown) return
    live.contextOverflowNoticeShown = true
    this.host.emit(live, [
      reuseId
        ? {
            op: 'entry.update',
            id: reuseId,
            changes: {
              severity: 'error',
              ...notice,
            },
          }
        : {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.host.nextId(live),
              severity: 'error',
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
    ])
  }

  /**
   * Steers `/compact` into an open prompt waiting on background work before delivering queued
   * follow-ups when context has reached or exceeded 100%.
   */
  async steerAutoCompact(live: Live): Promise<'injected' | 'promptRequired'> {
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    if (!live.turn.settledByWait) {
      this.host.emitWaitingTurnEnd(live, live.turn, this.host.now())
    }
    let outcome: 'injected' | 'promptRequired'
    try {
      outcome = await this.host.steerUntilTurnEnds(
        live.turn,
        live.connection.steer(live.record.acpSessionId, [{ type: 'text', text: '/compact' }]),
      )
    } catch (error) {
      live.contextOverflowCompactTried = true
      throw error
    }
    if (outcome === 'promptRequired') return 'promptRequired'
    live.contextOverflowCompactTried = true
    const now = this.host.now()
    if (live.turn && !live.turn.ended) {
      resetWaitSegment(live.turn, now)
      live.turn.autoCompact = {}
    }
    live.interruptibleWaits.clear()
    this.host.suggestions.stopSuggesting(live.id)
    this.host.update(live, {
      waitingBackground: false,
      turnStartedAt: now,
      turnStartUsed: knownUsed(live.thread.session.usage),
      updatedAt: now,
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
    })
    this.host.persist(live)
    this.host.touch(live.id)
    return 'injected'
  }
}
