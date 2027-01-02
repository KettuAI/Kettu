// Who may see, write to, archive or delete a Bot's work.

import type { SessionSummary } from '@shared/agent-host'
import { hasPendingBotDelivery } from '@shared/bot-delivery'
import type { BotWorkVisibility } from '@shared/bots'
import {
  type SessionView,
  retryableTurn,
  trailingRetryableNotice,
  threadFromSnapshot,
} from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { StoredThread } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { canSend } from './agent-tasks'
import type { BotWorktrees } from './bot-worktrees'

/** What it needs of the session manager. */
export interface BotWorkAccessHost {
  readonly records: Map<string, SessionRecord>
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly botWorktrees: BotWorktrees
  isWorkSessionActive(sessionId: string): boolean
  isArchived(record: SessionRecord): boolean
  isBotWorkReadOnly(sessionId: string): boolean
  isScratchRecord(
    record: Pick<SessionRecord, 'projectPath' | 'scratch'> &
      Partial<Pick<SessionRecord, 'origin' | 'parentId' | 'projectOwner'>>,
  ): boolean
  isInBotWorkspaceSync(folder: string): boolean
  findRegisteredProjectOf(record: Pick<SessionRecord, 'projectPath' | 'projectOwner'>): unknown
  assertRegistered(sessionId: string): void
  recordOf(sessionId: string): SessionRecord
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  closedView(record: SessionRecord): SessionView
}

/** Checks what a user may do with a Bot's work. */
export class BotWorkAccess {
  constructor(private readonly host: BotWorkAccessHost) {}

  /**
   * Validates whether a user may permanently delete `sessionId`:
   * regular sessions and Bot main chats keep existing rules; Bot work sessions (`bot_work`) are
   * deletable only once finished and archived, while running, approval-pending, or unarchived
   * Bot work sessions stay protected.
   */
  assertUserDeletable(sessionId: string): void {
    const record = this.host.records.get(sessionId)
    if (!record) return
    if (record.origin !== 'bot_work') return
    if (
      this.host.isWorkSessionActive(sessionId) ||
      this.host.deps.botWorkHasActiveRequest?.(sessionId) ||
      this.host.deps.botWorkHasUnfinishedRequest?.(sessionId)
    ) {
      throw new HostError('restricted', t('session.botWork.deleteRunning'))
    }
    if (!this.host.isArchived(record)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /** Resolves the effective visibility of a local `bot_work` session (`bot_private` or `project`). */
  botWorkVisibilityOf(
    record: Pick<SessionSummary, 'origin' | 'bot'> &
      Partial<Pick<SessionSummary, 'id' | 'projectPath' | 'projectOwner' | 'scratch'>>,
  ): BotWorkVisibility {
    if (record.bot?.visibility === 'project' || record.bot?.visibility === 'bot_private') {
      return record.bot.visibility
    }
    if (
      record.scratch === true ||
      (record.projectPath !== undefined &&
        (!record.projectPath ||
          this.host.isScratchRecord({
            projectPath: record.projectPath,
            origin: record.origin,
          }) ||
          this.host.isInBotWorkspaceSync(record.projectPath) ||
          this.host.findRegisteredProjectOf({
            projectPath: record.projectPath,
            projectOwner: record.projectOwner,
          }) === undefined))
    ) {
      return 'bot_private'
    }
    const botId = record.bot?.botId
    return (
      (botId ? this.host.deps.botDefaultWorkVisibility?.(botId, record.id) : undefined) ??
      'bot_private'
    )
  }

  /** 拒绝用户对 `bot_private` 态的 Bot 所属工作会话执行写操作；`project` 态允许用户直接协作。 */
  assertUserWritable(sessionId: string): void {
    if (this.host.isBotWorkReadOnly(sessionId)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /**
   * 仅允许用户在 `bot_private` 的 `bot_work` 工作会话非运行态且末轮明确处于失败/可重试态时原地点击重试；
   * `project` 态工作会话已开放用户协作，直接放行。
   */
  async assertUserRetryableBotWork(sessionId: string): Promise<void> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (record.origin !== 'bot_work') return
    if (!this.host.isBotWorkReadOnly(sessionId)) return
    if (this.host.isArchived(record)) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    const live = this.host.live.get(sessionId)
    if (live) {
      const { status } = live.thread.session
      if (
        live.opening !== null ||
        live.turn !== null ||
        status === 'running' ||
        status === 'starting' ||
        status === 'awaiting_permission'
      ) {
        throw new HostError('restricted', t('session.botWork.readOnly'))
      }
      const retryable =
        status === 'failed' ||
        status === 'auth_required' ||
        (canSend(status) &&
          (retryableTurn(live.thread) !== null || trailingRetryableNotice(live.thread) !== null))
      if (!retryable) {
        throw new HostError('restricted', t('session.botWork.readOnly'))
      }
      return
    }
    const stored = await this.host.readThread(record)
    if (stored) {
      const thread = threadFromSnapshot({
        session: this.host.closedView(record),
        entries: stored.entries.map((item) => item.entry),
        seq: 0,
      })
      if (retryableTurn(thread) !== null || trailingRetryableNotice(thread) !== null) {
        return
      }
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    if (record.lastTurn?.reason !== 'failed' && record.lastTurn?.reason !== 'limit') {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /**
   * 校验用户是否可从侧边栏或顶栏独立归档该会话：
   * 普通顶层会话与普通子会话照常放行；禁止直接归档子智能体（`subagent`）、Bot 主对话（`bot_main`）
   * 与工作流任务步骤（`task`）；Bot 工作会话（`bot_work`）仅允许顶层且处于非运行态时归档，
   * 避免误杀仍在执行或等待审批中的 Bot 任务。
   */
  assertUserArchivable(sessionId: string): void {
    const record = this.host.records.get(sessionId)
    if (!record) return
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.archivedWithParent'))
    }
    if (record.origin === 'bot_main' || record.origin === 'task') {
      throw new HostError('restricted', t('session.cannotArchive'))
    }
    if (record.origin !== 'bot_work') return
    if (record.parentId !== null) {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
    if (
      this.host.isWorkSessionActive(sessionId) ||
      this.host.deps.botWorkHasActiveRequest?.(sessionId) ||
      this.host.botWorktrees.hasPlannedContinue(record)
    ) {
      throw new HostError('restricted', t('session.botWork.archiveRunning'))
    }
  }
  assertBotToolArchivable(sessionId: string): void {
    const r = this.host.records.get(sessionId)
    if (!r || r.origin !== 'bot_work' || this.host.isArchived(r)) return
    const fail = () => new HostError('conflict', t('session.botWork.archiveRunning'))
    if (r.parentId !== null || (r.waitingDecisions?.length ?? 0) > 0) throw fail()
    if ((this.host.live.get(sessionId)?.scheduled ?? 0) > 0) throw fail()
    if (this.host.isWorkSessionActive(sessionId) || this.host.botWorktrees.hasPlannedContinue(r))
      throw fail()
    if (this.host.deps.botWorkHasActiveRequest?.(sessionId) || hasPendingBotDelivery(r.botDelivery))
      throw fail()
    if (this.host.deps.botWorkArchiveBlocked?.(sessionId)) throw fail()
  }
}
