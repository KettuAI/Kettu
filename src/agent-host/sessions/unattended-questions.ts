// Determines whether a session's active turn has a human user present in Kettu to answer an
// interactive question card, and which prompts count as direct user participation in Kettu.

import { isExternalBotSource } from '@shared/bots'
import type { QueuedPrompt, ThreadState } from '@shared/thread'
import { turnOriginOf } from '../turn-origin'
import type { Live } from './live'

/**
 * Whether a prompt was sent directly by the user in Kettu itself (desktop, web, or paired app),
 * excluding Kettu-generated prompts, card approval replies, inter-session messages/reports, and
 * external channel messages.
 */
export function isDirectKettuUserPrompt(
  item: Pick<QueuedPrompt, 'approval' | 'kettu' | 'from' | 'channel'>,
): boolean {
  return !item.approval && !item.kettu && !item.from && item.channel === undefined
}

/**
 * Whether a prompt/entry is a completion report from the owner's own dispatched work or child
 * session, excluding external channel messages, outside/group work reports, webhooks, and
 * permission/stall event wakeups.
 */
export function isOwnerWorkReportPrompt(
  item: Pick<QueuedPrompt, 'from' | 'channel'> | undefined,
): boolean {
  if (!item?.from || item.channel !== undefined) return false
  const { from } = item
  if (
    from.outside ||
    from.access !== undefined ||
    from.role !== undefined ||
    from.askedIn !== undefined ||
    from.event !== undefined ||
    from.webhookCall !== undefined ||
    from.channelMessage !== undefined
  ) {
    return false
  }
  return from.ended !== undefined
}

/** Whether `entryId` in `thread` is a user entry carrying an owner work completion report. */
export function entryOwnerWorkReport(
  thread: Pick<ThreadState, 'byId'>,
  entryId: string | null,
): boolean {
  const entry = entryId ? thread.byId[entryId] : undefined
  return entry?.kind === 'user' && isOwnerWorkReportPrompt(entry)
}

/** Updates turn attendance flags when a prompt steers mid-turn into an already-running turn. */
export function applyMidTurnSteerAttendance(
  live: Pick<Live, 'turn' | 'userTurn' | 'channelTurn'>,
  item: Pick<QueuedPrompt, 'approval' | 'kettu' | 'from' | 'channel'>,
  own: boolean,
): void {
  if (!live.turn || live.turn.ended) return
  if (own) {
    if (item.channel !== undefined) {
      live.channelTurn = true
      live.turn.ownerReportTurn = false
    }
    live.turn.userAttended = isDirectKettuUserPrompt(item)
  } else if (item.approval && ((live.userTurn && !live.channelTurn) || live.turn.ownerReportTurn)) {
    live.turn.userAttended = true
  }
}

export interface UnattendedQuestionContext {
  autoFix: boolean
  routineRunActive: boolean
  servingHandoff: boolean
  botChannelChat?: boolean
}

/**
 * Returns a plain-text fallback reason when `live` is currently running a non-interactive or
 * unattended turn where no human user is present in Kettu to answer an interactive question card.
 *
 * Interactive owner sessions (`user`, personal `bot_main` main and sibling chats, including turns
 * woken by completion reports of the owner's own work, and owner-typed turns in a channel chat),
 * standalone user `routine` sessions, `bot_work` sessions (which route questions through
 * BotManager for Bot answering or escalation), workflow `task` sessions, and running turns into
 * which the user directly steered a Kettu message return `null`.
 */
export function unattendedQuestionReason(
  live: Pick<Live, 'record' | 'turn' | 'userTurn' | 'channelTurn'>,
  ctx: UnattendedQuestionContext,
): string | null {
  if (ctx.autoFix) {
    return 'Interactive question cards are unavailable in headless AutoFix sessions; proceed autonomously or explain what is needed in plain text.'
  }
  const attended = live.turn !== null && !live.turn.ended && live.turn.userAttended === true
  if (live.channelTurn && !attended) {
    return 'Interactive question cards are unavailable for external channel messages; ask your clarifying questions directly in plain text in your reply.'
  }
  if (ctx.routineRunActive && live.record.bot !== undefined && !live.userTurn && !attended) {
    return 'Interactive question cards are unavailable during unattended Bot routine runs; proceed autonomously or include any questions in your plain-text report.'
  }
  if (live.record.origin === 'bot_main') {
    if (ctx.servingHandoff) {
      return 'Interactive question cards are unavailable while answering a hand-off; include any questions in plain text in your reply.'
    }
    const turnOrigin = turnOriginOf(live.record)
    const ownerReportWakeup =
      live.turn !== null &&
      !live.turn.ended &&
      live.turn.ownerReportTurn === true &&
      ctx.botChannelChat !== true &&
      !isExternalBotSource(live.record.bot?.sourceKind) &&
      turnOrigin !== 'outside' &&
      turnOrigin !== 'owner_channel'
    if (live.turn !== null && !live.userTurn && !attended && !ownerReportWakeup) {
      return 'Interactive question cards are unavailable during unattended Bot turns; include any questions in plain text in your reply or escalate work requests via escalate_work_request.'
    }
  }
  return null
}
