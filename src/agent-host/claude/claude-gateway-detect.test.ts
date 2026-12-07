// End-to-end Claude Code custom model gateway detection inside AgentManager, including first-time
// remote/SSH startup before the Claude Agent SDK package has been installed (`detection.spec === null`).

import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { AgentManager } from '../agents'
import { CLAUDE_CODE } from '../agents/claude-code'
import type { Detection } from '../catalog'
import { Diagnostics } from '../diagnostics'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

function makeSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { 'claude-code': { enabled: true } },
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
}

async function setupClaudeManager(
  options: {
    env?: Record<string, string>
    settingsJson?: Record<string, unknown>
    settingsLocalJson?: Record<string, unknown>
    authStatusStdout?: () => string
    sdkInstalled?: boolean
  } = {},
) {
  const root = await tempFolder('kettu-claude-gateway-')
  const home = path.join(root, 'home')
  const configDir = path.join(home, '.claude')
  const adaptersDir = path.join(root, 'adapters')
  const cliPath = path.join(root, 'claude')
  await mkdir(configDir, { recursive: true })
  await writeFile(cliPath, '#!/bin/sh\nexit 0\n', 'utf8')
  await chmod(cliPath, 0o755)
  const settingsFile = path.join(configDir, 'settings.json')
  const settingsLocalFile = path.join(configDir, 'settings.local.json')
  if (options.settingsJson) {
    await writeFile(settingsFile, JSON.stringify(options.settingsJson, null, 2), 'utf8')
  }
  if (options.settingsLocalJson) {
    await writeFile(settingsLocalFile, JSON.stringify(options.settingsLocalJson, null, 2), 'utf8')
  }

  const platform: 'win32' | 'darwin' | 'linux' =
    process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux'
  const baseEnv: Record<string, string> = {
    PATH: '',
    HOME: home,
    USERPROFILE: home,
    CLAUDE_CONFIG_DIR: configDir,
    ...(options.env ?? {}),
  }

  let installCalls = 0
  const authStatusCalls: ProgramOptions[] = []
  const nodeRuntime = { command: process.execPath, env: {} }

  const agents = new AgentManager({
    catalog: [CLAUDE_CODE],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv,
      resolve: async ({ baseEnv: current }) => ({
        env: current,
        source: 'login-shell',
        shell: '/bin/bash',
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({
        nodeVersion: '22.14.0',
        npmPath: '/usr/bin/npm',
        nodePath: process.execPath,
      }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        throw new Error('unexpected process launch')
      },
    },
    settings: () => makeSettings(),
    reportsDir: path.join(root, 'reports'),
    adaptersDir,
    bundled: { registry: new Map(), kettu: new Map(), manifest: null },
    detect: async (): Promise<Detection> => ({
      state: 'available',
      // First-time SSH/remote connect: user's `claude` CLI is present, SDK package is not yet installed.
      spec: options.sdkInstalled
        ? {
            command: path.join(adaptersDir, 'claude-code', 'sdk.mjs'),
            args: [],
            env: {},
            shell: false,
            display: {
              command: path.join(adaptersDir, 'claude-code', 'sdk.mjs'),
              args: [],
              env: {},
            },
            cli: cliPath,
          }
        : null,
      adapter: {
        package: '@anthropic-ai/claude-agent-sdk',
        version: '0.3.314',
        installed: options.sdkInstalled === true,
        current: null,
        node: process.execPath,
        nodeVersion: '22.14.0',
        npm: '/usr/bin/npm',
        fallback: null,
      },
      cli: { path: cliPath, version: '2.1.332', variable: null, problem: null },
    }),
    install: async () => {
      installCalls++
      throw new Error('unexpected SDK install')
    },
    runProgram: async (runOpts): Promise<ProgramRun> => {
      authStatusCalls.push(runOpts)
      return {
        code: 0,
        signal: null,
        stdout:
          options.authStatusStdout?.() ??
          JSON.stringify({
            loggedIn: true,
            authMethod: 'oauth_token',
            apiProvider: 'firstParty',
            loginExpiresAt: null,
          }),
        output: new TextRing(1024),
        timedOut: false,
        aborted: false,
      }
    },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  return {
    agents,
    settingsFile,
    settingsLocalFile,
    installCalls: () => installCalls,
    authStatusCalls: () => authStatusCalls,
  }
}

describe('Claude Code custom model gateway detection (#3456)', () => {
  it('automatically detects gateway from ~/.claude/settings.json on first connect before SDK is installed', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      settingsJson: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-token',
        },
      },
    })

    const list = await agents.list()
    const status = list.find((item) => item.id === 'claude-code')!
    expect(status.state).toBe('available')
    expect(status.signIn).toBe('signed-in')
    expect(status.account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(installCalls()).toBe(0)

    // Opening Settings > Agents > Claude Code calls refreshAccount without needing manual limits check.
    await agents.refreshAccount('claude-code')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(installCalls()).toBe(0)
    expect(authStatusCalls()).toHaveLength(0)

    // Even an explicit refreshLimits does not install the SDK or fail when configured via gateway.
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').account?.kind).toBe('gateway')
    expect(agents.status('claude-code').limits).toEqual([])
    expect(agents.status('claude-code').limitsError).toBeUndefined()
    expect(installCalls()).toBe(0)
  })

  it('automatically detects gateway from login-shell environment variables on first connect', async () => {
    const { agents, installCalls } = await setupClaudeManager({
      env: {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_AUTH_TOKEN: 'env-token',
      },
    })

    const status = (await agents.list()).find((item) => item.id === 'claude-code')!
    expect(status.signIn).toBe('signed-in')
    expect(status.account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(installCalls()).toBe(0)
  })

  it('overrides stale persisted subscription cache and drops old limits when gateway is configured', async () => {
    const { agents } = await setupClaudeManager({
      settingsJson: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-token',
        },
      },
    })

    agents.restore({
      version: 1,
      agents: {
        'claude-code': {
          account: { kind: 'account', label: 'Claude Max', email: 'ada@example.com' },
          limits: [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 42,
              resetsAt: null,
              state: 'ok',
              observedAt: 1,
            },
          ],
        },
      },
    })

    const status = (await agents.list()).find((item) => item.id === 'claude-code')!
    expect(status.account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(status.limits).toEqual([])
  })

  it('detects CLI-reported gateway via claude auth status on refreshAccount even when SDK is not installed', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: true,
          authMethod: 'third_party',
          apiProvider: 'gateway',
          loginExpiresAt: null,
        }),
    })

    expect((await agents.list()).find((item) => item.id === 'claude-code')?.account).toBeNull()

    await agents.refreshAccount('claude-code')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(authStatusCalls()).toHaveLength(1)
    expect(installCalls()).toBe(0)
  })

  it('transitions cleanly when a custom gateway is removed from settings.json and refreshAccount runs', async () => {
    let cliResponse = JSON.stringify({
      loggedIn: true,
      authMethod: 'oauth_token',
      apiProvider: 'firstParty',
      loginExpiresAt: null,
    })
    const { agents, settingsFile } = await setupClaudeManager({
      settingsJson: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-token',
        },
      },
      authStatusStdout: () => cliResponse,
    })

    expect((await agents.list()).find((item) => item.id === 'claude-code')?.account?.kind).toBe(
      'gateway',
    )

    // Remove the gateway externally and switch to a regular subscription sign-in.
    await writeFile(settingsFile, JSON.stringify({}), 'utf8')
    cliResponse = JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      subscriptionType: 'max',
      email: 'ada@example.com',
      loginExpiresAt: null,
    })

    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').account).toEqual({
      kind: 'account',
      label: 'Claude Max',
      email: 'ada@example.com',
    })

    // Signing out completely updates account to signed-out on refreshAccount.
    cliResponse = JSON.stringify({
      loggedIn: false,
      authMethod: 'none',
      apiProvider: 'firstParty',
      loginExpiresAt: null,
    })
    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').account?.kind).toBe('none')
    expect(agents.status('claude-code').signIn).toBe('required')
  })

  it('immediately reflects custom model gateway after setApiKey with baseUrl', async () => {
    const { agents } = await setupClaudeManager()
    await agents.list()

    await agents.setApiKey('claude-code', {
      baseUrl: 'http://127.0.0.1:3425',
      key: 'magpie-token',
    })
    expect(agents.status('claude-code').account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
  })

  it('detects third-party gateway configured in settings.local.json even when claude auth status says signed out', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      settingsLocalJson: {
        env: {
          ANTHROPIC_BASE_URL: 'https://third-party.example.com',
          ANTHROPIC_AUTH_TOKEN: 'local-token',
        },
      },
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: false,
          authMethod: 'none',
          apiProvider: 'firstParty',
          loginExpiresAt: null,
        }),
    })

    const status = (await agents.list()).find((item) => item.id === 'claude-code')!
    expect(status.signIn).toBe('signed-in')
    expect(status.account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })

    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account?.kind).toBe('gateway')
    expect(authStatusCalls()).toHaveLength(0)
    expect(installCalls()).toBe(0)
  })

  it('recognizes a keyless custom ANTHROPIC_BASE_URL gateway without prompting sign-in', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      settingsJson: {
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
        },
      },
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: false,
          authMethod: 'none',
          apiProvider: 'firstParty',
          loginExpiresAt: null,
        }),
    })

    await agents.list()
    await agents.refreshAccount('claude-code')
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(authStatusCalls()).toHaveLength(1)
    expect(installCalls()).toBe(0)
  })

  it('skips SDK launch on refreshLimits for API key and external provider configurations', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      settingsJson: {
        env: {
          ANTHROPIC_BASE_URL: 'https://third-party.example.com',
          ANTHROPIC_API_KEY: 'sk-third-party',
        },
      },
    })

    await agents.list()
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account?.kind).toBe('api_key')
    expect(agents.status('claude-code').limits).toEqual([])
    expect(installCalls()).toBe(0)
    expect(authStatusCalls()).toHaveLength(0)
  })

  it('does not promote an unused signed-out Claude Code slot to sign-in required on non-forced refreshLimits', async () => {
    const { agents, installCalls, authStatusCalls } = await setupClaudeManager({
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: false,
          authMethod: 'none',
          apiProvider: 'firstParty',
          loginExpiresAt: null,
        }),
    })

    await agents.list()
    await agents.refreshLimits('claude-code')
    expect(agents.status('claude-code').signIn).toBe('unknown')
    expect(agents.status('claude-code').account).toBeNull()
    expect(authStatusCalls()).toHaveLength(1)
    expect(installCalls()).toBe(0)
  })

  it('self-recovers from sign-in required once external third-party API config is written to settings.json', async () => {
    const { agents, settingsFile, installCalls } = await setupClaudeManager({
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: false,
          authMethod: 'none',
          apiProvider: 'firstParty',
          loginExpiresAt: null,
        }),
    })

    await agents.list()
    // 先通过设置页强制刷新进入 signIn = 'required'。
    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').signIn).toBe('required')
    expect(agents.status('claude-code').account?.kind).toBe('none')

    // 随后外部工具（如 Magpie）往 settings.json 写入第三方 API 配置。
    await writeFile(
      settingsFile,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
          ANTHROPIC_AUTH_TOKEN: 'magpie-token',
        },
      }),
      'utf8',
    )

    // 普通非强制 refreshLimits 即可自动恢复，不再卡死在「需要登录」。
    await agents.refreshLimits('claude-code')
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'gateway',
      label: 'Custom model gateway',
      email: null,
    })
    expect(installCalls()).toBe(0)
  })

  it('clears stale none account when a session succeeds and calls signedIn', async () => {
    const { agents, settingsFile } = await setupClaudeManager({
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: false,
          authMethod: 'none',
          apiProvider: 'firstParty',
          loginExpiresAt: null,
        }),
    })

    await agents.list()
    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').signIn).toBe('required')
    expect(agents.status('claude-code').account?.kind).toBe('none')

    await writeFile(
      settingsFile,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://third-party.example.com',
          ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer custom',
        },
      }),
      'utf8',
    )
    agents.signedIn('claude-code')
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account).not.toMatchObject({ kind: 'none' })
  })

  it('recovers from sign-in required with null account after external browser sign-in', async () => {
    const { agents } = await setupClaudeManager({
      authStatusStdout: () =>
        JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          apiProvider: 'firstParty',
          subscriptionType: 'pro',
          email: 'fresh@example.com',
          loginExpiresAt: null,
        }),
    })

    await agents.list()
    // 模拟未打开过设置页就直接发消息触发 authRequired（此时 account 仍为 null）。
    agents.authRequired('claude-code')
    expect(agents.status('claude-code').signIn).toBe('required')
    expect(agents.status('claude-code').account).toBeNull()

    await agents.refreshAccount('claude-code', { force: true, afterSignIn: true })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'account',
      label: 'Claude Pro',
      email: 'fresh@example.com',
    })
  })

  it('recovers from sign-in required when re-signing in with the same Claude email', async () => {
    const cliResponse = JSON.stringify({
      loggedIn: true,
      authMethod: 'claude.ai',
      apiProvider: 'firstParty',
      subscriptionType: 'max',
      email: 'ada@example.com',
      loginExpiresAt: null,
    })
    const { agents } = await setupClaudeManager({
      authStatusStdout: () => cliResponse,
    })

    await agents.list()
    await agents.refreshAccount('claude-code', { force: true })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account?.email).toBe('ada@example.com')

    // 模拟令牌失效被服务端拒绝（保留旧邮箱但 signIn 变为 required）。
    agents.authRequired('claude-code')
    expect(agents.status('claude-code').signIn).toBe('required')

    // 终端重新登录同一邮箱后触发 afterSignIn 回调，必须恢复 signed-in 而非卡死。
    await agents.refreshAccount('claude-code', { force: true, afterSignIn: true })
    expect(agents.status('claude-code').signIn).toBe('signed-in')
    expect(agents.status('claude-code').account).toEqual({
      kind: 'account',
      label: 'Claude Max',
      email: 'ada@example.com',
    })
  })
})
