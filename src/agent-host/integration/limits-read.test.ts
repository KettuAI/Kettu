import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import type { Platform } from '@shared/platform'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { AgentManager } from '../agents'
import { antigravityUsageProbeHome } from '../antigravity-token'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { spawnArguments } from '../agent-process'
import { ANTIGRAVITY } from '../agents/antigravity'
import { detectAgent, type DetectContext, type Detection, type LaunchSpec } from '../catalog'
import type { AgentConnection, AgentInit, ConnectionHooks, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { needsShell } from '../find-command'
import type { Projects } from '../projects'
import { TextRing } from '../ring'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { EnvironmentService } from '../shell-env'
import { returnedFile, sessionsFile, type AgentsFile } from '../storage'
import { startTestHost, type TestHost, type TestPort } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const hosts: TestHost[] = []
const managers: AgentManager[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stopAll()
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
    baseEnv?: Record<string, string>
    timings?: { limitsMs?: number; limitsBackgroundMs?: number }
    writeDefaultAuthState?: boolean
    writeWorkToken?: boolean
    platform?: Platform
    binaryPath?: string | null
    nodeRuntime?: { command: string; env: Record<string, string> }
    sessionRouterPath?: string | null
    detect?: (def: typeof ANTIGRAVITY, ctx: DetectContext) => Promise<Detection>
    drivers?: { acp: ProcessDriver }
    launcher?: { launch: () => never | ReturnType<typeof runningAgent> }
  }) {
    const root = await tempFolder('kettu-agy-limits-')
    const platform =
      options?.platform ?? (process.platform === 'win32' ? 'win32' : process.platform)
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
    const nodeRuntime = options?.nodeRuntime ?? { command: process.execPath, env: {} }
    const configuredBinary = options?.binaryPath === undefined ? program : options.binaryPath
    let currentSettings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: {
        antigravity: {
          enabled: true,
          ...(configuredBinary !== null ? { binaryPath: configuredBinary } : {}),
        },
      },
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
      if (options?.launcher) return options.launcher.launch()
      throw new Error('agy ACP must not be launched when auth is already known')
    })
    const remembered: AgentsFile[] = []
    const defaultBaseEnv: Record<string, string> = {
      ...(options?.baseEnv &&
      Object.keys(options.baseEnv).some((key) => key.toUpperCase() === 'PATH')
        ? {}
        : { PATH: '' }),
      ...(platform === 'win32' ? { USERPROFILE: root } : { HOME: root }),
      ...(options?.baseEnv ?? {}),
    }
    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '0.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: defaultBaseEnv,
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
      ...(options?.drivers ? { drivers: options.drivers } : {}),
      ...(options?.detect ? { detect: (def, ctx) => options.detect!(def, ctx) } : {}),
      ...(options?.sessionRouterPath !== undefined
        ? { sessionRouterPath: options.sessionRouterPath }
        : {}),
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
      program,
      setSettings,
      getSettings: () => currentSettings,
    }
  }

  function runningAgent() {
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
      transport: {} as never,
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

    // Non-forced reads use `agy -p /usage` without launching ACP when auth is already known.
    await agents.refreshLimits('antigravity')
    await agents.refreshLimits('antigravity~work')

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
    const expectedWorkProbe = antigravityUsageProbeHome(
      workFolder,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    expect(process.platform === 'win32' ? workCall.env.USERPROFILE : workCall.env.HOME).toBe(
      expectedWorkProbe,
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

  it('uses the standard limitsMs cooldown and preserves recent persisted readings across restarts', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      writeWorkToken: true,
      timings: { limitsMs: 60_000 },
    })

    await agents.refreshLimits('antigravity', { force: true })
    await agents.refreshLimits('antigravity~work', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(2)

    // Non-forced reads within the standard cooldown reuse the cached reading without spawning agy.
    await agents.refreshLimits('antigravity')
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(2)

    expect(agents.hasLimits('antigravity')).toBe(true)
    expect(agents.hasLimits('antigravity~work')).toBe(true)
    expect(agents.status('antigravity').limits).toHaveLength(2)
    expect(agents.status('antigravity').limitsOff).toBeUndefined()
    expect(agents.status('antigravity~work').limitsOff).toBeUndefined()
  })

  it('restores persisted limits for all Antigravity agents and honors standard limitsMs cooldown', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      writeWorkToken: true,
      timings: { limitsMs: 60_000 },
    })
    const recentLimit = {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 42,
      resetsAt: Date.now() + 60 * 60_000,
      state: 'ok' as const,
      observedAt: Date.now() - 10_000,
    }
    const staleLimit = {
      ...recentLimit,
      observedAt: Date.now() - 2 * 60_000,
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
          limits: [staleLimit],
          signIn: 'oauth-personal',
        },
      },
    })

    expect(agents.status('antigravity').limits).toHaveLength(1)
    expect(agents.status('antigravity~work').limits).toHaveLength(1)

    // Restored reading within the 1-minute cooldown skips spawning agy.
    await agents.refreshLimits('antigravity')
    expect(runProgram).not.toHaveBeenCalled()

    // Restored reading older than the 1-minute cooldown refreshes immediately (no 15-minute throttle).
    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(1)
  })

  it('reports console-managed limitsReason and skips agy -p when signed in with an API key', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      envKeySet: true,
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

  it('uses the resolved Windows executable instead of display command "agy" or node runtime (#3382)', async () => {
    const winAgy = 'C:\\Users\\Alice\\AppData\\Local\\agy\\bin\\agy.exe'
    const { agents, runProgram } = await makeAntigravityManager({
      platform: 'win32',
      binaryPath: null,
      writeDefaultAuthState: true,
      nodeRuntime: { command: 'D:\\Kettu\\Kettu.exe', env: { ELECTRON_RUN_AS_NODE: '1' } },
      sessionRouterPath: 'D:\\Kettu\\session-router.js',
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      },
      detect: (def, ctx) =>
        detectAgent(def, {
          ...ctx,
          isExecutable: async (file) => file.toLowerCase() === winAgy.toLowerCase(),
        }),
    })

    await agents.refreshLimits('antigravity', { force: true })

    expect(runProgram).toHaveBeenCalledTimes(1)
    const call = runProgram.mock.calls[0]![0]
    expect(call.program).toBe(winAgy)
    expect(call.platform).toBe('win32')
    expect(call.args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(call.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    expect(needsShell(call.program, 'win32')).toBe(false)
  })

  it('uses resolved Windows .cmd shims, custom binary paths, and .gemini/bin binaries for limits reads', async () => {
    // 1. npm-style .cmd shim on PATH unwrapped by AGY_CLI to its underlying .exe.
    const pathShim = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.cmd'
    const shimExe = 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\agy\\bin\\agy.exe'
    const shimSetup = await makeAntigravityManager({
      platform: 'win32',
      binaryPath: null,
      writeDefaultAuthState: true,
      sessionRouterPath: 'D:\\Kettu\\session-router.js',
      baseEnv: {
        Path: 'C:\\Users\\Alice\\AppData\\Roaming\\npm',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
      },
      detect: (def, ctx) =>
        detectAgent(def, {
          ...ctx,
          isExecutable: async (file) => file.toLowerCase() === pathShim.toLowerCase(),
          cliFiles: {
            isFile: async (file) => file.toLowerCase() === shimExe.toLowerCase(),
            realpath: async (file) => file,
            readText: async () => '@"%~dp0\\node_modules\\agy\\bin\\agy.exe" %*\r\n',
          },
        }),
    })

    await shimSetup.agents.refreshLimits('antigravity', { force: true })
    expect(shimSetup.runProgram).toHaveBeenCalledTimes(1)
    expect(shimSetup.runProgram.mock.calls[0]![0].program).toBe(shimExe)

    // 2. Custom configured Windows .cmd binaryPath with spaces runs through cmd.exe quoting.
    const customCmd = 'D:\\Custom Tools\\npm\\agy.cmd'
    const customSetup = await makeAntigravityManager({
      platform: 'win32',
      binaryPath: customCmd,
      writeDefaultAuthState: true,
      sessionRouterPath: 'D:\\Kettu\\session-router.js',
      detect: (def, ctx) =>
        detectAgent(def, {
          ...ctx,
          isExecutable: async (file) => file.toLowerCase() === customCmd.toLowerCase(),
        }),
    })

    await customSetup.agents.refreshLimits('antigravity', { force: true })
    expect(customSetup.runProgram).toHaveBeenCalledTimes(1)
    const customCall = customSetup.runProgram.mock.calls[0]![0]
    expect(customCall.program).toBe(customCmd)
    expect(needsShell(customCall.program, 'win32')).toBe(true)
    expect(
      spawnArguments({
        command: customCall.program,
        args: [...customCall.args],
        env: {},
        shell: needsShell(customCall.program, 'win32'),
        display: { command: customCall.program, args: [...customCall.args], env: {} },
      }),
    ).toEqual({
      file: '"D:\\Custom Tools\\npm\\agy.cmd" -p /usage --output-format json',
      args: [],
      shell: true,
    })

    // 3. Binary under %USERPROFILE%\.gemini\bin when absent from PATH.
    const geminiBin = 'C:\\Users\\Alice\\.gemini\\bin\\agy.exe'
    const geminiSetup = await makeAntigravityManager({
      platform: 'win32',
      binaryPath: null,
      writeDefaultAuthState: true,
      sessionRouterPath: 'D:\\Kettu\\session-router.js',
      detect: (def, ctx) =>
        detectAgent(def, {
          ...ctx,
          env: { ...ctx.env, USERPROFILE: 'C:\\Users\\Alice', Path: 'C:\\Windows\\System32' },
          isExecutable: async (file) => file.toLowerCase() === geminiBin.toLowerCase(),
        }),
    })

    await geminiSetup.agents.refreshLimits('antigravity', { force: true })
    expect(geminiSetup.runProgram).toHaveBeenCalledTimes(1)
    expect(geminiSetup.runProgram.mock.calls[0]![0].program).toBe(geminiBin)
  })

  it('keeps the resolved binary path for isolated accounts and running routed Antigravity sessions', async () => {
    const resolvedProgram = '/Users/me/.gemini/bin/agy'
    const routedSpec: LaunchSpec = {
      command: process.execPath,
      args: ['/kettu/router.js', '--folder-per-session', resolvedProgram, 'acp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      shell: false,
      display: { command: 'agy', args: ['acp'], env: {} },
      program: resolvedProgram,
    }
    const readyInit: AgentInit = {
      protocolVersion: 1,
      name: 'antigravity',
      version: '1.5.20',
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
      authMethods: [],
      raw: {},
    }
    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async () => readyInit,
      newSession: async () => ({ sessionId: 's1', config: [] }),
      setConfigOption: async () => [],
      register: () => {},
      unregister: () => {},
      close: () => {},
    } as unknown as AgentConnection
    const { agents, runProgram, workFolder } = await makeAntigravityManager({
      binaryPath: null,
      writeDefaultAuthState: true,
      writeWorkToken: true,
      detect: async () => ({
        state: 'available',
        adapter: null,
        spec: routedSpec,
        cli: { path: resolvedProgram, version: '1.5.20', variable: null, problem: null },
      }),
      drivers: { acp: { kind: 'process', connect: () => connection } },
      launcher: { launch: () => runningAgent() },
    })

    // Start the default agent so slot.launchSpec is active and state is ready.
    await agents.ensureReady('antigravity')
    await agents.refreshLimits('antigravity', { force: true })
    await agents.refreshLimits('antigravity~work', { force: true })

    expect(runProgram).toHaveBeenCalledTimes(2)
    expect(runProgram.mock.calls[0]![0].program).toBe(resolvedProgram)
    expect(runProgram.mock.calls[1]![0].program).toBe(resolvedProgram)
    const expectedWorkProbe = antigravityUsageProbeHome(
      workFolder,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    expect(
      process.platform === 'win32'
        ? runProgram.mock.calls[1]![0].env.USERPROFILE
        : runProgram.mock.calls[1]![0].env.HOME,
    ).toBe(expectedWorkProbe)
    expect(runProgram.mock.calls[1]![0].env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')
  })

  function makeStubConnection(initVersion = '1.5.20') {
    const readyInit: AgentInit = {
      protocolVersion: 1,
      name: 'antigravity',
      version: initVersion,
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
      authMethods: [],
      raw: {},
    }
    const targets = new Map<string, SessionTarget>()
    let nextSid = 0
    let resolvePrompt: (() => void) | null = null
    const connection = {
      closed: new Promise<void>(() => {}),
      isClosed: false,
      initialize: async () => readyInit,
      newSession: async () => ({ sessionId: `acp-${++nextSid}`, config: [] }),
      setConfigOption: async () => [],
      closeSession: async () => {},
      prompt: async () => {
        await new Promise<void>((resolve) => {
          resolvePrompt = resolve
        })
        return { stopReason: 'end_turn' as const }
      },
      cancel: async () => {
        resolvePrompt?.()
      },
      register: (sessionId: string, target: SessionTarget) => {
        targets.set(sessionId, target)
      },
      unregister: (sessionId: string) => {
        targets.delete(sessionId)
      },
      close: () => {},
    } as unknown as AgentConnection
    return {
      connection,
      targets,
      finishPrompt: () => {
        const done = resolvePrompt
        resolvePrompt = null
        done?.()
      },
    }
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it('defers background agy -p /usage polling while busy, preserves readings, and flushes once idle', async () => {
    const stub = makeStubConnection()
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      timings: { limitsMs: 10, limitsBackgroundMs: 35 },
      drivers: { acp: { kind: 'process', connect: () => stub.connection } },
      launcher: { launch: () => runningAgent() },
    })
    managers.push(agents)

    let busy = 1
    agents.hooks = {
      ...agents.hooks,
      liveSessions: (id) => (id === 'antigravity' ? 1 : 0),
      activeSessions: (id) => (id === 'antigravity' ? 1 : 0),
      busySessions: (id) => (id === 'antigravity' ? busy : 0),
    }

    const existingLimit = {
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent: 30,
      resetsAt: Date.now() + 3_600_000,
      state: 'ok' as const,
      observedAt: Date.now() - 120_000,
    }
    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: { kind: 'account', label: 'Google AI Pro', email: null },
          limits: [existingLimit],
          signIn: 'oauth-personal',
        },
      },
    })

    await agents.ensureReady('antigravity')
    agents.startLimitReads()

    // Wait across multiple background intervals while the session stays busy.
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(runProgram).not.toHaveBeenCalled()
    expect(agents.status('antigravity').limits).toEqual([existingLimit])
    expect(agents.status('antigravity').limitsError).toBeUndefined()

    // Once all sessions become idle, the deferred refresh flushes automatically.
    busy = 0
    agents.sessionActivityChanged('antigravity')
    // 需等待 runProgram 返回后的身份同步与配额写入完成，避免高负载下抢在回写前断言旧状态。
    await waitFor(
      () => runProgram.mock.calls.length >= 1 && agents.status('antigravity').limits.length === 2,
    )
    expect(runProgram.mock.calls[0]![0].args).toEqual(['-p', '/usage', '--output-format', 'json'])
    expect(agents.status('antigravity').limits.map((l) => l.window)).toEqual([
      'five_hour_gemini_models',
      'seven_day_claude_and_gpt_models',
    ])
  })

  it('keeps polling idle isolated accounts without cross-blocking when another account is busy', async () => {
    const defaultStub = makeStubConnection()
    const workStub = makeStubConnection()
    const { agents, runProgram, workFolder } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      writeWorkToken: true,
      timings: { limitsMs: 10, limitsBackgroundMs: 35 },
      drivers: {
        acp: {
          kind: 'process',
          connect: (_transport, { home }) =>
            home === workFolder ? workStub.connection : defaultStub.connection,
        },
      },
      launcher: { launch: () => runningAgent() },
    })
    managers.push(agents)

    let defaultBusy = 1
    agents.hooks = {
      ...agents.hooks,
      liveSessions: () => 1,
      activeSessions: () => 1,
      busySessions: (id) => (id === 'antigravity' ? defaultBusy : 0),
    }

    await agents.ensureReady('antigravity')
    await agents.ensureReady('antigravity~work')
    agents.startLimitReads()

    const expectedWorkProbe = antigravityUsageProbeHome(
      workFolder,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    // The idle isolated account polls normally while the busy default account is deferred.
    await waitFor(() => runProgram.mock.calls.length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const calledHomes = runProgram.mock.calls.map(([opts]) =>
      process.platform === 'win32' ? opts.env.USERPROFILE : opts.env.HOME,
    )
    expect(calledHomes.every((home) => home === expectedWorkProbe)).toBe(true)

    // Releasing the busy default account flushes only its deferred read.
    defaultBusy = 0
    agents.sessionActivityChanged('antigravity')
    await waitFor(() =>
      runProgram.mock.calls.some(
        ([opts]) =>
          (process.platform === 'win32' ? opts.env.USERPROFILE : opts.env.HOME) !==
          expectedWorkProbe,
      ),
    )
  })

  it('still honors explicit force: true refreshes while busy and clears deferred state', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      timings: { limitsMs: 60_000 },
    })
    managers.push(agents)

    let busy = 1
    agents.hooks = {
      ...agents.hooks,
      busySessions: () => busy,
    }

    // Non-forced read defers while busy.
    await agents.refreshLimits('antigravity')
    expect(runProgram).not.toHaveBeenCalled()

    // Explicit force: true still respects the user's manual refresh.
    await agents.refreshLimits('antigravity', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(1)

    // Becoming idle inside the cooldown window does not trigger a redundant read.
    busy = 0
    agents.sessionActivityChanged('antigravity')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(runProgram).toHaveBeenCalledTimes(1)
  })

  it('skips background agy -p /usage during running turns, approvals, background tasks, and subagents via SessionManager', async () => {
    const stub = makeStubConnection()
    const captured: { hooks: ConnectionHooks | null } = { hooks: null }
    const { agents, runProgram, root } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      timings: { limitsMs: 10, limitsBackgroundMs: 35 },
      drivers: {
        acp: {
          kind: 'process',
          connect: (_transport, { hooks }) => {
            captured.hooks = hooks
            return stub.connection
          },
        },
      },
      launcher: { launch: () => runningAgent() },
    })
    managers.push(agents)

    const repo = path.join(root, 'repo')
    await mkdir(repo, { recursive: true })
    const log = () => {}
    const sessions = new SessionManager({
      platform: process.platform === 'win32' ? 'win32' : process.platform,
      agents,
      projects: {
        list: () => [{ path: repo, name: 'repo' }],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file: sessionsFile(root, log),
      returned: returnedFile(root, log),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({}, { get: () => () => {} }) as SessionEvents,
      settings: () => ({ startModes: {}, promptSuggestions: false, sessionTitles: false }) as never,
      timings: {
        flushMs: 5,
        releaseHiddenMs: 60_000,
        releaseShownMs: 60_000,
        releaseUnusedMs: 60_000,
      },
    })
    await sessions.load()

    try {
      const created = await sessions.create({ agentId: 'antigravity', projectPath: repo })
      await waitFor(() => sessions.summary(created.id).status === 'ready')
      const acpId = [...stub.targets.keys()][0]!
      const target = stub.targets.get(acpId)!

      // 1. Start a running turn: background polling must skip `agy -p /usage`.
      await sessions.prompt(created.id, [{ type: 'text', text: 'long turn' }])
      await waitFor(() => sessions.summary(created.id).status === 'running')
      expect(captured.hooks?.isBusy?.()).toBe(true)

      agents.startLimitReads()
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(runProgram).not.toHaveBeenCalled()

      // 2. Enter awaiting_permission while the turn is active: still busy and skipped.
      const permAbort = new AbortController()
      const permPromise = target.requestPermission(
        {
          toolCallId: 'tool-1',
          toolEntryId: 'tool-1',
          options: [{ id: 'allow', name: 'Allow', kind: 'allow_once' }],
          output: {
            patches: [
              {
                op: 'entry.add',
                entry: {
                  id: 'tool-1',
                  kind: 'tool',
                  title: 'Run command',
                  toolKind: 'execute',
                  status: 'in_progress',
                  locations: [],
                  content: [],
                  permission: null,
                  permissionResult: null,
                },
              },
            ],
            effects: [],
          },
        },
        permAbort.signal,
      )
      await waitFor(() => sessions.summary(created.id).status === 'awaiting_permission')
      expect(agents.hooks.busySessions?.('antigravity')).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(runProgram).not.toHaveBeenCalled()

      // 3. Register an active background task before answering permission and ending the turn.
      target.apply({
        patches: [],
        effects: [
          { kind: 'backgroundRunning', running: true, listed: true },
          {
            kind: 'tasks',
            tasks: [
              {
                id: 'bg-1',
                kind: 'shell',
                title: 'dev server',
                status: 'running',
                startedAt: 1,
                endedAt: null,
                summary: null,
              },
            ],
          },
        ],
      })
      permAbort.abort()
      await permPromise.catch(() => {})
      stub.finishPrompt()
      await waitFor(() => sessions.summary(created.id).status === 'ready')

      // Still busy because the background command is running: must NOT flush yet.
      expect(agents.hooks.busySessions?.('antigravity')).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 90))
      expect(runProgram).not.toHaveBeenCalled()

      // 4. Register a running subagent while clearing the background shell task and backgroundRunning.
      target.apply({
        patches: [],
        effects: [
          {
            kind: 'subagent',
            sessionId: 'sub-1',
            description: 'Background helper',
            state: { kind: 'running' },
          },
          { kind: 'backgroundRunning', running: false, listed: false },
          {
            kind: 'tasks',
            tasks: [
              {
                id: 'bg-1',
                kind: 'shell',
                title: 'dev server',
                status: 'completed',
                startedAt: 1,
                endedAt: 2,
                summary: null,
              },
            ],
          },
        ],
      })
      expect(agents.hooks.busySessions?.('antigravity')).toBe(1)
      await new Promise((resolve) => setTimeout(resolve, 90))
      expect(runProgram).not.toHaveBeenCalled()

      // 5. Complete the subagent: session is now fully idle -> flushes!
      target.apply({
        patches: [],
        effects: [
          {
            kind: 'subagent',
            sessionId: 'sub-1',
            description: 'Background helper',
            state: { kind: 'idle', stopReason: 'end_turn', error: null, tokens: null },
          },
        ],
      })
      expect(agents.hooks.busySessions?.('antigravity')).toBe(0)
      expect(captured.hooks?.isBusy?.()).toBe(false)

      await waitFor(() => runProgram.mock.calls.length >= 1)
      expect(runProgram.mock.calls[0]![0].args).toEqual(['-p', '/usage', '--output-format', 'json'])

      // 6. While the connected session remains idle, subsequent background polls run normally.
      const beforeNextPoll = runProgram.mock.calls.length
      await waitFor(() => runProgram.mock.calls.length > beforeNextPoll)
    } finally {
      sessions.shutdown()
      await sessions.flush()
    }
  })

  it('refreshes isolated file-token accounts immediately even while their sessions are busy', async () => {
    const { agents, runProgram, workFolder } = await makeAntigravityManager({
      writeWorkToken: true,
      timings: { limitsMs: 10 },
    })
    managers.push(agents)

    // 独立账号有忙碌会话时，因探针运行在不含 conversations 的隔离目录，应直接刷新而不延后。
    agents.hooks = {
      ...agents.hooks,
      busySessions: (id) => (id === 'antigravity~work' ? 2 : 0),
    }

    await agents.refreshLimits('antigravity~work')
    expect(runProgram).toHaveBeenCalledTimes(1)
    const expectedWorkProbe = antigravityUsageProbeHome(
      workFolder,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    expect(
      process.platform === 'win32'
        ? runProgram.mock.calls[0]![0].env.USERPROFILE
        : runProgram.mock.calls[0]![0].env.HOME,
    ).toBe(expectedWorkProbe)
    expect(agents.status('antigravity~work').limits).toHaveLength(2)
  })

  it('refreshes default Antigravity immediately on idle transition once cooldown has passed even without a prior deferred poll', async () => {
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      timings: { limitsMs: 60_000 },
    })
    managers.push(agents)

    let busy = 1
    agents.hooks = {
      ...agents.hooks,
      busySessions: () => busy,
    }
    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: { kind: 'account', label: 'Google AI Pro', email: null },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 30,
              resetsAt: Date.now() + 3_600_000,
              state: 'ok',
              observedAt: Date.now() - 120_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })

    // 未曾被 5 分钟后台定时撞上延后，但对话结束转为空闲且距上次读已超 60 秒，应立即补刷。
    busy = 0
    agents.sessionActivityChanged('antigravity')
    // 需等待后台刷新将最新配额回写至状态，避免仅检测到 runProgram 调用就提前断言。
    await waitFor(
      () => runProgram.mock.calls.length === 1 && agents.status('antigravity').limits.length === 2,
    )
    expect(agents.status('antigravity').limits).toHaveLength(2)
  })

  it('bypasses the 60s cooldown when a cached window has expired and refreshes idle expired Antigravity accounts in background', async () => {
    const { agents, runProgram, launch } = await makeAntigravityManager({
      writeWorkToken: true,
      timings: { limitsMs: 60_000, limitsBackgroundMs: 35 },
    })
    managers.push(agents)

    const now = Date.now()
    // 模拟冷启动恢复：4 小时前读取且重置时刻已过的旧快照，账号无活跃会话且尚未调用过 refreshAccount。
    agents.restore({
      version: 1,
      agents: {
        'antigravity~work': {
          account: { kind: 'account', label: 'Google AI Pro', email: 'work@example.com' },
          limits: [
            {
              window: 'seven_day_claude_and_gpt_models',
              label: 'Weekly · Claude and GPT models',
              usedPercent: 100,
              resetsAt: now - 60_000,
              state: 'reached',
              observedAt: now - 4 * 3_600_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })
    agents.startLimitReads()
    // 先等待首次后台刷新把新配额写回状态，再等 in-flight limitsRun 彻底结算清空，
    // 防止高负载下后续 restore / refreshLimits 撞上仍在收尾的首次请求而被复用或覆写。
    await waitFor(
      () =>
        runProgram.mock.calls.length >= 1 && agents.status('antigravity~work').limits.length === 2,
    )
    await agents.refreshLimits('antigravity~work')
    expect(launch).not.toHaveBeenCalled()

    // 再次写入一个刚刚过期（15 秒前观测、5 秒前重置）的窗口，验证即使未满 60 秒常规冷却也能立刻补刷且不拉起 ACP 进程。
    const expiredAt = Date.now() - 5_000
    agents.restore({
      version: 1,
      agents: {
        'antigravity~work': {
          account: { kind: 'account', label: 'Google AI Pro', email: 'work@example.com' },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 80,
              resetsAt: expiredAt,
              state: 'ok',
              observedAt: expiredAt - 10_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })
    await agents.refreshLimits('antigravity~work')
    expect(runProgram.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(launch).not.toHaveBeenCalled()
  })

  it('refreshes inside normal cooldown with skipCooldown: true while still deferring when default Antigravity is busy', async () => {
    let remaining = 0
    const { agents, runProgram } = await makeAntigravityManager({
      writeDefaultAuthState: true,
      timings: { limitsMs: 60_000 },
    })
    managers.push(agents)

    runProgram.mockImplementation(async () => {
      const stdout = JSON.stringify({
        conversation_id: '',
        status: 'SUCCESS',
        duration_seconds: 0,
        num_turns: 0,
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Claude and GPT models',
                description: 'Models within this group: Claude Opus 5.5',
                buckets: [
                  {
                    id: '3p-weekly',
                    window: 'weekly',
                    remaining_fraction: remaining,
                    reset_time: new Date(Date.now() + 3 * 24 * 3_600_000).toISOString(),
                  },
                ],
              },
            ],
          },
        },
      })
      const output = new TextRing(16 * 1024)
      output.push(stdout)
      return {
        code: 0,
        signal: null,
        stdout,
        output,
        timedOut: false,
        aborted: false,
      }
    })

    let busy = 0
    agents.hooks = {
      ...agents.hooks,
      busySessions: () => busy,
    }

    // 首次读取命中 100% 用尽（尚未到 resetsAt）。
    await agents.refreshLimits('antigravity')
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(100)

    // 模拟 15 秒前已读过缓存（处于常规 60s 冷却内，但超过 10s 短防抖）且官方提前重置额度为 0% 已用。
    remaining = 1
    const restoredAt = Date.now() - 15_000
    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: { kind: 'account', label: 'Google AI Pro', email: 'me@example.com' },
          limits: [
            {
              window: 'seven_day_claude_and_gpt_models',
              label: 'Weekly · Claude and GPT models',
              usedPercent: 100,
              resetsAt: Date.now() + 3 * 24 * 3_600_000,
              state: 'reached',
              observedAt: restoredAt,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })

    // 活跃会话忙碌期间，skipCooldown 仍遵守忙碌避让，不强行拉起 agy 干扰会话。
    busy = 1
    await agents.refreshLimits('antigravity', { skipCooldown: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(1)

    // 会话空闲后，即使未满 60s 常规冷却，skipCooldown 也能立即读回官方重置后的 0% 额度。
    busy = 0
    await agents.refreshLimits('antigravity', { skipCooldown: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(2)
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(0)
  })
})
