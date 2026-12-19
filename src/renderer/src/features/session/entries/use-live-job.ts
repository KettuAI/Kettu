import { effectiveBotRequestLevel } from '@shared/bot-grants'
import type { BotRequest } from '@shared/bots'
import type { BotReceiptJob } from '@shared/thread'
import { useBotsStore } from '@renderer/stores/bots'

/** A job as the card last stored it, with what the Bot's live request says now. */
export function useLiveJob(job: BotReceiptJob): {
  job: BotReceiptJob
  request: BotRequest | undefined
} {
  const request = useBotsStore((s) => s.requestsById[job.requestId])
  if (!request) return { job, request }
  const level = request.level !== undefined ? effectiveBotRequestLevel(request) : job.level
  return {
    job: {
      ...job,
      title: request.title,
      status: request.status,
      branch: request.branch,
      ...(level ? { level } : {}),
      sessionId: request.sessionId,
    },
    request,
  }
}
