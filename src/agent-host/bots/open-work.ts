// Checks whether a session still has open Bot work, outgoing handoffs, or pending completion
// reports, for both session-in-use guards, idle agent holds, and mid-wait notification suppression.

import { hasPendingBotDelivery } from '@shared/bot-delivery'
import {
  BOT_TERMINAL_STATUSES,
  BOT_WORKING_STATUSES,
  type Bot,
  type BotRequest,
} from '@shared/bots'
import type { RoutineReportPolicy } from '@shared/routines'
import type { BotHandoffRecord } from './storage'

export interface BotOpenWorkHost {
  readonly bots: ReadonlyMap<string, Bot>
  readonly requests: { values(): Iterable<BotRequest>; get(id: string): BotRequest | undefined }
  readonly handoffs: ReadonlyMap<string, BotHandoffRecord>
  readonly settlingHandoffs: ReadonlyMap<string, BotHandoffRecord>
  readonly remoteHandoffs: { hasOpenOutboundForSession(sessionId: string): boolean }
  readonly pendingReports: ReadonlyMap<string, BotRequest[]>
  readonly flushingReports: ReadonlyMap<string, number>
  readonly flushingReportIds: ReadonlySet<string>
  readonly reportTimers: ReadonlyMap<string, ReturnType<typeof setTimeout>>
  readonly readingWorkReply: ReadonlySet<string>
  readonly unattendedRounds: ReadonlyMap<string, number>
  botIdOfChat(sessionId: string): string | null
  chatSessionOfRequest(bot: Bot, request: BotRequest): string | null
  canFlushReport(request: BotRequest): boolean
  routineReportPolicyOf(request: BotRequest): RoutineReportPolicy
}

/**
 * Whether work handed to or dispatched by a Bot from `sessionId` is still open.
 *
 * When `reportingOnly` is true (used to suppress premature `turn-ended` notifications while
 * waiting), only work that will still deliver a completion report to `sessionId` counts:
 * - excludes `report: false` (`reportPolicy !== 'always'`) while running
 * - excludes `paused`, `waiting_host`, `approval_timeout`, terminal statuses, and user-facing
 *   pending worktree delivery cards (`hasPendingBotDelivery`)
 * - includes debounced (`pendingReports`), flushing (`flushingReportIds`), and reply-reading
 *   (`readingWorkReply`) reports not yet handed to `SessionManager`
 * - respects Bot pause and `maxUnattendedRounds` limits so a chat is never quiet forever
 */
export function hasOpenBotWorkFrom(
  host: BotOpenWorkHost,
  sessionId: string,
  options?: { reportingOnly?: boolean },
): boolean {
  if (host.remoteHandoffs.hasOpenOutboundForSession(sessionId)) return true
  for (const handoffs of [host.handoffs, host.settlingHandoffs]) {
    for (const handoff of handoffs.values()) {
      if (handoff.sourceSessionId === sessionId) return true
    }
  }
  if (!options?.reportingOnly) {
    for (const req of host.requests.values()) {
      if (req.source.sessionId !== sessionId || (req.source.hostId ?? null) !== null) continue
      if (req.archivedAt !== null || req.supersededBy) continue
      if (!BOT_TERMINAL_STATUSES.has(req.status)) return true
      if (hasPendingBotDelivery(req.delivery)) return true
    }
    return false
  }

  const botId = host.botIdOfChat(sessionId)
  const bot = botId ? host.bots.get(botId) : undefined
  if (bot && !bot.paused) {
    const underUnattendedLimit =
      bot.limits.maxUnattendedRounds === null ||
      (host.unattendedRounds.get(bot.id) ?? 0) < bot.limits.maxUnattendedRounds
    if (underUnattendedLimit) {
      const ofChat = (req: BotRequest) => host.chatSessionOfRequest(bot, req) === sessionId
      if (
        (host.pendingReports.get(bot.id) ?? []).some(
          (req) => host.canFlushReport(req) && ofChat(req),
        )
      ) {
        return true
      }
      for (const reqId of host.flushingReportIds) {
        const req = host.requests.get(reqId)
        if (req && req.botId === bot.id && ofChat(req)) return true
      }
      for (const reqId of host.readingWorkReply) {
        const req = host.requests.get(reqId)
        if (
          req &&
          req.botId === bot.id &&
          req.archivedAt === null &&
          !req.supersededBy &&
          req.source.kind !== 'handoff' &&
          !req.parentRequestId &&
          ofChat(req) &&
          (host.routineReportPolicyOf(req) === 'always' ||
            req.status === 'failed' ||
            req.status === 'expired')
        ) {
          return true
        }
      }
      for (const req of host.requests.values()) {
        if (req.botId !== bot.id || req.archivedAt !== null || req.supersededBy) continue
        if (req.source.kind === 'handoff' || req.parentRequestId !== undefined) continue
        if (!BOT_WORKING_STATUSES.has(req.status)) continue
        if (host.routineReportPolicyOf(req) !== 'always') continue
        if (ofChat(req)) return true
      }
    }
  }

  // Child work started from a Bot's own workspace folder session (`fromFolderWork: true`) reports
  // directly back to that folder session rather than a Bot chat.
  for (const req of host.requests.values()) {
    if (req.source.sessionId !== sessionId || (req.source.hostId ?? null) !== null) continue
    if (req.archivedAt !== null || req.supersededBy) continue
    if (req.source.kind === 'handoff' || req.parentRequestId === undefined) continue
    if (!BOT_WORKING_STATUSES.has(req.status)) continue
    if (host.routineReportPolicyOf(req) !== 'always') continue
    return true
  }
  return false
}

/**
 * Whether `sessionId` is a Bot's main conversation with active dispatched work, outgoing handoffs,
 * or a pending completion report debounce, used by SessionManager to hold the main agent warm
 * across idle release windows until in-flight work settles.
 */
export function hasActiveWorkForBotMainSession(host: BotOpenWorkHost, sessionId: string): boolean {
  const botId = host.botIdOfChat(sessionId)
  const bot = botId ? host.bots.get(botId) : undefined
  if (!bot) return false
  // A chat stays loaded while the work it handed out runs or waits to report back to it.
  const ofChat = (req: BotRequest) => host.chatSessionOfRequest(bot, req) === sessionId
  const hasPendingReport =
    !bot.paused &&
    (host.pendingReports.get(bot.id) ?? []).some(
      (req) =>
        req.archivedAt === null &&
        !req.supersededBy &&
        req.status !== 'cancelled' &&
        BOT_TERMINAL_STATUSES.has(req.status) &&
        ofChat(req),
    )
  if (hasPendingReport) return true
  if ((host.flushingReports.get(bot.id) ?? 0) > 0) return true
  if (host.reportTimers.has(bot.id) && sessionId === bot.mainSessionId) return true
  for (const reqId of host.readingWorkReply) {
    const req = host.requests.get(reqId)
    if (
      req &&
      req.botId === bot.id &&
      req.archivedAt === null &&
      !req.supersededBy &&
      req.source.kind !== 'handoff' &&
      ofChat(req)
    ) {
      return true
    }
  }
  for (const handoff of host.handoffs.values()) {
    if (handoff.sourceSessionId === sessionId) return true
  }
  for (const req of host.requests.values()) {
    if (req.botId !== bot.id || req.archivedAt !== null || req.supersededBy) continue
    // A job another session handed over answers that session, not a chat.
    if (req.source.kind === 'handoff') continue
    if (BOT_WORKING_STATUSES.has(req.status) && ofChat(req)) return true
  }
  return false
}
