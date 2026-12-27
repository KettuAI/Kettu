// Determines whether a session's active turn has a human user present in Kettu to answer an
// interactive question card, and which prompts count as direct user participation in Kettu.

import type { QueuedPrompt } from '@shared/thread'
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

export interface UnattendedQuestionContext {
  autoFix: boolean
  routineRunActive: boolean
  servingHandoff: boolean
}

/**
 * Returns a plain-text fallback reason when `live` is currently running a non-interactive or
 * unattended turn where no human user is present in Kettu to answer an interactive question card.
 *
 * Interactive owner sessions (`user`, personal `bot_main` main and sibling chats, and
 * owner-typed turns in a channel chat), standalone user `routine` sessions, `bot_work` sessions
 * (which route questions through BotManager for Bot answering or escalation), workflow `task`
 * sessions, and running turns into which the user directly steered a Kettu message return `null`.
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
    if (live.turn !== null && !live.userTurn && !attended) {
      return 'Interactive question cards are unavailable during unattended Bot turns; include any questions in plain text in your reply or escalate work requests via escalate_work_request.'
    }
  }
  return null
}
