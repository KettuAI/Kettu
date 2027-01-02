// An agent's plan limits stay with the account they were read of: what an account before a switch
// still answers, kept or pushes never shows as the new one's (#10175). Every sign-in here is a fake
// in a temporary home, and `agy` is a stub.

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { planAccountKeys } from '@shared/plan-accounts'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { CLAUDE_CODE } from '../agents/claude-code'
import { CODEX } from '../agents/codex'
import { antigravityTokenFile, antigravityUsageProbeHome } from '../antigravity-token'
import type { AgentConnection, ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { TextRing } from '../ring'
import { withLimitsResponseAt } from '../session-updates'
import { EnvironmentService } from '../shell-env'
import type { AgentsFile } from '../storage'
import { tempFolder } from '../testing/temp'

const AGY: AgentId = 'antigravity'
const OWN: AgentId = 'antigravity~work'
const WINDOW = 'five_hour_gemini_models'
/** What each fake account has used, so a number tells whose it is. */
const USED: Record<string, number> = {
  'a@example.com': 10,
  'b@example.com': 60,
  'c@example.com': 90,
}

const managers: AgentManager[] = []
afterEach(async () => {
  for (const agents of managers.splice(0)) await agents.stopAll()
})

function limit(usedPercent: number): PlanLimit {
  const now = Date.now()
  return {
    window: WINDOW,
    label: '5-hour · Gemini Models',
    usedPercent,
    resetsAt: now + 3_600_000,
    state: 'ok',
    observedAt: now,
  }
}

function usageRun(usedPercent: number): ProgramRun {
  const stdout = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: (100 - usedPercent) / 100,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })
  const output = new TextRing(4096)
  output.push(stdout)
  return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout }
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open }
}

interface Computer {
  agents: AgentManager
  home: string
  ownHome: string
  hooks: () => ConnectionHooks
  /** Sessions running a turn, which keep the process of the account they started on. */
  busy: { count: number }
  /** How often a process was stopped. */
  stops: () => number
  /** What was kept for the next start. */
  remembered: () => AgentsFile
  /** Signs the fake `agy` in to `email`, as its own sign-in does. */
  signIn: (email: string) => Promise<void>
  /** Switches the account in Kettu. */
  switchTo: (email: string, agentId?: AgentId) => Promise<void>
  used: (agentId?: AgentId) => number | null
  refresh: (force?: boolean, agentId?: AgentId) => Promise<void>
}

async function computer(options?: {
  /** Answers `agy usage`; by default with the numbers of the account signed in. */
  usage?: (run: ProgramOptions, email: string) => Promise<ProgramRun>
  readLiveLimits?: () => Promise<PlanLimit[] | null>
  finishLogin?: () => Promise<void>
  own?: boolean
  start?: boolean
}): Promise<Computer> {
  const home = await tempFolder('kettu-limits-owner-')
  const ownHome = path.join(home, 'own')
  const program = path.join(home, 'agy')
  await writeFile(program, '#!/bin/sh\necho 1.5.31\n', { mode: 0o755 })
  const busy = { count: 0 }
  let current = ''
  let hooks!: ConnectionHooks
  let stops = 0
  let logs = 0
  let remembered: AgentsFile = { version: 1, agents: {} }

  const settings = {
    ...DEFAULT_SETTINGS,
    locale: 'en',
    initialSetupDone: true,
    agents: { antigravity: { enabled: true, binaryPath: program } },
    addedAgents: options?.own
      ? [{ id: OWN, harnessId: 'antigravity', name: 'Work', configDir: ownHome }]
      : [],
    disabledAgents: [],
    usage: { fromComputer: false },
    downloadService: false,
  } as unknown as HostSettings

  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, ctx) => {
      hooks = ctx.hooks
      return {
        isClosed: false,
        closed: new Promise<void>(() => {}),
        hiddenSessions: false,
        unpromptedSessions: true,
        initialize: async () => ({
          name: 'Antigravity ACP Server',
          version: '1.5.31',
          capabilities: {
            loadSession: true,
            listSessions: true,
            resumeSession: true,
            closeSession: true,
            deleteSession: false,
            forkSession: true,
            forkAtMessage: true,
            ownTitles: 'listed' as const,
            logout: true,
            steering: true,
            prompt: { image: true, audio: false, embeddedContext: true },
          },
          authMethods: [],
          raw: null,
        }),
        newSession: async () => {
          ctx.hooks.signInShown?.('oauth-personal')
          return { sessionId: 'hidden', config: [] }
        },
        removeHidden: async () => {},
        close: () => {},
        ...(options?.readLiveLimits ? { readLiveLimits: options.readLiveLimits } : {}),
      } as unknown as AgentConnection
    },
  }

  const signIn = async (email: string): Promise<void> => {
    current = email
    const folder = path.join(home, '.gemini', 'antigravity-cli', 'log')
    await mkdir(folder, { recursive: true })
    const second = String(logs++).padStart(2, '0')
    await writeFile(
      path.join(folder, `cli-20261217_0900${second}.log`),
      `I1217 09:00:${second}.100000 1 server_oauth.go:221] applyAuthResult: email=${email}\n`,
    )
  }

  const platform = process.platform
  const nodeRuntime = { command: process.execPath, env: {} }
  const agents = new AgentManager({
    catalog: [ANTIGRAVITY],
    platform,
    nodeRuntime,
    appVersion: '1.0.0-test',
    env: new EnvironmentService({
      platform,
      nodeRuntime,
      baseEnv: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '' },
      resolve: async ({ baseEnv }) => ({
        env: baseEnv,
        source: 'inherited',
        shell: null,
        durationMs: 0,
        warning: null,
      }),
      probe: async () => ({ nodeVersion: null, npmPath: null, nodePath: null }),
    }),
    settings: () => settings,
    adaptersDir: path.join(home, 'adapters'),
    reportsDir: path.join(home, 'reports'),
    diagnostics: new Diagnostics(),
    drivers: { 'acp-providers': driver },
    launcher: {
      launch: () => {
        let exit!: (info: { code: number; signal: null; stderr: string }) => void
        const exited = new Promise<{ code: number; signal: null; stderr: string }>(
          (resolve) => (exit = resolve),
        )
        return {
          transport: { kind: 'stdio', stdin: null, stdout: null },
          pid: 4242,
          startedAt: Date.now(),
          exited,
          stop: () => {
            stops++
            exit({ code: 0, signal: null, stderr: '' })
            return exited
          },
        } as never
      },
    },
    probeCli: async () => ({ version: '1.5.31' }),
    runProgram: async (run) =>
      options?.usage ? options.usage(run, current) : usageRun(USED[current]!),
    // No cooldown, so every refresh asks.
    timings: { limitsMs: 0, limitsBackgroundMs: 300_000, antigravityUsageRetryDelaysMs: [] },
    status: () => {},
    remember: (file) => {
      remembered = file
    },
    processes: () => {},
    authCommands: () => {},
  })
  managers.push(agents)
  agents.hooks = {
    liveSessions: () => busy.count,
    busySessions: () => busy.count,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: async () => {},
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }
  let login: () => Promise<void> = async () => {}
  Reflect.set(agents, 'agyLogin', {
    finish: async () => {
      await options?.finishLogin?.()
      await login()
    },
    cancel: () => {},
    dispose: () => {},
  })
  await agents.detectAll()

  const used = (agentId = AGY): number | null => {
    const found = agents.status(agentId).limits.find((item) => item.window === WINDOW)
    return found?.usedPercent == null ? null : Math.round(found.usedPercent)
  }
  if (options?.start !== false) {
    await signIn('a@example.com')
    await agents.ensureReady(AGY)
    hooks.signInShown?.('oauth-personal')
    await vi.waitFor(() => expect(agents.status(AGY).account?.email).toBe('a@example.com'))
  }
  return {
    agents,
    home,
    ownHome,
    hooks: () => hooks,
    busy,
    stops: () => stops,
    remembered: () => remembered,
    signIn,
    switchTo: async (email, agentId = AGY) => {
      login = () => (agentId === OWN ? signInOwn(ownHome, email) : signIn(email))
      await agents.finishAntigravityLogin(agentId, 'code')
      hooks.signInShown?.('oauth-personal')
    },
    used,
    refresh: (force = false, agentId = AGY) =>
      agents.refreshLimits(agentId, { force, probePlan: false }),
  }
}

/** A fake sign-in kept in a folder of its own. */
async function signInOwn(home: string, email: string): Promise<void> {
  const file = antigravityTokenFile(home, process.platform)
  await mkdir(path.dirname(file), { recursive: true })
  const token = {
    access_token: `fake-${email}`,
    refresh_token: `fake-refresh-${email}`,
    expiry: '2099-01-01T00:00:00Z',
  }
  await writeFile(file, JSON.stringify({ auth_method: 'consumer', email, token }))
}

describe('Antigravity limits after an account switch', () => {
  it('drops the reading of the old account that arrives late', async () => {
    const late = gate()
    let asked = 0
    const pc = await computer({
      readLiveLimits: async () => {
        asked++
        await late.opened
        return [limit(USED['a@example.com']!)]
      },
    })
    await vi.waitFor(() => expect(pc.used()).toBe(10))
    pc.busy.count = 1
    const reading = pc.refresh()
    await vi.waitFor(() => expect(asked).toBe(1))

    await pc.switchTo('b@example.com')
    expect(pc.agents.status(AGY).account?.email).toBe('b@example.com')
    expect(pc.agents.status(AGY)).toMatchObject({ limits: [], limitsPending: true })

    late.open()
    await reading
    expect(pc.used()).not.toBe(10)

    pc.busy.count = 0
    await pc.refresh(true)
    expect(pc.used()).toBe(60)
    expect(pc.agents.status(AGY).limitsPending).toBeUndefined()
  })

  it('takes nothing from the old process while its turn goes on, and does not stop it', async () => {
    const readLiveLimits = vi.fn<() => Promise<PlanLimit[] | null>>(async () => [
      limit(USED['a@example.com']!),
    ])
    const pc = await computer({ readLiveLimits })
    await vi.waitFor(() => expect(pc.used()).toBe(10))
    pc.busy.count = 1
    const old = pc.hooks()
    const stopped = pc.stops()
    await pc.switchTo('b@example.com')
    await pc.refresh(true)
    await vi.waitFor(() => expect(pc.used()).toBe(60))
    readLiveLimits.mockClear()

    // Put the slot in a deferred/held state, then signal liveLimitsReady on the old process.
    readLiveLimits.mockResolvedValueOnce(null)
    await pc.refresh()
    old.limitsObserved?.([limit(USED['a@example.com']!)], Date.now())
    old.balances?.([{ label: 'credits', amount: 5, currency: 'credits' }])
    old.limitsAdminManaged?.(Date.now())
    old.liveLimitsReady?.()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(readLiveLimits).not.toHaveBeenCalled()
    expect(pc.used()).toBe(60)
    expect(pc.agents.status(AGY).balances ?? []).toEqual([])
    expect(pc.stops()).toBe(stopped)

    // Once the turn is done, the process goes and the next one is on the new account.
    pc.busy.count = 0
    pc.agents.sessionsChanged(AGY)
    await vi.waitFor(() => expect(pc.stops()).toBe(stopped + 1))
    await pc.agents.ensureReady(AGY)
    pc.hooks().limitsObserved?.([limit(61)], Date.now())
    expect(pc.used()).toBe(61)
  })

  it('reads again when the account changes under `agy usage`', async () => {
    const late = gate()
    let runs = 0
    const pc = await computer({
      usage: async (_run, email) => {
        runs++
        if (email === 'a@example.com' && runs > 1) await late.opened
        return usageRun(USED[email]!)
      },
    })
    await vi.waitFor(() => expect(pc.used()).toBe(10))
    const reading = pc.refresh(true)
    await vi.waitFor(() => expect(runs).toBe(2))
    // Changed in a terminal, so nothing cancels the read.
    await pc.signIn('b@example.com')
    late.open()
    await reading
    expect(pc.used()).toBe(60)
    expect(runs).toBe(3)
  })

  it('reads with nothing the old account left in the folder of the usage reads', async () => {
    const seen: string[][] = []
    const pc = await computer({
      own: true,
      start: false,
      usage: async (run) => {
        const folder = path.join(run.env.HOME!, '.gemini', 'antigravity-cli')
        seen.push(await readdir(folder))
        const stale = seen.at(-1)!.includes('antigravity-oauth-token-unified-session')
        const token = await readFile(antigravityTokenFile(run.env.HOME!, process.platform), 'utf8')
        const email = stale ? 'a@example.com' : (JSON.parse(token) as { email: string }).email
        return usageRun(USED[email]!)
      },
    })
    await signInOwn(pc.ownHome, 'a@example.com')
    await pc.refresh(true, OWN)
    expect(pc.used(OWN)).toBe(10)

    // A read cut short by a crash leaves its copies behind.
    const probe = path.join(
      antigravityUsageProbeHome(pc.ownHome, process.platform),
      '.gemini',
      'antigravity-cli',
    )
    const leaveBehind = async (): Promise<void> => {
      await mkdir(probe, { recursive: true })
      await writeFile(path.join(probe, 'antigravity-oauth-token-unified-session'), 'old')
    }
    await leaveBehind()
    await signInOwn(pc.ownHome, 'b@example.com')
    await pc.refresh(true, OWN)
    expect(pc.used(OWN)).toBe(60)

    await leaveBehind()
    await pc.switchTo('c@example.com', OWN)
    await vi.waitFor(() => expect(pc.used(OWN)).toBe(90))
    expect(seen.flat()).not.toContain('antigravity-oauth-token-unified-session')
  })

  it('shows the last account after two quick switches', async () => {
    const late = { a: gate(), b: gate() }
    const asked: string[] = []
    const pc = await computer({
      usage: async (_run, email) => {
        asked.push(email)
        if (email === 'a@example.com' && asked.length > 1) await late.a.opened
        if (email === 'b@example.com') await late.b.opened
        return usageRun(USED[email]!)
      },
    })
    await vi.waitFor(() => expect(pc.used()).toBe(10))
    const reading = pc.refresh(true)
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    late.a.open()
    await pc.switchTo('b@example.com')
    await vi.waitFor(() => expect(asked).toContain('b@example.com'))
    late.b.open()
    await pc.switchTo('c@example.com')
    await reading
    await vi.waitFor(() => expect(pc.used()).toBe(90))
    await pc.refresh()
    expect(pc.used()).toBe(90)
    expect(pc.agents.status(AGY).account?.email).toBe('c@example.com')
  })

  it('keeps the numbers through a failed switch, and takes them back after a return', async () => {
    let fails = true
    const pc = await computer({
      finishLogin: async () => {
        if (fails) throw new Error('the code was refused')
      },
      readLiveLimits: async () => [limit(USED['b@example.com']!)],
    })
    await vi.waitFor(() => expect(pc.used()).toBe(10))
    await expect(pc.switchTo('b@example.com')).rejects.toThrow('refused')
    expect(pc.agents.status(AGY).account?.email).toBe('a@example.com')
    expect(pc.used()).toBe(10)

    fails = false
    await pc.switchTo('b@example.com')
    await vi.waitFor(() => expect(pc.used()).toBe(60))
    await pc.agents.ensureReady(AGY)
    pc.busy.count = 1
    await pc.switchTo('a@example.com')
    await pc.refresh()
    expect(pc.used()).not.toBe(60)
    await pc.refresh(true)
    await vi.waitFor(() => expect(pc.used()).toBe(10))
  })

  it.each([
    ['with the account they are for', true],
    ['from a version that did not note it', false],
  ])('drops kept limits of another account after a restart, %s', async (_name, noted) => {
    const before = await computer()
    await vi.waitFor(() => expect(before.used()).toBe(10))
    const kept = before.remembered().agents[AGY]!
    // Hashes only: the account is not named a second time.
    expect(kept.limitsOwner).toEqual({ email: expect.stringMatching(/^[0-9a-f]{64}$/) })

    const after = await computer({ start: false })
    await after.signIn('b@example.com')
    const { limitsOwner, ...rest } = kept
    const file: AgentsFile = {
      version: 1,
      agents: { [AGY]: { ...rest, account: null, ...(noted ? { limitsOwner } : {}) } },
    }
    delete file.agents[AGY]!.acceptedEmail
    after.agents.restore(file)
    await after.agents.checkSharedAccount(AGY)
    expect(after.used()).toBeNull()
    await after.refresh(true)
    expect(after.used()).toBe(60)
  })

  it('keeps the limits of the same account through a restart', async () => {
    const before = await computer()
    await vi.waitFor(() => expect(before.used()).toBe(10))
    const after = await computer({ start: false })
    await after.signIn('a@example.com')
    after.agents.restore(before.remembered())
    await after.agents.checkSharedAccount(AGY)
    expect(after.used()).toBe(10)
  })

  it('tells the accounts of two computers apart through a switch on one', async () => {
    const [one, two] = [await computer(), await computer()]
    await two.switchTo('b@example.com')
    await vi.waitFor(() => expect([one.used(), two.used()]).toEqual([10, 60]))
    await one.switchTo('c@example.com')
    await vi.waitFor(() => expect([one.used(), two.used()]).toEqual([90, 60]))
    const statuses = [one.agents.status(AGY), two.agents.status(AGY)]
    const keys = planAccountKeys(statuses)
    expect(new Set(statuses.map((status) => keys.of(status))).size).toBe(2)
    await rm(one.home, { recursive: true, force: true }).catch(() => {})
  })
})

describe('the limits of any agent after an account switch', () => {
  it('drops the reading that began before the switch and reads again', async () => {
    const home = await tempFolder('kettu-limits-owner-codex-')
    const program = path.join(home, 'codex')
    await writeFile(program, '#!/bin/sh\n', { mode: 0o755 })
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const late = gate()
    const account = (email: string): AgentAccount => ({ kind: 'account', label: 'Plus', email })
    let current = 'a@example.com'
    let reads = 0
    let hooks!: ConnectionHooks
    const agents = new AgentManager({
      catalog: [CODEX],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: home, CODEX_HOME: path.join(home, '.codex'), PATH: '' },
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
          agents: { codex: { enabled: true, binaryPath: program } },
          addedAgents: [],
          disabledAgents: [],
          usage: { fromComputer: false },
          downloadService: false,
        }) as unknown as HostSettings,
      adaptersDir: path.join(home, 'adapters'),
      reportsDir: path.join(home, 'reports'),
      diagnostics: new Diagnostics(),
      drivers: {
        'codex-app-server': {
          kind: 'process',
          reads: { limits: true },
          connect: (_transport, ctx) => {
            hooks = ctx.hooks
            return {
              isClosed: false,
              closed: new Promise<void>(() => {}),
              initialize: async () => ({
                name: 'codex',
                version: '0.177.0',
                authMethods: [],
                raw: {},
                capabilities: { authStatus: true, prompt: {} },
              }),
              readAuthStatus: async () => hooks.account(account(current)),
              readLimits: async () => {
                const email = current
                if (++reads === 2) await late.opened
                return [limit(USED[email]!)]
              },
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      launcher: {
        launch: () => {
          const exited = new Promise<never>(() => {})
          return {
            transport: { kind: 'stdio', stdin: null, stdout: null },
            pid: 4243,
            startedAt: Date.now(),
            exited,
            stop: async () => ({ code: 0, signal: null }),
          } as never
        },
      },
      probeCli: async () => ({ version: '0.177.0' }),
      timings: { limitsMs: 0 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    managers.push(agents)
    agents.hooks = {
      liveSessions: () => 1,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    const used = (): (number | null)[] => agents.status('codex').limits.map((l) => l.usedPercent)
    await agents.detectAll()
    await agents.ensureReady('codex')
    hooks.account(account(current))
    await agents.refreshLimits('codex', { force: true })
    expect(used()).toEqual([10])

    const reading = agents.refreshLimits('codex', { force: true })
    await vi.waitFor(() => expect(reads).toBe(2))
    current = 'b@example.com'
    hooks.account(account(current))
    expect(used()).toEqual([])
    late.open()
    await reading
    expect(used()).toEqual([60])
  })

  it('keeps fresher Claude Code rate_limit_event quota over stale reads in the same window, drops on reset, and isolates accounts', async () => {
    const home = await tempFolder('kettu-claude-limits-monotonic-')
    const platform = process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const resetWindow1 = Date.now() + 3_600_000
    const resetWindow2 = resetWindow1 + 5 * 3_600_000
    const claudeWork = 'claude-code~work' as AgentId
    const hooksByAgent = new Map<AgentId, ConnectionHooks>()
    const nextReadByAgent = new Map<AgentId, PlanLimit[]>()
    const connectOrder: AgentId[] = ['claude-code', claudeWork]
    const agents = new AgentManager({
      catalog: [CLAUDE_CODE],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      homeDir: home,
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: home, USERPROFILE: home, PATH: '/usr/bin' },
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
          agents: { 'claude-code': { enabled: true }, [claudeWork]: { enabled: true } },
          addedAgents: [{ id: claudeWork, harness: 'claude-code', name: 'Claude Work' }],
          disabledAgents: [],
          usage: { fromComputer: false },
          downloadService: false,
        }) as unknown as HostSettings,
      adaptersDir: path.join(home, 'adapters'),
      reportsDir: path.join(home, 'reports'),
      diagnostics: new Diagnostics(),
      detect: async () => ({
        state: 'available',
        spec: {
          command: path.join(home, 'sdk.mjs'),
          args: [],
          env: {},
          shell: false,
          display: { command: path.join(home, 'sdk.mjs'), args: [], env: {} },
          cli: path.join(home, 'claude'),
        },
        adapter: null,
        cli: { path: path.join(home, 'claude'), version: '2.1.356', variable: null, problem: null },
      }),
      drivers: {
        'claude-sdk': {
          kind: 'hosted',
          reads: { limits: true },
          connect: (ctx) => {
            const agentId = connectOrder.shift()!
            hooksByAgent.set(agentId, ctx.hooks)
            return {
              isClosed: false,
              closed: new Promise<void>(() => {}),
              initialize: async () => ({
                name: 'Claude Code',
                version: '2.1.356',
                authMethods: [],
                raw: {},
                capabilities: { prompt: {} },
              }),
              readLimits: async () => nextReadByAgent.get(agentId) ?? [],
              close: () => {},
            } as unknown as AgentConnection
          },
        },
      },
      launcher: {
        launch: () => {
          throw new Error('hosted')
        },
      },
      timings: { limitsMs: 0 },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    managers.push(agents)
    agents.hooks = {
      liveSessions: () => 1,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }

    await agents.detectAll()
    await agents.ensureReady('claude-code')
    await agents.ensureReady(claudeWork)
    const claudeAccount = (email: string): AgentAccount => ({
      kind: 'account',
      label: 'Claude Team',
      email,
    })
    hooksByAgent.get('claude-code')!.account(claudeAccount('a@example.com'))
    hooksByAgent.get(claudeWork)!.account(claudeAccount('b@example.com'))

    // 1. Live rate_limit_event pushes 90% warning on claude-code for resetWindow1.
    const liveAt = Date.now()
    agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 90,
      resetsAt: resetWindow1,
      state: 'warning',
      observedAt: liveAt,
    })

    // Stale refreshLimits from an earlier API response returning 50% for the same resetWindow1 must not regress 90% warning.
    nextReadByAgent.set(
      'claude-code',
      withLimitsResponseAt(
        [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 50,
            resetsAt: resetWindow1,
            state: 'ok',
            observedAt: liveAt + 100,
          },
        ],
        liveAt - 500,
      ),
    )
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').limits).toEqual([
      expect.objectContaining({
        window: 'five_hour',
        usedPercent: 90,
        state: 'warning',
        resetsAt: resetWindow1,
      }),
    ])

    // 1b. A fresher response (>= before.observedAt) in the same window lets 90% warning drop to 10% (both 5-hour and weekly).
    const weeklyReset = resetWindow1 + 6 * 86_400_000
    agents.setLimit('claude-code', {
      window: 'seven_day',
      label: 'Weekly',
      usedPercent: 90,
      resetsAt: weeklyReset,
      state: 'warning',
      observedAt: liveAt,
    })
    nextReadByAgent.set(
      'claude-code',
      withLimitsResponseAt(
        [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 10,
            resetsAt: resetWindow1,
            state: 'ok',
            observedAt: liveAt + 150,
          },
          {
            window: 'seven_day',
            label: 'Weekly',
            usedPercent: 10,
            resetsAt: weeklyReset,
            state: 'ok',
            observedAt: liveAt + 150,
          },
        ],
        liveAt + 100,
      ),
    )
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 10, resetsAt: resetWindow1 }),
      expect.objectContaining({ window: 'seven_day', usedPercent: 10, resetsAt: weeklyReset }),
    ])

    // 1c. 100% reached clears to 20% ok in the same window once a newer API response reports 20%.
    agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 100,
      resetsAt: resetWindow1,
      state: 'reached',
      observedAt: liveAt + 160,
    })
    nextReadByAgent.set(
      'claude-code',
      withLimitsResponseAt(
        [
          {
            window: 'five_hour',
            label: '5-hour',
            usedPercent: 20,
            resetsAt: resetWindow1,
            state: 'ok',
            observedAt: liveAt + 200,
          },
        ],
        liveAt + 180,
      ),
    )
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').limits).toEqual([
      expect.objectContaining({
        window: 'five_hour',
        usedPercent: 20,
        state: 'ok',
        resetsAt: resetWindow1,
      }),
    ])

    // 2. Separate added account claude-code~work is isolated and reports its own 20% for the same window.
    nextReadByAgent.set(claudeWork, [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 20,
        resetsAt: resetWindow1,
        state: 'ok',
        observedAt: liveAt + 200,
      },
    ])
    await agents.refreshLimits(claudeWork, { force: true })
    expect(agents.status(claudeWork).limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 20, state: 'ok' }),
    ])

    // 3. Switching account on the same claude-code slot clears old limits so the new account's 25% is not blocked by 90%.
    hooksByAgent.get('claude-code')!.account(claudeAccount('c@example.com'))
    nextReadByAgent.set('claude-code', [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 25,
        resetsAt: resetWindow1,
        state: 'ok',
        observedAt: liveAt + 300,
      },
    ])
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').limits).toEqual([
      expect.objectContaining({ window: 'five_hour', usedPercent: 25, state: 'ok' }),
    ])

    // 4. After another 90% warning, a new reset window lets usage drop cleanly to 10% ok.
    agents.setLimit('claude-code', {
      window: 'five_hour',
      label: '5-hour',
      usedPercent: 90,
      resetsAt: resetWindow1,
      state: 'warning',
      observedAt: liveAt + 400,
    })
    nextReadByAgent.set('claude-code', [
      {
        window: 'five_hour',
        label: '5-hour',
        usedPercent: 10,
        resetsAt: resetWindow2,
        state: 'ok',
        observedAt: liveAt + 500,
      },
    ])
    await agents.refreshLimits('claude-code', { force: true })
    expect(agents.status('claude-code').limits).toEqual([
      expect.objectContaining({
        window: 'five_hour',
        usedPercent: 10,
        state: 'ok',
        resetsAt: resetWindow2,
      }),
    ])
  })
})
