import { describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import type { Caller } from '../artifacts/tools'
import type { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps, ToolSession } from '../session-tools/types'

function makeSession(overrides: Partial<ToolSession> & { id: string }): ToolSession {
  return {
    title: overrides.id,
    agentId: 'codex',
    status: 'running',
    updatedAt: 1_000,
    createdAt: 1_000,
    parentId: null,
    startedBy: null,
    archived: false,
    projectPath: '/repo',
    origin: 'user',
    ...overrides,
  }
}

function makeSuite() {
  const sessions: ToolSession[] = [
    makeSession({ id: 'botA-main', origin: 'bot_main', botId: 'botA', projectPath: '/bots/a' }),
    makeSession({
      id: 'botA-work',
      origin: 'bot_work',
      botId: 'botA',
      projectPath: '/repo',
      startedBy: 'botA-main',
    }),
    makeSession({
      id: 'botA-sub',
      origin: 'user',
      projectPath: '/repo',
      startedBy: 'botA-main',
      parentId: 'botA-main',
    }),
    makeSession({ id: 'botB-main', origin: 'bot_main', botId: 'botB', projectPath: '/bots/b' }),
    makeSession({ id: 'user-sess', origin: 'user', projectPath: '/repo' }),
    makeSession({ id: 'other-user-sess', origin: 'user', projectPath: '/ungranted' }),
    makeSession({ id: 'routine-sess', origin: 'routine', projectPath: '/repo' }),
    makeSession({ id: 'step-botA-main', origin: 'task', projectPath: '/repo' }),
    makeSession({ id: 'step-botA-work', origin: 'task', projectPath: '/repo' }),
    makeSession({ id: 'step-botA-sub', origin: 'task', projectPath: '/repo' }),
    makeSession({ id: 'step-user-direct', origin: 'task', projectPath: '/repo' }),
    makeSession({ id: 'step-user-session', origin: 'task', projectPath: '/repo' }),
    makeSession({ id: 'step-botB', origin: 'task', projectPath: '/repo' }),
  ]

  const stepInitiators = new Map<string, string | null>([
    ['local:step-botA-main', 'botA-main'],
    ['local:step-botA-work', 'botA-work'],
    ['local:step-botA-sub', 'botA-sub'],
    ['local:step-user-direct', null],
    ['local:step-user-session', 'user-sess'],
    ['local:step-botB', 'botB-main'],
    ['host-2:remote-step-botA', 'botA-main'],
    ['host-2:remote-step-user', 'user-sess'],
  ])

  const send = vi.fn<SessionToolsDeps['send']>(async () => ({ delivered: 'sent' }))
  const stop = vi.fn<SessionToolsDeps['stop']>(async () => ({
    stoppedTurn: true,
    clearedQueue: 0,
    stoppedSessions: [],
    stoppedSubagents: [],
    stoppedTasks: [],
    alreadyIdle: false,
  }))
  const sendRemoteFromTool = vi.fn(async () => ({ delivered: 'sent' as const }))
  const stopRemoteSession = vi.fn(async () => ({
    stoppedTurn: true,
    clearedQueue: 0,
    stoppedSessions: [],
    stoppedSubagents: [],
    stoppedTasks: [],
    alreadyIdle: false,
  }))

  const remoteTarget: HostBridgeTarget = {
    hostId: 'host-2',
    name: 'worker-mac',
    self: false,
    online: true,
    platform: 'darwin',
    projects: [{ path: '/remote/repo', name: 'repo' }],
    agents: [],
    load: null,
  }
  const remoteStepSummary = (id: string): SessionSummary =>
    ({
      id,
      title: id,
      agentId: 'codex',
      status: 'running',
      updatedAt: 1_000,
      createdAt: 1_000,
      parentId: null,
      archivedAt: null,
      projectPath: '/remote/repo',
      origin: 'user',
    }) as SessionSummary

  const dispatcher = {
    listTargets: async () => [
      {
        hostId: null,
        name: 'local',
        self: true,
        online: true,
        platform: 'darwin',
        projects: [{ path: '/repo', name: 'repo' }],
        agents: [],
      },
      remoteTarget,
    ],
    localTarget: async () => ({
      hostId: null,
      name: 'local',
      self: true,
      online: true,
      platform: 'darwin' as const,
      projects: [{ path: '/repo', name: 'repo' }],
      agents: [],
    }),
    resolveHost: async (ref: string) => (ref === 'host-2' ? remoteTarget : null),
    resolveTarget: async (ref: string) => (ref === 'host-2' ? remoteTarget : null),
    resolveProject: (_target: HostBridgeTarget, p: string) => ({ path: p }),
    isRemoteStartedBy: () => false,
    inspectRemoteSession: async (_hostId: string, sessionId: string) => ({
      summary: remoteStepSummary(sessionId),
      lastReply: 'Still working on step 2',
      mode: null,
      choices: { model: null, effort: null },
      held: false,
      outside: false,
      remoteStartedBy: null,
    }),
    sendRemoteFromTool,
    stopRemoteSession,
  } as unknown as SessionDispatcher

  const deps: SessionToolsDeps = {
    info: (id) => sessions.find((s) => s.id === id) ?? null,
    list: (projectPath) => sessions.filter((s) => s.projectPath === projectPath),
    listAll: () => [...sessions],
    lastReply: async (id) => `reply from ${id}`,
    history: async () => ({
      turns: [{ number: 1, agentId: 'codex', user: 'go', assistant: 'working' }],
      total: 1,
    }),
    rename: () => {},
    work: () => [],
    archiveAfterTurn: () => {},
    archiveNow: async () => {},
    unarchive: async () => {},
    markRead: () => ({
      cleared: true,
      pending: false,
      unread: false,
      deferred: false,
      attention: 'none',
      when: 'now',
    }),
    start: async () => 'new',
    carried: () => ({}),
    agentOptions: () => null,
    readOptions: async () => {},
    choices: async () => ({ model: null, effort: null }),
    held: () => false,
    send,
    stop,
    started: () => [],
    limits: () => ({ working: null, unarchived: null, reports: null }),
    name: (id) => id,
    agentName: () => 'Codex',
    agentLabel: () => 'Codex',
    agents: () => [],
    defaultAgent: () => 'codex',
    roles: async () => [],
    role: async () => null,
    mode: async () => null,
    starterRank: () => 2,
    inheritanceScope: () => 'same-scope',
    offersFullAccess: () => false,
    startMode: () => 'auto',
    defaultMode: async () => 'auto',
    dispatcher,
    botIdOfSession: (id) => sessions.find((s) => s.id === id)?.botId ?? null,
    isOwnerDirectBot: (id) => id === 'botA-main' || id === 'botB-main',
    botUserSessionLevel: (_callerId, target) => (target.projectPath === '/repo' ? 'full' : null),
    workflowStepInitiator: (sessionId: string, hostId?: string | null) =>
      stepInitiators.get(`${hostId ?? 'local'}:${sessionId}`) ?? null,
  }

  return {
    tools: new SessionTools(deps),
    send,
    stop,
    sendRemoteFromTool,
    stopRemoteSession,
  }
}

describe('Bot workflow step session access (#11664)', () => {
  const botACaller: Caller = { sessionId: 'botA-main', project: '/bots/a' }
  const botBCaller: Caller = { sessionId: 'botB-main', project: '/bots/b' }

  it('allows the initiating Bot to inspect, read history, nudge, stop, and list its own workflow step sessions', async () => {
    const { tools, send, stop } = makeSuite()

    for (const stepId of ['step-botA-main', 'step-botA-work', 'step-botA-sub']) {
      const got = await tools.call(botACaller, 'get_session', { id: stepId })
      expect(got.isError).toBeUndefined()

      const hist = await tools.call(botACaller, 'read_session_history', { id: stepId })
      expect(hist.isError).toBeUndefined()

      const sent = await tools.call(botACaller, 'send_message', {
        id: stepId,
        text: 'Please report status or wrap up.',
      })
      expect(sent.isError).toBeUndefined()

      const stopped = await tools.call(botACaller, 'stop_session', { id: stepId })
      expect(stopped.isError).toBeUndefined()
    }

    expect(send).toHaveBeenCalledTimes(3)
    expect(stop).toHaveBeenCalledTimes(3)

    const listed = await tools.call(botACaller, 'list_sessions', {})
    expect(listed.isError).toBeUndefined()
    const listedIds = (listed.structuredContent as { sessions: { id: string }[] }).sessions.map(
      (s) => s.id,
    )
    expect(listedIds).toContain('step-botA-main')
    expect(listedIds).toContain('step-botA-work')
    expect(listedIds).toContain('step-botA-sub')
    // Negative: must NOT list user-started or another Bot's workflow steps.
    expect(listedIds).not.toContain('step-user-direct')
    expect(listedIds).not.toContain('step-user-session')
    expect(listedIds).not.toContain('step-botB')
    expect(listedIds).not.toContain('routine-sess')
  })

  it('allows the initiating Bot to inspect, nudge, and stop its own remote workflow step session', async () => {
    const { tools, sendRemoteFromTool, stopRemoteSession } = makeSuite()

    const got = await tools.call(botACaller, 'get_session', {
      host: 'host-2',
      id: 'remote-step-botA',
    })
    expect(got.isError).toBeUndefined()

    const sent = await tools.call(botACaller, 'send_message', {
      host: 'host-2',
      id: 'remote-step-botA',
      text: 'Status check',
    })
    expect(sent.isError).toBeUndefined()
    expect(sendRemoteFromTool).toHaveBeenCalledTimes(1)

    const stopped = await tools.call(botACaller, 'stop_session', {
      host: 'host-2',
      id: 'remote-step-botA',
    })
    expect(stopped.isError).toBeUndefined()
    expect(stopRemoteSession).toHaveBeenCalledTimes(1)
  })

  it('blocks another Bot from accessing workflow step sessions started by botA', async () => {
    const { tools, send, stop, sendRemoteFromTool, stopRemoteSession } = makeSuite()

    for (const toolName of [
      'get_session',
      'read_session_history',
      'send_message',
      'stop_session',
    ] as const) {
      const args =
        toolName === 'send_message'
          ? { id: 'step-botA-main', text: 'hijack' }
          : { id: 'step-botA-main' }
      const res = await tools.call(botBCaller, toolName, args)
      expect(res.isError).toBe(true)
      expect(res.structuredContent).toMatchObject({ code: 'not_allowed' })
    }

    // Remote step of botA's workflow must also be denied to botB (no grant on /remote/repo).
    const remoteRes = await tools.call(botBCaller, 'stop_session', {
      host: 'host-2',
      id: 'remote-step-botA',
    })
    expect(remoteRes.isError).toBe(true)
    expect(remoteRes.structuredContent).toMatchObject({ code: 'not_allowed' })

    const listed = await tools.call(botBCaller, 'list_sessions', {})
    const listedIds = (listed.structuredContent as { sessions: { id: string }[] }).sessions.map(
      (s) => s.id,
    )
    expect(listedIds).not.toContain('step-botA-main')
    expect(listedIds).toContain('step-botB')
    expect(send).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    expect(sendRemoteFromTool).not.toHaveBeenCalled()
    expect(stopRemoteSession).not.toHaveBeenCalled()
  })

  it('blocks the Bot from accessing user-started workflow steps, routine sessions, and ungranted sessions even with full project grant', async () => {
    const { tools, send, stop } = makeSuite()

    for (const targetId of [
      'step-user-direct',
      'step-user-session',
      'step-botB',
      'routine-sess',
      'other-user-sess',
    ]) {
      for (const toolName of [
        'get_session',
        'read_session_history',
        'send_message',
        'stop_session',
      ] as const) {
        const args =
          toolName === 'send_message' ? { id: targetId, text: 'probe' } : { id: targetId }
        const res = await tools.call(botACaller, toolName, args)
        expect(res.isError, `${toolName} on ${targetId} should fail`).toBe(true)
        expect(res.structuredContent).toMatchObject({ code: 'not_allowed' })
      }
    }

    expect(send).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })
})
