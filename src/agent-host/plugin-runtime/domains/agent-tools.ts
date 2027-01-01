// The tools Kettu gives agents, called by a plugin: `tools.list`, `tools.call` and `tools.read`.

import { pluginStarter } from '@shared/plugins'
import type { PluginHostParts } from '../../host/plugin-domains'
import { flag, options, optionalText, text, whole } from '../args'
import type { PluginDomain } from '../call'
import { KettuTools, type PluginToolCallOptions } from '../kettu-tools'
import { placeEngine, type PlaceEngine } from '../place-engine'
import { projectFolder } from '../project-of'
import { ToolFiles } from '../tool-files'
import { pluginStanding } from '../../session-tools/plugin-caller'

const NAME_CHARS = 128
const PROJECT_CHARS = 4_096
const ID_CHARS = 200

function callOptions(value: unknown): PluginToolCallOptions {
  const o = options(value, ['project', 'session', 'asChild'], 'The options')
  const session = o.session === null ? undefined : optionalText(o, 'session', ID_CHARS)
  const project = o.project === null ? null : optionalText(o, 'project', PROJECT_CHARS)
  return {
    ...(flag(o, 'asChild') ? { asChild: true } : {}),
    ...(project === undefined ? {} : { project }),
    ...(session === undefined ? {} : { session }),
  }
}

export function agentToolsDomain(parts: () => PluginHostParts): PluginDomain {
  let engine: PlaceEngine | null = null
  const tools = new KettuTools({
    service: {
      toolsForPlugins: () => parts().artifactService.toolsForPlugins(),
      callForPlugin: (caller, name, input, signal) =>
        parts().artifactService.callForPlugin(caller, name, input, signal),
      releasePlugin: (callerId) => parts().artifactService.releasePlugin(callerId),
    },
    titleOf: (pluginId) => parts().plugins.titleOf(pluginId),
    project: (ref) => {
      const { platform, projectRefs, projects } = parts()
      return projectFolder(ref, projects, projectRefs, platform)
    },
    worksFor: (pluginId, sessionId) => parts().pluginTools.sessionCalls.has(pluginId, sessionId),
    canParent: (pluginId, sessionId, hasControl) => {
      const { sessions } = parts()
      if (sessions.startedBy(pluginStarter(pluginId)).some((s) => s.id === sessionId)) return true
      try {
        return hasControl && sessions.steering.reach(sessionId) !== undefined
      } catch {
        return false
      }
    },
    session: (sessionId) => {
      const { sessions } = parts()
      return {
        project: sessions.sessionProject(sessionId) ?? '',
        folder: sessions.sessionFolder(sessionId),
      }
    },
    sessionName: (sessionId) => {
      const { projectRefs, sessions } = parts()
      const folder = sessions.sessionProjectOwner(sessionId)
      return folder === null ? null : projectRefs.name(folder)
    },
    projectName: (folder) => parts().projectRefs.name(folder),
    arguments: {
      files: new ToolFiles(() => (engine ??= placeEngine(parts))),
      kept: () => {
        const { mcp, skills } = parts().settings.marketplace
        return { servers: mcp, skills }
      },
      routine: async (id) => {
        const { routines } = await parts().routines.list()
        const found = routines.find((routine) => routine.id === id)
        return found
          ? {
              agentId: found.agentId,
              projectPath: found.projectPath,
              botId: found.botId ?? null,
              inheritBotAgent: found.inheritBotAgent === true,
              permissionMode: found.permissionMode ?? null,
              scope: found.scope.level,
            }
          : null
      },
      bot: async (ref) => {
        const manager = parts().bots
        const { bots } = await manager.list()
        const name = ref.trim().replace(/^@/, '')
        const bot =
          bots.find(({ handle }) => handle === name.toLowerCase()) ??
          bots.find(({ id }) => id === name)
        return bot
          ? {
              agentId: bot.agentId,
              grants: bot.grants,
              fullAccessChat: manager.chatsInFullAccess(bot.id),
            }
          : null
      },
      defaultAgent: () => parts().settings.defaultAgent ?? 'claude-code',
      ceiling: async (pluginId, agentId, target) =>
        (await pluginStanding(parts().sessions.steering, pluginId, agentId, target)).starter,
    },
    starts: { reserve: (pluginId) => parts().sessionStarts.reserve(pluginId) },
    memoryBackend: (id) => {
      const { plugins, settings } = parts()
      return plugins.memoryBackends(settings.locale).find((own) => own.id === id)?.name ?? null
    },
  })
  return {
    calls: {
      'tools.list': {
        permission: null,
        run: (context) => ({ tools: tools.list(context) }),
      },
      'tools.call': {
        permission: null,
        run: (context, [name, input, how]) => {
          if (typeof name !== 'string' || name === '' || name.length > NAME_CHARS) {
            throw new Error('The first argument must be the name of a tool, as tools.list gives it')
          }
          const given = input ?? {}
          if (typeof given !== 'object' || Array.isArray(given)) {
            throw new Error('The second argument must be an object with the tool’s arguments')
          }
          return tools.call(
            context,
            name,
            given as Readonly<Record<string, unknown>>,
            callOptions(how),
          )
        },
      },
      'tools.read': {
        permission: null,
        run: (context, [id, how]) => {
          const part = text({ id }, 'id', ID_CHARS)
          const o = options(how, ['offset', 'length'], 'The options')
          const offset = whole(o, 'offset', 0, Number.MAX_SAFE_INTEGER, 0)
          const length =
            o.length === undefined ? undefined : whole(o, 'length', 1, Number.MAX_SAFE_INTEGER, 1)
          return tools.read(context, part, offset, length)
        },
      },
    },
    stopped: (pluginId) => tools.stopped(pluginId),
  }
}
