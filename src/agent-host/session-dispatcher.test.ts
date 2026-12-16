import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeTarget } from '@shared/host-dispatch'
import { SessionDispatcher } from './session-dispatcher'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

const REMOTE_TARGET: HostBridgeTarget = {
  hostId: 'remote',
  name: 'Remote',
  platform: 'linux',
  online: true,
  self: false,
  projects: [],
  agents: [],
  load: null,
}

function makeSummary(
  status: SessionSummary['status'],
  endedAt: number,
  reason: NonNullable<SessionSummary['lastTurn']>['reason'] = 'end_turn',
): SessionSummary {
  return {
    id: 'child',
    title: 'Child',
    agentId: 'pi',
    projectPath: null,
    status,
    attention: 'none',
    lastTurn: { endedAt, reason },
  } as unknown as SessionSummary
}

async function createDispatcher(options: {
  otherTaskKeepsEvents?: boolean
  bridge: (
    call: HostBridgeCall,
    emitSummary: (summary: SessionSummary) => void,
  ) => Promise<HostBridgeAnswer>
  now?: () => number
}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-dispatcher-'))
  let watching = options.otherTaskKeepsEvents === true
  let forwardedRunning = 0
  const eventsNeededTransitions: boolean[] = []
  const reports: { round: number; targetSessionId: string; stopReason: string | null }[] = []

  const emitSummary = (summary: SessionSummary): void => {
    if (!watching) return
    if (summary.status === 'running') forwardedRunning++
    void dispatcher.onHostBridgeEvent({
      kind: 'session_update',
      hostId: 'remote',
      summary,
    })
  }

  const dispatcher = new SessionDispatcher({
    userDataPath: dir,
    platform: 'linux',
    hostId: () => 'local',
    hostName: () => 'Local',
    projects: () => [],
    agents: () => [],
    localWorkingSessions: () => 0,
    sessionTitle: () => 'Origin',
    log: () => {},
    now: options.now ?? (() => 1000),
    recordDelegation: async () => ({ entryId: 'notice' }),
    deliverRemoteReport: async (report) => {
      reports.push({
        round: report.round,
        targetSessionId: report.targetSessionId,
        stopReason: report.stopReason,
      })
    },
    createLocalSession: async () => {
      throw new Error('Unexpected local session creation')
    },
    onEventsNeeded: (needed) => {
      eventsNeededTransitions.push(needed)
      watching = needed || options.otherTaskKeepsEvents === true
    },
    bridge: (call) => options.bridge(call, emitSummary),
  })

  cleanups.push(async () => {
    await dispatcher.flush()
    await rm(dir, { recursive: true, force: true })
  })

  return {
    dispatcher,
    emitSummary,
    reports,
    eventsNeededTransitions,
    get watching() {
      return watching
    },
    get forwardedRunning() {
      return forwardedRunning
    },
  }
}

describe('SessionDispatcher remote follow-up tracking (#5985)', () => {
  it('enables bridge event forwarding before send_session and does not settle a follow-up from a stale cached ready summary', async () => {
    for (const otherTaskKeepsEvents of [false, true]) {
      let currentEndedAt = 100
      const env = await createDispatcher({
        otherTaskKeepsEvents,
        bridge: async (call, emitSummary) => {
          if (call.kind === 'create_session') {
            return { ok: true, data: makeSummary('running', currentEndedAt) }
          }
          if (call.kind === 'inspect_session') {
            return {
              ok: true,
              data: { summary: makeSummary('ready', currentEndedAt), lastReply: 'previous reply' },
            }
          }
          if (call.kind === 'send_session') {
            // Remote host emits `running` before acknowledging the send call.
            emitSummary(makeSummary('running', currentEndedAt))
            return { ok: true, data: { delivered: 'sent' } }
          }
          throw new Error(`Unexpected bridge call ${call.kind}`)
        },
      })

      await env.dispatcher.startRemoteFromTool({
        originSessionId: 'origin',
        targetHost: REMOTE_TARGET,
        targetProjectPath: null,
        targetProjectName: null,
        agentId: 'pi',
        agentName: 'Pi',
        prompt: 'First task',
        report: true,
      })
      env.emitSummary(makeSummary('ready', 100))
      await new Promise((res) => setImmediate(res))
      expect(env.reports).toHaveLength(1)
      expect(env.watching).toBe(otherTaskKeepsEvents)

      // Send a tracked follow-up within the 15s summary cache window.
      await env.dispatcher.sendRemoteFromTool({
        originSessionId: 'origin',
        targetHost: REMOTE_TARGET,
        targetSessionId: 'child',
        text: 'New task',
        now: false,
        report: true,
      })
      await new Promise((res) => setImmediate(res))

      expect(env.forwardedRunning).toBe(1)
      expect(env.reports).toHaveLength(1)
      expect(env.watching).toBe(true)

      // Completing the new turn delivers the round-2 report cleanly.
      currentEndedAt = 200
      env.emitSummary(makeSummary('ready', 200))
      await new Promise((res) => setImmediate(res))
      expect(env.reports).toHaveLength(2)
      expect(env.reports[1]).toMatchObject({
        round: 2,
        targetSessionId: 'child',
        stopReason: 'end_turn',
      })
    }
  })

  it('fences pre-send cached summaries and ignores duplicate pre-send ready summaries until the new turn runs or completes', async () => {
    const env = await createDispatcher({
      bridge: async (call) => {
        if (call.kind === 'create_session') {
          return { ok: true, data: makeSummary('running', 100) }
        }
        if (call.kind === 'inspect_session') {
          return {
            ok: true,
            data: { summary: makeSummary('ready', 100), lastReply: 'round 1 reply' },
          }
        }
        if (call.kind === 'send_session') {
          // Deliberately emit nothing before send_session ack returns.
          return { ok: true, data: { delivered: 'sent' } }
        }
        throw new Error(`Unexpected bridge call ${call.kind}`)
      },
    })

    await env.dispatcher.startRemoteFromTool({
      originSessionId: 'origin',
      targetHost: REMOTE_TARGET,
      targetProjectPath: null,
      targetProjectName: null,
      agentId: 'pi',
      agentName: 'Pi',
      prompt: 'First task',
      report: true,
    })
    env.emitSummary(makeSummary('ready', 100))
    await new Promise((res) => setImmediate(res))
    expect(env.reports).toHaveLength(1)

    await env.dispatcher.sendRemoteFromTool({
      originSessionId: 'origin',
      targetHost: REMOTE_TARGET,
      targetSessionId: 'child',
      text: 'Second task',
      now: false,
      report: true,
    })
    await new Promise((res) => setImmediate(res))

    // Neither the pre-send cache nor a duplicate stale ready summary settles the follow-up.
    expect(env.reports).toHaveLength(1)
    env.emitSummary(makeSummary('ready', 100))
    await new Promise((res) => setImmediate(res))
    expect(env.reports).toHaveLength(1)

    // A fresh turn completion settles the follow-up.
    env.emitSummary(makeSummary('ready', 200))
    await new Promise((res) => setImmediate(res))
    expect(env.reports).toHaveLength(2)
  })

  it('releases bridge event demand when send_session fails', async () => {
    const env = await createDispatcher({
      bridge: async (call) => {
        if (call.kind === 'inspect_session') {
          return { ok: true, data: { summary: makeSummary('ready', 100), lastReply: '' } }
        }
        if (call.kind === 'send_session') {
          return { ok: false, code: 'offline', message: 'Host went offline' }
        }
        throw new Error(`Unexpected bridge call ${call.kind}`)
      },
    })

    await expect(
      env.dispatcher.sendRemoteFromTool({
        originSessionId: 'origin',
        targetHost: REMOTE_TARGET,
        targetSessionId: 'child',
        text: 'Follow up',
        now: false,
        report: true,
      }),
    ).rejects.toThrow('Host went offline')

    expect(env.watching).toBe(false)
    expect(env.eventsNeededTransitions).toEqual([true, false])
  })

  it('propagates permissionMode alongside remoteStartedBy on create_session bridge calls (#6374, #6375)', async () => {
    const createCalls: Extract<HostBridgeCall, { kind: 'create_session' }>[] = []
    const env = await createDispatcher({
      bridge: async (call) => {
        if (call.kind === 'create_session') {
          createCalls.push(call)
          return { ok: true, data: makeSummary('running', 100) }
        }
        throw new Error(`Unexpected bridge call ${call.kind}`)
      },
    })

    await env.dispatcher.startRemoteFromTool({
      originSessionId: 'origin-restricted',
      targetHost: REMOTE_TARGET,
      targetProjectPath: '/srv/app',
      targetProjectName: 'app',
      agentId: 'gemini',
      agentName: 'Gemini CLI',
      prompt: 'Read only check',
      options: { mode: 'default' },
      permissionMode: 'ask',
      report: false,
    })
    await env.dispatcher.startRemoteFromTool({
      originSessionId: 'origin-full',
      targetHost: REMOTE_TARGET,
      targetProjectPath: '/srv/app',
      targetProjectName: 'app',
      agentId: 'pi',
      agentName: 'Pi',
      prompt: 'Full access Pi task',
      permissionMode: 'full-access',
      report: false,
    })

    expect(createCalls).toHaveLength(2)
    expect(createCalls[0]!.params).toMatchObject({
      agentId: 'gemini',
      options: { mode: 'default' },
      permissionMode: 'ask',
      remoteStartedBy: { hostId: 'local', hostName: 'Local', sessionId: 'origin-restricted' },
    })
    expect(createCalls[1]!.params).toMatchObject({
      agentId: 'pi',
      permissionMode: 'full-access',
      remoteStartedBy: { hostId: 'local', hostName: 'Local', sessionId: 'origin-full' },
    })
  })

  it('dispatches scratch (project: null) to Windows and preserves structured remote bridge errors (#6529)', async () => {
    const windowsTarget: HostBridgeTarget = {
      hostId: 'win-host',
      name: 'Office Windows',
      platform: 'win32',
      online: true,
      self: false,
      projects: [{ path: 'C:\\Work\\app', name: 'app' }],
      agents: [],
      load: null,
    }
    const createCalls: Extract<HostBridgeCall, { kind: 'create_session' }>[] = []
    let failWith: HostBridgeAnswer | null = null

    const env = await createDispatcher({
      bridge: async (call) => {
        if (call.kind === 'list_targets') {
          return { ok: true, data: [windowsTarget] }
        }
        if (call.kind === 'create_session') {
          createCalls.push(call)
          if (failWith) return failWith
          return {
            ok: true,
            data: {
              ...makeSummary('running', 100),
              id: 'win-scratch-1',
              agentId: 'codex',
              projectPath: 'C:\\Users\\dev\\AppData\\Roaming\\Kettu\\scratch\\s1',
              scratch: true,
            },
          }
        }
        throw new Error(`Unexpected bridge call ${call.kind}`)
      },
    })

    // Populate remoteTargetsCache so error propagation includes target host name.
    await env.dispatcher.listTargets()

    const started = await env.dispatcher.startRemoteFromTool({
      originSessionId: 'origin-mac',
      targetHost: windowsTarget,
      targetProjectPath: null,
      targetProjectName: null,
      agentId: 'codex',
      agentName: 'Codex',
      prompt: 'Inspect Windows setup',
      options: { mode: 'read-only' },
      permissionMode: 'ask',
      report: true,
    })
    expect(started.summary.id).toBe('win-scratch-1')
    expect(createCalls[0]!.params).toMatchObject({
      agentId: 'codex',
      projectPath: null,
      options: { mode: 'read-only' },
      permissionMode: 'ask',
    })

    // Remote RPC failure keeps its original PortErrorCode, message, data, and host metadata.
    failWith = {
      ok: false,
      code: 'failed',
      message: 'Codex binary could not start',
      remoteCode: 'agent_error',
      data: { error: 'ENOENT codex.exe' },
    }
    await expect(
      env.dispatcher.startRemoteFromTool({
        originSessionId: 'origin-mac',
        targetHost: windowsTarget,
        targetProjectPath: null,
        targetProjectName: null,
        agentId: 'codex',
        agentName: 'Codex',
        prompt: 'Inspect Windows setup',
        options: { mode: 'read-only' },
        permissionMode: 'ask',
        report: true,
      }),
    ).rejects.toMatchObject({
      code: 'agent_error',
      message: 'Codex binary could not start',
      data: {
        error: 'ENOENT codex.exe',
        hostId: 'win-host',
        hostName: 'Office Windows',
        remoteCode: 'agent_error',
      },
    })

    failWith = {
      ok: false,
      code: 'invalid',
      message: 'Invalid prompt payload',
      remoteCode: 'invalid_params',
    }
    await expect(
      env.dispatcher.startRemoteFromTool({
        originSessionId: 'origin-mac',
        targetHost: windowsTarget,
        targetProjectPath: null,
        targetProjectName: null,
        agentId: 'codex',
        agentName: 'Codex',
        prompt: 'Inspect Windows setup',
        options: { mode: 'read-only' },
        permissionMode: 'ask',
        report: true,
      }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      message: 'Invalid prompt payload',
      data: {
        hostId: 'win-host',
        hostName: 'Office Windows',
        remoteCode: 'invalid_params',
      },
    })
  })
})
