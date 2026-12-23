// A Bot's request as a client gets it.

import type { BotRequest } from '@shared/bots'
import { cutText } from '@shared/whole-text'

/** `bots.list` 与 `bot.request` 下发给客户端时的单字段预览上限，防止 500 条历史请求整包膨胀至数 MB；宿主内存与落盘始终保留原文。 */
const CLIENT_PROMPT_PREVIEW_CHARS = 512

const CLIENT_SUMMARY_PREVIEW_CHARS = 1024

const CLIENT_ERROR_PREVIEW_CHARS = 1024

const CLIENT_ASKED_PREVIEW_CHARS = 512

function clipClientText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${cutText(text, maxChars - 1)}…`
}

/** 构造面向客户端的轻量 `BotRequest` 视图（结构完全兼容四端，仅裁剪超长文本字段）。 */
export function projectRequestForClient(request: BotRequest): BotRequest {
  const prompt = clipClientText(request.prompt, CLIENT_PROMPT_PREVIEW_CHARS)
  const summary =
    request.summary !== null ? clipClientText(request.summary, CLIENT_SUMMARY_PREVIEW_CHARS) : null
  const error =
    request.error !== null ? clipClientText(request.error, CLIENT_ERROR_PREVIEW_CHARS) : null
  const asked =
    typeof request.source.asked === 'string'
      ? clipClientText(request.source.asked, CLIENT_ASKED_PREVIEW_CHARS)
      : request.source.asked
  if (
    prompt === request.prompt &&
    summary === request.summary &&
    error === request.error &&
    asked === request.source.asked
  ) {
    return request
  }
  return {
    ...request,
    prompt,
    summary,
    error,
    source: asked === request.source.asked ? request.source : { ...request.source, asked },
  }
}
