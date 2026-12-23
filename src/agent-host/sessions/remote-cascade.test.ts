import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type {
  HostBridgeAnswer,
  HostBridgeCall,
  HostBridgeTarget,
  RemoteToolStopResult,
} from '@shared/host-dispatch'
import { SessionDispatcher } from '../session-dispatcher'
import { SessionTools } from '../session-tools'
import type { SessionToolsDeps, ToolStopResult } from '../session-tools/types'
import { stopSessionTree } from './remote-cascade'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const DEVBOX: HostBridgeTarget = {
  hostId: 'devbox-id',
  name: 'devbox',
  platform: 'linux',
  online: true,
  self: false,
  projects: [{ path: '/srv/app', name: 'app' }],
  agents: [],
  load: null,
}

function stopped(over: Partial<RemoteToolStopResult> = {}): RemoteToolStopResult {
  return {
    stoppedTurn: true,
    clearedQueue: 0,
    stoppedSubagents: [],
    stoppedSessions: [],
    stoppedTasks: [],
    alreadyIdle: false,
    ...over,
  }
}

function summary(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: id,
    agentId: 'codex',
    projectPath: '/srv/app',
    status: 'running',
    attention: 'none',
    lastTurn: null,
    ...over,
  } as unknown as SessionSummary
}

/** A computer whose sessions `a` (with the local child `a-child`) and `b` work with a devbox. */
async function computer(
  answerStop: (sessionId: string) => HostBridgeAnswer = () => ({ ok: true, data: stopped() }),
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-cascade-'))
  const stops: { sessionId: string; cascade: boolean }[] = []
  const reports: string[] = []
  let created = 0
  const bridge = async (call: HostBridgeCall): Promise<HostBridgeAnswer> => {
    switch (call.kind) {
      case 'list_targets':
        return { ok: true, data: [DEVBOX] }
      case 'create_session':
        return { ok: true, data: summary(`remote-${++created}`, { title: call.params.title }) }
      case 'send_session':
        return { ok: true, data: { delivered: 'sent' } }
      case 'inspect_session':
        return { ok: true, data: { summary: summary(call.sessionId), lastReply: null, mode: null } }
      case 'stop_session':
        stops.push({ sessionId: call.sessionId, cascade: call.cascade })
        return answerStop(call.sessionId)
      default:
        throw new Error(`Unexpected bridge call ${call.kind}`)
    }
  }
  const dispatcher = new SessionDispatcher({
    userDataPath: dir,
    platform: 'darwin',
    hostId: () => 'here',
    hostName: () => 'Mac',
    projects: () => [],
    agents: () => [],
    localWorkingSessions: () => 0,
    sessionTitle: (id) => id,
    log: () => {},
    recordDelegation: async () => ({ entryId: 'card' }),
    deliverRemoteReport: async (report) => {
      reports.push(report.targetSessionId)
    },
    createLocalSession: async () => {
      throw new Error('Unexpected local session')
    },
    bridge,
  })
  cleanups.push(async () => {
    await dispatcher.flush()
    await rm(dir, { recursive: true, force: true })
  })
  const sessions = {
    stopFromTool: vi.fn(async (): Promise<ToolStopResult> =>
      stopped({ stoppedTurn: false, alreadyIdle: true }),
    ),
    cascadeDescendants: (id: string) => (id === 'a' ? [{ id: 'a-child' }] : []),
    dropPendingReports: vi.fn(() => 0),
  }
  const start = (origin: string, title: string, detach = false) =>
    dispatcher
      .startRemoteFromTool({
        originSessionId: origin,
        targetHost: DEVBOX,
        targetProjectPath: '/srv/app',
        targetProjectName: 'app',
        agentId: 'codex',
        agentName: 'Codex',
        prompt: title,
        title,
        report: true,
        ...(detach ? { detach: true } : {}),
      })
      .then((out) => out.summary.id)
  const message = (origin: string, target: string) =>
    dispatcher.sendRemoteFromTool({
      originSessionId: origin,
      targetHost: DEVBOX,
      targetSessionId: target,
      text: 'Go on',
      now: false,
      report: true,
    })
  const update = (item: SessionSummary) =>
    dispatcher.onHostBridgeEvent({ kind: 'session_update', hostId: 'devbox-id', summary: item })
  return { dispatcher, sessions, start, message, update, stops, reports }
}

describe('stopSessionTree on paired computers (#10188)', () => {
  it('stops what the session and its local descendants started there', async () => {
    const on = await computer()
    const own = await on.start('a', 'Build')
    const childs = await on.start('a-child', 'Test')

    const out = await stopSessionTree(on.sessions, on.dispatcher, 'a', true)
    expect(on.stops).toEqual([
      { sessionId: own, cascade: true },
      { sessionId: childs, cascade: true },
    ])
    expect(out.alreadyIdle).toBe(false)
    expect(out.remoteFailed).toBeUndefined()
    expect(out.remoteStopped).toEqual([
      { id: own, title: 'Build', hostId: 'devbox-id', hostName: 'devbox' },
      { id: childs, title: 'Test', hostId: 'devbox-id', hostName: 'devbox' },
    ])
    expect(on.reports).toEqual([])
  })

  it('leaves alone what those sessions did not start or what has ended', async () => {
    const on = await computer()
    await on.start('b', 'Of another session')
    await on.start('a', 'Independent', true)
    await on.message('a', 'users-own')
    await on.dispatcher.dispatchRemoteManual({
      originSessionId: 'a',
      targetHostId: 'devbox-id',
      targetProjectPath: '/srv/app',
      targetAgentId: 'codex',
      taskText: 'By hand',
      promptText: 'By hand',
    })
    const ended = await on.start('a', 'Ended')
    await on.update(summary(ended))
    await on.update(
      summary(ended, {
        status: 'ready',
        lastTurn: { endedAt: Date.now() + 1000, reason: 'end_turn' },
      } as Partial<SessionSummary>),
    )

    const out = await stopSessionTree(on.sessions, on.dispatcher, 'a', true)
    expect(on.stops).toEqual([])
    expect(out).toEqual(stopped({ stoppedTurn: false, alreadyIdle: true }))
  })

  it('stops a follow-up the session sent to one it started', async () => {
    const on = await computer()
    const own = await on.start('a', 'Build')
    await on.message('a', own)
    await stopSessionTree(on.sessions, on.dispatcher, 'a', true)
    expect(on.stops).toEqual([{ sessionId: own, cascade: true }])
  })

  it('touches no other computer without cascade', async () => {
    const on = await computer()
    await on.start('a', 'Build')
    await stopSessionTree(on.sessions, on.dispatcher, 'a', false)
    expect(on.sessions.stopFromTool).toHaveBeenCalledWith('a', false)
    expect(on.stops).toEqual([])
  })

  it('lists one it could not stop with the reason, and does not try it again', async () => {
    const on = await computer((id) =>
      id === 'remote-1'
        ? { ok: false, code: 'offline', message: 'Host "devbox" is offline.' }
        : { ok: true, data: stopped() },
    )
    const lost = await on.start('a', 'Lost')
    const fine = await on.start('a', 'Fine')

    const out = await stopSessionTree(on.sessions, on.dispatcher, 'a', true)
    expect(out.remoteStopped?.map((item) => item.id)).toEqual([fine])
    expect(out.remoteFailed).toEqual([
      {
        id: lost,
        title: 'Lost',
        hostId: 'devbox-id',
        hostName: 'devbox',
        reason: 'Host "devbox" is offline.',
      },
    ])

    await on.dispatcher.onHostBridgeEvent({
      kind: 'host_status',
      hostId: 'devbox-id',
      online: true,
    } as never)
    await on.update(summary(lost))
    expect(on.stops.filter((item) => item.sessionId === lost)).toHaveLength(1)
  })

  it('passes on what the other computer stopped further down', async () => {
    const further = { id: 'far', title: 'Far', hostId: 'nas-id', hostName: 'nas' }
    const on = await computer(() => ({
      ok: true,
      data: stopped({
        stoppedTurn: false,
        stoppedSessions: [{ id: 'under', title: 'Under' }],
        remoteStopped: [further],
        remoteFailed: [{ ...further, id: 'gone', reason: 'Offline.' }],
      }),
    }))
    await on.start('a', 'Idle itself')
    const out = await stopSessionTree(on.sessions, on.dispatcher, 'a', true)
    expect(out.remoteStopped).toEqual([
      { id: 'under', title: 'Under', hostId: 'devbox-id', hostName: 'devbox' },
      further,
    ])
    expect(out.remoteFailed).toEqual([{ ...further, id: 'gone', reason: 'Offline.' }])
  })
})

describe('stop_session with sessions on paired computers (#10188)', () => {
  async function asCaller(level: 'read' | 'write' | null, bot: boolean) {
    const on = await computer()
    const remote = await on.start('a', 'Build')
    const local = { title: 'A', agentId: 'codex', status: 'ready', projectPath: '/repo' }
    const all = [
      { ...local, id: 'a', startedBy: null, parentId: null, origin: 'user' },
      { ...local, id: 'me', startedBy: null, parentId: null, origin: bot ? 'bot_main' : 'user' },
    ]
    const tools = new SessionTools({
      info: (id: string) => all.find((item) => item.id === id) ?? null,
      dispatcher: on.dispatcher,
      stop: (id: string, cascade: boolean, refusal: never) =>
        stopSessionTree(on.sessions, on.dispatcher, id, cascade, refusal),
      ...(bot
        ? {
            botIdOfSession: (id: string) => (id === 'me' ? 'bot-1' : null),
            isOwnerDirectBot: () => true,
            // Granted here, and there only at `level`.
            botUserSessionLevel: (_caller: string, target: { hostId: string | null }) =>
              target.hostId === null ? 'write' : level,
          }
        : {}),
    } as unknown as SessionToolsDeps)
    const out = await tools.call({ sessionId: 'me', project: '/repo' }, 'stop_session', { id: 'a' })
    return { out, remote, stops: on.stops }
  }

  it('lists them with their computer', async () => {
    const { out, remote } = await asCaller(null, false)
    expect(out.structuredContent).toMatchObject({
      already_idle: false,
      stopped_sessions: [{ id: remote, title: 'Build', host_id: 'devbox-id', host_name: 'devbox' }],
    })
    expect(out.structuredContent).not.toHaveProperty('failed_sessions')
  })

  it.each([null, 'read'] as const)(
    'stops nothing there for a Bot whose access there is %s',
    async (level) => {
      const { out, remote, stops } = await asCaller(level, true)
      expect(stops).toEqual([])
      expect(out.structuredContent).toMatchObject({
        stopped_sessions: [],
        failed_sessions: [{ id: remote, host_name: 'devbox', reason: expect.any(String) }],
      })
    },
  )

  it('stops it for a Bot that may manage sessions there', async () => {
    const { out, remote, stops } = await asCaller('write', true)
    expect(stops).toEqual([{ sessionId: remote, cascade: true }])
    expect(out.structuredContent).not.toHaveProperty('failed_sessions')
  })
})
