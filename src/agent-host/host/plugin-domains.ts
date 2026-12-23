// The parts of Kettu plugins may use beyond the first calls in `plugin-runtime/functions.ts`: each
// is a module under `plugin-runtime/domains/` and one line of the list below. A part gets the
// host's managers through `PluginHostParts`, read when a call is made, since most of them are made
// after the plugin host is.

import os from 'node:os'
import type { AgentId } from '@shared/agents'
import type { AgentOptions } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import type { HostToMain } from '@shared/host-control'
import type { AgentManager } from '../agents'
import type { ArtifactService } from '../artifacts/service'
import type { ArtifactStore } from '../artifacts/store'
import type { BotManager } from '../bots/manager'
import type { CommandsService } from '../commands/service'
import type { FilesService } from '../files'
import type { GitServiceApi } from '../git/api'
import type { HostFsService } from '../host-fs'
import type { LightTarget } from '../light-model'
import type { MemoryService } from '../memory/service'
import type { PluginActivitySink } from '../plugin-runtime/activity'
import type { AgentTrees } from '../agent-trees'
import type { PluginDomain, PluginPageParts } from '../plugin-runtime/call'
import { agentToolsDomain } from '../plugin-runtime/domains/agent-tools'
import { backgroundDomain } from '../plugin-runtime/domains/background'
import { extensionsDomain } from '../plugin-runtime/domains/extensions'
import { filesDomain } from '../plugin-runtime/domains/files'
import { gitDomain } from '../plugin-runtime/domains/git'
import { listenDomain } from '../plugin-runtime/domains/listen'
import { modelsDomain } from '../plugin-runtime/domains/models'
import { nativeDomain } from '../plugin-runtime/domains/native'
import { pluginCallsDomain } from '../plugin-runtime/domains/plugin-calls'
import { processDomain } from '../plugin-runtime/domains/process'
import { sessionControlDomain } from '../plugin-runtime/domains/session-control'
import { sessionDataDomain } from '../plugin-runtime/domains/session-data'
import { systemDomain } from '../plugin-runtime/domains/system'
import { uiDomain } from '../plugin-runtime/domains/ui'
import { workspaceDomain } from '../plugin-runtime/domains/workspace'
import type { PluginBadgeBoard } from '../plugin-runtime/badges'
import type { PluginHostClient } from '../plugin-runtime/client'
import type { PluginFiles } from '../plugin-runtime/files'
import type { HttpOpener } from '../plugin-runtime/http-open'
import type { NativePrograms } from '../plugin-runtime/native-programs'
import type { PluginProjectRefs } from '../plugin-runtime/project-refs'
import type { PluginSessionInfos } from '../plugin-runtime/session-info'
import type { SessionStarts } from '../plugin-runtime/session-starts'
import type { PluginItemBoard } from '../plugin-runtime/slot-items'
import type { PluginTools } from '../plugin-runtime/tools'
import type { PluginSystemBridge } from '../plugin-runtime/system-bridge'
import type { UserActions } from '../plugin-runtime/user-actions'
import type { PluginFrames } from '../plugin-runtime/frames'
import type { PluginViews } from '../plugin-runtime/views'
import type { PluginsService } from '../plugins/service'
import type { PortHub } from '../rpc'
import type { Projects } from '../projects'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import type { ProviderLibrary } from '../providers/library'
import type { RolesService } from '../roles/service'
import type { RoutinesManager } from '../routines/manager'
import type { SessionManager } from '../sessions'
import type { EnvironmentService } from '../shell-env'
import type { TaskEngine } from '../workflow/engine'
import type { UsageManager } from '../usage/manager'
import type { WorkflowLibrary } from '../workflow/library'

export interface PluginHostParts {
  platform: Platform
  /** The user's home folder. */
  homeDir: string
  userDataPath: string
  settings: HostSettings
  updateSettings(next: HostSettings): Promise<void>
  agents: AgentManager
  /** The options of each agent's new sessions: the ones known, or read from the agent. */
  agentOptions: {
    of(agentId: AgentId): AgentOptions | null
    read(agentId: AgentId): Promise<AgentOptions | null>
  }
  artifacts: ArtifactStore
  artifactService: ArtifactService
  bots: BotManager
  commands: CommandsService
  files: FilesService
  git: GitServiceApi | null
  hostFs: HostFsService
  hub: PortHub
  memory: MemoryService
  /** The programs plugins bring. */
  native: NativePrograms
  pluginHost: PluginHostClient
  plugins: PluginsService
  pluginViews: PluginViews
  pluginFrames: PluginFrames
  pluginTools: PluginTools
  projects: Projects
  /** The key and name a plugin gets for a folder in place of its path. */
  projectRefs: PluginProjectRefs
  providers: ProviderLibrary
  roles: RolesService
  routines: RoutinesManager
  sessions: SessionManager
  /** A session as a plugin with these permissions may see it. */
  sessionInfos: PluginSessionInfos
  /** The sessions plugins started, against the limits the user set. */
  sessionStarts: SessionStarts
  tasks: TaskEngine
  usage: UsageManager
  workflows: WorkflowLibrary
  activity: PluginActivitySink
  /** The clicks plugins are answering right now, which let them take the user somewhere. */
  userActions: UserActions
  /** The badges on plugins' pages. */
  badges: PluginBadgeBoard
  /** The lines plugins show, as in the row under the composer. */
  items: PluginItemBoard
  /** Opens a request to a public address, or to one the user typed, through the user's proxy. */
  http: HttpOpener
  /** The origins the user typed for a plugin, which `network.custom` opens. */
  customOrigins(pluginId: string): readonly string[]
  /** What plugins downloaded and may send on. */
  downloads: PluginFiles
  /** One of a plugin's secrets; null while it is not set. */
  secret(pluginId: string, key: string): string | null
  /** The agents Kettu asks small things, as the user's setting says. */
  light: {
    preferred(): AgentId | null
    candidates(): readonly AgentId[]
    /** Runs with the model provider the agent is set to use, if any. */
    withProvider<T>(
      target: LightTarget,
      run: (launch: SessionProviderLaunchSpec | undefined) => Promise<T>,
    ): Promise<T>
  }
  /** Takes a model provider that is gone away from the agents. */
  providerRemoved(providerId: string): Promise<void>
  /** Takes an agent of a plugin off the list, and closes its sessions, which keep their history. */
  agentRemoved(agentId: AgentId): Promise<void>
  /** What the system does for plugins, which main reaches. */
  system: PluginSystemBridge
  /** Loads a plugin's script for a trigger its package declares, once its install has settled. */
  wake(pluginId: string, trigger: string): Promise<void>
  /** Moves paths to the system's trash. */
  trash(paths: string[]): Promise<void>
  /** Tells a plugin whose script is loaded of something; nothing for one that is not. */
  tell(pluginId: string, event: string, payload: unknown): void
  /** Asks the process that runs the host, main or the daemon. */
  send(message: HostToMain): void
  /** The user's own environment, as an agent's process gets it: it may hold credentials. */
  env: Pick<EnvironmentService, 'agentEnv' | 'ready'>
  /** Lists and ends processes, and keeps the ones started for the next host to end after a crash. */
  processes: AgentTrees
  /** Text with the secrets Kettu knows and what looks like one masked. */
  redact(text: string): string
  log(level: 'info' | 'warn', message: string): void
}

/** The parts that come from what started the host. */
export function optionParts(options: {
  platform: Platform
  homeDir?: string
  userDataPath: string
  send(message: HostToMain): void
}): Pick<PluginHostParts, 'platform' | 'homeDir' | 'userDataPath' | 'send'> {
  return {
    platform: options.platform,
    homeDir: options.homeDir ?? os.homedir(),
    userDataPath: options.userDataPath,
    send: (message) => options.send(message),
  }
}

/** One part of Kettu that plugins may use. */
type DomainFactory = (parts: () => PluginHostParts) => PluginDomain

const DOMAINS: readonly DomainFactory[] = [
  sessionControlDomain,
  sessionDataDomain,
  workspaceDomain,
  filesDomain,
  processDomain,
  nativeDomain,
  gitDomain,
  listenDomain,
  modelsDomain,
  agentToolsDomain,
  extensionsDomain,
  backgroundDomain,
  systemDomain,
  pluginCallsDomain,
  uiDomain,
]

export type PluginDomains = Required<PluginDomain>

export function createPluginDomains(parts: () => PluginHostParts): PluginDomains {
  const domains = DOMAINS.map((create) => create(parts))
  const each = (what: string, run: (domain: PluginDomain) => unknown): unknown[] =>
    domains.map((domain) => {
      const failed = (error: unknown): void =>
        parts().log('warn', `Could not ${what}: ${(error as Error).message}`)
      try {
        const done = run(domain)
        return done instanceof Promise ? done.catch(failed) : done
      } catch (error) {
        failed(error)
        return undefined
      }
    })
  const all = async (what: string, run: (domain: PluginDomain) => unknown): Promise<void> => {
    await Promise.all(each(what, run))
  }
  let started = false
  return {
    calls: Object.assign({}, ...domains.map((domain) => domain.calls)) as PluginDomain['calls'],
    async start(ready) {
      await all('start a part of the plugin API', (domain) => domain.start?.(ready))
      started = true
    },
    async listed() {
      if (started) await all('follow the installed plugins', (domain) => domain.listed?.())
    },
    changed: (pluginId, what) =>
      all(`follow a change of ${pluginId}`, (domain) => domain.changed?.(pluginId, what)),
    page: (pluginId) =>
      Object.assign({}, ...domains.map((domain) => domain.page?.(pluginId))) as PluginPageParts,
    loaded: (pluginId) =>
      void each(`tell ${pluginId} what it missed`, (domain) => domain.loaded?.(pluginId)),
    stopped: (pluginId) =>
      void each(`clean up after ${pluginId}`, (domain) => domain.stopped?.(pluginId)),
    dispose: async () => {
      await Promise.all(each('stop a part of the plugin API', (domain) => domain.dispose?.()))
    },
    gitChanged: (status) =>
      void each('tell plugins of a repository', (domain) => domain.gitChanged?.(status)),
  }
}
