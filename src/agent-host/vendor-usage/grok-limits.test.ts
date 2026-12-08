// Grok's sign-in and plan come from its own `x.ai/auth/info` and `x.ai/billing`, which are read
// only on a Grok that has them. Its handshake names no version, so the version that runs is the
// one of the program Kettu runs: here the user's own `grok`, as xAI's install script leaves it.

import { chmod, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentStatus } from '@shared/agent-host'
import { TextRing } from '../ring'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { AgentManager } from '../agents'

function programRun(code: number, stdout: string, stderr = ''): ProgramRun {
  const output = new TextRing(8192)
  if (stdout) output.push(stdout)
  if (stderr) output.push(stderr)
  return { code, signal: null, timedOut: false, aborted: false, output, stdout }
}
import { GROK } from '../agents/grok'
import { AgentRequestError, type AgentConnection, type AgentInit } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'

// Grok 1.0.92's `initialize`: no `agentInfo`, its version only in `_meta`.
const INIT: AgentInit = {
  protocolVersion: 1,
  name: null,
  version: null,
  capabilities: {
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
    mcpSse: true,
    mcpStdio: true,
    prompt: { image: true, audio: false, embeddedContext: true },
  },
  authMethods: [
    {
      id: 'cached_token',
      name: 'cached_token',
      description: 'Cached token from ~/.grok/auth.json',
      type: 'agent',
      args: [],
      env: {},
    },
    {
      id: 'grok.com',
      name: 'Grok',
      description: 'Sign in with Grok',
      type: 'agent',
      args: [],
      env: {},
    },
  ],
  raw: { _meta: { agentVersion: '1.0.92' } },
}

// Grok 1.0.92's replies, with the account's details replaced.
const REPLIES: Record<string, unknown> = {
  '_x.ai/auth/info': {
    methodId: 'cached_token',
    email: 'someone@example.com',
    firstName: 'Someone',
    lastName: null,
    principalType: 'User',
    userBlockedReason: null,
    teamBlockedReasons: [],
  },
  '_x.ai/billing': {
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-11-24T12:26:43.231+00:00',
        end: '2026-12-01T12:26:43.231+00:00',
      },
      prepaidBalance: { val: 0 },
      isUnifiedBillingUser: true,
      billingPeriodStart: '2026-11-24T12:26:43.231+00:00',
      billingPeriodEnd: '2026-12-01T12:26:43.231+00:00',
    },
    subscription_tier: 'X Premium',
  },
}

function settings(program: string): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: { grok: { enabled: true, binaryPath: program } },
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

/** A manager whose only harness is Grok, run from the user's own `grok` at `version`. */
async function manager(
  version: string,
  respond?: (method: string) => unknown | Promise<unknown>,
  extra?: {
    init?: AgentInit
    runProgram?: (options: ProgramOptions) => Promise<ProgramRun>
  },
) {
  const root = await tempFolder('kettu-grok-limits-')
  const program = path.join(root, process.platform === 'win32' ? 'grok.cmd' : 'grok')
  await writeFile(program, '')
  await chmod(program, 0o755)
  const platform = process.platform === 'win32' ? 'win32' : process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const asked: string[] = []
  const cliCalls: string[][] = []
  const statuses: AgentStatus[] = []
  const connection = {
    closed: new Promise<void>(() => {}),
    initialize: async () => extra?.init ?? INIT,
    request: async (method: string) => {
      asked.push(method)
      if (respond) return await respond(method)
      if (!(method in REPLIES)) throw new Error(`unexpected ${method}`)
      return REPLIES[method]
    },
    authenticate: async () => {},
    close: () => {},
  } as unknown as AgentConnection
  const driver: ProcessDriver = { kind: 'process', connect: () => connection }
  const settled = new Promise<never>(() => {})
  const agents = new AgentManager({
    catalog: [GROK],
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
      launch: () => ({
        pid: null,
        startedAt: 0,
        exited: settled,
        hasExited: false,
        stop: async () => ({ code: 0, signal: null }),
        kill: async () => {},
        transport: {} as never,
        child: {} as never,
      }),
    },
    settings: () => settings(program),
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: { acp: driver },
    probeCli: async () => ({ version }),
    runProgram: async (options) => {
      cliCalls.push([...options.args])
      if (extra?.runProgram) return extra.runProgram(options)
      return programRun(1, '', '')
    },
    status: (status) => {
      statuses.push(status)
    },
    processes: () => {},
    authCommands: () => {},
  })
  return { agents, asked, cliCalls, statuses }
}

const API_KEY_AUTH_INFO = {
  methodId: 'xai.api_key',
  email: null,
  firstName: null,
  lastName: null,
  principalType: null,
  userBlockedReason: null,
  teamBlockedReasons: [],
}

const SIGNED_OUT_AUTH_INFO = {
  methodId: null,
  email: null,
  firstName: null,
  lastName: null,
  principalType: null,
  userBlockedReason: null,
  teamBlockedReasons: [],
}

function billingAuthRequired(): AgentRequestError {
  return new AgentRequestError(
    'auth_required',
    'Authentication required',
    -32000,
    'Authentication required to fetch billing data',
  )
}

function billingMethodNotFound(): AgentRequestError {
  return new AgentRequestError('agent_error', 'Method not found', -32601)
}

const CURSOR_GROK_INIT: AgentInit = {
  ...INIT,
  authMethods: [
    INIT.authMethods[0]!,
    {
      id: 'grok.com',
      name: 'Cursor',
      description: 'Sign in with Cursor',
      type: 'agent',
      args: [],
      env: {},
    },
  ],
  raw: { _meta: { agentVersion: '1.0.104' } },
}

const CURSOR_CACHED_AUTH_INFO = {
  methodId: 'cached_token',
  email: null,
  firstName: null,
  lastName: null,
  principalType: null,
  userBlockedReason: null,
  teamBlockedReasons: [],
}

describe("Grok's plan limits", () => {
  it('are read from the user’s own grok, whose handshake names no version', async () => {
    const { agents, asked } = await manager('1.0.92')

    await agents.refreshAccount('grok', { force: true })

    expect(asked).toContain('_x.ai/auth/info')
    expect(asked).toContain('_x.ai/billing')
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toMatchObject({ kind: 'account', label: 'X Premium' })
    expect(grok?.limits).toEqual([
      expect.objectContaining({ window: 'seven_day', label: 'Weekly', usedPercent: 0 }),
    ])
  })

  it('are not asked of a grok older than the version they were checked on', async () => {
    const { agents, asked } = await manager('1.0.80')

    await agents.refreshAccount('grok', { force: true })

    expect(asked).toEqual([])
  })

  it('stays signed in with xAI API key without calling billing or flipping to required', async () => {
    const { agents, asked, statuses } = await manager('1.0.97', (method) => {
      if (method === '_x.ai/auth/info') return API_KEY_AUTH_INFO
      if (method === '_x.ai/billing') throw billingAuthRequired()
      throw new Error(`unexpected ${method}`)
    })

    await agents.refreshAccount('grok')
    await agents.refreshAccount('grok', { force: true })
    const askedAfterForce = asked.length
    // Cooldown prevents repeating the read on an immediate non-forced refresh.
    await agents.refreshAccount('grok')

    expect(asked).not.toContain('_x.ai/billing')
    expect(asked.length).toBe(askedAfterForce)
    expect(statuses.some((status) => status.signIn === 'required')).toBe(false)
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'api_key', label: 'xAI API key', email: null })
    expect(grok?.limits).toEqual([])
  })

  it('clears prior subscription limits when switching to an xAI API key', async () => {
    let mode: 'subscription' | 'api_key' = 'subscription'
    const { agents, asked } = await manager('1.0.97', (method) => {
      if (method === '_x.ai/auth/info') {
        return mode === 'subscription' ? REPLIES['_x.ai/auth/info'] : API_KEY_AUTH_INFO
      }
      if (method === '_x.ai/billing') {
        if (mode === 'api_key') throw billingAuthRequired()
        return REPLIES['_x.ai/billing']
      }
      throw new Error(`unexpected ${method}`)
    })

    await agents.refreshAccount('grok', { force: true })
    expect((await agents.list()).find((s) => s.id === 'grok')?.limits).toHaveLength(1)

    asked.length = 0
    mode = 'api_key'
    await agents.refreshAccount('grok', { force: true })

    expect(asked).not.toContain('_x.ai/billing')
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'api_key', label: 'xAI API key', email: null })
    expect(grok?.limits).toEqual([])
    expect(grok?.balances).toBeUndefined()
  })

  it('still reports sign-in required when auth info says unauthenticated', async () => {
    const { agents, asked } = await manager('1.0.97', (method) => {
      if (method === '_x.ai/auth/info') return SIGNED_OUT_AUTH_INFO
      if (method === '_x.ai/billing') throw billingAuthRequired()
      throw new Error(`unexpected ${method}`)
    })

    await agents.refreshAccount('grok', { force: true })

    expect(asked).not.toContain('_x.ai/billing')
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('required')
    expect(grok?.account).toBeNull()
  })

  it('marks an expired subscription token signed out without pulsing signed-in on re-checks', async () => {
    const { agents, statuses } = await manager('1.0.97', (method) => {
      if (method === '_x.ai/auth/info') return REPLIES['_x.ai/auth/info']
      if (method === '_x.ai/billing') throw billingAuthRequired()
      throw new Error(`unexpected ${method}`)
    })

    await agents.refreshAccount('grok', { force: true })
    expect((await agents.list()).find((status) => status.id === 'grok')?.signIn).toBe('required')

    statuses.length = 0
    await agents.refreshAccount('grok', { force: true })

    expect(statuses.some((status) => status.signIn === 'signed-in')).toBe(false)
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('required')
    expect(grok?.account).toBeNull()
  })

  it('falls back to `grok usage` when `_x.ai/billing` returns -32601 on Sign in with Cursor (#4304)', async () => {
    const { agents, cliCalls } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async ({ args }) => {
          if (args[0] !== 'usage') return programRun(1, '', 'unavailable')
          // 模拟 `--json` 不受支持时再回退到纯文本 `grok usage`。
          if (args.includes('--json')) {
            return programRun(2, '', "error: unexpected argument '--json'")
          }
          return programRun(0, 'Plan: Pro\nMonthly limit: 0%\nNext reset: December 29, 23:39\n', '')
        },
      },
    )

    await agents.refreshAccount('grok', { force: true })

    expect(cliCalls.filter((call) => call[0] === 'usage')).toEqual([['usage', '--json'], ['usage']])
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'account', label: 'Cursor Pro', email: null })
    expect(grok?.limitsError).toBeUndefined()
    expect(grok?.limits).toEqual([
      expect.objectContaining({ window: 'monthly', label: 'Monthly', usedPercent: 0 }),
    ])
    expect(grok?.limits[0]?.resetsAt).not.toBeNull()
  })

  it('reads `grok usage --json` directly in one call when available', async () => {
    const { agents, cliCalls } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async ({ args }) => {
          if (args[0] !== 'usage') return programRun(1, '', 'unavailable')
          return programRun(
            0,
            JSON.stringify({
              plan: 'Pro',
              monthlyLimit: { usedPercent: 22, nextReset: '2026-12-29T23:39:00Z' },
            }),
            '',
          )
        },
      },
    )

    await agents.refreshAccount('grok', { force: true })

    expect(cliCalls.filter((call) => call[0] === 'usage')).toEqual([['usage', '--json']])
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'account', label: 'Cursor Pro', email: null })
    expect(grok?.limitsError).toBeUndefined()
    expect(grok?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        label: 'Monthly',
        usedPercent: 22,
        resetsAt: Date.parse('2026-12-29T23:39:00Z'),
      }),
    ])
  })

  it('keeps Cursor sign-in and shows friendly unavailable notice without throwing Method not found (#4304)', async () => {
    const { agents, cliCalls } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async () =>
          programRun(
            1,
            '',
            "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.\n",
          ),
      },
    )

    // 账号刷新不得把 JSON-RPC Method not found 抛给账号栏。
    await expect(agents.refreshAccount('grok', { force: true })).resolves.toBeUndefined()

    // shell route 明确提示不支持时不再无谓执行第二遍。
    expect(cliCalls.filter((call) => call[0] === 'usage')).toEqual([['usage', '--json']])
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'account', label: 'Cursor', email: null })
    expect(grok?.limits).toEqual([])
    expect(grok?.limitsError).toBeTruthy()
    expect(grok?.limitsError).not.toMatch(/method not found/i)

    // 非强制刷新遵守 limitsUnsupported，不重复触发 CLI 探测。
    const callsBefore = cliCalls.length
    await agents.refreshAccount('grok')
    expect(cliCalls.length).toBe(callsBefore)
  })

  it('shows team-managed usage notice and keeps sign-in when `grok usage` reports team metering', async () => {
    const { agents } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async () => programRun(0, 'Usage limits are managed by your team.\n', ''),
      },
    )

    await expect(agents.refreshAccount('grok', { force: true })).resolves.toBeUndefined()
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({ kind: 'account', label: 'Cursor', email: null })
    expect(grok?.limitsError).toMatch(/team/i)
  })

  it('marks signed out without pulsing signed-in when `grok usage` reports not signed in', async () => {
    const { agents, statuses } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async () => programRun(1, '', 'Error: not signed in\n'),
      },
    )

    await agents.refreshAccount('grok', { force: true })
    expect((await agents.list()).find((status) => status.id === 'grok')?.signIn).toBe('required')

    statuses.length = 0
    await agents.refreshAccount('grok', { force: true })
    expect(statuses.some((status) => status.signIn === 'signed-in')).toBe(false)
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('required')
    expect(grok?.account).toBeNull()
  })

  it('fills missing email and tier from `grok whoami` under Sign in with Cursor and caches it (#4561)', async () => {
    const { agents, cliCalls } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async ({ args }) => {
          if (args[0] === 'whoami') {
            return programRun(0, 'Email: ethan@example.com\nSubscription Tier: Pro\n', '')
          }
          if (args[0] === 'usage') {
            return programRun(
              0,
              JSON.stringify({
                status: 'ok',
                plan: 'Pro',
                period: 'monthly',
                usedPercent: 2.76,
                resetsAt: '2026-12-30T04:39:12Z',
              }),
              '',
            )
          }
          return programRun(1, '', '')
        },
      },
    )

    await agents.refreshAccount('grok', { force: true })

    // `whoami` 已同时提供邮箱与套餐等级时不再重复调用 `about`，且同一刷新链路内命中缓存只执行一次。
    expect(cliCalls.filter((call) => call[0] === 'whoami')).toHaveLength(1)
    expect(cliCalls.filter((call) => call[0] === 'about')).toHaveLength(0)

    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({
      kind: 'account',
      label: 'Pro',
      email: 'ethan@example.com',
    })
    expect(grok?.limits).toEqual([
      expect.objectContaining({
        window: 'monthly',
        usedPercent: 2.76,
        resetsAt: Date.parse('2026-12-30T04:39:12Z'),
      }),
    ])
  })

  it('falls back to `grok about` when `grok whoami` fails or lacks email (#4561)', async () => {
    const { agents, cliCalls } = await manager(
      '1.0.104',
      (method) => {
        if (method === '_x.ai/auth/info') return CURSOR_CACHED_AUTH_INFO
        if (method === '_x.ai/billing') throw billingMethodNotFound()
        throw new Error(`unexpected ${method}`)
      },
      {
        init: CURSOR_GROK_INIT,
        runProgram: async ({ args }) => {
          if (args[0] === 'whoami') {
            return programRun(1, '', 'unknown command whoami')
          }
          if (args[0] === 'about') {
            return programRun(
              0,
              [
                'Grok CLI 2.0.13 (public 1.0.104)',
                'Email: fallback@example.com',
                'Subscription Tier: Pro',
              ].join('\n'),
              '',
            )
          }
          if (args[0] === 'usage') {
            return programRun(0, 'Usage limits are managed by your team.\n', '')
          }
          return programRun(1, '', '')
        },
      },
    )

    await agents.refreshAccount('grok', { force: true })

    expect(cliCalls.filter((call) => call[0] === 'whoami')).toHaveLength(1)
    expect(cliCalls.filter((call) => call[0] === 'about')).toHaveLength(1)
    const grok = (await agents.list()).find((status) => status.id === 'grok')
    expect(grok?.signIn).toBe('signed-in')
    expect(grok?.account).toEqual({
      kind: 'account',
      label: 'Pro',
      email: 'fallback@example.com',
    })
  })
})
