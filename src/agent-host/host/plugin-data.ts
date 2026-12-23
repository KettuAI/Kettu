// Projects, sessions and use as plugins may see them, each read from the host's managers when a
// call or an event asks, since most of those are made after the plugin host is.

import type { Platform } from '@shared/platform'
import { PluginProjectRefs } from '../plugin-runtime/project-refs'
import { PluginSessionInfos } from '../plugin-runtime/session-info'
import type { PluginSessionsDeps } from '../plugin-runtime/sessions-api'
import type { PluginUsageBuckets } from '../plugin-runtime/usage-api'
import type { Projects } from '../projects'
import type { SessionManager } from '../sessions'
import type { UsageManager } from '../usage/manager'

export interface PluginDataSources {
  platform: Platform
  projects: Projects
  sessions: SessionManager
  usage: UsageManager
  /** Whether a folder was made for a session without a project. */
  scratch(folder: string): boolean
}

export interface PluginData {
  refs: PluginProjectRefs
  infos: PluginSessionInfos
  sessions: Pick<PluginSessionsDeps, 'list' | 'get' | 'turns' | 'infos' | 'refs' | 'projectFolders'>
  buckets: PluginUsageBuckets
  /** What a task's plugins are told of it: its project by key and name, its path only by permission. */
  taskEvent<T extends object>(
    task: T,
    projectPath: string,
  ): Promise<{ task: object; extra: Record<string, Record<string, unknown>> }>
}

export function createPluginData(from: () => PluginDataSources): PluginData {
  const refs = new PluginProjectRefs({
    projects: () => from().projects.named(),
    find: (folder) => from().projects.find(folder),
    scratch: (folder) => from().scratch(folder),
    platform: () => from().platform,
  })
  const infos = new PluginSessionInfos({
    refs,
    mode: (sessionId) => from().sessions.pluginSessions.mode(sessionId),
  })
  return {
    refs,
    infos,
    sessions: {
      infos,
      refs,
      list: (filter) => from().sessions.pluginSessions.list(filter),
      get: (sessionId) => from().sessions.pluginSessions.get(sessionId),
      turns: (sessionId, before, limit, tools) =>
        from().sessions.historyTurnPage(sessionId, before, limit, tools),
      projectFolders: async (projectKey) => {
        const folders = from().sessions.pluginSessions.folders()
        const found = await refs.of(folders)
        return folders.filter((_, index) => found[index]?.projectKey === projectKey)
      },
    },
    buckets: {
      refs,
      read: (query) => from().usage.buckets(query),
      folders: () => from().usage.storedFolders(),
      projectOf: (folder) => from().usage.projectOf(folder),
      sources: () => from().usage.sources('computer'),
    },
    taskEvent: async (task, projectPath) => {
      const told = { ...task, ...(await refs.one(projectPath)) }
      return { task: told, extra: { 'projects.paths': { task: { ...told, projectPath } } } }
    },
  }
}
