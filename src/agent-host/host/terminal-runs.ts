// What the user runs in a terminal of a session: a command from a reply, or a script of the project.

import { writeLog } from '@shared/log/process-log'
import { projectScriptCommandProblem } from '@shared/project-scripts'
import type { PortDevice } from '@shared/remote/device'
import { replyRunNotice, type TerminalCall, type TerminalCallAnswer } from '@shared/terminal-agent'
import type { AgentManager } from '../agents'
import type { BotWorkUserSends } from '../bots/user-send'
import { HostError } from '../errors'
import { t } from '../i18n'
import type { Projects } from '../projects'
import type { SessionManager } from '../sessions'
import { fromDevice, REPLY_RUN_ERRORS } from './helpers'

export interface TerminalRunsHost {
  /** Why no run may start now; null when they may. */
  runsHeld(): string | null
  sessions: SessionManager
  projects: Projects
  agents: AgentManager
  userSends: BotWorkUserSends
  terminalCall(call: TerminalCall): Promise<TerminalCallAnswer>
}

export class TerminalRuns {
  constructor(private readonly host: TerminalRunsHost) {}

  private refuseWhileHeld(): void {
    const reason = this.host.runsHeld()
    if (reason !== null) throw new HostError('busy', reason)
  }

  /**
   * The user's Run on a shell code block of a session's reply: a new terminal of the session's
   * agent runs it, the way the agent's own terminal tool does, and unless `notify` is false the
   * session is told which, queued while a turn runs. An agent that cannot follow the terminal is
   * never told, whatever the client asks. A subagent's reply runs for the session it runs under,
   * which has the terminals and takes prompts.
   */
  async command(
    params: { sessionId: string; command: string; notify: boolean },
    portId: string,
    device: PortDevice | null,
  ): Promise<{ terminalId: string; notified: boolean }> {
    this.refuseWhileHeld()
    const sessionId = this.host.sessions.browserSession(params.sessionId)
    const agentId = sessionId ? this.host.sessions.sessionAgent(sessionId) : null
    if (!sessionId || !agentId) throw new HostError('not_found', t('session.notFound'))
    const folder =
      this.host.sessions.sessionFolder(sessionId) ?? this.host.sessions.sessionProject(sessionId)
    if (!folder) throw new HostError('restricted', t('hostError.noFolder'))
    const answer = await this.host.terminalCall({
      kind: 'reply',
      sessionId,
      agentId,
      folder,
      command: params.command,
      fromDevice: device !== null,
    })
    if ('error' in answer) {
      throw new HostError(REPLY_RUN_ERRORS[answer.error.code], answer.error.message)
    }
    if (answer.result.kind !== 'terminal') throw new HostError('internal', 'No terminal opened')
    const terminalId = answer.result.terminal.id
    if (!params.notify) return { terminalId, notified: false }
    try {
      // Read now rather than before the run: the switches may have changed meanwhile.
      if (!this.host.agents.status(agentId).followsTerminals) return { terminalId, notified: false }
      const text = replyRunNotice(terminalId, params.command)
      await this.host.userSends.run(sessionId, () =>
        this.host.sessions.queue(sessionId, [{ type: 'text', text }], portId, fromDevice(device)),
      )
      return { terminalId, notified: true }
    } catch (error) {
      writeLog('warn', 'host', `A reply's run could not be told: ${(error as Error).message}`)
      return { terminalId, notified: false }
    }
  }

  /**
   * 在当前会话目录（含 worktree）的内置终端中一键执行项目已持久化的自定义脚本。
   * 仅从后端持久化记录读取命令并再次校验安全边界，拒绝未持久化或越界目录执行。
   */
  async script(
    params: { sessionId: string; scriptId: string },
    device: PortDevice | null,
  ): Promise<{ terminalId: string }> {
    this.refuseWhileHeld()
    const sessionId = this.host.sessions.browserSession(params.sessionId)
    if (!sessionId) throw new HostError('not_found', t('session.notFound'))
    const folder =
      this.host.sessions.sessionFolder(sessionId) ?? this.host.sessions.sessionProject(sessionId)
    if (!folder) throw new HostError('restricted', t('hostError.noFolder'))
    const ownerPath = this.host.sessions.sessionProjectOwner(sessionId)
    const projectPath = this.host.sessions.sessionProject(sessionId)
    const project =
      (ownerPath ? this.host.projects.find(ownerPath) : undefined) ??
      (projectPath ? this.host.projects.find(projectPath) : undefined) ??
      (projectPath ? await this.host.projects.matchRepository(projectPath) : undefined)
    if (!project) {
      throw new HostError(
        'not_found',
        t('project.noProject', { path: ownerPath ?? projectPath ?? folder }),
      )
    }
    const script = project.scripts?.find((item) => item.id === params.scriptId)
    if (!script) {
      throw new HostError('not_found', `Project script "${params.scriptId}" was not found`)
    }
    const problem = projectScriptCommandProblem(script.command)
    if (problem !== null) {
      throw new HostError('invalid_params', `Project script cannot run (${problem})`)
    }
    const answer = await this.host.terminalCall({
      kind: 'script',
      sessionId,
      folder,
      command: script.command,
      name: script.name,
      fromDevice: device !== null,
    })
    if ('error' in answer) {
      throw new HostError(REPLY_RUN_ERRORS[answer.error.code], answer.error.message)
    }
    if (answer.result.kind !== 'terminal') throw new HostError('internal', 'No terminal opened')
    return { terminalId: answer.result.terminal.id }
  }
}
