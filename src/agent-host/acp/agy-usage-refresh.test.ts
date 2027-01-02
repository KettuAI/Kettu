// Protocol and scheduling tests for agy 1.5.31+ in-process ACP `/usage` quota refresh,
// busy-period limits reads, busy-to-idle immediate flush, and cross-model effort defaults.

import { chmod, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { agent, methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { PlanLimit, ProviderBalance } from '@shared/agent-host'
import {
  applyPatches,
  threadFromSnapshot,
  type ConfigOption,
  type ThreadState,
} from '@shared/thread'
import { retryAntigravityChildReady } from '../agent-manager/antigravity-live'
import type { UsageLimits } from '../agent-manager/limits'
import type { Slot } from '../agent-manager/slot'
import { agentOptionsFile, AgentOptionsStore } from '../agent-options'
import { AgentManager } from '../agents'
import { ANTIGRAVITY } from '../agents/antigravity'
import { antigravityTokenFile } from '../antigravity-token'
import type { ProgramOptions, ProgramRun } from '../adapter-install'
import type { AgentConnection, ConnectionHooks, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { ProcessDriver } from '../driver'
import { EnvironmentService } from '../shell-env'
import { TextRing } from '../ring'
import { newTurnScope } from '../session-updates'
import { tempFolder } from '../testing/temp'
import { AcpConnection, inProcessTransport } from './connection'

const USAGE_MARKDOWN_1 = [
  '### Session',
  '- Context: 4,096 / 1,048,576 tokens (0%)',
  '- Total tokens: 4,096 (input: 4,000, output: 96)',
  '',
  '### Quota',
  '- **Gemini Models**',
  '  - Weekly Limit Remaining: 91% (resets 2026-12-22 16:22 UTC)',
  '  - Five Hour Limit Remaining: 75% (resets 2026-12-15 21:22 UTC)',
].join('\n')

const USAGE_MARKDOWN_2 = [
  '### Session',
  '- Context: 8,192 / 1,048,576 tokens (1%)',
  '- Total tokens: 8,192',
  '',
  '### Quota',
  '- **Gemini Models**',
  '  - Weekly Limit Remaining: 90% (resets 2026-12-22 16:22 UTC)',
  '  - Five Hour Limit Remaining: 70% (resets 2026-12-15 21:22 UTC)',
].join('\n')

function makeTarget(id = 's-1'): { target: SessionTarget; state: () => ThreadState } {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id,
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: 'agy-s-1',
      status: 'ready',
      title: 'Test',
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  let n = 0
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: Date.now(),
      nextId: () => `e:${++n}`,
      sessionIdFor: () => null,
    }),
    apply: (out) => {
      thread = applyPatches(thread, out.patches)
    },
    requestPermission: async () => 'cancelled',
    send: () => {},
    startMode: () => null,
  }
  return { target, state: () => thread }
}

function connectMockAgy(options: {
  version: string
  usageReplies: string[]
  failReuseChildError?: Error | null
}) {
  let seq = 0
  let usageIndex = 0
  let liveLimitsReadyCount = 0
  const newSessionParams: unknown[] = []
  const promptCalls: Array<{ sessionId: string; text: string }> = []
  const observedLimits: PlanLimit[][] = []
  const observedBalances: ProviderBalance[][] = []
  const observedAdminManaged: number[] = []

  const app = agent({ name: 'Antigravity ACP Server' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: { close: {}, list: {}, resume: {}, load: {} },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: options.version },
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      newSessionParams.push(ctx.params)
      const meta = (ctx.params as { _meta?: Record<string, unknown> } | undefined)?._meta
      if (meta?.['sh.kettu/reuse-child'] === true && options.failReuseChildError) {
        throw options.failReuseChildError
      }
      seq++
      return {
        sessionId: `agy-s-${seq}`,
        configOptions: [],
        _meta: { 'sh.kettu/session-process': { pid: 4242, startedAt: 1000 } },
      }
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const p = ctx.params as { sessionId: string; prompt: Array<{ type: string; text?: string }> }
      const text = p.prompt.map((b) => b.text ?? '').join('')
      promptCalls.push({ sessionId: p.sessionId, text })
      if (text.trim() === '/usage') {
        const reply =
          options.usageReplies[Math.min(usageIndex, options.usageReplies.length - 1)] ?? ''
        usageIndex++
        const update: SessionUpdate = {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: reply },
        }
        await ctx.client.notify(methods.client.session.update, {
          sessionId: p.sessionId,
          update,
        })
      }
      return { stopReason: 'end_turn' as const }
    })
    .onRequest(methods.agent.session.close, () => ({}))

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    ignored: () => {},
    log: () => {},
    limitsObserved: (limits) => {
      observedLimits.push(limits)
    },
    limitsAdminManaged: (now) => {
      observedAdminManaged.push(now)
    },
    balances: (balances) => {
      observedBalances.push(balances)
    },
    liveLimitsReady: () => {
      liveLimitsReadyCount++
    },
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId: 'antigravity',
    name: 'Google Antigravity',
  })

  return {
    connection,
    newSessionParams,
    promptCalls,
    observedLimits,
    observedBalances,
    observedAdminManaged,
    liveLimitsReadyCount: () => liveLimitsReadyCount,
  }
}

describe('AcpConnection agy 1.5.31+ /usage integration', () => {
  it('reuses a single hidden reuse-child guest session for repeated readLiveLimits calls', async () => {
    const mock = connectMockAgy({
      version: '1.5.31',
      usageReplies: [USAGE_MARKDOWN_1, USAGE_MARKDOWN_2],
    })
    await mock.connection.initialize('1.0.0')
    const { target } = makeTarget()
    const main = await mock.connection.newSession('/repo', {})
    mock.connection.register(main.sessionId, target)
    expect(main.sessionId).toBe('agy-s-1')

    const existing: PlanLimit[] = [
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 10,
        resetsAt: Date.UTC(2026, 11, 15, 21, 22, 12),
        state: 'ok',
        observedAt: 1000,
        models: ['Gemini 4 Neon'],
      },
    ]

    const first = await mock.connection.readLiveLimits!(existing)
    expect(first).toHaveLength(2)
    expect(first?.find((l) => l.window === 'five_hour_gemini_models')).toMatchObject({
      usedPercent: 25,
      resetsAt: Date.UTC(2026, 11, 15, 21, 22, 12),
      models: ['Gemini 4 Neon'],
    })

    // Second read reuses the exact same guest session without another session/new call.
    const second = await mock.connection.readLiveLimits!(existing)
    expect(second?.find((l) => l.window === 'five_hour_gemini_models')?.usedPercent).toBe(30)
    expect(mock.newSessionParams).toHaveLength(2)
    expect((mock.newSessionParams[1] as { _meta?: Record<string, unknown> })._meta).toEqual({
      'sh.kettu/reuse-child': true,
    })

    mock.connection.close()
  })

  it('returns null from readLiveLimits on agy versions older than 1.5.31', async () => {
    const mock = connectMockAgy({ version: '1.5.30', usageReplies: [USAGE_MARKDOWN_1] })
    await mock.connection.initialize('1.0.0')
    expect(await mock.connection.readLiveLimits!()).toBeNull()
    expect(mock.newSessionParams).toHaveLength(0)
    mock.connection.close()
  })

  it('signals liveLimitsReady once only after No active session process to reuse (#14738)', async () => {
    const mock = connectMockAgy({
      version: '1.6.7',
      usageReplies: [USAGE_MARKDOWN_1],
      failReuseChildError: new Error('No active session process to reuse'),
    })
    await mock.connection.initialize('1.0.0')
    expect(await mock.connection.readLiveLimits!()).toBeNull()
    expect(mock.liveLimitsReadyCount()).toBe(0)

    await mock.connection.newSession('/repo', {})
    expect(mock.liveLimitsReadyCount()).toBe(1)
    await mock.connection.newSession('/repo', {})
    expect(mock.liveLimitsReadyCount()).toBe(1)
    mock.connection.close()

    const generic = connectMockAgy({
      version: '1.6.7',
      usageReplies: [USAGE_MARKDOWN_1],
      failReuseChildError: new Error('adapter busy'),
    })
    await generic.connection.initialize('1.0.0')
    expect(await generic.connection.readLiveLimits!()).toBeNull()
    await generic.connection.newSession('/repo', {})
    expect(generic.liveLimitsReadyCount()).toBe(0)
    generic.connection.close()
  })

  it('distinguishes session-only /usage replies (empty array) from unavailable quota or non-usage replies (null)', async () => {
    const sessionOnly = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '- Total tokens: 4,096 (input: 4,000, output: 96)',
    ].join('\n')
    const unavailableQuota = [
      '### Session',
      '- Context: 4,096 / 1,048,576 tokens (0%)',
      '',
      '### Quota',
      '- **Gemini Models**',
      '  - Weekly Limit Remaining: Quota info unavailable',
    ].join('\n')
    const mock = connectMockAgy({
      version: '1.5.32',
      usageReplies: [sessionOnly, unavailableQuota, 'Quota is not available.'],
    })
    await mock.connection.initialize('1.0.0')
    const { target } = makeTarget()
    const main = await mock.connection.newSession('/repo', {})
    mock.connection.register(main.sessionId, target)

    // Session-only reply without a Quota heading reports an explicit empty quota list.
    expect(await mock.connection.readLiveLimits!()).toEqual([])
    // Quota heading with unavailable rows and non-usage text both return null as transient/unreadable.
    expect(await mock.connection.readLiveLimits!()).toBeNull()
    expect(await mock.connection.readLiveLimits!()).toBeNull()
    expect(mock.promptCalls).toHaveLength(3)

    mock.connection.close()
  })

  it('returns empty limits for prose-only Workspace Team quota and forwards Workspace AI Credits balances from ACP /usage (#7264)', async () => {
    const teamReply = [
      '### Session',
      '- Context: 2,048 / 1,048,576 tokens (0%)',
      '',
      '### Quota',
      "- **Gemini Teams Quota**: Your usage draws from your organization's shared quota pool.",
    ].join('\n')
    const creditsReply = [
      '### Session',
      '- Context: 2,048 / 1,048,576 tokens (0%)',
      '',
      '### Quota',
      '- **Workspace AI Credits**',
      '  - Remaining: 500',
    ].join('\n')
    const mock = connectMockAgy({
      version: '1.5.31',
      usageReplies: [teamReply, creditsReply],
    })
    await mock.connection.initialize('1.0.0')
    const { target } = makeTarget()
    const main = await mock.connection.newSession('/repo', {})
    mock.connection.register(main.sessionId, target)

    const teamLimits = await mock.connection.readLiveLimits!()
    expect(teamLimits).toEqual([])
    expect(mock.observedAdminManaged).toHaveLength(1)

    const creditLimits = await mock.connection.readLiveLimits!()
    expect(creditLimits).toEqual([])
    expect(mock.observedBalances).toEqual([
      [{ label: 'Workspace AI Credits', amount: 500, currency: 'credits' }],
    ])

    mock.connection.close()
  })

  it('notifies limitsAdminManaged for live Workspace Team Standard ACP /usage in both readLiveLimits and passive /usage (#7411)', async () => {
    const liveWorkspaceReply = [
      '### Session',
      '- Context: 2,048 / 1,048,576 tokens (0%)',
      '- Total tokens: 2,048',
      '',
      '### Quota',
      '- **Gemini Models**: Your Gemini usage draws from your quota, with optional pay-as-you-go overages managed by your administrator. Contact your administrator for usage details.',
      '- **Third-Party Models**: Not included in base quota. Usage is billed pay-as-you-go. Contact your administrator for access.',
    ].join('\n')
    const mock = connectMockAgy({
      version: '1.6.0',
      usageReplies: [liveWorkspaceReply, liveWorkspaceReply],
    })
    await mock.connection.initialize('1.0.0')
    const { target } = makeTarget()
    const main = await mock.connection.newSession('/repo', {})
    mock.connection.register(main.sessionId, target)

    expect(await mock.connection.readLiveLimits!()).toEqual([])
    expect(mock.observedLimits).toEqual([])
    expect(mock.observedAdminManaged).toHaveLength(1)

    await mock.connection.prompt(main.sessionId, [{ type: 'text', text: '/usage' }])
    expect(mock.observedLimits).toEqual([])
    expect(mock.observedAdminManaged).toHaveLength(2)

    mock.connection.close()
  })

  it('passively updates account limits and session context when the user runs /usage', async () => {
    const mock = connectMockAgy({ version: '1.5.31', usageReplies: [USAGE_MARKDOWN_1] })
    await mock.connection.initialize('1.0.0')
    const { target, state } = makeTarget()
    const opened = await mock.connection.newSession('/repo', {})
    mock.connection.register(opened.sessionId, target)

    await mock.connection.prompt(opened.sessionId, [{ type: 'text', text: '/usage' }])

    expect(mock.observedLimits).toHaveLength(1)
    expect(
      mock.observedLimits[0]?.find((l) => l.window === 'five_hour_gemini_models')?.usedPercent,
    ).toBe(25)
    expect(state().session.usage).toMatchObject({ used: 4096, size: 1048576 })

    mock.connection.close()
  })

  it('adopts streamed ### Quota chunks when agy 1.6.0 hangs without replying to session/prompt (#7227)', async () => {
    let seq = 0
    let cancelCalled = false
    const app = agent({ name: 'Antigravity ACP Server' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { close: {}, list: {}, resume: {}, load: {} },
        },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.6.0' },
      }))
      .onRequest(methods.agent.session.new, () => {
        seq++
        return {
          sessionId: `agy-s-${seq}`,
          configOptions: [],
          _meta: { 'sh.kettu/session-process': { pid: 4242, startedAt: 1000 } },
        }
      })
      .onNotification(methods.agent.session.cancel, () => {
        cancelCalled = true
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        const p = ctx.params as {
          sessionId: string
          prompt: Array<{ type: string; text?: string }>
        }
        const text = p.prompt.map((b) => b.text ?? '').join('')
        if (text.trim() === '/usage') {
          await ctx.client.notify(methods.client.session.update, {
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: USAGE_MARKDOWN_1 },
            },
          })
          // Simulate agy 1.6.0 hanging indefinitely without resolving session/prompt.
          return await new Promise<never>(() => {})
        }
        return { stopReason: 'end_turn' as const }
      })
      .onRequest(methods.agent.session.close, () => ({}))

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      name: 'Google Antigravity',
    })
    try {
      await connection.initialize('1.0.0')
      const { target } = makeTarget()
      const main = await connection.newSession('/repo', {})
      connection.register(main.sessionId, target)

      const startedAt = Date.now()
      const limits = await connection.readLiveLimits!()
      const elapsedMs = Date.now() - startedAt
      expect(elapsedMs).toBeLessThan(3_000)
      expect(limits).toHaveLength(2)
      expect(limits?.find((l) => l.window === 'five_hour_gemini_models')?.usedPercent).toBe(25)
      expect(cancelCalled).toBe(true)
    } finally {
      connection.close()
    }
  })
})

describe('AgentManager Antigravity busy-period ACP refresh and busy-to-idle flush', () => {
  /** An added account signed in with a token file of its own. */
  async function workAccount(): Promise<HostSettings['addedAgents'][number]> {
    const configDir = await tempFolder('kettu-agy-work-')
    const tokenPath = antigravityTokenFile(
      configDir,
      process.platform === 'win32' ? 'win32' : process.platform,
    )
    await mkdir(path.dirname(tokenPath), { recursive: true })
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.work',
          refresh_token: '1//work',
          expiry: '2099-01-01T00:00:00Z',
        },
        auth_method: 'oauth-personal',
        id_token_email: 'work@example.com',
      }),
      'utf8',
    )
    return { id: 'antigravity~work', name: 'Work', configDir, created: true }
  }

  async function createAgyManager(options: {
    version: string
    busyRef: { count: number }
    liveRef: { count: number }
    activeTurnRef?: { count: number }
    diagnostics?: Diagnostics
    addedAgents?: HostSettings['addedAgents']
    signInShown?: string | null
    authStateMethod?: string
    timings?: { limitsMs?: number; limitsBackgroundMs?: number }
    readLiveLimits?: (existing?: readonly PlanLimit[]) => Promise<PlanLimit[] | null>
    onHooks?: (hooks: ConnectionHooks) => void
    runProgram?: (opts: ProgramOptions) => Promise<ProgramRun>
  }) {
    const root = await tempFolder('kettu-agy-refresh-')
    const program = path.join(root, 'agy')
    await writeFile(program, `#!/bin/sh\necho "${options.version}"\n`, { mode: 0o755 })
    await chmod(program, 0o755)
    if (options.authStateMethod) {
      const authStatePath = path.join(
        root,
        '.gemini',
        'antigravity-cli',
        'cache',
        'acp-auth-state.json',
      )
      await mkdir(path.dirname(authStatePath), { recursive: true })
      await writeFile(authStatePath, JSON.stringify({ methodId: options.authStateMethod }), 'utf8')
    }
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
      locale: 'en',
      initialSetupDone: true,
      agents: { antigravity: { enabled: true, binaryPath: program } },
      addedAgents: options.addedAgents ?? [],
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
    const fakeConnection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: false,
      unpromptedSessions: true,
      initialize: async () => ({
        name: 'Antigravity ACP Server',
        version: options.version,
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
      close: () => {},
      ...(options.readLiveLimits ? { readLiveLimits: options.readLiveLimits } : {}),
    } as unknown as AgentConnection

    let emitSignInShown: ((method: string | null) => void) | undefined
    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        emitSignInShown = ctx.hooks.signInShown
        options.onHooks?.(ctx.hooks)
        return fakeConnection
      },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: root, PATH: process.env.PATH ?? '' },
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
      adaptersDir: path.join(root, 'adapters'),
      reportsDir: path.join(root, 'reports'),
      diagnostics: options.diagnostics ?? new Diagnostics(),
      drivers: { 'acp-providers': driver },
      launcher: {
        launch: () => {
          let resolveExit!: (info: { code: number | null; signal: null; stderr: string }) => void
          const exited = new Promise<{ code: number | null; signal: null; stderr: string }>(
            (resolve) => {
              resolveExit = resolve
            },
          )
          return {
            transport: { kind: 'stdio', stdin: null, stdout: null },
            pid: 4242,
            startedAt: Date.now(),
            exited,
            stop: () => {
              resolveExit({ code: 0, signal: null, stderr: '' })
              return exited
            },
          } as never
        },
      },
      probeCli: async () => ({ version: options.version }),
      runProgram: options.runProgram,
      timings: {
        limitsMs: options.timings?.limitsMs ?? 60_000,
        limitsBackgroundMs: options.timings?.limitsBackgroundMs ?? 5 * 60_000,
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => options.liveRef.count,
      busySessions: () => options.busyRef.count,
      ...(options.activeTurnRef ? { activeTurnSessions: () => options.activeTurnRef!.count } : {}),
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: () => {},
      configChanged: () => {},
    }
    await agents.detectAll()
    await agents.ensureReady('antigravity')
    // Emit signInShown only after ensureReady() has populated slot.runtime, matching real
    // AcpConnection behavior so startup refreshLimits does not race a null runtime.
    emitSignInShown?.(options.signInShown === undefined ? 'oauth-personal' : options.signInShown)
    await Promise.resolve()
    return agents
  }

  it('reads limits in-process via ACP /usage while default account is busy on agy 1.5.31+', async () => {
    const busyRef = { count: 1 }
    const liveRef = { count: 1 }
    const runProgram = vi.fn<(_: ProgramOptions) => Promise<ProgramRun>>()
    const readLiveLimits = vi.fn(async () => [
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 42,
        resetsAt: Date.now() + 3600_000,
        state: 'ok' as const,
        observedAt: Date.now(),
      },
    ])

    const agents = await createAgyManager({
      version: '1.5.31',
      busyRef,
      liveRef,
      readLiveLimits,
      runProgram,
    })

    await agents.refreshLimits('antigravity')
    expect(readLiveLimits).toHaveBeenCalledTimes(1)
    expect(runProgram).not.toHaveBeenCalled()
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(42)
    await agents.stopAll()
  })

  it('clears stale limits and marks administrator-managed when busy ACP /usage triggers limitsAdminManaged (#7411)', async () => {
    const busyRef = { count: 1 }
    const liveRef = { count: 1 }
    const runProgram = vi.fn<(_: ProgramOptions) => Promise<ProgramRun>>()
    let connectionHooks: ConnectionHooks | undefined
    const readLiveLimits = vi.fn(async () => {
      connectionHooks?.limitsAdminManaged?.(Date.now())
      return []
    })

    const agents = await createAgyManager({
      version: '1.6.0',
      busyRef,
      liveRef,
      signInShown: null,
      authStateMethod: 'oauth-personal',
      readLiveLimits,
      onHooks: (hooks) => {
        connectionHooks = hooks
      },
      runProgram,
    })

    // Seed an earlier cached limit to verify limitsAdminManaged drops it cleanly.
    connectionHooks?.limitsObserved?.(
      [
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 12,
          resetsAt: Date.now() + 3600_000,
          state: 'ok',
          observedAt: Date.now() - 120_000,
        },
      ],
      Date.now() - 120_000,
    )
    expect(agents.status('antigravity').limits).toHaveLength(1)
    expect(readLiveLimits).not.toHaveBeenCalled()

    await agents.refreshLimits('antigravity', { force: true, probePlan: false })
    expect(readLiveLimits).toHaveBeenCalledTimes(1)
    expect(runProgram).not.toHaveBeenCalled()

    const status = agents.status('antigravity')
    expect(status.limits).toEqual([])
    expect(status.limitsReason).toBe('administrator-managed')
    expect(status.capabilities.reports).toBe(false)

    // Subsequent non-forced refresh skips polling because the slot is now administrator-managed.
    await agents.refreshLimits('antigravity')
    expect(readLiveLimits).toHaveBeenCalledTimes(1)

    await agents.stopAll()
  })

  it('defers while busy on agy < 1.5.31 and flushes immediately once idle without waiting 60s cooldown', async () => {
    const busyRef = { count: 1 }
    const liveRef = { count: 1 }
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.6,
                  reset_time: '2026-12-15T21:22:04Z',
                },
              ],
            },
          ],
        },
      },
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const diagnostics = new Diagnostics()
    const agents = await createAgyManager({
      version: '1.5.30',
      busyRef,
      liveRef,
      diagnostics,
      runProgram,
    })

    // While busy on 1.5.30, background refresh is deferred.
    await agents.refreshLimits('antigravity')
    await vi.waitFor(
      () =>
        expect(
          diagnostics.agentEvents('antigravity').some((e) => e.event === 'limits read deferred'),
        ).toBe(true),
      { timeout: 10_000 },
    )
    expect(runProgram).not.toHaveBeenCalled()

    // Transition to idle: deferred read flushes immediately via microtask.
    busyRef.count = 0
    agents.sessionActivityChanged('antigravity')
    await vi.waitFor(
      () => {
        expect(runProgram).toHaveBeenCalledTimes(1)
        expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(40)
      },
      { timeout: 10_000 },
    )
    await agents.stopAll()
  })

  it('cancels an agy usage read in flight when the host stops, without recording a failure (#8464)', async () => {
    let started: ProgramOptions | null = null
    const runProgram = vi.fn(
      (options: ProgramOptions): Promise<ProgramRun> =>
        new Promise((resolve) => {
          started = options
          options.signal?.addEventListener('abort', () =>
            resolve({
              code: null,
              signal: 'SIGTERM',
              timedOut: false,
              aborted: true,
              output: new TextRing(1024),
              stdout: '',
            }),
          )
        }),
    )
    const agents = await createAgyManager({
      version: '1.5.30',
      busyRef: { count: 0 },
      liveRef: { count: 0 },
      runProgram,
    })

    const refresh = agents.refreshLimits('antigravity', { force: true, probePlan: false })
    await vi.waitFor(() => expect(started).not.toBeNull(), { timeout: 10_000 })
    await agents.stopAll()

    expect(started!.signal?.aborted).toBe(true)
    await refresh
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(agents.status('antigravity').limitsError).toBeUndefined()
  })

  it('uses narrowed activeTurnSessions for keyring default accounts so idle timers do not starve refreshes (#6277)', async () => {
    const busyRef = { count: 2 }
    const activeTurnRef = { count: 0 }
    const liveRef = { count: 2 }
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.7,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const agents = await createAgyManager({
      version: '1.5.30',
      busyRef,
      liveRef,
      activeTurnRef,
      runProgram,
    })

    // Scheduled timers / post-turn waiting cards keep busySessions > 0, but activeTurnSessions === 0:
    // keyring default account must refresh immediately without deferring.
    await agents.refreshLimits('antigravity')
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(30)

    // Once an active turn starts, refreshes defer; when activeTurnSessions drops to 0 (even while
    // busySessions stays > 0 due to a scheduled timer), sessionActivityChanged flushes immediately.
    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 120_000)
    try {
      activeTurnRef.count = 1
      await agents.refreshLimits('antigravity')
      expect(runProgram).toHaveBeenCalledTimes(1)

      activeTurnRef.count = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(() => expect(runProgram).toHaveBeenCalledTimes(2), { timeout: 10_000 })
    } finally {
      nowSpy.mockRestore()
    }
    await agents.stopAll()
  })

  it('reads isolated accounts on sessionActivityChanged (waitingBackground) every five minutes while keeping keyring accounts protected (#6277)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.55,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const agents = await createAgyManager({
      version: '1.5.30',
      busyRef,
      liveRef,
      activeTurnRef,
      addedAgents: [await workAccount()],
      runProgram,
    })

    let clock = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      // Initial isolated read succeeds even while activeTurnSessions === 1.
      await agents.refreshLimits('antigravity~work')
      expect(runProgram).toHaveBeenCalledTimes(1)

      // Within 60s cooldown, waitingBackground activity signal does not bypass cooldown.
      clock += 20_000
      agents.sessionActivityChanged('antigravity~work')
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(runProgram).toHaveBeenCalledTimes(1)

      // Past it, a read that has to start a program still waits: nobody asked for the numbers.
      clock += 50_000
      agents.sessionActivityChanged('antigravity~work')
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(runProgram).toHaveBeenCalledTimes(1)

      // Past five minutes, the signal reads the isolated account immediately.
      clock += 4 * 60_000
      agents.sessionActivityChanged('antigravity~work')
      await vi.waitFor(() => expect(runProgram).toHaveBeenCalledTimes(2), { timeout: 10_000 })

      // Keyring default account with activeTurnSessions === 1 stays deferred on activity change.
      agents.sessionActivityChanged('antigravity')
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(runProgram).toHaveBeenCalledTimes(2)
    } finally {
      nowSpy.mockRestore()
    }
    await agents.stopAll()
  })

  it('asks the connection of an added account at work and starts a program only when it cannot tell', async () => {
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.55,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })
    let clock = Date.now()
    let live: number | null = 47
    const readLiveLimits = vi.fn(
      async (known?: readonly PlanLimit[]): Promise<PlanLimit[] | null> =>
        live === null ? null : [{ ...known![0]!, usedPercent: live, observedAt: clock }],
    )
    const work = 'antigravity~work'
    const agents = await createAgyManager({
      version: '1.5.32',
      busyRef: { count: 1 },
      liveRef: { count: 1 },
      activeTurnRef: { count: 1 },
      addedAgents: [await workAccount()],
      // The default account has no plan to ask for here.
      signInShown: null,
      readLiveLimits,
      runProgram,
    })
    await agents.ensureReady(work)
    const used = (): number | null | undefined => agents.status(work).limits[0]?.usedPercent
    const changes = async (ms: number): Promise<void> => {
      clock += ms
      agents.sessionActivityChanged(work)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      // The first numbers come from the agent's own report, which names the models.
      await agents.refreshLimits(work)
      expect(runProgram).toHaveBeenCalledTimes(1)
      expect(readLiveLimits).not.toHaveBeenCalled()
      expect(used()).toBeCloseTo(45)

      // From then on the connection answers, for what changes in its sessions and for a menu.
      await changes(70_000)
      expect(readLiveLimits).toHaveBeenCalledTimes(1)
      expect(used()).toBe(47)
      live = 51
      clock += 10 * 60_000
      await agents.refreshLimits(work)
      expect(readLiveLimits).toHaveBeenCalledTimes(2)
      expect(used()).toBe(51)
      expect(runProgram).toHaveBeenCalledTimes(1)

      // No answer leaves the numbers as they are, and it is not asked again at every change.
      live = null
      await changes(70_000)
      await changes(70_000)
      expect(readLiveLimits).toHaveBeenCalledTimes(3)
      expect(agents.status(work).limits[0]).toMatchObject({ usedPercent: 51, state: 'ok' })
      expect(runProgram).toHaveBeenCalledTimes(1)

      // Five minutes after the last numbers, the agent's own report reads them again.
      await changes(3 * 60_000)
      await vi.waitFor(() => expect(used()).toBeCloseTo(45), { timeout: 10_000 })
      expect(runProgram).toHaveBeenCalledTimes(2)
      expect(readLiveLimits).toHaveBeenCalledTimes(3)

      // Asked for by hand, the report always reads, whatever the connection could tell.
      live = 60
      clock += 10 * 60_000
      await agents.refreshLimits(work, { force: true, probePlan: false })
      expect(runProgram).toHaveBeenCalledTimes(3)
      expect(readLiveLimits).toHaveBeenCalledTimes(3)
    } finally {
      nowSpy.mockRestore()
    }
    await agents.stopAll()
  })

  it('emits rate-limited diagnostics every 15 minutes during prolonged deferrals and resets once cleared (#6277)', async () => {
    const busyRef = { count: 0 }
    const activeTurnRef = { count: 0 }
    const liveRef = { count: 1 }
    let clock = 1_765_000_000_000
    const diagnostics = new Diagnostics({ now: () => clock })
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.85,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const agents = await createAgyManager({
        version: '1.5.30',
        busyRef,
        liveRef,
        activeTurnRef,
        diagnostics,
        runProgram,
      })

      // Initial read while idle to establish a known limitsReadAt timestamp.
      busyRef.count = 0
      activeTurnRef.count = 0
      await agents.refreshLimits('antigravity')
      expect(runProgram).toHaveBeenCalledTimes(1)

      // Enter busy state and defer after cooldown.
      busyRef.count = 1
      activeTurnRef.count = 1
      clock += 2 * 60_000
      await agents.refreshLimits('antigravity')
      const deferredEvents = () =>
        diagnostics
          .agentEvents('antigravity')
          .filter(
            (e) => e.event === 'limits read deferred' || e.event === 'limits read still deferred',
          )
      expect(deferredEvents()).toHaveLength(1)
      expect(deferredEvents()[0]).toMatchObject({
        event: 'limits read deferred',
        detail: 'busy sessions',
      })

      // Within 15 minutes, additional deferrals stay silent.
      clock += 10 * 60_000
      await agents.refreshLimits('antigravity')
      expect(deferredEvents()).toHaveLength(1)

      // At 15 minutes since last log, emit a rate-limited still-deferred diagnostic event.
      clock += 5 * 60_000
      await agents.refreshLimits('antigravity')
      expect(deferredEvents()).toHaveLength(2)
      expect(deferredEvents()[1]).toMatchObject({
        event: 'limits read still deferred',
        detail: 'busy sessions (last read 17m ago)',
      })

      // Another attempt 5 minutes later stays quiet.
      clock += 5 * 60_000
      await agents.refreshLimits('antigravity')
      expect(deferredEvents()).toHaveLength(2)

      // Once idle and refreshed, deferral clears so a future deferral logs initial event again.
      busyRef.count = 0
      activeTurnRef.count = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(() => expect(runProgram).toHaveBeenCalledTimes(2), { timeout: 10_000 })
      // Joins that read until it ends, or the next refresh would join it instead of deferring.
      await agents.refreshLimits('antigravity')

      busyRef.count = 1
      activeTurnRef.count = 1
      clock += 2 * 60_000
      await agents.refreshLimits('antigravity')
      expect(deferredEvents()).toHaveLength(3)
      expect(deferredEvents()[2]).toMatchObject({
        event: 'limits read deferred',
        detail: 'busy sessions',
      })

      await agents.stopAll()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('does not retry ACP /usage before idle when readLiveLimits returns null while busy, and flushes once on idle (#6661)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    let clock = 1_765_000_000_000
    const diagnostics = new Diagnostics({ now: () => clock })
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.65,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const readLiveLimits = vi.fn(async (): Promise<PlanLimit[] | null> => null)
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const agents = await createAgyManager({
      version: '1.5.32',
      busyRef,
      liveRef,
      activeTurnRef,
      diagnostics,
      timings: { limitsMs: 60_000, limitsBackgroundMs: 20 },
      readLiveLimits,
      runProgram,
    })

    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      // Background timer + initial busy refresh call readLiveLimits once, get null, and defer
      // until idle rather than entering a microtask or timer retry loop.
      agents.startLimitReads()
      await agents.refreshLimits('antigravity')
      await new Promise((resolve) => setTimeout(resolve, 75))
      expect(readLiveLimits).toHaveBeenCalledTimes(1)
      expect(runProgram).not.toHaveBeenCalled()

      // Subsequent busy activity signals and non-forced refreshes past cooldown must NOT re-call
      // readLiveLimits before sessions become idle, nor emit duplicate deferral logs.
      agents.sessionsChanged('antigravity')
      agents.sessionActivityChanged('antigravity')
      clock += 2 * 60_000
      await agents.refreshLimits('antigravity')
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(readLiveLimits).toHaveBeenCalledTimes(1)
      expect(runProgram).not.toHaveBeenCalled()
      expect(
        diagnostics.agentEvents('antigravity').filter((e) => e.event === 'limits read deferred'),
      ).toHaveLength(1)

      // Becoming idle flushes at most once via `agy usage --json`, without looping or re-calling ACP /usage.
      busyRef.count = 0
      activeTurnRef.count = 0
      agents.sessionActivityChanged('antigravity')
      await vi.waitFor(
        () => {
          expect(runProgram).toHaveBeenCalledTimes(1)
          expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(35)
        },
        { timeout: 10_000 },
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(runProgram).toHaveBeenCalledTimes(1)
      expect(readLiveLimits).toHaveBeenCalledTimes(1)

      await agents.stopAll()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('flushes once when a session becomes idle while readLiveLimits is in flight and returns null (#6661)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.8,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    let finishLiveRead!: (value: PlanLimit[] | null) => void
    const readLiveLimits = vi.fn(
      () =>
        new Promise<PlanLimit[] | null>((resolve) => {
          finishLiveRead = resolve
        }),
    )
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const agents = await createAgyManager({
      version: '1.5.32',
      busyRef,
      liveRef,
      activeTurnRef,
      readLiveLimits,
      runProgram,
    })
    // Wait for any startup refresh triggered by signInShown to reach readLiveLimits.
    const inFlight = agents.refreshLimits('antigravity')
    await vi.waitFor(() => expect(readLiveLimits).toHaveBeenCalledTimes(1), { timeout: 10_000 })

    // Turn finishes while readLiveLimits is still awaiting; then readLiveLimits resolves to null.
    busyRef.count = 0
    activeTurnRef.count = 0
    agents.sessionActivityChanged('antigravity')
    finishLiveRead(null)
    await inFlight

    await vi.waitFor(
      () => {
        expect(runProgram).toHaveBeenCalledTimes(1)
        expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(20)
      },
      { timeout: 10_000 },
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(readLiveLimits).toHaveBeenCalledTimes(1)

    await agents.stopAll()
  })

  it('skips background ACP /usage for gateway accounts without a Google plan and avoids deferral loops on empty quota replies (#6661)', async () => {
    // 1. Gateway account where ACP session answered no Google tier and no auth state exists:
    // background refresh skips readLiveLimits completely, never defers, and does not run on idle.
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    const gatewayDiagnostics = new Diagnostics()
    const gatewayLiveRead = vi.fn(async (): Promise<PlanLimit[] | null> => null)
    const gatewayRunProgram = vi.fn<(_: ProgramOptions) => Promise<ProgramRun>>()

    const gatewayAgents = await createAgyManager({
      version: '1.5.32',
      busyRef,
      liveRef,
      activeTurnRef,
      diagnostics: gatewayDiagnostics,
      signInShown: null,
      timings: { limitsMs: 60_000, limitsBackgroundMs: 20 },
      readLiveLimits: gatewayLiveRead,
      runProgram: gatewayRunProgram,
    })

    gatewayAgents.startLimitReads()
    await gatewayAgents.refreshLimits('antigravity')
    await new Promise((resolve) => setTimeout(resolve, 75))
    expect(gatewayLiveRead).not.toHaveBeenCalled()
    expect(gatewayRunProgram).not.toHaveBeenCalled()
    expect(
      gatewayDiagnostics
        .agentEvents('antigravity')
        .filter((e) => e.event === 'limits read deferred'),
    ).toHaveLength(0)

    busyRef.count = 0
    activeTurnRef.count = 0
    gatewayAgents.sessionActivityChanged('antigravity')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(gatewayLiveRead).not.toHaveBeenCalled()
    expect(gatewayRunProgram).not.toHaveBeenCalled()
    await gatewayAgents.stopAll()

    // 2. Gateway account with stale oauth-personal auth state whose ACP /usage replies with an
    // explicit empty quota list ([]): does not defer or enter a skip-cooldown retry loop, yet
    // manual forced refresh still works.
    const staleBusyRef = { count: 1 }
    const staleActiveTurnRef = { count: 1 }
    const staleLiveRef = { count: 1 }
    const staleDiagnostics = new Diagnostics()
    const staleUsageJson = JSON.stringify({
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
                  remaining_fraction: 0.5,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const staleLiveRead = vi.fn(async (): Promise<PlanLimit[] | null> => [])
    const staleRunProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(staleUsageJson)
      return {
        code: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        output,
        stdout: staleUsageJson,
      }
    })

    const staleAgents = await createAgyManager({
      version: '1.5.32',
      busyRef: staleBusyRef,
      liveRef: staleLiveRef,
      activeTurnRef: staleActiveTurnRef,
      diagnostics: staleDiagnostics,
      signInShown: null,
      authStateMethod: 'oauth-personal',
      readLiveLimits: staleLiveRead,
      runProgram: staleRunProgram,
    })

    await staleAgents.refreshLimits('antigravity')
    await new Promise((resolve) => setImmediate(resolve))
    expect(staleLiveRead).toHaveBeenCalledTimes(1)
    expect(staleRunProgram).not.toHaveBeenCalled()
    expect(
      staleDiagnostics.agentEvents('antigravity').filter((e) => e.event === 'limits read deferred'),
    ).toHaveLength(0)

    // Repeated background signals, cooldown expiry, and idle transition do not trigger retries.
    staleAgents.sessionActivityChanged('antigravity')
    staleBusyRef.count = 0
    staleActiveTurnRef.count = 0
    staleAgents.sessionActivityChanged('antigravity')
    const futureSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000)
    try {
      await staleAgents.refreshLimits('antigravity')
      await new Promise((resolve) => setImmediate(resolve))
      expect(staleLiveRead).toHaveBeenCalledTimes(1)
      expect(staleRunProgram).not.toHaveBeenCalled()
    } finally {
      futureSpy.mockRestore()
    }

    // Explicit manual refresh still bypasses unsupported/cooldown state and reads live usage.
    await staleAgents.refreshLimits('antigravity', { force: true, probePlan: false })
    expect(staleRunProgram).toHaveBeenCalledTimes(1)
    expect(staleAgents.status('antigravity').limits[0]?.usedPercent).toBe(50)
    await staleAgents.stopAll()
  })

  it('preserves manual forced refresh while a busy subscription account is deferred after readLiveLimits returned null (#6661)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    const usageJson = JSON.stringify({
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
                  remaining_fraction: 0.72,
                  reset_time: '2099-01-01T05:00:00Z',
                },
              ],
            },
          ],
        },
      },
    })
    const readLiveLimits = vi.fn(async (): Promise<PlanLimit[] | null> => null)
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageJson)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: usageJson }
    })

    const agents = await createAgyManager({
      version: '1.5.32',
      busyRef,
      liveRef,
      activeTurnRef,
      readLiveLimits,
      runProgram,
    })

    await agents.refreshLimits('antigravity')
    await new Promise((resolve) => setImmediate(resolve))
    expect(readLiveLimits).toHaveBeenCalledTimes(1)
    expect(runProgram).not.toHaveBeenCalled()

    // Manual refresh still succeeds immediately while busy and deferred.
    await agents.refreshLimits('antigravity', { force: true, probePlan: false })
    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(28)

    await agents.stopAll()
  })

  it('retries ACP /usage after the 5-minute cooldown during continuous busy sessions instead of locking out permanently (#7227)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    let clock = 1_765_100_000_000
    let attempt = 0
    const readLiveLimits = vi.fn(async (): Promise<PlanLimit[] | null> => {
      attempt++
      if (attempt === 1) return null
      return [
        {
          window: 'five_hour_gemini_models',
          label: '5-hour · Gemini Models',
          usedPercent: 14,
          resetsAt: clock + 4 * 3_600_000,
          state: 'ok',
          observedAt: clock,
        },
      ]
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: '{}' }
    })

    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      const agents = await createAgyManager({
        version: '1.6.0',
        busyRef,
        liveRef,
        activeTurnRef,
        readLiveLimits,
        runProgram,
      })

      // First busy attempt fails transiently (e.g. startup ensureGuest race) and defers.
      await agents.refreshLimits('antigravity')
      expect(readLiveLimits).toHaveBeenCalledTimes(1)
      expect(runProgram).not.toHaveBeenCalled()

      // Still inside cooldown (+2m): stays deferred.
      clock += 2 * 60_000
      await agents.refreshLimits('antigravity')
      expect(readLiveLimits).toHaveBeenCalledTimes(1)

      // Past 5-minute cooldown (+4m more = +6m total): retries ACP /usage even while still busy.
      clock += 4 * 60_000
      await agents.refreshLimits('antigravity')
      expect(readLiveLimits).toHaveBeenCalledTimes(2)
      expect(runProgram).not.toHaveBeenCalled()
      expect(agents.status('antigravity').limits[0]?.usedPercent).toBe(14)

      await agents.stopAll()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('retries ACP /usage once when a child registers after startup race, handles in-flight races, and respects cap/shutdown (#14738)', async () => {
    const busyRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const liveRef = { count: 1 }
    let clock = 1_765_200_000_000
    const makeLimit = (usedPercent: number): PlanLimit => ({
      window: 'five_hour_gemini_models',
      label: '5-hour · Gemini Models',
      usedPercent,
      resetsAt: clock + 4 * 3_600_000,
      state: 'ok',
      observedAt: clock,
    })
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: '{}' }
    })

    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    try {
      // Case 1: recovery after deferral within the 5-minute cooldown.
      let hooks1: ConnectionHooks | undefined
      let attempt1 = 0
      const read1 = vi.fn(async (): Promise<PlanLimit[] | null> => {
        attempt1++
        return attempt1 === 1 ? null : [makeLimit(22)]
      })
      const m1 = await createAgyManager({
        version: '1.6.7',
        busyRef,
        liveRef,
        activeTurnRef,
        readLiveLimits: read1,
        onHooks: (h) => {
          hooks1 = h
        },
        runProgram,
      })
      await m1.refreshLimits('antigravity')
      expect(read1).toHaveBeenCalledTimes(1)
      clock += 10_000
      await m1.refreshLimits('antigravity')
      expect(read1).toHaveBeenCalledTimes(1)

      hooks1!.liveLimitsReady!()
      await vi.waitFor(() => {
        expect(read1).toHaveBeenCalledTimes(2)
        expect(m1.status('antigravity').limits[0]?.usedPercent).toBe(22)
      })
      expect(runProgram).not.toHaveBeenCalled()
      await m1.stopAll()

      // Case 2: child registers while the first read is still resolving null.
      let hooks2: ConnectionHooks | undefined
      let releaseFirst!: (v: PlanLimit[] | null) => void
      let attempt2 = 0
      const read2 = vi.fn((): Promise<PlanLimit[] | null> => {
        attempt2++
        if (attempt2 === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve
          })
        }
        return Promise.resolve([makeLimit(33)])
      })
      const m2 = await createAgyManager({
        version: '1.6.7',
        busyRef,
        liveRef,
        activeTurnRef,
        readLiveLimits: read2,
        onHooks: (h) => {
          hooks2 = h
        },
        runProgram,
      })
      const firstRun = m2.refreshLimits('antigravity')
      await vi.waitFor(() => expect(read2).toHaveBeenCalledTimes(1))
      hooks2!.liveLimitsReady!()
      releaseFirst(null)
      await firstRun
      await vi.waitFor(() => {
        expect(read2).toHaveBeenCalledTimes(2)
        expect(m2.status('antigravity').limits[0]?.usedPercent).toBe(33)
      })
      await m2.stopAll()

      // Case 3: single-retry cap holds even if a failed idle flush clears limitsDeferredAfterAcpUntil,
      // and the next deferral window after the 5m retry expiry gets a fresh readiness retry.
      let hooks3: ConnectionHooks | undefined
      let attempt3 = 0
      const read3 = vi.fn(async (): Promise<PlanLimit[] | null> => {
        attempt3++
        return attempt3 === 4 ? [makeLimit(44)] : null
      })
      const runProgram3 = vi.fn(async (): Promise<ProgramRun> => {
        const output = new TextRing(4096)
        output.push('failed')
        return {
          code: 1,
          signal: null,
          timedOut: false,
          aborted: false,
          output,
          stdout: '',
        }
      })
      const m3 = await createAgyManager({
        version: '1.6.7',
        busyRef,
        liveRef,
        activeTurnRef,
        readLiveLimits: read3,
        onHooks: (h) => {
          hooks3 = h
        },
        runProgram: runProgram3,
      })
      await m3.refreshLimits('antigravity')
      hooks3!.liveLimitsReady!()
      await vi.waitFor(() => expect(read3).toHaveBeenCalledTimes(2))

      // Immediate signal after the second null read (before idle) is suppressed.
      hooks3!.liveLimitsReady!()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(read3).toHaveBeenCalledTimes(2)

      // Idle flush runs and fails, clearing limitsDeferredAfterAcpUntil without resetting retry expiry.
      busyRef.count = 0
      activeTurnRef.count = 0
      m3.sessionActivityChanged('antigravity')
      await vi.waitFor(() => expect(runProgram3).toHaveBeenCalledTimes(1))
      busyRef.count = 1
      activeTurnRef.count = 1

      // Past the 60s failure backoff, still inside the 5-minute retry window.
      clock += 2 * 60_000
      hooks3!.liveLimitsReady!()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(read3).toHaveBeenCalledTimes(2)

      // After retry window + failure backoff expire, a new busy deferral permits one fresh retry.
      clock += 3 * 60_000
      await m3.refreshLimits('antigravity')
      expect(read3).toHaveBeenCalledTimes(3)
      hooks3!.liveLimitsReady!()
      await vi.waitFor(() => {
        expect(read3).toHaveBeenCalledTimes(4)
        expect(m3.status('antigravity').limits[0]?.usedPercent).toBe(44)
      })

      // Case 4: shutdown suppresses a liveLimitsReady signal while a retry is otherwise eligible.
      clock += 5 * 60_000
      await m3.refreshLimits('antigravity')
      expect(read3).toHaveBeenCalledTimes(5)
      await m3.stopAll()
      hooks3!.liveLimitsReady!()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(read3).toHaveBeenCalledTimes(5)
      expect(runProgram3).toHaveBeenCalledTimes(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('swallows rejected agyLiveRun without unhandledRejection and skips stale gen/stop', async () => {
    let rejectLive!: (err: Error) => void
    const liveRun = new Promise<'read'>((_, reject) => {
      rejectLive = reject
    })
    const refreshLimits = vi.fn(async () => {})
    const clearAntigravityLimitsDeferred = vi.fn()
    const canRetryAntigravityChildReady = vi.fn(() => true)
    const limits = {
      refreshLimits,
      clearAntigravityLimitsDeferred,
      canRetryAntigravityChildReady,
    } as unknown as UsageLimits
    const slot = {
      id: 'antigravity',
      def: { id: 'antigravity' },
      removing: false,
      intentionalStop: false,
      signIn: 'signed-in',
      limitsUnsupported: false,
      accountEpoch: 1,
      runGeneration: 1,
      limitsRun: null,
      agyLiveRun: liveRun,
      limitsDeferred: true,
      limitsDeferredAfterAcpUntil: 0,
      agyLiveHeldUntil: 0,
      agyChildReadyRetryGen: null,
      agyChildReadyRetryUntil: 0,
    } as unknown as Slot

    retryAntigravityChildReady(limits, slot)
    slot.agyLiveRun = null
    slot.runGeneration = 2
    rejectLive(new Error('live read failed'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refreshLimits).not.toHaveBeenCalled()

    // Same generation rejects: retry still fires without an unhandled rejection.
    let rejectLive2!: (err: Error) => void
    slot.agyLiveRun = new Promise<'read'>((_, reject) => {
      rejectLive2 = reject
    })
    retryAntigravityChildReady(limits, slot)
    slot.agyLiveRun = null
    rejectLive2(new Error('live read failed again'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(refreshLimits).toHaveBeenCalledTimes(1)
  })
})

describe('AgentOptionsStore agy 1.5.31+ model-family default effort preservation', () => {
  it('clears stale cross-model thought_level when switching Antigravity models while keeping explicit picks', async () => {
    const root = await tempFolder('kettu-agy-options-')
    const store = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: () => {},
    })

    const neonModel: ConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    }
    const neonEffort: ConfigOption = {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      value: 'high',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'XHigh' },
      ],
    }
    const claudeModel: ConfigOption = { ...neonModel, value: 'claude-opus-5-5' }
    const claudeDefaultEffort: ConfigOption = {
      id: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      value: 'medium',
      choices: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    }

    store.started('antigravity', [neonModel, neonEffort], '/repo')
    store.chose('antigravity', neonEffort, 'xhigh', [neonModel, { ...neonEffort, value: 'xhigh' }])
    expect(store.rememberedOf('antigravity')).toEqual({ thought_level: 'xhigh' })

    // Switching to another model family drops the stale cross-family thought_level memory
    // so agy 1.5.31's server-configured default effort applies on the next session.
    store.chose('antigravity', claudeModel, 'claude-opus-5-5', [claudeModel, claudeDefaultEffort])
    expect(store.rememberedOf('antigravity')).toEqual({ model: 'claude-opus-5-5' })
    expect(store.get('antigravity')?.levels['claude-opus-5-5']?.value).toBe('medium')

    // Explicit effort choice after switching is still remembered.
    store.chose('antigravity', claudeDefaultEffort, 'high', [
      claudeModel,
      { ...claudeDefaultEffort, value: 'high' },
    ])
    expect(store.rememberedOf('antigravity')).toEqual({
      model: 'claude-opus-5-5',
      thought_level: 'high',
    })
  })
})

describe('Antigravity transient EOF hidden-probe and refreshAccount protection (#6524)', () => {
  async function createProbeAgyManager(options: {
    version?: string
    closeSession?: boolean
    onHiddenNewSession: () => { sessionId: string; config: ConfigOption[] }
    runProgram?: (opts: ProgramOptions) => Promise<ProgramRun>
    optionsSeen?: (agentId: string, config: readonly ConfigOption[]) => void
  }) {
    const root = await tempFolder('kettu-agy-eof-probe-')
    const program = path.join(root, 'agy')
    const version = options.version ?? '1.5.31'
    await writeFile(program, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 })
    await chmod(program, 0o755)
    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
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
    const newSessionCalls: Array<{ cwd: string; hidden?: unknown }> = []
    let launchCount = 0
    let stopCount = 0
    const makeConnection = () =>
      ({
        isClosed: false,
        closed: new Promise<void>(() => {}),
        hiddenSessions: false,
        unpromptedSessions: true,
        initialize: async () => ({
          name: 'Antigravity ACP Server',
          version,
          capabilities: {
            loadSession: true,
            listSessions: true,
            resumeSession: true,
            closeSession: options.closeSession ?? true,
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
        newSession: async (cwd: string, sessionOptions?: { hidden?: unknown }) => {
          newSessionCalls.push({ cwd, hidden: sessionOptions?.hidden })
          return options.onHiddenNewSession()
        },
        removeHidden: async () => {},
        close: () => {},
      }) as unknown as AgentConnection

    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        ctx.hooks.signInShown?.('oauth-personal')
        return makeConnection()
      },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: root, PATH: process.env.PATH ?? '' },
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
      adaptersDir: path.join(root, 'adapters'),
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      drivers: { 'acp-providers': driver },
      launcher: {
        launch: () => {
          launchCount++
          let resolveExit!: (info: { code: number | null; signal: null; stderr: string }) => void
          const exited = new Promise<{ code: number | null; signal: null; stderr: string }>(
            (resolve) => {
              resolveExit = resolve
            },
          )
          return {
            transport: { kind: 'stdio', stdin: null, stdout: null },
            pid: 4200 + launchCount,
            startedAt: Date.now(),
            exited,
            stop: () => {
              stopCount++
              resolveExit({ code: 0, signal: null, stderr: '' })
              return exited
            },
          } as never
        },
      },
      probeCli: async () => ({ version }),
      ...(options.runProgram ? { runProgram: options.runProgram } : {}),
      timings: {
        limitsMs: 60_000,
        limitsBackgroundMs: 5 * 60_000,
        antigravityUsageRetryDelaysMs: [0, 0],
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })
    agents.hooks = {
      liveSessions: () => 0,
      busySessions: () => 0,
      activeTurnSessions: () => 0,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: () => true,
      optionsSeen: (agentId, config) => {
        options.optionsSeen?.(agentId, config)
      },
      configChanged: () => {},
    }
    await agents.detectAll()
    await agents.ensureReady('antigravity')
    return {
      agents,
      root,
      newSessionCalls,
      launchCount: () => launchCount,
      stopCount: () => stopCount,
    }
  }

  it('skips optionsSeen and recycles idle single-process agy when readInHiddenSession gets a mode-only config', async () => {
    const modeOnly: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
    ]
    const seenCalls: Array<{ agentId: string; config: readonly ConfigOption[] }> = []
    const ctx = await createProbeAgyManager({
      closeSession: false,
      onHiddenNewSession: () => ({ sessionId: 'hidden-1', config: modeOnly }),
      optionsSeen: (agentId, config) => {
        seenCalls.push({ agentId, config })
      },
    })

    const read = await ctx.agents.readConfig('antigravity', ctx.root)
    expect(read).toEqual([])
    expect(seenCalls).toEqual([])
    expect(ctx.newSessionCalls).toHaveLength(1)
    expect(ctx.stopCount()).toBe(1)

    await ctx.agents.stopAll()
  })

  it('skips probeAntigravityPlan on refreshAccount when agy usage fails with transient loadCodeAssist EOF, but still probes on non-transient errors', async () => {
    const healthyConfig: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gemini-4-neon',
        choices: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
    ]
    let usageError =
      'Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\n'
    const runProgram = vi.fn(async (): Promise<ProgramRun> => {
      const output = new TextRing(4096)
      output.push(usageError)
      return { code: 1, signal: null, timedOut: false, aborted: false, output, stdout: '' }
    })

    const ctx = await createProbeAgyManager({
      onHiddenNewSession: () => ({ sessionId: 'hidden-probe', config: healthyConfig }),
      runProgram,
    })
    // Wait for any startup background limits read triggered by ensureReady before asserting calls.
    await ctx.agents.refreshLimits('antigravity').catch(() => {})
    runProgram.mockClear()

    // 1. Transient EOF during manual refreshAccount retries bounded times, and must NOT restart
    //    idle agy acp or spawn a hidden session.
    await ctx.agents.refreshAccount('antigravity', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(3)
    expect(ctx.stopCount()).toBe(0)
    expect(ctx.newSessionCalls).toHaveLength(0)
    expect(ctx.agents.status('antigravity').signIn).not.toBe('required')
    expect(ctx.agents.status('antigravity').limitsError).toContain('EOF')

    // 2. Non-transient usage error on a forced idle refresh does not retry and still runs probeAntigravityPlan.
    usageError = 'Error: unexpected usage command payload\n'
    await ctx.agents.refreshAccount('antigravity', { force: true })
    expect(runProgram).toHaveBeenCalledTimes(4)
    expect(ctx.stopCount()).toBe(1)
    expect(ctx.newSessionCalls).toHaveLength(1)
    expect(ctx.newSessionCalls[0]?.hidden).toBe('options')

    await ctx.agents.stopAll()
  })
})

describe('Antigravity model catalog refresh on upgrade, manual refresh, and degraded subset recovery (#6339)', () => {
  const MODE_OPTION: ConfigOption = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: 'default',
    choices: [{ value: 'default', name: 'Default' }],
  }

  const HYDROGEN_ONLY_CONFIG = (): ConfigOption[] => [
    MODE_OPTION,
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-hydrogen',
      choices: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
    },
  ]

  const FULL_PAID_CONFIG = (): ConfigOption[] => [
    MODE_OPTION,
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      value: 'gemini-4-neon',
      choices: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'orchestrator-carbon', name: 'Orchestrator (Carbon)' },
        { value: 'orchestrator-hydrogen', name: 'Orchestrator (Hydrogen)' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    },
  ]

  const FREE_USAGE_JSON = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.8,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  const PAID_USAGE_JSON = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
            buckets: [
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.9,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              {
                id: 'claude-5h',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '2099-01-01T05:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })

  async function createUpgradeAgyHarness(options: {
    onHiddenNewSession: (
      hooks: ConnectionHooks,
      attempt: number,
    ) => { sessionId: string; config: ConfigOption[] }
    runProgram?: (opts: ProgramOptions) => Promise<ProgramRun>
    readLiveLimits?: (existing?: readonly PlanLimit[]) => Promise<PlanLimit[] | null>
    liveRef?: { count: number }
    activeTurnRef?: { count: number }
    logEmail?: string | null
    restoredAccount?: { label: string; email: string | null; tier?: string }
  }) {
    const root = await tempFolder('kettu-agy-6339-')
    const program = path.join(root, 'agy')
    const version = '1.5.31'
    await writeFile(program, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 })
    await chmod(program, 0o755)
    const logDir = path.join(root, '.gemini', 'antigravity-cli', 'log')
    await mkdir(logDir, { recursive: true })
    const logEmail = options.logEmail === undefined ? 'same@example.com' : options.logEmail
    if (logEmail !== null) {
      await writeFile(
        path.join(logDir, 'cli-20261217_090000.log'),
        `I1217 09:00:00.100000 1 server_oauth.go:221] applyAuthResult: email=${logEmail}\n`,
        'utf8',
      )
    }

    const platform = process.platform === 'win32' ? 'win32' : process.platform
    const nodeRuntime = { command: process.execPath, env: {} }
    const settings: HostSettings = {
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

    const optionBroadcasts: ConfigOption[][] = []
    const optionsStore = new AgentOptionsStore({
      file: agentOptionsFile(root, () => {}),
      changed: (changed) => {
        optionBroadcasts.push(changed.config)
      },
    })
    await optionsStore.load()

    const liveRef = options.liveRef ?? { count: 0 }
    const activeTurnRef = options.activeTurnRef ?? { count: 0 }
    const newSessionCalls: Array<{ cwd: string; hidden?: unknown }> = []
    const removedSessionIds: string[] = []
    let launchCount = 0
    let stopCount = 0
    let probeSeq = 0

    const driver: ProcessDriver = {
      kind: 'process',
      connect: (_transport, ctx) => {
        ctx.hooks.signInShown?.('oauth-personal')
        return {
          isClosed: false,
          closed: new Promise<void>(() => {}),
          hiddenSessions: false,
          unpromptedSessions: true,
          initialize: async () => ({
            name: 'Antigravity ACP Server',
            version,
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
          newSession: async (cwd: string, sessionOptions?: { hidden?: unknown }) => {
            newSessionCalls.push({ cwd, hidden: sessionOptions?.hidden })
            probeSeq++
            return options.onHiddenNewSession(ctx.hooks, probeSeq)
          },
          removeHidden: async (sessionId: string) => {
            removedSessionIds.push(sessionId)
          },
          close: () => {},
          ...(options.readLiveLimits ? { readLiveLimits: options.readLiveLimits } : {}),
        } as unknown as AgentConnection
      },
    }

    const agents = new AgentManager({
      catalog: [ANTIGRAVITY],
      platform,
      nodeRuntime,
      appVersion: '1.0.0-test',
      env: new EnvironmentService({
        platform,
        nodeRuntime,
        baseEnv: { HOME: root, PATH: process.env.PATH ?? '' },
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
      adaptersDir: path.join(root, 'adapters'),
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      drivers: { 'acp-providers': driver },
      launcher: {
        launch: () => {
          launchCount++
          let resolveExit!: (info: { code: number | null; signal: null; stderr: string }) => void
          const exited = new Promise<{ code: number | null; signal: null; stderr: string }>(
            (resolve) => {
              resolveExit = resolve
            },
          )
          return {
            transport: { kind: 'stdio', stdin: null, stdout: null },
            pid: 5100 + launchCount,
            startedAt: Date.now(),
            exited,
            stop: () => {
              stopCount++
              resolveExit({ code: 0, signal: null, stderr: '' })
              return exited
            },
          } as never
        },
      },
      probeCli: async () => ({ version }),
      ...(options.runProgram ? { runProgram: options.runProgram } : {}),
      timings: {
        limitsMs: 60_000,
        limitsBackgroundMs: 5 * 60_000,
        antigravityUsageRetryDelaysMs: [0, 0],
      },
      status: () => {},
      processes: () => {},
      authCommands: () => {},
    })

    agents.hooks = {
      liveSessions: () => liveRef.count,
      busySessions: () => activeTurnRef.count,
      activeTurnSessions: () => activeTurnRef.count,
      agentExited: () => {},
      signedIn: () => {},
      accountChanged: async () => {},
      optionsKnown: (id) => optionsStore.known(id),
      optionsMeta: (id) => {
        const entry = optionsStore.get(id)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: optionsStore.configFingerprint(id),
          hasModelOption: entry.config.some(
            (o) => o.category === 'model' && o.type === 'select' && (o.choices?.length ?? 0) > 0,
          ),
          config: entry.config,
        }
      },
      optionsSeen: (id, config, folder, modelLevels, modelSpeeds, seenOptions) => {
        optionsStore.started(id, config, folder, modelLevels, modelSpeeds, seenOptions)
      },
      configChanged: () => {},
    }

    const restoredAccount = options.restoredAccount ?? {
      label: 'Antigravity Starter Quota',
      email: 'same@example.com',
    }
    await agents.detectAll()
    agents.restore({
      version: 1,
      agents: {
        antigravity: {
          account: {
            kind: 'account',
            ...restoredAccount,
          },
          limits: [
            {
              window: 'five_hour_gemini_models',
              label: '5-hour · Gemini Models',
              usedPercent: 20,
              resetsAt: Date.parse('2099-01-01T05:00:00Z'),
              state: 'ok',
              observedAt: Date.now() - 120_000,
              models: ['Gemini 4 Hydrogen'],
            },
          ],
          signIn: 'oauth-personal',
        },
      },
    })
    optionsStore.started('antigravity', HYDROGEN_ONLY_CONFIG(), root)
    optionBroadcasts.length = 0

    await agents.ensureReady('antigravity')
    return {
      agents,
      optionsStore,
      optionBroadcasts,
      liveRef,
      activeTurnRef,
      newSessionCalls,
      removedSessionIds,
      launchCount: () => launchCount,
      stopCount: () => stopCount,
    }
  }

  function usageRun(json: string): ProgramRun {
    const output = new TextRing(16 * 1024)
    output.push(json)
    return { code: 0, signal: null, timedOut: false, aborted: false, output, stdout: json }
  }

  it('re-probes and pushes upgraded 8-model catalog on manual refreshLimits / refreshAccount without interrupting live idle sessions', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    const runProgram = vi.fn(async () => usageRun(PAID_USAGE_JSON))

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      onHiddenNewSession: (hooks, attempt) => {
        hooks.account({ kind: 'account', label: 'Google AI Pro', email: null })
        return { sessionId: `hidden-upgrade-${attempt}`, config: FULL_PAID_CONFIG() }
      },
    })

    // User clicks "重新读取套餐用量" while an Antigravity session is open & idle.
    await ctx.agents.refreshLimits('antigravity', { force: true })

    // Live runtime was NOT stopped or restarted; only a temporary hidden probe ran and was removed.
    expect(ctx.stopCount()).toBe(0)
    expect(ctx.launchCount()).toBe(1)
    expect(ctx.newSessionCalls).toHaveLength(1)
    expect(ctx.newSessionCalls[0]?.hidden).toBe('options')
    expect(ctx.removedSessionIds).toEqual(['hidden-upgrade-1'])

    // Plan label, email, both quota groups, and all 8 models in AgentOptionsStore updated immediately.
    const status = ctx.agents.status('antigravity')
    expect(status.account).toEqual({
      kind: 'account',
      label: 'Google AI Pro',
      email: 'same@example.com',
    })
    expect(status.limits.map((l) => l.window).sort()).toEqual([
      'five_hour_claude_and_gpt_models',
      'five_hour_gemini_models',
    ])
    const cachedChoices = ctx.optionsStore
      .get('antigravity')
      ?.config.find((o) => o.category === 'model')?.choices
    expect(cachedChoices).toHaveLength(8)
    expect(cachedChoices?.map((c) => c.value)).toContain('claude-opus-5-5')
    expect(ctx.optionBroadcasts).toHaveLength(1)

    // Manual refreshAccount while still live & idle also probes without interrupting the session.
    await ctx.agents.refreshAccount('antigravity', { force: true })
    expect(ctx.stopCount()).toBe(0)
    expect(ctx.newSessionCalls).toHaveLength(2)

    await ctx.agents.stopAll()
  })

  it('defers model re-probe while an active Antigravity turn runs and flushes automatically once idle', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 1 }
    const readLiveLimits = vi.fn(async () => [
      {
        window: 'five_hour_gemini_models',
        label: '5-hour · Gemini Models',
        usedPercent: 10,
        resetsAt: Date.parse('2099-01-01T05:00:00Z'),
        state: 'ok' as const,
        observedAt: Date.now(),
      },
      {
        window: 'five_hour_claude_and_gpt_models',
        label: '5-hour · Claude and GPT models',
        usedPercent: 0,
        resetsAt: Date.parse('2099-01-01T05:00:00Z'),
        state: 'ok' as const,
        observedAt: Date.now(),
      },
    ])

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      readLiveLimits,
      onHiddenNewSession: (hooks, attempt) => {
        hooks.account({ kind: 'account', label: 'Google AI Pro', email: null })
        return { sessionId: `hidden-deferred-${attempt}`, config: FULL_PAID_CONFIG() }
      },
    })

    // Background ACP /usage detects the new Claude/GPT quota group during an active turn:
    // must NOT spawn a hidden session while activeTurnSessions > 0.
    await ctx.agents.refreshLimits('antigravity')
    expect(readLiveLimits).toHaveBeenCalledTimes(1)
    expect(ctx.newSessionCalls).toHaveLength(0)
    expect(ctx.stopCount()).toBe(0)

    // Turn finishes while session remains open & idle: deferred probe flushes automatically.
    activeTurnRef.count = 0
    ctx.agents.sessionActivityChanged('antigravity')
    await vi.waitFor(() => expect(ctx.newSessionCalls).toHaveLength(1))

    // The probe stores the models, then reads the account's email back from the CLI's log.
    await vi.waitFor(
      () => {
        const cachedChoices = ctx.optionsStore
          .get('antigravity')
          ?.config.find((o) => o.category === 'model')?.choices
        expect(cachedChoices).toHaveLength(8)
        expect(ctx.agents.status('antigravity').account).toEqual({
          kind: 'account',
          label: 'Google AI Pro',
          email: 'same@example.com',
        })
      },
      { timeout: 10_000 },
    )
    expect(ctx.newSessionCalls).toHaveLength(1)
    expect(ctx.stopCount()).toBe(0)
    expect(ctx.agents.status('antigravity').limits).toHaveLength(2)

    await ctx.agents.stopAll()
  })

  it('auto-reprobes models on non-forced refreshLimits when quota groups expand from Gemini-only to Gemini + Claude/GPT', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    const runProgram = vi.fn(async () => usageRun(PAID_USAGE_JSON))

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      onHiddenNewSession: (_hooks, attempt) => ({
        sessionId: `hidden-bg-${attempt}`,
        config: FULL_PAID_CONFIG(),
      }),
    })

    await ctx.agents.refreshLimits('antigravity')

    expect(runProgram).toHaveBeenCalledTimes(1)
    expect(ctx.stopCount()).toBe(0)
    expect(ctx.newSessionCalls).toHaveLength(1)
    expect(
      ctx.optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(8)

    await ctx.agents.stopAll()
  })

  it('retries once on intermittent Hydrogen-only upstream flake to recover full catalog, and preserves full cache on persistent flake', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    const runProgram = vi.fn(async () => usageRun(PAID_USAGE_JSON))
    // Attempt 1 flakes (Hydrogen-only), attempt 2 recovers (8 models), attempts 3-4 persistently flake.
    const responses = [
      HYDROGEN_ONLY_CONFIG(),
      FULL_PAID_CONFIG(),
      HYDROGEN_ONLY_CONFIG(),
      HYDROGEN_ONLY_CONFIG(),
    ]

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      onHiddenNewSession: (_hooks, attempt) => ({
        sessionId: `hidden-flake-${attempt}`,
        config: responses[attempt - 1] ?? HYDROGEN_ONLY_CONFIG(),
      }),
    })

    // First manual refresh hits Hydrogen-only flake on attempt 1, retries once, and recovers all 8 models.
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.newSessionCalls).toHaveLength(2)
    expect(ctx.removedSessionIds).toEqual(['hidden-flake-1', 'hidden-flake-2'])
    expect(
      ctx.optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(8)

    // Subsequent refresh hits persistent Hydrogen-only flake on both attempts: cached 8 models stay intact!
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.newSessionCalls).toHaveLength(4)
    expect(
      ctx.optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(8)

    await ctx.agents.stopAll()
  })

  it('allows shrinking cached model catalog on a confirmed plan downgrade from Paid to Free', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    let usagePayload = PAID_USAGE_JSON
    let returnPaid = true
    const runProgram = vi.fn(async () => usageRun(usagePayload))

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      onHiddenNewSession: (hooks, attempt) => {
        hooks.account({
          kind: 'account',
          label: returnPaid ? 'Google AI Pro' : 'Antigravity Starter Quota',
          email: null,
        })
        return {
          sessionId: `hidden-tier-${attempt}`,
          config: returnPaid ? FULL_PAID_CONFIG() : HYDROGEN_ONLY_CONFIG(),
        }
      },
    })

    // Upgrade first to establish the 8-model Pro catalog.
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(
      ctx.optionsStore.get('antigravity')?.config.find((o) => o.category === 'model')?.choices,
    ).toHaveLength(8)

    // Now legitimately downgrade to Starter Quota (1 group + Free label + Hydrogen-only).
    usagePayload = FREE_USAGE_JSON
    returnPaid = false
    await ctx.agents.refreshLimits('antigravity', { force: true })

    expect(ctx.agents.status('antigravity').account?.label).toBe('Antigravity Starter Quota')
    expect(
      ctx.optionsStore
        .get('antigravity')
        ?.config.find((o) => o.category === 'model')
        ?.choices?.map((c) => c.value),
    ).toEqual(['gemini-4-hydrogen'])

    await ctx.agents.stopAll()
  })

  it('preserves agy email and limits when readPlan reports the same plan label with a different or added tier (#7316)', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    const runProgram = vi.fn(async () => usageRun(PAID_USAGE_JSON))
    let reportedTier: string | undefined = '5x'

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      onHiddenNewSession: (hooks, attempt) => {
        hooks.account({
          kind: 'account',
          label: 'Google AI Ultra',
          email: null,
          ...(reportedTier ? { tier: reportedTier } : {}),
        })
        return {
          sessionId: `hidden-ultra-${attempt}`,
          config: FULL_PAID_CONFIG(),
        }
      },
    })

    // First probe establishes Google AI Ultra with email and tier `5x`.
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '5x',
    })
    expect(ctx.agents.status('antigravity').limits).toHaveLength(2)

    // Subsequent probe reporting the same plan label with a differing multiplier (`20x`) must NOT
    // wipe `agyEmail` or clear existing limits.
    reportedTier = '20x'
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
    expect(ctx.agents.status('antigravity').limits).toHaveLength(2)

    // Probe omitting `tier` keeps both email and previously known tier intact.
    reportedTier = undefined
    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'same@example.com',
      tier: '20x',
    })
    expect(ctx.agents.status('antigravity').limits).toHaveLength(2)

    await ctx.agents.stopAll()
  })

  it('preserves a restored agy email when readPlan reports the same plan label without local log email (#7316)', async () => {
    const liveRef = { count: 1 }
    const activeTurnRef = { count: 0 }
    const runProgram = vi.fn(async () => usageRun(PAID_USAGE_JSON))

    const ctx = await createUpgradeAgyHarness({
      liveRef,
      activeTurnRef,
      runProgram,
      logEmail: null,
      restoredAccount: {
        label: 'Google AI Ultra',
        email: 'restored@example.com',
        tier: '5x',
      },
      onHiddenNewSession: (hooks, attempt) => {
        hooks.account({
          kind: 'account',
          label: 'Google AI Ultra',
          email: null,
          tier: '5x',
        })
        return {
          sessionId: `hidden-restored-${attempt}`,
          config: FULL_PAID_CONFIG(),
        }
      },
    })

    await ctx.agents.refreshLimits('antigravity', { force: true })
    expect(ctx.agents.status('antigravity').account).toEqual({
      kind: 'account',
      label: 'Google AI Ultra',
      email: 'restored@example.com',
      tier: '5x',
    })
    expect(ctx.agents.status('antigravity').limits).toHaveLength(2)

    await ctx.agents.stopAll()
  })
})
