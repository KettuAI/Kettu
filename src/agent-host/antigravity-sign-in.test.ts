// agy's ACP mode signs in with the method its last ACP client saved, and refuses every session once
// that method's credentials are gone, though agy still holds a Google sign-in. Kettu then checks
// for that sign-in in a scratch agy and signs the running agy in with it, never opening a browser.

import { existsSync } from 'node:fs'
import { access, chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { agent, methods, RequestError } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { SessionSummary } from '@shared/agent-host'
import { AcpConnection, inProcessTransport } from './acp/connection'
import { AgentManager } from './agents'
import { ANTIGRAVITY } from './agents/antigravity'
import { AGY_TOKEN_FILENAME, removeAgyLocalSignIn, writeAgyTokenFile } from './antigravity-token'
import type { LaunchSpec } from './catalog'
import { AgentRequestError, type AgentConnection, type AgentInit } from './connection'
import { Diagnostics } from './diagnostics'
import type { ProcessDriver } from './driver'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager } from './sessions'
import type { SessionEvents } from './sessions/deps'
import { EnvironmentService } from './shell-env'
import { returnedFile, sessionsFile } from './storage'
import { FakeAppServer, FakeRpcError } from './testing/fake-app-server'
import { tempFolder } from './testing/temp'
import sessionNew from './vendor-usage/fixtures/agy-session-new.json'

const INIT: AgentInit = {
  protocolVersion: 1,
  name: 'antigravity',
  version: '1.5.17',
  capabilities: {
    loadSession: true,
    listSessions: true,
    resumeSession: true,
    closeSession: true,
    deleteSession: false,
    forkSession: false,
    forkAtMessage: false,
    ownTitles: null,
    logout: true,
    steering: false,
    mcpHttp: true,
    mcpSse: true,
    mcpStdio: true,
    prompt: { image: true, audio: false, embeddedContext: true },
  },
  authMethods: [
    { id: 'oauth-personal', name: 'Sign in with Google', type: 'agent', args: [], env: {} },
    { id: 'gemini-api-key', name: 'Use Gemini API key', type: 'agent', args: [], env: {} },
  ],
  raw: {},
}

// The manager's own reads go straight to its limits part, past AgentManager.refreshLimits.
function limitsSpy(agents: AgentManager) {
  const { usageLimits } = agents as unknown as {
    usageLimits: Pick<AgentManager, 'refreshLimits'>
  }
  return vi.spyOn(usageLimits, 'refreshLimits').mockResolvedValue(undefined)
}

function settings(program: string): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { antigravity: { enabled: true, binaryPath: program } },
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

/** A run of the launcher's that never ends on its own. */
function running(transport: unknown = {}) {
  let exit!: () => void
  const exited = new Promise<{ code: number; signal: null }>((resolve) => {
    exit = () => resolve({ code: 0, signal: null })
  })
  return {
    pid: null,
    startedAt: 0,
    exited,
    hasExited: false,
    stop: async () => {
      exit()
      return { code: 0, signal: null }
    },
    kill: async () => exit(),
    transport: transport as never,
  }
}

/**
 * A manager whose only harness is Antigravity's default agent. Its scratch agy holds a Google
 * sign-in when `holds`, and refuses the session otherwise; signing the running agy in with it
 * hands over a page to open when `opensPage`. The running agy refuses its first session. `keys` are
 * the keys Kettu keeps for its agents, and `authMethods` what agy declares once it runs.
 */
async function manager(
  holds: boolean,
  {
    opensPage = false,
    tier,
    keys = {},
    authMethods = INIT.authMethods,
  }: {
    opensPage?: boolean
    tier?: { name: string; id: string }
    keys?: Record<string, Record<string, string>>
    authMethods?: AgentInit['authMethods']
  } = {},
) {
  const root = await tempFolder('kettu-agy-sign-in-')
  const program = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const authenticated: string[] = []
  const checks: { spec: LaunchSpec; server: FakeAppServer }[] = []
  const opened: string[] = []
  const connection = {
    closed: new Promise<void>(() => {}),
    isClosed: false,
    initialize: async () => ({ ...INIT, authMethods }),
    authenticate: async (
      methodId: string,
      options: { openLink(url: string): void; signal?: AbortSignal },
    ) => {
      authenticated.push(methodId)
      if (!opensPage) return
      options.openLink('https://accounts.google.com/o/oauth2/auth')
      await new Promise<never>((_, reject) => {
        const cancel = () => reject(new Error('The sign-in was cancelled'))
        if (options.signal?.aborted) cancel()
        else options.signal?.addEventListener('abort', cancel)
      })
    },
    newSession: async (cwd: string) => {
      opened.push(cwd)
      if (opened.length === 1) {
        throw new AgentRequestError('auth_required', 'Authentication required', -32000)
      }
      return { sessionId: `agy-${opened.length}`, config: [] }
    },
    setConfigOption: async () => [],
    register: () => {},
    unregister: () => {},
    close: () => {},
  } as unknown as AgentConnection
  const driver: ProcessDriver = { kind: 'process', connect: () => connection }
  const signedIn: string[] = []
  const agents = new AgentManager({
    catalog: [ANTIGRAVITY],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { PATH: '', HOME: root },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: (_def, spec) => {
        if (!spec.args.includes('--gemini-dir')) return running()
        const server = new FakeAppServer()
          .on('initialize', () => ({ protocolVersion: 1, agentCapabilities: {} }))
          .on('session/new', () => {
            if (holds) {
              return tier
                ? { ...sessionNew, _meta: { antigravity: { tier: { ...tier, upgradeUri: '' } } } }
                : sessionNew
            }
            throw new FakeRpcError(-32000, 'Authentication required')
          })
        checks.push({ spec, server })
        return running(server.transport)
      },
    },
    settings: () => settings(program),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: { 'acp-providers': driver },
    launchEnv: (agentId, env) => ({ ...env, ...keys[agentId] }),
    envKeyIsSet: (agentId, variable) => typeof keys[agentId]?.[variable] === 'string',
    probeCli: async () => ({ version: '1.5.17' }),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: (agentId) => signedIn.push(agentId),
    accountChanged: () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  const signIn = async () =>
    (await agents.list()).find((status) => status.id === 'antigravity')?.signIn
  return { agents, authenticated, checks, opened, signedIn, signIn, root, program }
}

/** New session's window over `agents`, with the prepared sessions' summaries it is sent. */
async function newSession({ agents, root, program }: Awaited<ReturnType<typeof manager>>) {
  const summaries: SessionSummary[] = []
  const events = new Proxy({} as SessionEvents, {
    get: (_, name) =>
      name === 'summary' ? (summary: SessionSummary) => summaries.push(summary) : () => {},
  })
  const sessions = new SessionManager({
    platform: process.platform === 'win32' ? 'win32' : process.platform,
    agents,
    projects: {
      list: () => [],
      find: () => null,
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(root, () => {}),
    returned: returnedFile(root, () => {}),
    portOpen: () => true,
    threads: null,
    reportsDir: path.join(root, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    settings: () => settings(program),
  })
  await sessions.load()
  const ready = () => summaries.filter((s) => s.prepared && s.status === 'ready')
  return { sessions, ready }
}

describe('Google Antigravity refusing a session though agy holds a Google sign-in', () => {
  it('signs the running agy in with the Google sign-in a scratch agy shows', async () => {
    const { agents, authenticated, checks, signedIn, signIn, root } = await manager(true)
    await agents.ensureReady('antigravity')

    agents.authRequired('antigravity')

    await vi.waitFor(() => expect(authenticated).toEqual(['oauth-personal']))
    await vi.waitFor(() => expect(signedIn).toEqual(['antigravity']))
    expect(await signIn()).toBe('signed-in')
    expect(checks).toHaveLength(1)
    const [check] = checks
    const flag = check!.spec.args.indexOf('--gemini-dir')
    const folder = path.dirname(check!.spec.args[flag + 1]!)
    expect(path.dirname(folder)).toBe(path.join(root, 'reports'))
    expect(check!.server.sent('session/new')).toEqual([{ cwd: folder, mcpServers: [] }])
    // It never signs in itself.
    expect(check!.server.sent('authenticate')).toEqual([])
    await vi.waitFor(() => expect(access(folder)).rejects.toThrow())
  })

  it('recognizes a Google Workspace Team tier in scratch agy and re-authenticates with oauth-personal (#7264)', async () => {
    const { agents, authenticated, signedIn, signIn } = await manager(true, {
      tier: { id: 'ws-gemini-teams-premium-tier', name: 'Team Premium' },
    })
    await agents.ensureReady('antigravity')

    agents.authRequired('antigravity')

    await vi.waitFor(() => expect(authenticated).toEqual(['oauth-personal']))
    await vi.waitFor(() => expect(signedIn).toEqual(['antigravity']))
    expect(await signIn()).toBe('signed-in')
  })

  it('asks for a sign-in when agy holds none, without signing in', async () => {
    const { agents, authenticated, checks, signIn } = await manager(false)
    await agents.ensureReady('antigravity')

    agents.authRequired('antigravity')

    await vi.waitFor(async () => expect(await signIn()).toBe('required'))
    expect(checks).toHaveLength(1)
    expect(authenticated).toEqual([])
  })

  it('opens New session again and reads plan limits once it signed agy in', async () => {
    const setup = await manager(true)
    const { agents, opened, root } = setup
    const { sessions, ready } = await newSession(setup)
    const limits = limitsSpy(agents)

    await expect(
      sessions.prepare({ agentId: 'antigravity', projectPath: root }, 'window'),
    ).rejects.toMatchObject({ code: 'auth_required' })

    await vi.waitFor(() => expect(ready()).toHaveLength(1))
    expect(opened).toEqual([root, root])
    expect(limits).toHaveBeenCalledWith('antigravity', { force: true })
    // The window's next ask takes the one opened for it.
    const again = await sessions.prepare({ agentId: 'antigravity', projectPath: root }, 'window')
    expect(again.id).toBe(ready()[0]!.id)
    expect(opened).toHaveLength(2)
  })

  it.each([
    ['agy holds no Google sign-in', false, false],
    ['signing in would open a page', true, true],
  ])('opens nothing again and reads no limits when %s', async (_, holds, opensPage) => {
    const setup = await manager(holds, { opensPage })
    const { agents, checks, opened, root, signIn } = setup
    const { sessions, ready } = await newSession(setup)
    const limits = limitsSpy(agents)

    await expect(
      sessions.prepare({ agentId: 'antigravity', projectPath: root }, 'window'),
    ).rejects.toMatchObject({ code: 'auth_required' })

    await vi.waitFor(async () => expect(await signIn()).toBe('required'))
    expect(checks).toHaveLength(1)
    expect(opened).toHaveLength(1)
    expect(ready()).toEqual([])
    expect(limits).not.toHaveBeenCalled()
  })

  it('checks once for each agy process', async () => {
    const { agents, checks, signIn } = await manager(true)
    const limits = limitsSpy(agents)
    await agents.ensureReady('antigravity')
    limits.mockClear()
    agents.authRequired('antigravity')
    // The status shows before the check is over, and a refusal until then is ignored. Reading the
    // limits is the last thing the check does.
    await vi.waitFor(() => expect(limits).toHaveBeenCalledWith('antigravity', { force: true }))
    expect(await signIn()).toBe('signed-in')

    agents.authRequired('antigravity')

    expect(await signIn()).toBe('required')
    expect(checks).toHaveLength(1)
  })

  it('preserves signed-in state for an isolated ownHome Antigravity account on bare -32000 with acp-server EOF, while still requiring sign-in on invalid_grant or missing token (#6327)', async () => {
    const root = await tempFolder('kettu-agy-ownhome-eof-')
    const ownHome = path.join(root, 'isolated-account')
    const logDir = path.join(ownHome, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    await writeAgyTokenFile(
      ownHome,
      JSON.stringify({
        token: {
          access_token: 'ya29.valid-access',
          refresh_token: '1//valid-refresh',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
    )

    const program = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }

    let failureMode: 'eof' | 'invalid-grant' | 'missing-token' = 'eof'
    const fakeApp = agent({ name: 'agy-ownhome-eof' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'antigravity', version: '1.5.31' },
        authMethods: [{ id: 'oauth-personal', name: 'Sign in with Google', description: null }],
      }))
      .onRequest(methods.agent.session.new, async () => {
        if (failureMode === 'eof') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185352-501.log'),
            'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
          )
          throw new RequestError(-32000, 'Authentication required')
        }
        if (failureMode === 'invalid-grant') {
          await writeFile(
            path.join(logDir, 'acp-server-20261215_185352-501.log'),
            'oauth2: "invalid_grant" Token has been expired or revoked\n',
          )
          throw new RequestError(-32000, 'Authentication required')
        }
        await removeAgyLocalSignIn(ownHome, platform)
        await mkdir(logDir, { recursive: true })
        await writeFile(
          path.join(logDir, 'acp-server-20261215_185352-501.log'),
          'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\n',
        )
        throw new RequestError(-32000, 'Authentication required')
      })

    const activeConns: AcpConnection[] = []
    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, context) => {
        const conn = AcpConnection.connect(inProcessTransport(fakeApp), {
          ...context.hooks,
          agentId: context.def.id,
          name: context.def.name,
          ...(context.env ? { env: context.env } : {}),
          ...(context.home ? { home: context.home } : {}),
          ...(context.platform ? { platform: context.platform } : {}),
        })
        activeConns.push(conn)
        return conn
      },
    }

    const isolatedSettings: HostSettings = {
      ...settings(program),
      addedAgents: [
        {
          id: 'antigravity~work',
          name: 'Work Antigravity',
          configDir: ownHome,
          created: true,
        },
      ],
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: { launch: () => running() },
      settings: () => isolatedSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      drivers: { 'acp-providers': driver },
      probeCli: async () => ({ version: '1.5.31' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    const sessions = new SessionManager({
      platform,
      agents,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(root, () => {}),
      returned: returnedFile(root, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => isolatedSettings,
    })
    await sessions.load()
    try {
      await agents.ensureReady('antigravity~work')
      agents.signedIn('antigravity~work', { verified: true })

      // 1. Transient OAuth EOF returns retryable agent_error and must NOT flip signIn/credentialExpired.
      failureMode = 'eof'
      await expect(
        sessions.create({ agentId: 'antigravity~work', projectPath: root }),
      ).rejects.toMatchObject({ code: 'agent_error' })
      const afterEof = (await agents.list()).find((item) => item.id === 'antigravity~work')
      expect(afterEof?.signIn).toBe('signed-in')
      expect(afterEof?.credentialExpired).toBeFalsy()

      // 2. Genuine invalid_grant puts session into auth_required and flips global signIn + credentialExpired.
      failureMode = 'invalid-grant'
      const invalidGrantSummary = await sessions.create({
        agentId: 'antigravity~work',
        projectPath: root,
      })
      expect(invalidGrantSummary.status).toBe('auth_required')
      const afterInvalidGrant = (await agents.list()).find((item) => item.id === 'antigravity~work')
      expect(afterInvalidGrant?.signIn).toBe('required')
      expect(afterInvalidGrant?.credentialExpired).toBe(true)

      // 3. Re-sign-in, then delete token file: missing local token stays auth_required even if EOF is logged.
      agents.signedIn('antigravity~work', { verified: true })
      failureMode = 'missing-token'
      const missingTokenSummary = await sessions.create({
        agentId: 'antigravity~work',
        projectPath: root,
      })
      expect(missingTokenSummary.status).toBe('auth_required')
      const afterMissingToken = (await agents.list()).find((item) => item.id === 'antigravity~work')
      expect(afterMissingToken?.signIn).toBe('required')
    } finally {
      for (const conn of activeConns) conn.close()
      await sessions.shutdown()
    }
  })
})

describe('the API key of a Google Antigravity that has not run yet (#9870)', () => {
  const KEY = 'fake-gemini-key'
  const envMethods = async (agents: AgentManager) =>
    (await agents.list())
      .find((status) => status.id === 'antigravity')!
      .authMethods.filter((method) => method.type === 'env')

  it('can be set before the first start, which signs in with it', async () => {
    const keys: Record<string, Record<string, string>> = {}
    const { agents, authenticated, signIn } = await manager(false, { keys })
    const row = (set: boolean) => [
      expect.objectContaining({
        id: 'gemini-api-key',
        envVars: [{ name: 'GEMINI_API_KEY', optional: false, set }],
      }),
    ]
    expect(await envMethods(agents)).toEqual(row(false))

    keys.antigravity = { GEMINI_API_KEY: KEY }
    await agents.agentEnvChanged('antigravity')
    expect(await envMethods(agents)).toEqual(row(true))
    expect(authenticated).toEqual([])

    await agents.ensureReady('antigravity')
    expect(authenticated).toEqual(['gemini-api-key'])
    expect(await signIn()).toBe('signed-in')
    // What agy declares takes the place of the default, never beside it.
    expect(await envMethods(agents)).toEqual(row(true))
    expect(JSON.stringify(await agents.list())).not.toContain(KEY)
  })

  it('is used after Kettu restarts before that start, over the sign-in remembered', async () => {
    // As the host starts: what it remembered first, then the keys it is sent.
    const { agents, authenticated } = await manager(false, {
      keys: { antigravity: { GEMINI_API_KEY: KEY } },
    })
    agents.restore({
      version: 1,
      agents: { antigravity: { account: null, limits: [], signIn: 'oauth-personal' } },
    })
    await agents.agentEnvChanged('antigravity')
    expect((await envMethods(agents))[0]?.envVars).toMatchObject([{ set: true }])

    await agents.ensureReady('antigravity')
    expect(authenticated).toEqual(['gemini-api-key'])
  })

  it('is not offered once agy declared no such method', async () => {
    const { agents } = await manager(false, { authMethods: INIT.authMethods.slice(0, 1) })
    expect(await envMethods(agents)).toHaveLength(1)
    const { connection } = await agents.ensureReady('antigravity')
    expect(connection.isClosed).toBe(false)
    expect(await envMethods(agents)).toEqual([])
    await agents.stopAll()
    expect(await envMethods(agents)).toEqual([])
  })
})

describe('Antigravity logout process cleanup', () => {
  async function createLogoutHarness(options: { isolated: boolean }) {
    const root = await tempFolder('kettu-agy-logout-')
    const ownHome = options.isolated ? path.join(root, 'isolated-account') : null
    const tokenFile = ownHome
      ? path.join(ownHome, '.gemini', 'antigravity-cli', AGY_TOKEN_FILENAME)
      : null
    if (ownHome) {
      await writeAgyTokenFile(
        ownHome,
        JSON.stringify({
          token: {
            access_token: 'ya29.fake-access',
            refresh_token: '1//fake-refresh',
            expiry: '2099-01-01T00:00:00Z',
          },
          auth_method: 'oauth-personal',
          id_token_email: 'work@example.com',
        }),
      )
    }

    const program = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const agentId = options.isolated ? ('antigravity~work' as const) : ('antigravity' as const)

    let seq = 0
    let holdPrompt = false
    let releasePrompt: (() => void) | null = null
    let promptStartedResolve: (() => void) | null = null
    const promptStarted = new Promise<void>((resolve) => {
      promptStartedResolve = resolve
    })
    let logoutCalls = 0
    const closedSessions: string[] = []

    const fakeApp = agent({ name: 'agy-logout-test' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
          auth: { logout: {} },
        },
        agentInfo: { name: 'antigravity', version: '1.5.31' },
        authMethods: [{ id: 'oauth-personal', name: 'Sign in with Google', description: null }],
      }))
      .onRequest(methods.agent.logout, () => {
        logoutCalls++
        return {}
      })
      .onRequest(methods.agent.session.new, () => ({
        sessionId: `agy-logout-${++seq}`,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            currentValue: 'gemini-3-flash',
            options: [
              { value: 'gemini-3-flash', name: 'Gemini 3 Flash' },
              { value: 'gemini-3-pro', name: 'Gemini 3 Pro' },
            ],
          },
        ],
      }))
      .onRequest(methods.agent.session.close, (ctx) => {
        closedSessions.push(ctx.params.sessionId)
        return {}
      })
      .onRequest(methods.agent.session.prompt, async () => {
        promptStartedResolve?.()
        if (holdPrompt) {
          await new Promise<void>((resolve) => {
            releasePrompt = resolve
          })
        }
        return { stopReason: 'end_turn' as const }
      })

    const activeConns: AcpConnection[] = []
    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, context) => {
        const conn = AcpConnection.connect(inProcessTransport(fakeApp), {
          ...context.hooks,
          agentId: context.def.id,
          name: context.def.name,
          ...(context.env ? { env: context.env } : {}),
          ...(context.home ? { home: context.home } : {}),
          ...(context.platform ? { platform: context.platform } : {}),
        })
        activeConns.push(conn)
        return conn
      },
    }

    const hostSettings: HostSettings = {
      ...settings(program),
      addedAgents: ownHome
        ? [
            {
              id: 'antigravity~work',
              name: 'Work Antigravity',
              configDir: ownHome,
              created: true,
            },
          ]
        : [],
    }

    let stopCount = 0
    let tokenExistedAtStop: boolean | null = null
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          let exitedNow = false
          let exit!: () => void
          const exited = new Promise<{ code: number; signal: null }>((resolve) => {
            exit = () => {
              exitedNow = true
              resolve({ code: 0, signal: null })
            }
          })
          return {
            pid: null,
            startedAt: Date.now(),
            exited,
            get hasExited() {
              return exitedNow
            },
            stop: async () => {
              stopCount++
              tokenExistedAtStop = tokenFile ? existsSync(tokenFile) : null
              exit()
              return { code: 0, signal: null }
            },
            kill: async () => exit(),
            transport: {} as never,
          }
        },
      },
      settings: () => hostSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      drivers: { 'acp-providers': driver },
      probeCli: async () => ({ version: '1.5.31' }),
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    const sessions = new SessionManager({
      platform,
      agents,
      projects: {
        list: () => [],
        find: () => null,
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(root, () => {}),
      returned: returnedFile(root, () => {}),
      portOpen: () => true,
      threads: null,
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () => hostSettings,
    })
    await sessions.load()

    return {
      root,
      agentId,
      tokenFile,
      agents,
      sessions,
      closedSessions,
      promptStarted,
      setHoldPrompt: (value: boolean) => {
        holdPrompt = value
      },
      releasePrompt: () => releasePrompt?.(),
      logoutCalls: () => logoutCalls,
      stopCount: () => stopCount,
      tokenExistedAtStop: () => tokenExistedAtStop,
      cleanup: async () => {
        releasePrompt?.()
        for (const conn of activeConns) conn.close()
        await sessions.shutdown()
        await agents.stopAll()
      },
    }
  }

  it('releases idle sessions and stops the ownHome agy process before removing local credentials', async () => {
    const h = await createLogoutHarness({ isolated: true })
    try {
      const created = await h.sessions.create({ agentId: h.agentId, projectPath: h.root })
      expect(h.agents.runtime(h.agentId)).not.toBeNull()
      expect(existsSync(h.tokenFile!)).toBe(true)

      await h.agents.logout(h.agentId)

      expect(h.logoutCalls()).toBe(1)
      expect(h.closedSessions).toEqual([created.acpSessionId])
      expect(h.stopCount()).toBe(1)
      expect(h.tokenExistedAtStop()).toBe(true)
      expect(h.agents.runtime(h.agentId)).toBeNull()
      expect(existsSync(h.tokenFile!)).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  it('drops prepared sessions and stops the ownHome agy process on logout', async () => {
    const h = await createLogoutHarness({ isolated: true })
    try {
      await h.sessions.prepare({ agentId: h.agentId, projectPath: h.root }, 'window')
      expect(h.agents.runtime(h.agentId)).not.toBeNull()

      await h.agents.logout(h.agentId)

      expect(h.stopCount()).toBe(1)
      expect(h.tokenExistedAtStop()).toBe(true)
      expect(h.agents.runtime(h.agentId)).toBeNull()
      expect(existsSync(h.tokenFile!)).toBe(false)
    } finally {
      await h.cleanup()
    }
  })

  it('keeps the ownHome agy process running while a busy turn is in flight on logout', async () => {
    const h = await createLogoutHarness({ isolated: true })
    try {
      const created = await h.sessions.create({ agentId: h.agentId, projectPath: h.root })
      h.setHoldPrompt(true)
      const turn = h.sessions.prompt(created.id, [{ type: 'text', text: 'still working' }])
      await h.promptStarted

      await h.agents.logout(h.agentId)

      expect(h.stopCount()).toBe(0)
      expect(h.agents.runtime(h.agentId)).not.toBeNull()

      h.releasePrompt()
      await turn
    } finally {
      await h.cleanup()
    }
  })

  it('stops the default Antigravity process after releasing idle sessions on logout, but not while busy', async () => {
    const h = await createLogoutHarness({ isolated: false })
    try {
      const idle = await h.sessions.create({ agentId: h.agentId, projectPath: h.root })
      expect(h.agents.runtime(h.agentId)).not.toBeNull()

      await h.agents.logout(h.agentId)

      expect(h.closedSessions).toEqual([idle.acpSessionId])
      expect(h.stopCount()).toBe(1)
      expect(h.agents.runtime(h.agentId)).toBeNull()

      const busy = await h.sessions.create({ agentId: h.agentId, projectPath: h.root })
      h.setHoldPrompt(true)
      const turn = h.sessions.prompt(busy.id, [{ type: 'text', text: 'working' }])
      await h.promptStarted

      await h.agents.logout(h.agentId)

      expect(h.stopCount()).toBe(1)
      expect(h.agents.runtime(h.agentId)).not.toBeNull()

      h.releasePrompt()
      await turn
    } finally {
      await h.cleanup()
    }
  })

  it('re-checks liveSessions after post-removal accountChanged and stops an ownHome agy process that became idle mid-logout', async () => {
    const h = await createLogoutHarness({ isolated: true })
    try {
      await h.agents.ensureReady(h.agentId)
      let liveCount = 1
      let accountChangedCalls = 0
      h.agents.hooks = {
        ...h.agents.hooks,
        liveSessions: () => liveCount,
        accountChanged: async () => {
          accountChangedCalls++
          // Simulate a busy session still active on the first pass, then becoming idle by the
          // post-removal accountChanged pass.
          if (accountChangedCalls >= 2) liveCount = 0
        },
      }

      await h.agents.logout(h.agentId)

      expect(accountChangedCalls).toBe(2)
      expect(h.stopCount()).toBe(1)
      expect(h.agents.runtime(h.agentId)).toBeNull()
    } finally {
      await h.cleanup()
    }
  })
})
