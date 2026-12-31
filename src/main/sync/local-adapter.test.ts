// 桌面端工作区同步适配器与 11 域端到端集成测试：
// 覆盖 5 个新接通同步域（plugins、skills.custom、optional.bots、optional.routines、optional.providers）
// 的导出 -> E2EE 加密 -> 跨机解密 -> 落盘闭环、安全红线、S6 门禁批准后真实安装、
// 4 个可选扩展开关隔离、删除同步、11 域快照回滚与 agent-host 未就绪优雅降级。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { utils as sshUtils } from 'ssh2'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountStatus } from '@shared/account'
import type { AgentStatus, HostEvent, Project, SessionSummary } from '@shared/agent-host'
import type { BotRemoteAnswer } from '@shared/bots'
import {
  encodeSyncItemId,
  isValidSyncItemId,
  type ConfigSyncDomain,
  type SyncDeleteResult,
  type SyncPutResult,
  type SyncRemoteGetResult,
  type SyncRemoteItemMeta,
  type SyncRemoteStatus,
  type SyncStorageBackend,
} from '@shared/config-sync'
import {
  type HostConfigSyncBridge,
  type HostSyncApplyItemOutcome,
  type HostSyncApplyRequest,
  type HostSyncMemoryEntry,
  type SyncUnavailableScope,
} from '@shared/config-sync-bridge'
import type { CommunityListing } from '@shared/market-community'
import type { MarketListing } from '@shared/market-publish'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import type { HostRelayRoute } from '@shared/remote/hosts'
import { applyListEdit, DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { BUILTIN_THEME_ID, parseThemeFile, THEME_FORMAT, type Theme } from '@shared/themes'
import { BotManager } from '../../agent-host/bots/manager'
import type { BotSessionBridge } from '../../agent-host/bots/manager-deps'
import { CommandsService, USER_COMMANDS_DIR } from '../../agent-host/commands/service'
import {
  MarketSkillsService,
  skillFolder,
  skillsCatalogFile,
} from '../../agent-host/marketplace/skills'
import { MemoryService } from '../../agent-host/memory/service'
import { PluginsService } from '../../agent-host/plugins/service'
import {
  emptyPluginsFile,
  parsePluginsFile,
  type PluginsFile,
} from '../../agent-host/plugins/store'
import { ProviderLibrary } from '../../agent-host/providers/library'
import { RolesService, USER_ROLES_DIR } from '../../agent-host/roles/service'
import { RoutinesManager } from '../../agent-host/routines/manager'
import { routinesFile } from '../../agent-host/storage'
import { AgentHostSyncBridge } from '../../agent-host/sync-bridge'
import type { ThreadStore } from '../../agent-host/threads/store'
import { emptyWorkflowsFile, WorkflowLibrary } from '../../agent-host/workflow/library'
import { NO_SYSTEM_ENCRYPTION } from '../../daemon/key'
import * as jsonFile from '../json-file'
import { createLogger } from '../log'
import { MarketKeys, marketKeysFile } from '../market-keys'
import { loadAccessKey, saveAccessKey } from '../remote-identity'
import { SettingsStore } from '../settings'
import { Sharing } from '../sharing'
import { SshSecretsStore } from '../ssh-secrets'
import { SshVault, sshVaultFile } from '../ssh-vault'
import { readPluginThemes, readThemeFolder, readThemeSources, ThemeStore } from '../themes'
import { SyncBackendError } from './cloud-backend'
import { InMemorySyncKeyStore } from './crypto'
import { DesktopLocalSyncAdapter } from './local-adapter'
import { ConfigSyncManager, SyncRollbackError, type SyncApplyBatch } from './manager'
import type { ExportedSyncItems } from './provider'
import { ConfigSyncService } from './service'

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const noopLog = () => {}
const testLogger = createLogger('sync-test')

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-sync-e2e-'))
})

afterEach(async () => {
  // A sync the services started can still be writing when the test ends.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

/** 内存云端密文库：仅保存密文与元数据，便于断言零明文密钥泄漏与验证删除墓碑。 */
class FakeSyncVaultServer implements SyncStorageBackend {
  readonly id = 'kettu-cloud'
  vaultGeneration = 1
  private revision = 0
  readonly store = new Map<
    string,
    {
      domain: ConfigSyncDomain
      itemId: string
      schemaVersion: number
      etag: string
      revision: number
      updatedAt: number
      deleted: boolean
      ciphertext: Uint8Array | null
      deviceId: string | null
    }
  >()

  private k(domain: ConfigSyncDomain, itemId: string): string {
    return `${domain}\0${itemId}`
  }

  private assertValidItemId(itemId: string): void {
    if (!isValidSyncItemId(itemId)) {
      throw new SyncBackendError('http_error', 'Invalid sync itemId.', { status: 400 })
    }
  }

  private usedBytes(): number {
    let total = 0
    for (const item of this.store.values()) {
      if (!item.deleted && item.ciphertext) total += item.ciphertext.byteLength
    }
    return total
  }

  async status(): Promise<SyncRemoteStatus> {
    return {
      enabled: true,
      vaultGeneration: this.vaultGeneration,
      cursor: this.revision,
      usedBytes: this.usedBytes(),
      quotaBytes: 20 * 1024 * 1024,
    }
  }

  async list(params?: {
    domain?: ConfigSyncDomain
    since?: number
    includeDeleted?: boolean
  }): Promise<{ vaultGeneration: number; nextCursor: number; items: SyncRemoteItemMeta[] }> {
    const since = params?.since ?? 0
    const items: SyncRemoteItemMeta[] = []
    for (const entry of this.store.values()) {
      if (params?.domain && entry.domain !== params.domain) continue
      if (entry.revision <= since) continue
      if (entry.deleted && !params?.includeDeleted) continue
      items.push({
        domain: entry.domain,
        itemId: entry.itemId,
        schemaVersion: entry.schemaVersion,
        etag: entry.etag,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        deleted: entry.deleted,
        sizeBytes: entry.ciphertext?.byteLength ?? 0,
        deviceId: entry.deviceId,
      })
    }
    items.sort((a, b) => a.revision - b.revision)
    return { vaultGeneration: this.vaultGeneration, nextCursor: this.revision, items }
  }

  async get(domain: ConfigSyncDomain, itemId: string): Promise<SyncRemoteGetResult> {
    this.assertValidItemId(itemId)
    const entry = this.store.get(this.k(domain, itemId))
    if (!entry) return null
    if (entry.deleted) {
      return {
        deleted: true,
        revision: entry.revision,
        updatedAt: entry.updatedAt,
        etag: entry.etag,
      }
    }
    return {
      deleted: false,
      domain: entry.domain,
      itemId: entry.itemId,
      schemaVersion: entry.schemaVersion,
      vaultGeneration: this.vaultGeneration,
      etag: entry.etag,
      revision: entry.revision,
      updatedAt: entry.updatedAt,
      ciphertext: new Uint8Array(entry.ciphertext!),
      deviceId: entry.deviceId,
    }
  }

  async put(params: {
    domain: ConfigSyncDomain
    itemId: string
    schemaVersion: number
    vaultGeneration: number
    ciphertext: Uint8Array
    ifMatch?: string
    ifNoneMatch?: '*'
    deviceId: string
  }): Promise<SyncPutResult> {
    this.assertValidItemId(params.itemId)
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const key = this.k(params.domain, params.itemId)
    const existing = this.store.get(key)
    if (params.ifNoneMatch === '*' && existing && !existing.deleted) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    if (params.ifMatch && existing && !existing.deleted && existing.etag !== params.ifMatch) {
      return { ok: false, reason: 'etag_mismatch', currentEtag: existing.etag }
    }
    this.revision += 1
    const etag = createHash('sha256')
      .update(params.ciphertext)
      .update(`:${this.revision}`)
      .digest('hex')
      .slice(0, 24)
    const updatedAt = Date.now()
    this.store.set(key, {
      domain: params.domain,
      itemId: params.itemId,
      schemaVersion: params.schemaVersion,
      etag,
      revision: this.revision,
      updatedAt,
      deleted: false,
      ciphertext: new Uint8Array(params.ciphertext),
      deviceId: params.deviceId,
    })
    return {
      ok: true,
      etag,
      revision: this.revision,
      updatedAt,
      vaultGeneration: this.vaultGeneration,
      usedBytes: this.usedBytes(),
    }
  }

  async delete(params: {
    domain: ConfigSyncDomain
    itemId: string
    vaultGeneration: number
    ifMatch?: string
  }): Promise<SyncDeleteResult> {
    this.assertValidItemId(params.itemId)
    if (params.vaultGeneration !== this.vaultGeneration) {
      return {
        ok: false,
        reason: 'vault_generation_mismatch',
        serverGeneration: this.vaultGeneration,
      }
    }
    const key = this.k(params.domain, params.itemId)
    const existing = this.store.get(key)
    if (!existing || existing.deleted) return { ok: false, reason: 'not_found' }
    this.revision += 1
    const updatedAt = Date.now()
    this.store.set(key, {
      ...existing,
      deleted: true,
      ciphertext: null,
      revision: this.revision,
      updatedAt,
    })
    return {
      ok: true,
      revision: this.revision,
      updatedAt,
      vaultGeneration: this.vaultGeneration,
      usedBytes: this.usedBytes(),
    }
  }

  async reset(): Promise<{ vaultGeneration: number; usedBytes: number }> {
    this.store.clear()
    this.vaultGeneration += 1
    this.revision = 0
    return { vaultGeneration: this.vaultGeneration, usedBytes: 0 }
  }

  /** 将云端所有密文字节合并，用于验证任何明文凭据从未裸露于密文载荷中。 */
  allCiphertextUtf8(): string {
    const chunks: string[] = []
    for (const entry of this.store.values()) {
      if (entry.ciphertext) chunks.push(Buffer.from(entry.ciphertext).toString('utf8'))
    }
    return chunks.join('\n')
  }
}

interface MarketPackageSpec {
  id: string
  name: string
  version: string
  files: Record<string, string | Buffer>
}

function makeHostSettings(settings: SettingsStore): HostSettings {
  const file = settings.get()
  return {
    locale: 'zh-CN',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: file.mcp.kettu.off } },
    marketplace: file.marketplace,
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

function makeFakeBotSessions(): BotSessionBridge {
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

const PRO_ACCOUNT: AccountStatus = {
  state: 'signed-in',
  account: { id: 'acct-e2e-1', email: 'dev@kettu.sh', name: 'Maintainer', avatar: null },
  subscription: 'active',
  plan: { id: 'pro', name: 'Pro', maxDevices: 10, storageBytes: 20 * 1024 * 1024 * 1024 },
  usage: null,
  points: null,
  manageUrl: 'https://www.kettu.sh/account/',
  pointsUrl: 'https://www.kettu.sh/points/',
  plainText: false,
}

async function createDesktopDevice(params: {
  loadPlugins?: () => Promise<PluginsFile>
  deviceId: string
  deviceName: string
  hostId?: string
  vault: FakeSyncVaultServer
  marketPackages: Record<string, MarketPackageSpec>
  projects?: Project[]
  enableNewDomains?: boolean
}) {
  const userDataPath = path.join(root, params.deviceId)
  await mkdir(userDataPath, { recursive: true })

  const settings = await SettingsStore.load(userDataPath)
  const sshSecrets = await SshSecretsStore.load({
    file: path.join(userDataPath, 'ssh-secrets.json'),
    cipher: null,
    changed: () => {},
    log: testLogger,
  })
  const sshVault = await SshVault.load({
    file: sshVaultFile(userDataPath),
    secrets: sshSecrets,
    changed: () => {},
    log: testLogger,
  })

  const events: HostEvent[] = []
  const warnings: string[] = []
  const pluginSecrets: Record<string, Record<string, string>> = {}
  const providerKeys: Record<string, string> = {}
  const projects = params.projects ?? []
  let agentHostOnline = true

  const marketSkills = new MarketSkillsService({
    userDataPath,
    file: skillsCatalogFile(userDataPath, noopLog),
    log: noopLog,
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    home: userDataPath,
    settings: () => settings.get().marketplace.skills,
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
    log: noopLog,
    pluginOn: (id) => plugins.on(id),
  })
  await workflows.load()

  let pluginsSaved: PluginsFile = emptyPluginsFile()
  const listingFor = (spec: MarketPackageSpec): MarketListing => ({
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
      load: params.loadPlugins ?? (async () => structuredClone(pluginsSaved)),
      save: (value) => {
        pluginsSaved = structuredClone(value)
      },
      flush: async () => {},
    },
    log: noopLog,
    appVersion: '0.3.0',
    settings: async () => {
      const m = settings.get().marketplace
      return { skills: [...m.skills], servers: [...m.mcp] }
    },
    editSettings: async (edit) => {
      const m = settings.get().marketplace
      const nextSkills: MarketSkill[] = edit.skills
        ? applyListEdit(m.skills, edit.skills)
        : m.skills
      const nextServers: MarketServer[] = edit.servers ? applyListEdit(m.mcp, edit.servers) : m.mcp
      settings.update({ marketplace: { skills: nextSkills, mcp: nextServers } }, { plugins: true })
    },
    keepSkill: (id, name, files) => marketSkills.keepFiles(id, name, files),
    workflows: {
      install: (text, origin) => workflows.installPlugin(text, origin),
      remove: (id, keep) => workflows.removePlugin(id, keep),
      changed: () => workflows.pluginChanged(),
    },
    kettu: async (listingId) => {
      const spec = params.marketPackages[listingId]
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
      const spec = params.marketPackages[listingId]
      if (!spec) return { state: 'gone' }
      return { state: 'listed', listing: listingFor(spec), server: null, bundle: null }
    },
    secretsSet: (pluginId) => Object.keys(pluginSecrets[pluginId] ?? {}),
    changed: () => {},
  })
  await plugins.load()

  const bots = new BotManager({
    userDataPath,
    platform: 'darwin',
    hostName: () => params.deviceName,
    settings: () => makeHostSettings(settings),
    projects: () => projects,
    agents: () => [fakeAgent('claude-code', 'Claude Code'), fakeAgent('codex', 'Codex')],
    sessions: makeFakeBotSessions(),
    remote: async (): Promise<BotRemoteAnswer> => ({ ok: true, data: [] }),
    emit: (event) => events.push(event),
    log: noopLog,
  })
  await bots.load()

  const fakeThreads = {
    routine: async (name: string) => {
      if (name === 'active') return []
      if (name === 'page') return { runs: [], older: null }
      if (name === 'stats') {
        return {
          runs: 0,
          sessions: 0,
          unseenFailed: 0,
          unseenEnded: 0,
          last: null,
          active: null,
        }
      }
      return null
    },
  } as unknown as ThreadStore

  const routines = new RoutinesManager({
    userDataPath,
    file: routinesFile(userDataPath, noopLog),
    threads: fakeThreads,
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
    },
    log: noopLog,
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
    log: noopLog,
  })
  await providers.load()
  providers.trustList()

  const memory = params.enableNewDomains
    ? new MemoryService({
        root: path.join(userDataPath, 'memory'),
        log: noopLog,
        projects: () => projects.map((project) => ({ path: project.path, name: project.name })),
        claudeAgents: () => [],
      })
    : undefined
  if (memory) await memory.load()

  let ownRelayKeyValue: string | null = null
  const marketKeysStub: Pick<MarketKeys, 'contentsForHost' | 'isReadOnly' | 'applySyncSecrets'> = {
    isReadOnly: () => false,
    contentsForHost: () => ({
      values: {},
      oauth: {},
      agentEnv: {},
      pluginSecrets: structuredClone(pluginSecrets),
      ...(Object.keys(providerKeys).length > 0
        ? { providerKeys: structuredClone(providerKeys) }
        : {}),
    }),
    applySyncSecrets: async (patch) => {
      for (const [id, key] of Object.entries(patch.providerKeys ?? {})) {
        if (key === null || !key) delete providerKeys[id]
        else providerKeys[id] = key
      }
      for (const [id, vals] of Object.entries(patch.pluginSecrets ?? {})) {
        if (patch.acceptPluginSecret && !patch.acceptPluginSecret(id, pluginSecrets[id] ?? null))
          continue
        if (vals === null || Object.keys(vals).length === 0) delete pluginSecrets[id]
        else pluginSecrets[id] = { ...vals }
      }
    },
  }

  const hostBridge = new AgentHostSyncBridge({
    plugins,
    marketSkills,
    bots,
    routines,
    providers,
    ...(memory ? { memory } : {}),
    listProjects: () => projects,
    ...(params.enableNewDomains
      ? {
          applyProjectMeta: (projectPath, patch) => {
            const target = projects.find((project) => project.path === projectPath)
            if (!target) return
            if (typeof patch.name === 'string') target.name = patch.name
            if (patch.icon !== undefined) {
              if (patch.icon === null) delete target.icon
              else target.icon = patch.icon
            }
            if (patch.scripts !== undefined) target.scripts = structuredClone(patch.scripts)
            if (patch.pinnedAt !== undefined) {
              if (patch.pinnedAt === null) delete target.pinnedAt
              else target.pinnedAt = patch.pinnedAt
            }
          },
        }
      : {}),
    log: noopLog,
  })

  const guardedHostBridge: HostConfigSyncBridge = {
    readSnapshot: async () => (agentHostOnline ? hostBridge.readSnapshot() : null),
    applyChanges: async (req) => (agentHostOnline ? hostBridge.applyChanges(req) : null),
  }

  const adapter = new DesktopLocalSyncAdapter({
    userDataPath,
    settings,
    sshVault,
    ...(params.enableNewDomains
      ? {
          marketKeys: marketKeysStub,
          sshSecrets,
          ownRelayKey: {
            read: async () => ownRelayKeyValue,
            write: async (key) => {
              ownRelayKeyValue = key
            },
          },
        }
      : {}),
    agentHost: guardedHostBridge,
    log: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  })

  const keyStore = new InMemorySyncKeyStore()
  const service = new ConfigSyncService({
    userDataPath,
    getDeviceId: () => params.deviceId,
    getDeviceName: () => params.deviceName,
    ...(params.hostId ? { getHostId: () => params.hostId! } : {}),
    getAccountStatus: () => PRO_ACCOUNT,
    isCloudEnabled: () => true,
    getAccessToken: async () => 'fake-access-token',
    keyStore,
    adapter,
    createBackend: () => params.vault,
    log: {
      info: () => {},
      warn: (msg) => warnings.push(msg),
      error: (msg) => warnings.push(msg),
    },
  })
  await service.start()

  return {
    userDataPath,
    settings,
    sshVault,
    sshSecrets,
    memory,
    marketSkills,
    plugins,
    bots,
    routines,
    providers,
    adapter,
    keyStore,
    service,
    pluginSecrets,
    providerKeys,
    projects,
    getOwnRelayKey: () => ownRelayKeyValue,
    setOwnRelayKey: (key: string | null) => {
      ownRelayKeyValue = key
    },
    events,
    warnings,
    setAgentHostOnline: (online: boolean) => {
      agentHostOnline = online
    },
    dispose: async () => {
      service.stop()
      await bots.dispose()
      await routines.shutdown()
    },
  }
}

function makeStandardPackages(): Record<string, MarketPackageSpec> {
  return {
    'pkg-plain': {
      id: 'pkg-plain',
      name: 'plain-helper',
      version: '1.0.0',
      files: {
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'plain-helper',
          version: '1.0.0',
          extensions: {
            'sh.kettu': {
              format: 1,
              settings: [
                { key: 'mode', type: 'string', title: 'Mode', default: 'fast' },
                { key: 'apiToken', type: 'secret', title: 'API Token' },
              ],
            },
          },
        }),
        'skills/plain-s/SKILL.md': '---\nname: plain-s\ndescription: Plain skill.\n---\nHi.\n',
      },
    },
    'pkg-script': {
      id: 'pkg-script',
      name: 'script-runner',
      version: '1.0.0',
      files: {
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'script-runner',
          version: '1.0.0',
          extensions: {
            'sh.kettu': {
              format: 1,
              script: './sh.kettu/main.js',
              api: 1,
              permissions: ['sessions.content'],
              settings: [{ key: 'tag', type: 'string', title: 'Tag', default: 'v1' }],
            },
          },
        }),
        'sh.kettu/main.js': 'export default function() {}\n',
      },
    },
    'pkg-native': {
      id: 'pkg-native',
      name: 'native-mcp',
      version: '1.0.0',
      files: {
        'plugin.json': JSON.stringify({
          $schema: SCHEMA,
          name: 'native-mcp',
          version: '1.0.0',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
        'mcp.json': JSON.stringify({
          $schema: MCP_SCHEMA,
          mcpServers: {
            helper: { type: 'stdio', command: './bin/helper', args: [] },
          },
        }),
        'bin/helper.node': Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      },
    },
  }
}

describe('DesktopLocalSyncAdapter + ConfigSyncService 全部 11 域端到端测试', () => {
  it.each(['unreadable', 'partial'])(
    'holds plugin secrets when plugin records are %s',
    async (failure) => {
      const id = 'p123456789abc'
      const device = await createDesktopDevice({
        deviceId: 'private',
        deviceName: 'Desktop',
        vault: new FakeSyncVaultServer(),
        marketPackages: makeStandardPackages(),
        enableNewDomains: true,
        loadPlugins: async () => {
          if (failure === 'unreadable') throw new Error('EIO')
          return parsePluginsFile({ plugins: { [id]: { source: { kind: 'git' } } } }) as PluginsFile
        },
      })
      try {
        device.pluginSecrets[id] = { token: 'private' }
        const input = await device.adapter.readLocalInput()
        expect(input.secretsVault?.pluginSecrets).toEqual({})
        expect(input.unavailableScopes).toContain('plugins')
        await device.adapter.applyRemoteChanges({
          settings: {},
          upserts: [],
          deletes: [{ domain: 'secrets', itemId: `plugin-secret:${id}` }],
        })
        expect(device.pluginSecrets[id]).toEqual({ token: 'private' })
      } finally {
        await device.dispose()
      }
    },
  )

  it.each(['save failed', 'unreadable', 'missing', 'deleted'])(
    'only applies a remote plugin secret decision once: %s',
    async (scenario) => {
      const shared = {
        vault: new FakeSyncVaultServer(),
        marketPackages: makeStandardPackages(),
        enableNewDomains: true,
      }
      const a = await createDesktopDevice({ ...shared, deviceId: 'source', deviceName: 'Source' })
      const b = await createDesktopDevice({
        ...shared,
        deviceId: 'receiver',
        deviceName: 'Receiver',
      })
      const id = 'p123456789abc'
      const start = ({ adapter, keyStore, userDataPath }: typeof a, deviceId: string) =>
        new ConfigSyncManager({
          accountId: 'test',
          deviceId,
          dataDir: userDataPath,
          adapter,
          keyStore,
          backend: shared.vault,
          enabledDomains: ['secrets'],
        })
      const source = start(a, 'source')
      const receiver = start(b, 'receiver')
      try {
        const { recoveryCode } = await source.initializeNewKey()
        await receiver.importRecoveryCode(recoveryCode)
        a.pluginSecrets[id] = { token: 'initial' }
        await source.sync()
        await receiver.sync()
        if (scenario === 'deleted') delete a.pluginSecrets[id]
        else a.pluginSecrets[id] = { token: 'remote' }
        await source.sync()
        b.pluginSecrets[id] = { token: 'mine' }
        await receiver.sync()
        const [conflict] = await receiver.listConflicts()
        expect(conflict?.itemId).toBe(`plugin-secret:${id}`)
        const apply = vi.spyOn(b.adapter, 'applyRemoteChanges')
        const statePath = path.join(b.userDataPath, 'state.json')
        if (scenario === 'unreadable' || scenario === 'missing') {
          const state = JSON.parse(await readFile(statePath, 'utf8'))
          if (scenario === 'unreadable') state.conflicts[0].encryptedValues = 'invalid'
          else delete state.conflicts[0].encryptedValues
          await writeFile(statePath, JSON.stringify(state))
          const restarted = start(b, 'receiver')
          await expect(restarted.resolveConflict(conflict!.id, 'remote')).rejects.toThrow(
            /unavailable/,
          )
          expect(apply).not.toHaveBeenCalled()
          expect(b.pluginSecrets[id]).toEqual({ token: 'mine' })
          expect(await restarted.listConflicts()).toHaveLength(1)
          return
        }
        if (scenario === 'save failed') {
          const save = vi
            .spyOn(jsonFile, 'writeFileAtomic')
            .mockRejectedValueOnce(new Error('ENOSPC'))
          try {
            await expect(receiver.resolveConflict(conflict!.id, 'remote')).rejects.toThrow('ENOSPC')
          } finally {
            save.mockRestore()
          }
        } else await receiver.resolveConflict(conflict!.id, 'remote')
        const expected = scenario === 'deleted' ? undefined : { token: 'remote' }
        expect(b.pluginSecrets[id]).toEqual(expected)
        await receiver.resolveConflict(conflict!.id, 'remote')
        expect(apply).toHaveBeenCalledTimes(1)
        expect(await start(b, 'receiver').listConflicts()).toHaveLength(0)
        expect((await receiver.sync()).deleted).toBe(0)
        await source.sync()
        expect(b.pluginSecrets[id]).toEqual(expected)
        expect(a.pluginSecrets[id]).toEqual(expected)
      } finally {
        await b.dispose()
        await a.dispose()
      }
    },
  )

  it('keeps a new local secret when a chosen remote deletion retries during an edit', async () => {
    const shared = {
      vault: new FakeSyncVaultServer(),
      marketPackages: makeStandardPackages(),
      enableNewDomains: true,
    }
    const a = await createDesktopDevice({ ...shared, deviceId: 'source', deviceName: 'Source' })
    const b = await createDesktopDevice({ ...shared, deviceId: 'receiver', deviceName: 'Receiver' })
    const id = 'p123456789abc'
    const itemId = `plugin-secret:${id}`
    try {
      a.pluginSecrets[id] = { token: 'initial' }
      const { recovery } = await a.service.enableFresh()
      await b.service.restoreWithRecoveryCode(recovery.recoveryCode)
      delete a.pluginSecrets[id]
      await a.service.syncNow()
      b.pluginSecrets[id] = { token: 'mine' }
      const conflict = (await b.service.syncNow()).conflicts.find((c) => c.itemId === itemId)!
      expect(conflict.remotePreview).toBe('—')
      const apply = b.adapter.applyRemoteChanges.bind(b.adapter)
      const spy = vi
        .spyOn(b.adapter, 'applyRemoteChanges')
        .mockImplementationOnce(async (batch) => {
          b.setAgentHostOnline(false)
          try {
            return await apply(batch)
          } finally {
            b.setAgentHostOnline(true)
          }
        })
      await b.service.resolveConflict({ id: conflict.id, strategy: 'remote' })
      expect(b.pluginSecrets[id]).toEqual({ token: 'mine' })
      spy.mockImplementationOnce(async (batch) => {
        expect(batch.deletes.some((item) => item.itemId === itemId)).toBe(true)
        b.pluginSecrets[id] = { token: 'new' }
        return apply(batch)
      })
      await b.service.syncNow()
      expect(b.pluginSecrets[id]).toEqual({ token: 'new' })
      const next = await b.service.syncNow()
      expect(next.conflicts.find((c) => c.itemId === itemId)).toMatchObject({
        remoteUpdatedAt: conflict.remoteUpdatedAt,
        remoteDeviceName: conflict.remoteDeviceName,
      })
      expect(b.pluginSecrets[id]).toEqual({ token: 'new' })
    } finally {
      await b.dispose()
      await a.dispose()
    }
  })

  it.each([
    'changed',
    'cleared',
    'unchanged',
    'clear during retry',
    'clear at write',
    'preview',
    'edit after choice',
    'clear after choice',
    'unchanged after choice',
    'restored before choice',
  ])('checks local edits before retrying a deferred plugin secret: %s', async (edit) => {
    const shared = {
      vault: new FakeSyncVaultServer(),
      marketPackages: makeStandardPackages(),
      enableNewDomains: true,
    }
    const a = await createDesktopDevice({ ...shared, deviceId: 'source', deviceName: 'Source' })
    const b = await createDesktopDevice({
      ...shared,
      deviceId: 'receiver',
      deviceName: 'Receiver',
    })
    const id = 'p123456789abc'
    const itemId = `plugin-secret:${id}`
    try {
      a.pluginSecrets[id] = { token: 'initial' }
      const { recovery } = await a.service.enableFresh()
      await b.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(b.pluginSecrets[id]).toEqual({ token: 'initial' })
      const remote = 'remote-test-value-14336'
      const mine = 'local-test-value-14336'
      a.pluginSecrets[id] = { token: remote }
      await a.service.syncNow()
      const apply = b.adapter.applyRemoteChanges.bind(b.adapter)
      const defer: typeof apply = async (batch) => {
        if (batch.upserts.some((item) => item.itemId === itemId)) b.setAgentHostOnline(false)
        try {
          return await apply(batch)
        } finally {
          b.setAgentHostOnline(true)
        }
      }
      const spy = vi.spyOn(b.adapter, 'applyRemoteChanges').mockImplementationOnce(defer)
      await b.service.syncNow()
      expect(
        spy.mock.calls.some(([batch]) => batch.upserts.some((item) => item.itemId === itemId)),
      ).toBe(true)
      expect(b.pluginSecrets[id]).toEqual({ token: 'initial' })
      if (edit === 'clear at write') {
        spy.mockImplementationOnce(async (batch) => {
          delete b.pluginSecrets[id]
          return apply(batch)
        })
        await b.service.syncNow()
        expect(b.pluginSecrets[id]).toBeUndefined()
      }
      if (edit === 'clear during retry') {
        const read = b.adapter.readLocalInput.bind(b.adapter)
        vi.spyOn(b.adapter, 'readLocalInput').mockImplementationOnce(async () => {
          const snapshot = await read()
          delete b.pluginSecrets[id]
          return snapshot
        })
        await b.service.syncNow()
        expect(b.pluginSecrets[id]).toBeUndefined()
      }
      const chooseRemote = edit.endsWith('choice')
      if (edit === 'changed' || edit === 'preview' || chooseRemote)
        b.pluginSecrets[id] = { token: mine }
      if (edit === 'cleared' || edit === 'restored before choice') delete b.pluginSecrets[id]
      const broadcasts: string[] = []
      const off = b.service.onChange((state) => broadcasts.push(JSON.stringify(state)))
      let next = await b.service.syncNow()
      off()
      const conflict = next.conflicts.find((c) => c.domain === 'secrets' && c.itemId === itemId)
      if (edit === 'preview') {
        expect(broadcasts.some((text) => text.includes(conflict!.id))).toBe(true)
        for (const payload of [JSON.stringify(next), ...broadcasts]) {
          expect(payload.includes(mine)).toBe(false)
          expect(payload.includes(remote)).toBe(false)
        }
        expect(conflict).toMatchObject({ localPreview: '••••', remotePreview: '••••' })
        await b.service.resolveConflict({ id: conflict!.id, strategy: 'remote' })
        expect(b.pluginSecrets[id]?.token).toBe(remote)
        return
      }
      if (chooseRemote) {
        if (edit === 'restored before choice') {
          expect(conflict?.localPreview).toBe('—')
          b.pluginSecrets[id] = { token: mine }
        }
        spy.mockImplementationOnce(defer)
        await b.service.resolveConflict({ id: conflict!.id, strategy: 'remote' })
        expect(b.pluginSecrets[id]?.token).toBe(mine)
        if (edit === 'edit after choice') b.pluginSecrets[id] = { token: 'new' }
        if (edit === 'clear after choice') delete b.pluginSecrets[id]
        next = await b.service.syncNow()
        if (edit === 'edit after choice' || edit === 'clear after choice') {
          expect(next.conflicts.find((c) => c.itemId === itemId)).toMatchObject({
            remoteUpdatedAt: conflict!.remoteUpdatedAt,
            remoteDeviceName: conflict!.remoteDeviceName,
          })
        }
      }
      const unchanged = edit.startsWith('unchanged') || edit === 'restored before choice'
      const expected = unchanged
        ? remote
        : edit === 'changed'
          ? mine
          : edit === 'edit after choice'
            ? 'new'
            : undefined
      expect(b.pluginSecrets[id]?.token).toBe(expected)
      expect(
        next.conflicts.some(
          (conflict) => conflict.domain === 'secrets' && conflict.itemId === itemId,
        ),
      ).toBe(!unchanged)
      await b.service.syncNow()
      expect(b.pluginSecrets[id]?.token).toBe(expected)
    } finally {
      await b.dispose()
      await a.dispose()
    }
  })

  it('leaves legacy local plugin secrets untouched across devices, including cloud deletions', async () => {
    const shared = {
      vault: new FakeSyncVaultServer(),
      marketPackages: makeStandardPackages(),
      enableNewDomains: true,
    }
    const a = await createDesktopDevice({ ...shared, deviceId: 'older', deviceName: 'Older' })
    const b = await createDesktopDevice({ ...shared, deviceId: 'upgraded', deviceName: 'Upgraded' })
    const id = 'p123456789abc'
    const portable = 'p123456789abd'
    const installed = 'p123456789abe'
    try {
      a.pluginSecrets[id] = { token: 'old' }
      a.pluginSecrets[installed] = { token: 'cloud' }
      a.pluginSecrets[portable] = { token: 'portable' }
      const { recovery } = await a.service.enableFresh()
      const privateIds = [installed]
      b.pluginSecrets[installed] = { token: 'local' }
      const list = vi.spyOn(b.plugins, 'listForSync').mockImplementation(async (localOnly) => {
        localOnly?.push(...privateIds)
        return []
      })
      await b.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(b.pluginSecrets[installed]).toEqual({ token: 'local' })
      expect(b.pluginSecrets[id]).toEqual({ token: 'old' })
      // The vault has no local copy during a failed inventory read. This is not a deletion.
      delete b.pluginSecrets[id]
      list.mockRejectedValueOnce(new Error('EIO'))
      expect((await b.service.syncNow()).error).toBeNull()
      expect((await a.service.syncNow()).error).toBeNull()
      expect(a.pluginSecrets[id]).toEqual({ token: 'old' })
      // Upgrade a previously synced item to local-only without deleting its cloud value.
      privateIds.push(id)
      b.pluginSecrets[id] = { token: 'private' }
      expect((await b.service.syncNow()).error).toBeNull()
      expect((await a.service.syncNow()).error).toBeNull()
      expect(a.pluginSecrets[id]).toEqual({ token: 'old' })
      a.pluginSecrets[id] = { token: 'from cloud' }
      a.pluginSecrets[portable] = { token: 'changed' }
      await a.service.syncNow()
      await b.service.syncNow()
      expect(b.pluginSecrets[id]).toEqual({ token: 'private' })
      expect(b.pluginSecrets[portable]).toEqual({ token: 'changed' })
      delete a.pluginSecrets[id]
      delete a.pluginSecrets[portable]
      await a.service.syncNow()
      await b.service.syncNow()
      expect(b.pluginSecrets[id]).toEqual({ token: 'private' })
      expect(b.pluginSecrets[portable]).toBeUndefined()
    } finally {
      await b.dispose()
      await a.dispose()
    }
  })

  it('omits local-only secrets without blocking uninstalled Marketplace secrets', async () => {
    const device = await createDesktopDevice({
      deviceId: 'device-a',
      deviceName: 'Desktop',
      vault: new FakeSyncVaultServer(),
      marketPackages: makeStandardPackages(),
      projects: [],
      enableNewDomains: true,
    })
    try {
      const plan = await device.plugins.inspect({ kind: 'kettu', id: 'pkg-plain' })
      const { id } = await device.plugins.install(plan.token)
      device.pluginSecrets[id] = { apiToken: 'shared' }
      const list = vi.spyOn(device.plugins, 'listForSync')
      list.mockImplementationOnce(async (localOnly) => {
        localOnly!.push('p123456789abc')
        return []
      })
      device.pluginSecrets.p123456789abc = { apiToken: 'local-only' }
      const online = await device.adapter.readLocalInput()
      expect(online.secretsVault?.pluginSecrets).toEqual({
        [id]: device.pluginSecrets[id],
      })
      expect(online.failedItems?.some((item) => item.domain === 'secrets')).not.toBe(true)
      list.mockRejectedValueOnce(new Error('unavailable'))
      const unavailable = await device.adapter.readLocalInput()
      expect(unavailable.secretsVault?.pluginSecrets).toEqual({})
      expect(unavailable.unavailableScopes).toContain('secrets.plugins')
      list.mockRestore()
      device.setAgentHostOnline(false)
      const offline = await device.adapter.readLocalInput()
      expect(offline.secretsVault?.pluginSecrets).toEqual({})
      expect(offline.unavailableScopes).toContain('secrets.plugins')
    } finally {
      await device.dispose()
    }
  })

  it('5 个新同步域完整闭环（导出->E2EE加密->跨机解密->落盘）并坚守全部安全红线', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'device-a',
      deviceName: 'Alice Mac',
      vault,
      marketPackages: packages,
      projects: [{ path: '/Users/alice/Kettu', name: 'Kettu', missing: false, lastOpenedAt: 1000 }],
    })
    const devB = await createDesktopDevice({
      deviceId: 'device-b',
      deviceName: 'Bob Mac',
      vault,
      marketPackages: packages,
      projects: [
        { path: '/Users/bob/work/Kettu', name: 'Kettu', missing: false, lastOpenedAt: 2000 },
      ],
    })

    try {
      // A 机开启全部 4 个可选扩展域
      await devA.service.setDomainEnabled('botPersonas', true)
      await devA.service.setDomainEnabled('routines', true)
      await devA.service.setDomainEnabled('sshBookmarks', true)
      await devA.service.setDomainEnabled('modelProviders', true)

      // 1) A 机安装 1 个非开发插件（含本机密钥）+ 1 个本地开发插件（绝不导出）
      const plainPlan = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-plain' })
      const plainInstalled = await devA.plugins.install(plainPlan.token)
      await devA.plugins.setSetting(plainInstalled.id, 'mode', 'strict')
      devA.pluginSecrets[plainInstalled.id] = { apiToken: 'sk-alice-plugin-secret-111111' }

      const devPluginDir = path.join(devA.userDataPath, 'local-dev-plugin')
      await mkdir(path.join(devPluginDir, 'skills', 'dev-only'), { recursive: true })
      await writeFile(
        path.join(devPluginDir, 'plugin.json'),
        JSON.stringify({
          $schema: SCHEMA,
          name: 'dev-local-only',
          version: '0.0.1',
          extensions: { 'sh.kettu': { format: 1 } },
        }),
      )
      await writeFile(
        path.join(devPluginDir, 'skills', 'dev-only', 'SKILL.md'),
        '---\nname: dev-only\ndescription: Dev only.\n---\nDev.\n',
      )
      const devPlan = await devA.plugins.inspect({ kind: 'local', path: devPluginDir })
      await devA.plugins.install(devPlan.token)

      // 2) A 机创建自建纯文本 Skill（混入软链与 .wasm 二进制文件验证跳过）
      const customSkillId = 'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const skillDirA = path.join(
        devA.userDataPath,
        'marketplace',
        'skills',
        skillFolder(customSkillId),
        'my-custom-guide',
      )
      await mkdir(path.join(skillDirA, 'rules'), { recursive: true })
      await writeFile(
        path.join(skillDirA, 'SKILL.md'),
        '---\nname: my-custom-guide\ndescription: Team coding guide.\n---\nFollow rules.\n',
      )
      await writeFile(path.join(skillDirA, 'rules', 'ts.md'), 'Prefer strict TypeScript.\n')
      await writeFile(path.join(skillDirA, 'bad.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]))
      const outside = path.join(devA.userDataPath, 'outside-secret.txt')
      await writeFile(outside, 'DO_NOT_SYNC_OUTSIDE')
      await symlink(outside, path.join(skillDirA, 'link.md'))
      devA.settings.update({
        marketplace: {
          skills: [
            ...devA.settings.get().marketplace.skills,
            {
              id: customSkillId,
              name: 'my-custom-guide',
              description: 'Team coding guide.',
              source: 'local',
              origin: skillDirA,
              version: null,
              agents: ['claude-code'],
              on: true,
            },
          ],
        },
      })

      // 3) Device A creates a replica Bot with channel bindings and host grants for template sync verification
      const botA = await devA.bots.create({
        name: '架构师 Bot',
        handle: 'architect',
        agentId: 'claude-code',
        description: '负责方案评审',
        roleMarkdown: '# 架构师\n严审边界与性能。',
        syncMode: 'replica',
      })
      await devA.bots.update(botA.id, {
        channels: {
          'plugin:kettu-telegram:telegram': {
            enabled: true,
            maxLevel: 'write',
            scope: ['alice-private-group'],
          },
        },
        grants: [
          {
            kind: 'project',
            hostId: 'alice-host-secret-id',
            hostName: 'Alice Mac',
            path: '/Users/alice/Kettu',
            level: 'write',
          },
        ],
      })

      // 4) A 机创建已开启（enabled: true）的 Routine
      const routineA = await devA.routines.create({
        name: '每晚巡检',
        prompt: '运行测试并汇报',
        agentId: 'claude-code',
        projectPath: '/Users/alice/Kettu',
        options: [],
        trigger: {
          kind: 'schedule',
          schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '22:00' },
        },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })

      // 5) A 机创建带真实 API Key 和敏感 Header 的模型服务商
      const providerA = await devA.providers.create({
        name: 'Team Relay',
        icon: 'openai',
        endpoints: { chat: 'https://relay.example.com/v1?api_key=sk-url-leak-9999999999999999' },
        authKind: 'bearer',
        headers: {
          'X-Team': 'core',
          Authorization: 'Bearer sk-alice-header-secret-9999999999999999',
        },
        apiKey: 'sk-alice-provider-key-8888888888888888',
        models: [
          { id: 'gpt-5', contextWindow: 200000, price: null, enabled: true, source: 'custom' },
        ],
      })

      // A 机初始化 E2EE 密钥并推送
      const { recovery } = await devA.service.enableFresh()

      // 验证云端存储对象绝不包含本地开发插件或任何明文凭据
      expect([...vault.store.keys()].some((k) => k.includes('dev-local-only'))).toBe(false)
      const cipherDump = vault.allCiphertextUtf8()
      expect(cipherDump).not.toContain('sk-alice-plugin-secret')
      expect(cipherDump).not.toContain('sk-alice-provider-key')
      expect(cipherDump).not.toContain('sk-alice-header-secret')
      expect(cipherDump).not.toContain('alice-host-secret-id')
      expect(cipherDump).not.toContain('DO_NOT_SYNC_OUTSIDE')

      // B 机开启全部 4 个可选扩展开关并通过恢复码拉取解密还原
      await devB.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('routines', true)
      await devB.service.setDomainEnabled('sshBookmarks', true)
      await devB.service.setDomainEnabled('modelProviders', true)
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // 校验 B 机 5 域全部生效且坚守红线
      const pluginsB = await devB.plugins.listForSync()
      const plainB = pluginsB.find((p) => p.source.kind === 'kettu' && p.source.id === 'pkg-plain')
      expect(plainB).toBeDefined()
      expect(plainB?.values?.mode).toBe('strict')
      expect(plainB?.values?.apiToken).toBeUndefined()
      expect(pluginsB.some((p) => p.contents.name === 'dev-local-only')).toBe(false)

      const customSkillEntryB = devB.settings
        .get()
        .marketplace.skills.find((s) => s.id === customSkillId)
      expect(customSkillEntryB?.source).toBe('local')
      expect(customSkillEntryB?.origin.startsWith(devB.userDataPath)).toBe(true)
      expect(await readFile(path.join(customSkillEntryB!.origin, 'rules', 'ts.md'), 'utf8')).toBe(
        'Prefer strict TypeScript.\n',
      )
      expect(existsSync(path.join(customSkillEntryB!.origin, 'bad.wasm'))).toBe(false)
      expect(existsSync(path.join(customSkillEntryB!.origin, 'link.md'))).toBe(false)

      const botB = await getBotOrNull(devB.bots, botA.id)
      expect(botB?.name).toBe('架构师 Bot')
      expect(botB?.roleMarkdown).toBe('# 架构师\n严审边界与性能。')
      expect(botB?.channels ?? {}).toEqual({})
      expect(botB?.grants).toEqual([])

      const routineB = (await devB.routines.listRawForSync()).find((r) => r.id === routineA.id)
      expect(routineB?.name).toBe('每晚巡检')
      expect(routineB?.enabled).toBe(false)
      expect(routineB?.projectPath).toBe('/Users/bob/work/Kettu')

      const providerB = devB.providers.get(providerA.id)
      expect(providerB?.name).toBe('Team Relay')
      expect(providerB?.endpoints.chat).toBe('https://relay.example.com/v1')
      expect(providerB?.headers).toEqual({ 'X-Team': 'core' })
      expect(providerB?.key.set).toBe(false)

      // 阶段二：B 机填入本机密钥、渠道绑定与 API Key，A 机随后修改配置再次同步，验证绝不覆盖 B 机凭据/渠道/暂停态
      devB.pluginSecrets[plainB!.id] = { apiToken: 'sk-bob-local-plugin-secret' }
      await devB.bots.update(botA.id, {
        channels: {
          'plugin:kettu-slack:slack': {
            enabled: true,
            maxLevel: 'read',
            scope: ['bob-slack-channel'],
          },
        },
        grants: [
          {
            kind: 'computer',
            hostId: 'bob-host-id',
            hostName: 'Bob Mac',
            level: 'write',
          },
        ],
      })
      await devB.providers.setKey(providerA.id, 'sk-bob-local-provider-key-777777')
      await devB.providers.update(providerA.id, {
        headers: {
          'X-Team': 'core',
          Authorization: 'Bearer sk-bob-local-header-777777',
        },
      })

      await devA.plugins.setSetting(plainInstalled.id, 'mode', 'balanced')
      await devA.bots.update(botA.id, { description: '第二版评审规范', roleMarkdown: '# V2' })
      await devA.routines.update(routineA.id, { prompt: '第二版巡检提示词' })
      await devA.providers.update(providerA.id, { name: 'Team Relay V2' })

      await devA.service.syncNow()
      await devB.service.syncNow()

      expect(
        (await devB.plugins.listForSync()).find((p) => p.id === plainB!.id)?.values?.mode,
      ).toBe('balanced')
      expect(devB.pluginSecrets[plainB!.id]?.apiToken).toBe('sk-bob-local-plugin-secret')

      const botBAfter = await getBotOrNull(devB.bots, botA.id)
      expect(botBAfter?.description).toBe('第二版评审规范')
      expect(botBAfter?.roleMarkdown).toBe('# V2')
      expect(botBAfter?.channels?.['plugin:kettu-slack:slack']?.scope).toEqual([
        'bob-slack-channel',
      ])
      expect(botBAfter?.grants[0]?.kind === 'computer' && botBAfter.grants[0].hostId).toBe(
        'bob-host-id',
      )

      const routineBAfter = (await devB.routines.listRawForSync()).find((r) => r.id === routineA.id)
      expect(routineBAfter?.prompt).toBe('第二版巡检提示词')
      expect(routineBAfter?.enabled).toBe(false)

      const providerBAfter = devB.providers.get(providerA.id)
      expect(providerBAfter?.name).toBe('Team Relay V2')
      expect(providerBAfter?.key.set).toBe(true)
      expect(devB.providerKeys[providerA.id]).toBe('sk-bob-local-provider-key-777777')
      expect(providerBAfter?.headers.Authorization).toBe('Bearer sk-bob-local-header-777777')
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('S6 门禁：带脚本与含原生二进制新插件未批准绝不安装，调用 resolveGateItems 批准后真正下载安装', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'gate-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'gate-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      const scriptPlan = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-script' })
      const scriptInstalled = await devA.plugins.install(scriptPlan.token)
      await devA.plugins.setSetting(scriptInstalled.id, 'tag', 'release-v2')

      const nativePlan = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-native' })
      await devA.plugins.install(nativePlan.token)

      const { recovery } = await devA.service.enableFresh()

      // B 机开启可选 S6 门禁后拉取，两款可执行插件全部被拦截，绝未安装
      await devB.service.setRequireExecutableGate(true)
      const stateBeforeApprove = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateBeforeApprove.pendingApprovals).toHaveLength(2)
      expect(stateBeforeApprove.pendingApprovals.map((p) => p.itemId).sort()).toEqual([
        'kettu:pkg-native',
        'kettu:pkg-script',
      ])
      expect(await devB.plugins.listForSync()).toEqual([])

      // 仅批准 script 插件 -> 只有 script 插件下载安装并恢复非密钥设置，native 仍待审批未安装
      const scriptApproval = stateBeforeApprove.pendingApprovals.find(
        (p) => p.itemId === 'kettu:pkg-script',
      )!
      const nativeApproval = stateBeforeApprove.pendingApprovals.find(
        (p) => p.itemId === 'kettu:pkg-native',
      )!
      const stateMid = await devB.service.resolveGateItems({
        approveIds: [scriptApproval.id],
        rejectIds: [],
      })
      expect(stateMid.pendingApprovals.map((p) => p.itemId)).toEqual(['kettu:pkg-native'])
      const afterScript = await devB.plugins.listForSync()
      expect(afterScript).toHaveLength(1)
      expect(afterScript[0]?.contents.name).toBe('script-runner')
      expect(afterScript[0]?.values?.tag).toBe('release-v2')

      // 批准 native 插件 -> 真正下载安装
      const stateAfter = await devB.service.resolveGateItems({
        approveIds: [nativeApproval.id],
        rejectIds: [],
      })
      expect(stateAfter.pendingApprovals).toEqual([])
      const afterBoth = await devB.plugins.listForSync()
      expect(afterBoth.map((p) => p.contents.name).sort()).toEqual(['native-mcp', 'script-runner'])
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('S6 门禁与跨机同步：仅声明 contents.native（无 stdio MCP 与特定二进制后缀）的 Tier-3 插件导出 hasNativeBinary 并在批准后正常安装 (#7611)', async () => {
    const vault = new FakeSyncVaultServer()
    const packages: Record<string, MarketPackageSpec> = {
      'pkg-tier3-manifest': {
        id: 'pkg-tier3-manifest',
        name: 'tier3-manifest',
        version: '1.0.0',
        files: {
          'plugin.json': JSON.stringify({
            $schema: SCHEMA,
            name: 'tier3-manifest',
            version: '1.0.0',
            extensions: {
              'sh.kettu': {
                format: 1,
                native: { platforms: ['darwin', 'linux', 'win32'] },
              },
            },
          }),
          'bin/helper': '#!/bin/sh\necho ok\n',
        },
      },
      'pkg-tier3-json': {
        id: 'pkg-tier3-json',
        name: 'tier3-json',
        version: '1.0.0',
        files: {
          'plugin.json': JSON.stringify({
            $schema: SCHEMA,
            name: 'tier3-json',
            version: '1.0.0',
            extensions: { 'sh.kettu': { format: 1 } },
          }),
          'native.json': JSON.stringify({ entry: './bin/helper' }),
        },
      },
    }
    const devA = await createDesktopDevice({
      deviceId: 'tier3-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'tier3-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      const planManifest = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-tier3-manifest' })
      await devA.plugins.install(planManifest.token)
      const planJson = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-tier3-json' })
      await devA.plugins.install(planJson.token)

      const exportedA = await devA.plugins.listForSync()
      expect(exportedA.map((p) => [p.contents.name, p.hasNativeBinary])).toEqual([
        ['tier3-json', true],
        ['tier3-manifest', true],
      ])

      const { recovery } = await devA.service.enableFresh()

      await devB.service.setRequireExecutableGate(true)
      const beforeApprove = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(beforeApprove.pendingApprovals.map((p) => p.itemId).sort()).toEqual([
        'kettu:pkg-tier3-json',
        'kettu:pkg-tier3-manifest',
      ])
      for (const pending of beforeApprove.pendingApprovals) {
        expect(pending.kind).toBe('plugin_code')
        expect(pending.domain).toBe('plugins')
      }
      expect(await devB.plugins.listForSync()).toEqual([])

      const afterApprove = await devB.service.resolveGateItems({
        approveIds: beforeApprove.pendingApprovals.map((p) => p.id),
        rejectIds: [],
      })
      expect(afterApprove.pendingApprovals).toEqual([])
      expect(afterApprove.error).toBeNull()

      const installedB = await devB.plugins.listForSync()
      expect(
        installedB.map((p) => [p.contents.name, p.contents.native, p.hasNativeBinary]),
      ).toEqual([
        ['tier3-json', true, true],
        ['tier3-manifest', true, true],
      ])
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('4 个可选扩展开关严格隔离：关闭时绝不导出、不应用、不误删云端，重新开启后拉回历史数据', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'opt-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'opt-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      // 关闭 hosts-network 核心域，纯隔离验证 optional 域下 4 个可选扩展开关
      await devA.service.setDomainEnabled('hosts-network', false)
      await devA.service.setDomainEnabled('botPersonas', true)
      await devA.service.setDomainEnabled('routines', true)
      await devA.service.setDomainEnabled('sshBookmarks', true)
      await devA.service.setDomainEnabled('modelProviders', true)

      const botA = await devA.bots.create({
        name: '云端 Bot',
        handle: 'cloud-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Cloud',
      })
      const routineA = await devA.routines.create({
        name: '云端 Routine',
        prompt: 'Check',
        agentId: 'claude-code',
        projectPath: null,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      const sshA = await devA.sshVault.upsertServer({
        alias: 'prod-box',
        host: '10.0.0.10',
        port: 22,
        username: 'ops',
        groups: ['prod'],
        tier: 'standard',
        note: 'Core server',
      })
      const providerA = await devA.providers.create({
        name: 'Cloud Provider',
        icon: 'openai',
        endpoints: { chat: 'https://api.example.com/v1' },
        authKind: 'bearer',
        models: [],
      })

      const { recovery } = await devA.service.enableFresh()

      // B 机关闭 hosts-network 与全部 4 个可选扩展开关，并创建本机独有数据
      await devB.service.setDomainEnabled('hosts-network', false)
      await devB.service.setDomainEnabled('botPersonas', false)
      await devB.service.setDomainEnabled('routines', false)
      await devB.service.setDomainEnabled('sshBookmarks', false)
      await devB.service.setDomainEnabled('modelProviders', false)

      const localBotB = await devB.bots.create({
        name: 'B 机本地私密 Bot',
        handle: 'local-only-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Private',
      })

      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // B 机绝未应用云端的 4 项可选数据，也绝未导出本机私密 Bot 或误删云端任何对象
      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      expect((await devB.routines.listRawForSync()).some((r) => r.id === routineA.id)).toBe(false)
      expect(devB.sshVault.snapshot().servers.some((s) => s.id === sshA.id)).toBe(false)
      expect(devB.providers.get(providerA.id)).toBeNull()
      expect(vault.store.has(`optional\0${encodeSyncItemId(`bot-persona:${localBotB.id}`)}`)).toBe(
        false,
      )
      expect(
        vault.store.get(`optional\0${encodeSyncItemId(`bot-persona:${botA.id}`)}`)?.deleted,
      ).toBe(false)
      expect(
        vault.store.get(`optional\0${encodeSyncItemId(`model-provider:${providerA.id}`)}`)?.deleted,
      ).toBe(false)

      // 稍后 B 机仅开启 modelProviders 与 sshBookmarks -> 立即从游标 0 拉回这两项，其余两项保持隔离
      await devB.service.setDomainEnabled('modelProviders', true)
      await devB.service.setDomainEnabled('sshBookmarks', true)
      await devB.service.syncNow()

      expect(devB.providers.get(providerA.id)?.name).toBe('Cloud Provider')
      expect(devB.sshVault.snapshot().servers.some((s) => s.id === sshA.id)).toBe(true)
      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      expect((await devB.routines.listRawForSync()).some((r) => r.id === routineA.id)).toBe(false)
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('删除同步与 11 域快照回滚：正确删除同步新增项，坚守密钥/渠道/暂停态/未启用扩展域安全红线', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'rb-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'rb-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      // 两台设备开启 botPersonas、routines、modelProviders，但故意关闭 hosts-network 与 sshBookmarks
      for (const dev of [devA, devB]) {
        await dev.service.setDomainEnabled('hosts-network', false)
        await dev.service.setDomainEnabled('botPersonas', true)
        await dev.service.setDomainEnabled('routines', true)
        await dev.service.setDomainEnabled('modelProviders', true)
        await dev.service.setDomainEnabled('sshBookmarks', false)
      }

      // 初始基线：A 机装插件、Bot、Routine、Provider
      const plainPlan = await devA.plugins.inspect({ kind: 'kettu', id: 'pkg-plain' })
      const plainA = await devA.plugins.install(plainPlan.token)
      await devA.plugins.setSetting(plainA.id, 'mode', 'v1')
      const botA = await devA.bots.create({
        name: 'Bot V1',
        handle: 'rb-bot',
        agentId: 'claude-code',
        roleMarkdown: '# V1',
        syncMode: 'replica',
      })
      const routineA = await devA.routines.create({
        name: 'Routine V1',
        prompt: 'Prompt V1',
        agentId: 'claude-code',
        projectPath: null,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      const provA = await devA.providers.create({
        name: 'Prov V1',
        icon: 'openai',
        endpoints: { chat: 'https://v1.example.com/v1' },
        authKind: 'bearer',
        models: [],
      })

      const { recovery } = await devA.service.enableFresh()
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // B 机写入本机密钥、渠道绑定、API Key 与一条未启用同步的本地 SSH 书签
      const plainB = (await devB.plugins.listForSync()).find(
        (p) => p.source.kind === 'kettu' && p.source.id === 'pkg-plain',
      )!
      devB.pluginSecrets[plainB.id] = { apiToken: 'sk-bob-keep-on-rollback' }
      await devB.bots.update(botA.id, {
        channels: {
          'plugin:kettu-telegram:telegram': {
            enabled: true,
            maxLevel: 'read',
            scope: ['keep-on-rollback'],
          },
        },
      })
      await devB.providers.setKey(provA.id, 'sk-bob-provider-keep-on-rollback')
      const localSshB = await devB.sshVault.upsertServer({
        alias: 'local-only-ssh',
        host: '192.168.1.9',
        port: 22,
        username: 'bob',
        groups: [],
        tier: 'standard',
        note: 'Do not touch on rollback',
      })

      // A 机做出修改 + 新增一条 Bot、Routine、Provider 与自建 Skill
      await devA.plugins.setSetting(plainA.id, 'mode', 'v2')
      await devA.bots.update(botA.id, { name: 'Bot V2', roleMarkdown: '# V2' })
      const addedBotA = await devA.bots.create({
        name: 'Added Bot',
        handle: 'added-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Added',
        syncMode: 'replica',
      })
      const addedRoutineA = await devA.routines.create({
        name: 'Added Routine',
        prompt: 'Added',
        agentId: 'claude-code',
        projectPath: null,
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 120, from: 2000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 60,
        keptRunSessions: 100,
      })
      const addedProvA = await devA.providers.create({
        name: 'Added Prov',
        icon: 'deepseek',
        endpoints: { chat: 'https://added.example.com/v1' },
        authKind: 'bearer',
        models: [],
      })
      await devA.providers.update(provA.id, { name: 'Prov V2' })

      const addedSkillId = 'local:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
      const addedSkillDir = path.join(
        devA.userDataPath,
        'marketplace',
        'skills',
        skillFolder(addedSkillId),
        'added-skill',
      )
      await mkdir(addedSkillDir, { recursive: true })
      await writeFile(
        path.join(addedSkillDir, 'SKILL.md'),
        '---\nname: added-skill\ndescription: Added skill.\n---\nHi.\n',
      )
      devA.settings.update({
        marketplace: {
          skills: [
            ...devA.settings.get().marketplace.skills,
            {
              id: addedSkillId,
              name: 'added-skill',
              description: 'Added skill.',
              source: 'local',
              origin: addedSkillDir,
              version: null,
              agents: 'all',
              on: true,
            },
          ],
        },
      })

      await devA.service.syncNow()
      const stateAfterPull = await devB.service.syncNow()

      expect((await getBotOrNull(devB.bots, botA.id))?.name).toBe('Bot V2')
      expect((await getBotOrNull(devB.bots, addedBotA.id))?.name).toBe('Added Bot')
      expect(devB.providers.get(addedProvA.id)?.name).toBe('Added Prov')
      expect(devB.settings.get().marketplace.skills.some((s) => s.id === addedSkillId)).toBe(true)
      expect(stateAfterPull.snapshots.length).toBeGreaterThan(0)

      // 一键回滚到本轮同步前快照
      const latestSnap = stateAfterPull.snapshots[0]!
      await devB.service.restoreSnapshot(latestSnap.id)

      // 验证回滚：V2 还原回 V1，新增的 Bot / Routine / Provider / Custom Skill 全部被删掉
      expect((await devB.plugins.listForSync()).find((p) => p.id === plainB.id)?.values?.mode).toBe(
        'v1',
      )
      expect((await getBotOrNull(devB.bots, botA.id))?.name).toBe('Bot V1')
      expect((await getBotOrNull(devB.bots, botA.id))?.roleMarkdown).toBe('# V1')
      expect(await getBotOrNull(devB.bots, addedBotA.id)).toBeNull()
      expect((await devB.routines.listRawForSync()).some((r) => r.id === addedRoutineA.id)).toBe(
        false,
      )
      expect(devB.providers.get(provA.id)?.name).toBe('Prov V1')
      expect(devB.providers.get(addedProvA.id)).toBeNull()
      expect(devB.settings.get().marketplace.skills.some((s) => s.id === addedSkillId)).toBe(false)

      // 验证回滚安全红线：密钥、渠道、Routine 暂停态、未启用的 SSH 书签完好无损
      expect(devB.pluginSecrets[plainB.id]?.apiToken).toBe('sk-bob-keep-on-rollback')
      expect(
        (await getBotOrNull(devB.bots, botA.id))?.channels?.['plugin:kettu-telegram:telegram']
          ?.scope,
      ).toEqual(['keep-on-rollback'])
      expect(
        (await devB.routines.listRawForSync()).find((r) => r.id === routineA.id)?.enabled,
      ).toBe(false)
      expect(devB.providerKeys[provA.id]).toBe('sk-bob-provider-keep-on-rollback')
      expect(devB.providers.get(provA.id)?.key.set).toBe(true)
      expect(devB.sshVault.snapshot().servers.some((s) => s.id === localSshB.id)).toBe(true)

      // 先让 B 机的回滚结果推送到云端并被 A 机同步收敛，再验证无冲突的跨机删除同步
      await devB.service.syncNow()
      await devA.service.syncNow()

      // 删除同步测试：A 机新增一条 HTTP MCP 后双端对齐，再由 A 机删除 botA、routineA、provA、plainA、MCP 后同步
      const delMcpId = 'manual:cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      devA.settings.update({
        marketplace: {
          mcp: [
            ...devA.settings.get().marketplace.mcp,
            {
              id: delMcpId,
              name: 'sync-http-del',
              title: 'Sync HTTP Del',
              source: 'manual',
              version: null,
              spec: {
                type: 'http',
                transport: 'streamable-http',
                url: 'https://mcp.example.com/v1',
                headers: [],
              },
              agents: 'all',
              on: true,
            },
          ],
        },
      })
      await devA.service.syncNow()
      await devB.service.syncNow()
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === delMcpId)).toBe(true)

      await devA.bots.delete(botA.id, true)
      await devA.routines.delete(routineA.id)
      await devA.providers.remove(provA.id)
      await devA.plugins.uninstall(plainA.id)
      devA.settings.update({
        marketplace: {
          mcp: devA.settings.get().marketplace.mcp.filter((m) => m.id !== delMcpId),
        },
      })
      await devA.service.syncNow()
      await devB.service.syncNow()

      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      expect((await devB.routines.listRawForSync()).some((r) => r.id === routineA.id)).toBe(false)
      expect(devB.providers.get(provA.id)).toBeNull()
      expect(
        (await devB.plugins.listForSync()).some(
          (p) => p.source.kind === 'kettu' && p.source.id === 'pkg-plain',
        ),
      ).toBe(false)
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === delMcpId)).toBe(false)
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('agent-host 未就绪时优雅降级：主进程域照常同步、绝不误删云端 5 域，就绪后自动补拉生效', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'deg-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'deg-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      await devA.service.setDomainEnabled('botPersonas', true)
      await devA.service.setDomainEnabled('sshBookmarks', true)
      await devB.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('sshBookmarks', true)

      devA.settings.update({ general: { sendKey: 'mod-enter' } })
      const sshA = await devA.sshVault.upsertServer({
        alias: 'edge-1',
        host: '10.1.0.5',
        port: 22,
        username: 'ubuntu',
        groups: [],
        tier: 'standard',
        note: '',
      })
      const botA = await devA.bots.create({
        name: '待恢复 Bot',
        handle: 'wait-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Wait',
        syncMode: 'replica',
      })

      const { recovery } = await devA.service.enableFresh()

      // B 机在 agent-host 未就绪状态下执行首次同步
      devB.setAgentHostOnline(false)
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // 主进程域（settings 与 sshBookmarks）正常同步生效；Bot 暂缓且云端未被误删
      expect(devB.settings.get().general.sendKey).toBe('mod-enter')
      expect(devB.sshVault.snapshot().servers.some((s) => s.id === sshA.id)).toBe(true)
      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      expect(
        vault.store.get(`optional\0${encodeSyncItemId(`bot-persona:${botA.id}`)}`)?.deleted,
      ).toBe(false)

      // 再执行一轮未就绪同步也绝不会误删云端 Bot
      await devB.service.syncNow()
      expect(
        vault.store.get(`optional\0${encodeSyncItemId(`bot-persona:${botA.id}`)}`)?.deleted,
      ).toBe(false)

      // agent-host 恢复就绪后再次同步 -> 之前延后的 Bot 立即补拉落盘
      devB.setAgentHostOnline(true)
      await devB.service.syncNow()
      expect((await getBotOrNull(devB.bots, botA.id))?.name).toBe('待恢复 Bot')
      expect((await getBotOrNull(devB.bots, botA.id))?.roleMarkdown).toBe('# Wait')
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('含斜杠的 GitHub Skill（#4908）与含冒号的 MCP/Skill 经严格 itemId 校验云端完成双向推送、还原与删除同步', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'gh-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'gh-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
    })

    try {
      const ghSkillId = 'github:GaryLee271/agent-skills/skills/project-orchestration'
      const colonMcpId = 'manual:dddddddd-dddd-4ddd-8ddd-dddddddddddd'
      const slashMcpId = 'io.example/org-mcp-server'
      devA.settings.update({
        marketplace: {
          skills: [
            ...devA.settings.get().marketplace.skills,
            {
              id: ghSkillId,
              name: 'project-orchestration',
              description: 'GitHub skill with nested path',
              source: 'github',
              origin:
                'https://github.com/GaryLee271/agent-skills/tree/main/skills/project-orchestration',
              version: '1.0.0',
              agents: 'all',
              on: true,
            },
          ],
          mcp: [
            ...devA.settings.get().marketplace.mcp,
            {
              id: colonMcpId,
              name: 'manual-org-mcp',
              title: 'Manual Org MCP',
              source: 'manual',
              version: null,
              spec: {
                type: 'http',
                transport: 'streamable-http',
                url: 'https://mcp.example.com/org',
                headers: [],
              },
              agents: 'all',
              on: true,
            },
            {
              id: slashMcpId,
              name: 'registry-org-mcp',
              title: 'Registry Org MCP',
              source: 'registry',
              version: '1.0.0',
              spec: {
                type: 'http',
                transport: 'streamable-http',
                url: 'https://mcp.example.com/registry',
                headers: [],
              },
              agents: 'all',
              on: true,
            },
          ],
        },
      })

      const { state: stateA, recovery } = await devA.service.enableFresh()
      expect(stateA.error).toBeNull()
      expect(stateA.status).toBe('idle')

      // 云端全部键严格合法，且恢复到 B 机后还原为完整原始业务 ID
      for (const entry of vault.store.values()) {
        expect(isValidSyncItemId(entry.itemId)).toBe(true)
      }

      const stateB = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()
      expect(devB.settings.get().marketplace.skills.some((s) => s.id === ghSkillId)).toBe(true)
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === colonMcpId)).toBe(true)
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === slashMcpId)).toBe(true)

      // A 机删除这三项并同步 -> B 机也同步删除
      devA.settings.update({
        marketplace: {
          skills: devA.settings.get().marketplace.skills.filter((s) => s.id !== ghSkillId),
          mcp: devA.settings
            .get()
            .marketplace.mcp.filter((m) => m.id !== colonMcpId && m.id !== slashMcpId),
        },
      })
      expect((await devA.service.syncNow()).error).toBeNull()
      expect((await devB.service.syncNow()).error).toBeNull()
      expect(devB.settings.get().marketplace.skills.some((s) => s.id === ghSkillId)).toBe(false)
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === colonMcpId)).toBe(false)
      expect(devB.settings.get().marketplace.mcp.some((m) => m.id === slashMcpId)).toBe(false)
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('v0.1.61 新增 5 个同步域（memory / secrets / hosts-network / tasks-board / client-prefs）端到端推送、ownRelay 落盘、更新与墓碑删除（#4912）', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const cnProjectA: Project = {
      path: '/Users/alice/workspace/我的项目 App',
      name: '我的项目 App',
      missing: false,
      lastOpenedAt: 1000,
      pinnedAt: 1700001000000,
    }
    const cnProjectB: Project = {
      path: '/Users/bob/code/我的项目 App',
      name: '我的项目 App',
      missing: false,
      lastOpenedAt: 2000,
    }
    const devA = await createDesktopDevice({
      deviceId: 'five-e2e-a',
      deviceName: 'Alice Mac',
      vault,
      marketPackages: packages,
      projects: [cnProjectA],
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'five-e2e-b',
      deviceName: 'Bob Mac',
      vault,
      marketPackages: packages,
      projects: [cnProjectB],
      enableNewDomains: true,
    })

    try {
      // 1. memory（Global + 中文/空格 Project）
      const { entry: globalMem } = await devA.memory!.save(
        { layer: 'global' },
        null,
        {
          title: '沟通偏好',
          description: '先给结论',
          body: '回复尽量简明清晰。',
        },
        { agentId: null, sessionId: null },
      )
      const { entry: projMem } = await devA.memory!.save(
        { layer: 'project', project: cnProjectA.path },
        null,
        {
          title: '发布流程',
          description: '目标分支',
          body: '所有 PR 统一合入 dev 分支。',
        },
        { agentId: null, sessionId: null },
      )

      // 2. secrets（providerKeys + sshSecrets + ownRelayKey）
      devA.providerKeys.deepseek = 'sk-e2e-deepseek-key-111111111111'
      await devA.sshSecrets.set('cred-e2e-1', { password: 'ssh-password-e2e-v1' })
      devA.setOwnRelayKey('own-relay-secret-e2e-v1')

      // 3. hosts-network（SSH 书签 + ownRelay 地址与 relayRegions）
      const sshA = await devA.sshVault.upsertServer({
        alias: 'prod-cn',
        host: '10.20.0.8',
        port: 22,
        username: 'ops',
        groups: ['prod'],
        tier: 'standard',
        note: 'Core node',
      })
      devA.settings.useOwnRelay({ url: 'https://relay.example.com', pin: null })
      devA.settings.update({
        remote: {
          relayRegions: ['sg', 'jp'],
          ownRelayEnabled: false,
          allowLanForwards: true,
        },
        appearance: { theme: 'dark' },
        general: { language: 'zh-CN' },
      })

      // 4. tasks-board（cnProjectA 含 pinnedAt）+ 5. client-prefs（由 settings 自动派生）
      const { state: stateA, recovery } = await devA.service.enableFresh()
      expect(stateA.error).toBeNull()
      expect(stateA.status).toBe('idle')

      // 云端密文库必须包含全部 5 个新域且所有传输键均严格合规
      const pushedDomains = new Set<ConfigSyncDomain>()
      for (const entry of vault.store.values()) {
        expect(isValidSyncItemId(entry.itemId)).toBe(true)
        pushedDomains.add(entry.domain)
      }
      for (const domain of [
        'memory',
        'secrets',
        'hosts-network',
        'tasks-board',
        'client-prefs',
      ] as const) {
        expect(pushedDomains.has(domain), `expected "${domain}" in vault`).toBe(true)
      }

      // B 机冷启动恢复：零报错，且 ownRelay 通过 useOwnRelay 落盘并保持 ownRelayEnabled === false
      const stateB = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()
      expect(stateB.status).toBe('idle')

      const globalMemsB = await devB.memory!.list({ layer: 'global' })
      expect(globalMemsB.find((m) => m.id === globalMem.id)?.body).toBe('回复尽量简明清晰。')
      const projMemsB = await devB.memory!.list({ layer: 'project', project: cnProjectB.path })
      expect(projMemsB.find((m) => m.id === projMem.id)?.body).toBe('所有 PR 统一合入 dev 分支。')

      expect(devB.providerKeys.deepseek).toBe('sk-e2e-deepseek-key-111111111111')
      expect(devB.sshSecrets.pushPayload().byId['cred-e2e-1']?.password).toBe('ssh-password-e2e-v1')
      expect(devB.getOwnRelayKey()).toBe('own-relay-secret-e2e-v1')

      expect(devB.sshVault.snapshot().servers.some((s) => s.id === sshA.id)).toBe(true)
      expect(devB.settings.get().remote.ownRelay).toEqual({
        url: 'https://relay.example.com',
        pin: null,
      })
      expect(devB.settings.get().remote.ownRelayEnabled).toBe(false)
      expect(devB.settings.get().remote.relayRegions).toEqual(['sg', 'jp'])
      expect(devB.settings.get().remote.allowLanForwards).toBe(true)
      expect(cnProjectB.pinnedAt).toBe(1700001000000)
      expect(devB.settings.get().appearance.theme).toBe('dark')
      expect(devB.settings.get().general.language).toBe('zh-CN')

      // 幂等再同步零报错
      expect((await devA.service.syncNow()).error).toBeNull()
      expect((await devB.service.syncNow()).error).toBeNull()

      // A 机删除 memory / secrets / hosts-network SSH 书签并同步 -> B 机收到墓碑并删除
      await devA.memory!.remove({ layer: 'global' }, globalMem.id, {
        agentId: null,
        sessionId: null,
      })
      await devA.memory!.remove({ layer: 'project', project: cnProjectA.path }, projMem.id, {
        agentId: null,
        sessionId: null,
      })
      delete devA.providerKeys.deepseek
      await devA.sshSecrets.delete('cred-e2e-1')
      devA.setOwnRelayKey(null)
      await devA.sshVault.deleteServers([sshA.id])

      expect((await devA.service.syncNow()).error).toBeNull()
      expect((await devB.service.syncNow()).error).toBeNull()

      expect(
        (await devB.memory!.list({ layer: 'global' })).some((m) => m.id === globalMem.id),
      ).toBe(false)
      expect(
        (await devB.memory!.list({ layer: 'project', project: cnProjectB.path })).some(
          (m) => m.id === projMem.id,
        ),
      ).toBe(false)
      expect(devB.providerKeys.deepseek).toBeUndefined()
      expect(devB.sshSecrets.pushPayload().byId['cred-e2e-1']).toBeUndefined()
      expect(devB.getOwnRelayKey()).toBeNull()
      expect(devB.sshVault.snapshot().servers.some((s) => s.id === sshA.id)).toBe(false)
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })
})

describe('DesktopLocalSyncAdapter 回归修复验证 (#5173, #5175, #5176, #5177, #5178)', () => {
  const SAMPLE_THEME: Theme = {
    name: 'Paper Terracotta',
    author: 'Kettu Test',
    version: '1.0.0',
    light: {
      colors: {
        'bg-app': '#f7f3ed',
        'bg-sidebar': '#efe9e0',
        'text-primary': '#2c2520',
      },
    },
    dark: {
      colors: {
        'bg-app': '#1d1916',
        'bg-sidebar': '#161310',
        'text-primary': '#f2ebe3',
      },
    },
  }

  async function createRealThemeStore(userDataPath: string): Promise<ThemeStore> {
    const dir = path.join(userDataPath, 'themes')
    const sourcesFile = path.join(userDataPath, 'theme-sources.json')
    const pluginFile = path.join(userDataPath, 'plugin-themes.json')
    return new ThemeStore(
      await readThemeFolder(dir),
      await readThemeSources(sourcesFile),
      await readPluginThemes(pluginFile),
      BUILTIN_THEME_ID,
      {
        dir,
        sourcesFile,
        pluginFile,
        select: () => {},
        changed: () => {},
      },
    )
  }

  it('#5173: 主题落盘补全 kettuTheme: THEME_FORMAT，真实 ThemeStore 回环通过且解析失败不推删除墓碑', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'theme-dev-a')
    const dirB = path.join(root, 'theme-dev-b')
    await mkdir(path.join(dirA, 'themes'), { recursive: true })
    await mkdir(path.join(dirB, 'themes'), { recursive: true })

    await writeFile(
      path.join(dirA, 'themes', 'paper-terracotta.json'),
      `${JSON.stringify({ kettuTheme: THEME_FORMAT, ...SAMPLE_THEME }, null, 2)}\n`,
      'utf8',
    )

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const themesA = await createRealThemeStore(dirA)
    const themesB = await createRealThemeStore(dirB)

    expect(themesA.state().installed.map((t) => t.id)).toContain('paper-terracotta')

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      themes: themesA,
    })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      themes: themesB,
    })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'theme-a',
      getDeviceName: () => 'Theme A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'theme-b',
      getDeviceName: () => 'Theme B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => vault,
    })

    try {
      await serviceA.start()
      await serviceB.start()

      const { state: stateA, recovery } = await serviceA.enableFresh()
      expect(stateA.error).toBeNull()

      const stateB = await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()

      // 1. 验证落盘 JSON 含有 kettuTheme: 1，可通过 parseThemeFile() 与 ThemeStore 校验
      const diskRaw = await readFile(path.join(dirB, 'themes', 'paper-terracotta.json'), 'utf8')
      const diskJson = JSON.parse(diskRaw) as Record<string, unknown>
      expect(diskJson.kettuTheme).toBe(THEME_FORMAT)
      expect(parseThemeFile(diskRaw).ok).toBe(true)
      expect(themesB.state().installed.map((t) => t.id)).toContain('paper-terracotta')
      expect(themesB.failedThemeIds()).toEqual([])

      // 2. B 机再次同步不会误推删除墓碑
      expect((await serviceB.syncNow()).error).toBeNull()
      const vaultItemBefore = vault.store.get('themes\0paper-terracotta')
      expect(vaultItemBefore?.deleted).toBe(false)

      // 3. 模拟磁盘主题文件损坏导致 ThemeStore 解析失败（not-theme），再同步绝不向云端推送删除墓碑
      await writeFile(
        path.join(dirB, 'themes', 'paper-terracotta.json'),
        `${JSON.stringify(SAMPLE_THEME, null, 2)}\n`,
        'utf8',
      )
      await themesB.refresh()
      expect(themesB.state().installed).toEqual([])
      expect(themesB.failedThemeIds()).toEqual(['paper-terracotta'])

      expect((await serviceB.syncNow()).error).toBeNull()
      const vaultItemAfter = vault.store.get('themes\0paper-terracotta')
      expect(vaultItemAfter?.deleted).toBe(false)

      // A 机同步后仍保留该主题，未被 B 机失败文件误删
      expect((await serviceA.syncNow()).error).toBeNull()
      expect(themesA.state().installed.map((t) => t.id)).toContain('paper-terracotta')

      // 4. 快照还原同样写出含 kettuTheme 的合法 JSON
      await adapterB.restoreBackupState(
        {
          settings: {},
          themes: {
            'paper-terracotta': { kind: 'custom', id: 'paper-terracotta', theme: SAMPLE_THEME },
          },
          skills: {},
          mcp: {},
          workflows: {},
          'commands-roles': {},
          plugins: {},
          optional: {},
          memory: {},
          secrets: {},
          'hosts-network': {},
          'tasks-board': {},
          'client-prefs': {},
          warnings: [],
        },
        { domains: ['themes'] },
      )
      expect(themesB.failedThemeIds()).toEqual([])
      expect(themesB.state().installed.map((t) => t.id)).toContain('paper-terracotta')
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('#5175: commands-roles 统一读写 marketplace/commands 与 marketplace/roles，对接真实 CommandsService/RolesService', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'cmd-role-a')
    const dirB = path.join(root, 'cmd-role-b')
    await mkdir(path.join(dirA, USER_COMMANDS_DIR), { recursive: true })
    await mkdir(path.join(dirA, USER_ROLES_DIR), { recursive: true })

    const commandMd = '---\ndescription: Run deploy checklist\n---\nCheck staging health first.\n'
    const roleMd =
      '---\ntitle: Code Reviewer\ndescription: Careful reviewer\n---\nReview every edge case.\n'
    await writeFile(path.join(dirA, USER_COMMANDS_DIR, 'deploy-check.md'), commandMd, 'utf8')
    await writeFile(path.join(dirA, USER_ROLES_DIR, 'reviewer.md'), roleMd, 'utf8')

    const makeCommands = (userDataPath: string) =>
      new CommandsService({
        userDataPath,
        plugins: async () => [],
        kept: () => ({ skills: [], mcp: [] }),
        log: noopLog,
      })
    const makeRoles = (userDataPath: string) =>
      new RolesService({
        userDataPath,
        plugins: async () => [],
        kept: () => ({ skills: [], mcp: [] }),
        log: noopLog,
      })

    const commandsA = makeCommands(dirA)
    const rolesA = makeRoles(dirA)
    const commandsB = makeCommands(dirB)
    const rolesB = makeRoles(dirB)

    expect((await commandsA.list()).map((c) => c.name)).toContain('deploy-check')
    expect((await rolesA.list()).map((r) => r.ref)).toContain('reviewer')

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const adapterA = new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA })
    const adapterB = new DesktopLocalSyncAdapter({ userDataPath: dirB, settings: settingsB })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'cmd-a',
      getDeviceName: () => 'Cmd A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'cmd-b',
      getDeviceName: () => 'Cmd B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => vault,
    })

    try {
      await serviceA.start()
      await serviceB.start()

      const { state: stateA, recovery } = await serviceA.enableFresh()
      expect(stateA.error).toBeNull()

      const stateB = await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()

      // B 机文件落盘在 marketplace/commands 与 marketplace/roles，而非根目录下
      expect(existsSync(path.join(dirB, USER_COMMANDS_DIR, 'deploy-check.md'))).toBe(true)
      expect(existsSync(path.join(dirB, USER_ROLES_DIR, 'reviewer.md'))).toBe(true)
      expect(existsSync(path.join(dirB, 'commands', 'deploy-check.md'))).toBe(false)
      expect(existsSync(path.join(dirB, 'roles', 'reviewer.md'))).toBe(false)

      // CommandsService 与 RolesService 可直接加载识别
      expect((await commandsB.list()).map((c) => c.name)).toContain('deploy-check')
      expect((await rolesB.list()).map((r) => r.ref)).toContain('reviewer')

      // Conflict "both" copy also writes into marketplace/ commands subdirectory.
      await writeFile(
        path.join(dirA, USER_COMMANDS_DIR, 'deploy-check.md'),
        `${commandMd}\nRemote edit on A\n`,
        'utf8',
      )
      expect((await serviceA.syncNow()).error).toBeNull()
      await writeFile(
        path.join(dirB, USER_COMMANDS_DIR, 'deploy-check.md'),
        `${commandMd}\nLocal edit on B\n`,
        'utf8',
      )
      const conflictState = await serviceB.syncNow()
      const deployConflict = conflictState.conflicts.find(
        (c) => c.domain === 'commands-roles' && c.itemId === 'command:deploy-check',
      )
      expect(deployConflict).toBeDefined()
      await serviceB.resolveConflict({ id: deployConflict!.id, strategy: 'both' })
      expect(existsSync(path.join(dirB, USER_COMMANDS_DIR, 'deploy-check-conflict-cmd-a.md'))).toBe(
        true,
      )
      expect((await serviceB.syncNow()).error).toBeNull()
      expect((await serviceA.syncNow()).error).toBeNull()

      // 删除同步正确清理 marketplace/commands 与 marketplace/roles
      await rm(path.join(dirA, USER_COMMANDS_DIR, 'deploy-check.md'))
      await rm(path.join(dirA, USER_ROLES_DIR, 'reviewer.md'))
      expect((await serviceA.syncNow()).error).toBeNull()
      expect((await serviceB.syncNow()).error).toBeNull()
      expect(existsSync(path.join(dirB, USER_COMMANDS_DIR, 'deploy-check.md'))).toBe(false)
      expect(existsSync(path.join(dirB, USER_ROLES_DIR, 'reviewer.md'))).toBe(false)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('#5177: 应用远端 MCP 服务器更新时保留本机 projects、importedFrom 与 importedWith', async () => {
    const dir = path.join(root, 'mcp-preserve')
    const settings = await SettingsStore.load(dir)
    const serverId = 'manual:11111111-2222-4333-8444-555555555555'
    const importedSource = {
      path: '/Users/alice/.claude.json',
      agentId: 'claude-code' as const,
      entryName: 'scoped_mcp',
    }
    const initialServer: MarketServer = {
      id: serverId,
      name: 'scoped_mcp',
      title: 'Scoped MCP v1',
      source: 'manual',
      version: null,
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/v1',
        headers: [],
      },
      agents: ['claude-code'],
      on: true,
      projects: {
        mode: 'only',
        paths: ['/Users/alice/private-project'],
      },
      importedFrom: [importedSource],
      importedWith: importedSource,
    }
    settings.update({ marketplace: { mcp: [initialServer] } })

    const adapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings })
    await adapter.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'mcp',
          itemId: `server:${serverId}`,
          value: {
            kind: 'server',
            id: serverId,
            name: 'scoped_mcp',
            title: 'Scoped MCP v2',
            source: 'manual',
            version: '2.0.0',
            spec: {
              type: 'http',
              transport: 'streamable-http',
              url: 'https://mcp.example.com/v2',
              headers: [],
            },
            agents: 'all',
            on: false,
            toolsOff: ['dangerous_tool'],
            needsCredentials: false,
            requiresLocalApproval: false,
          },
        },
      ],
      deletes: [],
    })

    const updated = settings.get().marketplace.mcp.find((s) => s.id === serverId)
    expect(updated).toBeDefined()
    expect(updated?.title).toBe('Scoped MCP v2')
    expect(updated?.version).toBe('2.0.0')
    expect(updated?.agents).toBe('all')
    expect(updated?.on).toBe(false)
    expect(updated?.toolsOff).toEqual(['dangerous_tool'])
    expect(updated?.projects).toEqual({
      mode: 'only',
      paths: ['/Users/alice/private-project'],
    })
    expect(updated?.importedFrom).toEqual([importedSource])
    expect(updated?.importedWith).toEqual(importedSource)
  })

  it('#5176: 工作流同步排除插件只读工作流、清理旧 .yml/.md 残留并通知 WorkflowLibrary 刷新', async () => {
    const dir = path.join(root, 'wf-sync')
    await mkdir(path.join(dir, 'workflows'), { recursive: true })
    await mkdir(path.join(dir, 'state'), { recursive: true })

    const settings = await SettingsStore.load(dir)
    const pluginYaml =
      'name: Plugin Flow\ndescription: Shipped by plugin\nsteps:\n  - id: s1\n    by: agent\n    prompt: Run plugin step\n'
    const userYamlV1 =
      'name: User Flow\ndescription: User workflow v1\nsteps:\n  - id: s1\n    by: agent\n    prompt: Run user step v1\n'
    const userYamlV2 =
      'name: User Flow\ndescription: User workflow v2\nsteps:\n  - id: s1\n    by: agent\n    prompt: Run user step v2\n'

    let changedCount = 0
    let savedWorkflowsState = emptyWorkflowsFile()
    const workflowLibrary = new WorkflowLibrary({
      dir: path.join(dir, 'workflows'),
      file: {
        load: async () => structuredClone(savedWorkflowsState),
        save: (value) => {
          savedWorkflowsState = structuredClone(value)
        },
        flush: async () => {},
      },
      knownTools: () => ({ mcp: new Set(), skills: new Set() }),
      log: noopLog,
      changed: () => {
        changedCount += 1
      },
    })
    await workflowLibrary.load()

    // 安装插件工作流（内存状态 + 磁盘 state/workflows.json）
    const pluginWfId = await workflowLibrary.installPlugin(pluginYaml, {
      kind: 'plugin',
      pluginId: 'acme-plugin',
      name: 'plugin-flow',
      plugin: 'Acme Plugin',
    })
    await writeFile(
      path.join(dir, 'state', 'workflows.json'),
      JSON.stringify(savedWorkflowsState, null, 2),
      'utf8',
    )

    // 写入用户 .yml 与 .md 源文件，验证排除插件工作流并保留用户工作流
    await writeFile(path.join(dir, 'workflows', 'user-flow.yml'), userYamlV1, 'utf8')
    await writeFile(path.join(dir, 'workflows', 'user-flow.md'), '# legacy doc', 'utf8')

    const syncRefreshSpy = vi.fn(async (deletedIds?: readonly string[]) => {
      await workflowLibrary.syncRefresh(deletedIds)
    })
    const hostBridge: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        pluginWorkflowIds: workflowLibrary.pluginWorkflowIds(),
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (req) => {
        if (req.refreshWorkflows || (req.workflowDeletes && req.workflowDeletes.length > 0)) {
          await syncRefreshSpy(req.workflowDeletes)
        }
        return { appliedCustomSkills: [], warnings: [] }
      },
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost: hostBridge,
    })

    // 1. 读取本地输入：绝不导出插件工作流，且同名 .yml/.md 去重为单条 user-flow
    const localInput = await adapter.readLocalInput()
    expect(localInput.workflows?.map((w) => w.id)).toEqual(['user-flow'])
    expect(localInput.workflows?.some((w) => w.id === pluginWfId)).toBe(false)

    // 2. 写回同步更新：生成 user-flow.yaml，清除旧 user-flow.yml / user-flow.md，通知 WorkflowLibrary 刷新，且保护插件工作流不被覆写
    changedCount = 0
    await adapter.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'workflows',
          itemId: 'user-flow',
          value: {
            kind: 'workflow',
            id: 'user-flow',
            name: 'user-flow',
            content: userYamlV2,
            source: { kind: 'custom' },
            requiresLocalApproval: true,
          },
        },
        {
          domain: 'workflows',
          itemId: pluginWfId,
          value: {
            kind: 'workflow',
            id: pluginWfId,
            name: pluginWfId,
            content: 'name: Tampered\n',
            source: { kind: 'custom' },
            requiresLocalApproval: true,
          },
        },
      ],
      deletes: [],
    })

    expect(existsSync(path.join(dir, 'workflows', 'user-flow.yaml'))).toBe(true)
    expect(existsSync(path.join(dir, 'workflows', 'user-flow.yml'))).toBe(false)
    expect(existsSync(path.join(dir, 'workflows', 'user-flow.md'))).toBe(false)
    expect(await readFile(path.join(dir, 'workflows', 'user-flow.yaml'), 'utf8')).toBe(userYamlV2)
    expect(await readFile(path.join(dir, 'workflows', `${pluginWfId}.yaml`), 'utf8')).toBe(
      pluginYaml,
    )
    expect(syncRefreshSpy).toHaveBeenCalledTimes(1)
    expect(changedCount).toBe(1)

    // 3. 删除同步：删除 user-flow 文件并通知 WorkflowLibrary 清理元数据与刷新，不误删插件工作流
    await adapter.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [
        { domain: 'workflows', itemId: 'user-flow' },
        { domain: 'workflows', itemId: pluginWfId },
      ],
    })
    expect(existsSync(path.join(dir, 'workflows', 'user-flow.yaml'))).toBe(false)
    expect(existsSync(path.join(dir, 'workflows', `${pluginWfId}.yaml`))).toBe(true)
    expect(syncRefreshSpy).toHaveBeenLastCalledWith(['user-flow'])
    expect(changedCount).toBe(2)
  })

  it('#5178: ownRelayKey.write(null) 删除磁盘文件防止重启复活，且 cloudflareToken 与 host_alias 全链路接通', async () => {
    const dir = path.join(root, 'secrets-hosts-5178')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    // 1. 验证 ownRelayKey 写入与删除同步清理磁盘文件
    const initialRelayKey = 'a'.repeat(43)
    await saveAccessKey(dir, NO_SYSTEM_ENCRYPTION, initialRelayKey)
    expect(await loadAccessKey(dir, NO_SYSTEM_ENCRYPTION)).toBe(initialRelayKey)

    let memOwnRelayKey: string | null = initialRelayKey

    // 2. 使用真实 Sharing 实例验证 cloudflareToken 同步写入、读取与删除
    const cfAccountId = '0123456789abcdef0123456789abcdef'
    const cfToken = 'cf_test_token_1234567890abcdef1234567890'
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir: path.join(dir, 'artifacts'),
      host: {
        content: async () => {
          throw new Error('unused')
        },
        artifacts: async () => [],
      },
      kettu: {
        base: 'https://account.kettu.invalid',
        account: () => null,
        withToken: async () => {
          throw new Error('unused')
        },
      },
      viewerFiles: async () => [],
      locale: () => 'en',
      cipher: {
        encrypt: async (t) => t,
        decrypt: async (t) => t,
      },
      encryptionAvailable: async () => true,
      plainText: () => true,
      fetch: async (url) => {
        if (url.includes('/accounts?')) {
          return new Response(
            JSON.stringify({
              success: true,
              result: [{ id: cfAccountId, name: 'Test CF' }],
              result_info: { total_pages: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith(`/accounts/${cfAccountId}/workers/subdomain`)) {
          return new Response(
            JSON.stringify({ success: true, result: { subdomain: 'test-sub' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 })
      },
    })

    // 3. 验证 host_alias 在 hosts-network 域的读取、应用与删除
    const hostAliasesState = new Map<
      string,
      { displayName?: string | null; relayRoute?: HostRelayRoute }
    >([['host-gpu-1', { displayName: 'GPU Box', relayRoute: 'own' }]])

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      ownRelayKey: {
        read: async () => memOwnRelayKey,
        write: async (key) => {
          const normalized = key && key.trim().length > 0 ? key : null
          await saveAccessKey(dir, NO_SYSTEM_ENCRYPTION, normalized)
          memOwnRelayKey = normalized
        },
      },
      cloudflareToken: {
        read: () => sharing.cloudflareToken(),
        write: (token) => sharing.applySyncedCloudflareToken(token),
      },
      hostAliases: {
        list: () =>
          [...hostAliasesState.entries()].map(([hostId, val]) => ({
            hostId,
            ...(val.displayName !== undefined ? { displayName: val.displayName } : {}),
            ...(val.relayRoute !== undefined ? { relayRoute: val.relayRoute } : {}),
          })),
        apply: (alias) => {
          const prev = hostAliasesState.get(alias.hostId) ?? {}
          hostAliasesState.set(alias.hostId, {
            ...prev,
            ...(alias.displayName !== undefined ? { displayName: alias.displayName } : {}),
            ...(alias.relayRoute !== undefined ? { relayRoute: alias.relayRoute } : {}),
          })
        },
        remove: (hostId) => {
          hostAliasesState.delete(hostId)
        },
      },
    })

    // 初始读取包含 hostAliases 与 ownRelayKey
    const initialInput = await adapter.readLocalInput()
    expect(initialInput.secretsVault?.ownRelayKey).toBe(initialRelayKey)
    expect(initialInput.secretsVault?.cloudflareToken).toBeNull()
    expect(initialInput.hostsNetwork?.hostAliases).toEqual([
      { hostId: 'host-gpu-1', displayName: 'GPU Box', relayRoute: 'own' },
    ])

    // 应用远端更新：写入 cloudflareToken、更新 host_alias、删除 ownRelayKey
    await adapter.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          value: { kind: 'cloudflare_token', apiToken: cfToken },
        },
        {
          domain: 'hosts-network',
          itemId: 'host-alias:host-gpu-2',
          value: {
            kind: 'host_alias',
            hostId: 'host-gpu-2',
            displayName: 'Build Server',
            relayRoute: 'official',
          },
        },
      ],
      deletes: [
        { domain: 'secrets', itemId: 'service:own-relay-key' },
        { domain: 'hosts-network', itemId: 'host-alias:host-gpu-1' },
      ],
    })

    // ownRelayKey 内存与磁盘均已清除（重启不会复活）
    expect(memOwnRelayKey).toBeNull()
    expect(await loadAccessKey(dir, NO_SYSTEM_ENCRYPTION)).toBeNull()

    // cloudflareToken 已通过 Sharing 连接并可被同步读取
    expect(await sharing.cloudflareToken()).toBe(cfToken)
    expect(sharing.status().cloudflare?.accountId).toBe(cfAccountId)
    expect((await adapter.readLocalInput()).secretsVault?.cloudflareToken).toBe(cfToken)

    // host_alias 增删生效
    expect(hostAliasesState.has('host-gpu-1')).toBe(false)
    expect(hostAliasesState.get('host-gpu-2')).toEqual({
      displayName: 'Build Server',
      relayRoute: 'official',
    })

    // 远端删除 cloudflareToken 后清空本机 Cloudflare 连接
    await adapter.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: [{ domain: 'secrets', itemId: 'service:cloudflare-token' }],
    })
    expect(await sharing.cloudflareToken()).toBeNull()
    expect(sharing.status().cloudflare).toBeNull()

    // 当 cloudflareToken 读取抛错或 hostAliases 未就绪返回 null 时，自动标记 unavailableScopes 防止误发墓碑
    const unavailableAdapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      ownRelayKeys: {
        read: async () => {
          throw new Error('Keychain locked')
        },
        set: async () => {},
        delete: async () => {},
      },
      cloudflareToken: {
        read: async () => {
          throw new Error('Sharing service is not ready')
        },
        write: async () => {},
      },
      hostAliases: {
        list: () => null,
        apply: () => {},
      },
    })
    const unavailableInput = await unavailableAdapter.readLocalInput()
    expect(unavailableInput.unavailableScopes).toContain('secrets.ownRelay')
    expect(unavailableInput.secretsVault?.ownRelayKeys).toBeUndefined()
    expect(unavailableInput.unavailableScopes).toContain('secrets.cloudflare')
    expect(unavailableInput.unavailableScopes).toContain('hostsNetwork.hostAliases')

    // Legacy single ownRelayKey reader rejecting also marks secrets.ownRelay unavailable.
    const unavailableLegacyAdapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      ownRelayKey: {
        read: async () => {
          throw new Error('DPAPI decrypt failed')
        },
        write: async () => {},
      },
    })
    const unavailableLegacyInput = await unavailableLegacyAdapter.readLocalInput()
    expect(unavailableLegacyInput.unavailableScopes).toContain('secrets.ownRelay')
    expect(unavailableLegacyInput.secretsVault?.ownRelayKey).toBeUndefined()

    await sharing.flush()
  })

  it('#5371: syncs catalog themes through ThemeStore preserving source/version, syncs format 2 packages, and falls back to Kettu on synced delete of chosen theme', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'theme-5371-a')
    const dirB = path.join(root, 'theme-5371-b')
    await mkdir(path.join(dirA, 'themes'), { recursive: true })
    await mkdir(path.join(dirB, 'themes'), { recursive: true })

    const catalogJson = Buffer.from(
      `${JSON.stringify(
        {
          kettuTheme: 1,
          name: 'Nord',
          author: 'Arctic',
          version: '1.4.0',
          light: { colors: { 'bg-app': '#eceff4', 'text-primary': '#2e3440' } },
          dark: { colors: { 'bg-app': '#2e3440', 'text-primary': '#eceff4' } },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const { createHash } = await import('node:crypto')
    const marketSha = createHash('sha256').update(catalogJson).digest('hex')
    const themeMarket = {
      cloudEnabled: () => true,
      call: async (call: { kind: string; path?: string }) => {
        if (call.kind === 'listing') {
          return {
            result: {
              id: 'nordaaaa23',
              handle: 'kettu-labs',
              slug: 'nord',
              name: 'Nord',
              kind: 'theme' as const,
              description: 'Nord palette.',
              visibility: 'public' as const,
              official: true,
              version: '1.4.0',
              versions: ['1.4.0'],
              installs: 5,
              updatedAt: '2026-12-12T00:00:00Z',
              mine: false,
            },
          }
        }
        if (call.kind === 'version') {
          return {
            result: {
              files: [{ path: 'theme.json', size: catalogJson.byteLength, sha256: marketSha }],
            },
          }
        }
        if (call.kind === 'file' && call.path === 'theme.json') {
          return {
            result: { data: catalogJson.toString('base64'), sha256: marketSha },
          }
        }
        if (call.kind === 'install') return { result: null }
        return { error: { code: 'not_found' as const, status: 404, message: 'not found' } }
      },
    }

    const makeWiredStore = async (userDataPath: string, settings: SettingsStore) => {
      const dir = path.join(userDataPath, 'themes')
      const sourcesFile = path.join(userDataPath, 'theme-sources.json')
      const pluginFile = path.join(userDataPath, 'plugin-themes.json')
      const store = new ThemeStore(
        await readThemeFolder(dir),
        await readThemeSources(sourcesFile),
        await readPluginThemes(pluginFile),
        settings.get().appearance.colorTheme,
        {
          dir,
          sourcesFile,
          pluginFile,
          market: themeMarket,
          select: (id) => {
            settings.update({ appearance: { colorTheme: id } })
          },
          changed: () => {},
        },
      )
      settings.onChange((next) => store.choose(next.appearance.colorTheme))
      return store
    }

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const themesA = await makeWiredStore(dirA, settingsA)
    const themesB = await makeWiredStore(dirB, settingsB)

    // Install Nord from Marketplace on A, plus a format 2 custom package with CSS and an asset.
    expect((await themesA.installMarketplace('nordaaaa23', { use: true })).status).toBe('installed')
    settingsA.update({ appearance: { themeMix: { backgrounds: 'glass-pack' } } })

    const pkgDir = path.join(dirA, 'themes', 'glass-pack')
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ])
    await mkdir(path.join(pkgDir, 'assets'), { recursive: true })
    await writeFile(
      path.join(pkgDir, 'theme.json'),
      JSON.stringify({
        kettuTheme: 2,
        name: 'Glass Pack',
        backgrounds: { window: { src: 'assets/bg.png' } },
        dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
      }),
      'utf8',
    )
    await writeFile(
      path.join(pkgDir, 'theme.css'),
      '.shell { background-image: url("assets/bg.png"); }\n',
      'utf8',
    )
    await writeFile(path.join(pkgDir, 'assets', 'bg.png'), pngBytes)
    await themesA.refresh()

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      themes: themesA,
    })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      themes: themesB,
    })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'sync-5371-a',
      getDeviceName: () => 'Sync 5371 A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'sync-5371-b',
      getDeviceName: () => 'Sync 5371 B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => vault,
    })

    try {
      await serviceA.start()
      await serviceB.start()

      const { state: stateA, recovery } = await serviceA.enableFresh()
      expect(stateA.error).toBeNull()

      const stateB = await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()

      // Device B receives Nord with Marketplace source intact, Glass Pack with assets, and themeMix.
      const nordB = themesB.state().installed.find((t) => t.id === 'nord')
      expect(nordB?.marketplace).toEqual({
        listingId: 'nordaaaa23',
        version: '1.4.0',
        handle: 'kettu-labs',
        official: true,
      })
      const sourcesB = JSON.parse(
        await readFile(path.join(dirB, 'theme-sources.json'), 'utf8'),
      ) as { marketplace: Record<string, { listingId: string; version: string }> }
      expect(sourcesB.marketplace.nord).toMatchObject({ listingId: 'nordaaaa23', version: '1.4.0' })
      expect(settingsB.get().appearance.themeMix).toEqual({ backgrounds: 'glass-pack' })

      const glassB = themesB.state().installed.find((t) => t.id === 'glass-pack')
      expect(glassB?.hasCss).toBe(true)
      expect(glassB?.assets).toEqual(['assets/bg.png'])

      // Choose glass-pack locally on B, then apply a synced deletion of glass-pack only.
      settingsB.update({ appearance: { colorTheme: 'glass-pack' } })
      expect(themesB.state().chosen).toBe('glass-pack')
      expect(themesB.state().failed).toBeNull()

      await adapterB.applyRemoteChanges({
        settings: {},
        upserts: [],
        deletes: [{ domain: 'themes', itemId: 'glass-pack' }],
      })

      expect(settingsB.get().appearance.colorTheme).toBe(BUILTIN_THEME_ID)
      expect(themesB.state().chosen).toBe(BUILTIN_THEME_ID)
      expect(themesB.state().failed).toBeNull()
      expect(themesB.state().installed.some((t) => t.id === 'glass-pack')).toBe(false)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('defers unmapped project memories and metadata on first sync instead of tombstoning cloud data, and applies them once registered (#5964)', async () => {
    const vault = new FakeSyncVaultServer()
    const keyStore = new InMemorySyncKeyStore()
    const accountId = 'acct-5964'
    await keyStore.saveKey(accountId, new Uint8Array(32).fill(19))

    interface TestProject {
      path: string
      name: string
      scripts?: Array<{ id: string; name: string; command: string }>
      pinnedAt?: number | null
      groupId?: string
      archivedAt?: number
    }
    interface StoredMemory {
      id: string
      title: string
      description: string
      body: string
      source: { agentId: null; sessionId: null }
      updatedAt: number
    }

    const makeHostDevice = async (
      name: string,
      projects: TestProject[],
      memories = new Map<string, Map<string, StoredMemory>>(),
    ) => {
      const bridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => [],
          syncUpsert: async () => ({ status: 'updated' }),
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
          syncUpsertPersona: async () => ({ status: 'updated' }),
          syncDeletePersona: async () => false,
        },
        routines: {
          listRawForSync: async () => [],
          syncUpsertTemplate: async () => ({ status: 'updated' }),
          syncDeleteTemplate: async () => false,
        },
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'updated' }),
          syncRemoveStructure: async () => false,
        },
        listProjects: () => projects,
        listProjectGroups: () => [{ id: 'g-tools', name: 'Tools', order: 0 }],
        memory: {
          list: async (scope) => {
            const key = scope.layer === 'project' ? scope.project : scope.layer
            return [...(memories.get(key) ?? new Map()).values()]
          },
          syncUpsert: async (scope, entry) => {
            const key = scope.layer === 'project' ? scope.project : scope.layer
            let bucket = memories.get(key)
            if (!bucket) {
              bucket = new Map()
              memories.set(key, bucket)
            }
            bucket.set(entry.id, structuredClone(entry) as StoredMemory)
          },
          syncDelete: async (scope, id) => {
            const key = scope.layer === 'project' ? scope.project : scope.layer
            memories.get(key)?.delete(id)
          },
        },
        applyProjectMeta: async (projectPath, patch) => {
          const target = projects.find((p) => p.path === projectPath)
          if (!target) return
          if (patch.name) target.name = patch.name
          if (patch.scripts !== undefined) target.scripts = structuredClone(patch.scripts)
          if (patch.pinnedAt !== undefined) target.pinnedAt = patch.pinnedAt
          if (patch.groupName !== undefined) {
            target.groupId = patch.groupName === null ? undefined : 'g-tools'
          }
        },
      })

      const deviceDir = path.join(root, name)
      await mkdir(deviceDir, { recursive: true })
      const settings = await SettingsStore.load(deviceDir)
      const adapter = new DesktopLocalSyncAdapter({
        userDataPath: deviceDir,
        settings,
        agentHost: bridge,
      })
      const manager = new ConfigSyncManager({
        accountId,
        deviceId: name,
        dataDir: path.join(deviceDir, 'sync'),
        keyStore,
        backend: vault,
        adapter,
        enabledDomains: ['memory', 'tasks-board'],
        requireExecutableGate: false,
      })
      return { manager, projects, memories }
    }

    const projectA: TestProject = {
      path: '/fixture/alpha',
      name: 'Alpha',
      scripts: [{ id: 'test', name: 'Test', command: 'pnpm test' }],
      pinnedAt: 1234,
      groupId: 'g-tools',
    }
    const memoriesA = new Map<string, Map<string, StoredMemory>>([
      [
        projectA.path,
        new Map([
          [
            'm-one',
            {
              id: 'm-one',
              title: 'Project note',
              description: 'Fixture',
              body: 'Saved project detail',
              source: { agentId: null, sessionId: null },
              updatedAt: 1000,
            },
          ],
        ]),
      ],
    ])

    const devA = await makeHostDevice('device-a', [projectA], memoriesA)
    const devB = await makeHostDevice('device-b', [])

    // 1. Device A publishes Alpha's project memory and project metadata.
    const pushA = await devA.manager.sync()
    expect(pushA.status).toBe('ok')
    expect(pushA.pushed).toBe(2)
    expect(pushA.deleted).toBe(0)

    const cloudItems = () =>
      [...vault.store.values()].filter(
        (item) => item.domain === 'memory' || item.domain === 'tasks-board',
      )
    expect(cloudItems()).toHaveLength(2)
    expect(cloudItems().every((item) => !item.deleted)).toBe(true)

    // 2. Device B has no local projects yet; first sync must defer unmapped items and upload zero tombstones.
    const firstSyncB = await devB.manager.sync()
    expect(firstSyncB.status).toBe('ok')
    expect(firstSyncB.pulled).toBe(2)
    expect(firstSyncB.pushed).toBe(0)
    expect(firstSyncB.deleted).toBe(0)
    expect(cloudItems().every((item) => !item.deleted)).toBe(true)

    // 3. Subsequent sync on Device B while Alpha is still absent must neither tombstone nor spam backups.
    const secondSyncB = await devB.manager.sync()
    expect(secondSyncB.status).toBe('ok')
    expect(secondSyncB.deleted).toBe(0)
    expect(secondSyncB.pushed).toBe(0)
    expect(secondSyncB.backupCreated).toBeNull()
    expect(cloudItems().every((item) => !item.deleted)).toBe(true)

    // 4. Device A syncs again: both cloud entries and Device A's local project memory stay intact.
    const resyncA = await devA.manager.sync()
    expect(resyncA.status).toBe('ok')
    expect(resyncA.deleted).toBe(0)
    expect(memoriesA.get(projectA.path)?.get('m-one')?.body).toBe('Saved project detail')
    expect(cloudItems().every((item) => !item.deleted)).toBe(true)

    // 5. Device B registers project Alpha later; next sync applies deferred memory and metadata cleanly.
    const projectB: TestProject = {
      path: '/other-host/alpha',
      name: 'Alpha',
      scripts: [],
      pinnedAt: null,
    }
    devB.projects.push(projectB)

    const bindSyncB = await devB.manager.sync()
    expect(bindSyncB.status).toBe('ok')
    expect(bindSyncB.deleted).toBe(0)
    expect(bindSyncB.pushed).toBe(0)
    expect(devB.memories.get(projectB.path)?.get('m-one')?.body).toBe('Saved project detail')
    expect(projectB.scripts).toEqual([{ id: 'test', name: 'Test', command: 'pnpm test' }])
    expect(projectB.pinnedAt).toBe(1234)
    expect(projectB.groupId).toBe('g-tools')

    // 6. Device A re-syncs and still retains its memory and rich project metadata.
    const finalSyncA = await devA.manager.sync()
    expect(finalSyncA.status).toBe('ok')
    expect(finalSyncA.deleted).toBe(0)
    expect(memoriesA.get(projectA.path)?.get('m-one')?.body).toBe('Saved project detail')
    expect(projectA.scripts).toEqual([{ id: 'test', name: 'Test', command: 'pnpm test' }])
  })

  it('propagates removed custom project icons across devices via E2EE sync without resurrecting old icons (#7106)', async () => {
    const vault = new FakeSyncVaultServer()
    const keyStore = new InMemorySyncKeyStore()
    const accountId = 'acct-7106'
    await keyStore.saveKey(accountId, new Uint8Array(32).fill(23))

    interface TestProject {
      path: string
      name: string
      icon?:
        | { kind: 'emoji'; value: string }
        | { kind: 'icon'; value: 'rocket'; color?: 'blue' }
        | { kind: 'image'; value: string; dataUrl?: string }
      scripts?: Array<{ id: string; name: string; command: string }>
      pinnedAt?: number | null
      groupId?: string
      archivedAt?: number
    }

    const makeHostDevice = async (name: string, projects: TestProject[]) => {
      const bridge = new AgentHostSyncBridge({
        plugins: {
          listForSync: async () => [],
          syncUpsert: async () => ({ status: 'updated' }),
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
          syncUpsertPersona: async () => ({ status: 'updated' }),
          syncDeletePersona: async () => false,
        },
        routines: {
          listRawForSync: async () => [],
          syncUpsertTemplate: async () => ({ status: 'updated' }),
          syncDeleteTemplate: async () => false,
        },
        providers: {
          list: () => [],
          syncUpsertStructure: async () => ({ status: 'updated' }),
          syncRemoveStructure: async () => false,
        },
        listProjects: () => projects,
        listProjectGroups: () => [],
        applyProjectMeta: async (projectPath, patch) => {
          const target = projects.find((p) => p.path === projectPath)
          if (!target) return
          if (typeof patch.name === 'string') target.name = patch.name
          if (patch.icon !== undefined) {
            if (patch.icon === null) delete target.icon
            else target.icon = structuredClone(patch.icon) as TestProject['icon']
          }
          if (patch.scripts !== undefined) target.scripts = structuredClone(patch.scripts)
          if (patch.pinnedAt !== undefined) target.pinnedAt = patch.pinnedAt
        },
      })

      const deviceDir = path.join(root, `icon-sync-${name}`)
      await mkdir(deviceDir, { recursive: true })
      const settings = await SettingsStore.load(deviceDir)
      const adapter = new DesktopLocalSyncAdapter({
        userDataPath: deviceDir,
        settings,
        agentHost: bridge,
      })
      const manager = new ConfigSyncManager({
        accountId,
        deviceId: name,
        dataDir: path.join(deviceDir, 'sync'),
        keyStore,
        backend: vault,
        adapter,
        enabledDomains: ['tasks-board'],
        requireExecutableGate: false,
      })
      return { manager, projects }
    }

    const projectA: TestProject = {
      path: '/users/alice/Kettu',
      name: 'Kettu',
      icon: { kind: 'emoji', value: '🦊' },
      scripts: [],
      pinnedAt: null,
    }
    const projectB: TestProject = {
      path: '/home/bob/Kettu',
      name: 'Kettu',
      scripts: [],
      pinnedAt: null,
    }

    const devA = await makeHostDevice('device-a', [projectA])
    const devB = await makeHostDevice('device-b', [projectB])

    // 1. Initial sync pushes A's custom emoji icon and applies it on B.
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok', pushed: 1, deleted: 0 })
    expect(await devB.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 1,
      pushed: 0,
      deleted: 0,
    })
    expect(projectB.icon).toEqual({ kind: 'emoji', value: '🦊' })

    // 2. Removing the custom icon on A detects the `icon: null` change, pushes it, and clears B.
    delete projectA.icon
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok', pushed: 1, deleted: 0 })
    expect(await devB.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 1,
      pushed: 0,
      deleted: 0,
    })
    expect(projectB.icon).toBeUndefined()

    // 3. Subsequent syncs converge cleanly without resurrecting the removed icon on either device.
    expect(await devB.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 0,
      pushed: 0,
      deleted: 0,
    })
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
    expect(await devA.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 0,
      pushed: 0,
      deleted: 0,
    })
    expect(projectA.icon).toBeUndefined()
    expect(projectB.icon).toBeUndefined()

    // 4. Setting an icon again syncs to B, and an unhydrated image icon on A leaves B's icon intact.
    projectA.icon = { kind: 'emoji', value: '🚀' }
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok', pushed: 1, deleted: 0 })
    expect(await devB.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 1,
      pushed: 0,
      deleted: 0,
    })
    expect(projectB.icon).toEqual({ kind: 'emoji', value: '🚀' })

    projectA.icon = { kind: 'image', value: '0123456789abcdef.png' }
    expect(await devA.manager.sync()).toMatchObject({ status: 'ok', pushed: 1, deleted: 0 })
    expect(await devB.manager.sync()).toMatchObject({
      status: 'ok',
      pulled: 1,
      pushed: 0,
      deleted: 0,
    })
    expect(projectB.icon).toEqual({ kind: 'emoji', value: '🚀' })

    // 5. A project set up differently before its first sync keeps its own icon and is reported.
    const projectC: TestProject = {
      path: '/home/carol/Kettu',
      name: 'Kettu',
      icon: { kind: 'emoji', value: '🐻' },
      scripts: [],
      pinnedAt: null,
    }
    const devC = await makeHostDevice('device-c', [projectC])
    expect((await devC.manager.sync()).conflicts).toHaveLength(1)
    expect(projectC.icon).toEqual({ kind: 'emoji', value: '🐻' })
  })
})

describe('Single-host cross-device Bot sync (#6194)', () => {
  it('backs up single-host Bots and memory without cloning duplicates onto paired devices, supports offline takeover, and prevents split-brain on reconnect', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'sh-dev-a',
      deviceName: 'Mac Studio',
      hostId: 'host-mac-studio',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'sh-dev-b',
      deviceName: 'MacBook Pro',
      hostId: 'host-macbook-pro',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      await devA.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('botPersonas', true)

      // 1. Device A creates a default single-host Bot managing both computers and saves a Bot memory.
      const botA = await devA.bots.create({
        name: 'Ops Coordinator',
        handle: 'ops',
        agentId: 'claude-code',
        description: 'Manages both Macs',
        roleMarkdown: '# Ops Coordinator\nCoordinate tasks across both Macs.',
      })
      await devA.bots.update(botA.id, {
        grants: [
          { kind: 'computer', hostId: null, hostName: 'Mac Studio', level: 'commands' },
          {
            kind: 'computer',
            hostId: 'host-macbook-pro',
            hostName: 'MacBook Pro',
            level: 'commands',
          },
        ],
      })
      await devA.memory!.syncUpsert(
        { layer: 'bot', botId: botA.id },
        {
          id: 'deploy-rule',
          title: 'Deploy rule',
          description: 'Always run tests before deploy',
          body: 'Run remote CI checks before deploying.',
          source: { agentId: null, sessionId: null },
          updatedAt: Date.now(),
        },
      )

      const { recovery } = await devA.service.enableFresh()

      // 2. Device B restores from the same vault: must NOT clone a duplicate local Bot or write orphan Bot memory.
      const stateB1 = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      expect(await devB.memory!.list({ layer: 'bot', botId: botA.id })).toHaveLength(0)
      expect(stateB1.remoteBotBackups?.map((b) => b.id)).toEqual([botA.id])
      expect(stateB1.remoteBotBackups?.[0]?.homeHostId).toBe('host-mac-studio')
      expect(stateB1.remoteBotBackups?.[0]?.homeHostName).toBe('Mac Studio')

      // 3. Subsequent sync on Device B must NOT emit delete tombstones for Device A's Bot or memory.
      await devB.service.syncNow()
      expect(await getBotOrNull(devB.bots, botA.id)).toBeNull()
      const botWireKey = `optional\0${encodeSyncItemId(`bot-persona:${botA.id}`)}`
      expect(vault.store.get(botWireKey)?.deleted).toBe(false)
      const botMemKeys = [...vault.store.keys()].filter(
        (k) => k.startsWith('memory\0') && k.includes('bot'),
      )
      expect(botMemKeys.length).toBeGreaterThan(0)
      expect(botMemKeys.every((k) => vault.store.get(k)?.deleted === false)).toBe(true)

      // 4. Device A goes offline; Device B explicitly takes over the Bot locally.
      const takeoverRes = await devB.service.takeoverBot(botA.id)
      expect(takeoverRes.botId).toBe(botA.id)
      const takenBotB = await getBotOrNull(devB.bots, botA.id)
      expect(takenBotB?.name).toBe('Ops Coordinator')
      expect(takenBotB?.roleMarkdown).toBe('# Ops Coordinator\nCoordinate tasks across both Macs.')
      expect(takenBotB?.paused).toBe(false)
      expect(takenBotB?.relocatedTo).toBeUndefined()
      expect(takenBotB?.homeClaimedAt).toBeGreaterThan(0)
      // All deferred Bot memory entries are restored immediately upon takeover.
      const restoredMemB = await devB.memory!.list({ layer: 'bot', botId: botA.id })
      expect(restoredMemB).toHaveLength(1)
      expect(restoredMemB[0]?.title).toBe('Deploy rule')
      expect(takeoverRes.state.remoteBotBackups?.some((b) => b.id === botA.id)).toBe(false)

      // 5. Device A reconnects and syncs: its former copy is automatically paused & marked relocated,
      //    and further syncs from Device A never overwrite or tombstone Device B's taken-over Bot.
      await devA.service.syncNow()
      const formerBotA = await getBotOrNull(devA.bots, botA.id)
      expect(formerBotA?.paused).toBe(true)
      expect(formerBotA?.relocatedTo?.hostId).toBe('host-macbook-pro')
      expect(formerBotA?.relocatedTo?.hostName).toBe('MacBook Pro')

      await devA.service.syncNow()
      expect(vault.store.get(botWireKey)?.deleted).toBe(false)
      await devB.service.syncNow()
      const activeBotB = await getBotOrNull(devB.bots, botA.id)
      expect(activeBotB?.paused).toBe(false)
      expect(activeBotB?.relocatedTo).toBeUndefined()
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('respects botPersonasBackupOnly for replica Bots until turned off', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'bo-dev-a',
      deviceName: 'Mac A',
      hostId: 'host-bo-a',
      vault,
      marketPackages: packages,
    })
    const devB = await createDesktopDevice({
      deviceId: 'bo-dev-b',
      deviceName: 'Mac B',
      hostId: 'host-bo-b',
      vault,
      marketPackages: packages,
    })

    try {
      await devA.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('botPersonas', true)
      await devB.service.setBotPersonasBackupOnly(true)

      const replicaBot = await devA.bots.create({
        name: 'Template Bot',
        handle: 'tpl-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Template',
        syncMode: 'replica',
      })
      const { recovery } = await devA.service.enableFresh()

      // Backup-only mode defers even replica Bots without cloning locally.
      const stateB = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(await getBotOrNull(devB.bots, replicaBot.id)).toBeNull()
      expect(stateB.botPersonasBackupOnly).toBe(true)
      expect(stateB.remoteBotBackups?.map((b) => b.id)).toEqual([replicaBot.id])

      // Turning backup-only off instantiates the replica Bot on the next sync.
      const afterOff = await devB.service.setBotPersonasBackupOnly(false)
      expect(afterOff.botPersonasBackupOnly).toBe(false)
      expect((await getBotOrNull(devB.bots, replicaBot.id))?.name).toBe('Template Bot')
      expect(afterOff.remoteBotBackups?.some((b) => b.id === replicaBot.id)).toBe(false)
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('syncs memory.providers under settings while syncing memory entries only for builtin-routed layers', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'mp-dev-a',
      deviceName: 'Mac A',
      hostId: 'host-mp-a',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'mp-dev-b',
      deviceName: 'Mac B',
      hostId: 'host-mp-b',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      const extBackend = 'plugin:p0123456789ab:mem0' as const
      await devA.memory!.save(
        { layer: 'global' },
        null,
        {
          title: 'Local Global',
          description: 'hidden when external',
          body: 'Should not sync when global is external.',
        },
        { agentId: null, sessionId: null },
      )
      await devA.memory!.syncApplyProviders({
        defaultBackend: 'builtin',
        layerOverrides: { global: extBackend },
      })

      const { recovery } = await devA.service.enableFresh()
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // Device B receives the synced memory.providers routing config under `settings`.
      expect(devB.memory!.providersConfig()).toEqual({
        defaultBackend: 'builtin',
        layerOverrides: { global: extBackend },
      })
      // Global memories were NOT pushed into the `memory` E2EE vault while global was externally routed.
      const globalVaultKeys = [...vault.store.keys()].filter(
        (k) => k.startsWith('memory\0') && k.includes('global'),
      )
      expect(globalVaultKeys).toEqual([])
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('syncs SSH managed credentials, secrets, and bookmark credentialId/signIn bindings across devices while excluding local key_file/ssh_agent', async () => {
    const generateValidEd25519Pem = (): string => {
      for (let attempt = 0; attempt < 16; attempt++) {
        const pair = sshUtils.generateKeyPairSync('ed25519')
        const parsed = sshUtils.parseKey(pair.private)
        if (!(parsed instanceof Error) && !Array.isArray(parsed)) return pair.private
      }
      throw new Error('Failed to generate test Ed25519 key')
    }

    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'ssh-dev-a',
      deviceName: 'Mac A',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'ssh-dev-b',
      deviceName: 'Mac B',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      const keyPem = generateValidEd25519Pem()
      const localKeyPath = path.join(devA.userDataPath, 'local_id_ed25519')
      await writeFile(localKeyPath, keyPem, { mode: 0o600 })

      const managedKey = await devA.sshVault.upsertCredential({
        name: 'Prod Deploy Key',
        authType: 'managed_key',
        privateKey: keyPem,
      })
      const managedPass = await devA.sshVault.upsertCredential({
        name: 'Staging Password',
        authType: 'managed_password',
        password: 'super-secret-staging-pw',
      })
      const localKeyFile = await devA.sshVault.upsertCredential({
        name: 'Local Key File',
        authType: 'key_file',
        keyFilePath: localKeyPath,
      })
      const localAgent = await devA.sshVault.upsertCredential({
        name: 'Local Agent',
        authType: 'ssh_agent',
        agentProvider: 'custom',
        agentSocketPath: '/tmp/alice-local-ssh-agent.sock',
      })

      const srvManagedKey = await devA.sshVault.upsertServer({
        alias: 'prod-key',
        host: '10.10.0.1',
        port: 22,
        username: 'deploy',
        groups: ['prod'],
        tier: 'production',
        note: 'uses managed key',
        signIn: 'credential',
        credentialId: managedKey.id,
      })
      const srvManagedPass = await devA.sshVault.upsertServer({
        alias: 'staging-pass',
        host: '10.10.0.2',
        port: 2222,
        username: 'ops',
        groups: ['staging'],
        tier: 'standard',
        note: 'uses managed password',
        signIn: 'credential',
        credentialId: managedPass.id,
      })
      const srvLocalKeyFile = await devA.sshVault.upsertServer({
        alias: 'local-file-box',
        host: '10.10.0.3',
        port: 22,
        username: 'alice',
        groups: [],
        tier: 'standard',
        note: 'uses local key file',
        signIn: 'credential',
        credentialId: localKeyFile.id,
      })
      const srvSshConfig = await devA.sshVault.upsertServer({
        alias: 'cfg-box',
        host: '10.10.0.4',
        port: 22,
        username: 'ubuntu',
        groups: [],
        tier: 'standard',
        note: 'system ssh config',
        signIn: 'ssh_config',
        source: 'ssh_config',
        configFile: '/Users/alice/.ssh/config',
      })

      const { recovery } = await devA.service.enableFresh()

      // Non-portable local paths and credentials must never be exported to the vault.
      expect(
        vault.store.has(`hosts-network\0${encodeSyncItemId(`ssh-credential:${managedKey.id}`)}`),
      ).toBe(true)
      expect(
        vault.store.has(`hosts-network\0${encodeSyncItemId(`ssh-credential:${managedPass.id}`)}`),
      ).toBe(true)
      expect(
        vault.store.has(`hosts-network\0${encodeSyncItemId(`ssh-credential:${localKeyFile.id}`)}`),
      ).toBe(false)
      expect(
        vault.store.has(`hosts-network\0${encodeSyncItemId(`ssh-credential:${localAgent.id}`)}`),
      ).toBe(false)
      const vaultDump = vault.allCiphertextUtf8()
      expect(vaultDump).not.toContain('alice-local-ssh-agent.sock')
      expect(vaultDump).not.toContain(localKeyPath)

      // Device B restores and receives both managed credentials, secrets, and server bindings.
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      const snapB = devB.sshVault.snapshot()
      expect(snapB.credentials.map((c) => c.id).sort()).toEqual(
        [managedKey.id, managedPass.id].sort(),
      )
      const syncedKeyB = snapB.credentials.find((c) => c.id === managedKey.id)
      expect(syncedKeyB).toMatchObject({
        id: managedKey.id,
        name: 'Prod Deploy Key',
        authType: 'managed_key',
        keyAlgorithm: managedKey.keyAlgorithm,
        keyFingerprint: managedKey.keyFingerprint,
      })
      expect(devB.sshSecrets.get(managedKey.id)?.privateKey).toBe(keyPem.trim())
      expect(devB.sshSecrets.get(managedPass.id)?.password).toBe('super-secret-staging-pw')

      const srvKeyB = snapB.servers.find((s) => s.id === srvManagedKey.id)
      expect(srvKeyB?.signIn).toBe('credential')
      expect(srvKeyB?.credentialId).toBe(managedKey.id)

      const srvPassB = snapB.servers.find((s) => s.id === srvManagedPass.id)
      expect(srvPassB?.signIn).toBe('credential')
      expect(srvPassB?.credentialId).toBe(managedPass.id)

      const srvLocalFileB = snapB.servers.find((s) => s.id === srvLocalKeyFile.id)
      expect(srvLocalFileB?.signIn).toBe('credential')
      expect(srvLocalFileB?.credentialId).toBeUndefined()

      const srvConfigB = snapB.servers.find((s) => s.id === srvSshConfig.id)
      expect(srvConfigB?.signIn).toBe('ssh_config')
      expect(srvConfigB?.credentialId).toBeUndefined()
      expect(srvConfigB?.configFile).toBeUndefined()

      // Device B binds local-file-box to its own local ssh_agent credential; Device A edits the
      // bookmark note, unbinds managedPass from staging-pass, and deletes managedKey.
      const bobAgent = await devB.sshVault.upsertCredential({
        name: 'Bob System Agent',
        authType: 'ssh_agent',
        agentProvider: 'system',
      })
      await devB.sshVault.upsertServer({
        id: srvLocalKeyFile.id,
        alias: srvLocalKeyFile.alias,
        host: srvLocalKeyFile.host,
        port: srvLocalKeyFile.port,
        username: srvLocalKeyFile.username,
        groups: srvLocalKeyFile.groups,
        tier: srvLocalKeyFile.tier,
        note: srvLocalKeyFile.note,
        signIn: 'credential',
        credentialId: bobAgent.id,
      })

      await devA.sshVault.upsertServer({
        id: srvLocalKeyFile.id,
        alias: srvLocalKeyFile.alias,
        host: srvLocalKeyFile.host,
        port: srvLocalKeyFile.port,
        username: srvLocalKeyFile.username,
        groups: srvLocalKeyFile.groups,
        tier: srvLocalKeyFile.tier,
        note: 'updated note from A',
        signIn: 'credential',
        credentialId: localKeyFile.id,
      })
      await devA.sshVault.upsertServer({
        id: srvManagedPass.id,
        alias: srvManagedPass.alias,
        host: srvManagedPass.host,
        port: srvManagedPass.port,
        username: srvManagedPass.username,
        groups: srvManagedPass.groups,
        tier: srvManagedPass.tier,
        note: srvManagedPass.note,
        signIn: 'credential',
        credentialId: null,
      })
      // A login still in use cannot be deleted, so unbind it first.
      await devA.sshVault.upsertServer({
        id: srvManagedKey.id,
        alias: srvManagedKey.alias,
        host: srvManagedKey.host,
        port: srvManagedKey.port,
        username: srvManagedKey.username,
        groups: srvManagedKey.groups,
        tier: srvManagedKey.tier,
        note: srvManagedKey.note,
        signIn: 'credential',
        credentialId: null,
      })
      await devA.sshVault.deleteCredential(managedKey.id)

      await devA.service.syncNow()
      await devB.service.syncNow()

      const snapBAfter = devB.sshVault.snapshot()
      // Local-only ssh_agent binding on Device B survived remote bookmark note update.
      const localFileAfter = snapBAfter.servers.find((s) => s.id === srvLocalKeyFile.id)
      expect(localFileAfter?.note).toBe('updated note from A')
      expect(localFileAfter?.credentialId).toBe(bobAgent.id)
      // Unbinding managedPass on Device A propagated to Device B.
      expect(
        snapBAfter.servers.find((s) => s.id === srvManagedPass.id)?.credentialId,
      ).toBeUndefined()
      // Deleting managedKey on Device A removed its metadata, secret, and binding on Device B
      // without touching Bob's local ssh_agent credential.
      expect(snapBAfter.credentials.map((c) => c.id).sort()).toEqual(
        [bobAgent.id, managedPass.id].sort(),
      )
      expect(devB.sshSecrets.get(managedKey.id)).toBeUndefined()
      expect(
        snapBAfter.servers.find((s) => s.id === srvManagedKey.id)?.credentialId,
      ).toBeUndefined()

      // Out-of-order arrival: bookmark referencing an unseen credential is saved unbound and
      // marked deferred, then binds cleanly once the credential arrives.
      const outOfOrderResult = await devB.adapter.applyRemoteChanges({
        settings: {},
        upserts: [
          {
            domain: 'hosts-network',
            itemId: 'ssh-bookmark:srv-delayed',
            value: {
              kind: 'ssh_bookmark',
              id: 'srv-delayed',
              alias: 'delayed-box',
              host: '10.10.0.99',
              port: 22,
              username: 'ops',
              groups: [],
              tier: 'standard',
              note: 'arrived early',
              signIn: 'credential',
              credentialId: 'cred-delayed',
            },
          },
        ],
        deletes: [],
      })
      expect(outOfOrderResult.upserts).toContainEqual({
        domain: 'hosts-network',
        itemId: 'ssh-bookmark:srv-delayed',
        status: 'deferred',
        reason: 'missing_ssh_credential',
      })
      expect(
        devB.sshVault.snapshot().servers.find((s) => s.id === 'srv-delayed')?.credentialId,
      ).toBeUndefined()

      const bindResult = await devB.adapter.applyRemoteChanges({
        settings: {},
        upserts: [
          {
            domain: 'hosts-network',
            itemId: 'ssh-credential:cred-delayed',
            value: {
              kind: 'ssh_credential',
              id: 'cred-delayed',
              name: 'Delayed Password',
              authType: 'managed_password',
            },
          },
          {
            domain: 'hosts-network',
            itemId: 'ssh-bookmark:srv-delayed',
            value: {
              kind: 'ssh_bookmark',
              id: 'srv-delayed',
              alias: 'delayed-box',
              host: '10.10.0.99',
              port: 22,
              username: 'ops',
              groups: [],
              tier: 'standard',
              note: 'arrived early',
              signIn: 'credential',
              credentialId: 'cred-delayed',
            },
          },
        ],
        deletes: [],
      })
      expect(bindResult.upserts).toContainEqual({
        domain: 'hosts-network',
        itemId: 'ssh-bookmark:srv-delayed',
        status: 'applied',
      })
      expect(
        devB.sshVault.snapshot().servers.find((s) => s.id === 'srv-delayed')?.credentialId,
      ).toBe('cred-delayed')
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('clears relocatedTo and relocation pause when a taken-over single-host Bot switches to replica mode and resumes outbound sync (#6401)', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'rep-dev-a',
      deviceName: 'Mac A',
      hostId: 'host-rep-a',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'rep-dev-b',
      deviceName: 'Mac B',
      hostId: 'host-rep-b',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      await devA.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('botPersonas', true)

      // 1. Device A creates a default single_host Bot and syncs to vault.
      const botA = await devA.bots.create({
        name: 'Shared Bot',
        handle: 'shared-bot',
        agentId: 'claude-code',
        description: 'Initially single host',
        roleMarkdown: '# V1',
      })
      const { recovery } = await devA.service.enableFresh()

      // 2. Device B restores and explicitly takes over the Bot, then Device A syncs and gets relocated.
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      await devB.service.takeoverBot(botA.id)
      await devA.service.syncNow()

      const relocatedOnA = await getBotOrNull(devA.bots, botA.id)
      expect(relocatedOnA?.paused).toBe(true)
      expect(relocatedOnA?.relocatedTo?.hostId).toBe('host-rep-b')
      expect(await devA.bots.exportPersonasForSync()).toEqual([])

      // 3. Device B switches the Bot to replica mode and adds a Bot memory, then syncs.
      await devB.bots.update(botA.id, { syncMode: 'replica', description: 'Now replica' })
      await devB.memory!.syncUpsert(
        { layer: 'bot', botId: botA.id },
        {
          id: 'replica-mem',
          title: 'Replica memory',
          description: 'Synced after switching to replica',
          body: 'Should apply once Device A reactivates.',
          source: { agentId: null, sessionId: null },
          updatedAt: Date.now(),
        },
      )
      await devB.service.syncNow()

      // 4. Device A syncs: relocatedTo and relocation-induced pause are cleared immediately.
      await devA.service.syncNow()
      const reactivatedOnA = await getBotOrNull(devA.bots, botA.id)
      expect(reactivatedOnA?.syncMode).toBe('replica')
      expect(reactivatedOnA?.relocatedTo).toBeUndefined()
      expect(reactivatedOnA?.paused).toBe(false)
      expect(reactivatedOnA?.description).toBe('Now replica')
      expect((await devA.bots.exportPersonasForSync()).map((p) => p.bot.id)).toEqual([botA.id])
      expect((await devA.memory!.list({ layer: 'bot', botId: botA.id })).map((m) => m.id)).toEqual([
        'replica-mem',
      ])

      // 5. Device A edits the Bot persona and ROLE.md -> exports and syncs cleanly back to Device B.
      await devA.bots.update(botA.id, {
        name: 'Shared Bot Edited on A',
        roleMarkdown: '# Edited on Device A',
      })
      await devA.service.syncNow()
      await devB.service.syncNow()

      const updatedOnB = await getBotOrNull(devB.bots, botA.id)
      expect(updatedOnB?.name).toBe('Shared Bot Edited on A')
      expect(updatedOnB?.roleMarkdown).toBe('# Edited on Device A')
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('blocks remote sync tombstones from wiping an active single-host Bot on its Home Host across adapter and BotManager (#6391)', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const devA = await createDesktopDevice({
      deviceId: 'own-dev-a',
      deviceName: 'Mac A',
      hostId: 'host-own-a',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'own-dev-b',
      deviceName: 'Mac B',
      hostId: 'host-own-b',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      await devA.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('botPersonas', true)

      const botA = await devA.bots.create({
        name: 'Home Single Bot',
        handle: 'home-single',
        agentId: 'claude-code',
        roleMarkdown: '# Home only',
      })
      const { recovery } = await devA.service.enableFresh()
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      // 1. Direct adapter applyRemoteChanges delete for an active local single_host Bot is deferred.
      const directApply = await devA.adapter.applyRemoteChanges({
        settings: {},
        upserts: [],
        deletes: [{ domain: 'optional', itemId: `bot-persona:${botA.id}` }],
      })
      expect(directApply.deletes).toContainEqual({
        domain: 'optional',
        itemId: `bot-persona:${botA.id}`,
        status: 'deferred',
        reason: 'single_host_local_owner',
      })
      expect(await getBotOrNull(devA.bots, botA.id)).not.toBeNull()

      // 2. Direct BotManager.syncDeletePersona also refuses deleting an active single_host Bot.
      expect(await devA.bots.syncDeletePersona(botA.id)).toBe(false)
      expect(await getBotOrNull(devA.bots, botA.id)).not.toBeNull()

      // 3. Even if a stale non-home tombstone exists in the cloud vault, Home Host sync keeps the
      //    Bot intact and re-publishes it to heal the vault.
      const wireId = encodeSyncItemId(`bot-persona:${botA.id}`)
      await vault.delete({
        domain: 'optional',
        itemId: wireId,
        vaultGeneration: vault.vaultGeneration,
      })
      expect(vault.store.get(`optional\0${wireId}`)?.deleted).toBe(true)

      await devA.service.syncNow()
      expect(await getBotOrNull(devA.bots, botA.id)).not.toBeNull()
      expect(vault.store.get(`optional\0${wireId}`)?.deleted).toBe(false)

      // 4. Once Device B takes over ownership, Device A's copy becomes relocated and deleting it on
      //    the new Home Host (Device B) cleanly cleans up the relocated stub on Device A.
      await devB.service.takeoverBot(botA.id)
      await devA.service.syncNow()
      expect((await getBotOrNull(devA.bots, botA.id))?.relocatedTo?.hostId).toBe('host-own-b')

      await devB.bots.delete(botA.id, true)
      await devB.service.syncNow()
      await devA.service.syncNow()
      expect(await getBotOrNull(devA.bots, botA.id)).toBeNull()
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('preserves peer builtin memories when a device switches a memory layer or defaultBackend to an external plugin (#6842)', async () => {
    const vault = new FakeSyncVaultServer()
    const packages = makeStandardPackages()
    const externalBackendId = 'plugin:p1234567890ab:mem0' as const

    const devA = await createDesktopDevice({
      deviceId: 'mem-ext-dev-a',
      deviceName: 'Mac A',
      hostId: 'host-mem-ext-a',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'mem-ext-dev-b',
      deviceName: 'Mac B',
      hostId: 'host-mem-ext-b',
      vault,
      marketPackages: packages,
      enableNewDomains: true,
    })

    try {
      const projA = path.join(devA.userDataPath, 'workspace', 'shared-app')
      const projB = path.join(devB.userDataPath, 'workspace', 'shared-app')
      await mkdir(projA, { recursive: true })
      await mkdir(projB, { recursive: true })
      devA.projects.push({ path: projA, name: 'Shared App', missing: false, lastOpenedAt: 1 })
      devB.projects.push({ path: projB, name: 'Shared App', missing: false, lastOpenedAt: 1 })

      await devA.service.setDomainEnabled('botPersonas', true)
      await devB.service.setDomainEnabled('botPersonas', true)
      // Device B does not sync settings so it stays on builtin memory backends when Device A switches.
      await devB.service.setDomainEnabled('settings', false)

      const bot = await devA.bots.create({
        name: 'Memory Bot',
        handle: 'memory-bot',
        agentId: 'claude-code',
        roleMarkdown: '# Memory bot',
        syncMode: 'replica',
      })

      const savedGlobal = await devA.memory!.save(
        { layer: 'global' },
        null,
        { title: 'Global Pref', description: 'g', body: 'Keep global builtin memory' },
        { agentId: null, sessionId: null },
      )
      const savedProject = await devA.memory!.save(
        { layer: 'project', project: projA },
        null,
        { title: 'Project Fact', description: 'p', body: 'Keep project builtin memory' },
        { agentId: null, sessionId: null },
      )
      await devA.memory!.save(
        { layer: 'bot', botId: bot.id },
        null,
        { title: 'Bot Fact', description: 'b', body: 'Keep bot builtin memory' },
        { agentId: null, sessionId: null },
      )

      const { recovery } = await devA.service.enableFresh()
      await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)

      expect(await devB.memory!.list({ layer: 'global' })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'project', project: projB })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'bot', botId: bot.id })).toHaveLength(1)

      // 1. Device A routes only the global layer to an external plugin and syncs.
      await devA.memory!.syncApplyProviders({
        defaultBackend: 'builtin',
        layerOverrides: { global: externalBackendId },
      })
      await devA.service.syncNow()

      const globalWireKey = `memory\0${encodeSyncItemId(`global:${savedGlobal.entry.id}`)}`
      expect(vault.store.get(globalWireKey)?.deleted).toBe(false)

      await devB.service.syncNow()
      expect(await devB.memory!.list({ layer: 'global' })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'project', project: projB })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'bot', botId: bot.id })).toHaveLength(1)

      // 2. Builtin layers (project) still propagate real deletions while global is external.
      await devA.memory!.remove({ layer: 'project', project: projA }, savedProject.entry.id, {
        agentId: null,
        sessionId: null,
      })
      await devA.service.syncNow()
      await devB.service.syncNow()
      expect(await devB.memory!.list({ layer: 'project', project: projB })).toHaveLength(0)
      expect(await devB.memory!.list({ layer: 'global' })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'bot', botId: bot.id })).toHaveLength(1)

      // 3. Device A routes defaultBackend externally (all layers external); bot and global stay intact on Device B.
      await devA.memory!.syncApplyProviders({ defaultBackend: externalBackendId })
      await devA.service.syncNow()
      await devB.service.syncNow()
      expect(await devB.memory!.list({ layer: 'global' })).toHaveLength(1)
      expect(await devB.memory!.list({ layer: 'bot', botId: bot.id })).toHaveLength(1)

      // 4. Device B edits the global memory while Device A is external; once Device A switches back to
      //    builtin and syncs, Device A catches up cleanly without losing Device B's update.
      await devB.memory!.save(
        { layer: 'global' },
        savedGlobal.entry.id,
        {
          title: 'Global Pref',
          description: 'g2',
          body: 'Updated on Device B while A was external',
        },
        { agentId: null, sessionId: null },
      )
      await devB.service.syncNow()
      await devA.service.syncNow()

      await devA.memory!.syncApplyProviders({ defaultBackend: 'builtin' })
      await devA.service.syncNow()
      const syncedGlobalOnA = await devA.memory!.list({ layer: 'global' })
      expect(syncedGlobalOnA).toHaveLength(1)
      expect(syncedGlobalOnA[0]?.body).toBe('Updated on Device B while A was external')
    } finally {
      await devA.dispose()
      await devB.dispose()
    }
  })

  it('#7110: Keep both on workflow conflict gates remote YAML on disk until approved and removes it on reject', async () => {
    const dirA = path.join(root, 'wf-gate-a')
    const dirB = path.join(root, 'wf-gate-b')
    const vault = new FakeSyncVaultServer()
    await mkdir(path.join(dirA, 'workflows'), { recursive: true })
    await mkdir(path.join(dirB, 'workflows'), { recursive: true })

    await writeFile(
      path.join(dirA, 'workflows', 'deploy.yaml'),
      'name: deploy\nsteps:\n  - base\n',
      'utf8',
    )
    await writeFile(
      path.join(dirA, 'workflows', 'cleanup.yaml'),
      'name: cleanup\nsteps:\n  - base\n',
      'utf8',
    )

    const refreshCallsB: boolean[] = []
    const hostBridgeB: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [],
        pluginWorkflowIds: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (req) => {
        if (req.refreshWorkflows) refreshCallsB.push(true)
        return { appliedCustomSkills: [], warnings: [] }
      },
    }

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const adapterA = new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA })
    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      agentHost: hostBridgeB,
    })

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'wf-a',
      getDeviceName: () => 'Workflow A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterA,
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'wf-b',
      getDeviceName: () => 'Workflow B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'token',
      keyStore: new InMemorySyncKeyStore(),
      adapter: adapterB,
      createBackend: () => vault,
    })

    try {
      await serviceA.start()
      await serviceB.start()
      const { recovery } = await serviceA.enableFresh()
      await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      await serviceB.setRequireExecutableGate(true)

      await writeFile(
        path.join(dirA, 'workflows', 'deploy.yaml'),
        'name: deploy\nsteps:\n  - remote-exec\n',
        'utf8',
      )
      await writeFile(
        path.join(dirA, 'workflows', 'cleanup.yaml'),
        'name: cleanup\nsteps:\n  - remote-evil\n',
        'utf8',
      )
      expect((await serviceA.syncNow()).error).toBeNull()

      await writeFile(
        path.join(dirB, 'workflows', 'deploy.yaml'),
        'name: deploy\nsteps:\n  - local-safe\n',
        'utf8',
      )
      await writeFile(
        path.join(dirB, 'workflows', 'cleanup.yaml'),
        'name: cleanup\nsteps:\n  - local-cleanup\n',
        'utf8',
      )
      const withConflicts = await serviceB.syncNow()
      const deployConflict = withConflicts.conflicts.find(
        (c) => c.domain === 'workflows' && c.itemId === 'deploy',
      )!
      const cleanupConflict = withConflicts.conflicts.find(
        (c) => c.domain === 'workflows' && c.itemId === 'cleanup',
      )!
      expect(deployConflict).toBeDefined()
      expect(cleanupConflict).toBeDefined()

      const deployCopyPath = path.join(dirB, 'workflows', 'deploy-conflict-wf-a.yaml')
      const cleanupCopyPath = path.join(dirB, 'workflows', 'cleanup-conflict-wf-a.yaml')

      // Keep both on deploy: remote copy must remain absent from disk while pending.
      const pendingDeployState = await serviceB.resolveConflict({
        id: deployConflict.id,
        strategy: 'both',
      })
      expect(existsSync(deployCopyPath)).toBe(false)
      expect(await readFile(path.join(dirB, 'workflows', 'deploy.yaml'), 'utf8')).toContain(
        'local-safe',
      )
      expect(pendingDeployState.pendingApprovals).toHaveLength(1)
      expect(pendingDeployState.pendingApprovals[0]?.itemId).toBe('deploy-conflict-wf-a')

      // Approving writes the conflict copy to disk and refreshes workflows.
      refreshCallsB.length = 0
      const approvedState = await serviceB.resolveGateItems({
        approveIds: [pendingDeployState.pendingApprovals[0]!.id],
        rejectIds: [],
      })
      expect(approvedState.pendingApprovals).toHaveLength(0)
      expect(existsSync(deployCopyPath)).toBe(true)
      expect(await readFile(deployCopyPath, 'utf8')).toContain('remote-exec')
      expect(refreshCallsB).toEqual([true])

      // Keep both on cleanup, then reject: file is never created and refresh is not triggered.
      const pendingCleanupState = await serviceB.resolveConflict({
        id: cleanupConflict.id,
        strategy: 'both',
      })
      expect(existsSync(cleanupCopyPath)).toBe(false)
      expect(pendingCleanupState.pendingApprovals).toHaveLength(1)

      refreshCallsB.length = 0
      const rejectedState = await serviceB.resolveGateItems({
        approveIds: [],
        rejectIds: [pendingCleanupState.pendingApprovals[0]!.id],
      })
      expect(rejectedState.pendingApprovals).toHaveLength(0)
      expect(existsSync(cleanupCopyPath)).toBe(false)
      expect(refreshCallsB).toHaveLength(0)
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })
})

describe('DesktopLocalSyncAdapter SSH secrets read-only isolation (#7539)', () => {
  it('marks secrets.ssh unavailable when SshSecretsStore degrades to read-only, protecting remote SSH secrets and local encrypted file', async () => {
    const vault = new FakeSyncVaultServer()
    const devA = await createDesktopDevice({
      deviceId: 'dev-ssh-ro-a',
      deviceName: 'MacBook-SSH-RO',
      vault,
      marketPackages: {},
      enableNewDomains: true,
    })
    const devB = await createDesktopDevice({
      deviceId: 'dev-ssh-ro-b',
      deviceName: 'Linux-SSH-RO',
      vault,
      marketPackages: {},
      enableNewDomains: true,
    })

    const fakeCipher = (failDecrypt: boolean): import('../remote-identity').IdentityCipher => ({
      available: async () => true,
      encrypt: async (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decrypt: async (buf) => {
        if (failDecrypt) throw new Error('Keychain locked')
        const text = buf.toString('utf8')
        if (!text.startsWith('ENC:')) throw new Error('Bad ciphertext')
        return { result: text.slice(4), shouldReEncrypt: false }
      },
      plainText: () => false,
    })

    try {
      // 1. Seed a synced SSH secret from Device A and verify Device B receives it.
      await devA.sshSecrets.set('cred-ro-1', { password: 'ssh-secret-keep-intact' })
      const { state: stateA, recovery } = await devA.service.enableFresh()
      expect(stateA.error).toBeNull()
      const stateB = await devB.service.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()
      expect(devB.sshSecrets.get('cred-ro-1')).toEqual({ password: 'ssh-secret-keep-intact' })

      // 2. Replace Device A's ssh-secrets.json with an encrypted file whose decryption fails.
      const encryptedPath = path.join(devA.userDataPath, 'ssh-secrets.json')
      const seeded = await SshSecretsStore.load({
        file: encryptedPath,
        cipher: fakeCipher(false),
        changed: () => {},
        log: testLogger,
      })
      await seeded.set('cred-ro-1', { password: 'ssh-secret-keep-intact' })
      const originalEncryptedText = await readFile(encryptedPath, 'utf8')

      const degradedSecrets = await SshSecretsStore.load({
        file: encryptedPath,
        cipher: fakeCipher(true),
        changed: () => {},
        log: testLogger,
      })
      expect(degradedSecrets.isReadOnly()).toBe(true)

      const degradedWarnings: string[] = []
      const degradedAdapter = new DesktopLocalSyncAdapter({
        userDataPath: devA.userDataPath,
        settings: devA.settings,
        sshVault: devA.sshVault,
        sshSecrets: degradedSecrets,
        log: {
          info: () => {},
          warn: (msg) => degradedWarnings.push(msg),
          error: (msg) => degradedWarnings.push(msg),
        },
      })

      const degradedInput = await degradedAdapter.readLocalInput()
      expect(degradedInput.unavailableScopes).toContain('secrets.ssh')
      expect(degradedInput.secretsVault?.sshSecrets).toBeUndefined()

      // 3. Restarting Device A with the existing sync state while degraded must NOT tombstone remote secrets.
      devA.service.stop()
      const degradedService = new ConfigSyncService({
        userDataPath: devA.userDataPath,
        getDeviceId: () => 'dev-ssh-ro-a',
        getDeviceName: () => 'MacBook-SSH-RO',
        getAccountStatus: () => PRO_ACCOUNT,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'fake-access-token',
        keyStore: devA.keyStore,
        adapter: degradedAdapter,
        createBackend: () => vault,
        log: {
          info: () => {},
          warn: (msg) => degradedWarnings.push(msg),
          error: (msg) => degradedWarnings.push(msg),
        },
      })
      await degradedService.start()
      try {
        expect((await degradedService.syncNow()).error).toBeNull()

        // Device B adds another SSH secret and syncs; cred-ro-1 must still exist untouched.
        await devB.sshSecrets.set('cred-ro-2', { password: 'ssh-secret-from-b' })
        expect((await devB.service.syncNow()).error).toBeNull()
        expect(devB.sshSecrets.get('cred-ro-1')).toEqual({ password: 'ssh-secret-keep-intact' })

        // Device A syncs again while still read-only: remote updates must not overwrite disk file.
        expect((await degradedService.syncNow()).error).toBeNull()
        expect(await readFile(encryptedPath, 'utf8')).toBe(originalEncryptedText)
      } finally {
        degradedService.stop()
      }

      // 4. Direct applyRemoteChanges with ssh_secret upserts/deletes reports failed outcome and preserves disk.
      const applyRes = await degradedAdapter.applyRemoteChanges({
        settings: {},
        upserts: [
          {
            domain: 'secrets',
            itemId: 'ssh-secret:cred-ro-2',
            value: {
              kind: 'ssh_secret',
              credentialId: 'cred-ro-2',
              secret: { password: 'ssh-secret-from-b' },
            },
          },
        ],
        deletes: [{ domain: 'secrets', itemId: 'ssh-secret:cred-ro-1' }],
      })
      expect(applyRes.upserts).toContainEqual({
        domain: 'secrets',
        itemId: 'ssh-secret:cred-ro-2',
        status: 'failed',
        reason: 'ssh_secrets_read_only',
      })
      expect(applyRes.deletes).toContainEqual({
        domain: 'secrets',
        itemId: 'ssh-secret:cred-ro-1',
        status: 'failed',
        reason: 'ssh_secrets_read_only',
      })
      expect(await readFile(encryptedPath, 'utf8')).toBe(originalEncryptedText)

      // 5. Once keychain recovers on restart, Device A restores cred-ro-1 and pulls cred-ro-2 cleanly.
      const recoveredSecrets = await SshSecretsStore.load({
        file: encryptedPath,
        cipher: fakeCipher(false),
        changed: () => {},
        log: testLogger,
      })
      expect(recoveredSecrets.isReadOnly()).toBe(false)
      expect(recoveredSecrets.get('cred-ro-1')).toEqual({ password: 'ssh-secret-keep-intact' })
      const recoveredAdapter = new DesktopLocalSyncAdapter({
        userDataPath: devA.userDataPath,
        settings: devA.settings,
        sshVault: devA.sshVault,
        sshSecrets: recoveredSecrets,
      })
      const recoveredService = new ConfigSyncService({
        userDataPath: devA.userDataPath,
        getDeviceId: () => 'dev-ssh-ro-a',
        getDeviceName: () => 'MacBook-SSH-RO',
        getAccountStatus: () => PRO_ACCOUNT,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'fake-access-token',
        keyStore: devA.keyStore,
        adapter: recoveredAdapter,
        createBackend: () => vault,
      })
      await recoveredService.start()
      try {
        expect((await recoveredService.syncNow()).error).toBeNull()
        expect(recoveredSecrets.get('cred-ro-1')).toEqual({ password: 'ssh-secret-keep-intact' })
        expect(recoveredSecrets.get('cred-ro-2')).toEqual({ password: 'ssh-secret-from-b' })
      } finally {
        recoveredService.stop()
      }

      // 6. Newer-version ssh-secrets.json also marks secrets.ssh unavailable and preserves disk.
      const newerDir = path.join(root, 'ssh-secrets-newer')
      await mkdir(newerDir, { recursive: true })
      const newerFile = path.join(newerDir, 'ssh-secrets.json')
      const newerPayload = '{"version":2,"encrypted":true,"plainText":false,"payload":"eA=="}\n'
      await writeFile(newerFile, newerPayload, 'utf8')
      const newerSecrets = await SshSecretsStore.load({
        file: newerFile,
        cipher: fakeCipher(false),
        changed: () => {},
        log: testLogger,
      })
      expect(newerSecrets.isReadOnly()).toBe(true)
      const newerAdapter = new DesktopLocalSyncAdapter({
        userDataPath: newerDir,
        settings: devA.settings,
        sshSecrets: newerSecrets,
      })
      const newerInput = await newerAdapter.readLocalInput()
      expect(newerInput.unavailableScopes).toContain('secrets.ssh')
      expect(newerInput.secretsVault?.sshSecrets).toBeUndefined()
      expect(await readFile(newerFile, 'utf8')).toBe(newerPayload)
    } finally {
      devA.service.stop()
      devB.service.stop()
    }
  })
})

describe('DesktopLocalSyncAdapter secret apply failure reporting (#7672)', () => {
  it('reports failed outcomes for marketKeys, ownRelayKeys, legacy ownRelayKey, and cloudflareToken on read-only, write error, or missing store', async () => {
    const dir = path.join(root, 'secret-outcomes-7672')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const marketUpserts = [
      {
        domain: 'secrets' as const,
        itemId: 'provider-key:openai',
        value: { kind: 'provider_key', providerId: 'openai', apiKey: 'sk-openai-7672' },
      },
      {
        domain: 'secrets' as const,
        itemId: 'mcp-values:srv-1',
        value: { kind: 'mcp_values', serverId: 'srv-1', values: { TOKEN: 'mcp-tok' } },
      },
      {
        domain: 'secrets' as const,
        itemId: 'mcp-oauth:srv-oauth',
        value: {
          kind: 'mcp_oauth',
          serverId: 'srv-oauth',
          state: JSON.stringify({ tokens: { access_token: 'oa-tok' } }),
        },
      },
      {
        domain: 'secrets' as const,
        itemId: 'agent-env:codex',
        value: { kind: 'agent_env', agentId: 'codex', env: { API_KEY: 'env-tok' } },
      },
      {
        domain: 'secrets' as const,
        itemId: 'plugin-secret:p0123456789ab',
        value: { kind: 'plugin_secret', pluginId: 'p0123456789ab', values: { token: 'pl-tok' } },
      },
      {
        domain: 'secrets' as const,
        itemId: 'bot-webhook-secret:Wh0123456789abcdefABCD',
        value: {
          kind: 'bot_webhook_secret',
          entryId: 'Wh0123456789abcdefABCD',
          secret: 'whsec-tok',
        },
      },
      {
        domain: 'secrets' as const,
        itemId: 'bot-channel-secret:bcc_0123456789abcdefABCD',
        value: {
          kind: 'bot_channel_secret',
          connectionId: 'bcc_0123456789abcdefABCD',
          values: { botToken: 'chan-tok' },
        },
      },
    ]

    // 1. Read-only marketKeys skips applySyncSecrets and reports market_keys_read_only for every item.
    const applySpy = vi.fn(async () => {})
    const readOnlyAdapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      marketKeys: {
        isReadOnly: () => true,
        contentsForHost: () => ({ values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }),
        applySyncSecrets: applySpy,
      },
      ownRelayKeys: {
        read: async () => ({}),
        set: async (id) => {
          if (id === 'lab') throw new Error('DPAPI encrypt failed')
        },
        delete: async () => {},
      },
      cloudflareToken: {
        read: async () => null,
        write: async () => {
          throw new Error('Sharing service is not ready')
        },
      },
    })

    const encodedLabId = encodeSyncItemId('service:own-relay-key:lab')
    const roRes = await readOnlyAdapter.applyRemoteChanges({
      settings: {},
      upserts: [
        ...marketUpserts,
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:home',
          value: { kind: 'own_relay_key', relayId: 'home', accessKey: 'krk_home_ok' },
        },
        {
          domain: 'secrets',
          itemId: encodedLabId,
          value: { kind: 'own_relay_key', relayId: 'lab', accessKey: 'krk_lab_fail' },
        },
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          value: { kind: 'cloudflare_token', apiToken: 'cf_token_7672_1234567890abcdef' },
        },
      ],
      deletes: [],
    })
    expect(applySpy).not.toHaveBeenCalled()
    for (const u of marketUpserts) {
      expect(roRes.upserts).toContainEqual({
        domain: 'secrets',
        itemId: u.itemId,
        status: 'failed',
        reason: 'market_keys_read_only',
      })
    }
    expect(roRes.upserts?.find((o) => o.itemId === 'service:own-relay-key:home')).toBeUndefined()
    expect(roRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: encodedLabId,
      status: 'failed',
      reason: 'DPAPI encrypt failed',
    })
    expect(roRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'service:cloudflare-token',
      status: 'failed',
      reason: 'Sharing service is not ready',
    })

    // 2. Writable marketKeys throwing on write + real Sharing failing Cloudflare connect/encryption.
    let cfEncryptionAvailable = false
    const cfAccountId = '0123456789abcdef0123456789abcdef'
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir: path.join(dir, 'artifacts'),
      host: {
        content: async () => {
          throw new Error('unused')
        },
        artifacts: async () => [],
      },
      kettu: {
        base: 'https://account.kettu.invalid',
        account: () => null,
        withToken: async () => {
          throw new Error('unused')
        },
      },
      viewerFiles: async () => [],
      locale: () => 'en',
      cipher: {
        encrypt: async (t) => t,
        decrypt: async (t) => t,
      },
      encryptionAvailable: async () => cfEncryptionAvailable,
      plainText: () => false,
      fetch: async (url) => {
        if (url.includes('/accounts?')) {
          return new Response(
            JSON.stringify({
              success: true,
              result: [
                { id: cfAccountId, name: 'No Sub 1' },
                { id: 'fedcba9876543210fedcba9876543210', name: 'No Sub 2' },
              ],
              result_info: { total_pages: 1 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(JSON.stringify({ success: false }), { status: 404 })
      },
    })

    const writeErrorAdapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      marketKeys: {
        isReadOnly: () => false,
        contentsForHost: () => ({ values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }),
        applySyncSecrets: async () => {
          throw new Error('EIO disk write failed')
        },
      },
      ownRelayKey: {
        read: async () => null,
        write: async () => {
          throw new Error('Keychain write rejected')
        },
      },
      cloudflareToken: {
        read: () => sharing.cloudflareToken(),
        write: (token) => sharing.applySyncedCloudflareToken(token),
      },
    })

    const writeErrRes = await writeErrorAdapter.applyRemoteChanges({
      settings: {},
      upserts: [
        marketUpserts[0]!,
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key',
          value: { kind: 'own_relay_key', accessKey: 'krk_legacy_fail' },
        },
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:lab',
          value: { kind: 'own_relay_key', relayId: 'lab', accessKey: 'krk_non_default' },
        },
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          value: { kind: 'cloudflare_token', apiToken: 'cf_test_token_1234567890abcdef1234567890' },
        },
      ],
      deletes: [],
    })
    expect(writeErrRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'provider-key:openai',
      status: 'failed',
      reason: 'EIO disk write failed',
    })
    expect(writeErrRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'service:own-relay-key',
      status: 'failed',
      reason: 'Keychain write rejected',
    })
    expect(writeErrRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'service:own-relay-key:lab',
      status: 'failed',
      reason: 'own_relay_keys_unavailable',
    })
    expect(writeErrRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'service:cloudflare-token',
      status: 'failed',
      reason: 'This system cannot encrypt the token.',
    })

    // Also verify Sharing multi-account with no workers.dev subdomain reports failed instead of silent success.
    cfEncryptionAvailable = true
    const noSubRes = await writeErrorAdapter.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          value: { kind: 'cloudflare_token', apiToken: 'cf_test_token_1234567890abcdef1234567890' },
        },
      ],
      deletes: [],
    })
    expect(noSubRes.upserts).toContainEqual({
      domain: 'secrets',
      itemId: 'service:cloudflare-token',
      status: 'failed',
      reason: 'Synced Cloudflare token matched accounts with no workers.dev subdomain',
    })

    // 3. Missing secret dependencies report *_unavailable instead of clearing pendingApply.
    const bareAdapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings })
    const bareRes = await bareAdapter.applyRemoteChanges({
      settings: {},
      upserts: [
        marketUpserts[0]!,
        {
          domain: 'secrets',
          itemId: 'ssh-secret:cred-1',
          value: { kind: 'ssh_secret', credentialId: 'cred-1', secret: { password: 'pw' } },
        },
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:home',
          value: { kind: 'own_relay_key', relayId: 'home', accessKey: 'krk_home' },
        },
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          value: { kind: 'cloudflare_token', apiToken: 'cf_test_token_1234567890abcdef1234567890' },
        },
      ],
      deletes: [],
    })
    expect(bareRes.upserts).toEqual(
      expect.arrayContaining([
        {
          domain: 'secrets',
          itemId: 'provider-key:openai',
          status: 'failed',
          reason: 'market_keys_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'ssh-secret:cred-1',
          status: 'failed',
          reason: 'ssh_secrets_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'service:own-relay-key:home',
          status: 'failed',
          reason: 'own_relay_keys_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          status: 'failed',
          reason: 'cloudflare_token_unavailable',
        },
      ]),
    )
  })

  it('never pushes DELETE tombstones when marketKeys, ownRelayKeys, or cloudflareToken fail to apply, and retries cleanly after recovery', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'dev-a-7672')
    const dirB = path.join(root, 'dev-b-7672')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)

    let allowEncryptB = false
    const flip = (bytes: Buffer): Buffer => Buffer.from(bytes.map((b) => b ^ 0x5a))
    const cipherA: import('../remote-identity').IdentityCipher = {
      available: async () => true,
      encrypt: async (text) => flip(Buffer.from(text, 'utf8')),
      decrypt: async (buf) => ({ result: flip(buf).toString('utf8'), shouldReEncrypt: false }),
      plainText: () => false,
    }
    const cipherB: import('../remote-identity').IdentityCipher = {
      available: async () => allowEncryptB,
      encrypt: async (text) => {
        if (!allowEncryptB) throw new Error('Keychain unavailable')
        return flip(Buffer.from(text, 'utf8'))
      },
      decrypt: async (buf) => ({ result: flip(buf).toString('utf8'), shouldReEncrypt: false }),
      plainText: () => false,
    }

    const marketKeysA = await MarketKeys.load({
      file: marketKeysFile(dirA),
      cipher: cipherA,
      plainTextAllowed: false,
      servers: () => [],
      changed: () => {},
      log: testLogger,
    })
    const marketKeysB = await MarketKeys.load({
      file: marketKeysFile(dirB),
      cipher: cipherB,
      plainTextAllowed: false,
      servers: () => [],
      changed: () => {},
      log: testLogger,
    })

    // Seed Device A with marketKeys, multi-ID ownRelayKeys, and cloudflareToken.
    await marketKeysA.setProviderKey('deepseek', 'sk-deepseek-keep-7672')
    await marketKeysA.setPluginSecret('p0123456789ab', 'apiToken', 'pl-secret-keep-7672')
    await marketKeysA.setBotWebhookSecret('Wh0123456789abcdefABCD', 'whsec-keep-7672')

    const relayKeysA: Record<string, string> = {
      home: 'krk_home_keep_7672',
      lab: 'krk_lab_keep_7672',
    }
    let cfTokenA: string | null = 'cf_token_keep_7672_1234567890abcdef1234'

    const relayKeysB: Record<string, string> = {}
    let cfTokenB: string | null = null
    let failOwnRelayLabWrite = true
    let failCloudflareWrite = true

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      marketKeys: marketKeysA,
      ownRelayKeys: {
        read: async () => ({ ...relayKeysA }),
        set: async (id, key) => {
          relayKeysA[id] = key
        },
        delete: async (id) => {
          delete relayKeysA[id]
        },
      },
      cloudflareToken: {
        read: async () => cfTokenA,
        write: async (token) => {
          cfTokenA = token
        },
      },
    })

    const makeAdapterB = (mk: MarketKeys): DesktopLocalSyncAdapter =>
      new DesktopLocalSyncAdapter({
        userDataPath: dirB,
        settings: settingsB,
        marketKeys: mk,
        ownRelayKeys: {
          read: async () => ({ ...relayKeysB }),
          set: async (id, key) => {
            if (id === 'lab' && failOwnRelayLabWrite) {
              throw new Error('Transient disk write error on lab key')
            }
            relayKeysB[id] = key
          },
          delete: async (id) => {
            delete relayKeysB[id]
          },
        },
        cloudflareToken: {
          read: async () => cfTokenB,
          write: async (token) => {
            if (failCloudflareWrite) throw new Error('Sharing service is not ready')
            cfTokenB = token
          },
        },
      })

    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'dev-a-7672',
      getDeviceName: () => 'Device-A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'fake-token',
      keyStore: keyStoreA,
      adapter: adapterA,
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'dev-b-7672',
      getDeviceName: () => 'Device-B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'fake-token',
      keyStore: keyStoreB,
      adapter: makeAdapterB(marketKeysB),
      createBackend: () => vault,
    })

    await serviceA.start()
    await serviceB.start()
    try {
      const { state: stateA, recovery } = await serviceA.enableFresh()
      expect(stateA.error).toBeNull()

      // Device B restores while marketKeys encryption, ownRelayKeys['lab'], and cloudflareToken writes fail.
      // Notice reads succeed (empty/null), so unavailableScopes does NOT shield these items.
      const stateB = await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(stateB.error).toBeNull()

      // 'home' succeeded while failed secrets remained unapplied on Device B.
      expect(relayKeysB.home).toBe('krk_home_keep_7672')
      expect(relayKeysB.lab).toBeUndefined()
      expect(cfTokenB).toBeNull()
      expect(marketKeysB.contentsForHost().providerKeys).toBeUndefined()

      // Trigger another sync on Device B while writes still fail, then sync Device A.
      expect((await serviceB.syncNow()).error).toBeNull()
      expect((await serviceA.syncNow()).error).toBeNull()

      // Zero DELETE tombstones were pushed: Device A and the cloud vault must remain completely intact.
      expect(marketKeysA.contentsForHost().providerKeys).toEqual({
        deepseek: 'sk-deepseek-keep-7672',
      })
      expect(marketKeysA.contentsForHost().pluginSecrets).toEqual({
        p0123456789ab: { apiToken: 'pl-secret-keep-7672' },
      })
      expect(marketKeysA.contentsForHost().botWebhookSecrets).toEqual({
        Wh0123456789abcdefABCD: 'whsec-keep-7672',
      })
      expect(relayKeysA).toEqual({
        home: 'krk_home_keep_7672',
        lab: 'krk_lab_keep_7672',
      })
      expect(cfTokenA).toBe('cf_token_keep_7672_1234567890abcdef1234')

      // Simulate restart of Device B with recovered encryption/disk/sharing readiness.
      serviceB.stop()
      allowEncryptB = true
      failOwnRelayLabWrite = false
      failCloudflareWrite = false

      const recoveredServiceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'dev-b-7672',
        getDeviceName: () => 'Device-B',
        getAccountStatus: () => PRO_ACCOUNT,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'fake-token',
        keyStore: keyStoreB,
        adapter: makeAdapterB(marketKeysB),
        createBackend: () => vault,
      })
      await recoveredServiceB.start()
      try {
        expect((await recoveredServiceB.syncNow()).error).toBeNull()
        expect(marketKeysB.contentsForHost().providerKeys).toEqual({
          deepseek: 'sk-deepseek-keep-7672',
        })
        expect(marketKeysB.contentsForHost().pluginSecrets).toEqual({
          p0123456789ab: { apiToken: 'pl-secret-keep-7672' },
        })
        expect(marketKeysB.contentsForHost().botWebhookSecrets).toEqual({
          Wh0123456789abcdefABCD: 'whsec-keep-7672',
        })
        expect(relayKeysB).toEqual({
          home: 'krk_home_keep_7672',
          lab: 'krk_lab_keep_7672',
        })
        expect(cfTokenB).toBe('cf_token_keep_7672_1234567890abcdef1234')

        // Final sync on Device A confirms complete convergence without any deletions.
        expect((await serviceA.syncNow()).error).toBeNull()
        expect(marketKeysA.contentsForHost().providerKeys).toEqual({
          deepseek: 'sk-deepseek-keep-7672',
        })
        expect(relayKeysA).toEqual({
          home: 'krk_home_keep_7672',
          lab: 'krk_lab_keep_7672',
        })
        expect(cfTokenA).toBe('cf_token_keep_7672_1234567890abcdef1234')
      } finally {
        recoveredServiceB.stop()
      }
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })

  it('protects remote marketKeys and read-only disk file when MarketKeys degrades to read-only and recovers on reload', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'mk-ro-a-7672')
    const dirB = path.join(root, 'mk-ro-b-7672')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)

    const flip = (bytes: Buffer): Buffer => Buffer.from(bytes.map((b) => b ^ 0x5a))
    const makeCipher = (available: boolean): import('../remote-identity').IdentityCipher => ({
      available: async () => available,
      encrypt: async (text) => flip(Buffer.from(text, 'utf8')),
      decrypt: async (buf) => {
        if (!available) throw new Error('Keychain locked')
        return { result: flip(buf).toString('utf8'), shouldReEncrypt: false }
      },
      plainText: () => false,
    })

    const keysA = await MarketKeys.load({
      file: marketKeysFile(dirA),
      cipher: makeCipher(true),
      plainTextAllowed: false,
      servers: () => [],
      changed: () => {},
      log: testLogger,
    })
    const keysB = await MarketKeys.load({
      file: marketKeysFile(dirB),
      cipher: makeCipher(true),
      plainTextAllowed: false,
      servers: () => [],
      changed: () => {},
      log: testLogger,
    })

    await keysA.setProviderKey('openai', 'sk-ro-existing-7672')
    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()

    const serviceA = new ConfigSyncService({
      userDataPath: dirA,
      getDeviceId: () => 'mk-ro-a',
      getDeviceName: () => 'Mac-A',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'fake-token',
      keyStore: keyStoreA,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirA,
        settings: settingsA,
        marketKeys: keysA,
      }),
      createBackend: () => vault,
    })
    const serviceB = new ConfigSyncService({
      userDataPath: dirB,
      getDeviceId: () => 'mk-ro-b',
      getDeviceName: () => 'Mac-B',
      getAccountStatus: () => PRO_ACCOUNT,
      isCloudEnabled: () => true,
      getAccessToken: async () => 'fake-token',
      keyStore: keyStoreB,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirB,
        settings: settingsB,
        marketKeys: keysB,
      }),
      createBackend: () => vault,
    })

    await serviceA.start()
    await serviceB.start()
    try {
      const { recovery } = await serviceA.enableFresh()
      await serviceB.restoreWithRecoveryCode(recovery.recoveryCode)
      expect(keysB.contentsForHost().providerKeys).toEqual({ openai: 'sk-ro-existing-7672' })

      // Reload Device B's MarketKeys while keychain encryption is unavailable (read-only).
      const encryptedBefore = await readFile(marketKeysFile(dirB), 'utf8')
      const degradedB = await MarketKeys.load({
        file: marketKeysFile(dirB),
        cipher: makeCipher(false),
        plainTextAllowed: false,
        servers: () => [],
        changed: () => {},
        log: testLogger,
      })
      expect(degradedB.isReadOnly()).toBe(true)

      // Device A adds a new provider key and syncs.
      await keysA.setProviderKey('anthropic', 'sk-ro-added-7672')
      expect((await serviceA.syncNow()).error).toBeNull()

      serviceB.stop()
      const degradedAdapterB = new DesktopLocalSyncAdapter({
        userDataPath: dirB,
        settings: settingsB,
        marketKeys: degradedB,
      })
      const degradedServiceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'mk-ro-b',
        getDeviceName: () => 'Mac-B',
        getAccountStatus: () => PRO_ACCOUNT,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'fake-token',
        keyStore: keyStoreB,
        adapter: degradedAdapterB,
        createBackend: () => vault,
      })
      await degradedServiceB.start()
      try {
        expect((await degradedServiceB.syncNow()).error).toBeNull()
        expect(await readFile(marketKeysFile(dirB), 'utf8')).toBe(encryptedBefore)
      } finally {
        degradedServiceB.stop()
      }

      // Direct applyRemoteChanges against read-only MarketKeys reports failed and preserves disk.
      const directRes = await degradedAdapterB.applyRemoteChanges({
        settings: {},
        upserts: [
          {
            domain: 'secrets',
            itemId: 'provider-key:anthropic',
            value: { kind: 'provider_key', providerId: 'anthropic', apiKey: 'sk-ro-added-7672' },
          },
        ],
        deletes: [{ domain: 'secrets', itemId: 'provider-key:openai' }],
      })
      expect(directRes.upserts).toContainEqual({
        domain: 'secrets',
        itemId: 'provider-key:anthropic',
        status: 'failed',
        reason: 'market_keys_read_only',
      })
      expect(directRes.deletes).toContainEqual({
        domain: 'secrets',
        itemId: 'provider-key:openai',
        status: 'failed',
        reason: 'market_keys_read_only',
      })
      expect(await readFile(marketKeysFile(dirB), 'utf8')).toBe(encryptedBefore)

      // Recover Device B's MarketKeys and verify both keys converge intact on A and B.
      const recoveredB = await MarketKeys.load({
        file: marketKeysFile(dirB),
        cipher: makeCipher(true),
        plainTextAllowed: false,
        servers: () => [],
        changed: () => {},
        log: testLogger,
      })
      expect(recoveredB.isReadOnly()).toBe(false)
      const recoveredServiceB = new ConfigSyncService({
        userDataPath: dirB,
        getDeviceId: () => 'mk-ro-b',
        getDeviceName: () => 'Mac-B',
        getAccountStatus: () => PRO_ACCOUNT,
        isCloudEnabled: () => true,
        getAccessToken: async () => 'fake-token',
        keyStore: keyStoreB,
        adapter: new DesktopLocalSyncAdapter({
          userDataPath: dirB,
          settings: settingsB,
          marketKeys: recoveredB,
        }),
        createBackend: () => vault,
      })
      await recoveredServiceB.start()
      try {
        expect((await recoveredServiceB.syncNow()).error).toBeNull()
        expect((await serviceA.syncNow()).error).toBeNull()
        expect(recoveredB.contentsForHost().providerKeys).toEqual({
          openai: 'sk-ro-existing-7672',
          anthropic: 'sk-ro-added-7672',
        })
        expect(keysA.contentsForHost().providerKeys).toEqual({
          openai: 'sk-ro-existing-7672',
          anthropic: 'sk-ro-added-7672',
        })
      } finally {
        recoveredServiceB.stop()
      }
    } finally {
      serviceA.stop()
      serviceB.stop()
    }
  })
})

describe('DesktopLocalSyncAdapter remote delete failure reporting and anti-resurrection (#7775)', () => {
  it('reports failed delete outcomes across local stores, filesystem rm, secrets, hosts-network, and stage-2 agent-host deletes', async () => {
    const dir = path.join(root, 'delete-outcomes-7775')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    // 1. Missing optional store dependencies report *_unavailable for every domain delete.
    const bareAdapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings })
    const encodedRelayKeyId = encodeSyncItemId('service:own-relay-key:lab')
    const bareDeletes = [
      { domain: 'themes' as const, itemId: 'ocean-dark' },
      { domain: 'themes' as const, itemId: 'tweak:ocean-dark' },
      { domain: 'optional' as const, itemId: 'ssh-bookmark:srv-1' },
      { domain: 'optional' as const, itemId: 'ssh-credential:cred-1' },
      { domain: 'hosts-network' as const, itemId: 'ssh-bookmark:srv-2' },
      { domain: 'hosts-network' as const, itemId: 'ssh-credential:cred-2' },
      { domain: 'hosts-network' as const, itemId: 'host-alias:host-1' },
      { domain: 'secrets' as const, itemId: 'provider-key:openai' },
      { domain: 'secrets' as const, itemId: 'ssh-secret:cred-1' },
      { domain: 'secrets' as const, itemId: encodedRelayKeyId },
      { domain: 'secrets' as const, itemId: 'service:cloudflare-token' },
      { domain: 'skills' as const, itemId: 'custom:local:00000000-0000-4000-8000-000000000001' },
      { domain: 'plugins' as const, itemId: 'kettu:acme/demo' },
      { domain: 'optional' as const, itemId: 'bot-persona:bot-1' },
      { domain: 'optional' as const, itemId: 'routine:r-1' },
      { domain: 'optional' as const, itemId: 'model-provider:prov-1' },
      { domain: 'memory' as const, itemId: 'global:fact-1' },
    ]
    const bareRes = await bareAdapter.applyRemoteChanges({
      settings: {},
      upserts: [],
      deletes: bareDeletes,
    })
    expect(bareRes.deletes).toEqual(
      expect.arrayContaining([
        {
          domain: 'themes',
          itemId: 'ocean-dark',
          status: 'failed',
          reason: 'theme_store_unavailable',
        },
        {
          domain: 'themes',
          itemId: 'tweak:ocean-dark',
          status: 'failed',
          reason: 'theme_store_unavailable',
        },
        {
          domain: 'optional',
          itemId: 'ssh-bookmark:srv-1',
          status: 'failed',
          reason: 'ssh_vault_unavailable',
        },
        {
          domain: 'optional',
          itemId: 'ssh-credential:cred-1',
          status: 'failed',
          reason: 'ssh_vault_unavailable',
        },
        {
          domain: 'hosts-network',
          itemId: 'ssh-bookmark:srv-2',
          status: 'failed',
          reason: 'ssh_vault_unavailable',
        },
        {
          domain: 'hosts-network',
          itemId: 'ssh-credential:cred-2',
          status: 'failed',
          reason: 'ssh_vault_unavailable',
        },
        {
          domain: 'hosts-network',
          itemId: 'host-alias:host-1',
          status: 'failed',
          reason: 'host_aliases_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'provider-key:openai',
          status: 'failed',
          reason: 'market_keys_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'ssh-secret:cred-1',
          status: 'failed',
          reason: 'ssh_secrets_unavailable',
        },
        {
          domain: 'secrets',
          itemId: encodedRelayKeyId,
          status: 'failed',
          reason: 'own_relay_keys_unavailable',
        },
        {
          domain: 'secrets',
          itemId: 'service:cloudflare-token',
          status: 'failed',
          reason: 'cloudflare_token_unavailable',
        },
        {
          domain: 'skills',
          itemId: 'custom:local:00000000-0000-4000-8000-000000000001',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
        {
          domain: 'plugins',
          itemId: 'kettu:acme/demo',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
        {
          domain: 'optional',
          itemId: 'bot-persona:bot-1',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
        {
          domain: 'optional',
          itemId: 'routine:r-1',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
        {
          domain: 'optional',
          itemId: 'model-provider:prov-1',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
        {
          domain: 'memory',
          itemId: 'global:fact-1',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
      ]),
    )

    // 2. Throwing delete handlers, filesystem rm errors (non-recursive rm on directory path),
    //    legacy ownRelayKey failure, and stage-2 agent-host per-item delete outcomes are reported.
    await mkdir(path.join(dir, USER_COMMANDS_DIR, 'locked-cmd.md'), { recursive: true })
    await mkdir(path.join(dir, 'workflows', 'locked-wf.yaml'), { recursive: true })
    const removeOwnRelaySpy = vi
      .spyOn(settings, 'removeOwnRelay')
      .mockImplementation((id: string) => {
        if (id === 'bad-relay') throw new Error('relay settings locked')
        return null
      })

    try {
      const failingAdapter = new DesktopLocalSyncAdapter({
        userDataPath: dir,
        settings,
        themes: {
          removeSyncedTheme: async () => {
            throw new Error('theme rm EBUSY')
          },
          removeSyncedThemeTweak: async () => {
            throw new Error('tweak rm EBUSY')
          },
        } as unknown as ThemeStore,
        sshVault: {
          deleteServers: async () => {
            throw new Error('ssh vault write failed')
          },
          deleteSyncedCredentials: async () => {
            throw new Error('ssh cred delete failed')
          },
        } as unknown as SshVault,
        marketKeys: {
          isReadOnly: () => false,
          contentsForHost: () => ({ values: {}, oauth: {}, agentEnv: {}, pluginSecrets: {} }),
          applySyncSecrets: async () => {
            throw new Error('market keys persist EIO')
          },
        },
        sshSecrets: {
          isReadOnly: () => false,
          pushPayload: () => ({ byId: {}, plainText: true }),
          set: async () => {},
          delete: async () => {
            throw new Error('ssh secrets persist EIO')
          },
        },
        ownRelayKey: {
          read: async () => null,
          write: async () => {
            throw new Error('legacy relay key delete denied')
          },
        },
        cloudflareToken: {
          read: async () => null,
          write: async () => {
            throw new Error('cloudflare disconnect failed')
          },
        },
        hostAliases: {
          list: () => [],
          apply: () => {},
          remove: () => {
            throw new Error('host alias store locked')
          },
        },
        agentHost: {
          readSnapshot: async () => null,
          applyChanges: async () => ({
            appliedCustomSkills: [],
            warnings: [],
            outcomes: {
              customSkillDeletes: [{ status: 'failed', reason: 'skill rm EBUSY' }],
              pluginDeletes: [{ status: 'failed', reason: 'plugin uninstall locked' }],
              botDeletes: [{ status: 'failed', reason: 'bot delete locked' }],
              routineDeletes: [{ status: 'failed', reason: 'routine delete locked' }],
              providerDeletes: [{ status: 'failed', reason: 'provider delete locked' }],
              memoryDeletes: [
                { status: 'deferred', reason: 'unmapped_project' },
                { status: 'failed', reason: 'memory delete EIO' },
              ],
            },
          }),
        },
      })

      const failRes = await failingAdapter.applyRemoteChanges({
        settings: {},
        upserts: [],
        deletes: [
          { domain: 'themes', itemId: 'sunset' },
          { domain: 'themes', itemId: 'tweak:sunset' },
          { domain: 'commands-roles', itemId: 'command:locked-cmd' },
          { domain: 'workflows', itemId: 'locked-wf' },
          { domain: 'hosts-network', itemId: 'own-relay:bad-relay' },
          { domain: 'hosts-network', itemId: 'host-alias:host-err' },
          { domain: 'hosts-network', itemId: 'ssh-bookmark:srv-err' },
          { domain: 'hosts-network', itemId: 'ssh-credential:cred-err' },
          { domain: 'secrets', itemId: 'provider-key:anthropic' },
          { domain: 'secrets', itemId: 'ssh-secret:cred-err' },
          { domain: 'secrets', itemId: 'service:own-relay-key' },
          { domain: 'secrets', itemId: 'service:own-relay-key:lab' },
          { domain: 'secrets', itemId: 'service:cloudflare-token' },
          { domain: 'skills', itemId: 'custom:local:00000000-0000-4000-8000-000000000002' },
          { domain: 'plugins', itemId: 'kettu:acme/fail' },
          { domain: 'optional', itemId: 'bot-persona:bot-fail' },
          { domain: 'optional', itemId: 'routine:r-fail' },
          { domain: 'optional', itemId: 'model-provider:prov-fail' },
          { domain: 'memory', itemId: 'project:alpha:m1' },
          { domain: 'memory', itemId: 'global:m2' },
        ],
      })

      expect(failRes.deletes).toEqual(
        expect.arrayContaining([
          { domain: 'themes', itemId: 'sunset', status: 'failed', reason: 'theme rm EBUSY' },
          { domain: 'themes', itemId: 'tweak:sunset', status: 'failed', reason: 'tweak rm EBUSY' },
          expect.objectContaining({
            domain: 'commands-roles',
            itemId: 'command:locked-cmd',
            status: 'failed',
          }),
          expect.objectContaining({
            domain: 'workflows',
            itemId: 'locked-wf',
            status: 'failed',
          }),
          {
            domain: 'hosts-network',
            itemId: 'own-relay:bad-relay',
            status: 'failed',
            reason: 'relay settings locked',
          },
          {
            domain: 'hosts-network',
            itemId: 'host-alias:host-err',
            status: 'failed',
            reason: 'host alias store locked',
          },
          {
            domain: 'hosts-network',
            itemId: 'ssh-bookmark:srv-err',
            status: 'failed',
            reason: 'ssh vault write failed',
          },
          {
            domain: 'hosts-network',
            itemId: 'ssh-credential:cred-err',
            status: 'failed',
            reason: 'ssh cred delete failed',
          },
          {
            domain: 'secrets',
            itemId: 'provider-key:anthropic',
            status: 'failed',
            reason: 'market keys persist EIO',
          },
          {
            domain: 'secrets',
            itemId: 'ssh-secret:cred-err',
            status: 'failed',
            reason: 'ssh secrets persist EIO',
          },
          {
            domain: 'secrets',
            itemId: 'service:own-relay-key',
            status: 'failed',
            reason: 'legacy relay key delete denied',
          },
          {
            domain: 'secrets',
            itemId: 'service:own-relay-key:lab',
            status: 'failed',
            reason: 'own_relay_keys_unavailable',
          },
          {
            domain: 'secrets',
            itemId: 'service:cloudflare-token',
            status: 'failed',
            reason: 'cloudflare disconnect failed',
          },
          {
            domain: 'skills',
            itemId: 'custom:local:00000000-0000-4000-8000-000000000002',
            status: 'failed',
            reason: 'skill rm EBUSY',
          },
          {
            domain: 'plugins',
            itemId: 'kettu:acme/fail',
            status: 'failed',
            reason: 'plugin uninstall locked',
          },
          {
            domain: 'optional',
            itemId: 'bot-persona:bot-fail',
            status: 'failed',
            reason: 'bot delete locked',
          },
          {
            domain: 'optional',
            itemId: 'routine:r-fail',
            status: 'failed',
            reason: 'routine delete locked',
          },
          {
            domain: 'optional',
            itemId: 'model-provider:prov-fail',
            status: 'failed',
            reason: 'provider delete locked',
          },
          {
            domain: 'memory',
            itemId: 'project:alpha:m1',
            status: 'deferred',
            reason: 'unmapped_project',
          },
          {
            domain: 'memory',
            itemId: 'global:m2',
            status: 'failed',
            reason: 'memory delete EIO',
          },
        ]),
      )
    } finally {
      removeOwnRelaySpy.mockRestore()
    }
  })

  it('prevents deleted themes, relay keys, and host-managed memories from resurrecting when Device B fails to delete locally', async () => {
    const vault = new FakeSyncVaultServer()
    const dirA = path.join(root, 'e2e-7775-a')
    const dirB = path.join(root, 'e2e-7775-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const makeThemeStore = async (userDataPath: string): Promise<ThemeStore> => {
      const dir = path.join(userDataPath, 'themes')
      const sourcesFile = path.join(userDataPath, 'theme-sources.json')
      const pluginFile = path.join(userDataPath, 'plugin-themes.json')
      return new ThemeStore(
        await readThemeFolder(dir),
        await readThemeSources(sourcesFile),
        await readPluginThemes(pluginFile),
        BUILTIN_THEME_ID,
        {
          dir,
          sourcesFile,
          pluginFile,
          select: () => {},
          changed: () => {},
        },
      )
    }
    const themesA = await makeThemeStore(dirA)
    const themesB = await makeThemeStore(dirB)

    const sampleTheme: Theme = {
      name: 'Nordic Slate',
      author: 'Kettu Test',
      version: '1.0.0',
      light: {
        colors: {
          'bg-app': '#f8fafc',
          'bg-sidebar': '#eef2f6',
          'text-primary': '#0f172a',
        },
      },
      dark: {
        colors: {
          'bg-app': '#0f172a',
          'bg-sidebar': '#1e293b',
          'text-primary': '#f8fafc',
        },
      },
    }
    await themesA.applySyncedTheme({ id: 'nordic-slate', kind: 'custom', theme: sampleTheme })

    const relayKeysA: Record<string, string> = { lab: 'krk_lab_7775_1234567890abcdef' }
    const relayKeysB: Record<string, string> = {}
    const memoriesA = new Map<string, { title: string; description: string; body: string }>([
      ['rule-1', { title: 'Rule 1', description: 'Keep clean', body: 'Do not resurrect' }],
    ])
    const memoriesB = new Map<string, { title: string; description: string; body: string }>()

    let failThemeDeleteB = false
    let failRelayKeyDeleteB = false
    let failMemoryDeleteB = false

    const makeMemoryBridge = (
      store: Map<string, { title: string; description: string; body: string }>,
      shouldFailDelete: () => boolean,
    ): HostConfigSyncBridge =>
      new AgentHostSyncBridge({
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
        memory: {
          list: async (scope) => {
            if (scope.layer !== 'global') return []
            return [...store.entries()].map(([id, val]) => ({
              id,
              layer: 'global' as const,
              title: val.title,
              description: val.description,
              body: val.body,
              source: { agentId: null, sessionId: null },
              updatedAt: 1_706_200_000_000,
              createdAt: 1_706_200_000_000,
            }))
          },
          syncUpsert: async (_scope, entry) => {
            store.set(entry.id, {
              title: entry.title,
              description: entry.description,
              body: entry.body,
            })
          },
          deletions: async (scope) =>
            scope.layer === 'global' && !store.has('rule-1') ? [{ id: 'rule-1', content: '' }] : [],
          syncDelete: async (_scope, id) => {
            if (shouldFailDelete()) throw new Error('memory store EBUSY')
            store.delete(id)
          },
        },
        listProjects: () => [],
      })

    const origRemoveThemeB = themesB.removeSyncedTheme.bind(themesB)
    const removeThemeSpyB = vi
      .spyOn(themesB, 'removeSyncedTheme')
      .mockImplementation(async (id: string) => {
        if (failThemeDeleteB) throw new Error('theme file locked EBUSY')
        return origRemoveThemeB(id)
      })

    const adapterA = new DesktopLocalSyncAdapter({
      userDataPath: dirA,
      settings: settingsA,
      themes: themesA,
      ownRelayKeys: {
        read: async () => ({ ...relayKeysA }),
        set: async (id, key) => {
          relayKeysA[id] = key
        },
        delete: async (id) => {
          delete relayKeysA[id]
        },
      },
      agentHost: makeMemoryBridge(memoriesA, () => false),
    })

    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      themes: themesB,
      ownRelayKeys: {
        read: async () => ({ ...relayKeysB }),
        set: async (id, key) => {
          relayKeysB[id] = key
        },
        delete: async (id) => {
          if (failRelayKeyDeleteB) throw new Error('keychain locked on delete')
          delete relayKeysB[id]
        },
      },
      agentHost: makeMemoryBridge(memoriesB, () => failMemoryDeleteB),
    })

    const keyStoreA = new InMemorySyncKeyStore()
    const keyStoreB = new InMemorySyncKeyStore()
    const managerA = new ConfigSyncManager({
      accountId: 'acc-e2e-7775',
      deviceId: 'dev-a-7775',
      dataDir: path.join(dirA, 'sync'),
      keyStore: keyStoreA,
      backend: vault,
      adapter: adapterA,
      enabledDomains: ['themes', 'secrets', 'memory'],
      requireExecutableGate: false,
    })
    const makeManagerB = () =>
      new ConfigSyncManager({
        accountId: 'acc-e2e-7775',
        deviceId: 'dev-b-7775',
        dataDir: path.join(dirB, 'sync'),
        keyStore: keyStoreB,
        backend: vault,
        adapter: adapterB,
        enabledDomains: ['themes', 'secrets', 'memory'],
        requireExecutableGate: false,
      })

    try {
      const { recoveryCode } = await managerA.initializeNewKey()
      const managerB = makeManagerB()
      await managerB.importRecoveryCode(recoveryCode)

      expect((await managerA.sync()).status).toBe('ok')
      expect((await managerB.sync()).status).toBe('ok')
      expect((await themesB.syncInputs()).some((t) => t.id === 'nordic-slate')).toBe(true)
      expect(relayKeysB.lab).toBe('krk_lab_7775_1234567890abcdef')
      expect(memoriesB.has('rule-1')).toBe(true)
      const cursorBeforeDelete = (await managerB.getStatus()).cursor

      // Device A deletes theme, relay key, and memory, then pushes tombstones.
      await themesA.removeSyncedTheme('nordic-slate')
      delete relayKeysA.lab
      memoriesA.delete('rule-1')
      const delA = await managerA.sync()
      expect(delA.status).toBe('ok')
      expect(delA.deleted).toBe(3)

      // Device B fails all three local deletes -> cursor stays back, items stay locally undeleted.
      failThemeDeleteB = true
      failRelayKeyDeleteB = true
      failMemoryDeleteB = true
      const failB1 = await managerB.sync()
      expect(failB1.status).toBe('ok')
      expect(failB1.pushed).toBe(0)
      expect((await managerB.getStatus()).cursor).toBe(cursorBeforeDelete)
      expect((await themesB.syncInputs()).some((t) => t.id === 'nordic-slate')).toBe(true)
      expect(relayKeysB.lab).toBe('krk_lab_7775_1234567890abcdef')
      expect(memoriesB.has('rule-1')).toBe(true)

      // Restart Device B while local deletes still fail -> zero pushes, zero resurrection on Device A.
      const restartedB = makeManagerB()
      const failB2 = await restartedB.sync()
      expect(failB2.status).toBe('ok')
      expect(failB2.pushed).toBe(0)
      expect((await restartedB.getStatus()).cursor).toBe(cursorBeforeDelete)

      const checkA = await managerA.sync()
      expect(checkA.status).toBe('ok')
      expect((await themesA.syncInputs()).some((t) => t.id === 'nordic-slate')).toBe(false)
      expect(relayKeysA.lab).toBeUndefined()
      expect(memoriesA.has('rule-1')).toBe(false)

      // Recover local stores on Device B -> pending deletes apply, cursor advances, full convergence.
      failThemeDeleteB = false
      failRelayKeyDeleteB = false
      failMemoryDeleteB = false
      const recoverB = await restartedB.sync()
      expect(recoverB.status).toBe('ok')
      expect(recoverB.pushed).toBe(0)
      expect((await restartedB.getStatus()).cursor).toBeGreaterThan(cursorBeforeDelete)
      expect((await themesB.syncInputs()).some((t) => t.id === 'nordic-slate')).toBe(false)
      expect(relayKeysB.lab).toBeUndefined()
      expect(memoriesB.has('rule-1')).toBe(false)

      // Follow-up sync confirms zero uploads and permanent deletion on both devices.
      expect((await restartedB.sync()).pushed).toBe(0)
      expect((await managerA.sync()).pushed).toBe(0)
      expect((await themesA.syncInputs()).some((t) => t.id === 'nordic-slate')).toBe(false)
      expect(relayKeysA.lab).toBeUndefined()
      expect(memoriesA.has('rule-1')).toBe(false)
    } finally {
      removeThemeSpyB.mockRestore()
    }
  })
})

describe('DesktopLocalSyncAdapter settings and client-prefs field-level merge (#7774)', () => {
  it('merges same-batch settings and client-prefs per field across appearance, general, and usage without dropping sibling preferences', async () => {
    const dir = path.join(root, 'merge-7774-disjoint')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    settings.update({
      appearance: {
        theme: 'light',
        colorTheme: BUILTIN_THEME_ID,
        themeMix: {},
        effortStyle: 'morph',
        effortGlow: false,
        textSize: 15,
        codeSize: 12,
        conversationWidth: 'standard',
        zoom: 1,
        reduceMotion: 'system',
        sidebarActivityTime: true,
        sidebarHover: true,
      },
      general: {
        language: 'en',
        defaultAgent: null,
        sendKey: 'enter',
        sessionTitles: true,
      },
      usage: {
        sidebar: 'today',
        tokenUnit: 'locale',
        indicators: ['context', 'quota', 'reset'],
      },
    })

    const adapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings })
    await adapter.applyRemoteChanges({
      settings: {
        'appearance.sidebarHover': false,
        'general.sessionTitles': false,
        'usage.sidebar': 'cost',
      },
      upserts: [
        {
          domain: 'client-prefs',
          itemId: 'prefs:default',
          value: {
            kind: 'client_prefs',
            fields: {
              'appearance.theme': 'dark',
              'appearance.colorTheme': 'nordic-slate',
              'appearance.themeMix': { code: BUILTIN_THEME_ID },
              'appearance.effortStyle': 'vernier',
              'appearance.effortGlow': true,
              'appearance.textSize': 'large',
              'appearance.codeSize': 'small',
              'appearance.conversationWidth': 'wide',
              'appearance.zoom': 1.1,
              'appearance.reduceMotion': 'always',
              'appearance.sidebarActivityTime': false,
              'general.language': 'zh-CN',
              'general.defaultAgent': 'codex',
              'general.sendKey': 'mod-enter',
              'usage.tokenUnit': 'kmb',
              'usage.indicators': ['context', 'quota'],
            },
          },
        },
      ],
      deletes: [],
    })

    const updated = settings.get()
    expect(updated.appearance.sidebarHover).toBe(false)
    expect(updated.appearance.theme).toBe('dark')
    expect(updated.appearance.colorTheme).toBe('nordic-slate')
    expect(updated.appearance.themeMix).toEqual({ code: BUILTIN_THEME_ID })
    expect(updated.appearance.effortStyle).toBe('vernier')
    expect(updated.appearance.effortGlow).toBe(true)
    expect(updated.appearance.textSize).toBe(16)
    expect(updated.appearance.codeSize).toBe(11)
    expect(updated.appearance.conversationWidth).toBe('wide')
    expect(updated.appearance.zoom).toBe(1.1)
    expect(updated.appearance.reduceMotion).toBe('always')
    expect(updated.appearance.sidebarActivityTime).toBe(false)
    expect(updated.general.sessionTitles).toBe(false)
    expect(updated.general.language).toBe('zh-CN')
    expect(updated.general.defaultAgent).toBe('codex')
    expect(updated.general.sendKey).toBe('mod-enter')
    expect(updated.usage.sidebar).toBe('cost')
    expect(updated.usage.tokenUnit).toBe('kmb')
    expect(updated.usage.indicators).toEqual(['context', 'quota'])
  })

  it('keeps explicit batch.settings precedence on overlapping fields and whole-replaced objects while applying remaining client-prefs fields', async () => {
    const dir = path.join(root, 'merge-7774-precedence')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    settings.update({
      appearance: {
        theme: 'system',
        themeMix: { code: BUILTIN_THEME_ID },
        textSize: 15,
        zoom: 1,
        sidebarHover: true,
      },
      startModes: {},
    })

    const adapter = new DesktopLocalSyncAdapter({ userDataPath: dir, settings })
    await adapter.applyRemoteChanges({
      settings: {
        'appearance.sidebarHover': false,
        'appearance.theme': 'light',
        'appearance.themeMix': {},
        'appearance.zoom': undefined,
        startModes: { 'claude-code': 'acceptEdits' },
      },
      upserts: [
        {
          domain: 'client-prefs',
          itemId: 'prefs:default',
          value: {
            kind: 'client_prefs',
            fields: {
              'appearance.theme': 'dark',
              'appearance.themeMix': { code: 'nordic-slate' },
              'appearance.textSize': 'large',
              'appearance.zoom': 1.25,
              startModes: { 'claude-code': 'plan', codex: 'auto' },
            },
          },
        },
      ],
      deletes: [],
    })

    const updated = settings.get()
    expect(updated.appearance.sidebarHover).toBe(false)
    // Explicit batch.settings field wins over client-prefs on the same key.
    expect(updated.appearance.theme).toBe('light')
    // Whole-replaced object field in batch.settings is not deep-merged with stale client-prefs keys.
    expect(updated.appearance.themeMix).toEqual({})
    // Top-level atomic portable key in batch.settings is not merged with client-prefs keys.
    expect(updated.startModes).toEqual({ 'claude-code': 'acceptEdits' })
    // Non-overlapping and undefined-omitted keys still apply from client-prefs (legacy strings migrate).
    expect(updated.appearance.textSize).toBe(16)
    expect(updated.appearance.zoom).toBe(1.25)
  })

  it('end-to-end: prevents Desktop B from dropping Web/Mobile client-prefs and reverse-overwriting them on the next sync', async () => {
    const dirA = path.join(root, 'e2e-7774-a')
    const dirB = path.join(root, 'e2e-7774-b')
    const dirW = path.join(root, 'e2e-7774-web')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await mkdir(dirW, { recursive: true })

    const vault = new FakeSyncVaultServer()
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const settingsW = await SettingsStore.load(dirW)

    const baseline = {
      appearance: {
        theme: 'light' as const,
        textSize: 15,
        zoom: 1 as const,
        sidebarHover: true,
      },
      general: {
        language: 'en' as const,
        sendKey: 'enter' as const,
        sessionTitles: true,
      },
      usage: {
        sidebar: 'today' as const,
        tokenUnit: 'locale' as const,
      },
    }
    settingsA.update(baseline)
    settingsB.update(baseline)
    settingsW.update(baseline)

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-e2e-7774',
      deviceId: 'desktop-a-7774',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA }),
      enabledDomains: ['settings', 'client-prefs'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-e2e-7774',
      deviceId: 'desktop-b-7774',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirB, settings: settingsB }),
      enabledDomains: ['settings', 'client-prefs'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerW = new ConfigSyncManager({
      accountId: 'acc-e2e-7774',
      deviceId: 'web-client-7774',
      dataDir: path.join(dirW, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirW, settings: settingsW }),
      enabledDomains: ['client-prefs'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)
    await managerW.importRecoveryCode(recoveryCode)

    // Baseline convergence across Desktop A, Desktop B, and Web client.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect((await managerW.sync()).status).toBe('ok')

    // Desktop A changes desktop-only settings in appearance, general, and usage.
    settingsA.update({
      appearance: { sidebarHover: false },
      general: { sessionTitles: false },
      usage: { sidebar: 'cost' },
    })
    expect((await managerA.sync()).status).toBe('ok')

    // Concurrently, Web/Mobile client updates cross-client prefs in the same three groups.
    settingsW.update({
      appearance: { theme: 'dark', textSize: 16, zoom: 1.1 },
      general: { language: 'zh-CN', sendKey: 'mod-enter' },
      usage: { tokenUnit: 'kmb' },
    })
    const pushW = await managerW.sync()
    expect(pushW.status).toBe('ok')
    expect(pushW.pushed).toBe(1)

    const clientPrefsRevAfterWeb = vault.store.get(
      `client-prefs\0${encodeSyncItemId('prefs:default')}`,
    )?.revision
    expect(clientPrefsRevAfterWeb).toBeTypeOf('number')

    // Desktop B pulls both settings (from Desktop A) and client-prefs (from Web) in one batch.
    const pullB = await managerB.sync()
    expect(pullB.status).toBe('ok')
    expect(settingsB.get().appearance.sidebarHover).toBe(false)
    expect(settingsB.get().appearance.theme).toBe('dark')
    expect(settingsB.get().appearance.textSize).toBe(16)
    expect(settingsB.get().appearance.zoom).toBe(1.1)
    expect(settingsB.get().general.sessionTitles).toBe(false)
    expect(settingsB.get().general.language).toBe('zh-CN')
    expect(settingsB.get().general.sendKey).toBe('mod-enter')
    expect(settingsB.get().usage.sidebar).toBe('cost')
    expect(settingsB.get().usage.tokenUnit).toBe('kmb')

    // Next sync on Desktop B must NOT overwrite cloud client-prefs with stale values.
    const nextB = await managerB.sync()
    expect(nextB.status).toBe('ok')
    expect(vault.store.get(`client-prefs\0${encodeSyncItemId('prefs:default')}`)?.revision).toBe(
      clientPrefsRevAfterWeb,
    )

    // Web client and Desktop A converge with all changes intact.
    expect((await managerW.sync()).status).toBe('ok')
    expect(settingsW.get().appearance.theme).toBe('dark')
    expect(settingsW.get().appearance.textSize).toBe(16)
    expect(settingsW.get().appearance.zoom).toBe(1.1)
    expect(settingsW.get().general.language).toBe('zh-CN')
    expect(settingsW.get().general.sendKey).toBe('mod-enter')
    expect(settingsW.get().usage.tokenUnit).toBe('kmb')

    expect((await managerA.sync()).status).toBe('ok')
    expect(settingsA.get().appearance.sidebarHover).toBe(false)
    expect(settingsA.get().appearance.theme).toBe('dark')
    expect(settingsA.get().appearance.textSize).toBe(16)
    expect(settingsA.get().appearance.zoom).toBe(1.1)
    expect(settingsA.get().general.sessionTitles).toBe(false)
    expect(settingsA.get().general.language).toBe('zh-CN')
    expect(settingsA.get().general.sendKey).toBe('mod-enter')
    expect(settingsA.get().usage.sidebar).toBe('cost')
    expect(settingsA.get().usage.tokenUnit).toBe('kmb')
  })
})

describe('DesktopLocalSyncAdapter restoreBackupState unavailableScopes protection (#7568)', () => {
  function emptyExportedState(overrides: Partial<ExportedSyncItems> = {}): ExportedSyncItems {
    return {
      settings: {},
      themes: {},
      skills: {},
      mcp: {},
      workflows: {},
      'commands-roles': {},
      plugins: {},
      optional: {},
      memory: {},
      secrets: {},
      'hosts-network': {},
      'tasks-board': {},
      'client-prefs': {},
      warnings: [],
      ...overrides,
    }
  }

  it('excludes capture-time unavailable hostAliases from destructive rollback while rolling back other hosts-network changes', async () => {
    const dir = path.join(root, 'rollback-7568-capture-unavailable')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    settings.update({ remote: { allowLanForwards: true } })
    settings.addOwnRelay({
      id: 'added-after-backup',
      name: 'Added Relay',
      url: 'https://added-relay.example',
      pin: null,
      enabled: true,
    })

    const hostAliasesState = new Map<
      string,
      { displayName?: string | null; relayRoute?: HostRelayRoute }
    >([['dev', { displayName: 'Laptop' }]])
    const removeHostAlias = vi.fn((hostId: string) => {
      hostAliasesState.delete(hostId)
    })

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      hostAliases: {
        list: () =>
          [...hostAliasesState.entries()].map(([hostId, val]) => ({
            hostId,
            ...val,
          })),
        apply: (alias) => {
          hostAliasesState.set(alias.hostId, {
            ...(alias.displayName !== undefined ? { displayName: alias.displayName } : {}),
            ...(alias.relayRoute !== undefined ? { relayRoute: alias.relayRoute } : {}),
          })
        },
        remove: removeHostAlias,
      },
    })

    const capturedBatches: SyncApplyBatch[] = []
    const origApply = adapter.applyRemoteChanges.bind(adapter)
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockImplementation(async (batch) => {
      capturedBatches.push(structuredClone(batch))
      return origApply(batch)
    })

    try {
      const snapshot = emptyExportedState({
        'hosts-network': {
          'relay-prefs:default': {
            kind: 'relay_prefs',
            relayRegions: null,
            relayMode: 'auto',
            officialRelay: true,
            communityRelay: true,
            relayOrder: ['official', 'community'],
            webhookRelayId: null,
            allowUserForwards: true,
            allowLanForwards: false,
            inboxRequireConfirm: true,
            inboxMinFreeBytes: 0,
          },
        },
        unavailableScopes: ['hostsNetwork.hostAliases'],
      })

      await adapter.restoreBackupState(snapshot, { domains: ['hosts-network'] })

      expect(capturedBatches).toHaveLength(1)
      expect(capturedBatches[0]!.deletes).not.toContainEqual({
        domain: 'hosts-network',
        itemId: 'host-alias:dev',
      })
      expect(capturedBatches[0]!.deletes).toContainEqual({
        domain: 'hosts-network',
        itemId: 'own-relay:added-after-backup',
      })
      expect(removeHostAlias).not.toHaveBeenCalled()
      expect(hostAliasesState.get('dev')).toEqual({ displayName: 'Laptop' })
      expect(settings.get().remote.allowLanForwards).toBe(false)
      expect(settings.get().remote.ownRelays.some((r) => r.id === 'added-after-backup')).toBe(false)
    } finally {
      applySpy.mockRestore()
    }
  })

  it('excludes restore-time unavailable hostAliases from destructive rollback', async () => {
    const dir = path.join(root, 'rollback-7568-restore-unavailable')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const hostAliasesState = new Map<
      string,
      { displayName?: string | null; relayRoute?: HostRelayRoute }
    >([['dev', { displayName: 'Laptop' }]])
    const removeHostAlias = vi.fn((hostId: string) => {
      hostAliasesState.delete(hostId)
    })

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      hostAliases: {
        list: () => null,
        apply: () => {},
        remove: removeHostAlias,
      },
    })

    const capturedBatches: SyncApplyBatch[] = []
    const origApply = adapter.applyRemoteChanges.bind(adapter)
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockImplementation(async (batch) => {
      capturedBatches.push(structuredClone(batch))
      return origApply(batch)
    })

    try {
      const genuinelyEmptySnapshot = emptyExportedState({
        'hosts-network': {},
      })

      // 1. Real unavailable list() returning null at restore time.
      await adapter.restoreBackupState(genuinelyEmptySnapshot, { domains: ['hosts-network'] })
      expect(capturedBatches).toHaveLength(1)
      expect(capturedBatches[0]!.deletes).not.toContainEqual({
        domain: 'hosts-network',
        itemId: 'host-alias:dev',
      })
      expect(removeHostAlias).not.toHaveBeenCalled()
      expect(hostAliasesState.get('dev')).toEqual({ displayName: 'Laptop' })

      // 2. Restore-time readLocalInput reporting unavailableScopes alongside a present alias.
      const readSpy = vi.spyOn(adapter, 'readLocalInput').mockResolvedValue({
        settings: settings.get(),
        themes: [],
        skills: { disabledBuiltinSkills: [], refs: [] },
        mcp: {
          kettuBuiltin: { off: [], disabledGroups: [], disabledTools: [] },
          servers: [],
        },
        workflows: [],
        commandsRoles: [],
        hostsNetwork: {
          sshBookmarks: [],
          sshCredentials: [],
          ownRelays: [],
          hostAliases: [{ hostId: 'dev', displayName: 'Laptop' }],
        },
        unavailableScopes: ['hostsNetwork.hostAliases'],
      })
      try {
        await adapter.restoreBackupState(genuinelyEmptySnapshot, { domains: ['hosts-network'] })
      } finally {
        readSpy.mockRestore()
      }

      expect(capturedBatches).toHaveLength(2)
      expect(capturedBatches[1]!.deletes).not.toContainEqual({
        domain: 'hosts-network',
        itemId: 'host-alias:dev',
      })
      expect(removeHostAlias).not.toHaveBeenCalled()
      expect(hostAliasesState.get('dev')).toEqual({ displayName: 'Laptop' })
    } finally {
      applySpy.mockRestore()
    }
  })

  it('deletes existing local host aliases when the backup snapshot was genuinely empty and available', async () => {
    const dir = path.join(root, 'rollback-7568-genuinely-empty')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const hostAliasesState = new Map<
      string,
      { displayName?: string | null; relayRoute?: HostRelayRoute }
    >([['dev', { displayName: 'Laptop' }]])
    const removeHostAlias = vi.fn((hostId: string) => {
      hostAliasesState.delete(hostId)
    })

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      hostAliases: {
        list: () =>
          [...hostAliasesState.entries()].map(([hostId, val]) => ({
            hostId,
            ...val,
          })),
        apply: () => {},
        remove: removeHostAlias,
      },
    })

    const capturedBatches: SyncApplyBatch[] = []
    const origApply = adapter.applyRemoteChanges.bind(adapter)
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockImplementation(async (batch) => {
      capturedBatches.push(structuredClone(batch))
      return origApply(batch)
    })

    try {
      const genuinelyEmptySnapshot = emptyExportedState({
        'hosts-network': {},
      })

      await adapter.restoreBackupState(genuinelyEmptySnapshot, { domains: ['hosts-network'] })

      expect(capturedBatches).toHaveLength(1)
      expect(capturedBatches[0]!.deletes).toContainEqual({
        domain: 'hosts-network',
        itemId: 'host-alias:dev',
      })
      expect(removeHostAlias).toHaveBeenCalledTimes(1)
      expect(removeHostAlias).toHaveBeenCalledWith('dev')
      expect(hostAliasesState.has('dev')).toBe(false)
    } finally {
      applySpy.mockRestore()
    }
  })

  it('excludes other capture-time unavailableScopes across domains while still reconciling available sibling scopes', async () => {
    const dir = path.join(root, 'rollback-7568-other-scopes')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    settings.update({
      marketplace: {
        skills: [
          {
            id: 'kettu:abcdefgh23',
            name: 'skill-ref-1',
            description: 'Available skill ref',
            source: 'kettu',
            origin: '@kettu/skill-ref-1',
            version: '1.0.0',
            agents: 'all',
            on: true,
          },
        ],
      },
    })

    const agentHost: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [
          {
            id: 'kettu:plugin-a',
            source: { kind: 'kettu', id: 'plugin-a' },
            development: false,
            enabled: true,
            installedAt: 1,
            updatedAt: 1,
            revision: null,
            origin: '@kettu/plugin-a',
            kept: { skills: [], servers: [], workflows: [] },
            previous: null,
            held: null,
            updateError: null,
            values: {},
            contents: {
              name: 'plugin-a',
              title: 'Plugin A',
              description: 'Test plugin',
              version: '1.0.0',
              author: null,
              homepage: null,
              repository: null,
              license: null,
              titles: {},
              descriptions: {},
              kettu: null,
              icon: null,
              skills: [],
              servers: [],
              commands: [],
              roles: [],
              workflows: [],
              themes: [],
              templates: [],
              script: null,
              permissions: [],
              events: [],
              settings: [],
              tools: [],
              views: [],
              mentions: [],
              links: [],
              hooks: false,
              warnings: [],
            },
          },
        ],
        customSkills: [
          {
            id: 'custom-skill-a',
            name: 'custom-skill-a',
            description: 'Local custom skill',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'SKILL.md', content: '# Custom Skill' }],
          },
        ],
        botPersonas: [],
        routines: [
          {
            id: 'routine-a',
            name: 'Routine A',
            prompt: 'Check status',
            agentId: 'codex',
            projectPath: null,
            options: [],
            trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * *' } },
            scope: { level: 'read', web: false },
            timeLimitMinutes: 15,
            keptRunSessions: 10,
            enabled: false,
            createdAt: 1,
            updatedAt: 1,
            checkedThrough: 0,
          },
        ],
        modelProviders: [
          {
            id: 'provider-a',
            name: 'Provider A',
            icon: 'sparkles',
            kind: 'custom',
            presetId: null,
            followPresetUpdates: false,
            isLocal: false,
            endpoints: { chat: 'https://api.example.com/v1' },
            authKind: 'bearer',
            headers: {},
            key: { set: false, last4: null },
            currency: null,
            balanceSpec: null,
            balance: null,
            budget: null,
            status: { state: 'unknown', checkedAt: null, latencyMs: null, error: null },
            models: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        memories: [
          {
            kind: 'memory',
            layer: 'global',
            id: 'mem-global-1',
            title: 'Global Note',
            description: 'Global scope memory',
            body: 'Keep this global memory',
            source: { agentId: null, sessionId: null },
            updatedAt: 100,
          },
          {
            kind: 'memory',
            layer: 'project',
            id: 'mem-proj-1',
            projectKey: 'proj-a',
            title: 'Project Note',
            description: 'Project scope memory',
            body: 'Available project memory',
            source: { agentId: null, sessionId: null },
            updatedAt: 100,
          },
        ],
        projectMetas: [
          {
            kind: 'project_meta',
            key: 'proj-a',
            name: 'Project A',
          },
        ],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async () => ({ appliedCustomSkills: [], warnings: [] }),
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost,
      ownRelayKeys: {
        read: async () => ({ lab: 'lab-relay-key' }),
        set: async () => {},
        delete: async () => {},
      },
      cloudflareToken: {
        read: async () => 'cf-token-value',
        write: async () => {},
      },
    })

    const capturedBatches: SyncApplyBatch[] = []
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockImplementation(async (batch) => {
      capturedBatches.push(structuredClone(batch))
      return { upserts: [] }
    })

    try {
      const captureUnavailableScopes: SyncUnavailableScope[] = [
        'plugins',
        'skills.custom',
        'optional.routines',
        'memory.global',
        'tasksBoard',
        'secrets.ownRelay',
      ]
      const snapshot = emptyExportedState({
        unavailableScopes: captureUnavailableScopes,
      })

      await adapter.restoreBackupState(snapshot, {
        domains: ['plugins', 'skills', 'optional', 'memory', 'tasks-board', 'secrets'],
        optionalDomains: {
          botPersonas: true,
          routines: true,
          sshBookmarks: true,
          modelProviders: true,
        },
      })

      expect(capturedBatches).toHaveLength(1)
      const deletes = capturedBatches[0]!.deletes

      // Items whose scope was unavailable at capture time must survive.
      expect(deletes).not.toContainEqual({ domain: 'plugins', itemId: 'kettu:plugin-a' })
      expect(deletes).not.toContainEqual({ domain: 'skills', itemId: 'custom:custom-skill-a' })
      expect(deletes).not.toContainEqual({ domain: 'optional', itemId: 'routine:routine-a' })
      expect(deletes).not.toContainEqual({ domain: 'memory', itemId: 'global:mem-global-1' })
      expect(deletes).not.toContainEqual({ domain: 'tasks-board', itemId: 'project:proj-a' })
      expect(deletes).not.toContainEqual({
        domain: 'secrets',
        itemId: 'service:own-relay-key:lab',
      })

      // Sibling items whose scope WAS available at capture time must still be deleted.
      expect(deletes).toContainEqual({ domain: 'skills', itemId: 'ref:kettu:abcdefgh23' })
      expect(deletes).toContainEqual({
        domain: 'optional',
        itemId: 'model-provider:provider-a',
      })
      expect(deletes).toContainEqual({
        domain: 'memory',
        itemId: 'project:proj-a:mem-proj-1',
      })
      expect(deletes).toContainEqual({
        domain: 'secrets',
        itemId: 'service:cloudflare-token',
      })
    } finally {
      applySpy.mockRestore()
    }
  })

  it('end-to-end via ConfigSyncManager: rollback preserves local host aliases when hostAliases.list() returned null during backup capture', async () => {
    const dirA = path.join(root, 'e2e-7568-a')
    const dirB = path.join(root, 'e2e-7568-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const vault = new FakeSyncVaultServer()
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    settingsA.update({ remote: { allowLanForwards: false } })
    settingsB.update({ remote: { allowLanForwards: false } })

    const hostAliasesB = new Map<
      string,
      { displayName?: string | null; relayRoute?: HostRelayRoute }
    >([['dev', { displayName: 'Laptop' }]])
    let hostAliasesReadyB = true
    const removeHostAliasB = vi.fn((hostId: string) => {
      hostAliasesB.delete(hostId)
    })

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-e2e-7568',
      deviceId: 'desktop-a-7568',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA }),
      enabledDomains: ['hosts-network'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-e2e-7568',
      deviceId: 'desktop-b-7568',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirB,
        settings: settingsB,
        hostAliases: {
          list: () =>
            hostAliasesReadyB
              ? [...hostAliasesB.entries()].map(([hostId, val]) => ({ hostId, ...val }))
              : null,
          apply: (alias) => {
            hostAliasesB.set(alias.hostId, {
              ...(alias.displayName !== undefined ? { displayName: alias.displayName } : {}),
              ...(alias.relayRoute !== undefined ? { relayRoute: alias.relayRoute } : {}),
            })
          },
          remove: removeHostAliasB,
        },
      }),
      enabledDomains: ['hosts-network'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Initial sync with Device B's host aliases unavailable, while Device A pushes a relay pref change.
    expect((await managerA.sync()).status).toBe('ok')
    hostAliasesReadyB = false
    expect((await managerB.sync()).status).toBe('ok')

    settingsA.update({ remote: { allowLanForwards: true } })
    expect((await managerA.sync()).status).toBe('ok')

    // Device B pulls the relay preference change while hostAliases.list() still returns null,
    // creating a pre-sync backup whose unavailableScopes includes hostsNetwork.hostAliases.
    const pullRes = await managerB.sync()
    expect(pullRes.status).toBe('ok')
    expect(pullRes.backupCreated).not.toBeNull()
    expect(settingsB.get().remote.allowLanForwards).toBe(true)

    // Host aliases become readable again before the user rolls back the relay change.
    hostAliasesReadyB = true
    await managerB.rollback(pullRes.backupCreated!.id)

    expect(settingsB.get().remote.allowLanForwards).toBe(false)
    expect(removeHostAliasB).not.toHaveBeenCalled()
    expect(hostAliasesB.get('dev')).toEqual({ displayName: 'Laptop' })
  })
})

describe('DesktopLocalSyncAdapter restoreBackupState outcome propagation and retry (#7569)', () => {
  function emptyExportedState(overrides: Partial<ExportedSyncItems> = {}): ExportedSyncItems {
    return {
      settings: {},
      themes: {},
      skills: {},
      mcp: {},
      workflows: {},
      'commands-roles': {},
      plugins: {},
      optional: {},
      memory: {},
      secrets: {},
      'hosts-network': {},
      'tasks-board': {},
      'client-prefs': {},
      warnings: [],
      ...overrides,
    }
  }

  function makeMemoryEntry(
    overrides: Partial<HostSyncMemoryEntry> & Pick<HostSyncMemoryEntry, 'id' | 'layer'>,
  ): HostSyncMemoryEntry {
    return {
      kind: 'memory',
      title: `Title ${overrides.id}`,
      description: `Description ${overrides.id}`,
      body: `Body ${overrides.id}`,
      source: { agentId: null, sessionId: null },
      updatedAt: 100,
      ...overrides,
    }
  }

  function memoryKey(
    entry: Pick<HostSyncMemoryEntry, 'layer' | 'id' | 'projectKey' | 'botId'>,
  ): string {
    if (entry.layer === 'global') return `global:${entry.id}`
    if (entry.layer === 'project') return `project:${entry.projectKey ?? 'default'}:${entry.id}`
    return `bot:${entry.botId ?? 'default'}:${entry.id}`
  }

  it('rejects with SyncRollbackError on a fully failed memory batch (mocked apply and unavailable agentHost)', async () => {
    const dir = path.join(root, 'rollback-7569-fully-failed')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
    })

    const itemM = makeMemoryEntry({ layer: 'global', id: 'm' })
    const snapshot = emptyExportedState({
      memory: {
        'global:m': itemM,
      },
    })

    // 1. Real unavailable agentHost branch (no agentHost bridge).
    let realErr: unknown = null
    try {
      await adapter.restoreBackupState(snapshot, { domains: ['memory'] })
    } catch (error) {
      realErr = error
    }
    expect(realErr).toBeInstanceOf(SyncRollbackError)
    const realRollbackErr = realErr as SyncRollbackError
    expect(realRollbackErr.code).toBe('sync_rollback_failed')
    expect(realRollbackErr.status).toBe('failed')
    expect(realRollbackErr.appliedCount).toBe(0)
    expect(realRollbackErr.applied).toEqual([])
    expect(realRollbackErr.failed).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'global:m',
        status: 'failed',
        reason: 'agent_host_unavailable',
      },
    ])
    expect(realRollbackErr.deferred).toEqual([])
    expect(realRollbackErr.retryItems).toEqual(realRollbackErr.failed)

    // 2. Controlled adapter-level reproduction with mocked applyRemoteChanges outcome.
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockResolvedValueOnce({
      upserts: [
        {
          domain: 'memory',
          itemId: 'global:m',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
      ],
    })
    try {
      let mockedErr: unknown = null
      try {
        await adapter.restoreBackupState(snapshot, { domains: ['memory'] })
      } catch (error) {
        mockedErr = error
      }
      expect(mockedErr).toBeInstanceOf(SyncRollbackError)
      const rollbackErr = mockedErr as SyncRollbackError
      expect(rollbackErr.code).toBe('sync_rollback_failed')
      expect(rollbackErr.status).toBe('failed')
      expect(rollbackErr.appliedCount).toBe(0)
      expect(rollbackErr.failed).toEqual([
        {
          operation: 'upsert',
          domain: 'memory',
          itemId: 'global:m',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
      ])
      expect(rollbackErr.retryItems).toEqual(rollbackErr.failed)
    } finally {
      applySpy.mockRestore()
    }
  })

  it('rejects with deferred status when every rollback operation reports deferred', async () => {
    const dir = path.join(root, 'rollback-7569-fully-deferred')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const projItem = makeMemoryEntry({
      layer: 'project',
      projectKey: 'proj-unmapped',
      id: 'note-1',
    })
    const agentHost: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        memories: [],
        projectMetas: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (request) => ({
        appliedCustomSkills: [],
        warnings: [],
        outcomes: {
          memoryUpserts: (request.memoryUpserts ?? []).map(() => ({
            status: 'deferred' as const,
            reason: 'unmapped_project',
          })),
        },
      }),
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost,
    })

    const snapshot = emptyExportedState({
      memory: {
        'project:proj-unmapped:note-1': projItem,
      },
    })

    let caught: unknown = null
    try {
      await adapter.restoreBackupState(snapshot, { domains: ['memory'] })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(SyncRollbackError)
    const err = caught as SyncRollbackError
    expect(err.code).toBe('sync_rollback_deferred')
    expect(err.status).toBe('deferred')
    expect(err.appliedCount).toBe(0)
    expect(err.applied).toEqual([])
    expect(err.failed).toEqual([])
    expect(err.deferred).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'project:proj-unmapped:note-1',
        status: 'deferred',
        reason: 'unmapped_project',
      },
    ])
    expect(err.retryItems).toEqual(err.deferred)
  })

  it('distinguishes partial completion on a mixed batch and retries only failed/deferred items without reapplying applied ones', async () => {
    const dir = path.join(root, 'rollback-7569-mixed-retry-items')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const itemOk = makeMemoryEntry({ layer: 'global', id: 'ok' })
    const itemFail = makeMemoryEntry({ layer: 'global', id: 'fail' })
    const itemDeferred = makeMemoryEntry({
      layer: 'project',
      projectKey: 'proj-1',
      id: 'deferred',
    })
    const extraDeleteOk = makeMemoryEntry({ layer: 'global', id: 'extra-ok' })
    const extraDeleteDeferred = makeMemoryEntry({ layer: 'global', id: 'extra-deferred' })

    const localMemories = new Map<string, HostSyncMemoryEntry>([
      [memoryKey(extraDeleteOk), extraDeleteOk],
      [memoryKey(extraDeleteDeferred), extraDeleteDeferred],
    ])
    const applyCalls: HostSyncApplyRequest[] = []
    let failMode = true

    const agentHost: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        memories: [...localMemories.values()],
        projectMetas: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (request) => {
        applyCalls.push(structuredClone(request))
        const memoryUpsertOutcomes: HostSyncApplyItemOutcome[] = []
        for (const entry of request.memoryUpserts ?? []) {
          const key = memoryKey(entry)
          if (failMode && key === 'global:fail') {
            memoryUpsertOutcomes.push({ status: 'failed', reason: 'disk_error' })
          } else if (failMode && key === 'project:proj-1:deferred') {
            memoryUpsertOutcomes.push({ status: 'deferred', reason: 'unmapped_project' })
          } else {
            localMemories.set(key, structuredClone(entry))
            memoryUpsertOutcomes.push({ status: 'applied' })
          }
        }
        const memoryDeleteOutcomes: HostSyncApplyItemOutcome[] = []
        for (const del of request.memoryDeletes ?? []) {
          const key = memoryKey(del)
          if (failMode && key === 'global:extra-deferred') {
            memoryDeleteOutcomes.push({ status: 'deferred', reason: 'external_memory_backend' })
          } else {
            localMemories.delete(key)
            memoryDeleteOutcomes.push({ status: 'applied' })
          }
        }
        return {
          appliedCustomSkills: [],
          warnings: [],
          outcomes: {
            ...(memoryUpsertOutcomes.length > 0 ? { memoryUpserts: memoryUpsertOutcomes } : {}),
            ...(memoryDeleteOutcomes.length > 0 ? { memoryDeletes: memoryDeleteOutcomes } : {}),
          },
        }
      },
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost,
    })

    const snapshot = emptyExportedState({
      memory: {
        'global:ok': itemOk,
        'global:fail': itemFail,
        'project:proj-1:deferred': itemDeferred,
      },
    })

    // Attempt 1: mixed outcomes (2 applied, 1 failed upsert, 1 deferred upsert, 1 deferred delete).
    let attempt1Err: unknown = null
    try {
      await adapter.restoreBackupState(snapshot, { domains: ['memory'] })
    } catch (error) {
      attempt1Err = error
    }
    expect(attempt1Err).toBeInstanceOf(SyncRollbackError)
    const partial = attempt1Err as SyncRollbackError
    expect(partial.code).toBe('sync_rollback_partial')
    expect(partial.status).toBe('partial')
    expect(partial.appliedCount).toBe(2)
    expect(partial.applied).toEqual([
      { operation: 'upsert', domain: 'memory', itemId: 'global:ok' },
      { operation: 'delete', domain: 'memory', itemId: 'global:extra-ok' },
    ])
    expect(partial.failed).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'global:fail',
        status: 'failed',
        reason: 'disk_error',
      },
    ])
    expect(partial.deferred).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'project:proj-1:deferred',
        status: 'deferred',
        reason: 'unmapped_project',
      },
      {
        operation: 'delete',
        domain: 'memory',
        itemId: 'global:extra-deferred',
        status: 'deferred',
        reason: 'external_memory_backend',
      },
    ])
    expect(partial.retryItems).toEqual([...partial.failed, ...partial.deferred])

    // Attempt 2: retry explicitly via retryItems once transient failure/deferrals clear.
    failMode = false
    await adapter.restoreBackupState(snapshot, {
      domains: ['memory'],
      retryItems: partial.retryItems,
    })

    expect(applyCalls).toHaveLength(2)
    const retryReq = applyCalls[1]!
    expect((retryReq.memoryUpserts ?? []).map((entry) => memoryKey(entry))).toEqual([
      'global:fail',
      'project:proj-1:deferred',
    ])
    expect((retryReq.memoryDeletes ?? []).map((entry) => memoryKey(entry))).toEqual([
      'global:extra-deferred',
    ])
    expect([...localMemories.keys()].sort()).toEqual([
      'global:fail',
      'global:ok',
      'project:proj-1:deferred',
    ])
  })

  it('skips already-applied items and settings on plain re-invocation after partial cross-domain rollback', async () => {
    const dir = path.join(root, 'rollback-7569-plain-retry')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)
    settings.update({ appearance: { theme: 'dark' } })

    const itemOk = makeMemoryEntry({ layer: 'global', id: 'ok' })
    const itemFail = makeMemoryEntry({ layer: 'global', id: 'fail' })
    const localMemories = new Map<string, HostSyncMemoryEntry>()
    let failSecond = true

    const agentHost: HostConfigSyncBridge = {
      readSnapshot: async () => ({
        plugins: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        memories: [...localMemories.values()],
        projectMetas: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (request) => {
        const memoryUpserts: HostSyncApplyItemOutcome[] = []
        for (const entry of request.memoryUpserts ?? []) {
          const key = memoryKey(entry)
          if (failSecond && key === 'global:fail') {
            memoryUpserts.push({ status: 'failed', reason: 'agent_host_unavailable' })
          } else {
            localMemories.set(key, structuredClone(entry))
            memoryUpserts.push({ status: 'applied' })
          }
        }
        return {
          appliedCustomSkills: [],
          warnings: [],
          outcomes: { memoryUpserts },
        }
      },
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost,
    })

    const capturedBatches: SyncApplyBatch[] = []
    const origApply = adapter.applyRemoteChanges.bind(adapter)
    const applySpy = vi.spyOn(adapter, 'applyRemoteChanges').mockImplementation(async (batch) => {
      capturedBatches.push(structuredClone(batch))
      return origApply(batch)
    })

    try {
      const snapshot = emptyExportedState({
        settings: { 'appearance.theme': 'light' },
        'commands-roles': {
          'command:deploy': {
            kind: 'command',
            id: 'deploy',
            name: 'deploy',
            content: '# Deploy\n',
          },
        },
        memory: {
          'global:ok': itemOk,
          'global:fail': itemFail,
        },
      })

      // Attempt 1: settings, implicit-outcome command upsert, and global:ok apply; global:fail fails.
      let attempt1Err: unknown = null
      try {
        await adapter.restoreBackupState(snapshot, {
          domains: ['settings', 'commands-roles', 'memory'],
        })
      } catch (error) {
        attempt1Err = error
      }
      expect(attempt1Err).toBeInstanceOf(SyncRollbackError)
      const partial = attempt1Err as SyncRollbackError
      expect(partial.status).toBe('partial')
      // 1 setting key + 1 commands-roles upsert + 1 memory upsert = 3 applied.
      expect(partial.appliedCount).toBe(3)
      expect(partial.applied).toEqual([
        { operation: 'upsert', domain: 'commands-roles', itemId: 'command:deploy' },
        { operation: 'upsert', domain: 'memory', itemId: 'global:ok' },
      ])
      expect(partial.failed).toEqual([
        {
          operation: 'upsert',
          domain: 'memory',
          itemId: 'global:fail',
          status: 'failed',
          reason: 'agent_host_unavailable',
        },
      ])

      // Attempt 2: plain retry without retryItems skips already-matching settings, command, and global:ok.
      failSecond = false
      await adapter.restoreBackupState(snapshot, {
        domains: ['settings', 'commands-roles', 'memory'],
      })

      expect(capturedBatches).toHaveLength(2)
      expect(capturedBatches[1]!.settings).toEqual({})
      expect(capturedBatches[1]!.deletes).toEqual([])
      expect(capturedBatches[1]!.upserts.map((u) => `${u.domain}/${u.itemId}`)).toEqual([
        'memory/global:fail',
      ])
      expect(settings.get().appearance.theme).toBe('light')
      expect([...localMemories.keys()].sort()).toEqual(['global:fail', 'global:ok'])
    } finally {
      applySpy.mockRestore()
    }
  })

  it('re-attempts explicit retry deletes and keeps failing if the host is still unavailable', async () => {
    const dir = path.join(root, 'rollback-7569-retry-delete-unavailable')
    await mkdir(dir, { recursive: true })
    const settings = await SettingsStore.load(dir)

    const extraItem = makeMemoryEntry({ layer: 'global', id: 'extra' })
    const localMemories = new Map<string, HostSyncMemoryEntry>([[memoryKey(extraItem), extraItem]])
    let readAvailable = true
    let applyAvailable = false

    const agentHost: HostConfigSyncBridge = {
      readSnapshot: async () =>
        readAvailable
          ? {
              plugins: [],
              customSkills: [],
              botPersonas: [],
              routines: [],
              modelProviders: [],
              memories: [...localMemories.values()],
              projectMetas: [],
              unavailableScopes: [],
              warnings: [],
            }
          : null,
      applyChanges: async (request) => {
        if (!applyAvailable) return null
        const memoryDeletes: HostSyncApplyItemOutcome[] = []
        for (const del of request.memoryDeletes ?? []) {
          localMemories.delete(memoryKey(del))
          memoryDeletes.push({ status: 'applied' })
        }
        return {
          appliedCustomSkills: [],
          warnings: [],
          outcomes: { memoryDeletes },
        }
      },
    }

    const adapter = new DesktopLocalSyncAdapter({
      userDataPath: dir,
      settings,
      agentHost,
    })
    const emptySnapshot = emptyExportedState({ memory: {} })

    // Attempt 1: read succeeds, delete fails because applyChanges returns null.
    let err1: unknown = null
    try {
      await adapter.restoreBackupState(emptySnapshot, { domains: ['memory'] })
    } catch (error) {
      err1 = error
    }
    expect(err1).toBeInstanceOf(SyncRollbackError)
    const firstFailure = err1 as SyncRollbackError
    expect(firstFailure.status).toBe('failed')
    expect(firstFailure.retryItems).toEqual([
      {
        operation: 'delete',
        domain: 'memory',
        itemId: 'global:extra',
        status: 'failed',
        reason: 'agent_host_unavailable',
      },
    ])

    // Attempt 2: both readSnapshot and applyChanges are now unavailable; retrying must still fail.
    readAvailable = false
    let err2: unknown = null
    try {
      await adapter.restoreBackupState(emptySnapshot, {
        domains: ['memory'],
        retryItems: firstFailure.retryItems,
      })
    } catch (error) {
      err2 = error
    }
    expect(err2).toBeInstanceOf(SyncRollbackError)
    expect((err2 as SyncRollbackError).status).toBe('failed')
    expect((err2 as SyncRollbackError).failed).toEqual(firstFailure.retryItems)

    // Attempt 3: host recovers and explicit retry deletes global:extra cleanly.
    readAvailable = true
    applyAvailable = true
    await adapter.restoreBackupState(emptySnapshot, {
      domains: ['memory'],
      retryItems: firstFailure.retryItems,
    })
    expect(localMemories.size).toBe(0)
  })

  it('end-to-end via ConfigSyncManager: rollback rejects on partial failure with snapshot metadata and retries without reapplying applied items', async () => {
    const dirA = path.join(root, 'e2e-7569-a')
    const dirB = path.join(root, 'e2e-7569-b')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const vault = new FakeSyncVaultServer()
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)

    const memOkV1 = makeMemoryEntry({ layer: 'global', id: 'ok', body: 'ok-v1', updatedAt: 100 })
    const memRetryV1 = makeMemoryEntry({
      layer: 'global',
      id: 'retry',
      body: 'retry-v1',
      updatedAt: 100,
    })
    const memOkV2 = makeMemoryEntry({ layer: 'global', id: 'ok', body: 'ok-v2', updatedAt: 200 })
    const memRetryV2 = makeMemoryEntry({
      layer: 'global',
      id: 'retry',
      body: 'retry-v2',
      updatedAt: 200,
    })

    const memoriesA = new Map<string, HostSyncMemoryEntry>([
      ['global:ok', structuredClone(memOkV1)],
      ['global:retry', structuredClone(memRetryV1)],
    ])
    const memoriesB = new Map<string, HostSyncMemoryEntry>()
    const bApplyRequests: HostSyncApplyRequest[] = []
    let failRetryItemOnB = false

    const makeMemoryHost = (
      store: Map<string, HostSyncMemoryEntry>,
      opts?: { record?: HostSyncApplyRequest[]; shouldFailRetry?: () => boolean },
    ): HostConfigSyncBridge => ({
      readSnapshot: async () => ({
        plugins: [],
        customSkills: [],
        botPersonas: [],
        routines: [],
        modelProviders: [],
        memories: [...store.values()],
        projectMetas: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (request) => {
        opts?.record?.push(structuredClone(request))
        const memoryUpserts: HostSyncApplyItemOutcome[] = []
        for (const entry of request.memoryUpserts ?? []) {
          const key = memoryKey(entry)
          if (opts?.shouldFailRetry?.() && key === 'global:retry') {
            memoryUpserts.push({ status: 'failed', reason: 'agent_host_unavailable' })
          } else {
            store.set(key, structuredClone(entry))
            memoryUpserts.push({ status: 'applied' })
          }
        }
        const memoryDeletes: HostSyncApplyItemOutcome[] = []
        for (const del of request.memoryDeletes ?? []) {
          store.delete(memoryKey(del))
          memoryDeletes.push({ status: 'applied' })
        }
        return {
          appliedCustomSkills: [],
          warnings: [],
          outcomes: {
            ...(memoryUpserts.length > 0 ? { memoryUpserts } : {}),
            ...(memoryDeletes.length > 0 ? { memoryDeletes } : {}),
          },
        }
      },
    })

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-e2e-7569',
      deviceId: 'desktop-a-7569',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirA,
        settings: settingsA,
        agentHost: makeMemoryHost(memoriesA),
      }),
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-e2e-7569',
      deviceId: 'desktop-b-7569',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirB,
        settings: settingsB,
        agentHost: makeMemoryHost(memoriesB, {
          record: bApplyRequests,
          shouldFailRetry: () => failRetryItemOnB,
        }),
      }),
      enabledDomains: ['memory'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Baseline sync: both devices hold ok-v1 and retry-v1.
    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).status).toBe('ok')
    expect(memoriesB.get('global:ok')?.body).toBe('ok-v1')
    expect(memoriesB.get('global:retry')?.body).toBe('retry-v1')

    // Device A updates both memories to v2; Device B pulls and creates a v1 pre-sync backup.
    memoriesA.set('global:ok', structuredClone(memOkV2))
    memoriesA.set('global:retry', structuredClone(memRetryV2))
    expect((await managerA.sync()).status).toBe('ok')
    const pullV2 = await managerB.sync()
    expect(pullV2.status).toBe('ok')
    expect(pullV2.backupCreated).not.toBeNull()
    expect(memoriesB.get('global:ok')?.body).toBe('ok-v2')
    expect(memoriesB.get('global:retry')?.body).toBe('retry-v2')

    const snapshotId = pullV2.backupCreated!.id
    bApplyRequests.length = 0

    // Rollback Attempt 1: global:ok reverts to v1, global:retry fails -> rejects with SyncRollbackError.
    failRetryItemOnB = true
    let rollbackErr: unknown = null
    try {
      await managerB.rollback(snapshotId)
    } catch (error) {
      rollbackErr = error
    }
    expect(rollbackErr).toBeInstanceOf(SyncRollbackError)
    const partial = rollbackErr as SyncRollbackError
    expect(partial.status).toBe('partial')
    expect(partial.snapshot?.id).toBe(snapshotId)
    expect(partial.appliedCount).toBe(1)
    expect(partial.applied).toEqual([
      { operation: 'upsert', domain: 'memory', itemId: 'global:ok' },
    ])
    expect(partial.failed).toEqual([
      {
        operation: 'upsert',
        domain: 'memory',
        itemId: 'global:retry',
        status: 'failed',
        reason: 'agent_host_unavailable',
      },
    ])
    expect(partial.retryItems).toEqual(partial.failed)
    expect(memoriesB.get('global:ok')?.body).toBe('ok-v1')
    expect(memoriesB.get('global:retry')?.body).toBe('retry-v2')

    // Rollback Attempt 2: retry only failed items via managerB.rollback(snapshotId, { retryItems }).
    failRetryItemOnB = false
    const rolledSnapshot = await managerB.rollback(snapshotId, { retryItems: partial.retryItems })
    expect(rolledSnapshot.id).toBe(snapshotId)
    expect(bApplyRequests).toHaveLength(2)
    expect((bApplyRequests[1]!.memoryUpserts ?? []).map((entry) => memoryKey(entry))).toEqual([
      'global:retry',
    ])
    expect(memoriesB.get('global:ok')?.body).toBe('ok-v1')
    expect(memoriesB.get('global:retry')?.body).toBe('retry-v1')
  })
})

describe('DesktopLocalSyncAdapter market name conflict outcome reporting (#11621)', () => {
  const makeServer = (id: string, name: string, url: string): MarketServer => ({
    id,
    name,
    title: name,
    source: 'manual',
    version: null,
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url,
      headers: [],
    },
    agents: 'all',
    on: true,
  })

  const makeSkillRef = (id: string, name: string, origin: string): MarketSkill => ({
    id,
    name,
    description: `Skill ${origin}`,
    source: 'kettu',
    origin,
    version: '1.0.0',
    agents: 'all',
    on: true,
  })

  it('reports name_conflict for MCP servers without emitting DELETE tombstones and applies once renamed locally', async () => {
    const dirA = path.join(root, 'mcp-conflict-a')
    const dirB = path.join(root, 'mcp-conflict-b')
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const vault = new FakeSyncVaultServer()

    const idA = 'manual:11111111-1111-4111-8111-111111111111'
    const idB = 'manual:22222222-2222-4222-8222-222222222222'
    settingsA.update({
      marketplace: { mcp: [makeServer(idA, 'shared-mcp', 'https://a.example.com/mcp')] },
    })
    settingsB.update({
      marketplace: { mcp: [makeServer(idB, 'shared-mcp', 'https://b.example.com/mcp')] },
    })

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-11621-mcp',
      deviceId: 'desktop-a-11621',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA }),
      enabledDomains: ['mcp'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-11621-mcp',
      deviceId: 'desktop-b-11621',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirB, settings: settingsB }),
      enabledDomains: ['mcp'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    // Device A uploads server A; Device B pulls it, hits name conflict with server B, and uploads server B.
    expect((await managerA.sync()).status).toBe('ok')
    const bRound1 = await managerB.sync()
    expect(bRound1.status).toBe('ok')
    expect(bRound1.deleted).toBe(0)
    expect(settingsB.get().marketplace.mcp.map((m) => m.id)).toEqual([idB])

    // Next scan + upload on Device B must not treat skipped server A as locally deleted.
    const bRound2 = await managerB.sync()
    expect(bRound2.status).toBe('ok')
    expect(bRound2.deleted).toBe(0)
    const vaultEntryA = vault.store.get(`mcp\0${encodeSyncItemId(`server:${idA}`)}`)
    expect(vaultEntryA?.deleted).toBe(false)

    // Device A pulls server B, hits name conflict, and keeps server A intact across further syncs.
    expect((await managerA.sync()).deleted).toBe(0)
    expect((await managerA.sync()).deleted).toBe(0)
    expect(settingsA.get().marketplace.mcp.map((m) => m.id)).toEqual([idA])
    const vaultEntryB = vault.store.get(`mcp\0${encodeSyncItemId(`server:${idB}`)}`)
    expect(vaultEntryB?.deleted).toBe(false)

    // Resolve the conflict by renaming server B locally -> Device B automatically applies pending server A.
    settingsB.update({
      marketplace: { mcp: [makeServer(idB, 'local-mcp-b', 'https://b.example.com/mcp')] },
    })
    expect((await managerB.sync()).status).toBe('ok')
    expect(
      settingsB
        .get()
        .marketplace.mcp.map((m) => ({ id: m.id, name: m.name }))
        .sort((x, y) => x.id.localeCompare(y.id)),
    ).toEqual([
      { id: idA, name: 'shared-mcp' },
      { id: idB, name: 'local-mcp-b' },
    ])

    // Device A pulls renamed server B and both devices converge with both servers.
    expect((await managerA.sync()).status).toBe('ok')
    expect(
      settingsA
        .get()
        .marketplace.mcp.map((m) => ({ id: m.id, name: m.name }))
        .sort((x, y) => x.id.localeCompare(y.id)),
    ).toEqual([
      { id: idA, name: 'shared-mcp' },
      { id: idB, name: 'local-mcp-b' },
    ])
    expect(await managerB.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
    expect(await managerA.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
  })

  it('reports name_conflict for skill refs without emitting DELETE tombstones and applies once local skill is removed', async () => {
    const dirA = path.join(root, 'skill-ref-conflict-a')
    const dirB = path.join(root, 'skill-ref-conflict-b')
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const vault = new FakeSyncVaultServer()

    const idA = 'kettu:abcdefgh23'
    const idB = 'kettu:abcdefgh24'
    settingsA.update({
      marketplace: { skills: [makeSkillRef(idA, 'shared-skill', '@kettu/skill-a')] },
    })
    settingsB.update({
      marketplace: { skills: [makeSkillRef(idB, 'shared-skill', '@kettu/skill-b')] },
    })

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const managerA = new ConfigSyncManager({
      accountId: 'acc-11621-skill-ref',
      deviceId: 'desktop-a-11621',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirA, settings: settingsA }),
      enabledDomains: ['skills'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-11621-skill-ref',
      deviceId: 'desktop-b-11621',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({ userDataPath: dirB, settings: settingsB }),
      enabledDomains: ['skills'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).deleted).toBe(0)
    expect((await managerB.sync()).deleted).toBe(0)
    expect(settingsB.get().marketplace.skills.map((s) => s.id)).toEqual([idB])
    expect(vault.store.get(`skills\0${encodeSyncItemId(`ref:${idA}`)}`)?.deleted).toBe(false)

    // Device A stays intact across syncs.
    expect((await managerA.sync()).deleted).toBe(0)
    expect((await managerA.sync()).deleted).toBe(0)
    expect(settingsA.get().marketplace.skills.map((s) => s.id)).toEqual([idA])

    // Deleting the conflicting local skill on Device B lets the next sync apply Device A's skill.
    settingsB.update({ marketplace: { skills: [] } })
    expect((await managerB.sync()).status).toBe('ok')
    expect(settingsB.get().marketplace.skills.map((s) => ({ id: s.id, name: s.name }))).toEqual([
      { id: idA, name: 'shared-skill' },
    ])

    expect((await managerA.sync()).status).toBe('ok')
    expect(settingsA.get().marketplace.skills.map((s) => ({ id: s.id, name: s.name }))).toEqual([
      { id: idA, name: 'shared-skill' },
    ])
    expect(await managerB.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
    expect(await managerA.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
  })

  it('reports name_conflict for custom skills before touching host files and applies once local conflict is cleared', async () => {
    const dirA = path.join(root, 'custom-skill-conflict-a')
    const dirB = path.join(root, 'custom-skill-conflict-b')
    const settingsA = await SettingsStore.load(dirA)
    const settingsB = await SettingsStore.load(dirB)
    const vault = new FakeSyncVaultServer()

    const customIdA = 'local:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const refIdB = 'kettu:abcdefgh25'
    const managedDirA = path.join(dirA, 'skills', 'a', 'shared-custom')
    const customFilesA = [{ relativePath: 'SKILL.md', content: '# Shared custom skill\n' }]

    settingsA.update({
      marketplace: {
        skills: [
          {
            id: customIdA,
            name: 'shared-custom',
            description: 'Custom skill A',
            source: 'local',
            origin: managedDirA,
            version: null,
            agents: 'all',
            on: true,
          },
        ],
      },
    })
    settingsB.update({
      marketplace: { skills: [makeSkillRef(refIdB, 'shared-custom', '@kettu/existing-ref')] },
    })

    const appliedOnB: string[] = []
    const customStoreB = new Map<
      string,
      {
        id: string
        name: string
        description: string
        managedDir: string
        files: typeof customFilesA
      }
    >()

    const makeSkillHost = (side: 'a' | 'b', settings: SettingsStore): HostConfigSyncBridge => ({
      readSnapshot: async () => ({
        plugins: [],
        customSkills:
          side === 'a'
            ? settings
                .get()
                .marketplace.skills.filter((s) => s.source === 'local')
                .map((s) => ({
                  id: s.id,
                  name: s.name,
                  description: s.description,
                  agents: s.agents,
                  on: s.on,
                  files: customFilesA,
                }))
            : [...customStoreB.values()].map((entry) => ({
                id: entry.id,
                name: entry.name,
                description: entry.description,
                agents: 'all' as const,
                on: true,
                files: entry.files,
              })),
        botPersonas: [],
        routines: [],
        modelProviders: [],
        unavailableScopes: [],
        warnings: [],
      }),
      applyChanges: async (request) => {
        const appliedCustomSkills = []
        const customSkillUpserts: HostSyncApplyItemOutcome[] = []
        for (const skill of request.customSkillUpserts ?? []) {
          if (side === 'b') appliedOnB.push(skill.id)
          const managedDir = path.join(side === 'a' ? dirA : dirB, 'skills', skill.id, skill.name)
          if (side === 'b') {
            customStoreB.set(skill.id, {
              id: skill.id,
              name: skill.name,
              description: skill.description,
              managedDir,
              files: skill.files,
            })
          }
          appliedCustomSkills.push({
            originalId: skill.id,
            id: skill.id,
            name: skill.name,
            description: skill.description,
            managedDir,
            agents: skill.agents,
            on: skill.on,
          })
          customSkillUpserts.push({ status: 'applied' })
        }
        return {
          appliedCustomSkills,
          warnings: [],
          outcomes: {
            ...(customSkillUpserts.length > 0 ? { customSkillUpserts } : {}),
          },
        }
      },
    })

    let clock = 1_700_000_000_000
    const nextClock = () => (clock += 1_000)

    const adapterB = new DesktopLocalSyncAdapter({
      userDataPath: dirB,
      settings: settingsB,
      agentHost: makeSkillHost('b', settingsB),
    })

    // Direct adapter check: conflicting custom skill reports failed/name_conflict without calling host.
    const directRes = await adapterB.applyRemoteChanges({
      settings: {},
      upserts: [
        {
          domain: 'skills',
          itemId: `custom:${customIdA}`,
          value: {
            kind: 'custom',
            id: customIdA,
            name: 'shared-custom',
            description: 'Custom skill A',
            agents: 'all',
            on: true,
            files: customFilesA,
          },
        },
      ],
      deletes: [],
    })
    expect(directRes.upserts).toContainEqual({
      domain: 'skills',
      itemId: `custom:${customIdA}`,
      status: 'failed',
      reason: 'name_conflict',
    })
    expect(appliedOnB).toEqual([])

    const managerA = new ConfigSyncManager({
      accountId: 'acc-11621-custom-skill',
      deviceId: 'desktop-a-11621',
      dataDir: path.join(dirA, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: new DesktopLocalSyncAdapter({
        userDataPath: dirA,
        settings: settingsA,
        agentHost: makeSkillHost('a', settingsA),
      }),
      enabledDomains: ['skills'],
      requireExecutableGate: false,
      now: nextClock,
    })
    const managerB = new ConfigSyncManager({
      accountId: 'acc-11621-custom-skill',
      deviceId: 'desktop-b-11621',
      dataDir: path.join(dirB, 'sync'),
      keyStore: new InMemorySyncKeyStore(),
      backend: vault,
      adapter: adapterB,
      enabledDomains: ['skills'],
      requireExecutableGate: false,
      now: nextClock,
    })

    const { recoveryCode } = await managerA.initializeNewKey()
    await managerB.importRecoveryCode(recoveryCode)

    expect((await managerA.sync()).status).toBe('ok')
    expect((await managerB.sync()).deleted).toBe(0)
    expect((await managerB.sync()).deleted).toBe(0)
    expect(appliedOnB).toEqual([])
    expect(vault.store.get(`skills\0${encodeSyncItemId(`custom:${customIdA}`)}`)?.deleted).toBe(
      false,
    )

    // Device A keeps its custom skill across syncs.
    expect((await managerA.sync()).deleted).toBe(0)
    expect(settingsA.get().marketplace.skills.map((s) => s.id)).toEqual([customIdA])

    // Once Device B removes the conflicting ref skill, the next sync installs custom skill A.
    settingsB.update({ marketplace: { skills: [] } })
    expect((await managerB.sync()).status).toBe('ok')
    expect(appliedOnB).toEqual([customIdA])
    expect(settingsB.get().marketplace.skills.map((s) => ({ id: s.id, name: s.name }))).toEqual([
      { id: customIdA, name: 'shared-custom' },
    ])
    expect(await managerB.sync()).toMatchObject({ status: 'ok', pushed: 0, deleted: 0 })
  })
})
