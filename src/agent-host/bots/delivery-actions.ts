import { shouldAutoArchiveFinishedBotWork } from '@shared/session-auto-archive'
import {
  BOT_TERMINAL_STATUSES,
  botDefaultWorkVisibility,
  isBotRequestWaitingLimit,
  type Bot,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotView,
  type BotWorkVisibility,
} from '@shared/bots'
import {
  botDeliveryCanAct,
  botDeliveryMerged,
  hasPendingBotDelivery,
  type BotDelivery,
  type BotDeliveryAction,
} from '@shared/bot-delivery'
import type { WorktreeInspection } from '@shared/git'
import type { FromSession } from '@shared/thread'
import { normalizeWorktreeBaseBranch } from '@shared/branch-name'
import { HostError, isHostError, notFound } from '../errors'
import { pathKey, samePath } from '../paths'
import {
  deliveryActionText,
  deliveryAfterAction,
  deliveryCleaned,
  DeliveryGoesOnError,
  deliveryMerged,
  isMissingWorktreeOrRepoError,
} from './delivery'
import type { RequestLedger } from './request-ledger'
import { HeldCleanups } from './held-cleanups'
import type { WatchedMap, BotRequestReworkBoundary } from './manager-state'
import type { BotManagerDeps } from './manager-deps'
import { DELIVERY_SWEEP_EVERY_MS, DELIVERY_WATCH_MS } from './manager-timings'
import {
  isPermanentDeliveryCleanupError,
  DELIVERY_CLEANUP_MAX_RETRIES,
  DELIVERY_CLEANUP_MAX_BACKOFF_MS,
} from './delivery-cleanup'
import { buildBotWorkAutoArchiveSummary } from './work-auto-archive-summary'
import { isUnregisteredExtraFolder } from './work-lifecycle'
import { plannedLimitContinueAt } from './work-state'

/** What it needs of the Bot manager. */
export interface DeliveryActionsHost {
  readonly deps: BotManagerDeps
  readonly bots: Map<string, Bot>
  readonly requests: RequestLedger
  readonly pendingReports: WatchedMap<string, BotRequest[]>
  disposed(): boolean
  readonly pendingRework: Map<string, BotRequestReworkBoundary>
  readonly wakeBoundaries: Map<string, { wokeAt: number; priorTurnEndedAt: number | null }>
  readonly deliveryCleaning: Set<string>
  readonly finishingRequests: Set<string>
  readonly reportingRequests: Map<string, number>
  readonly autoArchivingWork: Set<string>
  readonly cleanedUndeliveredWorktrees: Set<string>
  readonly deliveryCleanupFailures: Map<
    string,
    { failures: number; nextRetryAt: number; stopped: boolean }
  >
  readonly lastWorkTurnEndedAt?: Map<string, number>
  /** Whether a webhook's or a channel's next message goes on in this work's session. */
  goesOn(request: BotRequest): boolean
  isSessionUnreadable?(request: BotRequest): boolean
  now(): number
  load(): Promise<void>
  refreshReleaseForRequest(bot: Bot | undefined, request: BotRequest): void
  findLatestRequestForSession(
    targetHostId: string | null,
    sessionId: string,
  ): BotRequest | undefined
  emitBotChanged(bot: Bot, options?: { refreshRole?: boolean }): Promise<BotView>
  emitRequest(request: BotRequest): void
  persistRequests(): Promise<void>
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
  isStoppingSession(hostId: string | null, sessionId: string): boolean
  sendToWorkSession(
    requestId: string,
    text: string,
    options?: { from?: FromSession; now?: boolean },
  ): Promise<BotRequest>
  syncDeliveryCard(bot: Bot, request: BotRequest): void
  requestHasWorktree(request: BotRequest): boolean
  removeWorkWorktree(
    request: BotRequest,
    why: 'merged' | 'discarded',
    options?: { explain?: boolean; onUnread?: () => void; expected?: WorktreeInspection },
  ): Promise<'removed' | 'merged_kept' | 'kept' | 'gone'>
  recheckProjectDeliveries(
    projectPath: string,
    targetHostId: string | null,
    excludeRequestId?: string,
  ): Promise<void>
  syncRemoteDelivery(request: BotRequest): Promise<void>
  hasOpenChildWork(request: BotRequest): boolean
  saveRuntimeSoon(): void
}

/** What becomes of a finished work's folder: merging, keeping and cleaning up. */
export class DeliveryActions {
  private deliverySweepInFlight = false

  /** Undelivered work whose worktree was in use when it was to be cleaned up. */
  readonly heldCleanups: HeldCleanups

  constructor(private readonly host: DeliveryActionsHost) {
    this.heldCleanups = new HeldCleanups({
      requests: host.requests,
      now: () => host.now(),
      disposed: () => host.disposed(),
      log: (message) => host.deps.log('info', message),
      inUse: (request) => this.workSessionInUse(request),
      cleanUp: (request) => this.cleanUpUndelivered(request, 'hold-ended'),
      changed: () => host.saveRuntimeSoon(),
    })
  }

  /** Read-only check for whether a local worktree is cleanly merged without attempting removal. */
  private async inspectWorkWorktreeMerged(request: BotRequest): Promise<boolean> {
    if (
      !request.sessionId ||
      request.targetHostId !== null ||
      !this.host.requestHasWorktree(request)
    ) {
      return false
    }
    return (
      (await this.host.deps.sessions.isBotWorktreeMerged?.(request.sessionId).catch(() => false)) ??
      false
    )
  }

  /** Converges a delivery card to merged or cleaned state, syncing storage and chats. */
  private async convergeDeliveryMerged(
    requestId: string,
    outcome: 'removed' | 'merged_kept' | 'gone',
  ): Promise<boolean> {
    const latest = this.host.requests.get(requestId)
    if (
      !latest?.delivery ||
      latest.delivery.cleanedAt !== undefined ||
      latest.delivery.choice === 'discard'
    ) {
      return false
    }
    if (outcome === 'merged_kept') {
      if (botDeliveryMerged(latest.delivery)) return false
      latest.delivery = deliveryMerged(latest.delivery)
    } else {
      latest.delivery = deliveryCleaned(latest.delivery, this.host.now(), outcome === 'removed')
    }
    await this.settleDelivery(latest)
    return true
  }

  /** Stores a delivery that changed and shows it everywhere. */
  private async settleDelivery(request: BotRequest): Promise<void> {
    request.updatedAt = this.host.now()
    await this.host.persistRequests()
    await this.host.syncRemoteDelivery(request)
    const bot = this.host.bots.get(request.botId)
    if (bot) this.host.syncDeliveryCard(bot, request)
    this.host.emitRequest(request)
    if (bot) await this.host.emitBotChanged(bot)
  }

  /** Shows a delivery as it is now, for a client that acted on an older state. */
  private showDelivery(bot: Bot, request: BotRequest): void {
    this.host.syncDeliveryCard(bot, request)
    this.host.emitRequest(request)
  }

  /**
   * Refuses what the user picked on the card of a change its session already went on with. A
   * discard is also refused while the session works; for work on another computer that is what is
   * known here, and that computer checks again.
   */
  private assertDecides(
    bot: Bot,
    request: BotRequest,
    delivery: BotDelivery,
    action: BotDeliveryAction,
  ): void {
    const reworked =
      (delivery.passedAt !== undefined && delivery.passedInChat !== true) ||
      delivery.triaging === true
    const running =
      action === 'discard' &&
      (this.host.pendingRework.has(request.id) ||
        (request.targetHostId !== null && !BOT_TERMINAL_STATUSES.has(request.status)))
    if (!reworked && !running) return
    this.showDelivery(bot, request)
    throw new DeliveryGoesOnError(running ? 'running' : 'reworked')
  }

  /**
   * The user's answer on a delivery card: hold the merge or let it go on, or, for a change its role
   * file says nothing about, discard it, push it with a pull request or merge it.
   */
  async deliveryAction(
    requestId: string,
    action: BotDeliveryAction,
    expected?: WorktreeInspection,
    note?: string,
  ): Promise<BotRequest> {
    await this.host.load()
    this.host.deliveryCleanupFailures.delete(requestId)
    const request = this.host.requests.get(requestId)
    if (!request) throw notFound(`Bot request ${requestId} not found`)
    const delivery = request.delivery
    if (!delivery) throw new HostError('conflict', 'This work has no change to deliver.')
    if (!this.host.requestHasWorktree(request)) {
      throw new HostError(
        'conflict',
        'This work does not change code in a worktree of its own, so it has nothing to deliver.',
      )
    }
    const bot = this.host.bots.get(request.botId)
    if (!bot) throw notFound(`Bot ${request.botId} not found`)
    if (action === 'discard') {
      if (delivery.cleanedAt !== undefined) {
        this.host.syncDeliveryCard(bot, request)
        this.host.emitRequest(request)
        return this.host.requests.get(request.id) ?? request
      }
      if (botDeliveryMerged(delivery)) {
        throw new HostError('conflict', 'This change was already merged or discarded.')
      }
      this.assertDecides(bot, request, delivery, action)
      let result: 'removed' | 'merged_kept' | 'kept' | 'gone'
      try {
        result = await this.host.removeWorkWorktree(
          request,
          'discarded',
          expected ? { expected } : {},
        )
      } catch (error) {
        if (error instanceof DeliveryGoesOnError) {
          this.showDelivery(bot, request)
          throw error
        }
        // It changed since the user looked, so they look again.
        if (expected && isHostError(error) && error.code === 'conflict') throw error
        if (isMissingWorktreeOrRepoError(error)) {
          this.host.deps.log(
            'warn',
            `Worktree for ${request.id} is already missing during discard; clearing delivery card state: ${error instanceof Error ? error.message : String(error)}`,
          )
          result = 'gone'
        } else {
          this.host.deps.log(
            'warn',
            `Could not remove worktree for ${request.id} during discard; clearing delivery card state with worktree kept: ${error instanceof Error ? error.message : String(error)}`,
          )
          result = 'kept'
        }
      }
      const discarded = deliveryAfterAction(delivery, 'discard')
      request.delivery =
        result === 'kept' || result === 'merged_kept'
          ? discarded
          : { ...discarded, cleanedAt: this.host.now() }
      await this.host.syncRemoteDelivery(request)
    } else {
      if (delivery.cleanedAt !== undefined || delivery.choice === 'discard') {
        throw new HostError('conflict', 'This change was already merged or discarded.')
      }
      const choosing = action === 'push_pr' || action === 'merge'
      if (choosing) this.assertDecides(bot, request, delivery, action)
      if (choosing && !botDeliveryCanAct(delivery)) {
        throw new HostError('conflict', 'This change already has a way to be delivered.')
      }
      if (action === 'merge' && request.worktree && request.sessionId) {
        const held = this.workSessionCleanupHold(request)
        const precheck: 'removed' | 'merged_kept' | 'kept' | 'gone' =
          held !== null
            ? (await this.inspectWorkWorktreeMerged(request))
              ? 'merged_kept'
              : 'kept'
            : await this.host.removeWorkWorktree(request, 'merged').catch(() => 'kept' as const)
        if (precheck === 'removed' || precheck === 'merged_kept' || precheck === 'gone') {
          await this.convergeDeliveryMerged(request.id, precheck)
          if (request.projectPath) {
            void this.host.recheckProjectDeliveries(
              request.projectPath,
              request.targetHostId,
              request.id,
            )
          }
          if (precheck === 'removed' || precheck === 'gone') {
            const latest = this.host.requests.get(request.id)
            if (latest && this.canAutoArchiveFinishedWork(latest)) {
              await this.maybeAutoArchiveFinishedWork(latest)
            }
          }
          return this.host.requests.get(request.id) ?? request
        }
      }
      const fallbackBase = normalizeWorktreeBaseBranch(request.worktreeBase ?? request.baseBranch)
      const effectiveBase = normalizeWorktreeBaseBranch(delivery.base) ?? fallbackBase
      const baseAwareDelivery =
        effectiveBase !== delivery.base ? { ...delivery, base: effectiveBase } : delivery
      const next = deliveryAfterAction(baseAwareDelivery, action)
      const text = deliveryActionText(action, next, note)
      request.delivery = next
      // The session there answers its next report with what the user chose here.
      await this.host.syncRemoteDelivery(request)
      if (text) {
        try {
          await this.host.sendToWorkSession(request.id, text)
        } catch (error) {
          if (this.host.requests.get(request.id) === request && request.delivery === next) {
            request.delivery = delivery
            await this.host.syncRemoteDelivery(request).catch(() => {})
          }
          throw error
        }
      }
    }
    request.updatedAt = this.host.now()
    await this.host.persistRequests()
    this.host.syncDeliveryCard(bot, request)
    this.host.emitRequest(request)
    await this.host.emitBotChanged(this.host.bots.get(bot.id) ?? bot)
    if (action === 'discard' && request.delivery?.cleanedAt !== undefined) {
      const latest = this.host.requests.get(request.id)
      if (latest && this.canAutoArchiveFinishedWork(latest)) {
        await this.maybeAutoArchiveFinishedWork(latest)
      }
    }
    return this.host.requests.get(request.id) ?? request
  }

  /** 检查本地工作会话是否仍被后台任务、定时唤醒或活跃运行持有，持有期间禁止自动清理工作树。 */
  private workSessionCleanupHold(request: BotRequest): string | null {
    if (isBotRequestWaitingLimit(request)) return 'limit-continue'
    if (!request.sessionId || request.targetHostId !== null) return null
    const held = this.host.deps.sessions.sessionHoldReason?.(request.sessionId) ?? null
    if (held !== null) return held
    if (this.host.deps.sessions.isSessionRunning(request.sessionId)) return 'running'
    if (this.host.deps.sessions.isSessionWaiting?.(request.sessionId)) return 'waiting'
    const state = this.host.deps.sessions.workState?.(request.sessionId)
    if (state?.workPending === true) return 'workPending'
    if (plannedLimitContinueAt(state) !== null) return 'limit-continue'
    return null
  }

  /**
   * As `workSessionCleanupHold`, for a later try: by then the user may run something in the
   * worktree, or a restart may have cut off work the user is still to decide on.
   */
  private workSessionInUse(request: BotRequest): string | null {
    const held = this.workSessionCleanupHold(request)
    if (held !== null || !request.sessionId || request.targetHostId !== null) return held
    const { sessions } = this.host.deps
    if (sessions.hasRunningWork?.(request.sessionId) === true) return 'running work'
    return sessions.workState?.(request.sessionId)?.interrupted != null ? 'interrupted' : null
  }

  canAttemptDeliveryCleanup(requestId: string, now: number): boolean {
    const state = this.host.deliveryCleanupFailures.get(requestId)
    if (!state) return true
    if (state.stopped) return false
    return now >= state.nextRetryAt
  }

  private recordDeliveryCleanupFailure(requestId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    if (isPermanentDeliveryCleanupError(error)) {
      this.host.deliveryCleanupFailures.set(requestId, {
        failures: DELIVERY_CLEANUP_MAX_RETRIES,
        nextRetryAt: Number.POSITIVE_INFINITY,
        stopped: true,
      })
      this.host.deps.log(
        'warn',
        `Stopping automatic worktree cleanup retries for ${requestId} (permanent error): ${message}`,
      )
      return
    }
    const prev = this.host.deliveryCleanupFailures.get(requestId)
    const failures = (prev?.failures ?? 0) + 1
    if (failures >= DELIVERY_CLEANUP_MAX_RETRIES) {
      this.host.deliveryCleanupFailures.set(requestId, {
        failures,
        nextRetryAt: Number.POSITIVE_INFINITY,
        stopped: true,
      })
      this.host.deps.log(
        'warn',
        `Stopping automatic worktree cleanup retries for ${requestId} after ${failures} failed attempts: ${message}`,
      )
      return
    }
    const delayMs = Math.min(
      DELIVERY_CLEANUP_MAX_BACKOFF_MS,
      DELIVERY_SWEEP_EVERY_MS * 2 ** failures,
    )
    this.host.deliveryCleanupFailures.set(requestId, {
      failures,
      nextRetryAt: this.host.now() + delayMs,
      stopped: false,
    })
    this.host.deps.log(
      'warn',
      `Could not clean up the worktree of ${requestId} (attempt ${failures}/${DELIVERY_CLEANUP_MAX_RETRIES}, next retry in ${Math.round(delayMs / 60_000)}m): ${message}`,
    )
  }

  /**
   * Removes the worktree of ended work whose change is merged, here or on the computer it ran on,
   * and converges its delivery card immediately even when worktree deletion is deferred.
   */
  async cleanUpDelivery(
    request: BotRequest,
    options?: { recheckSiblings?: boolean },
  ): Promise<void> {
    const delivery = request.delivery
    if (!delivery || delivery.cleanedAt !== undefined || delivery.choice === 'discard') return
    if (!request.sessionId || !this.host.requestHasWorktree(request)) return
    if (!BOT_TERMINAL_STATUSES.has(request.status)) return
    if (this.host.deliveryCleaning.has(request.id)) return
    const held = this.workSessionCleanupHold(request)
    if (held !== null) {
      this.host.deliveryCleaning.add(request.id)
      try {
        if (!botDeliveryMerged(delivery) && (await this.inspectWorkWorktreeMerged(request))) {
          const changed = await this.convergeDeliveryMerged(request.id, 'merged_kept')
          if (changed && options?.recheckSiblings !== false && request.projectPath) {
            void this.host.recheckProjectDeliveries(
              request.projectPath,
              request.targetHostId,
              request.id,
            )
          }
        }
      } finally {
        this.host.deliveryCleaning.delete(request.id)
      }
      this.host.deps.log(
        'info',
        `Skipped delivered worktree cleanup for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=delivery-merged): held (${held})`,
      )
      return
    }
    this.host.deliveryCleaning.add(request.id)
    let shouldAutoArchive = false
    try {
      const result = await this.host.removeWorkWorktree(request, 'merged')
      this.host.deliveryCleanupFailures.delete(request.id)
      if (result === 'removed') {
        this.host.deps.log(
          'info',
          `Cleaned up delivered worktree for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=delivery-merged)`,
        )
      }
      if (result !== 'removed' && result !== 'gone' && result !== 'merged_kept') return
      const changed = await this.convergeDeliveryMerged(request.id, result)
      shouldAutoArchive = result === 'removed' || result === 'gone'
      if (changed && options?.recheckSiblings !== false && request.projectPath) {
        void this.host.recheckProjectDeliveries(
          request.projectPath,
          request.targetHostId,
          request.id,
        )
      }
    } catch (error) {
      this.recordDeliveryCleanupFailure(request.id, error)
    } finally {
      this.host.deliveryCleaning.delete(request.id)
    }
    if (shouldAutoArchive) {
      const latest = this.host.requests.get(request.id)
      if (latest && this.canAutoArchiveFinishedWork(latest)) {
        await this.maybeAutoArchiveFinishedWork(latest)
      }
    }
  }

  /**
   * Tries again for work the user discarded whose worktree could not be removed then. Nobody is
   * asked now, so it goes only when it holds nothing that would be lost.
   */
  private async cleanUpDiscarded(request: BotRequest): Promise<void> {
    if (this.host.deliveryCleaning.has(request.id) || this.workSessionInUse(request) !== null) {
      return
    }
    this.host.deliveryCleaning.add(request.id)
    try {
      const result = await this.host.removeWorkWorktree(request, 'merged')
      this.host.deliveryCleanupFailures.delete(request.id)
      const latest = this.host.requests.get(request.id)
      if (
        (result !== 'removed' && result !== 'gone') ||
        latest?.delivery?.choice !== 'discard' ||
        latest.delivery.cleanedAt !== undefined
      ) {
        return
      }
      latest.delivery = { ...latest.delivery, cleanedAt: this.host.now() }
      await this.settleDelivery(latest)
    } catch (error) {
      this.recordDeliveryCleanupFailure(request.id, error)
    } finally {
      this.host.deliveryCleaning.delete(request.id)
    }
    const latest = this.host.requests.get(request.id)
    if (latest?.delivery?.cleanedAt !== undefined && this.canAutoArchiveFinishedWork(latest)) {
      await this.maybeAutoArchiveFinishedWork(latest)
    }
  }

  /**
   * Removes the worktree of ended work that reported no delivery once nothing in it is left to
   * keep: no commit outside its base and no uncommitted file. One holding a change stays. One in
   * use is tried again once it no longer is.
   */
  async cleanUpUndelivered(request: BotRequest, reason = 'undelivered'): Promise<void> {
    if (!request.sessionId || !this.host.requestHasWorktree(request)) {
      this.heldCleanups.drop(request.id)
      return
    }
    // What comes next goes on in the same worktree; it is cleaned up once nothing leads to it.
    if (this.host.deliveryCleaning.has(request.id) || this.host.goesOn(request)) {
      if (this.heldCleanups.has(request.id)) this.heldCleanups.wait(request.id, true)
      return
    }
    const held = this.workSessionCleanupHold(request)
    if (held !== null) {
      this.host.deps.log(
        'info',
        `Skipped undelivered worktree cleanup for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=${reason}): held (${held})`,
      )
      this.heldCleanups.wait(request.id, false)
      return
    }
    this.host.deliveryCleaning.add(request.id)
    let cleaned = false
    const { status } = request
    // One that cannot be looked at now, such as on a computer that is offline, may still go later.
    let unread = false
    const waitsOn = () => unread && this.heldCleanups.has(request.id)
    try {
      const result = await this.host.removeWorkWorktree(request, 'merged', {
        explain: true,
        onUnread: () => (unread = true),
      })
      // Nothing in it would be lost, but it came to be in use, or is on the computer it is on.
      if (result === 'merged_kept' || waitsOn()) this.heldCleanups.wait(request.id, true)
      else this.heldCleanups.drop(request.id)
      if (result === 'removed') {
        this.host.deps.log(
          'info',
          `Cleaned up undelivered worktree for request ${request.id} (session=${request.sessionId}, branch=${request.branch ?? 'none'}, reason=${reason})`,
        )
      }
      if ((result === 'removed' || result === 'gone') && request.status === status) {
        cleaned = true
        this.host.cleanedUndeliveredWorktrees.add(request.id)
      }
    } catch (error) {
      if (waitsOn() && !isPermanentDeliveryCleanupError(error)) {
        this.heldCleanups.wait(request.id, true)
      } else this.heldCleanups.drop(request.id)
      this.host.deps.log(
        'warn',
        `Could not clean up the worktree of ${request.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.host.deliveryCleaning.delete(request.id)
    }
    if (cleaned) {
      const latest = this.host.requests.get(request.id)
      if (latest && this.canAutoArchiveFinishedWork(latest)) {
        await this.maybeAutoArchiveFinishedWork(latest)
      }
    }
  }

  /** Whether a finished undelivered Bot work request may need an external worktree-removal check. */
  private isRecheckableUndeliveredWork(request: BotRequest): boolean {
    if (
      request.delivery !== undefined ||
      request.archivedAt !== null ||
      Boolean(request.supersededBy) ||
      !request.sessionId ||
      !BOT_TERMINAL_STATUSES.has(request.status) ||
      !this.host.requestHasWorktree(request) ||
      isBotRequestWaitingLimit(request)
    ) {
      return false
    }
    if (request.targetHostId === null) {
      const state = this.host.deps.sessions.worktreeState?.(request.sessionId)
      if (state === 'none') return false
      if (state === 'removed' && this.host.deps.settings().autoArchiveFinishedBotWork !== true) {
        return false
      }
      if (state === 'removed' && this.effectiveWorkVisibility(request) === 'project') return false
    }
    return true
  }

  /** Fetches a local project's remote at most once per sweep/recheck pass. */
  private async fetchProjectOnce(projectPath: string, fetched: Set<string>): Promise<void> {
    const fetch = this.host.deps.fetchProject
    if (!fetch || this.host.disposed() || !projectPath) return
    const key = pathKey(projectPath, this.host.deps.platform)
    if (fetched.has(key)) return
    fetched.add(key)
    await fetch(projectPath).catch((error: unknown) => {
      this.host.deps.log(
        'info',
        `Could not fetch ${projectPath} before looking for merged work: ${String(error)}`,
      )
    })
  }

  /**
   * Non-destructively checks whether a finished undelivered worktree was already deleted externally
   * (with its commits merged or branch deleted) and, if so, reconciles `worktree.removed` and
   * re-runs `maybeAutoArchiveFinishedWork`.
   */
  private async recheckExternallyRemovedWorkWorktree(
    request: BotRequest,
    fetched?: Set<string>,
  ): Promise<'gone' | 'kept'> {
    if (!request.sessionId) return 'kept'
    const { status, endedAt } = request
    const stoppedShort = status === 'failed' || status === 'cancelled'
    if (request.targetHostId === null) {
      if (this.host.isSessionUnreadable?.(request)) return 'kept'
      return (
        (await this.host.deps.sessions.recheckExternallyRemovedBotWorktree?.(request.sessionId, {
          ...(stoppedShort && endedAt !== null ? { workEndedAt: endedAt } : {}),
          ...(fetched
            ? { beforeInspect: () => this.fetchProjectOnce(request.projectPath, fetched) }
            : {}),
        })) ?? 'kept'
      )
    }
    const turnEndedAt = this.host.lastWorkTurnEndedAt?.get(request.id)
    const answer = await this.host.callRemote({
      kind: 'work_delivery',
      hostId: request.targetHostId,
      sessionId: request.sessionId,
      op: 'recheck_gone',
      ...(turnEndedAt !== undefined ? { turnEndedAt } : {}),
    })
    if (!answer.ok) return 'kept'
    const data = answer.data as { result?: unknown } | null
    return data?.result === 'gone' ? 'gone' : 'kept'
  }

  async recheckUndeliveredWorktree(request: BotRequest, fetched?: Set<string>): Promise<void> {
    if (!this.isRecheckableUndeliveredWork(request)) return
    if (this.host.deliveryCleaning.has(request.id) || this.host.goesOn(request)) return
    if (this.workSessionCleanupHold(request) !== null) return
    const alreadyRemoved =
      this.host.cleanedUndeliveredWorktrees.has(request.id) ||
      (request.targetHostId === null &&
        this.host.deps.sessions.worktreeState?.(request.sessionId!) === 'removed')
    if (alreadyRemoved) {
      const latest = this.host.requests.get(request.id)
      if (latest && this.canAutoArchiveFinishedWork(latest)) {
        await this.maybeAutoArchiveFinishedWork(latest)
      }
      return
    }
    this.host.deliveryCleaning.add(request.id)
    let gone = false
    const { status } = request
    try {
      const result = await this.recheckExternallyRemovedWorkWorktree(request, fetched)
      if (result === 'gone' && request.status === status) {
        gone = true
        this.heldCleanups.drop(request.id)
        this.host.cleanedUndeliveredWorktrees.add(request.id)
      }
    } catch (error) {
      this.host.deps.log(
        'warn',
        `Could not recheck undelivered worktree of ${request.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      this.host.deliveryCleaning.delete(request.id)
    }
    if (gone) {
      const latest = this.host.requests.get(request.id)
      if (latest && this.canAutoArchiveFinishedWork(latest)) {
        await this.maybeAutoArchiveFinishedWork(latest)
      }
    }
  }

  async recheckProjectDeliveriesOnce(
    projectPath: string,
    targetHostId: string | null,
    excludeRequestId?: string,
  ): Promise<void> {
    const now = this.host.now()
    const delivered = [...this.host.requests.values()].filter(
      (request) =>
        request.id !== excludeRequestId &&
        request.targetHostId === targetHostId &&
        this.host.requestHasWorktree(request) &&
        request.delivery !== undefined &&
        request.delivery.cleanedAt === undefined &&
        request.delivery.choice !== 'discard' &&
        BOT_TERMINAL_STATUSES.has(request.status) &&
        samePath(request.projectPath, projectPath, this.host.deps.platform) &&
        this.canAttemptDeliveryCleanup(request.id, now),
    )
    for (const candidate of delivered) {
      if (this.host.disposed()) return
      await this.cleanUpDelivery(candidate, { recheckSiblings: false })
    }
    const undelivered = [...this.host.requests.values()].filter(
      (request) =>
        request.id !== excludeRequestId &&
        request.targetHostId === targetHostId &&
        this.isRecheckableUndeliveredWork(request) &&
        samePath(request.projectPath, projectPath, this.host.deps.platform),
    )
    const fetched = new Set<string>()
    for (const candidate of undelivered) {
      if (this.host.disposed()) return
      await this.recheckUndeliveredWorktree(candidate, fetched)
    }
  }

  hasPendingMainReport(request: BotRequest): boolean {
    if ((this.host.reportingRequests.get(request.id) ?? 0) > 0) return true
    const pending = this.host.pendingReports.get(request.botId)
    return pending?.some((item) => item.id === request.id) === true
  }

  private isWorkSessionBlockedForAutoArchive(request: BotRequest): boolean {
    const sessionId = request.sessionId
    if (!sessionId) return true
    if (this.host.findLatestRequestForSession(request.targetHostId, sessionId)?.id !== request.id) {
      return true
    }
    if (isBotRequestWaitingLimit(request)) return true
    if (request.targetHostId !== null) return false
    if (this.host.deps.sessions.botRefOf) {
      const ref = this.host.deps.sessions.botRefOf(sessionId)
      if (!ref || ref.role !== 'work' || ref.botId !== request.botId) return true
    }
    if (this.host.deps.sessions.isSessionRunning(sessionId)) return true
    if (this.host.deps.sessions.isSessionWaiting?.(sessionId) === true) return true
    if (this.host.deps.sessions.isWorkSessionActive?.(sessionId) === true) return true
    if (this.host.deps.sessions.hasRunningWork?.(sessionId) === true) return true
    const held = this.host.deps.sessions.sessionHoldReason?.(sessionId) ?? null
    if (held !== null && held !== 'context') return true
    if (this.host.deps.sessions.workState) {
      const state = this.host.deps.sessions.workState(sessionId)
      if (
        !state ||
        state.archivedAt != null ||
        state.pinnedAt != null ||
        state.permissionCount > 0 ||
        state.workPending === true ||
        state.interrupted != null ||
        plannedLimitContinueAt(state) !== null ||
        state.status === 'starting' ||
        state.status === 'running' ||
        state.status === 'awaiting_permission'
      ) {
        return true
      }
    }
    return false
  }

  private effectiveWorkVisibility(request: BotRequest): BotWorkVisibility {
    if (request.workspace || !request.projectPath) return 'bot_private'
    const ref =
      request.targetHostId === null && request.sessionId
        ? this.host.deps.sessions.botRefOf?.(request.sessionId)
        : null
    const live =
      ref?.role === 'work' && ref.botId === request.botId && request.sessionId
        ? (ref.visibility ?? this.host.deps.sessions.botWorkVisibility?.(request.sessionId))
        : undefined
    if (live) return live
    if (request.visibility) return request.visibility
    if (isUnregisteredExtraFolder(this.host.deps.projects(), this.host.deps.platform, request)) {
      return 'bot_private'
    }
    return botDefaultWorkVisibility(this.host.bots.get(request.botId))
  }

  isWorkArchiveBlocked(hostId: string | null, sessionId: string): boolean {
    const h = this.host
    const r = h.findLatestRequestForSession(hostId, sessionId)
    if (!r || r.archivedAt !== null || r.supersededBy) return false
    if (!BOT_TERMINAL_STATUSES.has(r.status) || isBotRequestWaitingLimit(r)) return true
    if (hasPendingBotDelivery(r.delivery) || h.hasOpenChildWork(r) || h.deliveryCleaning.has(r.id))
      return true
    if (!h.requestHasWorktree(r)) return false
    if (r.delivery) return r.delivery.cleanedAt === undefined
    if (h.cleanedUndeliveredWorktrees.has(r.id)) return false
    return hostId !== null || h.deps.sessions.worktreeState?.(sessionId) !== 'removed'
  }
  canAutoArchiveFinishedWork(request: BotRequest): boolean {
    if (this.host.disposed() || this.host.requests.get(request.id) !== request) return false
    if (this.host.goesOn(request)) return false
    const hasWorktree = this.host.requestHasWorktree(request)
    const worktreeCleaned =
      !hasWorktree ||
      this.host.cleanedUndeliveredWorktrees.has(request.id) ||
      (request.targetHostId === null &&
        request.sessionId !== null &&
        this.host.deps.sessions.worktreeState?.(request.sessionId) === 'removed')
    const lifecycleBusy =
      this.host.finishingRequests.has(request.id) ||
      this.host.deliveryCleaning.has(request.id) ||
      this.host.autoArchivingWork.has(request.id) ||
      this.host.pendingRework.has(request.id) ||
      this.host.wakeBoundaries.has(request.id) ||
      (request.sessionId !== null &&
        this.host.isStoppingSession(request.targetHostId, request.sessionId))
    return shouldAutoArchiveFinishedBotWork({
      enabled: this.host.deps.settings().autoArchiveFinishedBotWork === true,
      visibility: this.effectiveWorkVisibility(request),
      status: request.status,
      sourceKind: request.source.kind,
      archivedAt: request.archivedAt,
      supersededBy: request.supersededBy,
      sessionId: request.sessionId,
      hasWorktree,
      delivery: request.delivery,
      worktreeCleaned,
      reportPending: this.hasPendingMainReport(request),
      lifecycleBusy,
      hasOpenChildWork: this.host.hasOpenChildWork(request),
      sessionBlocked: this.isWorkSessionBlockedForAutoArchive(request),
    })
  }

  /**
   * Auto-archives a normally finished Bot work session once reporting and any worktree cleanup
   * are complete when `general.autoArchiveFinishedBotWork` is turned on.
   */
  async maybeAutoArchiveFinishedWork(request: BotRequest): Promise<boolean> {
    if (!this.canAutoArchiveFinishedWork(request)) return false
    const sessionId = request.sessionId!
    const targetHostId = request.targetHostId
    const summary = buildBotWorkAutoArchiveSummary(request)
    this.host.autoArchivingWork.add(request.id)
    try {
      if (targetHostId === null) {
        await this.host.deps.sessions.archiveSession(sessionId, { summary })
      } else {
        const res = await this.host.callRemote({
          kind: 'archive_session',
          hostId: targetHostId,
          sessionId,
          summary,
        })
        if (!res.ok) {
          this.host.deps.log(
            'warn',
            `Could not auto-archive remote Bot work session ${sessionId} for request ${request.id}: ${res.message}`,
          )
          return false
        }
      }
    } catch (error) {
      this.host.deps.log(
        'warn',
        `Could not auto-archive Bot work session ${sessionId} for request ${request.id}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    } finally {
      this.host.autoArchivingWork.delete(request.id)
    }
    if (this.host.disposed()) return true
    const latest = this.host.requests.get(request.id)
    if (
      latest &&
      latest.archivedAt === null &&
      latest.status === 'delivered' &&
      latest.sessionId === sessionId &&
      latest.targetHostId === targetHostId
    ) {
      const now = this.host.now()
      latest.archivedAt = now
      latest.updatedAt = now
      await this.host.persistRequests()
      this.host.emitRequest(latest)
      const bot = this.host.bots.get(latest.botId)
      if (bot) await this.host.emitBotChanged(bot)
      this.host.refreshReleaseForRequest(this.host.bots.get(latest.botId) ?? bot, latest)
    }
    return true
  }

  /**
   * Looks again at delivered work whose change may have been merged since, after fetching each of
   * their projects once, so a merge done on the remote is seen.
   */
  async sweepDeliveries(): Promise<void> {
    if (this.host.disposed() || this.deliverySweepInFlight) return
    this.deliverySweepInFlight = true
    try {
      const now = this.host.now()
      const since = now - DELIVERY_WATCH_MS
      // Prune failure entries for requests that were removed, cleaned, or fell out of the watch window.
      for (const requestId of this.host.deliveryCleanupFailures.keys()) {
        const req = this.host.requests.get(requestId)
        if (
          !req?.delivery ||
          !this.host.requestHasWorktree(req) ||
          req.delivery.cleanedAt !== undefined ||
          (req.endedAt ?? req.updatedAt) < since
        ) {
          this.host.deliveryCleanupFailures.delete(requestId)
        }
      }
      const watched = [...this.host.requests.values()].filter(
        (request) =>
          request.delivery !== undefined &&
          request.delivery.cleanedAt === undefined &&
          this.host.requestHasWorktree(request) &&
          BOT_TERMINAL_STATUSES.has(request.status) &&
          (request.endedAt ?? request.updatedAt) >= since &&
          this.canAttemptDeliveryCleanup(request.id, now),
      )
      const fetched = new Set<string>()
      // Work on another computer is fetched there, when it is asked to clean up.
      for (const request of watched) {
        if (request.targetHostId !== null) continue
        if (this.host.disposed()) return
        await this.fetchProjectOnce(request.projectPath, fetched)
      }
      for (const request of watched) {
        if (this.host.disposed()) return
        if (request.delivery?.choice === 'discard') await this.cleanUpDiscarded(request)
        else await this.cleanUpDelivery(request)
      }
      const undelivered = [...this.host.requests.values()].filter((request) =>
        this.isRecheckableUndeliveredWork(request),
      )
      for (const request of undelivered) {
        if (this.host.disposed()) return
        await this.recheckUndeliveredWorktree(request, fetched)
      }
    } finally {
      this.deliverySweepInFlight = false
    }
  }
}
