// Turns that a restart or an update cut off, and carrying them on.

import {
  type UpdateResumeSession,
  type UpdateResumeFile,
  normalizeUpdateResumeSessions,
} from '@shared/update-resume'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type {
  SessionStatus,
  SessionView,
  UserContent,
  FromSession,
  FromDevice,
  InterSessionKind,
  FromChannel,
  SessionInterrupted,
  SessionInterruptedReason,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import type { AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionWorktree } from '@shared/git'
import type { IdleReportController } from './idle-reports'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { RunningSessionsFile, RunningSessionSnapshot } from './running-file'
import type { RunningTurns } from './running-turns'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { UNUSABLE_STATES } from './constants'
import {
  isEligibleForUpdateAutoResume,
  isActiveUpdateAutoResume,
  updateAutoResumeConcurrency,
} from './update-auto-resume'
import { isFolder } from './worktree-records'
import { busyError } from './notices'
import { isRecoverable, interruptedResumePrompt, interruptedResumeFrom } from './resume'
import { canSend } from './agent-tasks'

/** What it needs of the session manager. */
export interface UpdateResumeHost {
  readonly now: () => number
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly runningTurns: RunningTurns
  readonly deps: SessionManagerDeps
  readonly idleReports: IdleReportController
  readonly dirtySerializedIds: Set<string>
  readonly reportsSent: Map<string, number>
  readonly updateAutoResumeQueue: string[]
  readonly updateAutoResumeLaunching: Set<string>
  readonly updateAutoResuming: Set<string>
  isArchived(record: SessionRecord): boolean
  isProjectArchived(
    record: Pick<SessionRecord, 'projectPath' | 'projectOwner' | 'scratch'>,
  ): boolean
  rootOf(live: Live): Live | null
  subagentActivity(child: Live, root?: Live | null): 'waiting' | 'running' | null
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  workPending(record: SessionRecord, status: SessionStatus): boolean
  blockingWaitingCount(live: Live): number
  stopped(): boolean
  previousRunning(): RunningSessionsFile | null
  update(live: Live, changes: Partial<SessionView>): void
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  touch(sessionId: string): void
  writeIndexNow(): void
  recordOf(sessionId: string): SessionRecord
  assertRegistered(sessionId: string): void
  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void
  revive(sessionId: string): Promise<Live>
  isLiveCurrent(sessionId: string, live: Live): boolean
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  isTeardownPending(sessionId: string): boolean
  waitingCountOf(live: Live, now?: number): number
  waitsForWorktree(live: Live): boolean
  sendPrompt(
    live: Live,
    content: UserContent[],
    from?: FromSession,
    portId?: string,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    interSession?: InterSessionKind,
    language?: string,
    channel?: FromChannel,
    recoverGoneWorktree?: boolean,
    commentBatch?: CommentBatchMessage,
  ): void
  worktreeSummary(worktree: NonNullable<SessionRecord['worktree']>): SessionWorktree
  attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean; fallbackModel?: string },
  ): Promise<AgentConnection>
  setPreviousRunning(value: RunningSessionsFile | null): void
}

/** Finds the turns a restart interrupted and carries them on, after an update by itself. */
export class UpdateResume {
  /** Guards against double-click duplicate prompts while an interrupted session is resuming. */
  private readonly resumingInterrupted = new Set<string>()
  /** Re-entrancy guard for draining the post-update auto-resume queue. */
  private updateAutoResumeDraining = false
  /** Requests another drain pass when a slot freed mid-drain. */
  private updateAutoResumeDrainAgain = false

  constructor(private readonly host: UpdateResumeHost) {}

  // For main.

  /**
   * Whether a loop, cron job or timer will wake the session again. After the user stopped its last
   * turn, a job that ran once may be the one that woke that turn, and the agent reports its jobs
   * only at a turn's own end, so only the ones that repeat or that it still lists count then.
   */
  private wakesLater(live: Live): boolean {
    const { status, background } = live.thread.session
    if (status === 'closed' || status === 'failed') return false
    const jobs =
      live.record.lastTurn?.reason === 'cancelled' ? live.scheduledRecurring : live.scheduled
    if (jobs > 0) return true
    return (background ?? []).some(
      (task) =>
        task.status === 'running' &&
        (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron'),
    )
  }

  /**
   * Single source of truth for whether a live session is actively executing work, awaiting user
   * approval/input, or waiting on background tasks/subagents or its next scheduled run. Covers all
   * session origins (`user`, `bot_main`, `bot_work`, `task`, `routine`, and `subagent`) while
   * excluding unsaved sessions, prepared drafts, archived/closing/removing sessions, and idle ready
   * sessions only holding finished-turn background shell commands.
   */
  activeRunningState(
    live: Live,
    options: { includeCancelling?: boolean } = {},
  ): RunningSessionSnapshot | null {
    if (
      !live.saved ||
      live.prepared !== null ||
      live.closing ||
      live.removing ||
      (!options.includeCancelling && live.turn?.cancelRequested) ||
      this.host.isArchived(live.record) ||
      this.host.isProjectArchived(live.record)
    ) {
      return null
    }
    const { status, waitingBackground, turnStartedAt } = live.thread.session
    if (live.record.origin === 'subagent') {
      const root = this.host.rootOf(live)
      if (root && (root.closing || root.removing)) return null
      const state = this.host.subagentActivity(live, root)
      if (state === null) return null
      return {
        sessionId: live.id,
        startedAt: live.childStartedAt ?? turnStartedAt ?? live.record.updatedAt ?? this.host.now(),
        waitingForUser: state === 'waiting',
        origin: live.record.origin,
        ...(live.record.parentId ? { parentId: live.record.parentId } : {}),
      }
    }
    const subagents = this.host.workingSubagents(live)
    const subagentWaiting = subagents.some((item) => item.waiting)
    const subagentRunning = subagents.some((item) => !item.waiting)
    const hasActiveTurn = live.turn !== null || live.agentTurn
    const startingWithPendingWork =
      status === 'starting' && (live.first !== null || live.heldFirst !== null)
    const pendingInterSession = live.pendingInterSession.length > 0 || live.deliveringInterSession
    const botWorkPending =
      live.record.origin === 'bot_work' && this.host.workPending(live.record, status)
    const waitingForUser =
      status === 'awaiting_permission' ||
      ((hasActiveTurn || live.record.origin === 'bot_work') &&
        this.host.blockingWaitingCount(live) > 0) ||
      subagentWaiting
    const activeForeground =
      (status === 'running' &&
        waitingBackground !== true &&
        (hasActiveTurn || live.record.origin === 'bot_work')) ||
      startingWithPendingWork ||
      (pendingInterSession && !waitingForUser)
    const scheduled = this.wakesLater(live)
    const activeBackground =
      (status === 'running' && waitingBackground === true) ||
      (!activeForeground && (subagentRunning || botWorkPending || scheduled))
    if (!waitingForUser && !activeForeground && !activeBackground) return null
    const snapshotWaitingBackground = !waitingForUser && !activeForeground && activeBackground
    const subagentStartedAt = subagents.reduce<number | null>(
      (min, { child }) =>
        child.childStartedAt !== null && (min === null || child.childStartedAt < min)
          ? child.childStartedAt
          : min,
      null,
    )
    return {
      sessionId: live.id,
      startedAt:
        turnStartedAt ??
        live.turn?.startedAt ??
        subagentStartedAt ??
        live.record.updatedAt ??
        this.host.now(),
      waitingForUser,
      ...(snapshotWaitingBackground ? { waitingBackground: true } : {}),
      ...(scheduled ? { scheduled: true } : {}),
      origin: live.record.origin,
      ...(live.record.parentId ? { parentId: live.record.parentId } : {}),
    }
  }

  /**
   * All local sessions actively executing work, awaiting user approval, or waiting on background
   * tasks/subagents or their next scheduled run right now, including workflow steps, routines, Bot
   * sessions, and child or native subagent sessions. Excludes archived sessions, prepared drafts, unsaved sessions,
   * user-cancelled turns, and idle ready sessions only holding finished-turn background shell
   * commands.
   */
  activeRunningSnapshots(): RunningSessionSnapshot[] {
    const out: RunningSessionSnapshot[] = []
    const seen = new Set<string>()
    for (const live of this.host.live.values()) {
      const snapshot = this.activeRunningState(live)
      if (snapshot) {
        seen.add(snapshot.sessionId)
        out.push(snapshot)
      }
    }
    for (const record of this.host.records.values()) {
      // First what tells nearly all of a long history apart, since every update comes through here.
      if (
        record.origin !== 'bot_work' ||
        seen.has(record.id) ||
        this.host.live.has(record.id) ||
        this.host.isArchived(record) ||
        this.host.isProjectArchived(record)
      ) {
        continue
      }
      if (!this.host.workPending(record, 'closed')) continue
      out.push({
        sessionId: record.id,
        startedAt: record.updatedAt || this.host.now(),
        waitingForUser: false,
        waitingBackground: true,
        origin: record.origin,
        ...(record.parentId ? { parentId: record.parentId } : {}),
      })
    }
    out.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    return out
  }

  /**
   * Local recoverable sessions actively executing work or waiting on background tasks/subagents
   * right now that an immediate update restart would interrupt. Excludes workflow steps, routines,
   * and native subagents whose own orchestrators or owning parent sessions manage recovery.
   */
  interruptedByUpdate(): UpdateResumeSession[] {
    const out: UpdateResumeSession[] = []
    for (const snapshot of this.activeRunningSnapshots()) {
      const record =
        this.host.live.get(snapshot.sessionId)?.record ?? this.host.records.get(snapshot.sessionId)
      if (!record || !isRecoverable(record)) continue
      out.push({
        sessionId: snapshot.sessionId,
        waitingForUser: snapshot.waitingForUser,
        ...(snapshot.waitingBackground ? { waitingBackground: true } : {}),
        ...(snapshot.scheduled ? { scheduled: true } : {}),
      })
    }
    return out
  }

  syncRunningSnapshot(options?: { gracefulShutdown?: boolean; force?: boolean }): void {
    this.host.runningTurns.sync(options)
  }

  /**
   * Reconciles running-session snapshots from the previous launch (update restart, graceful
   * quit/restart, or unexpected crash) and flags affected user sessions with a persisted
   * `interrupted` marker. Never auto-sends prompts or silently re-runs interrupted turns.
   * `replacesSilent`: the user restarted the host before this one, which is no crash.
   */
  async reconcileInterruptedOnStartup(
    pendingUpdate?: UpdateResumeFile | null,
    replacesSilent = false,
  ): Promise<string[]> {
    if (this.host.stopped()) return []
    const previous = this.host.previousRunning()
    this.host.setPreviousRunning(null)
    const restored = this.host.runningTurns.restore(previous)
    const now = this.host.now()

    const candidates = new Map<string, SessionInterrupted>()
    if (previous && previous.sessions.length > 0) {
      const hostOnly = replacesSilent && !previous.gracefulShutdown
      const reason: SessionInterruptedReason =
        previous.gracefulShutdown || hostOnly ? 'restart' : 'crash'
      const at = previous.updatedAt > 0 ? previous.updatedAt : now
      for (const item of previous.sessions) {
        const waitingBackground = !item.waitingForUser && item.waitingBackground === true
        candidates.set(item.sessionId, {
          at,
          reason,
          ...(item.waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
          ...(item.scheduled ? { scheduled: true } : {}),
          ...(hostOnly ? { hostOnly: true } : {}),
        })
      }
    }

    if (pendingUpdate) {
      const updateAt = pendingUpdate.createdAt > 0 ? pendingUpdate.createdAt : now
      const fromVersion = pendingUpdate.fromVersion || undefined
      if (previous?.gracefulShutdown) {
        for (const [id, existing] of candidates) {
          candidates.set(id, {
            ...existing,
            at: updateAt,
            reason: 'update',
            ...(fromVersion ? { fromVersion } : {}),
          })
        }
      }
      for (const item of normalizeUpdateResumeSessions(pendingUpdate.sessions)) {
        const existing = candidates.get(item.sessionId)
        const waitingForUser = item.waitingForUser || existing?.waitingForUser === true
        const waitingBackground =
          !waitingForUser &&
          (item.waitingBackground === true || existing?.waitingBackground === true)
        candidates.set(item.sessionId, {
          at: updateAt,
          reason: 'update',
          ...(waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
          ...(item.scheduled || existing?.scheduled ? { scheduled: true } : {}),
          ...(fromVersion ? { fromVersion } : {}),
        })
      }
    }

    const marked: string[] = []
    for (const [sessionId, interrupted] of candidates) {
      const record = this.host.records.get(sessionId)
      if (
        !record ||
        !isRecoverable(record) ||
        this.host.isArchived(record) ||
        this.host.isProjectArchived(record)
      ) {
        continue
      }
      record.interrupted = interrupted
      const live = this.host.live.get(sessionId)
      if (live) {
        this.host.update(live, { interrupted: { ...interrupted } })
      }
      marked.push(sessionId)
    }

    // Before the snapshot goes: what it held is only in the index from here on.
    if (marked.length > 0 || restored) {
      this.host.saveIndex()
      await this.host.runningTurns.indexed()
      for (const sessionId of marked) {
        this.host.touch(sessionId)
      }
    }

    if (this.host.deps.runningSessions) {
      const active = this.activeRunningSnapshots()
      const hadPrevious = Boolean(
        previous &&
        (previous.sessions.length > 0 || previous.gracefulShutdown || previous.updatedAt > 0),
      )
      if (active.length > 0 || hadPrevious) {
        this.syncRunningSnapshot({ force: true })
        await this.host.deps.runningSessions.flush()
      } else {
        this.host.runningTurns.noneYet()
      }
    }

    this.host.idleReports.flushAllOnStartup()
    return marked
  }

  /** Clears any persisted interrupted-by-restart marker on a session. */
  clearInterrupted(sessionId: string, options: { save?: boolean; touch?: boolean } = {}): boolean {
    this.dropFromUpdateAutoResumeQueue(sessionId)
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.records.get(sessionId)
    delete record?.unsureMessage
    delete record?.interruptedQuietWhileWaiting
    if (!record || record.interrupted === undefined) return false
    delete record.interrupted
    this.host.dirtySerializedIds.add(sessionId)
    if (live && live.thread.session.interrupted) {
      this.host.update(live, { interrupted: null })
    }
    if (options.save !== false) {
      this.host.saveIndex(sessionId)
      this.host.writeIndexNow()
    }
    if (options.touch !== false) {
      this.host.touch(sessionId)
    }
    return true
  }

  /** Dismisses the persisted interrupted-by-restart marker without sending a prompt. */
  dismissInterrupted(sessionId: string): void {
    this.host.recordOf(sessionId)
    this.clearInterrupted(sessionId)
  }

  /**
   * Explicitly resumes a session interrupted by a host restart, update, or crash.
   * Bypassing startup auto-resume throttling lets users prioritize any queued session immediately.
   */
  async resumeInterrupted(
    sessionId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ resumed: boolean }> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (!isRecoverable(record)) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.host.refuseIfCannotSend(sessionId)
    if (!record.interrupted || this.resumingInterrupted.has(sessionId)) {
      return { resumed: false }
    }
    this.resumingInterrupted.add(sessionId)
    try {
      const interrupted = record.interrupted
      if (!interrupted) return { resumed: false }
      this.host.reportsSent.delete(sessionId)
      const live = await this.host.revive(sessionId)
      if (!live.record.interrupted) return { resumed: false }
      if (
        !this.host.isLiveCurrent(sessionId, live) ||
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId) ||
        this.host.waitingCountOf(live) > 0 ||
        this.host.waitsForWorktree(live)
      ) {
        throw busyError(live.thread.session.status)
      }
      const promptText = interruptedResumePrompt(interrupted)
      const resumeQuiet = live.record.interruptedQuietWhileWaiting === true
      delete live.record.cancelledLimit
      this.host.sendPrompt(
        live,
        [{ type: 'text', text: promptText }],
        interruptedResumeFrom(interrupted, this.host.deps.appVersion),
        portId,
        device,
        undefined,
        true,
      )
      const resumedLive = this.host.live.get(sessionId)
      if (resumeQuiet && resumedLive?.turn && !resumedLive.turn.ended && !resumedLive.userTurn) {
        resumedLive.turn.resumedQuietWhileWaiting = true
        this.syncRunningSnapshot()
      }
      return { resumed: true }
    } finally {
      this.resumingInterrupted.delete(sessionId)
    }
  }

  /** Whether post-update auto-resume is enabled in host settings (defaults to true). */
  private autoResumeAfterUpdateEnabled(): boolean {
    return (
      this.host.deps.settings().autoResumeAfterUpdate ??
      DEFAULT_SETTINGS.general.autoResumeAfterUpdate
    )
  }

  /** Removes a session from the pending post-update auto-resume queue if present. */
  dropFromUpdateAutoResumeQueue(sessionId: string): void {
    const at = this.host.updateAutoResumeQueue.indexOf(sessionId)
    if (at >= 0) this.host.updateAutoResumeQueue.splice(at, 1)
  }

  private isEligibleForUpdateAutoResume(sessionId: string): boolean {
    return isEligibleForUpdateAutoResume(this.host.records.get(sessionId), {
      isArchived: (record) => this.host.isArchived(record),
      isProjectArchived: (record) => this.host.isProjectArchived(record),
      lookup: (id) => this.host.live.get(id)?.record ?? this.host.records.get(id),
      botPaused: this.host.deps.botPaused,
    })
  }

  private isActiveUpdateAutoResume(sessionId: string): boolean {
    return isActiveUpdateAutoResume(
      this.host.live.get(sessionId),
      this.host.updateAutoResumeLaunching.has(sessionId),
    )
  }

  /** Synchronously prunes any finished, paused, or closed sessions from active auto-resume slots. */
  private pruneUpdateAutoResuming(): void {
    for (const id of [...this.host.updateAutoResuming]) {
      if (!this.isActiveUpdateAutoResume(id)) {
        this.host.updateAutoResuming.delete(id)
      }
    }
  }

  /** Releases a startup auto-resume slot and schedules draining remaining queued sessions. */
  releaseUpdateAutoResumeSlot(sessionId: string): void {
    if (this.host.updateAutoResumeLaunching.has(sessionId)) return
    if (!this.host.updateAutoResuming.delete(sessionId)) return
    if (!this.host.stopped() && this.host.updateAutoResumeQueue.length > 0) {
      this.scheduleDrainUpdateAutoResume()
    }
  }

  /** Frees a post-update auto-resume slot as soon as the session leaves active foreground running. */
  handleUpdateAutoResumeStatusChange(live: Live): void {
    if (!this.host.updateAutoResuming.has(live.id)) return
    if (this.host.updateAutoResumeLaunching.has(live.id)) return
    const { status, waitingBackground } = live.thread.session
    if (status !== 'running' || waitingBackground === true) {
      this.releaseUpdateAutoResumeSlot(live.id)
    }
  }

  /** Triggers an asynchronous drain of any pending post-update auto-resume queue items. */
  private scheduleDrainUpdateAutoResume(): void {
    void this.drainUpdateAutoResume().catch((error: unknown) => {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not drain post-update auto-resume queue: ${String(error)}`,
      )
    })
  }

  /** Cancels any still-queued post-update auto-resumes when the user turns off the setting. */
  autoResumeAfterUpdateSettingChanged(enabled: boolean): void {
    if (!enabled) {
      this.host.updateAutoResumeQueue.length = 0
    }
  }

  /**
   * Automatically resumes sessions interrupted by this launch's app update restart (`reason: 'update'`),
   * skipping `waitingForUser` sessions and throttling startup concurrency (most recently active first).
   * Sessions that cannot safely resume remain flagged `interrupted` for explicit manual recovery.
   */
  async autoResumeAfterUpdate(sessionIds: readonly string[]): Promise<void> {
    if (this.host.stopped() || !this.autoResumeAfterUpdateEnabled()) return
    const seen = new Set<string>([
      ...this.host.updateAutoResumeQueue,
      ...this.host.updateAutoResuming,
    ])
    const candidates: { sessionId: string; activityAt: number }[] = []
    for (const sessionId of sessionIds) {
      if (seen.has(sessionId)) continue
      seen.add(sessionId)
      if (!this.isEligibleForUpdateAutoResume(sessionId)) continue
      const record = this.host.records.get(sessionId)
      if (!record?.interrupted) continue
      candidates.push({
        sessionId,
        activityAt: Math.max(record.updatedAt || 0, record.interrupted.at || 0),
      })
    }
    if (candidates.length === 0) return
    candidates.sort((a, b) =>
      b.activityAt !== a.activityAt
        ? b.activityAt - a.activityAt
        : a.sessionId < b.sessionId
          ? -1
          : a.sessionId > b.sessionId
            ? 1
            : 0,
    )
    for (const candidate of candidates) {
      this.host.updateAutoResumeQueue.push(candidate.sessionId)
    }
    await this.drainUpdateAutoResume()
  }

  /**
   * Launches eligible update-interrupted sessions from the queue up to the concurrency cap.
   * Resolves once active slots are filled (or the queue empties) for the current wave; remaining
   * queued sessions drain automatically as active turns finish, pause for approval, or close.
   */
  private async drainUpdateAutoResume(): Promise<void> {
    if (this.updateAutoResumeDraining) {
      this.updateAutoResumeDrainAgain = true
      return
    }
    this.updateAutoResumeDraining = true
    try {
      do {
        this.updateAutoResumeDrainAgain = false
        if (this.host.stopped() || !this.autoResumeAfterUpdateEnabled()) {
          this.host.updateAutoResumeQueue.length = 0
          return
        }
        this.pruneUpdateAutoResuming()
        const limit = updateAutoResumeConcurrency(this.host.deps.updateAutoResumeConcurrency)
        const wave: Promise<void>[] = []
        while (
          !this.host.stopped() &&
          this.autoResumeAfterUpdateEnabled() &&
          this.host.updateAutoResumeQueue.length > 0 &&
          this.host.updateAutoResuming.size < limit
        ) {
          const sessionId = this.host.updateAutoResumeQueue.shift()!
          if (!this.isEligibleForUpdateAutoResume(sessionId)) continue
          if (this.resumingInterrupted.has(sessionId)) continue
          this.host.updateAutoResuming.add(sessionId)
          this.host.updateAutoResumeLaunching.add(sessionId)
          wave.push(this.launchOneUpdateAutoResume(sessionId))
        }
        if (wave.length > 0) {
          await Promise.allSettled(wave)
          this.pruneUpdateAutoResuming()
          if (
            !this.host.stopped() &&
            this.autoResumeAfterUpdateEnabled() &&
            this.host.updateAutoResumeQueue.length > 0 &&
            this.host.updateAutoResuming.size < limit
          ) {
            this.updateAutoResumeDrainAgain = true
          }
        }
      } while (this.updateAutoResumeDrainAgain && !this.host.stopped())
    } finally {
      this.updateAutoResumeDraining = false
    }
  }

  /**
   * Safely validates, attaches, and sends the continuation prompt for one update-interrupted
   * session. Never creates/recreates missing worktrees and leaves `interrupted` set on any skip
   * or failure so the user still has the manual Continue banner.
   */
  private async launchOneUpdateAutoResume(sessionId: string): Promise<void> {
    if (this.resumingInterrupted.has(sessionId)) {
      this.host.updateAutoResumeLaunching.delete(sessionId)
      this.host.updateAutoResuming.delete(sessionId)
      return
    }
    this.resumingInterrupted.add(sessionId)
    let started = false
    try {
      if (this.host.stopped() || !this.autoResumeAfterUpdateEnabled()) return
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      const record = this.host.records.get(sessionId)
      if (!record?.interrupted) return

      // Pre-check workspace & worktree without recreating missing branches/directories.
      if (!(await isFolder(record.projectPath))) {
        this.host.deps.diagnostics.log(
          'info',
          `Skipped post-update auto-resume for ${sessionId}: project directory is missing`,
        )
        return
      }
      if (record.worktree) {
        const worktreeState = this.host.worktreeSummary(record.worktree).state
        const targetCwd = record.worktree.cwd ?? record.worktree.path
        const worktreeReady =
          record.worktree.removed === undefined &&
          worktreeState === 'ready' &&
          (await isFolder(record.worktree.path)) &&
          (targetCwd === record.worktree.path || (await isFolder(targetCwd)))
        if (!worktreeReady) {
          this.host.deps.diagnostics.log(
            'info',
            `Skipped post-update auto-resume for ${sessionId}: worktree is not ready (${worktreeState})`,
          )
          return
        }
      }

      // Pre-check agent availability and sign-in status.
      const { agentId } = record
      if (!this.host.deps.agents.has(agentId) || this.host.deps.agents.isDisabled(agentId)) {
        this.host.deps.diagnostics.log(
          'info',
          `Skipped post-update auto-resume for ${sessionId}: agent ${agentId} is unavailable or disabled`,
        )
        return
      }
      const agentStatus = this.host.deps.agents.status(agentId)
      if (
        agentStatus.uninstalled ||
        UNUSABLE_STATES.has(agentStatus.state) ||
        agentStatus.state === 'failed' ||
        agentStatus.signIn === 'required'
      ) {
        this.host.deps.diagnostics.log(
          'info',
          `Skipped post-update auto-resume for ${sessionId}: agent ${agentId} is ${agentStatus.state} (signIn=${agentStatus.signIn})`,
        )
        return
      }

      const live = await this.host.revive(sessionId)
      if (
        this.host.stopped() ||
        live.closing ||
        live.removing ||
        !this.autoResumeAfterUpdateEnabled()
      ) {
        return
      }
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      if (live.thread.session.heldOutside) {
        this.host.deps.diagnostics.log(
          'info',
          `Skipped post-update auto-resume for ${sessionId}: session is open in an external terminal`,
        )
        return
      }
      if (
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId) ||
        this.host.waitingCountOf(live) > 0 ||
        this.host.waitsForWorktree(live) ||
        (live.thread.session.queue.length > 0 && !live.thread.session.queuePaused)
      ) {
        return
      }

      // Attach before sending so a failed connect leaves `interrupted` intact without writing a
      // spurious continuation divider into the thread.
      if (live.thread.session.status === 'closed') {
        await this.host.attachClosed(live)
      }
      if (
        this.host.stopped() ||
        live.closing ||
        live.removing ||
        !this.autoResumeAfterUpdateEnabled()
      ) {
        return
      }
      if (!this.isEligibleForUpdateAutoResume(sessionId)) return
      const interrupted = live.record.interrupted
      if (
        !interrupted ||
        interrupted.reason !== 'update' ||
        interrupted.waitingForUser === true ||
        live.thread.session.heldOutside ||
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        this.host.hasActiveTransition(live) ||
        this.host.isTeardownPending(sessionId) ||
        this.host.waitingCountOf(live) > 0 ||
        this.host.waitsForWorktree(live) ||
        (live.thread.session.queue.length > 0 && !live.thread.session.queuePaused)
      ) {
        return
      }

      this.host.reportsSent.delete(sessionId)
      const resumeQuiet = live.record.interruptedQuietWhileWaiting === true
      delete live.record.cancelledLimit
      const promptText = interruptedResumePrompt(interrupted)
      this.host.sendPrompt(
        live,
        [{ type: 'text', text: promptText }],
        interruptedResumeFrom(interrupted, this.host.deps.appVersion),
        undefined,
        undefined,
        undefined,
        true,
      )
      const resumedLive = this.host.live.get(sessionId)
      if (resumeQuiet && resumedLive?.turn && !resumedLive.turn.ended && !resumedLive.userTurn) {
        resumedLive.turn.resumedQuietWhileWaiting = true
        this.syncRunningSnapshot()
      }
      started = true
      this.host.deps.diagnostics.log(
        'info',
        `Auto-resumed session ${sessionId} after update restart`,
      )
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not auto-resume session ${sessionId} after update: ${(error as Error).message}`,
      )
    } finally {
      this.host.updateAutoResumeLaunching.delete(sessionId)
      this.resumingInterrupted.delete(sessionId)
      if (!started || !this.isActiveUpdateAutoResume(sessionId)) {
        this.host.updateAutoResuming.delete(sessionId)
      }
    }
  }
}
