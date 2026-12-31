// Cohesive lifecycle helpers for Bot work requests: clearing stale approval/escalation state on
// archive/close/detach, pausing resumable work on `stop_session(cascade: false)`, and elevating
// read-only work orders under an existing `full` Bot grant.

import {
  effectiveBotRequestLevel,
  grantLevelForTarget,
  grantLevelRank,
  minGrantLevel,
  type BotGrantTarget,
} from '@shared/bot-grants'
import {
  BOT_TERMINAL_STATUSES,
  type Bot,
  type BotGrantLevel,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
  type BotSessionRef,
  type BotTemporaryGrant,
} from '@shared/bots'
import type { Platform } from '@shared/platform'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { RemoteStops } from '../sessions/remote-cascade'
import type { BotTargets } from './bot-targets'
import { folderBusy } from './folder-busy'
import type { BotManagerDeps } from './manager-deps'
import { queuedBotIds } from './queue-drainer'
import type { RequestLedger } from './request-ledger'
import { elevateWorkPermission, levelForMode, workPermissionCeiling } from './request-worker'
import type { WriterProbe } from './webhook-fields'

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
 * Whether paused work here, which gave its folder up, stays so whatever its session does: while
 * other work has the folder, as a turn that starts then is refused (see `workHeldUp`), and while
 * the session only shows a card to answer, which is no turn.
 */
export function staysPaused(
  request: BotRequest,
  session: { status: string; permissionCount: number },
  folderTaken: boolean,
): boolean {
  if (request.status !== 'paused' || request.targetHostId !== null) return false
  if (folderTaken) return true
  const runs = ['running', 'starting', 'awaiting_permission'].includes(session.status)
  return !runs && session.permissionCount > 0
}

/**
 * Whether an owner-direct Bot chat may elevate a Bot work request's permission ceiling in place:
 * requires an unarchived, non-outside, non-routine work request belonging to `bot` that is open, or
 * delivered on this computer, plus an existing `full` grant covering the request's target.
 */
export function canElevateBotWorkRequest(params: {
  bot: Bot
  request: BotRequest
  /** What the Bot's grants give the request's target now; null when none covers it. */
  grant: BotGrantLevel | null
  isOwnerDirectChat: boolean
  isFromOutside: boolean
}): boolean {
  const { bot, request, grant, isOwnerDirectChat, isFromOutside } = params
  if (!isOwnerDirectChat || isFromOutside) return false
  if (request.botId !== bot.id) return false
  if (request.archivedAt !== null) return false
  // Another computer keeps the read-only scope its session started with, so delivered work there
  // cannot be elevated from here.
  const delivered =
    request.status === 'delivered' && request.targetHostId === null && !request.supersededBy
  if (BOT_TERMINAL_STATUSES.has(request.status) && !delivered) return false
  if (request.source.kind === 'routine' || request.handoffOrigin === 'routine') return false
  if (request.handoffOrigin === 'outside') return false
  if (request.workspace) return false
  return grant === 'full'
}

/** Narrow host contract for `BotWorkLifecycle`, keeping `manager.ts` cohesive and below cap. */
export interface WorkLifecycleHost {
  readonly deps: BotManagerDeps
  readonly bots: ReadonlyMap<string, Bot>
  readonly requests: RequestLedger
  readonly targets: Pick<BotTargets, 'discoverAllTargets' | 'authorizeTarget'>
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
  userSessionLevel(
    botId: string,
    sessionId: string,
    ref: BotSessionRef | null,
    target: BotGrantTarget & { projectPath: string; platform: Platform },
  ): BotGrantLevel | null
  /** The work changing files in the same folder that `work` must wait for. */
  writerAhead(work: WriterProbe): BotRequest | null
  /** The work that one which stopped waits for before it changes its folder again. */
  folderWriter(request: BotRequest): BotRequest | null
  findLatestRequestForSession(
    targetHostId: string | null,
    sessionId: string,
  ): BotRequest | undefined
  botIdOfChat(sessionId: string): string | null
  botIdOfMainSession(sessionId: string): string | null
  isOutsideChat(bot: Bot, sessionId: string): boolean
  isNarrowTurn(sessionId: string): boolean
  isRequestFromOutside(request: BotRequest): boolean
  temporaryGrantsFor(botId: string, sessionId: string): readonly BotTemporaryGrant[]
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null
  isStoppingSession(targetHostId: string | null, sessionId: string): boolean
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

/** The latest work order of a session with its Bot, also once it has left memory. */
async function workOrderOf(
  host: WorkLifecycleHost,
  targetHostId: string | null,
  sessionId: string,
): Promise<{ bot: Bot; request: BotRequest } | null> {
  await host.load()
  if (!host.findLatestRequestForSession(targetHostId, sessionId)) {
    await host.requests.recallSession(sessionId)
  }
  const request = host.findLatestRequestForSession(targetHostId, sessionId)
  const bot = request ? host.bots.get(request.botId) : undefined
  return request && bot ? { bot, request } : null
}

/**
 * Where a work order runs, resolved as a dispatch does: through symlinks, and by the innermost
 * project around it. Null when nothing grants it any more.
 */
async function workTargetNow(
  host: WorkLifecycleHost,
  bot: Bot,
  request: BotRequest,
  temporaryGrants: readonly BotTemporaryGrant[],
): Promise<(BotGrantTarget & { platform: Platform }) | null> {
  const { targetHostId: hostId, projectPath } = request
  const targets = await host.targets.discoverAllTargets(
    hostId === null ? { skipRemote: true } : { allowCached: true },
  )
  const verdict = await host.targets.authorizeTarget(
    bot,
    hostId,
    projectPath,
    targets,
    temporaryGrants,
  )
  if (!verdict.ok) return null
  const { project, source, inheritedProjectPath } = verdict
  return {
    hostId,
    path: project.path,
    source,
    inheritedProjectPath,
    platform: verdict.host.platform,
  }
}

/**
 * How far a switch of the Bot's own work may go: what covers its project or folder now, and no
 * further than the work was given. Null for work in the Bot's own folder here and any other session.
 */
export async function workSwitchLevel(
  host: WorkLifecycleHost,
  callerSessionId: string,
  targetHostId: string | null,
  sessionId: string,
): Promise<BotGrantLevel | null> {
  const order = await workOrderOf(host, targetHostId, sessionId)
  if (!order) return null
  const { bot, request } = order
  const ref = host.deps.sessions.botRefOf?.(callerSessionId) ?? null
  const callerBotId =
    host.botIdOfChat(callerSessionId) ?? host.botIdOfMainSession(callerSessionId) ?? ref?.botId
  if (callerBotId !== bot.id) return null
  // Work in the Bot's own folder is on another computer once the Bot has moved from there.
  if (request.workspace) return targetHostId === null ? null : effectiveBotRequestLevel(request)
  const temporaryGrants = host.temporaryGrantsFor(bot.id, callerSessionId)
  const target = await workTargetNow(host, bot, request, temporaryGrants)
  const level =
    target &&
    host.userSessionLevel(bot.id, callerSessionId, ref, { ...target, projectPath: target.path })
  return minGrantLevel(level ?? 'commands', effectiveBotRequestLevel(request))
}

/** The mode a work order is to be raised for. */
export interface WorkRaise {
  callerSessionId: string
  targetHostId: string | null
  sessionId: string
  agentId: AgentId
  mode: string
}

/** The mode alone, with the agent it is a mode of. */
export type RaiseMode = Pick<WorkRaise, 'agentId' | 'mode'>

/** Whether the order's level covers `mode` already. A mode of unknown reach may run commands. */
function coversMode(request: BotRequest, agentId: AgentId, mode: string): boolean {
  const level = levelForMode(agentId, mode) ?? 'commands'
  return grantLevelRank(level) <= grantLevelRank(workPermissionCeiling(request))
}

/**
 * Fails where a dispatch would have given the raised work a worktree: in a project with a
 * repository. Only a dispatch that asks for it may write on the current branch, even where the
 * project lets Bots do so. Kettu cannot tell for a project on another computer.
 */
async function assertNeedsNoWorktree(
  host: WorkLifecycleHost,
  request: BotRequest,
  target: Awaited<ReturnType<typeof workTargetNow>>,
): Promise<void> {
  if (target?.source !== 'project') return
  const { hostId, path } = target
  if (hostId === null && (await host.deps.sessions.hasRepository?.(path)) === false) return
  throw new HostError(
    'restricted',
    `"${request.title}" was started read-only, so it has no worktree of its own in this project ` +
      'and cannot be raised to change files. Start new work with start_session instead.',
  )
}

/**
 * Whether an order may go as far as `mode`. Read-only work has no copy of its own, so it will change
 * the folder itself, and may not while other work does.
 */
async function raiseFor(
  host: WorkLifecycleHost,
  request: BotRequest,
  target: Awaited<ReturnType<typeof workTargetNow>>,
  { agentId, mode }: RaiseMode,
): Promise<boolean> {
  if (coversMode(request, agentId, mode)) return true
  const level = levelForMode(agentId, mode)
  if (level === null) return false
  if (request.worktree || workPermissionCeiling(request) !== 'read') return true
  await assertNeedsNoWorktree(host, request, target)
  const ahead = host.writerAhead({ ...request, level, requestedMode: null, inPlace: true })
  if (!ahead) return true
  throw new HostError(
    'busy',
    `"${ahead.title}" is changing files in the same folder. Raise this work once that has ended.`,
  )
}

/**
 * Whether an owner-direct Bot chat may elevate a read-only work order, for `raise` when given.
 * Fails while other work changes files in the folder the raised work would, and where it would need
 * a worktree it does not have.
 */
export async function canElevateWorkOrder(
  host: WorkLifecycleHost,
  callerSessionId: string,
  targetHostId: string | null,
  sessionId: string,
  raise?: RaiseMode,
): Promise<boolean> {
  const order = await workOrderOf(host, targetHostId, sessionId)
  if (!order) return false
  const { request } = order
  const temporaryGrants = host.temporaryGrantsFor(request.botId, callerSessionId)
  const target = await workTargetNow(host, order.bot, request, temporaryGrants)
  // Its grants may have changed meanwhile.
  const bot = host.bots.get(request.botId)
  if (!bot) return false
  const callerBotId = host.botIdOfChat(callerSessionId) ?? host.botIdOfMainSession(callerSessionId)
  const isOwnerDirectChat =
    callerBotId === bot.id &&
    !host.isOutsideChat(bot, callerSessionId) &&
    !host.isNarrowTurn(callerSessionId)
  const allowed = canElevateBotWorkRequest({
    bot,
    request,
    grant: target && grantLevelForTarget(bot.grants, temporaryGrants, target, target.platform),
    isOwnerDirectChat,
    isFromOutside: host.isRequestFromOutside(request),
  })
  return allowed && (!raise || raiseFor(host, request, target, raise))
}

/** Whether a work session here is no longer the Bot's, such as one the user took over. */
export function hasLeftBot(
  { sessions }: Pick<BotManagerDeps, 'sessions'>,
  { botId, targetHostId }: BotRequest,
  sessionId: string,
): boolean {
  if (targetHostId !== null || !sessions.botRefOf) return false
  const ref = sessions.botRefOf(sessionId)
  return ref?.role !== 'work' || ref.botId !== botId
}

/**
 * Why no turn may start in a work session here now: other work is changing the folder that its own
 * work changes too. Null for any other session, and while its own work is changing the folder. For
 * `starts`, see `botWorkHeldUp`.
 */
export async function workHeldUp(
  host: WorkLifecycleHost,
  sessionId: string,
  starts?: 'now' | 'later',
): Promise<HostError | null> {
  const order = await workOrderOf(host, null, sessionId)
  if (!order || hasLeftBot(host.deps, order.request, sessionId)) return null
  const { request } = order
  // While it is being stopped its order still says what it was before.
  if (starts && (request.status === 'cancelled' || host.isStoppingSession(null, sessionId))) {
    return new HostError('conflict', t('session.waiting.decision.stopped'))
  }
  const ahead = host.folderWriter(request)
  if (!ahead && starts === 'now' && request.status === 'paused' && request.archivedAt === null) {
    request.status = 'running'
    request.updatedAt = host.now()
    host.syncClock(request)
    host.emitRequest(request)
    await host.persistRequests()
  }
  return ahead ? folderBusy(ahead.title) : null
}

/**
 * Has a session note what it goes back to before it is switched for a raise, so that it runs
 * nothing above its order whatever comes in between. False when it could not, and then the switch
 * must not be made.
 */
export async function startWorkRaise(
  host: WorkLifecycleHost,
  { targetHostId, sessionId, agentId, mode }: WorkRaise,
): Promise<boolean> {
  const request = host.findLatestRequestForSession(targetHostId, sessionId)
  if (targetHostId !== null || !request || coversMode(request, agentId, mode)) return true
  const level = workPermissionCeiling(request)
  return (await host.deps.sessions.lowerBotWork?.(sessionId, level, 'start')) === true
}

/**
 * Elevates a read-only work order in place, and its session with it, after `switch_session_agent`
 * switches the mode. False when the order may not go that far: neither has changed then.
 */
export async function elevateWorkOrder(
  host: WorkLifecycleHost,
  params: WorkRaise,
): Promise<boolean> {
  const { callerSessionId, targetHostId, sessionId, agentId, mode } = params
  if (!(await canElevateWorkOrder(host, callerSessionId, targetHostId, sessionId, params))) {
    return false
  }
  const request = host.findLatestRequestForSession(targetHostId, sessionId)
  const bot = request ? host.bots.get(request.botId) : undefined
  if (!request || !bot) return false
  const { sessions } = host.deps
  const asked = levelForMode(agentId, mode)
  if (coversMode(request, agentId, mode)) {
    if (targetHostId !== null || asked === null) return true
    return (await sessions.lowerBotWork?.(sessionId, asked, 'covered')) !== false
  }
  const { level, scope, requestedMode, inPlace, updatedAt } = request
  const before = { level, scope, requestedMode, inPlace, updatedAt }
  const restore = () => Object.assign(request, before)
  elevateWorkPermission(request, { agentId, mode, maxLevel: 'full' })
  if (!request.worktree) request.inPlace = true
  // A follow-up may just have put the order back to work; undoing that goes by the time it set.
  if (request.status !== 'running') request.updatedAt = host.now()
  // The order first: cut short in between, the session has less than its order, never more.
  try {
    await host.persistRequests()
  } catch (error) {
    restore()
    throw error
  }
  if (targetHostId === null) {
    const follows = sessions.lowerBotWork?.(sessionId, asked!, 'done')
    if (!(await Promise.resolve(follows).catch(() => false))) {
      restore()
      await host.persistRequests()
      return false
    }
  }
  host.syncMainDispatchCard(bot, request)
  host.emitRequest(request)
  await host.emitBotChanged(bot)
  return true
}

/**
 * Puts a session whose switch to `mode` did not raise its order back at the order's level. False
 * when it cannot be: a session here then runs nothing until it is.
 */
export async function holdWorkToOrder(
  host: WorkLifecycleHost,
  { targetHostId, sessionId, agentId, mode }: WorkRaise,
): Promise<boolean> {
  const request = host.findLatestRequestForSession(targetHostId, sessionId)
  if (!request || coversMode(request, agentId, mode)) return true
  if (targetHostId !== null) return false
  const level = workPermissionCeiling(request)
  return (await host.deps.sessions.lowerBotWork?.(sessionId, level, 'undo')) === true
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
  // Not before: until its order is settled, only this keeps a session from starting a turn.
  host.releaseStopGuard(params.stopId)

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
