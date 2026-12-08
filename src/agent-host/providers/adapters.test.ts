import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentProviderBinding } from '@shared/agent-providers'
import type { GatewayStatus } from '@shared/gateway'
import type { ModelProvider } from '@shared/providers'
import { providerTerminalBackupsFile, SealedConfigBackups } from '../config-backup'
import {
  buildOfficialClaudeIsolationEnv,
  buildSessionProviderLaunch,
  clearTerminalProviderConfig,
  discoverConfigProviders,
  mergeOpenCodeConfigContent,
  scanDiscoveredProvidersWithSecrets,
  updateTerminalGatewayUrl,
  writeTerminalProviderConfig,
} from './adapters'
import { AgentProviderManager } from './manager'
import type { ProviderLibraryPort } from './port'

const temps: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-providers-test-'))
  temps.push(dir)
  return dir
}

function makeBackups(root: string, key: Buffer | null = Buffer.alloc(32, 7)): SealedConfigBackups {
  const dataPath = path.join(root, 'data')
  return new SealedConfigBackups({
    folder: path.join(dataPath, 'provider-terminal-backups'),
    ledger: providerTerminalBackupsFile(dataPath, () => {}),
    log: () => {},
    key: () => key,
  })
}

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

const DEEPSEEK: ModelProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  icon: 'deepseek',
  kind: 'preset',
  presetId: 'deepseek',
  followPresetUpdates: true,
  isLocal: false,
  endpoints: {
    anthropic: 'https://api.deepseek.com/anthropic',
    chat: 'https://api.deepseek.com/v1',
  },
  authKind: 'bearer',
  headers: {},
  key: { set: true, last4: '7f3a' },
  currency: 'CNY',
  balanceSpec: null,
  balance: null,
  budget: null,
  status: { state: 'connected', checkedAt: 1, latencyMs: 120, error: null },
  models: [
    {
      id: 'deepseek-reasoner',
      name: 'deepseek-reasoner',
      contextWindow: 128_000,
      reasoning: true,
      price: null,
      enabled: true,
      source: 'preset',
    },
    {
      id: 'deepseek-chat',
      name: 'deepseek-chat',
      contextWindow: 128_000,
      price: null,
      enabled: true,
      source: 'preset',
    },
  ],
  createdAt: 1,
  updatedAt: 1,
}

const OPENAI_RESPONSES: ModelProvider = {
  id: 'openai-custom',
  name: 'OpenAI Proxy',
  icon: 'openai',
  kind: 'custom',
  presetId: null,
  followPresetUpdates: false,
  isLocal: false,
  endpoints: {
    responses: 'https://proxy.example.com/v1',
  },
  authKind: 'bearer',
  headers: {},
  key: { set: true, last4: '1234' },
  currency: 'USD',
  balanceSpec: null,
  balance: null,
  budget: null,
  status: { state: 'connected', checkedAt: 1, latencyMs: 100, error: null },
  models: [
    {
      id: 'gpt-5',
      name: 'gpt-5',
      contextWindow: 400_000,
      reasoning: true,
      price: null,
      enabled: true,
      source: 'custom',
    },
  ],
  createdAt: 1,
  updatedAt: 1,
}

const RUNNING_GATEWAY: GatewayStatus = {
  state: 'running',
  host: '127.0.0.1',
  port: 7425,
  url: 'http://127.0.0.1:7425',
  version: '0.1.0',
  restarts: 0,
  errorCode: null,
  error: null,
  startedAt: 1,
  inFlight: 0,
}

describe('harness provider session launch adapters', () => {
  it('builds Claude Code launch overrides with gateway URL, session token and context window', () => {
    const binding: AgentProviderBinding = {
      providerId: 'deepseek',
      mainModel: 'deepseek-reasoner',
      fastModel: 'deepseek-chat',
      subagentModel: 'deepseek-chat',
      contextWindow: 128_000,
    }
    const spec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: DEEPSEEK,
      binding,
      protocol: 'anthropic',
      model: 'deepseek-reasoner',
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      sessionToken: 'sess_tok_abc123',
    })

    expect(spec.claudeFlagEnv).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:7425',
      ANTHROPIC_AUTH_TOKEN: 'sess_tok_abc123',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: 'deepseek-reasoner',
      ANTHROPIC_SMALL_FAST_MODEL: 'deepseek-chat',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-chat',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-reasoner',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-reasoner',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-chat',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000',
    })
  })

  it('isolates official Claude Code sessions from third-party settings.json env keys', () => {
    const isolation = buildOfficialClaudeIsolationEnv(
      {
        env: {
          ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-third-party-secret',
          ANTHROPIC_MODEL: 'glm-4.6',
        },
      },
      {},
      'darwin',
    )
    expect(isolation).toEqual({
      ANTHROPIC_BASE_URL: '',
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_MODEL: '',
    })

    // Official endpoint needs no isolation.
    expect(
      buildOfficialClaudeIsolationEnv(
        { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } },
        {},
        'darwin',
      ),
    ).toEqual({})
  })

  it('builds Codex per-thread Responses config override and originator', () => {
    const spec = buildSessionProviderLaunch({
      harnessId: 'codex',
      provider: OPENAI_RESPONSES,
      binding: { providerId: 'openai-custom', mainModel: 'gpt-5', contextWindow: 400_000 },
      protocol: 'responses',
      model: 'gpt-5',
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      sessionToken: 'sess_codex_xyz',
    })
    expect(spec.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe('codex_cli_rs')
    expect(spec.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_openai-custom',
      model: 'gpt-5',
      config: {
        model_provider: 'kettu_openai-custom',
        model: 'gpt-5',
        model_context_window: 400_000,
        model_providers: {
          'kettu_openai-custom': {
            base_url: 'http://127.0.0.1:7425/v1',
            wire_api: 'responses',
            experimental_bearer_token: 'sess_codex_xyz',
            requires_openai_auth: false,
          },
        },
      },
    })
  })

  it('builds OpenCode and Pi provider overrides using the session token', () => {
    const oc = buildSessionProviderLaunch({
      harnessId: 'opencode',
      provider: DEEPSEEK,
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat' },
      protocol: 'chat',
      model: 'deepseek-chat',
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      sessionToken: 'sess_oc_1',
    })
    expect(oc.opencodeProviderEntry?.modelRef).toEqual({
      providerID: 'kettu_deepseek',
      id: 'deepseek-chat',
    })
    const merged = JSON.parse(
      mergeOpenCodeConfigContent(JSON.stringify({ skills: ['/a'] }), [
        {
          providerKey: oc.opencodeProviderEntry!.providerKey,
          config: oc.opencodeProviderEntry!.config,
        },
      ]),
    )
    expect(merged.skills).toEqual(['/a'])
    expect(merged.provider.kettu_deepseek.options).toEqual({
      baseURL: 'http://127.0.0.1:7425/v1',
      apiKey: 'sess_oc_1',
    })

    const pi = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider: DEEPSEEK,
      binding: { providerId: 'deepseek', mainModel: 'deepseek-reasoner' },
      protocol: 'anthropic',
      model: 'deepseek-reasoner',
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      sessionToken: 'sess_pi_1',
    })
    expect(pi.piProvider?.api).toBe('anthropic-messages')
    expect(pi.piProvider?.baseUrl).toBe('http://127.0.0.1:7425')
    expect(pi.piProvider?.apiKey).toBe('sess_pi_1')
  })
})

describe('terminal config write, encrypted backup, port update and cleanup', () => {
  it('seals encrypted backups on every edit, never creates plaintext .kettu-backup, updates port, clears managed keys, and restores original', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const backupFolder = path.join(root, 'data', 'provider-terminal-backups')
    const claudeDir = path.join(home, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const file = path.join(claudeDir, 'settings.json')
    const originalSecret = 'sk-user-original-secret-7777'
    const original = JSON.stringify(
      { theme: 'dark', env: { USER_CUSTOM: 'keep-me', EXISTING_KEY: originalSecret } },
      null,
      2,
    )
    await writeFile(file, original, 'utf8')

    const binding: AgentProviderBinding = {
      providerId: 'deepseek',
      mainModel: 'deepseek-reasoner',
      fastModel: 'deepseek-chat',
      contextWindow: 128_000,
    }
    const writeRes = await writeTerminalProviderConfig({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home,
      provider: DEEPSEEK,
      binding,
      protocol: 'anthropic',
      baseUrl: 'http://127.0.0.1:7425',
      token: 'kgw_test_key_001',
      backups,
    })
    expect(writeRes.backupId).toBeTruthy()
    // Security boundary: never write a plaintext sidecar backup next to the config file.
    await expect(stat(`${file}.kettu-backup`)).rejects.toThrow()

    const written = JSON.parse(await readFile(file, 'utf8'))
    expect(written.theme).toBe('dark')
    expect(written.env.USER_CUSTOM).toBe('keep-me')
    expect(written.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:7425')
    expect(written.env.ANTHROPIC_AUTH_TOKEN).toBe('kgw_test_key_001')
    expect(written.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('128000')

    // Port update changes only the URL and creates a new encrypted backup snapshot.
    const moved = await updateTerminalGatewayUrl({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home,
      providerId: 'deepseek',
      protocol: 'anthropic',
      newGatewayBaseUrl: 'http://127.0.0.1:8899',
      backups,
    })
    expect(moved).toBe(true)
    expect(JSON.parse(await readFile(file, 'utf8')).env.ANTHROPIC_BASE_URL).toBe(
      'http://127.0.0.1:8899',
    )

    // Cleanup removes managed keys while preserving unrelated keys and recording a backup first.
    const cleared = await clearTerminalProviderConfig({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home,
      providerId: 'deepseek',
      backups,
    })
    expect(cleared).toBe(true)
    const afterClear = JSON.parse(await readFile(file, 'utf8'))
    expect(afterClear).toEqual({
      theme: 'dark',
      env: { USER_CUSTOM: 'keep-me', EXISTING_KEY: originalSecret },
    })

    // Every edit produced its own encrypted backup record, with no plaintext secrets in blobs.
    const history = await backups.list('claude-code')
    expect(history).toHaveLength(3)
    expect(history.map((item) => item.reason)).toEqual(['clear', 'update', 'write'])
    const first = history.find((item) => item.first)
    expect(first?.id).toBe(writeRes.backupId)

    const blobs = (await readdir(backupFolder)).filter((name) => name.endsWith('.bin'))
    expect(blobs).toHaveLength(3)
    for (const blob of blobs) {
      const content = (await readFile(path.join(backupFolder, blob))).toString('utf8')
      expect(content).not.toContain(originalSecret)
      expect(content).not.toContain('kgw_test_key_001')
    }

    // Restoring the initial backup brings back the exact original bytes.
    await backups.restore('claude-code', first!.id)
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('refuses to write terminal config when no backup key is available', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root, null)
    const claudeDir = path.join(home, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const file = path.join(claudeDir, 'settings.json')
    const original = JSON.stringify({ theme: 'light' })
    await writeFile(file, original, 'utf8')

    await expect(
      writeTerminalProviderConfig({
        agentId: 'claude-code',
        harnessId: 'claude-code',
        env: {},
        platform: 'darwin',
        home,
        provider: DEEPSEEK,
        binding: { providerId: 'deepseek', mainModel: 'deepseek-reasoner' },
        protocol: 'anthropic',
        baseUrl: 'http://127.0.0.1:7425',
        token: 'kgw_test_key_001',
        backups,
      }),
    ).rejects.toThrow(/sealed backup/)
    expect(await readFile(file, 'utf8')).toBe(original)
  })

  it('preserves comments in Codex config.toml when writing and clearing a managed provider', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const codexDir = path.join(home, '.codex')
    await mkdir(codexDir, { recursive: true })
    const file = path.join(codexDir, 'config.toml')
    const original = '# User comment\napproval_policy = "on-request"\n'
    await writeFile(file, original, 'utf8')

    await writeTerminalProviderConfig({
      agentId: 'codex',
      harnessId: 'codex',
      env: {},
      platform: 'darwin',
      home,
      provider: OPENAI_RESPONSES,
      binding: { providerId: 'openai-custom', mainModel: 'gpt-5', contextWindow: 400_000 },
      protocol: 'responses',
      baseUrl: 'http://127.0.0.1:7425/v1',
      token: 'kgw_codex_123',
      backups,
    })

    const text = await readFile(file, 'utf8')
    expect(text).toContain('# User comment')
    expect(text).toContain('approval_policy = "on-request"')
    expect(text).toContain('http://127.0.0.1:7425/v1')
    expect(text).toContain('wire_api = "responses"')
    await expect(stat(`${file}.kettu-backup`)).rejects.toThrow()

    await clearTerminalProviderConfig({
      agentId: 'codex',
      harnessId: 'codex',
      env: {},
      platform: 'darwin',
      home,
      providerId: 'openai-custom',
      backups,
    })
    const cleaned = await readFile(file, 'utf8')
    expect(cleaned).toContain('# User comment')
    expect(cleaned).not.toContain('kgw_codex_123')
    expect(cleaned).not.toContain('kettu_openai-custom')
    expect(await backups.list('codex')).toHaveLength(2)
  })
})

describe('external config discovery, read-only import, redaction and revocation linkage', () => {
  it('discovers and imports third-party Claude settings read-only without mutating the source file or leaking raw keys', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const claudeDir = path.join(home, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const file = path.join(claudeDir, 'settings.json')
    const original = JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-super-secret-token-9b21',
          ANTHROPIC_MODEL: 'glm-4.6',
          KEEP_ME: '1',
        },
      },
      null,
      2,
    )
    await writeFile(file, original, 'utf8')

    const discovered = await discoverConfigProviders({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home,
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      presets: [
        {
          id: 'zhipu',
          name: 'Zhipu GLM',
          endpoints: { anthropic: 'https://open.bigmodel.cn/api/anthropic' },
        },
      ],
      existingProviders: [],
    })

    expect(discovered).toHaveLength(1)
    expect(discovered[0]).toMatchObject({
      sourceFileName: 'settings.json',
      hostLabel: 'open.bigmodel.cn/api/anthropic',
      keyFound: true,
      keyLast4: '9b21',
      model: 'glm-4.6',
      isLocalGateway: false,
      matchedPresetId: 'zhipu',
    })
    // Security boundary: full secret must never appear in the redacted object.
    expect(JSON.stringify(discovered)).not.toContain('sk-super-secret-token-9b21')

    // Host-only secret scan sees the real key for import.
    const withSecrets = await scanDiscoveredProvidersWithSecrets({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home,
      gatewayBaseUrl: 'http://127.0.0.1:7425',
      presets: [],
      existingProviders: [],
    })
    expect(withSecrets[0]?.key).toBe('sk-super-secret-token-9b21')

    // Importing via AgentProviderManager must leave the original config file completely untouched.
    const importedProviders: ModelProvider[] = []
    const store: Record<string, { bindings: AgentProviderBinding[] }> = {}
    const port: ProviderLibraryPort = {
      async listProviders() {
        return importedProviders
      },
      async getProvider(id) {
        return importedProviders.find((p) => p.id === id) ?? null
      },
      async listPresets() {
        return [
          {
            id: 'zhipu',
            name: 'Zhipu GLM',
            endpoints: { anthropic: 'https://open.bigmodel.cn/api/anthropic' },
          },
        ]
      },
      async readProviderKey() {
        return null
      },
      gatewayStatus() {
        return RUNNING_GATEWAY
      },
      async issueSessionToken() {
        return { token: 'sess_tok', gatewayUrl: 'http://127.0.0.1:7425' }
      },
      async revokeSessionToken() {},
      async createTerminalGatewayKey() {
        throw new Error('unused')
      },
      async revokeGatewayKey() {},
      async importProvider(input) {
        const created: ModelProvider = {
          ...DEEPSEEK,
          id: 'zhipu',
          name: input.name,
          presetId: input.presetId ?? null,
          endpoints: input.endpoints,
          key: { set: Boolean(input.key), last4: input.key ? input.key.slice(-4) : null },
          models: (input.models ?? []).map((m) => ({
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow ?? null,
            price: null,
            enabled: true,
            source: 'custom',
          })),
        }
        importedProviders.push(created)
        return created
      },
      onGatewayKeyRevoked() {
        return () => {}
      },
      onGatewayPortChanged() {
        return () => {}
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
        read: (id) => store[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          store[id] = cfg
        },
        readAll: () => store,
      },
      platform: 'darwin',
      home,
      port,
      backups,
    })

    const result = await manager.importDiscoveredProvider({
      agentId: 'claude-code',
      discoveredId: discovered[0]!.id,
      name: 'Zhipu GLM',
    })
    expect(result.provider.id).toBe('zhipu')
    expect(result.config.bindings).toHaveLength(1)
    // Original file bytes are completely unchanged and no backups were triggered.
    expect(await readFile(file, 'utf8')).toBe(original)
    await expect(stat(`${file}.kettu-backup`)).rejects.toThrow()
    expect(await backups.list('claude-code')).toEqual([])
    manager.dispose()
  })

  it('turns off terminal config and clears written lines when its gateway key is revoked', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const claudeDir = path.join(home, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const file = path.join(claudeDir, 'settings.json')
    await writeFile(file, JSON.stringify({ env: { OTHER: 'yes' } }), 'utf8')

    let revokeListener: ((keyId: string) => void) | null = null
    const revokedKeys: string[] = []
    const store: Record<string, { bindings: AgentProviderBinding[] }> = {}

    const port: ProviderLibraryPort = {
      async listProviders() {
        return [DEEPSEEK]
      },
      async getProvider(id) {
        return id === 'deepseek' ? DEEPSEEK : null
      },
      async listPresets() {
        return []
      },
      async readProviderKey() {
        return 'sk-real-deepseek-secret'
      },
      gatewayStatus() {
        return RUNNING_GATEWAY
      },
      async issueSessionToken() {
        return { token: 'sess_tok', gatewayUrl: 'http://127.0.0.1:7425' }
      },
      async revokeSessionToken() {},
      async createTerminalGatewayKey() {
        return {
          id: 'gwkey_01',
          secret: 'kgw_generated_secret_01',
          gatewayUrl: 'http://127.0.0.1:7425',
        }
      },
      async revokeGatewayKey(keyId) {
        revokedKeys.push(keyId)
      },
      async importProvider() {
        return DEEPSEEK
      },
      onGatewayKeyRevoked(listener) {
        revokeListener = listener
        return () => {
          revokeListener = null
        }
      },
      onGatewayPortChanged() {
        return () => {}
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
        read: (id) => store[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          store[id] = cfg
        },
        readAll: () => store,
      },
      platform: 'darwin',
      home,
      port,
      backups,
    })

    await manager.updateBinding('claude-code', {
      providerId: 'deepseek',
      mainModel: 'deepseek-reasoner',
      fastModel: 'deepseek-chat',
      terminal: { enabled: true, mode: 'gateway' },
    })

    expect(store['claude-code']?.bindings[0]?.terminal).toMatchObject({
      enabled: true,
      mode: 'gateway',
      gatewayKeyId: 'gwkey_01',
    })
    expect(JSON.parse(await readFile(file, 'utf8')).env.ANTHROPIC_AUTH_TOKEN).toBe(
      'kgw_generated_secret_01',
    )

    // Simulate user revoking the key from Settings > Model providers.
    expect(revokeListener).not.toBeNull()
    await manager.handleGatewayKeyRevoked('gwkey_01')

    expect(store['claude-code']?.bindings[0]?.terminal?.enabled).toBe(false)
    expect(store['claude-code']?.bindings[0]?.terminal?.gatewayKeyId).toBeNull()
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ env: { OTHER: 'yes' } })
    expect(revokedKeys).toEqual([])
    expect(await manager.listTerminalBackups('claude-code')).toHaveLength(2)
    manager.dispose()
  })

  it('merges Claude Code and Pi pointing to the same local gateway, hides lingering entries after import, and allows OpenAI-only providers on Claude Code', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const claudeDir = path.join(home, '.claude')
    const piDir = path.join(home, '.pi', 'agent')
    await mkdir(claudeDir, { recursive: true })
    await mkdir(piDir, { recursive: true })

    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        model: 'sonnet',
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-claude',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek/deepseek-flash',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'auto/fast-model',
        },
      }),
      'utf8',
    )
    await writeFile(
      path.join(piDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'magpie',
        defaultModel: 'deepseek/deepseek-flash',
      }),
      'utf8',
    )
    await writeFile(
      path.join(piDir, 'models.json'),
      JSON.stringify({
        providers: {
          magpie: {
            api: 'openai-completions',
            apiKey: 'magpie',
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [
              {
                id: 'auto/gpt-6-luna',
                name: 'GPT-6 Luna',
                api: 'openai-responses',
                contextWindow: 922_000,
                maxTokens: 128_000,
                reasoning: true,
              },
              {
                id: 'deepseek/deepseek-flash',
                name: 'DeepSeek Flash',
                contextWindow: 1_048_576,
                maxTokens: 393_216,
                reasoning: true,
              },
            ],
          },
        },
      }),
      'utf8',
    )

    const importedProviders: ModelProvider[] = []
    const store: Record<string, { bindings: AgentProviderBinding[] }> = {}
    const port: ProviderLibraryPort = {
      async listProviders() {
        return importedProviders
      },
      async getProvider(id) {
        return importedProviders.find((p) => p.id === id) ?? null
      },
      async listPresets() {
        return []
      },
      async readProviderKey() {
        return null
      },
      gatewayStatus() {
        return RUNNING_GATEWAY
      },
      async issueSessionToken() {
        return { token: 'sess_tok', gatewayUrl: 'http://127.0.0.1:7425' }
      },
      async revokeSessionToken() {},
      async createTerminalGatewayKey() {
        return { id: 'gw_1', secret: 'kgw_1', gatewayUrl: 'http://127.0.0.1:7425' }
      },
      async revokeGatewayKey() {},
      async importProvider(input) {
        const created: ModelProvider = {
          ...DEEPSEEK,
          id: input.name.toLowerCase(),
          name: input.name,
          kind: 'local',
          isLocal: true,
          presetId: null,
          endpoints: { ...input.endpoints },
          authKind: input.authKind ?? 'none',
          key: { set: false, last4: null },
          models: (input.models ?? []).map((m) => ({
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow ?? null,
            maxOutputTokens: m.maxOutputTokens,
            reasoning: m.reasoning,
            protocols: m.protocols,
            price: m.price ?? null,
            enabled: true,
            source: 'custom',
          })),
        }
        importedProviders.push(created)
        return created
      },
      async updateProvider(id, patch) {
        const idx = importedProviders.findIndex((p) => p.id === id)
        if (idx < 0) throw new Error('not found')
        const next: ModelProvider = {
          ...importedProviders[idx]!,
          ...(patch.endpoints ? { endpoints: { ...patch.endpoints } } : {}),
          ...(patch.models ? { models: [...patch.models] } : {}),
        }
        importedProviders[idx] = next
        return next
      },
      onGatewayKeyRevoked() {
        return () => {}
      },
      onGatewayPortChanged() {
        return () => {}
      },
    }

    const offlineFetch = (async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch

    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'claude-code' ? 'claude-code' : id === 'pi' ? 'pi' : null),
        nameOf: (id) => (id === 'claude-code' ? 'Claude Code' : 'Pi'),
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['claude-code', 'pi'],
      },
      persistence: {
        read: (id) => store[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          store[id] = cfg
        },
        readAll: () => store,
      },
      platform: 'darwin',
      home,
      port,
      backups,
      fetch: offlineFetch,
    })

    // 1. discoverAll merges Claude Code + Pi into ONE entry with all 3 protocols and rich models.
    const discovered = await manager.discoverAll()
    expect(discovered).toHaveLength(1)
    expect(discovered[0]).toMatchObject({
      configKey: 'magpie',
      isLocalGateway: true,
      endpoints: {
        anthropic: 'http://127.0.0.1:3425',
        chat: 'http://127.0.0.1:3425/v1',
        responses: 'http://127.0.0.1:3425/v1',
      },
    })
    expect(discovered[0]?.sources?.map((s) => s.agentId)).toEqual(['claude-code', 'pi'])
    expect(discovered[0]?.discoveredModels?.map((m) => m.id)).toEqual(
      expect.arrayContaining(['deepseek/deepseek-flash', 'auto/gpt-6-luna', 'auto/fast-model']),
    )

    // 2. Importing from Claude Code with bindAllMatchedAgents binds both Claude Code and Pi,
    // and leaves ZERO lingering entries in discoverAll().
    const imported = await manager.importDiscoveredProvider({
      agentId: discovered[0]!.agentId,
      discoveredId: discovered[0]!.id,
      name: 'magpie',
      bindAllMatchedAgents: true,
    })
    expect(imported.provider.endpoints).toEqual({
      anthropic: 'http://127.0.0.1:3425',
      chat: 'http://127.0.0.1:3425/v1',
      responses: 'http://127.0.0.1:3425/v1',
    })
    expect(imported.provider.models.find((m) => m.id === 'auto/gpt-6-luna')?.contextWindow).toBe(
      922_000,
    )
    expect(store['claude-code']?.bindings[0]?.providerId).toBe('magpie')
    expect(store['pi']?.bindings[0]?.providerId).toBe('magpie')
    expect(await manager.discoverAll()).toEqual([])

    // 3. Even a Chat-only OpenAI provider works on Claude Code via Kettu gateway translation,
    // while direct terminal mode cleanly explains a native Anthropic endpoint is required.
    importedProviders.push({
      ...DEEPSEEK,
      id: 'openai-only',
      name: 'OpenAI Only',
      endpoints: { chat: 'http://127.0.0.1:9999/v1' },
      isLocal: true,
      kind: 'local',
    })
    const updatedClaude = await manager.setSelectedProviders('claude-code', [
      ...store['claude-code']!.bindings,
      { providerId: 'openai-only', mainModel: 'deepseek-chat' },
    ])
    expect(updatedClaude.bindings.some((b) => b.providerId === 'openai-only')).toBe(true)

    const lease = await manager.prepareSessionLaunch({
      agentId: 'claude-code',
      providerId: 'openai-only',
      model: 'deepseek-chat',
      sessionId: 'sess-translated',
      projectPath: '/tmp/demo',
    })
    expect(lease.protocol).toBe('anthropic')
    expect(lease.launch.claudeFlagEnv?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:7425')
    await lease.release()

    await expect(
      manager.updateBinding('claude-code', {
        providerId: 'openai-only',
        mainModel: 'deepseek-chat',
        terminal: { enabled: true, mode: 'direct' },
      }),
    ).rejects.toThrow(/native anthropic endpoint/i)

    manager.dispose()
  })

  it('auto-discovers all local gateway endpoints from GET / apis when only Pi has the gateway configured', async () => {
    const root = await makeTempDir()
    const home = path.join(root, 'home')
    const backups = makeBackups(root)
    const piDir = path.join(home, '.pi', 'agent')
    await mkdir(piDir, { recursive: true })
    await writeFile(
      path.join(piDir, 'models.json'),
      JSON.stringify({
        providers: {
          magpie: {
            api: 'openai-completions',
            apiKey: 'magpie',
            baseUrl: 'http://127.0.0.1:3425/v1',
            models: [{ id: 'deepseek/deepseek-flash', contextWindow: 128_000 }],
          },
        },
      }),
      'utf8',
    )

    const mockFetch = (async (url: string | URL) => {
      const s = String(url)
      if (s === 'http://127.0.0.1:3425/') {
        return new Response(
          JSON.stringify({
            name: 'magpie',
            apis: ['/v1/chat/completions', '/v1/responses', '/v1/messages'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (s === 'http://127.0.0.1:3425/v1/models') {
        return new Response(
          JSON.stringify({
            data: [
              { id: 'deepseek/deepseek-flash', context_window: 1_048_576, reasoning: true },
              { id: 'codex/gpt-6.2-sol', context_window: 400_000, reasoning: true },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch

    const importedProviders: ModelProvider[] = []
    const store: Record<string, { bindings: AgentProviderBinding[] }> = {}
    const port: ProviderLibraryPort = {
      async listProviders() {
        return importedProviders
      },
      async getProvider(id) {
        return importedProviders.find((p) => p.id === id) ?? null
      },
      async listPresets() {
        return []
      },
      async readProviderKey() {
        return null
      },
      gatewayStatus() {
        return RUNNING_GATEWAY
      },
      async issueSessionToken() {
        return { token: 'sess_tok', gatewayUrl: 'http://127.0.0.1:7425' }
      },
      async revokeSessionToken() {},
      async createTerminalGatewayKey() {
        throw new Error('unused')
      },
      async revokeGatewayKey() {},
      async importProvider(input) {
        const created: ModelProvider = {
          ...DEEPSEEK,
          id: 'magpie',
          name: input.name,
          kind: 'local',
          isLocal: true,
          presetId: null,
          endpoints: { ...input.endpoints },
          models: (input.models ?? []).map((m) => ({
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow ?? null,
            reasoning: m.reasoning,
            price: null,
            enabled: true,
            source: 'custom',
          })),
        }
        importedProviders.push(created)
        return created
      },
      onGatewayKeyRevoked() {
        return () => {}
      },
      onGatewayPortChanged() {
        return () => {}
      },
    }

    const manager = new AgentProviderManager({
      agents: {
        harnessOf: (id) => (id === 'pi' ? 'pi' : null),
        nameOf: () => 'Pi',
        envOf: () => ({}),
        configDirOf: () => null,
        listAgentIds: () => ['pi'],
      },
      persistence: {
        read: (id) => store[id] ?? { bindings: [] },
        write: async (id, cfg) => {
          store[id] = cfg
        },
        readAll: () => store,
      },
      platform: 'darwin',
      home,
      port,
      backups,
      fetch: mockFetch,
    })

    const discovered = await manager.discoverAll()
    expect(discovered).toHaveLength(1)
    expect(discovered[0]?.endpoints).toEqual({
      anthropic: 'http://127.0.0.1:3425',
      chat: 'http://127.0.0.1:3425/v1',
      responses: 'http://127.0.0.1:3425/v1',
    })

    const imported = await manager.importDiscoveredProvider({
      agentId: 'pi',
      discoveredId: discovered[0]!.id,
      name: 'magpie',
    })
    expect(imported.provider.endpoints).toEqual({
      anthropic: 'http://127.0.0.1:3425',
      chat: 'http://127.0.0.1:3425/v1',
      responses: 'http://127.0.0.1:3425/v1',
    })
    expect(imported.provider.models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['deepseek/deepseek-flash', 'codex/gpt-6.2-sol']),
    )
    manager.dispose()
  })
})
