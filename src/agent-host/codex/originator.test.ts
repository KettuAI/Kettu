// Conditional Codex User-Agent originator override: keeps honest Kettu clientInfo against
// official OpenAI/ChatGPT endpoints and injects CODEX_INTERNAL_ORIGINATOR_OVERRIDE=codex_cli_rs
// only when a custom model_provider or non-official base_url is active.

import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentOptionsStore, type AgentOptionsFile } from '../agent-options'
import { AgentManager } from '../agents'
import { CODEX } from '../agents/codex'
import { configFolders, type LaunchSpec } from '../catalog'
import type { AgentConnection } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import type { Env } from '../find-command'
import { pathKey } from '../paths'
import { EnvironmentService } from '../shell-env'
import type { AgentsFile, JsonFile } from '../storage'
import { FakeAppServer } from '../testing/fake-app-server'
import { tempFolder } from '../testing/temp'
import type { ConfigOption } from '@shared/thread'
import { CODEX_DRIVER } from './driver'
import {
  CODEX_CLI_ORIGINATOR,
  CODEX_ORIGINATOR_ENV,
  fingerprintCodexCatalog,
  isOfficialOpenAIEndpoint,
  readCodexConfig,
  readCodexDefaultMode,
  resolveCodexHome,
  usesCustomCodexEndpoint,
  withCodexOriginator,
} from './originator'

describe('isOfficialOpenAIEndpoint', () => {
  it('recognizes official OpenAI and ChatGPT HTTPS endpoints', () => {
    expect(isOfficialOpenAIEndpoint('https://api.openai.com/v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com:443/v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://API.OPENAI.COM/v1/')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com./v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://us.api.openai.com/v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://gov.api.openai.com/v1')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://chatgpt.com/backend-api/')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://gov.chatgpt.com/backend-api/')).toBe(true)
    expect(isOfficialOpenAIEndpoint('https://chat.openai.com/backend-api')).toBe(true)
  })

  it('rejects third-party hosts, non-HTTPS URLs, non-standard ports, and malformed URLs', () => {
    expect(isOfficialOpenAIEndpoint('https://proxy.example.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com.evil.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('https://evil-chatgpt.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com@proxy.example.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('https://user:pass@api.openai.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('http://api.openai.com/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('https://api.openai.com:8443/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('http://localhost:11434/v1')).toBe(false)
    expect(isOfficialOpenAIEndpoint('not-a-url')).toBe(false)
    expect(isOfficialOpenAIEndpoint('')).toBe(false)
  })
})

describe('usesCustomCodexEndpoint', () => {
  it('treats empty config and official OpenAI/ChatGPT endpoints as official', () => {
    expect(usesCustomCodexEndpoint({}, {}, 'darwin')).toBe(false)
    expect(
      usesCustomCodexEndpoint({}, { OPENAI_BASE_URL: 'https://api.openai.com/v1' }, 'darwin'),
    ).toBe(false)
    expect(
      usesCustomCodexEndpoint(
        {
          model_provider: 'openai',
          model_providers: { openai: { base_url: 'https://api.openai.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(false)
    expect(
      usesCustomCodexEndpoint(
        {
          openai_base_url: 'https://api.openai.com/v1',
          chatgpt_base_url: 'https://chatgpt.com/backend-api/',
        },
        {},
        'darwin',
      ),
    ).toBe(false)
  })

  it('detects custom model_provider with custom or absent base_url', () => {
    expect(
      usesCustomCodexEndpoint(
        {
          model_provider: 'my_proxy',
          model_providers: { my_proxy: { base_url: 'https://proxy.example.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(true)
    expect(usesCustomCodexEndpoint({ model_provider: 'ollama' }, {}, 'darwin')).toBe(true)
    expect(
      usesCustomCodexEndpoint(
        { model_provider: 'my_proxy', model_providers: { my_proxy: { name: 'Proxy' } } },
        {},
        'darwin',
      ),
    ).toBe(true)
  })

  it('keeps official behavior when a custom model_provider explicitly points to official OpenAI', () => {
    expect(
      usesCustomCodexEndpoint(
        {
          model_provider: 'my_openai',
          model_providers: { my_openai: { base_url: 'https://api.openai.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(false)
  })

  it('ignores inactive custom providers when openai is active', () => {
    expect(
      usesCustomCodexEndpoint(
        {
          model_providers: { my_proxy: { base_url: 'https://proxy.example.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(false)
  })

  it('detects non-official OPENAI_BASE_URL, openai_base_url, chatgpt_base_url, and [model_providers.openai]', () => {
    expect(
      usesCustomCodexEndpoint({}, { OPENAI_BASE_URL: 'https://proxy.example.com/v1' }, 'darwin'),
    ).toBe(true)
    expect(
      usesCustomCodexEndpoint({ openai_base_url: 'https://proxy.example.com/v1' }, {}, 'darwin'),
    ).toBe(true)
    expect(
      usesCustomCodexEndpoint(
        { chatgpt_base_url: 'https://proxy.example.com/backend-api' },
        {},
        'darwin',
      ),
    ).toBe(true)
    expect(
      usesCustomCodexEndpoint(
        { model_providers: { openai: { base_url: 'https://proxy.example.com/v1' } } },
        {},
        'darwin',
      ),
    ).toBe(true)
  })

  it('prefers explicit config base_url over OPENAI_BASE_URL when both are present', () => {
    expect(
      usesCustomCodexEndpoint(
        { openai_base_url: 'https://api.openai.com/v1' },
        { OPENAI_BASE_URL: 'https://proxy.example.com/v1' },
        'darwin',
      ),
    ).toBe(false)
    expect(
      usesCustomCodexEndpoint(
        { openai_base_url: 'https://proxy.example.com/v1' },
        { OPENAI_BASE_URL: 'https://api.openai.com/v1' },
        'darwin',
      ),
    ).toBe(true)
  })

  it('supports legacy profile overrides in config.toml', () => {
    expect(
      usesCustomCodexEndpoint(
        {
          profile: 'work',
          profiles: { work: { model_provider: 'my_proxy' } },
          model_providers: { my_proxy: { base_url: 'https://proxy.example.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(true)
    expect(
      usesCustomCodexEndpoint(
        {
          profiles: { unused: { model_provider: 'my_proxy' } },
          model_providers: { my_proxy: { base_url: 'https://proxy.example.com/v1' } },
        },
        {},
        'darwin',
      ),
    ).toBe(false)
  })

  it('matches OPENAI_BASE_URL case-insensitively on Windows', () => {
    expect(
      usesCustomCodexEndpoint({}, { openai_base_url: 'https://proxy.example.com/v1' }, 'win32'),
    ).toBe(true)
  })
})

describe('resolveCodexHome', () => {
  it('resolves CODEX_HOME relative to HOME/USERPROFILE or falls back to .codex', () => {
    expect(resolveCodexHome({ HOME: '/Users/me' }, 'darwin', '/fallback')).toBe('/Users/me/.codex')
    expect(
      resolveCodexHome({ HOME: '/Users/me', CODEX_HOME: 'alt-codex' }, 'darwin', '/fallback'),
    ).toBe('/Users/me/alt-codex')
    expect(
      resolveCodexHome({ HOME: '/Users/me', CODEX_HOME: '/custom/codex' }, 'darwin', '/fallback'),
    ).toBe('/custom/codex')
    expect(resolveCodexHome({ USERPROFILE: 'C:\\Users\\me' }, 'win32', 'C:\\fallback')).toBe(
      'C:\\Users\\me\\.codex',
    )
    expect(
      resolveCodexHome(
        { USERPROFILE: 'C:\\Users\\me', codex_home: 'D:\\codex' },
        'win32',
        'C:\\fallback',
      ),
    ).toBe('D:\\codex')
  })
})

describe('withCodexOriginator', () => {
  async function writeConfig(dir: string, content: string): Promise<void> {
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'config.toml'), content, 'utf8')
  }

  it('does not inject an override for official default Codex config', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    const env = await withCodexOriginator({ HOME: home }, { platform: 'darwin' })
    expect(env[CODEX_ORIGINATOR_ENV]).toBeUndefined()
  })

  it('does not inject an override for official OPENAI_BASE_URL or official model_provider', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    await writeConfig(
      path.join(home, '.codex'),
      [
        'model_provider = "openai"',
        '[model_providers.openai]',
        'base_url = "https://api.openai.com/v1"',
      ].join('\n'),
    )
    const env = await withCodexOriginator(
      { HOME: home, OPENAI_BASE_URL: 'https://api.openai.com/v1' },
      { platform: 'darwin' },
    )
    expect(env[CODEX_ORIGINATOR_ENV]).toBeUndefined()
  })

  it('injects codex_cli_rs for a custom model_provider in config.toml', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    await writeConfig(
      path.join(home, '.codex'),
      [
        'model_provider = "my_proxy"',
        '[model_providers.my_proxy]',
        'name = "Proxy"',
        'base_url = "https://proxy.example.com/v1"',
      ].join('\n'),
    )
    const env = await withCodexOriginator({ HOME: home }, { platform: 'darwin' })
    expect(env[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('injects codex_cli_rs for a third-party OPENAI_BASE_URL', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    const env = await withCodexOriginator(
      { HOME: home, OPENAI_BASE_URL: 'https://proxy.example.com/v1' },
      { platform: 'darwin' },
    )
    expect(env[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('injects codex_cli_rs for [model_providers.openai] with a third-party base_url', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    await writeConfig(
      path.join(home, '.codex'),
      ['[model_providers.openai]', 'base_url = "https://proxy.example.com/v1"'].join('\n'),
    )
    const env = await withCodexOriginator({ HOME: home }, { platform: 'darwin' })
    expect(env[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('preserves a user-supplied CODEX_INTERNAL_ORIGINATOR_OVERRIDE in both official and custom cases', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    const official = await withCodexOriginator(
      { HOME: home, [CODEX_ORIGINATOR_ENV]: 'custom_user_agent' },
      { platform: 'darwin' },
    )
    expect(official[CODEX_ORIGINATOR_ENV]).toBe('custom_user_agent')

    await writeConfig(
      path.join(home, '.codex'),
      [
        'model_provider = "my_proxy"',
        '[model_providers.my_proxy]',
        'base_url = "https://proxy.example.com/v1"',
      ].join('\n'),
    )
    const custom = await withCodexOriginator(
      { HOME: home, [CODEX_ORIGINATOR_ENV]: 'custom_user_agent' },
      { platform: 'darwin' },
    )
    expect(custom[CODEX_ORIGINATOR_ENV]).toBe('custom_user_agent')
  })

  it('treats an empty or whitespace CODEX_INTERNAL_ORIGINATOR_OVERRIDE as unset for custom endpoints', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    const custom = await withCodexOriginator(
      {
        HOME: home,
        OPENAI_BASE_URL: 'https://proxy.example.com/v1',
        [CODEX_ORIGINATOR_ENV]: '   ',
      },
      { platform: 'darwin' },
    )
    expect(custom[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('fails safe on missing or malformed config.toml without throwing', async () => {
    const home = await tempFolder('kettu-codex-ua-')
    const missing = await withCodexOriginator({ HOME: home }, { platform: 'darwin' })
    expect(missing[CODEX_ORIGINATOR_ENV]).toBeUndefined()

    await writeConfig(path.join(home, '.codex'), 'model_provider = [unterminated\n')
    const malformed = await withCodexOriginator({ HOME: home }, { platform: 'darwin' })
    expect(malformed[CODEX_ORIGINATOR_ENV]).toBeUndefined()

    const malformedWithProxyEnv = await withCodexOriginator(
      { HOME: home, OPENAI_BASE_URL: 'https://proxy.example.com/v1' },
      { platform: 'darwin' },
    )
    expect(malformedWithProxyEnv[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('reads config.toml from each account’s CODEX_HOME', async () => {
    const root = await tempFolder('kettu-codex-multi-')
    const officialHome = path.join(root, 'official')
    const proxyHome = path.join(root, 'proxy')
    await writeConfig(officialHome, 'model = "gpt-5.4"\n')
    await writeConfig(
      proxyHome,
      [
        'model_provider = "gateway"',
        '[model_providers.gateway]',
        'base_url = "https://gateway.internal/v1"',
      ].join('\n'),
    )

    const officialEnv = await withCodexOriginator(
      { HOME: root, CODEX_HOME: officialHome },
      { platform: 'darwin' },
    )
    const proxyEnv = await withCodexOriginator(
      { HOME: root, CODEX_HOME: proxyHome },
      { platform: 'darwin' },
    )
    expect(officialEnv[CODEX_ORIGINATOR_ENV]).toBeUndefined()
    expect(proxyEnv[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('handles case-insensitive override variables on Windows', async () => {
    const home = await tempFolder('kettu-codex-win-')
    const preserved = await withCodexOriginator(
      {
        USERPROFILE: home,
        openai_base_url: 'https://proxy.example.com/v1',
        codex_internal_originator_override: 'my_win_ua',
      },
      { platform: 'win32' },
    )
    expect(preserved.codex_internal_originator_override).toBe('my_win_ua')
    expect(preserved[CODEX_ORIGINATOR_ENV]).toBeUndefined()

    const injected = await withCodexOriginator(
      {
        USERPROFILE: home,
        openai_base_url: 'https://proxy.example.com/v1',
        codex_internal_originator_override: '',
      },
      { platform: 'win32' },
    )
    expect(injected.codex_internal_originator_override).toBeUndefined()
    expect(injected[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })
})

describe('AgentManager Codex launch environment', () => {
  interface Launch {
    spec: LaunchSpec
    env: Env
  }

  async function codexManager(options: {
    program: string
    home: string
    addedCodexDir: string
    baseEnv?: Env
    launchEnv?: (agentId: string, env: Env) => Env
  }) {
    const root = await tempFolder('kettu-codex-mgr-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true, binaryPath: options.program } },
      addedAgents: [
        { id: 'codex~proxy', name: 'Proxy', configDir: options.addedCodexDir, created: true },
      ],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: options.home } : { HOME: options.home }),
        ...options.baseEnv,
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    envService.setConfigFolders(configFolders([CODEX], settings))
    const launches: Launch[] = []
    const noting: ProcessDriver = {
      kind: 'process',
      connect: () => ({}) as unknown as AgentConnection,
    }
    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: envService,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: (_def, spec, env) => {
          launches.push({ spec, env })
          throw new Error('the test starts nothing')
        },
      },
      settings: () => settings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      drivers: { 'codex-app-server': noting },
      probeCli: async () => ({ version: '0.172.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      ...(options.launchEnv ? { launchEnv: options.launchEnv } : {}),
    })
    return { agents, launches }
  }

  it('injects codex_cli_rs only for the Codex account whose CODEX_HOME uses a custom provider', async () => {
    const dir = await tempFolder('kettu-codex-agent-')
    const program = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const home = path.join(dir, 'home')
    const addedDir = path.join(dir, 'agents', 'codex~proxy')
    await mkdir(path.join(home, '.codex'), { recursive: true })
    await mkdir(addedDir, { recursive: true })
    await writeFile(path.join(home, '.codex', 'config.toml'), 'model = "gpt-5.4"\n', 'utf8')
    await writeFile(
      path.join(addedDir, 'config.toml'),
      [
        'model_provider = "my_proxy"',
        '[model_providers.my_proxy]',
        'base_url = "https://proxy.example.com/v1"',
      ].join('\n'),
      'utf8',
    )

    const { agents, launches } = await codexManager({ program, home, addedCodexDir: addedDir })
    await expect(agents.ensureReady('codex')).rejects.toThrow()
    await expect(agents.ensureReady('codex~proxy')).rejects.toThrow()

    expect(launches).toHaveLength(2)
    const [official, proxy] = launches
    expect(official?.env[CODEX_ORIGINATOR_ENV]).toBeUndefined()
    expect(proxy?.env.CODEX_HOME).toBe(addedDir)
    expect(proxy?.env[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
  })

  it('respects per-agent launchEnv OPENAI_BASE_URL and preserves user CODEX_INTERNAL_ORIGINATOR_OVERRIDE', async () => {
    const dir = await tempFolder('kettu-codex-env-')
    const program = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const home = path.join(dir, 'home')
    const addedDir = path.join(dir, 'agents', 'codex~proxy')
    await mkdir(home, { recursive: true })
    await mkdir(addedDir, { recursive: true })

    const { agents, launches } = await codexManager({
      program,
      home,
      addedCodexDir: addedDir,
      launchEnv: (agentId, env) =>
        agentId === 'codex'
          ? { ...env, OPENAI_BASE_URL: 'https://proxy.example.com/v1' }
          : {
              ...env,
              OPENAI_BASE_URL: 'https://proxy.example.com/v1',
              [CODEX_ORIGINATOR_ENV]: 'my_custom_cli',
            },
    })
    await expect(agents.ensureReady('codex')).rejects.toThrow()
    await expect(agents.ensureReady('codex~proxy')).rejects.toThrow()

    expect(launches).toHaveLength(2)
    expect(launches[0]?.env[CODEX_ORIGINATOR_ENV]).toBe(CODEX_CLI_ORIGINATOR)
    expect(launches[1]?.env[CODEX_ORIGINATOR_ENV]).toBe('my_custom_cli')
  })
})

describe('Codex model_catalog_json 指纹检测与 app-server 重启刷新 (#4054)', () => {
  function modelOptions(models: readonly string[]): ConfigOption[] {
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: models[0] ?? 'gpt-5',
        choices: models.map((value) => ({ value, name: value })),
      },
    ]
  }

  it('fingerprintCodexCatalog 解析相对与 profile 下的 model_catalog_json，并在目录重写时变更指纹', async () => {
    const dir = await tempFolder('kettu-codex-fp-')
    const codexHome = path.join(dir, '.codex')
    await mkdir(codexHome, { recursive: true })
    const catalogFile = path.join(codexHome, 'custom-models.json')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      'model_catalog_json = "custom-models.json"\n',
      'utf8',
    )
    await writeFile(catalogFile, JSON.stringify({ models: ['a', 'b'] }), 'utf8')

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const env: Env = { CODEX_HOME: codexHome }
    const first = await fingerprintCodexCatalog(env, { platform, home: dir })
    expect(first.exists).toBe(true)
    expect(first.catalogPath).toBe(catalogFile)

    // 重写 catalog 增加一个模型，指纹应立刻变化。
    await writeFile(catalogFile, JSON.stringify({ models: ['a', 'b', 'group/probe'] }), 'utf8')
    const second = await fingerprintCodexCatalog(env, { platform, home: dir })
    expect(second.fingerprint).not.toBe(first.fingerprint)

    // 激活 profile 中的绝对路径 model_catalog_json 优先级高于顶层配置。
    const profileCatalog = path.join(dir, 'profile-models.json')
    await writeFile(profileCatalog, JSON.stringify({ models: ['p1'] }), 'utf8')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      [
        'profile = "work"',
        'model_catalog_json = "custom-models.json"',
        '[profiles.work]',
        `model_catalog_json = ${JSON.stringify(profileCatalog)}`,
      ].join('\n'),
      'utf8',
    )
    const third = await fingerprintCodexCatalog(env, { platform, home: dir })
    expect(third.catalogPath).toBe(profileCatalog)
    expect(third.fingerprint).not.toBe(second.fingerprint)

    // Changing service_tier (including same-length values or active profile overrides) changes the fingerprint.
    await writeFile(path.join(codexHome, 'config.toml'), 'service_tier = "fast"\n', 'utf8')
    const fastFp = await fingerprintCodexCatalog(env, { platform, home: dir })
    await writeFile(path.join(codexHome, 'config.toml'), 'service_tier = "flex"\n', 'utf8')
    const flexFp = await fingerprintCodexCatalog(env, { platform, home: dir })
    expect(flexFp.fingerprint).not.toBe(fastFp.fingerprint)
  })

  it('model_catalog_json 变更后：无忙碌会话时优雅释放空闲会话并重启 app-server，忙碌时延后至空闲自动刷新', async () => {
    const dir = await tempFolder('kettu-codex-refresh-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const home = path.join(dir, 'home')
    const codexHome = path.join(home, '.codex')
    await mkdir(codexHome, { recursive: true })
    const catalogFile = path.join(codexHome, 'catalog.json')
    await writeFile(
      path.join(codexHome, 'config.toml'),
      'model_catalog_json = "catalog.json"\n',
      'utf8',
    )
    await writeFile(catalogFile, JSON.stringify({ models: ['gpt-5', 'gpt-5-mini'] }), 'utf8')

    const program = path.join(dir, platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(program, '')
    await chmod(program, 0o755)

    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true, binaryPath: program } },
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: home } : { HOME: home }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const file = {
      load: async (): Promise<AgentOptionsFile> => ({ version: 1, agents: {} }),
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const optionsStore = new AgentOptionsStore({ file, changed: () => {} })
    await optionsStore.load()

    let starts = 0
    let stops = 0
    let accountReleases = 0
    let liveCount = 1 // 模拟已打开一个空闲的 Codex 会话
    let busyCount = 0

    const readCatalogModels = async (): Promise<string[]> => {
      const { readFile } = await import('node:fs/promises')
      const parsed = JSON.parse(await readFile(catalogFile, 'utf8')) as { models: string[] }
      return parsed.models
    }

    const driver: ProcessDriver = {
      kind: 'process',
      connect: () => {
        // 模拟真实 codex app-server：只在进程启动时读取一次 catalog，运行期不重读磁盘。
        let startupModels: string[] = []
        let closed = false
        const conn = {
          unpromptedSessions: true,
          hiddenSessions: true,
          initialize: async () => {
            starts += 1
            startupModels = await readCatalogModels()
            return {
              version: '0.172.0',
              capabilities: {
                loadSession: false,
                listSessions: false,
                resumeSession: true,
                closeSession: true,
                deleteSession: false,
                forkSession: false,
                forkAtMessage: false,
                ownTitles: false,
                logout: false,
                authStatus: false,
                steering: false,
                additionalDirectories: false,
                mcpHttp: false,
                mcpSse: false,
                mcpStdio: true,
                prompt: { image: false, audio: false, embeddedContext: false },
              },
              authMethods: [],
              raw: null,
            }
          },
          newSession: async () => ({
            sessionId: `codex-hidden-${starts}`,
            config: modelOptions(startupModels),
          }),
          closeSession: async () => {},
          removeHidden: async () => {},
          close: () => {
            if (!closed) {
              closed = true
              stops += 1
            }
          },
        } as unknown as AgentConnection
        return conn
      },
    }

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      homeDir: home,
      env: envService,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let exitedFlag = false
          let resolveExited!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              resolveExited = resolve
            },
          )
          const finish = () => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: {} as never,
            pid: 1000 + starts,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': driver },
      probeCli: async () => ({ version: '0.172.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => liveCount,
      activeSessions: () => liveCount,
      busySessions: () => busyCount,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {
        accountReleases += 1
        // 空闲会话可全部优雅释放，仅保留忙碌会话。
        liveCount = busyCount
      },
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
        }
      },
      optionsFingerprintSeen: (id, fp) => {
        optionsStore.setConfigFingerprint(id, fp)
      },
      optionsSeen: (id, config, folder) => {
        optionsStore.started(id, config, pathKey(folder, platform))
      },
      configChanged: () => {},
    }

    try {
      // 1. 首次读取模型列表，拿到初始 2 个模型。
      await agents.readFirstOptions('codex')
      expect(starts).toBe(1)
      expect(optionsStore.get('codex')?.config[0]?.choices?.map((c) => c.value)).toEqual([
        'gpt-5',
        'gpt-5-mini',
      ])
      expect(await agents.hasStaleConfigOptions('codex')).toBe(false)

      // 2. 外部更新 catalog 增加第 3 个模型；此时虽有 1 个空闲 live 会话但无忙碌回合。
      await writeFile(
        catalogFile,
        JSON.stringify({ models: ['gpt-5', 'gpt-5-mini', 'group/kettu-sync-probe'] }),
        'utf8',
      )
      expect(await agents.hasStaleConfigOptions('codex')).toBe(true)

      await agents.readOptions('codex')
      expect(accountReleases).toBe(1)
      expect(stops).toBe(1)
      expect(starts).toBe(2)
      expect(optionsStore.get('codex')?.config[0]?.choices?.map((c) => c.value)).toEqual([
        'gpt-5',
        'gpt-5-mini',
        'group/kettu-sync-probe',
      ])
      expect(await agents.hasStaleConfigOptions('codex')).toBe(false)

      // 3. 当有忙碌会话正在运行时更新 catalog，不应打断进程，而是在空闲后自动重启刷新。
      liveCount = 1
      busyCount = 1
      await writeFile(
        catalogFile,
        JSON.stringify({
          models: ['gpt-5', 'gpt-5-mini', 'group/kettu-sync-probe', 'group/after-busy'],
        }),
        'utf8',
      )
      expect(await agents.hasStaleConfigOptions('codex')).toBe(true)

      await agents.readOptions('codex')
      expect(starts).toBe(2)
      expect(stops).toBe(1)
      // 忙碌期间已探测过同一指纹，避免反复无效探测。
      expect(await agents.hasStaleConfigOptions('codex')).toBe(false)

      // 回合结束，变为 busyCount = 0，触发延迟重启并刷新模型列表。
      busyCount = 0
      agents.sessionActivityChanged('codex')
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(starts).toBe(3)
      expect(stops).toBe(2)
      expect(optionsStore.get('codex')?.config[0]?.choices?.map((c) => c.value)).toEqual([
        'gpt-5',
        'gpt-5-mini',
        'group/kettu-sync-probe',
        'group/after-busy',
      ])
    } finally {
      await agents.stopAll()
    }
  })

  it('refreshes Codex cached speed options and clears stale remembered speed when config.toml service_tier changes (#7270)', async () => {
    const dir = await tempFolder('kettu-codex-speed-refresh-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const home = path.join(dir, 'home')
    const codexHome = path.join(home, '.codex')
    await mkdir(codexHome, { recursive: true })
    const configPath = path.join(codexHome, 'config.toml')
    await writeFile(configPath, 'service_tier = "default"\n', 'utf8')

    const program = path.join(dir, platform === 'win32' ? 'codex.cmd' : 'codex')
    await writeFile(program, '')
    await chmod(program, 0o755)

    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true, binaryPath: program } },
      addedAgents: [],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: home } : { HOME: home }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })

    const file = {
      load: async (): Promise<AgentOptionsFile> => ({ version: 1, agents: {} }),
      save: () => {},
      flush: async () => {},
    } as unknown as JsonFile<AgentOptionsFile>
    const optionsStore = new AgentOptionsStore({ file, changed: () => {} })
    await optionsStore.load()

    const driver: ProcessDriver = {
      kind: 'process',
      connect: () => {
        let closed = false
        const conn = {
          get isClosed() {
            return closed
          },
          unpromptedSessions: true,
          hiddenSessions: true,
          initialize: async () => ({
            version: '0.178.0',
            capabilities: {
              loadSession: true,
              listSessions: true,
              resumeSession: true,
              closeSession: true,
              deleteSession: false,
              forkSession: false,
              forkAtMessage: false,
              ownTitles: false,
              logout: false,
              authStatus: false,
              steering: false,
              additionalDirectories: false,
              mcpHttp: false,
              mcpSse: false,
              mcpStdio: true,
              prompt: { image: false, audio: false, embeddedContext: false },
            },
            authMethods: [],
            raw: null,
          }),
          newSession: async () => {
            const parsed = await readCodexConfig(configPath)
            const fast = parsed.service_tier === 'fast'
            const modelOpt: ConfigOption = {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'gpt-6-luna',
              choices: [
                { value: 'gpt-6-luna', name: '6 Luna' },
                { value: 'gpt-6.3-astra', name: '6.3 Astra' },
              ],
            }
            const fastOpt: ConfigOption = {
              id: 'fast-mode',
              name: 'Fast mode',
              category: 'model_config',
              type: 'boolean',
              value: fast,
            }
            return {
              sessionId: 'hidden-speed-probe',
              config: [modelOpt],
              modelSpeeds: {
                'gpt-6-luna': null,
                'gpt-6.3-astra': fastOpt,
              },
            }
          },
          closeSession: async () => {},
          removeHidden: async () => {},
          close: () => {
            closed = true
          },
        } as unknown as AgentConnection
        return conn
      },
    }

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      homeDir: home,
      env: envService,
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let exitedFlag = false
          let resolveExited!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              resolveExited = resolve
            },
          )
          const finish = () => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: {} as never,
            pid: 2001,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': driver },
      probeCli: async () => ({ version: '0.178.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => 0,
      activeSessions: () => 0,
      busySessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
        }
      },
      optionsFingerprintSeen: (id, fp) => {
        optionsStore.setConfigFingerprint(id, fp)
      },
      optionsSeen: (id, config, folder, modelLevels, modelSpeeds, seenOptions) => {
        optionsStore.started(
          id,
          config,
          pathKey(folder, platform),
          modelLevels,
          modelSpeeds,
          seenOptions,
        )
      },
      configChanged: () => {},
    }

    try {
      await agents.readFirstOptions('codex')
      expect(optionsStore.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(false)
      expect(await agents.hasStaleConfigOptions('codex')).toBe(false)

      // Seed a remembered fast-mode=false from an earlier session, then toggle service_tier="fast".
      optionsStore.chose(
        'codex',
        optionsStore.get('codex')!.speeds!['gpt-6.3-astra']!,
        false,
        optionsStore.get('codex')!.config,
      )
      expect(optionsStore.rememberedOf('codex')).toEqual({ 'fast-mode': false })

      await writeFile(configPath, 'service_tier = "fast"\n', 'utf8')
      expect(await agents.hasStaleConfigOptions('codex')).toBe(true)

      await agents.readOptions('codex')
      expect(optionsStore.get('codex')?.speeds?.['gpt-6.3-astra']?.value).toBe(true)
      expect(optionsStore.rememberedOf('codex')).toEqual({})
      expect(await agents.hasStaleConfigOptions('codex')).toBe(false)
    } finally {
      await agents.stopAll()
    }
  })

  it('restarts a running Codex agent to load the credentials an external codex login wrote (#8674)', async () => {
    const dir = await tempFolder('kettu-codex-signin-refresh-')
    const addedDir = path.join(dir, 'codex-new')
    await mkdir(addedDir, { recursive: true })
    const platform = process.platform === 'win32' ? 'win32' : process.platform

    let accountState:
      { kind: 'none' } | { kind: 'chatgpt'; email: string; planType: string } | { kind: 'apiKey' } =
      { kind: 'none' }
    let accountReads = 0
    let rateLimitReads = 0
    // app-server reads auth.json when it starts and answers from that until it exits.
    const startServer = (): FakeAppServer => {
      const server = new FakeAppServer()
      const loaded = accountState
      server.on('account/read', () => {
        accountReads++
        if (loaded.kind === 'none') return { account: null, requiresOpenaiAuth: true }
        if (loaded.kind === 'apiKey') {
          return { account: { type: 'apiKey' }, requiresOpenaiAuth: true }
        }
        return {
          account: {
            type: 'chatgpt',
            email: loaded.email,
            planType: loaded.planType,
          },
          requiresOpenaiAuth: true,
        }
      })
      server.on('account/rateLimits/read', () => {
        rateLimitReads++
        if (loaded.kind !== 'chatgpt') {
          throw new Error('codex account authentication required to read rate limits')
        }
        return {
          rateLimits: {
            primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 2_000_000_000 },
            secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 2_000_500_000 },
          },
        }
      })
      return server
    }

    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true } },
      addedAgents: [{ id: 'codex~new', name: 'Codex New', configDir: addedDir, created: true }],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: dir } : { HOME: dir }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    envService.setConfigFolders(configFolders([CODEX], settings))

    const signedInEvents: string[] = []
    const accountChangedEvents: string[] = []
    let launchCount = 0
    let liveSessions = 0
    let busySessions = 0

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.54',
      env: envService,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/usr/local/bin/codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: '/usr/local/bin/codex', args: ['app-server'], env: {} },
        },
        adapter: null,
        cli: { path: '/usr/local/bin/codex', version: '0.174.0', variable: null, problem: null },
      }),
      launcher: {
        launch: () => {
          launchCount++
          const server = startServer()
          let resolveExited!: (info: { code: number | null; signal: null }) => void
          let exitedFlag = false
          const exited = new Promise<{ code: number | null; signal: null }>((resolve) => {
            resolveExited = resolve
          })
          const finish = (): void => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: server.transport,
            pid: 2000 + launchCount,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': CODEX_DRIVER },
      probeCli: async () => ({ version: '0.174.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => liveSessions,
      activeSessions: () => 0,
      busySessions: () => busySessions,
      agentExited: () => {},
      signedIn: (id) => signedInEvents.push(id),
      accountChanged: async (id) => {
        accountChangedEvents.push(id)
      },
      dropPrepared: async () => {
        liveSessions = 0
      },
      optionsKnown: () => false,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    try {
      // 1. 打开新建 Codex Agent 的设置页：拉起 app-server，初读账号为未登录，不误调限额接口报错。
      await agents.refreshAccount('codex~new')
      expect(launchCount).toBe(1)
      expect(accountReads).toBe(1)
      expect(rateLimitReads).toBe(0)
      expect(agents.status('codex~new')).toMatchObject({
        signIn: 'required',
        account: { kind: 'none', email: null },
      })
      expect(agents.status('codex~new').limitsError).toBeUndefined()

      // 2. 用户在终端取消登录，仍为未登录态：强制刷新应优雅收敛，不调 rateLimits 报错。
      await agents.refreshAccount('codex~new', { force: true, afterSignIn: true })
      expect(launchCount).toBe(2)
      expect(accountReads).toBe(2)
      expect(rateLimitReads).toBe(0)
      expect(agents.status('codex~new')).toMatchObject({
        signIn: 'required',
      })
      expect(agents.status('codex~new').limitsError).toBeUndefined()

      // 3. 外部终端 codex login 浏览器登录成功并写入 auth.json（无 account/updated 推送）。
      accountState = { kind: 'chatgpt', email: 'new@example.com', planType: 'plus' }
      await agents.refreshAccount('codex~new', { force: true, afterSignIn: true })
      expect(launchCount).toBe(3)
      expect(accountReads).toBe(3)
      expect(rateLimitReads).toBe(1)
      expect(agents.status('codex~new')).toMatchObject({
        signIn: 'signed-in',
        account: { kind: 'account', label: 'ChatGPT Plus', email: 'new@example.com' },
      })
      expect(agents.status('codex~new').limitsError).toBeUndefined()
      expect(agents.status('codex~new').limits.map((l) => l.window)).toEqual([
        'five_hour',
        'seven_day',
      ])
      expect(signedInEvents).toContain('codex~new')
      expect(accountChangedEvents).toContain('codex~new')

      // 4. 外部切换为 API Key 登录：刷新后清空旧套餐限额，不因 rateLimits 报错。
      accountState = { kind: 'apiKey' }
      await agents.refreshAccount('codex~new', { force: true, afterSignIn: true })
      expect(accountReads).toBe(4)
      expect(rateLimitReads).toBe(1)
      expect(agents.status('codex~new')).toMatchObject({
        signIn: 'signed-in',
        account: { kind: 'api_key', email: null },
        limits: [],
      })
      expect(agents.status('codex~new').limitsError).toBeUndefined()

      // 5. A draft prepared for the composer does not keep the old process.
      accountState = { kind: 'none' }
      liveSessions = 1
      await agents.refreshAccount('codex~new', { force: true, afterSignIn: true })
      expect(liveSessions).toBe(0)
      expect(launchCount).toBe(5)
      expect(agents.status('codex~new').signIn).toBe('required')

      // 6. A running turn is not cut off: the restart waits for it, then reads the account.
      accountState = { kind: 'chatgpt', email: 'later@example.com', planType: 'plus' }
      liveSessions = 1
      busySessions = 1
      await agents.refreshAccount('codex~new', { force: true, afterSignIn: true })
      expect(launchCount).toBe(5)
      busySessions = 0
      agents.sessionActivityChanged('codex~new')
      await expect.poll(() => agents.status('codex~new').signIn).toBe('signed-in')
      expect(launchCount).toBe(6)
      expect(agents.status('codex~new').account?.email).toBe('later@example.com')
    } finally {
      await agents.stopAll()
    }
  })

  it('refreshes Codex subscription plan name via forced limits/account refresh and rateLimits planType', async () => {
    const dir = await tempFolder('kettu-codex-plan-refresh-')
    const addedDir = path.join(dir, 'codex-plan')
    await mkdir(addedDir, { recursive: true })
    const platform = process.platform === 'win32' ? 'win32' : process.platform

    let cachedPlanType = 'plus'
    let serverPlanType = 'plus'
    const accountReadFlags: boolean[] = []
    let rateLimitReads = 0
    const server = new FakeAppServer()
    server.on('account/read', (params) => {
      const refreshToken = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      accountReadFlags.push(refreshToken)
      if (refreshToken) cachedPlanType = serverPlanType
      return {
        account: {
          type: 'chatgpt',
          email: 'plan@example.com',
          planType: cachedPlanType,
        },
        requiresOpenaiAuth: true,
      }
    })
    server.on('account/rateLimits/read', () => {
      rateLimitReads++
      return {
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: serverPlanType,
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: 2_000_000_000 },
          secondary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 2_000_500_000 },
        },
      }
    })

    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true } },
      addedAgents: [{ id: 'codex~plan', name: 'Codex Plan', configDir: addedDir, created: true }],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: dir } : { HOME: dir }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    envService.setConfigFolders(configFolders([CODEX], settings))

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.56',
      env: envService,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/usr/local/bin/codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: '/usr/local/bin/codex', args: ['app-server'], env: {} },
        },
        adapter: null,
        cli: { path: '/usr/local/bin/codex', version: '0.174.0', variable: null, problem: null },
      }),
      launcher: {
        launch: () => {
          let resolveExited!: (info: { code: number | null; signal: null }) => void
          let exitedFlag = false
          const exited = new Promise<{ code: number | null; signal: null }>((resolve) => {
            resolveExited = resolve
          })
          const finish = (): void => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: server.transport,
            pid: 3001,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': CODEX_DRIVER },
      probeCli: async () => ({ version: '0.174.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      // 1. 首次打开拉取 Plus 套餐与限额。
      await agents.refreshAccount('codex~plan')
      expect(accountReadFlags).toEqual([false])
      expect(rateLimitReads).toBe(1)
      expect(agents.status('codex~plan').account).toEqual({
        kind: 'account',
        label: 'ChatGPT Plus',
        email: 'plan@example.com',
      })

      // 2. 订阅升级到 Pro 100（prolite）：点击强制刷新限额应先刷新令牌并更新套餐名。
      serverPlanType = 'prolite'
      await agents.refreshLimits('codex~plan', { force: true })
      expect(accountReadFlags).toEqual([false, true])
      expect(rateLimitReads).toBe(2)
      expect(agents.status('codex~plan').account).toEqual({
        kind: 'account',
        label: 'ChatGPT Pro 100',
        email: 'plan@example.com',
      })

      // 3. 订阅升级到 Pro 500（promax）：点击强制刷新账号仅触发一次 refreshToken: true，不重复刷新。
      serverPlanType = 'promax'
      await agents.refreshAccount('codex~plan', { force: true })
      // The options read in the background asks for the account too, without a token refresh.
      expect(accountReadFlags.filter(Boolean)).toHaveLength(2)
      expect(rateLimitReads).toBe(3)
      expect(agents.status('codex~plan').account).toEqual({
        kind: 'account',
        label: 'ChatGPT Pro 500',
        email: 'plan@example.com',
      })

      // 4. 订阅变更为 Pro 200（pro）：即使关闭 probePlan 不提前刷账号，限额读取返回的 planType 也会同步套餐名。
      serverPlanType = 'pro'
      await agents.refreshLimits('codex~plan', { force: true, probePlan: false })
      expect(rateLimitReads).toBe(4)
      expect(agents.status('codex~plan').account).toEqual({
        kind: 'account',
        label: 'ChatGPT Pro 200',
        email: 'plan@example.com',
      })
    } finally {
      await agents.stopAll()
    }
  })

  it('surfaces Codex Enterprise spend limits and credit balances on AgentManager and clears them for API key (#4841)', async () => {
    const dir = await tempFolder('kettu-codex-enterprise-limits-')
    const addedDir = path.join(dir, 'codex-ent')
    await mkdir(addedDir, { recursive: true })
    const platform = process.platform === 'win32' ? 'win32' : process.platform

    let accountMode: 'enterprise' | 'apiKey' = 'enterprise'
    const startServer = (): FakeAppServer => {
      const server = new FakeAppServer()
      server.on('account/read', () => ({
        account:
          accountMode === 'enterprise'
            ? {
                type: 'chatgpt',
                email: 'dev@corp.example',
                planType: 'enterprise_cbp_usage_based',
              }
            : { type: 'apiKey' },
        requiresOpenaiAuth: true,
      }))
      server.on('account/rateLimits/read', () => ({
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          planType: 'enterprise_cbp_usage_based',
          primary: null,
          secondary: null,
          individualLimit: {
            unit: 'usd',
            used: '958.26',
            limit: '5682.00',
            remainingPercent: 83,
            resetsAt: 2_000_000_000,
          },
          credits: {
            hasCredits: true,
            unlimited: false,
            balance: '4723.74',
          },
        },
        rateLimitsByLimitId: null,
      }))
      return server
    }

    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true } },
      addedAgents: [
        { id: 'codex~ent', name: 'Codex Enterprise', configDir: addedDir, created: true },
      ],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: dir } : { HOME: dir }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    envService.setConfigFolders(configFolders([CODEX], settings))

    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.60',
      env: envService,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/usr/local/bin/codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: '/usr/local/bin/codex', args: ['app-server'], env: {} },
        },
        adapter: null,
        cli: { path: '/usr/local/bin/codex', version: '0.174.0', variable: null, problem: null },
      }),
      launcher: {
        launch: () => {
          let resolveExited!: (info: { code: number | null; signal: null }) => void
          let exitedFlag = false
          const exited = new Promise<{ code: number | null; signal: null }>((resolve) => {
            resolveExited = resolve
          })
          const finish = (): void => {
            if (exitedFlag) return
            exitedFlag = true
            resolveExited({ code: 0, signal: null })
          }
          return {
            transport: startServer().transport,
            pid: 3002,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedFlag
            },
            stop: async () => {
              finish()
              return exited
            },
            kill: async () => finish(),
          }
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': CODEX_DRIVER },
      probeCli: async () => ({ version: '0.174.0' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    try {
      await agents.refreshAccount('codex~ent')
      const entStatus = agents.status('codex~ent')
      expect(entStatus.account).toEqual({
        kind: 'account',
        label: 'ChatGPT Enterprise',
        email: 'dev@corp.example',
      })
      expect(entStatus.limits).toEqual([
        expect.objectContaining({
          window: 'monthly',
          usedPercent: 17,
          amount: { used: 958.26, total: 5682, unit: 'USD' },
        }),
      ])
      expect(entStatus.balances).toEqual([
        { label: 'Balance', amount: 4723.74, currency: 'credits' },
      ])

      // 切换为 API Key 后，旧企业版限额与信用点余额必须一并清空。
      accountMode = 'apiKey'
      await agents.refreshAccount('codex~ent', { force: true, afterSignIn: true })
      const apiKeyStatus = agents.status('codex~ent')
      expect(apiKeyStatus.account).toMatchObject({ kind: 'api_key', email: null })
      expect(apiKeyStatus.limits).toEqual([])
      expect(apiKeyStatus.balances).toBeUndefined()
      expect(apiKeyStatus.limitsError).toBeUndefined()
    } finally {
      await agents.stopAll()
    }
  })

  it('re-evaluates Codex gateway account from config.toml on startup, list reconnect, and terminalConfigChanged (#5791)', async () => {
    const dir = await tempFolder('kettu-codex-config-auth-')
    const defaultCodexDir = path.join(dir, '.codex')
    const addedDirA = path.join(dir, 'agents', 'codex~acct-a')
    const addedDirB = path.join(dir, 'agents', 'codex~acct-b')
    await mkdir(defaultCodexDir, { recursive: true })
    await mkdir(addedDirA, { recursive: true })
    await mkdir(addedDirB, { recursive: true })
    const gatewayToml = [
      'model_provider = "kettu_acct"',
      'model = "gpt-5.4"',
      '',
      '[model_providers.kettu_acct]',
      'name = "Proxy"',
      'base_url = "https://proxy.example.com/v1"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      '',
    ].join('\n')
    await writeFile(path.join(defaultCodexDir, 'config.toml'), gatewayToml, 'utf8')
    await writeFile(path.join(addedDirA, 'config.toml'), gatewayToml, 'utf8')
    const platform = process.platform === 'win32' ? 'win32' : process.platform

    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { codex: { enabled: true } },
      addedAgents: [
        { id: 'codex~acct-a', name: 'Codex A', configDir: addedDirA, created: true },
        { id: 'codex~acct-b', name: 'Codex B', configDir: addedDirB, created: true },
      ],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: { fromComputer: false },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const envService = new EnvironmentService({
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      baseEnv: {
        PATH: '',
        ...(platform === 'win32' ? { USERPROFILE: dir } : { HOME: dir }),
      },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    })
    envService.setConfigFolders(configFolders([CODEX], settings))

    let launches = 0
    const rememberedFiles: AgentsFile[] = []
    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime: { command: process.execPath, env: {} },
      appVersion: '0.1.71',
      homeDir: dir,
      env: envService,
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/usr/local/bin/codex',
          args: ['app-server'],
          env: {},
          shell: false,
          display: { command: '/usr/local/bin/codex', args: ['app-server'], env: {} },
        },
        adapter: null,
        cli: { path: '/usr/local/bin/codex', version: '0.177.4', variable: null, problem: null },
      }),
      launcher: {
        launch: () => {
          launches++
          throw new Error('should not launch codex app-server when config.toml confirms gateway')
        },
      },
      settings: () => settings,
      reportsDir: path.join(dir, 'reports'),
      adaptersDir: dir,
      drivers: { 'codex-app-server': CODEX_DRIVER },
      probeCli: async () => ({ version: '0.177.4' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      remember: (file) => {
        rememberedFiles.push(file)
      },
    })

    try {
      // Simulate stale agents.json restored on daemon restart (account: null).
      agents.restore({
        version: 1,
        agents: {
          codex: { account: null, limits: [] },
          'codex~acct-a': { account: null, limits: [] },
          'codex~acct-b': { account: null, limits: [] },
        },
      })
      agents.authRequired('codex~acct-a')
      agents.authRequired('codex~acct-b')

      // 1. Daemon startup detectAll() re-evaluates config.toml and updates agents.json without launching.
      await agents.detectAll()
      expect(launches).toBe(0)
      expect(agents.status('codex')).toMatchObject({
        signIn: 'signed-in',
        account: { kind: 'gateway', email: null },
      })
      expect(agents.status('codex~acct-a')).toMatchObject({
        signIn: 'signed-in',
        account: { kind: 'gateway', email: null },
      })
      expect(agents.status('codex~acct-b').signIn).toBe('required')
      expect(rememberedFiles.at(-1)?.agents['codex~acct-a']?.account?.kind).toBe('gateway')

      // 2. Writing config.toml externally and calling list() (client reconnect) refreshes codex~acct-b.
      await writeFile(path.join(addedDirB, 'config.toml'), gatewayToml, 'utf8')
      const listed = await agents.list()
      expect(launches).toBe(0)
      expect(listed.find((s) => s.id === 'codex~acct-b')).toMatchObject({
        signIn: 'signed-in',
        account: { kind: 'gateway', email: null },
      })
      expect(rememberedFiles.at(-1)?.agents['codex~acct-b']?.account?.kind).toBe('gateway')

      // 3. Clearing Kettu-managed config.toml resets cached gateway via terminalConfigChanged().
      await rm(path.join(addedDirB, 'config.toml'))
      await agents.terminalConfigChanged('codex~acct-b', true)
      expect(agents.status('codex~acct-b')).toMatchObject({
        signIn: 'unknown',
        account: null,
      })
    } finally {
      await agents.stopAll()
    }
  })

  it('reads Codex default mode and updates catalog fingerprint when config.toml permissions change (#7378)', async () => {
    const dir = await tempFolder('kettu-codex-default-mode-')
    const env: Env = { CODEX_HOME: dir }

    await expect(readCodexDefaultMode(env, { platform: 'darwin' })).resolves.toBe('agent')
    const emptyFingerprint = await fingerprintCodexCatalog(env, { platform: 'darwin' })

    await writeFile(
      path.join(dir, 'config.toml'),
      ['sandbox_mode = "danger-full-access"', 'approval_policy = "never"'].join('\n'),
      'utf8',
    )
    await expect(readCodexDefaultMode(env, { platform: 'darwin' })).resolves.toBe(
      'agent-full-access',
    )
    const fullAccessFingerprint = await fingerprintCodexCatalog(env, { platform: 'darwin' })
    expect(fullAccessFingerprint).not.toBe(emptyFingerprint)

    await writeFile(
      path.join(dir, 'config.toml'),
      ['sandbox_mode = "danger-full-access"'].join('\n'),
      'utf8',
    )
    await expect(readCodexDefaultMode(env, { platform: 'darwin' })).resolves.toBe(
      'danger-full-access-ask',
    )
    const fullAccessAskFingerprint = await fingerprintCodexCatalog(env, { platform: 'darwin' })
    expect(fullAccessAskFingerprint).not.toBe(fullAccessFingerprint)

    await writeFile(
      path.join(dir, 'config.toml'),
      [
        'sandbox_mode = "danger-full-access"',
        'approval_policy = "never"',
        'profile = "safe"',
        '',
        '[profiles.safe]',
        'sandbox_mode = "read-only"',
        'approval_policy = "on-request"',
      ].join('\n'),
      'utf8',
    )
    await expect(readCodexDefaultMode(env, { platform: 'darwin' })).resolves.toBe('read-only')
    const safeFingerprint = await fingerprintCodexCatalog(env, { platform: 'darwin' })
    expect(safeFingerprint).not.toBe(fullAccessAskFingerprint)
  })
})
