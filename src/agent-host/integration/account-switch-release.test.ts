// Integration tests for releasing live session connections when an agent's account changes
// (#2832): authenticate, logout, refreshAccount (identity change vs no-op, plus post-terminal
// sign-in), profile isolation (antigravity vs antigravity~work), busy/waitingBackground/permission
// deferred release, queued follow-up reconnection, auth_required retry reconnection, and prepared
// session invalidation. A restart the user asks for (#8365) ends and resumes the same way, so its
// tests are here too.

import path from 'node:path'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MarketServer } from '@shared/marketplace'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { inProcessTransport } from '../acp/connection'
import type { ExitInfo } from '../agent-process'
import type { AgentLauncher } from '../agent-manager/deps'
import { toolChange } from '../sessions/tool-names'
import type { SessionTimings } from '../sessions/deps'
import { startTestHost, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

vi.setConfig({ testTimeout: 30_000 })

const USAGE = { inputTokens: 10, outputTokens: 2, totalTokens: 12 }
const SECOND_PROFILE: AgentId = 'antigravity~work'
const HEALTHY_CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model' as const,
    type: 'select' as const,
    currentValue: 'gemini-3-flash',
    options: [{ value: 'gemini-3-flash', name: 'Gemini 3 Flash' }],
  },
]

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

interface AuthStateReply {
  state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'
  accounts?: { label: string; email?: string; active?: boolean }[]
}

interface PendingPrompt {
  sessionId: string
  generation: number
  text: string
  client: AgentContext
  resolve: (result: { stopReason: 'end_turn' | 'cancelled' } | Error) => void
}

interface ProfileFixture {
  readonly id: string
  /** Current account reported by auth/status and stamped onto newly spawned session connections. */
  account: string
  authStatus: AuthStateReply
  /** When true, prompts are held until resolved manually via `prompts`. */
  holdPrompts: boolean
  /** When set, any prompt on a session generation bound to this account fails with HTTP 429. */
  quotaExceededAccount: string | null
  /** When set, any prompt on a session generation bound to this account fails with auth_required. */
  authRequiredAccount: string | null
  /** When set, reopening a session fails with it. */
  resumeError: string | null
  /** When set, `session/close` answers only once it resolves, as while an old process exits. */
  closeGate: Promise<void> | null
  /** Optional permission request emitted on the next prompt before settling. */
  askPermissionOnNextPrompt: boolean
  readonly prompts: PendingPrompt[]
  readonly closedSessions: { sessionId: string; generation: number }[]
  readonly resumedSessions: { sessionId: string; generation: number; account: string }[]
  readonly openedSessions: { sessionId: string; generation: number; account: string }[]
  readonly cancelledSessions: string[]
  readonly authCalls: string[]
  readonly logoutCalls: number[]
  readonly authStatusCalls: number[]
  /** Account bound to each live sessionId when it was opened or last resumed. */
  readonly sessionAccount: Map<string, string>
  /** Generation counter incremented per new/resumed connection for each sessionId. */
  readonly sessionGeneration: Map<string, number>
}

function createProfileFixture(id: string, initialAccount: string): ProfileFixture {
  return {
    id,
    account: initialAccount,
    authStatus: {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: initialAccount, active: true }],
    },
    holdPrompts: false,
    quotaExceededAccount: null,
    authRequiredAccount: null,
    resumeError: null,
    closeGate: null,
    askPermissionOnNextPrompt: false,
    prompts: [],
    closedSessions: [],
    resumedSessions: [],
    openedSessions: [],
    cancelledSessions: [],
    authCalls: [],
    logoutCalls: [],
    authStatusCalls: [],
    sessionAccount: new Map(),
    sessionGeneration: new Map(),
  }
}

interface AppOptions {
  authStatus?: boolean
  /** Whether the agent can open a session again; true unless given. */
  resumes?: boolean
}

function buildAgentApp(fixture: ProfileFixture, options?: AppOptions) {
  let seq = 0
  const activePrompts = new Map<string, PendingPrompt>()

  const notify = (sessionId: string, client: AgentContext, value: object) =>
    client.notify(methods.client.session.update, {
      sessionId,
      update: value as SessionUpdate,
    })

  const app = agent({ name: `scripted-${fixture.id}` })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        ...(options?.resumes === false
          ? { loadSession: false, sessionCapabilities: { close: {} } }
          : { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }),
        auth: {
          logout: {},
          ...(options?.authStatus !== false ? { status: {} } : {}),
        },
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' },
      authMethods: [
        { id: 'oauth-personal', name: 'Sign in with Google' },
        { id: 'oauth-business', name: 'Sign in with Gemini Enterprise' },
      ],
    }))
    .onRequest(methods.agent.auth.status, () => {
      fixture.authStatusCalls.push(Date.now())
      return fixture.authStatus as never
    })
    .onRequest(methods.agent.authenticate, (ctx) => {
      fixture.authCalls.push(ctx.params.methodId)
      return {
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.logout, () => {
      fixture.logoutCalls.push(Date.now())
      fixture.authStatus = { state: 'unauthenticated', accounts: [] }
      return {}
    })
    .onRequest(methods.agent.session.new, () => {
      const sessionId = `${fixture.id}-s-${++seq}`
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      // Simulate agy acp caching the keyring account once when the session process spawns.
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.openedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        sessionId,
        configOptions: HEALTHY_CONFIG_OPTIONS,
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.resume, (ctx) => {
      const { sessionId } = ctx.params
      if (fixture.resumeError !== null) throw new RequestError(-32603, fixture.resumeError)
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      // Resuming spawns a fresh per-session process that reads the current keyring account.
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.resumedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        configOptions: HEALTHY_CONFIG_OPTIONS,
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.load, (ctx) => {
      const { sessionId } = ctx.params
      const generation = (fixture.sessionGeneration.get(sessionId) ?? 0) + 1
      fixture.sessionGeneration.set(sessionId, generation)
      fixture.sessionAccount.set(sessionId, fixture.account)
      fixture.resumedSessions.push({ sessionId, generation, account: fixture.account })
      return {
        configOptions: HEALTHY_CONFIG_OPTIONS,
        _meta: {
          antigravity: {
            tier: { name: 'Google AI Pro', id: 'g1-pro-tier', upgradeUri: '' },
          },
        },
      }
    })
    .onRequest(methods.agent.session.close, async (ctx) => {
      const { sessionId } = ctx.params
      if (fixture.closeGate) await fixture.closeGate
      const generation = fixture.sessionGeneration.get(sessionId) ?? 0
      fixture.closedSessions.push({ sessionId, generation })
      fixture.sessionAccount.delete(sessionId)
      return {}
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const { sessionId } = ctx.params
      const generation = fixture.sessionGeneration.get(sessionId) ?? 0
      const boundAccount = fixture.sessionAccount.get(sessionId) ?? fixture.account
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('\n')

      if (fixture.authRequiredAccount !== null && boundAccount === fixture.authRequiredAccount) {
        throw new RequestError(-32000, `Authentication required for ${boundAccount}`)
      }

      if (fixture.quotaExceededAccount !== null && boundAccount === fixture.quotaExceededAccount) {
        throw new RequestError(-32603, `HTTP 429: Individual quota reached for ${boundAccount}`)
      }

      if (fixture.askPermissionOnNextPrompt) {
        fixture.askPermissionOnNextPrompt = false
        await ctx.client.request(methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: `tool-${Date.now()}`,
            title: 'Run shell command',
            kind: 'execute',
            status: 'pending',
          },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        })
      }

      if (fixture.holdPrompts) {
        const outcome = await new Promise<{ stopReason: 'end_turn' | 'cancelled' } | Error>(
          (resolve) => {
            const pending: PendingPrompt = {
              sessionId,
              generation,
              text,
              client: ctx.client,
              resolve,
            }
            activePrompts.set(sessionId, pending)
            fixture.prompts.push(pending)
          },
        )
        activePrompts.delete(sessionId)
        if (outcome instanceof Error) throw outcome
        return { stopReason: outcome.stopReason, usage: USAGE }
      }

      notify(sessionId, ctx.client, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `[${boundAccount}] ${text}` },
      })
      return { stopReason: 'end_turn' as const, usage: USAGE }
    })
    .onNotification(methods.agent.session.cancel, (ctx) => {
      const { sessionId } = ctx.params
      fixture.cancelledSessions.push(sessionId)
      activePrompts.get(sessionId)?.resolve({ stopReason: 'cancelled' })
    })

  return app
}

async function startMultiProfileHost(
  options?: AppOptions & { sessionTimings?: Partial<SessionTimings> },
) {
  const workDir = await tempFolder('kettu-agy-work-')
  const primary = createProfileFixture('primary', 'account-a@example.com')
  const secondary = createProfileFixture('secondary', 'work@example.com')
  const other = createProfileFixture('other', 'other@example.com')

  const apps: Record<string, ReturnType<typeof buildAgentApp>> = {
    primary: buildAgentApp(primary, options),
    secondary: buildAgentApp(secondary, options),
    other: buildAgentApp(other, options),
  }

  const launcher: AgentLauncher = {
    launch: (def, spec) => {
      const key =
        def.id === 'antigravity'
          ? spec.args.some((arg) => arg.includes(workDir))
            ? 'secondary'
            : 'primary'
          : 'other'
      const transport = inProcessTransport(apps[key]!)
      let resolveExit!: (info: ExitInfo) => void
      const exited = new Promise<ExitInfo>((resolve) => (resolveExit = resolve))
      let done = false
      const finish = (info: ExitInfo) => {
        if (done) return
        done = true
        transport.close()
        resolveExit(info)
      }
      return {
        pid: null,
        startedAt: Date.now(),
        transport,
        exited,
        get hasExited() {
          return done
        },
        stop: async () => {
          finish({ code: 0, signal: null })
          return exited
        },
        kill: async () => finish({ code: null, signal: 'SIGKILL' }),
      }
    },
  }

  const settings: HostSettings = {
    locale: 'en',
    initialSetupDone: true,
    agents: {
      antigravity: { enabled: true },
      'fake-agent': { enabled: true },
    },
    addedAgents: [
      {
        id: SECOND_PROFILE,
        name: 'Work Antigravity',
        configDir: path.join(workDir, 'profile'),
        created: true,
      },
    ],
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

  const host = await startTestHost({
    fakeAs: ['antigravity'],
    launcher,
    settings,
    sessionTimings: {
      flushMs: 5,
      // Long idle timeouts so only account-change logic triggers release during tests.
      releaseHiddenMs: 600_000,
      releaseShownMs: 600_000,
      releaseUnusedMs: 600_000,
      ...options?.sessionTimings,
    },
  })
  hosts.push(host)
  return { host, primary, secondary, other, settings }
}

describe('releasing live sessions on account switch (#2832)', () => {
  it('releases idle open and prepared sessions on authenticate, leaves other profiles/agents alone, and resumes on the new account', async () => {
    const { host, primary, secondary, other } = await startMultiProfileHost()
    const window = host.connect()

    const primarySession = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    const workSession = await window.request('sessions.create', {
      agentId: SECOND_PROFILE,
      projectPath: host.project,
    })
    const otherSession = await window.request('sessions.create', {
      agentId: 'fake-agent',
      projectPath: host.project,
    })
    // Keep the primary session visibly open in front, as in the user's reproduction.
    await window.open(primarySession.id)
    const prepared = await window.request('sessions.prepare', {
      agentId: 'antigravity',
      projectPath: host.project,
    })

    // First turn uses account-a; then account-a hits its quota.
    await window.request('sessions.prompt', {
      sessionId: primarySession.id,
      content: [{ type: 'text', text: 'before switch' }],
    })
    await window.until(
      () =>
        window.thread(primarySession.id).session.status === 'ready' &&
        window
          .entries(primarySession.id)
          .some((e) => e.kind === 'agent' && e.markdown.includes('[account-a@example.com]')),
    )

    primary.quotaExceededAccount = 'account-a@example.com'

    // Switch primary Antigravity to account-b via authenticate.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    // Primary's open session and prepared session were both closed; secondary profile and other agent stayed open.
    await window.until(() => window.thread(primarySession.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toContain(primarySession.acpSessionId)
    expect(primary.closedSessions.map((c) => c.sessionId)).toContain(prepared.acpSessionId)
    expect(secondary.closedSessions).toEqual([])
    expect(other.closedSessions).toEqual([])

    const listed = await window.request('sessions.list', {})
    expect(listed.find((s) => s.id === workSession.id)?.status).toBe('ready')
    expect(listed.find((s) => s.id === otherSession.id)?.status).toBe('ready')

    // Sending the next prompt in the same open session resumes with a fresh process on account-b
    // instead of hitting account-a's 429, while preserving prior history.
    await window.request('sessions.prompt', {
      sessionId: primarySession.id,
      content: [{ type: 'text', text: 'after switch' }],
    })
    await window.until(
      () =>
        window.thread(primarySession.id).session.status === 'ready' &&
        window
          .entries(primarySession.id)
          .some(
            (e) =>
              e.kind === 'agent' && e.markdown.includes('[account-b@example.com] after switch'),
          ),
    )

    expect(primary.resumedSessions).toEqual([
      { sessionId: primarySession.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
    const agentTexts = window
      .entries(primarySession.id)
      .filter((e) => e.kind === 'agent')
      .map((e) => e.markdown)
    expect(agentTexts).toHaveLength(2)
    expect(agentTexts[0]).toContain('[account-a@example.com]')
    expect(agentTexts[0]).toContain('before switch')
    expect(agentTexts[1]).toContain('[account-b@example.com] after switch')
  })

  it('releases idle sessions on logout without disturbing other profiles', async () => {
    const { host, primary, secondary } = await startMultiProfileHost()
    const window = host.connect()

    const primarySession = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    const workSession = await window.request('sessions.create', {
      agentId: SECOND_PROFILE,
      projectPath: host.project,
    })
    await window.open(primarySession.id)

    await window.request('agents.logout', { agentId: 'antigravity' })

    expect(primary.logoutCalls).toHaveLength(1)
    await window.until(() => window.thread(primarySession.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([primarySession.acpSessionId])
    expect(secondary.closedSessions).toEqual([])
    const listed = await window.request('sessions.list', {})
    expect(listed.find((s) => s.id === workSession.id)?.status).toBe('ready')
  })

  it('refreshAccount releases only when account identity changes and is a no-op when unchanged', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'seed history' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'ready')

    // Identical refreshes (regular and forced) must NOT release the live session.
    await window.request('agents.refreshAccount', { agentId: 'antigravity' })
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    expect(primary.closedSessions).toEqual([])
    expect(window.thread(session.id).session.status).toBe('ready')

    // External account switch to a different email triggers release.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })

    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])

    // Reopen on account-b, then observe signed-in -> signed-out via refreshAccount.
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'reattach' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) => e.kind === 'agent' && e.markdown.includes('[account-b@example.com] reattach'),
          ),
    )
    expect(primary.resumedSessions).toHaveLength(1)

    primary.authStatus = { state: 'unauthenticated', accounts: [] }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions).toHaveLength(2)

    // Re-attach while still unauthenticated, then observe signed-out -> signed-in via refreshAccount.
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'before relogin' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'ready')
    primary.account = 'account-c@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-c@example.com', active: true }],
    }
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions).toHaveLength(3)
  })

  it('asks about a shared account switched outside Kettu until it is accepted, and never for a separate agent', async () => {
    const { host, primary, secondary } = await startMultiProfileHost()
    const window = host.connect()
    const switchTo = (fixture: ProfileFixture, email: string) => {
      fixture.account = email
      fixture.authStatus = {
        state: 'authenticated',
        accounts: [{ label: 'Google AI Pro', email, active: true }],
      }
    }
    const check = (agentId: AgentId, accept?: string) =>
      window.request('agents.checkSharedAccount', { agentId, ...(accept ? { accept } : {}) })
    for (const agentId of ['antigravity', SECOND_PROFILE] as const) {
      await window.request('sessions.create', { agentId, projectPath: host.project })
    }
    expect(await check('antigravity')).toEqual({ account: null })

    switchTo(primary, 'account-b@example.com')
    switchTo(secondary, 'work-b@example.com')
    expect(await check('antigravity')).toEqual({ account: 'account-b@example.com' })
    // Setting up a separate agent accepts nothing, so the next message asks again.
    expect(await check('antigravity')).toEqual({ account: 'account-b@example.com' })
    expect(await check(SECOND_PROFILE)).toEqual({ account: null })

    // Changed once more after the user was shown account-b: account-c still needs an answer.
    await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    switchTo(primary, 'account-c@example.com')
    expect(await check('antigravity', 'account-b@example.com')).toEqual({
      account: 'account-c@example.com',
    })
    expect(await check('antigravity', 'account-c@example.com')).toEqual({ account: null })
    expect(await check('antigravity')).toEqual({ account: null })

    // A switch made through Kettu is the user's own.
    switchTo(primary, 'account-d@example.com')
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })
    expect(await check('antigravity')).toEqual({ account: null })
  })

  it('releases idle sessions after terminal sign-in completes even when no email is reported', async () => {
    const { host, primary } = await startMultiProfileHost({ authStatus: false })
    const window = host.connect()

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    // Without afterSignIn, refreshing an unchanged same-tier Antigravity account may probe a
    // temporary hidden session for fresh models/plan without closing or interrupting the live session.
    await window.request('agents.refreshAccount', { agentId: 'antigravity', force: true })
    expect(primary.closedSessions.map((c) => c.sessionId)).not.toContain(session.acpSessionId)
    expect(window.thread(session.id).session.status).toBe('ready')

    // What the sign-in before could not use may be usable now (#10353).
    const refusedModels = (agentId: AgentId) => host.host.agents.runtime(agentId)?.refusedModels?.()
    const other = host.host.agents.refusedLightModels.of(SECOND_PROFILE, 'its account')
    refusedModels('antigravity')!.add('gemini-3-flash')
    other.add('gemini-3-flash')
    expect(refusedModels('antigravity')?.size).toBe(1)

    // After terminal sign-in finishes (bootstrap sends afterSignIn: true), release idle sessions.
    primary.account = 'account-b@example.com'
    await window.request('agents.refreshAccount', {
      agentId: 'antigravity',
      force: true,
      afterSignIn: true,
    })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toContain(session.acpSessionId)
    await host.host.agents.ensureReady('antigravity')
    expect(refusedModels('antigravity')?.size).toBe(0)
    expect(host.host.agents.refusedLightModels.of(SECOND_PROFILE, 'its account').size).toBe(1)
  })

  it('defers release of a busy turn (including agy waitingBackground) until truly idle, then resumes fresh', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()
    primary.holdPrompts = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'long running task' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const active = primary.prompts[0]!

    // Emit a reply chunk + tool-less usage_update so agy enters waitingBackground while holding prompt open.
    await active.client.notify(methods.client.session.update, {
      sessionId: active.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Waiting for background worker...' },
      } as SessionUpdate,
    })
    await active.client.notify(methods.client.session.update, {
      sessionId: active.sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used: 1200,
        size: 100_000,
      } as SessionUpdate,
    })
    await window.until(() => window.thread(session.id).session.waitingBackground === true)

    // Switch account while the session is in waitingBackground.
    primary.quotaExceededAccount = 'account-a@example.com'
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    // Must NOT abort or close while waiting on background work.
    expect(primary.cancelledSessions).toEqual([])
    expect(primary.closedSessions).toEqual([])
    expect(window.thread(session.id).session.status).toBe('running')

    // Once the background work finishes and the turn ends, the stale session releases automatically.
    active.resolve({ stopReason: 'end_turn' })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])

    // The next prompt resumes with a fresh connection on account-b.
    primary.holdPrompts = false
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'follow-up on new account' }],
    })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' &&
              e.markdown.includes('[account-b@example.com] follow-up on new account'),
          ),
    )
    expect(primary.resumedSessions).toHaveLength(1)
  })

  it('takes no plan limits from a turn that began on the account before, and keeps its reply', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()
    primary.holdPrompts = true
    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'long running task' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const active = primary.prompts[0]!
    const update = (value: object): Promise<void> =>
      active.client.notify(methods.client.session.update, {
        sessionId: active.sessionId,
        update: value as SessionUpdate,
      })
    const report = async (used: number): Promise<void> => {
      const rateLimit = { status: 'allowed', rateLimitType: 'five_hour', utilization: used }
      await update({
        sessionUpdate: 'usage_update',
        used: 1200 + used * 100,
        size: 100_000,
        _meta: { '_claude/rateLimit': rateLimit },
      })
      await window.until(() => window.thread(session.id).session.usage?.used === 1200 + used * 100)
    }
    const usedPercents = async (): Promise<(number | null)[]> => {
      const agents = await window.request('agents.list', undefined)
      return agents.find((a) => a.id === 'antigravity')!.limits.map((l) => l.usedPercent)
    }
    await report(0.4)
    expect(await usedPercents()).toEqual([40])

    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })
    await report(0.5)
    expect(await usedPercents()).toEqual([])

    await update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'the result' },
    })
    active.resolve({ stopReason: 'end_turn' })
    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.cancelledSessions).toEqual([])
    const reply = window.entries(session.id).find((e) => e.kind === 'agent')
    expect(reply).toMatchObject({ markdown: 'the result' })
  })

  it('reattaches on the new account before sending a queued follow-up after a busy turn finishes', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()
    primary.holdPrompts = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'first turn' }],
    })
    await window.until(() => primary.prompts.length === 1)
    const first = primary.prompts[0]!

    // Queue a second prompt while the first turn is still running.
    await window.request('sessions.queue', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'queued follow-up' }],
    })

    // Switch accounts while the first turn is running and mark the old account quota-exhausted.
    primary.quotaExceededAccount = 'account-a@example.com'
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })
    expect(primary.closedSessions).toEqual([])

    // Finish the first turn; the queued follow-up must detach the stale session and resume on account-b.
    primary.holdPrompts = false
    first.resolve({ stopReason: 'end_turn' })
    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' && e.markdown.includes('[account-b@example.com] queued follow-up'),
          ),
    )
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
    expect(primary.resumedSessions).toEqual([
      { sessionId: session.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
  })

  it('does not release while awaiting a permission card, and releases once answered and idle', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()
    primary.askPermissionOnNextPrompt = true

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'needs permission' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'awaiting_permission')

    // Switch account while the permission card is open.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    expect(primary.closedSessions).toEqual([])
    expect(window.thread(session.id).session.status).toBe('awaiting_permission')

    // Answer the permission card; once the turn completes, the stale connection releases.
    const tool = window.entries(session.id).find((e) => e.kind === 'tool' && e.permission)
    expect(tool && tool.kind === 'tool' && tool.permission).toBeTruthy()
    const requestId = tool!.kind === 'tool' ? tool!.permission!.requestId : ''
    await window.request('permissions.respond', {
      sessionId: session.id,
      requestId,
      optionId: 'allow',
    })

    await window.until(() => window.thread(session.id).session.status === 'closed')
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
  })

  it('detaches a stale connection on an auth_required session so automatic retry resumes fresh', async () => {
    const { host, primary } = await startMultiProfileHost()
    const window = host.connect()

    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(session.id)

    // The existing connection's account expires and rejects the next prompt with auth_required.
    primary.authRequiredAccount = 'account-a@example.com'
    await window.request('sessions.prompt', {
      sessionId: session.id,
      content: [{ type: 'text', text: 'retry me on new account' }],
    })
    await window.until(() => window.thread(session.id).session.status === 'auth_required')

    // Re-authenticating with account-b detaches the stale connection and retries on a resumed one.
    primary.account = 'account-b@example.com'
    primary.authStatus = {
      state: 'authenticated',
      accounts: [{ label: 'Google AI Pro', email: 'account-b@example.com', active: true }],
    }
    await window.request('agents.authenticate', {
      agentId: 'antigravity',
      methodId: 'oauth-personal',
    })

    await window.until(
      () =>
        window.thread(session.id).session.status === 'ready' &&
        window
          .entries(session.id)
          .some(
            (e) =>
              e.kind === 'agent' &&
              e.markdown.includes('[account-b@example.com] retry me on new account'),
          ),
    )
    expect(primary.closedSessions.map((c) => c.sessionId)).toEqual([session.acpSessionId])
    expect(primary.resumedSessions).toEqual([
      { sessionId: session.acpSessionId, generation: 2, account: 'account-b@example.com' },
    ])
  })
})

describe('restarting a session in place (#8365)', () => {
  type Options = Parameters<typeof startMultiProfileHost>[0]

  async function openSession(options?: Options) {
    const started = await startMultiProfileHost(options)
    const window = started.host.connect()
    const session = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: started.host.project,
    })
    const { id } = session
    await window.open(id)
    await window.untilStatus(id, 'ready')
    const send = (method: 'sessions.prompt' | 'sessions.queue', text: string) =>
      window.request(method, { sessionId: id, content: [{ type: 'text', text }] })
    const view = () => window.thread(id).session
    const users = () =>
      window.entries(id).flatMap((e) => {
        if (e.kind !== 'user') return []
        return e.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
      })
    const lines = () => window.entries(id).filter((e) => e.kind === 'notice' && e.restarted)
    const { acpSessionId } = session
    const closed = () => started.primary.closedSessions.filter((c) => c.sessionId === acpSessionId)
    const resumed = () =>
      started.primary.resumedSessions.filter((c) => c.sessionId === acpSessionId)
    return { ...started, window, id, send, view, users, lines, closed, resumed }
  }

  it('ends an idle session and opens the same one again, its history and settings kept', async () => {
    const { window, id, primary, send, view, users, lines, closed, resumed } = await openSession()
    await send('sessions.prompt', 'before')
    await window.until(() => window.entries(id).some((e) => e.kind === 'turn_end'))
    await window.request('sessions.rename', { sessionId: id, title: 'Kept title' })

    await window.request('sessions.restart', { sessionId: id, when: 'afterTurn' })
    await window.until(() => lines().length === 1)

    expect(closed()).toHaveLength(1)
    expect(resumed()).toHaveLength(1)
    expect(view()).toMatchObject({ status: 'ready', restart: null })
    expect(window.summary(id)?.title).toBe('Kept title')
    expect(users()).toEqual(['before'])
    // Nothing was counted, so the line names no number.
    expect(lines()[0]).not.toHaveProperty('description')

    await send('sessions.prompt', 'after')
    await window.until(() => users().length === 2 && view().status === 'ready')
    expect(primary.sessionGeneration.get(resumed()[0]!.sessionId)).toBe(2)
  })

  it('waits for the running turn, and sends what was queued only after the restart', async () => {
    const { window, id, primary, send, view, users, closed } = await openSession()
    primary.holdPrompts = true
    await send('sessions.prompt', 'first')
    await window.until(() => primary.prompts.length === 1)

    await window.request('sessions.restart', { sessionId: id, when: 'afterTurn' })
    await window.until(() => view().restart === 'waiting')
    expect(window.summary(id)?.restart).toBe('waiting')
    await send('sessions.queue', 'second')
    expect(closed()).toHaveLength(0)
    expect(primary.cancelledSessions).toEqual([])

    primary.prompts[0]!.resolve({ stopReason: 'end_turn' })
    await window.until(() => primary.prompts.length === 2)
    expect(primary.prompts[1]).toMatchObject({ text: 'second', generation: 2 })
    expect(closed()).toHaveLength(1)
    expect(view().restart).toBeNull()
    expect(view().queue).toEqual([])
    expect(users()).toEqual(['first', 'second'])
    primary.prompts[1]!.resolve({ stopReason: 'end_turn' })
    await window.untilStatus(id, 'ready')
  })

  it('stops the turn to restart now, and still sends what was queued', async () => {
    const { window, id, primary, send, view, users, lines } = await openSession()
    primary.holdPrompts = true
    await send('sessions.prompt', 'first')
    await window.until(() => primary.prompts.length === 1)
    await send('sessions.queue', 'second')

    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => primary.prompts.length === 2)
    expect(primary.cancelledSessions).toHaveLength(1)
    expect(primary.prompts[1]).toMatchObject({ text: 'second', generation: 2 })
    expect(view().queuePaused).toBe(false)
    expect(users()).toEqual(['first', 'second'])
    expect(lines()).toHaveLength(1)
    primary.prompts[1]!.resolve({ stopReason: 'end_turn' })
    await window.untilStatus(id, 'ready')
  })

  it('keeps a queue the user had paused as it was', async () => {
    const { window, id, primary, send, view, lines } = await openSession()
    primary.holdPrompts = true
    await send('sessions.prompt', 'first')
    await window.until(() => primary.prompts.length === 1)
    await send('sessions.queue', 'second')
    await window.request('sessions.cancel', { sessionId: id })
    await window.until(() => view().status === 'ready' && view().queuePaused)

    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => lines().length === 1 && view().restart === null)
    expect(view().queuePaused).toBe(true)
    expect(view().queue).toHaveLength(1)
    expect(primary.prompts).toHaveLength(1)
  })

  it('withdraws a waiting permission request when it restarts now', async () => {
    const { window, id, primary, send, view, lines } = await openSession()
    primary.askPermissionOnNextPrompt = true
    await send('sessions.prompt', 'needs permission')
    await window.untilStatus(id, 'awaiting_permission')

    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => lines().length === 1 && view().restart === null)
    expect(view().status).toBe('ready')
    expect(window.summary(id)?.permissionCount).toBe(0)
  })

  it('can be taken back while it waits', async () => {
    const { window, id, primary, send, view, closed, lines } = await openSession()
    primary.holdPrompts = true
    await send('sessions.prompt', 'first')
    await window.until(() => primary.prompts.length === 1)
    await window.request('sessions.restart', { sessionId: id, when: 'afterTurn' })
    await window.request('sessions.cancelRestart', { sessionId: id })
    await window.until(() => view().restart === null)

    primary.prompts[0]!.resolve({ stopReason: 'end_turn' })
    await window.untilStatus(id, 'ready')
    expect(closed()).toHaveLength(0)
    expect(lines()).toHaveLength(0)
  })

  it('queues a message sent while the agent restarts, and never runs two agents at once', async () => {
    const { window, id, primary, send, view, resumed } = await openSession()
    let exit!: () => void
    primary.closeGate = new Promise((resolve) => (exit = resolve))
    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => view().restart === 'running')

    await send('sessions.prompt', 'meanwhile')
    await window.until(() => view().queue.length === 1)
    expect(resumed()).toHaveLength(0)

    exit()
    await window.until(() =>
      window.entries(id).some((e) => e.kind === 'agent' && e.markdown.includes('meanwhile')),
    )
    expect(resumed()).toHaveLength(1)
    expect(view().queue).toEqual([])
  })

  it('says why it failed while the old agent still runs, and opens the session once it is gone', async () => {
    const { window, id, primary, send, view, resumed } = await openSession({
      sessionTimings: { restartExitMs: 50 },
    })
    let exit!: () => void
    primary.closeGate = new Promise((resolve) => (exit = resolve))
    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => view().status === 'closed' && view().restart === null)
    expect(
      window.entries(id).find((e) => e.kind === 'notice' && e.severity === 'warning'),
    ).toMatchObject({ description: expect.stringContaining('has not exited') })
    expect(resumed()).toHaveLength(0)

    primary.closeGate = null
    exit()
    await window.until(() => primary.closedSessions.length === 1)
    await send('sessions.prompt', 'again')
    await window.until(() =>
      window.entries(id).some((e) => e.kind === 'agent' && e.markdown.includes('again')),
    )
    expect(resumed()).toHaveLength(1)
  })

  it('leaves the session to be opened again, its queue kept, when the agent does not come back', async () => {
    const { window, id, primary, send, view, users } = await openSession()
    primary.holdPrompts = true
    await send('sessions.prompt', 'first')
    await window.until(() => primary.prompts.length === 1)
    await send('sessions.queue', 'second')
    primary.resumeError = 'The history is locked'

    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => view().status === 'closed' && view().restart === null)
    expect(
      window.entries(id).find((e) => e.kind === 'notice' && e.severity === 'warning'),
    ).toMatchObject({ description: expect.stringContaining('The history is locked') })
    expect(view()).toMatchObject({ queuePaused: true })
    expect(view().queue).toHaveLength(1)

    primary.resumeError = null
    primary.holdPrompts = false
    await window.request('sessions.resumeQueue', { sessionId: id })
    await window.until(() => users().length === 2 && view().status === 'ready')
    expect(users()).toEqual(['first', 'second'])
  })

  it('refuses an agent that cannot open a session again, and leaves it running', async () => {
    const { window, id, view, closed } = await openSession({ resumes: false })
    await expect(
      window.request('sessions.restart', { sessionId: id, when: 'now' }),
    ).rejects.toThrow(/cannot be restarted/)
    expect(closed()).toHaveLength(0)
    expect(view().status).toBe('ready')
  })

  it('counts the tools that came and went, and only when every list is known', () => {
    const before = new Map([
      ['old', ['a', 'b', 'c']],
      ['kept', ['x']],
    ])
    expect(toolChange(before, new Map([['kept', ['x', 'y']]]))).toBe('3 tools fewer, 1 new')
    expect(toolChange(before, new Map([['kept', ['x']]]))).toBe('3 tools fewer')
    expect(toolChange(new Map(), new Map([['new', ['a']]]))).toBe('1 tool more')
    expect(toolChange(before, before)).toBe('')
    expect(toolChange(before, new Map([['new', null]]))).toBeNull()
    expect(toolChange(null, before)).toBeNull()
  })

  const withServers = (settings: HostSettings, ...names: string[]): HostSettings => ({
    ...settings,
    marketplace: {
      ...settings.marketplace,
      mcp: names.map((name) => ({
        id: `manual:${name}`,
        name,
        title: name,
        source: 'manual' as const,
        version: null,
        spec: {
          type: 'http' as const,
          transport: 'streamable-http' as const,
          url: `https://${name}.invalid/mcp`,
          headers: [],
        },
        agents: 'all' as const,
        on: true,
      })),
    },
  })

  it('keeps offering a restart while the context is read beside the running agent', async () => {
    const { host, window, id, settings, closed, resumed } = await openSession()
    // As the host has it now, with no change still on its way to the window.
    const session = async () => (await window.request('sessions.open', { sessionId: id })).session
    // Ends the read the open session started by itself, so that the next one starts anew.
    await window.request('sessions.context', { sessionId: id })
    await host.host.updateSettings(withServers(settings, 'one'))
    expect(await session()).toMatchObject({ restartHint: true, mcpChanged: ['one'] })

    await window.request('sessions.context', { sessionId: id })
    expect(await session()).toMatchObject({ restartHint: true, mcpChanged: ['one'] })
    expect([...closed(), ...resumed()]).toEqual([])
  })

  it('keeps the servers a session was started with while its context is read (#9545)', async () => {
    const { host, window, settings } = await openSession()
    const router = (
      host.host as unknown as { mcpRouter: { knownTools(server: MarketServer): unknown[] | null } }
    ).mcpRouter
    const tools: Record<string, string[]> = { one: ['a', 'b'], two: ['c'], three: ['d'] }
    vi.spyOn(router, 'knownTools').mockImplementation((server) =>
      (tools[server.name] ?? []).map((name) => ({ name, inputSchema: { type: 'object' } })),
    )
    await host.host.updateSettings(withServers(settings, 'one', 'two'))
    const { id } = await window.request('sessions.create', {
      agentId: 'antigravity',
      projectPath: host.project,
    })
    await window.open(id)
    await window.untilStatus(id, 'ready')
    await window.request('sessions.context', { sessionId: id })
    const names = async () =>
      (await window.request('sessions.mcpServers', { sessionId: id })).map((s) => s.name)
    expect(await names()).toEqual(['one', 'two'])

    // One server is turned off and another added while the session's agent runs on.
    const changed = withServers(settings, 'one', 'two', 'three')
    changed.marketplace.mcp[0]!.on = false
    await host.host.updateSettings(changed)
    await window.request('sessions.context', { sessionId: id })
    expect(await names()).toEqual(['one', 'two'])

    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    const line = () => window.entries(id).find((e) => e.kind === 'notice' && e.restarted)
    await window.until(() => line() !== undefined)
    expect(line()).toMatchObject({ description: '2 tools fewer, 1 new' })
    expect(await names()).toEqual(['two', 'three'])
  })

  it('offers a restart once for a change of the extensions, until dismissed or restarted', async () => {
    const { host, window, id, view, settings, lines } = await openSession()
    expect(view().restartHint ?? false).toBe(false)
    await host.host.updateSettings(withServers(settings, 'one'))
    await window.until(() => view().restartHint === true)
    expect(view().status).toBe('ready')

    await window.request('sessions.dismissRestartHint', { sessionId: id })
    await window.until(() => view().restartHint === false)
    // The same extensions again, with another setting changed.
    await host.host.updateSettings({ ...withServers(settings, 'one'), promptSuggestions: false })
    // Asked of the host: a hint shown by mistake may not have reached the window yet.
    const { session } = await window.request('sessions.open', { sessionId: id })
    expect(session.restartHint).toBe(false)

    await host.host.updateSettings(withServers(settings, 'one', 'two'))
    await window.until(() => view().restartHint === true)
    await window.request('sessions.restart', { sessionId: id, when: 'now' })
    await window.until(() => lines().length === 1)
    expect(view().restartHint).toBe(false)
  })
})
