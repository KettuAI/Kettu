// Tests for reconciling remote Bot work requests whose remote sessions no longer exist.

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_BOT_LIMITS,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRequest,
} from '@shared/bots'
import type { AgentId } from '@shared/agents'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import { HostError } from '../errors'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps } from '../session-tools/types'
import { BotManager } from './manager'
import type { BotManagerDeps, BotSessionBridge } from './manager-deps'
import { RemoteWorkReconciler } from './remote-work-reconcile'

function makeHostSettings(): HostSettings {
  return {
    locale: 'en',
    initialSetupDone: true,
    agents: {},
    addedAgents: [],
    disabledAgents: [],
    proxy: { mode: 'environment' },
    git: { ...DEFAULT_SETTINGS.git },
    mcp: { kettu: { off: [] } },
    marketplace: { mcp: [], skills: [] },
    startModes: {},
    idleSessions: DEFAULT_SETTINGS.idleSessions,
    workflow: DEFAULT_SETTINGS.workflow,
    startedSessions: DEFAULT_SETTINGS.startedSessions,
    bots: { maxConcurrent: 6, allowAgentHandoff: true },
    usage: { fromComputer: false },
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    agentPasswords: false,
    lightModel: { mode: 'small' },
    defaultAgent: 'claude-code',
    computerUse: DEFAULT_SETTINGS.computerUse,
    downloadService: false,
  }
}

function fakeAgent(id: AgentId, name: string): ReturnType<BotManagerDeps['agents']>[number] {
  return {
    id,
    name,
    shortName: name,
    category: 'cli',
    state: 'ready',
    installed: true,
    authenticated: true,
    kettuServer: { runs: true, ready: true },
    capabilities: { mcp: true, mcpHttp: true, resumeSession: true, forkSession: false },
    version: '1.0.0',
    message: null,
  } as unknown as ReturnType<BotManagerDeps['agents']>[number]
}

function createFakeBridge(): BotSessionBridge {
  let seq = 1
  const mainSessions = new Map<string, string>()
  return {
    createMainSession: vi.fn(async ({ bot }) => {
      const sessionId = `main-${seq++}`
      mainSessions.set(sessionId, bot.id)
      return { sessionId }
    }),
    createWorkSession: vi.fn(async () => ({ sessionId: `work-${seq++}`, branch: null })),
    sendMessage: vi.fn(async () => {}),
    deliverReport: vi.fn(async () => true),
    readLatestReply: vi.fn(async () => 'Done'),
    archiveSession: vi.fn(async () => {}),
    deleteSession: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    refreshRelease: vi.fn(() => {}),
    sessionHoldReason: vi.fn(() => null),
    isSessionRunning: vi.fn(() => false),
    isSessionWaiting: vi.fn(() => false),
    workState: vi.fn(() => null),
    hasActiveMainSession: vi.fn((sid, botId) => mainSessions.get(sid) === botId),
    isBotMainNonEmpty: vi.fn(() => true),
    countBotWorkSessions: vi.fn(() => 0),
    countBotMainSessions: vi.fn(() => 1),
    countWorkingSessions: vi.fn(() => 0),
    removeBotWorktree: vi.fn(async () => 'gone' as const),
    upsertReceiptJob: vi.fn(() => {}),
    upsertRequestCard: vi.fn(async () => {}),
    addHandoffEntry: vi.fn(() => `h-${seq++}`),
    updateHandoffEntry: vi.fn(() => {}),
    deleteBotSessions: vi.fn(async () => []),
  }
}

let dir = ''
let clock = 1_700_000_000_000
const managers: BotManager[] = []

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-remote-work-reconcile-'))
  clock = 1_700_000_000_000
})

afterEach(async () => {
  for (const m of managers.splice(0)) await m.dispose()
  await rm(dir, { recursive: true, force: true })
})

function setupRemoteBot(remoteHandler: (call: BotRemoteCall) => Promise<BotRemoteAnswer>) {
  let remoteSeq = 1
  const remoteCalls: BotRemoteCall[] = []
  const remote: NonNullable<BotManagerDeps['remote']> = async (call) => {
    remoteCalls.push(call)
    if (call.kind === 'list_targets') {
      return {
        ok: true,
        data: [
          {
            hostId: 'remote-1',
            name: 'Remote PC',
            platform: 'win32',
            online: true,
            self: false,
            projects: [{ path: 'C:\\repo', name: 'repo' }],
            agents: [{ id: 'claude-code', name: 'Claude Code', ready: true, mcp: true }],
            load: { cpuPct: 10, memPct: 20, workingSessions: 0 },
          },
        ],
      }
    }
    if (call.kind === 'dispatch_session') {
      const id = `remote-sess-${remoteSeq++}`
      return {
        ok: true,
        data: { sessionId: id, branch: `bot/${id}`, worktree: true },
      }
    }
    return remoteHandler(call)
  }

  const manager = new BotManager({
    userDataPath: dir,
    platform: 'darwin',
    hostName: () => 'Local Mac',
    projects: () => [],
    agents: () => [fakeAgent('claude-code', 'Claude Code')],
    settings: () => makeHostSettings(),
    sessions: createFakeBridge(),
    remote,
    emit: () => {},
    log: () => {},
    now: () => clock,
    reportDebounceMs: 5,
  })
  managers.push(manager)
  return { manager, remoteCalls }
}

async function createBotWithRunningRemoteWork(
  manager: BotManager,
  maxConcurrent = 1,
): Promise<{ botId: string; request: BotRequest }> {
  await manager.load()
  const bot = await manager.create({
    name: 'Ops Bot',
    handle: 'ops',
    agentId: 'claude-code',
    grants: [{ kind: 'project', hostId: 'remote-1', path: 'C:\\repo', level: 'commands' }],
    limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent },
  })
  await manager.sendMain({ botId: bot.id, text: 'Start remote work' })
  const request = await manager.dispatch({
    botId: bot.id,
    targetHostId: 'remote-1',
    projectPath: 'C:\\repo',
    title: 'Remote job 1',
    prompt: 'Do remote job 1',
  })
  expect(request.status).toBe('running')
  expect(request.sessionId).toBe('remote-sess-1')
  return { botId: bot.id, request }
}

describe('remote missing work session reconciliation', () => {
  it('marks a running remote work request failed when the online host confirms not_found, frees its slot, and fails after-dependents', async () => {
    const { manager } = setupRemoteBot(async (call) => {
      if (call.kind === 'session_state' && call.sessionId === 'remote-sess-1') {
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      return { ok: true, data: null }
    })

    const { botId, request } = await createBotWithRunningRemoteWork(manager, 1)

    // Dependent job waiting via `after` and an independent queued job waiting on the concurrency slot.
    const dependent = await manager.dispatch({
      botId,
      targetHostId: 'remote-1',
      projectPath: 'C:\\repo',
      title: 'Dependent job',
      prompt: 'Runs after job 1',
      after: request.id,
    })
    const independent = await manager.dispatch({
      botId,
      targetHostId: 'remote-1',
      projectPath: 'C:\\repo',
      title: 'Independent job',
      prompt: 'Runs once a slot opens',
    })
    expect(dependent.status).toBe('queued')
    expect(independent.status).toBe('queued')

    // Advance past creation grace period so the probe can confirm missing.
    clock += 30_000
    const list = await manager.workOf(botId)
    const first = list.find((r) => r.id === request.id)!
    expect(first.status).toBe('failed')
    expect(first.sessionId).toBeNull()
    expect(first.error).toContain('Work session no longer exists')
    expect(first.error).toContain('Remote PC')

    // Dependent `after` job fails via existing failure rule, and independent queued job acquires the freed slot.
    await vi.waitFor(async () => {
      const updated = await manager.workOf(botId)
      const dep = updated.find((r) => r.id === dependent.id)!
      const ind = updated.find((r) => r.id === independent.id)!
      expect(dep.status).toBe('failed')
      expect(dep.error).toContain(request.title)
      expect(ind.status).toBe('running')
      expect(ind.sessionId).toBe('remote-sess-2')
    })
  })

  it('does not fail a newly created remote request during the creation grace window', async () => {
    const { manager } = setupRemoteBot(async (call) => {
      if (call.kind === 'session_state') {
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      return { ok: true, data: null }
    })

    const { botId, request } = await createBotWithRunningRemoteWork(manager, 2)

    // Only 2 seconds elapsed: still within creation grace window.
    clock += 2_000
    const list = await manager.workOf(botId)
    expect(list.find((r) => r.id === request.id)?.status).toBe('running')
    expect(list.find((r) => r.id === request.id)?.sessionId).toBe('remote-sess-1')
  })

  it.each([
    [
      'offline',
      { ok: false, code: 'offline', message: 'Remote PC is offline.' } as BotRemoteAnswer,
    ],
    ['timeout', { ok: false, code: 'timeout', message: 'Request timed out.' } as BotRemoteAnswer],
    [
      'outdated',
      { ok: false, code: 'outdated', message: 'Remote host needs update.' } as BotRemoteAnswer,
    ],
    [
      'unsupported method',
      {
        ok: false,
        code: 'not_found',
        message: 'Unknown method sessions.summary',
      } as BotRemoteAnswer,
    ],
    [
      'host not found',
      { ok: false, code: 'not_found', message: 'Host remote-1 not found.' } as BotRemoteAnswer,
    ],
    [
      'permission denied',
      { ok: false, code: 'failed', message: 'Permission denied' } as BotRemoteAnswer,
    ],
  ])('never treats %s as a missing remote session', async (_label, answer) => {
    const { manager } = setupRemoteBot(async (call) => {
      if (call.kind === 'session_state') return answer
      return { ok: true, data: null }
    })

    const { botId, request } = await createBotWithRunningRemoteWork(manager, 2)
    clock += 30_000

    await manager.onRemoteEvent({ kind: 'host_online', hostId: 'remote-1', hostName: 'Remote PC' })
    const list = await manager.workOf(botId)
    expect(list.find((r) => r.id === request.id)?.status).toBe('running')
    expect(list.find((r) => r.id === request.id)?.sessionId).toBe('remote-sess-1')
  })

  it('fails an active remote work request on remote session_removed event', async () => {
    const { manager } = setupRemoteBot(async () => ({ ok: true, data: null }))
    const { botId, request } = await createBotWithRunningRemoteWork(manager, 2)

    await manager.onRemoteEvent({
      kind: 'session_removed',
      hostId: 'remote-1',
      sessionId: request.sessionId!,
    })

    const updated = (await manager.workOf(botId)).find((r) => r.id === request.id)!
    expect(updated.status).toBe('failed')
    expect(updated.sessionId).toBeNull()
    expect(updated.error).toContain('Work session no longer exists')
  })

  it('reconciles a missing remote session when user archives or cancels the request or calls stop_session / archive_session', async () => {
    const { manager } = setupRemoteBot(async (call) => {
      if (call.kind === 'session_state') {
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      if (call.kind === 'stop_session' || call.kind === 'archive_session') {
        return { ok: false, code: 'not_found', message: 'Session not found.' }
      }
      return { ok: true, data: null }
    })

    const { botId, request: reqArchive } = await createBotWithRunningRemoteWork(manager, 4)
    const reqStop = await manager.dispatch({
      botId,
      targetHostId: 'remote-1',
      projectPath: 'C:\\repo',
      title: 'Remote job 2',
      prompt: 'Do remote job 2',
    })
    const reqToolStop = await manager.dispatch({
      botId,
      targetHostId: 'remote-1',
      projectPath: 'C:\\repo',
      title: 'Remote job 3',
      prompt: 'Do remote job 3',
    })
    const reqToolArchive = await manager.dispatch({
      botId,
      targetHostId: 'remote-1',
      projectPath: 'C:\\repo',
      title: 'Remote job 4',
      prompt: 'Do remote job 4',
    })
    const botView = await manager.get(botId)
    const callerSessionId = botView.mainSessionId!
    expect(reqStop.status).toBe('running')
    expect(reqToolStop.status).toBe('running')
    expect(reqToolArchive.status).toBe('running')
    clock += 30_000

    // 1. UI archiveRequests on a running zombie remote task reconciles it as failed and archives it.
    const { requests: archived } = await manager.archiveRequests([reqArchive.id])
    expect(archived).toHaveLength(1)
    expect(archived[0]!.status).toBe('failed')
    expect(archived[0]!.archivedAt).not.toBeNull()
    expect(archived[0]!.error).toContain('Work session no longer exists')

    // 2. UI cancelRequest on a zombie remote task whose stop_session returns not_found reconciles it as failed.
    const stopped = await manager.cancelRequest(reqStop.id)
    expect(stopped.status).toBe('failed')
    expect(stopped.sessionId).toBeNull()
    expect(stopped.error).toContain('Work session no longer exists')

    // 3. MCP stop_session and archive_session hitting remote not_found reconcile the Bot work ledger instead of leaving it running.
    const tools = new SessionTools({
      info: () => ({
        id: callerSessionId,
        title: 'Ops Bot',
        projectPath: '/bot',
        agentId: 'claude-code',
        status: 'ready',
        archived: false,
        origin: 'bot_main',
        parentId: null,
        startedBy: null,
        botId,
        createdAt: 1,
        updatedAt: 1,
      }),
      list: () => [],
      lastReply: async () => null,
      history: async () => ({ total: 0, turns: [], moreBefore: null }),
      rename: () => {},
      work: () => [],
      archiveAfterTurn: () => {},
      archiveNow: async () => {},
      unarchive: async () => {},
      markRead: () => ({ cleared: false, attention: 'none', when: 'now' }),
      start: async () => 'unused',
      carried: () => ({}),
      agentOptions: () => null,
      readOptions: async () => {},
      choices: async () => ({ model: null, effort: null }),
      held: () => false,
      send: async () => ({ delivered: 'sent' }),
      stop: async () => ({
        stoppedTurn: false,
        clearedQueue: 0,
        stoppedSubagents: [],
        stoppedSessions: [],
        stoppedTasks: [],
        alreadyIdle: true,
      }),
      started: () => [],
      limits: () => ({ working: null, reports: null, unarchived: null }),
      name: () => 'Ops Bot',
      agentName: () => 'Claude Code',
      agentLabel: () => 'Claude Code',
      agents: () => [],
      roles: async () => [],
      role: async () => null,
      mode: async () => null,
      starterRank: () => 4,
      startMode: () => undefined,
      botIdOfSession: (sid) => (sid === callerSessionId ? botId : null),
      isOwnerDirectBot: () => true,
      reconcileMissingRemoteWork: (hostId, sessionId, opts) =>
        manager.reconcileMissingRemoteWork(hostId, sessionId, opts),
      dispatcher: {
        resolveHost: async () => ({
          hostId: 'remote-1',
          name: 'Remote PC',
          platform: 'win32',
          online: true,
          self: false,
        }),
        inspectRemoteSession: async () => {
          throw new HostError('not_found', 'Session not found.')
        },
        stopRemoteSession: async () => {
          throw new HostError('not_found', 'Session not found.')
        },
        archiveRemoteSession: async () => {
          throw new HostError('not_found', 'Session not found.')
        },
        listRemoteSessions: async () => [],
        isRemoteStartedBy: () => false,
      } as never,
    } as SessionToolsDeps)

    const stopRes = await tools.call(
      { sessionId: callerSessionId, project: '/bot' },
      'stop_session',
      { host: 'remote-1', id: reqToolStop.sessionId! },
    )
    expect(stopRes.isError).toBeUndefined()
    const afterToolStop = (await manager.workOf(botId, reqToolStop.id)).find(
      (r) => r.id === reqToolStop.id,
    )!
    expect(afterToolStop.status).toBe('failed')
    expect(afterToolStop.sessionId).toBeNull()

    const archiveRes = await tools.call(
      { sessionId: callerSessionId, project: '/bot' },
      'archive_session',
      { host: 'remote-1', id: reqToolArchive.sessionId! },
    )
    expect(archiveRes.isError).toBeUndefined()
    const afterToolArchive = (await manager.workOf(botId, reqToolArchive.id)).find(
      (r) => r.id === reqToolArchive.id,
    )!
    expect(afterToolArchive.status).toBe('failed')
    expect(afterToolArchive.archivedAt).not.toBeNull()
  })

  it('returns null synchronously from reconcileRemoteActiveWork when there are no remote candidates', () => {
    const reconciler = new RemoteWorkReconciler({
      requests: new Map(),
      reconcilingRequestIds: new Set(),
      disposed: () => false,
      now: () => clock,
      hasRemote: () => false,
      localWorkState: () => undefined,
      callRemote: async () => ({ ok: false, code: 'offline', message: 'offline' }),
      isProtectedFromMissing: () => false,
      isProtectedFromLocalReconcile: () => false,
      isLocalRunning: () => false,
      isLocalWaiting: () => false,
      hasHandlingWorkPermission: () => false,
      completedAfterReworkOrWake: () => 'none',
      hasOpenChildWork: () => false,
      isStoppingSession: () => false,
      failMissingWork: async () => {},
      applySessionState: async () => {},
      noteWorkerSeen: () => {},
      removeEndedRequestsForSession: async () => [],
      archiveSettledRequest: async () => {},
      rememberIgnoredRemoteSession: () => {},
    })
    expect(reconciler.reconcileRemoteActiveWork()).toBeNull()
  })

  it('does not let launchRequest steal handoff settlement when a queued handoff finishes during launch persistence', async () => {
    const bridge = createFakeBridge()
    const running = new Set<string>()
    const workStates = new Map<
      string,
      {
        status: 'running' | 'ready'
        permissionCount: number
        error: string | null
        lastTurnEndedAt: number | null
        lastTurnReason?: 'end_turn'
        workPending: boolean
      }
    >()
    const entryUpdates: Array<{ status: string; summary: string | null }> = []
    let seq = 1
    vi.mocked(bridge.createWorkSession).mockImplementation(async () => {
      const sessionId = `work-${seq++}`
      running.add(sessionId)
      workStates.set(sessionId, {
        status: 'running',
        permissionCount: 0,
        error: null,
        lastTurnEndedAt: null,
        workPending: false,
      })
      return { sessionId, branch: null }
    })
    vi.mocked(bridge.isSessionRunning).mockImplementation((sid) => running.has(sid))
    vi.mocked(bridge.workState!).mockImplementation((sid) => workStates.get(sid) ?? null)
    vi.mocked(bridge.updateHandoffEntry).mockImplementation((_sid, _entryId, changes) => {
      entryUpdates.push({ status: changes.status, summary: changes.summary })
    })

    const manager = new BotManager({
      userDataPath: dir,
      hostName: () => 'Local Mac',
      platform: 'darwin',
      projects: () => [{ path: '/Users/dev/app', name: 'app', missing: false, lastOpenedAt: 0 }],
      agents: () => [fakeAgent('claude-code', 'Claude Code')],
      settings: () => makeHostSettings(),
      sessions: bridge,
      emit: () => {},
      log: () => {},
      now: () => clock,
      reportDebounceMs: 10,
    })
    managers.push(manager)
    await manager.load()
    const bot = await manager.create({
      name: 'Race Bot',
      handle: 'race-bot',
      agentId: 'claude-code',
      chatLevel: 'commands',
      grants: [{ kind: 'project', hostId: null, path: '/Users/dev/app', level: 'commands' }],
      limits: { ...DEFAULT_BOT_LIMITS, maxConcurrent: 1 },
    })

    const blocker = await manager.dispatch({
      botId: bot.id,
      targetHostId: null,
      projectPath: '/Users/dev/app',
      title: 'Blocker',
      prompt: 'Hold slot',
    })
    const queued = await manager.handoff({
      botId: bot.id,
      sessionId: 'caller-session',
      text: 'Queued job',
    })
    expect(queued.status).toBe('queued')

    // Pause the queued launch right after createWorkSession assigns the session, while
    // launchRequest is awaiting emitBotChanged, then finish the turn concurrently.
    let pausedEmit!: () => void
    const emitPaused = new Promise<void>((resolve) => {
      pausedEmit = resolve
    })
    let releaseEmit!: () => void
    const emitGate = new Promise<void>((resolve) => {
      releaseEmit = resolve
    })
    let queuedSessionId: string | null = null
    const origCreate = vi.mocked(bridge.createWorkSession).getMockImplementation()!
    vi.mocked(bridge.createWorkSession).mockImplementationOnce(async (params) => {
      const created = await origCreate(params)
      queuedSessionId = created.sessionId
      const origEmitBotChanged = (
        manager as unknown as { emitBotChanged: (b: unknown) => Promise<void> }
      ).emitBotChanged.bind(manager)
      vi.spyOn(
        manager as unknown as { emitBotChanged: (b: unknown) => Promise<void> },
        'emitBotChanged',
      ).mockImplementationOnce(async (b) => {
        pausedEmit()
        await emitGate
        return origEmitBotChanged(b)
      })
      return created
    })

    clock += 1_000
    running.delete(blocker.sessionId!)
    workStates.set(blocker.sessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    await manager.onLocalSessionUpdate({
      sessionId: blocker.sessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })

    await emitPaused
    expect(queuedSessionId).toBeTruthy()
    vi.mocked(bridge.readLatestReply).mockResolvedValueOnce('Fast result')

    clock += 1_000
    running.delete(queuedSessionId!)
    workStates.set(queuedSessionId!, {
      status: 'ready',
      permissionCount: 0,
      error: null,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    const finishPromise = manager.onLocalSessionUpdate({
      sessionId: queuedSessionId!,
      status: 'ready',
      permissionCount: 0,
      lastTurnEndedAt: clock,
      lastTurnReason: 'end_turn',
      workPending: false,
    })
    releaseEmit()
    await finishPromise

    // finishRequest settled the handoff itself (not stolen by launchRequest), and launchRequest
    // did not overwrite the settled entry back to 'sent'.
    expect(vi.mocked(bridge.deliverReport)).toHaveBeenCalledWith(
      'caller-session',
      expect.any(String),
      expect.objectContaining({
        handoff: expect.objectContaining({ status: 'completed', result: 'Fast result' }),
      }),
    )
    expect(entryUpdates.at(-1)).toEqual({ status: 'completed', summary: 'Fast result' })
  })
})
