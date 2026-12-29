// Shared auth/limits refresh foundation tests: credentialExpired recovery across harnesses,
// cross-account & mode-switch limit/balance isolation, standalone CLI probe avoidance of cold
// ACP spawns, bounded auth/hidden-session timeouts without lease leaks, and Cursor Keychain reset.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { CLINE } from '../agents/cline'
import { CURSOR } from '../agents/cursor'
import { GEMINI } from '../agents/gemini'
import { GLM } from '../agents/glm'
import { KIMI } from '../agents/kimi'
import { MISTRAL_VIBE } from '../agents/mistral-vibe'
import type { AgentDefinition } from '../catalog'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type ConnectionHooks,
} from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { glmCredentialsFile, hashGlmCredential, writeGlmKey } from '../glm/credentials'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { readClineUsage } from '../vendor-usage/cline'
import { parseCopilotAuth, parseCopilotQuota } from '../vendor-usage/copilot'
import { forgetKeychainRefusal, KeychainRefused, readCursorUsage } from '../vendor-usage/cursor'
import { parseJunieUsage } from '../vendor-usage/junie'
import { parseQoderStatusJson } from '../vendor-usage/qoder'
import { isAccountIdentitySwitch, withOperationTimeout } from './auth-refresh'
import { hiddenSessionCount, runInHiddenSession } from './hidden-activity'
import { clearUnverifiableSignInRequired } from './prepare-remove'
import type { AgentRuntime } from './deps'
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

async function createAgentHarness(options: {
  def: AgentDefinition
  version: string
  protocolKey?: 'acp' | 'acp-folders' | 'cline-sdk'
  timings?: Partial<{ accountReadMs: number; limitsMs: number; optionsMs: number }>
  fetch?: typeof globalThis.fetch
  createConnection: (hooks: ConnectionHooks, launchIndex: number) => AgentConnection
}) {
  const root = await tempFolder(`kettu-auth-refresh-${options.def.id}-`)
  const platform: Platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const settings = makeSettings({ [options.def.id]: { enabled: true } })
  const env = new EnvironmentService({
    platform,
    nodeRuntime,
    baseEnv: { PATH: '', HOME: root, USERPROFILE: root },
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
  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, ctx) => options.createConnection(ctx.hooks, launches),
  }

  const agents = new AgentManager({
    catalog: [options.def],
    platform,
    nodeRuntime,
    appVersion: '0.1.90',
    homeDir: root,
    env,
    diagnostics: new Diagnostics(),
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
        display: { command: options.def.id, args: [], env: {} },
      },
      adapter: null,
      cli: {
        path: `/usr/local/bin/${options.def.id}`,
        version: options.version,
        variable: null,
        problem: null,
      },
    }),
    launcher: {
      launch: () => {
        launches++
        let resolveExit!: (info: { code: number | null; signal: null }) => void
        let exitedFlag = false
        const exited = new Promise<{ code: number | null; signal: null }>((resolve) => {
          resolveExit = resolve
        })
        const finish = () => {
          if (exitedFlag) return
          exitedFlag = true
          resolveExit({ code: 0, signal: null })
        }
        return {
          transport: { kind: 'stdio', stdin: null, stdout: null } as never,
          pid: 5000 + launches,
          startedAt: Date.now(),
          exited,
          get hasExited() {
            return exitedFlag
          },
          stop: async () => {
            stops++
            finish()
            return exited
          },
          kill: async () => finish(),
        }
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: {
      acp: driver,
      'acp-folders': driver,
      'acp-providers': driver,
      'cline-sdk': driver,
      ...(options.protocolKey ? { [options.protocolKey]: driver } : {}),
    },
    probeCli: async () => ({ version: options.version }),
    ...(options.timings ? { timings: options.timings } : {}),
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  return { agents, root, platform, launches: () => launches, stops: () => stops }
}

describe('Batch 1 shared auth & limits refresh helpers', () => {
  const managers: AgentManager[] = []
  afterEach(async () => {
    forgetKeychainRefusal()
    while (managers.length > 0) {
      await managers.pop()!.stopAll()
    }
  })

  it('bounds hanging operations with withOperationTimeout without unhandled rejections', async () => {
    let rejectLate!: (err: Error) => void
    const hanging = new Promise<string>((_resolve, reject) => {
      rejectLate = reject
    })
    await expect(withOperationTimeout(hanging, 25, 'timed out')).rejects.toThrow('timed out')
    // Late rejection after timeout must be safely swallowed.
    rejectLate(new Error('late failure'))
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  it('detects cross-kind and cross-identity account switches accurately', () => {
    const acctA: AgentAccount = {
      kind: 'account',
      label: 'Pro',
      email: 'a@example.com',
      id: 'id-a',
    }
    const acctB: AgentAccount = {
      kind: 'account',
      label: 'Pro',
      email: 'b@example.com',
      id: 'id-b',
    }
    const apiKey: AgentAccount = { kind: 'api_key', label: 'API key', email: null }
    const extAlice: AgentAccount = { kind: 'external', label: 'GitHub CLI · @alice', email: null }
    const extBob: AgentAccount = { kind: 'external', label: 'GitHub CLI · @bob', email: null }
    const none: AgentAccount = { kind: 'none', label: '', email: null }

    expect(isAccountIdentitySwitch(null, acctA)).toBe(false)
    expect(isAccountIdentitySwitch(none, acctA)).toBe(false)
    expect(isAccountIdentitySwitch(acctA, acctA)).toBe(false)
    expect(isAccountIdentitySwitch(acctA, acctB)).toBe(true)
    expect(isAccountIdentitySwitch(acctA, apiKey)).toBe(true)
    expect(isAccountIdentitySwitch(extAlice, extBob)).toBe(true)
  })

  it('produces stable account IDs and authoritativeEmpty flags for Cline, Copilot, Qoder, and Junie', async () => {
    const home = await tempFolder('kettu-cline-id-')
    const providersPath = path.join(home, '.cline', 'data', 'settings', 'providers.json')
    await mkdir(path.dirname(providersPath), { recursive: true })
    await writeFile(
      providersPath,
      JSON.stringify({
        providers: {
          cline: {
            settings: {
              auth: { accessToken: 'tok-1', expiresAt: Date.now() + 60_000 },
            },
          },
        },
      }),
      'utf8',
    )
    const clineUsage = await readClineUsage({
      env: {},
      home,
      platform: 'darwin',
      now: Date.now(),
      fetch: async (input) => {
        const url = String(input)
        if (url.endsWith('/users/me')) {
          return new Response(JSON.stringify({ success: true, data: { id: 'usr_123' } }))
        }
        if (url.endsWith('/balance')) {
          return new Response(JSON.stringify({ success: true, data: { balance: 5_000_000 } }))
        }
        return new Response(JSON.stringify({}), { status: 404 })
      },
    })
    expect(clineUsage.accountId).toMatch(/^[a-f0-9]{64}$/)
    expect(clineUsage.limits).toEqual([])
    expect(clineUsage.balances).toEqual([{ label: 'Prepaid balance', amount: 5, currency: 'USD' }])

    const copilotAlice = parseCopilotAuth({
      authInfo: { type: 'oauth', copilotUser: { login: 'alice', copilot_plan: 'individual' } },
    })
    const copilotBob = parseCopilotAuth({
      authInfo: { type: 'oauth', copilotUser: { login: 'bob', copilot_plan: 'enterprise' } },
    })
    expect(copilotAlice?.account?.id).toMatch(/^[a-f0-9]{64}$/)
    expect(copilotBob?.account?.id).toMatch(/^[a-f0-9]{64}$/)
    expect(copilotAlice?.account?.id).not.toBe(copilotBob?.account?.id)

    const unlimited = parseCopilotQuota(
      { quotaSnapshots: { premium_interactions: { isUnlimitedEntitlement: true } } },
      Date.now(),
    )
    expect(unlimited).toEqual({ limits: [], balances: [], authoritativeEmpty: true })

    const qoderUser = parseQoderStatusJson({ logged_in: true, username: 'dev_alice', plan: 'pro' })
    expect(qoderUser?.account?.id).toMatch(/^[a-f0-9]{64}$/)

    const junieEmpty = parseJunieUsage('Session usage\nModel provider API key\n', Date.now())
    expect(junieEmpty).toEqual({ limits: [], balances: [], authoritativeEmpty: true })
  })

  it('recovers from credentialExpired on checkSignIn for non-limits harnesses (Gemini) and recycles stale idle process', async () => {
    let allowSession = false
    const h = await createAgentHarness({
      def: GEMINI,
      version: '0.28.0',
      protocolKey: 'acp-folders',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Gemini',
            version: '0.28.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          newSession: async () => {
            if (!allowSession) throw new AgentRequestError('auth_required', '401 expired')
            return { sessionId: 's1', config: [] }
          },
          closeSession: async () => {},
          removeHidden: async () => {},
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)

    // Initial launch & sign-in, then hit 401 -> credentialExpired = true
    allowSession = true
    await h.agents.ensureReady('gemini')
    h.agents.signedIn('gemini', { verified: true })
    expect(h.agents.status('gemini').signIn).toBe('signed-in')

    h.agents.authRequired('gemini', { credentialExpired: true })
    expect(h.agents.status('gemini').signIn).toBe('required')
    expect(h.agents.status('gemini').credentialExpired).toBe(true)

    // While still invalid on server, forced refresh stays required + expired
    allowSession = false
    await h.agents.refreshAccount('gemini', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.launches()).toBe(2)
    expect(h.agents.status('gemini').signIn).toBe('required')
    expect(h.agents.status('gemini').credentialExpired).toBe(true)

    // External re-login succeeds -> forced refresh recycles idle process and clears credentialExpired
    allowSession = true
    await h.agents.refreshAccount('gemini', { force: true })
    expect(h.stops()).toBe(2)
    expect(h.launches()).toBe(3)
    expect(h.agents.status('gemini').signIn).toBe('signed-in')
    expect(h.agents.status('gemini').credentialExpired).toBeUndefined()
  })

  it('verifies expired stored-sign-in harnesses (Kimi) against vendor API on plain forced refreshAccount', async () => {
    let apiValid = false
    const h = await createAgentHarness({
      def: KIMI,
      version: '2.6.2',
      fetch: async () => {
        if (!apiValid)
          return new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401 })
        return new Response(
          JSON.stringify({
            usage: { limit: '100', used: '20', remaining: '80', resetTime: '2027-01-01T00:00:00Z' },
          }),
          { status: 200 },
        )
      },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Kimi',
            version: '2.6.2',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          newSession: async () => ({ sessionId: 's1', config: [] }),
          closeSession: async () => {},
          removeHidden: async () => {},
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)

    const credPath = path.join(h.root, '.kimi-code', 'credentials', 'kimi-code.json')
    await mkdir(path.dirname(credPath), { recursive: true })
    await writeFile(
      credPath,
      JSON.stringify({ access_token: 'tok-kimi', expires_at: Date.now() / 1000 + 3600 }),
      'utf8',
    )

    h.agents.authRequired('kimi', { credentialExpired: true })
    expect(h.agents.status('kimi').signIn).toBe('required')
    expect(h.agents.status('kimi').credentialExpired).toBe(true)

    // Still 401 at vendor -> remains required + expired
    await h.agents.refreshAccount('kimi', { force: true })
    expect(h.agents.status('kimi').signIn).toBe('required')
    expect(h.agents.status('kimi').credentialExpired).toBe(true)

    // External token renewed -> plain forced refreshAccount (no afterSignIn) calls vendor API & heals
    apiValid = true
    await h.agents.refreshAccount('kimi', { force: true })
    expect(h.agents.status('kimi').signIn).toBe('signed-in')
    expect(h.agents.status('kimi').credentialExpired).toBeUndefined()
    expect(h.agents.status('kimi').limits[0]?.usedPercent).toBe(20)
  })

  it('recycles idle GLM process and clears credentialExpired when API key rotates externally', async () => {
    const h = await createAgentHarness({
      def: GLM,
      version: '1.0.0',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'GLM',
            version: '1.0.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)

    const credFile = glmCredentialsFile(
      { XDG_CONFIG_HOME: path.join(h.root, '.config') },
      h.root,
      h.platform,
    )
    await writeGlmKey(credFile, 'sk-key-one')
    // Align agentEnv XDG_CONFIG_HOME by writing to default home/.config path too
    const defaultFile = glmCredentialsFile({}, h.root, h.platform)
    await writeGlmKey(defaultFile, 'sk-key-one')

    await h.agents.refreshAccount('glm')
    await h.agents.ensureReady('glm')
    expect(h.launches()).toBe(1)

    // 401 marks credentialExpired; unchanged key stays required
    h.agents.authRequired('glm', { credentialExpired: true })
    await h.agents.refreshAccount('glm', { force: true })
    expect(h.stops()).toBe(0)
    expect(h.agents.status('glm').signIn).toBe('required')

    // Replacing key in credentials.json changes hash -> stops idle process & heals sign-in
    const hash1 = await hashGlmCredential({ env: {}, home: h.root, platform: h.platform })
    await writeGlmKey(defaultFile, 'sk-key-two')
    const hash2 = await hashGlmCredential({ env: {}, home: h.root, platform: h.platform })
    expect(hash1).not.toBe(hash2)

    await h.agents.refreshAccount('glm', { force: true })
    expect(h.stops()).toBe(1)
    expect(h.agents.status('glm').signIn).toBe('signed-in')
    expect(h.agents.status('glm').credentialExpired).toBeUndefined()
  })

  it('drops stale limits and balances on authoritativeEmpty, balance-only switch, Cline API-key switch, and signedOut', async () => {
    let clineMode: 'oauth' | 'api_key' = 'oauth'
    const h = await createAgentHarness({
      def: CLINE,
      version: '3.0.74',
      protocolKey: 'cline-sdk',
      createConnection: (hooks) =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => {
            hooks.account(
              clineMode === 'oauth'
                ? { kind: 'account', label: 'Cline', email: null }
                : { kind: 'api_key', label: 'Anthropic', email: null },
            )
            return {
              name: 'Cline',
              version: '3.0.74',
              capabilities: { ...BASE_CAPS, authStatus: true },
              authMethods: [],
              raw: {},
            }
          },
          readAuthStatus: async () => {
            hooks.account(
              clineMode === 'oauth'
                ? { kind: 'account', label: 'Cline', email: null }
                : { kind: 'api_key', label: 'Anthropic', email: null },
            )
          },
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)

    const internal = h.agents as unknown as {
      slots: Map<string, Slot>
      usageLimits: {
        applyVendorUsage: (slot: Slot, usage: Record<string, unknown>, now: number) => void
        signedOut: (slot: Slot) => void
      }
    }
    const slot = internal.slots.get('cline')!
    const now = Date.now()
    const monthly: PlanLimit = {
      window: 'monthly',
      label: 'Monthly',
      usedPercent: 45,
      resetsAt: now + 3_600_000,
      state: 'ok',
      observedAt: now,
    }

    // 1. Account A with both monthly window & prepaid balance
    internal.usageLimits.applyVendorUsage(
      slot,
      {
        accountId: 'hash-a',
        limits: [monthly],
        balances: [{ label: 'Prepaid balance', amount: 12.5, currency: 'USD' }],
      },
      now,
    )
    expect(h.agents.status('cline').limits).toHaveLength(1)
    expect(h.agents.status('cline').balances).toHaveLength(1)

    // 2. Balance-only snapshot drops old monthly window while updating balance
    internal.usageLimits.applyVendorUsage(
      slot,
      {
        accountId: 'hash-a',
        limits: [],
        balances: [{ label: 'Prepaid balance', amount: 8, currency: 'USD' }],
      },
      now + 1000,
    )
    expect(h.agents.status('cline').limits).toEqual([])
    expect(h.agents.status('cline').balances).toEqual([
      { label: 'Prepaid balance', amount: 8, currency: 'USD' },
    ])

    // 3. Authoritative empty snapshot drops both limits and balances
    internal.usageLimits.applyVendorUsage(
      slot,
      {
        accountId: 'hash-a',
        limits: [monthly],
        balances: [{ label: 'Bal', amount: 5, currency: 'USD' }],
      },
      now + 2000,
    )
    internal.usageLimits.applyVendorUsage(
      slot,
      { accountId: 'hash-a', limits: [], balances: [], authoritativeEmpty: true },
      now + 3000,
    )
    expect(h.agents.status('cline').limits).toEqual([])
    expect(h.agents.status('cline').balances).toBeUndefined()

    // 4. Switching Cline OAuth -> API key clears balances too
    await h.agents.ensureReady('cline')
    internal.usageLimits.applyVendorUsage(
      slot,
      {
        accountId: 'hash-a',
        limits: [monthly],
        balances: [{ label: 'Prepaid', amount: 20, currency: 'USD' }],
      },
      now + 4000,
    )
    clineMode = 'api_key'
    await h.agents.refreshAccount('cline', { force: true })
    expect(h.agents.status('cline').account?.kind).toBe('api_key')
    expect(h.agents.status('cline').limits).toEqual([])
    expect(h.agents.status('cline').balances).toBeUndefined()

    // 5. signedOut bumps accountEpoch, clears limitsOwner, limitsError, and limitsUnsupported
    const epochBefore = slot.accountEpoch
    slot.limitsError = 'old error'
    slot.limitsUnsupported = true
    internal.usageLimits.signedOut(slot)
    expect(slot.accountEpoch).toBe(epochBefore + 1)
    expect(slot.limitsOwner).toBeNull()
    expect(slot.limitsError).toBeNull()
    expect(slot.limitsUnsupported).toBe(false)
    expect(slot.limitsPending).toBe(false)
  })

  it('bounds hanging readAuthStatus in runRefreshAccount and releases hidden session lease on mistral-vibe timeout', async () => {
    const closedSessions: string[] = []
    let authStatusCalls = 0
    const h = await createAgentHarness({
      def: MISTRAL_VIBE,
      version: '3.2.0',
      timings: { accountReadMs: 40 },
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Mistral Vibe',
            version: '3.2.0',
            capabilities: { ...BASE_CAPS, authStatus: true },
            authMethods: [],
            raw: {},
          }),
          readAuthStatus: () => {
            authStatusCalls++
            if (authStatusCalls === 1) return Promise.resolve()
            return new Promise<void>(() => {})
          },
          newSession: async () => ({ sessionId: 'hid-1', config: [] }),
          closeSession: async (id: string) => {
            closedSessions.push(id)
          },
          request: () => new Promise<unknown>(() => {}),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)

    const runtime = await h.agents.ensureReady('mistral-vibe')
    const slot = (h.agents as unknown as { slots: Map<string, Slot> }).slots.get('mistral-vibe')!

    // Hanging `_account/read` times out via runInHiddenSession and releases hidden session lease
    await expect(
      runInHiddenSession(
        runtime as AgentRuntime,
        h.root,
        'limits',
        (sessionId) => runtime.connection.request!('_account/read', { sessionId }),
        40,
      ),
    ).rejects.toThrow(/timed out/i)
    expect(hiddenSessionCount(slot)).toBe(0)
    expect(closedSessions).toEqual(['hid-1'])

    // Hanging `readAuthStatus` inside refreshAccount completes promptly instead of hanging forever
    const start = Date.now()
    await h.agents.refreshAccount('mistral-vibe', { force: true }).catch(() => {})
    expect(Date.now() - start).toBeLessThan(2_000)
  })

  it('clears Cursor keychain refusal backoff on forced refreshAccount/refreshLimits and clears credentialExpired on clearUnverifiableSignInRequired', async () => {
    const place = {
      env: {},
      home: await tempFolder('kettu-cursor-keychain-'),
      platform: 'darwin' as const,
      now: Date.now(),
      fetch: async () => new Response('{}'),
      keychain: vi.fn().mockResolvedValue({ refused: true }),
    }
    await expect(readCursorUsage(place)).rejects.toThrow(KeychainRefused)
    expect(place.keychain).toHaveBeenCalledTimes(1)
    // Within 10-minute backoff, keychain is not queried again.
    await expect(readCursorUsage(place)).rejects.toThrow(KeychainRefused)
    expect(place.keychain).toHaveBeenCalledTimes(1)

    // Forced refreshLimits on Cursor resets the keychain refusal so the next read asks again.
    const h = await createAgentHarness({
      def: CURSOR,
      version: '1.0.0',
      createConnection: () =>
        ({
          closed: new Promise<void>(() => {}),
          isClosed: false,
          initialize: async () => ({
            name: 'Cursor',
            version: '1.0.0',
            capabilities: BASE_CAPS,
            authMethods: [],
            raw: {},
          }),
          authenticate: async () => {},
          logout: async () => {},
          close: () => {},
        }) as unknown as AgentConnection,
    })
    managers.push(h.agents)
    await h.agents.refreshLimits('cursor', { force: true }).catch(() => {})
    await expect(readCursorUsage(place)).rejects.toThrow(KeychainRefused)
    expect(place.keychain).toHaveBeenCalledTimes(2)

    // clearUnverifiableSignInRequired also resets credentialExpired.
    const slot = (h.agents as unknown as { slots: Map<string, Slot> }).slots.get('cursor')!
    slot.signIn = 'required'
    slot.credentialExpired = true
    expect(clearUnverifiableSignInRequired(slot)).toBe(true)
    expect(slot.signIn).toBe('unknown')
    expect(slot.credentialExpired).toBe(false)
  })
})
