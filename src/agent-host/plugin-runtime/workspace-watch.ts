// `workspace.changed`: which of the lists `workspace.*` returns changed. It sees every event the
// host tells its windows, and many of those are about something the lists do not show, such as the
// time of the last message in a project, so what the lists do show is compared first. It names
// the lists and nothing else; a plugin asks again for the ones it uses.

import type { HostEvent } from '@shared/agent-host'

export const WORKSPACE_LISTS = [
  'projects',
  'tasks',
  'workflows',
  'routines',
  'artifacts',
  'agents',
  'mcpServers',
  'commands',
  'roles',
  'bots',
] as const
export type WorkspaceList = (typeof WORKSPACE_LISTS)[number]

const GATHER_MS = 1_000

export interface WorkspaceWatchDeps {
  /** Whether a plugin hears of it. */
  wanted(): boolean
  tell(lists: WorkspaceList[]): void
  /** The commands and roles the plugins that are on bring, by anything that changes with them. */
  fromPlugins(kind: 'commands' | 'roles'): Promise<unknown>
}

interface Part {
  list: WorkspaceList
  /** What the event is about, when it is about one item of the list. */
  id: string
  /** What the list shows of it; undefined when any such event is a change. */
  shown?: unknown
}

export class WorkspaceWatch {
  private readonly last = new Map<string, string>()
  private readonly changed = new Set<WorkspaceList>()
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: WorkspaceWatchDeps) {}

  /** Takes an event the host tells its windows. */
  saw(event: HostEvent): void {
    if (!this.deps.wanted()) {
      // What was kept is of no use to one that starts to listen later.
      if (this.last.size > 0) this.last.clear()
      return
    }
    if (event.type === 'plugins.changed') {
      for (const list of ['commands', 'roles'] as const) {
        this.deps
          .fromPlugins(list)
          .then((shown) => this.compare({ list, id: '', shown: shown ?? null }))
          .catch(() => this.note(list))
      }
      return
    }
    const part = this.partOf(event)
    if (part) this.compare(part)
  }

  private compare(part: Part): void {
    if (part.shown !== undefined) {
      const key = `${part.list} ${part.id}`
      const shown = JSON.stringify(part.shown)
      if (this.last.get(key) === shown) return
      this.last.set(key, shown)
    }
    this.note(part.list)
  }

  note(list: WorkspaceList): void {
    if (!this.deps.wanted()) return
    this.changed.add(list)
    this.timer ??= setTimeout(() => {
      this.timer = null
      const lists = WORKSPACE_LISTS.filter((name) => this.changed.has(name))
      this.changed.clear()
      this.deps.tell(lists)
    }, GATHER_MS)
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.last.clear()
  }

  private partOf(event: HostEvent): Part | null {
    switch (event.type) {
      case 'projects.changed':
        return {
          list: 'projects',
          id: '',
          shown: event.projects.map((p) => [p.path, p.name, p.pinnedAt, p.archivedAt, p.missing]),
        }
      case 'task.changed': {
        const { task } = event
        return {
          list: 'tasks',
          id: task.id,
          shown: [
            task.title,
            task.workflowName,
            task.status,
            task.end,
            task.at,
            task.steps.map((step) => step.state),
            task.needsYou,
            task.error,
            task.branch,
            task.archivedAt,
          ],
        }
      }
      case 'task.removed':
        this.last.delete(`tasks ${event.taskId}`)
        return { list: 'tasks', id: event.taskId }
      case 'workflows.changed':
        return { list: 'workflows', id: '' }
      case 'routine.changed': {
        const { routine } = event
        return {
          list: 'routines',
          id: routine.id,
          shown: [
            routine.name,
            routine.state,
            routine.agentId,
            routine.projectPath,
            routine.botId,
            routine.nextRunAt,
            routine.activeRun?.status,
            routine.lastRun?.id,
            routine.lastRun?.status,
          ],
        }
      }
      case 'routine.removed':
        this.last.delete(`routines ${event.routineId}`)
        return { list: 'routines', id: event.routineId }
      case 'artifacts.changed':
      case 'artifacts.version':
        return { list: 'artifacts', id: '' }
      case 'agent.status': {
        const { status } = event
        return {
          list: 'agents',
          id: status.id,
          shown: [
            status.name,
            status.state,
            status.version,
            status.hidden,
            status.disabled,
            status.registered,
            status.signIn,
          ],
        }
      }
      case 'agent.removed':
        this.last.delete(`agents ${event.agentId}`)
        return { list: 'agents', id: event.agentId }
      case 'bot.changed': {
        const { bot } = event
        return {
          list: 'bots',
          id: bot.id,
          shown: [
            bot.name,
            bot.handle,
            bot.agentId,
            bot.status,
            bot.unread,
            bot.activeCount,
            bot.needsYouCount,
            bot.mainSessionId,
          ],
        }
      }
      case 'bot.removed':
        this.last.delete(`bots ${event.botId}`)
        return { list: 'bots', id: event.botId }
      default:
        return null
    }
  }
}
