// Batch 3 CLI harness auth/config sync tests:
// - DeepSeek: .env in credentialsStamp, same-route key rotation recycles idle dsh + lifts
//   credentialExpired, and route === null clears stale account/balance cleanly.
// - Gemini: FolderConnections.authenticate/logout recycles idle open connection without closing
//   held; plain forced refreshAccount recycles idle gemini runtime.
// - Pi: authRequired clears stale modelProviders; accountSnapshot tracks modelProviders changes.
// - ZCode: syncZCodeSignIn lifts credentialExpired on disk credential changes; ZCodeConnection
//   honors spec.env for readAuthStatus.
// - GLM: list() reconciles credentials.json without spawning a process.
// - Hermes: hermesConfigWatchTargets + HERMES_OPTIONS_FRESHNESS.syncExternal recycles idle runtime.
// - Kimi: dual-region fallback on expired or 401 preferred region token.
// - Kiro: social vs odic priority matching state.profile and fallback on 401.
// - MiniMax: 0.8.x expired OAuth raises RenewalDueError; 0.8.x anonymous logout beats older 0.7.x.
// - Mistral Vibe: version upgrade clears limitsUnsupported.
// - Kilo & Auggie: 401 / auth-required exits sign out cleanly and invalid JSON never throws raw SyntaxError.

import { createHash } from 'node:crypto'
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { hermesConfigWatchTargets } from '../acp/hermes-config'
import { AgentManager } from '../agents'
import { AUGGIE } from '../agents/auggie'
import { DEEPSEEK } from '../agents/deepseek'
import { GEMINI } from '../agents/gemini'
import { GLM } from '../agents/glm'
import { HERMES } from '../agents/hermes'
import { MISTRAL_VIBE } from '../agents/mistral-vibe'
import { PI } from '../agents/pi'
import { ZCODE } from '../agents/zcode'
import type { AgentDefinition } from '../catalog'
import type { AgentConnection, AgentInit, ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import {
  clearApiKey as clearDshKey,
  credentialsStamp,
  dshAuthWatchTargets,
  writeApiKey as writeDshKey,
} from '../dsh/credentials'
import { FolderConnections } from '../folder-connections'
import { glmCredentialsFile, writeGlmKey } from '../glm/credentials'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { readAuggieAccount } from '../vendor-usage/auggie'
import { readKimiCodeUsage } from '../vendor-usage/kimi-code'
import { readKiroUsage } from '../vendor-usage/kiro'
import { readMiniMaxCodeUsage } from '../vendor-usage/minimax-code'
import { RenewalDueError, SignInMissingError } from '../vendor-usage/stored-sign-in'
import { ZCodeConnection } from '../zcode/connection'
import { ZCODE_DATA_BASE_DIR_VAR, zcodeCredentialsFile } from '../zcode/credentials'
import { accountIdentityChanged, accountSnapshot } from './accounts'
import { HERMES_OPTIONS_FRESHNESS } from './options-freshness'
import type { Slot } from './slot'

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
  mcpHttp: false,
  mcpSse: false,
  mcpStdio: false,
  prompt: { image: false, audio: false, embeddedContext: false },
}

function makeSettings(agents: HostSettings['agents']): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents,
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

async function createCliHarness(options: {
  def: AgentDefinition
  version: string
  runProgram?: NonNullable<ConstructorParameters<typeof AgentManager>[0]['runProgram']>
  fetch?: typeof globalThis.fetch
  createConnection?: (hooks: ConnectionHooks, launchIndex: number) => AgentConnection
}) {
  const root = await tempFolder(`kettu-batch3-${options.def.id}-`)
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings({ [options.def.id]: { enabled: true } })
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root, DSH_HOME: path.join(root, '.dsh') },
    resolve: async ({ baseEnv }) => ({
      env: baseEnv,
      source: 'inherited',
      shell: null,
      durationMs: 0,
      warning: null,
    }),
    probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
  })

  let launches = 0
  let stops = 0
  let cliVersion = options.version
  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, ctx) =>
      options.createConnection
        ? options.createConnection(ctx.hooks, launches)
        : ({
            closed: new Promise<void>(() => {}),
            isClosed: false,
            initialize: async () => ({
              name: options.def.name,
              version: cliVersion,
              capabilities: BASE_CAPS,
              authMethods: [],
              raw: {},
            }),
            authenticate: async () => {},
            logout: async () => {},
            close: () => {},
          } as unknown as AgentConnection),
  }

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: root,
    env,
    diagnostics: new Diagnostics(),
    ...(options.runProgram ? { runProgram: options.runProgram } : {}),
    ...(options.fetch
      ? {
          network: {
            fetchFor: () => options.fetch!,
            routeFor: () => null,
          } as never,
        }
      : {}),
    detect: async () => ({
      state: 'available',
      spec: {
        command: `/usr/local/bin/${options.def.id}`,
        args: [],
        env: {},
        shell: false,
        display: { command: `/usr/local/bin/${options.def.id}`, args: [], env: {} },
      },
      adapter: null,
      cli: {
        path: `/usr/local/bin/${options.def.id}`,
        version: cliVersion,
        variable: null,
        problem: null,
      },
    }),
    launcher: {
      launch: () => {
        launches++
        let resolveExit!: () => void
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            resolveExit = () => resolve({ code: 0, signal: null })
          },
        )
        const run = {
          pid: 30000 + launches,
          startedAt: Date.now(),
          exited,
          hasExited: false,
          stop: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
            return { code: 0, signal: null }
          },
          kill: async () => {
            if (!run.hasExited) {
              run.hasExited = true
              stops++
              resolveExit()
            }
          },
          transport: { close: () => {} } as never,
        }
        return run
      },
    },
    drivers: {
      acp: driver,
      'acp-folders': driver,
      'acp-providers': driver,
      'dsh-sdk': driver,
      'pi-rpc': driver,
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => 0,
    busySessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  await agents.list()
  return {
    agents,
    root,
    platform,
    launches: () => launches,
    stops: () => stops,
    setVersion: (v: string) => {
      cliVersion = v
    },
  }
}

describe('Batch 3 CLI harness auth and config sync', () => {
  const managers: AgentManager[] = []
  const track = (m: AgentManager) => {
    managers.push(m)
    return m
  }

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stopAll()
    }
    vi.restoreAllMocks()
  })

  it('tracks .env in DeepSeek credentialsStamp, recycles idle dsh on key rotation, and clears stale account when route disappears', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '10.00' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const h = await createCliHarness({
      def: DEEPSEEK,
      version: '0.3.0',
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    })
    track(h.agents)

    const dshDir = path.join(h.root, '.dsh')
    await writeDshKey(dshDir, 'sk-dsh-1')
    expect(dshAuthWatchTargets(dshDir)).toEqual([
      { dir: dshDir, names: ['.credentials.yaml', '.env'] },
    ])

    // .env mtime is included in credentialsStamp.
    const beforeStamp = await credentialsStamp({ DSH_HOME: dshDir })
    const envFile = path.join(dshDir, '.env')
    await writeFile(envFile, 'DEEPSEEK_API_KEY=sk-env\n', 'utf8')
    const future = new Date(Date.now() + 5_000)
    await utimes(envFile, future, future)
    expect(await credentialsStamp({ DSH_HOME: dshDir })).toBeGreaterThan(beforeStamp)
    await rm(envFile, { force: true })

    await h.agents.ensureReady('deepseek')
    await h.agents.refreshAccount('deepseek', { force: true })
    expect(h.agents.status('deepseek').account?.kind).toBe('api_key')
    expect(h.stops()).toBe(0)

    // Same-route API key rotation lifts credentialExpired and stops idle dsh runtime.
    h.agents.authRequired('deepseek', { credentialExpired: true })
    await writeDshKey(dshDir, 'sk-dsh-2-rotated')
    await h.agents.refreshAccount('deepseek', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.agents.status('deepseek').credentialExpired).toBeUndefined()
    expect(h.agents.status('deepseek').signIn).toBe('signed-in')

    // Removing the DeepSeek key clears the stale account/balance and reverts to unknown (not required).
    await clearDshKey(dshDir)
    await h.agents.refreshAccount('deepseek', { force: true })
    expect(h.agents.status('deepseek').account).toBeNull()
    expect(h.agents.status('deepseek').balance).toBeNull()
    expect(h.agents.status('deepseek').signIn).toBe('unknown')
  })

  it('recycles idle trusted open connection in FolderConnections.authenticate/logout and recycles idle Gemini on forced refresh', async () => {
    const makeConn = () => {
      let resolveClosed!: () => void
      const closed = new Promise<void>((r) => {
        resolveClosed = r
      })
      let closedFlag = false
      const conn = {
        closed,
        get isClosed() {
          return closedFlag
        },
        initialize: async () => ({
          name: 'Gemini',
          version: '0.20.0',
          capabilities: BASE_CAPS,
          authMethods: [],
          raw: {},
        }),
        authenticate: vi.fn(async () => {}),
        logout: vi.fn(async () => {}),
        newSession: vi.fn(async () => ({ sessionId: 's-1', config: [] })),
        closeSession: vi.fn(async () => {}),
        register: vi.fn(),
        close: vi.fn(() => {
          if (!closedFlag) {
            closedFlag = true
            resolveClosed()
          }
        }),
      }
      return conn
    }

    const held = makeConn()
    const opened: ReturnType<typeof makeConn>[] = []
    const fc = new FolderConnections({
      shared: false,
      make: (isHeld) => {
        if (isHeld) return held as unknown as AgentConnection
        const next = makeConn()
        opened.push(next)
        return next as unknown as AgentConnection
      },
    })
    await fc.initialize('0.1.90')
    await fc.newSession('/trusted', { projectTrusted: true })
    expect(opened).toHaveLength(1)
    await fc.closeSession('s-1')

    // Authenticate on held must close the idle open connection without closing held itself.
    await fc.authenticate('oauth')
    expect(opened[0]!.close).toHaveBeenCalledTimes(1)
    expect(held.isClosed).toBe(false)
    expect(fc.isClosed).toBe(false)

    // Next trusted session spawns a fresh open connection.
    await fc.newSession('/trusted', { projectTrusted: true })
    expect(opened).toHaveLength(2)
    await fc.closeSession('s-1')
    await fc.logout()
    expect(opened[1]!.close).toHaveBeenCalledTimes(1)
    expect(held.isClosed).toBe(false)
    fc.close()

    // Plain forced refreshAccount on Gemini recycles idle running process.
    const h = await createCliHarness({ def: GEMINI, version: '0.20.0' })
    track(h.agents)
    await h.agents.ensureReady('gemini')
    expect(h.launches()).toBe(1)
    await h.agents.refreshAccount('gemini', { force: true })
    expect(h.stops()).toBe(1)
  })

  it('clears Pi modelProviders on authRequired and detects provider list changes in accountSnapshot', async () => {
    const h = await createCliHarness({ def: PI, version: '1.8.0' })
    track(h.agents)
    const slot = (h.agents as unknown as { slot(id: string): Slot }).slot('pi')
    slot.modelProviders = [{ id: 'anthropic', models: 3 }]
    const before = accountSnapshot(slot)
    slot.modelProviders = [{ id: 'openai', models: 5 }]
    const after = accountSnapshot(slot)
    expect(accountIdentityChanged(before, after)).toBe(true)

    h.agents.authRequired('pi')
    expect(h.agents.status('pi').signIn).toBe('required')
    expect(h.agents.status('pi').modelProviders).toBeNull()
  })

  it('honors spec.env in ZCodeConnection.readAuthStatus and syncs GLM credentials in list()', async () => {
    const root = await tempFolder('kettu-zcode-specenv-')
    const dataDir = path.join(root, 'isolated-zcode')
    const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
    const credsFile = zcodeCredentialsFile({ [ZCODE_DATA_BASE_DIR_VAR]: dataDir }, root, platform)
    await mkdir(path.dirname(credsFile), { recursive: true })
    await writeFile(
      credsFile,
      JSON.stringify({ 'account-provider:zai:api-key': 'encrypted-test-key' }),
      'utf8',
    )

    const seenAccounts: unknown[] = []
    const conn = new ZCodeConnection({
      def: ZCODE,
      spec: {
        command: '/usr/local/bin/zcode',
        args: [],
        env: { [ZCODE_DATA_BASE_DIR_VAR]: dataDir },
        shell: false,
        display: { command: '/usr/local/bin/zcode', args: [], env: {} },
      },
      env: { HOME: root, USERPROFILE: root },
      home: root,
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      spawn: (() => {
        throw new Error('should not spawn')
      }) as never,
      hooks: {
        account: (acct: unknown) => seenAccounts.push(acct),
        authState: () => {},
        log: () => {},
        ignored: () => {},
      } as never,
    })
    await conn.readAuthStatus()
    expect(seenAccounts.at(-1)).toMatchObject({ kind: 'api_key' })
    conn.close()

    // GLM list() picks up credentials.json without launching a process.
    const glm = await createCliHarness({ def: GLM, version: '1.0.0' })
    track(glm.agents)
    const glmFile = glmCredentialsFile({}, glm.root, glm.platform)
    await writeGlmKey(glmFile, 'sk-glm-list-test')
    await glm.agents.list()
    expect(glm.launches()).toBe(0)
    expect(glm.agents.status('glm').signIn).toBe('signed-in')
    expect(glm.agents.status('glm').account?.kind).toBe('api_key')
  })

  it('builds Hermes watch targets and recycles idle Hermes runtime via HERMES_OPTIONS_FRESHNESS.syncExternal', async () => {
    const targets = hermesConfigWatchTargets({
      env: { HERMES_HOME: '/opt/hermes' },
      home: '/home/dev',
      platform: 'linux',
    })
    expect(targets).toEqual([{ dir: '/opt/hermes', names: ['config.yaml', 'config.yml'] }])
    expect(HERMES_OPTIONS_FRESHNESS.refreshAfterAccountCheck).toBe(true)

    const h = await createCliHarness({ def: HERMES, version: '0.5.0' })
    track(h.agents)
    const hermesDir = path.join(h.root, '.hermes')
    await mkdir(hermesDir, { recursive: true })
    await writeFile(
      path.join(hermesDir, 'config.yaml'),
      'model:\n  default: claude-sonnet-4\n',
      'utf8',
    )
    await h.agents.ensureReady('hermes')
    await h.agents.noteOptionsObserved('hermes')

    // External edit to config.yaml -> syncExternal refreshes options and stops idle hermes process.
    await writeFile(path.join(hermesDir, 'config.yaml'), 'model:\n  default: gpt-5\n', 'utf8')
    const synced = await h.agents.syncExternalConfig('hermes')
    expect(synced).toBe(true)
    expect(h.stops()).toBe(1)
  })

  it('falls back to the alternate Kimi Code region when the preferred region token is expired or 401', async () => {
    const home = await tempFolder('kettu-kimi-dual-')
    const credsDir = path.join(home, '.kimi-code', 'credentials')
    await mkdir(credsDir, { recursive: true })
    const now = Date.now()
    const globalHash = createHash('sha256')
      .update(
        JSON.stringify({
          oauthHost: 'https://auth.kimi.ai',
          baseUrl: 'https://api.kimi.ai/coding/v1',
        }),
      )
      .digest('hex')
      .slice(0, 16)

    // Mainland (preferred default) token is expired, while global token is live.
    await writeFile(
      path.join(credsDir, 'kimi-code.json'),
      JSON.stringify({
        access_token: 'expired-mainland',
        refresh_token: 'refresh-mainland',
        expires_at: Math.floor((now - 60_000) / 1000),
      }),
      'utf8',
    )
    await writeFile(
      path.join(credsDir, `kimi-code-env-${globalHash}.json`),
      JSON.stringify({
        access_token: 'live-global',
        expires_at: Math.floor((now + 3_600_000) / 1000),
      }),
      'utf8',
    )

    const seenUrls: string[] = []
    const usage = await readKimiCodeUsage({
      env: {},
      home,
      platform: 'linux',
      now,
      fetch: (async (input: string | URL | Request) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        seenUrls.push(url)
        return new Response(
          JSON.stringify({
            usages: { limit_5h: { used_ratio: 0.25, reset_time: now + 3_600_000 } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof globalThis.fetch,
    })
    expect(seenUrls).toEqual(['https://api.kimi.ai/coding/v1/usages'])
    expect(usage.limits[0]?.usedPercent).toBe(25)
  })

  it('prioritizes Kiro token matching state.profile and falls back to alternate live token on 401', async () => {
    const dir = await tempFolder('kettu-kiro-dual-')
    const dbPath = path.join(dir, 'data.sqlite3')
    const req = createRequire(import.meta.url)
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite')
    const db = new DatabaseSync(dbPath)
    const now = Date.now()
    const orgArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/ORGPROFILE1'
    db.exec(`
      CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT);
    `)
    db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
      'kirocli:social:token',
      JSON.stringify({
        access_token: 'social-token',
        expires_at: new Date(now + 3_600_000).toISOString(),
        region: 'us-east-1',
      }),
    )
    db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
      'kirocli:odic:token',
      JSON.stringify({
        access_token: 'odic-token',
        expires_at: new Date(now + 3_600_000).toISOString(),
        profile_arn: orgArn,
        region: 'us-east-1',
      }),
    )
    db.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run(
      'api.codewhisperer.profile',
      JSON.stringify({ arn: orgArn }),
    )
    db.close()

    const seenAuth: string[] = []
    const usage = await readKiroUsage({
      env: { KIRO_TEST_DB_PATH: dbPath },
      home: dir,
      platform: 'linux',
      now,
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('authorization') ?? ''
        seenAuth.push(auth)
        // First try (odic matching state.profile) returns 401 -> must fall back to social!
        if (auth === 'Bearer odic-token') {
          return new Response('Unauthorized', { status: 401 })
        }
        return new Response(
          JSON.stringify({
            subscriptionInfo: { subscriptionTitle: 'Kiro Pro' },
            usageBreakdownList: [{ resourceType: 'CREDIT', currentUsage: 20, usageLimit: 100 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof globalThis.fetch,
    })
    expect(seenAuth).toEqual(['Bearer odic-token', 'Bearer social-token'])
    expect(usage.tier).toBe('Kiro Pro')
    expect(usage.limits[0]?.amount).toEqual({ used: 20, total: 100, unit: 'credits' })
  })

  it('handles MiniMax 0.8.x expired OAuth with RenewalDueError and respects 0.8.x anonymous logout over older 0.7.x credentials', async () => {
    const dir = await tempFolder('kettu-minimax-v08-')
    const dataDir = path.join(dir, '.minimax')
    const now = Date.now()
    const authHome = path.resolve(dataDir, 'auth')
    const nsDir = path.join(authHome, 'prod', 'cn', 'mcode-public')
    const runtimeDir = path.join(dataDir, 'cli-auth', 'prod', 'cn')
    await mkdir(nsDir, { recursive: true })
    await mkdir(runtimeDir, { recursive: true })

    // 1. Expired 0.8.x OAuth token with refreshToken throws RenewalDueError instead of sending 401.
    const accountHash = createHash('sha256').update(`${authHome}\0mcode-public`).digest('base64url')
    await writeFile(
      path.join(nsDir, 'auth.json'),
      JSON.stringify({
        schemaVersion: 1,
        records: {
          [`com.minimax.mcode.oauth.prod.cn\0${accountHash}`]: {
            accessToken: 'expired-v08',
            refreshToken: 'refresh-v08',
            expiresAtMs: now - 60_000,
          },
        },
      }),
      'utf8',
    )
    await expect(
      readMiniMaxCodeUsage({
        env: { MINIMAX_DATA_DIR: dataDir },
        home: dir,
        platform: 'linux',
        now,
        fetch: (() => {
          throw new Error('must not call network for expired OAuth token')
        }) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toBeInstanceOf(RenewalDueError)

    // 2. Older 0.7.x local-runtime.auth.json must NOT override newer 0.8.x anonymous auth-state.json.
    const runtimeFile = path.join(runtimeDir, 'local-runtime.auth.json')
    await writeFile(
      runtimeFile,
      JSON.stringify({ auth: { accessToken: 'old-v07-token' }, updatedAtMs: now - 10_000 }),
      'utf8',
    )
    const older = new Date(now - 60_000)
    await utimes(runtimeFile, older, older)
    const stateFile = path.join(nsDir, 'auth-state.json')
    await writeFile(stateFile, JSON.stringify({ status: 'anonymous' }), 'utf8')
    const newer = new Date(now)
    await utimes(stateFile, newer, newer)

    await expect(
      readMiniMaxCodeUsage({
        env: { MINIMAX_DATA_DIR: dataDir },
        home: dir,
        platform: 'linux',
        now,
        fetch: (() => {
          throw new Error('must not use older 0.7.x token after 0.8.x logout')
        }) as unknown as typeof globalThis.fetch,
      }),
    ).rejects.toBeInstanceOf(SignInMissingError)
  })

  it('resets Mistral Vibe limitsUnsupported on version upgrade and signs Auggie out cleanly on 401 or invalid JSON', async () => {
    // 1. Mistral Vibe version upgrade clears limitsUnsupported.
    const mv = await createCliHarness({ def: MISTRAL_VIBE, version: '3.0.0' })
    track(mv.agents)
    const slot = (mv.agents as unknown as { slot(id: string): Slot }).slot('mistral-vibe')
    await mv.agents.ensureReady('mistral-vibe')
    slot.limitsUnsupported = true
    await mv.agents.stop('mistral-vibe')
    mv.setVersion('3.2.0')
    await mv.agents.ensureReady('mistral-vibe')
    expect(slot.limitsUnsupported).toBe(false)

    // 2. Auggie unauthenticated exit throws SignInMissingError, and invalid JSON returns null safely.
    await expect(
      readAuggieAccount('/usr/local/bin/auggie', [], {}, process.cwd(), Date.now(), {
        run: async () => {
          const output = new TextRing(1024)
          output.push('Error: Not logged in. Please sign in.')
          return {
            code: 1,
            signal: null,
            stdout: '',
            output,
            timedOut: false,
            aborted: false,
          }
        },
      }),
    ).rejects.toBeInstanceOf(SignInMissingError)

    const badJson = await readAuggieAccount(
      '/usr/local/bin/auggie',
      [],
      {},
      process.cwd(),
      Date.now(),
      {
        run: async () => ({
          code: 0,
          signal: null,
          stdout: 'not-valid-json',
          output: new TextRing(1024),
          timedOut: false,
          aborted: false,
        }),
      },
    )
    expect(badJson).toBeNull()

    // 3. Through AgentManager.refreshLimits, Auggie unauthenticated exit marks signIn = required.
    const auggie = await createCliHarness({
      def: AUGGIE,
      version: '0.37.0',
      runProgram: async () => ({
        code: 1,
        signal: null,
        stdout: 'Unauthorized: not authenticated',
        output: new TextRing(1024),
        timedOut: false,
        aborted: false,
      }),
    })
    track(auggie.agents)
    await auggie.agents.refreshLimits('auggie', { force: true })
    expect(auggie.agents.status('auggie').signIn).toBe('required')
  })
})
