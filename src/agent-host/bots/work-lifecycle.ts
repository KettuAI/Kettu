// Cohesive lifecycle helpers for Bot work requests: clearing stale approval/escalation state on
// archive/close/detach, pausing resumable work on `stop_session(cascade: false)`, and elevating
// in-flight read-only work orders under an existing `full` Bot grant.

import type { Project } from '@shared/agent-host'
import { grantLevelForTarget } from '@shared/bot-grants'
import {
  BOT_TERMINAL_STATUSES,
  botDefaultWorkVisibility,
  isBotWorkVisibility,
  type Bot,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRemoteEvent,
  type BotRequest,
  type BotTemporaryGrant,
  type BotWorkSessionState,
  type BotWorkVisibility,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { samePath } from '../paths'
import type { RemoteStops } from '../sessions/remote-cascade'
import type { BotManagerDeps } from './manager-deps'
import { queuedBotIds } from './queue-drainer'
import { elevateWorkPermission } from './request-worker'

/** Clears any lingering waiting/escalation pointers on a Bot work request; true if anything changed. */
export function clearWorkEscalationState(request: BotRequest): boolean {
  let changed = false
  if (request.waitingTitle !== null && request.waitingTitle !== undefined) {
    request.waitingTitle = null
    changed = true
  }
  if (request.escalatedEntryId !== null && request.escalatedEntryId !== undefined) {
    request.escalatedEntryId = null
    changed = true
  }
  if (request.escalatedSessionId !== null && request.escalatedSessionId !== undefined) {
    request.escalatedSessionId = null
    changed = true
  }
  if (request.waitingUserSince !== undefined) {
    delete request.waitingUserSince
    changed = true
  }
  if (request.askedAt !== undefined) {
    delete request.askedAt
    changed = true
  }
  if (request.releasedAt !== undefined) {
    delete request.releasedAt
    changed = true
  }
  return changed
}

let visibilitySeq = 0
const visibilityOrder = new WeakMap<object, number>()

export function nextVisibilitySeq(): number {
  return ++visibilitySeq
}

export function tagVis<T extends object>(snapshot: T, source?: number | object): T {
  const inherited =
    source && typeof source === 'object' ? visibilityOrder.get(tagVis(source)) : source
  visibilityOrder.set(snapshot, inherited ?? visibilityOrder.get(snapshot) ?? ++visibilitySeq)
  return snapshot
}

export function remoteEventWorkState(
  event: Extract<BotRemoteEvent, { kind: 'session_update' }>,
): BotWorkSessionState {
  const eventState: BotWorkSessionState = {
    status: event.status,
    permissionCount: event.permissionCount,
    error: event.error ?? null,
    lastTurnEndedAt: event.lastTurnEndedAt ?? null,
    ...(event.lastTurnReason !== undefined ? { lastTurnReason: event.lastTurnReason } : {}),
    ...(event.lastTurnContinuesAt !== undefined
      ? { lastTurnContinuesAt: event.lastTurnContinuesAt }
      : {}),
    workPending: event.workPending === true,
    ...(event.archivedAt !== undefined ? { archivedAt: event.archivedAt } : {}),
    ...(event.interrupted !== undefined ? { interrupted: event.interrupted } : {}),
    ...(isBotWorkVisibility(event.visibility) ? { visibility: event.visibility } : {}),
    ...(event.droppedCalls ? { droppedCalls: event.droppedCalls } : {}),
  }
  return tagVis(eventState, event)
}

export function isUnregisteredExtraFolder(
  projects: readonly Project[],
  platform: Platform,
  request: Pick<BotRequest, 'targetHostId' | 'extraFolder' | 'projectPath'>,
): boolean {
  if (!request.extraFolder || request.targetHostId !== null) return false
  return !projects.some(
    (project) =>
      samePath(project.path, request.projectPath, platform) ||
      (project.folders?.some((folder) => samePath(folder, request.projectPath, platform)) ?? false),
  )
}

export function defaultBotWorkVisibility(
  host: Pick<WorkLifecycleHost, 'bots' | 'deps' | 'findLatestRequestForSession'>,
  botId: string,
  sessionId?: string,
): BotWorkVisibility {
  const request = sessionId ? host.findLatestRequestForSession(null, sessionId) : undefined
  if (
    request?.workspace ||
    (request && isUnregisteredExtraFolder(host.deps.projects(), host.deps.platform, request))
  ) {
    return 'bot_private'
  }
  return botDefaultWorkVisibility(host.bots.get(botId))
}

export function launchBotWorkVisibility(
  host: Pick<WorkLifecycleHost, 'deps'>,
  bot: Bot,
  request: Pick<
    BotRequest,
    'workspace' | 'visibility' | 'targetHostId' | 'extraFolder' | 'projectPath'
  >,
): BotWorkVisibility {
  if (request.workspace) return 'bot_private'
  if (isBotWorkVisibility(request.visibility)) return request.visibility
  if (isUnregisteredExtraFolder(host.deps.projects(), host.deps.platform, request)) {
    return 'bot_private'
  }
  return botDefaultWorkVisibility(bot)
}

export function syncRequestVisibility(
  request: BotRequest,
  visibility: unknown,
  source?: number | object,
  host?: Pick<WorkLifecycleHost, 'persistRequests' | 'emitRequest'>,
): boolean {
  const order =
    source && typeof source === 'object'
      ? (visibilityOrder.get(tagVis(source)) ?? 0)
      : (source ?? ++visibilitySeq)
  if (request.workspace || !isBotWorkVisibility(visibility)) return false
  if (order < (visibilityOrder.get(request) ?? 0)) return false
  visibilityOrder.set(request, order)
  if (request.visibility === visibility) return false
  request.visibility = visibility
  if (host) {
    void host.persistRequests()
    host.emitRequest(request)
  }
  return true
}

/**
 * Settles `waiting_user` and `approval_timeout` requests to terminal `cancelled` and clears all
 * escalation pointers when a Bot work request is archived, closed, or detached. Leaves non-waiting
 * requests (such as `running` archived directly) with their status intact while still clearing
 * stale escalation fields.
 */
export function settleClosedOrArchivedWaitingState(request: BotRequest, now: number): boolean {
  let changed = clearWorkEscalationState(request)
  if (request.status === 'waiting_user' || request.status === 'approval_timeout') {
    request.status = 'cancelled'
    request.endedAt = now
    changed = true
  }
  return changed
}

/**
 * Transitions an open Bot work request into the resumable `paused` state for
 * `stop_session(cascade: false)` without marking it terminally `cancelled`.
 */
export function applyPausedSessionStop(request: BotRequest, now: number): void {
  request.status = 'paused'
  clearWorkEscalationState(request)
  delete request.cutAt
  delete request.reconnectedAt
  delete request.queuedSince
  delete request.queueAt
  request.endedAt = null
  request.updatedAt = now
}

/**
 * Whether an owner-direct Bot chat may elevate an in-flight, paused, or idle delivered Bot work
 * request's permission ceiling in place: requires an unarchived, non-outside, non-routine,
 * non-workspace work request belonging to `bot`, plus an existing `full` grant covering the
 * request's target. Terminal statuses other than idle `delivered` (such as `cancelled`, `failed`,
 * or `expired`) remain strictly rejected.
 */
export function canElevateBotWorkRequest(params: {
  bot: Bot
  request: BotRequest
  temporaryGrants: readonly BotTemporaryGrant[]
  platform: Platform
  isOwnerDirectChat: boolean
  isFromOutside: boolean
  isIdle?: boolean
}): boolean {
  const { bot, request, temporaryGrants, platform, isOwnerDirectChat, isFromOutside, isIdle } =
    params
  if (!isOwnerDirectChat || isFromOutside) return false
  if (request.botId !== bot.id) return false
  if (request.archivedAt !== null) return false
  if (BOT_TERMINAL_STATUSES.has(request.status)) {
    if (request.status !== 'delivered' || isIdle === false) return false
  }
  if (request.source.kind === 'routine' || request.handoffOrigin === 'routine') return false
  if (request.handoffOrigin === 'outside') return false
  if (request.workspace) return false
  const grant = grantLevelForTarget(
    bot.grants,
    temporaryGrants,
    {
      hostId: request.targetHostId,
      path: request.projectPath,
      source: request.extraFolder ? 'extra_folder' : 'project',
    },
    platform,
  )
  return grant === 'full'
}

/** Narrow host contract for `BotWorkLifecycle`, keeping `manager.ts` cohesive and below cap. */
export interface WorkLifecycleHost {
  readonly deps: BotManagerDeps
  readonly bots: ReadonlyMap<string, Bot>
  readonly requests: ReadonlyMap<string, BotRequest>
  readonly pendingReports: ReadonlyMap<string, BotRequest[]>
  readonly reportTimers: ReadonlyMap<string, ReturnType<typeof setTimeout>>
  readonly readingWorkReply: ReadonlySet<string>
  readonly suppressedDeliveries: Set<string>
  readonly folderReported: Set<string>
  readonly heldAnswers: Map<string, unknown>
  readonly pendingRework: Map<string, unknown>
  readonly wakeBoundaries: Map<string, unknown>
  readonly lastWaitingProbeFailure: Map<string, unknown>
  readonly requestChildHandoffs: Map<string, unknown>
  disposed(): boolean
  now(): number
  load(): Promise<void>
  findLatestRequestForSession(
    targetHostId: string | null,
    sessionId: string,
  ): BotRequest | undefined
  botIdOfChat(sessionId: string): string | null
  botIdOfMainSession(sessionId: string): string | null
  isOutsideChat(bot: Bot, sessionId: string): boolean
  isNarrowTurn(sessionId: string): boolean
  isRequestFromOutside(request: BotRequest): boolean
  platformForTarget(targetHostId: string | null, fallback?: Platform | null): Platform
  temporaryGrantsFor(botId: string, sessionId: string): readonly BotTemporaryGrant[]
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null
  releaseStopGuard(stopId: string | undefined): void
  collectStoppedRequests(
    targetHostId: string | null,
    sessionIds: ReadonlySet<string>,
    cascade: boolean,
  ): BotRequest[]
  dropPendingReport(botId: string, requestId: string): boolean
  dropQueuedMainReports(
    botId: string,
    mainSessionId: string,
    stoppedSessionIds: readonly string[],
    hostId: string | null,
  ): number
  releaseStartupAutoResumeSlot(requestId: string): boolean
  syncClock(request: BotRequest): void
  clearWorkStallMonitor(requestId: string): void
  settleAllWorkPermissions(workSessionId: string, result: 'cancelled' | 'withdrawn'): Promise<void>
  callRemote(call: BotRemoteCall): Promise<BotRemoteAnswer>
  armReportTimer(botId: string): void
  syncMainDispatchCard(bot: Bot, request: BotRequest): void
  emitRequest(request: BotRequest): void
  emitBotChanged(bot: Bot): Promise<unknown>
  persistRequests(): Promise<void>
  persistHandoffs(): Promise<void>
  onRequestCancelled?(requestId: string, sessionId: string | null): void
  reconcileHandoffsForRequest(request: BotRequest, options: { allowSettle: boolean }): Promise<void>
  refreshReleaseForRequest(bot: Bot | undefined, request: BotRequest): void
  drainAfter(request: BotRequest): void
  scheduleDrainForBots(botIds: Iterable<string>): void
}

/** Checks whether an owner-direct Bot chat may elevate an in-flight read-only work order. */
export function canElevateWorkOrder(
  host: WorkLifecycleHost,
  callerSessionId: string,
  targetHostId: string | null,
  sessionId: string,
): boolean {
  const request = host.findLatestRequestForSession(targetHostId, sessionId)
  const bot = request ? host.bots.get(request.botId) : undefined
  if (!request || !bot) return false
  const callerBotId = host.botIdOfChat(callerSessionId) ?? host.botIdOfMainSession(callerSessionId)
  const isOwnerDirectChat =
    callerBotId === bot.id &&
    !host.isOutsideChat(bot, callerSessionId) &&
    !host.isNarrowTurn(callerSessionId)
  const isIdle =
    request.targetHostId !== null || !request.sessionId
      ? true
      : !host.deps.sessions.isSessionRunning(request.sessionId) &&
        host.deps.sessions.isSessionWaiting?.(request.sessionId) !== true
  return canElevateBotWorkRequest({
    bot,
    request,
    temporaryGrants: host.temporaryGrantsFor(bot.id, callerSessionId),
    platform: host.platformForTarget(request.targetHostId, request.targetPlatform),
    isOwnerDirectChat,
    isFromOutside: host.isRequestFromOutside(request),
    isIdle,
  })
}

/** Elevates an in-flight read-only work order in place after `switch_session_agent` switches its mode. */
export async function elevateWorkOrder(
  host: WorkLifecycleHost,
  params: {
    callerSessionId: string
    targetHostId: string | null
    sessionId: string
    agentId: AgentId
    mode: string
  },
): Promise<boolean> {
  await host.load()
  if (!canElevateWorkOrder(host, params.callerSessionId, params.targetHostId, params.sessionId)) {
    return false
  }
  const request = host.findLatestRequestForSession(params.targetHostId, params.sessionId)
  const bot = request ? host.bots.get(request.botId) : undefined
  if (!request || !bot) return false
  if (
    !elevateWorkPermission(request, {
      agentId: params.agentId,
      mode: params.mode,
      maxLevel: 'full',
    })
  ) {
    return false
  }
  request.updatedAt = host.now()
  if (request.targetHostId === null && request.sessionId && request.level === 'full') {
    await host.deps.sessions.lowerBotWork?.(request.sessionId, 'full').catch(() => {})
  }
  await host.persistRequests()
  host.syncMainDispatchCard(bot, request)
  host.emitRequest(request)
  await host.emitBotChanged(bot)
  return true
}

/** Settles pending permissions, escalation pointers, and waiting state for a detached work session. */
export async function settleDetachedWork(
  host: WorkLifecycleHost,
  sessionId: string,
): Promise<void> {
  const matching = [...host.requests.values()].filter(
    (r) => r.targetHostId === null && r.sessionId === sessionId,
  )
  const now = host.now()
  const touched: BotRequest[] = []
  const affectedBots = new Set<string>()
  for (const req of matching) {
    host.heldAnswers.delete(req.id)
    host.pendingRework.delete(req.id)
    host.wakeBoundaries.delete(req.id)
    host.clearWorkStallMonitor(req.id)
    host.dropPendingReport(req.botId, req.id)
    const clearedWaiting = settleClosedOrArchivedWaitingState(req, now)
    const newlyArchived = req.archivedAt === null
    if (newlyArchived) req.archivedAt = now
    if (!clearedWaiting && !newlyArchived) continue
    req.updatedAt = now
    host.syncClock(req)
    touched.push(req)
    affectedBots.add(req.botId)
  }
  await host.settleAllWorkPermissions(sessionId, 'withdrawn')
  if (touched.length === 0) return
  for (const req of touched) {
    const bot = host.bots.get(req.botId)
    if (bot) host.syncMainDispatchCard(bot, req)
    host.emitRequest(req)
  }
  await host.persistRequests()
  for (const botId of affectedBots) {
    const bot = host.bots.get(botId)
    if (bot) await host.emitBotChanged(bot)
  }
  for (const req of touched) {
    await host.reconcileHandoffsForRequest(req, { allowSettle: true })
    host.refreshReleaseForRequest(host.bots.get(req.botId), req)
    host.drainAfter(req)
  }
}

/**
 * Finalizes `stop_session` for matching Bot work requests: `cascade: false` pauses open work in
 * a resumable `paused` state, while `cascade: true` establishes terminal `cancelled`.
 */
export async function finalizeStoppedWork(
  host: WorkLifecycleHost,
  params: {
    stopId?: string
    callerSessionId: string
    targetHostId: string | null
    sessionIds: readonly string[]
    cascade: boolean
  },
): Promise<RemoteStops> {
  const elsewhere: RemoteStops = { stopped: [], failed: [] }
  host.releaseStopGuard(params.stopId)
  if (host.disposed()) return elsewhere
  await host.load()
  if (host.disposed()) return elsewhere

  const idSet = new Set(params.sessionIds)
  const matched = host.collectStoppedRequests(params.targetHostId, idSet, params.cascade)
  const matchedIds = new Set(matched.map((req) => req.id))
  const pauseOnly = !params.cascade
  const touchedBots = new Set<string>()
  const cancelledRequests: BotRequest[] = []
  const pausedRequests: BotRequest[] = []
  let clearedChildOutcomes = false

  for (const request of matched) {
    const bot = host.bots.get(request.botId)
    const droppedPending = host.dropPendingReport(request.botId, request.id)
    const wasReading = host.readingWorkReply.has(request.id)
    const wasSuppressed = host.suppressedDeliveries.delete(request.id)
    const reportChat = bot ? host.chatSessionOfRequest(bot, request) : null
    const droppedMain =
      bot && reportChat && request.sessionId
        ? host.dropQueuedMainReports(bot.id, reportChat, [request.sessionId], request.targetHostId)
        : 0
    const parent = request.parentRequestId ? host.requests.get(request.parentRequestId) : undefined
    const droppedFolder =
      parent?.sessionId && request.sessionId && host.deps.sessions.dropPendingReports
        ? host.deps.sessions.dropPendingReports(
            parent.sessionId,
            [request.sessionId],
            request.targetHostId,
          )
        : 0
    const unReportedChild =
      Boolean(request.parentRequestId) &&
      parent !== undefined &&
      !BOT_TERMINAL_STATUSES.has(parent.status) &&
      !host.folderReported.has(request.id)
    const wasOpen = !BOT_TERMINAL_STATUSES.has(request.status)
    const shouldStop = pauseOnly
      ? wasOpen
      : wasOpen ||
        droppedPending ||
        wasReading ||
        wasSuppressed ||
        droppedMain > 0 ||
        droppedFolder > 0 ||
        unReportedChild

    if (!shouldStop) continue

    const now = host.now()
    host.heldAnswers.delete(request.id)
    host.pendingRework.delete(request.id)
    host.wakeBoundaries.delete(request.id)
    host.lastWaitingProbeFailure.delete(request.id)
    host.releaseStartupAutoResumeSlot(request.id)
    if (pauseOnly) {
      applyPausedSessionStop(request, now)
    } else {
      request.status = 'cancelled'
      clearWorkEscalationState(request)
      request.summary = null
      request.error = null
      if (host.requestChildHandoffs.delete(request.id)) clearedChildOutcomes = true
      host.onRequestCancelled?.(request.id, request.sessionId)
      delete request.cutAt
      delete request.reconnectedAt
      delete request.queuedSince
      delete request.queueAt
      request.endedAt = now
      request.updatedAt = now
    }
    host.syncClock(request)
    host.clearWorkStallMonitor(request.id)

    if (!pauseOnly && request.parentRequestId) {
      const stoppedByParent =
        parent?.sessionId === params.callerSessionId ||
        matchedIds.has(request.parentRequestId) ||
        (parent !== undefined && BOT_TERMINAL_STATUSES.has(parent.status))
      if (stoppedByParent) {
        host.folderReported.add(request.id)
      }
    }

    if (request.sessionId) {
      await host.settleAllWorkPermissions(request.sessionId, 'cancelled')
      // Cascaded nested hand-off sessions are not direct sub-sessions of the stopped session,
      // so SessionManager.stopSession did not stop them yet.
      const alreadyStoppedBySessionManager =
        request.targetHostId === params.targetHostId && idSet.has(request.sessionId)
      if (!alreadyStoppedBySessionManager) {
        if (request.targetHostId === null) {
          if (host.deps.sessions.stopSession) {
            await host.deps.sessions.stopSession(request.sessionId).catch(() => {})
          } else {
            await host.deps.sessions.archiveSession(request.sessionId).catch(() => {})
          }
        } else {
          const answer = await host.callRemote({
            kind: 'stop_session',
            hostId: request.targetHostId,
            sessionId: request.sessionId,
          })
          const ref = {
            id: request.sessionId,
            title: request.title,
            hostId: request.targetHostId,
            hostName: request.targetHostName,
          }
          if (!answer.ok) elsewhere.failed.push({ ...ref, reason: answer.message })
          else if (wasOpen) elsewhere.stopped.push(ref)
        }
      }
    }
    if (host.disposed()) return elsewhere

    if (pauseOnly) pausedRequests.push(request)
    else cancelledRequests.push(request)
    touchedBots.add(request.botId)
    if (bot) host.syncMainDispatchCard(bot, request)
    host.emitRequest(request)
  }

  // Also drop any queued reports in the caller's Bot main session if the stopped session was
  // outside the Bot request ledger.
  const callerBotId = host.botIdOfChat(params.callerSessionId)
  if (callerBotId && params.sessionIds.length > 0) {
    host.dropQueuedMainReports(
      callerBotId,
      params.callerSessionId,
      params.sessionIds,
      params.targetHostId,
    )
  }

  // Re-arm report timers for any unrelated pending reports that were deferred during the stop.
  for (const [botId, items] of host.pendingReports) {
    if (items.length > 0 && !host.reportTimers.has(botId)) {
      host.armReportTimer(botId)
    }
  }

  if (cancelledRequests.length > 0 || pausedRequests.length > 0) {
    await host.persistRequests()
    if (clearedChildOutcomes) await host.persistHandoffs()
    if (host.disposed()) return elsewhere
    for (const botId of touchedBots) {
      const bot = host.bots.get(botId)
      if (bot) await host.emitBotChanged(bot)
    }
    for (const request of cancelledRequests) {
      await host.reconcileHandoffsForRequest(request, { allowSettle: true })
      host.refreshReleaseForRequest(host.bots.get(request.botId), request)
    }
    for (const request of pausedRequests) {
      await host.reconcileHandoffsForRequest(request, { allowSettle: false })
      host.refreshReleaseForRequest(host.bots.get(request.botId), request)
    }
    host.scheduleDrainForBots(queuedBotIds(host.requests.values(), { include: touchedBots }))
  }
  return elsewhere
}
