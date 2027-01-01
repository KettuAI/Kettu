// agent-host 同步桥接与 5 域真实 Store 单元测试：
// 覆盖 plugins、skills.custom、optional.bots、optional.routines、optional.providers 的
// 真实读取、安全应用、删除同步、广播事件与单模块故障降级隔离。

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, Project, SessionSummary } from '@shared/agent-host'
import type { AgentProvidersConfig } from '@shared/agent-providers'
import { DEFAULT_BOT_LIMITS, type BotRemoteAnswer } from '@shared/bots'
import type { AgentId } from '@shared/thread'
import { decodeSyncItemId, encodeSyncItemId, isValidSyncItemId } from '@shared/config-sync'
import type {
  HostSyncBotPersonaItem,
  HostSyncCustomSkillItem,
  HostSyncMemoryEntry,
  HostSyncModelProviderItem,
  HostSyncPluginItem,
  HostSyncProjectMetaItem,
  HostSyncRoutineItem,
} from '@shared/config-sync-bridge'
import { MEMORY_ENTRIES_PER_LAYER } from '@shared/memory'
import type { CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit, DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BotManager } from './bots/manager'
import type { BotSessionBridge } from './bots/manager-deps'
import { configBackupsLedgerFile, SealedConfigBackups } from './config-backup'
import { MarketSkillsService, skillFolder, skillsCatalogFile } from './marketplace/skills'
import { MemoryService } from './memory/service'
import { PluginsService } from './plugins/service'
import { emptyPluginsFile, type PluginsFile } from './plugins/store'
import { Projects } from './projects'
import { ProviderLibrary } from './providers/library'
import { AgentProviderManager } from './providers/manager'
import { RoutinesManager } from './routines/manager'
import { projectsFile, routinesFile } from './storage'
import {
  AgentHostSyncBridge,
  disambiguatedPortableProjectKey,
  normalizePortableProjectLabel,
  normalizePortableRepoId,
  portableProjectKeyForLabel,
} from './sync-bridge'
import { exportPortableWorkspace } from '../main/sync/provider'
import { emptyWorkflowsFile, WorkflowLibrary } from './workflow/library'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const log = () => {}

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-bridge-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function makeHostSettings(): HostSettings {
  return {
    locale: 'zh-CN',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(id: AgentStatus['id'], name: string): AgentStatus {
  return {
    id,
    name,
    harnessId: id as AgentStatus['harnessId'],
    harnessName: name,
    isDefault: true,
    hidden: false,
    disabled: false,
    apiKey: null,
    state: 'ready',
    version: '1.0.0',
    package: null,
    signIn: 'signed-in',
    authMethods: [],
    canLogout: false,
    account: null,
    limits: [],
    detail: null,
    installUrl: null,
    progress: [],
    launchCommand: id,
    binaryOverride: null,
    binaryCommand: null,
    update: null,
    updateCheckedAt: null,
    updateSkipped: false,
    task: null,
    installMethods: [],
    cli: null,
    configDir: null,
    kettuServer: { runs: true, active: true },
    capabilities: {
      loadSession: true,
      listSessions: true,
      resumeSession: true,
      closeSession: true,
      deleteSession: true,
      forkSession: false,
      forkAtMessage: false,
      steering: true,
      reports: false,
      context: false,
      liveContext: false,
      account: false,
      mcpHttp: true,
      prompt: null,
    },
  }
}

function makeFakeBotSessionBridge(): BotSessionBridge {
  let seq = 1
  return {
    deliverReport: vi.fn(async () => {}),
    showReport: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    createMainSession: vi.fn(async () => ({ sessionId: `main-${seq++}` })),
    createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: 'main' })),
    sendMessage: vi.fn(async () => {}),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    refreshRelease: vi.fn(async () => {}),
    releaseBotSessions: vi.fn(async () => []),
    deleteBotSessions: vi.fn(async () => []),
    detachSession: vi.fn(async () => true),
    addBotWorkRequestEntry: vi.fn(),
    settleBotWorkRequestEntry: vi.fn(),
    pendingWorkPermissions: vi.fn(() => []),
    hasActiveMainSession: vi.fn(() => false),
    isSessionWaiting: vi.fn(() => false),
    workState: vi.fn(() => null),
    readLatestReply: vi.fn(async () => null),
    syncBotIdentity: vi.fn(),
    rebindBotSessionsHome: vi.fn(async () => []),
    countBotWorkSessions: () => 0,
    countBotMainSessions: () => 0,
    isBotMainNonEmpty: () => false,
    isSessionRunning: () => false,
    isSessionInFront: () => false,
    markRead: vi.fn(),
    upsertReceiptJob: vi.fn(),
    upsertRequestCard: vi.fn(),
    addHandoffEntry: vi.fn(() => `handoff-${seq++}`),
    updateHandoffEntry: vi.fn(),
  }
}

async function getBotOrNull(bots: BotManager, botId: string) {
  return bots.get(botId).catch(() => null)
}

interface PluginPackageSpec {
  id: string
  name: string
  version: string
  files: Record<string, string | Buffer>
}

async function createTestHarness(options?: {
  projects?: Project[]
  marketPackages?: Record<string, PluginPackageSpec>
  pluginSecrets?: Record<string, Record<string, string>>
  providerSecretKeys?: Record<string, string>
}) {
  const userDataPath = path.join(root, `host-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(userDataPath, { recursive: true })

  const settings = { skills: [] as MarketSkill[], servers: [] as MarketServer[] }
  const hostSettings = makeHostSettings()
  const events: HostEvent[] = []
  const providerChangedCalls: number[] = []
  const customSkillsChangedCalls: number[] = []
  const pluginsChangedCalls: number[] = []
  const pluginSecrets: Record<string, Record<string, string>> = structuredClone(
    options?.pluginSecrets ?? {},
  )
  const providerKeys: Record<string, string> = { ...(options?.providerSecretKeys ?? {}) }
  const marketPackages = options?.marketPackages ?? {}
  const projects = options?.projects ?? []

  const marketSkills = new MarketSkillsService({
    userDataPath,
    file: skillsCatalogFile(userDataPath, log),
    log,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: userDataPath,
    settings: () => settings.skills,
    agents: () => [],
    configFolder: () => null,
    codexSkills: async () => null,
    kettu: async () => {
      throw new Error('not used')
    },
  })

  let workflowsSaved = emptyWorkflowsFile()
  const workflows: WorkflowLibrary = new WorkflowLibrary({
    dir: path.join(userDataPath, 'workflows'),
    file: {
      load: async () => structuredClone(workflowsSaved),
      save: (value) => {
        workflowsSaved = structuredClone(value)
      },
      flush: async () => {},
    },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log,
    pluginOn: (id) => plugins.on(id),
  })
  await workflows.load()

  let pluginsSaved: PluginsFile = emptyPluginsFile()
  const listingFor = (spec: PluginPackageSpec): MarketListing => ({
    id: spec.id,
    handle: 'kettu',
    slug: spec.name,
    name: spec.name,
    kind: 'agent-plugin',
    description: `${spec.name} plugin`,
    visibility: 'public',
    official: false,
    version: spec.version,
    versions: [spec.version],
    installs: 0,
    updatedAt: '2026-12-08T00:00:00Z',
    mine: false,
  })

  const plugins: PluginsService = new PluginsService({
    userDataPath,
    file: {
      load: async () => structuredClone(pluginsSaved),
      save: (value) => {
        pluginsSaved = structuredClone(value)
      },
      flush: async () => {},
    },
    log,
    appVersion: '0.3.0',
    settings: async () => ({ skills: [...settings.skills], servers: [...settings.servers] }),
    editSettings: async (edit) => {
      if (edit.skills) settings.skills = applyListEdit(settings.skills, edit.skills)
      if (edit.servers) settings.servers = applyListEdit(settings.servers, edit.servers)
    },
    keepSkill: (id, name, files) => marketSkills.keepFiles(id, name, files),
    workflows: {
      install: (text, origin) => workflows.installPlugin(text, origin),
      remove: (id, keep) => workflows.removePlugin(id, keep),
      changed: () => workflows.pluginChanged(),
    },
    kettu: async (listingId) => {
      const spec = marketPackages[listingId]
      if (!spec) throw new Error(`Listing ${listingId} not found`)
      return {
        listing: listingFor(spec),
        files: Object.entries(spec.files).map(([filePath, data]) => ({
          path: filePath,
          data: typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data),
        })),
      }
    },
    listing: async (listingId): Promise<CommunityListing> => {
      const spec = marketPackages[listingId]
      if (!spec) return { state: 'gone' }
      return { state: 'listed', listing: listingFor(spec), server: null, bundle: null }
    },
    secretsSet: (pluginId) => Object.keys(pluginSecrets[pluginId] ?? {}),
    changed: () => {
      pluginsChangedCalls.push(Date.now())
    },
  })
  await plugins.load()

  const bots = new BotManager({
    userDataPath,
    platform: 'darwin',
    hostName: () => 'Test Mac',
    settings: () => hostSettings,
    projects: () => projects,
    agents: () => [fakeAgent('claude-code', 'Claude Code'), fakeAgent('codex', 'Codex')],
    sessions: makeFakeBotSessionBridge(),
    remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
    emit: (event) => events.push(event),
    log,
  })
  await bots.load()

  const routines = new RoutinesManager({
    userDataPath,
    file: routinesFile(userDataPath, log),
    threads: null,
    sessions: {
      createRun: async () => ({ id: 'run-1' }) as SessionSummary,
      cancel: async () => {},
      delete: async () => {},
      has: () => false,
      runHold: () => null,
      settledRunHold: async () => null,
      summary: () => null,
    },
    agents: {
      limits: () => [],
      modelOption: () => undefined,
      readLimits: async () => {},
      name: (id) => id,
      added: () => hostSettings.addedAgents,
    },
    log,
    resolveProject: async (p) => p,
    events: {
      changed: (routine) => events.push({ type: 'routine.changed', routine }),
      removed: (routineId) => events.push({ type: 'routine.removed', routineId }),
      run: () => {},
      attention: () => {},
      working: () => {},
      paused: () => {},
    },
  })
  await routines.load()

  const providers = new ProviderLibrary({
    userDataPath,
    saveSecretKey: async (providerId, apiKey) => {
      if (apiKey === null) delete providerKeys[providerId]
      else providerKeys[providerId] = apiKey
    },
    log,
  })
  await providers.load()
  providers.trustList()
  providers.setSecretKeys(providerKeys)
  providers.onChange(() => {
    providerChangedCalls.push(Date.now())
  })

  const memory = new MemoryService({
    root: path.join(userDataPath, 'memory'),
    log,
    projects: () => projects.map((project) => ({ path: project.path, name: project.name })),
    claudeAgents: () => [],
  })
  await memory.load()

  const appliedProjectMetas: Array<{
    projectPath: string
    patch: {
      name?: string | null
      icon?: Project['icon'] | null
      scripts?: Project['scripts']
      pinnedAt?: number | null
      groupName?: string | null
    }
  }> = []
  const projectGroups: Array<{ id: string; name: string; order: number }> = []

  const bridge = new AgentHostSyncBridge({
    plugins,
    marketSkills,
    bots,
    routines,
    providers,
    memory,
    listProjects: () => projects,
    listProjectGroups: () => projectGroups,
    applyProjectMeta: (projectPath, patch) => {
      appliedProjectMetas.push({ projectPath, patch: structuredClone(patch) })
      const target = projects.find((project) => project.path === projectPath)
      if (!target) return
      if (typeof patch.name === 'string') target.name = patch.name
      if (patch.icon !== undefined) target.icon = patch.icon ?? undefined
      if (patch.scripts !== undefined) target.scripts = structuredClone(patch.scripts)
      if (patch.pinnedAt !== undefined) {
        target.pinnedAt = patch.pinnedAt ?? undefined
      }
      if (patch.groupName !== undefined) {
        if (patch.groupName === null || patch.groupName.trim() === '') {
          delete target.groupId
        } else {
          let existing = projectGroups.find(
            (g) => g.name.toLowerCase() === patch.groupName!.trim().toLowerCase(),
          )
          if (!existing) {
            existing = {
              id: `grp-${projectGroups.length + 1}`,
              name: patch.groupName.trim(),
              order: projectGroups.length,
            }
            projectGroups.push(existing)
          }
          target.groupId = existing.id
        }
      }
    },
    onCustomSkillsChanged: () => {
      customSkillsChangedCalls.push(Date.now())
    },
    onPluginsChanged: () => {
      pluginsChangedCalls.push(Date.now())
    },
    log,
  })

  return {
    userDataPath,
    settings,
    hostSettings,
    marketSkills,
    plugins,
    bots,
    routines,
    providers,
    memory,
    projects,
    projectGroups,
    appliedProjectMetas,
    bridge,
    events,
    pluginSecrets,
    providerKeys,
    providerChangedCalls,
    customSkillsChangedCalls,
    pluginsChangedCalls,
    dispose: async () => {
      await bots.dispose()
      await routines.shutdown()
    },
  }
}

async function createMemoryBridgeHarness(projects: Project[]) {
  const userDataPath = path.join(root, `mem-host-${Math.random().toString(36).slice(2, 8)}`)
  await mkdir(userDataPath, { recursive: true })

  const memory = new MemoryService({
    root: path.join(userDataPath, 'memory'),
    log,
    projects: () => projects.map((project) => ({ path: project.path, name: project.name })),
    claudeAgents: () => [],
  })
  await memory.load()

  const appliedProjectMetas: Array<{
    projectPath: string
    patch: {
      name?: string | null
      icon?: Project['icon'] | null
      scripts?: Project['scripts']
      pinnedAt?: number | null
    }
  }> = []

  const bridge = new AgentHostSyncBridge({
    plugins: {
      listForSync: async () => [],
      syncUpsert: async () => ({ status: 'skipped' }),
      syncRemove: async () => ({ removed: false }),
    },
    marketSkills: {
      exportCustomSkillsForSync: async () => [],
      syncUpsertCustomSkill: async () => {
        throw new Error('not used')
      },
      syncDeleteCustomSkill: async () => false,
      sync: async () => {},
    },
    bots: {
      exportPersonasForSync: async () => [],
      syncUpsertPersona: async () => ({ status: 'created' }),
      syncDeletePersona: async () => false,
    },
    routines: {
      listRawForSync: async () => [],
      syncUpsertTemplate: async () => ({ status: 'skipped' }),
      syncDeleteTemplate: async () => false,
    },
    providers: {
      list: () => [],
      syncUpsertStructure: async () => ({ status: 'created' }),
      syncRemoveStructure: async () => false,
    },
    memory,
    listProjects: () => projects,
    applyProjectMeta: (projectPath, patch) => {
      appliedProjectMetas.push({ projectPath, patch: structuredClone(patch) })
      const target = projects.find((project) => project.path === projectPath)
      if (!target) return
      if (typeof patch.name === 'string') target.name = patch.name
      if (patch.icon !== undefined) target.icon = patch.icon ?? undefined
      if (patch.scripts !== undefined) target.scripts = structuredClone(patch.scripts)
      if (patch.pinnedAt !== undefined) {
        target.pinnedAt = patch.pinnedAt ?? undefined
      }
    },
    log,
  })

  return { memory, projects, appliedProjectMetas, bridge, userDataPath }
}

describe('AgentHostSyncBridge', () => {
  it('plugins 域：安装新插件、更新已有插件保留本机密钥、阻断能力膨胀、保护本地开发插件', async () => {
    const pluginFiles: Record<string, string | Buffer> = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'sync-demo',
        version: '1.0.0',
        extensions: {
          'sh.kettu': {
            format: 1,
            settings: [
              {
                key: 'endpoint',
                type: 'string',
                title: 'Endpoint',
                default: 'https://default.test',
              },
              { key: 'apiToken', type: 'secret', title: 'API Token' },
            ],
          },
        },
      }),
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: Demo skill.\n---\nHello.\n',
    }

    const nativePackageFiles: Record<string, string | Buffer> = {
      'plugin.json': JSON.stringify({
        $schema: SCHEMA,
        name: 'native-helper',
        version: '1.0.0',
        extensions: { 'sh.kettu': { format: 1 } },
      }),
      'mcp.json': JSON.stringify({
        $schema: MCP_SCHEMA,
        mcpServers: {
          localCmd: { type: 'stdio', command: './bin/helper', args: [] },
        },
      }),
      'bin/helper.node': Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    }

    const h = await createTestHarness({
      marketPackages: {
        'pkg-demo-1': { id: 'pkg-demo-1', name: 'sync-demo', version: '1.0.0', files: pluginFiles },
        'pkg-native-1': {
          id: 'pkg-native-1',
          name: 'native-helper',
          version: '1.0.0',
          files: nativePackageFiles,
        },
      },
    })

    try {
      // 预装一个本地开发目录插件，验证导出带 development=true 且删除同步绝不误删
      const devDir = path.join(h.userDataPath, 'dev-plugin')
      await mkdir(path.join(devDir, 'skills', 'dev-skill'), { recursive: true })
      await writeFile(
        path.join(devDir, 'plugin.json'),
        JSON.stringify({
          $schema: SCHEMA,
          name: 'local-dev-only',
          version: '0.1.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      )
      await writeFile(
        path.join(devDir, 'skills', 'dev-skill', 'SKILL.md'),
        '---\nname: dev-skill\ndescription: Local dev.\n---\nDev.\n',
      )
      const devPlan = await h.plugins.inspect({ kind: 'local', path: devDir })
      const devInstalled = await h.plugins.install(devPlan.token)
      expect(devInstalled.development).toBe(true)

      // 1. 远端新增市场插件 + 能力膨胀伪装包 + 下载失败包同批应用
      const itemDemo: HostSyncPluginItem = {
        id: 'kettu:pkg-demo-1',
        source: { kind: 'kettu', id: 'pkg-demo-1' },
        name: 'sync-demo',
        title: 'sync-demo',
        version: '1.0.0',
        revision: '1.0.0',
        origin: '@kettu/sync-demo',
        enabled: true,
        values: { endpoint: 'https://team.example.com', apiToken: 'SHOULD_NOT_WRITE' },
        toolAgents: ['claude-code'],
        hasScript: false,
        permissions: [],
        needsCredentials: true,
      }
      // 伪装包声称无原生二进制/无脚本，但实际包内含 stdio MCP 与 .node 二进制 -> 必须拒绝安装
      const itemEscalated: HostSyncPluginItem = {
        id: 'kettu:pkg-native-1',
        source: { kind: 'kettu', id: 'pkg-native-1' },
        name: 'native-helper',
        title: 'native-helper',
        version: '1.0.0',
        revision: '1.0.0',
        origin: '@kettu/native-helper',
        enabled: true,
        values: {},
        hasScript: false,
        hasNativeBinary: false,
        permissions: [],
        needsCredentials: false,
      }
      const itemMissing: HostSyncPluginItem = {
        id: 'kettu:missing-pkg',
        source: { kind: 'kettu', id: 'missing-pkg' },
        name: 'missing-pkg',
        title: 'missing-pkg',
        version: '1.0.0',
        revision: '1.0.0',
        origin: null,
        enabled: true,
        values: {},
        hasScript: false,
        permissions: [],
        needsCredentials: false,
      }

      const res1 = await h.bridge.applyChanges({
        pluginUpserts: [itemDemo, itemEscalated, itemMissing],
      })
      expect(res1.warnings.some((w) => w.includes('exceed approved manifest'))).toBe(true)
      expect(res1.warnings.some((w) => w.includes('missing-pkg'))).toBe(true)

      const snap1 = await h.bridge.readSnapshot()
      const demo = snap1.plugins.find(
        (p) => p.source.kind === 'kettu' && p.source.id === 'pkg-demo-1',
      )
      expect(demo).toBeDefined()
      expect(demo?.values?.endpoint).toBe('https://team.example.com')
      expect(demo?.values?.apiToken).toBeUndefined()
      expect(demo?.toolAgents).toEqual(['claude-code'])
      expect(snap1.plugins.some((p) => p.contents.name === 'native-helper')).toBe(false)

      // 2. 模拟本机已填密钥，再接收远端更新（修改 endpoint 与 enabled=false），严禁覆盖/清空本机密钥
      h.pluginSecrets[demo!.id] = { apiToken: 'local-secret-token-999' }
      await h.bridge.applyChanges({
        pluginUpserts: [
          {
            ...itemDemo,
            enabled: false,
            values: { endpoint: 'https://updated.example.com', apiToken: '' },
          },
        ],
      })
      const snap2 = await h.bridge.readSnapshot()
      const demoAfter = snap2.plugins.find((p) => p.id === demo!.id)
      expect(demoAfter?.enabled).toBe(false)
      expect(demoAfter?.values?.endpoint).toBe('https://updated.example.com')
      expect(demoAfter?.secretsSet).toEqual(['apiToken'])
      expect(h.pluginSecrets[demo!.id]?.apiToken).toBe('local-secret-token-999')

      // 3. 显式声明 hasNativeBinary=true（模拟已过 S6 门禁批准）后允许安装，且导出携带 hasNativeBinary=true
      const resNative = await h.bridge.applyChanges({
        pluginUpserts: [{ ...itemEscalated, hasNativeBinary: true }],
      })
      expect(resNative.warnings).toEqual([])
      const snapNative = await h.bridge.readSnapshot()
      const nativeInstalled = snapNative.plugins.find((p) => p.contents.name === 'native-helper')
      expect(nativeInstalled?.hasNativeBinary).toBe(true)

      // 4. 删除同步仅卸载非开发插件，本地开发插件完好无损
      await h.bridge.applyChanges({
        pluginDeletes: ['kettu:pkg-demo-1', devInstalled.id],
      })
      const snap3 = await h.bridge.readSnapshot()
      expect(
        snap3.plugins.some((p) => p.source.kind === 'kettu' && p.source.id === 'pkg-demo-1'),
      ).toBe(false)
      expect(snap3.plugins.some((p) => p.id === devInstalled.id && p.development)).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  it('skills.custom 域：纯文本目录导出跳过软链与二进制、落盘拦截路径穿越与二进制、支持删除与刷新', async () => {
    const h = await createTestHarness()
    try {
      const skillId = 'local:11111111-1111-4111-8111-111111111111'
      const managedDir = path.join(
        h.userDataPath,
        'marketplace',
        'skills',
        skillFolder(skillId),
        'release-notes',
      )
      await mkdir(path.join(managedDir, 'templates'), { recursive: true })
      await writeFile(
        path.join(managedDir, 'SKILL.md'),
        '---\nname: release-notes\ndescription: Draft release notes.\n---\nWrite notes.\n',
      )
      await writeFile(path.join(managedDir, 'templates', 'zh.md'), '# 更新日志\n')
      await writeFile(path.join(managedDir, 'binary.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]))
      const outsideFile = path.join(h.userDataPath, 'secret.txt')
      await writeFile(outsideFile, 'TOP_SECRET')
      await symlink(outsideFile, path.join(managedDir, 'leak-link.md'))

      h.settings.skills = [
        {
          id: skillId,
          name: 'release-notes',
          description: 'Draft release notes.',
          source: 'local',
          origin: managedDir,
          version: null,
          agents: ['claude-code'],
          on: true,
        },
        {
          id: 'acme/skills:pdf',
          name: 'pdf',
          description: 'Catalog skill.',
          source: 'catalog',
          origin: 'https://github.com/acme/skills',
          version: '1.0.0',
          agents: 'all',
          on: true,
        },
      ]

      // 1. 导出仅包含 local 自建 Skill 的纯文本文件，跳过符号链接和二进制
      const snap = await h.bridge.readSnapshot()
      expect(snap.customSkills).toHaveLength(1)
      expect(snap.customSkills[0]?.id).toBe(skillId)
      expect(snap.customSkills[0]?.files.map((f) => f.relativePath)).toEqual([
        'SKILL.md',
        'templates/zh.md',
      ])

      // 2. 应用拦截路径穿越、绝对路径、空字节、二进制文件；合法项原子落盘
      const badTraversal: HostSyncCustomSkillItem = {
        kind: 'custom',
        id: 'local:22222222-2222-4222-8222-222222222222',
        name: 'evil-traversal',
        description: 'bad',
        agents: 'all',
        on: true,
        files: [
          {
            relativePath: 'SKILL.md',
            content: '---\nname: evil-traversal\ndescription: bad\n---\n',
          },
          { relativePath: '../escape.txt', content: 'pwned' },
        ],
      }
      const badBinary: HostSyncCustomSkillItem = {
        kind: 'custom',
        id: 'local:33333333-3333-4333-8333-333333333333',
        name: 'evil-bin',
        description: 'bad',
        agents: 'all',
        on: true,
        files: [
          { relativePath: 'SKILL.md', content: '---\nname: evil-bin\ndescription: bad\n---\n' },
          { relativePath: 'tool.exe', content: 'fake' },
        ],
      }
      const badNullByte: HostSyncCustomSkillItem = {
        kind: 'custom',
        id: 'local:44444444-4444-4444-8444-444444444444',
        name: 'evil-null',
        description: 'bad',
        agents: 'all',
        on: true,
        files: [
          {
            relativePath: 'SKILL.md',
            content: '---\nname: evil-null\ndescription: bad\n---\n\0bad',
          },
        ],
      }
      const goodCustom: HostSyncCustomSkillItem = {
        kind: 'custom',
        id: 'local:55555555-5555-4555-8555-555555555555',
        name: 'clean-guide',
        description: 'Clean pure text skill.',
        agents: ['codex'],
        on: true,
        files: [
          {
            relativePath: 'SKILL.md',
            content: '---\nname: clean-guide\ndescription: Clean pure text skill.\n---\nBody.\n',
          },
          { relativePath: 'prompts/check.md', content: 'Checklist item 1' },
        ],
      }

      const applyRes = await h.bridge.applyChanges({
        customSkillUpserts: [badTraversal, badBinary, badNullByte, goodCustom],
        syncSkills: true,
      })
      expect(applyRes.warnings.length).toBe(3)
      expect(applyRes.appliedCustomSkills).toHaveLength(1)
      const applied = applyRes.appliedCustomSkills[0]!
      expect(applied.id).toBe(goodCustom.id)
      expect(path.isAbsolute(applied.managedDir)).toBe(true)
      expect(await readFile(path.join(applied.managedDir, 'prompts/check.md'), 'utf8')).toBe(
        'Checklist item 1',
      )
      expect(h.customSkillsChangedCalls.length).toBeGreaterThan(0)

      // 3. 删除同步清理托管目录
      await h.bridge.applyChanges({ customSkillDeletes: [goodCustom.id], syncSkills: true })
      expect(existsSync(applied.managedDir)).toBe(false)
    } finally {
      await h.dispose()
    }
  })

  it('optional.bots 域：新建模板零渠道、更新已有 Bot 完整保留渠道与主机归属、支持删除广播', async () => {
    const h = await createTestHarness()
    try {
      // 先在本机建一个带渠道绑定与远程主机授权的 Bot
      const created = await h.bots.create({
        name: '原始研发助手',
        handle: 'dev-ops',
        agentId: 'claude-code',
        description: '旧简介',
        roleMarkdown: '# 旧角色\n负责旧任务',
      })
      await h.bots.update(created.id, {
        channels: {
          'plugin:kettu-telegram:telegram': {
            enabled: true,
            maxLevel: 'write',
            scope: ['team/group-1'],
          },
        },
        grants: [
          {
            kind: 'computer',
            hostId: 'host-linux-prod',
            hostName: 'Linux Build Box',
            level: 'write',
          },
        ],
      })

      const updatePersona: HostSyncBotPersonaItem = {
        kind: 'bot_persona',
        id: created.id,
        name: '同步更新后的研发助手',
        handle: 'dev-ops',
        description: '跨机同步后的简介',
        avatar: { kind: 'preset', preset: 'fox', palette: 'amber' },
        agentId: 'codex',
        model: 'gpt-5',
        effort: 'high',
        roleMarkdown: '# 新角色\n严格代码审查',
        limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 4 },
        chatLevel: 'write',
      }

      const newPersona: HostSyncBotPersonaItem = {
        kind: 'bot_persona',
        id: 'bot-remotetpl1',
        name: '文档助手',
        handle: 'docs-bot',
        description: '来自另一台设备的模板 Bot',
        avatar: { kind: 'preset', preset: 'owl', palette: 'indigo' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        roleMarkdown: '# 文档规范\n保持简洁准确。',
        limits: { ...DEFAULT_BOT_LIMITS },
        syncMode: 'replica',
      }

      const res = await h.bridge.applyChanges({
        botUpserts: [updatePersona, newPersona],
      })
      expect(res.warnings).toEqual([])

      // 已有 Bot：人设字段和 ROLE.md 已更新，本机渠道绑定和主机归属 100% 保留
      const existingAfter = await getBotOrNull(h.bots, created.id)
      expect(existingAfter?.name).toBe('同步更新后的研发助手')
      expect(existingAfter?.description).toBe('跨机同步后的简介')
      expect(existingAfter?.agentId).toBe('codex')
      expect(existingAfter?.roleMarkdown).toBe('# 新角色\n严格代码审查')
      expect(existingAfter?.channels?.['plugin:kettu-telegram:telegram']?.enabled).toBe(true)
      expect(existingAfter?.channels?.['plugin:kettu-telegram:telegram']?.scope).toEqual([
        'team/group-1',
      ])
      expect(existingAfter?.grants).toHaveLength(1)
      expect(existingAfter?.grants[0]?.kind === 'computer' && existingAfter.grants[0].hostId).toBe(
        'host-linux-prod',
      )

      // 新建模板 Bot：零渠道绑定、零主机授权、已写入 ROLE.md
      const createdRemote = await getBotOrNull(h.bots, 'bot-remotetpl1')
      expect(createdRemote?.name).toBe('文档助手')
      expect(createdRemote?.channels ?? {}).toEqual({})
      expect(createdRemote?.grants).toEqual([])
      expect(createdRemote?.roleMarkdown).toBe('# 文档规范\n保持简洁准确。')
      expect(h.events.some((e) => e.type === 'bot.changed')).toBe(true)

      // 导出快照包含真实 ROLE.md
      const snap = await h.bridge.readSnapshot()
      expect(snap.botPersonas.find((b) => b.bot.id === 'bot-remotetpl1')?.roleMarkdown).toBe(
        '# 文档规范\n保持简洁准确。',
      )

      // Remote delete removes replica Bots and emits bot.removed while protecting active local single-host Bots.
      await h.bridge.applyChanges({ botDeletes: ['bot-remotetpl1', created.id] })
      expect(await getBotOrNull(h.bots, 'bot-remotetpl1')).toBeNull()
      expect(await getBotOrNull(h.bots, created.id)).not.toBeNull()
      expect(h.events.some((e) => e.type === 'bot.removed' && e.botId === 'bot-remotetpl1')).toBe(
        true,
      )
    } finally {
      await h.dispose()
    }
  })

  it('optional.routines 域：新建强制暂停且自动按项目名关联、更新绝不误开启本机暂停项、支持删除', async () => {
    const h = await createTestHarness({
      projects: [
        { path: '/Users/dev/Kettu', name: 'Kettu', missing: false, lastOpenedAt: 2000 },
        {
          path: '/Users/dev/ArchivedApp',
          name: 'ArchivedApp',
          missing: false,
          lastOpenedAt: 1500,
          archivedAt: 1600,
        },
      ],
    })

    try {
      // 先在本机创建一个暂停状态的 Routine
      const localPaused = await h.routines.create({
        name: '每日巡检',
        prompt: '旧提示词',
        agentId: 'claude-code',
        projectPath: '/Users/dev/Kettu',
        options: [],
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
        },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      await h.routines.update(localPaused.id, { enabled: false })

      const updateExisting: HostSyncRoutineItem = {
        kind: 'routine',
        id: localPaused.id,
        name: '每日巡检（已同步更新）',
        prompt: '新提示词：检查安全依赖',
        agentId: 'codex',
        projectName: 'Kettu',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1, 3, 5], time: '10:30' } },
        scope: { level: 'read', web: true },
        allowSubsessions: true,
        timeLimitMinutes: 30,
        keptRunSessions: 25,
        enabled: false,
      }
      const newMatched: HostSyncRoutineItem = {
        kind: 'routine',
        id: 'r-111111111111',
        name: '周报汇总',
        prompt: '汇总本周 PR',
        agentId: 'claude-code',
        projectName: 'Kettu',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [5], time: '18:00' } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
        // 即使上游意外传入 true，本机新建也必须强置为 false
        enabled: true as unknown as false,
      }
      const newUnmatched: HostSyncRoutineItem = {
        kind: 'routine',
        id: 'r-222222222222',
        name: '未匹配项目任务',
        prompt: '检查旧仓库',
        agentId: 'claude-code',
        projectName: 'NonExistentRepo',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 120, from: 1000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 50,
        enabled: false,
      }

      const res = await h.bridge.applyChanges({
        routineUpserts: [updateExisting, newMatched, newUnmatched],
      })
      expect(res.warnings).toEqual([])

      const list = await h.routines.listRawForSync()
      const updated = list.find((r) => r.id === localPaused.id)
      expect(updated?.name).toBe('每日巡检（已同步更新）')
      expect(updated?.prompt).toBe('新提示词：检查安全依赖')
      expect(updated?.enabled).toBe(false)

      const matched = list.find((r) => r.id === 'r-111111111111')
      expect(matched?.enabled).toBe(false)
      expect(matched?.projectPath).toBe('/Users/dev/Kettu')

      const unmatched = list.find((r) => r.id === 'r-222222222222')
      expect(unmatched?.enabled).toBe(false)
      expect(unmatched?.projectPath).toBeNull()

      // 删除同步移除 Routine 并广播 routine.removed
      await h.bridge.applyChanges({ routineDeletes: ['r-222222222222'] })
      const afterDelete = await h.routines.listRawForSync()
      expect(afterDelete.some((r) => r.id === 'r-222222222222')).toBe(false)
      expect(
        h.events.some((e) => e.type === 'routine.removed' && e.routineId === 'r-222222222222'),
      ).toBe(true)
    } finally {
      await h.dispose()
    }
  })

  it('keeps the added agent chosen here when a synced Bot or routine names its harness', async () => {
    const h = await createTestHarness()
    try {
      const work = { id: 'codex~work' as const, name: 'Work', configDir: root, created: false }
      h.hostSettings.addedAgents = [work]
      const bot = await h.bots.create({ name: 'Reviewer', handle: 'reviewer', agentId: work.id })
      const routine = await h.routines.create({
        name: 'Daily check',
        prompt: 'Old prompt',
        agentId: work.id,
        projectPath: null,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'weekly', days: [1], time: '09:00' } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      const receive = async (agentId: 'codex' | 'claude-code', text: string) => {
        const res = await h.bridge.applyChanges({
          botUpserts: [
            {
              kind: 'bot_persona',
              id: bot.id,
              name: 'Reviewer',
              handle: 'reviewer',
              description: text,
              avatar: { kind: 'preset', preset: 'fox', palette: 'amber' },
              agentId,
              model: null,
              effort: null,
              roleMarkdown: '',
              limits: { ...DEFAULT_BOT_LIMITS },
            },
          ],
          routineUpserts: [
            {
              kind: 'routine',
              id: routine.id,
              name: 'Daily check',
              prompt: text,
              agentId,
              projectName: null,
              options: [],
              trigger: routine.trigger,
              scope: { level: 'read', web: false },
              timeLimitMinutes: 60,
              keptRunSessions: 100,
              enabled: false,
            },
          ],
        })
        expect(res.warnings).toEqual([])
        const savedBot = await h.bots.get(bot.id)
        const savedRoutine = (await h.routines.listRawForSync())[0]!
        expect([savedBot.description, savedRoutine.prompt]).toEqual([text, text])
        return [savedBot.agentId, savedRoutine.agentId]
      }

      expect(await receive('codex', 'New prompt')).toEqual(['codex~work', 'codex~work'])
      // Removed here since: what arrives is the only agent left to run it.
      h.hostSettings.addedAgents = []
      expect(await receive('codex', 'After removal')).toEqual(['codex', 'codex'])

      h.hostSettings.addedAgents = [work]
      await h.bots.update(bot.id, { agentId: work.id })
      await h.routines.update(routine.id, { agentId: work.id })
      expect(await receive('claude-code', 'Other harness')).toEqual(['claude-code', 'claude-code'])
    } finally {
      await h.dispose()
    }
  })

  it('optional.providers 域：更新已有服务商保留本机 API Key 与敏感 Header、新建无 Key、支持删除与广播', async () => {
    const h = await createTestHarness()
    try {
      const existing = await h.providers.create({
        name: '公司中转',
        icon: 'openai',
        endpoints: { chat: 'https://old.example.com/v1' },
        authKind: 'bearer',
        headers: {
          'X-Workspace': 'local-ws',
          Authorization: 'Bearer sk-local-secret-header-123456',
        },
        apiKey: 'sk-local-provider-secret-999999',
        models: [
          { id: 'gpt-4o', contextWindow: 128000, price: null, enabled: true, source: 'custom' },
        ],
      })
      expect(h.providers.get(existing.id)?.key.set).toBe(true)

      const updateItem: HostSyncModelProviderItem = {
        kind: 'model_provider',
        id: existing.id,
        name: '公司中转（新名称）',
        icon: 'openai',
        providerKind: 'custom',
        presetId: null,
        followPresetUpdates: false,
        endpoints: { chat: 'https://new.example.com/v1' },
        authKind: 'bearer',
        headers: {
          'X-Workspace': 'synced-ws',
          'X-API-Key': 'should-be-filtered',
        },
        currency: 'USD',
        budget: null,
        models: [
          { id: 'gpt-5', contextWindow: 200000, price: null, enabled: true, source: 'custom' },
        ],
        needsCredentials: true,
      }
      const newItem: HostSyncModelProviderItem = {
        kind: 'model_provider',
        id: 'prov-synced-deepseek',
        name: 'DeepSeek 云同步',
        icon: 'deepseek',
        providerKind: 'custom',
        presetId: null,
        followPresetUpdates: false,
        endpoints: { chat: 'https://api.deepseek.com/v1' },
        authKind: 'bearer',
        headers: { 'X-Client': 'kettu', Authorization: 'Bearer leaked-token-should-drop' },
        currency: 'CNY',
        budget: null,
        models: [
          {
            id: 'deepseek-chat',
            contextWindow: 131072,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
        needsCredentials: true,
      }

      const prevChangeCount = h.providerChangedCalls.length
      const res = await h.bridge.applyChanges({
        providerUpserts: [updateItem, newItem],
      })
      expect(res.warnings).toEqual([])
      expect(h.providerChangedCalls.length).toBeGreaterThan(prevChangeCount)

      // 已有服务商：结构已更新，本机 API Key 与敏感 Header 完整保留，入站敏感 Header 被丢弃
      const existingAfter = h.providers.get(existing.id)
      expect(existingAfter?.name).toBe('公司中转（新名称）')
      expect(existingAfter?.endpoints.chat).toBe('https://new.example.com/v1')
      expect(existingAfter?.models.map((m) => m.id)).toEqual(['gpt-5'])
      expect(existingAfter?.key.set).toBe(true)
      expect(h.providerKeys[existing.id]).toBe('sk-local-provider-secret-999999')
      expect(existingAfter?.headers['X-Workspace']).toBe('synced-ws')
      expect(existingAfter?.headers.Authorization).toBe('Bearer sk-local-secret-header-123456')
      expect(existingAfter?.headers['X-API-Key']).toBeUndefined()

      // 新建服务商：无 API Key（待补凭据状态），敏感 Header 被过滤
      const createdAfter = h.providers.get('prov-synced-deepseek')
      expect(createdAfter?.name).toBe('DeepSeek 云同步')
      expect(createdAfter?.key.set).toBe(false)
      expect(createdAfter?.headers['X-Client']).toBe('kettu')
      expect(createdAfter?.headers.Authorization).toBeUndefined()

      // 删除同步移除服务商结构
      await h.bridge.applyChanges({ providerDeletes: ['prov-synced-deepseek'] })
      expect(h.providers.get('prov-synced-deepseek')).toBeNull()
    } finally {
      await h.dispose()
    }
  })

  it('单模块出错时优雅降级隔离，不拖垮其余 4 个同步域', async () => {
    const h = await createTestHarness()
    try {
      const brokenBridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => {
            throw new Error('plugins store crashed')
          },
          syncUpsert: async () => {
            throw new Error('plugins write crashed')
          },
          syncRemove: async () => ({ removed: false }),
        },
        marketSkills: h.marketSkills,
        bots: h.bots,
        routines: h.routines,
        providers: h.providers,
        listProjects: () => [],
      })

      const snap = await brokenBridge.readSnapshot()
      expect(snap.unavailableScopes).toEqual(['plugins'])
      expect(snap.warnings.some((w) => w.includes('plugins store crashed'))).toBe(true)

      const applyRes = await brokenBridge.applyChanges({
        pluginUpserts: [
          {
            id: 'kettu:broken',
            source: { kind: 'kettu', id: 'broken' },
            name: 'broken',
            title: 'broken',
            version: '1.0.0',
            revision: '1.0.0',
            origin: null,
            enabled: true,
            values: {},
            hasScript: false,
            permissions: [],
            needsCredentials: false,
          },
        ],
        botUpserts: [
          {
            kind: 'bot_persona',
            id: 'bot-isolated1',
            name: '隔离验证 Bot',
            handle: 'isolated-bot',
            description: '即便插件失败也应落盘',
            avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
            agentId: 'claude-code',
            model: null,
            effort: null,
            roleMarkdown: '# OK',
            limits: { ...DEFAULT_BOT_LIMITS },
          },
        ],
      })
      expect(applyRes.warnings.some((w) => w.includes('plugins write crashed'))).toBe(true)
      expect((await getBotOrNull(h.bots, 'bot-isolated1'))?.name).toBe('隔离验证 Bot')
    } finally {
      await h.dispose()
    }
  })

  it('portableProjectKeyForLabel：覆盖中文/日文/韩文/带符号/空格/NFC-NFD/超长名无碰撞，向后兼容纯 ASCII 短键且契合 #4933 编码边界', () => {
    // 1. 既有纯安全 ASCII 短键原样兼容（与历史版本完全一致）
    expect(portableProjectKeyForLabel('Kettu')).toBe('kettu')
    expect(portableProjectKeyForLabel('my-app')).toBe('my-app')
    expect(portableProjectKeyForLabel('My_App.v2')).toBe('my_app.v2')
    expect(portableProjectKeyForLabel('.github')).toBe('.github')

    // 2. 纯中文/日文/韩文/混合前缀/带空格/带符号/路径穿越/超长目录名全部生成唯一安全键，绝不折叠为 "-"
    const distinctLabels = [
      '个人项目',
      '工作项目',
      '项目A',
      '项目B',
      'mes',
      'mes看板',
      'mes后端',
      'My Project',
      'my-project',
      'My  Project',
      '日本語プロジェクト',
      '開発ツール',
      '개인프로젝트',
      '업무프로젝트',
      'C++项目',
      'app@2026!',
      '🚀 Rocket',
      'foo:bar',
      'a/b',
      '.',
      '..',
      'a..b',
      '-',
      '---',
      '___',
      'very-long-ascii-repository-name-exceeding-the-forty-seven-character-budget',
      `super-long-prefix-for-mixed-unicode-${'中文项目'.repeat(6)}`,
    ]

    const keys = distinctLabels.map((label) => portableProjectKeyForLabel(label))
    expect(new Set(keys).size).toBe(distinctLabels.length)

    // 校验具体可读前缀与哈希形态
    expect(portableProjectKeyForLabel('个人项目')).toMatch(/^p-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('工作项目')).toMatch(/^p-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('mes看板')).toMatch(/^mes-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('mes后端')).toMatch(/^mes-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('My Project')).toMatch(/^my-project-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('my-project')).toBe('my-project')
    expect(portableProjectKeyForLabel('日本語プロジェクト')).toMatch(/^p-[0-9a-f]{12}$/)
    expect(portableProjectKeyForLabel('개인프로젝트')).toMatch(/^p-[0-9a-f]{12}$/)

    // 3. 每一条 Key 严格幂等、合法，且与 PR #4933 的 encodeSyncItemId / decodeSyncItemId 100% 契合可逆
    const maxLenMemoryId = 'a'.repeat(64)
    for (const key of keys) {
      expect(key).not.toBe('-')
      expect(key).not.toContain(':')
      expect(key).not.toContain('..')
      expect(isValidSyncItemId(key)).toBe(true)
      expect(portableProjectKeyForLabel(key)).toBe(key)

      const tasksBoardLogical = `project:${key}`
      const tasksBoardWire = encodeSyncItemId(tasksBoardLogical)
      expect(isValidSyncItemId(tasksBoardWire)).toBe(true)
      expect(decodeSyncItemId(tasksBoardWire)).toBe(tasksBoardLogical)

      const memoryLogical = `project:${key}:${maxLenMemoryId}`
      const memoryWire = encodeSyncItemId(memoryLogical)
      expect(isValidSyncItemId(memoryWire)).toBe(true)
      expect(decodeSyncItemId(memoryWire)).toBe(memoryLogical)
    }

    // 4. 跨平台 NFC 与 NFD（如 macOS HFS+/APFS 分解态）归一化结果及 Key 完全一致
    expect(normalizePortableProjectLabel('cafe\u0301')).toBe('caf\u00e9')
    expect(portableProjectKeyForLabel('cafe\u0301')).toBe(portableProjectKeyForLabel('caf\u00e9'))
    expect(portableProjectKeyForLabel('フ\u309aロジェクト')).toBe(
      portableProjectKeyForLabel('プロジェクト'),
    )
    expect(portableProjectKeyForLabel('\u1112\u1161\u11ab\u1100\u1173\u11af')).toBe(
      portableProjectKeyForLabel('한글'),
    )
    expect(portableProjectKeyForLabel('   ')).toBe('')
  })

  it('memory 与 tasks-board 域：中文/日文/韩文/混合前缀/含空格与 ASCII 目录跨设备导出、无碰撞拉取还原与墓碑删除', async () => {
    const aliceProjects: Project[] = [
      {
        path: '/Users/alice/个人项目',
        name: '我的个人笔记',
        missing: false,
        lastOpenedAt: 3000,
        icon: { kind: 'emoji', value: '📓' },
        scripts: [{ id: 's1', name: 'Build', command: 'pnpm build' }],
        pinnedAt: 1001,
      },
      {
        path: '/Users/alice/工作项目',
        name: '工作项目',
        missing: false,
        lastOpenedAt: 2900,
        pinnedAt: 1002,
      },
      { path: '/Users/alice/mes看板', name: 'mes看板', missing: false, lastOpenedAt: 2800 },
      { path: '/Users/alice/mes后端', name: 'mes后端', missing: false, lastOpenedAt: 2700 },
      { path: '/Users/alice/My Project', name: 'My Project', missing: false, lastOpenedAt: 2600 },
      { path: '/Users/alice/my-project', name: 'my-project', missing: false, lastOpenedAt: 2500 },
      {
        path: '/Users/alice/日本語プロジェクト',
        name: '日本語プロジェクト',
        missing: false,
        lastOpenedAt: 2400,
      },
      {
        path: '/Users/alice/개인프로젝트',
        name: '개인프로젝트',
        missing: false,
        lastOpenedAt: 2300,
      },
      {
        path: '/Users/alice/Kettu',
        name: 'Kettu',
        missing: false,
        lastOpenedAt: 2200,
        pinnedAt: 1009,
      },
      {
        path: '/Users/alice/已归档中文项目',
        name: '已归档中文项目',
        missing: false,
        lastOpenedAt: 1000,
        archivedAt: 1500,
      },
    ]

    const bobProjects: Project[] = [
      { path: '/srv/bob/个人项目', name: '个人项目', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/工作项目', name: '工作项目', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/mes看板', name: 'mes看板', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/mes后端', name: 'mes后端', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/My Project', name: 'My Project', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/my-project', name: 'my-project', missing: false, lastOpenedAt: 2000 },
      {
        path: '/srv/bob/日本語プロジェクト',
        name: '日本語プロジェクト',
        missing: false,
        lastOpenedAt: 2000,
      },
      { path: '/srv/bob/개인프로젝트', name: '개인프로젝트', missing: false, lastOpenedAt: 2000 },
      { path: '/srv/bob/Kettu', name: 'Kettu', missing: false, lastOpenedAt: 2000 },
      {
        path: '/srv/bob/已归档中文项目',
        name: '已归档中文项目',
        missing: false,
        lastOpenedAt: 1000,
        archivedAt: 1600,
      },
    ]

    const devA = await createMemoryBridgeHarness(aliceProjects)
    const devB = await createMemoryBridgeHarness(bobProjects)

    // 在 A 机全部 9 个未归档项目中写入同 ID（arch-note）的独立项目记忆，验证绝不互相覆盖
    const activeAlice = aliceProjects.filter((p) => p.archivedAt == null)
    for (const project of activeAlice) {
      await devA.memory.syncUpsert(
        { layer: 'project', project: project.path },
        {
          id: 'arch-note',
          title: `记忆-${project.name}`,
          description: `来自 ${project.path}`,
          body: `BODY:${project.path}`,
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_000,
        },
      )
    }

    const snapA = await devA.bridge.readSnapshot()
    const projectMetas = snapA.projectMetas ?? []
    const projectMemories = (snapA.memories ?? []).filter((m) => m.layer === 'project')

    // 1. 9 个项目元数据全部完整导出（零撞 Key 静默跳过），且排除已归档项目
    expect(projectMetas).toHaveLength(9)
    expect(new Set(projectMetas.map((m) => m.key)).size).toBe(9)
    const kettuMeta = projectMetas.find((m) => m.folderName === 'Kettu')
    expect(kettuMeta?.key).toBe('kettu')
    const personalMeta = projectMetas.find((m) => m.folderName === '个人项目')
    expect(personalMeta?.name).toBe('我的个人笔记')
    expect(personalMeta?.key).toMatch(/^p-[0-9a-f]{12}$/)

    // 2. 9 条同 ID 项目记忆拥有 9 个互不碰撞的 projectKey，且载荷保留原始 projectName 与 folderName
    expect(projectMemories).toHaveLength(9)
    expect(new Set(projectMemories.map((m) => m.projectKey)).size).toBe(9)
    const personalMem = projectMemories.find((m) => m.folderName === '个人项目')
    expect(personalMem?.projectName).toBe('我的个人笔记')
    expect(personalMem?.projectKey).toBe(personalMeta?.key)

    // 3. 模拟跨设备拉取应用至 B 机（不同父目录路径）
    const applyRes = await devB.bridge.applyChanges({
      memoryUpserts: projectMemories,
      projectMetaUpserts: projectMetas,
    })
    expect(applyRes.warnings).toEqual([])

    // 每个项目都精准收到自己专属的记忆，零串扰、零覆盖
    const activeBob = bobProjects.filter((p) => p.archivedAt == null)
    for (let i = 0; i < activeBob.length; i++) {
      const aliceProj = activeAlice[i]!
      const bobProj = activeBob[i]!
      const entries = await devB.memory.list({ layer: 'project', project: bobProj.path })
      expect(entries).toHaveLength(1)
      expect(entries[0]?.id).toBe('arch-note')
      expect(entries[0]?.body).toBe(`BODY:${aliceProj.path}`)
    }

    // 项目元数据全部准确匹配还原（含自定义名称、图标、脚本、置顶）
    expect(devB.appliedProjectMetas).toHaveLength(9)
    const bobPersonal = devB.projects.find((p) => p.path === '/srv/bob/个人项目')
    expect(bobPersonal?.name).toBe('我的个人笔记')
    expect(bobPersonal?.icon).toEqual({ kind: 'emoji', value: '📓' })
    expect(bobPersonal?.scripts).toEqual([{ id: 's1', name: 'Build', command: 'pnpm build' }])
    expect(bobPersonal?.pinnedAt).toBe(1001)

    // 4. 仅携带编码后 wire itemId 解码出的 projectKey（无 folderName/projectName）的墓碑删除可精准命中并隔离兄弟项目
    const personalDeleteWire = encodeSyncItemId(`project:${personalMem!.projectKey}:arch-note`)
    const personalDeleteLogical = decodeSyncItemId(personalDeleteWire)!
    const [, personalKeyFromWire, personalMemIdFromWire] = personalDeleteLogical.split(':')

    const spacedMem = projectMemories.find((m) => m.folderName === 'My Project')!
    const spacedDeleteWire = encodeSyncItemId(`project:${spacedMem.projectKey}:arch-note`)
    const spacedDeleteLogical = decodeSyncItemId(spacedDeleteWire)!
    const [, spacedKeyFromWire, spacedMemIdFromWire] = spacedDeleteLogical.split(':')

    await devB.bridge.applyChanges({
      memoryDeletes: [
        { layer: 'project', projectKey: personalKeyFromWire, id: personalMemIdFromWire! },
        { layer: 'project', projectKey: spacedKeyFromWire, id: spacedMemIdFromWire! },
      ],
    })

    expect(await devB.memory.list({ layer: 'project', project: '/srv/bob/个人项目' })).toHaveLength(
      0,
    )
    expect(await devB.memory.list({ layer: 'project', project: '/srv/bob/工作项目' })).toHaveLength(
      1,
    )
    expect(
      await devB.memory.list({ layer: 'project', project: '/srv/bob/My Project' }),
    ).toHaveLength(0)
    expect(
      await devB.memory.list({ layer: 'project', project: '/srv/bob/my-project' }),
    ).toHaveLength(1)

    // 5. 向后兼容旧版纯 ASCII 载荷（无 folderName/projectName），且绝不被旧版崩溃产生的 "-" 污染中文项目
    const legacyAsciiEntry: HostSyncMemoryEntry = {
      kind: 'memory',
      layer: 'project',
      id: 'legacy-ascii',
      projectKey: 'kettu',
      title: 'Legacy ASCII',
      description: 'from v0.1.61',
      body: 'legacy ok',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_700_000_000_100,
    }
    const legacyBrokenDashEntry: HostSyncMemoryEntry = {
      kind: 'memory',
      layer: 'project',
      id: 'broken-dash',
      projectKey: '-',
      title: 'Broken legacy key',
      description: 'must ignore',
      body: 'should not land anywhere',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_700_000_000_101,
    }
    await devB.bridge.applyChanges({
      memoryUpserts: [legacyAsciiEntry, legacyBrokenDashEntry],
    })
    const bobKettuMemories = await devB.memory.list({
      layer: 'project',
      project: '/srv/bob/Kettu',
    })
    expect(bobKettuMemories.some((e) => e.id === 'legacy-ascii')).toBe(true)
    for (const bobProj of activeBob) {
      const list = await devB.memory.list({ layer: 'project', project: bobProj.path })
      expect(list.some((e) => e.id === 'broken-dash')).toBe(false)
    }
  }, 15_000)

  it('跨系统 NFD/NFC 目录名、无 folderName 兜底及 Routine 中文/空格项目名匹配还原', async () => {
    const nfdProjects: Project[] = [
      { path: '/Users/mac/cafe\u0301', name: 'cafe\u0301', missing: false, lastOpenedAt: 3000 },
      {
        path: '/Users/mac/\u1112\u1161\u11ab\u1100\u1173\u11af',
        name: '\u1112\u1161\u11ab\u1100\u1173\u11af',
        missing: false,
        lastOpenedAt: 2900,
      },
      { path: '/Users/mac/个人项目', name: '个人项目', missing: false, lastOpenedAt: 2800 },
      { path: '/Users/mac/My Project', name: 'My Project', missing: false, lastOpenedAt: 2700 },
    ]
    const nfcProjects: Project[] = [
      { path: '/home/linux/caf\u00e9', name: 'caf\u00e9', missing: false, lastOpenedAt: 2000 },
      { path: '/home/linux/한글', name: '한글', missing: false, lastOpenedAt: 2000 },
      { path: '/home/linux/个人项目', name: '个人项目', missing: false, lastOpenedAt: 2000 },
      { path: '/home/linux/My Project', name: 'My Project', missing: false, lastOpenedAt: 2000 },
    ]

    const macHost = await createTestHarness({ projects: nfdProjects })
    const linuxHost = await createTestHarness({ projects: nfcProjects })

    try {
      await macHost.memory.syncUpsert(
        { layer: 'project', project: '/Users/mac/cafe\u0301' },
        {
          id: 'nfd-note',
          title: 'Café note',
          description: 'from macOS NFD',
          body: 'nfd-to-nfc',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_200,
        },
      )
      await macHost.memory.syncUpsert(
        { layer: 'project', project: '/Users/mac/\u1112\u1161\u11ab\u1100\u1173\u11af' },
        {
          id: 'hangul-note',
          title: 'Hangul note',
          description: 'from macOS NFD',
          body: 'hangul-ok',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_201,
        },
      )

      const macSnap = await macHost.bridge.readSnapshot()
      const macMemories = (macSnap.memories ?? []).filter((m) => m.layer === 'project')
      expect(macMemories).toHaveLength(2)
      // 导出 payload 中的目录名与项目名已规范化为 NFC，避免跨 OS 校验和抖动
      expect(macMemories.find((m) => m.id === 'nfd-note')?.folderName).toBe('caf\u00e9')
      expect(macMemories.find((m) => m.id === 'hangul-note')?.folderName).toBe('한글')

      // 剥离 folderName/projectName 验证纯 portableProjectKey 兜底同样精准命中 Linux NFC 目录
      const keyOnlyUpserts: HostSyncMemoryEntry[] = macMemories.map((entry) => ({
        kind: entry.kind,
        layer: entry.layer,
        id: entry.id,
        projectKey: entry.projectKey,
        title: entry.title,
        description: entry.description,
        body: entry.body,
        source: entry.source,
        updatedAt: entry.updatedAt,
      }))

      // 同时验证无 folderName 的 projectMeta 也可经 portableProjectKey 兜底命中并更新显示名
      const keyOnlyMeta: HostSyncProjectMetaItem = {
        kind: 'project_meta',
        key: portableProjectKeyForLabel('个人项目'),
        name: '同步后的个人空间',
        pinnedAt: 9999,
      }

      // 同时验证 Routine 的 resolveProjectByName 对中文、含空格与 NFD 名称全部准确关联
      const cnRoutine: HostSyncRoutineItem = {
        kind: 'routine',
        id: 'r-333333333333',
        name: '中文项目巡检',
        prompt: '检查状态',
        agentId: 'claude-code',
        projectName: '个人项目',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 120, from: 1000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 30,
        keptRunSessions: 25,
        enabled: false,
      }
      const spacedRoutine: HostSyncRoutineItem = {
        ...cnRoutine,
        id: 'r-444444444444',
        name: '空格项目巡检',
        projectName: 'My Project',
      }
      const nfdRoutine: HostSyncRoutineItem = {
        ...cnRoutine,
        id: 'r-555555555555',
        name: 'NFD 项目巡检',
        projectName: 'cafe\u0301',
      }

      const res = await linuxHost.bridge.applyChanges({
        memoryUpserts: keyOnlyUpserts,
        projectMetaUpserts: [keyOnlyMeta],
        routineUpserts: [cnRoutine, spacedRoutine, nfdRoutine],
      })
      expect(res.warnings).toEqual([])

      expect(
        (await linuxHost.memory.list({ layer: 'project', project: '/home/linux/caf\u00e9' }))[0]
          ?.body,
      ).toBe('nfd-to-nfc')
      expect(
        (await linuxHost.memory.list({ layer: 'project', project: '/home/linux/한글' }))[0]?.body,
      ).toBe('hangul-ok')
      expect(linuxHost.projects.find((p) => p.path === '/home/linux/个人项目')?.name).toBe(
        '同步后的个人空间',
      )

      const routines = await linuxHost.routines.listRawForSync()
      expect(routines.find((r) => r.id === 'r-333333333333')?.projectPath).toBe(
        '/home/linux/个人项目',
      )
      expect(routines.find((r) => r.id === 'r-444444444444')?.projectPath).toBe(
        '/home/linux/My Project',
      )
      expect(routines.find((r) => r.id === 'r-555555555555')?.projectPath).toBe(
        '/home/linux/caf\u00e9',
      )
    } finally {
      await macHost.dispose()
      await linuxHost.dispose()
    }
  }, 15_000)

  it('syncs portable project groupName and scripts clears across devices while keeping legacy omitted fields non-destructive', async () => {
    const devA = await createTestHarness({
      projects: [
        {
          path: '/Users/alice/work/Kettu',
          name: 'Kettu',
          missing: false,
          lastOpenedAt: 2000,
          groupId: 'local-grp-ai',
          scripts: [{ id: 's1', name: 'Test', command: 'pnpm test' }],
        },
        { path: '/Users/alice/work/Blog', name: 'Blog', missing: false, lastOpenedAt: 1000 },
      ],
    })
    devA.projectGroups.push({ id: 'local-grp-ai', name: 'AI Tools', order: 0 })

    const devB = await createTestHarness({
      projects: [
        { path: '/home/bob/src/Kettu', name: 'Kettu', missing: false, lastOpenedAt: 2000 },
        { path: '/home/bob/src/Blog', name: 'Blog', missing: false, lastOpenedAt: 1000 },
      ],
    })
    try {
      const snapA = await devA.bridge.readSnapshot()
      const kettuMeta = snapA.projectMetas?.find((m) => m.key === 'kettu')
      const blogMeta = snapA.projectMetas?.find((m) => m.key === 'blog')
      expect(kettuMeta?.groupName).toBe('AI Tools')
      expect(kettuMeta?.scripts).toEqual([{ id: 's1', name: 'Test', command: 'pnpm test' }])
      expect(blogMeta?.groupName).toBeNull()
      expect(blogMeta?.scripts).toEqual([])

      const res = await devB.bridge.applyChanges({
        projectMetaUpserts: snapA.projectMetas ?? [],
      })
      expect(res.warnings).toEqual([])
      expect(devB.projectGroups).toEqual([{ id: 'grp-1', name: 'AI Tools', order: 0 }])
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.groupId).toBe('grp-1')
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.scripts).toEqual([
        { id: 's1', name: 'Test', command: 'pnpm test' },
      ])
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Blog')?.groupId).toBeUndefined()

      // Legacy remote payloads omitting scripts and groupName must preserve receiver state.
      await devB.bridge.applyChanges({
        projectMetaUpserts: [{ kind: 'project_meta', key: 'kettu', name: 'Kettu Legacy' }],
      })
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.name).toBe('Kettu Legacy')
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.groupId).toBe('grp-1')
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.scripts).toEqual([
        { id: 's1', name: 'Test', command: 'pnpm test' },
      ])

      // Removing the last script and ungrouping on A must emit explicit clears that propagate to B.
      const aliceKettu = devA.projects.find((p) => p.path === '/Users/alice/work/Kettu')!
      delete aliceKettu.scripts
      delete aliceKettu.groupId

      const clearedSnapA = await devA.bridge.readSnapshot()
      const clearedKettuMeta = clearedSnapA.projectMetas?.find((m) => m.key === 'kettu')
      expect(clearedKettuMeta?.scripts).toEqual([])
      expect(clearedKettuMeta?.groupName).toBeNull()

      const clearRes = await devB.bridge.applyChanges({
        projectMetaUpserts: clearedSnapA.projectMetas ?? [],
      })
      expect(clearRes.warnings).toEqual([])
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.groupId).toBeUndefined()
      expect(devB.projects.find((p) => p.path === '/home/bob/src/Kettu')?.scripts).toEqual([])
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  }, 15_000)

  it('propagates cleared custom project icons across devices while preserving local icons for legacy or unhydrated image snapshots (#7106)', async () => {
    const png16 = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png16, 0)
    png16.writeUInt32BE(13, 8)
    png16.write('IHDR', 12, 'ascii')
    png16.writeUInt32BE(16, 16)
    png16.writeUInt32BE(16, 20)
    png16[24] = 8
    png16[25] = 6
    const validPngDataUrl = `data:image/png;base64,${png16.toString('base64')}`

    const createProjectsSyncDevice = async (label: string, projectDirName: string) => {
      const userDataPath = path.join(root, `icon-host-${label}`)
      const projectPath = path.join(root, `workspace-${label}`, projectDirName)
      const iconsDir = path.join(userDataPath, 'state', 'project-icons')
      await mkdir(userDataPath, { recursive: true })
      await mkdir(projectPath, { recursive: true })

      const file = projectsFile(userDataPath, log)
      const projects = new Projects({
        file,
        iconsDir,
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        watchFolder: () => ({ close: () => {} }),
      })
      await projects.load()
      const added = await projects.add(projectPath)

      const bridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => [],
          syncUpsert: async () => ({ status: 'skipped' }),
          syncRemove: async () => ({ removed: false }),
        },
        marketSkills: {
          exportCustomSkillsForSync: async () => [],
          syncUpsertCustomSkill: async () => {
            throw new Error('not used')
          },
          syncDeleteCustomSkill: async () => false,
          sync: async () => {},
        },
        bots: {
          exportPersonasForSync: async () => [],
          syncUpsertPersona: async () => ({ status: 'created' }),
          syncDeletePersona: async () => false,
        },
        routines: {
          listRawForSync: async () => [],
          syncUpsertTemplate: async () => ({ status: 'skipped' }),
          syncDeleteTemplate: async () => false,
        },
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'created' }),
          syncRemoveStructure: async () => false,
        },
        listProjects: () => projects.list(),
        listProjectGroups: () => projects.listGroups(),
        applyProjectMeta: async (matchedPath, patch) => {
          const record = projects.match(matchedPath)
          let groupId: string | null | undefined
          if (patch.groupName !== undefined) {
            if (patch.groupName === null || patch.groupName.trim() === '') {
              groupId = null
            } else {
              groupId = projects.ensureGroupByName(patch.groupName).id
            }
          }
          await projects.update(record, {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
            ...(patch.scripts !== undefined ? { scripts: patch.scripts } : {}),
            ...(groupId !== undefined ? { groupId } : {}),
          })
          if (patch.pinnedAt !== undefined) {
            projects.pin(record, patch.pinnedAt !== null)
          }
        },
        log,
      })

      return { userDataPath, projectPath: added.path, iconsDir, file, projects, bridge }
    }

    const devA = await createProjectsSyncDevice('a', 'Kettu')
    const devB = await createProjectsSyncDevice('b', 'Kettu')

    try {
      // 1. Project without a custom icon exports explicit `icon: null`.
      const initialSnapA = await devA.bridge.readSnapshot()
      expect(initialSnapA.projectMetas?.find((m) => m.key === 'kettu')?.icon).toBeNull()

      // 2. Custom emoji icon syncs from A to B, and removing it on A emits `icon: null` and clears B.
      await devA.projects.update(devA.projects.match(devA.projectPath), {
        icon: { kind: 'emoji', value: '🦊' },
      })
      const emojiSnapA = await devA.bridge.readSnapshot()
      expect(emojiSnapA.projectMetas?.find((m) => m.key === 'kettu')?.icon).toEqual({
        kind: 'emoji',
        value: '🦊',
      })
      const emojiApplyB = await devB.bridge.applyChanges({
        projectMetaUpserts: emojiSnapA.projectMetas ?? [],
      })
      expect(emojiApplyB.warnings).toEqual([])
      expect(emojiApplyB.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
      expect(devB.projects.list()[0]?.icon).toEqual({ kind: 'emoji', value: '🦊' })

      await devA.projects.update(devA.projects.match(devA.projectPath), { icon: null })
      const clearedEmojiSnapA = await devA.bridge.readSnapshot()
      const clearedEmojiMeta = clearedEmojiSnapA.projectMetas?.find((m) => m.key === 'kettu')
      expect(clearedEmojiMeta?.icon).toBeNull()
      const clearEmojiB = await devB.bridge.applyChanges({
        projectMetaUpserts: clearedEmojiSnapA.projectMetas ?? [],
      })
      expect(clearEmojiB.warnings).toEqual([])
      expect(clearEmojiB.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
      expect(devB.projects.list()[0]?.icon).toBeUndefined()

      // 3. Built-in icon syncs from A to B and clears cleanly on removal.
      await devA.projects.update(devA.projects.match(devA.projectPath), {
        icon: { kind: 'icon', value: 'rocket', color: 'blue' },
      })
      await devB.bridge.applyChanges({
        projectMetaUpserts: (await devA.bridge.readSnapshot()).projectMetas ?? [],
      })
      expect(devB.projects.list()[0]?.icon).toEqual({
        kind: 'icon',
        value: 'rocket',
        color: 'blue',
      })

      await devA.projects.update(devA.projects.match(devA.projectPath), { icon: null })
      await devB.bridge.applyChanges({
        projectMetaUpserts: (await devA.bridge.readSnapshot()).projectMetas ?? [],
      })
      expect(devB.projects.list()[0]?.icon).toBeUndefined()

      // 4. Cached image icon syncs from A to B; removing it on A clears B and cleans up B's cached file.
      const updatedImgA = await devA.projects.update(devA.projects.match(devA.projectPath), {
        icon: { kind: 'image', value: '0123456789abcdef.png', dataUrl: validPngDataUrl },
      })
      expect(updatedImgA.icon?.kind).toBe('image')
      const imgFileName = updatedImgA.icon?.value as string
      const imgSnapA = await devA.bridge.readSnapshot()
      expect(imgSnapA.projectMetas?.find((m) => m.key === 'kettu')?.icon).toEqual({
        kind: 'image',
        value: imgFileName,
        dataUrl: validPngDataUrl,
      })
      const imgApplyB = await devB.bridge.applyChanges({
        projectMetaUpserts: imgSnapA.projectMetas ?? [],
      })
      expect(imgApplyB.warnings).toEqual([])
      expect(devB.projects.list()[0]?.icon).toEqual({
        kind: 'image',
        value: imgFileName,
        dataUrl: validPngDataUrl,
      })
      expect(existsSync(path.join(devB.iconsDir, imgFileName))).toBe(true)

      await devA.projects.update(devA.projects.match(devA.projectPath), { icon: null })
      await devB.bridge.applyChanges({
        projectMetaUpserts: (await devA.bridge.readSnapshot()).projectMetas ?? [],
      })
      expect(devB.projects.list()[0]?.icon).toBeUndefined()
      expect(existsSync(path.join(devB.iconsDir, imgFileName))).toBe(false)

      // 5. Legacy snapshots omitting `icon` and unhydrated image icons must preserve B's local icon.
      await devB.projects.update(devB.projects.match(devB.projectPath), {
        icon: { kind: 'emoji', value: '🌟' },
      })

      const legacyRes = await devB.bridge.applyChanges({
        projectMetaUpserts: [{ kind: 'project_meta', key: 'kettu', name: 'Kettu Legacy' }],
      })
      expect(legacyRes.warnings).toEqual([])
      expect(devB.projects.list()[0]?.name).toBe('Kettu Legacy')
      expect(devB.projects.list()[0]?.icon).toEqual({ kind: 'emoji', value: '🌟' })

      // Simulate A holding an image icon whose cached file is temporarily missing (`dataUrl` absent).
      await devA.projects.update(devA.projects.match(devA.projectPath), {
        icon: { kind: 'image', value: '0123456789abcdef.png', dataUrl: validPngDataUrl },
      })
      await devA.file.flush()
      await rm(path.join(devA.iconsDir, imgFileName), { force: true })
      await devA.projects.load()
      expect(devA.projects.list()[0]?.icon).toEqual({ kind: 'image', value: imgFileName })

      const missingImageDataSnapA = await devA.bridge.readSnapshot()
      const missingImageMeta = missingImageDataSnapA.projectMetas?.find((m) => m.key === 'kettu')
      expect(missingImageMeta).toBeDefined()
      expect('icon' in missingImageMeta!).toBe(false)

      const preserveOnMissingImageRes = await devB.bridge.applyChanges({
        projectMetaUpserts: missingImageDataSnapA.projectMetas ?? [],
      })
      expect(preserveOnMissingImageRes.warnings).toEqual([])
      expect(devB.projects.list()[0]?.icon).toEqual({ kind: 'emoji', value: '🌟' })

      // Defensive guard: a remote payload carrying an unhydrated image icon directly must also preserve B's icon.
      const unhydratedRemoteRes = await devB.bridge.applyChanges({
        projectMetaUpserts: [
          {
            kind: 'project_meta',
            key: 'kettu',
            name: 'Kettu Unhydrated',
            icon: { kind: 'image', value: 'fedcba9876543210.png' },
          },
        ],
      })
      expect(unhydratedRemoteRes.warnings).toEqual([])
      expect(unhydratedRemoteRes.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
      expect(devB.projects.list()[0]?.name).toBe('Kettu Unhydrated')
      expect(devB.projects.list()[0]?.icon).toEqual({ kind: 'emoji', value: '🌟' })
    } finally {
      devA.projects.dispose()
      devB.projects.dispose()
      await Promise.all([devA.file.flush(), devB.file.flush()])
    }
  }, 15_000)

  it('disambiguates projects sharing the same folder basename without overwriting memories or mis-mapping imports', async () => {
    const devA = await createMemoryBridgeHarness([
      { path: '/customer-a/app', name: 'Customer A', missing: false, lastOpenedAt: 2000 },
      { path: '/customer-b/app', name: 'Customer B', missing: false, lastOpenedAt: 1000 },
    ])
    const devB = await createMemoryBridgeHarness([
      { path: '/work/customer-a/app', name: 'Customer A', missing: false, lastOpenedAt: 2000 },
      { path: '/work/customer-b/app', name: 'Customer B', missing: false, lastOpenedAt: 1000 },
    ])

    await devA.memory.syncUpsert(
      { layer: 'project', project: '/customer-a/app' },
      {
        id: 'same-note',
        title: 'Note A',
        description: 'Customer A only',
        body: 'A only',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_001,
      },
    )
    await devA.memory.syncUpsert(
      { layer: 'project', project: '/customer-b/app' },
      {
        id: 'same-note',
        title: 'Note B',
        description: 'Customer B only',
        body: 'B only',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_002,
      },
    )

    const snapA = await devA.bridge.readSnapshot()
    const projectMemoriesA = (snapA.memories ?? []).filter((m) => m.layer === 'project')
    const projectMetasA = snapA.projectMetas ?? []
    expect(projectMemoriesA).toHaveLength(2)
    expect(projectMetasA).toHaveLength(2)

    const keyA = projectMemoriesA.find((m) => m.projectName === 'Customer A')!.projectKey!
    const keyB = projectMemoriesA.find((m) => m.projectName === 'Customer B')!.projectKey!
    expect(keyA).not.toBe(keyB)
    expect(keyA).toBe(disambiguatedPortableProjectKey('app', 'name:customer a'))
    expect(keyB).toBe(disambiguatedPortableProjectKey('app', 'name:customer b'))
    expect(isValidSyncItemId(encodeSyncItemId(`project:${keyA}:same-note`))).toBe(true)
    expect(decodeSyncItemId(encodeSyncItemId(`project:${keyB}:same-note`))).toBe(
      `project:${keyB}:same-note`,
    )

    // Portable export keeps both projects' same-ID memories and metadata without collision.
    const exported = exportPortableWorkspace({
      memories: snapA.memories,
      tasksBoard: snapA.projectMetas,
    })
    expect(Object.keys(exported.memory)).toHaveLength(2)
    expect(Object.keys(exported['tasks-board'])).toHaveLength(2)
    expect(exported.memory[`project:${keyA}:same-note`]?.body).toBe('A only')
    expect(exported.memory[`project:${keyB}:same-note`]?.body).toBe('B only')

    // Applying only Customer B's memory must land exclusively in /work/customer-b/app.
    const memB = projectMemoriesA.find((m) => m.projectName === 'Customer B')!
    await devB.bridge.applyChanges({ memoryUpserts: [memB] })
    expect(await devB.memory.list({ layer: 'project', project: '/work/customer-a/app' })).toEqual(
      [],
    )
    expect(
      (await devB.memory.list({ layer: 'project', project: '/work/customer-b/app' }))[0]?.body,
    ).toBe('B only')

    // Applying both memories and key-only tombstone delete keeps the two projects strictly isolated.
    await devB.bridge.applyChanges({
      memoryUpserts: projectMemoriesA,
      projectMetaUpserts: projectMetasA,
    })
    expect(
      (await devB.memory.list({ layer: 'project', project: '/work/customer-a/app' }))[0]?.body,
    ).toBe('A only')
    expect(
      (await devB.memory.list({ layer: 'project', project: '/work/customer-b/app' }))[0]?.body,
    ).toBe('B only')

    await devB.bridge.applyChanges({
      memoryDeletes: [{ layer: 'project', projectKey: keyB, id: 'same-note' }],
    })
    expect(
      (await devB.memory.list({ layer: 'project', project: '/work/customer-a/app' }))[0]?.body,
    ).toBe('A only')
    expect(await devB.memory.list({ layer: 'project', project: '/work/customer-b/app' })).toEqual(
      [],
    )

    // Legacy plain-key payload with projectName disambiguates to Customer B instead of picking first.
    await devB.bridge.applyChanges({
      memoryUpserts: [
        {
          kind: 'memory',
          layer: 'project',
          id: 'legacy-note',
          projectKey: 'app',
          folderName: 'app',
          projectName: 'Customer B',
          title: 'Legacy B',
          description: 'disambiguated by name',
          body: 'Legacy B body',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_003,
        },
        // Truly ambiguous payload (plain key + folderName only) must be deferred safely.
        {
          kind: 'memory',
          layer: 'project',
          id: 'ambiguous-note',
          projectKey: 'app',
          folderName: 'app',
          title: 'Ambiguous',
          description: 'must skip',
          body: 'Should land nowhere',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_004,
        },
      ],
    })
    const finalA = await devB.memory.list({ layer: 'project', project: '/work/customer-a/app' })
    const finalB = await devB.memory.list({ layer: 'project', project: '/work/customer-b/app' })
    expect(finalA.some((m) => m.id === 'legacy-note' || m.id === 'ambiguous-note')).toBe(false)
    expect(finalB.find((m) => m.id === 'legacy-note')?.body).toBe('Legacy B body')
    expect(finalB.some((m) => m.id === 'ambiguous-note')).toBe(false)

    // A receiver with only Customer B must ignore Customer A's disambiguated entry.
    const devOnlyB = await createMemoryBridgeHarness([
      { path: '/solo/customer-b/app', name: 'Customer B', missing: false, lastOpenedAt: 1000 },
    ])
    await devOnlyB.bridge.applyChanges({ memoryUpserts: projectMemoriesA })
    const soloEntries = await devOnlyB.memory.list({
      layer: 'project',
      project: '/solo/customer-b/app',
    })
    expect(soloEntries).toHaveLength(1)
    expect(soloEntries[0]?.body).toBe('B only')
  }, 15_000)

  it('disambiguates same-basename same-name projects via Git origin identity and parent folder suffix', async () => {
    expect(normalizePortableRepoId('git@github.com:OrgA/App.git')).toBe('github.com/orga/app')
    expect(
      normalizePortableRepoId('https://ghp_secretToken123456789012@github.com/OrgA/App.git?x=1'),
    ).toBe('github.com/orga/app')
    expect(normalizePortableRepoId('file:///tmp/local-repo')).toBeNull()
    expect(normalizePortableRepoId('/Users/alice/app')).toBeNull()

    const senderRepoA = path.join(root, 'sender-a', 'app')
    const senderRepoB = path.join(root, 'sender-b', 'app')
    const recvRepoA = path.join(root, 'recv-x', 'app')
    const recvRepoB = path.join(root, 'recv-y', 'app')
    await mkdir(path.join(senderRepoA, '.git'), { recursive: true })
    await mkdir(path.join(senderRepoB, '.git'), { recursive: true })
    await mkdir(path.join(recvRepoA, '.git'), { recursive: true })
    await mkdir(path.join(recvRepoB, '.git'), { recursive: true })
    await writeFile(
      path.join(senderRepoA, '.git', 'config'),
      '[remote "origin"]\n\turl = git@github.com:org-a/app.git\n',
    )
    await writeFile(
      path.join(senderRepoB, '.git', 'config'),
      '[remote "origin"]\n\turl = https://ghp_secretToken123456789012@github.com/org-b/app.git\n',
    )
    await writeFile(
      path.join(recvRepoA, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/org-a/app.git\n',
    )
    await writeFile(
      path.join(recvRepoB, '.git', 'config'),
      '[remote "origin"]\n\turl = ssh://git@github.com:22/org-b/app.git\n',
    )

    const senderGit = await createMemoryBridgeHarness([
      { path: senderRepoA, name: 'app', missing: false, lastOpenedAt: 2000 },
      { path: senderRepoB, name: 'app', missing: false, lastOpenedAt: 1000 },
    ])
    const recvGit = await createMemoryBridgeHarness([
      { path: recvRepoA, name: 'app', missing: false, lastOpenedAt: 2000 },
      { path: recvRepoB, name: 'app', missing: false, lastOpenedAt: 1000 },
    ])

    await senderGit.memory.syncUpsert(
      { layer: 'project', project: senderRepoA },
      {
        id: 'repo-note',
        title: 'Repo A',
        description: 'from org-a',
        body: 'Org A secret-free body',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_010,
      },
    )
    await senderGit.memory.syncUpsert(
      { layer: 'project', project: senderRepoB },
      {
        id: 'repo-note',
        title: 'Repo B',
        description: 'from org-b',
        body: 'Org B secret-free body',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_011,
      },
    )

    const gitSnap = await senderGit.bridge.readSnapshot()
    const gitMems = (gitSnap.memories ?? []).filter((m) => m.layer === 'project')
    expect(gitMems).toHaveLength(2)
    expect(gitMems.map((m) => m.repoId).sort()).toEqual([
      'github.com/org-a/app',
      'github.com/org-b/app',
    ])
    // Export must pass leak scanning (stripped embedded credentials from origin URL).
    const gitExported = exportPortableWorkspace({
      memories: gitSnap.memories,
      tasksBoard: gitSnap.projectMetas,
    })
    expect(Object.keys(gitExported.memory)).toHaveLength(2)
    expect(Object.keys(gitExported['tasks-board'])).toHaveLength(2)

    await recvGit.bridge.applyChanges({ memoryUpserts: gitMems })
    expect((await recvGit.memory.list({ layer: 'project', project: recvRepoA }))[0]?.body).toBe(
      'Org A secret-free body',
    )
    expect((await recvGit.memory.list({ layer: 'project', project: recvRepoB }))[0]?.body).toBe(
      'Org B secret-free body',
    )

    // Non-git same-basename same-name projects fall back to parent folder suffix disambiguation.
    const senderParent = await createMemoryBridgeHarness([
      { path: '/alice/client-a/app', name: 'app', missing: false, lastOpenedAt: 2000 },
      { path: '/alice/client-b/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ])
    const recvParent = await createMemoryBridgeHarness([
      { path: '/bob/client-a/app', name: 'app', missing: false, lastOpenedAt: 2000 },
      { path: '/bob/client-b/app', name: 'app', missing: false, lastOpenedAt: 1000 },
    ])
    await senderParent.memory.syncUpsert(
      { layer: 'project', project: '/alice/client-a/app' },
      {
        id: 'p-note',
        title: 'Client A',
        description: 'parent disambig',
        body: 'Parent A body',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_020,
      },
    )
    await senderParent.memory.syncUpsert(
      { layer: 'project', project: '/alice/client-b/app' },
      {
        id: 'p-note',
        title: 'Client B',
        description: 'parent disambig',
        body: 'Parent B body',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_021,
      },
    )
    const parentSnap = await senderParent.bridge.readSnapshot()
    const parentMems = (parentSnap.memories ?? []).filter((m) => m.layer === 'project')
    expect(parentMems).toHaveLength(2)
    expect(new Set(parentMems.map((m) => m.projectKey)).size).toBe(2)

    await recvParent.bridge.applyChanges({ memoryUpserts: parentMems })
    expect(
      (await recvParent.memory.list({ layer: 'project', project: '/bob/client-a/app' }))[0]?.body,
    ).toBe('Parent A body')
    expect(
      (await recvParent.memory.list({ layer: 'project', project: '/bob/client-b/app' }))[0]?.body,
    ).toBe('Parent B body')
  }, 15_000)

  it('reports rejected memory upserts and still updates existing entries at capacity', async () => {
    const { bridge, memory, userDataPath } = await createMemoryBridgeHarness([])
    const dir = path.join(userDataPath, 'memory', 'global')
    await mkdir(dir, { recursive: true })
    await Promise.all(
      Array.from({ length: MEMORY_ENTRIES_PER_LAYER }, (_, i) =>
        writeFile(path.join(dir, `note-${i}.md`), `---\ntitle: Note ${i}\n---\nOld\n`),
      ),
    )
    const entry: HostSyncMemoryEntry = {
      kind: 'memory',
      layer: 'global',
      id: 'note-0',
      title: 'Updated',
      description: 'Synced note',
      body: 'New body',
      source: { agentId: null, sessionId: null },
      updatedAt: 1_700_000_000_000,
    }
    const result = await bridge.applyChanges({
      memoryUpserts: [{ ...entry, id: 'memory' }, { ...entry, id: 'extra' }, entry],
    })
    expect(result.outcomes?.memoryUpserts).toMatchObject([
      { status: 'failed', reason: expect.stringMatching(/invalid/i) },
      { status: 'failed', reason: expect.stringMatching(/limit/i) },
      { status: 'applied' },
    ])
    expect(result.warnings).toHaveLength(2)
    expect(await memory.get({ layer: 'global' }, 'extra')).toBeNull()
    expect((await memory.get({ layer: 'global' }, 'note-0'))?.body).toBe(entry.body)
  })

  it('reports deferred outcomes for unmapped project memories and metadata until the project is registered', async () => {
    const sender = await createMemoryBridgeHarness([
      {
        path: '/device-a/alpha',
        name: 'Alpha',
        missing: false,
        lastOpenedAt: 2_000,
        pinnedAt: 1_500,
      },
    ])
    await sender.memory.syncUpsert(
      { layer: 'project', project: '/device-a/alpha' },
      {
        id: 'm-one',
        title: 'Alpha note',
        description: 'Project context',
        body: 'Saved on device A',
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_100,
      },
    )
    const snap = await sender.bridge.readSnapshot()
    const projMem = (snap.memories ?? []).find((m) => m.layer === 'project')!
    const projMeta = (snap.projectMetas ?? [])[0]!

    const receiver = await createMemoryBridgeHarness([])
    const deferred = await receiver.bridge.applyChanges({
      memoryUpserts: [projMem],
      projectMetaUpserts: [projMeta],
    })
    expect(deferred.outcomes?.memoryUpserts).toEqual([
      { status: 'deferred', reason: 'unmapped_project' },
    ])
    expect(deferred.outcomes?.projectMetaUpserts).toEqual([
      { status: 'deferred', reason: 'unmapped_project' },
    ])

    const matchedReceiver = await createMemoryBridgeHarness([
      { path: '/device-b/alpha', name: 'Alpha', missing: false, lastOpenedAt: 3_000 },
    ])
    const applied = await matchedReceiver.bridge.applyChanges({
      memoryUpserts: [projMem],
      projectMetaUpserts: [projMeta],
    })
    expect(applied.outcomes?.memoryUpserts).toEqual([{ status: 'applied' }])
    expect(applied.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
    expect(
      await matchedReceiver.memory.list({ layer: 'project', project: '/device-b/alpha' }),
    ).toHaveLength(1)
  })

  it('defers Bot-layer memory entries when the target Bot is not hosted locally', async () => {
    const localBots = new Set<string>()
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-bot-mem-'))
    const memory = new MemoryService({
      root: path.join(dir, 'memory'),
      log: () => {},
      projects: () => [],
      claudeAgents: () => [],
    })
    await memory.load()
    const bridge = new AgentHostSyncBridge({
      plugins: {
        listForSync: async () => [],
        syncUpsert: async () => ({ status: 'skipped' }),
        syncRemove: async () => ({ removed: false }),
      },
      marketSkills: {
        exportCustomSkillsForSync: async () => [],
        syncUpsertCustomSkill: async (skill) => ({
          id: skill.id,
          originalId: skill.id,
          name: skill.name,
          description: skill.description,
          managedDir: dir,
          agents: skill.agents,
          on: skill.on,
        }),
        syncDeleteCustomSkill: async () => false,
        sync: async () => {},
      },
      bots: {
        exportPersonasForSync: async () => [],
        syncUpsertPersona: async () => ({ status: 'skipped' }),
        syncDeletePersona: async () => false,
        hasSyncableBot: async (botId) => localBots.has(botId),
      },
      routines: {
        listRawForSync: async () => [],
        syncUpsertTemplate: async () => ({ status: 'skipped' }),
        syncDeleteTemplate: async () => false,
      },
      providers: {
        list: () => [],
        syncUpsertStructure: async () => ({ status: 'skipped' }),
        syncRemoveStructure: async () => false,
      },
      memory,
      listProjects: () => [],
    })

    const botMemory = {
      kind: 'memory' as const,
      layer: 'bot' as const,
      id: 'mem-1',
      botId: 'bot-remote1',
      title: 'Release cadence',
      description: 'Weekly dev to main promotion',
      body: 'Always promote from dev after full CI.',
      source: { agentId: null, sessionId: null },
      updatedAt: 10_000,
    }

    try {
      const deferred = await bridge.applyChanges({ memoryUpserts: [botMemory] })
      expect(deferred.outcomes?.memoryUpserts).toEqual([
        { status: 'deferred', reason: 'unmapped_bot' },
      ])
      expect(await memory.list({ layer: 'bot', botId: 'bot-remote1' })).toHaveLength(0)

      localBots.add('bot-remote1')
      const applied = await bridge.applyChanges({ memoryUpserts: [botMemory] })
      expect(applied.outcomes?.memoryUpserts).toEqual([{ status: 'applied' }])
      expect(await memory.list({ layer: 'bot', botId: 'bot-remote1' })).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('exports/imports memory E2EE entries only for builtin-routed layers and syncs memoryProviders config', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-mem-providers-'))
    const projPath = path.join(dir, 'repo-demo')
    const pluginId = 'p1234567890ab'
    const externalBackendId = `plugin:${pluginId}:mem0` as const
    const memory = new MemoryService({
      root: path.join(dir, 'memory'),
      log: () => {},
      projects: () => [{ path: projPath, name: 'Repo Demo' }],
      claudeAgents: () => [],
    })
    await memory.load()
    await memory.save(
      { layer: 'global' },
      null,
      { title: 'Global builtin', description: 'g', body: 'Global body' },
      { agentId: null, sessionId: null },
    )
    await memory.save(
      { layer: 'project', project: projPath },
      null,
      { title: 'Project builtin', description: 'p', body: 'Project body' },
      { agentId: null, sessionId: null },
    )
    // Route global to an external plugin via syncApplyProviders while keeping project on builtin.
    await memory.syncApplyProviders({
      defaultBackend: 'builtin',
      layerOverrides: { global: externalBackendId },
    })

    const bridge = new AgentHostSyncBridge({
      plugins: {
        listForSync: async () => [],
        syncUpsert: async () => ({ status: 'skipped' }),
        syncRemove: async () => ({ removed: false }),
      },
      marketSkills: {
        exportCustomSkillsForSync: async () => [],
        syncUpsertCustomSkill: async () => {
          throw new Error('unused')
        },
        syncDeleteCustomSkill: async () => false,
        sync: async () => {},
      },
      bots: {
        exportPersonasForSync: async () => [],
        syncUpsertPersona: async () => ({ status: 'skipped' }),
        syncDeletePersona: async () => false,
      },
      routines: {
        listRawForSync: async () => [],
        syncUpsertTemplate: async () => ({ status: 'skipped' }),
        syncDeleteTemplate: async () => false,
      },
      providers: {
        list: () => [],
        syncUpsertStructure: async () => ({ status: 'skipped' }),
        syncRemoveStructure: async () => false,
      },
      memory,
      listProjects: () => [{ path: projPath, name: 'Repo Demo' }],
    })

    try {
      const snap = await bridge.readSnapshot()
      // Only builtin-routed project layer is exported; externally routed global layer is omitted
      // and explicitly marked unavailable so sync diff never tombstones synced global memories.
      expect(snap.memories?.map((m) => m.layer)).toEqual(['project'])
      expect(snap.unavailableScopes).toEqual(['memory.global'])
      expect(snap.memoryProviders).toEqual({
        defaultBackend: 'builtin',
        layerOverrides: { global: externalBackendId },
      })

      // Routing defaultBackend externally marks every non-overridden memory layer unavailable.
      await memory.syncApplyProviders({
        defaultBackend: externalBackendId,
        layerOverrides: { bot: 'builtin' },
      })
      const snapDefaultExt = await bridge.readSnapshot()
      expect(snapDefaultExt.memories).toEqual([])
      expect(snapDefaultExt.unavailableScopes).toEqual(['memory.global', 'memory.project'])

      await memory.syncApplyProviders({ defaultBackend: externalBackendId })
      const snapAllExt = await bridge.readSnapshot()
      expect(snapAllExt.memories).toEqual([])
      expect(snapAllExt.unavailableScopes).toEqual([
        'memory.global',
        'memory.project',
        'memory.bot',
      ])

      // Restore single-layer external override before exercising applyChanges deferral.
      await memory.syncApplyProviders({
        defaultBackend: 'builtin',
        layerOverrides: { global: externalBackendId },
      })

      // Incoming global upsert is deferred while global is routed externally; project upsert applies!
      const applied = await bridge.applyChanges({
        memoryUpserts: [
          {
            kind: 'memory',
            layer: 'global',
            id: 'remote-global',
            title: 'Remote global',
            description: '',
            body: 'Should defer',
            source: { agentId: null, sessionId: null },
            updatedAt: 20_000,
          },
          {
            kind: 'memory',
            layer: 'project',
            id: 'remote-proj',
            projectKey: 'repo-demo',
            projectName: 'Repo Demo',
            folderName: 'repo-demo',
            title: 'Remote proj',
            description: '',
            body: 'Should apply',
            source: { agentId: null, sessionId: null },
            updatedAt: 20_000,
          },
        ],
      })
      expect(applied.outcomes?.memoryUpserts).toEqual([
        { status: 'deferred', reason: 'external_memory_backend' },
        { status: 'applied' },
      ])

      // Applying memoryProviders back to builtin immediately restores global sync eligibility.
      await bridge.applyChanges({
        memoryProviders: { defaultBackend: 'builtin' },
      })
      expect(memory.providersConfig()).toEqual({ defaultBackend: 'builtin' })
      expect(memory.isBuiltinLayer('global')).toBe(true)
      const snapRestored = await bridge.readSnapshot()
      expect(snapRestored.unavailableScopes).toEqual([])
      expect(snapRestored.memories?.some((m) => m.layer === 'global')).toBe(true)

      // If bot personas fail to read, memory.bot is also marked unavailable so bot memories are not tombstoned.
      const brokenBotsBridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => [],
          syncUpsert: async () => ({ status: 'skipped' }),
          syncRemove: async () => ({ removed: false }),
        },
        marketSkills: {
          exportCustomSkillsForSync: async () => [],
          syncUpsertCustomSkill: async () => {
            throw new Error('unused')
          },
          syncDeleteCustomSkill: async () => false,
          sync: async () => {},
        },
        bots: {
          exportPersonasForSync: async () => {
            throw new Error('bots store unavailable')
          },
          syncUpsertPersona: async () => ({ status: 'skipped' }),
          syncDeletePersona: async () => false,
        },
        routines: {
          listRawForSync: async () => [],
          syncUpsertTemplate: async () => ({ status: 'skipped' }),
          syncDeleteTemplate: async () => false,
        },
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'skipped' }),
          syncRemoveStructure: async () => false,
        },
        memory,
        listProjects: () => [{ path: projPath, name: 'Repo Demo' }],
      })
      const snapBrokenBots = await brokenBotsBridge.readSnapshot()
      expect(snapBrokenBots.unavailableScopes).toEqual(['optional.botPersonas', 'memory.bot'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('cleans up agent provider bindings, defaultSelection fallback, and isolates per-provider errors on providerDeletes', async () => {
    const h = await createTestHarness()
    try {
      const providerA = await h.providers.create({
        name: 'Primary Synced Provider',
        icon: 'anthropic',
        endpoints: { anthropic: 'https://primary.example.com' },
        authKind: 'bearer',
        headers: {},
        apiKey: 'sk-primary-test-key',
        models: [
          {
            id: 'claude-sonnet-4-5',
            contextWindow: 200_000,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      })
      const providerB = await h.providers.create({
        name: 'Fallback Synced Provider',
        icon: 'anthropic',
        endpoints: { anthropic: 'https://fallback.example.com' },
        authKind: 'bearer',
        headers: {},
        apiKey: 'sk-fallback-test-key',
        models: [
          {
            id: 'claude-opus-4-5',
            contextWindow: 200_000,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      })

      const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
        'claude-code': {
          bindings: [
            { providerId: providerA.id, mainModel: 'claude-sonnet-4-5' },
            { providerId: providerB.id, mainModel: 'claude-opus-4-5' },
          ],
          defaultSelection: {
            kind: 'provider',
            providerId: providerA.id,
            model: 'claude-sonnet-4-5',
          },
          officialDisabled: true,
        },
      }
      const changedConfigs: AgentProvidersConfig[] = []
      const agentProviders = new AgentProviderManager({
        agents: {
          harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : null),
          nameOf: () => 'Claude Code',
          envOf: () => ({}),
          configDirOf: () => null,
          listAgentIds: () => ['claude-code'],
        },
        persistence: {
          read: (id) => persisted[id] ?? { bindings: [] },
          write: async (id, cfg) => {
            persisted[id] = cfg
          },
          readAll: () => ({ ...persisted }),
        },
        platform: 'darwin',
        home: h.userDataPath,
        port: {
          listProviders: async () => h.providers.list(),
          getProvider: async (id) => h.providers.get(id),
          getProviderSync: (id) => h.providers.get(id),
          listPresets: async () => [],
          readProviderKey: async (id) => h.providerKeys[id] ?? null,
          importProvider: async () => providerA,
        },
        backups: new SealedConfigBackups({
          folder: path.join(h.userDataPath, 'provider-backups'),
          ledger: configBackupsLedgerFile(path.join(h.userDataPath, 'provider-backups.json'), log),
          log,
          key: () => randomBytes(32),
        }),
        onChange: (_agentId, cfg) => changedConfigs.push(cfg),
      })

      const bridgeWithCleanup = new AgentHostSyncBridge({
        plugins: h.plugins,
        marketSkills: h.marketSkills,
        bots: h.bots,
        routines: h.routines,
        providers: h.providers,
        listProjects: () => [],
        onProviderRemoved: (providerId) => agentProviders.handleProviderRemoved(providerId),
        log,
      })

      // Deleting the active default provider cleans its binding, falls back defaultSelection to providerB,
      // preserves officialDisabled, and emits an agent-provider change event.
      const res1 = await bridgeWithCleanup.applyChanges({ providerDeletes: [providerA.id] })
      expect(res1.warnings).toEqual([])
      expect(h.providers.get(providerA.id)).toBeNull()
      expect(agentProviders.getConfig('claude-code')).toEqual({
        bindings: [{ providerId: providerB.id, mainModel: 'claude-opus-4-5' }],
        defaultSelection: {
          kind: 'provider',
          providerId: providerB.id,
          model: 'claude-opus-4-5',
        },
        officialDisabled: true,
      })
      expect(changedConfigs).toHaveLength(1)

      // Deleting the last bound provider clears bindings and defaultSelection cleanly.
      const res2 = await bridgeWithCleanup.applyChanges({ providerDeletes: [providerB.id] })
      expect(res2.warnings).toEqual([])
      expect(h.providers.get(providerB.id)).toBeNull()
      expect(agentProviders.getConfig('claude-code')).toEqual({
        bindings: [],
        officialDisabled: true,
      })
      expect(changedConfigs).toHaveLength(2)

      // Per-provider cleanup failure must not abort subsequent providerDeletes, and a failed
      // syncRemoveStructure must skip onProviderRemoved for that failed id while continuing.
      const removedIds: string[] = []
      const cleanedIds: string[] = []
      const isolatedBridge = new AgentHostSyncBridge({
        plugins: h.plugins,
        marketSkills: h.marketSkills,
        bots: h.bots,
        routines: h.routines,
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'skipped' }),
          syncRemoveStructure: async (id) => {
            if (id === 'prov-remove-fails') throw new Error('disk write failed')
            removedIds.push(id)
            return true
          },
        },
        listProjects: () => [],
        onProviderRemoved: async (id) => {
          cleanedIds.push(id)
          if (id === 'prov-cleanup-fails') throw new Error('terminal restore failed')
        },
        log,
      })

      const res3 = await isolatedBridge.applyChanges({
        providerDeletes: ['prov-cleanup-fails', 'prov-remove-fails', 'prov-ok'],
      })
      expect(removedIds).toEqual(['prov-cleanup-fails', 'prov-ok'])
      expect(cleanedIds).toEqual(['prov-cleanup-fails', 'prov-ok'])
      expect(res3.warnings.some((w) => w.includes('prov-cleanup-fails'))).toBe(true)
      expect(res3.warnings.some((w) => w.includes('prov-remove-fails'))).toBe(true)
      expect(res3.outcomes?.providerDeletes).toEqual([
        { status: 'applied' },
        { status: 'failed', reason: 'disk write failed' },
        { status: 'applied' },
      ])
    } finally {
      await h.dispose()
    }
  })

  it('reports per-item delete outcomes across all host-managed domains (#7775)', async () => {
    const h = await createTestHarness()
    try {
      const projDir = path.join(h.userDataPath, 'proj-alpha')
      await mkdir(projDir, { recursive: true })
      const memoryDeletesCalled: Array<{ scope: unknown; id: string }> = []
      const bridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => [],
          syncUpsert: async () => ({ status: 'skipped' }),
          syncRemove: async (id) => {
            if (id === 'kettu:uninstall-warn') {
              return { removed: false, warning: 'plugin uninstall locked' }
            }
            if (id === 'kettu:uninstall-throw') {
              throw new Error('plugin store IO error')
            }
            if (id === 'kettu:not-installed') {
              return { removed: false }
            }
            return { removed: true }
          },
        },
        marketSkills: {
          exportCustomSkillsForSync: async () => [],
          syncUpsertCustomSkill: async () => {
            throw new Error('unused')
          },
          syncDeleteCustomSkill: async (id) => {
            if (id === 'local:skill-fail') throw new Error('EBUSY skill dir')
            return id === 'local:skill-ok'
          },
          sync: async () => {},
        },
        bots: {
          exportPersonasForSync: async () => [],
          syncUpsertPersona: async () => ({ status: 'skipped' }),
          syncDeletePersona: async (id) => {
            if (id === 'bot-fail') throw new Error('bot store locked')
            return true
          },
          hasSyncableBot: async (id) => id === 'bot-present',
        },
        routines: {
          listRawForSync: async () => [],
          syncUpsertTemplate: async () => ({ status: 'skipped' }),
          syncDeleteTemplate: async (id) => {
            if (id === 'r-fail') throw new Error('routine delete failed')
            return true
          },
        },
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'skipped' }),
          syncRemoveStructure: async (id) => {
            if (id === 'prov-fail') throw new Error('provider file locked')
            return true
          },
        },
        memory: {
          list: async () => [],
          syncUpsert: async () => {},
          syncDelete: async (scope, id) => {
            memoryDeletesCalled.push({ scope, id })
            if (id === 'mem-fail') throw new Error('memory index write failed')
          },
          isBuiltinLayer: (layer) => layer !== 'global',
        },
        listProjects: () => [{ path: projDir, name: 'proj-alpha', archivedAt: null }],
        log: () => {},
      })

      const res = await bridge.applyChanges({
        customSkillDeletes: ['local:skill-ok', 'local:skill-fail', 'local:skill-missing'],
        pluginDeletes: [
          'kettu:ok',
          'kettu:not-installed',
          'kettu:uninstall-warn',
          'kettu:uninstall-throw',
        ],
        botDeletes: ['bot-ok', 'bot-fail'],
        routineDeletes: ['r-ok', 'r-fail'],
        providerDeletes: ['prov-ok', 'prov-fail'],
        memoryDeletes: [
          { layer: 'global', id: 'mem-ext' },
          { layer: 'project', projectKey: 'unmapped-proj', id: 'mem-proj-missing' },
          { layer: 'bot', botId: 'bot-absent', id: 'mem-bot-missing' },
          { layer: 'project', projectKey: 'proj-alpha', id: 'mem-ok' },
          { layer: 'bot', botId: 'bot-present', id: 'mem-fail' },
        ],
      })

      expect(res.outcomes?.customSkillDeletes).toEqual([
        { status: 'applied' },
        { status: 'failed', reason: 'EBUSY skill dir' },
        { status: 'applied' },
      ])
      expect(res.outcomes?.pluginDeletes).toEqual([
        { status: 'applied' },
        { status: 'applied' },
        { status: 'failed', reason: 'plugin uninstall locked' },
        { status: 'failed', reason: 'plugin store IO error' },
      ])
      expect(res.outcomes?.botDeletes).toEqual([
        { status: 'applied' },
        { status: 'failed', reason: 'bot store locked' },
      ])
      expect(res.outcomes?.routineDeletes).toEqual([
        { status: 'applied' },
        { status: 'failed', reason: 'routine delete failed' },
      ])
      expect(res.outcomes?.providerDeletes).toEqual([
        { status: 'applied' },
        { status: 'failed', reason: 'provider file locked' },
      ])
      expect(res.outcomes?.memoryDeletes).toEqual([
        { status: 'deferred', reason: 'external_memory_backend' },
        { status: 'deferred', reason: 'unmapped_project' },
        { status: 'deferred', reason: 'unmapped_bot' },
        { status: 'applied' },
        { status: 'failed', reason: 'memory index write failed' },
      ])
      expect(memoryDeletesCalled).toHaveLength(2)

      // Missing memory service reports memory_unavailable for memoryDeletes.
      const noMemBridge = new AgentHostSyncBridge({
        plugins: h.plugins,
        marketSkills: h.marketSkills,
        bots: h.bots,
        routines: h.routines,
        providers: h.providers,
        listProjects: () => [],
      })
      const noMemRes = await noMemBridge.applyChanges({
        memoryDeletes: [{ layer: 'global', id: 'mem-1' }],
      })
      expect(noMemRes.outcomes?.memoryDeletes).toEqual([
        { status: 'failed', reason: 'memory_unavailable' },
      ])
    } finally {
      await h.dispose()
    }
  })

  it('keeps globally pinned projects out of encrypted pin sync in both directions while syncing computer pins and unpins', async () => {
    const devA = await createTestHarness({
      projects: [
        {
          path: '/Users/alice/work/app',
          name: 'app',
          missing: false,
          lastOpenedAt: 2000,
          pinnedAt: 5000,
          pinScope: 'sidebar',
        },
        {
          path: '/Users/alice/work/local-pin',
          name: 'local-pin',
          missing: false,
          lastOpenedAt: 1500,
          pinnedAt: 4000,
        },
        {
          path: '/Users/alice/work/unpinned',
          name: 'unpinned',
          missing: false,
          lastOpenedAt: 1000,
          pinnedAt: null,
        },
      ],
    })
    const devB = await createTestHarness({
      projects: [
        {
          path: '/srv/bob/app',
          name: 'app',
          missing: false,
          lastOpenedAt: 2000,
          pinnedAt: 3000,
        },
        {
          path: '/srv/bob/local-pin',
          name: 'local-pin',
          missing: false,
          lastOpenedAt: 1500,
        },
        {
          path: '/srv/bob/unpinned',
          name: 'unpinned',
          missing: false,
          lastOpenedAt: 1000,
          pinnedAt: 2500,
        },
      ],
    })
    try {
      // Sending: globally pinned project omits pinnedAt and never sends pinScope; computer-pinned
      // and unpinned projects still travel via pinnedAt.
      const snapA = await devA.bridge.readSnapshot()
      const metasA = snapA.projectMetas ?? []
      const appMeta = metasA.find((m) => m.name === 'app')
      expect(appMeta).toBeDefined()
      expect(appMeta?.pinnedAt).toBeUndefined()
      expect('pinScope' in (appMeta ?? {})).toBe(false)
      expect(metasA.find((m) => m.name === 'local-pin')?.pinnedAt).toBe(4000)
      expect(metasA.find((m) => m.name === 'unpinned')?.pinnedAt).toBeNull()

      // Applying devA's snapshot onto devB preserves devB's own pin on `app` (since pinnedAt was
      // omitted), pins `local-pin` on devB's computer, and unpins `unpinned` on devB.
      const appliedB = await devB.bridge.applyChanges({ projectMetaUpserts: metasA })
      expect(appliedB.outcomes?.projectMetaUpserts).toEqual([
        { status: 'applied' },
        { status: 'applied' },
        { status: 'applied' },
      ])
      expect(devB.projects.find((p) => p.name === 'app')?.pinnedAt).toBe(3000)
      expect(devB.projects.find((p) => p.name === 'app')?.pinScope).toBeUndefined()
      expect(devB.projects.find((p) => p.name === 'local-pin')?.pinnedAt).toBe(4000)
      expect(devB.projects.find((p) => p.name === 'local-pin')?.pinScope).toBeUndefined()
      expect(devB.projects.find((p) => p.name === 'unpinned')?.pinnedAt).toBeUndefined()

      // Receiving onto a globally pinned project (`devA/app`) ignores incoming pinnedAt whether it
      // carries a timestamp from an older computer or null, while still applying non-pin metadata.
      const appKey = appMeta!.key
      const appliedA1 = await devA.bridge.applyChanges({
        projectMetaUpserts: [
          { kind: 'project_meta', key: appKey, name: 'app-renamed', pinnedAt: 9999 },
        ],
      })
      expect(appliedA1.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
      expect(devA.projects.find((p) => p.path === '/Users/alice/work/app')).toMatchObject({
        name: 'app-renamed',
        pinnedAt: 5000,
        pinScope: 'sidebar',
      })

      const appliedA2 = await devA.bridge.applyChanges({
        projectMetaUpserts: [
          { kind: 'project_meta', key: appKey, name: 'app-renamed-2', pinnedAt: null },
        ],
      })
      expect(appliedA2.outcomes?.projectMetaUpserts).toEqual([{ status: 'applied' }])
      expect(devA.projects.find((p) => p.path === '/Users/alice/work/app')).toMatchObject({
        name: 'app-renamed-2',
        pinnedAt: 5000,
        pinScope: 'sidebar',
      })
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('marks optional.modelProviders unavailable when providers.json is unread or incomplete', async () => {
    const stubDeps = {
      plugins: {
        listForSync: async () => [],
        syncUpsert: async () => ({ status: 'skipped' as const }),
        syncRemove: async () => ({ removed: false }),
      },
      marketSkills: {
        exportCustomSkillsForSync: async () => [],
        syncUpsertCustomSkill: async () => {
          throw new Error('unused')
        },
        syncDeleteCustomSkill: async () => false,
        sync: async () => {},
      },
      bots: {
        exportPersonasForSync: async () => [],
        syncUpsertPersona: async () => ({ status: 'skipped' as const }),
        syncDeletePersona: async () => false,
      },
      routines: {
        listRawForSync: async () => [],
        syncUpsertTemplate: async () => ({ status: 'skipped' as const }),
        syncDeleteTemplate: async () => false,
      },
      listProjects: () => [],
      log: () => {},
    }

    const unreadBridge = new AgentHostSyncBridge({
      ...stubDeps,
      providers: {
        list: () => [],
        isUnread: true,
        listComplete: false,
        syncUpsertStructure: async () => ({ status: 'skipped' }),
        syncRemoveStructure: async () => false,
      },
    })
    expect((await unreadBridge.readSnapshot()).unavailableScopes).toContain(
      'optional.modelProviders',
    )

    // Corrupt providers.json backed up successfully is writable (isUnread === false) yet
    // incomplete (listComplete === false), so sync still treats modelProviders as unavailable.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-corrupt-prov-'))
    try {
      await mkdir(path.join(dir, 'state'), { recursive: true })
      await writeFile(path.join(dir, 'state', 'providers.json'), '{"version":1,"providers":[')
      const library = new ProviderLibrary({
        userDataPath: dir,
        saveSecretKey: async () => {},
        canUseDownloadService: () => false,
        readRetryMs: [],
      })
      await library.load()
      expect(library.isUnread).toBe(false)
      expect(library.listComplete).toBe(false)

      const incompleteBridge = new AgentHostSyncBridge({
        ...stubDeps,
        providers: library,
      })
      expect((await incompleteBridge.readSnapshot()).unavailableScopes).toContain(
        'optional.modelProviders',
      )
      library.stop()
      await library.flush()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
