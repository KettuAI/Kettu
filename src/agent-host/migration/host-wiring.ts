import path from 'node:path'
import { harnessOf } from '@shared/agents'
import type { BotView } from '@shared/bots'
import { writeLog } from '@shared/log/process-log'
import type { Platform } from '@shared/platform'
import type { HostSettings } from '@shared/settings'
import type { AgentManager } from '../agents'
import { notFound } from '../errors'
import type { Env } from '../find-command'
import type { MemoryService } from '../memory/service'
import type { Projects } from '../projects'
import type { RoutinesManager } from '../routines/manager'
import type { SessionImportDiscoveryService } from '../session-import/discovery-service'
import type { SessionManager } from '../sessions'
import { MigratorRunner, type MigratorRunnerOptions } from './migrator-runner'
import {
  createProjectChangeBatcher,
  MigrationService,
  type MigrationServiceDeps,
  type ProjectChangeBatcher,
} from './service'

export interface HostMigrationWiring {
  userDataPath: string
  nodeRuntime: MigratorRunnerOptions['nodeRuntime']
  platform: Platform
  homeDir: string
  getEnv: () => Env
  fetchImpl: MigratorRunnerOptions['fetchImpl']
  migratorReleaseBaseUrl?: string
  migratorKeys?: MigratorRunnerOptions['keys']
  getSettings: () => HostSettings
  projects: Projects
  agents: AgentManager
  sessions: SessionManager
  importDiscovery: SessionImportDiscoveryService
  bots: {
    list: () => Promise<{ bots: BotView[] }>
    create: MigrationServiceDeps['createBot']
    importWorkspaceFiles: NonNullable<MigrationServiceDeps['writeBotWorkspaceFiles']>
  }
  memory: MemoryService
  routines: RoutinesManager
  onProgress: NonNullable<MigrationServiceDeps['onProgress']>
}

export interface HostMigrationBundle {
  service: MigrationService
  projectChangeBatcher: ProjectChangeBatcher
}

/** Wires `MigratorRunner`, `MigrationService`, and `projects.changed` batching for `AgentHost`. */
export function createHostMigration(wiring: HostMigrationWiring): HostMigrationBundle {
  const log = (level: 'info' | 'warn' | 'error', message: string): void =>
    writeLog(level, 'migration', message)
  const runner = new MigratorRunner({
    cacheDir: path.join(wiring.userDataPath, 'cache', 'kettu-migrate'),
    nodeRuntime: wiring.nodeRuntime,
    platform: wiring.platform,
    homeDir: wiring.homeDir,
    getEnv: wiring.getEnv,
    fetchImpl: wiring.fetchImpl,
    ...(wiring.migratorReleaseBaseUrl ? { releaseBaseUrl: wiring.migratorReleaseBaseUrl } : {}),
    ...(wiring.migratorKeys ? { keys: wiring.migratorKeys } : {}),
    useMirror: () => wiring.getSettings().downloadService,
    log,
  })
  const projectChangeBatcher = createProjectChangeBatcher()
  const service = new MigrationService({
    platform: wiring.platform,
    homeDir: wiring.homeDir,
    env: wiring.getEnv,
    runner,
    listProjects: () => wiring.projects.list(),
    addProject: (folderPath) => wiring.projects.add(folderPath, { own: true }),
    batchProjectChanges: (fn) => projectChangeBatcher.run(fn),
    updateProjectScripts: async (projectPath, scripts) => {
      const record = wiring.projects.find(projectPath)
      if (!record) throw notFound(`Project ${projectPath} not found`)
      return wiring.projects.update(record, { scripts })
    },
    listAgents: () =>
      wiring.agents
        .statuses()
        .filter((status) => status.registered)
        .map((status) => ({
          id: status.id,
          harnessId: harnessOf(status.id),
          disabled: status.disabled === true,
          configDir: wiring.agents.configFolder(status.id),
        })),
    defaultAgentId: () => wiring.getSettings().defaultAgent,
    findImportedSession: (lookup) => wiring.sessions.findImportedSession(lookup),
    importSession: (params) => wiring.sessions.importSession(params),
    readSessionTurns: (source) => wiring.importDiscovery.extractTurns(source),
    listBots: async () => (await wiring.bots.list()).bots,
    createBot: (draft) => wiring.bots.create(draft),
    writeBotWorkspaceFiles: (botId, files) => wiring.bots.importWorkspaceFiles(botId, files),
    saveBotMemory: (scope, id, draft, by, at) => wiring.memory.save(scope, id, draft, by, at),
    createRoutine: (draft) => wiring.routines.create(draft),
    onProgress: wiring.onProgress,
    log,
  })
  return { service, projectChangeBatcher }
}
