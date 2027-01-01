// The worktrees of a Bot's work: state, delivery and removal.

import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import { botDeliveryOver } from '@shared/bot-delivery'
import {
  type BotWorkDeliveryOp,
  type BotWorkDeliveryAnswer,
  isWorkingSessionStatus,
} from '@shared/bots'
import {
  type BotDeliveryReport,
  deliveryNextText,
  checksPassed,
  CHECKS_FAILED_TEXT,
  deliveryFromReport,
  deliverySynced,
  refusedDiscard,
  DeliveryGoesOnError,
} from '../bots/delivery'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { WorktreeKeptRepository } from '@shared/git'
import { pathKey } from '../paths'
import type { WorktreeInspection } from '../worktrees/api'
import { worktreeUnsettled, type WorktreeUnsettled } from '../worktrees/held-work'
import type { PrepareState } from '../worktrees/manager'
import type { SessionRecord } from '../storage'
import { turnIsLater } from './last-turn-reasons'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { hasActiveWorktree } from './worktree-records'
import type { SessionWorktrees } from './session-worktrees'
import type { SessionRestarts } from './restarts'

/** What it needs of the session manager. */
export interface BotWorktreesHost {
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly deps: SessionManagerDeps
  readonly now: () => number
  readonly worktrees: SessionWorktrees
  readonly preparing: Map<string, Exclude<PrepareState, { state: 'ready' }>>
  readonly missingWorktrees: Set<string>
  readonly keptWorktrees: Map<string, WorktreeKeptRepository[]>
  readonly restarts: SessionRestarts
  recordOf(sessionId: string): SessionRecord
  saveRecord(sessionId: string): void
  removeBotWorktree(
    sessionId: string,
    why: 'merged' | 'discarded',
    options?: {
      /** Whether the work is still as it was when its cleanup was asked for. */
      stillWanted?: () => boolean
      /** When the turn to clean up after ended. */
      turnEndedAt?: number
      /** The work ended by then, so a turn started later is not the one to clean up after. */
      workEndedAt?: number
      /** Says in the session why its worktree stays, also when the change is just not merged yet. */
      explain?: boolean
      /** Called when the worktree could not be looked at, which says nothing of what it holds. */
      onUnread?: () => void
      /** What the user was shown before discarding; without it only what holds nothing goes. */
      expected?: WorktreeInspection
    },
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'>
  holdReason(
    live: Live,
    options?: { ignorePromptSubmitHold?: boolean; ignoreScheduledHold?: boolean },
  ): string | null
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  worktreeActiveHold(
    worktreePath: string,
    primarySessionId: string,
  ): { sessionId: string; reason: string } | null
  addBotNotice(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
    options?: { once?: true },
  ): Promise<void>
}

/** Says what is in a Bot work's worktree and when it can go. */
export class BotWorktrees {
  /** What each session was already told about a worktree kept, by path and reason. */
  private readonly keptWorktreesTold = new Map<string, Set<string>>()

  constructor(private readonly host: BotWorktreesHost) {}

  /**
   * Whether a local session currently owns an active Git worktree ('active'), previously owned
   * one that was removed ('removed'), ran in place without a worktree ('none'), or does not exist.
   */
  worktreeState(sessionId: string): 'active' | 'removed' | 'none' | null {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (!record) return null
    const worktree = record.worktree
    if (!worktree || worktree.path === '') return 'none'
    return worktree.removed === undefined ? 'active' : 'removed'
  }

  /**
   * The change a Bot work session made in its worktree: the branch it merges into, without the
   * remote's name, and the lines and files it changes against it; null without a worktree.
   */
  async botWorkChange(sessionId: string): Promise<{
    base: string | null
    added: number | null
    removed: number | null
    files: number | null
    uncommitted: number | null
  } | null> {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || worktree.removed !== undefined) return null
    const git = this.host.deps.git()
    const cwd = worktree.cwd ?? worktree.path
    let base = normalizeWorktreeBaseBranch(worktree.base)
    if (!git || (worktree.repositories && worktree.repositories.length > 0)) {
      return { base, added: null, removed: null, files: null, uncommitted: null }
    }
    try {
      const status = await git.status(cwd)
      const remote = status.remote?.name
      base = normalizeWorktreeBaseBranch(worktree.base, remote)
      const context = await git.pullRequestContext(cwd, worktree.base, {
        preferLocalBase: true,
        ...(worktree.baseOid ? { baseOid: worktree.baseOid } : {}),
      })
      let added = 0
      let removed = 0
      for (const file of context.files) {
        added += file.insertions ?? 0
        removed += file.deletions ?? 0
      }
      const { staged, unstaged, untracked, conflicted } = status.changes
      return {
        base,
        added,
        removed,
        files: context.files.length,
        uncommitted: status.stale ? null : staged + unstaged + untracked + conflicted,
      }
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not read the change of ${sessionId}: ${(error as Error).message}`,
      )
      return { base, added: null, removed: null, files: null, uncommitted: null }
    }
  }

  /** Whether the session is Bot work another computer sent, whose home keeps the Bot. */
  isRemoteBotWork(sessionId: string): boolean {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    return record?.origin === 'bot_work' && typeof record.bot?.homeHostId === 'string'
  }

  /**
   * `report_delivery` from Bot work another computer sent: kept on the session for its home to
   * read, with what the home last said of the user's answers; returns what the session does next.
   */
  async reportRemoteBotDelivery(sessionId: string, report: BotDeliveryReport): Promise<string> {
    const record = this.host.recordOf(sessionId)
    if (!this.isRemoteBotWork(sessionId)) {
      throw new HostError('forbidden', 'Only Bot work from another computer reports here.')
    }
    if (!hasActiveWorktree(record.worktree)) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    const previous = record.botDelivery
    if (previous?.choice === 'discard' || previous?.cleanedAt !== undefined) {
      return deliveryNextText(previous)
    }
    if (!checksPassed(report)) return CHECKS_FAILED_TEXT
    const change = await this.botWorkChange(sessionId)
    const delivery = deliveryFromReport(
      previous,
      report,
      change,
      this.host.now(),
      normalizeWorktreeBaseBranch(record.worktree?.base),
    )
    record.botDelivery = delivery
    this.host.saveRecord(sessionId)
    return deliveryNextText(delivery)
  }

  /**
   * What the Bot's home computer asks of the delivery of work it sent here; only that computer
   * may, and only for its own work.
   */
  async botWorkDelivery(
    sessionId: string,
    op: BotWorkDeliveryOp,
    callerId: string | null,
  ): Promise<BotWorkDeliveryAnswer> {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'bot_work' ||
      typeof record.bot?.homeHostId !== 'string' ||
      callerId === null ||
      record.bot.homeHostId !== callerId
    ) {
      throw new HostError('forbidden', 'Only the Bot’s home computer reaches the work it sent.')
    }
    if (op.op === 'read') return { delivery: record.botDelivery ?? null }
    if (op.op === 'sync') {
      // The home's answers win; what the session reported stays as it reported it.
      record.botDelivery = deliverySynced(record.botDelivery, op.delivery)
      this.host.saveRecord(sessionId)
      return {}
    }
    if (op.op === 'recheck_gone') {
      const outcome = await this.recheckExternallyRemovedBotWorktree(sessionId, {
        ...(op.turnEndedAt !== undefined ? { turnEndedAt: op.turnEndedAt } : {}),
        beforeInspect: async () => {
          await this.host.deps
            .git()
            ?.fetch(record.projectPath)
            .catch(() => {})
        },
      })
      return { result: outcome }
    }
    // A merge done on the remote shows once the project's remote is fetched.
    if (op.why === 'merged')
      await this.host.deps
        .git()
        ?.fetch(record.projectPath)
        .catch(() => {})
    else if (
      record.botDelivery?.passedAt !== undefined &&
      record.botDelivery.passedInChat !== true
    ) {
      return refusedDiscard(new DeliveryGoesOnError('reworked'))
    }
    const outcome = await this.host
      .removeBotWorktree(sessionId, op.why, {
        ...(op.turnEndedAt !== undefined ? { turnEndedAt: op.turnEndedAt } : {}),
        ...(op.explain ? { explain: true } : {}),
        ...(op.expected ? { expected: op.expected } : {}),
      })
      .catch(refusedDiscard)
    if (typeof outcome === 'object') return outcome
    return outcome === 'merged_kept' ? { result: 'kept', merged: true } : { result: outcome }
  }

  hasPlannedContinue(record: SessionRecord | undefined): boolean {
    return (
      record?.lastTurn?.reason === 'limit' &&
      typeof record.lastTurn.continuesAt === 'number' &&
      Number.isFinite(record.lastTurn.continuesAt)
    )
  }

  /** 返回会话当前阻止空闲释放或自动清理的持有原因（如 background/scheduled/turn）；无持有时返回 null。 */
  sessionHoldReason(sessionId: string): string | null {
    const live = this.host.live.get(sessionId)
    if (live) {
      const reason = this.activeSessionHoldReason(live)
      if (reason !== null) return reason
    }
    return this.hasPlannedContinue(live?.record ?? this.host.records.get(sessionId))
      ? 'limit-continue'
      : null
  }

  /** Returns the active hold reason preventing automatic worktree cleanup, or null when idle. */
  activeSessionHoldReason(live: Live): string | null {
    const held = this.host.holdReason(live)
    if (held !== null) {
      // A failed session with no running turn, attach, background work, subagents, or active Bot
      // request is no longer active and must not block undelivered worktree cleanup.
      if (held !== 'failed') return held
      if (live.turn || live.agentTurn) return 'turn'
      if (live.record.goal?.status === 'active') return 'goal'
      if (live.opening || live.attaching) return 'attach'
      if (live.detaching) return 'detach'
      if (live.background || live.thread.session.waitingBackground === true) return 'background'
      if (live.scheduled > 0) return 'scheduled'
      const [first] = this.host.workingSubagents(live)
      if (first) return first.waiting ? 'subagent waiting' : 'subagent'
      if (live.record.origin === 'bot_work' && this.host.deps.botWorkHasActiveRequest?.(live.id)) {
        return 'bot work'
      }
    }
    if (live.thread.session.waitingBackground === true) return 'background'
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') return 'scheduled'
      return 'background'
    }
    return null
  }

  /** Read-only check for whether a Bot worktree is cleanly merged with no uncommitted edits. */
  async isBotWorktreeMerged(sessionId: string): Promise<boolean> {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || !this.host.deps.worktrees) return false
    if (worktree.removed !== undefined) return false
    const state = await this.host.worktrees.inspectWorktree(sessionId)
    return worktreeUnsettled(state) === null
  }

  markBotWorktreeGone(worktreePath: string, removed: 'branch' | 'worktree' = 'branch'): void {
    const key = pathKey(worktreePath, this.host.deps.platform)
    this.host.preparing.delete(key)
    this.host.missingWorktrees.delete(key)
    this.host.keptWorktrees.delete(key)
    this.host.worktrees.markWorktree(worktreePath, (item) => {
      item.removed = removed
      delete item.pending
    })
  }

  /**
   * Non-destructively checks whether a Bot worktree was already deleted externally with all
   * commits merged or its branch deleted. Never removes files or branches on disk, skips git/fetch
   * when the folder is still on disk, and never treats unmounted/unreachable paths as removed.
   */
  async recheckExternallyRemovedBotWorktree(
    sessionId: string,
    options: {
      turnEndedAt?: number
      workEndedAt?: number
      beforeInspect?: () => Promise<void>
    } = {},
  ): Promise<'gone' | 'kept'> {
    const record = this.host.live.get(sessionId)?.record ?? this.host.records.get(sessionId)
    const worktree = record?.worktree
    if (!worktree || worktree.path === '' || !this.host.deps.worktrees) return 'kept'
    if (record.externalWorktree === true || worktree.externalWorktree === true) return 'kept'
    if (worktree.removed !== undefined) return 'gone'
    const { lastTurn } = this.host.live.get(sessionId)?.record ?? record
    if (turnIsLater(lastTurn, options)) return 'kept'
    if (this.host.worktreeActiveHold(worktree.path, sessionId) !== null) return 'kept'
    const checked = await this.host.worktrees.checkExternallyRemoved(
      sessionId,
      record,
      worktree,
      options.beforeInspect,
    )
    if (!checked.gone) return 'kept'
    this.markBotWorktreeGone(worktree.path, checked.branchExists ? 'worktree' : 'branch')
    return 'gone'
  }

  /** The session's latest turn, running or ended, to tell later whether another one started. */
  turnMark(sessionId: string): string | number | null {
    const live = this.host.live.get(sessionId)
    if (live?.turn && !live.turn.ended) return live.turn.turnId
    return (live?.record ?? this.host.records.get(sessionId))?.lastTurn?.endedAt ?? null
  }

  /** Whether the session works, or will by itself, on something sent since `mark`. */
  wentOnSince(sessionId: string, mark: string | number | null): boolean {
    if (this.turnMark(sessionId) !== mark) return true
    const live = this.host.live.get(sessionId)
    if (!live) return false
    const { status, queue, queuePaused } = live.thread.session
    return (
      live.turn !== null ||
      live.heldFirst !== null ||
      isWorkingSessionStatus(status) ||
      this.host.restarts.goesOnAfterRestart(live) ||
      (queue.length > 0 && !queuePaused)
    )
  }

  /** The user sent on a Bot's work session of another computer, whose home reads it from here. */
  noteUserResumed(sessionId: string, at: number): void {
    if (!this.isRemoteBotWork(sessionId)) return
    const record = this.host.recordOf(sessionId)
    record.botResumedAt = Math.max(at, (record.botResumedAt ?? 0) + 1)
    // A change already merged or thrown away is not the one the work goes on to make.
    if (record.botDelivery && botDeliveryOver(record.botDelivery)) delete record.botDelivery
    this.host.saveRecord(sessionId)
  }

  /**
   * Says once in the session why its worktree was not cleaned up. The thread is asked too, since a
   * restart forgets what was said.
   */
  async tellWorktreeKept(
    sessionId: string,
    worktreePath: string,
    reason: WorktreeUnsettled | 'turn',
  ): Promise<void> {
    const key = `${pathKey(worktreePath, this.host.deps.platform)}\0${reason}`
    const told = this.keptWorktreesTold.get(sessionId) ?? new Set<string>()
    if (told.has(key)) return
    told.add(key)
    this.keptWorktreesTold.set(sessionId, told)
    const title = t('notice.worktreeKept.title')
    const description = t(`notice.worktreeKept.${reason}`, { path: worktreePath })
    await this.host.addBotNotice(
      sessionId,
      { severity: 'info', title, description },
      { once: true },
    )
  }
}
