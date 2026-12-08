// agent-host 同步桥接与 5 域真实 Store 单元测试：
// 覆盖 plugins、skills.custom、optional.bots、optional.routines、optional.providers 的
// 真实读取、安全应用、删除同步、广播事件与单模块故障降级隔离。

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent, Project, SessionSummary } from '@shared/agent-host'
import { DEFAULT_BOT_LIMITS, type BotRemoteAnswer } from '@shared/bots'
import type {
  HostSyncBotPersonaItem,
  HostSyncCustomSkillItem,
  HostSyncModelProviderItem,
  HostSyncPluginItem,
  HostSyncRoutineItem,
} from '@shared/config-sync-bridge'
import type { CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { applyListEdit, DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BotManager, type BotSessionBridge } from './bots/manager'
import { MarketSkillsService, skillFolder, skillsCatalogFile } from './marketplace/skills'
import { PluginsService } from './plugins/service'
import { emptyPluginsFile, type PluginsFile } from './plugins/store'
import { ProviderLibrary } from './providers/library'
import { RoutinesManager } from './routines/manager'
import { routinesFile } from './storage'
import { AgentHostSyncBridge } from './sync-bridge'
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
      summary: () => null,
    },
    agents: {
      limits: () => [],
      modelOption: () => undefined,
      readLimits: async () => {},
      name: (id) => id,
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
  providers.setSecretKeys(providerKeys)
  providers.onChange(() => {
    providerChangedCalls.push(Date.now())
  })

  const bridge = new AgentHostSyncBridge({
    plugins,
    marketSkills,
    bots,
    routines,
    providers,
    listProjects: () => projects,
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
    marketSkills,
    plugins,
    bots,
    routines,
    providers,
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

      // 删除同步移除对应模板 Bot 并广播 bot.removed
      await h.bridge.applyChanges({ botDeletes: ['bot-remotetpl1'] })
      expect(await getBotOrNull(h.bots, 'bot-remotetpl1')).toBeNull()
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
})
