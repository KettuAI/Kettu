// Tests for Google Antigravity account/plan cache invalidation on external `agy` CLI account
// switches and immediate email/plan refresh after signing out and signing back in inside Kettu.

import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus } from '@shared/agent-host'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { antigravityTokenFile, antigravityUsageProbeHome } from '../antigravity-token'
import type { AgentConnection, AgentInit, ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { TextRing } from '../ring'
import { EnvironmentService } from '../shell-env'
import type { AgentsFile } from '../storage'
import { tempFolder } from '../testing/temp'

const AGY_INIT: AgentInit = {
  protocolVersion: 1,
  name: 'Antigravity ACP Server',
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
    authStatus: false,
    steering: false,
    mcpHttp: true,
    mcpSse: true,
    mcpStdio: true,
    prompt: { image: true, audio: false, embeddedContext: true },
  },
  authMethods: [
    { id: 'oauth-personal', name: 'Log in with Google', type: 'agent', args: [], env: {} },
    { id: 'gemini-api-key', name: 'Gemini API key', type: 'agent', args: [], env: {} },
  ],
  raw: {},
}

interface SimulatedAccount {
  email: string
  label: string
  tier?: string
  usageRemaining: number
}

function makeUsageReply(remainingFraction: number): string {
  return JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    duration_seconds: 0,
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 3 Pro',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: remainingFraction,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })
}

function finishedProgram(stdout: string): ProgramRun {
  const output = new TextRing(16 * 1024)
  if (stdout) output.push(stdout)
  return {
    code: 0,
    signal: null,
    stdout,
    output,
    timedOut: false,
    aborted: false,
  }
}

function makeRunningAgent() {
  let resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    resolveExit = resolve
  })
  let done = false
  const finish = () => {
    if (done) return
    done = true
    resolveExit({ code: 0, signal: null })
  }
  return {
    pid: null,
    startedAt: Date.now(),
    exited,
    get hasExited() {
      return done
    },
    stop: async () => {
      finish()
      return { code: 0, signal: null }
    },
    kill: async () => finish(),
    transport: {} as never,
  }
}

async function writeLogEntry(
  home: string,
  filename: string,
  email: string,
  options: { glogTime?: string; storage?: 'file' | 'keyring' } = {},
): Promise<void> {
  const logDir = path.join(home, '.gemini', 'antigravity-cli', 'log')
  await mkdir(logDir, { recursive: true })
  const ts = options.glogTime ?? '1201 09:00:00.000000'
  const lines: string[] = []
  if (options.storage === 'file') {
    lines.push(`I${ts} 1 composite_token_storage.go:42] Using file-based token storage`)
  } else if (options.storage === 'keyring') {
    lines.push(`I${ts} 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)`)
  }
  lines.push(`I${ts} 1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer`)
  await writeFile(path.join(logDir, filename), `${lines.join('\n')}\n`)
}

async function writeStoredToken(home: string, email: string): Promise<void> {
  const file = antigravityTokenFile(home)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(
    file,
    JSON.stringify({
      token: {
        access_token: `ya29.${email}`,
        token_type: 'Bearer',
        refresh_token: `1//${email}`,
        expiry: '2099-01-01T00:00:00Z',
      },
      auth_method: 'oauth-personal',
      id_token_email: email,
    }),
  )
}

async function createFakeLoginProgram(dir: string): Promise<string> {
  if (process.platform === 'win32') {
    const script = path.join(dir, 'fake-agy.js')
    const cmd = path.join(dir, 'agy.cmd')
    await writeFile(
      script,
      [
        "process.stdout.write('Open: https://accounts.google.com/o/oauth2/auth?client=test\\n');",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.once('data', () => process.exit(0));",
      ].join('\n'),
    )
    await writeFile(cmd, `@"${process.execPath}" "${script}" %*\r\n`)
    return cmd
  }
  const program = path.join(dir, 'agy')
  await writeFile(
    program,
    [
      `#!${process.execPath}`,
      "process.stdout.write('Open: https://accounts.google.com/o/oauth2/auth?client=test\\n');",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.once('data', () => process.exit(0));",
    ].join('\n'),
  )
  await chmod(program, 0o755)
  return program
}

async function setupAntigravityHarness(options: {
  initial: SimulatedAccount
  platform?: 'darwin' | 'linux'
  writeAuthState?: boolean
  writeLogOnUsage?: boolean
  writeLogOnProbe?: boolean
  writeLogOnAuthenticate?: boolean
  failLaunch?: () => boolean
  failNewSession?: () => boolean
  failUsage?: () => boolean
  timings?: { limitsMs?: number }
  cliVersion?: string
  withWorkAgent?: boolean
  workInitial?: SimulatedAccount
}) {
  const root = await tempFolder('kettu-agy-refresh-')
  const program = await createFakeLoginProgram(root)
  const workFolder = path.join(root, 'agents', 'antigravity~work')
  const platform = options.platform ?? (process.platform === 'win32' ? 'darwin' : process.platform)
  const nodeRuntime = { command: process.execPath, env: {} }

  if (options.writeAuthState !== false) {
    const cacheDir = path.join(root, '.gemini', 'antigravity-cli', 'cache')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(
      path.join(cacheDir, 'acp-auth-state.json'),
      JSON.stringify({ methodId: 'oauth-personal' }),
    )
  }

  let activeDefault: SimulatedAccount = { ...options.initial }
  let activeWork: SimulatedAccount = { ...(options.workInitial ?? options.initial) }
  let logSeq = 1
  const nextLogStamp = () => {
    const sec = String(logSeq++).padStart(2, '0')
    return {
      file: `20261201_1000${sec}`,
      glog: `1201 10:00:${sec}.000000`,
    }
  }

  const processStarts: Array<{ agentId: string; boundEmail: string; boundLabel: string }> = []
  const hiddenSessionCalls: Array<{ agentId: string; boundEmail: string; boundLabel: string }> = []
  const accountChangedEvents: string[] = []
  const emittedStatuses: AgentStatus[] = []
  const remembered: AgentsFile[] = []
  const hooksByAgent = new Map<string, ConnectionHooks>()

  const runProgram = vi.fn(async (programOpts: ProgramOptions): Promise<ProgramRun> => {
    if (options.failUsage?.()) {
      return {
        code: 1,
        signal: null,
        stdout: '',
        output: new TextRing(16 * 1024),
        timedOut: false,
        aborted: false,
      }
    }
    const workProbe = antigravityUsageProbeHome(workFolder, platform)
    const calledHome = programOpts.env.HOME ?? programOpts.env.USERPROFILE
    const isWork = calledHome === workProbe || calledHome === workFolder
    const current = isWork ? activeWork : activeDefault
    if (options.writeLogOnUsage) {
      const targetHome = isWork ? (calledHome ?? workFolder) : root
      const stamp = nextLogStamp()
      await writeLogEntry(targetHome, `cli-${stamp.file}.log`, current.email, {
        glogTime: stamp.glog,
        storage: platform === 'linux' ? 'file' : 'keyring',
      })
    }
    return finishedProgram(makeUsageReply(current.usageRemaining))
  })

  const driver: ProcessDriver = {
    kind: 'process',
    connect: (_transport, context) => {
      const { hooks } = context
      const isWork = context.home === workFolder
      const agentId = isWork ? 'antigravity~work' : 'antigravity'
      // Real `agy acp` binds its credentials when the process launches; a stale idle process keeps
      // returning the old plan tier until restarted.
      const bound = { ...(isWork ? activeWork : activeDefault) }
      processStarts.push({ agentId, boundEmail: bound.email, boundLabel: bound.label })
      hooksByAgent.set(agentId, hooks)
      return {
        closed: new Promise<void>(() => {}),
        isClosed: false,
        unpromptedSessions: true,
        initialize: async () => AGY_INIT,
        authenticate: async () => {
          const current = isWork ? activeWork : activeDefault
          bound.email = current.email
          bound.label = current.label
          bound.tier = current.tier
          if (options.writeLogOnAuthenticate !== false) {
            const stamp = nextLogStamp()
            await writeLogEntry(
              isWork ? workFolder : root,
              `acp-server-${stamp.file}-1.log`,
              current.email,
              {
                glogTime: stamp.glog,
                storage: platform === 'linux' ? 'file' : 'keyring',
              },
            )
          }
          // Mirrors AcpConnection.readPlan(): reports plan label/tier with `email: null`.
          hooks.account({
            kind: 'account',
            label: bound.label,
            email: null,
            ...(bound.tier ? { tier: bound.tier } : {}),
          })
          hooks.signInShown?.('oauth-personal')
        },
        logout: async () => {},
        newSession: async () => {
          if (options.failNewSession?.()) {
            throw new Error('ACP session/new unavailable')
          }
          hiddenSessionCalls.push({ agentId, boundEmail: bound.email, boundLabel: bound.label })
          if (options.writeLogOnProbe !== false) {
            const stamp = nextLogStamp()
            await writeLogEntry(
              isWork ? workFolder : root,
              `acp-server-${stamp.file}-2.log`,
              bound.email,
              {
                glogTime: stamp.glog,
                storage: platform === 'linux' ? 'file' : 'keyring',
              },
            )
          }
          hooks.account({
            kind: 'account',
            label: bound.label,
            email: null,
            ...(bound.tier ? { tier: bound.tier } : {}),
          })
          hooks.signInShown?.('oauth-personal')
          return { sessionId: `hidden-${hiddenSessionCalls.length}`, config: [] }
        },
        removeHidden: async () => {},
        setConfigOption: async () => [],
        register: () => {},
        unregister: () => {},
        close: () => {},
      } as unknown as AgentConnection
    },
  }

  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: { antigravity: { enabled: true, binaryPath: program } },
    addedAgents: options.withWorkAgent
      ? [{ id: 'antigravity~work', name: 'Work', configDir: workFolder, created: true }]
      : [],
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

  const agents = new AgentManager({
    catalog: [ANTIGRAVITY],
    platform,
    nodeRuntime,
    appVersion: '0.0.0-test',
    env: new EnvironmentService({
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
    }),
    diagnostics: new Diagnostics(),
    launcher: {
      launch: () => {
        if (options.failLaunch?.()) throw new Error('agy acp failed to launch')
        return makeRunningAgent()
      },
    },
    settings: () => settings,
    reportsDir: path.join(root, 'reports'),
    adaptersDir: root,
    drivers: { acp: driver },
    probeCli: async () => ({ version: options.cliVersion ?? '1.5.20' }),
    runProgram,
    status: (status) => emittedStatuses.push(status),
    processes: () => {},
    authCommands: () => {},
    remember: (file) => remembered.push(file),
    ...(options.timings ? { timings: options.timings } : {}),
  })
  agents.hooks = {
    liveSessions: () => 0,
    agentExited: () => {},
    signedIn: () => {},
    accountChanged: (id) => {
      accountChangedEvents.push(id)
    },
    optionsKnown: () => true,
    optionsSeen: () => {},
    configChanged: () => {},
  }

  return {
    root,
    workFolder,
    agents,
    runProgram,
    processStarts,
    hiddenSessionCalls,
    accountChangedEvents,
    emittedStatuses,
    remembered,
    hooksByAgent,
    setDefaultAccount: (next: SimulatedAccount) => {
      activeDefault = { ...next }
    },
    setWorkAccount: (next: SimulatedAccount) => {
      activeWork = { ...next }
    },
  }
}

describe('Google Antigravity account cache refresh (#3493)', () => {
  it('detects external agy CLI account switch even during usage cooldown and refreshes email, plan tier, and limits', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
      timings: { limitsMs: 15 * 60_000 },
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })

    // Restore persisted cache from an earlier run (still within the 15-minute cooldown).
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'account-a@example.com',
            tier: '20x',
          },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 10,
              resetsAt: Date.parse('2099-01-01T05:00:00Z'),
              state: 'ok',
              observedAt: Date.now() - 60_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.detectAll()
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'account-a@example.com',
      tier: '20x',
    })

    // User switches to Account B (Google AI Pro) externally via `agy` CLI.
    setup.setDefaultAccount({
      email: 'account-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.4,
    })
    await writeLogEntry(setup.root, 'cli-20261201_090000.log', 'account-b@example.com', {
      glogTime: '1201 09:00:00.000000',
      storage: 'keyring',
    })

    // Non-forced Usage refresh breaks cooldown upon detecting the external switch, reads new limits,
    // drops stale Ultra/20x metadata, and probes the new Google AI Pro tier.
    await setup.agents.refreshLimits('antigravity')

    const status = setup.agents.status('antigravity')
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
    expect(status.account?.tier).toBeUndefined()
    expect(status.limits[0]?.usedPercent).toBe(60)
    expect(setup.runProgram).toHaveBeenCalledTimes(1)
    expect(setup.hiddenSessionCalls).toHaveLength(1)
    expect(setup.accountChangedEvents).toContain('antigravity')
    expect(setup.remembered.at(-1)?.agents.antigravity?.account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
  })

  it('detects keyring-only external switch when agy -p /usage logs the new account and restarts stale idle process for plan probe', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
      writeLogOnUsage: true,
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'account-a@example.com',
            tier: '20x',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })

    // Start an idle `agy acp` process while Account A is active so it binds Account A's tier.
    await setup.agents.ensureReady('antigravity')
    expect(setup.processStarts).toHaveLength(1)
    expect(setup.processStarts[0]?.boundLabel).toBe('Google AI Ultra')

    // Keyring switches to Account B without writing a log yet; forcing a usage refresh makes
    // `agy -p /usage` log Account B, triggering restart + fresh plan probe.
    setup.setDefaultAccount({
      email: 'account-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.25,
    })
    await setup.agents.refreshLimits('antigravity', { force: true })

    expect(setup.processStarts).toHaveLength(2)
    expect(setup.processStarts[1]?.boundLabel).toBe('Google AI Pro')
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(75)
  })

  it('refreshes email and plan on Settings refreshAccount after an external Linux file-token switch', async () => {
    const setup = await setupAntigravityHarness({
      platform: 'linux',
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.8,
      },
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'file',
    })
    await writeStoredToken(setup.root, 'account-a@example.com')

    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'account-a@example.com',
            tier: '20x',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.detectAll()

    // External `agy` on headless Linux replaces the local OAuth token with Account B.
    setup.setDefaultAccount({
      email: 'account-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.5,
    })
    await writeStoredToken(setup.root, 'account-b@example.com')

    await setup.agents.refreshAccount('antigravity')

    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(50)
  })

  it('does not resurrect pre-logout email after logout, and shows new email + plan immediately after finishAntigravityLogin', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'account-a@example.com',
            tier: '20x',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.detectAll()

    // Sign out inside Kettu: old email/plan cleared, and pre-logout log must not resurrect Account A.
    await setup.agents.logout('antigravity')
    expect(setup.agents.status('antigravity').signIn).toBe('required')
    expect(setup.agents.status('antigravity').account).toBeNull()

    await setup.agents.refreshAccount('antigravity')
    expect(setup.agents.status('antigravity').account).toBeNull()
    expect(setup.agents.status('antigravity').signIn).toBe('required')

    // Sign back in as Account B via in-app `agy acp --login`: even if `--login` itself writes no
    // log, finishAntigravityLogin probes plan + syncs email immediately without needing a user session.
    setup.setDefaultAccount({
      email: 'account-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.3,
    })
    const started = await setup.agents.startAntigravityLogin('antigravity')
    expect(started.url).toContain('https://accounts.google.com/')

    const finished = await setup.agents.finishAntigravityLogin('antigravity', '4/test-auth-code')
    expect(finished.email).toBe('account-b@example.com')

    const status = setup.agents.status('antigravity')
    expect(status.signIn).toBe('signed-in')
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
    expect(status.account?.tier).toBeUndefined()
  })

  it('populates the new email immediately after ACP authenticate when readPlan reports email: null', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    await setup.agents.ensureReady('antigravity')
    await setup.agents.logout('antigravity')
    expect(setup.agents.status('antigravity').account).toBeNull()

    setup.setDefaultAccount({
      email: 'account-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.6,
    })
    await setup.agents.authenticate('antigravity', 'oauth-personal', {
      device: false,
      openLink: () => {},
    })

    // Immediately after authenticate resolves, both the new plan and email are populated and emitted.
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
    expect(setup.emittedStatuses.at(-1)?.account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'account-b@example.com',
    })
  })

  it('triggers async email sync from readPlan when plan tier changes instead of reusing stale cached email', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'account-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'account-a@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'account-a@example.com',
            tier: '20x',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.ensureReady('antigravity')

    // A fresh session logs Account B and calls readPlan({ label: 'Google AI Pro', email: null }).
    await writeLogEntry(setup.root, 'acp-server-20261201_110000-7.log', 'account-b@example.com', {
      glogTime: '1201 11:00:00.000000',
      storage: 'keyring',
    })
    const hooks = setup.hooksByAgent.get('antigravity')!
    hooks.account({ kind: 'account', label: 'Google AI Pro', email: null })

    // Synchronously, the stale Account A email must NOT be attached to the new Google AI Pro plan.
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: null,
    })

    // Asynchronously, the readPlan-triggered identity refresh fills in Account B's email right away.
    await vi.waitFor(() => {
      expect(setup.agents.status('antigravity').account).toEqual({
        kind: 'account',
        label: 'Google AI Pro',
        email: 'account-b@example.com',
      })
    })
  })

  it('invalidates stale plan tier when an isolated Antigravity account switches token files externally', async () => {
    const setup = await setupAntigravityHarness({
      withWorkAgent: true,
      initial: {
        email: 'default@example.com',
        label: 'Google AI Pro',
        usageRemaining: 0.8,
      },
      workInitial: {
        email: 'work-a@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.9,
      },
    })
    await writeStoredToken(setup.workFolder, 'work-a@example.com')
    setup.agents.restore({
      version: 1,
      agents: {
        'antigravity~work': {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'work-a@example.com',
            tier: '20x',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.detectAll()

    setup.setWorkAccount({
      email: 'work-b@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.35,
    })
    await writeStoredToken(setup.workFolder, 'work-b@example.com')

    await setup.agents.refreshAccount('antigravity~work')

    expect(setup.agents.status('antigravity~work').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'work-b@example.com',
    })
    expect(setup.agents.status('antigravity~work').account?.tier).toBeUndefined()
  })

  it('re-probes plan tier on forced refreshLimits when the same Google account upgrades from Starter Quota to AI Ultra (#3823)', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'same@example.com',
        label: 'Antigravity Starter Quota',
        usageRemaining: 0.6,
      },
      writeLogOnUsage: true,
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'same@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Antigravity Starter Quota',
            email: 'same@example.com',
          },
          limits: [
            {
              window: 'seven_day_gemini_models',
              label: 'Weekly · Gemini Models',
              usedPercent: 40,
              resetsAt: Date.parse('2099-01-01T05:00:00Z'),
              state: 'ok',
              observedAt: Date.now() - 60_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })

    // Start an idle pre-upgrade `agy acp` process that keeps Starter Quota cached.
    await setup.agents.ensureReady('antigravity')
    expect(setup.processStarts).toHaveLength(1)
    expect(setup.processStarts[0]?.boundLabel).toBe('Antigravity Starter Quota')

    // Upgrade the same Google account (unchanged email) to Google AI Ultra.
    setup.setDefaultAccount({
      email: 'same@example.com',
      label: 'Google AI Ultra',
      tier: '20x',
      usageRemaining: 0.95,
    })

    await setup.agents.refreshLimits('antigravity', { force: true })

    // Idle pre-upgrade process was restarted so the hidden probe observes the upgraded tier, and
    // freshly read limits are preserved instead of cleared by `setAccount`.
    expect(setup.processStarts).toHaveLength(2)
    expect(setup.processStarts[1]?.boundLabel).toBe('Google AI Ultra')
    expect(setup.hiddenSessionCalls).toHaveLength(1)
    expect(setup.runProgram).toHaveBeenCalledTimes(1)

    const status = setup.agents.status('antigravity')
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
    expect(status.limits).toHaveLength(1)
    expect(status.limits[0]?.window).toBe('five_hour_gemini_models')
    expect(status.limits[0]?.usedPercent).toBe(5)
    expect(setup.remembered.at(-1)?.agents.antigravity?.account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
  })

  it('re-probes plan tier once on forced refreshAccount for same-email upgrades and downgrades across default and isolated accounts (#3823)', async () => {
    const setup = await setupAntigravityHarness({
      withWorkAgent: true,
      initial: {
        email: 'same@example.com',
        label: 'Antigravity Starter Quota',
        usageRemaining: 0.7,
      },
      workInitial: {
        email: 'work@example.com',
        label: 'Antigravity Starter Quota',
        usageRemaining: 0.8,
      },
      writeLogOnUsage: true,
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'same@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    await writeStoredToken(setup.workFolder, 'work@example.com')
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Antigravity Starter Quota',
            email: 'same@example.com',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
        'antigravity~work': {
          account: {
            kind: 'account',
            label: 'Antigravity Starter Quota',
            email: 'work@example.com',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.ensureReady('antigravity')
    await setup.agents.ensureReady('antigravity~work')

    // Upgrade both accounts on their same emails.
    setup.setDefaultAccount({
      email: 'same@example.com',
      label: 'Google AI Ultra',
      tier: '20x',
      usageRemaining: 0.9,
    })
    setup.setWorkAccount({
      email: 'work@example.com',
      label: 'Google AI Ultra',
      tier: '20x',
      usageRemaining: 0.85,
    })

    await setup.agents.refreshAccount('antigravity', { force: true })
    await setup.agents.refreshAccount('antigravity~work', { force: true })

    expect(setup.hiddenSessionCalls).toHaveLength(2)
    expect(setup.runProgram).toHaveBeenCalledTimes(2)
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(10)
    expect(setup.agents.status('antigravity~work').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'work@example.com',
      tier: '20x',
    })
    expect(setup.agents.status('antigravity~work').limits[0]?.usedPercent).toBe(15)

    // Downgrade the same default account back to Google AI Pro and confirm stale `20x` clears.
    setup.setDefaultAccount({
      email: 'same@example.com',
      label: 'Google AI Pro',
      usageRemaining: 0.5,
    })
    await setup.agents.refreshAccount('antigravity', { force: true })

    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'same@example.com',
    })
    expect(setup.agents.status('antigravity').account?.tier).toBeUndefined()
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(50)
  })

  it('preserves cached plan label, keeps agent available, and still applies usage when plan probe fails on forced refresh (#3823)', async () => {
    let launchShouldFail = true
    let newSessionShouldFail = false
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'same@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.8,
      },
      failLaunch: () => launchShouldFail,
      failNewSession: () => newSessionShouldFail,
      writeLogOnUsage: true,
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'same@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Antigravity Starter Quota',
            email: 'same@example.com',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })

    // First forced refresh fails to launch `agy acp`, but usage still updates and cached label stays.
    await setup.agents.refreshLimits('antigravity', { force: true })

    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Antigravity Starter Quota',
      email: 'same@example.com',
    })
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(20)
    expect(setup.agents.status('antigravity').state).not.toBe('failed')

    // Launch succeeds while `session/new` fails: cached plan label still stays and usage updates.
    launchShouldFail = false
    newSessionShouldFail = true
    setup.setDefaultAccount({
      email: 'same@example.com',
      label: 'Google AI Ultra',
      tier: '20x',
      usageRemaining: 0.7,
    })
    await setup.agents.refreshLimits('antigravity', { force: true })

    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Antigravity Starter Quota',
      email: 'same@example.com',
    })
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(30)

    // Once `agy acp` recovers completely, the next forced refresh updates the plan tier.
    newSessionShouldFail = false
    await setup.agents.refreshLimits('antigravity', { force: true })

    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
  })

  it('still refreshes plan tier on forced refreshAccount when /usage fails and never interrupts live or busy sessions (#3823)', async () => {
    let usageShouldFail = true
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'same@example.com',
        label: 'Antigravity Starter Quota',
        usageRemaining: 0.75,
      },
      failUsage: () => usageShouldFail,
    })
    await writeLogEntry(setup.root, 'cli-20261130_120000.log', 'same@example.com', {
      glogTime: '1130 12:00:00.000000',
      storage: 'keyring',
    })
    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Antigravity Starter Quota',
            email: 'same@example.com',
          },
          limits: [],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.ensureReady('antigravity')

    // Upgrade while a live session is active: forced refresh must not restart or probe ACP.
    setup.setDefaultAccount({
      email: 'same@example.com',
      label: 'Google AI Ultra',
      tier: '20x',
      usageRemaining: 0.9,
    })
    let live = 1
    let busy = 0
    setup.agents.hooks = {
      ...setup.agents.hooks,
      liveSessions: () => live,
      busySessions: () => busy,
    }
    usageShouldFail = false
    await setup.agents.refreshLimits('antigravity', { force: true })
    expect(setup.processStarts).toHaveLength(1)
    expect(setup.hiddenSessionCalls).toHaveLength(0)
    expect(setup.agents.status('antigravity').account?.label).toBe('Antigravity Starter Quota')
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(10)

    // Also skipped when busySessions > 0 even if liveSessions reports 0.
    live = 0
    busy = 1
    await setup.agents.refreshAccount('antigravity', { force: true })
    expect(setup.processStarts).toHaveLength(1)
    expect(setup.hiddenSessionCalls).toHaveLength(0)

    // Once idle, forced refreshAccount refreshes the plan tier even if `/usage` fails.
    busy = 0
    usageShouldFail = true
    await setup.agents.refreshAccount('antigravity', { force: true })
    expect(setup.processStarts).toHaveLength(2)
    expect(setup.hiddenSessionCalls).toHaveLength(1)
    expect(setup.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
  })

  it('uses agy usage --json on agy 1.5.22+ while still deferring non-forced reads when sessions are busy (#3903)', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'same@example.com',
        label: 'Google AI Pro',
        usageRemaining: 0.7,
      },
      cliVersion: '1.5.23',
      writeLogOnUsage: true,
    })
    let busy = 1
    setup.agents.hooks = {
      ...setup.agents.hooks,
      busySessions: () => busy,
    }

    // Non-forced refresh must still defer while busy because `agy usage --json` starts the embedded
    // language server and triggers startup conversation recovery (antigravity-cli#1884).
    await setup.agents.refreshLimits('antigravity')
    expect(setup.runProgram).not.toHaveBeenCalled()

    // Once idle, flushing the deferred read invokes `agy usage --json`.
    busy = 0
    setup.agents.sessionActivityChanged('antigravity')
    await vi.waitFor(() => {
      expect(setup.runProgram).toHaveBeenCalledTimes(1)
    })
    expect(setup.runProgram.mock.calls[0]?.[0].args).toEqual(['usage', '--json'])
    expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(30)
  })

  it('后台刷新额度遇网络超时/EOF/503/socket reset 或裸登录提示时保持 signed-in 且不清空账号，仅记录 limitsError 并支持恢复；真实 invalid_grant 则正确翻 required (#4555)', async () => {
    const setup = await setupAntigravityHarness({
      initial: {
        email: 'steady@example.com',
        label: 'Google AI Ultra',
        tier: '20x',
        usageRemaining: 0.8,
      },
      withWorkAgent: true,
      workInitial: {
        email: 'work@example.com',
        label: 'Google AI Pro',
        usageRemaining: 0.7,
      },
      cliVersion: '1.5.25',
      timings: { limitsMs: 0 },
    })
    await writeLogEntry(setup.root, 'cli-20261208_090000.log', 'steady@example.com', {
      glogTime: '1208 09:00:00.000000',
      storage: 'keyring',
    })
    await writeStoredToken(setup.workFolder, 'work@example.com')

    setup.agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            label: 'Google AI Ultra',
            email: 'steady@example.com',
            tier: '20x',
          },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 20,
              resetsAt: Date.parse('2099-01-01T05:00:00Z'),
              state: 'ok',
              observedAt: Date.now() - 60_000,
            },
          ],
          signIn: 'oauth-personal',
        },
        'antigravity~work': {
          account: {
            kind: 'account',
            label: 'Google AI Pro',
            email: 'work@example.com',
          },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 30,
              resetsAt: Date.parse('2099-01-01T05:00:00Z'),
              state: 'ok',
              observedAt: Date.now() - 60_000,
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })
    await setup.agents.detectAll()
    // 首次成功读取后两账号均进入明确的 signed-in 状态。
    await setup.agents.refreshLimits('antigravity')
    await setup.agents.refreshLimits('antigravity~work')
    expect(setup.agents.status('antigravity').signIn).toBe('signed-in')
    expect(setup.agents.status('antigravity~work').signIn).toBe('signed-in')

    const transientCases: Array<{
      name: string
      run: (opts: ProgramOptions) => ProgramRun
    }> = [
      {
        name: 'timeout',
        run: () => ({
          code: null,
          signal: 'SIGTERM',
          stdout: '',
          output: new TextRing(16 * 1024),
          timedOut: true,
          aborted: false,
        }),
      },
      {
        name: 'EOF',
        run: () => {
          const output = new TextRing(16 * 1024)
          const msg =
            'Error: oauth2: cannot fetch token: Post "https://oauth2.googleapis.com/token": unexpected EOF\n'
          output.push(msg)
          return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: false }
        },
      },
      {
        name: '503',
        run: () => {
          const output = new TextRing(16 * 1024)
          const msg = 'Error: oauth2: cannot fetch token: 503 Service Unavailable\n'
          output.push(msg)
          return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: false }
        },
      },
      {
        name: 'socket reset',
        run: () => {
          const output = new TextRing(16 * 1024)
          const msg = 'Error: read tcp 10.0.0.1:443: connection reset by peer (ECONNRESET)\n'
          output.push(msg)
          return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: false }
        },
      },
      {
        name: 'bare sign-in prompt during background poll',
        run: (opts) => {
          const msg =
            'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n'
          opts.onOutput?.(msg)
          const output = new TextRing(16 * 1024)
          output.push(msg)
          return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: true }
        },
      },
    ]

    // 1. 瞬态网络故障及后台裸登录提示：默认账号与独立账号均必须保持 signed-in、不清空账号、仅写 limitsError。
    for (const tc of transientCases) {
      setup.runProgram.mockImplementationOnce(async (opts) => tc.run(opts))
      await expect(setup.agents.refreshLimits('antigravity')).rejects.toThrow()
      const defaultStatus = setup.agents.status('antigravity')
      expect(defaultStatus.signIn, tc.name).toBe('signed-in')
      expect(defaultStatus.account, tc.name).toEqual({
        kind: 'account',
        label: 'Google AI Ultra',
        email: 'steady@example.com',
        tier: '20x',
      })
      expect(defaultStatus.limits, tc.name).toHaveLength(1)
      expect(defaultStatus.limitsError, tc.name).toBeTruthy()

      // 网络恢复后强制或下次重试可立即自愈并清空 limitsError（无需重新登录）。
      setup.runProgram.mockImplementationOnce(async () => finishedProgram(makeUsageReply(0.6)))
      await setup.agents.refreshLimits('antigravity', { force: true, probePlan: false })
      expect(setup.agents.status('antigravity').signIn, `${tc.name} recovery`).toBe('signed-in')
      expect(setup.agents.status('antigravity').limitsError, `${tc.name} recovery`).toBeUndefined()
      expect(setup.agents.status('antigravity').limits[0]?.usedPercent).toBe(40)
    }

    // 2. 独立文件 Token 账号在本地 Token 仍有效时遇到裸登录提示：同样保留 signed-in 与账号信息。
    setup.runProgram.mockImplementationOnce(async (opts) => {
      const msg = 'Error: Please sign in to view account usage.\n'
      opts.onOutput?.(msg)
      const output = new TextRing(16 * 1024)
      output.push(msg)
      return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: true }
    })
    await expect(setup.agents.refreshLimits('antigravity~work')).rejects.toThrow()
    expect(setup.agents.status('antigravity~work').signIn).toBe('signed-in')
    expect(setup.agents.status('antigravity~work').account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'work@example.com',
    })
    expect(setup.agents.status('antigravity~work').limitsError).toBeTruthy()

    // 3. 明确 OAuth invalid_grant：必须准确将 signIn 翻转为 required。
    setup.runProgram.mockImplementationOnce(async () => {
      const output = new TextRing(16 * 1024)
      output.push('Error: oauth2: "invalid_grant" Token has been expired or revoked\n')
      return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: false }
    })
    await expect(setup.agents.refreshLimits('antigravity')).rejects.toMatchObject({
      code: 'auth_required',
    })
    expect(setup.agents.status('antigravity').signIn).toBe('required')

    setup.runProgram.mockImplementationOnce(async () => {
      const output = new TextRing(16 * 1024)
      output.push('Error: oauth2: "invalid_grant" Token has been expired or revoked\n')
      return { code: 1, signal: null, stdout: '', output, timedOut: false, aborted: false }
    })
    await expect(
      setup.agents.refreshLimits('antigravity~work', { force: true, probePlan: false }),
    ).rejects.toMatchObject({ code: 'auth_required' })
    expect(setup.agents.status('antigravity~work').signIn).toBe('required')
  })
})
