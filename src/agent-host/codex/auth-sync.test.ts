// External Codex auth.json / config.toml sync: semantic local credential detection, automatic
// stale app-server recycling on manual refresh / cooldown / background watch / startup restore,
// busy-turn deferral, and skipping redundant refreshToken probes on freshly started runtimes.

import { mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { CODEX } from '../agents/codex'
import { configFolders } from '../catalog'
import { Diagnostics } from '../diagnostics'
import { EnvironmentService } from '../shell-env'
import { FakeAppServer } from '../testing/fake-app-server'
import { tempFolder } from '../testing/temp'
import { readCodexAccountId } from '../vendor-usage/codex'
import { CODEX_DRIVER } from './driver'
import { readCodexLocalAuth } from './originator'

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function chatGptAuthJson(opts: {
  email: string
  workspace: string
  planType: string
  sub?: string
  accessToken?: string
  refreshToken?: string
  authMode?: string
  apiKey?: string | null
}): string {
  const idToken = fakeJwt({
    email: opts.email,
    sub: opts.sub ?? `user-${opts.email.toLowerCase()}`,
    'https://api.openai.com/auth': {
      chatgpt_account_id: opts.workspace,
      chatgpt_plan_type: opts.planType,
      chatgpt_user_id: opts.sub ?? `user-${opts.email.toLowerCase()}`,
    },
  })
  const accessToken =
    opts.accessToken ??
    fakeJwt({
      sub: opts.sub ?? `user-${opts.email}`,
      'https://api.openai.com/auth': {
        chatgpt_account_id: opts.workspace,
        chatgpt_plan_type: opts.planType,
      },
    })
  return JSON.stringify(
    {
      ...(opts.authMode !== undefined ? { auth_mode: opts.authMode } : { auth_mode: 'chatgpt' }),
      OPENAI_API_KEY: opts.apiKey ?? null,
      tokens: {
        id_token: idToken,
        access_token: accessToken,
        refresh_token: opts.refreshToken ?? 'rt-default',
        account_id: opts.workspace,
      },
      last_refresh: new Date().toISOString(),
    },
    null,
    2,
  )
}

function apiKeyAuthJson(
  apiKey: string,
  opts?: { omitAuthMode?: boolean; withTokens?: boolean },
): string {
  return JSON.stringify(
    {
      ...(opts?.omitAuthMode ? {} : { auth_mode: 'apikey' }),
      OPENAI_API_KEY: apiKey,
      ...(opts?.withTokens
        ? {
            tokens: {
              id_token: fakeJwt({
                email: 'ignored@example.com',
                'https://api.openai.com/auth': {
                  chatgpt_account_id: 'ws-ignored',
                  chatgpt_plan_type: 'plus',
                },
              }),
              access_token: 'tok',
              account_id: 'ws-ignored',
            },
          }
        : {}),
    },
    null,
    2,
  )
}

function makeSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { codex: { enabled: true } },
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

describe('readCodexLocalAuth', () => {
  it('parses ChatGPT JWTs, matches readCodexAccountId, ignores same-account token rotation, and distinguishes workspaces', async () => {
    const dir = await tempFolder('kettu-codex-local-auth-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const env = { CODEX_HOME: dir }

    // Missing file
    const missing = await readCodexLocalAuth(env, { platform })
    expect(missing).toMatchObject({ status: 'missing', authKey: 'missing', account: null })

    // Malformed mid-write JSON fails safe with null authKey
    await writeFile(path.join(dir, 'auth.json'), '{"auth_mode": "chat', 'utf8')
    const invalid = await readCodexLocalAuth(env, { platform })
    expect(invalid).toMatchObject({ status: 'invalid', authKey: null, account: null })

    // Empty JSON
    await writeFile(path.join(dir, 'auth.json'), '{}', 'utf8')
    const empty = await readCodexLocalAuth(env, { platform })
    expect(empty).toMatchObject({ status: 'empty', authKey: 'empty', account: null })

    // ChatGPT Account A (workspace 1)
    await writeFile(
      path.join(dir, 'auth.json'),
      chatGptAuthJson({
        email: 'Alice@Example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-a', jti: 'tok-1' }),
        refreshToken: 'rt-1',
      }),
      'utf8',
    )
    const acctA1 = await readCodexLocalAuth(env, { platform })
    const expectedId = await readCodexAccountId(dir, 'Alice@Example.com')
    expect(acctA1.status).toBe('chatgpt')
    expect(acctA1.account).toEqual({
      kind: 'account',
      label: 'ChatGPT Plus',
      email: 'Alice@Example.com',
      id: expectedId,
    })

    // Same-account OAuth token rotation keeps authKey stable while updating credentialHash
    await writeFile(
      path.join(dir, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'pro',
        accessToken: fakeJwt({ sub: 'user-a', jti: 'tok-2' }),
        refreshToken: 'rt-2',
      }),
      'utf8',
    )
    const acctA2 = await readCodexLocalAuth(env, { platform })
    expect(acctA2.authKey).toBe(acctA1.authKey)
    expect(acctA2.credentialHash).not.toBe(acctA1.credentialHash)
    expect(acctA2.account?.id).toBe(expectedId)

    // Same email, different workspace changes both authKey and account.id
    await writeFile(
      path.join(dir, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-2',
        planType: 'team',
      }),
      'utf8',
    )
    const acctAWorkspace2 = await readCodexLocalAuth(env, { platform })
    expect(acctAWorkspace2.authKey).not.toBe(acctA1.authKey)
    expect(acctAWorkspace2.account?.id).not.toBe(expectedId)
    expect(acctAWorkspace2.account?.label).toBe('ChatGPT Business')
  })

  it('respects API key precedence and non-file credential store configuration', async () => {
    const dir = await tempFolder('kettu-codex-local-auth-mode-')
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const env = { CODEX_HOME: dir }

    // Legacy auth.json without auth_mode prefers OPENAI_API_KEY over tokens
    await writeFile(
      path.join(dir, 'auth.json'),
      apiKeyAuthJson('sk-legacy-1', { omitAuthMode: true, withTokens: true }),
      'utf8',
    )
    const legacy = await readCodexLocalAuth(env, { platform })
    expect(legacy.status).toBe('api_key')
    expect(legacy.account).toMatchObject({ kind: 'api_key', email: null })

    // Different API key yields a different authKey
    await writeFile(path.join(dir, 'auth.json'), apiKeyAuthJson('sk-legacy-2'), 'utf8')
    const key2 = await readCodexLocalAuth(env, { platform })
    expect(key2.authKey).not.toBe(legacy.authKey)

    // Non-file credential store ignores stale auth.json on disk
    await writeFile(
      path.join(dir, 'config.toml'),
      'cli_auth_credentials_store = "keyring"\n',
      'utf8',
    )
    const keyring = await readCodexLocalAuth(env, { platform })
    expect(keyring).toMatchObject({
      status: 'missing',
      authKey: 'store:keyring',
      account: null,
      nonFileStore: true,
    })
  })
})

interface DiskBackedHarness {
  dir: string
  codexHome: string
  agents: AgentManager
  counts: {
    launches: number
    accountReads: number
    refreshTokenFlags: boolean[]
    rateLimitReads: number
    liveSessions: number
    busySessions: number
  }
  limitsByEmail: Map<string, number>
  setActiveServerAccount?: () => void
}

async function createDiskBackedCodexHarness(options?: {
  limitsMs?: number
}): Promise<DiskBackedHarness> {
  const dir = await tempFolder('kettu-codex-auth-sync-')
  const codexHome = path.join(dir, '.codex')
  await mkdir(codexHome, { recursive: true })
  const platform = process.platform === 'win32' ? 'win32' : process.platform

  const counts = {
    launches: 0,
    accountReads: 0,
    refreshTokenFlags: [] as boolean[],
    rateLimitReads: 0,
    liveSessions: 0,
    busySessions: 0,
  }
  const limitsByEmail = new Map<string, number>([
    ['alice@example.com', 15],
    ['bob@example.com', 72],
    ['alice@example.com|ws-2', 44],
  ])

  const settings = makeSettings()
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

  // Models real `codex app-server`: reads auth.json & config.toml ONLY once at process startup.
  const spawnServer = async (): Promise<FakeAppServer> => {
    const startupAuth = await readCodexLocalAuth({ CODEX_HOME: codexHome }, { platform })
    const server = new FakeAppServer()
    server.on('account/read', (params) => {
      counts.accountReads++
      const refresh = Boolean((params as { refreshToken?: boolean } | undefined)?.refreshToken)
      counts.refreshTokenFlags.push(refresh)
      if (startupAuth.status === 'chatgpt' && startupAuth.account?.kind === 'account') {
        const plan = startupAuth.account.label.replace(/^ChatGPT\s*/i, '').toLowerCase() || 'plus'
        return {
          account: {
            type: 'chatgpt',
            email: startupAuth.account.email ?? 'unknown@example.com',
            planType: plan === 'business' ? 'team' : plan === 'pro 200' ? 'pro' : plan,
          },
          requiresOpenaiAuth: true,
        }
      }
      if (startupAuth.status === 'api_key') {
        return { account: { type: 'apiKey' }, requiresOpenaiAuth: true }
      }
      return { account: null, requiresOpenaiAuth: true }
    })
    server.on('account/rateLimits/read', () => {
      counts.rateLimitReads++
      if (startupAuth.status !== 'chatgpt' || startupAuth.account?.kind !== 'account') {
        throw new Error('ChatGPT authentication required to read rate limits')
      }
      const email = startupAuth.account.email?.toLowerCase() ?? ''
      const ws2Key = `${email}|ws-2`
      const used =
        startupAuth.account.label === 'ChatGPT Business' && limitsByEmail.has(ws2Key)
          ? limitsByEmail.get(ws2Key)!
          : (limitsByEmail.get(email) ?? 25)
      return {
        rateLimits: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: used, windowDurationMins: 300, resetsAt: 2_000_000_000 },
          secondary: {
            usedPercent: Math.round(used / 2),
            windowDurationMins: 10080,
            resetsAt: 2_000_500_000,
          },
        },
        rateLimitsByLimitId: null,
      }
    })
    return server
  }

  const agents = new AgentManager({
    catalog: [CODEX],
    platform,
    nodeRuntime: { command: process.execPath, env: {} },
    appVersion: '0.1.90',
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
      cli: { path: '/usr/local/bin/codex', version: '0.179.0', variable: null, problem: null },
    }),
    launcher: {
      launchAsync: async () => {
        counts.launches++
        const server = await spawnServer()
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
          pid: 4000 + counts.launches,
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
      launch: () => {
        throw new Error('expected launchAsync')
      },
    },
    settings: () => settings,
    reportsDir: path.join(dir, 'reports'),
    adaptersDir: dir,
    drivers: { 'codex-app-server': CODEX_DRIVER },
    probeCli: async () => ({ version: '0.179.0' }),
    timings: { limitsMs: options?.limitsMs ?? 60_000 },
    status: () => {},
    processes: () => {},
    authCommands: () => {},
  })

  agents.hooks = {
    liveSessions: () => counts.liveSessions,
    activeSessions: () => counts.busySessions,
    busySessions: () => counts.busySessions,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {},
    dropPrepared: async () => {
      if (counts.busySessions === 0) counts.liveSessions = 0
    },
    optionsKnown: () => false,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  return { dir, codexHome, agents, counts, limitsByEmail }
}

describe('AgentManager Codex external auth & config synchronization', () => {
  const managers: AgentManager[] = []
  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stopAll()
    }
  })

  it('restarts stale app-server on manual refresh after external account switch without afterSignIn, and ignores same-account token rotation', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    // 1. Start on Account A (Alice)
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-alice', jti: 'tok-1' }),
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codex')
    expect(h.counts.launches).toBe(1)
    expect(h.agents.status('codex').account).toMatchObject({
      kind: 'account',
      email: 'alice@example.com',
      label: 'ChatGPT Plus',
    })
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)

    // 2. Normal same-account OAuth token rotation does NOT restart app-server
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-alice', jti: 'tok-2' }),
        refreshToken: 'rt-rotated',
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codex', { force: true })
    expect(h.counts.launches).toBe(1)
    expect(h.agents.status('codex').account?.email).toBe('alice@example.com')

    // 3. External tool rewrites auth.json to Account B (Bob); plain manual refresh (afterSignIn: false)
    // must recycle the stale app-server, replace account & limits, and avoid duplicate refreshToken: true.
    h.counts.refreshTokenFlags.length = 0
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'bob@example.com',
        workspace: 'ws-bob',
        planType: 'pro',
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codex', { force: true })
    expect(h.counts.launches).toBe(2)
    expect(h.counts.refreshTokenFlags).toEqual([false])
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'signed-in',
      account: { kind: 'account', email: 'bob@example.com', label: 'ChatGPT Pro 200' },
    })
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(72)

    // 4. External logout (deleting auth.json) restarts app-server on manual refresh and reports signed-out.
    await rm(path.join(h.codexHome, 'auth.json'))
    await h.agents.refreshAccount('codex', { force: true })
    expect(h.counts.launches).toBe(3)
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'required',
      account: { kind: 'none', email: null },
      limits: [],
    })
  })

  it('breaks limits cooldown on external account or workspace switch and skips duplicate refreshToken on cold start', async () => {
    const h = await createDiskBackedCodexHarness({ limitsMs: 60_000 })
    managers.push(h.agents)

    // Cold-start forced limits refresh should only perform initial account/read (refreshToken: false)
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'alice@example.com', workspace: 'ws-1', planType: 'plus' }),
      'utf8',
    )
    await h.agents.refreshLimits('codex', { force: true })
    expect(h.counts.launches).toBe(1)
    expect(h.counts.refreshTokenFlags).toEqual([false])
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)

    // Within 60s cooldown, non-forced refreshLimits stays cached when auth.json is unchanged
    await h.agents.refreshLimits('codex')
    expect(h.counts.rateLimitReads).toBe(1)

    // Switch same email to another workspace (ws-2): non-forced refreshLimits breaks cooldown immediately
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'alice@example.com', workspace: 'ws-2', planType: 'team' }),
      'utf8',
    )
    await h.agents.refreshLimits('codex')
    expect(h.counts.launches).toBe(2)
    expect(h.counts.rateLimitReads).toBe(2)
    expect(h.agents.status('codex').account?.label).toBe('ChatGPT Business')
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(44)
  })

  it('syncs restored stale account immediately in list() after an offline external switch', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    // Persisted agents.json still holds Alice + Alice's old limits
    h.agents.restore({
      version: 1,
      agents: {
        codex: {
          account: { kind: 'account', label: 'ChatGPT Plus', email: 'alice@example.com' },
          limits: [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 99,
              resetsAt: 2_000_000_000_000,
              state: 'ok',
              observedAt: Date.now(),
            },
          ],
        },
      },
    })

    // While Kettu was closed, external tool switched auth.json to Bob
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'bob@example.com', workspace: 'ws-bob', planType: 'pro' }),
      'utf8',
    )
    const listed = await h.agents.list()
    const codexStatus = listed.find((item) => item.id === 'codex')
    expect(codexStatus?.account).toMatchObject({
      kind: 'account',
      email: 'bob@example.com',
      label: 'ChatGPT Pro 200',
    })
    // Stale Alice 99% limit is dropped immediately and replaced once Bob's read completes
    expect(codexStatus?.limits.some((l) => l.usedPercent === 99)).toBe(false)
    await expect.poll(() => h.agents.status('codex').limits[0]?.usedPercent).toBe(72)
  })

  it('handles round-trip switches between ChatGPT, custom gateway, and API key', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'alice@example.com', workspace: 'ws-1', planType: 'plus' }),
      'utf8',
    )
    await h.agents.refreshAccount('codex')
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)

    // Switch to custom gateway in config.toml
    await writeFile(
      path.join(h.codexHome, 'config.toml'),
      [
        'model_provider = "relay"',
        '[model_providers.relay]',
        'base_url = "https://relay.example.com/v1"',
        'requires_openai_auth = false',
      ].join('\n'),
      'utf8',
    )
    await h.agents.refreshAccount('codex', { force: true })
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'signed-in',
      account: { kind: 'gateway', email: null },
      limits: [],
    })
    expect(h.counts.launches).toBe(1)

    // Switch back from custom gateway to ChatGPT (Bob)
    await rm(path.join(h.codexHome, 'config.toml'))
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'bob@example.com', workspace: 'ws-bob', planType: 'pro' }),
      'utf8',
    )
    await h.agents.refreshLimits('codex')
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'signed-in',
      account: { kind: 'account', email: 'bob@example.com', label: 'ChatGPT Pro 200' },
    })
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(72)

    // Switch from ChatGPT to API key, then back to ChatGPT (Alice)
    await writeFile(path.join(h.codexHome, 'auth.json'), apiKeyAuthJson('sk-test-key'), 'utf8')
    await h.agents.refreshLimits('codex')
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'signed-in',
      account: { kind: 'api_key', email: null },
      limits: [],
    })

    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'alice@example.com', workspace: 'ws-1', planType: 'plus' }),
      'utf8',
    )
    await h.agents.refreshLimits('codex')
    expect(h.agents.status('codex')).toMatchObject({
      signIn: 'signed-in',
      account: { kind: 'account', email: 'alice@example.com', label: 'ChatGPT Plus' },
    })
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)
  })

  it('defers restart while a turn is busy without polluting limits, then recycles and refreshes once idle', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'alice@example.com', workspace: 'ws-1', planType: 'plus' }),
      'utf8',
    )
    await h.agents.refreshAccount('codex')
    expect(h.counts.launches).toBe(1)
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)

    // Active turn is running when auth.json switches to Bob
    h.counts.liveSessions = 1
    h.counts.busySessions = 1
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({ email: 'bob@example.com', workspace: 'ws-bob', planType: 'pro' }),
      'utf8',
    )
    await h.agents.refreshAccount('codex', { force: true })
    expect(h.counts.launches).toBe(1)
    expect(h.agents.status('codex').account?.email).toBe('bob@example.com')
    expect(h.agents.status('codex').limits).toEqual([])
    expect(h.agents.status('codex').limitsPending).toBe(true)
    expect(h.counts.rateLimitReads).toBe(1)

    // Busy turn finishes: pending flush stops the old process, launches Bob's, and loads Bob's limits
    h.counts.busySessions = 0
    h.agents.sessionActivityChanged('codex')
    await expect.poll(() => h.agents.status('codex').limits[0]?.usedPercent).toBe(72)
    expect(h.counts.launches).toBe(2)
    expect(h.agents.status('codex').account?.email).toBe('bob@example.com')
  })

  it('recovers from expired credentials on the same account once fresh tokens are written externally', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-alice', jti: 'expired-1' }),
      }),
      'utf8',
    )
    await h.agents.refreshAccount('codex')
    expect(h.counts.launches).toBe(1)

    // Live request failed with 401 -> credentialExpired + signIn: required
    h.agents.authRequired('codex', { credentialExpired: true })
    expect(h.agents.status('codex').signIn).toBe('required')

    // Unchanged expired auth.json must NOT clear required sign-in
    await h.agents.refreshLimits('codex')
    expect(h.agents.status('codex').signIn).toBe('required')
    expect(h.counts.launches).toBe(1)

    // Re-authenticating the same account writes new token material -> recycles app-server & recovers
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-alice', jti: 'fresh-2' }),
        refreshToken: 'rt-fresh',
      }),
      'utf8',
    )
    await h.agents.refreshLimits('codex')
    expect(h.counts.launches).toBe(2)
    expect(h.agents.status('codex').signIn).toBe('signed-in')
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)
  })

  it('watches $CODEX_HOME/auth.json automatically to recycle stale app-server without manual refresh', async () => {
    const h = await createDiskBackedCodexHarness()
    managers.push(h.agents)

    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'alice@example.com',
        workspace: 'ws-1',
        planType: 'plus',
        accessToken: fakeJwt({ sub: 'user-alice', jti: 'w-1' }),
      }),
      'utf8',
    )
    await h.agents.detectAll()
    h.agents.startOpenCodeConfigWatch()
    await h.agents.refreshAccount('codex')
    expect(h.counts.launches).toBe(1)
    expect(h.agents.status('codex').limits[0]?.usedPercent).toBe(15)

    // Rewriting auth.json externally triggers watcher -> restarts app-server & fetches Bob's limits
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'bob@example.com',
        workspace: 'ws-bob',
        planType: 'pro',
        accessToken: fakeJwt({ sub: 'user-bob', jti: 'w-2' }),
      }),
      'utf8',
    )
    await expect
      .poll(() => h.agents.status('codex').limits[0]?.usedPercent, { timeout: 5_000 })
      .toBe(72)
    expect(h.counts.launches).toBe(2)
    expect(h.agents.status('codex').account?.email).toBe('bob@example.com')

    // Rotating Bob's tokens on the same account does not trigger a restart
    await writeFile(
      path.join(h.codexHome, 'auth.json'),
      chatGptAuthJson({
        email: 'bob@example.com',
        workspace: 'ws-bob',
        planType: 'pro',
        accessToken: fakeJwt({ sub: 'user-bob', jti: 'w-3' }),
        refreshToken: 'rt-bob-rotated',
      }),
      'utf8',
    )
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(h.counts.launches).toBe(2)
  })
})
