import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionSummary } from '@shared/agent-host'
import type { HostBridgeAnswer, HostBridgeCall, RemoteSessionInspect } from '@shared/host-dispatch'
import { TaskEngine, type TaskEngineDeps } from './engine'
import { emptyWorkflowsFile, WorkflowLibrary } from './library'
import { taskRecordOf, type TaskRecord } from './model'
import type { WorkflowAgent } from './picks'

const HOST = 'host-mini'
const SELF_HOST = 'host-local'
const dirs: string[] = []
const engines: TaskEngine[] = []

afterEach(() => {
  for (const engine of engines.splice(0).reverse()) engine.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const REMOTE_FLOW = `format: 2
name: Remote Flow
steps:
  - id: work
    name: Work
    prompt: Do work on remote host.
    next: done
    options:
      host: mac-mini
      project: /remote/repo
`

const REMOTE_BREAKER_FLOW = `format: 2
name: Remote Breaker Flow
limits:
  max_minutes: 1
steps:
  - id: work
    name: Work
    prompt: Do work on remote host.
    next: done
    options:
      host: mac-mini
      project: /remote/repo
`

const AGENT: WorkflowAgent = {
  id: 'claude-code',
  name: 'Claude Code',
  harness: 'claude-code',
  disabled: false,
  missing: false,
  account: { kind: 'account', label: 'Plan' },
  apiKey: false,
  kettu: true,
  models: [{ value: 'opus', name: 'opus', note: null, efforts: [] }],
  efforts: null,
  limits: () => [],
  skills: new Set(),
  mcp: new Set(),
}

async function createRemoteHarness(options: {
  workflow?: string
  stored?: TaskRecord[]
  now?: () => number
  stopRetryDelaysMs?: readonly number[]
  onRemoteCall: (call: HostBridgeCall) => Promise<HostBridgeAnswer> | HostBridgeAnswer
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-remote-stops-'))
  dirs.push(dir)
  const data = emptyWorkflowsFile()
  const library = new WorkflowLibrary({
    dir,
    file: { load: async () => data, save: () => {}, flush: async () => {} },
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log: () => {},
  })
  await library.load()
  const entry = await library.add({
    kind: 'file',
    name: 'remote.yaml',
    text: options.workflow ?? REMOTE_FLOW,
  })
  await library.approve(entry.id, entry.hash)

  const store = new Map<string, TaskRecord>(
    (options.stored ?? []).map((t) => [t.id, structuredClone(t)]),
  )
  const logs: { level: 'info' | 'warn' | 'error'; message: string }[] = []
  const eventsNeeded: boolean[] = []

  const deps: TaskEngineDeps = {
    store: {
      put: async (task) => {
        store.set(task.id, structuredClone(task))
        return null
      },
      all: async () => [...store.values()].map((t) => structuredClone(t)),
      remove: async (taskId) => {
        store.delete(taskId)
        return null
      },
    },
    library,
    sessions: {
      createStep: async () => ({ id: 'local-1' }) as SessionSummary,
      send: async () => {},
      cancel: async () => {},
      withdrawPending: () => {},
      delete: async () => {},
      has: () => false,
    },
    worktrees: null,
    titleTask: async () => null,
    git: {
      isRepo: async () => false,
      head: async () => null,
      uncommitted: async () => [],
      merging: async () => false,
      conflicts: async () => [],
      merge: async () => ({ merged: true, conflicts: [], error: null }),
      abortMerge: async () => {},
      contains: async () => false,
      snapshot: async () => '',
      changedSince: async () => [],
    },
    documents: {
      written: async () => ({ ok: false, why: 'not_found' }),
      openComments: async () => [],
    },
    resolveProject: async (p) => p,
    agents: () => [AGENT],
    defaultStepAgent: () => ({ mode: 'session' }),
    optionsOf: () => ({}),
    pickOf: (agentId) => ({ agentId, model: 'opus', effort: null }),
    events: { changed: () => {}, removed: () => {}, attention: () => {} },
    remote: {
      selfHostId: () => SELF_HOST,
      selfHostName: () => 'Local Mac',
      call: async (call) => options.onRemoteCall(call),
      onEventsNeeded: (needed) => {
        eventsNeeded.push(needed)
      },
      ...(options.stopRetryDelaysMs ? { stopRetryDelaysMs: options.stopRetryDelaysMs } : {}),
    },
    log: (level, message) => {
      logs.push({ level, message })
    },
    ...(options.now ? { now: options.now } : {}),
  }

  const engine = new TaskEngine(deps)
  engines.push(engine)
  await engine.load()
  const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return { engine, workflowId: entry.id, store, logs, eventsNeeded, settle }
}

function targetAnswer(online = true): HostBridgeAnswer {
  return {
    ok: true,
    data: [
      {
        hostId: HOST,
        name: 'mac-mini',
        platform: 'darwin',
        online,
        self: false,
        projects: [{ path: '/remote/repo', name: 'repo' }],
        agents: [
          {
            id: 'claude-code',
            name: 'Claude Code',
            harnessId: 'claude-code',
            harnessName: 'Claude Code',
            ready: true,
            status: 'ready',
            mcp: true,
          },
        ],
        load: null,
      },
    ],
  }
}

function inspectAnswer(
  sessionId: string,
  extra: Partial<RemoteSessionInspect> & {
    summaryExtra?: Partial<RemoteSessionInspect['summary']>
  } = {},
): HostBridgeAnswer {
  const { summaryExtra, ...rest } = extra
  return {
    ok: true,
    data: {
      summary: {
        id: sessionId,
        status: 'running',
        permissionCount: 0,
        projectPath: '/remote/repo',
        bot: null,
        routine: null,
        lastTurn: null,
        ...summaryExtra,
      },
      lastReply: null,
      mode: null,
      choices: { model: null, effort: null },
      held: false,
      ...rest,
    },
  }
}

describe('deferred remote stop retry on reconnect and restart (#11114)', () => {
  it('records failed offline stops, keeps remote events active, retries on host_online, and persists across restart', async () => {
    let online = true
    const stops: string[] = []
    let taskOriginId = ''

    const handleCall = (call: HostBridgeCall): HostBridgeAnswer => {
      if (call.kind === 'list_targets') return targetAnswer(online)
      if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
      if (call.kind === 'create_session') {
        taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
        return {
          ok: true,
          data: { id: 'remote-s1', status: 'running', projectPath: '/remote/repo' },
        }
      }
      if (call.kind === 'inspect_session') {
        if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
        return inspectAnswer(call.sessionId, {
          remoteStartedBy: { hostId: SELF_HOST, hostName: 'Local Mac', sessionId: taskOriginId },
        })
      }
      if (call.kind === 'stop_session') {
        stops.push(call.sessionId)
        if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
        return { ok: true, data: { stopped: true } }
      }
      return { ok: true, data: null }
    }

    const h = await createRemoteHarness({ onRemoteCall: handleCall })
    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: h.workflowId,
      text: 'Run remote work',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.settle()
    expect(h.engine.get(task.id).rounds[0]).toMatchObject({
      state: 'working',
      hostId: HOST,
      sessionId: 'remote-s1',
    })

    // Host goes offline, then user cancels task.
    online = false
    await h.engine.cancel(task.id)
    await h.settle()

    const cancelled = h.engine.get(task.id)
    expect(cancelled.status).toBe('cancelled')
    expect(stops).toEqual(['remote-s1'])
    expect(cancelled.pendingRemoteStops).toEqual([
      expect.objectContaining({
        hostId: HOST,
        hostName: 'mac-mini',
        sessionId: 'remote-s1',
        stepId: 'work',
      }),
    ])
    expect(h.logs.some((l) => l.level === 'warn' && l.message.includes('remote-s1'))).toBe(true)
    expect(h.eventsNeeded.at(-1)).toBe(true)

    // Persisted record round-trips pendingRemoteStops through taskRecordOf across restart.
    const saved = h.store.get(task.id)!
    const parsed = taskRecordOf(structuredClone(saved))
    expect(parsed?.pendingRemoteStops).toHaveLength(1)

    // Restart while STILL offline -> stays pending and retries when host_online arrives.
    const restarted = await createRemoteHarness({
      stored: [parsed!],
      onRemoteCall: handleCall,
    })
    await restarted.settle()
    expect(restarted.engine.get(task.id).pendingRemoteStops).toHaveLength(1)
    expect(restarted.eventsNeeded.at(-1)).toBe(true)

    // Paired computer reconnects -> verifies ownership and retries stop_session.
    online = true
    restarted.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
    await restarted.settle()

    expect(stops.filter((id) => id === 'remote-s1').length).toBeGreaterThanOrEqual(2)
    expect(restarted.engine.get(task.id).pendingRemoteStops).toBeUndefined()
    expect(restarted.eventsNeeded.at(-1)).toBe(false)

    // Restart when host is ALREADY online -> flushes pending stop automatically on startup.
    const bootStopsBefore = stops.length
    const restartedOnline = await createRemoteHarness({
      stored: [parsed!],
      onRemoteCall: handleCall,
    })
    await restartedOnline.settle()
    expect(stops.length).toBe(bootStopsBefore + 1)
    expect(restartedOnline.engine.get(task.id).pendingRemoteStops).toBeUndefined()
  })

  it('refuses to send deferred stop_session when remote ownership changed or session was reused locally', async () => {
    let online = true
    let remoteOwnerSessionId = ''
    let stopCallsAfterOffline = 0
    let offlinePhase = false

    const h = await createRemoteHarness({
      onRemoteCall: (call) => {
        if (call.kind === 'list_targets') return targetAnswer(online)
        if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
        if (call.kind === 'create_session') {
          remoteOwnerSessionId = call.params.remoteStartedBy?.sessionId ?? ''
          return {
            ok: true,
            data: { id: 'remote-s2', status: 'running', projectPath: '/remote/repo' },
          }
        }
        if (call.kind === 'inspect_session') {
          if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
          // Simulate that the remote session now belongs to a DIFFERENT task/origin.
          return inspectAnswer(call.sessionId, {
            remoteStartedBy: {
              hostId: SELF_HOST,
              hostName: 'Local Mac',
              sessionId: 'different-task-id',
            },
          })
        }
        if (call.kind === 'stop_session') {
          if (offlinePhase) stopCallsAfterOffline++
          if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
          return { ok: true, data: { stopped: true } }
        }
        return { ok: true, data: null }
      },
    })

    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: h.workflowId,
      text: 'Guard ownership before deferred stop',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.settle()
    expect(remoteOwnerSessionId).toBe(task.id)

    online = false
    await h.engine.cancel(task.id)
    await h.settle()
    expect(h.engine.get(task.id).pendingRemoteStops).toHaveLength(1)

    // Reconnect: inspect_session reports a different task owns this session -> must NOT stop it.
    offlinePhase = true
    online = true
    h.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
    await h.settle()

    expect(stopCallsAfterOffline).toBe(0)
    expect(h.engine.get(task.id).pendingRemoteStops).toBeUndefined()
  })

  it('records pending stop on circuit breaker pause while offline and drops it if resumed before reconnect', async () => {
    let clock = 1_000
    let online = true
    const stopCalls: string[] = []
    let taskOriginId = ''

    const h = await createRemoteHarness({
      workflow: REMOTE_BREAKER_FLOW,
      now: () => clock,
      onRemoteCall: (call) => {
        if (call.kind === 'list_targets') return targetAnswer(online)
        if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
        if (call.kind === 'create_session') {
          taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
          return {
            ok: true,
            data: { id: 'remote-cb', status: 'running', projectPath: '/remote/repo' },
          }
        }
        if (call.kind === 'inspect_session') {
          if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
          return inspectAnswer(call.sessionId, {
            remoteStartedBy: { hostId: SELF_HOST, hostName: 'Local Mac', sessionId: taskOriginId },
          })
        }
        if (call.kind === 'stop_session') {
          stopCalls.push(call.sessionId)
          if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
          return { ok: true, data: { stopped: true } }
        }
        if (call.kind === 'send_session') {
          return { ok: true, data: { delivered: 'sent' } }
        }
        return { ok: true, data: null }
      },
    })

    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: h.workflowId,
      text: 'Breaker pause offline',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.settle()

    // Trip duration breaker while remote host is offline -> records pending stop.
    online = false
    clock += 120_000
    h.engine.checkCircuitBreakers()
    await h.settle()
    expect(h.engine.get(task.id).pendingRemoteStops).toHaveLength(1)
    expect(stopCalls).toEqual(['remote-cb'])

    // User extends circuit breaker before reconnect -> resumes round, so stale stop must be cleared
    // and NOT sent when host_online arrives!
    await h.engine.extendCircuitBreaker(task.id, { addDurationMinutes: 10 })
    await h.settle()
    expect(h.engine.get(task.id).pendingRemoteStops).toBeUndefined()

    online = true
    h.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
    await h.settle()
    expect(stopCalls).toEqual(['remote-cb'])
  })

  it('retries connected-but-failing stops on a backoff schedule and falls back to host_online once exhausted', async () => {
    let taskOriginId = ''
    let stopAttempts = 0
    let failUntil = 3 // 1st: initial timeout; 2nd: retry 1 failed; 3rd: retry 2 succeeds
    const retryTimestamps: number[] = []

    const h = await createRemoteHarness({
      stopRetryDelaysMs: [25, 40, 80],
      onRemoteCall: (call) => {
        if (call.kind === 'list_targets') return targetAnswer(true)
        if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
        if (call.kind === 'create_session') {
          taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
          return {
            ok: true,
            data: {
              id: 'remote-timeout',
              status: 'running',
              projectPath: '/remote/repo',
              turnStartedAt: 5_000,
              userTurnAt: null,
            },
          }
        }
        if (call.kind === 'inspect_session') {
          return inspectAnswer(call.sessionId, {
            remoteStartedBy: { hostId: SELF_HOST, hostName: 'Local Mac', sessionId: taskOriginId },
            summaryExtra: { status: 'running', turnStartedAt: 5_000, userTurnAt: null },
          })
        }
        if (call.kind === 'stop_session') {
          stopAttempts++
          retryTimestamps.push(Date.now())
          if (stopAttempts === 1) {
            return {
              ok: false,
              code: 'offline',
              remoteCode: 'timeout',
              message: 'Timed out after 15000 ms.',
            }
          }
          if (stopAttempts < failUntil) {
            return { ok: false, code: 'failed', message: 'Temporary remote error' }
          }
          return { ok: true, data: { stopped: true } }
        }
        return { ok: true, data: null }
      },
    })

    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: h.workflowId,
      text: 'Connected timeout retry',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.settle()

    // Cancel while connected -> initial stop times out -> marked reason: 'failed' (not 'offline').
    await h.engine.cancel(task.id)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopAttempts).toBe(1)
    expect(h.engine.get(task.id).pendingRemoteStops).toEqual([
      expect.objectContaining({
        sessionId: 'remote-timeout',
        reason: 'failed',
        turnStartedAt: 5_000,
      }),
    ])

    // Without any host_online event, backoff timers retry (25ms -> failed, 40ms -> ok) and clear it.
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(stopAttempts).toBe(3)
    expect(retryTimestamps[1]! - retryTimestamps[0]!).toBeGreaterThanOrEqual(15)
    expect(retryTimestamps[2]! - retryTimestamps[1]!).toBeGreaterThanOrEqual(25)
    expect(h.engine.get(task.id).pendingRemoteStops).toBeUndefined()

    // Exhausted backoff schedule stops polling until host_online arrives.
    stopAttempts = 0
    failUntil = 100
    const exhausted = await createRemoteHarness({
      stopRetryDelaysMs: [15, 20],
      onRemoteCall: (call) => {
        if (call.kind === 'list_targets') return targetAnswer(true)
        if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
        if (call.kind === 'create_session') {
          taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
          return {
            ok: true,
            data: {
              id: 'remote-exhaust',
              status: 'running',
              projectPath: '/remote/repo',
              turnStartedAt: 6_000,
              userTurnAt: null,
            },
          }
        }
        if (call.kind === 'inspect_session') {
          return inspectAnswer(call.sessionId, {
            remoteStartedBy: { hostId: SELF_HOST, hostName: 'Local Mac', sessionId: taskOriginId },
            summaryExtra: { status: 'running', turnStartedAt: 6_000, userTurnAt: null },
          })
        }
        if (call.kind === 'stop_session') {
          stopAttempts++
          if (stopAttempts < failUntil) {
            return { ok: false, code: 'failed', message: 'Still busy' }
          }
          return { ok: true, data: { stopped: true } }
        }
        return { ok: true, data: null }
      },
    })
    const task2 = await exhausted.engine.start({
      projectPath: '/local/repo',
      workflowId: exhausted.workflowId,
      text: 'Exhaust backoff then flush on host_online',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await exhausted.settle()
    await exhausted.engine.cancel(task2.id)
    await new Promise((resolve) => setTimeout(resolve, 120))
    // 1 initial attempt + 2 timed retries = 3 total, then stops polling.
    expect(stopAttempts).toBe(3)
    expect(exhausted.engine.get(task2.id).pendingRemoteStops?.[0]?.reason).toBe('failed')

    failUntil = 1
    exhausted.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
    await exhausted.settle()
    expect(stopAttempts).toBe(4)
    expect(exhausted.engine.get(task2.id).pendingRemoteStops).toBeUndefined()
  })

  it('cancels timed retry timers on close() so no retries run after shutdown', async () => {
    let taskOriginId = ''
    let inspectCalls = 0
    let stopCalls = 0

    const h = await createRemoteHarness({
      stopRetryDelaysMs: [25, 35, 50],
      onRemoteCall: (call) => {
        if (call.kind === 'list_targets') return targetAnswer(true)
        if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
        if (call.kind === 'create_session') {
          taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
          return {
            ok: true,
            data: { id: 'remote-close', status: 'running', projectPath: '/remote/repo' },
          }
        }
        if (call.kind === 'inspect_session') {
          inspectCalls++
          return inspectAnswer(call.sessionId, {
            remoteStartedBy: { hostId: SELF_HOST, hostName: 'Local Mac', sessionId: taskOriginId },
          })
        }
        if (call.kind === 'stop_session') {
          stopCalls++
          return { ok: false, code: 'offline', remoteCode: 'timeout', message: 'Timed out' }
        }
        return { ok: true, data: null }
      },
    })

    const task = await h.engine.start({
      projectPath: '/local/repo',
      workflowId: h.workflowId,
      text: 'Cancel retries on close',
      agentId: 'claude-code',
      options: { model: 'opus' },
    })
    await h.settle()

    await h.engine.cancel(task.id)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stopCalls).toBe(1)
    expect(inspectCalls).toBe(0)

    h.engine.close()
    await new Promise((resolve) => setTimeout(resolve, 140))
    expect(stopCalls).toBe(1)
    expect(inspectCalls).toBe(0)
  })

  it('drops deferred stop without interrupting a user-started new turn or an idle session even with clock skew', async () => {
    // Coordinator clock is 10 hours AHEAD of the paired computer's clock.
    const localNow = 1_700_000_000_000
    const remoteClock = localNow - 10 * 3_600_000

    for (const scenario of [
      'known-turn-user-followup',
      'unseen-turn-user-followup',
      'idle',
    ] as const) {
      let online = true
      let taskOriginId = ''
      let stopsAfterCancel = 0
      let cancelled = false

      const h = await createRemoteHarness({
        now: () => localNow,
        onRemoteCall: (call) => {
          if (call.kind === 'list_targets') return targetAnswer(online)
          if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
          if (call.kind === 'create_session') {
            taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
            return {
              ok: true,
              data: {
                id: `remote-${scenario}`,
                status: scenario === 'unseen-turn-user-followup' ? 'starting' : 'running',
                projectPath: '/remote/repo',
                turnStartedAt:
                  scenario === 'unseen-turn-user-followup' ? null : remoteClock + 1_000,
                userTurnAt: null,
              },
            }
          }
          if (call.kind === 'inspect_session') {
            if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
            if (scenario === 'idle') {
              return inspectAnswer(call.sessionId, {
                remoteStartedBy: {
                  hostId: SELF_HOST,
                  hostName: 'Local Mac',
                  sessionId: taskOriginId,
                },
                summaryExtra: {
                  status: 'ready',
                  turnStartedAt: null,
                  lastTurn: { endedAt: remoteClock + 2_000, reason: 'end_turn' },
                  stillRunning: null,
                },
              })
            }
            // Step's turn ended, then the user sent their own prompt on the paired computer
            // (still 10 hours earlier than coordinator's local `since`!).
            return inspectAnswer(call.sessionId, {
              remoteStartedBy: {
                hostId: SELF_HOST,
                hostName: 'Local Mac',
                sessionId: taskOriginId,
              },
              summaryExtra: {
                status: 'running',
                turnStartedAt: remoteClock + 5_000,
                userTurnAt: remoteClock + 5_000,
              },
            })
          }
          if (call.kind === 'stop_session') {
            if (cancelled) stopsAfterCancel++
            if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
            return { ok: true, data: { stopped: true } }
          }
          return { ok: true, data: null }
        },
      })

      const task = await h.engine.start({
        projectPath: '/local/repo',
        workflowId: h.workflowId,
        text: `Do not interrupt (${scenario})`,
        agentId: 'claude-code',
        options: { model: 'opus' },
      })
      await h.settle()

      online = false
      await h.engine.cancel(task.id)
      await h.settle()
      expect(h.engine.get(task.id).pendingRemoteStops).toHaveLength(1)

      cancelled = true
      online = true
      h.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
      await h.settle()

      expect(stopsAfterCancel).toBe(0)
      expect(h.engine.get(task.id).pendingRemoteStops).toBeUndefined()
    }
  })

  it('still stops when the original step turn is still running (modern and older remote hosts)', async () => {
    const localNow = 1_700_000_000_000
    const remoteClock = localNow + 10 * 3_600_000 // Paired computer clock 10 hours ahead

    for (const mode of ['modern-same-turn', 'legacy-host'] as const) {
      let online = true
      let taskOriginId = ''
      let stopsOnReconnect = 0
      let reconnecting = false

      const h = await createRemoteHarness({
        now: () => localNow,
        onRemoteCall: (call) => {
          if (call.kind === 'list_targets') return targetAnswer(online)
          if (call.kind === 'list_agents') return { ok: true, data: { agents: [], roles: [] } }
          if (call.kind === 'create_session') {
            taskOriginId = call.params.remoteStartedBy?.sessionId ?? ''
            return {
              ok: true,
              data: {
                id: `remote-${mode}`,
                status: 'running',
                projectPath: '/remote/repo',
                ...(mode === 'modern-same-turn'
                  ? { turnStartedAt: remoteClock + 1_000, userTurnAt: remoteClock + 900 }
                  : {}),
              },
            }
          }
          if (call.kind === 'inspect_session') {
            if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
            if (mode === 'legacy-host') {
              // Older host omits remoteStartedBy, turnStartedAt, and userTurnAt.
              return inspectAnswer(call.sessionId, {
                summaryExtra: { status: 'running' },
              })
            }
            return inspectAnswer(call.sessionId, {
              remoteStartedBy: {
                hostId: SELF_HOST,
                hostName: 'Local Mac',
                sessionId: taskOriginId,
              },
              summaryExtra: {
                status: 'running',
                turnStartedAt: remoteClock + 1_000,
                userTurnAt: remoteClock + 900,
              },
            })
          }
          if (call.kind === 'stop_session') {
            if (reconnecting) stopsOnReconnect++
            if (!online) return { ok: false, code: 'offline', message: 'Host offline' }
            return { ok: true, data: { stopped: true } }
          }
          return { ok: true, data: null }
        },
      })

      const task = await h.engine.start({
        projectPath: '/local/repo',
        workflowId: h.workflowId,
        text: `Stop original turn (${mode})`,
        agentId: 'claude-code',
        options: { model: 'opus' },
      })
      await h.settle()

      online = false
      await h.engine.cancel(task.id)
      await h.settle()
      expect(h.engine.get(task.id).pendingRemoteStops).toHaveLength(1)

      reconnecting = true
      online = true
      h.engine.onRemoteEvent({ kind: 'host_online', hostId: HOST, hostName: 'mac-mini' })
      await h.settle()

      expect(stopsOnReconnect).toBe(1)
      expect(h.engine.get(task.id).pendingRemoteStops).toBeUndefined()
    }
  })
})
