// Starting and steering sessions for plugins, and what the user set about each, read from the host's
// managers when a call or an event asks, since most of those are made after the plugin host is.

import type { AgentId } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { PluginActivitySink } from '../plugin-runtime/activity'
import { notAProject } from '../plugin-runtime/args'
import type { PluginHooksDeps } from '../plugin-runtime/hooks'
import { SessionStarts } from '../plugin-runtime/session-starts'
import type { PluginSessionsDeps } from '../plugin-runtime/sessions-api'
import type { PluginsService } from '../plugins/service'
import type { Projects } from '../projects'
import type { SessionDispatcher } from '../session-dispatcher'
import type { SessionManager } from '../sessions'
import type { PluginHostParts } from './plugin-domains'

export interface PluginControlSources {
  activity: PluginActivitySink
  agents: AgentManager
  /** The agent new sessions start with; null when there is none. */
  defaultAgent: AgentId | null
  dispatcher: SessionDispatcher
  /** An agent's options as they are known already. */
  optionsOf: PluginHostParts['agentOptions']['of']
  plugins: PluginsService
  projects: Projects
  sessions: SessionManager
}

export interface PluginControl {
  sessions: Omit<PluginSessionsDeps, 'list' | 'get' | 'turns' | 'infos' | 'refs' | 'projectFolders'>
  /** One count for all the ways a plugin starts a session. */
  starts: SessionStarts
  hooks: Pick<PluginHooksDeps, 'title' | 'controls' | 'inOrder' | 'record'>
  agentOptions: PluginHostParts['agentOptions']
}

export function createPluginControl(from: () => PluginControlSources): PluginControl {
  const starts = new SessionStarts({
    startedBy: (starter) => from().sessions.startedBy(starter),
    elsewhere: (starter) => from().dispatcher.remoteStartedCandidates(starter),
    limits: (pluginId) => from().plugins.choices.limits(pluginId),
    now: () => Date.now(),
  })
  return {
    starts,
    sessions: {
      starts,
      agents: () => from().agents.statuses(),
      defaultAgent: () => from().defaultAgent,
      project: (path) => {
        try {
          return from().projects.match(path).path
        } catch {
          throw new Error(notAProject(path))
        }
      },
      start: (pluginId, params) => from().sessions.steering.start(pluginId, params),
      send: (pluginId, sessionId, text, how) =>
        from().sessions.steering.send(pluginId, sessionId, text, how),
      fork: (pluginId, sessionId, entryId) =>
        from().sessions.steering.fork(pluginId, sessionId, entryId),
      limits: (pluginId) => from().plugins.choices.limits(pluginId),
      widestMode: (pluginId) => from().plugins.choices.of(pluginId).widestMode,
    },
    hooks: {
      title: (pluginId) => from().plugins.titleOf(pluginId),
      controls: (pluginId) => from().plugins.choices.of(pluginId),
      inOrder: (plugins) => from().plugins.choices.inOrder(plugins),
      record: (pluginId, fact) => from().activity.record(pluginId, fact),
    },
    agentOptions: {
      of: (agentId) => from().optionsOf(agentId),
      read: async (agentId) => {
        await from().agents.readFirstOptions(agentId)
        return from().optionsOf(agentId)
      },
    },
  }
}
