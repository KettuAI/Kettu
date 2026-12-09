import { describe, expect, it } from 'vitest'
import type { Bot } from '@shared/bots'
import type { MarketServer } from '@shared/marketplace'
import type { InstalledKettuPlugin } from '@shared/plugins'
import type { ModelProvider } from '@shared/providers'
import type { Routine } from '@shared/routines'
import type { ManagedSshServer } from '@shared/ssh-vault'
import {
  applyPortableSettings,
  assertNoSensitiveLeak,
  exportPortableWorkspace,
  extractPortableSettings,
  prepareRoutineForApply,
  scanForSensitiveLeaks,
  type LocalSyncInput,
} from './provider'

function makeSamplePlugin(overrides: Partial<InstalledKettuPlugin> = {}): InstalledKettuPlugin {
  return {
    id: 'p0123456789ab',
    source: { kind: 'kettu', id: 'publisher/demo-plugin' },
    development: false,
    enabled: true,
    installedAt: 1000,
    updatedAt: 2000,
    revision: '1.2.0',
    origin: '@publisher/demo-plugin',
    contents: {
      name: 'demo-plugin',
      title: 'Demo Plugin',
      description: 'Test plugin',
      version: '1.2.0',
      author: 'Tester',
      homepage: null,
      repository: null,
      license: 'MIT',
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
      script: { entry: 'index.js', api: 1 },
      permissions: ['sessions.summary'],
      events: [],
      settings: [
        { key: 'endpoint', title: 'Endpoint', type: 'url' },
        { key: 'webhookSecret', title: 'Secret', type: 'secret', required: true },
      ],
      tools: [],
      views: [],
      mentions: [],
      links: [],
      hooks: false,
      warnings: [],
    },
    kept: { skills: [], servers: [], workflows: [] },
    previous: null,
    held: null,
    updateError: null,
    values: {
      endpoint: 'https://example.com/hook',
      webhookSecret: 'super-secret-value',
      api_token: 'ghp_1234567890abcdefghij123456',
    },
    secretsSet: ['webhookSecret'],
    toolAgents: ['claude-code', 'claude-code~local-work'],
    ...overrides,
  }
}

describe('sync provider whitelist & sanitization', () => {
  it('whitelists portable settings and strips machine paths, proxy, remote, onboarding, and added agents', () => {
    const rawSettings = {
      version: 1 as const,
      windowBounds: { x: 100, y: 200, width: 1440, height: 900 },
      initialSetup: { done: true },
      onboarding: { done: true, step: 'agents' as const },
      diagnostics: { verboseUntil: 999999 },
      cloud: { enabled: false },
      localMode: true,
      proxy: { mode: 'custom', url: 'http://127.0.0.1:7890' },
      remote: {
        enabled: true,
        name: 'My MacBook',
        direct: { enabled: true, web: false, port: 44123, addresses: [] },
      },
      agents: {
        'claude-code': {
          binaryPath: '/usr/local/bin/claude',
          configDir: '/Users/alice/.claude',
        },
      },
      addedAgents: [
        {
          id: 'claude-code~work',
          name: 'Work',
          configDir: '/Users/alice/.claude-work',
          created: true,
        },
      ],
      general: {
        language: 'zh-CN',
        defaultAgent: 'claude-code~work',
        sendKey: 'mod-enter',
        runningSend: 'steer',
        trayIcon: false,
        openAtLogin: true,
        sessionTitleConstraints: 'Keep under 40 chars',
        scratchRoot: '/Users/alice/KettuScratch',
        lightModel: { mode: 'pinned', agentId: 'claude-code~work', model: 'fast' },
        agentPasswords: true,
      },
      appearance: {
        theme: 'dark',
        colorTheme: 'nord',
        trayIconStyle: 'brand',
        trayIconColor: '#3C85E9',
        textSize: 'large',
        codeSize: 'default',
        conversationWidth: 'wide',
        codeBlockWrap: true,
        codeBlockExpand: false,
        zoom: 1.1,
        sidebarOrder: ['overview', 'marketplace', 'artifacts', 'routines', 'usage'],
        sidebarHidden: ['usage'],
      },
      terminal: {
        shellPath: '/bin/zsh',
        fontSize: 13,
        fontFamily: 'JetBrains Mono',
        ctrlCopyPaste: true,
      },
      git: {
        backgroundFetch: true,
        worktreeRoot: '/Users/alice/worktrees',
        autoFixMaxFailures: 3,
      },
      startModes: {
        'claude-code': 'plan',
        'claude-code~work': 'bypassPermissions',
      },
      workflow: {
        enabled: true,
        maxWorkingSteps: 4,
        defaultStepAgent: { mode: 'session' },
        customModels: {
          codex: ['custom-model-1'],
          'codex~personal': ['local-only-model'],
        },
        customModelTiers: {
          'codex:custom-model-1': 'strong',
          'codex~personal:local-only-model': 'fast',
        },
      },
    }

    const portable = extractPortableSettings(rawSettings as Record<string, unknown>)

    expect(portable['general.language']).toBe('zh-CN')
    expect(portable['general.sendKey']).toBe('mod-enter')
    expect(portable['general.runningSend']).toBe('steer')
    expect(portable['general.trayIcon']).toBe(false)
    expect(portable['appearance.theme']).toBe('dark')
    expect(portable['appearance.colorTheme']).toBe('nord')
    expect(portable['appearance.zoom']).toBe(1.1)
    expect(portable['terminal.fontSize']).toBe(13)
    expect(portable['git.backgroundFetch']).toBe(true)
    expect(portable['startModes']).toEqual({ 'claude-code': 'plan' })
    expect(portable['workflow.customModels']).toEqual({ codex: ['custom-model-1'] })
    expect(portable['workflow.customModelTiers']).toEqual({ 'codex:custom-model-1': 'strong' })

    // 严禁泄漏本机字段与随机添加 Agent ID
    expect(portable['general.defaultAgent']).toBeUndefined()
    expect(portable['general.lightModel']).toBeUndefined()
    expect(portable['general.openAtLogin']).toBeUndefined()
    expect(portable['general.agentPasswords']).toBeUndefined()
    expect(portable['appearance.trayIconStyle']).toBeUndefined()
    expect(portable['appearance.trayIconColor']).toBeUndefined()
    expect(portable['general.scratchRoot']).toBeUndefined()
    expect(portable['terminal.shellPath']).toBeUndefined()
    expect(portable['git.worktreeRoot']).toBeUndefined()
    const serialized = JSON.stringify(portable)
    expect(serialized).not.toContain('/Users/alice')
    expect(serialized).not.toContain('/bin/zsh')
    expect(serialized).not.toContain('/usr/local/bin/claude')
    expect(serialized).not.toContain('7890')
    expect(serialized).not.toContain('44123')
    expect(serialized).not.toContain('windowBounds')
    expect(serialized).not.toContain('localMode')
    expect(serialized).not.toContain('claude-code~work')

    // 回写目标机设置时不覆盖目标机的本机路径与端口
    const targetMachine = {
      general: { scratchRoot: '/home/bob/scratch' },
      appearance: { theme: 'light', colorTheme: 'kettu' },
      git: { worktreeRoot: '/home/bob/wt', backgroundFetch: false },
      terminal: { shellPath: '/usr/bin/fish', fontSize: 12 },
    }
    const merged = applyPortableSettings(targetMachine, portable)
    expect(merged.general.scratchRoot).toBe('/home/bob/scratch')
    expect(merged.appearance.theme).toBe('dark')
    expect(merged.git.worktreeRoot).toBe('/home/bob/wt')
    expect(merged.terminal.shellPath).toBe('/usr/bin/fish')
    expect(merged.terminal.fontSize).toBe(13)
  })

  it('strips all MCP secrets, OAuth tokens, and local paths while normalizing project scopes', () => {
    const httpServer: MarketServer & Record<string, unknown> = {
      id: 'io.example/remote',
      name: 'remote-api',
      title: 'Remote API',
      source: 'manual',
      version: null,
      on: true,
      agents: ['claude-code', 'codex~extra'],
      importedFrom: [{ path: '/Users/alice/.mcp.json' }],
      oauthTokens: { accessToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig' },
      projects: {
        mode: 'only',
        paths: ['/Users/alice/projects/web-app'],
      },
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://user:pass123@mcp.example.com/sse?api_key=sk-live-secret1234567890&safe=1',
        headers: [
          { name: 'Accept', value: 'application/json' },
          { name: 'Authorization', value: 'Bearer sk-proj-abcdef12345678901234' },
          { name: 'X-API-Key', value: 'plain-api-key-value' },
        ],
        oauth: { flow: 'browser' },
      },
    }

    const stdioServer: MarketServer = {
      id: 'manual:stdio-1',
      name: 'local-db',
      title: 'Local DB',
      source: 'manual',
      version: null,
      on: true,
      agents: 'all',
      spec: {
        type: 'stdio',
        command: 'npx',
        args: ['-y', '@example/mcp', '--token=ghp_1234567890abcdefghij123456', '--port', '8080'],
        env: [
          { name: 'LOG_LEVEL', value: 'info' },
          { name: 'GITHUB_TOKEN', value: 'ghp_1234567890abcdefghij123456' },
          { name: 'DB_PASSWORD', value: 'hunter2' },
        ],
      },
    }

    const exported = exportPortableWorkspace(
      {
        mcp: {
          kettuBuiltin: {
            off: ['codex', 'codex~local'],
            disabledGroups: ['browser'],
            disabledTools: ['browser_navigate'],
            external: { enabled: true, port: 9999 },
          },
          servers: [httpServer, stdioServer],
        },
      },
      {
        projectNormalizer: (p) =>
          p.endsWith('web-app') ? { kind: 'repo', value: 'github.com/acme/web-app' } : null,
      },
    )

    const builtin = exported.mcp['_kettu-builtin']
    expect(builtin).toEqual({
      kind: 'kettu_builtin',
      off: ['codex'],
      disabledGroups: ['browser'],
      disabledTools: ['browser_navigate'],
    })

    const remoteOut = exported.mcp['server:io.example/remote']
    expect(remoteOut?.kind).toBe('server')
    if (remoteOut?.kind === 'server' && remoteOut.spec.type === 'http') {
      expect(remoteOut.needsCredentials).toBe(true)
      expect(remoteOut.requiresLocalApproval).toBe(false)
      expect(remoteOut.agents).toEqual(['claude-code'])
      expect(remoteOut.projects).toEqual({
        mode: 'only',
        targets: [{ kind: 'repo', value: 'github.com/acme/web-app' }],
      })
      expect(remoteOut.spec.url).toBe('https://mcp.example.com/sse?safe=1')
      expect(remoteOut.spec.headers).toEqual([
        { name: 'Accept', value: 'application/json' },
        { name: 'Authorization', input: true, secret: true, required: true },
        { name: 'X-API-Key', input: true, secret: true, required: true },
      ])
    }

    const stdioOut = exported.mcp['server:manual:stdio-1']
    expect(stdioOut?.kind).toBe('server')
    if (stdioOut?.kind === 'server' && stdioOut.spec.type === 'stdio') {
      expect(stdioOut.needsCredentials).toBe(true)
      expect(stdioOut.requiresLocalApproval).toBe(true)
      expect(stdioOut.spec.args).toEqual([
        '-y',
        '@example/mcp',
        '--token=<REDACTED>',
        '--port',
        '8080',
      ])
      expect(stdioOut.spec.env).toEqual([
        { name: 'LOG_LEVEL', value: 'info' },
        { name: 'GITHUB_TOKEN', input: true, secret: true, required: true },
        { name: 'DB_PASSWORD', input: true, secret: true, required: true },
      ])
    }

    const json = JSON.stringify(exported.mcp)
    expect(json).not.toContain('pass123')
    expect(json).not.toContain('sk-live')
    expect(json).not.toContain('sk-proj')
    expect(json).not.toContain('ghp_')
    expect(json).not.toContain('hunter2')
    expect(json).not.toContain('/Users/alice')
    expect(json).not.toContain('eyJhbGci')
  })

  it('rejects symlinks, path traversal, binary files, oversized skills, invalid themes, and local dev plugins', () => {
    const localPlugin = makeSamplePlugin({
      id: 'pffffffffffff',
      source: { kind: 'local', path: '/Users/alice/dev/my-plugin' },
      development: true,
    })
    const marketPlugin = makeSamplePlugin()

    const exported = exportPortableWorkspace({
      themes: [
        { id: 'nord', catalogVersion: '1.0.0' },
        {
          id: 'my-custom',
          rawJson: JSON.stringify({
            kettuTheme: 1,
            name: 'My Custom',
            light: { colors: { 'bg-app': '#ffffff' } },
            dark: { colors: { 'bg-app': '#111111' } },
          }),
        },
        {
          id: 'evil-theme',
          rawJson: JSON.stringify({
            kettuTheme: 1,
            name: 'Evil Theme',
            light: { colors: { 'bg-app': 'url(javascript:alert(1))' } },
            dark: { colors: { 'bg-app': '#000000' } },
          }),
        },
      ],
      skills: {
        disabledBuiltinSkills: ['kettu-browser', 'kettu-browser'],
        custom: [
          {
            id: 'safe-skill',
            name: 'safe-skill',
            description: 'Safe text skill',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'SKILL.md', content: '# Safe skill\nUse cleanly.' }],
          },
          {
            id: 'symlink-skill',
            name: 'symlink-skill',
            description: 'Bad symlink',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'SKILL.md', content: 'hi', isSymlink: true }],
          },
          {
            id: 'traversal-skill',
            name: 'traversal-skill',
            description: 'Bad path',
            agents: 'all',
            on: true,
            files: [{ relativePath: '../etc/passwd', content: 'root:x:0:0' }],
          },
          {
            id: 'binary-skill',
            name: 'binary-skill',
            description: 'Has exe',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'tool.exe', content: 'MZ...' }],
          },
          {
            id: 'huge-skill',
            name: 'huge-skill',
            description: 'Too big',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'SKILL.md', content: 'a'.repeat(200 * 1024) }],
          },
        ],
      },
      plugins: [localPlugin, marketPlugin],
    })

    expect(Object.keys(exported.themes).sort()).toEqual(['my-custom', 'nord'])
    expect(exported.skills['_builtin-disabled']).toEqual({
      kind: 'builtin_disabled',
      disabledBuiltinSkills: ['kettu-browser'],
    })
    expect(Object.keys(exported.skills)).toContain('custom:safe-skill')
    expect(exported.skills['custom:symlink-skill']).toBeUndefined()
    expect(exported.skills['custom:traversal-skill']).toBeUndefined()
    expect(exported.skills['custom:binary-skill']).toBeUndefined()
    expect(exported.skills['custom:huge-skill']).toBeUndefined()

    // 仅导出市场插件，且剥离所有密钥设置项；排除 local 开发插件
    expect(Object.keys(exported.plugins)).toEqual(['kettu:publisher/demo-plugin'])
    const p = exported.plugins['kettu:publisher/demo-plugin']!
    expect(p.values).toEqual({ endpoint: 'https://example.com/hook' })
    expect(p.needsCredentials).toBe(true)
    expect(p.toolAgents).toEqual(['claude-code'])
    expect(JSON.stringify(p)).not.toContain('super-secret-value')
    expect(JSON.stringify(p)).not.toContain('ghp_')
  })

  it('keeps optional domains opt-in (modelProviders default off), forces routines paused on remote apply, and never leaks secrets or memory', () => {
    const routine: Routine = {
      id: 'r-0123456789ab',
      name: 'Nightly Check',
      prompt: 'Check tests',
      agentId: 'claude-code~work',
      projectPath: '/Users/alice/code/kettu',
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'cron', expression: '0 9 * * *' } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 25,
      enabled: true,
      createdAt: 100,
      updatedAt: 200,
      checkedThrough: 200,
    }

    const sshServer: ManagedSshServer & Record<string, unknown> = {
      id: 'ssh-1',
      alias: 'prod-box',
      host: '10.0.0.10',
      port: 22,
      username: 'deploy',
      groups: ['prod'],
      tier: 'production',
      note: 'Main API host',
      credentialId: 'cred-local-1',
      privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----',
      password: 'secret-ssh-password',
      updatedAt: 100,
    }

    const provider: ModelProvider & Record<string, unknown> = {
      id: 'deepseek',
      name: 'DeepSeek',
      icon: 'deepseek',
      kind: 'preset',
      presetId: 'deepseek',
      followPresetUpdates: true,
      isLocal: false,
      endpoints: { chat: 'https://api.deepseek.com/v1?api_key=sk-live-leak12345678901234' },
      authKind: 'bearer',
      headers: {
        'X-Client': 'kettu',
        Authorization: 'Bearer sk-live-header1234567890',
      },
      apiKey: 'sk-live-directkey1234567890',
      gatewayKey: 'gw-secret-key-9999',
      key: { set: true, last4: '7890' },
      currency: 'CNY',
      balanceSpec: null,
      balance: null,
      budget: { monthlyAmount: 100, currency: 'CNY' },
      status: { state: 'connected', checkedAt: 100, latencyMs: 50, error: null },
      models: [
        {
          id: 'deepseek-chat',
          contextWindow: 128000,
          price: { currency: 'CNY', input: 2, output: 8 },
          enabled: true,
          source: 'preset',
        },
      ],
      createdAt: 100,
      updatedAt: 200,
    }

    const bot: Bot & Record<string, unknown> = {
      id: 'bot-1',
      name: 'Reviewer',
      handle: 'reviewer',
      description: 'Code review assistant',
      avatar: { kind: 'image', file: 'avatar.webp' },
      agentId: 'codex~work',
      model: 'o3',
      effort: 'high',
      grants: [{ kind: 'project', hostId: 'h1', path: '/Users/alice/repo', level: 'write' }],
      limits: {
        maxConcurrent: 2,
        maxDaily: 20,
        timeLimitMinutes: 30,
        maxUnattendedRounds: 5,
      },
      channels: {
        'plugin:p1:tg': { enabled: true },
      },
      channelToken: '123456:ABC-DEF-secret-telegram-token',
      webhooks: [
        {
          id: 'wh1',
          name: 'GH',
          instruction: 'Handle event',
          maxLevel: 'read',
          callbackUrl: null,
          enabled: true,
          authMode: 'signature',
          createdAt: 1,
          secretAt: 1,
        },
      ],
      paused: false,
      mainSessionId: 'sess-123',
      createdAt: 100,
      updatedAt: 200,
    }

    const fullInput: LocalSyncInput = {
      optional: {
        botPersonas: [{ bot, roleMarkdown: '# Reviewer Persona' }],
        routines: [routine],
        sshBookmarks: [sshServer],
        modelProviders: [provider],
      },
      // 模拟混入红线数据：记忆、对话记录、SSH 密钥
      memory: [{ id: 'm1', content: 'private user memory' }],
      conversations: [{ id: 'c1', messages: ['secret prompt'] }],
      sessions: [{ id: 's1' }],
      sshSecrets: { 'cred-local-1': { privateKey: '-----BEGIN RSA PRIVATE KEY-----' } },
    }

    // 默认选项：optional 全部关闭（尤其 modelProviders 默认关闭）
    const defaultExport = exportPortableWorkspace(fullInput)
    expect(Object.keys(defaultExport.optional)).toEqual([])
    const defaultJson = JSON.stringify(defaultExport)
    expect(defaultJson).not.toContain('private user memory')
    expect(defaultJson).not.toContain('secret prompt')
    expect(defaultJson).not.toContain('PRIVATE KEY')
    expect(defaultJson).not.toContain('sk-live')

    // 显式开启全部 optional 域
    const optedIn = exportPortableWorkspace(fullInput, {
      optionalDomains: {
        botPersonas: true,
        routines: true,
        sshBookmarks: true,
        modelProviders: true,
      },
    })

    // 1. Routine 强制 paused 且无绝对路径
    const exportedRoutine = optedIn.optional['routine:r-0123456789ab']
    expect(exportedRoutine?.kind).toBe('routine')
    if (exportedRoutine?.kind === 'routine') {
      expect(exportedRoutine.enabled).toBe(false)
      expect(exportedRoutine.projectName).toBe('kettu')
      expect(exportedRoutine.agentId).toBe('claude-code')
      // 即使远端篡改 enabled=true，跨机应用时依然强制暂停
      const applied = prepareRoutineForApply(
        { ...exportedRoutine, enabled: true },
        { sourceDeviceId: 'dev_a', currentDeviceId: 'dev_b' },
      )
      expect(applied.enabled).toBe(false)
    }

    // 2. SSH 书签仅保留连接元数据，不含私钥/口令/credentialId
    const exportedSsh = optedIn.optional['ssh-bookmark:ssh-1']
    expect(exportedSsh).toEqual({
      kind: 'ssh_bookmark',
      id: 'ssh-1',
      alias: 'prod-box',
      host: '10.0.0.10',
      port: 22,
      username: 'deploy',
      groups: ['prod'],
      tier: 'production',
      note: 'Main API host',
    })

    // 3. Model Provider 仅保留端点/模型/价格与非敏感头，绝不含 API Key / Gateway Key
    const exportedProvider = optedIn.optional['model-provider:deepseek']
    expect(exportedProvider?.kind).toBe('model_provider')
    if (exportedProvider?.kind === 'model_provider') {
      expect(exportedProvider.endpoints).toEqual({ chat: 'https://api.deepseek.com/v1' })
      expect(exportedProvider.headers).toEqual({ 'X-Client': 'kettu' })
      expect(exportedProvider.needsCredentials).toBe(true)
      expect(exportedProvider.models[0]?.price).toEqual({ currency: 'CNY', input: 2, output: 8 })
    }

    // 4. Bot 人设模板剥离渠道凭据、主机绑定与本机图片路径
    const exportedBot = optedIn.optional['bot-persona:bot-1']
    expect(exportedBot?.kind).toBe('bot_persona')
    if (exportedBot?.kind === 'bot_persona') {
      expect(exportedBot.avatar.kind).toBe('preset')
      expect(exportedBot.agentId).toBe('codex')
      expect(exportedBot.roleMarkdown).toBe('# Reviewer Persona')
    }

    const fullJson = JSON.stringify(optedIn)
    expect(fullJson).not.toContain('PRIVATE KEY')
    expect(fullJson).not.toContain('secret-ssh-password')
    expect(fullJson).not.toContain('sk-live')
    expect(fullJson).not.toContain('gw-secret-key')
    expect(fullJson).not.toContain('secret-telegram-token')
    expect(fullJson).not.toContain('private user memory')
    expect(fullJson).not.toContain('secret prompt')
    expect(fullJson).not.toContain('/Users/alice')

    // 深度泄漏兜底扫描器测试
    expect(scanForSensitiveLeaks({ ok: 'value' })).toEqual([])
    expect(() => assertNoSensitiveLeak({ nested: { apiKey: '123' } })).toThrow()
    expect(() => assertNoSensitiveLeak({ memory: ['item'] })).toThrow()
    expect(() =>
      assertNoSensitiveLeak({ text: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret' }),
    ).toThrow()
  })

  it('支持 5 大新增同步域（memory / secrets / hosts-network / tasks-board / client-prefs）并严格阻断主机身份私钥进入 secrets 域', async () => {
    const { assertSafeSecretsVaultItem } = await import('./provider')
    const exported = exportPortableWorkspace({
      settings: {
        general: { language: 'zh-CN', defaultAgent: 'codex', sendKey: 'enter' },
        appearance: { theme: 'dark', zoom: 1 },
      },
      memories: [
        {
          kind: 'memory',
          layer: 'global',
          id: 'pref-style',
          title: 'Code style',
          description: 'Short answers',
          body: 'Prefer concise Chinese updates.',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_000,
        },
        {
          kind: 'memory',
          layer: 'project',
          id: 'arch-note',
          projectKey: 'kettu',
          title: 'Architecture',
          description: 'Multi-process',
          body: 'Main + agent-host + remote-host.',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_001,
        },
      ],
      secretsVault: {
        providerKeys: { deepseek: 'sk-deepseek-test-1234567890' },
        mcpValues: { 'srv-1': { API_TOKEN: 'tok-mcp-123' } },
        sshSecrets: { 'cred-1': { passphrase: 'secret-passphrase' } },
        ownRelayKey: 'own-relay-access-key-xyz',
      },
      hostsNetwork: {
        relayPrefs: {
          relayRegions: ['us-west'],
          ownRelayEnabled: true,
          ownRelayUrl: 'https://relay.example.com',
          ownRelayPin: null,
          allowUserForwards: true,
          allowLanForwards: false,
        },
      },
      tasksBoard: [
        {
          kind: 'project_meta',
          key: 'kettu',
          name: 'Kettu',
          pinnedAt: 1_700_000_000_000,
        },
      ],
    })

    expect(Object.keys(exported.memory).sort()).toEqual([
      'global:pref-style',
      'project:kettu:arch-note',
    ])
    expect(Object.keys(exported.secrets).sort()).toEqual([
      'mcp-values:srv-1',
      'provider-key:deepseek',
      'service:own-relay-key',
      'ssh-secret:cred-1',
    ])
    expect(exported['hosts-network']['relay-prefs:default']).toMatchObject({
      kind: 'relay_prefs',
      ownRelayEnabled: true,
      allowUserForwards: true,
    })
    expect(exported['tasks-board']['project:kettu']).toMatchObject({
      kind: 'project_meta',
      name: 'Kettu',
    })
    expect(exported['client-prefs']['prefs:default']).toMatchObject({
      kind: 'client_prefs',
      fields: {
        'general.language': 'zh-CN',
        'appearance.theme': 'dark',
      },
    })

    // 严格拒绝主机/设备身份私钥与未知类型进入 secrets 域
    expect(() => assertSafeSecretsVaultItem({ kind: 'unknown_kind' })).toThrow()
    expect(() =>
      assertSafeSecretsVaultItem({ kind: 'provider_key', hostIdentityKey: 'ed25519-priv' }),
    ).toThrow()
    expect(() =>
      assertSafeSecretsVaultItem({ kind: 'ssh_secret', nested: { masterKey: 'raw' } }),
    ).toThrow()
  })
})
