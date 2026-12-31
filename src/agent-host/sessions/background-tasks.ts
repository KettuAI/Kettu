// Commands an agent left running in the background.

import { sliceTextAsTaskLog } from '../acp/agy-task-log'
import {
  type SessionView,
  type Patch,
  type BackgroundTaskView,
  backgroundTaskStopCapability,
  backgroundTaskOutputReadable,
} from '@shared/thread'
import { agentError } from '../agent-manager/errors'
import type { AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { IdleReportController } from './idle-reports'
import type { StepSendOptions, StepSendDelivery } from '../workflow/engine'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { callsRunningOn, isQuotaLimitedTurn, defaultCancelTaskPrompt } from './agent-tasks'
import { clearPendingConfig as clearPendingConfigOnLive } from './pending-switch'
import type { UpdateResume } from './update-resume'
import type { UsagePanel } from './usage-panel'

/** What it needs of the session manager. */
export interface BackgroundTasksHost {
  readonly usagePanel: UsagePanel
  readonly updateResume: UpdateResume
  readonly deps: SessionManagerDeps
  readonly idleReports: IdleReportController
  readonly now: () => number
  readonly live: Map<string, Live>
  update(live: Live, changes: Partial<SessionView>): void
  underBot(sessionId: string): boolean
  touch(sessionId: string): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  sendFromKettu(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery>
}

/** Lists, reads and stops background tasks. */
export class BackgroundTasks {
  constructor(private readonly host: BackgroundTasksHost) {}

  /** The agent's background work ended with its process: its tasks are gone from the list. */
  endBackground(live: Live): void {
    const hadBackground = live.background || live.scheduled > 0
    this.endCallsRunningOn(live)
    live.background = false
    live.backgroundListed = false
    live.scheduled = 0
    live.scheduledRecurring = 0
    if (live.thread.session.background?.length || live.thread.session.waitingBackground) {
      this.host.update(live, {
        ...(live.thread.session.background?.length ? { background: [] } : {}),
        ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
      })
    }
    this.host.usagePanel.showStillRunning(live)
    if (hadBackground && this.host.underBot(live.id)) this.host.touch(live.id)
    this.host.updateResume.syncRunningSnapshot()
    this.host.deps.agents.sessionActivityChanged?.(live.record.agentId)
    this.host.idleReports.scheduleIdleCheck(live.id)
  }

  /** Ephemeral extension UI belongs to the live agent process and clears on teardown. */
  clearExtensionUi(live: Live): void {
    if (live.thread.session.extensionUi) {
      this.host.update(live, { extensionUi: null })
    }
  }

  /** Clears stale pending config-switch badges once the underlying connection has been detached. */
  clearPendingConfig(live: Live): void {
    clearPendingConfigOnLive(
      { update: (target, changes) => this.host.update(target, changes) },
      live,
    )
  }

  /** The commands that ran on past their turn in their calls stop with the agent's session. */
  endCallsRunningOn(live: Live): void {
    const running = callsRunningOn(live.thread.session)
    if (running.size === 0) return
    const patches: Patch[] = []
    for (const id of running) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress')
      ) {
        patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
      }
    }
    if (patches.length > 0) this.host.emit(live, patches)
    const now = this.host.now()
    this.host.update(live, {
      background: (live.thread.session.background ?? []).map((task) =>
        task.entryId !== undefined && running.has(task.entryId)
          ? { ...task, status: 'stopped', endedAt: now }
          : task,
      ),
    })
  }

  /** 查找会话当前连接及指定的后台任务记录（不再将停止能力与输出读取强绑定）。 */
  private backgroundTask(
    sessionId: string,
    taskId: string,
  ): { live: Live; connection: AgentConnection; task: BackgroundTaskView } {
    const live = this.host.live.get(sessionId)
    if (!live?.connection) throw new HostError('busy', t('session.openFirst'))
    const { connection } = live
    const tasks = live.thread.session.background
    if (tasks === undefined) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTasks', { agent: this.host.deps.agents.name(live.record.agentId) }),
      )
    }
    const task = tasks.find((item) => item.id === taskId)
    if (!task) throw new HostError('not_found', t('session.noBackgroundTask'))
    return { live, connection, task }
  }

  /** Stops a background task the session lists as running. */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (task.status !== 'running') throw new HostError('conflict', t('session.backgroundTaskEnded'))
    const agent = this.host.deps.agents.name(live.record.agentId)
    const capability = backgroundTaskStopCapability(task)
    if (capability === 'none') {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    if (capability === 'ask_agent') {
      if (isQuotaLimitedTurn(live.record.lastTurn, this.host.now())) {
        throw new HostError(
          'restricted',
          t(
            task.schedule?.survivesRestart
              ? 'session.backgroundTaskCancelQuotaReachedPersisted'
              : 'session.backgroundTaskCancelQuotaReached',
          ),
        )
      }
      const promptText =
        connection.cancelTaskPrompt?.(live.record.acpSessionId, taskId) ??
        defaultCancelTaskPrompt(task)
      await this.host.sendFromKettu(
        sessionId,
        promptText,
        () =>
          this.host.live
            .get(sessionId)
            ?.thread.session.background?.some(
              (item) => item.id === taskId && item.status === 'running',
            ) === true,
        { wakeInterruptible: true },
      )
      return
    }
    if (!connection.stopTask) {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    try {
      await connection.stopTask(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The end of the output of a background task the session lists, running or ended. */
  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (!connection.taskOutput || !backgroundTaskOutputReadable(task)) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTaskOutput', {
          agent: this.host.deps.agents.name(live.record.agentId),
        }),
      )
    }
    try {
      return await connection.taskOutput(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** 按字节偏移分段读取后台任务完整运行日志；底层未实现 `taskLog` 时自动回退到 `taskOutput`。 */
  async taskLog(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if ((!connection.taskLog && !connection.taskOutput) || !backgroundTaskOutputReadable(task)) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTaskOutput', {
          agent: this.host.deps.agents.name(live.record.agentId),
        }),
      )
    }
    try {
      if (connection.taskLog) {
        return await connection.taskLog(live.record.acpSessionId, taskId, options)
      }
      const fallback = await connection.taskOutput!(live.record.acpSessionId, taskId)
      return sliceTextAsTaskLog(fallback.output, options, {
        truncatedPrefix: fallback.truncated,
      })
    } catch (error) {
      throw agentError(error)
    }
  }
}
