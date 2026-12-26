// What OpenCode runs beside a session's turns: the commands its shell tool keeps running in the
// background, and the reports it wakes a session with once a command or a subagent has ended.
// OpenCode ends every command when its server stops, so the host has to know of each one while it
// runs, and of the moment between its end and the turn its report starts.

import type { TaskLogResult } from '@shared/agent-host'
import type { BackgroundTaskView } from '@shared/thread'
import { AgentRequestError } from '../connection'
import { t } from '../i18n'
import type { MapperEffect, MapperOutput } from '../session-updates'
import { reportedWork, type EventData, type ServerEvent, type ShellInfo } from './protocol'
import { locationQuery } from './server'

/** How long a session is held for the report of work that ended, before the server is asked. */
const HANDOFF_MS = 2_000
/** How many commands that ended stay listed; OpenCode keeps the output of the latest 25. */
const ENDED_KEPT = 20
const COMMAND_LIMIT = 4_000
const OUTPUT_BYTES = 8 * 1024
const LOG_BYTES = 64 * 1024
const LOG_BYTES_MAX = 512 * 1024
/** How long a closing session waits for the reports of the commands it stopped. */
const CLOSE_WAIT_MS = 1_000
const CLOSE_POLL_MS = 20

/** What the connection knows of a session that matters here. */
export interface BackgroundSession {
  readonly id: string
  readonly cwd: string
  readonly parentId: string | null
  readonly hidden: boolean
  readonly running: boolean
  readonly turn: object | null
}

export interface BackgroundHost {
  closed(): boolean
  session(sessionId: string): BackgroundSession | undefined
  rootOf(sessionId: string): string
  call<T>(method: string, route: string): Promise<T>
  deliver(sessionId: string, output: MapperOutput): void
  /** No report came in time, so the server is asked whether one still does. */
  overdue(sessionId: string): void
  log(message: string): void
}

interface Command {
  info: ShellInfo
  /** The folder the server keeps it under. */
  directory: string
  /** It runs beside the turn, rather than in a call that waits for it. */
  background: boolean
  /** The server let go of it and of its output. */
  gone: boolean
}

interface State {
  commands: Map<string, Command>
  /** Work that ended and whose report has not come yet. */
  awaited: Set<string>
  /** Work whose report came before its end did. */
  reported: Set<string>
  /** Commands Kettu stopped, whose report is not to start a turn. */
  stopped: Set<string>
  /** Whether the next run is over such a report alone, and whether the one running is. */
  quietNext: boolean
  quietNow: boolean
  /** Whether the session is held for a report. */
  handoff: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** What the host was last told: whether work runs. */
  told: boolean
}

function effects(...list: MapperEffect[]): MapperOutput {
  return { patches: [], effects: list }
}

function runs(command: Command): boolean {
  return command.info.status === 'running'
}

function statusOf({ status, exit }: ShellInfo): BackgroundTaskView['status'] {
  if (status === 'running') return 'running'
  if (status === 'killed') return 'stopped'
  return status === 'exited' && exit === 0 ? 'completed' : 'failed'
}

function summaryOf({ status, exit }: ShellInfo): string | null {
  if (status === 'timeout') return t('opencode.background.timedOut')
  if (status !== 'exited' || exit === undefined) return null
  return t('opencode.background.exited', { code: exit })
}

function view({ info, gone }: Command): BackgroundTaskView {
  const command =
    info.command.length > COMMAND_LIMIT ? `${info.command.slice(0, COMMAND_LIMIT)}…` : info.command
  return {
    id: info.id,
    kind: 'shell',
    title: command,
    command,
    status: statusOf(info),
    startedAt: info.time.started,
    endedAt: info.time.completed ?? null,
    summary: summaryOf(info),
    stopCapability: 'native',
    outputReadable: !gone,
    // One the user goes on using after the task, such as a server, which nobody waits for.
    ...(info.metadata?.persistent === true ? { daemon: true } : {}),
  }
}

export class SessionBackground {
  private readonly states = new Map<string, State>()
  /** The session of each command, which only the event that starts it names. */
  private readonly owners = new Map<string, string>()

  constructor(
    private readonly host: BackgroundHost,
    private readonly handoffMs = HANDOFF_MS,
  ) {}

  private state(sessionId: string): State {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        commands: new Map(),
        awaited: new Set(),
        reported: new Set(),
        stopped: new Set(),
        quietNext: false,
        quietNow: false,
        handoff: false,
        timer: null,
        told: false,
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  /** Lets go of a session that closed. */
  forget(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (state.timer) clearTimeout(state.timer)
    for (const id of state.commands.keys()) this.owners.delete(id)
    this.states.delete(sessionId)
  }

  // The reports of work that ended.

  /** Whether the session is held for a report. */
  handing(sessionId: string): boolean {
    return this.states.get(sessionId)?.handoff === true
  }

  /** Whether work ended whose report is still to come. */
  expects(sessionId: string): boolean {
    return (this.states.get(sessionId)?.awaited.size ?? 0) > 0
  }

  /** Holds the session, which nothing else may hold before the report of its work has come. */
  hold(sessionId: string): void {
    const state = this.state(sessionId)
    state.handoff = true
    if (state.timer) clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = null
      this.host.overdue(sessionId)
    }, this.handoffMs)
    state.timer.unref?.()
    this.tell(sessionId, state)
  }

  /** The report came, or none will; `settled` when the work awaited is not to report any more. */
  letGo(sessionId: string, settled = false): void {
    const state = this.states.get(sessionId)
    if (!state) return
    if (settled) state.awaited.clear()
    if (state.timer) clearTimeout(state.timer)
    state.timer = null
    if (!state.handoff) return
    state.handoff = false
    this.tell(sessionId, state)
  }

  /** A subagent or a command of the session ended: OpenCode reports it to the session next. */
  ended(session: BackgroundSession, workId: string): void {
    const state = this.state(session.id)
    if (state.reported.delete(workId)) return
    state.awaited.add(workId)
    if (!session.running && !session.turn) this.hold(session.id)
  }

  /** The subagent runs again, or is gone. */
  resumed(sessionId: string, workId: string): void {
    const state = this.states.get(sessionId)
    state?.awaited.delete(workId)
    state?.reported.delete(workId)
  }

  /**
   * Something for the session came in. True when it is only the report of a command Kettu stopped
   * while no turn runs, over which the agent is not to go on.
   */
  enqueued(session: BackgroundSession, metadata: Record<string, unknown> | undefined): boolean {
    const workId = reportedWork(metadata)
    const state = this.state(session.id)
    state.quietNext = false
    if (workId === null) return false
    const command = state.commands.get(workId)
    // A command's report can only be ahead of an end still to come; one not listed has none.
    const ahead = command ? runs(command) : metadata?.shellID === undefined
    if (!state.awaited.delete(workId) && ahead) state.reported.add(workId)
    state.quietNext = state.stopped.delete(workId) && session.turn === null
    return state.quietNext
  }

  /** The agent started for the session; true when that is over nothing it is to go on with. */
  started(session: BackgroundSession): boolean {
    const state = this.states.get(session.id)
    if (!state) return false
    state.quietNow = state.quietNext && session.turn === null
    state.quietNext = false
    return state.quietNow
  }

  /** The agent is done; true when it was such a run, unless a prompt joined it since. */
  finished(session: BackgroundSession): boolean {
    const state = this.states.get(session.id)
    if (!state?.quietNow) return false
    state.quietNow = false
    return session.turn === null
  }

  /** Whether what the agent does now is not to show. */
  quiet(sessionId: string): boolean {
    return this.states.get(sessionId)?.quietNow === true
  }

  // The commands.

  /** The session a `shell.*` event is about, which the event names only as the command starts. */
  sessionOf(event: ServerEvent): string | null {
    if (event.type === 'shell.created') {
      const info = (event.data as Partial<EventData['shell.created']> | undefined)?.info
      const sessionId = info?.metadata?.sessionID
      if (typeof info?.id !== 'string' || typeof sessionId !== 'string') return null
      if (this.host.session(sessionId)?.hidden === false) this.owners.set(info.id, sessionId)
      return sessionId
    }
    if (event.type !== 'shell.exited' && event.type !== 'shell.deleted') return null
    return this.owners.get((event.data as { id: string }).id) ?? null
  }

  /** Takes a `shell.*` event of the session; false for any other. */
  event(session: BackgroundSession, event: ServerEvent): boolean {
    switch (event.type) {
      case 'shell.created': {
        const { info } = event.data as EventData['shell.created']
        this.add(session, info, event.location?.directory, info.metadata?.background === true)
        return true
      }
      case 'shell.exited': {
        const { id, status, exit } = event.data as EventData['shell.exited']
        this.exited(session, id, { status, exit, completed: Date.now() })
        return true
      }
      case 'shell.deleted': {
        const { id } = event.data as EventData['shell.deleted']
        const command = this.states.get(session.id)?.commands.get(id)
        this.owners.delete(id)
        if (command && !command.gone) {
          command.gone = true
          this.show(session)
        }
        return true
      }
    }
    return false
  }

  private add(
    session: BackgroundSession,
    info: ShellInfo,
    directory: string | undefined,
    background: boolean,
  ): void {
    const { commands } = this.state(session.id)
    if (commands.has(info.id)) return
    this.owners.set(info.id, session.id)
    commands.set(info.id, {
      info,
      directory: directory ?? session.cwd,
      background,
      gone: false,
    })
    if (background) this.show(session)
  }

  private exited(
    session: BackgroundSession,
    id: string,
    end: { status: ShellInfo['status']; exit?: number; completed: number; gone?: boolean },
  ): void {
    const state = this.state(session.id)
    const command = state.commands.get(id)
    if (!command || !runs(command)) return
    if (!command.background) {
      // Its call has the result.
      state.commands.delete(id)
      this.owners.delete(id)
      return
    }
    command.info = {
      ...command.info,
      status: end.status,
      ...(end.exit !== undefined ? { exit: end.exit } : {}),
      time: { ...command.info.time, completed: end.completed },
    }
    if (end.gone) command.gone = true
    if (!state.stopped.has(id)) {
      // The agent goes on with the result, so the session is held until its report has come.
      const root = this.host.session(this.host.rootOf(session.id))
      if (session.parentId === null) this.ended(session, id)
      else if (!state.reported.delete(id) && root && !root.running && !root.turn) this.hold(root.id)
    }
    this.show(session)
  }

  /** A call ended, and its result says that its command goes on in the background. */
  moved(session: BackgroundSession, metadata: Record<string, unknown> | undefined): void {
    if (metadata?.status !== 'running' || typeof metadata.shellID !== 'string') return
    const command = this.states.get(session.id)?.commands.get(metadata.shellID)
    if (!command || command.background) return
    command.background = true
    this.show(session)
  }

  /** The turn is over, so what still runs of it runs beside it, however it came to. */
  turnEnded(session: BackgroundSession): void {
    let moved = false
    for (const command of this.states.get(session.id)?.commands.values() ?? []) {
      if (command.background || !runs(command)) continue
      command.background = true
      moved = true
    }
    if (moved) this.show(session)
  }

  /** Reads what runs for the session, for one opened again or whose events were missed. */
  async sync(session: BackgroundSession): Promise<void> {
    if (session.hidden) return
    const known = [...(this.states.get(session.id)?.commands.values() ?? [])].filter(runs)
    const current = (): boolean =>
      !this.host.closed() && this.host.session(session.id) === session && !session.hidden
    try {
      const answer = await this.host.call<{
        data?: ShellInfo[]
        location?: { directory?: string }
      }>('GET', `/api/shell?${locationQuery(session.cwd)}`)
      if (!current() || !Array.isArray(answer?.data)) return
      const running = answer.data.filter((info) => info.metadata?.sessionID === session.id)
      for (const info of running) {
        const background = info.metadata?.background === true || !session.running
        this.add(session, info, answer.location?.directory, background)
      }
      for (const command of known) {
        if (running.some((info) => info.id === command.info.id)) continue
        const info = await this.host
          .call<{ data?: ShellInfo }>('GET', this.route(command))
          .then((found) => found?.data)
          .catch(() => undefined)
        if (!current()) return
        if (info?.status === 'running') continue
        this.exited(session, command.info.id, {
          status: info?.status ?? 'killed',
          exit: info?.exit,
          completed: info?.time.completed ?? Date.now(),
          gone: info === undefined,
        })
      }
    } catch (error) {
      if (current())
        this.host.log(`Could not read OpenCode's commands: ${(error as Error).message}`)
    }
  }

  private route({ info, directory }: Command, part = '', query = ''): string {
    return `/api/shell/${encodeURIComponent(info.id)}${part}?${locationQuery(directory)}${query}`
  }

  private listed(sessionId: string, taskId: string): Command {
    const command = this.states.get(sessionId)?.commands.get(taskId)
    if (!command?.background || command.gone) {
      throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
    }
    return command
  }

  /** Stops a command. OpenCode reports that to the session, which starts no turn over it. */
  async stop(sessionId: string, taskId: string): Promise<void> {
    const command = this.listed(sessionId, taskId)
    if (!runs(command)) return
    const { stopped } = this.state(sessionId)
    stopped.add(taskId)
    try {
      await this.host.call('DELETE', this.route(command))
    } catch (error) {
      stopped.delete(taskId)
      throw error
    }
  }

  /**
   * Stops what runs in the background for sessions about to close, and waits a moment for the
   * reports, since a report that comes once nobody listens starts a turn nobody sees.
   */
  async end(sessions: readonly BackgroundSession[]): Promise<void> {
    const ending = sessions.flatMap((session) =>
      [...(this.states.get(session.id)?.commands.values() ?? [])]
        .filter((command) => command.background && runs(command))
        .map((command) => this.stop(session.id, command.info.id).catch(() => {})),
    )
    if (ending.length === 0) return
    await Promise.all(ending)
    const until = Date.now() + CLOSE_WAIT_MS
    const waits = (session: BackgroundSession): boolean => {
      const state = this.states.get(session.id)
      return state !== undefined && (state.stopped.size > 0 || state.quietNext || state.quietNow)
    }
    while (!this.host.closed() && sessions.some(waits) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, CLOSE_POLL_MS))
    }
  }

  /** The end of what a command printed. */
  async output(sessionId: string, taskId: string): Promise<{ output: string; truncated: boolean }> {
    const { output, hasEarlier } = await this.log(sessionId, taskId, { maxBytes: OUTPUT_BYTES })
    return { output, truncated: hasEarlier }
  }

  /** A part of what a command printed: the end of it, or what comes before `beforeOffset`. */
  async log(
    sessionId: string,
    taskId: string,
    options: { maxBytes?: number; beforeOffset?: number } = {},
  ): Promise<TaskLogResult> {
    const command = this.listed(sessionId, taskId)
    type Page = { data: { output: string; cursor: number; size: number } }
    const read = async (query: string): Promise<Page['data']> =>
      (await this.host.call<Page>('GET', this.route(command, '/output', query))).data
    const { size } = await read('&limit=0')
    const endOffset = Math.min(size, Math.max(0, options.beforeOffset ?? size))
    const bytes = Math.min(LOG_BYTES_MAX, Math.max(1, options.maxBytes ?? LOG_BYTES))
    const startOffset = Math.max(0, endOffset - bytes)
    const limit = endOffset - startOffset
    const output = limit > 0 ? (await read(`&cursor=${startOffset}&limit=${limit}`)).output : ''
    return { output, startOffset, endOffset, totalBytes: size, hasEarlier: startOffset > 0 }
  }

  // What the host hears.

  /** The session's list: every command that runs in the background and the latest that ended. */
  private show(session: BackgroundSession): void {
    if (session.hidden) return
    const state = this.state(session.id)
    const listed = [...state.commands.values()].filter((command) => command.background)
    const over = listed
      .filter((command) => !runs(command))
      .sort((a, b) => (b.info.time.completed ?? 0) - (a.info.time.completed ?? 0))
      .slice(ENDED_KEPT)
    for (const { info } of over) {
      state.commands.delete(info.id)
      this.owners.delete(info.id)
    }
    const tasks = listed.filter((command) => !over.includes(command)).map(view)
    this.host.deliver(session.id, effects({ kind: 'tasks', tasks }))
    this.tell(session.id, state)
  }

  private tell(sessionId: string, state: State): void {
    const running =
      state.handoff ||
      [...state.commands.values()].some((command) => command.background && runs(command))
    if (running === state.told || this.host.closed()) return
    state.told = running
    this.host.deliver(sessionId, effects({ kind: 'backgroundRunning', running, listed: false }))
  }
}
