// A project that gets another folder, as the host sees it: what is checked first, what has to end
// before, and what the next start does before it opens anything.

import type { AgentId } from '@shared/agents'
import { writeLog } from '@shared/log/process-log'
import type {
  ProjectFolderChange,
  ProjectFolderChangeResult,
  ProjectFolderCheck,
  ProjectFolderMove,
  ProjectMoveWait,
  ProjectOpenCheck,
} from '@shared/project-move'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import type { AgentManager } from '../agents'
import type { BotManager } from '../bots/manager'
import { HostError } from '../errors'
import { setLocale, t } from '../i18n'
import { canonicalPath } from '../paths'
import { FolderChange } from '../project-move/controller'
import { StuckError } from '../project-move/journal'
import {
  countMove,
  lastMove,
  missingSpace,
  movePending,
  moveRefusal,
  requestMove,
  resumeMove,
  storedMoves,
  stuckMessage,
} from '../project-move/move'
import { movePath } from '../project-move/rule'
import { marketplaceAfter } from '../project-move/settings'
import type { Projects } from '../projects'
import type { Handlers } from '../rpc'
import type { RoutinesManager } from '../routines/manager'
import type { SessionManager } from '../sessions'
import type { TaskEngine } from '../workflow/engine'
import type { HostOptions } from './options'

/** What a change of folder needs of the host; the managers are made after it. */
export interface FolderChangeHost {
  options: Pick<HostOptions, 'platform' | 'userDataPath' | 'send' | 'exit'>
  projects(): Projects
  sessions(): SessionManager
  routines(): RoutinesManager
  tasks(): TaskEngine
  bots(): BotManager
  agents(): AgentManager
  terminalCall(call: TerminalCall): Promise<TerminalCallAnswer>
  changed(change: ProjectFolderChange): void
  shutdown(): Promise<void>
}

export class HostFolderChange {
  private readonly change: FolderChange

  constructor(
    private readonly host: FolderChangeHost,
    last: ProjectFolderChangeResult | null,
  ) {
    this.change = new FolderChange(
      {
        waiting: () => this.runningWork(),
        hold: (held) => this.holdRuns(held),
        restart: (request) => this.restart(request),
        changed: (change) => host.changed(change),
        log: (level, message) => writeLog(level, 'host', message),
      },
      last,
    )
  }

  /** The requests about a project's folder, with an id for each change that starts. */
  handlers(
    newId: () => string,
  ): Pick<
    Handlers,
    | 'projects.checkOpen'
    | 'projects.checkFolder'
    | 'projects.changeFolder'
    | 'projects.folderChange'
    | 'projects.cancelFolderChange'
  > {
    return {
      'projects.checkOpen': ({ path }) => this.checkOpen(path),
      'projects.checkFolder': ({ path, to }) => this.check(path, to),
      'projects.changeFolder': ({ path, to }) => this.start(newId(), path, to),
      'projects.folderChange': () => this.state(),
      'projects.cancelFolderChange': () => ({ cancelled: this.cancel() }),
    }
  }

  /** Whether new runs are refused. */
  get held(): boolean {
    return this.change.held
  }

  state(): ProjectFolderChange {
    return this.change.state()
  }

  cancel(): boolean {
    return this.change.cancel()
  }

  dispose(): void {
    this.change.dispose()
  }

  async start(id: string, value: string, to: string): Promise<ProjectFolderChange> {
    const { path } = this.host.projects().matchPrimary(value)
    const check = await this.check(path, to)
    if (check.refusal) {
      throw new HostError('conflict', t('project.folderRefused'), { refusal: check.refusal })
    }
    return this.change.start(id, path, check.to)
  }

  /** Whether `to` can take the project's place, and what would follow it there. */
  async check(value: string, to: string): Promise<ProjectFolderCheck> {
    const { platform, userDataPath } = this.host.options
    const record = this.host.projects().matchPrimary(value)
    const refusal = await moveRefusal(record.path, to, this.host.projects().known(), platform)
    if (refusal) return { to, refusal, counts: null }
    const target = await canonicalPath(to)
    try {
      this.host.projects().assertAllowed(target)
    } catch {
      return { to: target, refusal: { reason: 'restricted' }, counts: null }
    }
    const move = { from: record.path, to: target, platform }
    const missing = await missingSpace(userDataPath, move)
    if (missing > 0) return { to: target, refusal: { reason: 'space', missing }, counts: null }
    // The counts are read from the files the change is made to.
    await Promise.all([this.host.projects().flush(), this.host.sessions().flush()])
    const counts = await countMove(userDataPath, move)
    return {
      to: target,
      refusal: null,
      counts: {
        ...counts,
        agents: counts.agents.map((id) => this.host.agents().name(id as AgentId)),
        agentsUnsure: counts.agentsUnsure.map((id) => this.host.agents().name(id as AgentId)),
      },
    }
  }

  /**
   * What to ask before the folder is opened. Of several projects that lost theirs, the one opened
   * last is offered, or the next that can take the folder.
   */
  private async checkOpen(value: string): Promise<ProjectOpenCheck> {
    const folder = await this.host.projects().resolveDirectory(value)
    const owners = await this.host.projects().lostOwners(folder)
    const [last] = owners
    if (!last) return { lost: null }
    let chosen = last
    let check = await this.check(last.path, folder)
    for (const next of owners.slice(1)) {
      if (!check.refusal) break
      const other = await this.check(next.path, folder)
      if (other.refusal) continue
      chosen = next
      check = other
    }
    return {
      lost: {
        path: chosen.path,
        name: chosen.name,
        archived: chosen.archivedAt !== undefined,
        others: owners.filter((owner) => owner !== chosen).map(({ name }) => name),
        check,
      },
    }
  }

  /** What still runs here. The host starts again for the change, so all of it has to end. */
  private async runningWork(): Promise<ProjectMoveWait[]> {
    const routines = this.host.routines().activeRuns()
    const ofRoutines = new Set(routines.map((run) => run.sessionId))
    const tasks = this.host.tasks().startingTasks()
    const change = this.change.state().current
    const out: ProjectMoveWait[] = [
      ...this.host
        .sessions()
        .busy()
        .filter((session) => !ofRoutines.has(session.sessionId))
        .map(({ sessionId, title }) => ({
          kind: 'session' as const,
          id: sessionId,
          title: title ?? '',
        })),
      ...routines.map(({ runId, name }) => ({ kind: 'routine' as const, id: runId, title: name })),
      ...tasks.map(({ id, title }) => ({ kind: 'task' as const, id, title })),
    ]
    const answer = await this.host.terminalCall({ kind: 'running', sessionId: '' })
    if ('error' in answer) {
      // No terminal host runs, so no terminal does.
      if (answer.error.code === 'unavailable') return out
      throw new Error(answer.error.message)
    }
    if (answer.result.kind !== 'running' || !change) return out
    // Terminals outlive the host; only what runs in this project's folder is in the way.
    const move = { from: change.path, to: change.to, platform: this.host.options.platform }
    for (const { id, title, projectPath, sessionId } of answer.result.terminals) {
      const folder = sessionId ? this.host.sessions().sessionProject(sessionId) : null
      if (movePath(projectPath, move) === null && movePath(folder ?? '', move) === null) continue
      out.push({ kind: 'terminal', id, title })
    }
    return out
  }

  private holdRuns(held: boolean): void {
    if (held) {
      this.host.routines().power('suspend')
      return
    }
    this.host.routines().power('resume')
    this.host.sessions().runsReleased()
    this.host.tasks().limitChanged()
    this.host.bots().runsReleased()
  }

  /** Leaves the change to the next start of the host, and ends this one in order. */
  private async restart(request: { id: string; from: string; to: string }): Promise<void> {
    const { exit, userDataPath, send } = this.host.options
    if (!exit) throw new Error('This host cannot start itself again.')
    await requestMove(userDataPath, { ...request, at: Date.now() })
    send({ type: 'host:renewing' })
    await this.host.shutdown().catch((error: unknown) => {
      writeLog('warn', 'host', `Did not stop in order: ${String(error)}`)
    })
    exit()
  }
}

/**
 * Before anything reads the state folder: a project's change of folder replaces its files. Answers
 * with the options as they are after it, every change made here, and how the last one ended.
 */
export async function beginFolderChange(given: HostOptions): Promise<{
  options: HostOptions
  moves: ProjectFolderMove[]
  last: ProjectFolderChangeResult | null
}> {
  const { userDataPath, platform, settings, send } = given
  let options = given
  if (await movePending(userDataPath)) send({ type: 'host:slow-start' })
  setLocale(settings.locale)
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    writeLog(level, 'host', message)
  const moved = await resumeMove(userDataPath, { platform, log }).catch((error: unknown) => {
    if (error instanceof StuckError) send({ type: 'host:stuck', message: stuckMessage(error) })
    throw error
  })
  // Only a record of what was done, so nothing about it keeps the host from starting.
  const moves = await storedMoves(userDataPath, log).catch((error: unknown) => {
    log('error', `Could not read the changes of project folders: ${(error as Error).message}`)
    return []
  })
  if (moves.length > 0) {
    // First of all, so they are followed before this host asks for anything stored outside it.
    send({ type: 'host:project-moves', moves })
    const made = moved?.ok ? moves.filter(({ id }) => id === moved.id) : []
    const marketplace = marketplaceAfter(settings.marketplace, made, platform)
    options = { ...options, settings: { ...settings, marketplace } }
  }
  if (moved?.ok) log('info', 'Changed a project folder')
  else if (moved) log('warn', `Kept a project folder: ${moved.error ?? ''}`)
  const last = await lastMove(userDataPath)
  return {
    options,
    moves,
    last: last && {
      id: last.id,
      path: last.from,
      to: last.to,
      ok: last.ok,
      ...(last.error !== undefined ? { error: last.error } : {}),
    },
  }
}
