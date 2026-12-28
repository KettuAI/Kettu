// Regression tests for Antigravity session recovery when `session/resume` returns
// `Failed to read session <id>; retry, or load it with session/load`.

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AgentId, ConfigOption } from '@shared/thread'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { FULL_ACCESS, SESSION_FLAG_META } from '../acp/agy-access'
import { isAgySessionLoadFallbackError } from '../acp/agy-session-load-fallback'
import type { AgentManager } from '../agents'
import { AgentRequestError, type ConnectionHooks } from '../connection'
import { Diagnostics } from '../diagnostics'
import { HostError } from '../errors'
import { setLocale } from '../i18n'
import type { Projects } from '../projects'
import { sessionGone } from '../resume-failure'
import { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { resumeOrAgyLoad } from './quiet-load'
import type { SessionEvents, SessionManagerDeps } from './deps'
import { JsonFile, parseSessionsFile, returnedFile, type SessionsFile } from '../storage'
import type { StoredThread } from '../threads/model'
import type { ThreadStore } from '../threads/store'

function agyRawConfig(mode = 'default'): SessionConfigOption[] {
  return [
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan' },
      ],
    },
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-3-pro',
      options: [{ value: 'gemini-3-pro', name: 'Gemini 3 Pro' }],
    },
  ]
}

interface FakeAgyOptions {
  onResume?: (
    attempt: number,
    sessionId: string,
    meta: Record<string, unknown> | undefined,
  ) => Promise<void> | void
  onLoad?: (
    attempt: number,
    sessionId: string,
    meta: Record<string, unknown> | undefined,
    client: AgentContext,
  ) => Promise<void> | void
  resumeErrorCode?: number
}

let dir: string
let managers: SessionManager[] = []
let connections: AcpConnection[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kettu-agy-load-fallback-'))
  managers = []
  connections = []
  setLocale('en')
})

afterEach(async () => {
  for (const mgr of managers.splice(0)) {
    mgr.shutdown()
    await mgr.flush()
  }
  for (const conn of connections.splice(0)) {
    conn.close()
  }
  setLocale('en')
  await rm(dir, { recursive: true, force: true })
})

async function createAgyHarness(options: FakeAgyOptions = {}) {
  const agentId: AgentId = 'antigravity'
  const newCalls: Array<{ meta: unknown }> = []
  const resumeCalls: Array<{ sessionId: string; meta: unknown }> = []
  const loadCalls: Array<{ sessionId: string; meta: unknown }> = []
  const promptCalls: Array<{ sessionId: string; text: string }> = []
  let newSeq = 0
  let resumeSeq = 0
  let loadSeq = 0
  let promptSeq = 0

  const app = agent({ name: 'fake-agy' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, load: {} },
      },
      _meta: {
        [SESSION_FLAG_META]: '--dangerously-skip-permissions',
      },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
    }))
    .onRequest(methods.agent.session.new, (ctx) => {
      newCalls.push({ meta: ctx.params._meta })
      return {
        sessionId: `agy-acp-${++newSeq}`,
        configOptions: agyRawConfig(),
        _meta: { 'sh.kettu/session-process': { pid: 4200 + newSeq, startedAt: Date.now() } },
      }
    })
    .onRequest(methods.agent.session.resume, async (ctx) => {
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      resumeCalls.push({ sessionId: ctx.params.sessionId, meta })
      resumeSeq++
      if (options.onResume) {
        await options.onResume(resumeSeq, ctx.params.sessionId, meta)
      }
      return {
        configOptions: agyRawConfig(),
        _meta: { 'sh.kettu/session-process': { pid: 4300 + resumeSeq, startedAt: Date.now() } },
      }
    })
    .onRequest(methods.agent.session.load, async (ctx) => {
      const meta = ctx.params._meta as Record<string, unknown> | undefined
      loadCalls.push({ sessionId: ctx.params.sessionId, meta })
      loadSeq++
      if (options.onLoad) {
        await options.onLoad(loadSeq, ctx.params.sessionId, meta, ctx.client)
      }
      return {
        configOptions: agyRawConfig(),
        _meta: { 'sh.kettu/session-process': { pid: 4400 + loadSeq, startedAt: Date.now() } },
      }
    })
    .onRequest(methods.agent.session.setConfigOption, (ctx) => ({
      configOptions: agyRawConfig(String(ctx.params.value)),
    }))
    .onRequest(methods.agent.session.close, () => ({}))
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      promptSeq++
      const text = ctx.params.prompt
        .map((block) => (block.type === 'text' ? block.text : ''))
        .filter(Boolean)
        .join('\n')
      promptCalls.push({ sessionId: ctx.params.sessionId, text })
      await ctx.client.notify(methods.client.session.update, {
        sessionId: ctx.params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Reply #${promptSeq}: ${text}` },
        },
      })
      return { stopReason: 'end_turn' as const }
    })

  const hooks: ConnectionHooks = {
    traffic: () => {},
    account: () => {},
    signInShown: () => {},
    ignored: () => {},
    log: () => {},
  }
  const connection = AcpConnection.connect(inProcessTransport(app), {
    ...hooks,
    agentId,
    name: 'Google Antigravity',
    home: dir,
  })
  connections.push(connection)
  const init = await connection.initialize('0.1.109')

  const runtime = {
    agentId,
    connection,
    init,
    kettu: false,
  }

  const agents = {
    has: () => true,
    isDisabled: () => false,
    assertEnabled: () => {},
    name: () => 'Google Antigravity',
    runningConfig: () => null,
    environmentConfig: () => null,
    sessionsChanged: () => {},
    restoreConfig: (_id: AgentId, config: ConfigOption[]) => config,
    status: () => ({
      id: agentId,
      state: 'ready',
      capabilities: init.capabilities,
      limits: [],
    }),
    whileOpening: <T>(_id: AgentId, start: Promise<T>) => start,
    runtime: () => runtime,
    ensureReady: async () => runtime,
    signedIn: () => {},
    authRequired: () => {},
    context: () => false,
    hasContext: () => false,
    contextEstimates: () => false,
    usesRouter: () => true,
    onExit: () => () => {},
    onSignedIn: () => () => {},
    onAccountChanged: () => () => {},
  } as unknown as AgentManager

  const scratchRoot = path.join(dir, 'scratch')
  await mkdir(scratchRoot, { recursive: true })
  const scratch = new ScratchFolders(scratchRoot, process.platform)
  await scratch.ready()

  const projects = {
    add: async () => ({ path: '', name: '' }),
    list: () => [],
    find: () => null,
    resolveDirectory: async (folder: string) => folder,
    has: () => false,
    git: () => null,
    onChanged: () => () => {},
  } as unknown as Projects

  const storedThreads = new Map<string, StoredThread>()
  const threads: Partial<ThreadStore> = {
    load: async (id) => storedThreads.get(id) ?? null,
    origins: async () => [],
    putOrigin: async () => {},
    page: async (id) => {
      const stored = storedThreads.get(id)
      if (!stored) return null
      return {
        head: stored.head,
        session: stored.session,
        entries: stored.entries.map((item) => item.entry),
        from: 0,
        older: null,
        total: stored.entries.length,
        hasTool: false,
        plan: null,
      }
    },
    write: async (id, change) => {
      const prev = storedThreads.get(id)
      const byId = new Map<string, StoredThread['entries'][number]>()
      if (!change.replace && prev) {
        for (const item of prev.entries) byId.set(item.entry.id, item)
      }
      for (const item of change.entries) byId.set(item.entry.id, item)
      storedThreads.set(id, {
        head: change.head,
        session: change.session ??
          prev?.session ?? {
            title: null,
            config: [],
            commands: [],
            usage: null,
            subagent: null,
            context: null,
            sideChat: null,
            speed: null,
            lastRequest: null,
          },
        entries: [...byId.values()].sort((a, b) => a.pos - b.pos),
        setAside: change.setAside ?? prev?.setAside ?? [],
      })
    },
    flush: async () => {},
  }

  const file = new JsonFile<SessionsFile>({
    file: path.join(dir, 'state', 'sessions.json'),
    version: 1,
    migrations: {},
    parse: parseSessionsFile,
    empty: () => ({ version: 1, sessions: [] }),
    log: () => {},
    debounceMs: 0,
    retryMs: 60_000,
  })

  const events = new Proxy(
    {},
    {
      get: () => () => {},
    },
  ) as unknown as SessionEvents

  const deps: SessionManagerDeps = {
    file,
    returned: returnedFile(dir, () => {}),
    portOpen: () => true,
    threads: threads as ThreadStore,
    agents,
    projects,
    scratch,
    diagnostics: new Diagnostics(),
    git: () => null,
    events,
    platform: process.platform,
    reportsDir: path.join(dir, 'reports'),
    settings: () =>
      ({
        locale: 'en',
        startModes: {},
        sessionTitles: false,
        promptSuggestions: false,
        startedSessions: { working: 5, reports: 10, unarchived: null },
        lightModel: { agent: null, model: null },
      }) as unknown as ReturnType<SessionManagerDeps['settings']>,
  }

  const sessions = new SessionManager(deps)
  managers.push(sessions)
  await sessions.load()

  return {
    sessions,
    connection,
    newCalls,
    resumeCalls,
    loadCalls,
    promptCalls,
  }
}

async function waitForStatus(
  sessions: SessionManager,
  sessionId: string,
  expected: readonly string[],
  timeoutMs = 5_000,
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const snap = await sessions.open(sessionId)
    if (expected.includes(snap.session.status)) return snap
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const last = await sessions.open(sessionId)
  throw new Error(
    `Timed out waiting for status ${expected.join('|')}; got ${last.session.status} (${last.session.error?.message ?? 'no error'})`,
  )
}

describe('Antigravity session/load fallback (#11671)', () => {
  it('automatically falls back to session/load and sends the queued prompt once when session/resume requests session/load', async () => {
    const h = await createAgyHarness({
      onResume: (_attempt, sessionId) => {
        throw new RequestError(
          -32603,
          `Failed to read session ${sessionId}; retry, or load it with session/load`,
        )
      },
      onLoad: async (_attempt, sessionId, _meta, client) => {
        // Emit replayed historical chunks during session/load; quiet load must not duplicate them.
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'First turn' },
          },
        })
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Reply #1: First turn' },
          },
        })
      },
    })

    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: null })
    const sessionId = created.id
    await h.sessions.setConfigOption(sessionId, 'mode', FULL_ACCESS)
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'First turn' }])
    const beforeClose = await waitForStatus(h.sessions, sessionId, ['ready'])
    const expectedAcpId = beforeClose.session.acpSessionId
    const newCallsBeforeClose = h.newCalls.length

    // Release the session as idle release / host restart would.
    await h.sessions.close(sessionId)

    // Send follow-up via sessions.queue: session/resume rejects, fallback loads via session/load
    // preserving Full Access flag, and sends the follow-up exactly once.
    await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: 'Second turn' }],
      undefined,
      undefined,
      undefined,
      {
        requestId: 'req-turn-2',
      },
    )
    const snap = await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.newCalls).toHaveLength(newCallsBeforeClose)
    expect(h.resumeCalls).toHaveLength(1)
    expect(h.loadCalls).toHaveLength(1)
    expect(h.loadCalls[0]!.sessionId).toBe(expectedAcpId)
    expect((h.loadCalls[0]!.meta as Record<string, unknown> | undefined)?.[SESSION_FLAG_META]).toBe(
      true,
    )
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]).toEqual({ sessionId: expectedAcpId, text: 'Second turn' })
    expect(snap.session.acpSessionId).toBe(expectedAcpId)
    expect(snap.session.error).toBeNull()

    const userEntries = snap.entries.filter((entry) => entry.kind === 'user')
    const agentEntries = snap.entries.filter((entry) => entry.kind === 'agent')
    expect(userEntries).toHaveLength(2)
    expect(agentEntries).toHaveLength(2)
    expect(snap.session.config.find((option) => option.id === 'mode')?.value).toBe(FULL_ACCESS)
  })

  it('matches only Antigravity session/load fallback agent errors', () => {
    expect(
      isAgySessionLoadFallbackError(
        new AgentRequestError(
          'agent_error',
          'Failed to read session abc; retry, or load it with session/load',
          -32603,
        ),
      ),
    ).toBe(true)
    expect(
      isAgySessionLoadFallbackError(
        new AgentRequestError('agent_error', 'Internal error', -32603, {
          details: 'Failed to read session abc; retry, or load it with session/load',
        }),
      ),
    ).toBe(true)
    expect(
      isAgySessionLoadFallbackError(
        new AgentRequestError(
          'auth_required',
          'Failed to read session abc; retry, or load it with session/load',
        ),
      ),
    ).toBe(false)
    expect(
      isAgySessionLoadFallbackError(
        new HostError(
          'agent_unavailable',
          'Failed to read session abc; retry, or load it with session/load',
        ),
      ),
    ).toBe(false)
  })

  it('does not treat RESOURCE_NOT_FOUND (-32002) with a session/load fallback hint as a missing session', async () => {
    const h = await createAgyHarness({
      onResume: (_attempt, sessionId) => {
        throw new RequestError(
          -32002,
          `Failed to read session ${sessionId}; retry, or load it with session/load`,
        )
      },
    })

    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Initial message' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    await h.sessions.close(sessionId)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Next message' }])
    const snap = await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.newCalls).toHaveLength(1)
    expect(h.resumeCalls).toHaveLength(1)
    expect(h.loadCalls).toHaveLength(1)
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]).toEqual({ sessionId: 'agy-acp-1', text: 'Next message' })
    expect(snap.session.acpSessionId).toBe('agy-acp-1')
  })

  it('surfaces a clear explanation, preserves the user message, and recovers on retry when session/load also fails', async () => {
    let allowLoad = false
    const h = await createAgyHarness({
      onResume: (_attempt, sessionId) => {
        throw new RequestError(
          -32603,
          `Failed to read session ${sessionId}; retry, or load it with session/load`,
        )
      },
      onLoad: () => {
        if (!allowLoad) {
          throw new RequestError(-32603, 'Trajectory database is temporarily locked')
        }
      },
    })

    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Turn one' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])
    await h.sessions.close(sessionId)

    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Keep this message' }])
    const failedSnap = await waitForStatus(h.sessions, sessionId, ['failed'])

    expect(h.newCalls).toHaveLength(1)
    expect(h.resumeCalls).toHaveLength(1)
    expect(h.loadCalls).toHaveLength(1)
    expect(h.promptCalls).toHaveLength(1)
    expect(failedSnap.session.acpSessionId).toBe('agy-acp-1')
    expect(failedSnap.session.error?.message).toContain('session/load')
    expect(failedSnap.session.error?.message).toContain('Trajectory database is temporarily locked')

    const failedUserEntries = failedSnap.entries.filter((entry) => entry.kind === 'user')
    expect(failedUserEntries).toHaveLength(2)
    expect(failedUserEntries[1]!.content).toEqual([{ type: 'text', text: 'Keep this message' }])

    // Retry once session/load can succeed: sends the preserved message exactly once without duplicating it.
    allowLoad = true
    await h.sessions.retry(sessionId)
    const recoveredSnap = await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.loadCalls).toHaveLength(2)
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]).toEqual({ sessionId: 'agy-acp-1', text: 'Keep this message' })
    expect(recoveredSnap.entries.filter((entry) => entry.kind === 'user')).toHaveLength(2)
    expect(recoveredSnap.session.error).toBeNull()
  })

  it('falls back to quiet session/load when switching Full Access mode on a live Antigravity session hits the read error', async () => {
    const h = await createAgyHarness({
      onResume: (_attempt, sessionId) => {
        throw new RequestError(
          -32603,
          `Failed to read session ${sessionId}; retry, or load it with session/load`,
        )
      },
      onLoad: async (_attempt, sessionId, _meta, client) => {
        await client.notify(methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Replayed history chunk' },
          },
        })
      },
    })

    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: null })
    const sessionId = created.id
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'Before mode switch' }])
    await waitForStatus(h.sessions, sessionId, ['ready'])

    await h.sessions.setConfigOption(sessionId, 'mode', FULL_ACCESS)
    const snap = await h.sessions.open(sessionId)
    const modeOption = snap.session.config.find((option) => option.id === 'mode')

    expect(modeOption?.value).toBe(FULL_ACCESS)
    expect(h.resumeCalls).toHaveLength(1)
    expect(h.loadCalls).toHaveLength(1)
    expect((h.loadCalls[0]!.meta as Record<string, unknown> | undefined)?.[SESSION_FLAG_META]).toBe(
      true,
    )
    expect(snap.entries.filter((entry) => entry.kind === 'agent')).toHaveLength(1)
  })

  it('preserves AgentRequestError in resumeOrAgyLoad when session/load reports Session not found (#12894)', async () => {
    const acpId = 'agy-missing-12894'
    const fallbackErr = new AgentRequestError(
      'agent_error',
      `Failed to read session ${acpId}; retry, or load it with session/load`,
      -32603,
    )
    const notFoundErr = new AgentRequestError('agent_error', `Session not found: ${acpId}`, -32603)
    const resourceMissingErr = new AgentRequestError('agent_error', 'Resource not found', -32002)
    const transientErr = new AgentRequestError(
      'agent_error',
      'Trajectory database is temporarily locked',
      -32603,
    )

    const makeLive = () =>
      ({
        id: 'session-12894',
        record: { agentId: 'antigravity', acpSessionId: acpId },
        thread: {
          session: {
            id: 'session-12894',
            agentId: 'antigravity',
            projectPath: null,
            acpSessionId: acpId,
            status: 'ready',
            title: null,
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
        },
      }) as unknown as Parameters<typeof resumeOrAgyLoad>[0]['live']

    const makeConn = (loadError: unknown) =>
      ({
        resumeSession: async () => {
          throw fallbackErr
        },
        loadSession: async () => {
          throw loadError
        },
        register: () => {},
        unregister: () => {},
        reopen: () => {},
      }) as unknown as Parameters<typeof resumeOrAgyLoad>[0]['connection']

    const runWith = (loadError: unknown) =>
      resumeOrAgyLoad({
        live: makeLive(),
        connection: makeConn(loadError),
        cwd: '/repo',
        attach: {},
        canLoad: true,
        agentName: 'Google Antigravity',
        now: () => 1_000,
        otherConfig: (err) => err,
        log: () => {},
      })

    for (const missing of [notFoundErr, resourceMissingErr]) {
      let caught: unknown
      try {
        await runWith(missing)
      } catch (err) {
        caught = err
      }
      expect(caught).toBe(missing)
      expect(caught).toBeInstanceOf(AgentRequestError)
      expect(caught).not.toBeInstanceOf(HostError)
      expect(sessionGone('antigravity', acpId, caught)).toBe(true)
    }

    // Non-missing fallback errors still surface as a clear localized HostError.
    await expect(runWith(transientErr)).rejects.toBeInstanceOf(HostError)
  })

  it('routes Antigravity session recovery cleanly through renewGone when session/load fallback returns Session not found (#12894)', async () => {
    const h = await createAgyHarness({
      onResume: (_attempt, sessionId) => {
        throw new RequestError(
          -32603,
          `Failed to read session ${sessionId}; retry, or load it with session/load`,
        )
      },
      onLoad: (_attempt, sessionId) => {
        throw new RequestError(-32603, `Session not found: ${sessionId}`)
      },
    })

    const created = await h.sessions.create({ agentId: 'antigravity', projectPath: null })
    const sessionId = created.id
    await h.sessions.setConfigOption(sessionId, 'mode', FULL_ACCESS)
    await h.sessions.prompt(sessionId, [{ type: 'text', text: 'First turn before loss' }])
    const beforeClose = await waitForStatus(h.sessions, sessionId, ['ready'])
    const priorAcpId = beforeClose.session.acpSessionId
    const newCallsBeforeClose = h.newCalls.length

    await h.sessions.close(sessionId)

    // Follow-up turn hits session/resume fallback -> session/load Session not found ->
    // SessionManager recognizes sessionGone(), recreates a fresh session, and delivers the turn.
    await h.sessions.queue(sessionId, [{ type: 'text', text: 'Continue after missing session' }])
    const recovered = await waitForStatus(h.sessions, sessionId, ['ready'])

    expect(h.resumeCalls).toHaveLength(1)
    expect(h.loadCalls.length).toBeGreaterThanOrEqual(1)
    expect(h.newCalls).toHaveLength(newCallsBeforeClose + 1)
    expect(recovered.session.acpSessionId).not.toBe(priorAcpId)
    expect(recovered.session.error).toBeNull()
    expect(h.promptCalls).toHaveLength(2)
    expect(h.promptCalls[1]!.sessionId).toBe(recovered.session.acpSessionId)
    expect(h.promptCalls[1]!.text).toContain('Continue after missing session')
    expect(recovered.entries.some((entry) => entry.kind === 'notice')).toBe(true)
  })
})
