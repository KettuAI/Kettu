import { HostError } from '../errors'

/** A worktree's cleanup stopped because its session went on meanwhile. */
export class WorktreeWentOnError extends Error {}

/** Bot 主会话收到工作汇报后静默超时、且自动唤醒重试仍无有效响应时抛出的显式失败错误。 */
export class BotReportStallError extends HostError {
  constructor(
    readonly noticeTitle: string,
    readonly noticeDescription: string,
  ) {
    super('agent_error', `${noticeTitle}: ${noticeDescription}`)
  }
}
