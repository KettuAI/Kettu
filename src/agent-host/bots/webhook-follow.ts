// What a webhook's later call writes on the work it goes on in before its session has it, and how
// that is taken back when the session did not get it.

import { BOT_TERMINAL_STATUSES, type BotGrantLevel, type BotRequest } from '@shared/bots'
import { effectiveBotRequestLevel } from '@shared/bot-grants'

interface FollowedCall {
  key: string | null
  deliveryId: string
  asked: string
  repeatId: string | null
  level: BotGrantLevel
  now: number
}

const SOURCE_FIELDS = ['webhookKey', 'deliveryId', 'asked'] as const

/**
 * Makes `request` the work of `call`. The answer undoes it for a call that was not delivered, each
 * field only while it still is what this call wrote; `asBefore` tells that nothing else went on
 * with the work meanwhile.
 */
export function takeOverForCall(
  request: BotRequest,
  call: FollowedCall,
  setLevel: (level: BotGrantLevel) => void,
): (asBefore: boolean) => void {
  const { source, dedupKey, archivedAt, workedMs, startedAt, updatedAt } = request
  const before = effectiveBotRequestLevel(request)
  const { key: webhookKey, deliveryId, asked, repeatId, level, now } = call
  const written = { webhookKey, deliveryId, asked }
  if (level !== before) setLevel(level)
  request.source = { ...source, ...written }
  request.dedupKey = repeatId
  // Dismissing it from Tasks left its session as it was.
  request.archivedAt = null
  delete request.workedMs
  request.startedAt = now
  request.updatedAt = now
  return (asBefore) => {
    if (asBefore) request.updatedAt = updatedAt
    if (level !== before && effectiveBotRequestLevel(request) === level) setLevel(before)
    const back = { ...request.source }
    for (const field of SOURCE_FIELDS) {
      if (back[field] !== written[field]) continue
      if (source[field] === undefined) delete back[field]
      else Object.assign(back, { [field]: source[field] })
    }
    request.source = back
    if (request.dedupKey === repeatId) request.dedupKey = dedupKey
    if (request.startedAt === now) request.startedAt = startedAt
    // Work that goes on by now stays in the list.
    if (request.archivedAt === null && (asBefore || BOT_TERMINAL_STATUSES.has(request.status))) {
      request.archivedAt = archivedAt
    }
    if (workedMs !== undefined) request.workedMs = workedMs + (request.workedMs ?? 0)
  }
}
