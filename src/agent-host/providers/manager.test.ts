import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { encodeProviderModelChoice, type AgentProvidersConfig } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import type { AgentId } from '@shared/thread'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import { AgentRequestError } from '../connection'
import { ProviderLibrary } from './library'
import { AgentProviderManager } from './manager'
import {
  createHostProviderLibraryPort,
  type ImportProviderPayload,
  type ProviderLibraryPort,
} from './port'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agent-providers-mgr-'))
  tempDirs.push(dir)
  return dir
}

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'magpie',
    name: 'Magpie Local',
    icon: 'custom',
    kind: 'local',
    presetId: null,
    followPresetUpdates: false,
    endpoints: {
      anthropic: 'http://127.0.0.1:3425',
      chat: 'http://127.0.0.1:3425/v1',
    },
    authKind: 'bearer',
    headers: {},
    isLocal: true,
    key: { set: true, last4: 'code' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
    models: [
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom',
      },
    ],
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('AgentProviderManager 纯静态直连与 OpenCode 进程注入', () => {
  it('prepareSessionLaunch 静态直连上游且保留本机反代令牌，支持连续多次调用无租约吊销', async () => {
    const root = await makeTempDir()
    const provider = makeProvider()
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': {
        bindings: [{ providerId: 'magpie', mainModel: 'claude-sonnet-4-5' }],
      },
    }
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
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
      home: root,
      port: {
        listProviders: async () => [provider],
        getProvider: async (id) => (id === provider.id ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'local-claude-code',
        importProvider: async () => provider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const first = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'magpie',
      model: 'claude-sonnet-4-5',
    })
    const second = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'magpie',
      model: 'claude-sonnet-4-5',
    })
    expect(first.launch.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: 'local-claude-code',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
    })
    expect(second.launch.claudeFlagEnv).toEqual(first.launch.claudeFlagEnv)
  })

  it('OpenCode 绑定和底层密钥变更时实时刷新 OPENCODE_CONFIG_CONTENT 镜像并触发 env 刷新回调', async () => {
    const root = await makeTempDir()
    let secret = 'sk-opencode-v1'
    const provider = makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      kind: 'preset',
      isLocal: false,
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const listeners = new Set<() => void>()
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const onOpenCodeEnvChanged = vi.fn()
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'opencode' ? 'opencode' : null),
        nameOf: () => 'OpenCode',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['opencode'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [provider],
        getProvider: async (id) => (id === 'deepseek' ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => secret,
        importProvider: async () => provider,
        onProvidersChanged: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onOpenCodeEnvChanged,
    })

    await manager.refreshOpenCodeCache(false)
    expect(manager.launchEnv('opencode', { FOO: '1' })).toEqual({ FOO: '1' })

    await manager.setSelectedProviders('opencode', [
      { providerId: 'deepseek', mainModel: 'deepseek-chat' },
    ])
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)

    const env1 = manager.launchEnv('opencode', {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ skills: { paths: ['/tmp/kettu-skills'] } }),
    })
    const cfg1 = JSON.parse(env1.OPENCODE_CONFIG_CONTENT!)
    expect(cfg1.skills).toEqual({ paths: ['/tmp/kettu-skills'] })
    expect(cfg1.provider.kettu_deepseek.options).toMatchObject({
      baseURL: 'https://api.deepseek.com/anthropic/v1',
      apiKey: 'sk-opencode-v1',
      headers: { Authorization: 'Bearer sk-opencode-v1' },
    })

    // 底层服务商更换密钥后，自动通知刷新并更新镜像。
    secret = 'sk-opencode-v2'
    for (const listener of listeners) listener()
    await vi.waitFor(() => expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2))
    const cfg2 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg2.provider.kettu_deepseek.options.apiKey).toBe('sk-opencode-v2')
    expect(cfg2.provider.kettu_deepseek.options.headers.Authorization).toBe('Bearer sk-opencode-v2')
  })

  it('notifies and awaits onOpenCodeEnvChanged when ensureOpenCodeProviderCached or prepareSessionLaunch backfills openCodeCache (#5525)', async () => {
    const root = await makeTempDir()
    const deepseek = makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const events: string[] = []
    const onOpenCodeEnvChanged = vi.fn(async (agentId: AgentId) => {
      events.push(`start:${agentId}`)
      await Promise.resolve()
      events.push(`done:${agentId}`)
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'opencode' ? 'opencode' : null),
        nameOf: () => 'OpenCode',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['opencode'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [deepseek],
        getProvider: async (id) => (id === 'deepseek' ? deepseek : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-opencode-backfill',
        importProvider: async () => deepseek,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onOpenCodeEnvChanged,
    })

    // Cache starts empty (e.g. provider selected before binding cache refresh or newly added model).
    await manager.refreshOpenCodeCache(false)
    expect(manager.launchEnv('opencode', {})).toEqual({})

    // 1) Pre-warming before ensureReady populates openCodeCache and awaits onOpenCodeEnvChanged.
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['start:opencode', 'done:opencode'])
    const cfg1 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg1.provider.kettu_deepseek.models['deepseek-chat']).toBeDefined()

    // 2) Subsequent prepareSessionLaunch for the same provider & model does not notify again.
    await manager.prepareSessionLaunch({
      agentId: 'opencode',
      providerId: 'deepseek',
      model: 'deepseek-chat',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)

    // 3) Selecting a newly added model not yet in the cached entry updates the entry and notifies.
    await manager.prepareSessionLaunch({
      agentId: 'opencode',
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)
    const cfg2 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg2.provider.kettu_deepseek.models['deepseek-chat']).toBeDefined()
    expect(cfg2.provider.kettu_deepseek.models['deepseek-reasoner']).toBeDefined()
  })

  it('refreshOpenCodeCache honors probed protocol availability, keeps session dynamic models, and avoids spurious restarts (#7752)', async () => {
    const root = await makeTempDir()
    let secret = 'sk-multi-v1'
    let provider = makeProvider({
      id: 'multi-proto',
      name: 'Multi Protocol Gateway',
      kind: 'custom',
      isLocal: false,
      endpoints: {
        anthropic: 'https://gw.example.com/anthropic',
        chat: 'https://gw.example.com/v1',
      },
      models: [
        {
          id: 'model-default',
          name: 'Default Model',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      status: {
        state: 'connected',
        checkedAt: 1,
        latencyMs: 12,
        error: null,
        protocols: {
          anthropic: {
            protocol: 'anthropic',
            status: 'error',
            url: 'https://gw.example.com/anthropic',
            latencyMs: null,
            error: '502',
          },
          chat: {
            protocol: 'chat',
            status: 'ok',
            url: 'https://gw.example.com/v1',
            latencyMs: 12,
            error: null,
          },
        },
      },
    })
    const listeners = new Set<() => void>()
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      opencode: {
        bindings: [{ providerId: 'multi-proto', mainModel: 'model-default' }],
      },
    }
    const onOpenCodeEnvChanged = vi.fn()
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'opencode' ? 'opencode' : null),
        nameOf: () => 'OpenCode',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['opencode'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [provider],
        getProvider: async (id) => (id === provider.id ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => secret,
        importProvider: async () => provider,
        onProvidersChanged: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onOpenCodeEnvChanged,
    })

    // 1) Initial cache refresh picks the verified chat endpoint instead of failing anthropic.
    await manager.refreshOpenCodeCache(false)
    const initialCfg = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(initialCfg.provider['kettu_multi-proto']).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: {
        baseURL: 'https://gw.example.com/v1',
        apiKey: 'sk-multi-v1',
      },
    })
    expect(onOpenCodeEnvChanged).not.toHaveBeenCalled()

    // 2) Preparing the default model reuses the exact cached entry without triggering a restart.
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'multi-proto',
      model: 'model-default',
    })
    await manager.prepareSessionLaunch({
      agentId: 'opencode',
      providerId: 'multi-proto',
      model: 'model-default',
    })
    expect(onOpenCodeEnvChanged).not.toHaveBeenCalled()

    // 3) Sessions launching unlisted dynamic models add them on the verified chat protocol.
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'multi-proto',
      model: 'session-dyn-b',
    })
    await manager.prepareSessionLaunch({
      agentId: 'opencode',
      providerId: 'multi-proto',
      model: 'session-dyn-a',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)

    // 4) Unrelated provider broadcasts (e.g. balance update) keep chat and dynamic models with no restart.
    provider = {
      ...provider,
      balance: {
        total: 42,
        currency: 'USD',
        unlimited: false,
        fetchedAt: 2,
        error: null,
      },
    }
    for (const listener of listeners) listener()
    await manager.refreshOpenCodeCache(true)
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)
    const afterBroadcast = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(afterBroadcast.provider['kettu_multi-proto']).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: {
        baseURL: 'https://gw.example.com/v1',
        apiKey: 'sk-multi-v1',
      },
    })
    expect(afterBroadcast.provider['kettu_multi-proto'].models['model-default']).toBeDefined()
    expect(afterBroadcast.provider['kettu_multi-proto'].models['session-dyn-a']).toBeDefined()
    expect(afterBroadcast.provider['kettu_multi-proto'].models['session-dyn-b']).toBeDefined()

    // 5) Real credential updates still trigger a refresh while keeping chat and dynamic models.
    secret = 'sk-multi-v2'
    for (const listener of listeners) listener()
    await vi.waitFor(() => expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(3))
    const afterKeyChange = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(afterKeyChange.provider['kettu_multi-proto']).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: {
        baseURL: 'https://gw.example.com/v1',
        apiKey: 'sk-multi-v2',
      },
    })
    expect(afterKeyChange.provider['kettu_multi-proto'].models['session-dyn-a']).toBeDefined()
    expect(afterKeyChange.provider['kettu_multi-proto'].models['session-dyn-b']).toBeDefined()
    manager.dispose()
  })

  it('refreshOpenCodeCache respects model protocol constraints and retains active session protocol until unavailable (#7752)', async () => {
    const root = await makeTempDir()
    let provider = makeProvider({
      id: 'dual-model',
      name: 'Dual Model Provider',
      kind: 'custom',
      isLocal: false,
      endpoints: {
        anthropic: 'https://dual.example.com/anthropic',
        chat: 'https://dual.example.com/v1',
      },
      models: [
        {
          id: 'claude-native',
          name: 'Claude Native',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
          protocols: ['anthropic'],
        },
        {
          id: 'gpt-chat-only',
          name: 'GPT Chat Only',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
          protocols: ['chat'],
        },
      ],
      status: {
        state: 'connected',
        checkedAt: 1,
        latencyMs: 10,
        error: null,
        protocols: {
          anthropic: {
            protocol: 'anthropic',
            status: 'ok',
            url: 'https://dual.example.com/anthropic',
            latencyMs: 10,
            error: null,
          },
          chat: {
            protocol: 'chat',
            status: 'ok',
            url: 'https://dual.example.com/v1',
            latencyMs: 12,
            error: null,
          },
        },
      },
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      opencode: {
        bindings: [{ providerId: 'dual-model', mainModel: 'gpt-chat-only' }],
      },
    }
    const onOpenCodeEnvChanged = vi.fn()
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'opencode' ? 'opencode' : null),
        nameOf: () => 'OpenCode',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['opencode'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [provider],
        getProvider: async (id) => (id === provider.id ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-dual',
        importProvider: async () => provider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onOpenCodeEnvChanged,
    })

    // 1) Binding whose mainModel restricts protocols to ['chat'] uses chat even when anthropic is ok.
    await manager.refreshOpenCodeCache(false)
    const cfg1 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg1.provider['kettu_dual-model']).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'https://dual.example.com/v1' },
    })

    // 2) Switching binding mainModel to claude-native switches cache to anthropic.
    await manager.updateBinding('opencode', {
      providerId: 'dual-model',
      mainModel: 'claude-native',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)
    const cfg2 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg2.provider['kettu_dual-model']).toMatchObject({
      npm: '@ai-sdk/anthropic',
      options: { baseURL: 'https://dual.example.com/anthropic/v1' },
    })

    // 3) Starting a session on gpt-chat-only switches the cached entry to chat; background refresh
    // must keep chat instead of reverting to binding.mainModel's anthropic protocol.
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'dual-model',
      model: 'gpt-chat-only',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)
    await manager.refreshOpenCodeCache(true)
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)
    const cfg3 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg3.provider['kettu_dual-model']).toMatchObject({
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: 'https://dual.example.com/v1' },
    })

    // 4) If chat later probes as error while anthropic stays ok, refresh falls back to anthropic.
    provider = {
      ...provider,
      status: {
        ...provider.status,
        protocols: {
          anthropic: {
            protocol: 'anthropic',
            status: 'ok',
            url: 'https://dual.example.com/anthropic',
            latencyMs: 10,
            error: null,
          },
          chat: {
            protocol: 'chat',
            status: 'error',
            url: 'https://dual.example.com/v1',
            latencyMs: null,
            error: '503',
          },
        },
      },
    }
    await manager.refreshOpenCodeCache(true)
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(3)
    const cfg4 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg4.provider['kettu_dual-model']).toMatchObject({
      npm: '@ai-sdk/anthropic',
      options: { baseURL: 'https://dual.example.com/anthropic/v1' },
    })
    manager.dispose()
  })

  it('retains unbound session-cached OpenCode entries across provider refreshes and evicts them on disconnect or removal (#7752)', async () => {
    const root = await makeTempDir()
    let available: ModelProvider | null = makeProvider({
      id: 'ephemeral',
      name: 'Ephemeral Provider',
      kind: 'custom',
      isLocal: false,
      endpoints: {
        anthropic: 'https://ephemeral.example.com/anthropic',
        chat: 'https://ephemeral.example.com/v1',
      },
      models: [
        {
          id: 'm-base',
          name: 'Base Model',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      status: {
        state: 'connected',
        checkedAt: 1,
        latencyMs: 8,
        error: null,
        protocols: {
          anthropic: {
            protocol: 'anthropic',
            status: 'unsupported',
            url: null,
            latencyMs: null,
            error: '404',
          },
          chat: {
            protocol: 'chat',
            status: 'ok',
            url: 'https://ephemeral.example.com/v1',
            latencyMs: 8,
            error: null,
          },
        },
      },
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const onOpenCodeEnvChanged = vi.fn()
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'opencode' ? 'opencode' : null),
        nameOf: () => 'OpenCode',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['opencode'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => (available ? [available] : []),
        getProvider: async (id) => (available?.id === id ? available : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-ephemeral',
        importProvider: async () => available!,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onOpenCodeEnvChanged,
    })

    await manager.refreshOpenCodeCache(false)
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'ephemeral',
      model: 'm-dynamic',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)

    // Background refresh keeps the unbound session entry on verified chat without restarting.
    await manager.refreshOpenCodeCache(true)
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)
    const cfg1 = JSON.parse(manager.launchEnv('opencode', {}).OPENCODE_CONFIG_CONTENT!)
    expect(cfg1.provider.kettu_ephemeral.npm).toBe('@ai-sdk/openai-compatible')
    expect(cfg1.provider.kettu_ephemeral.models['m-dynamic']).toBeDefined()

    // Binding and then disconnecting removes the provider from openCodeCache cleanly.
    await manager.setSelectedProviders('opencode', [{ providerId: 'ephemeral' }])
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(1)
    await manager.disconnectProvider('opencode', 'ephemeral')
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(2)
    expect(manager.launchEnv('opencode', {})).toEqual({})

    // Re-caching as unbound and then deleting the provider evicts it on refresh.
    await manager.ensureOpenCodeProviderCached('opencode', {
      providerId: 'ephemeral',
      model: 'm-dynamic',
    })
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(3)
    available = null
    await manager.refreshOpenCodeCache(true)
    expect(onOpenCodeEnvChanged).toHaveBeenCalledTimes(4)
    expect(manager.launchEnv('opencode', {})).toEqual({})
    manager.dispose()
  })

  it('只读导入保留本机反代令牌与 authKind，且终端直写对本机反代完整落盘令牌并加密备份', async () => {
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const settingsPath = path.join(claudeDir, 'settings.json')
    const rawSettings = JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-short-key',
          ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        },
      },
      null,
      2,
    )
    await writeFile(settingsPath, rawSettings)

    const importedPayloads: ImportProviderPayload[] = []
    let storedProvider: ModelProvider | null = null
    let storedSecret: string | null = null
    const port: ProviderLibraryPort = {
      listProviders: async () => (storedProvider ? [storedProvider] : []),
      getProvider: async (id) => (storedProvider?.id === id ? storedProvider : null),
      listPresets: async () => [],
      readProviderKey: async () => storedSecret,
      importProvider: async (input) => {
        importedPayloads.push(input)
        storedSecret = input.key ?? null
        storedProvider = makeProvider({
          id: 'magpie-imported',
          name: input.name,
          endpoints: input.endpoints,
          authKind: input.authKind ?? 'bearer',
          isLocal: true,
        })
        return storedProvider
      },
    }
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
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
      home: root,
      port,
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const { provider } = await manager.importDiscoveredProvider({
      agentId: 'claude-code',
      discoveredId: 'claude:settings.json',
      name: 'Magpie',
    })
    expect(importedPayloads[0]).toMatchObject({
      key: 'magpie-short-key',
      authKind: 'bearer',
    })
    // 导入严格只读，不修改原文件。
    expect(await readFile(settingsPath, 'utf8')).toBe(rawSettings)

    // 显式开启“同时写入终端配置”时，保留本机反代令牌并生成加密备份。
    await manager.updateBinding('claude-code', {
      providerId: provider.id,
      mainModel: 'claude-sonnet-4-5',
      terminal: { enabled: true },
    })
    const written = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe('magpie-short-key')
    const backups = await manager.listTerminalBackups('claude-code')
    expect(backups.length).toBeGreaterThanOrEqual(1)
  })

  it('binds cross-protocol providers via conversion without requiring mainModel and blocks terminal writes on converted providers', async () => {
    const root = await makeTempDir()
    const chatOnlyProvider = makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      kind: 'preset',
      isLocal: false,
      endpoints: { chat: 'https://api.deepseek.com/v1' },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [chatOnlyProvider],
        getProvider: async (id) => (id === 'deepseek' ? chatOnlyProvider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-deepseek-key-1234',
        importProvider: async () => chatOnlyProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // Codex speaks Responses while DeepSeek here only exposes Chat; binding succeeds via conversion.
    const selected = await manager.setSelectedProviders('codex', [{ providerId: 'deepseek' }])
    expect(selected.bindings).toHaveLength(1)
    expect(selected.bindings[0]?.providerId).toBe('deepseek')

    // Writing a converted provider to terminal config is rejected.
    await expect(
      manager.updateBinding('codex', {
        providerId: 'deepseek',
        terminal: { enabled: true },
      }),
    ).rejects.toThrow(/Converted providers cannot be written to terminal/)

    // Toggling convert off persists cleanly without dropping the binding.
    const updated = await manager.updateBinding('codex', {
      providerId: 'deepseek',
      convert: false,
    })
    expect(updated.bindings[0]?.convert).toBe(false)
  })

  it('syncs legacy defaultSelection.model when updateBinding or setSelectedProviders changes mainModel', async () => {
    const root = await makeTempDir()
    const customProvider = makeProvider({
      id: 'magpie',
      name: 'Magpie',
      kind: 'local',
      isLocal: true,
      endpoints: { responses: 'http://127.0.0.1:3425/v1' },
      models: [
        {
          id: 'codex/model-a',
          name: 'Model A',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'codex/model-b',
          name: 'Model B',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [{ providerId: 'magpie', mainModel: 'codex/model-a' }],
        defaultSelection: {
          kind: 'provider',
          providerId: 'magpie',
          model: 'codex/model-a',
        },
      },
    }
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [customProvider],
        getProvider: async (id) => (id === 'magpie' ? customProvider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'magpie-token',
        importProvider: async () => customProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // Updating mainModel via updateBinding keeps legacy defaultSelection.model in sync.
    const afterUpdate = await manager.updateBinding('codex', {
      providerId: 'magpie',
      mainModel: 'codex/model-b',
    })
    expect(afterUpdate.bindings[0]?.mainModel).toBe('codex/model-b')
    expect(afterUpdate.defaultSelection).toEqual({
      kind: 'provider',
      providerId: 'magpie',
      model: 'codex/model-b',
    })

    // Clearing mainModel drops the stale model from defaultSelection so fallback logic applies.
    const afterClear = await manager.updateBinding('codex', {
      providerId: 'magpie',
      mainModel: '',
    })
    expect(afterClear.bindings[0]?.mainModel).toBeUndefined()
    expect(afterClear.defaultSelection).toEqual({
      kind: 'provider',
      providerId: 'magpie',
    })

    // Updating mainModel through setSelectedProviders also syncs defaultSelection.model.
    const afterSelect = await manager.setSelectedProviders('codex', [
      { providerId: 'magpie', mainModel: 'codex/model-a' },
    ])
    expect(afterSelect.defaultSelection).toEqual({
      kind: 'provider',
      providerId: 'magpie',
      model: 'codex/model-a',
    })
  })

  it('passes GEMINI_CLI_TRUSTED_FOLDERS_PATH pointing to the user home when launching Gemini CLI on a provider', async () => {
    const root = await makeTempDir()
    const userHome = path.join(root, 'user-home')
    const harnessHomes = path.join(root, 'harness-homes')
    await mkdir(path.join(userHome, '.gemini'), { recursive: true })
    await writeFile(
      path.join(userHome, '.gemini', 'trustedFolders.json'),
      JSON.stringify({ '/repo/dmp': 'TRUST_FOLDER' }),
    )

    const geminiProvider = makeProvider({
      id: 'tokgate',
      name: 'tokgate',
      kind: 'custom',
      isLocal: false,
      authKind: 'x-api-key',
      endpoints: { gemini: 'https://tokgate.example/v1beta' },
      models: [
        {
          id: 'gemini-4-hydrogen',
          name: 'gemini-4-hydrogen',
          contextWindow: 1_000_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      gemini: {
        bindings: [{ providerId: 'tokgate', mainModel: 'gemini-4-hydrogen' }],
      },
    }
    const key = randomBytes(32)
    let agentEnv: Record<string, string | undefined> = {}
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'gemini' ? 'gemini' : null),
        nameOf: () => 'Gemini CLI',
        envOf: () => agentEnv,
        configDirOf: () => null,
        listAgentIds: () => ['gemini'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: userHome,
      harnessHomes,
      port: {
        listProviders: async () => [geminiProvider],
        getProvider: async (id) => (id === 'tokgate' ? geminiProvider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'tokgate-key',
        importProvider: async () => geminiProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const resolved = await manager.prepareSessionLaunch({
      agentId: 'gemini',
      providerId: 'tokgate',
      model: 'gemini-4-hydrogen',
    })
    expect(resolved.launch.env.GEMINI_CLI_HOME).toBe(path.join(harnessHomes, 'gemini', 'gemini'))
    expect(resolved.launch.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBe(
      path.join(userHome, '.gemini', 'trustedFolders.json'),
    )

    // Explicit user GEMINI_CLI_TRUSTED_FOLDERS_PATH is preserved rather than overwritten.
    agentEnv = { GEMINI_CLI_TRUSTED_FOLDERS_PATH: '/custom/trusted.json' }
    const resolvedCustom = await manager.prepareSessionLaunch({
      agentId: 'gemini',
      providerId: 'tokgate',
      model: 'gemini-4-hydrogen',
    })
    expect(resolvedCustom.launch.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBeUndefined()

    // Untrusted (held) folder uses a separate held provider home with ignoreLocalEnv + folderTrust
    // enabled and omits GEMINI_CLI_TRUSTED_FOLDERS_PATH so folderConfigOff's empty trust list wins.
    agentEnv = {}
    const resolvedHeld = await manager.prepareSessionLaunch({
      agentId: 'gemini',
      providerId: 'tokgate',
      model: 'gemini-4-hydrogen',
      projectTrusted: false,
    })
    expect(resolvedHeld.launch.env.GEMINI_CLI_HOME).toBe(
      path.join(harnessHomes, 'gemini', 'gemini-held'),
    )
    expect(resolvedHeld.launch.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH).toBeUndefined()
    const heldSettings = JSON.parse(
      await readFile(
        path.join(resolvedHeld.launch.env.GEMINI_CLI_HOME!, '.gemini', 'settings.json'),
        'utf8',
      ),
    ) as Record<string, unknown>
    expect(heldSettings).toEqual({
      security: { auth: { selectedType: 'gateway' }, folderTrust: { enabled: true } },
      model: { name: 'gemini-4-hydrogen' },
      advanced: { ignoreLocalEnv: true },
    })
  })

  it('resolves providerLaunch for lightweight tasks across defaultSelection, preferredProvider, fastModel, and auth_required fallback (#5545)', async () => {
    const root = await makeTempDir()
    const codexProvider = makeProvider({
      id: 'custom-codex',
      name: 'Custom Codex',
      kind: 'custom',
      isLocal: false,
      endpoints: { responses: 'https://gateway.example.com/v1' },
      models: [
        {
          id: 'gpt-6.2-sol',
          name: 'GPT-6.2 Sol',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gpt-6.2-mini',
          name: 'GPT-6.2 Mini',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [
          {
            providerId: 'custom-codex',
            mainModel: 'gpt-6.2-sol',
            fastModel: 'gpt-6.2-mini',
          },
        ],
        defaultSelection: {
          kind: 'provider',
          providerId: 'custom-codex',
          model: 'gpt-6.2-sol',
        },
      },
    }
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [codexProvider],
        getProvider: async (id) => (id === 'custom-codex' ? codexProvider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-codex-secret',
        importProvider: async () => codexProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // Small mode uses binding.fastModel when configured on defaultSelection provider.
    const smallLaunch = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: { small: true, model: null },
    })
    expect(smallLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_custom-codex',
      model: 'gpt-6.2-mini',
    })

    // Session mode follows preferredProvider.model rather than fastModel.
    const sessionLaunch = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: { small: false, model: 'gpt-6.2-sol' },
      preferredProvider: { providerId: 'custom-codex', model: 'gpt-6.2-sol' },
    })
    expect(sessionLaunch?.codexThreadConfig?.model).toBe('gpt-6.2-sol')

    // Encoded pinned provider model choice launches directly against that provider/model.
    const pinnedEncoded = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: {
        small: false,
        model: encodeProviderModelChoice('custom-codex', 'gpt-6.2-sol'),
        pinned: true,
      },
    })
    expect(pinnedEncoded?.codexThreadConfig?.model).toBe('gpt-6.2-sol')

    // Without defaultSelection: signed-in official stays undefined, while unsigned-in or cold-start
    // auth_required falls back to the bound provider.
    persisted.codex = {
      bindings: [{ providerId: 'custom-codex', mainModel: 'gpt-6.2-sol' }],
    }
    expect(
      await manager.prepareLightTaskLaunch({
        agentId: 'codex',
        model: { small: true, model: null },
        missingOfficialSignIn: false,
      }),
    ).toBeUndefined()

    const unsignedLaunch = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: { small: true, model: null },
      missingOfficialSignIn: true,
    })
    expect(unsignedLaunch?.codexThreadConfig?.model).toBe('gpt-6.2-sol')

    const seenModels: (string | undefined)[] = []
    const recovered = await manager.runLightTaskWithProvider(
      {
        agentId: 'codex',
        model: { small: true, model: null },
        missingOfficialSignIn: false,
      },
      async (launch) => {
        seenModels.push(launch?.codexThreadConfig?.model)
        if (!launch) {
          throw new AgentRequestError('auth_required', 'codex login required')
        }
        return 'ok'
      },
    )
    expect(recovered).toBe('ok')
    expect(seenModels).toEqual([undefined, 'gpt-6.2-sol'])

    // A refused fast model gives way to the main one, and is not asked first again.
    persisted.codex = {
      bindings: [
        { providerId: 'custom-codex', mainModel: 'gpt-6.2-sol', fastModel: 'gpt-6.2-mini' },
      ],
    }
    const task = {
      agentId: 'codex' as const,
      model: { small: true, model: null },
      missingOfficialSignIn: true,
    }
    const run = async (error: Error, on = 'gpt-6.2-mini'): Promise<string[]> => {
      const asked: string[] = []
      await manager
        .runLightTaskWithProvider(task, async (launch) => {
          const model = launch?.codexThreadConfig?.model ?? ''
          asked.push(model)
          if (model === on) throw error
        })
        .catch((thrown: unknown) => expect(thrown).toBe(error))
      return asked
    }
    const quota = new AgentRequestError('agent_error', '429 {"code":"insufficient_quota"}')
    expect(await run(quota)).toEqual(['gpt-6.2-mini'])
    const refused = new AgentRequestError('agent_error', '404 {"code":"model_not_found"}')
    expect(await run(refused)).toEqual(['gpt-6.2-mini', 'gpt-6.2-sol'])
    expect(await run(refused)).toEqual(['gpt-6.2-sol'])
    codexProvider.modelsCheckedAt = 5
    expect(await run(refused)).toEqual(['gpt-6.2-mini', 'gpt-6.2-sol'])
  })

  it('auto-injects and maintains config.toml for added Codex agents while keeping default Codex untouched (#5779)', async () => {
    const root = await makeTempDir()
    const addedDir = path.join(root, 'agents', 'codex~acct1')
    const loggedInDir = path.join(root, 'agents', 'codex~authed')
    const customDir = path.join(root, 'agents', 'codex~manual')
    await mkdir(addedDir, { recursive: true })
    await mkdir(loggedInDir, { recursive: true })
    await mkdir(customDir, { recursive: true })
    await writeFile(path.join(loggedInDir, 'auth.json'), '{"tokens":{}}\n', 'utf8')
    await writeFile(
      path.join(customDir, 'config.toml'),
      'model_provider = "corp_proxy"\n[model_providers.corp_proxy]\nbase_url = "https://corp.example/v1"\nrequires_openai_auth = false\n',
      'utf8',
    )

    let keyA = 'sk-acct-a-1'
    const providerA = makeProvider({
      id: 'acct-a',
      name: 'Account A',
      kind: 'custom',
      isLocal: false,
      endpoints: { responses: 'https://a.example.com/v1' },
      models: [
        {
          id: 'gpt-5.4',
          name: 'GPT-5.4',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'acct-b',
      name: 'Account B',
      kind: 'custom',
      isLocal: false,
      endpoints: { responses: 'https://b.example.com/v1' },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const listeners = new Set<() => void>()
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {}
    const terminalEvents: { agentId: AgentId; cleared: boolean }[] = []
    const key = randomBytes(32)
    const dirByAgent: Partial<Record<AgentId, string>> = {
      'codex~acct1': addedDir,
      'codex~authed': loggedInDir,
      'codex~manual': customDir,
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' || id.startsWith('codex~') ? 'codex' : null),
        nameOf: (id) => id,
        envOf: () => ({}),
        configDirOf: (id) => dirByAgent[id] ?? null,
        listAgentIds: () => ['codex', 'codex~acct1', 'codex~authed', 'codex~manual'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [providerA, providerB],
        getProvider: async (id) =>
          id === providerA.id ? providerA : id === providerB.id ? providerB : null,
        listPresets: async () => [],
        readProviderKey: async (id) => (id === providerA.id ? keyA : 'sk-acct-b-1'),
        importProvider: async () => providerA,
        onProvidersChanged: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onTerminalConfigChanged: (agentId, cleared) => {
        terminalEvents.push({ agentId, cleared })
      },
    })

    // 1. Binding a provider to an added Codex agent injects config.toml into its configDir.
    await manager.setSelectedProviders('codex~acct1', [{ providerId: 'acct-a' }])
    const tomlA = await readFile(path.join(addedDir, 'config.toml'), 'utf8')
    expect(tomlA).toContain('model_provider = "kettu_acct-a"')
    expect(tomlA).toContain('requires_openai_auth = false')
    expect(tomlA).toContain('experimental_bearer_token = "sk-acct-a-1"')
    expect(terminalEvents).toEqual([{ agentId: 'codex~acct1', cleared: false }])

    // 2. Updating the provider key refreshes the added agent's config.toml automatically.
    keyA = 'sk-acct-a-2'
    for (const listener of listeners) listener()
    await vi.waitFor(async () => {
      const updated = await readFile(path.join(addedDir, 'config.toml'), 'utf8')
      expect(updated).toContain('experimental_bearer_token = "sk-acct-a-2"')
    })

    // 3. Replacing the provider switches active model_provider and prunes the old kettu_* entry.
    await manager.setSelectedProviders('codex~acct1', [{ providerId: 'acct-b' }])
    const tomlB = await readFile(path.join(addedDir, 'config.toml'), 'utf8')
    expect(tomlB).toContain('model_provider = "kettu_acct-b"')
    expect(tomlB).toContain('model = "gpt-6.3-astra"')
    expect(tomlB).not.toContain('kettu_acct-a')

    // 4. Disconnecting the last provider clears Kettu-managed entries and signals cleared=true.
    await manager.disconnectProvider('codex~acct1', 'acct-b')
    const tomlCleared = await readFile(path.join(addedDir, 'config.toml'), 'utf8')
    expect(tomlCleared).not.toContain('kettu_acct-b')
    expect(terminalEvents.at(-1)).toEqual({ agentId: 'codex~acct1', cleared: true })

    // 5. Default codex, an added agent with auth.json, and one with manual config.toml are untouched.
    await manager.setSelectedProviders('codex', [{ providerId: 'acct-a' }])
    await expect(readFile(path.join(root, '.codex', 'config.toml'), 'utf8')).rejects.toThrow()

    await manager.setSelectedProviders('codex~authed', [{ providerId: 'acct-a' }])
    await expect(readFile(path.join(loggedInDir, 'config.toml'), 'utf8')).rejects.toThrow()

    await manager.setSelectedProviders('codex~manual', [{ providerId: 'acct-a' }])
    const manualToml = await readFile(path.join(customDir, 'config.toml'), 'utf8')
    expect(manualToml).toContain('model_provider = "corp_proxy"')
    expect(manualToml).not.toContain('kettu_acct-a')
  })

  it('finds Kettu providers by Codex model_provider key and detects managed kettu_* config.toml entries (#5518)', async () => {
    const root = await makeTempDir()
    const codexDir = path.join(root, '.codex')
    await mkdir(codexDir, { recursive: true })
    await writeFile(
      path.join(codexDir, 'config.toml'),
      'profile = "work"\n\n[profiles.work]\nmodel_provider = "kettu_844621257-qq-com"\n',
      'utf8',
    )

    const boundProvider = makeProvider({
      id: '844621257-qq-com',
      name: 'Primary Codex Provider',
      kind: 'custom',
      isLocal: false,
      endpoints: { responses: 'https://primary.example.com/v1' },
      models: [
        {
          id: 'gpt-5',
          name: 'GPT-5',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const unboundProvider = makeProvider({
      id: 'op844',
      name: 'Unbound Provider',
      kind: 'custom',
      isLocal: false,
      endpoints: { responses: 'https://op844.example.com/v1' },
      models: [
        {
          id: 'gpt-5',
          name: 'GPT-5',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [{ providerId: boundProvider.id, mainModel: 'gpt-5' }],
      },
    }
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [boundProvider, unboundProvider],
        getProvider: async (id) =>
          [boundProvider, unboundProvider].find((p) => p.id === id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => boundProvider,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    expect(manager.inspectCodexManagedProvider('codex')).toBe('kettu_844621257-qq-com')
    expect(await manager.findProviderByCodexKey('codex', 'kettu_844621257-qq-com')).toMatchObject({
      provider: { id: '844621257-qq-com' },
      binding: { providerId: '844621257-qq-com' },
    })
    expect(await manager.findProviderByCodexKey('codex', 'kettu_op844')).toMatchObject({
      provider: { id: 'op844' },
      binding: null,
    })
    expect(await manager.findProviderByCodexKey('codex', 'kettu_deleted')).toBeNull()
    expect(await manager.findProviderByCodexKey('codex', 'openai')).toBeNull()

    // External edit to a non-Kettu provider must return null from inspectCodexManagedProvider.
    await writeFile(
      path.join(codexDir, 'config.toml'),
      'model_provider = "my_custom"\n[model_providers.my_custom]\nbase_url = "https://custom.example/v1"\n',
      'utf8',
    )
    expect(manager.inspectCodexManagedProvider('codex')).toBeNull()
  })

  it('toggles officialDisabled, auto-selects usable provider default, and preserves flag across binding mutations', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const providerA = makeProvider({
      id: 'prov-a',
      name: 'Provider A',
      endpoints: { anthropic: 'https://a.example.com/anthropic' },
      models: [
        {
          id: 'model-missing',
          name: 'Missing',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          missingUpstream: true,
          source: 'synced',
        },
        {
          id: 'model-a',
          name: 'Model A',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { anthropic: 'https://b.example.com/anthropic' },
      models: [
        {
          id: 'model-b',
          name: 'Model B',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providers = new Map<string, ModelProvider>([
      [providerA.id, providerA],
      [providerB.id, providerB],
    ])
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': {
        bindings: [
          { providerId: providerA.id },
          { providerId: providerB.id, mainModel: 'model-b' },
        ],
        defaultSelection: { kind: 'official', model: 'claude-sonnet-4-6' },
      },
    }
    const changes: AgentProvidersConfig[] = []
    const manager = new AgentProviderManager({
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
      home: root,
      port: {
        listProviders: async () => [...providers.values()],
        getProvider: async (id) => providers.get(id) ?? null,
        getProviderSync: (id) => providers.get(id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => providerA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
      onChange: (_id, cfg) => changes.push(cfg),
    })

    // Turning official off switches official defaultSelection to the first usable bound provider.
    const disabledCfg = await manager.setOfficialDisabled('claude-code', true)
    expect(disabledCfg.officialDisabled).toBe(true)
    expect(disabledCfg.defaultSelection).toEqual({
      kind: 'provider',
      providerId: 'prov-a',
      model: 'model-a',
    })
    expect(changes).toHaveLength(1)

    // Updating a binding keeps officialDisabled intact.
    const updated = await manager.updateBinding('claude-code', {
      providerId: 'prov-a',
      fastModel: 'model-a',
    })
    expect(updated.officialDisabled).toBe(true)

    // Disconnecting the current default provider shifts defaultSelection to provider B without re-enabling official.
    const afterDisconnectA = await manager.disconnectProvider('claude-code', 'prov-a')
    expect(afterDisconnectA.officialDisabled).toBe(true)
    expect(afterDisconnectA.defaultSelection).toEqual({
      kind: 'provider',
      providerId: 'prov-b',
      model: 'model-b',
    })

    // Removing the last provider clears defaultSelection while keeping officialDisabled=true.
    providers.delete('prov-b')
    await manager.handleProviderRemoved('prov-b')
    const afterLastRemoved = manager.getConfig('claude-code')
    expect(afterLastRemoved.officialDisabled).toBe(true)
    expect(afterLastRemoved.bindings).toEqual([])
    expect(afterLastRemoved.defaultSelection).toBeUndefined()

    // Re-enabling official clears officialDisabled cleanly.
    const reenabled = await manager.setOfficialDisabled('claude-code', false)
    expect(reenabled.officialDisabled).toBeUndefined()
  })

  it('keeps one binding, the user own, when a provider gets the id of another one', async () => {
    const root = await makeTempDir()
    const listed = new Set(['new', 'same-name'])
    const own = { mainModel: 'model-a', fastModel: 'model-b', convert: false }
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': {
        bindings: [
          { providerId: 'old', ...own },
          { providerId: 'same-name', auto: true },
          { providerId: 'new', auto: true },
        ],
        defaultSelection: { kind: 'provider', providerId: 'old', model: 'model-a' },
      },
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: () => 'claude-code',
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
      home: root,
      port: {
        listProviders: async () => [],
        getProvider: async (id) => (listed.has(id) ? makeProvider({ id }) : null),
        listPresets: async () => [],
        readProviderKey: async () => null,
        importProvider: async () => makeProvider(),
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => null,
      }),
    })

    await manager.handleProviderMoved({ fromId: 'old', toId: 'new' })
    expect(persisted['claude-code']).toEqual({
      bindings: [
        { providerId: 'new', ...own },
        { providerId: 'same-name', auto: true },
      ],
      defaultSelection: { kind: 'provider', providerId: 'new', model: 'model-a' },
    })

    const models = { 'model-a': 'model-c' }
    await manager.handleProviderMoved({ fromId: 'new', toId: 'new', models })
    expect(persisted['claude-code']).toEqual({
      bindings: [
        { providerId: 'new', ...own, mainModel: 'model-c' },
        { providerId: 'same-name', auto: true },
      ],
      defaultSelection: { kind: 'provider', providerId: 'new', model: 'model-c' },
    })

    // With the list unread, changing one provider does not take the others away.
    listed.delete('new')
    await manager.disconnectProvider('claude-code', 'same-name')
    expect(persisted['claude-code']?.bindings).toEqual([
      { providerId: 'new', ...own, mainModel: 'model-c' },
    ])
  })

  it('prepareLightTaskLaunch never falls back to official when officialDisabled is true', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const providerA = makeProvider({
      id: 'prov-a',
      name: 'Provider A',
      endpoints: { responses: 'https://a.example.com/v1' },
      models: [
        {
          id: 'model-a',
          name: 'Model A',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { responses: 'https://b.example.com/v1' },
      models: [
        {
          id: 'model-b',
          name: 'Model B',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [
          { providerId: 'prov-a', mainModel: 'model-a' },
          { providerId: 'prov-b', mainModel: 'model-b' },
        ],
        officialDisabled: true,
      },
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [providerA, providerB],
        getProvider: async (id) =>
          id === 'prov-a' ? providerA : id === 'prov-b' ? providerB : null,
        getProviderSync: (id) => (id === 'prov-a' ? providerA : id === 'prov-b' ? providerB : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => providerA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // 1. Pinned encoded provider choice routes directly to provider B even when signed in officially.
    const pinnedLaunch = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: {
        small: false,
        model: encodeProviderModelChoice('prov-b', 'model-b'),
        pinned: true,
      },
      missingOfficialSignIn: false,
    })
    expect(pinnedLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-b',
      model: 'model-b',
    })

    // 2. Unpinned light task with official sign-in still routes to first bound provider, never undefined.
    const unpinnedLaunch = await manager.prepareLightTaskLaunch({
      agentId: 'codex',
      model: { small: true, model: null },
      missingOfficialSignIn: false,
    })
    expect(unpinnedLaunch?.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_prov-a',
      model: 'model-a',
    })

    // 3. When officialDisabled is true and no usable binding exists, throws instead of falling back.
    persisted.codex = { bindings: [], officialDisabled: true }
    await expect(
      manager.prepareLightTaskLaunch({
        agentId: 'codex',
        model: { small: true, model: null },
        missingOfficialSignIn: false,
      }),
    ).rejects.toThrow(/Official source is disabled/)
  })

  it('marks setDefaultSelection changes as defaultSelectionOnly while binding/officialDisabled/library changes stay full (#6303)', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const provider = makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      endpoints: { anthropic: 'https://api.deepseek.com/anthropic' },
    })
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': {
        bindings: [{ providerId: 'deepseek', mainModel: 'deepseek-chat' }],
      },
    }
    const portListeners = new Set<() => void>()
    const events: {
      agentId: AgentId
      defaultSelectionOnly?: boolean
      providerDefinitionChanged?: boolean
    }[] = []
    const manager = new AgentProviderManager({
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
      home: root,
      port: {
        listProviders: async () => [provider],
        getProvider: async (id) => (id === 'deepseek' ? provider : null),
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => provider,
        onProvidersChanged: (listener) => {
          portListeners.add(listener)
          return () => portListeners.delete(listener)
        },
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })
    manager.onChange((agentId, _cfg, meta) => {
      events.push({
        agentId,
        defaultSelectionOnly: meta?.defaultSelectionOnly,
        providerDefinitionChanged: meta?.providerDefinitionChanged,
      })
    })

    await manager.setDefaultSelection('claude-code', {
      kind: 'provider',
      providerId: 'deepseek',
      model: 'deepseek-chat',
    })
    await manager.setOfficialDisabled('claude-code', true)
    await manager.updateBinding('claude-code', {
      providerId: 'deepseek',
      fastModel: 'deepseek-chat',
    })
    for (const listener of portListeners) listener()

    expect(events).toEqual([
      {
        agentId: 'claude-code',
        defaultSelectionOnly: true,
        providerDefinitionChanged: undefined,
      },
      {
        agentId: 'claude-code',
        defaultSelectionOnly: undefined,
        providerDefinitionChanged: undefined,
      },
      {
        agentId: 'claude-code',
        defaultSelectionOnly: undefined,
        providerDefinitionChanged: undefined,
      },
      {
        agentId: 'claude-code',
        defaultSelectionOnly: undefined,
        providerDefinitionChanged: true,
      },
    ])
    manager.dispose()
  })

  it('resolveBoundProviderForModelSync matches preferred and fallback bindings for bare models (#6703)', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const providerA = makeProvider({
      id: 'prov-a',
      name: 'Provider A',
      endpoints: { responses: 'https://a.example.com/v1' },
      models: [
        {
          id: 'gpt-6.1-terra',
          name: 'GPT-6.1 Terra',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { responses: 'https://b.example.com/v1' },
      models: [
        {
          id: 'gpt-6.3-astra',
          name: 'GPT-6.3 Astra',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gpt-6.4-nova',
          name: 'GPT-6.4 Nova',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
      ],
    })
    const providerEmpty = makeProvider({
      id: 'prov-empty',
      name: 'Provider Empty',
      endpoints: { responses: 'https://empty.example.com/v1' },
      models: [],
    })
    const byId = new Map<string, ModelProvider>([
      [providerA.id, providerA],
      [providerB.id, providerB],
      [providerEmpty.id, providerEmpty],
    ])
    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      codex: {
        bindings: [
          { providerId: 'prov-a', mainModel: 'gpt-6.1-terra' },
          { providerId: 'prov-b', mainModel: 'gpt-6.4-nova' },
          { providerId: 'prov-empty' },
        ],
      },
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'codex' ? 'codex' : null),
        nameOf: () => 'Codex',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['codex'],
      },
      persistence: {
        read: (id) => persisted[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          persisted[id] = cfg
        },
        readAll: () => ({ ...persisted }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [...byId.values()],
        getProvider: async (id) => byId.get(id) ?? null,
        getProviderSync: (id) => byId.get(id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => providerA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // Prefers preferredProviderId when multiple bindings list the requested bare model.
    expect(manager.resolveBoundProviderForModelSync('codex', 'gpt-6.3-astra', 'prov-b')).toEqual({
      providerId: 'prov-b',
      model: 'gpt-6.3-astra',
    })
    expect(manager.resolveBoundProviderForModelSync('codex', 'gpt-6.3-astra', 'prov-a')).toEqual({
      providerId: 'prov-a',
      model: 'gpt-6.3-astra',
    })

    // Falls back to another bound provider when preferredProviderId does not list the model.
    expect(manager.resolveBoundProviderForModelSync('codex', 'gpt-6.4-nova', 'prov-a')).toEqual({
      providerId: 'prov-b',
      model: 'gpt-6.4-nova',
    })

    // Strips managedProviderKey prefix when matching.
    expect(
      manager.resolveBoundProviderForModelSync('codex', 'kettu_prov-b/gpt-6.4-nova', 'prov-a'),
    ).toEqual({
      providerId: 'prov-b',
      model: 'gpt-6.4-nova',
    })

    // Returns null for unlisted models.
    expect(manager.resolveBoundProviderForModelSync('codex', 'gpt-unknown', 'prov-a')).toBeNull()

    // Empty-catalog bound providers allow bare passthrough; non-empty catalogs and unbound ids do not.
    expect(manager.canPassThroughBareModelSync('codex', 'prov-empty')).toBe(true)
    expect(manager.canPassThroughBareModelSync('codex', 'prov-a')).toBe(false)
    expect(manager.canPassThroughBareModelSync('codex', 'unbound')).toBe(false)
    manager.dispose()
  })

  it('serializes concurrent per-agent binding mutations so overlapping calls never clobber each other', async () => {
    const root = await makeTempDir()
    const providerA = makeProvider({
      id: 'prov-a',
      name: 'Provider A',
      endpoints: { anthropic: 'http://127.0.0.1:3425' },
    })
    const providerB = makeProvider({
      id: 'prov-b',
      name: 'Provider B',
      endpoints: { anthropic: 'http://127.0.0.1:3426' },
    })
    const byId = new Map<string, ModelProvider>([
      [providerA.id, providerA],
      [providerB.id, providerB],
    ])

    let releaseFirstLookup!: () => void
    const firstLookupGate = new Promise<void>((resolve) => {
      releaseFirstLookup = resolve
    })
    let provALookups = 0

    const persisted: Partial<Record<AgentId, AgentProvidersConfig>> = {
      'claude-code': { bindings: [{ providerId: 'prov-a' }, { providerId: 'prov-b' }] },
    }
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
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
      home: root,
      port: {
        listProviders: async () => [...byId.values()],
        getProvider: async (id) => {
          if (id === 'prov-a' && provALookups === 0) {
            provALookups++
            await firstLookupGate
          }
          return byId.get(id) ?? null
        },
        listPresets: async () => [],
        readProviderKey: async () => 'sk-test',
        importProvider: async () => providerA,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    // Fire updateBinding(prov-a), updateBinding(prov-b), and setOfficialDisabled(true) concurrently.
    const pA = manager.updateBinding('claude-code', { providerId: 'prov-a', contextWindow: 1000 })
    const pB = manager.updateBinding('claude-code', { providerId: 'prov-b', contextWindow: 2000 })
    const pOfficial = manager.setOfficialDisabled('claude-code', true)

    releaseFirstLookup()
    await Promise.all([pA, pB, pOfficial])

    expect(
      manager.getConfig('claude-code').bindings.map((b) => [b.providerId, b.contextWindow]),
    ).toEqual([
      ['prov-a', 1000],
      ['prov-b', 2000],
    ])
    expect(manager.getConfig('claude-code').officialDisabled).toBe(true)

    // Failed mutation must not wedge subsequent mutations; disconnect reads fresh state inside lock.
    const pFail = manager.updateBinding('claude-code', { providerId: 'missing-prov' })
    const pDisconnect = manager.disconnectProvider('claude-code', 'prov-a')

    await expect(pFail).rejects.toThrow('Unknown provider: missing-prov')
    await pDisconnect

    expect(manager.getConfig('claude-code').bindings.map((b) => b.providerId)).toEqual(['prov-b'])
    expect(manager.getConfig('claude-code').officialDisabled).toBe(true)
    manager.dispose()
  })

  it('turns a provider on by its switch, an import or by default, never by its settings (#9903)', async () => {
    const root = await makeTempDir()
    await mkdir(path.join(root, '.claude'), { recursive: true })
    await writeFile(
      path.join(root, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'fake-local-key',
        },
      }),
    )
    // Speaks Chat only, so Claude Code reaches it through conversion.
    const converted = makeProvider({
      id: 'converted',
      isLocal: false,
      endpoints: { chat: 'https://chat.example.com/v1' },
    })
    const byId = new Map([makeProvider(), converted].map((p) => [p.id, p]))
    const off: AgentProvidersConfig = { bindings: [], defaultSelection: { kind: 'official' } }
    let config = off
    let writes = 0
    const key = randomBytes(32)
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : null),
        nameOf: () => 'Claude Code',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['claude-code'],
      },
      persistence: {
        read: () => config,
        write: async (_id, next) => {
          writes++
          config = next
        },
        readAll: () => ({ 'claude-code': config }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [...byId.values()],
        getProvider: async (id) => byId.get(id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'fake-local-key',
        importProvider: async () => makeProvider(),
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    for (const patch of [
      { fastModel: 'claude-sonnet-4-5' },
      { subagentModel: 'claude-sonnet-4-5' },
      { contextWindow: 200_000 },
      { convert: false },
      { convert: true },
      { terminal: { enabled: true } },
    ]) {
      for (const providerId of byId.keys()) {
        await expect(
          manager.updateBinding('claude-code', { providerId, ...patch }),
        ).rejects.toThrow(`Provider is not enabled for this agent: ${providerId}`)
      }
    }
    expect(writes).toBe(0)
    expect(config).toBe(off)

    const turnOn: Record<string, () => Promise<unknown>> = {
      switch: () => manager.setSelectedProviders('claude-code', [{ providerId: 'magpie' }]),
      import: async () => {
        const [found] = await manager.discoverForAgent('claude-code')
        return manager.importDiscoveredProvider({
          agentId: 'claude-code',
          discoveredId: found!.id,
          name: 'Magpie',
        })
      },
    }
    for (const [how, run] of Object.entries(turnOn)) {
      config = off
      await run()
      expect(config.bindings, how).toMatchObject([{ providerId: 'magpie' }])
      await manager.updateBinding('claude-code', { providerId: 'magpie', contextWindow: 200_000 })
      expect(config.bindings, how).toMatchObject([{ providerId: 'magpie', contextWindow: 200_000 }])
    }

    // One whose conversion was turned off is still the agent's, so it can be turned on again.
    await manager.setSelectedProviders('claude-code', [{ providerId: 'converted' }])
    await manager.updateBinding('claude-code', { providerId: 'converted', convert: false })
    await manager.updateBinding('claude-code', { providerId: 'converted', convert: true })
    expect(config.bindings).toMatchObject([{ providerId: 'converted', convert: true }])
    manager.dispose()
  })

  it('never resolves to a model of a provider whose models were all unticked (#6990)', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const unticked = makeProvider().models.map((m) => ({ ...m, enabled: false }))
    const cleared = makeProvider({ id: 'cleared', models: unticked, modelsPicked: true })
    const untouched = makeProvider({ id: 'untouched', models: unticked })
    const byId = new Map([cleared, untouched].map((p) => [p.id, p]))
    const model = 'claude-sonnet-4-5'
    let config: AgentProvidersConfig = {
      bindings: [{ providerId: 'cleared', mainModel: model }],
      defaultSelection: { kind: 'provider', providerId: 'cleared', model },
      officialDisabled: true,
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : null),
        nameOf: () => 'Claude Code',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['claude-code'],
      },
      persistence: {
        read: () => config,
        write: async (_id, next) => {
          config = next
        },
        readAll: () => ({ 'claude-code': config }),
      },
      platform: 'darwin',
      home: root,
      port: {
        listProviders: async () => [...byId.values()],
        getProvider: async (id) => byId.get(id) ?? null,
        getProviderSync: (id) => byId.get(id) ?? null,
        listPresets: async () => [],
        readProviderKey: async () => 'local-key',
        importProvider: async () => cleared,
      },
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })
    const lightTask = () =>
      manager.prepareLightTaskLaunch({
        agentId: 'claude-code',
        model: { pinned: false, model: null, small: true },
      })

    expect(manager.isProviderClearedSync('cleared')).toBe(true)
    expect(manager.hasUsableBoundProviderSync('claude-code')).toBe(false)
    expect(manager.resolveBoundProviderForModelSync('claude-code', model, 'cleared')).toBeNull()
    await expect(lightTask()).rejects.toThrow(/no usable model provider/)
    await expect(
      manager.prepareSessionLaunch({ agentId: 'claude-code', providerId: 'cleared', model: '' }),
    ).rejects.toThrow(/no models are ticked/i)
    // A session that already runs on one of its models keeps it.
    await expect(
      manager.prepareSessionLaunch({ agentId: 'claude-code', providerId: 'cleared', model }),
    ).resolves.toMatchObject({ model })

    // The unticked models of a provider nobody picked from stay usable.
    config = { ...config, bindings: [...config.bindings, { providerId: 'untouched' }] }
    expect(manager.pickUsableBindingSync('claude-code')).toEqual({ providerId: 'untouched', model })
    expect(manager.resolveBoundProviderForModelSync('claude-code', model, 'cleared')).toEqual({
      providerId: 'untouched',
      model,
    })
    expect((await lightTask())?.claudeFlagEnv).toMatchObject({ ANTHROPIC_MODEL: model })
    manager.dispose()
  })

  it('serializes concurrent mergeProviderModels writes and imports a separate provider when protocol, authKind, or headers differ', async () => {
    const root = await makeTempDir()
    const key = randomBytes(32)
    const secrets = new Map<string, string>()
    const library = new ProviderLibrary({
      userDataPath: path.join(root, 'userdata'),
      canUseDownloadService: () => false,
      saveSecretKey: async (id, apiKey) => {
        if (apiKey === null) secrets.delete(id)
        else secrets.set(id, apiKey)
      },
    })
    await library.load()
    const port = createHostProviderLibraryPort(library)

    // 1. Overlapping concurrent merges onto the same multi-endpoint provider retain both additions
    //    and preserve protocol restrictions on newly appended models.
    const base = await port.importProvider({
      name: 'Shared Relay',
      endpoints: {
        chat: 'https://relay.example.com/v1',
        responses: 'https://unrelated-responses.example.com/v1',
      },
      key: 'sk-shared-relay-1234',
      authKind: 'bearer',
      headers: { 'X-Tenant': 'alpha' },
      models: [{ id: 'base-model', name: 'Base Model' }],
    })
    await Promise.all([
      port.mergeProviderModels!(base.id, [{ id: 'm-a', name: 'Model A' }]),
      port.mergeProviderModels!(base.id, [{ id: 'm-b', name: 'Model B' }]),
    ])
    expect(library.get(base.id)?.models.map((m) => m.id)).toEqual(['base-model', 'm-a', 'm-b'])

    // 2. Droid discovered groups at the same URL + key:
    //    - matching protocol (`chat`), `authKind` (`bearer`), and headers (`X-Tenant: alpha`) merges into `base`
    //      with `protocols: ['chat']` so Droid routes `alpha-new` through `chat` rather than `responses`;
    //    - mismatched headers (`X-Tenant: beta`) or `authKind` (`x-api-key`) imports a separate provider!
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    const settingsPath = path.join(factoryDir, 'settings.json')
    await writeFile(
      settingsPath,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:alpha-extra',
            model: 'alpha-new',
            displayName: 'Alpha New',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'x-tenant': 'alpha' },
          },
          {
            id: 'custom:beta-tenant',
            model: 'beta-only',
            displayName: 'Beta Only',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'X-Tenant': 'beta' },
          },
          {
            id: 'custom:xapikey-mode',
            model: 'xapi-only',
            displayName: 'X-API Only',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            authMode: 'x-api-key',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'X-Tenant': 'alpha' },
          },
        ],
      }),
      'utf8',
    )

    let droidCfg: AgentProvidersConfig = {
      bindings: [],
      defaultSelection: { kind: 'official' },
      officialDisabled: false,
    }
    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'droid' ? 'droid' : null),
        nameOf: () => 'Factory Droid',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['droid'],
      },
      persistence: {
        read: () => droidCfg,
        write: async (_id, next) => {
          droidCfg = next
        },
        readAll: () => ({ droid: droidCfg }),
      },
      platform: process.platform as 'win32' | 'darwin' | 'linux',
      home: root,
      port,
      backups: new SealedConfigBackups({
        folder: path.join(root, 'backups'),
        ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
        log: () => {},
        key: () => key,
      }),
    })

    const discovered = await manager.discoverForAgent('droid')
    expect(discovered).toHaveLength(3)
    const alphaDisc = discovered.find((d) => d.id === 'droid:custom:alpha-extra')!
    const betaDisc = discovered.find((d) => d.id === 'droid:custom:beta-tenant')!
    const xapiDisc = discovered.find((d) => d.id === 'droid:custom:xapikey-mode')!
    expect(alphaDisc.matchedProviderId).toBe(base.id)
    expect(betaDisc.matchedProviderId).toBeUndefined()
    expect(xapiDisc.matchedProviderId).toBeUndefined()

    const mergedAlpha = await manager.importDiscoveredProvider({
      agentId: 'droid',
      discoveredId: alphaDisc.id,
      name: 'Alpha Import',
    })
    expect(mergedAlpha.provider.id).toBe(base.id)
    expect(mergedAlpha.provider.models.map((m) => m.id)).toEqual([
      'base-model',
      'm-a',
      'm-b',
      'alpha-new',
    ])
    expect(
      mergedAlpha.provider.models.find((m) => m.id === 'base-model')?.protocols,
    ).toBeUndefined()
    expect(mergedAlpha.provider.models.find((m) => m.id === 'alpha-new')?.protocols).toEqual([
      'chat',
    ])

    // Once `alpha-new` is merged into bound `base`, `discoverForAgent` / `discoverAll` suppresses the group,
    // and adding `alpha-later` at the same endpoint exposes the group again until merged!
    expect(
      (await manager.discoverForAgent('droid')).some((d) => d.id === 'droid:custom:alpha-extra'),
    ).toBe(false)
    await writeFile(
      settingsPath,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:alpha-extra',
            model: 'alpha-new',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'x-tenant': 'alpha' },
          },
          {
            id: 'custom:alpha-later',
            model: 'alpha-later',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'x-tenant': 'alpha' },
          },
          {
            id: 'custom:beta-tenant',
            model: 'beta-only',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'X-Tenant': 'beta' },
          },
          {
            id: 'custom:xapikey-mode',
            model: 'xapi-only',
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-shared-relay-1234',
            authMode: 'x-api-key',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'X-Tenant': 'alpha' },
          },
        ],
      }),
      'utf8',
    )
    expect(
      (await manager.discoverForAgent('droid')).some((d) => d.id === 'droid:custom:alpha-extra'),
    ).toBe(true)
    expect((await manager.discoverAll()).some((d) => d.id === 'droid:custom:alpha-extra')).toBe(
      true,
    )

    const importedBeta = await manager.importDiscoveredProvider({
      agentId: 'droid',
      discoveredId: betaDisc.id,
      name: 'Beta Import',
    })
    expect(importedBeta.provider.id).not.toBe(base.id)
    expect(importedBeta.provider.headers).toEqual({ 'X-Tenant': 'beta' })
    expect(importedBeta.provider.models.map((m) => m.id)).toEqual(['beta-only'])
    expect(library.get(base.id)?.headers).toEqual({ 'X-Tenant': 'alpha' })

    const importedXapi = await manager.importDiscoveredProvider({
      agentId: 'droid',
      discoveredId: xapiDisc.id,
      name: 'XAPI Import',
    })
    expect(importedXapi.provider.id).not.toBe(base.id)
    expect(importedXapi.provider.authKind).toBe('x-api-key')

    // 3. `mergeModels` sanitizes control characters / overlong display names (`<= 128` chars
    //    without splitting UTF-16 surrogate pairs) and throws a capacity error instead of partially
    //    truncating when adding missing models would exceed `PROVIDER_MAX_MODELS` (`500`), while
    //    preserving clean no-op behavior when all requested models already exist.
    const longDirtyName = `  Dirty\u0007\nName ${'X'.repeat(160)}  `
    const surrogateEdgeName = `${'A'.repeat(127)}\uD83D\uDE80`
    const sanitizedMerged = await port.mergeProviderModels!(base.id, [
      { id: 'sanitized-m', name: longDirtyName },
      { id: 'surrogate-m', name: surrogateEdgeName },
    ])
    const savedSanitized = sanitizedMerged.models.find((m) => m.id === 'sanitized-m')!
    expect(savedSanitized.name?.length).toBe(128)
    expect([...(savedSanitized.name ?? '')].some((ch) => ch.charCodeAt(0) <= 0x1f)).toBe(false)
    const savedSurrogate = sanitizedMerged.models.find((m) => m.id === 'surrogate-m')!
    expect(savedSurrogate.name).toBe('A'.repeat(127))

    const nearCapModels = Array.from({ length: 499 }, (_, idx) => ({
      id: `cap-m-${idx}`,
      name: `Cap ${idx}`,
    }))
    const cappedProvider = await port.importProvider({
      name: 'Near Cap Relay',
      endpoints: { chat: 'https://cap.example.com/v1' },
      key: 'sk-cap-relay-9999',
      authKind: 'bearer',
      models: nearCapModels,
    })
    // Overflow fails whole-batch without partially appending the 500th model.
    await expect(
      port.mergeProviderModels!(cappedProvider.id, [
        { id: 'cap-extra-1', name: 'Extra 1' },
        { id: 'cap-extra-2', name: 'Extra 2' },
      ]),
    ).rejects.toThrow(/cannot exceed 500 models/i)
    expect(library.get(cappedProvider.id)?.models).toHaveLength(499)

    // Fitting exactly up to 500 succeeds, and re-merging an existing model at 500 is a no-op.
    const exactCapMerge = await port.mergeProviderModels!(cappedProvider.id, [
      { id: 'cap-extra-1', name: 'Extra 1' },
    ])
    expect(exactCapMerge.models).toHaveLength(500)
    const noopAtCap = await port.mergeProviderModels!(cappedProvider.id, [
      { id: 'cap-extra-1', name: 'Extra 1' },
    ])
    expect(noopAtCap.models).toHaveLength(500)

    // `importDiscoveredProvider` propagates capacity errors and does NOT bind an unadded model.
    await writeFile(
      settingsPath,
      JSON.stringify({
        customModels: [
          {
            id: 'custom:cap-overflow',
            model: 'cap-overflow-model',
            baseUrl: 'https://cap.example.com/v1',
            apiKey: 'sk-cap-relay-9999',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const capDisc = (await manager.discoverForAgent('droid')).find(
      (d) => d.id === 'droid:custom:cap-overflow',
    )!
    expect(capDisc.matchedProviderId).toBe(cappedProvider.id)
    await expect(
      manager.importDiscoveredProvider({
        agentId: 'droid',
        discoveredId: capDisc.id,
        name: 'Cap Overflow',
      }),
    ).rejects.toThrow(/cannot exceed 500 models/i)
    expect(droidCfg.bindings.some((b) => b.providerId === cappedProvider.id)).toBe(false)

    manager.dispose()
    library.stop()
    await library.flush()
  })
})
