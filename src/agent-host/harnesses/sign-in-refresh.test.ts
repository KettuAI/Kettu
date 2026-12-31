// 覆盖各 harness 在终端登录、浏览器/委托 OAuth 登录与外部登出后的回调与状态刷新链路。

import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentAccount, ModelProvider } from '@shared/agent-host'
import { agentForReport } from '@shared/log/report-bundle'
import { collectAccountPlaces, type PlanAccountHostList } from '@shared/plan-accounts'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLINE } from '../agents/cline'
import { CODEBUDDY } from '../agents/codebuddy'
import { COPILOT } from '../agents/copilot'
import { GEMINI } from '../agents/gemini'
import { GROK } from '../agents/grok'
import { KIMI } from '../agents/kimi'
import { MISTRAL_VIBE } from '../agents/mistral-vibe'
import { PI } from '../agents/pi'
import { PI_SIGN_IN_METHOD } from '../pi/connection'
import { QODER } from '../agents/qoder'
import { ZCODE } from '../agents/zcode'
import { codebuddyCredentialFile, codebuddyLogoutMarkerFile } from '../codebuddy/credentials'
import {
  ZCODE_CREDENTIAL_KEYS,
  zcodeCredentialsFile,
  zcodeManagedSecretFile,
} from '../zcode/credentials'
import type { AgentDefinition, Detection } from '../catalog'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { parseRegistry } from '../registry'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { readCodebuddyAccountId } from '../vendor-usage/codebuddy'

const BASE_CAPS: AgentInit['capabilities'] = {
  loadSession: true,
  listSessions: true,
  resumeSession: true,
  closeSession: true,
  deleteSession: false,
  forkSession: false,
  forkAtMessage: false,
  ownTitles: null,
  logout: false,
  steering: false,
  mcpHttp: true,
  mcpSse: false,
  mcpStdio: true,
  prompt: { image: true, audio: false, embeddedContext: true },
}

function makeSettings(
  agents: HostSettings['agents'],
  addedAgents: HostSettings['addedAgents'] = [],
): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
    addedAgents,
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

interface MockConnectionControl {
  connection: AgentConnection
  hooks: ConnectionHooks
  startIndex: number
}

async function createTestHarness(options: {
  def: AgentDefinition
  version: string
  platform?: Platform
  sessionRouterPath?: string | null
  addedAgents?: HostSettings['addedAgents']
  env?: Record<string, string>
  display?: { command: string; args: string[]; env: Record<string, string> }
  protocolKey?: 'acp' | 'acp-folders' | 'cline-sdk' | 'pi-rpc' | 'zcode-cli'
  createConnection: (hooks: ConnectionHooks, startIndex: number) => AgentConnection
}) {
  const root = await tempFolder(`kettu-signin-${options.def.id}-`)
  const platform: Platform =
    options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform)
  const nodeRuntime = { command: process.execPath, env: {} }
  const baseEnv: Record<string, string> = {
    PATH: '',
    HOME: root,
    USERPROFILE: root,
    ...(options.env ?? {}),
  }

  let launches = 0
  let stops = 0
  let authCommands: string[] = []
  const signedInEvents: string[] = []
  const accountChangedEvents: string[] = []
  const connections: MockConnectionControl[] = []

  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, context) => {
      const startIndex = connections.length
      const connection = options.createConnection(context.hooks, startIndex)
      connections.push({ connection, hooks: context.hooks, startIndex })
      return connection
    },
  }

  const protocolKey = options.protocolKey ?? 'acp'
  const settings = makeSettings({ [options.def.id]: { enabled: true } }, options.addedAgents ?? [])

  const detect = async (def: AgentDefinition): Promise<Detection> => ({
    state: 'available',
    spec: {
      command: `/usr/local/bin/${def.id}`,
      args: [],
      env: {},
      shell: false,
      display: options.display ?? { command: def.id, args: [], env: {} },
    },
    adapter: null,
    cli: {
      path: `/usr/local/bin/${def.id}`,
      version: options.version,
      variable: null,
      problem: null,
    },
  })

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv,
      resolve: async ({ baseEnv: current }) => ({
        env: current,
        source: 'inherited',
        shell: null,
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
        launches++
        let exit!: () => void
        const exited = new Promise<{ code: number; signal: null }>((resolve) => {
          exit = () => resolve({ code: 0, signal: null })
        })
        return {
          pid: 9000 + launches,
          startedAt: Date.now(),
          exited,
          hasExited: false,
          stop: async () => {
            stops++
            exit()
            return { code: 0, signal: null }
          },
          kill: async () => exit(),
          transport: {} as never,
        }
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: path.join(root, 'adapters'),
    ...(options.sessionRouterPath !== undefined
      ? { sessionRouterPath: options.sessionRouterPath }
      : {}),
    homeDir: root,
    bundled: {
      registry: parseRegistry({ agents: [] })!,
      kettu: new Map(),
      manifest: null,
    },
    detect,
    drivers: {
      acp: driver,
      'acp-providers': driver,
      'acp-folders': driver,
      'cline-sdk': driver,
      'pi-rpc': driver,
      [protocolKey]: driver,
    },
    status: () => {},
    processes: () => {},
    authCommands: (commands) => {
      authCommands = commands
    },
  })
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: (id) => signedInEvents.push(id),
    accountChanged: (id) => {
      accountChangedEvents.push(id)
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  await agents.list()
  return {
    root,
    agents,
    launches: () => launches,
    stops: () => stops,
    authCommands: () => authCommands,
    signedInEvents,
    accountChangedEvents,
    connections,
  }
}

describe('Cross-harness sign-in callback and refresh flows', () => {
  it('flips signIn from required to signed-in when applyVendorUsage succeeds after terminal sign-in (Mistral Vibe)', async () => {
    let signedIn = false
    const { agents, stops, launches, signedInEvents } = await createTestHarness({
      def: MISTRAL_VIBE,
      version: '3.2.0',
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => {
            if (!signedIn) hooks.account({ kind: 'none', label: '', email: null })
            return {
              name: 'Mistral Vibe',
              version: '3.2.0',
              capabilities: BASE_CAPS,
              authMethods: [
                {
                  id: 'browser-auth-delegated',
                  name: 'Sign in with Mistral',
                  type: 'agent',
                  args: [],
                  env: {},
                },
              ],
              raw: {},
            }
          },
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
          newSession: async () => ({ sessionId: 's-limits', config: [] }),
          closeSession: async () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_account/read') {
              return {
                account: {
                  plan: { name: 'Le Chat Pro' },
                  budget: { usage_percentage: 15, reset_at: '2027-01-01T00:00:00Z' },
                },
              } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    })

    // 先启动空转进程，模拟登录前处于 required 且 account 为 none。
    await agents.ensureReady('mistral-vibe')
    expect(agents.status('mistral-vibe').signIn).toBe('required')
    expect(agents.status('mistral-vibe').account?.kind).toBe('none')

    // 终端登录完成触发 afterSignIn 刷新：应重启空转进程，经 applyVendorUsage 翻转状态并清理 none。
    signedIn = true
    await agents.refreshAccount('mistral-vibe', { force: true, afterSignIn: true })

    expect(stops()).toBe(1)
    expect(launches()).toBe(2)
    const status = agents.status('mistral-vibe')
    expect(status.signIn).toBe('signed-in')
    expect(status.account).toEqual({ kind: 'account', label: 'Le Chat Pro', email: null })
    expect(status.limits).toHaveLength(1)
    expect(signedInEvents).toContain('mistral-vibe')
  })

  it.each([
    {
      command: 'node',
      args: ['/Kettu Data/kimi/dist/main.mjs', 'acp'],
      expected: "node '/Kettu Data/kimi/dist/main.mjs' login",
    },
    { command: '/usr/bin/kimi', args: ['acp'], expected: '/usr/bin/kimi login' },
  ])(
    'runs the Kimi login subcommand via $command (#14391)',
    async ({ command, args, expected }) => {
      const { agents, authCommands } = await createTestHarness({
        def: KIMI,
        version: '2.11.1',
        platform: 'darwin',
        display: { command, args, env: {} },
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => ({
              name: 'Kimi Code',
              version: '2.11.1',
              capabilities: BASE_CAPS,
              authMethods: [{ id: 'login', name: 'Login', type: 'terminal', args: [], env: {} }],
              raw: {},
            }),
            close: () => {},
          }) as unknown as AgentConnection,
      })

      await agents.ensureReady('kimi')
      expect(agents.status('kimi').authMethods[0]?.command).toBe(expected)
      expect(authCommands()).toContain(expected)
    },
  )

  it('refreshes limits and flips signIn via storedSignInReader after terminal sign-in for !reportsAccount harnesses (Kimi)', async () => {
    const kimiHome = path.join(await tempFolder('kettu-kimi-home-'), '.kimi-code')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            limits: [
              {
                window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' },
                detail: {
                  limit: '100',
                  used: '10',
                  remaining: '90',
                  resetTime: '2027-01-01T00:00:00Z',
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    )

    try {
      const { agents, signedInEvents } = await createTestHarness({
        def: KIMI,
        version: '2.6.2',
        env: { KIMI_CODE_HOME: kimiHome },
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            unpromptedSessions: false,
            initialize: async () => ({
              name: 'Kimi Code',
              version: '2.6.2',
              capabilities: BASE_CAPS,
              authMethods: [],
              raw: {},
            }),
            authenticate: async () => {},
            logout: async () => {},
            close: () => {},
          }) as unknown as AgentConnection,
      })

      // 模拟之前被标为 required。
      agents.authRequired('kimi')
      expect(agents.status('kimi').signIn).toBe('required')

      // 模拟终端登录写入 Kimi 磁盘凭据文件。
      const credDir = path.join(kimiHome, 'credentials')
      await mkdir(credDir, { recursive: true })
      await writeFile(
        path.join(credDir, 'kimi-code.json'),
        JSON.stringify({
          access_token: 'tok-kimi',
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }),
        'utf8',
      )

      await agents.refreshAccount('kimi', { force: true, afterSignIn: true })

      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const status = agents.status('kimi')
      expect(status.signIn).toBe('signed-in')
      expect(status.limits).toHaveLength(1)
      expect(signedInEvents).toContain('kimi')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('restarts idle process and clears unverifiable required state after terminal sign-in for plain ACP harnesses (Gemini)', async () => {
    const { agents, stops } = await createTestHarness({
      def: GEMINI,
      version: '0.25.0',
      protocolKey: 'acp-folders',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          unpromptedSessions: false,
          initialize: async () => ({
            name: 'Gemini CLI',
            version: '0.25.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('gemini')
    agents.authRequired('gemini')
    expect(agents.status('gemini').signIn).toBe('required')

    await agents.refreshAccount('gemini', { force: true, afterSignIn: true })

    expect(stops()).toBe(1)
    expect(agents.status('gemini').signIn).toBe('unknown')
  })

  it('keeps required state when restarted ACP adapter explicitly reports unauthenticated via auth/status', async () => {
    let statusCalls = 0
    const { agents, stops, launches } = await createTestHarness({
      def: GEMINI,
      version: '0.25.0',
      protocolKey: 'acp-folders',
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          unpromptedSessions: false,
          initialize: async () => ({
            name: 'Gemini CLI',
            version: '0.25.0',
            capabilities: { ...BASE_CAPS, authStatus: true },
            authMethods: [],
            raw: {},
          }),
          readAuthStatus: async () => {
            statusCalls++
            hooks.authState?.('unauthenticated')
          },
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('gemini')
    expect(agents.status('gemini').signIn).toBe('required')

    await agents.refreshAccount('gemini', { force: true, afterSignIn: true })

    expect(stops()).toBe(1)
    expect(launches()).toBe(2)
    expect(statusCalls).toBe(2)
    expect(agents.status('gemini').signIn).toBe('required')
  })

  it('restarts idle CodeBuddy process after terminal sign-in without duplicate getUserInfo calls and clears on external logout', async () => {
    let loggedInUser: Record<string, unknown> | null = null
    let userInfoCalls = 0

    const { agents, stops, launches } = await createTestHarness({
      def: CODEBUDDY,
      version: '2.189.0',
      createConnection: (_hooks, startIndex) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'CodeBuddy',
            version: '2.189.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_codebuddy.ai/getUserInfo') {
              userInfoCalls++
              // 模拟旧进程（startIndex === 0）缓存了启动时的未登录态，只有重启后的新进程才能读到新账号。
              if (startIndex === 0) return {} as T
              return (loggedInUser ? { userInfo: loggedInUser } : {}) as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('codebuddy')
    agents.authRequired('codebuddy')
    expect(userInfoCalls).toBe(1)

    // 终端登录完成后触发 afterSignIn：应停掉旧进程、拉起新进程并仅读一次 getUserInfo。
    loggedInUser = { userId: 'u-1', userName: 'alice@example.com', userNickname: 'Alice' }
    await agents.refreshAccount('codebuddy', { force: true, afterSignIn: true })

    expect(stops()).toBe(1)
    expect(launches()).toBe(2)
    expect(userInfoCalls).toBe(2)
    expect(agents.status('codebuddy').signIn).toBe('signed-in')
    expect(agents.status('codebuddy').account).toEqual({
      kind: 'account',
      label: 'Alice',
      email: 'alice@example.com',
    })

    // 外部登出后手动刷新：无 API Key 且曾为订阅账号时应收敛回 required 并清空旧账号。
    loggedInUser = null
    await agents.refreshAccount('codebuddy', { force: true })
    expect(userInfoCalls).toBe(3)
    expect(agents.status('codebuddy').signIn).toBe('required')
    expect(agents.status('codebuddy').account).toBeNull()
  })

  it('keeps CodeBuddy in required + credentialExpired after 401 across unverified session/new and stale getUserInfo, and supports explicit clearCredentials', async () => {
    const staleUser = { userId: 'u-stale', userName: 'stale@example.com', userNickname: 'Stale' }
    let currentUser: Record<string, unknown> | null = staleUser
    let authCompleted = false

    const { agents, root, stops, signedInEvents, accountChangedEvents } = await createTestHarness({
      def: CODEBUDDY,
      version: '2.189.0',
      addedAgents: [
        {
          id: 'codebuddy~work',
          name: 'CodeBuddy Work',
          configDir: '/tmp/cb-work',
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'CodeBuddy',
            version: '2.189.0',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'external',
                name: 'Login with Google/Github',
                type: 'agent',
                args: [],
                env: {},
              },
              { id: 'internal', name: 'Login with WeChat', type: 'agent', args: [], env: {} },
            ],
            raw: {},
          }),
          authenticate: async () => {
            authCompleted = true
            currentUser = {
              userId: 'u-fresh',
              userName: 'fresh@example.com',
              userNickname: 'Fresh',
            }
          },
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_codebuddy.ai/getUserInfo') {
              return (currentUser ? { userInfo: currentUser } : {}) as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    })

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const authFile = codebuddyCredentialFile({}, root, platform)
    const markerFile = codebuddyLogoutMarkerFile(authFile)
    const siblingWorkbuddy = path.join(path.dirname(authFile), 'workbuddy-desktop.info')
    await mkdir(path.dirname(authFile), { recursive: true })
    await writeFile(authFile, '{"auth":{"accessToken":"expired"}}', 'utf8')
    await writeFile(markerFile, 'marker', 'utf8')
    await writeFile(siblingWorkbuddy, '{"keep":true}', 'utf8')

    // Initial startup reads cached local user info -> signed-in, not expired.
    await agents.ensureReady('codebuddy')
    expect(agents.status('codebuddy').signIn).toBe('signed-in')
    expect(agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(agents.status('codebuddy').canClearCredentials).toBeUndefined()

    // Non-expired state strictly rejects explicit local credential cleanup.
    await expect(agents.clearCredentials('codebuddy')).rejects.toThrow(/not marked as expired/i)

    // 401 auth_required marks credentialExpired and reverts signIn to required.
    agents.authRequired('codebuddy', { credentialExpired: true })
    expect(agents.status('codebuddy').signIn).toBe('required')
    expect(agents.status('codebuddy').credentialExpired).toBe(true)
    expect(agents.status('codebuddy').canClearCredentials).toBe(true)

    // Unverified session/new (signedIn without verified: true) MUST NOT restore signed-in.
    agents.signedIn('codebuddy')
    expect(agents.status('codebuddy').signIn).toBe('required')
    expect(agents.status('codebuddy').credentialExpired).toBe(true)
    expect(signedInEvents).toEqual([])

    // Refreshing account (e.g. opening Settings) while getUserInfo still returns cached user MUST NOT restore signed-in.
    await agents.refreshAccount('codebuddy', { force: true })
    expect(agents.status('codebuddy').signIn).toBe('required')
    expect(agents.status('codebuddy').credentialExpired).toBe(true)
    expect(signedInEvents).toEqual([])

    // Key-only added CodeBuddy agent never offers local credential cleanup and rejects clearCredentials.
    agents.authRequired('codebuddy~work', { credentialExpired: true })
    expect(agents.status('codebuddy~work').canClearCredentials).toBeUndefined()
    await expect(agents.clearCredentials('codebuddy~work')).rejects.toThrow(
      /does not support clearing local credentials/i,
    )

    // Explicit clearCredentials stops idle process, removes only CLI auth file + marker, preserves sibling files.
    await agents.clearCredentials('codebuddy')
    expect(stops()).toBe(1)
    expect(accountChangedEvents).toContain('codebuddy')
    await expect(stat(authFile)).rejects.toThrow()
    await expect(stat(markerFile)).rejects.toThrow()
    await expect(stat(siblingWorkbuddy)).resolves.toBeTruthy()
    expect(agents.status('codebuddy').signIn).toBe('required')
    expect(agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(agents.status('codebuddy').canClearCredentials).toBeUndefined()
    expect(agents.status('codebuddy').account).toBeNull()

    // Real authentication restores signed-in and clears expiry.
    agents.authRequired('codebuddy', { credentialExpired: true })
    await agents.authenticate('codebuddy', 'external', {
      device: false,
      openLink: () => {},
    })
    expect(authCompleted).toBe(true)
    expect(agents.status('codebuddy').signIn).toBe('signed-in')
    expect(agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(agents.status('codebuddy').account).toEqual({
      kind: 'account',
      label: 'Fresh',
      email: 'fresh@example.com',
    })
    expect(signedInEvents).toEqual(['codebuddy'])

    // Verified prompt completion also clears credentialExpired and notifies signedIn hooks.
    agents.authRequired('codebuddy', { credentialExpired: true })
    expect(agents.status('codebuddy').signIn).toBe('required')
    agents.signedIn('codebuddy', { verified: true })
    expect(agents.status('codebuddy').signIn).toBe('signed-in')
    expect(agents.status('codebuddy').credentialExpired).toBeUndefined()
    expect(signedInEvents).toEqual(['codebuddy', 'codebuddy'])
  })

  it('reads Codebuddy Code plan credits and expiry date on refreshAccount and isolates key-only added profiles (#7735)', async () => {
    let loggedInUser: Record<string, unknown> | null = {
      userId: 'u-cb',
      userName: 'dev@example.com',
      userNickname: 'Dev',
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://www.codebuddy.ai/billing/meter/get-user-resource-summary') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              SubscriptionPackageName: 'Pro',
              IsPaidUser: true,
              Packages: [
                {
                  PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
                  CycleTotalCapacity: '1000',
                  CycleRemainCapacity: '750',
                  CycleUsedCapacity: '250',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === 'https://www.codebuddy.ai/billing/meter/get-user-resource-paid-packages') {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              Accounts: [
                {
                  ResourceId: 'pro-cycle',
                  CycleCapacityRemainPrecise: '750',
                  CycleEndTime: '2026-12-31 23:59:59',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    try {
      const { agents, root } = await createTestHarness({
        def: CODEBUDDY,
        version: '2.190.0',
        addedAgents: [
          {
            id: 'codebuddy~work',
            name: 'CodeBuddy Work',
            configDir: '/tmp/cb-work-limits',
            created: true,
          },
        ],
        createConnection: () =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => ({
              name: 'CodeBuddy',
              version: '2.190.0',
              capabilities: BASE_CAPS,
              authMethods: [],
              raw: {},
            }),
            authenticate: async () => {},
            logout: async () => {},
            close: () => {},
            request: async <T>(method: string): Promise<T> => {
              if (method === '_codebuddy.ai/getUserInfo') {
                return (loggedInUser ? { userInfo: loggedInUser } : {}) as T
              }
              throw new Error(`unexpected ${method}`)
            },
          }) as unknown as AgentConnection,
      })

      expect(agents.status('codebuddy').capabilities.reports).toBe(true)
      expect(agents.status('codebuddy').limitsReason).toBeUndefined()
      expect(agents.status('codebuddy~work').capabilities.reports).toBe(false)

      const platform = process.platform === 'win32' ? 'win32' : process.platform
      const authFile = codebuddyCredentialFile({}, root, platform)
      await mkdir(path.dirname(authFile), { recursive: true })
      await writeFile(
        authFile,
        JSON.stringify({
          auth: {
            accessToken: 'cb-live-token',
            domain: 'www.codebuddy.ai',
            expiresAt: Date.now() + 3_600_000,
          },
          account: { uid: 'u-cb', nickname: 'Dev' },
        }),
        'utf8',
      )

      await agents.refreshAccount('codebuddy', { force: true })

      const expectedExpiry = Date.UTC(2026, 11, 31, 15, 59, 59)
      const status = agents.status('codebuddy')
      expect(status.signIn).toBe('signed-in')
      expect(status.account).toEqual({
        kind: 'account',
        label: 'Codebuddy Pro',
        email: 'dev@example.com',
        id: expect.stringMatching(/^[0-9a-f]{64}$/),
      })
      expect(status.limits).toEqual([
        expect.objectContaining({
          window: 'monthly',
          usedPercent: 25,
          resetsAt: expectedExpiry,
          state: 'ok',
          amount: { used: 250, total: 1000, unit: 'credits' },
        }),
      ])
      expect(status.balances).toEqual([
        { label: 'Balance', amount: 750, currency: 'credits', expiresAt: expectedExpiry },
      ])

      // External logout clears cached credits and balances.
      loggedInUser = null
      await agents.refreshAccount('codebuddy', { force: true })
      expect(agents.status('codebuddy').signIn).toBe('required')
      expect(agents.status('codebuddy').limits).toEqual([])
      expect(agents.status('codebuddy').balances).toBeUndefined()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('tells one CodeBuddy account on several computers by its id and keeps the id out of reports (#9084)', async () => {
    const accountOf = async (
      user: { uid: string; enterpriseId?: string },
      email: string | null = null,
    ): Promise<AgentAccount> => {
      const home = await tempFolder('kettu-codebuddy-id-')
      const place = { env: {}, home, platform: 'linux' as const, now: Date.now() }
      const file = codebuddyCredentialFile(place.env, home, place.platform)
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(
        file,
        JSON.stringify({
          auth: { accessToken: 'fake-token', domain: 'www.codebuddy.ai' },
          account: user,
        }),
      )
      const id = await readCodebuddyAccountId(place)
      expect(id).not.toContain(user.uid)
      return { kind: 'account', label: 'Codebuddy Pro', email, id: id! }
    }
    const host = (hostId: string | null, account: AgentAccount): PlanAccountHostList => ({
      hostId,
      agents: [{ id: 'codebuddy', name: 'Codebuddy', harnessId: 'codebuddy', account }],
    })
    const groups = (...hosts: PlanAccountHostList[]) =>
      [...collectAccountPlaces(hosts).values()].map((places) => places.map((p) => p.hostId))

    const named = await accountOf({ uid: 'user-1' }, 'dev@example.com')
    const unnamed = await accountOf({ uid: 'user-1' })
    const other = await accountOf({ uid: 'user-2' })
    const enterprise = await accountOf({ uid: 'user-1', enterpriseId: 'corp' }, 'dev@example.com')
    const older = { ...named }
    delete older.id

    expect(groups(host(null, named), host('b', unnamed))).toEqual([[null, 'b']])
    expect(groups(host(null, unnamed), host('b', unnamed), host('c', other))).toEqual([
      [null, 'b'],
      ['c'],
    ])
    expect(groups(host(null, named), host('b', enterprise))).toEqual([[null], ['b']])
    // An older Kettu gives no id: matched by email as before, and never without one.
    expect(groups(host('old', older), host(null, named), host('b', unnamed))).toEqual([
      ['old', null, 'b'],
    ])
    expect(groups(host('old', { ...older, email: null }), host(null, unnamed))).toEqual([[null]])
    // An email two accounts share goes with neither.
    expect(groups(host('old', older), host(null, named), host('b', enterprise))).toHaveLength(3)

    const report = JSON.stringify(
      agentForReport({ status: { name: 'Codebuddy', account: named } } as never),
    )
    expect(report).toContain('Codebuddy Pro')
    expect(report).not.toContain(named.id)
  })

  it('refreshes Grok account and plan limits immediately after browser authenticate()', async () => {
    let authenticated = false
    const asked: string[] = []
    const { agents } = await createTestHarness({
      def: GROK,
      version: '1.0.97',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Grok',
            version: '1.0.97',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'grok.com',
                name: 'Grok',
                description: 'Sign in with Grok',
                type: 'agent',
                args: [],
                env: {},
              },
            ],
            raw: { _meta: { agentVersion: '1.0.97' } },
          }),
          authenticate: async () => {
            authenticated = true
          },
          logout: async () => {},
          close: () => {},
          request: async <T>(method: string): Promise<T> => {
            asked.push(method)
            if (method === '_x.ai/auth/info') {
              return (
                authenticated
                  ? { methodId: 'grok.com', email: 'dev@x.ai', firstName: 'Dev' }
                  : { methodId: null }
              ) as T
            }
            if (method === '_x.ai/billing') {
              if (!authenticated) {
                throw new AgentRequestError('auth_required', 'Authentication required')
              }
              return {
                config: {
                  currentPeriod: {
                    type: 'USAGE_PERIOD_TYPE_WEEKLY',
                    start: '2026-12-01T00:00:00Z',
                    end: '2027-01-01T00:00:00Z',
                  },
                  prepaidBalance: { val: 0 },
                  isUnifiedBillingUser: true,
                },
                subscription_tier: 'X Premium',
              } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('grok')
    expect(agents.status('grok').signIn).toBe('required')

    await agents.authenticate('grok', 'grok.com', { device: false, openLink: () => {} })

    // authenticate 返回时账号信息已同步，后台刷新随后补齐套餐名与限额。
    expect(agents.status('grok').signIn).toBe('signed-in')
    expect(agents.status('grok').account?.email).toBe('dev@x.ai')
    await vi.waitFor(() => {
      expect(asked).toContain('_x.ai/billing')
      expect(agents.status('grok').account?.label).toBe('X Premium')
      expect(agents.status('grok').limits).toHaveLength(1)
    })
  })

  it('clears stale none account and refreshes limits after delegated authenticate() (Mistral Vibe)', async () => {
    let authenticated = false
    const { agents } = await createTestHarness({
      def: MISTRAL_VIBE,
      version: '3.2.0',
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => {
            hooks.account({ kind: 'none', label: '', email: null })
            return {
              name: 'Mistral Vibe',
              version: '3.2.0',
              capabilities: BASE_CAPS,
              authMethods: [
                {
                  id: 'browser-auth-delegated',
                  name: 'Sign in with Mistral',
                  type: 'agent',
                  args: [],
                  env: {},
                },
              ],
              raw: {},
            }
          },
          authenticate: async () => {
            authenticated = true
          },
          logout: async () => {},
          close: () => {},
          newSession: async () => ({ sessionId: 's-vibe', config: [] }),
          closeSession: async () => {},
          request: async <T>(method: string): Promise<T> => {
            if (method === '_account/read' && authenticated) {
              return {
                account: {
                  plan: { name: 'Pro' },
                  budget: { usage_percentage: 25, reset_at: '2027-01-01T00:00:00Z' },
                },
              } as T
            }
            throw new Error(`unexpected ${method}`)
          },
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('mistral-vibe')
    expect(agents.status('mistral-vibe').account?.kind).toBe('none')

    await agents.authenticate('mistral-vibe', 'browser-auth-delegated', {
      device: false,
      openLink: () => {},
    })
    expect(agents.status('mistral-vibe').signIn).toBe('signed-in')
    expect(agents.status('mistral-vibe').account?.kind).not.toBe('none')

    await vi.waitFor(() => {
      expect(agents.status('mistral-vibe').account).toEqual({
        kind: 'account',
        label: 'Pro',
        email: null,
      })
      expect(agents.status('mistral-vibe').limits).toHaveLength(1)
    })
  })

  it('handles Cline account refresh cleanly for signed-out, API key, and external OAuth sign-in', async () => {
    let mode: 'none' | 'api_key' | 'oauth' = 'none'
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const report = (hooks: ConnectionHooks) => {
      if (mode === 'none') {
        hooks.authState?.('unauthenticated')
        hooks.account({ kind: 'none', label: '', email: null })
      } else if (mode === 'api_key') {
        hooks.authState?.('authenticated')
        hooks.account({ kind: 'api_key', label: 'OpenAI Compatible', email: null })
      } else {
        hooks.authState?.('authenticated')
        hooks.account({ kind: 'account', label: 'Cline', email: null })
      }
    }

    try {
      const { agents, stops } = await createTestHarness({
        def: CLINE,
        version: '3.0.74',
        protocolKey: 'cline-sdk',
        createConnection: (hooks) =>
          ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => {
              report(hooks)
              return {
                name: 'Cline',
                version: '3.0.74',
                capabilities: { ...BASE_CAPS, authStatus: true },
                authMethods: [{ id: 'cline', name: 'Cline', type: 'agent', args: [], env: {} }],
                raw: {},
              }
            },
            readAuthStatus: async () => {
              report(hooks)
            },
            authenticate: async () => {},
            logout: async () => {},
            close: () => {},
          }) as unknown as AgentConnection,
      })

      // 启用 reportsAccount 后 capabilities.account 必须为 true，且未登录刷新不会误调远端配额接口。
      expect(agents.status('cline').capabilities.account).toBe(true)
      await agents.refreshAccount('cline', { force: true })
      expect(agents.status('cline').signIn).toBe('required')
      expect(fetchSpy).not.toHaveBeenCalled()

      // 切换为 API Key 时直接收敛，不白调 Cline 订阅配额接口。
      mode = 'api_key'
      await agents.refreshAccount('cline', { force: true, afterSignIn: true })
      expect(stops()).toBe(1)
      expect(agents.status('cline').signIn).toBe('signed-in')
      expect(agents.status('cline').account).toEqual({
        kind: 'api_key',
        label: 'OpenAI Compatible',
        email: null,
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('re-reads Pi modelProviders on afterSignIn even when providers were already populated', async () => {
    let providerSets: ModelProvider[] = [{ id: 'anthropic', models: 2 }]
    const { agents, stops } = await createTestHarness({
      def: PI,
      version: '1.5.2',
      protocolKey: 'pi-rpc',
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          hiddenSessions: true,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Pi',
            version: '1.5.2',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          newSession: async (_cwd: string, options?: { hidden?: string }) => {
            if (!options?.hidden || options.hidden === 'options') {
              hooks.modelProviders?.(providerSets)
            }
            return { sessionId: 'pi-hidden', config: [] }
          },
          removeHidden: async () => {},
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    await agents.refreshAccount('pi')
    expect(agents.status('pi').modelProviders).toEqual([{ id: 'anthropic', models: 2 }])

    // 用户在终端 `/login` 新增第二个模型供应商后退出终端，afterSignIn 应刷新出最新列表。
    providerSets = [
      { id: 'anthropic', models: 2 },
      { id: 'openai', models: 3 },
    ]
    await agents.refreshAccount('pi', { force: true, afterSignIn: true })
    expect(stops()).toBe(1)
    expect(agents.status('pi').modelProviders).toEqual([
      { id: 'anthropic', models: 2 },
      { id: 'openai', models: 3 },
    ])
  })

  it('exposes Pi terminal provider setup before startup without duplicating after initialize', async () => {
    const { agents, launches, authCommands } = await createTestHarness({
      def: PI,
      version: '1.8.0',
      protocolKey: 'pi-rpc',
      display: { command: '/usr/local/bin/pi', args: ['--mode', 'rpc'], env: {} },
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          hiddenSessions: true,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Pi',
            version: '1.8.0',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: PI_SIGN_IN_METHOD,
                name: 'Launch pi in the terminal',
                description:
                  'Start pi in a terminal and use /login to add an API key or sign in to a provider',
                type: 'terminal',
                command: '/usr/local/bin/pi',
                args: [],
                env: {},
              },
            ],
            raw: {},
          }),
          newSession: async () => {
            hooks.modelProviders?.([{ id: 'anthropic', models: 2 }])
            return { sessionId: 'pi-hidden', config: [] }
          },
          removeHidden: async () => {},
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    // 未启动进程（slot.init 为空）时，status 与 authCommands 仍应暴露不带 --mode rpc 的终端入口。
    expect(launches()).toBe(0)
    const beforeStart = agents.status('pi')
    expect(beforeStart.authMethods).toHaveLength(1)
    expect(beforeStart.authMethods[0]).toMatchObject({
      id: PI_SIGN_IN_METHOD,
      type: 'terminal',
      command: '/usr/local/bin/pi',
    })
    expect(authCommands()).toContain('/usr/local/bin/pi')

    // 进程启动并由 initialize() 返回同名终端方式后，不应重复追加第二条。
    await agents.ensureReady('pi')
    expect(launches()).toBe(1)
    const afterStart = agents.status('pi')
    expect(afterStart.authMethods).toHaveLength(1)
    expect(afterStart.authMethods[0]).toMatchObject({
      id: PI_SIGN_IN_METHOD,
      type: 'terminal',
      command: '/usr/local/bin/pi',
    })
  })

  it('recovers Pi from auth_required after terminal provider setup and refreshes modelProviders', async () => {
    let configured = false
    const { agents } = await createTestHarness({
      def: PI,
      version: '1.8.0',
      protocolKey: 'pi-rpc',
      display: { command: '/usr/local/bin/pi', args: ['--mode', 'rpc'], env: {} },
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          hiddenSessions: true,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Pi',
            version: '1.8.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          newSession: async () => {
            if (!configured) {
              hooks.modelProviders?.([])
              throw new AgentRequestError(
                'auth_required',
                'Configure an API key or log in with an OAuth provider.',
              )
            }
            hooks.modelProviders?.([{ id: 'deepseek', models: 2 }])
            return { sessionId: 'pi-hidden', config: [] }
          },
          removeHidden: async () => {},
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    // 首次读取无模型供应商时应标记为 required，同时仍保留终端配置入口。
    await agents.refreshAccount('pi')
    expect(agents.status('pi').signIn).toBe('required')
    expect(agents.status('pi').authMethods).toContainEqual(
      expect.objectContaining({
        id: PI_SIGN_IN_METHOD,
        type: 'terminal',
        command: '/usr/local/bin/pi',
      }),
    )

    // 用户在终端执行 /login 配置完模型厂商后退出，afterSignIn 刷新应恢复 signed-in 并更新厂商列表。
    configured = true
    await agents.refreshAccount('pi', { force: true, afterSignIn: true })
    expect(agents.status('pi').signIn).toBe('signed-in')
    expect(agents.status('pi').modelProviders).toEqual([{ id: 'deepseek', models: 2 }])
  })

  it('includes Antigravity fallback loginCommands and isolated terminalCommand in authCommands', async () => {
    const workDir = path.join(await tempFolder('kettu-agy-authcmd-'), 'work')
    const { agents, authCommands } = await createTestHarness({
      def: ANTIGRAVITY,
      version: '1.5.23',
      addedAgents: [
        {
          id: 'antigravity~work',
          name: 'Work',
          configDir: workDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Antigravity',
            version: '1.5.23',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    const defaultStatus = agents.status('antigravity')
    const workStatus = agents.status('antigravity~work')
    const emitted = authCommands()

    expect(workStatus.isolation?.terminalCommand).toBeTruthy()
    expect(emitted).toContain(workStatus.isolation!.terminalCommand!)
    for (const cmd of Object.values(defaultStatus.isolation!.loginCommands)) {
      expect(emitted).toContain(cmd)
    }
    for (const cmd of Object.values(workStatus.isolation!.loginCommands)) {
      expect(emitted).toContain(cmd)
    }
  })

  it('reads Copilot account and monthly quota over --headless --no-auto-update --stdio on refreshAccount', async () => {
    const dir = await tempFolder('kettu-copilot-refresh-')
    const scriptPath = path.join(dir, 'copilot-mock.mjs')
    let mode = 'ok'
    const modePath = path.join(dir, 'mode.txt')
    await writeFile(modePath, mode, 'utf8')
    await writeFile(
      scriptPath,
      `
import { readFileSync } from 'node:fs'

if (!process.argv.includes('--headless') || !process.argv.includes('--stdio')) {
  process.stderr.write('expected --headless --stdio\\n')
  setInterval(() => {}, 10000)
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(\`Content-Length: \${body.byteLength}\\r\\n\\r\\n\`)
  process.stdout.write(body)
}

let buf = Buffer.alloc(0)
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const boundary = buf.indexOf('\\r\\n\\r\\n')
    if (boundary < 0) return
    const header = buf.subarray(0, boundary).toString('ascii')
    const len = Number(/content-length:\\s*(\\d+)/i.exec(header)?.[1])
    if (!Number.isFinite(len) || buf.length < boundary + 4 + len) return
    const req = JSON.parse(buf.subarray(boundary + 4, boundary + 4 + len).toString('utf8'))
    buf = buf.subarray(boundary + 4 + len)
    const currentMode = readFileSync(${JSON.stringify(modePath)}, 'utf8').trim()
    if (req.method === 'connect') {
      const allowed = new Set(['editorName', 'editorVersion', 'extensionName', 'extensionVersion'])
      const info = req.params?.clientInfo
      if (info && typeof info === 'object') {
        for (const key of Object.keys(info)) {
          if (!allowed.has(key)) {
            send({
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32602,
                message: \`Invalid connect request: unknown field '\${key}', expected one of 'editorName', 'editorVersion', 'extensionName', 'extensionVersion'\`,
              },
            })
            return
          }
        }
      }
      if (info?.editorName !== 'Kettu' || info?.editorVersion !== '0.0.0-test') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'unexpected clientInfo values' },
        })
        return
      }
      send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 3 } })
    } else if (req.method === 'account.getCurrentAuth') {
      if (currentMode === 'signed-out') {
        send({ jsonrpc: '2.0', id: req.id, result: { authInfo: null } })
      } else {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            authInfo: {
              type: 'user',
              host: 'https://github.com',
              login: 'octocat',
              copilotUser: { login: 'octocat', copilot_plan: 'individual' },
            },
          },
        })
      }
    } else if (req.method === 'account.getQuota') {
      if (currentMode === 'quota-error') {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'quota temporarily unavailable' } })
      } else if (currentMode === 'signed-out') {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'Not authenticated' } })
      } else {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            quotaSnapshots: {
              premium_interactions: {
                isUnlimitedEntitlement: false,
                entitlementRequests: 300,
                usedRequests: 30,
                remainingPercentage: 90,
                resetDate: '2027-01-01T00:00:00Z',
              },
            },
          },
        })
      }
    }
  }
})
`,
      'utf8',
    )

    const { agents, launches } = await createTestHarness({
      def: COPILOT,
      version: '1.0.121',
      display: { command: process.execPath, args: [scriptPath, '--acp'], env: {} },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'GitHub Copilot',
            version: '1.0.121',
            capabilities: { ...BASE_CAPS, logout: true },
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    // 首次刷新：应通过 --headless --no-auto-update --stdio 同时读出账号与配额，且无需冷启 copilot --acp。
    await agents.refreshAccount('copilot', { force: true })
    expect(launches()).toBe(0)
    expect(agents.status('copilot').signIn).toBe('signed-in')
    expect(agents.status('copilot').account).toEqual({
      kind: 'account',
      label: 'Copilot Pro · @octocat',
      email: null,
      id: expect.any(String),
    })
    expect(agents.status('copilot').limits[0]).toMatchObject({
      window: 'monthly',
      usedPercent: 10,
      amount: { used: 30, total: 300, unit: 'requests' },
    })

    // 配额接口临时失败时：仍应刷新并保留账号信息，同时在 limitsError 体现配额错误。
    mode = 'quota-error'
    await writeFile(modePath, mode, 'utf8')
    await expect(agents.refreshAccount('copilot', { force: true })).rejects.toThrow(
      'quota temporarily unavailable',
    )
    expect(agents.status('copilot').account).toEqual({
      kind: 'account',
      label: 'Copilot Pro · @octocat',
      email: null,
      id: expect.any(String),
    })
    expect(agents.status('copilot').limitsError).toBe('quota temporarily unavailable')

    // 外部登出后刷新：应切回 required 并清理旧账号与旧错误，不再误报 RPC 超时。
    mode = 'signed-out'
    await writeFile(modePath, mode, 'utf8')
    await agents.refreshAccount('copilot', { force: true })
    expect(agents.status('copilot').signIn).toBe('required')
    expect(agents.status('copilot').account).toBeNull()
    expect(agents.status('copilot').limitsError).toBeUndefined()
  })

  it('exposes ZCode OAuth and terminal auth methods, isolates multi-account secrets, and refreshes sign-in state without spawning', async () => {
    const homeDir = await tempFolder('kettu-zcode-home-')
    const workDir = path.join(await tempFolder('kettu-zcode-work-'), 'work')
    await mkdir(workDir, { recursive: true })

    const { agents, authCommands } = await createTestHarness({
      def: ZCODE,
      version: '4.0.0',
      protocolKey: 'zcode-cli',
      env: { HOME: homeDir },
      addedAgents: [
        {
          id: 'zcode~work',
          name: 'ZCode Work',
          configDir: workDir,
          created: true,
        },
      ],
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'ZCode',
            version: '4.0.0',
            capabilities: { ...BASE_CAPS, logout: true, authStatus: true },
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    const defaultStatus = agents.status('zcode')
    const workStatus = agents.status('zcode~work')

    // 未启动连接时也应暴露 Z.AI / BigModel 托管 OAuth 与终端回退登录命令。
    expect(defaultStatus.signIn).toBe('required')
    expect(defaultStatus.sharesSignIn).toBe(true)
    expect(workStatus.sharesSignIn).toBeUndefined()
    expect(defaultStatus.authMethods.map((m) => m.id)).toEqual([
      'zcode-oauth-zai',
      'zcode-oauth-bigmodel',
      'zcode-terminal-zai',
      'zcode-terminal-bigmodel',
    ])
    expect(defaultStatus.authMethods[0]?.delegated).toBe(true)
    expect(workStatus.authMethods.find((m) => m.id === 'zcode-terminal-zai')?.command).toContain(
      'ZCODE_DATA_BASE_DIR',
    )
    expect(authCommands().some((cmd) => cmd.includes('login zai'))).toBe(true)

    // 独立隔离目录应自动初始化 0600 受管密钥文件。
    const workCreds = zcodeCredentialsFile({ ZCODE_DATA_BASE_DIR: workDir }, homeDir, 'darwin')
    expect((await stat(zcodeManagedSecretFile(workCreds, 'darwin'))).isFile()).toBe(true)

    // 模拟在隔离目录完成终端登录后触发回调刷新，应自动翻转 signed-in 且不影响默认实例。
    await mkdir(path.dirname(workCreds), { recursive: true })
    await writeFile(
      workCreds,
      JSON.stringify({
        [ZCODE_CREDENTIAL_KEYS.bigmodelAccessToken]: 'enc:v2:env:fp:iv.tag.ct',
        [ZCODE_CREDENTIAL_KEYS.sessionRevision]: 'enc:v2:env:fp:rev.tag.ct',
      }),
      'utf8',
    )
    await agents.refreshAccount('zcode~work', { force: true, afterSignIn: true })
    expect(agents.status('zcode~work').signIn).toBe('signed-in')
    expect(agents.status('zcode~work').account).toEqual({
      kind: 'account',
      label: 'BigModel Coding Plan',
      email: null,
    })
    expect(agents.status('zcode').signIn).toBe('required')

    // 模拟外部登出清空凭据，刷新后应回到 required。
    await writeFile(workCreds, '{}', 'utf8')
    await agents.refreshAccount('zcode~work', { force: true })
    expect(agents.status('zcode~work').signIn).toBe('required')
    expect(agents.status('zcode~work').account).toBeNull()
  })

  it('falls back to launch command and script when terminal-auth reports the bare Node binary (#6981)', async () => {
    const entry =
      '/Users/tester/Library/Application Support/Kettu/agents/qoder/1.1.91/node_modules/@qoder-ai/qodercli/bin/qodercli.js'
    const { agents, authCommands } = await createTestHarness({
      def: QODER,
      version: '1.1.91',
      platform: 'darwin',
      display: {
        command: '/usr/local/bin/node',
        args: [entry, '--acp'],
        env: {},
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Qoder CLI',
            version: '1.1.91',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'qoder-login',
                name: 'Sign in with Qoder',
                type: 'terminal',
                command: '/usr/local/bin/node',
                args: ['login'],
                env: {},
              },
            ],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })

    await agents.ensureReady('qoder')
    const expected = `/usr/local/bin/node '${entry}' login`
    expect(agents.status('qoder').authMethods[0]?.command).toBe(expected)
    expect(authCommands()).toContain(expected)
  })

  it('handles Windows node.exe, user-installed CLI scripts, existing script args, and per-session routers in terminal-auth (#6981)', async () => {
    // 1. Windows managed install reporting C:\Program Files\nodejs\node.exe + ['login'].
    const winEntry =
      'C:\\Users\\tester\\AppData\\Roaming\\Kettu\\agents\\qoder\\1.1.91\\node_modules\\@qoder-ai\\qodercli\\bin\\qodercli.js'
    const winHarness = await createTestHarness({
      def: QODER,
      version: '1.1.91',
      platform: 'win32',
      display: {
        command: 'C:\\Program Files\\nodejs\\node.exe',
        args: [winEntry, '--acp'],
        env: {},
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Qoder CLI',
            version: '1.1.91',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'qoder-login',
                name: 'Sign in with Qoder',
                type: 'terminal',
                command: 'C:\\Program Files\\nodejs\\node.exe',
                args: ['login'],
                env: {},
              },
            ],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    await winHarness.agents.ensureReady('qoder')
    expect(winHarness.agents.status('qoder').authMethods[0]?.command).toBe(
      `& 'C:\\Program Files\\nodejs\\node.exe' '${winEntry}' login`,
    )

    // 2. Globally installed JS CLI wrapper (#!/usr/bin/env node) reporting /opt/homebrew/bin/node.
    const globalHarness = await createTestHarness({
      def: QODER,
      version: '1.1.91',
      platform: 'darwin',
      display: {
        command: '/opt/homebrew/bin/qodercli',
        args: ['--acp'],
        env: {},
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Qoder CLI',
            version: '1.1.91',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'qoder-login',
                name: 'Sign in with Qoder',
                type: 'terminal',
                command: '/opt/homebrew/bin/node',
                args: ['login'],
                env: {},
              },
            ],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    await globalHarness.agents.ensureReady('qoder')
    expect(globalHarness.agents.status('qoder').authMethods[0]?.command).toBe(
      '/opt/homebrew/bin/qodercli login',
    )

    // 3. Agent that already includes its entry script after node must not duplicate it.
    const scriptEntry = '/app/adapters/qoder/bin/qodercli.js'
    const explicitHarness = await createTestHarness({
      def: QODER,
      version: '1.1.91',
      platform: 'darwin',
      display: {
        command: '/usr/local/bin/node',
        args: [scriptEntry, '--acp'],
        env: {},
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Qoder CLI',
            version: '1.1.91',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'qoder-login',
                name: 'Sign in with Qoder',
                type: 'terminal',
                command: '/usr/local/bin/node',
                args: [scriptEntry, 'login'],
                env: {},
              },
            ],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    await explicitHarness.agents.ensureReady('qoder')
    expect(explicitHarness.agents.status('qoder').authMethods[0]?.command).toBe(
      `/usr/local/bin/node ${scriptEntry} login`,
    )

    // 4. Per-session package harness strips the session-router prefix when falling back.
    const routerPath = '/app/out/session-router.mjs'
    const codebuddyEntry = '/app/adapters/codebuddy/cli.js'
    const routerHarness = await createTestHarness({
      def: CODEBUDDY,
      version: '2.0.0',
      platform: 'darwin',
      sessionRouterPath: routerPath,
      display: {
        command: '/usr/local/bin/node',
        args: [
          routerPath,
          '--session-flag=--no-session-persistence',
          '/usr/local/bin/node',
          codebuddyEntry,
          '--acp',
        ],
        env: {},
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Codebuddy Code',
            version: '2.0.0',
            capabilities: BASE_CAPS,
            authMethods: [
              {
                id: 'codebuddy-login',
                name: 'Sign in',
                type: 'terminal',
                command: '/usr/local/bin/node',
                args: ['login'],
                env: {},
              },
            ],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    await routerHarness.agents.ensureReady('codebuddy')
    expect(routerHarness.agents.status('codebuddy').authMethods[0]?.command).toBe(
      `/usr/local/bin/node ${codebuddyEntry} login`,
    )
  })
})
