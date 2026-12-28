// What the session and Bot tools tell an agent about Bots' work and chats, naming only the tools
// its session has, and where a follow-up to that work reports.

import type { BotDispatchBridgeResult, SessionToolsDeps, ToolDelivery } from './types'

/** Why a message cannot go to a Bot's main chat, and what to do instead. */
export function botChatRefusal(canHandOff: boolean): string {
  return canHandOff
    ? 'Use handoff_to_bot instead of sending directly to a Bot main conversation.'
    : 'You cannot send a message to a Bot main conversation, and this session cannot hand work ' +
        'to a Bot now. Tell the user what to hand over, so that they can do it themselves.'
}

const INSTEAD = [
  'list_targets',
  'start_session',
  'send_message',
  'get_session',
  'read_session_history',
  'stop_session',
  'archive_session',
  'unarchive_session',
  'handoff_to_bot',
]

/** Why a Bot tool is refused in a session that does not have it. */
export function botToolRefusal(name: string, has: (tool: string) => boolean): string {
  const others = INSTEAD.filter((tool) => tool !== name && has(tool))
  return (
    `Tool "${name}" is not available in this session. ` +
    (others.length > 0
      ? `Use the tools it has instead (${others.join(', ')}), or tell the user.`
      : 'Tell the user what is needed.')
  )
}

/** What `start_session` answers a Bot about work it handed out. */
export function botWorkStarted(
  outcome: BotDispatchBridgeResult,
  title: string,
  place: string,
  report: boolean,
): string {
  const { requestId, targetHostName: host } = outcome
  const back = report
    ? 'Kettu will report back when it finishes.'
    : 'Kettu reports back only if it fails, expires or needs an answer; read_bot_work shows its result.'
  if (outcome.status === 'waiting_host') {
    return (
      `Target computer "${host}" is offline. Saved request ${requestId} for "${title}" on ${place} ` +
      'as waiting for the computer: it starts by itself once the computer is back online, or ' +
      'expires if it is not back within 24 hours, and the user is notified once at each. ' +
      back
    )
  }
  if (outcome.status === 'queued') {
    return outcome.waitsFor
      ? `Queued request ${requestId} for "${title}" on ${host} / ${place}; it starts once request ` +
          `${outcome.waitsFor} is done, and fails if that is not done. ${back}`
      : `Concurrency limit reached. Queued request ${requestId} for "${title}" on ${host} / ${place}.`
  }
  const id = outcome.sessionId ?? requestId
  return `Started "${title}" (id: ${id}, request: ${requestId}) on "${host}" / ${place}. ${back}`
}

/** Formats the `send_message` answer after delivering a follow-up to a handed-off Bot session. */
export function handoffFollowUpMessage(label: string, delivery: ToolDelivery): string {
  const suffix =
    'as a follow-up for the job you handed over; its answer still comes back here as one report.'
  if (delivery.delivered === 'sent') return `Sent to ${label} ${suffix}`
  if (delivery.delivered === 'steered') return `Sent into the running turn of ${label} ${suffix}`
  if (delivery.delivered === 'interrupted') {
    return `Stopped the running turn of ${label}; your message goes first in its next one ${suffix}`
  }
  return delivery.reason
    ? `Could not send it now (${delivery.reason}); queued for ${label} ${suffix}`
    : `Queued for ${label}; it goes when its turn ends, ${suffix}`
}

/** Builds structured `send_message` result data for a local or cross-host handoff follow-up. */
export function handoffFollowUpPayload(
  sessionId: string,
  label: string,
  delivery: ToolDelivery,
): { text: string; structured: Record<string, unknown> } {
  return {
    text: handoffFollowUpMessage(label, delivery),
    structured: {
      id: sessionId,
      delivered: delivery.delivered,
      ...(delivery.reason ? { reason: delivery.reason } : {}),
    },
  }
}

/**
 * Whether the target of a follow-up reports to `callerId` itself: not when the Bot's work record
 * reports there, which then keeps the caller's choice.
 */
export function followUpReport(
  deps: Pick<SessionToolsDeps, 'botReportsWorkTo' | 'botFollowUpReport'>,
  hostId: string | null,
  sessionId: string,
  callerId: string,
  report: boolean,
  rearmed: object | null | undefined,
): boolean {
  if (deps.botReportsWorkTo?.(hostId, sessionId, callerId) !== true) return report
  deps.botFollowUpReport?.(hostId, sessionId, { report, rearmed: rearmed != null })
  return false
}
