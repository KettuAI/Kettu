import { effectiveBotRequestLevel } from '@shared/bot-grants'
import type { BotRequest } from '@shared/bots'
import type { BotReceiptJob } from '@shared/thread'
import { useBotRequest } from '@renderer/stores/bot-pages'

/** A job as the card last stored it, with what the Bot's live request says now. */
export function useLiveJob(
  botId: string,
  job: BotReceiptJob,
): {
  job: BotReceiptJob
  request: BotRequest | undefined
} {
  const request = useBotRequest(botId, job.requestId)
  if (!request) return { job, request }
  const level = request.level !== undefined ? effectiveBotRequestLevel(request) : job.level
  return {
    job: {
      ...job,
      title: request.title,
      status: request.status,
      branch: request.branch,
      agentId: request.agentId,
      ...(level ? { level } : {}),
      sessionId: request.sessionId,
    },
    request,
  }
}
