// Read-only lists of what Kettu holds: names, states and ids. None of it is what is in a thing: not
// the prompt of a routine, a file of an artifact, the role of a bot, a workflow's steps or how an
// MCP server is started. A folder is named by its project's key and name, and its path is added
// only for a plugin that may see paths.

import type { PluginHostParts } from '../../host/plugin-domains'
import { toolAgentStatus } from '../../session-tools/status'
import { flag, optionalText, options, whole, type Args } from '../args'
import type { PluginCallContext, PluginDomain } from '../call'
import type { PluginProjectRef } from '../project-refs'
import { PATHS_PERMISSION } from '../session-info'
import { sanitizeOptionalText } from '../usage-api'

const PERMISSION = 'workspace.read'
const PAGE_DEFAULT = 200
const PAGE_LIMIT = 1_000
const NAME_CHARS = 200
/** The most a page holds as JSON, well under what may cross to a plugin at once. */
const PAGE_CHARS = 800_000

const name = (text: string): string => text.slice(0, NAME_CHARS)

interface Page<T, S> {
  items: T[]
  /** The items as the plugin gets them. */
  shown: S[]
  nextCursor: string | null
}

/**
 * The items after the one the cursor names, by its id. One that is gone since cannot say where the
 * next page starts, so the author is told to begin again rather than given a list with a hole.
 */
export function pageOf<T extends { id: string }, S>(
  all: readonly T[],
  o: Readonly<Args>,
  show: (item: T) => S,
): Page<T, S> {
  const limit = whole(o, 'limit', 1, PAGE_LIMIT, PAGE_DEFAULT)
  const cursor = optionalText(o, 'cursor', NAME_CHARS)
  let from = 0
  if (cursor !== undefined) {
    const at = all.findIndex((item) => item.id === cursor)
    if (at < 0) throw new Error('The list changed since; read it again without a cursor')
    from = at + 1
  }
  const items: T[] = []
  const shown: S[] = []
  let size = 0
  for (const item of all.slice(from, from + limit)) {
    const next = show(item)
    size += JSON.stringify(next).length
    if (size > PAGE_CHARS && items.length > 0) break
    items.push(item)
    shown.push(next)
  }
  const more = from + items.length < all.length
  return { items, shown, nextCursor: more ? (items.at(-1)?.id ?? null) : null }
}

export function workspaceDomain(parts: () => PluginHostParts): PluginDomain {
  /** What a plugin is told of the projects of `folders`, in their order. */
  const placed = async (
    { permissions }: PluginCallContext,
    folders: readonly (string | null)[],
  ): Promise<(PluginProjectRef & { projectPath?: string | null })[]> => {
    const refs = await parts().projectRefs.of(folders)
    if (!permissions.includes(PATHS_PERMISSION)) return refs
    return refs.map((ref, index) => ({ ...ref, projectPath: folders[index] ?? null }))
  }
  /** The id of a session plugins may know of; null for any other. */
  const session = (id: string | null | undefined): string | null =>
    id && parts().sessions.pluginSessions.knows(id) ? id : null
  const pluginOf = (id: string | undefined): { plugin: string | null } => ({
    plugin: id === undefined ? null : (parts().plugins.titleOf(id) ?? null),
  })

  return {
    calls: {
      'workspace.projects': {
        permission: PERMISSION,
        run: async (context, [input]) => {
          const archived = flag(options(input, ['includeArchived']), 'includeArchived')
          const projects = parts()
            .projects.list()
            .filter((project) => archived || !project.archivedAt)
          const refs = await placed(
            context,
            projects.map((project) => project.path),
          )
          return {
            projects: projects.map((project, index) => ({
              ...refs[index]!,
              projectName: name(project.name),
              missing: project.missing,
              pinned: Boolean(project.pinnedAt),
              archived: Boolean(project.archivedAt),
              lastActivityAt: project.lastActivityAt ?? null,
            })),
          }
        },
      },
      'workspace.tasks': {
        permission: PERMISSION,
        run: async (context, [input]) => {
          const o = options(input, ['includeArchived', 'limit', 'cursor'])
          const archived = flag(o, 'includeArchived')
          const all = parts()
            .tasks.list()
            .filter((task) => archived || task.archivedAt === null)
          const { items, shown, nextCursor } = pageOf(all, o, (task) => ({
            id: task.id,
            title: name(task.title),
            workflowId: task.workflowId,
            workflow: name(task.workflowName),
            state: task.status,
            end: task.end,
            step: task.at,
            steps: task.steps.map((step) => ({
              id: step.id,
              name: name(step.name),
              state: step.state,
              agent: step.agentId,
              sessionId: session(step.sessionId),
            })),
            needsUser: task.needsYou,
            failed: task.error,
            branch: task.branch,
            archived: task.archivedAt !== null,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            endedAt: task.endedAt ?? null,
          }))
          const refs = await placed(
            context,
            items.map((task) => task.projectPath),
          )
          return { tasks: shown.map((task, i) => ({ ...task, ...refs[i]! })), nextCursor }
        },
      },
      'workspace.workflows': {
        permission: PERMISSION,
        run: async (_, [input]) => {
          options(input, [])
          const workflows = await parts().workflows.list()
          return {
            workflows: workflows.map((entry) => ({
              id: entry.id,
              name: name(entry.name),
              source: entry.source,
              enabled: entry.enabled !== false,
              approval: entry.approval,
              usable: entry.workflow !== null && entry.problems.length === 0,
            })),
          }
        },
      },
      'workspace.routines': {
        permission: PERMISSION,
        run: async (context, [input]) => {
          options(input, [])
          const { routines } = await parts().routines.list()
          const refs = await placed(
            context,
            routines.map((routine) => routine.projectPath),
          )
          return {
            routines: routines.map((routine, index) => ({
              id: routine.id,
              name: name(routine.name),
              ...refs[index]!,
              state: routine.state,
              agent: routine.agentId,
              botId: routine.botId ?? null,
              nextRunAt: routine.nextRunAt,
              running: routine.activeRun?.status ?? null,
              lastRun: routine.lastRun
                ? {
                    state: routine.lastRun.status,
                    startedAt: routine.lastRun.startedAt,
                    endedAt: routine.lastRun.endedAt,
                    sessionId: session(routine.lastRun.sessionId),
                  }
                : null,
            })),
          }
        },
      },
      'workspace.artifacts': {
        permission: PERMISSION,
        run: async (context, [input]) => {
          const o = options(input, ['limit', 'cursor'])
          const all = await parts().artifacts.list()
          const { items, shown, nextCursor } = pageOf(all, o, (artifact) => ({
            id: artifact.id,
            title: name(artifact.title),
            type: artifact.type,
            version: artifact.version,
            pages: artifact.pages,
            files: artifact.files,
            bytes: artifact.size,
            sessionId: session(artifact.sessionId),
            createdAt: artifact.createdAt,
            updatedAt: artifact.updatedAt,
          }))
          const refs = await placed(
            context,
            items.map((artifact) => artifact.project),
          )
          return {
            artifacts: shown.map((artifact, i) => ({ ...artifact, ...refs[i]! })),
            nextCursor,
          }
        },
      },
      'workspace.agents': {
        permission: PERMISSION,
        run: (_, [input]) => {
          options(input, [])
          const { agents, settings } = parts()
          return {
            agents: agents.statuses().flatMap((status) => {
              const state = toolAgentStatus(status)
              if (state === null) return []
              return [
                {
                  id: status.id,
                  // An added agent may be named after the account it signs in with.
                  name: name(sanitizeOptionalText(status.name) ?? status.harnessName),
                  harness: status.harnessId,
                  state,
                  version: status.version,
                  default: settings.defaultAgent === status.id,
                },
              ]
            }),
          }
        },
      },
      'workspace.mcpServers': {
        permission: PERMISSION,
        run: (_, [input]) => {
          options(input, [])
          return {
            mcpServers: parts().settings.marketplace.mcp.map((server) => ({
              id: server.id,
              name: server.name,
              title: name(server.title),
              source: server.source,
              version: server.version,
              enabled: server.on,
              agents: server.agents,
            })),
          }
        },
      },
      'workspace.commands': {
        permission: PERMISSION,
        run: async (_, [input]) => {
          options(input, [])
          const commands = await parts().commands.listDetailed()
          return {
            commands: commands.map((command) => ({
              name: command.name,
              source: command.origin,
              ...pluginOf(command.pluginId),
            })),
          }
        },
      },
      'workspace.roles': {
        permission: PERMISSION,
        run: async (_, [input]) => {
          options(input, [])
          const roles = await parts().roles.listDetailed()
          return {
            roles: roles.map((role) => ({
              name: role.name,
              title: name(role.title),
              source: role.origin,
              ...pluginOf(role.pluginId),
            })),
          }
        },
      },
      'workspace.bots': {
        permission: PERMISSION,
        run: async (_, [input]) => {
          options(input, [])
          const { bots } = await parts().bots.list()
          return {
            bots: bots.map((bot) => ({
              id: bot.id,
              name: name(bot.name),
              handle: bot.handle,
              agent: bot.agentId,
              state: bot.status,
              unread: bot.unread,
              working: bot.activeCount,
              needsUser: bot.needsYouCount,
              sessionId: session(bot.mainSessionId),
            })),
          }
        },
      },
    },
  }
}
