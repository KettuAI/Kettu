// Kimi dropped its weekly limit but still answers with the old top-level field beside the windows
// that apply (#10255): that one must neither show nor hold back a Bot or a routine.

import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { unattendedLimits } from '@shared/plan-limits'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { KIMI } from '../agents/kimi'
import { highPlanUsage } from '../bots/agent-checks'
import { Diagnostics } from '../diagnostics'
import { readProviderUsage } from '../opencode/provider-usage'
import { EnvironmentService } from '../shell-env'
import { tempFolder } from '../testing/temp'
import { parseKimiCodeUsage } from '../vendor-usage/kimi-code'

const NOW = Date.parse('2026-12-23T12:00:00Z')

/** The reply of the report, with a weekly field that no longer means anything. */
const REPLY = {
  usage: { limit: '100', remaining: '100', resetTime: '2026-12-27T03:34:42.542350Z' },
  limits: [
    {
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { limit: '100', remaining: '100', resetTime: '2026-12-23T15:34:42.542350Z' },
    },
  ],
  usages: {
    limit_5h: { used_ratio: 0.001, reset_time: '2026-12-23T15:34:41Z' },
    limit_month_total: { used_ratio: 0.4599, reset_time: '2027-01-01T00:00:00Z' },
    limit_month_code: { used_ratio: 0.4471, reset_time: '2027-01-01T00:00:00Z' },
  },
}

const answer = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const windows = (body: unknown): (string | number | null)[][] =>
  parseKimiCodeUsage(body, NOW)!.limits.map((limit) => [
    limit.window,
    limit.usedPercent === null ? null : Math.round(limit.usedPercent * 100) / 100,
  ])

describe('the windows of a Kimi Code usage reply', () => {
  it('takes no weekly limit from the old field when the reply lists its windows', () => {
    expect(windows(REPLY)).toEqual([
      ['five_hour', 0.1],
      ['monthly', 45.99],
    ])
  })

  it('shows a weekly limit the reply lists', () => {
    const usages = {
      ...REPLY.usages,
      limit_7d: { used_ratio: 0.3, reset_time: '2026-12-27T00:00:00Z' },
    }
    expect(windows({ ...REPLY, usages })).toContainEqual(['seven_day', 30])
  })

  // With no window readable there, the old fields are all the reply tells.
  it.each([
    ['is missing', undefined],
    ['is empty', {}],
    ['has no window that can be read', { limit_5h: { used_ratio: 'n/a' }, limit_next: 1 }],
  ])('reads the old fields when the list %s', (_name, usages) => {
    const usage = { ...REPLY.usage, remaining: '40' }
    expect(windows({ ...REPLY, usage, usages })).toEqual([
      ['five_hour', 0],
      ['seven_day', 60],
    ])
  })

  it.each(['kimi-code-plan-cn', 'kimi-code-plan-global'])(
    'reads the plan of an API key in OpenCode the same way (%s)',
    async (providerId) => {
      const fetch = async (): Promise<Response> => answer(REPLY)
      const usage = await readProviderUsage({ providerId, key: 'fake', now: NOW, fetch })
      expect(usage.state).toBe('ready')
      expect(usage.limits.map((limit) => limit.window)).toEqual(['five_hour', 'monthly'])
    },
  )
})

describe('a weekly limit of Kimi Code kept from before', () => {
  const managers: AgentManager[] = []
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const agents of managers.splice(0)) await agents.stopAll()
  })

  /** Writes a made-up sign-in as Kimi Code keeps it. */
  async function signIn(kimiHome: string, token: Record<string, unknown>): Promise<void> {
    await mkdir(path.join(kimiHome, 'credentials'), { recursive: true })
    await writeFile(
      path.join(kimiHome, 'credentials', 'kimi-code.json'),
      JSON.stringify({
        access_token: 'fake',
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        ...token,
      }),
    )
  }

  let kimiHome = ''

  async function restored(token: Record<string, unknown> = {}): Promise<AgentManager> {
    const home = await tempFolder('kettu-kimi-limits-')
    kimiHome = path.join(home, '.kimi-code')
    await signIn(kimiHome, token)
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const agents = new AgentManager({
      catalog: [KIMI],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: home, USERPROFILE: home, KIMI_CODE_HOME: kimiHome, PATH: '' },
        resolve: async ({ baseEnv }) => ({
          env: baseEnv,
          source: 'inherited',
          shell: null,
          durationMs: 0,
          warning: null,
        }),
        probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
      }),
      settings: () =>
        ({
          ...DEFAULT_SETTINGS,
          locale: 'en',
          initialSetupDone: true,
          agents: { kimi: { enabled: true } },
          addedAgents: [],
          disabledAgents: [],
          usage: { fromComputer: false },
          downloadService: false,
        }) as unknown as HostSettings,
      homeDir: home,
      adaptersDir: path.join(home, 'adapters'),
      reportsDir: path.join(home, 'reports'),
      diagnostics: new Diagnostics(),
      launcher: {
        launch: () => {
          throw new Error('this test starts no agent')
        },
      },
      detect: async () => ({
        state: 'available',
        spec: {
          command: '/fake/kimi',
          args: [],
          env: {},
          shell: false,
          display: { command: 'kimi', args: [], env: {} },
        },
        adapter: null,
        cli: { path: '/fake/kimi', version: '2.10.2', variable: null, problem: null },
      }),
      timings: { limitsMs: 0 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    managers.push(agents)
    agents.hooks = {
      liveSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    const observedAt = Date.now() - 60_000
    const kept = (window: string, label: string, usedPercent: number) => ({
      window,
      label,
      usedPercent,
      resetsAt: Date.now() + 86_400_000,
      state: 'ok' as const,
      observedAt,
    })
    agents.restore({
      version: 1,
      agents: {
        kimi: {
          account: null,
          limits: [kept('five_hour', '5-hour', 10), kept('seven_day', 'Weekly', 95)],
        },
      },
    })
    await agents.detectAll()
    return agents
  }

  // Bots and routines ask the same check, each through its own caller.
  const holds = (agents: AgentManager): (string | null | number)[] => {
    const status = agents.status('kimi')
    return [
      highPlanUsage(status, undefined, null, Date.now()),
      unattendedLimits(status.limits, undefined, null, Date.now()).length,
    ]
  }

  it('goes with the next reading, and holds back no Bot or routine any more', async () => {
    const agents = await restored()
    expect(holds(agents)).toEqual([expect.stringContaining('Weekly: 95%'), 1])
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(REPLY))
    await agents.refreshLimits('kimi', { force: true })
    expect(agents.status('kimi').limits.map((limit) => limit.window)).toEqual([
      'five_hour',
      'monthly',
    ])
    expect(holds(agents)).toEqual([null, 0])
  })

  it.each([
    ['is refused by the server', async () => answer({}, 500)],
    ['cannot reach the server', async () => Promise.reject(new TypeError('fetch failed'))],
    ['answers without any window', async () => answer({ usages: {} })],
  ])('keeps the limits known when a reading %s', async (_name, reply) => {
    const agents = await restored()
    const before = agents.status('kimi').limits
    vi.spyOn(globalThis, 'fetch').mockImplementation(reply)
    await expect(agents.refreshLimits('kimi', { force: true })).rejects.toThrow()
    expect(agents.status('kimi').limits).toEqual(before)
  })

  const expired = { expires_at: 1_000 }

  it('stays without an error while only the short-lived token ran out', async () => {
    const agents = await restored({ ...expired, refresh_token: 'fake-refresh' })
    const before = agents.status('kimi').limits
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(REPLY))
    await agents.refreshLimits('kimi', { force: true })
    const status = agents.status('kimi')
    expect(status.limits).toEqual(before)
    expect(status.limitsAwaitRun).toBe(true)
    expect(status.limitsError).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads again once Kimi Code renewed its token', async () => {
    const agents = await restored({ ...expired, refresh_token: 'fake-refresh' })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer(REPLY))
    await agents.refreshLimits('kimi', { force: true })
    await signIn(kimiHome, { refresh_token: 'fake-refresh-2' })
    await agents.refreshLimits('kimi', { force: true })
    const status = agents.status('kimi')
    expect(status.limitsAwaitRun).toBeUndefined()
    expect(status.limits.map((limit) => limit.window)).toEqual(['five_hour', 'monthly'])
  })

  it.each([
    ['its token ran out and no refresh token is left', expired],
    ['the server refuses a token still in its time', { refresh_token: 'fake-refresh' }],
  ])('asks for a new sign-in when %s', async (_name, token) => {
    const agents = await restored(token)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer({}, 401))
    await expect(agents.refreshLimits('kimi', { force: true })).rejects.toThrow(/has expired/)
    const status = agents.status('kimi')
    expect(status.limitsError).toMatch(/sign-in has expired/)
    expect(status.limitsAwaitRun).toBeUndefined()
  })
})
