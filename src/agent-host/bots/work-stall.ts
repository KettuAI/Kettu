import {
  BOT_TERMINAL_STATUSES,
  isBotRequestWaitingLimit,
  type Bot,
  type BotRequest,
  type BotWorkSessionState as State,
} from '@shared/bots'
import type { RoutineReportPolicy } from '@shared/routines'
import type { FromSession } from '@shared/thread'
import type { MainTurns } from './main-turns'
import type { WatchedMap, WorkStallMonitor } from './manager-state'
import type { TrackedWorkPermission } from './work-permissions'
import type { BotManagerDeps } from './manager-deps'
import { DEFAULT_WORK_STALL_NOTICE_MS } from './manager-timings'
import {
  type RedirectedChatNote,
  reportGuards,
  workStallNoticeText,
  isArchivedOrMissingChatError,
} from './work-notices'

/** What it needs of the Bot manager. */
export interface WorkStallHost {
  readonly deps: BotManagerDeps
  readonly bots: Map<string, Bot>
  readonly requests: Map<string, BotRequest>
  readonly unattendedRounds: WatchedMap<string, number>
  readonly unattendedRoundsResetGen: Map<string, number>
  readonly flushingReports: Map<string, number>
  readonly mainTurns: MainTurns
  disposed(): boolean
  readonly workStalls: Map<string, WorkStallMonitor>
  readonly workStallSessionToRequest: Map<string, string>
  readonly workPermissions: Map<string, TrackedWorkPermission>
  now(): number
  isChatSessionActive(bot: Bot, sessionId: string): boolean
  unavailableChatReason(bot: Bot, sessionId: string, error?: unknown): 'archived' | 'removed'
  redirectedChatMeta(
    bot: Bot,
    sourceSessionId: string,
    reason: 'archived' | 'removed',
  ): RedirectedChatNote
  rollbackUnattendedRound(botId: string, resetGen?: number): void
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null
  syncClock(request: BotRequest): void
  clearWorkStallTimers(monitor: WorkStallMonitor): void
  clearWorkStallMonitor(requestId: string): void
  outsideMark(...requests: (BotRequest | undefined)[]): { outside?: true }
  isStoppingSession(hostId: string | null, sessionId: string): boolean
  finishRequest(bot: Bot, request: BotRequest, prevStatus: BotRequest['status']): Promise<void>
  readWorkReply(request: BotRequest): Promise<string | null>
  routineReportPolicyOf(request: BotRequest): RoutineReportPolicy
  hasOpenChildWork(request: BotRequest): boolean
}

/** Noticing work that stands still, telling the Bot and ending it at its limit. */
export class WorkStall {
  constructor(private readonly host: WorkStallHost) {}

  private hasTrackedWorkPermission(sessionId: string): boolean {
    for (const item of this.host.workPermissions.values()) {
      if (item.workSessionId === sessionId) return true
    }
    return false
  }

  private armWorkStallNoticeTimer(
    request: BotRequest,
    monitor: WorkStallMonitor,
    thresholdMs: number,
    now: number,
    options?: { forceDelayMs?: number },
  ): void {
    const dueAt =
      options?.forceDelayMs !== undefined
        ? now + Math.max(0, options.forceDelayMs)
        : monitor.lastActivityAt + thresholdMs
    if (
      options?.forceDelayMs === undefined &&
      monitor.noticeTimer !== null &&
      monitor.noticeThresholdMs === thresholdMs &&
      monitor.noticeDueAt <= dueAt
    ) {
      return
    }
    if (monitor.noticeTimer !== null) clearTimeout(monitor.noticeTimer)
    const remaining = Math.max(0, dueAt - now)
    monitor.noticeDueAt = now + remaining
    monitor.noticeThresholdMs = thresholdMs
    const armedEpoch = monitor.activityEpoch
    const timer = setTimeout(() => {
      if (monitor.noticeTimer !== timer) return
      monitor.noticeTimer = null
      monitor.noticeDueAt = 0
      monitor.noticeThresholdMs = 0
      void this.handleWorkStallNoticeTimer(request.id, monitor, armedEpoch, thresholdMs)
    }, remaining)
    timer.unref?.()
    monitor.noticeTimer = timer
  }

  private armWorkInactivityTimer(
    request: BotRequest,
    monitor: WorkStallMonitor,
    limitMs: number,
    now: number,
    options?: { forceDelayMs?: number },
  ): void {
    const dueAt =
      options?.forceDelayMs !== undefined
        ? now + Math.max(0, options.forceDelayMs)
        : monitor.lastActivityAt + limitMs
    if (
      options?.forceDelayMs === undefined &&
      monitor.inactivityTimer !== null &&
      monitor.inactivityLimitMs === limitMs &&
      monitor.inactivityDueAt <= dueAt
    ) {
      return
    }
    if (monitor.inactivityTimer !== null) clearTimeout(monitor.inactivityTimer)
    const remaining = Math.max(0, dueAt - now)
    monitor.inactivityDueAt = now + remaining
    monitor.inactivityLimitMs = limitMs
    const armedEpoch = monitor.activityEpoch
    const timer = setTimeout(() => {
      if (monitor.inactivityTimer !== timer) return
      monitor.inactivityTimer = null
      monitor.inactivityDueAt = 0
      monitor.inactivityLimitMs = 0
      void this.reachInactivityLimit(request.id, monitor, armedEpoch, limitMs)
    }, remaining)
    timer.unref?.()
    monitor.inactivityTimer = timer
  }

  /**
   * Synchronizes post-reply/delivery stall detection and inactivity timeout timers for a local
   * running Bot work request. Pauses/clears timers whenever the session runs a foreground tool,
   * waits on user approvals or child work, disconnects, ends, cancels, archives, or disposes.
   */
  syncWorkStallMonitor(
    request: BotRequest,
    options?: {
      activityKind?: 'activity' | 'state'
      deliveryReported?: boolean
      resetTurn?: boolean
    },
  ): void {
    const eligible =
      !this.host.disposed() &&
      request.targetHostId === null &&
      request.sessionId !== null &&
      request.status === 'running' &&
      !isBotRequestWaitingLimit(request) &&
      request.cutAt === undefined &&
      request.archivedAt === null &&
      this.host.requests.get(request.id) === request &&
      !this.host.isStoppingSession(null, request.sessionId)
    if (!eligible) {
      this.host.clearWorkStallMonitor(request.id)
      return
    }
    const bot = this.host.bots.get(request.botId)
    if (!bot) {
      this.host.clearWorkStallMonitor(request.id)
      return
    }
    const sessionId = request.sessionId!
    const now = this.host.now()
    let monitor = this.host.workStalls.get(request.id)
    if (monitor && (monitor.sessionId !== sessionId || options?.resetTurn)) {
      this.host.clearWorkStallMonitor(request.id)
      monitor = undefined
    }

    const snapshot = this.host.deps.sessions.workActivity?.(sessionId) ?? null
    if (!monitor) {
      monitor = {
        requestId: request.id,
        sessionId,
        lastActivityAt: Math.max(now, snapshot?.running ? snapshot.lastActivityAt : 0),
        activityEpoch: 1,
        segmentEntryId: snapshot?.segmentEntryId ?? null,
        deliveryReportedAt: options?.deliveryReported ? now : null,
        paused: false,
        stallNoticed: false,
        noticeTimer: null,
        noticeDueAt: 0,
        noticeThresholdMs: 0,
        inactivityTimer: null,
        inactivityDueAt: 0,
        inactivityLimitMs: 0,
      }
      this.host.workStalls.set(request.id, monitor)
      this.host.workStallSessionToRequest.set(sessionId, request.id)
    } else {
      let sawFreshActivity = false
      if (snapshot && snapshot.segmentEntryId !== monitor.segmentEntryId) {
        monitor.segmentEntryId = snapshot.segmentEntryId
        monitor.deliveryReportedAt = options?.deliveryReported ? now : null
        monitor.stallNoticed = false
        monitor.lastActivityAt = Math.max(monitor.lastActivityAt, snapshot.lastActivityAt, now)
        sawFreshActivity = true
      }
      if (options?.deliveryReported) {
        monitor.deliveryReportedAt = now
        monitor.lastActivityAt = Math.max(monitor.lastActivityAt, now)
        monitor.stallNoticed = false
        sawFreshActivity = true
      } else if (options?.activityKind === 'activity') {
        monitor.lastActivityAt = Math.max(
          monitor.lastActivityAt,
          snapshot?.lastActivityAt ?? 0,
          now,
        )
        monitor.stallNoticed = false
        sawFreshActivity = true
      } else if (snapshot?.running && snapshot.lastActivityAt > monitor.lastActivityAt) {
        monitor.lastActivityAt = snapshot.lastActivityAt
        monitor.stallNoticed = false
        sawFreshActivity = true
      }
      if (sawFreshActivity) monitor.activityEpoch++
    }

    const pausedByWork =
      this.host.hasOpenChildWork(request) ||
      this.hasTrackedWorkPermission(sessionId) ||
      (snapshot !== null &&
        (!snapshot.running || snapshot.hasActiveForegroundTool || snapshot.hasBlockingWait))
    if (pausedByWork) {
      monitor.paused = true
      this.host.clearWorkStallTimers(monitor)
      return
    }
    if (monitor.paused) {
      monitor.paused = false
      monitor.lastActivityAt = Math.max(monitor.lastActivityAt, now)
      monitor.activityEpoch++
    }

    const noticeThresholdMs = this.host.deps.workStallNoticeMs ?? DEFAULT_WORK_STALL_NOTICE_MS
    const hasPostWorkSignal =
      (snapshot?.hasFinalReply ?? false) || monitor.deliveryReportedAt !== null
    if (
      !monitor.stallNoticed &&
      hasPostWorkSignal &&
      Number.isFinite(noticeThresholdMs) &&
      noticeThresholdMs > 0
    ) {
      this.armWorkStallNoticeTimer(request, monitor, noticeThresholdMs, now)
    } else if (monitor.noticeTimer !== null) {
      clearTimeout(monitor.noticeTimer)
      monitor.noticeTimer = null
      monitor.noticeDueAt = 0
      monitor.noticeThresholdMs = 0
    }

    const inactivityMinutes = bot.limits.inactivityLimitMinutes ?? null
    if (inactivityMinutes !== null) {
      const limitMs = inactivityMinutes * (this.host.deps.minuteMs ?? 60_000)
      if (Number.isFinite(limitMs) && limitMs > 0) {
        this.armWorkInactivityTimer(request, monitor, limitMs, now)
      } else if (monitor.inactivityTimer !== null) {
        clearTimeout(monitor.inactivityTimer)
        monitor.inactivityTimer = null
        monitor.inactivityDueAt = 0
        monitor.inactivityLimitMs = 0
      }
    } else if (monitor.inactivityTimer !== null) {
      clearTimeout(monitor.inactivityTimer)
      monitor.inactivityTimer = null
      monitor.inactivityDueAt = 0
      monitor.inactivityLimitMs = 0
    }
  }

  /**
   * Fires when a running Bot work sub-session stays quiet past `workStallNoticeMs` after producing
   * a final reply or `report_delivery`. Sends a single non-destructive notice to the parent Bot.
   */
  private async handleWorkStallNoticeTimer(
    requestId: string,
    monitor: WorkStallMonitor,
    armedEpoch: number,
    thresholdMs: number,
  ): Promise<void> {
    if (this.host.disposed() || this.host.workStalls.get(requestId) !== monitor) return
    const request = this.host.requests.get(requestId)
    const bot = request ? this.host.bots.get(request.botId) : undefined
    if (
      !request ||
      !bot ||
      request.targetHostId !== null ||
      !request.sessionId ||
      request.sessionId !== monitor.sessionId ||
      request.status !== 'running' ||
      isBotRequestWaitingLimit(request) ||
      request.archivedAt !== null ||
      request.cutAt !== undefined ||
      this.host.isStoppingSession(null, request.sessionId) ||
      this.host.hasOpenChildWork(request) ||
      this.hasTrackedWorkPermission(request.sessionId) ||
      monitor.stallNoticed
    ) {
      return
    }

    const snapshot = this.host.deps.sessions.workActivity?.(request.sessionId) ?? null
    if (snapshot !== null) {
      if (!snapshot.running || snapshot.hasActiveForegroundTool || snapshot.hasBlockingWait) {
        return
      }
      if (snapshot.segmentEntryId !== monitor.segmentEntryId) {
        this.syncWorkStallMonitor(request)
        return
      }
      if (snapshot.lastActivityAt > monitor.lastActivityAt) {
        monitor.lastActivityAt = snapshot.lastActivityAt
        monitor.activityEpoch++
      }
    }

    const hasFinalReply = snapshot?.hasFinalReply ?? false
    const hasDelivery = monitor.deliveryReportedAt !== null
    if (!hasFinalReply && !hasDelivery) return

    const now = this.host.now()
    const remaining = monitor.lastActivityAt + thresholdMs - now
    if (monitor.activityEpoch !== armedEpoch && remaining > 0) {
      this.armWorkStallNoticeTimer(request, monitor, thresholdMs, now, { forceDelayMs: remaining })
      return
    }

    // Mark noticed synchronously before async I/O to prevent duplicate notices on concurrent wakes.
    const firingEpoch = monitor.activityEpoch
    monitor.stallNoticed = true
    const signal: 'reply' | 'delivery' | 'reply_and_delivery' =
      hasFinalReply && hasDelivery ? 'reply_and_delivery' : hasDelivery ? 'delivery' : 'reply'
    const replyPreview = await this.host.readWorkReply(request).catch(() => null)
    if (
      this.host.disposed() ||
      this.host.workStalls.get(requestId) !== monitor ||
      this.host.requests.get(requestId) !== request ||
      monitor.activityEpoch !== firingEpoch ||
      request.status !== 'running' ||
      isBotRequestWaitingLimit(request) ||
      request.archivedAt !== null ||
      request.cutAt !== undefined ||
      !request.sessionId ||
      this.host.isStoppingSession(null, request.sessionId)
    ) {
      return
    }

    const latestBot = this.host.bots.get(request.botId)
    if (!latestBot) return
    const silentMs = Math.max(this.host.now() - monitor.lastActivityAt, thresholdMs)
    const delivered = await this.deliverWorkStallNotice(latestBot, request, {
      silentMs,
      signal,
      replyPreview,
      lingeringTasks: snapshot?.lingeringBackgroundTasks ?? [],
    })
    this.host.deps.log(
      'info',
      `Detected stalled Bot work ${request.id} (signal=${signal}, noticed=${delivered ? 'yes' : 'no'})`,
    )
  }

  private readonly sending = new WeakMap<BotRequest, string>()
  async limitNotice(r: BotRequest, s: Partial<State>, end = 0, save: () => Promise<void>) {
    const { agentId, continuesAt: at } = r
    const key = `${end}:${at}`
    const bot = this.host.bots.get(r.botId)
    if (!bot || !at || at !== s.lastTurnContinuesAt) return
    if (r.limitNoticeKey === key || this.sending.get(r) === key) return
    const replyPreview = s.limitWindow?.trim() || s.error || null
    const data = { silentMs: 0, signal: 'reply' as const, replyPreview, lingeringTasks: [] }
    const valid = () => r.agentId === agentId && r.continuesAt === at
    const claim = () => this.sending.set(r, key)
    try {
      const sent = await this.deliverWorkStallNotice(bot, r, data, { valid, claim })
      if (this.sending.get(r) !== key || (!sent && r.agentId === agentId)) return
      r.limitNoticeKey = key
      if (!this.host.disposed()) await save().catch(() => {})
    } finally {
      if (this.sending.get(r) === key) this.sending.delete(r)
    }
  }
  /** Delivers a non-destructive stall notice for a still-running Bot work sub-session to its parent. */
  private async deliverWorkStallNotice(
    bot: Bot,
    request: BotRequest,
    details: {
      silentMs: number
      signal: 'reply' | 'delivery' | 'reply_and_delivery'
      replyPreview: string | null
      lingeringTasks: readonly string[]
    },
    wait?: { valid(): boolean; claim(): void },
  ): Promise<boolean> {
    if (this.host.disposed()) return false
    const h = this.host
    const ok = (r = request) =>
      !r.supersededBy && r.archivedAt === null && h.requests.get(r.id) === r
    const up = (r = request) => !!r.sessionId && !h.isStoppingSession(r.targetHostId, r.sessionId)
    const due = () => !h.disposed() && (wait?.valid() ?? h.workStalls.get(request.id)?.stallNoticed)
    const live = (r = request) => ok(r) && up(r) && !!due() && h.bots.get(bot.id)?.paused === false
    if (!live() || request.status !== 'running') return false
    const from: FromSession = {
      sessionId: request.sessionId ?? request.id,
      title: request.title,
      ...(request.targetHostId
        ? { hostId: request.targetHostId, hostName: request.targetHostName }
        : {}),
      report: false,
      event: { kind: 'work_stall', minutes: Math.max(1, Math.round(details.silentMs / 60_000)) },
      ...this.host.outsideMark(request),
    }
    if (wait) delete from.event

    if (request.parentRequestId) {
      const parent = this.host.requests.get(request.parentRequestId)
      const deliver = this.host.deps.sessions.deliverReport
      if (
        !parent ||
        BOT_TERMINAL_STATUSES.has(parent.status) ||
        !parent.sessionId ||
        !live(parent) ||
        parent.archivedAt !== null ||
        !deliver
      ) {
        return false
      }
      const text = workStallNoticeText(request, details)
      try {
        wait?.claim()
        const check = () => live() && live(parent) && !BOT_TERMINAL_STATUSES.has(parent.status)
        reportGuards.set(from, check)
        return (await deliver(parent.sessionId, text, from)) !== false
      } catch (error: unknown) {
        this.host.deps.log(
          'warn',
          `Could not deliver stall notice for Bot work ${request.id} to parent session ${parent.sessionId}: ${String(error)}`,
        )
        return false
      } finally {
        reportGuards.delete(from)
      }
    }

    if (request.source.kind === 'handoff') return false
    if (request.source.kind === 'webhook') return false
    if (request.source.kind === 'routine' && this.host.routineReportPolicyOf(request) === 'never') {
      return false
    }
    const currentBot = this.host.bots.get(bot.id)
    if (!currentBot || currentBot.paused) return false

    const source = request.source.kind === 'main' && request.source.sessionId
    const requestedChat = source || this.host.chatSessionOfRequest(currentBot, request)
    if (!requestedChat) return false

    const isSibling = requestedChat !== currentBot.mainSessionId
    let targetSessionId = requestedChat
    let redirected: RedirectedChatNote | undefined
    if (!this.host.isChatSessionActive(currentBot, requestedChat)) {
      const fallback = currentBot.mainSessionId
      if (
        !fallback ||
        fallback === requestedChat ||
        !this.host.isChatSessionActive(currentBot, fallback)
      ) {
        return false
      }
      const reason = this.host.unavailableChatReason(currentBot, requestedChat)
      redirected = this.host.redirectedChatMeta(currentBot, requestedChat, reason)
      targetSessionId = fallback
    }

    const rounds = this.host.unattendedRounds.get(currentBot.id) ?? 0
    if (
      currentBot.limits.maxUnattendedRounds !== null &&
      rounds >= currentBot.limits.maxUnattendedRounds
    ) {
      if (wait) return false
      this.host.deps.log(
        'warn',
        `Bot ${currentBot.id} reached unattended report limit (${currentBot.limits.maxUnattendedRounds}); skipping stall notice for ${request.id}.`,
      )
      return false
    }

    if (h.isStoppingSession(null, targetSessionId)) return false
    wait?.claim()
    const resetGen = this.host.unattendedRoundsResetGen.get(currentBot.id) ?? 0
    this.host.unattendedRounds.set(currentBot.id, rounds + 1)

    const sendToTarget = async (
      sessionId: string,
      redirectNote?: RedirectedChatNote,
    ): Promise<void> => {
      const activeChat = () => h.isChatSessionActive(h.bots.get(bot.id)!, sessionId)
      const isStillValid = () => live() && !h.isStoppingSession(null, sessionId) && activeChat()
      if (!isStillValid()) throw new Error('Notice no longer valid')
      const text = workStallNoticeText(request, {
        ...details,
        ...(redirectNote ? { redirected: redirectNote } : {}),
      })
      const isMain = sessionId === this.host.bots.get(currentBot.id)?.mainSessionId
      const pushedOther = isMain ? this.host.mainTurns.enqueue(sessionId, { kind: 'other' }) : false
      if (isMain) this.host.mainTurns.arm(sessionId)
      try {
        reportGuards.set(from, isStillValid)
        await this.host.deps.sessions.sendMessage(sessionId, [{ type: 'text', text }], {
          kettu: true,
          from,
        })
      } catch (error) {
        if (isMain) this.host.mainTurns.takeBackOther(sessionId, pushedOther)
        throw error
      }
    }

    this.host.flushingReports.set(
      currentBot.id,
      (this.host.flushingReports.get(currentBot.id) ?? 0) + 1,
    )
    try {
      await sendToTarget(targetSessionId, redirected)
      return true
    } catch (error: unknown) {
      if (this.host.disposed()) {
        this.host.rollbackUnattendedRound(currentBot.id, resetGen)
        return false
      }
      const latestBot = this.host.bots.get(currentBot.id)
      const shouldFallback =
        isSibling &&
        redirected === undefined &&
        latestBot !== undefined &&
        !latestBot.paused &&
        latestBot.mainSessionId !== null &&
        latestBot.mainSessionId !== targetSessionId &&
        this.host.isChatSessionActive(latestBot, latestBot.mainSessionId) &&
        (!this.host.isChatSessionActive(latestBot, targetSessionId) ||
          isArchivedOrMissingChatError(error))
      if (shouldFallback && latestBot?.mainSessionId) {
        const reason = this.host.unavailableChatReason(latestBot, targetSessionId, error)
        const note = this.host.redirectedChatMeta(latestBot, targetSessionId, reason)
        try {
          await sendToTarget(latestBot.mainSessionId, note)
          return true
        } catch (fallbackError: unknown) {
          this.host.rollbackUnattendedRound(currentBot.id, resetGen)
          this.host.deps.log(
            'warn',
            `Failed to deliver redirected stall notice for Bot work ${request.id}: ${String(fallbackError)}`,
          )
          return false
        }
      }
      this.host.rollbackUnattendedRound(currentBot.id, resetGen)
      this.host.deps.log(
        'warn',
        `Failed to deliver stall notice for Bot work ${request.id}: ${String(error)}`,
      )
      return false
    } finally {
      reportGuards.delete(from)
      const left = (this.host.flushingReports.get(currentBot.id) ?? 1) - 1
      if (left <= 0) this.host.flushingReports.delete(currentBot.id)
      else this.host.flushingReports.set(currentBot.id, left)
      this.host.deps.sessions.refreshRelease?.(targetSessionId)
      const mainId = this.host.bots.get(currentBot.id)?.mainSessionId
      if (mainId && mainId !== targetSessionId) {
        this.host.deps.sessions.refreshRelease?.(mainId)
      }
    }
  }

  /** Stops a running local Bot work session that exceeded its configured inactivity/stall timeout. */
  private async reachInactivityLimit(
    requestId: string,
    monitor: WorkStallMonitor,
    armedEpoch: number,
    limitMs: number,
  ): Promise<void> {
    if (this.host.disposed() || this.host.workStalls.get(requestId) !== monitor) return
    const request = this.host.requests.get(requestId)
    const bot = request ? this.host.bots.get(request.botId) : undefined
    const limitMinutes = bot?.limits.inactivityLimitMinutes ?? null
    if (
      !request ||
      !bot ||
      limitMinutes === null ||
      request.targetHostId !== null ||
      !request.sessionId ||
      request.sessionId !== monitor.sessionId ||
      request.status !== 'running' ||
      isBotRequestWaitingLimit(request) ||
      request.archivedAt !== null ||
      request.cutAt !== undefined ||
      this.host.isStoppingSession(null, request.sessionId) ||
      this.host.hasOpenChildWork(request) ||
      this.hasTrackedWorkPermission(request.sessionId)
    ) {
      return
    }

    const expectedLimitMs = limitMinutes * (this.host.deps.minuteMs ?? 60_000)
    const snapshot = this.host.deps.sessions.workActivity?.(request.sessionId) ?? null
    if (snapshot !== null) {
      if (!snapshot.running || snapshot.hasActiveForegroundTool || snapshot.hasBlockingWait) {
        return
      }
      if (snapshot.lastActivityAt > monitor.lastActivityAt) {
        monitor.lastActivityAt = snapshot.lastActivityAt
        monitor.activityEpoch++
      }
    }

    const now = this.host.now()
    const remaining = monitor.lastActivityAt + expectedLimitMs - now
    if ((monitor.activityEpoch !== armedEpoch || expectedLimitMs !== limitMs) && remaining > 0) {
      this.armWorkInactivityTimer(request, monitor, expectedLimitMs, now, {
        forceDelayMs: remaining,
      })
      return
    }

    const hadPostWorkSignal =
      (snapshot?.hasFinalReply ?? false) || monitor.deliveryReportedAt !== null
    const prevStatus = request.status
    request.status = 'failed'
    request.error = hadPostWorkSignal
      ? `Stopped after ${limitMinutes} minute${limitMinutes === 1 ? '' : 's'} of inactivity following a reply or delivery (possible lingering background task).`
      : `Stopped after ${limitMinutes} minute${limitMinutes === 1 ? '' : 's'} of inactivity.`
    request.endedAt = now
    request.updatedAt = now
    this.host.syncClock(request)
    this.host.clearWorkStallMonitor(request.id)

    if (hadPostWorkSignal) {
      const reply = await this.host.readWorkReply(request).catch(() => null)
      if (!this.host.disposed() && reply) request.summary = reply
    }

    if (request.sessionId) {
      try {
        const stop = this.host.deps.sessions.stopSession ?? this.host.deps.sessions.cancelSession
        await stop?.(request.sessionId)
      } catch (error) {
        this.host.deps.log(
          'warn',
          `Could not stop Bot work ${request.id} at its inactivity limit: ${String(error)}`,
        )
      }
    }
    if (this.host.disposed()) return
    this.host.deps.log(
      'info',
      `Bot work ${request.id} stopped at its ${limitMinutes}-minute inactivity limit`,
    )
    await this.host.finishRequest(bot, request, prevStatus)
  }
}
