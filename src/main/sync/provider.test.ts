import { describe, expect, it } from 'vitest'
import type { Bot } from '@shared/bots'
import {
  CONFIG_SYNC_DOMAINS,
  decodeSyncItemId,
  encodeSyncItemId,
  isValidSyncItemId,
} from '@shared/config-sync'
import type { MarketServer } from '@shared/marketplace'
import type { InstalledKettuPlugin } from '@shared/plugins'
import type { ModelProvider } from '@shared/providers'
import type { Routine } from '@shared/routines'
import type { ManagedSshServer } from '@shared/ssh-vault'
import {
  disambiguatedPortableProjectKey,
  portableProjectKeyForLabel,
} from '../../agent-host/sync-bridge'
import {
  applyPortableSettings,
  assertNoSensitiveLeak,
  exportPortableWorkspace,
  extractPortableSettings,
  prepareBotPersonaForApply,
  prepareRoutineForApply,
  sanitizeBotPersona,
  sanitizeOwnRelay,
  sanitizePluginItem,
  sanitizeSshBookmark,
  sanitizeSshCredential,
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
        scratchSessionSubdirs: false,
        lightModel: { mode: 'pinned', agentId: 'claude-code~work', model: 'fast' },
        agentPasswords: true,
      },
      appearance: {
        theme: 'dark',
        colorTheme: 'nord',
        macSyncAppBundleIcon: true,
        trayIconStyle: 'brand',
        backgroundMotion: true,
        trayIconColor: '#3C85E9',
        textSize: 'large',
        codeSize: 'default',
        conversationWidth: 'wide',
        codeBlockWrap: true,
        codeBlockExpand: false,
        zoom: 1.1,
        uiSize: 16,
        sidebarStyle: 'activity',
        sidebarArrangement: 'flat',
        sidebarActivityTime: false,
        sidebarOrder: [
          'overview',
          'marketplace',
          'artifacts',
          'routines',
          'usage',
          'remoteDesktop',
        ],
        sidebarHidden: ['usage'],
      },
      thread: {
        promptCacheExpiryNotice: false,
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
        newSessionWorkspace: 'worktree',
        autoFixMaxFailures: 3,
      },
      startModes: {
        'claude-code': 'plan',
        'claude-code~work': 'bypassPermissions',
      },
      atLimit: {
        codex: {
          mode: 'swap',
          to: [
            { agent: 'claude-code', model: 'claude-opus-4-6' },
            { agent: 'claude-code~work', model: 'claude-opus-4-6' },
          ],
        },
        'claude-code~work': { mode: 'stop', to: [] },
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
      updates: {
        automatic: 'notify',
        source: 'github',
        channel: 'beta',
        autoUpdateSafeExtensions: false,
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
    expect(portable['appearance.uiSize']).toBeUndefined()
    expect(portable['appearance.sidebarStyle']).toBe('activity')
    expect(portable['appearance.sidebarArrangement']).toBe('flat')
    expect(portable['appearance.sidebarActivityTime']).toBe(false)
    expect(portable['thread.promptCacheExpiryNotice']).toBe(false)
    expect(portable['terminal.fontSize']).toBe(13)
    expect(portable['git.backgroundFetch']).toBe(true)
    expect(portable['git.newSessionWorkspace']).toBe('worktree')
    expect(portable['startModes']).toEqual({ 'claude-code': 'plan' })
    expect(portable['atLimit']).toEqual({
      codex: { mode: 'swap', to: [{ agent: 'claude-code', model: 'claude-opus-4-6' }] },
    })
    expect(portable['workflow.customModels']).toEqual({ codex: ['custom-model-1'] })
    expect(portable['workflow.customModelTiers']).toEqual({ 'codex:custom-model-1': 'strong' })
    expect(portable['updates.automatic']).toBe('notify')
    expect(portable['updates.source']).toBe('github')
    expect(portable['updates.autoUpdateSafeExtensions']).toBe(false)

    // 严禁泄漏本机字段与随机添加 Agent ID
    expect(portable['updates.channel']).toBeUndefined()
    expect(portable['general.defaultAgent']).toBeUndefined()
    expect(
      extractPortableSettings({
        general: { defaultAgent: null, defaultAgentUnset: 'last', lastUsedAgent: 'codex' },
      }),
    ).toEqual({ 'general.defaultAgent': null, 'general.defaultAgentUnset': 'last' })
    expect(portable['general.lightModel']).toBeUndefined()
    expect(portable['general.openAtLogin']).toBeUndefined()
    expect(portable['general.agentPasswords']).toBeUndefined()
    expect(portable['appearance.macSyncAppBundleIcon']).toBeUndefined()
    expect(portable['appearance.trayIconStyle']).toBeUndefined()
    expect(portable['appearance.trayIconColor']).toBeUndefined()
    expect(portable['appearance.backgroundMotion']).toBeUndefined()
    expect(portable['general.scratchRoot']).toBeUndefined()
    expect(portable['general.scratchSessionSubdirs']).toBeUndefined()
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

    // Applying portable settings must not overwrite target machine paths, ports, or update channel.
    const targetMachine = {
      general: { scratchRoot: '/home/bob/scratch', scratchSessionSubdirs: true },
      appearance: { theme: 'light', colorTheme: 'kettu', sidebarActivityTime: true },
      thread: { promptCacheExpiryNotice: true },
      git: { worktreeRoot: '/home/bob/wt', backgroundFetch: false, newSessionWorkspace: 'local' },
      terminal: { shellPath: '/usr/bin/fish', fontSize: 12 },
      updates: {
        automatic: 'download',
        source: 'auto',
        channel: 'stable',
        autoUpdateSafeExtensions: true,
      },
    }
    const merged = applyPortableSettings(targetMachine, {
      ...portable,
      'updates.channel': 'beta',
    })
    expect(merged.general.scratchRoot).toBe('/home/bob/scratch')
    expect(merged.general.scratchSessionSubdirs).toBe(true)
    expect(merged.appearance.theme).toBe('dark')
    expect(merged.appearance.sidebarActivityTime).toBe(false)
    expect(merged.thread.promptCacheExpiryNotice).toBe(false)
    expect(merged.git.worktreeRoot).toBe('/home/bob/wt')
    expect(merged.git.newSessionWorkspace).toBe('worktree')
    expect(merged.terminal.shellPath).toBe('/usr/bin/fish')
    expect(merged.terminal.fontSize).toBe(13)
    expect(merged.updates.automatic).toBe('notify')
    expect(merged.updates.source).toBe('github')
    expect(merged.updates.autoUpdateSafeExtensions).toBe(false)
    expect(merged.updates.channel).toBe('stable')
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
      reportPolicy: 'on_error',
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
      expect(exportedRoutine.reportPolicy).toBe('on_error')
      // 即使远端篡改 enabled=true，跨机应用时依然强制暂停
      const applied = prepareRoutineForApply(
        { ...exportedRoutine, enabled: true },
        { sourceDeviceId: 'dev_a', currentDeviceId: 'dev_b' },
      )
      expect(applied.enabled).toBe(false)
    }

    // 2. SSH bookmark keeps connection metadata & credentialId while stripping privateKey/password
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
      credentialId: 'cred-local-1',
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
      expect(exportedBot.syncMode).toBe('single_host')
    }

    const withOwner = sanitizeBotPersona(
      { bot, roleMarkdown: '# Reviewer Persona' },
      { hostId: 'host-mac-studio', hostName: 'Mac Studio', deviceId: 'dev-a' },
    )
    expect(withOwner.syncMode).toBe('single_host')
    expect(withOwner.homeHostId).toBe('host-mac-studio')
    expect(withOwner.homeHostName).toBe('Mac Studio')
    expect(withOwner.homeDeviceId).toBe('dev-a')
    expect(() => assertNoSensitiveLeak(withOwner)).not.toThrow()

    const replica = sanitizeBotPersona(
      { bot: { ...bot, syncMode: 'replica' }, roleMarkdown: '# Reviewer Persona' },
      { hostId: 'host-mac-studio', hostName: 'Mac Studio', deviceId: 'dev-a' },
    )
    expect(replica.syncMode).toBe('replica')
    expect(replica.homeHostId).toBeUndefined()

    const legacyPrepared = prepareBotPersonaForApply(
      { ...withOwner, syncMode: undefined, homeHostId: undefined, homeDeviceId: undefined },
      { sourceDeviceId: 'dev-legacy' },
    )
    expect(legacyPrepared.syncMode).toBe('single_host')
    expect(legacyPrepared.homeDeviceId).toBe('dev-legacy')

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
        appearance: { theme: 'dark', zoom: 1, sidebarActivityTime: false },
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
        'appearance.sidebarActivityTime': false,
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

  it('全 13 域导出的含冒号/斜杠/GitHub URL/Unicode/超长逻辑 itemId 经 encodeSyncItemId 后全部严格合法且载荷保留原始业务 ID', () => {
    const githubSkillId = 'github:GaryLee271/agent-skills/skills/project-orchestration'
    const longGithubPluginUrl = `https://github.com/KettuAI/${'super-long-plugin-repository-name-'.repeat(4)}demo`
    const githubPlugin = makeSamplePlugin({
      id: 'paaaaaaaaaaaa',
      source: { kind: 'github', url: longGithubPluginUrl },
      origin: longGithubPluginUrl,
    })

    const exported = exportPortableWorkspace(
      {
        settings: { general: { language: 'zh-CN' } },
        themes: [{ id: 'nord', catalogVersion: '1.0.0' }],
        skills: {
          disabledBuiltinSkills: ['kettu-browser'],
          refs: [
            {
              id: githubSkillId,
              name: 'project-orchestration',
              description: 'GitHub skill with slashes',
              source: 'github',
              origin:
                'https://github.com/GaryLee271/agent-skills/tree/main/skills/project-orchestration',
              version: '1.0.0',
              agents: 'all',
              on: true,
            },
          ],
          custom: [
            {
              id: 'local:custom-中文..skill',
              name: 'custom-cn',
              description: 'Custom skill',
              agents: 'all',
              on: true,
              files: [{ relativePath: 'SKILL.md', content: '# cn' }],
            },
          ],
        },
        mcp: {
          kettuBuiltin: { off: [], disabledGroups: [], disabledTools: [] },
          servers: [
            {
              id: 'io.example/remote:v2',
              name: 'remote-v2',
              title: 'Remote V2',
              source: 'manual',
              version: null,
              on: true,
              agents: 'all',
              spec: {
                type: 'http',
                transport: 'streamable-http',
                url: 'https://mcp.example.com/v2',
                headers: [],
              },
            },
          ],
        },
        workflows: [{ id: 'release..check 2', name: 'release', content: 'steps: []\n' }],
        commandsRoles: [{ id: '部署 指南', kind: 'command', name: 'deploy', content: '# Deploy' }],
        plugins: [makeSamplePlugin(), githubPlugin],
        memories: [
          {
            kind: 'memory',
            layer: 'project',
            id: 'note-1',
            projectKey: 'org/中文项目',
            title: 'Note',
            description: 'Desc',
            body: 'Body',
            source: { agentId: null, sessionId: null },
            updatedAt: 1_700_000_000_000,
          },
        ],
        secretsVault: {
          pluginSecrets: {
            [`github:${longGithubPluginUrl}`]: { token: 'secret-val' },
          },
          ownRelayKey: 'relay-key-123',
        },
        hostsNetwork: {
          relayPrefs: { ownRelayEnabled: true },
          hostAliases: [{ hostId: 'host:1/a', displayName: 'Dev Box' }],
        },
        tasksBoard: [
          {
            kind: 'project_meta',
            key: 'github.com/KettuAI/Kettu',
            name: 'Kettu',
            pinnedAt: 1_700_000_000_000,
          },
        ],
      },
      {
        optionalDomains: {
          botPersonas: true,
          routines: true,
          sshBookmarks: true,
          modelProviders: true,
        },
      },
    )

    // 校验所有集合域导出的每一个键编码后均满足云端/中继校验契约
    for (const domain of CONFIG_SYNC_DOMAINS) {
      if (domain === 'settings') continue
      for (const logicalId of Object.keys(exported[domain])) {
        const wireId = encodeSyncItemId(logicalId)
        expect(isValidSyncItemId(wireId)).toBe(true)
        expect(encodeSyncItemId(wireId)).toBe(wireId)
      }
    }

    // GitHub Skill（含冒号与多层斜杠）可逆编码且载荷保留完整原始业务 id
    const ghSkillKey = `ref:${githubSkillId}`
    const ghSkillWire = encodeSyncItemId(ghSkillKey)
    expect(isValidSyncItemId(ghSkillWire)).toBe(true)
    expect(decodeSyncItemId(ghSkillWire)).toBe(ghSkillKey)
    const ghSkillPayload = exported.skills[ghSkillKey]
    expect(ghSkillPayload?.kind === 'ref' ? ghSkillPayload.id : null).toBe(githubSkillId)

    // 超 128 字符 GitHub URL 插件走哈希截断，同时载荷保留完整 URL 与业务 id
    const longPluginKey = `github:${longGithubPluginUrl}`
    const longPluginWire = encodeSyncItemId(longPluginKey)
    expect(isValidSyncItemId(longPluginWire)).toBe(true)
    expect(longPluginWire.length).toBeLessThanOrEqual(128)
    expect(exported.plugins[longPluginKey]?.id).toBe(longPluginKey)
    expect(exported.plugins[longPluginKey]?.source).toEqual({
      kind: 'github',
      url: longGithubPluginUrl,
    })

    // 已有纯安全短键原样透传
    expect(encodeSyncItemId('_builtin-disabled')).toBe('_builtin-disabled')
    expect(encodeSyncItemId('_kettu-builtin')).toBe('_kettu-builtin')
    expect(encodeSyncItemId('nord')).toBe('nord')
  })

  it('中文/日文/韩文/混合前缀与含空格项目的 memory 和 tasks-board 导出无撞 Key 覆盖、载荷保留原始名称且可逆编码（#4913）', () => {
    const projectFixtures = [
      { folderName: '个人项目', projectName: '我的个人笔记' },
      { folderName: '工作项目', projectName: '工作项目' },
      { folderName: 'mes看板', projectName: 'MES 看板' },
      { folderName: 'mes后端', projectName: 'MES 后端' },
      { folderName: 'My Project', projectName: 'My Project' },
      { folderName: '日本語プロジェクト', projectName: '日本語プロジェクト' },
      { folderName: '개인프로젝트', projectName: '개인프로젝트' },
      { folderName: 'Kettu', projectName: 'Kettu' },
    ]

    const exported = exportPortableWorkspace({
      memories: projectFixtures.map((proj, index) => ({
        kind: 'memory',
        layer: 'project',
        id: 'shared-entry-id',
        projectKey: portableProjectKeyForLabel(proj.folderName),
        projectName: proj.projectName,
        folderName: proj.folderName,
        title: `Title ${index}`,
        description: `Desc ${index}`,
        body: `Body for ${proj.folderName}`,
        source: { agentId: null, sessionId: null },
        updatedAt: 1_700_000_000_000 + index,
      })),
      tasksBoard: projectFixtures.map((proj, index) => ({
        kind: 'project_meta',
        key: portableProjectKeyForLabel(proj.folderName),
        name: proj.projectName,
        folderName: proj.folderName,
        pinnedAt: 1_700_000_000_000 + index,
      })),
    })

    // 所有项目的同 ID 记忆与项目元数据全部独立导出，零碰撞、零覆盖
    expect(Object.keys(exported.memory)).toHaveLength(projectFixtures.length)
    expect(Object.keys(exported['tasks-board'])).toHaveLength(projectFixtures.length)

    // 既有纯 ASCII 目录保持旧键兼容
    expect(exported['tasks-board']['project:kettu']).toMatchObject({
      kind: 'project_meta',
      key: 'kettu',
      name: 'Kettu',
      folderName: 'Kettu',
    })
    expect(exported.memory['project:kettu:shared-entry-id']).toMatchObject({
      projectKey: 'kettu',
      projectName: 'Kettu',
      folderName: 'Kettu',
    })

    // 校验所有导出的逻辑键经 PR #4933 encodeSyncItemId 后全部严格合法且无损可逆解码，载荷保留原始 folderName / projectName
    for (const proj of projectFixtures) {
      const key = portableProjectKeyForLabel(proj.folderName)
      const memLogical = `project:${key}:shared-entry-id`
      const metaLogical = `project:${key}`

      expect(exported.memory[memLogical]).toMatchObject({
        projectKey: key,
        projectName: proj.projectName,
        folderName: proj.folderName,
      })
      expect(exported['tasks-board'][metaLogical]).toMatchObject({
        key,
        name: proj.projectName,
        folderName: proj.folderName,
      })

      const memWire = encodeSyncItemId(memLogical)
      const metaWire = encodeSyncItemId(metaLogical)
      expect(isValidSyncItemId(memWire)).toBe(true)
      expect(isValidSyncItemId(metaWire)).toBe(true)
      expect(decodeSyncItemId(memWire)).toBe(memLogical)
      expect(decodeSyncItemId(metaWire)).toBe(metaLogical)
    }
  })

  it('validates format 2 theme packages and rejects unsafe CSS or missing assets in theme sync export', () => {
    const pngBase64 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ]).toString('base64')
    const validManifest = JSON.stringify({
      kettuTheme: 2,
      name: 'Studio Glass',
      backgrounds: { window: { src: 'assets/bg.png' } },
      dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
    })

    const exported = exportPortableWorkspace({
      themes: [
        { id: 'nord', catalogVersion: '1.2.3' },
        { id: 'plugin-theme', pluginId: 'some-plugin', catalogVersion: '1.0.0' },
        {
          id: 'studio-glass',
          packageFiles: [
            { path: 'theme.json', dataBase64: Buffer.from(validManifest).toString('base64') },
            {
              path: 'theme.css',
              dataBase64: Buffer.from('.a { background: url("assets/bg.png"); }').toString(
                'base64',
              ),
            },
            { path: 'assets/bg.png', dataBase64: pngBase64 },
          ],
        },
        {
          id: 'bad-css-pack',
          packageFiles: [
            { path: 'theme.json', dataBase64: Buffer.from(validManifest).toString('base64') },
            {
              path: 'theme.css',
              dataBase64: Buffer.from('@import "https://evil.test/x.css";').toString('base64'),
            },
            { path: 'assets/bg.png', dataBase64: pngBase64 },
          ],
        },
      ],
    })

    expect(Object.keys(exported.themes).sort()).toEqual(['nord', 'studio-glass'])
    expect(exported.themes['nord']).toEqual({
      kind: 'catalog',
      id: 'nord',
      catalogVersion: '1.2.3',
    })
    expect(exported.themes['studio-glass']).toMatchObject({
      kind: 'custom',
      id: 'studio-glass',
    })
    if (exported.themes['studio-glass']?.kind === 'custom') {
      expect(exported.themes['studio-glass'].packageFiles?.map((f) => f.path)).toEqual([
        'assets/bg.png',
        'theme.css',
        'theme.json',
      ])
    }
  })

  it('disambiguates colliding raw projectKey entries in exportPortableWorkspace instead of overwriting', () => {
    const exported = exportPortableWorkspace({
      memories: [
        {
          kind: 'memory',
          layer: 'project',
          id: 'same-note',
          projectKey: 'app',
          projectName: 'Customer A',
          folderName: 'app',
          title: 'Note A',
          description: 'Customer A',
          body: 'A only',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_001,
        },
        {
          kind: 'memory',
          layer: 'project',
          id: 'same-note',
          projectKey: 'app',
          projectName: 'Customer B',
          folderName: 'app',
          title: 'Note B',
          description: 'Customer B',
          body: 'B only',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_002,
        },
      ],
      tasksBoard: [
        { kind: 'project_meta', key: 'app', name: 'Customer A', folderName: 'app' },
        { kind: 'project_meta', key: 'app', name: 'Customer B', folderName: 'app' },
      ],
    })

    const keyA = disambiguatedPortableProjectKey('app', 'name:customer a')
    const keyB = disambiguatedPortableProjectKey('app', 'name:customer b')
    expect(Object.keys(exported.memory).sort()).toEqual(
      [`project:${keyA}:same-note`, `project:${keyB}:same-note`].sort(),
    )
    expect(exported.memory[`project:${keyA}:same-note`]?.body).toBe('A only')
    expect(exported.memory[`project:${keyB}:same-note`]?.body).toBe('B only')
    expect(Object.keys(exported['tasks-board']).sort()).toEqual(
      [`project:${keyA}`, `project:${keyB}`].sort(),
    )
    expect(exported['tasks-board'][`project:${keyA}`]?.name).toBe('Customer A')
    expect(exported['tasks-board'][`project:${keyB}`]?.name).toBe('Customer B')
  })

  it('exports memory.providers routing config under the settings domain without triggering memory leak checks', () => {
    const pluginBackend = 'plugin:p0123456789ab:mem0' as const
    const exported = exportPortableWorkspace({
      settings: {},
      memoryProviders: {
        defaultBackend: 'builtin',
        layerOverrides: { global: pluginBackend, project: null },
      },
    })
    expect(exported.settings['memory.providers']).toEqual({
      defaultBackend: 'builtin',
      layerOverrides: { global: pluginBackend },
    })
  })

  it('exports portable SSH managed credentials, preserves bookmark signIn/credentialId, and excludes local key_file/ssh_agent paths', () => {
    const managedKey = {
      id: 'cred-key-1',
      name: 'Prod Key',
      authType: 'managed_key' as const,
      keyAlgorithm: 'ssh-ed25519',
      keyFingerprint: 'SHA256:fingerprint123',
      hasPassphrase: true,
      updatedAt: 100,
    }
    const managedPass = {
      id: 'cred-pass-1',
      name: 'Staging Pass',
      authType: 'managed_password' as const,
      updatedAt: 100,
    }
    const localKeyFile = {
      id: 'cred-file-1',
      name: 'Local File Key',
      authType: 'key_file' as const,
      keyFilePath: '/Users/alice/.ssh/id_ed25519',
      updatedAt: 100,
    }
    const localAgent = {
      id: 'cred-agent-1',
      name: 'Local 1Password Agent',
      authType: 'ssh_agent' as const,
      agentProvider: 'custom' as const,
      agentSocketPath: '/Users/alice/agent.sock',
      updatedAt: 100,
    }

    expect(sanitizeSshCredential(managedKey)).toEqual({
      kind: 'ssh_credential',
      id: 'cred-key-1',
      name: 'Prod Key',
      authType: 'managed_key',
      keyAlgorithm: 'ssh-ed25519',
      keyFingerprint: 'SHA256:fingerprint123',
      hasPassphrase: true,
    })
    expect(sanitizeSshCredential(managedPass)).toEqual({
      kind: 'ssh_credential',
      id: 'cred-pass-1',
      name: 'Staging Pass',
      authType: 'managed_password',
    })
    expect(sanitizeSshCredential(localKeyFile)).toBeNull()
    expect(sanitizeSshCredential(localAgent)).toBeNull()

    const servers: ManagedSshServer[] = [
      {
        id: 'srv-managed',
        alias: 'prod-a',
        host: '10.0.0.1',
        port: 22,
        username: 'deploy',
        groups: ['prod'],
        tier: 'production',
        note: 'uses managed key',
        signIn: 'credential',
        credentialId: 'cred-key-1',
        updatedAt: 100,
      },
      {
        id: 'srv-local-keyfile',
        alias: 'local-b',
        host: '10.0.0.2',
        port: 22,
        username: 'ops',
        groups: [],
        tier: 'standard',
        note: 'uses local key file',
        signIn: 'credential',
        credentialId: 'cred-file-1',
        updatedAt: 100,
      },
      {
        id: 'srv-config',
        alias: 'cfg-c',
        host: '10.0.0.3',
        port: 22,
        username: 'root',
        groups: [],
        tier: 'standard',
        note: 'system ssh config',
        signIn: 'ssh_config',
        source: 'ssh_config',
        configFile: '/Users/alice/.ssh/config',
        credentialId: 'cred-key-1',
        updatedAt: 100,
      },
    ]

    const exported = exportPortableWorkspace(
      {
        hostsNetwork: {
          sshBookmarks: servers,
          sshCredentials: [managedKey, managedPass, localKeyFile, localAgent],
        },
        optional: {
          sshBookmarks: servers,
          sshCredentials: [managedKey, managedPass, localKeyFile, localAgent],
        },
      },
      { optionalDomains: { sshBookmarks: true } },
    )

    for (const bucket of [exported['hosts-network'], exported.optional]) {
      expect(bucket['ssh-credential:cred-key-1']).toEqual({
        kind: 'ssh_credential',
        id: 'cred-key-1',
        name: 'Prod Key',
        authType: 'managed_key',
        keyAlgorithm: 'ssh-ed25519',
        keyFingerprint: 'SHA256:fingerprint123',
        hasPassphrase: true,
      })
      expect(bucket['ssh-credential:cred-pass-1']).toEqual({
        kind: 'ssh_credential',
        id: 'cred-pass-1',
        name: 'Staging Pass',
        authType: 'managed_password',
      })
      expect(bucket['ssh-credential:cred-file-1']).toBeUndefined()
      expect(bucket['ssh-credential:cred-agent-1']).toBeUndefined()
      expect(bucket['ssh-bookmark:srv-managed']).toMatchObject({
        signIn: 'credential',
        credentialId: 'cred-key-1',
      })
      expect(bucket['ssh-bookmark:srv-local-keyfile']).toMatchObject({
        signIn: 'credential',
      })
      expect(
        (bucket['ssh-bookmark:srv-local-keyfile'] as { credentialId?: string }).credentialId,
      ).toBeUndefined()
      expect(bucket['ssh-bookmark:srv-config']).toMatchObject({
        signIn: 'ssh_config',
      })
      expect(
        (bucket['ssh-bookmark:srv-config'] as { credentialId?: string }).credentialId,
      ).toBeUndefined()
    }

    const dumped = JSON.stringify(exported)
    expect(dumped).not.toContain('/Users/alice')
    expect(dumped).not.toContain('keyFilePath')
    expect(dumped).not.toContain('agentSocketPath')
    expect(sanitizeSshBookmark(servers[0]!)).toMatchObject({
      signIn: 'credential',
      credentialId: 'cred-key-1',
    })
  })

  it('exports ownRelays as per-relay records in hosts-network instead of packing them inside relay-prefs:default', () => {
    expect(
      sanitizeOwnRelay({
        id: 'home',
        name: 'Home',
        url: 'https://home.example.com?token=secret',
        pin: null,
        enabled: true,
      }),
    ).toEqual({
      kind: 'own_relay',
      id: 'home',
      name: 'Home',
      url: 'https://home.example.com/',
      pin: null,
      enabled: true,
    })

    const exported = exportPortableWorkspace({
      hostsNetwork: {
        ownRelays: [
          { id: 'home', name: 'Home', url: 'https://home.example.com', pin: null, enabled: true },
          { id: 'lab', name: 'Lab', url: 'https://lab.example.com', pin: null, enabled: false },
        ],
        relayPrefs: {
          relayRegions: ['us-west'],
          officialRelay: true,
          communityRelay: false,
          allowUserForwards: true,
        },
      },
    })

    expect(exported['hosts-network']['own-relay:home']).toEqual({
      kind: 'own_relay',
      id: 'home',
      name: 'Home',
      url: 'https://home.example.com/',
      pin: null,
      enabled: true,
    })
    expect(exported['hosts-network']['own-relay:lab']).toEqual({
      kind: 'own_relay',
      id: 'lab',
      name: 'Lab',
      url: 'https://lab.example.com/',
      pin: null,
      enabled: false,
    })
    const relayPrefs = exported['hosts-network']['relay-prefs:default']
    expect(relayPrefs).toMatchObject({
      kind: 'relay_prefs',
      relayRegions: ['us-west'],
      officialRelay: true,
      communityRelay: false,
      allowUserForwards: true,
    })
    expect((relayPrefs as Record<string, unknown>).ownRelays).toBeUndefined()
    expect((relayPrefs as Record<string, unknown>).ownRelayEnabled).toBeUndefined()
    expect((relayPrefs as Record<string, unknown>).ownRelayUrl).toBeUndefined()
  })

  it('sets hasNativeBinary in sanitizePluginItem() when contents.native is true without stdio MCP (#7611)', () => {
    const base = makeSamplePlugin()
    const nativeOnly = makeSamplePlugin({
      contents: {
        ...base.contents,
        native: true,
        script: null,
        permissions: [],
        servers: [],
      },
    })
    const sanitizedNative = sanitizePluginItem(nativeOnly)
    expect(sanitizedNative).not.toBeNull()
    expect(sanitizedNative?.hasScript).toBe(false)
    expect(sanitizedNative?.hasNativeBinary).toBe(true)

    const plain = makeSamplePlugin({
      contents: {
        ...base.contents,
        script: null,
        permissions: [],
        servers: [],
      },
    })
    const sanitizedPlain = sanitizePluginItem(plain)
    expect(sanitizedPlain).not.toBeNull()
    expect(sanitizedPlain?.hasNativeBinary).toBeUndefined()
  })

  it('allows non-sensitive plugin setting keys while stripping true secrets and keeping host-local guards (#7542)', () => {
    const plugin = makeSamplePlugin({
      values: {
        endpoint: 'https://example.com/hook',
        binaryPath: '/opt/my-plugin/bin/cli',
        shellPath: '/bin/zsh',
        configDir: '.my-plugin',
        memory: true,
        sessions: '10',
        threads: '4',
        accessToken: 'plain-access-token',
        oauthToken: 'plain-oauth-token',
        refreshToken: 'plain-refresh-token',
        sshKey: 'plain-ssh-key',
        secrets: 'plain-secrets-str',
        secretValues: 'plain-secret-values',
        apiKey: 'plain-api-key',
        inlineBearer: 'Bearer secret_bearer_token_12345',
      },
      channelKinds: {
        sessions: ['permission', 'error'],
        threads: ['turnEnded'],
        'auth-alerts': ['error'],
      },
    })

    const exported = exportPortableWorkspace({
      settings: { appearance: { theme: 'dark' } },
      plugins: [plugin],
    })

    const clean = exported.plugins['kettu:publisher/demo-plugin']
    expect(clean).toBeDefined()
    expect(clean?.values).toEqual({
      endpoint: 'https://example.com/hook',
      binaryPath: '/opt/my-plugin/bin/cli',
      shellPath: '/bin/zsh',
      configDir: '.my-plugin',
      memory: true,
      sessions: '10',
      threads: '4',
    })
    expect(clean?.channelKinds).toEqual({
      sessions: ['permission', 'error'],
      threads: ['turnEnded'],
      'auth-alerts': ['error'],
    })
    expect(clean?.needsCredentials).toBe(true)

    const dumped = JSON.stringify(clean)
    expect(dumped).not.toContain('plain-access-token')
    expect(dumped).not.toContain('plain-oauth-token')
    expect(dumped).not.toContain('plain-refresh-token')
    expect(dumped).not.toContain('plain-ssh-key')
    expect(dumped).not.toContain('plain-secrets-str')
    expect(dumped).not.toContain('plain-secret-values')
    expect(dumped).not.toContain('plain-api-key')
    expect(dumped).not.toContain('secret_bearer_token')

    // Defense-in-depth scanner accepts legitimate plugin setting values, rejects secret keys,
    // rejects non-primitive redline objects inside plugin values, and still rejects host-local
    // keys everywhere outside plugin values.
    expect(() => assertNoSensitiveLeak(clean, 'plugins/demo', { domain: 'plugins' })).not.toThrow()
    expect(() =>
      assertNoSensitiveLeak(
        { ...clean, values: { ...clean?.values, accessToken: 'leaked-token' } },
        'plugins/demo',
        { domain: 'plugins' },
      ),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak(
        { ...clean, values: { ...clean?.values, memory: [{ id: 'm1', content: 'private' }] } },
        'plugins/demo',
        { domain: 'plugins' },
      ),
    ).toThrow()
    expect(() => assertNoSensitiveLeak(clean, 'settings/spoofed', { domain: 'settings' })).toThrow()
    expect(() => assertNoSensitiveLeak({ binaryPath: '/usr/local/bin/claude' })).toThrow()
    expect(() => assertNoSensitiveLeak({ shellPath: '/bin/zsh' })).toThrow()
    expect(() => assertNoSensitiveLeak({ configDir: '/Users/alice/.claude' })).toThrow()
    expect(() => assertNoSensitiveLeak({ memory: ['item'] })).toThrow()
  })

  it('allows inline PEM mentions in prose and skips only offending free-text items with warnings (#7542)', () => {
    const pemBlock = [
      '```pem',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef0123456789abcdef',
      '-----END RSA PRIVATE KEY-----',
      '```',
    ].join('\n')
    const flattenedPem =
      'key="-----BEGIN RSA PRIVATE KEY----- MIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef -----END RSA PRIVATE KEY-----"'

    const exported = exportPortableWorkspace({
      settings: { appearance: { theme: 'dark' } },
      memories: [
        {
          kind: 'memory',
          layer: 'global',
          id: 'tls-prose',
          title: 'TLS troubleshooting',
          description: 'Inline prose mention',
          body: 'Verify the file starts with `-----BEGIN RSA PRIVATE KEY-----` and ends with `-----END RSA PRIVATE KEY-----`.',
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_001,
        },
        {
          kind: 'memory',
          layer: 'global',
          id: 'tls-pem-block',
          title: 'Example key block',
          description: 'Contains multiline PEM',
          body: `# Example\n${pemBlock}`,
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_002,
        },
        {
          kind: 'memory',
          layer: 'global',
          id: 'tls-flat-key',
          title: 'Single-line PEM key',
          description: 'Contains flattened PEM',
          body: `Do not share: ${flattenedPem}`,
          source: { agentId: null, sessionId: null },
          updatedAt: 1_700_000_000_003,
        },
      ],
      skills: {
        custom: [
          {
            id: 'clean-skill',
            name: 'clean-skill',
            description: 'Safe prose skill',
            agents: 'all',
            on: true,
            files: [
              {
                relativePath: 'SKILL.md',
                content: 'Check for `-----BEGIN OPENSSH PRIVATE KEY-----` headers in docs.',
              },
            ],
          },
          {
            id: 'pem-skill',
            name: 'pem-skill',
            description: 'Skill with PEM block',
            agents: 'all',
            on: true,
            files: [{ relativePath: 'SKILL.md', content: `# Guide\n${pemBlock}` }],
          },
        ],
      },
      workflows: [
        { id: 'wf-clean', name: 'Clean WF', content: 'steps: []\n' },
        { id: 'wf-pem', name: 'PEM WF', content: `# Example\n${pemBlock}` },
      ],
      commandsRoles: [
        {
          id: 'cmd-clean',
          kind: 'command',
          name: 'clean',
          content: 'Verify `-----BEGIN RSA PRIVATE KEY-----` format.',
        },
        {
          id: 'cmd-pem',
          kind: 'command',
          name: 'pem',
          content: `# Debug\n${pemBlock}`,
        },
      ],
    })

    // Settings and all clean / inline-prose items export cleanly.
    expect(exported.settings['appearance.theme']).toBe('dark')
    expect(exported.memory['global:tls-prose']).toBeDefined()
    expect(exported.skills['custom:clean-skill']).toBeDefined()
    expect(exported.workflows['wf-clean']).toBeDefined()
    expect(exported['commands-roles']['command:cmd-clean']).toBeDefined()

    // Items containing line-start or real PEM private key blocks are skipped individually.
    expect(exported.memory['global:tls-pem-block']).toBeUndefined()
    expect(exported.memory['global:tls-flat-key']).toBeUndefined()
    expect(exported.skills['custom:pem-skill']).toBeUndefined()
    expect(exported.workflows['wf-pem']).toBeUndefined()
    expect(exported['commands-roles']['command:cmd-pem']).toBeUndefined()

    expect(exported.skippedSensitiveItems).toEqual([
      { domain: 'skills', itemId: 'custom:pem-skill' },
      { domain: 'workflows', itemId: 'wf-pem' },
      { domain: 'commands-roles', itemId: 'command:cmd-pem' },
      { domain: 'memory', itemId: 'global:tls-pem-block' },
      { domain: 'memory', itemId: 'global:tls-flat-key' },
    ])
    expect(exported.warnings.length).toBe(5)

    // No base64 key material leaks anywhere in the bundle or warnings.
    const serialized = JSON.stringify(exported)
    expect(serialized).not.toContain('MIIEpAIBAAKCAQEA')

    // Standalone leak assertions still catch real PEM blocks (multiline, indented, blockquoted,
    // escaped-newline, encrypted, or flattened), while allowing blockquoted prose and resisting ReDoS.
    expect(() =>
      assertNoSensitiveLeak({ text: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret' }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({ text: '  -----BEGIN EC PRIVATE KEY-----\nsecret' }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({ text: '> -----BEGIN RSA PRIVATE KEY-----\n> secret' }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({
        text: '> Confirm keys start with `-----BEGIN RSA PRIVATE KEY-----` in docs.',
      }),
    ).not.toThrow()
    expect(() => assertNoSensitiveLeak({ text: flattenedPem })).toThrow()
    expect(() =>
      assertNoSensitiveLeak({
        text: '{"key":"-----BEGIN PRIVATE KEY-----\\nMIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef"}',
      }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({
        text: '{"key":"-----BEGIN PRIVATE KEY-----\\r\\nMIIEpAIBAAKCAQEA0123456789abcdef0123456789abcdef"}',
      }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({
        text: 'key="-----BEGIN RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,0123456789ABCDEF0123456789ABCDEF\\n\\nMIIEpAIBAAKCAQEA0123456789abcdef"',
      }),
    ).toThrow()
    expect(() =>
      assertNoSensitiveLeak({
        text: `note: -----BEGIN RSA PRIVATE KEY----- ${'Proc-Type: '.repeat(40)}done`,
      }),
    ).not.toThrow()
  })

  it('respects enabledDomains in exportPortableWorkspace and isolates disabled domains (#7542)', () => {
    const exported = exportPortableWorkspace(
      {
        settings: {
          general: { language: 'zh-CN' },
          appearance: { theme: 'dark' },
        },
        memories: [
          {
            kind: 'memory',
            layer: 'global',
            id: 'pem-note',
            title: 'PEM',
            description: 'Has PEM',
            body: '-----BEGIN RSA PRIVATE KEY-----\nsecret',
            source: { agentId: null, sessionId: null },
            updatedAt: 100,
          },
        ],
        secretsVault: {
          sshSecrets: {
            bad: {
              privateKey: 'ok',
              hostIdentityKey: 'forbidden-ed25519-private',
            } as unknown as { privateKey: string },
          },
        },
        themes: [{ id: 'plugin-theme', pluginId: 'p1', catalogVersion: '1.0.0' }],
        plugins: [makeSamplePlugin()],
      },
      { enabledDomains: ['settings'] },
    )

    expect(exported.settings['general.language']).toBe('zh-CN')
    expect(exported.settings['appearance.theme']).toBe('dark')
    expect(exported.memory).toEqual({})
    expect(exported.secrets).toEqual({})
    expect(exported.plugins).toEqual({})
    expect(exported.themes).toEqual({})
    expect(exported['client-prefs']).toEqual({})
    expect(exported.warnings).toEqual([])
    expect(exported.skippedSensitiveItems).toBeUndefined()

    // Enabling client-prefs without settings still exports CLIENT_PREFS_KEYS.
    const clientPrefsOnly = exportPortableWorkspace(
      {
        settings: {
          general: { language: 'zh-CN' },
          appearance: { theme: 'dark' },
        },
      },
      { enabledDomains: ['client-prefs'] },
    )
    expect(clientPrefsOnly.settings).toEqual({})
    expect(clientPrefsOnly['client-prefs']['prefs:default']).toEqual({
      kind: 'client_prefs',
      fields: {
        'general.language': 'zh-CN',
        'appearance.theme': 'dark',
      },
    })
  })
})
