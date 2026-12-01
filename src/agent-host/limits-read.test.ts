import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from './agents'
import type { ProgramOptions, ProgramRun } from './adapter-install'
import { ANTIGRAVITY } from './agents/antigravity'
import { Diagnostics } from './diagnostics'
import { TextRing } from './ring'
import { EnvironmentService } from './shell-env'
import type { AgentsFile } from './storage'
import { startTestHost, type TestHost, type TestPort } from './testing/harness'
import { tempFolder } from './testing/temp'

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

function fakeStatus(window: TestPort): AgentStatus | undefined {
  return window.events.findLast(
    (event): event is Extract<typeof event, { type: 'agent.status' }> =>
      event.type === 'agent.status' && event.status.id === 'fake-agent',
  )?.status
}

it('keeps a failed limits read of a running agent in its status until a read succeeds', async () => {
  // The hidden session of the fake agent's `/usage` opens only once this file exists.
  const gate = path.join(await tempFolder('kettu-limits-gate-'), 'open')
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_NEW_SESSION_GATE: gate },
    agentTimings: { limitsReadMs: 1_000 },
  })
  hosts.push(host)
  const window = host.connect()

  await expect(window.request('agents.refreshAccount', { agentId: 'fake-agent' })).rejects.toThrow()
  await window.until(() => fakeStatus(window)?.state === 'ready')
  expect(fakeStatus(window)).toMatchObject({ limits: [], limitsError: expect.any(String) })

  await writeFile(gate, '')
  await window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true })
  const read = fakeStatus(window)
  expect(read?.limits.length).toBeGreaterThan(0)
  expect(read?.limitsError).toBeUndefined()
})

it('takes a limits report it cannot read for a failed read, without quoting the reply', async () => {
  const host = await startTestHost({ agentEnv: { FAKE_AGENT_USAGE: 'unreadable' } })
  hosts.push(host)
  const window = host.connect()

  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
  const failed = fakeStatus(window)
  expect(failed).toMatchObject({ state: 'ready', limits: [], limitsError: expect.any(String) })
  expect(failed?.limitsError).not.toContain('subscription plans')
})

it('drops the plan windows kept from before once an agent goes through a gateway', async () => {
  const dir = await tempFolder('kettu-gateway-limits-')
  await mkdir(path.join(dir, 'state'), { recursive: true })
  const window5h = {
    window: 'five_hour',
    label: '5-hour',
    usedPercent: 50,
    resetsAt: null,
    state: 'ok',
    observedAt: 1,
  }
  await writeFile(
    path.join(dir, 'state', 'agents.json'),
    JSON.stringify({
      version: 1,
      agents: {
        'fake-agent': {
          account: { kind: 'account', label: 'Fake Pro', email: 'developer@example.com' },
          limits: [window5h],
        },
      },
    }),
  )
  const host = await startTestHost({ userDataPath: dir, agentEnv: { FAKE_AGENT_GATEWAY: '1' } })
  hosts.push(host)
  const window = host.connect()

  // A session starts the agent, which reports its account, without reading its limits.
  await window.request('sessions.create', { agentId: 'fake-agent', projectPath: host.project })
  await window.until(() => fakeStatus(window)?.account?.kind === 'gateway')
  expect(fakeStatus(window)?.limits).toEqual([])
})

it('keeps no plan windows for an agent that goes through a gateway, from a read or an event', async () => {
  const host = await startTestHost({ agentEnv: { FAKE_AGENT_GATEWAY: '1' } })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  await window.until(() => fakeStatus(window)?.account?.kind === 'gateway')

  // The plan of a sign-in the gateway does not use still answers a limits read.
  await window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true })
  expect(fakeStatus(window)?.limits).toEqual([])

  // A turn's own rate-limit events say nothing of the gateway's limits either.
  await window.request('sessions.prompt', {
    sessionId: id,
    content: [{ type: 'text', text: 'hi' }],
  })
  await window.untilStatus(id, 'ready')
  expect(fakeStatus(window)?.account?.kind).toBe('gateway')
  expect(fakeStatus(window)?.limits).toEqual([])
})

it('covers a used-up window with extra usage until an event says it is over', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')
  const say = async (text: string) => {
    await window.request('sessions.prompt', { sessionId: id, content: [{ type: 'text', text }] })
    await window.untilStatus(id, 'ready')
  }
  const fiveHour = () => fakeStatus(window)?.limits.find((limit) => limit.window === 'five_hour')

  await say('/extra-usage')
  await window.until(() => fiveHour()?.extraUsage === true)
  expect(fiveHour()).toMatchObject({ state: 'reached', usedPercent: 100, extraUsage: true })

  // Extra usage stops covering the window while it is still used up: the block stays.
  await say('/extra-usage refused')
  await window.until(() => fiveHour()?.extraUsage === undefined)
  expect(fiveHour()).toMatchObject({ state: 'reached', usedPercent: 100 })

  await say('/extra-usage off')
  await window.until(() => fiveHour()?.extraUsage === undefined && fiveHour()?.state === 'ok')
  expect(fiveHour()).toMatchObject({ usedPercent: 12, state: 'ok' })
})

it('backs off background limit reads after failures while still honoring forced refreshes', async () => {
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_USAGE: 'unreadable' },
    agentTimings: { limitsMs: 10, limitsBackgroundMs: 100 },
  })
  hosts.push(host)
  const window = host.connect()
  const { id } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(id)
  await window.untilStatus(id, 'ready')

  // First failure puts the agent into backoff; a non-forced refresh immediately after returns
  // without issuing another failing read, while force:true bypasses the backoff.
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent' }),
  ).resolves.toBeUndefined()
  await expect(
    window.request('agents.refreshLimits', { agentId: 'fake-agent', force: true }),
  ).rejects.toThrow()
})

it('skips background limit polling when an agent only has un-adopted prepared sessions', async () => {
  const host = await startTestHost({
    agentEnv: { FAKE_AGENT_USAGE: 'unreadable' },
    agentTimings: { limitsMs: 10, limitsBackgroundMs: 40 },
  })
  hosts.push(host)
  const window = host.connect()
  const prepared = await window.request('sessions.prepare', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  expect(prepared.prepared).toBeDefined()

  await new Promise((resolve) => setTimeout(resolve, 160))
  expect(fakeStatus(window)?.limitsError).toBeUndefined()
})

it('excludes stale and archived sessions from activitySummaries while keeping live and recent ones', async () => {
  const host = await startTestHost()
  hosts.push(host)
  const window = host.connect()
  const { id: liveId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.open(liveId)
  await window.untilStatus(liveId, 'ready')

  const { id: archivedId } = await window.request('sessions.create', {
    agentId: 'fake-agent',
    projectPath: host.project,
  })
  await window.request('sessions.archive', { sessionId: archivedId })

  const now = Date.now()
  const active = host.host.sessions.activitySummaries(now)
  expect(active.map((s) => s.id)).toContain(liveId)
  expect(active.map((s) => s.id)).not.toContain(archivedId)

  // Advancing `now` past the 30-minute window drops closed old records while keeping live sessions.
  const future = host.host.sessions.activitySummaries(now + 60 * 60_000)
  expect(future.map((s) => s.id)).toContain(liveId)
})

describe('Google Antigravity plan limits', () => {
  const usageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon',
            buckets: [
              {
                window: '5h',
                remaining_fraction: 0.75,
                reset_time: '2026-12-01T12:00:00Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5',
            buckets: [
              {
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '1970-01-01T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  async function makeAntigravityManager(options?: {
    envKeySet?: boolean
    version?: string
    antigravityLimitsOff?: HostSettings['usage']['antigravityLimitsOff']
    baseEnv?: Record<string, string>
    timings?: { antigravityLimitsMs?: number; antigravityLimitsBackgroundMs?: number }
    writeDefaultAuthState?: boolean
    writeWorkToken?: boolean
  }) {
    const root = await tempFolder('kettu-agy-limits-')
    const program = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy')
    await writeFile(program, '')
    await chmod(program, 0o755)
    const workFolder = path.join(root, 'agents', 'antigravity~work')
    if (options?.writeDefaultAuthState) {
      const cacheDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
      await mkdir(cacheDir, { recursive: true })
      await writeFile(
        path.join(cacheDir, 'acp-auth-state.json'),
        JSON.stringify({ methodId: 'oauth-personal' }),
      )
    }
    if (options?.writeWorkToken) {
      const tokenDir = path.join(workFolder, '.gemini', 'antigravity-cli')
      await mkdir(tokenDir, { recursive: true })
      await writeFile(
        path.join(tokenDir, 'antigravity-oauth-token'),
        JSON.stringify({
          token: { access_token: 'tok', refresh_token: 'ref' },
          id_token_email: 'work@example.com',
        }),
      )
    }
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    let currentSettings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true, binaryPath: program } },
      addedAgents: [{ id: 'antigravity~work', name: 'Work', configDir: workFolder, created: true }],
      disabledAgents: [],
      proxy: DEFAULT_SETTINGS.proxy,
      git: DEFAULT_SETTINGS.git,
      mcp: DEFAULT_SETTINGS.mcp,
      marketplace: DEFAULT_SETTINGS.marketplace,
      startModes: DEFAULT_SETTINGS.startModes,
      idleSessions: DEFAULT_SETTINGS.idleSessions,
      workflow: DEFAULT_SETTINGS.workflow,
      startedSessions: DEFAULT_SETTINGS.startedSessions,
      usage: {
        fromComputer: false,
        antigravityLimitsOff: options?.antigravityLimitsOff ?? [],
      },
      sessionTitles: true,
      promptSuggestions: true,
      continueAfterLimit: true,
      agentPasswords: false,
      lightModel: { mode: 'small' },
      defaultAgent: null,
      computerUse: DEFAULT_SETTINGS.computerUse,
      downloadService: false,
    }
    const runProgram = vi.fn<(options: ProgramOptions) => Promise<ProgramRun>>(async () => {
      const output = new TextRing(16 * 1024)
      output.push(usageJson)
      return {
        code: 0,
        signal: null,
        stdout: usageJson,
        output,
        timedOut: false,
        aborted: false,
      }
    })
    const launch = vi.fn(() => {
      throw new Error('agy ACP must not be launched when auth is already known')
    })
    const remembered: AgentsFile[] = []
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { PATH: '', HOME: root, ...(options?.baseEnv ?? {}) },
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
      launcher: { launch },
      settings: () => currentSettings,
      reportsDir: path.join(root, 'reports'),
      adaptersDir: root,
      runProgram,
      probeCli: async () => ({ version: options?.version ?? '1.5.20' }),
      remember: (file) => remembered.push(file),
      envKeyIsSet: () => options?.envKeySet === true,
      status: () => {},
      processes: () => {},
      authCommands: () => {},
      timings: options?.timings,
    })
    const setSettings = async (next: HostSettings) => {
      const prev = currentSettings
      currentSettings = next
      await agents.settingsChanged(prev, next)
    }
    return {
      agents,
      runProgram,
      launch,
      remembered,
      workFolder,
      root,
      setSettings,
      getSettings: () => currentSettings,
    }
  }

  it('reads plan limits via agy -p /usage by default with isolated env for added accounts and keyring env for default', async () => {
    const { agents, runProgram, launch, workFolder, root } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      writeWorkToken: true,
      baseEnv: {
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
        AGY_LLM_GATEWAY_URL: 'https://ambient.example',
        GEMINI_API_KEY: 'ambient-key',
      },
    })

    expect(agents.hasLimits('antigravity')).toBe(true)
    expect(agents.hasLimits('antigravity~work')).toBe(true)
    expect(agents.status('antigravity')).toMatchObject({
      capabilities: { reports: true },
    })

    await agents.refreshLimits('antigravity', { force: true })
    await agents.refreshLimits('antigravity~work', { force: true })

    expect(launch).not.toHaveBeenCalled()
    expect(runProgram).toHaveBeenCalledTimes(2)

    const defaultCall = runProgram.mock.calls[0]![0]
    expect(defaultCall.args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(defaultCall.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(defaultCall.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    expect(defaultCall.env.HOME).toBe(root)

    const workCall = runProgram.mock.calls[1]![0]
    expect(workCall.args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(workCall.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
    expect(workCall.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
    expect(workCall.env.AGY_LLM_GATEWAY_URL).toBeUndefined()
    expect(workCall.env.GEMINI_API_KEY).toBeUndefined()
    expect(process.platform === 'win32' ? workCall.env.USERPROFILE : workCall.env.HOME).toBe(
      workFolder,
    )

    expect(agents.status('antigravity').limits.map((l) => l.window)).toEqual([
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
    ])
    expect(agents.status('antigravity~work').limits[1]!.resetsAt).toBeNull()
  })

  it('refuses to spawn agy -p for an isolated account without a local token or with agy < 1.5.16', async () => {
    const missingToken = await makeAntigravityManager({ writeWorkToken: false })
    await expect(
      missingToken.agents.refreshLimits('antigravity~work', { force: true }),
    ).rejects.toThrow(/signed out/i)
    expect(missingToken.runProgram).not.toHaveBeenCalled()
    expect(missingToken.launch).not.toHaveBeenCalled()

    const tooOld = await makeAntigravityManager({ writeWorkToken: true, version: '1.5.15' })
    await expect(tooOld.agents.refreshLimits('antigravity~work', { force: true })).rejects.toThrow(
      /1\.5\.16/,
    )
    expect(tooOld.runProgram).not.toHaveBeenCalled()
  })

  it('respects the per-agent off switch, prunes cached limits on toggle off, and stays low-frequency', async () => {
    const { agents, runProgram, remembered, setSettings, getSettings } =
      await makeAntigravityManager({
        writeDefaultAuthState: true,
        writeWorkToken: true,
        timings: { antigravityLimitsMs: 15 * 60_000 },
      })

    await agents.refreshLimits('antigravity', { force: true })
    await agents.refreshLimits('antigravity~work', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(2)

    // Non-forced reads within the 15-minute cooldown reuse the cached reading without spawning agy.
    await agents.refreshLimits('antigravity')
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(2)

    // Turning off only `antigravity~work` clears its limits and leaves the default agent untouched.
    await setSettings({
      ...getSettings(),
      usage: { ...getSettings().usage, antigravityLimitsOff: ['antigravity~work'] },
    })

    expect(agents.hasLimits('antigravity')).toBe(true)
    expect(agents.hasLimits('antigravity~work')).toBe(false)
    expect(agents.status('antigravity').limits).toHaveLength(2)
    expect(agents.status('antigravity').limitsOff).toBeUndefined()
    expect(agents.status('antigravity~work')).toMatchObject({
      limits: [],
      limitsOff: true,
      capabilities: { reports: false },
    })
    expect(agents.status('antigravity~work').limitsReason).toBeUndefined()
    const persisted = remembered.at(-1)
    expect(persisted?.agents['antigravity~work']?.limits).toEqual([])

    await agents.refreshLimits('antigravity~work', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(2)

    // Turning `antigravity~work` back on triggers a fresh read automatically.
    await setSettings({
      ...getSettings(),
      usage: { ...getSettings().usage, antigravityLimitsOff: [] },
    })
    await vi.waitFor(() => {
      expect(runProgram).toHaveBeenCalledTimes(3)
    })
    expect(agents.status('antigravity~work').limits).toHaveLength(2)
    expect(agents.status('antigravity~work').limitsOff).toBeUndefined()
  })

  it('prunes persisted limits on restore only for opted-out Antigravity agents and preserves cooldown for enabled ones', async () => {
    const { agents, runProgram, remembered } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      writeWorkToken: true,
      antigravityLimitsOff: ['antigravity~work'],
      timings: { antigravityLimitsMs: 15 * 60_000 },
    })
    const recentLimit = {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 42,
      resetsAt: Date.now() + 60 * 60_000,
      state: 'ok' as const,
      observedAt: Date.now() - 60_000,
    }

    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: { kind: 'account', label: 'Google AI Ultra', email: null, tier: '20x' },
          limits: [recentLimit],
          signIn: 'oauth-personal',
        },
        'antigravity~work': {
          account: { kind: 'account', label: 'Google AI Pro', email: null },
          limits: [recentLimit],
          signIn: 'oauth-personal',
        },
      },
    })

    expect(agents.status('antigravity').limits).toHaveLength(1)
    expect(agents.status('antigravity~work').limits).toEqual([])
    expect(remembered.at(-1)?.agents['antigravity~work']?.limits).toEqual([])

    // Restored recent reading honors the 15-minute cooldown across restarts.
    await agents.refreshLimits('antigravity')
    expect(runProgram).not.toHaveBeenCalled()
  })

  it('reports console-managed limitsReason and skips agy -p when signed in with an API key', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      envKeySet: true,
      antigravityLimitsOff: ['antigravity'],
    })
    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: null,
          limits: [],
        },
      },
    })
    expect(agents.status('antigravity')).toMatchObject({
      limitsReason: 'console-managed',
      capabilities: { reports: false },
    })
    expect(agents.status('antigravity').limitsOff).toBeUndefined()
    await agents.refreshLimits('antigravity', { force: true })
    expect(runProgram).not.toHaveBeenCalled()
  })
})
