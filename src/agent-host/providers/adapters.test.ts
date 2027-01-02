import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkHarnessProviderCompatibility,
  HARNESS_SUPPORTED_PROTOCOLS,
  resolveProviderEffortOption,
  supportsModelProviders,
  supportsTerminalProviderConfig,
} from '@shared/agent-providers'
import type { HarnessId } from '@shared/thread'
import type { ModelProvider, ModelReasoningLevel } from '@shared/providers'
import { compactWindows, contextWindow, resolveContextWindow } from '../claude/compact-window'
import { configBackupsLedgerFile, SealedConfigBackups } from '../config-backup'
import {
  buildForeignClaudeCompactWindowClear,
  buildOfficialClaudeIsolationEnv,
  buildOpenCodeProviderEntry,
  buildSessionProviderLaunch,
  clearTerminalProviderConfig,
  inspectClaudeNativeEndpoint,
  mergeOpenCodeConfigContent,
  PI_PROVIDERS_ENV,
  readPiUserCompat,
  scanDiscoveredProvidersWithSecrets,
  terminalConfigPath,
  writeTerminalProviderConfig,
} from './adapters'
import { validateBaseUrl } from './backup'
import { codexWindow } from './binding-window'
import { deriveProtocolEndpointsFromBaseUrl } from './probe'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-adapters-'))
  tempDirs.push(dir)
  return dir
}

function makeProvider(overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    icon: 'deepseek',
    kind: 'preset',
    presetId: 'deepseek',
    followPresetUpdates: true,
    endpoints: {
      anthropic: 'https://api.deepseek.com/anthropic',
      chat: 'https://api.deepseek.com/v1',
      responses: 'https://api.deepseek.com/v1',
    },
    authKind: 'bearer',
    headers: {},
    isLocal: false,
    key: { set: true, last4: '1234' },
    currency: null,
    balanceSpec: null,
    balance: null,
    budget: null,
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
    status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function makeBackups(root: string): SealedConfigBackups {
  const key = randomBytes(32)
  return new SealedConfigBackups({
    folder: path.join(root, 'sealed-backups'),
    ledger: configBackupsLedgerFile(path.join(root, 'backups.json'), () => {}),
    log: () => {},
    key: () => key,
  })
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('静态模型服务商 adapters（直连、本机反代、终端直写与只读发现）', () => {
  it('gives Claude Code a placeholder token only for a provider that needs no key (#10290)', () => {
    const launch = (provider: Partial<ModelProvider>) =>
      buildSessionProviderLaunch({
        harnessId: 'claude-code',
        provider: makeProvider(provider),
        binding: { providerId: 'deepseek', mainModel: 'deepseek-chat' },
        protocol: 'anthropic',
        model: 'deepseek-chat',
        baseUrl: 'http://127.0.0.1:8080',
        apiKey: null,
      })
    // Any value of its own keeps Claude Code from asking for, or sending, the official sign-in.
    for (const provider of [
      { authKind: 'none' as const, isLocal: false },
      { authKind: 'none' as const, isLocal: true },
      { authKind: 'bearer' as const, isLocal: true },
    ]) {
      const spec = launch(provider)
      expect(spec.claudeFlagEnv).toMatchObject({
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:8080',
        ANTHROPIC_AUTH_TOKEN: 'local-no-key',
        ANTHROPIC_API_KEY: '',
      })
      expect(spec.env).toEqual(spec.claudeFlagEnv)
    }
    expect(launch({ authKind: 'bearer', isLocal: false }).claudeFlagEnv).toMatchObject({
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_API_KEY: '',
    })
  })

  it('Claude Code 严格按 bearer / x-api-key / none 与 headers 直连上游', () => {
    const bearerSpec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider({
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
      }),
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat', fastModel: 'deepseek-chat' },
      protocol: 'anthropic',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-ds-bearer-secret',
    })
    expect(bearerSpec.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'sk-ds-bearer-secret',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Tenant: acme',
      ANTHROPIC_MODEL: 'deepseek-chat',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000',
    })
    expect(bearerSpec.claudeFlagEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
    // Passing CLAUDE_CODE_MAX_CONTEXT_TOKENS ensures Claude Code and Kettu's context meter
    // cap unknown third-party models without overriding native /autocompact.
    const windows = compactWindows({ env: bearerSpec.claudeFlagEnv }, bearerSpec.env)
    expect(windows.maxContext).toBe(128_000)
    expect(windows.env).toBeNull()
    expect(contextWindow(windows, 'deepseek-chat', 1_000_000)).toBe(128_000)

    // Binding contextWindow override takes precedence over model metadata.
    const overrideSpec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider(),
      binding: {
        providerId: 'deepseek',
        mainModel: 'deepseek-chat',
        contextWindow: 64_000,
      },
      protocol: 'anthropic',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-ds-bearer-secret',
    })
    expect(overrideSpec.claudeFlagEnv).toMatchObject({
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '64000',
    })
    expect(overrideSpec.claudeFlagEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()

    const xApiKeySpec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider({
        id: 'anthropic',
        name: 'Anthropic',
        authKind: 'x-api-key',
      }),
      binding: { providerId: 'anthropic', mainModel: 'claude-sonnet-4-5' },
      protocol: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-real-key',
    })
    expect(xApiKeySpec.claudeFlagEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: 'sk-ant-real-key',
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_CUSTOM_HEADERS: '',
    })

    // 本机反代（如 Magpie）携带短令牌时必须完整保留，绝不清空。
    const magpieSpec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider({
        id: 'magpie',
        name: 'Magpie',
        kind: 'local',
        isLocal: true,
        authKind: 'bearer',
        endpoints: { anthropic: 'http://127.0.0.1:3425' },
      }),
      binding: { providerId: 'magpie', mainModel: 'claude-sonnet-4-5' },
      protocol: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: 'local-claude-code',
    })
    expect(magpieSpec.claudeFlagEnv?.ANTHROPIC_AUTH_TOKEN).toBe('local-claude-code')
    expect(magpieSpec.claudeFlagEnv?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:3425')
  })

  it('tells a Codex window someone chose from one public data filled in (#9916)', () => {
    const provider = makeProvider({
      models: [
        { id: 'own', contextWindow: 500_000, price: null, enabled: true, source: 'custom' },
        {
          id: 'filled',
          contextWindow: 1_000_000,
          contextFilled: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
        { id: 'none', contextWindow: null, price: null, enabled: true, source: 'custom' },
      ],
    })
    const binding = { providerId: provider.id, mainModel: 'own' }
    expect(codexWindow(provider, binding, 'own')).toEqual({ tokens: 500_000, guessed: false })
    expect(codexWindow(provider, binding, 'filled')).toEqual({ tokens: 1_000_000, guessed: true })
    expect(codexWindow(provider, binding, 'none')).toBeNull()
    expect(codexWindow(provider, { ...binding, contextWindow: 400_000 }, 'filled')).toEqual({
      tokens: 400_000,
      guessed: false,
    })
  })

  it('gives Claude Code no window written for another model (#10939)', () => {
    const provider = makeProvider({
      models: [
        { id: 'known', contextWindow: 1_000_000, price: null, enabled: true, source: 'synced' },
        { id: 'unknown', contextWindow: null, price: null, enabled: true, source: 'synced' },
      ],
    })
    const envFor = (model: string, contextWindow?: number) =>
      buildSessionProviderLaunch({
        harnessId: 'claude-code',
        provider,
        // As an import of a gateway's settings.json left it: its largest window beside one model.
        binding: { providerId: provider.id, mainModel: 'first-used', contextWindow },
        protocol: 'anthropic',
        model,
        baseUrl: 'http://127.0.0.1:3425',
        apiKey: 'local',
      }).claudeFlagEnv ?? {}
    expect(envFor('known', 4_194_304).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000')
    const unknown = envFor('unknown', 4_194_304)
    expect(unknown.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('')
    // The empty value covers the one the user's settings.json holds.
    const settings = { env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '4194304', ...unknown } }
    expect(contextWindow(compactWindows(settings, {}), 'unknown', null)).toBeNull()
    expect(contextWindow(compactWindows(settings, {}), 'unknown', 200_000)).toBe(200_000)
    // A size picked in Settings is for every model of the provider.
    expect(envFor('unknown', 400_000).CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('400000')
  })

  it('sets only CLAUDE_CODE_MAX_CONTEXT_TOKENS and leaves CLAUDE_CODE_AUTO_COMPACT_WINDOW unset so native /autocompact works (#11240)', async () => {
    const spec1m = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider({
        models: [
          {
            id: 'custom-1m',
            contextWindow: 1_000_000,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      }),
      binding: { providerId: 'deepseek', mainModel: 'custom-1m', contextWindow: 1_000_000 },
      protocol: 'anthropic',
      model: 'custom-1m',
      baseUrl: 'https://api.example.com/anthropic',
      apiKey: 'sk-test-token',
    })
    expect(spec1m.claudeFlagEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000')
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in (spec1m.claudeFlagEnv ?? {})).toBe(false)
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in spec1m.env).toBe(false)

    // User's native /autocompact 800K setting applies cleanly under the 1M max context window.
    const windows1m = compactWindows(
      {
        env: spec1m.claudeFlagEnv,
        modelSettings: { 'custom-1m': { autoCompactWindow: 800_000 } },
      },
      spec1m.env,
    )
    expect(windows1m.env).toBeNull()
    expect(resolveContextWindow(windows1m, 'custom-1m', 800_000)).toEqual({
      size: 1_000_000,
      autoCompactWindow: 800_000,
    })

    // A smaller provider context window (e.g. 128K) still caps the resolved window without setting
    // CLAUDE_CODE_AUTO_COMPACT_WINDOW.
    const spec128k = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider: makeProvider(),
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat', contextWindow: 128_000 },
      protocol: 'anthropic',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-test-token',
    })
    expect(spec128k.claudeFlagEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('128000')
    expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in (spec128k.claudeFlagEnv ?? {})).toBe(false)
    const windows128k = compactWindows({ env: spec128k.claudeFlagEnv }, spec128k.env)
    expect(resolveContextWindow(windows128k, 'deepseek-chat', 1_000_000)).toEqual({
      size: 128_000,
      autoCompactWindow: null,
    })

    // Terminal config write also stops copying contextWindow into CLAUDE_CODE_AUTO_COMPACT_WINDOW
    // and removes any stale CLAUDE_CODE_AUTO_COMPACT_WINDOW left from older versions while keeping
    // the user's autoCompactWindow settings intact.
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const settingsPath = path.join(claudeDir, 'settings.json')
    await writeFile(
      settingsPath,
      JSON.stringify({
        autoCompactWindow: 800_000,
        env: { FOO: 'bar', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' },
      }),
      'utf8',
    )
    const backups = makeBackups(root)
    await writeTerminalProviderConfig({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home: root,
      provider: makeProvider(),
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat', contextWindow: 1_000_000 },
      protocol: 'anthropic',
      baseUrl: 'https://api.example.com/anthropic',
      token: 'sk-test-token',
      backups,
    })
    const written = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(written.autoCompactWindow).toBe(800_000)
    expect(written.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1000000')
    expect(written.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()

    // Foreign gateway leak clearance handles Windows case-insensitivity and leaves official/clean configs alone.
    expect(
      buildForeignClaudeCompactWindowClear(
        {
          env: {
            anthropic_base_url: 'http://127.0.0.1:3425',
            claude_code_auto_compact_window: '128000',
          },
        },
        {},
        'win32',
      ),
    ).toEqual({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' })
    expect(
      buildForeignClaudeCompactWindowClear(
        { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' } },
        {},
        'darwin',
      ),
    ).toEqual({})
  })

  it('caps recognized claude-* and [1m] models below 1M via CLAUDE_CODE_AUTO_COMPACT_WINDOW in both session launch and terminal config (#11240)', async () => {
    const cases: Array<{
      model: string
      contextWindow: number
      expectedCompact: string | undefined
    }> = [
      { model: 'claude-opus-4-8', contextWindow: 200_000, expectedCompact: '200000' },
      { model: 'anthropic/claude-opus-4-8', contextWindow: 200_000, expectedCompact: '200000' },
      { model: 'claude-opus-4-8', contextWindow: 1_000_000, expectedCompact: undefined },
      { model: 'deepseek-chat', contextWindow: 128_000, expectedCompact: undefined },
      { model: 'x[1m]', contextWindow: 400_000, expectedCompact: '400000' },
      // Below Claude Code's 100K minimum: clamped to 100000 to avoid warning while still capping.
      { model: 'claude-opus-4-8', contextWindow: 64_000, expectedCompact: '100000' },
    ]

    for (const { model, contextWindow: cap, expectedCompact } of cases) {
      const provider = makeProvider({
        models: [{ id: model, contextWindow: cap, price: null, enabled: true, source: 'custom' }],
      })
      const binding = { providerId: provider.id, mainModel: model, contextWindow: cap }

      const spec = buildSessionProviderLaunch({
        harnessId: 'claude-code',
        provider,
        binding,
        protocol: 'anthropic',
        model,
        baseUrl: 'https://api.example.com/anthropic',
        apiKey: 'sk-test-token',
      })
      expect(spec.claudeFlagEnv?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(cap))
      if (expectedCompact === undefined) {
        expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in (spec.claudeFlagEnv ?? {})).toBe(false)
        expect('CLAUDE_CODE_AUTO_COMPACT_WINDOW' in spec.env).toBe(false)
      } else {
        expect(spec.claudeFlagEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(expectedCompact)
        expect(spec.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(expectedCompact)
      }

      const root = await makeTempDir()
      const claudeDir = path.join(root, '.claude')
      await mkdir(claudeDir, { recursive: true })
      const settingsPath = path.join(claudeDir, 'settings.json')
      await writeFile(
        settingsPath,
        JSON.stringify({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999' } }),
        'utf8',
      )
      await writeTerminalProviderConfig({
        agentId: 'claude-code',
        harnessId: 'claude-code',
        env: {},
        platform: 'darwin',
        home: root,
        provider,
        binding,
        protocol: 'anthropic',
        baseUrl: 'https://api.example.com/anthropic',
        token: 'sk-test-token',
        backups: makeBackups(root),
      })
      const written = JSON.parse(await readFile(settingsPath, 'utf8'))
      expect(written.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(cap))
      expect(written.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe(expectedCompact)
    }
  })

  it('Codex 正确生成 bearer / x-api-key 与 http_headers 线程配置', () => {
    const bearerSpec = buildSessionProviderLaunch({
      harnessId: 'codex',
      provider: makeProvider({
        id: 'cliproxy',
        name: 'CLIProxy',
        isLocal: true,
        authKind: 'bearer',
        headers: { 'X-Proxy': 'local' },
        endpoints: { responses: 'http://127.0.0.1:8317/v1' },
      }),
      binding: { providerId: 'cliproxy', mainModel: 'group/pro' },
      protocol: 'responses',
      model: 'group/pro',
      baseUrl: 'http://127.0.0.1:8317/v1',
      apiKey: 'cliproxy-short-token',
    })
    expect(bearerSpec.codexThreadConfig).toMatchObject({
      modelProvider: 'kettu_cliproxy',
      model: 'group/pro',
      config: {
        model_provider: 'kettu_cliproxy',
        model: 'group/pro',
        service_tier: 'default',
        model_providers: {
          kettu_cliproxy: {
            base_url: 'http://127.0.0.1:8317/v1',
            wire_api: 'responses',
            requires_openai_auth: false,
            experimental_bearer_token: 'cliproxy-short-token',
            http_headers: { 'X-Proxy': 'local' },
          },
        },
      },
    })

    const xKeySpec = buildSessionProviderLaunch({
      harnessId: 'codex',
      provider: makeProvider({
        id: 'custom-xkey',
        name: 'Custom XKey',
        authKind: 'x-api-key',
      }),
      binding: { providerId: 'custom-xkey', mainModel: 'gpt-5' },
      protocol: 'responses',
      model: 'gpt-5',
      baseUrl: 'https://proxy.example.com/v1',
      apiKey: 'secret-x-key',
    })
    const entry = (
      xKeySpec.codexThreadConfig?.config.model_providers as Record<string, Record<string, unknown>>
    )['kettu_custom-xkey']
    expect(entry.experimental_bearer_token).toBeUndefined()
    expect(entry.http_headers).toEqual({ 'x-api-key': 'secret-x-key' })
  })

  it('OpenCode 对 Anthropic+Bearer 补充 Authorization 头并与 OPENCODE_CONFIG_CONTENT 无损合并', () => {
    const spec = buildSessionProviderLaunch({
      harnessId: 'opencode',
      provider: makeProvider({
        id: 'deepseek',
        authKind: 'bearer',
        headers: { 'X-Custom': '1' },
      }),
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat' },
      protocol: 'anthropic',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-ds-123456',
    })
    expect(spec.opencodeProviderEntry?.config).toMatchObject({
      npm: '@ai-sdk/anthropic',
      options: {
        baseURL: 'https://api.deepseek.com/anthropic/v1',
        apiKey: 'sk-ds-123456',
        headers: {
          'X-Custom': '1',
          Authorization: 'Bearer sk-ds-123456',
        },
      },
    })

    const merged = JSON.parse(
      mergeOpenCodeConfigContent(JSON.stringify({ skills: { paths: ['/kettu/skills'] } }), [
        {
          providerKey: spec.opencodeProviderEntry!.providerKey,
          config: spec.opencodeProviderEntry!.config,
        },
      ]),
    )
    expect(merged.skills).toEqual({ paths: ['/kettu/skills'] })
    expect(merged.provider.kettu_deepseek.options.baseURL).toBe(
      'https://api.deepseek.com/anthropic/v1',
    )
  })

  it('normalizes OpenCode Anthropic baseURL with /v1 without duplicating version segments', async () => {
    const provider = makeProvider({
      id: 'custom-gw',
      name: 'Custom Gateway',
      authKind: 'x-api-key',
    })
    const binding = { providerId: 'custom-gw', mainModel: 'claude-sonnet-4-5' }

    const cases: Array<[string, string]> = [
      ['https://gateway.example.com', 'https://gateway.example.com/v1'],
      ['https://gateway.example.com/', 'https://gateway.example.com/v1'],
      ['https://gateway.example.com/v1', 'https://gateway.example.com/v1'],
      ['https://gateway.example.com/v1/', 'https://gateway.example.com/v1'],
      ['https://gateway.example.com/V1', 'https://gateway.example.com/V1'],
      ['https://gateway.example.com/v2', 'https://gateway.example.com/v2'],
      ['https://gateway.example.com/v1beta', 'https://gateway.example.com/v1beta'],
      ['https://gateway.example.com/proxy', 'https://gateway.example.com/proxy/v1'],
      ['https://gateway.example.com/proxy/', 'https://gateway.example.com/proxy/v1'],
      ['https://gateway.example.com/proxy/v1', 'https://gateway.example.com/proxy/v1'],
      ['https://gateway.example.com/proxy/v1/', 'https://gateway.example.com/proxy/v1'],
      ['http://127.0.0.1:3425', 'http://127.0.0.1:3425/v1'],
      ['https://gateway.example.com?tenant=a', 'https://gateway.example.com/v1?tenant=a'],
    ]

    for (const [inputUrl, expectedUrl] of cases) {
      const built = buildOpenCodeProviderEntry({
        provider,
        binding,
        protocol: 'anthropic',
        baseUrl: inputUrl,
        apiKey: 'sk-ant-test',
        model: 'claude-sonnet-4-5',
      })
      expect(built.config.npm).toBe('@ai-sdk/anthropic')
      expect((built.config.options as Record<string, unknown>).baseURL).toBe(expectedUrl)
    }

    // Bare-origin gateway derived by probe.ts (which strips /v1 for @anthropic-ai/sdk)
    // still yields a /v1 baseURL for OpenCode's @ai-sdk/anthropic while keeping chat/responses unchanged.
    const derived = deriveProtocolEndpointsFromBaseUrl('https://gateway.example.com/v1')
    expect(derived.anthropic).toBe('https://gateway.example.com')
    const fromDerived = buildSessionProviderLaunch({
      harnessId: 'opencode',
      provider,
      binding,
      protocol: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: derived.anthropic,
      apiKey: 'sk-ant-test',
    })
    expect(
      (fromDerived.opencodeProviderEntry?.config.options as Record<string, unknown>).baseURL,
    ).toBe('https://gateway.example.com/v1')

    // Non-Anthropic protocols keep custom unversioned paths intact.
    const chatBuilt = buildOpenCodeProviderEntry({
      provider,
      binding,
      protocol: 'chat',
      baseUrl: 'https://gateway.example.com/custom-chat',
      apiKey: 'sk-chat-test',
      model: 'deepseek-chat',
    })
    expect((chatBuilt.config.options as Record<string, unknown>).baseURL).toBe(
      'https://gateway.example.com/custom-chat',
    )

    // Terminal opencode.json write uses the same normalized baseURL.
    const root = await makeTempDir()
    const backups = makeBackups(root)
    const { file } = await writeTerminalProviderConfig({
      agentId: 'opencode',
      harnessId: 'opencode',
      env: { XDG_CONFIG_HOME: path.join(root, '.config') },
      platform: 'darwin',
      home: root,
      provider,
      binding,
      protocol: 'anthropic',
      baseUrl: 'https://gateway.example.com',
      token: 'sk-ant-test',
      backups,
    })
    const written = JSON.parse(await readFile(file, 'utf8'))
    expect(written.provider['kettu_custom-gw'].options.baseURL).toBe(
      'https://gateway.example.com/v1',
    )
  })

  it('strips pasted protocol operation suffixes in validateBaseUrl, OpenCode, Codex, Claude Code, and Gemini launches (#7915)', () => {
    expect(validateBaseUrl('https://gateway.example.com/v1/responses/', 'responses')).toBe(
      'https://gateway.example.com/v1',
    )
    expect(validateBaseUrl('https://gateway.example.com/responses', 'responses')).toBe(
      'https://gateway.example.com',
    )
    expect(validateBaseUrl('https://gateway.example.com/v1/chat/completions', 'chat')).toBe(
      'https://gateway.example.com/v1',
    )
    expect(validateBaseUrl('https://gateway.example.com/v1/messages', 'anthropic')).toBe(
      'https://gateway.example.com',
    )
    expect(validateBaseUrl('https://gateway.example.com/anthropic/v1/messages', 'anthropic')).toBe(
      'https://gateway.example.com/anthropic',
    )
    expect(
      validateBaseUrl(
        'https://gateway.example.com/v1beta/models/gemini-2.5-pro:generateContent',
        'gemini',
      ),
    ).toBe('https://gateway.example.com/v1beta')

    const provider = makeProvider({
      id: 'suffix-gw',
      name: 'Suffix Gateway',
      endpoints: {
        anthropic: 'https://gateway.example.com/v1/messages',
        chat: 'https://gateway.example.com/v1/chat/completions',
        responses: 'https://gateway.example.com/v1/responses',
        gemini: 'https://gateway.example.com/v1beta/models/gemini-2.5-pro:generateContent',
      },
      models: [
        {
          id: 'gpt-5.4',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'claude-sonnet-4-5',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gemini-2.5-pro',
          contextWindow: 1_000_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const binding = { providerId: 'suffix-gw', mainModel: 'gpt-5.4' }

    const ocResponses = buildOpenCodeProviderEntry({
      provider,
      binding,
      protocol: 'responses',
      baseUrl: 'https://gateway.example.com/v1/responses',
      apiKey: 'sk-test',
      model: 'gpt-5.4',
    })
    expect((ocResponses.config.options as Record<string, unknown>).baseURL).toBe(
      'https://gateway.example.com/v1',
    )

    const ocBareResponses = buildOpenCodeProviderEntry({
      provider,
      binding,
      protocol: 'responses',
      baseUrl: 'https://gateway.example.com/responses',
      apiKey: 'sk-test',
      model: 'gpt-5.4',
    })
    expect((ocBareResponses.config.options as Record<string, unknown>).baseURL).toBe(
      'https://gateway.example.com',
    )

    const ocChat = buildOpenCodeProviderEntry({
      provider,
      binding,
      protocol: 'chat',
      baseUrl: 'https://gateway.example.com/v1/chat/completions',
      apiKey: 'sk-test',
      model: 'gpt-5.4',
    })
    expect((ocChat.config.options as Record<string, unknown>).baseURL).toBe(
      'https://gateway.example.com/v1',
    )

    const ocAnthropic = buildOpenCodeProviderEntry({
      provider,
      binding,
      protocol: 'anthropic',
      baseUrl: 'https://gateway.example.com/anthropic/v1/messages',
      apiKey: 'sk-test',
      model: 'claude-sonnet-4-5',
    })
    expect((ocAnthropic.config.options as Record<string, unknown>).baseURL).toBe(
      'https://gateway.example.com/anthropic/v1',
    )

    const claudeSpec = buildSessionProviderLaunch({
      harnessId: 'claude-code',
      provider,
      binding,
      protocol: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://gateway.example.com/v1/messages',
      apiKey: 'sk-test',
    })
    expect(claudeSpec.env.ANTHROPIC_BASE_URL).toBe('https://gateway.example.com')

    const codexSpec = buildSessionProviderLaunch({
      harnessId: 'codex',
      provider,
      binding,
      protocol: 'responses',
      model: 'gpt-5.4',
      baseUrl: 'https://gateway.example.com/v1/responses',
      apiKey: 'sk-test',
    })
    const codexProviders = codexSpec.codexThreadConfig?.config.model_providers as Record<
      string,
      Record<string, unknown>
    >
    expect(codexProviders['kettu_suffix-gw'].base_url).toBe('https://gateway.example.com/v1')

    const geminiSpec = buildSessionProviderLaunch({
      harnessId: 'gemini',
      provider,
      binding,
      protocol: 'gemini',
      model: 'gemini-2.5-pro',
      baseUrl: 'https://gateway.example.com/v1beta/models/gemini-2.5-pro:generateContent',
      apiKey: 'sk-test',
    })
    expect(geminiSpec.env.GOOGLE_GEMINI_BASE_URL).toBe('https://gateway.example.com')
    expect(geminiSpec.env.GOOGLE_GENAI_API_VERSION).toBe('v1beta')
  })

  it('只读发现完整保留本机 Magpie 短令牌与 authKind，绝不清空或修改原文件', async () => {
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const settingsPath = path.join(claudeDir, 'settings.json')
    const original = JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'local-claude-code',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Magpie-Profile: work',
          ANTHROPIC_MODEL: 'claude-sonnet-4-5',
        },
      },
      null,
      2,
    )
    await writeFile(settingsPath, original, 'utf8')

    const found = await scanDiscoveredProvidersWithSecrets({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home: root,
      presets: [],
      existingProviders: [],
    })
    expect(found).toHaveLength(1)
    expect(found[0].key).toBe('local-claude-code')
    expect(found[0].discovered).toMatchObject({
      isLocal: true,
      authKind: 'bearer',
      keyFound: true,
      keyLast4: 'code',
      headers: { 'X-Magpie-Profile': 'work' },
      model: 'claude-sonnet-4-5',
    })
    // 确认只读发现绝不改写原文件。
    expect(await readFile(settingsPath, 'utf8')).toBe(original)
  })

  it('matches a configuration to the provider with its key when several share the address (#8988)', async () => {
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const endpoints = { anthropic: 'http://127.0.0.1:3425' }
    const keys: Record<string, string> = {
      magpie: 'key-of-the-first',
      'magpie-2': 'key-of-the-second',
    }
    const matched = async (env: Record<string, string>, boundProviderIds: string[] = []) => {
      await writeFile(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: endpoints.anthropic, ...env } }),
      )
      const found = await scanDiscoveredProvidersWithSecrets({
        agentId: 'claude-code',
        harnessId: 'claude-code',
        env: {},
        platform: 'darwin',
        home: root,
        presets: [],
        existingProviders: [
          makeProvider({ id: 'magpie', name: 'Magpie', endpoints }),
          makeProvider({ id: 'magpie-2', name: 'Magpie 2', endpoints }),
        ],
        readProviderKey: async (id) => keys[id] ?? null,
        boundProviderIds,
      })
      return found[0].discovered.matchedProviderId
    }
    expect(await matched({ ANTHROPIC_AUTH_TOKEN: 'key-of-the-second' })).toBe('magpie-2')
    expect(await matched({ ANTHROPIC_AUTH_TOKEN: 'key-of-the-first' }, ['magpie-2'])).toBe('magpie')
    expect(await matched({ ANTHROPIC_AUTH_TOKEN: 'key-of-neither' })).toBeUndefined()
    expect(await matched({}, ['magpie-2'])).toBe('magpie-2')
  })

  it('still matches a key written as a reference by address alone (#9139)', async () => {
    const root = await makeTempDir()
    const file = path.join(root, '.config', 'opencode', 'opencode.json')
    await mkdir(path.dirname(file), { recursive: true })
    const matched = async (apiKey: string) => {
      await writeFile(
        file,
        JSON.stringify({
          provider: { relay: { options: { baseURL: 'https://relay.example.com/v1', apiKey } } },
        }),
      )
      const found = await scanDiscoveredProvidersWithSecrets({
        agentId: 'opencode',
        harnessId: 'opencode',
        env: {},
        platform: 'darwin',
        home: root,
        presets: [],
        existingProviders: [
          makeProvider({ id: 'relay', endpoints: { chat: 'https://relay.example.com/v1' } }),
        ],
        readProviderKey: async () => 'fake-key-a',
      })
      expect(found).toHaveLength(1)
      return found[0].discovered.matchedProviderId
    }
    expect(await matched('fake-key-a')).toBe('relay')
    expect(await matched('fake-key-b')).toBeUndefined()
    expect(await matched('{env:RELAY_API_KEY}')).toBe('relay')
  })

  it('终端直写按 authKind 写入、自动加密备份并可干净清理且保留用户其它设置', async () => {
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    const settingsPath = path.join(claudeDir, 'settings.json')
    await writeFile(settingsPath, JSON.stringify({ theme: 'dark', env: { FOO: 'bar' } }, null, 2))
    const backups = makeBackups(root)

    const { backupId } = await writeTerminalProviderConfig({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home: root,
      provider: makeProvider({
        id: 'magpie',
        name: 'Magpie',
        isLocal: true,
        authKind: 'bearer',
        headers: { 'X-Client': 'kettu' },
      }),
      binding: { providerId: 'magpie', mainModel: 'claude-sonnet-4-5', contextWindow: 128_000 },
      protocol: 'anthropic',
      baseUrl: 'http://127.0.0.1:3425',
      token: 'magpie-secret-token',
      backups,
    })
    expect(backupId).toBeTruthy()
    const written = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(written.theme).toBe('dark')
    expect(written.env).toMatchObject({
      FOO: 'bar',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      ANTHROPIC_AUTH_TOKEN: 'magpie-secret-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Client: kettu',
      ANTHROPIC_MODEL: 'claude-sonnet-4-5',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '128000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '128000',
    })
    expect(written.env.ANTHROPIC_API_KEY).toBeUndefined()

    const cleared = await clearTerminalProviderConfig({
      agentId: 'claude-code',
      harnessId: 'claude-code',
      env: {},
      platform: 'darwin',
      home: root,
      providerId: 'magpie',
      backups,
    })
    expect(cleared).toBe(true)
    const afterClear = JSON.parse(await readFile(settingsPath, 'utf8'))
    expect(afterClear).toEqual({ theme: 'dark', env: { FOO: 'bar' } })
  })

  it('显式切官方隔离仅清理非官方 ANTHROPIC_*，不对官方 api.anthropic.com 生效', () => {
    expect(
      buildOfficialClaudeIsolationEnv(
        { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'sk-ant' } },
        {},
        'darwin',
      ),
    ).toEqual({})

    expect(
      buildOfficialClaudeIsolationEnv(
        {
          env: {
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
            ANTHROPIC_AUTH_TOKEN: 'magpie',
            ANTHROPIC_CUSTOM_HEADERS: 'X-A: 1',
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: '128000',
          },
        },
        {},
        'darwin',
      ),
    ).toEqual({
      ANTHROPIC_BASE_URL: '',
      ANTHROPIC_AUTH_TOKEN: '',
      ANTHROPIC_CUSTOM_HEADERS: '',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
    })

    // 原生使用 apiKeyHelper + 非官方 ANTHROPIC_BASE_URL 时，严禁清空 BASE_URL 而保留 apiKeyHelper（会致 401）
    expect(
      buildOfficialClaudeIsolationEnv(
        {
          apiKeyHelper: '/usr/local/bin/company-key-helper',
          env: {
            ANTHROPIC_BASE_URL: 'https://gateway.company.example/anthropic',
            ANTHROPIC_MODEL: 'custom-sonnet',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom-haiku',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'custom-sonnet',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'custom-opus',
            CLAUDE_CODE_SUBAGENT_MODEL: 'custom-subagent',
          },
        },
        {},
        'darwin',
      ),
    ).toEqual({})
  })

  it('inspectClaudeNativeEndpoint 合并 settings.json 与 settings.local.json 识别非官方端点与 apiKeyHelper', async () => {
    const root = await makeTempDir()
    const claudeDir = path.join(root, '.claude')
    await mkdir(claudeDir, { recursive: true })
    await writeFile(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        apiKeyHelper: '/usr/local/bin/get-key.sh',
        env: {
          ANTHROPIC_BASE_URL: 'https://gateway.company.example/anthropic',
        },
      }),
    )

    expect(
      inspectClaudeNativeEndpoint({
        agentId: 'claude-code',
        harnessId: 'claude-code',
        env: {},
        platform: 'darwin',
        home: root,
      }),
    ).toEqual({ customBaseUrl: true, hasApiKeyHelper: true })

    // settings.local.json 覆写回官方域名后不再视为自定义端点
    await writeFile(
      path.join(claudeDir, 'settings.local.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        },
      }),
    )
    expect(
      inspectClaudeNativeEndpoint({
        agentId: 'claude-code',
        harnessId: 'claude-code',
        env: {},
        platform: 'darwin',
        home: root,
      }),
    ).toEqual({ customBaseUrl: false, hasApiKeyHelper: true })
  })

  it('DeepSeek 正式注册原生三协议支持并按 chat > responses > anthropic 优先级匹配', () => {
    expect(supportsModelProviders('deepseek')).toBe(true)
    expect(HARNESS_SUPPORTED_PROTOCOLS.deepseek).toEqual(['chat', 'responses', 'anthropic'])
    expect(
      checkHarnessProviderCompatibility('deepseek', {
        anthropic: 'https://api.deepseek.com/anthropic',
        chat: 'https://api.deepseek.com/v1',
      }),
    ).toEqual({ compatible: true, protocol: 'chat' })
    expect(
      checkHarnessProviderCompatibility('deepseek', {
        responses: 'http://127.0.0.1:8317/v1',
      }),
    ).toEqual({ compatible: true, protocol: 'responses' })
    expect(
      checkHarnessProviderCompatibility('deepseek', {
        anthropic: 'http://127.0.0.1:3425',
      }),
    ).toEqual({ compatible: true, protocol: 'anthropic' })
  })

  it('DeepSeek 会话静态直连装配覆盖三协议、鉴权模式、本机反代令牌与免鉴权服务，且绝不改写终端配置', async () => {
    // 1) OpenAI Chat + Bearer + 自定义头 + 上下文/最大输出覆盖
    const chatSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider: makeProvider({
        id: 'custom-ds',
        name: 'Custom DS',
        authKind: 'bearer',
        headers: { 'X-Tenant': 'acme' },
        endpoints: { chat: 'https://proxy.example.com/v1/' },
        models: [
          {
            id: 'deepseek-chat',
            name: 'DeepSeek Chat',
            contextWindow: 131_072,
            maxOutputTokens: 8_192,
            price: null,
            enabled: true,
            source: 'custom',
          },
          {
            id: 'deepseek-chat',
            name: 'Duplicate Should Be Ignored',
            contextWindow: 64_000,
            price: null,
            enabled: true,
            source: 'custom',
          },
        ],
      }),
      binding: {
        providerId: 'custom-ds',
        mainModel: 'deepseek-chat',
        fastModel: 'deepseek-mini',
        contextWindow: 200_000,
      },
      protocol: 'chat',
      model: 'deepseek-chat',
      baseUrl: 'https://proxy.example.com/v1/',
      apiKey: 'sk-chat-secret',
    })
    expect(chatSpec.env).toEqual({})
    expect(chatSpec.effortLevels).toEqual(['off', 'low', 'high', 'max'])
    expect(chatSpec.dshProvider).toEqual({
      providerKey: 'kettu_custom-ds',
      displayName: 'Custom DS',
      api: 'openai-completions',
      baseUrl: 'https://proxy.example.com/v1',
      model: 'deepseek-chat',
      authKind: 'bearer',
      apiKey: 'sk-chat-secret',
      headers: { 'X-Tenant': 'acme' },
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 200_000,
          maxTokens: 8_192,
          input: ['text', 'image'],
          reasoningEfforts: ['off', 'low', 'high', 'max'],
        },
        {
          id: 'deepseek-mini',
          name: 'deepseek-mini',
          input: ['text', 'image'],
          reasoningEfforts: ['off', 'low', 'high', 'max'],
        },
      ],
    })

    // 2) Anthropic + Bearer（本机 Magpie 短令牌完整保留并仅通过 Authorization 头发送，不设 apiKey）
    const magpieAnthropic = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider: makeProvider({
        id: 'magpie',
        name: 'Magpie',
        kind: 'local',
        isLocal: true,
        authKind: 'bearer',
        endpoints: { anthropic: 'http://127.0.0.1:3425' },
      }),
      binding: { providerId: 'magpie', mainModel: 'claude-sonnet-4-5' },
      protocol: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'http://127.0.0.1:3425',
      apiKey: 'local-claude-code',
    })
    expect(magpieAnthropic.dshProvider).toMatchObject({
      providerKey: 'kettu_magpie',
      api: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:3425',
      model: 'claude-sonnet-4-5',
      apiKey: null,
      headers: { Authorization: 'Bearer local-claude-code' },
    })

    // 3) Responses + x-api-key
    const responsesXKey = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider: makeProvider({
        id: 'cliproxy',
        name: 'CLIProxy',
        isLocal: true,
        authKind: 'x-api-key',
        endpoints: { responses: 'http://127.0.0.1:8317/v1' },
      }),
      binding: { providerId: 'cliproxy', mainModel: 'gpt-5' },
      protocol: 'responses',
      model: 'gpt-5',
      baseUrl: 'http://127.0.0.1:8317/v1',
      apiKey: 'cliproxy-xkey',
    })
    expect(responsesXKey.dshProvider).toMatchObject({
      providerKey: 'kettu_cliproxy',
      api: 'openai-responses',
      apiKey: 'cliproxy-xkey',
      headers: { 'x-api-key': 'cliproxy-xkey' },
    })

    // 4) 免鉴权本机服务（如 Ollama）自动补 local-no-key 占位避免 pi-ai 本地拒发
    const keylessLocal = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider: makeProvider({
        id: 'ollama',
        name: 'Ollama',
        isLocal: true,
        authKind: 'none',
        endpoints: { chat: 'http://127.0.0.1:11434/v1' },
      }),
      binding: { providerId: 'ollama', mainModel: 'qwen3:32b' },
      protocol: 'chat',
      model: 'qwen3:32b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: null,
    })
    expect(keylessLocal.dshProvider).toMatchObject({
      providerKey: 'kettu_ollama',
      api: 'openai-completions',
      apiKey: 'local-no-key',
    })

    // 5) DeepSeek 走会话级临时 --patch，绝不直写用户终端配置文件
    const root = await makeTempDir()
    expect(
      terminalConfigPath({
        agentId: 'deepseek',
        harnessId: 'deepseek',
        env: {},
        platform: 'darwin',
        home: root,
      }),
    ).toBeNull()
    const backups = makeBackups(root)
    await expect(
      writeTerminalProviderConfig({
        agentId: 'deepseek',
        harnessId: 'deepseek',
        env: {},
        platform: 'darwin',
        home: root,
        provider: makeProvider(),
        binding: { providerId: 'deepseek', mainModel: 'deepseek-chat' },
        protocol: 'chat',
        baseUrl: 'https://api.deepseek.com/v1',
        token: 'sk-test',
        backups,
      }),
    ).rejects.toThrow(/Terminal configuration is not supported for deepseek/)
  })

  it('gives Gemini CLI a provider through its process environment only', async () => {
    const google = makeProvider({
      id: 'gemini',
      name: 'Google Gemini',
      presetId: 'gemini',
      endpoints: {
        chat: 'https://generativelanguage.googleapis.com/v1beta/openai',
        gemini: 'https://generativelanguage.googleapis.com/v1beta',
      },
      headers: { 'X-Tenant': 'acme' },
      models: [],
    })
    const direct = buildSessionProviderLaunch({
      harnessId: 'gemini',
      provider: google,
      binding: { providerId: 'gemini' },
      protocol: 'gemini',
      model: 'gemini-3-pro-preview',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'google-api-key-secret',
    })
    expect(direct.env).toEqual({
      GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
      GOOGLE_GENAI_API_VERSION: 'v1beta',
      GEMINI_API_KEY: 'google-api-key-secret',
      GEMINI_MODEL: 'gemini-3-pro-preview',
      GEMINI_CLI_CUSTOM_HEADERS: 'X-Tenant: acme',
    })
    expect(direct.args).toEqual(['--model', 'gemini-3-pro-preview'])

    // Through the local bridge: the session token stands in for the key.
    const bridged = buildSessionProviderLaunch({
      harnessId: 'gemini',
      provider: makeProvider({ authKind: 'bearer', headers: {} }),
      binding: { providerId: 'deepseek' },
      protocol: 'gemini',
      model: 'deepseek-chat',
      baseUrl: 'http://127.0.0.1:41234/v1beta',
      apiKey: 'bridge-session-token',
    })
    expect(bridged.env).toEqual({
      GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:41234',
      GOOGLE_GENAI_API_VERSION: 'v1beta',
      GEMINI_API_KEY: 'bridge-session-token',
      GEMINI_MODEL: 'deepseek-chat',
    })
    expect(bridged.args).toEqual(['--model', 'deepseek-chat'])

    // A gateway without a key gets an empty one, so no key from the shell reaches it.
    const keyless = buildSessionProviderLaunch({
      harnessId: 'gemini',
      provider: makeProvider({
        id: 'local',
        isLocal: true,
        authKind: 'none',
        endpoints: { gemini: 'http://127.0.0.1:8317' },
      }),
      binding: { providerId: 'local' },
      protocol: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'http://127.0.0.1:8317',
      apiKey: null,
    })
    expect(keyless.env).toMatchObject({
      GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:8317',
      GOOGLE_GENAI_API_VERSION: 'v1beta',
      GEMINI_API_KEY: '',
    })

    const root = await makeTempDir()
    const ctx = {
      agentId: 'gemini',
      harnessId: 'gemini',
      env: {},
      platform: 'darwin',
      home: root,
    } as const
    expect(terminalConfigPath(ctx)).toBeNull()
    await expect(
      writeTerminalProviderConfig({
        ...ctx,
        provider: google,
        binding: { providerId: 'gemini', mainModel: 'gemini-3-pro-preview' },
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        token: 'google-api-key-secret',
        backups: makeBackups(root),
      }),
    ).rejects.toThrow(/Terminal configuration is not supported for gemini/)
  })

  it('matches supportsTerminalProviderConfig with terminalConfigPath for every provider harness', async () => {
    const root = await makeTempDir()
    const harnesses = Object.keys(HARNESS_SUPPORTED_PROTOCOLS) as HarnessId[]
    for (const harnessId of harnesses) {
      const pathForHarness = terminalConfigPath({
        agentId: harnessId,
        harnessId,
        env: {},
        platform: 'darwin',
        home: root,
      })
      expect(supportsTerminalProviderConfig(harnessId)).toBe(pathForHarness !== null)
    }
    expect(supportsTerminalProviderConfig('deepseek')).toBe(false)
    expect(supportsTerminalProviderConfig('gemini')).toBe(false)
    expect(supportsTerminalProviderConfig('claude-code')).toBe(true)
    expect(supportsTerminalProviderConfig('codex')).toBe(true)
    expect(supportsTerminalProviderConfig('opencode')).toBe(true)
    expect(supportsTerminalProviderConfig('pi')).toBe(true)
  })

  it('sets PiRegisteredProviderPayload.model to the selected model on multi-model providers', () => {
    const provider = makeProvider({
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
          reasoning: true,
        },
      ],
    })
    const spec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'deepseek', mainModel: 'deepseek-chat' },
      protocol: 'anthropic',
      model: 'deepseek-reasoner',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-ds-pi',
    })
    expect(spec.piProvider?.model).toBe('deepseek-reasoner')
    expect(spec.piProvider?.models.map((m) => m.id)).toEqual(['deepseek-chat', 'deepseek-reasoner'])
    expect(spec.effortLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
  })

  it('populates OpenCode model variants, reasoning flag, and effortLevels across protocols', () => {
    const provider = makeProvider({
      id: 'ollama-cloud',
      name: 'Ollama Cloud',
      models: [
        {
          id: 'deepseek-v4.1-flash:1017',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 128_000,
          reasoning: true,
          reasoningLevels: ['low', 'high', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          contextWindow: 128_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'plain-chat',
          name: 'Plain Chat',
          contextWindow: 64_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    const chatSpec = buildSessionProviderLaunch({
      harnessId: 'opencode',
      provider,
      binding: { providerId: 'ollama-cloud', mainModel: 'deepseek-v4.1-flash:1017' },
      protocol: 'chat',
      model: 'deepseek-v4.1-flash:1017',
      baseUrl: 'https://ollama.example.com/v1',
      apiKey: 'sk-ollama-key',
    })
    expect(chatSpec.effortLevels).toEqual(['low', 'high', 'max'])
    const chatModels = chatSpec.opencodeProviderEntry?.config.models as Record<
      string,
      Record<string, unknown>
    >
    expect(chatModels['deepseek-v4.1-flash:1017']).toMatchObject({
      name: 'DeepSeek V4.1 Flash',
      reasoning: true,
      variants: {
        low: { reasoningEffort: 'low' },
        high: { reasoningEffort: 'high' },
        max: { reasoningEffort: 'max' },
      },
    })
    expect(chatModels['deepseek-reasoner']).toMatchObject({
      reasoning: true,
      variants: {
        low: { reasoningEffort: 'low' },
        medium: { reasoningEffort: 'medium' },
        high: { reasoningEffort: 'high' },
        max: { reasoningEffort: 'max' },
      },
    })
    expect(chatModels['plain-chat']).toEqual({
      name: 'Plain Chat',
      limit: { context: 64_000 },
    })

    const anthropicSpec = buildSessionProviderLaunch({
      harnessId: 'opencode',
      provider,
      binding: { providerId: 'ollama-cloud', mainModel: 'deepseek-v4.1-flash:1017' },
      protocol: 'anthropic',
      model: 'deepseek-v4.1-flash:1017',
      baseUrl: 'https://ollama.example.com/anthropic',
      apiKey: 'sk-ollama-key',
    })
    const anthropicModels = anthropicSpec.opencodeProviderEntry?.config.models as Record<
      string,
      Record<string, unknown>
    >
    expect(anthropicModels['deepseek-v4.1-flash:1017']).toMatchObject({
      reasoning: true,
      variants: {
        low: { thinking: { type: 'enabled', budgetTokens: 4_000 } },
        high: { thinking: { type: 'enabled', budgetTokens: 16_000 } },
        max: { thinking: { type: 'enabled', budgetTokens: 31_999 } },
      },
    })
  })

  it('passes configured Pi thinkingLevelMap with max/xhigh opt-in for session launch and terminal models.json', async () => {
    const provider = makeProvider({
      id: 'relay',
      name: 'Relay',
      models: [
        {
          id: 'DeepSeek-V4-Pro',
          name: 'DeepSeek V4 Pro',
          contextWindow: 128_000,
          reasoning: true,
          reasoningLevels: ['low', 'high', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'deepseek-default-reasoning',
          name: 'DeepSeek Default Reasoning',
          contextWindow: 128_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    const spec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'relay', mainModel: 'DeepSeek-V4-Pro' },
      protocol: 'chat',
      model: 'DeepSeek-V4-Pro',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(spec.effortLevels).toEqual(['low', 'high', 'max'])
    const proModel = spec.piProvider?.models.find((m) => m.id === 'DeepSeek-V4-Pro')
    expect(proModel?.reasoning).toBe(true)
    expect(proModel?.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      medium: null,
      max: 'max',
    })
    const defaultReasoning = spec.piProvider?.models.find(
      (m) => m.id === 'deepseek-default-reasoning',
    )
    expect(defaultReasoning?.reasoning).toBe(true)
    expect(defaultReasoning?.thinkingLevelMap).toBeUndefined()

    const root = await makeTempDir()
    const backups = makeBackups(root)
    const { file } = await writeTerminalProviderConfig({
      agentId: 'pi',
      harnessId: 'pi',
      env: {},
      platform: 'darwin',
      home: root,
      provider,
      binding: { providerId: 'relay', mainModel: 'DeepSeek-V4-Pro' },
      protocol: 'chat',
      baseUrl: 'https://relay.example.com/v1',
      token: 'sk-relay',
      backups,
    })
    const written = JSON.parse(await readFile(file, 'utf8'))
    const writtenPro = written.providers.kettu_relay.models.find(
      (m: { id: string }) => m.id === 'DeepSeek-V4-Pro',
    )
    expect(writtenPro.thinkingLevelMap).toEqual({
      off: null,
      minimal: null,
      medium: null,
      max: 'max',
    })
  })

  it('defaults unspecified and fallback Pi custom provider models to reasoning: true while honoring reasoning: false', async () => {
    const provider = makeProvider({
      id: 'relay-default',
      name: 'Relay Default',
      models: [
        {
          id: 'unspecified-model',
          name: 'Unspecified Model',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'explicit-disabled',
          name: 'Explicit Disabled',
          contextWindow: 64_000,
          reasoning: false,
          reasoningLevels: ['low', 'high'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'explicit-levels-only',
          name: 'Explicit Levels Only',
          contextWindow: 128_000,
          reasoningLevels: ['low', 'xhigh', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    // Unspecified reasoning defaults to true with standard Pi levels.
    const unspecifiedSpec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'relay-default', mainModel: 'unspecified-model' },
      protocol: 'chat',
      model: 'unspecified-model',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(unspecifiedSpec.effortLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(
      unspecifiedSpec.piProvider?.models.find((m) => m.id === 'unspecified-model'),
    ).toMatchObject({
      reasoning: true,
    })
    expect(
      unspecifiedSpec.piProvider?.models.find((m) => m.id === 'unspecified-model')
        ?.thinkingLevelMap,
    ).toBeUndefined()
    expect(
      unspecifiedSpec.piProvider?.models.find((m) => m.id === 'explicit-disabled'),
    ).toMatchObject({
      reasoning: false,
    })
    expect(
      unspecifiedSpec.piProvider?.models.find((m) => m.id === 'explicit-disabled')
        ?.thinkingLevelMap,
    ).toBeUndefined()
    expect(
      unspecifiedSpec.piProvider?.models.find((m) => m.id === 'explicit-levels-only'),
    ).toMatchObject({
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        medium: null,
        high: null,
        xhigh: 'xhigh',
        max: 'max',
      },
    })

    // Explicit reasoning: false keeps effortLevels empty and reasoning: false.
    const disabledSpec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'relay-default', mainModel: 'explicit-disabled' },
      protocol: 'chat',
      model: 'explicit-disabled',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(disabledSpec.effortLevels).toEqual([])

    // Selected model not listed in provider.models gets a fallback entry with reasoning: true.
    const unlistedSpec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'relay-default', mainModel: 'manual-model' },
      protocol: 'chat',
      model: 'manual-model',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(unlistedSpec.effortLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(unlistedSpec.piProvider?.models[0]).toMatchObject({
      id: 'manual-model',
      reasoning: true,
    })

    // Empty provider.models fallback in both session launch and terminal models.json defaults to reasoning: true.
    const emptyProvider = makeProvider({
      id: 'empty-relay',
      name: 'Empty Relay',
      models: [],
    })
    const emptySpec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider: emptyProvider,
      binding: { providerId: 'empty-relay', mainModel: 'fallback-model' },
      protocol: 'chat',
      model: 'fallback-model',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay',
    })
    expect(emptySpec.effortLevels).toEqual(['off', 'minimal', 'low', 'medium', 'high'])
    expect(emptySpec.piProvider?.models).toEqual([
      expect.objectContaining({ id: 'fallback-model', reasoning: true }),
    ])

    const root = await makeTempDir()
    const backups = makeBackups(root)
    const { file } = await writeTerminalProviderConfig({
      agentId: 'pi',
      harnessId: 'pi',
      env: {},
      platform: 'darwin',
      home: root,
      provider: emptyProvider,
      binding: { providerId: 'empty-relay', mainModel: 'fallback-model' },
      protocol: 'chat',
      baseUrl: 'https://relay.example.com/v1',
      token: 'sk-relay',
      backups,
    })
    const written = JSON.parse(await readFile(file, 'utf8'))
    expect(written.providers['kettu_empty-relay'].models).toEqual([
      expect.objectContaining({ id: 'fallback-model', reasoning: true }),
    ])
  })

  it('respects declared maxOutputTokens in Pi session registration and terminal models.json', async () => {
    const provider = makeProvider({
      id: 'pi-output-limits',
      name: 'Pi Output Limits',
      models: [
        {
          id: 'small-output',
          name: 'Small Output',
          contextWindow: 128_000,
          maxOutputTokens: 2_048,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'capped-by-app',
          name: 'Capped By App',
          contextWindow: 128_000,
          maxOutputTokens: 65_536,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'capped-by-context',
          name: 'Capped By Context',
          contextWindow: 8_192,
          maxOutputTokens: 16_384,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'declared-above-quarter',
          name: 'Declared Above Quarter',
          contextWindow: 64_000,
          maxOutputTokens: 24_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'missing-limit',
          name: 'Missing Limit',
          contextWindow: 64_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'null-limit',
          name: 'Null Limit',
          contextWindow: 128_000,
          maxOutputTokens: null,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'invalid-zero',
          name: 'Invalid Zero',
          contextWindow: 64_000,
          maxOutputTokens: 0,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'invalid-negative',
          name: 'Invalid Negative',
          contextWindow: 64_000,
          maxOutputTokens: -1_024,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'invalid-float',
          name: 'Invalid Float',
          contextWindow: 64_000,
          maxOutputTokens: 2_048.5,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'invalid-nan',
          name: 'Invalid NaN',
          contextWindow: 64_000,
          maxOutputTokens: Number.NaN,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'tiny-context-fallback',
          name: 'Tiny Context Fallback',
          contextWindow: 2_048,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    const expectedLimits: Record<string, { contextWindow: number; maxTokens: number }> = {
      'small-output': { contextWindow: 128_000, maxTokens: 2_048 },
      'capped-by-app': { contextWindow: 128_000, maxTokens: 32_000 },
      'capped-by-context': { contextWindow: 8_192, maxTokens: 8_192 },
      'declared-above-quarter': { contextWindow: 64_000, maxTokens: 24_000 },
      'missing-limit': { contextWindow: 64_000, maxTokens: 16_000 },
      'null-limit': { contextWindow: 128_000, maxTokens: 32_000 },
      'invalid-zero': { contextWindow: 64_000, maxTokens: 16_000 },
      'invalid-negative': { contextWindow: 64_000, maxTokens: 16_000 },
      'invalid-float': { contextWindow: 64_000, maxTokens: 16_000 },
      'invalid-nan': { contextWindow: 64_000, maxTokens: 16_000 },
      'tiny-context-fallback': { contextWindow: 2_048, maxTokens: 2_048 },
    }

    const assertModelLimits = (
      models: readonly { id: string; contextWindow: number; maxTokens: number }[],
    ): void => {
      for (const [id, expected] of Object.entries(expectedLimits)) {
        const entry = models.find((m) => m.id === id)
        expect(entry, `model ${id}`).toMatchObject(expected)
      }
    }

    const spec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: { providerId: 'pi-output-limits', mainModel: 'small-output' },
      protocol: 'chat',
      model: 'small-output',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-pi-limits',
    })
    assertModelLimits(spec.piProvider?.models ?? [])
    const envPayload = JSON.parse(spec.env[PI_PROVIDERS_ENV]) as {
      models: { id: string; contextWindow: number; maxTokens: number }[]
    }[]
    assertModelLimits(envPayload[0]?.models ?? [])

    const root = await makeTempDir()
    const backups = makeBackups(root)
    const { file } = await writeTerminalProviderConfig({
      agentId: 'pi',
      harnessId: 'pi',
      env: {},
      platform: 'darwin',
      home: root,
      provider,
      binding: { providerId: 'pi-output-limits', mainModel: 'small-output' },
      protocol: 'chat',
      baseUrl: 'https://relay.example.com/v1',
      token: 'sk-pi-limits',
      backups,
    })
    const written = JSON.parse(await readFile(file, 'utf8'))
    assertModelLimits(written.providers['kettu_pi-output-limits'].models)

    // Binding contextWindow override also caps declared maxOutputTokens on the selected model.
    const overrideBinding = {
      providerId: 'pi-output-limits',
      mainModel: 'capped-by-app',
      contextWindow: 4_096,
    }
    const overrideSpec = buildSessionProviderLaunch({
      harnessId: 'pi',
      provider,
      binding: overrideBinding,
      protocol: 'chat',
      model: 'capped-by-app',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-pi-limits',
    })
    expect(overrideSpec.piProvider?.models.find((m) => m.id === 'capped-by-app')).toMatchObject({
      contextWindow: 4_096,
      maxTokens: 4_096,
    })

    const { file: overrideFile } = await writeTerminalProviderConfig({
      agentId: 'pi',
      harnessId: 'pi',
      env: {},
      platform: 'darwin',
      home: root,
      provider,
      binding: overrideBinding,
      protocol: 'chat',
      baseUrl: 'https://relay.example.com/v1',
      token: 'sk-pi-limits',
      backups,
    })
    const writtenOverride = JSON.parse(await readFile(overrideFile, 'utf8'))
    expect(
      writtenOverride.providers['kettu_pi-output-limits'].models.find(
        (m: { id: string }) => m.id === 'capped-by-app',
      ),
    ).toMatchObject({
      contextWindow: 4_096,
      maxTokens: 4_096,
    })
  })

  it('populates DeepSeek Harness reasoningEfforts and effortLevels per model metadata', () => {
    const provider = makeProvider({
      id: 'ds-relay',
      name: 'DS Relay',
      endpoints: { chat: 'https://relay.example.com/v1' },
      models: [
        {
          id: 'reasoning-explicit',
          name: 'Reasoning Explicit',
          contextWindow: 128_000,
          reasoning: true,
          reasoningLevels: ['none', 'low', 'high', 'xhigh', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'reasoning-default',
          name: 'Reasoning Default',
          contextWindow: 128_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'reasoning-unknown',
          name: 'Reasoning Unknown',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'synced',
        },
        {
          id: 'reasoning-off-only',
          name: 'Reasoning Off Only',
          contextWindow: 64_000,
          reasoning: true,
          reasoningLevels: ['none'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'plain-chat',
          name: 'Plain Chat',
          contextWindow: 64_000,
          reasoning: false,
          reasoningLevels: ['low', 'high'],
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })

    const explicitSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider,
      binding: { providerId: 'ds-relay', mainModel: 'reasoning-explicit' },
      protocol: 'chat',
      model: 'reasoning-explicit',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-ds-relay',
    })
    expect(explicitSpec.effortLevels).toEqual(['off', 'low', 'high', 'xhigh', 'max'])
    expect(explicitSpec.dshProvider?.models).toEqual([
      {
        id: 'reasoning-explicit',
        name: 'Reasoning Explicit',
        contextWindow: 128_000,
        input: ['text', 'image'],
        reasoningEfforts: ['off', 'low', 'high', 'xhigh', 'max'],
      },
      {
        id: 'reasoning-default',
        name: 'Reasoning Default',
        contextWindow: 128_000,
        input: ['text', 'image'],
        reasoningEfforts: ['off', 'low', 'high', 'max'],
      },
      {
        id: 'reasoning-unknown',
        name: 'Reasoning Unknown',
        contextWindow: 128_000,
        input: ['text', 'image'],
        reasoningEfforts: ['off', 'low', 'high', 'max'],
      },
      {
        id: 'reasoning-off-only',
        name: 'Reasoning Off Only',
        contextWindow: 64_000,
        input: ['text', 'image'],
      },
      {
        id: 'plain-chat',
        name: 'Plain Chat',
        contextWindow: 64_000,
        input: ['text', 'image'],
      },
    ])

    const defaultSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider,
      binding: { providerId: 'ds-relay', mainModel: 'reasoning-default' },
      protocol: 'chat',
      model: 'reasoning-default',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-ds-relay',
    })
    expect(defaultSpec.effortLevels).toEqual(['off', 'low', 'high', 'max'])

    const unknownSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider,
      binding: { providerId: 'ds-relay', mainModel: 'reasoning-unknown' },
      protocol: 'chat',
      model: 'reasoning-unknown',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-ds-relay',
    })
    expect(unknownSpec.effortLevels).toEqual(['off', 'low', 'high', 'max'])

    const unlistedSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider,
      binding: { providerId: 'ds-relay', mainModel: 'manual-unknown' },
      protocol: 'chat',
      model: 'manual-unknown',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-ds-relay',
    })
    expect(unlistedSpec.effortLevels).toEqual(['off', 'low', 'high', 'max'])
    expect(unlistedSpec.dshProvider?.models.find((m) => m.id === 'manual-unknown')).toMatchObject({
      reasoningEfforts: ['off', 'low', 'high', 'max'],
    })

    const disabledSpec = buildSessionProviderLaunch({
      harnessId: 'deepseek',
      provider,
      binding: { providerId: 'ds-relay', mainModel: 'plain-chat' },
      protocol: 'chat',
      model: 'plain-chat',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-ds-relay',
    })
    expect(disabledSpec.effortLevels).toEqual([])

    // Pre-start menu resolution matches launch effortLevels across every model metadata state.
    for (const modelId of [
      'reasoning-explicit',
      'reasoning-default',
      'reasoning-unknown',
      'reasoning-off-only',
      'plain-chat',
      'manual-unknown',
    ]) {
      const shown = resolveProviderEffortOption({
        harnessId: 'deepseek',
        providerView: { providerId: 'ds-relay', protocol: 'chat', model: modelId },
        providerRecord: provider,
        knownLevels: undefined,
        fallbackOption: undefined,
        pickedValue: undefined,
      })
      const launched = buildSessionProviderLaunch({
        harnessId: 'deepseek',
        provider,
        binding: { providerId: 'ds-relay', mainModel: modelId },
        protocol: 'chat',
        model: modelId,
        baseUrl: 'https://relay.example.com/v1',
        apiKey: 'sk-ds-relay',
      })
      expect(shown?.choices.map((choice) => choice.value) ?? []).toEqual(launched.effortLevels)
    }
  })
})

describe('buildSessionProviderLaunch on plain ACP harnesses', () => {
  const binding = { providerId: 'deepseek', mainModel: 'deepseek-chat' }

  it('builds the launch from the provider, its key, headers and model', () => {
    const spec = buildSessionProviderLaunch({
      harnessId: 'goose',
      provider: makeProvider({ headers: { 'X-Tenant': 'acme' } }),
      binding,
      protocol: 'chat',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-secret',
    })

    expect(spec.env).toMatchObject({
      GOOSE_PROVIDER: 'openai',
      GOOSE_MODEL: 'deepseek-chat',
      OPENAI_HOST: 'https://api.deepseek.com',
      OPENAI_BASE_PATH: 'v1/chat/completions',
      OPENAI_API_KEY: 'sk-ds-secret',
      OPENAI_CUSTOM_HEADERS: 'X-Tenant=acme',
    })
    expect(spec.args).toBeUndefined()
    expect(spec.files).toBeUndefined()
  })

  it('preserves query parameters in validateBaseUrl and session launches for Junie and Goose', () => {
    const queryUrl = 'https://example.org/proxy/v1?api-version=2025-01-01'
    expect(validateBaseUrl(queryUrl)).toBe(queryUrl)
    expect(validateBaseUrl('https://example.org/proxy/v1/?api-version=2025-01-01')).toBe(queryUrl)
    expect(validateBaseUrl('https://example.org/proxy/v1?scope=a/')).toBe(
      'https://example.org/proxy/v1?scope=a/',
    )

    const provider = makeProvider({
      endpoints: { chat: queryUrl },
      authKind: 'none',
      headers: {},
    })

    const junieSpec = buildSessionProviderLaunch({
      harnessId: 'junie',
      provider,
      binding: { providerId: provider.id, mainModel: 'demo' },
      protocol: 'chat',
      model: 'demo',
      baseUrl: queryUrl,
      apiKey: null,
    })
    const junieProfile = JSON.parse(junieSpec.files?.['models/kettu.json'] ?? '{}') as {
      baseUrl?: string
    }
    expect(junieProfile.baseUrl).toBe(
      'https://example.org/proxy/v1/chat/completions?api-version=2025-01-01',
    )

    const gooseSpec = buildSessionProviderLaunch({
      harnessId: 'goose',
      provider,
      binding: { providerId: provider.id, mainModel: 'demo' },
      protocol: 'chat',
      model: 'demo',
      baseUrl: queryUrl,
      apiKey: null,
    })
    expect(gooseSpec.env.OPENAI_HOST).toBe('https://example.org')
    expect(gooseSpec.env.OPENAI_BASE_PATH).toBe('proxy/v1/chat/completions?api-version=2025-01-01')
  })

  it('hands over the files of a harness that reads its endpoint from one', () => {
    const spec = buildSessionProviderLaunch({
      harnessId: 'codewhale',
      provider: makeProvider(),
      binding,
      protocol: 'chat',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-ds-secret',
    })

    expect(Object.keys(spec.files ?? {})).toEqual(['config.toml'])
    expect(JSON.stringify(spec.files)).not.toContain('sk-ds-secret')
    expect(spec.env.KETTU_PROVIDER_KEY).toBe('sk-ds-secret')
  })

  it('lists the effort levels of a model that reasons for the harness that has them', () => {
    const provider = makeProvider({
      models: [
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
          reasoning: true,
        },
      ],
    })
    const launch = (harnessId: HarnessId) =>
      buildSessionProviderLaunch({
        harnessId,
        provider,
        binding: { providerId: 'deepseek', mainModel: 'deepseek-reasoner' },
        protocol: 'chat',
        model: 'deepseek-reasoner',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds-secret',
      })

    expect(launch('dirac').effortLevels).toEqual(['low', 'medium', 'high'])
    expect(launch('sigit').effortLevels).toBeUndefined()
  })

  it('adds nothing for a harness that takes no provider', () => {
    expect(
      buildSessionProviderLaunch({
        harnessId: 'kiro',
        provider: makeProvider(),
        binding,
        protocol: 'chat',
        model: 'deepseek-chat',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds-secret',
      }),
    ).toEqual({ env: {} })
  })
})

describe('buildSessionProviderLaunch on Kilo Code', () => {
  const secret = 'sk-kilo-secret'
  const binding = { providerId: 'deepseek', mainModel: 'deepseek-chat' }

  function kilo(
    protocol: 'anthropic' | 'chat' | 'responses',
    provider: ModelProvider = makeProvider(),
    apiKey: string | null = secret,
  ) {
    const spec = buildSessionProviderLaunch({
      harnessId: 'kilo',
      provider,
      binding,
      protocol,
      model: 'deepseek-chat',
      baseUrl: provider.endpoints[protocol]!,
      apiKey,
    })
    const content = JSON.parse(spec.env.KILO_CONFIG_CONTENT!) as {
      provider: Record<string, { npm: string; options: Record<string, unknown> }>
      model: string
      enabled_providers: string[]
    }
    const [key] = Object.keys(content.provider)
    return { spec, content, key: key!, entry: content.provider[key!]! }
  }

  it('makes the provider and its model the whole of the session, with the key only in the environment', () => {
    const { spec, content, key, entry } = kilo('chat')

    expect(key).toBe('kettu_deepseek')
    expect(content.model).toBe('kettu_deepseek/deepseek-chat')
    expect(content.enabled_providers).toEqual(['kettu_deepseek'])
    expect(entry.npm).toBe('@ai-sdk/openai-compatible')
    expect(entry.options).toMatchObject({
      baseURL: 'https://api.deepseek.com/v1',
      apiKey: '{env:KETTU_PROVIDER_KEY}',
    })
    expect(spec.env.KETTU_PROVIDER_KEY).toBe(secret)
    expect(spec.env.KILO_CONFIG_CONTENT).not.toContain(secret)
    expect(spec.env).toMatchObject({ KILO_TELEMETRY_LEVEL: 'off', KILO_DISABLE_MODELS_FETCH: '1' })
    expect(spec.args).toBeUndefined()
    expect(spec.files).toBeUndefined()
  })

  it('sends Anthropic bearer auth alone, and x-api-key as the key of its SDK', () => {
    const bearer = kilo('anthropic').entry.options
    expect(bearer.authToken).toBe('{env:KETTU_PROVIDER_KEY}')
    expect(bearer.apiKey).toBeUndefined()
    expect(bearer.baseURL).toBe('https://api.deepseek.com/anthropic/v1')

    const keyed = kilo('anthropic', makeProvider({ authKind: 'x-api-key' })).entry.options
    expect(keyed.apiKey).toBe('{env:KETTU_PROVIDER_KEY}')
    expect(keyed.authToken).toBeUndefined()
  })

  it('sends x-api-key on the OpenAI protocols as a header that names the variable', () => {
    const { spec, entry } = kilo(
      'responses',
      makeProvider({ authKind: 'x-api-key', headers: { 'X-Tenant': 'acme' } }),
    )

    expect(entry.npm).toBe('@ai-sdk/openai')
    expect(entry.options.apiKey).toBeUndefined()
    expect(entry.options.headers).toEqual({
      'X-Tenant': 'acme',
      'x-api-key': '{env:KETTU_PROVIDER_KEY}',
    })
    expect(spec.env.KILO_CONFIG_CONTENT).not.toContain(secret)
  })

  it('gives a keyless endpoint no key, except the placeholder Anthropic requires', () => {
    const none = makeProvider({ authKind: 'none', isLocal: true })
    const chat = kilo('chat', none, null)
    expect(chat.entry.options.apiKey).toBeUndefined()
    expect(chat.spec.env.KETTU_PROVIDER_KEY).toBeUndefined()
    expect(kilo('anthropic', none, null).entry.options.apiKey).toBe('local-no-key')
  })

  it('lists its reasoning efforts as the variants of a model that reasons', () => {
    const provider = makeProvider({
      models: [
        {
          id: 'deepseek-chat',
          name: 'DeepSeek Chat',
          contextWindow: 128_000,
          price: null,
          enabled: true,
          source: 'preset',
          reasoning: true,
        },
      ],
    })
    const { spec, entry } = kilo('chat', provider)
    const models = entry as unknown as { models: Record<string, { variants?: object }> }

    expect(Object.keys(models.models['deepseek-chat']!.variants ?? {})).toEqual([
      'low',
      'medium',
      'high',
      'max',
    ])
    expect(spec.effortLevels).toEqual(['low', 'medium', 'high', 'max'])
  })

  it('gives a model with a context window the output limit that Kilo needs to keep it', () => {
    const model = (id: string, contextWindow: number) => ({
      id,
      name: id,
      contextWindow,
      price: null,
      enabled: true,
      source: 'preset' as const,
    })
    const provider = makeProvider({
      models: [model('deepseek-chat', 128_000), model('small', 8_000)],
    })
    const { entry } = kilo('chat', provider)
    const { models } = entry as unknown as { models: Record<string, { limit?: object }> }

    expect(models['deepseek-chat']!.limit).toEqual({ context: 128_000, output: 32_000 })
    expect(models.small!.limit).toEqual({ context: 8_000, output: 4_000 })
  })

  it('has no direct Gemini endpoint', () => {
    expect(() =>
      buildSessionProviderLaunch({
        harnessId: 'kilo',
        provider: makeProvider(),
        binding,
        protocol: 'gemini',
        model: 'deepseek-chat',
        baseUrl: 'https://generativelanguage.example.com/v1beta',
        apiKey: secret,
      }),
    ).toThrow('cannot use')
  })
})

describe('buildSessionProviderLaunch on OMP', () => {
  const secret = 'sk-omp-secret'
  const binding = { providerId: 'deepseek', mainModel: 'deepseek-chat' }

  function omp(
    protocol: 'anthropic' | 'chat' | 'responses' | 'gemini',
    provider: ModelProvider = makeProvider(),
    apiKey: string | null = secret,
    baseUrl: string = provider.endpoints[protocol]!,
  ) {
    const spec = buildSessionProviderLaunch({
      harnessId: 'omp',
      provider,
      binding,
      protocol,
      model: 'deepseek-chat',
      baseUrl,
      apiKey,
    })
    const [payload] = JSON.parse(spec.env.KETTU_MODEL_PROVIDERS!) as {
      providerKey: string
      baseUrl: string
      apiKey: string
      api: string
      headers?: Record<string, string>
      models: { id: string }[]
    }[]
    return { spec, payload: payload! }
  }

  it('registers the provider through an extension of the run and picks its model by flag', () => {
    const { spec, payload } = omp('chat')

    expect(payload).toMatchObject({
      providerKey: 'kettu_deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      api: 'openai-completions',
    })
    expect(payload.models.map((model) => model.id)).toEqual(['deepseek-chat'])
    expect(spec.argsBefore).toEqual([
      '--model',
      'kettu_deepseek/deepseek-chat',
      '-e',
      '<kettu-private-dir>/kettu-provider.mjs',
    ])
    expect(Object.keys(spec.files ?? {})).toEqual(['kettu-provider.mjs'])
    expect(spec.files?.['kettu-provider.mjs']).toContain('registerProvider')
  })

  it('names the key by its variable, which the harness resolves, so it is in no argument or file', () => {
    const { spec, payload } = omp('responses')

    expect(payload.apiKey).toBe('KETTU_PROVIDER_KEY')
    expect(spec.env.KETTU_PROVIDER_KEY).toBe(secret)
    expect(spec.env.KETTU_MODEL_PROVIDERS).not.toContain(secret)
    expect(JSON.stringify(spec.argsBefore)).not.toContain(secret)
    expect(JSON.stringify(spec.files)).not.toContain(secret)
  })

  it('adds x-api-key beside the bearer key by variable name, and sends a keyless endpoint a placeholder', () => {
    const keyed = omp(
      'anthropic',
      makeProvider({ authKind: 'x-api-key', headers: { 'X-Tenant': 'acme' } }),
    )
    expect(keyed.payload.api).toBe('anthropic-messages')
    expect(keyed.payload.headers).toEqual({ 'X-Tenant': 'acme', 'x-api-key': 'KETTU_PROVIDER_KEY' })

    const none = omp('chat', makeProvider({ authKind: 'none', isLocal: true }), null)
    expect(none.payload.headers).toBeUndefined()
    expect(none.spec.env.KETTU_PROVIDER_KEY).toBe('local-no-key')
  })

  it('gives a Gemini endpoint its version as part of the base', () => {
    const provider = makeProvider({
      endpoints: { gemini: 'https://generativelanguage.example.com' },
    })
    const { payload } = omp('gemini', provider)
    expect(payload.api).toBe('google-generative-ai')
    expect(payload.baseUrl).toBe('https://generativelanguage.example.com/v1beta')
  })

  it('strips a redundant kettu_<slug>/ prefix from the model so --model is never double-prefixed (#13482)', () => {
    const provider = makeProvider({
      id: 'magpie-1234',
      name: 'Magpie',
      models: [
        {
          id: 'auto/deepseek-flash',
          name: 'DeepSeek Flash',
          contextWindow: null,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
    })
    const spec = buildSessionProviderLaunch({
      harnessId: 'omp',
      provider,
      binding: { providerId: provider.id, mainModel: 'auto/deepseek-flash' },
      protocol: 'chat',
      model: 'kettu_magpie-1234/auto/deepseek-flash',
      baseUrl: 'https://magpie.example.com/v1',
      apiKey: secret,
    })
    expect(spec.argsBefore?.slice(0, 2)).toEqual([
      '--model',
      'kettu_magpie-1234/auto/deepseek-flash',
    ])
    const [payload] = JSON.parse(spec.env.KETTU_MODEL_PROVIDERS!) as { model: string }[]
    expect(payload!.model).toBe('auto/deepseek-flash')
  })
})

describe('buildSessionProviderLaunch on Hermes (#8383)', () => {
  it('writes discover_models: false and per-model reasoning_efforts from Kettu model metadata', () => {
    const provider = makeProvider({
      id: 'gemini',
      name: 'Google Gemini',
      endpoints: { chat: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      models: [
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'gemini-helium',
          name: 'Gemini Helium',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'high', 'max'],
          price: null,
          enabled: true,
          source: 'preset',
        },
        {
          id: 'plain-chat',
          name: 'Plain Chat',
          contextWindow: 128_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'disabled-model',
          name: 'Disabled',
          contextWindow: 128_000,
          reasoning: true,
          price: null,
          enabled: false,
          source: 'custom',
        },
      ],
    })
    const spec = buildSessionProviderLaunch({
      harnessId: 'hermes',
      provider,
      binding: { providerId: 'gemini' },
      protocol: 'chat',
      model: 'gemini-4-hydrogen',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'sk-gemini-secret',
      user: { home: '/home/user', env: {}, platform: 'linux', configDir: null },
    })
    expect(spec.effortLevels).toEqual(['low', 'medium', 'high'])
    const overlay = spec.mirrors![0]!.overlay['config.yaml'] as (current: string | null) => string
    const yaml = overlay(null)
    expect(yaml).toContain('discover_models: false')
    expect(yaml).toContain('gemini-4-hydrogen:')
    expect(yaml).toContain('gemini-helium:')
    expect(yaml).toContain('plain-chat:')
    expect(yaml).not.toContain('disabled-model')
    expect(yaml).toMatch(
      /gemini-4-hydrogen:\s*\n\s*reasoning_efforts:\s*\n\s*- low\s*\n\s*- medium\s*\n\s*- high/,
    )
    expect(yaml).toMatch(
      /gemini-helium:\s*\n\s*reasoning_efforts:\s*\n\s*- low\s*\n\s*- high\s*\n\s*- max/,
    )
    expect(yaml).toMatch(/plain-chat:\s*\n\s*reasoning_efforts:\s*\n\s*- none/)
  })
})

describe('buildSessionProviderLaunch on Antigravity (#8546)', () => {
  it('expands catalog thinking variants per model metadata while keeping disabled and non-catalog models bare', () => {
    const provider = makeProvider({
      id: 'relay',
      name: 'Custom Relay',
      endpoints: { gemini: 'https://relay.example.com/v1beta' },
      models: [
        {
          id: 'gemini-4-neon',
          name: 'Gemini 4 Neon',
          contextWindow: 1_000_000,
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          contextWindow: 1_000_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gpt-5.2',
          name: 'GPT-5.2',
          contextWindow: 400_000,
          reasoning: true,
          reasoningLevels: ['low', 'medium', 'high'],
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'gemini-4-argon',
          name: 'Disabled Argon',
          contextWindow: 1_000_000,
          reasoning: true,
          price: null,
          enabled: false,
          source: 'custom',
        },
      ],
    })
    const spec = buildSessionProviderLaunch({
      harnessId: 'antigravity',
      provider,
      binding: { providerId: 'relay' },
      protocol: 'gemini',
      model: 'gemini-4-neon',
      baseUrl: 'https://relay.example.com/v1beta',
      apiKey: 'sk-relay-secret',
      user: { home: '/Users/me', env: {}, platform: 'darwin', configDir: null },
    })
    expect(spec.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(spec.acpModel).toBe('gemini-4-neon')
    expect(spec.env.AGY_LLM_GATEWAY_MODELS).toBe(
      [
        'gemini-4-neon-medium',
        'gemini-4-neon-low',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
        'gemini-4-carbon-medium',
        'gemini-4-carbon-low',
        'gemini-4-carbon-high',
        'gemini-4-hydrogen',
        'gpt-5.2',
      ].join(','),
    )
    expect(spec.env.AGY_LLM_GATEWAY_TIER_PRO).toBe('gemini-4-neon-medium')
    expect(spec.env.AGY_LLM_GATEWAY_TIER_FLASH).toBe('gemini-4-neon-medium')
    expect(spec.env.AGY_LLM_GATEWAY_TIER_FLASH_LITE).toBe('gemini-4-neon-medium')
  })

  it("expands an ad-hoc binding mainModel when it matches agy's catalog even if absent from provider.models", () => {
    const provider = makeProvider({
      id: 'relay',
      name: 'Custom Relay',
      endpoints: { gemini: 'https://relay.example.com/v1beta' },
      models: [],
    })
    const spec = buildSessionProviderLaunch({
      harnessId: 'antigravity',
      provider,
      binding: { providerId: 'relay', mainModel: 'gemini-4-neon' },
      protocol: 'gemini',
      model: 'gemini-4-neon',
      baseUrl: 'https://relay.example.com/v1beta',
      apiKey: 'sk-relay-secret',
      user: { home: '/Users/me', env: {}, platform: 'darwin', configDir: null },
    })
    expect(spec.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(spec.env.AGY_LLM_GATEWAY_MODELS).toBe(
      'gemini-4-neon-medium,gemini-4-neon-low,gemini-4-neon-high,gemini-4-neon-xhigh',
    )
    expect(spec.env.AGY_LLM_GATEWAY_TIER_PRO).toBe('gemini-4-neon-medium')
    expect(spec.acpModel).toBe('gemini-4-neon')
  })
})

describe('Claude models on the Anthropic protocol of Pi', () => {
  const claudeProvider = (ids: readonly string[]) =>
    makeProvider({
      id: 'relay',
      name: 'Relay',
      endpoints: { anthropic: 'https://relay.example.com' },
      models: ids.map((id) => ({
        id,
        contextWindow: 200_000,
        price: null,
        enabled: true,
        source: 'custom' as const,
      })),
    })
  const launch = (
    harnessId: HarnessId,
    ids: readonly string[],
    protocol: 'anthropic' | 'chat' = 'anthropic',
    extra: Partial<Parameters<typeof buildSessionProviderLaunch>[0]> = {},
  ) =>
    buildSessionProviderLaunch({
      harnessId,
      provider: claudeProvider(ids),
      binding: { providerId: 'relay' },
      protocol,
      model: ids[0]!,
      baseUrl: 'https://relay.example.com',
      apiKey: 'sk-relay',
      ...extra,
    })
  const fieldsOf = (id: string) => {
    const entry = launch('pi', [id]).piProvider!.models[0]!
    return { compat: entry.compat, map: entry.thinkingLevelMap }
  }

  const adaptive = { forceAdaptiveThinking: true }
  const noTemperature = { ...adaptive, supportsTemperature: false }

  it.each([
    ['claude-opus-4-6', adaptive, { max: 'max' }],
    ['anthropic/claude-sonnet-4.6', adaptive, { max: 'max' }],
    ['us.anthropic.claude-opus-4-6-v1', adaptive, { max: 'max' }],
    ['claude-4.6-opus', adaptive, { max: 'max' }],
    ['claude-opus-4-7', noTemperature, { xhigh: 'xhigh', max: 'max' }],
    ['claude-opus-4-8-20260401', noTemperature, { xhigh: 'xhigh', max: 'max' }],
    ['claude-opus-5', noTemperature, { xhigh: 'xhigh', max: 'max' }],
    ['claude-sonnet-5-20260601', noTemperature, { xhigh: 'xhigh', max: 'max' }],
    ['claude-haiku-5-5', noTemperature, { xhigh: 'xhigh', max: 'max' }],
    ['claude-opus-5-6', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
    ['aws-claude-sonnet-5-5[1m]', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
    ['Anthropic/Claude-Fable-5.2-fast', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
    ['~anthropic/claude-opus-latest', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
    ['claude-sonnet-6', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
    ['claude-newfamily-7-1', noTemperature, { off: null, xhigh: 'xhigh', max: 'max' }],
  ])('marks %s as an adaptive thinking model', (id, compat, map) => {
    expect(fieldsOf(id)).toEqual({ compat, map })
  })

  it.each([
    'claude-haiku-4-5-20251001',
    'claude-opus-4-5',
    'claude-opus-4-1-20250805',
    'claude-sonnet-4-20250514',
    'anthropic.claude-opus-4-20250514-v1:0',
    'claude-3-7-sonnet-20250219',
    'anthropic/claude-3.5-sonnet',
    'claude-3-opus-latest',
    'claude-2.1',
    'claude-instant-1.2',
    'deepseek-v4.1',
    'gpt-6',
    'qwen3.5-27b-claude-4.6-opus',
    'gemma-claude-opus-4.6-distilled',
    'notclaude-opus-5',
  ])('adds nothing to %s', (id) => {
    expect(fieldsOf(id)).toEqual({ compat: undefined, map: undefined })
  })

  it('offers the levels of the entry, and keeps those the user listed', () => {
    expect(launch('pi', ['claude-opus-5-6']).effortLevels).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    const provider = claudeProvider(['claude-opus-5-6'])
    provider.models[0]!.reasoningLevels = ['low', 'high']
    const listed = launch('pi', ['claude-opus-5-6'], 'anthropic', { provider })
    expect(listed.effortLevels).toEqual(['low', 'high'])
    expect(listed.piProvider?.models[0]).toMatchObject({
      compat: noTemperature,
      thinkingLevelMap: { off: null, minimal: null, medium: null },
    })
  })

  it.each(['claude-opus-5-6', 'claude-opus-4-6', 'claude-haiku-4-5', 'deepseek-v4.1'])(
    'starts %s with the levels New session shows for it',
    (id) => {
      for (const protocol of ['anthropic', 'chat'] as const) {
        const record = { ...claudeProvider([id]), endpoints: { [protocol]: 'https://relay.test' } }
        const shown = resolveProviderEffortOption({
          harnessId: 'pi',
          providerView: { providerId: 'relay', model: id },
          providerRecord: record,
          knownLevels: undefined,
          fallbackOption: undefined,
          pickedValue: undefined,
        })
        expect(shown?.choices.map((choice) => choice.value)).toEqual(
          launch('pi', [id], protocol).effortLevels,
        )
      }
    },
  )

  it('adds nothing on another protocol, and the same fields to the provider extension', () => {
    expect(launch('pi', ['claude-opus-5-6'], 'chat').piProvider?.models[0]).not.toHaveProperty(
      'compat',
    )
    const [extension] = JSON.parse(
      launch('omp', ['claude-opus-5-6']).env.KETTU_MODEL_PROVIDERS!,
    ) as { models: unknown[] }[]
    expect(extension!.models).toEqual(launch('pi', ['claude-opus-5-6']).piProvider!.models)
  })

  it('names the levels the user listed to OMP in its own field, and never to Pi', () => {
    const modelOf = (
      harnessId: 'omp' | 'pi',
      fields: Partial<ModelProvider['models'][number]> = {},
    ): Record<string, unknown> => {
      const provider = claudeProvider(['house-model'])
      Object.assign(provider.models[0]!, fields)
      const spec = launch(harnessId, ['house-model'], 'chat', { provider })
      if (harnessId === 'pi') return { ...spec.piProvider!.models[0] }
      const [payload] = JSON.parse(spec.env.KETTU_MODEL_PROVIDERS!) as {
        models: Record<string, unknown>[]
      }[]
      return payload!.models[0]!
    }
    const listed = { reasoningLevels: ['none', 'low', 'xhigh', 'max'] as ModelReasoningLevel[] }
    expect(modelOf('omp', listed).thinking).toEqual({ efforts: ['low', 'xhigh', 'max'] })
    expect(modelOf('pi', listed)).not.toHaveProperty('thinking')
    expect(modelOf('omp')).toEqual(modelOf('pi'))
    expect(modelOf('omp', { ...listed, reasoning: false })).not.toHaveProperty('thinking')
    // OMP takes no empty list.
    expect(modelOf('omp', { reasoningLevels: ['none'] })).not.toHaveProperty('thinking')
  })

  it("keeps the user's own compat field by field in models.json and in sessions", async () => {
    const root = await makeTempDir()
    const ids = ['claude-opus-5-6', 'claude-sonnet-5-6', 'house-model']
    const ctx = { agentId: 'pi', harnessId: 'pi', env: {}, platform: 'linux', home: root } as const
    const file = terminalConfigPath(ctx)!
    const write = (protocol: 'anthropic' | 'chat' = 'anthropic') =>
      writeTerminalProviderConfig({
        ...ctx,
        provider: claudeProvider(ids),
        binding: { providerId: 'relay', mainModel: ids[0]! },
        protocol,
        baseUrl: 'https://relay.example.com',
        token: 'sk-relay',
        backups: makeBackups(root),
      })
    const read = async () =>
      JSON.parse(await readFile(file, 'utf8')).providers.kettu_relay as {
        compat?: unknown
        modelOverrides?: unknown
        models: { id: string; compat?: Record<string, unknown> }[]
      }

    await write()
    const first = await read()
    expect(first.models.map((m) => m.compat)).toEqual([noTemperature, noTemperature, undefined])

    first.compat = { supportsTemperature: true }
    first.modelOverrides = { 'house-model': { compat: { allowEmptySignature: true } } }
    first.models[0]!.compat = { ...noTemperature, forceAdaptiveThinking: false }
    first.models[2]!.compat = { forceAdaptiveThinking: true }
    await writeFile(file, JSON.stringify({ providers: { kettu_relay: first } }))

    await write()
    const second = await read()
    expect(second.compat).toEqual({ supportsTemperature: true })
    expect(second.modelOverrides).toEqual(first.modelOverrides)
    expect(second.models.map((m) => m.compat)).toEqual([
      { forceAdaptiveThinking: false },
      { forceAdaptiveThinking: true },
      { forceAdaptiveThinking: true },
    ])

    const piUserCompat = await readPiUserCompat(ctx, 'relay')
    const session = launch('pi', ids, 'anthropic', { piUserCompat })
    expect(session.piProvider?.models.map((m) => m.compat)).toEqual([
      { forceAdaptiveThinking: false, supportsTemperature: true },
      { forceAdaptiveThinking: true, supportsTemperature: true },
      { forceAdaptiveThinking: true, supportsTemperature: true },
    ])

    // Kettu's own fields leave with the protocol that needed them; the user's stay.
    await write('chat')
    expect((await read()).models.map((m) => m.compat)).toEqual([
      { forceAdaptiveThinking: false },
      undefined,
      { forceAdaptiveThinking: true },
    ])
    await writeFile(file, '{ broken')
    expect(await readPiUserCompat(ctx, 'relay')).toBeUndefined()
  })
})

describe('Factory Droid customModels discovery', () => {
  it('discovers and groups customModels, preserves path case, and extracts header-only credentials', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    await writeFile(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify(
        {
          customModels: [
            {
              id: 'custom:relay-a',
              model: 'grok-4.20',
              displayName: 'Grok 4.20',
              baseUrl: 'https://relay.example.com/v1/',
              apiKey: '${DROID_RELAY_KEY}',
              provider: 'openai',
              maxContextLimit: 200_000,
              extraArgs: { reasoning: { effort: 'high' } },
            },
            {
              id: 'custom:relay-b',
              model: 'gpt-5.2-codex',
              displayName: 'GPT-5.2 Codex',
              baseUrl: 'https://RELAY.EXAMPLE.COM/v1',
              apiKey: '${DROID_RELAY_KEY}',
              provider: 'openai',
              maxContextLimit: 400_000,
            },
            {
              id: 'custom:case-route',
              model: 'tenant-model',
              displayName: 'Tenant Route',
              baseUrl: 'https://relay.example.com/V1',
              apiKey: '${DROID_RELAY_KEY}',
              provider: 'openai',
            },
            {
              id: 'custom:header-only',
              model: 'claude-sonnet-4-6',
              displayName: 'Claude Sonnet 4.6',
              baseUrl: 'https://hdr-proxy.example.com',
              provider: 'anthropic',
              extraHeaders: {
                Authorization: 'Bearer sk-header-only-9876',
                'X-Proxy-Source': 'local',
              },
            },
            {
              id: 'custom:official-factory',
              model: 'factory-internal',
              baseUrl: 'https://api.factory.ai/v1',
              apiKey: 'fk-official-0000',
              provider: 'openai',
            },
            {
              id: 'custom:kettu-1234abcd',
              model: 'ephemeral',
              baseUrl: 'https://temp.example.com/v1',
              apiKey: 'sk-temp-0000',
              provider: 'generic-chat-completion-api',
            },
          ],
          sessionDefaultSettings: {
            model: 'custom:relay-b',
          },
        },
        null,
        2,
      ),
      'utf8',
    )

    const ctx = {
      agentId: 'droid' as const,
      harnessId: 'droid' as const,
      env: { DROID_RELAY_KEY: 'sk-env-relay-4321' },
      platform: process.platform as 'win32' | 'darwin' | 'linux',
      home: root,
    }
    expect(terminalConfigPath(ctx)).toBeNull()

    const scanned = await scanDiscoveredProvidersWithSecrets({
      ...ctx,
      presets: [],
      existingProviders: [],
    })
    expect(scanned).toHaveLength(3)

    const relay = scanned[0]!
    expect(relay.key).toBe('sk-env-relay-4321')
    expect(relay.discovered).toMatchObject({
      id: 'droid:custom:relay-a',
      protocol: 'responses',
      baseUrl: 'https://relay.example.com/v1',
      authKind: 'bearer',
      keyFound: true,
      keyLast4: '4321',
      isLocal: false,
      model: 'gpt-5.2-codex',
      contextWindow: 400_000,
    })
    expect(relay.models).toEqual([
      {
        id: 'gpt-5.2-codex',
        name: 'GPT-5.2 Codex',
        contextWindow: 400_000,
        protocols: ['responses'],
      },
      {
        id: 'grok-4.20',
        name: 'Grok 4.20',
        contextWindow: 200_000,
        reasoning: true,
        protocols: ['responses'],
      },
    ])

    // Distinct path case `/V1` stays in its own discovered group instead of merging into `/v1`.
    expect(scanned[1]?.discovered).toMatchObject({
      id: 'droid:custom:case-route',
      baseUrl: 'https://relay.example.com/V1',
      model: 'tenant-model',
    })

    // Header-only Bearer credential is extracted into `key` so the imported provider launches cleanly.
    const headerOnly = scanned[2]!
    expect(headerOnly.key).toBe('sk-header-only-9876')
    expect(headerOnly.discovered).toMatchObject({
      id: 'droid:custom:header-only',
      protocol: 'anthropic',
      baseUrl: 'https://hdr-proxy.example.com',
      authKind: 'bearer',
      keyFound: true,
      keyLast4: '9876',
      headers: { 'X-Proxy-Source': 'local' },
      model: 'claude-sonnet-4-6',
    })
    expect(headerOnly.discovered.headers).toEqual({ 'X-Proxy-Source': 'local' })
  })

  it('tracks original customModels rawIndex and rejects embedded URL credentials or unsupported auth headers without leaking secrets', async () => {
    const root = await makeTempDir()
    const factoryDir = path.join(root, '.factory')
    await mkdir(factoryDir, { recursive: true })
    await writeFile(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify({
        customModels: [
          {
            id: 'custom:disabled-0',
            model: 'skip-me',
            enabled: false,
            baseUrl: 'https://disabled.example.com/v1',
          },
          {
            id: 'custom:url-creds-1',
            model: 'leak-attempt',
            baseUrl: 'https://admin:super%ZZsecret999@evil.example.com/v1',
            apiKey: 'sk-ignored-0000',
            provider: 'openai',
          },
          {
            id: 'custom:query-creds-2',
            model: 'query-leak',
            baseUrl: 'https://query.example.com/v1?api_key=qs-secret-7777',
            provider: 'openai',
          },
          {
            id: 'custom:basic-auth-3',
            model: 'basic-only',
            baseUrl: 'https://basic.example.com/v1',
            provider: 'openai',
            extraHeaders: {
              Authorization: 'Basic dXNlcjpwYXNz',
            },
          },
          {
            id: 'custom:bare-auth-4',
            model: 'bare-token',
            baseUrl: 'https://bare.example.com/v1',
            provider: 'openai',
            extraHeaders: {
              Authorization: 'dummy-token',
            },
          },
          {
            id: 'custom:dual-header-5',
            model: 'dual-header',
            baseUrl: 'https://dual.example.com/v1',
            provider: 'openai',
            extraHeaders: {
              Authorization: 'Bearer sk-primary-1111',
              'x-api-key': 'sk-secondary-2222',
            },
          },
          {
            id: 'custom:cookie-only-6',
            model: 'cookie-only',
            baseUrl: 'https://cookie.example.com/v1',
            provider: 'openai',
            extraHeaders: {
              Cookie: 'sid=cookie-only-secret',
            },
          },
          {
            id: 'custom:valid-7',
            model: 'qwen-max',
            index: 0,
            authMode: 'x-api-key',
            baseUrl: 'https://safe.example.com/v1',
            apiKey: 'sk-safe-5555',
            provider: 'generic-chat-completion-api',
            extraHeaders: {
              'x-api-key': 'sk-safe-5555',
              'X-Custom-Tag': 'team-a',
              'X-Env-Ref': '${SHOULD_NOT_EXPAND_SECRET}',
            },
          },
          {
            id: 'custom:bearer-env-8',
            model: 'claude-proxy',
            baseUrl: 'https://bearer-env.example.com',
            provider: 'anthropic',
            extraHeaders: {
              Authorization: 'Bearer ${HDR_BEARER_ENV_KEY}',
              'X-Trace-Mode': 'enabled',
            },
          },
          {
            id: 'custom:apikey-plus-basic-9',
            model: 'conflict-auth',
            baseUrl: 'https://conflict.example.com/v1',
            apiKey: 'sk-valid-key-0000',
            provider: 'openai',
            extraHeaders: {
              Authorization: 'Basic dXNlcjpwYXNz',
            },
          },
          {
            id: 'custom:dual-unresolved-10',
            model: 'dual-unset',
            baseUrl: 'https://dual-unset.example.com/v1',
            provider: 'openai',
            extraHeaders: {
              Authorization: 'Bearer ${UNSET_BEARER_A}',
              'x-api-key': '${UNSET_XAPI_B}',
            },
          },
          {
            id: 'custom:unset-anthropic-11',
            model: 'claude-unset',
            baseUrl: 'https://unset-anthropic.example.com',
            apiKey: '${UNSET_ANTHROPIC_ENV_KEY}',
            provider: 'anthropic',
          },
          {
            id: 'custom:dual-auth-cookie-12',
            model: 'dual-cookie',
            baseUrl: 'https://dual-cookie.example.com/v1',
            apiKey: 'sk-primary-5555',
            provider: 'generic-chat-completion-api',
            extraHeaders: {
              Authorization: 'Bearer sk-duplicate-header-secret',
              Cookie: 'sid=cookie-secret',
            },
          },
        ],
      }),
      'utf8',
    )

    const scanned = await scanDiscoveredProvidersWithSecrets({
      agentId: 'droid',
      harnessId: 'droid',
      env: {
        SHOULD_NOT_EXPAND_SECRET: 'expanded-custom-header-secret-0000',
        HDR_BEARER_ENV_KEY: 'sk-hdr-bearer-env-8888',
      },
      platform: process.platform as 'win32' | 'darwin' | 'linux',
      home: root,
      presets: [],
      existingProviders: [],
    })

    expect(scanned).toHaveLength(3)
    const item = scanned[0]!
    expect(item.discovered.authKind).toBe('x-api-key')
    expect(item.discovered.endpointField).toBe('customModels[7].baseUrl')
    expect(item.discovered.modelField).toBe('customModels[7].model')
    expect(item.discovered.keyField).toBe('customModels[7].apiKey')
    expect(item.discovered.headers).toEqual({
      'X-Custom-Tag': 'team-a',
      'X-Env-Ref': '${SHOULD_NOT_EXPAND_SECRET}',
    })
    const serialized = JSON.stringify(scanned.map((s) => s.discovered))
    expect(serialized).not.toContain('super%ZZsecret999')
    expect(serialized).not.toContain('qs-secret-7777')
    expect(serialized).not.toContain('sk-duplicate-header-secret')
    expect(serialized).not.toContain('cookie-secret')
    expect(serialized).not.toContain('expanded-custom-header-secret-0000')
    expect(serialized).not.toContain('sk-hdr-bearer-env-8888')

    const bearerEnv = scanned[1]!
    expect(bearerEnv.key).toBe('sk-hdr-bearer-env-8888')
    expect(bearerEnv.discovered.authKind).toBe('bearer')
    expect(bearerEnv.discovered.headers).toEqual({ 'X-Trace-Mode': 'enabled' })

    const unsetAnthropic = scanned[2]!
    expect(unsetAnthropic.key).toBeNull()
    expect(unsetAnthropic.discovered.authKind).toBe('x-api-key')
    expect(unsetAnthropic.discovered.keyFound).toBe(false)
    expect(unsetAnthropic.discovered.keyField).toBe(
      'UNSET_ANTHROPIC_ENV_KEY (customModels[11].apiKey)',
    )

    // Repeated `model` names without `id` across distinct endpoints reach discovery with distinct IDs.
    await writeFile(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify({
        customModels: [
          {
            model: 'qwen-shared',
            baseUrl: 'https://endpoint-a.example.com/v1',
            apiKey: 'sk-endpoint-a-1111',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'qwen-shared',
            baseUrl: 'https://endpoint-b.example.com/v1',
            apiKey: 'sk-endpoint-b-2222',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const dupScanned = await scanDiscoveredProvidersWithSecrets({
      agentId: 'droid',
      harnessId: 'droid',
      env: {},
      platform: process.platform as 'win32' | 'darwin' | 'linux',
      home: root,
      presets: [],
      existingProviders: [],
    })
    expect(dupScanned).toHaveLength(2)
    expect(dupScanned.map((s) => s.discovered.id)).toEqual([
      'droid:custom:qwen-shared-0',
      'droid:custom:qwen-shared-1',
    ])
    expect(dupScanned.map((s) => s.discovered.baseUrl)).toEqual([
      'https://endpoint-a.example.com/v1',
      'https://endpoint-b.example.com/v1',
    ])

    // Explicit `custom:m#2` colliding with generated `#suffix` from duplicate explicit `custom:m`,
    // case-insensitive custom header grouping, invalid whitespace apiKey, invalid model ID, and
    // `${UNSET}` apiKey + header token.
    await writeFile(
      path.join(factoryDir, 'settings.json'),
      JSON.stringify({
        customModels: [
          {
            id: 'custom:m#2',
            model: 'm',
            baseUrl: 'https://ep-explicit.example.com/v1',
            apiKey: 'sk-ep-explicit-1111',
            provider: 'generic-chat-completion-api',
          },
          {
            id: 'custom:m',
            model: 'm',
            baseUrl: 'https://ep-first.example.com/v1',
            apiKey: 'sk-ep-first-2222',
            provider: 'generic-chat-completion-api',
          },
          {
            id: 'custom:m',
            model: 'm',
            baseUrl: 'https://ep-second.example.com/v1',
            apiKey: 'sk-ep-second-3333',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'tenant-m1',
            baseUrl: 'https://ep-tenant.example.com/v1',
            apiKey: 'sk-tenant-4444',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'X-Tenant': 'alpha' },
          },
          {
            model: 'tenant-m2',
            baseUrl: 'https://ep-tenant.example.com/v1',
            apiKey: 'sk-tenant-4444',
            provider: 'generic-chat-completion-api',
            extraHeaders: { 'x-tenant': 'alpha' },
          },
          {
            model: 'bad-space-key',
            baseUrl: 'https://ep-bad-key.example.com/v1',
            apiKey: 'sk invalid space',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'unset-with-header',
            baseUrl: 'https://ep-unset-hdr.example.com/v1',
            apiKey: '${UNSET_PRIMARY_API_KEY}',
            provider: 'generic-chat-completion-api',
            extraHeaders: { Authorization: 'Bearer sk-secondary-9999' },
          },
          {
            model: 'bad\u0007control-model',
            baseUrl: 'https://ep-bad-model.example.com/v1',
            apiKey: 'sk-valid-key-7777',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'valid-after-bad',
            baseUrl: 'https://ep-bad-model.example.com/v1',
            apiKey: 'sk-valid-key-7777',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'bad\u0007solo-model',
            baseUrl: 'https://ep-bad-solo.example.com/v1',
            apiKey: 'sk-valid-key-8888',
            provider: 'generic-chat-completion-api',
          },
          {
            model: 'bare-auth-env',
            baseUrl: 'https://ep-bare-auth.example.com/v1',
            provider: 'generic-chat-completion-api',
            extraHeaders: { Authorization: '${UNSET_BARE_AUTH_ENV}' },
          },
          {
            model: 'overlong-url-model',
            baseUrl: `https://ep-overlong.example.com/${'a'.repeat(2050)}`,
            apiKey: 'sk-overlong-9999',
            provider: 'generic-chat-completion-api',
          },
        ],
      }),
      'utf8',
    )
    const collisionScanned = await scanDiscoveredProvidersWithSecrets({
      agentId: 'droid',
      harnessId: 'droid',
      env: {},
      platform: process.platform as 'win32' | 'darwin' | 'linux',
      home: root,
      presets: [],
      existingProviders: [],
    })
    expect(collisionScanned).toHaveLength(5)
    expect(collisionScanned.map((s) => s.discovered.id)).toEqual([
      'droid:custom:m#2',
      'droid:custom:m',
      'droid:custom:m#3',
      'droid:custom:tenant-m1-0',
      'droid:custom:valid-after-bad-0',
    ])
    expect(collisionScanned[3]?.discovered.modelIds).toEqual(['tenant-m1', 'tenant-m2'])
    expect(collisionScanned[4]?.discovered.model).toBe('valid-after-bad')
    expect(collisionScanned[4]?.discovered.modelIds).toEqual(['valid-after-bad'])
    expect(collisionScanned[4]?.discovered.modelField).toBe('customModels[8].model')
  })
})
