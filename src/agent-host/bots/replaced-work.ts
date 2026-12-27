// What happens to earlier work when `retry_of` starts it again.

import { isBotRequestWaitingLimit, type BotRequest, type BotRequestStatus } from '@shared/bots'
import { HostError } from '../errors'

const NOT_UNDER_WAY: ReadonlySet<BotRequestStatus> = new Set([
  'received',
  'queued',
  'waiting_host',
  'paused',
  'approval_timeout',
])

/** Whether replaced work still stands somewhere it could start from, which it never may. */
export function couldStillStart(request: BotRequest): boolean {
  return request.supersededBy !== undefined && NOT_UNDER_WAY.has(request.status)
}

/** Whether queued work may take its turn: not ended, and not replaced since it joined the line. */
export function isInLine(request: BotRequest): boolean {
  return request.status === 'queued' && !request.supersededBy
}

/** Refuses to replace work under way, naming its session so that it can be stopped first. */
export function assertReplaceable(request: BotRequest, starting: boolean): void {
  const work = `"${request.title}" (${request.id})`
  const underWay =
    (request.status === 'running' && !isBotRequestWaitingLimit(request)) ||
    (request.status === 'waiting_user' && Boolean(request.escalatedEntryId))
  if (underWay && request.sessionId) {
    const where = request.targetHostId
      ? ` on ${request.targetHostName} (host ${request.targetHostId})`
      : ''
    throw new HostError(
      'conflict',
      `The work to redo, ${work}, is still running in session ${request.sessionId}${where}. Stop that session with stop_session first, then start again with retry_of.`,
      { sessionId: request.sessionId, hostId: request.targetHostId },
    )
  }
  if (underWay || starting || request.status === 'received') {
    throw new HostError(
      'conflict',
      `The work to redo, ${work}, is starting right now. Check it with read_bot_work, and stop its session before you start again with retry_of.`,
    )
  }
}

/** Refuses to start work that later work replaced. */
export function assertNotReplaced(request: BotRequest): void {
  if (!request.supersededBy) return
  throw new HostError(
    'conflict',
    `"${request.title}" (${request.id}) was replaced by ${request.supersededBy} and does not start again.`,
  )
}
