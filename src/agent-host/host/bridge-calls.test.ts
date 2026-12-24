import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { SessionDispatcher } from '../session-dispatcher'
import { BridgeCalls } from './bridge-calls'
import { HOST_BRIDGE_DISCOVERY_TIMEOUT_MS } from './timings'

const LAPTOP: HostBridgeTarget = {
  hostId: 'laptop',
  name: 'Laptop',
  platform: 'darwin',
  online: true,
  self: false,
  projects: [{ path: '/work/app', name: 'app' }],
  agents: [],
  load: null,
}

function setUp() {
  const sent: Extract<HostToMain, { callId: number }>[] = []
  const lateBotTargets = vi.fn()
  const lateDispatch = vi.fn(async () => {})
  const calls = new BridgeCalls({
    send: (message) => sent.push(message as (typeof sent)[number]),
    log: () => {},
    lateDispatch,
    lateBotTargets,
    lateTargets: (data, hostsOnly) => dispatcher.lateTargets(data, hostsOnly),
  })
  const dispatcher: SessionDispatcher = new SessionDispatcher({
    userDataPath: '/nowhere',
    platform: 'linux',
    hostId: () => 'local',
    hostName: () => 'Local',
    projects: () => [],
    agents: () => [],
    localWorkingSessions: () => 0,
    sessionTitle: () => 'Origin',
    recordDelegation: async () => ({ entryId: 'e1' }),
    deliverRemoteReport: async () => {},
    createLocalSession: async () => {
      throw new Error('unexpected local session')
    },
    log: () => {},
    bridge: (call) => calls.callHost(call),
  })
  return { sent, calls, dispatcher, lateBotTargets, lateDispatch }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('BridgeCalls', () => {
  it('takes a list that comes after its limit, so computers read right at once', async () => {
    const { sent, calls, dispatcher } = setUp()
    const listing = dispatcher.listTargets()
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    expect(await listing).toHaveLength(1)
    expect(dispatcher.targetsUnanswered).toBe(true)

    calls.hostResult(sent[0]!.callId, { ok: true, data: [LAPTOP] })
    expect(dispatcher.targetsUnanswered).toBe(false)
    // The next question goes unanswered again: what the late answer told is still known.
    const again = dispatcher.resolveHost('Laptop')
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    expect(await again).toMatchObject({ hostId: 'laptop', online: true, stale: true })
  })

  it('drops a late list once a newer one was answered', async () => {
    const { sent, calls, lateBotTargets } = setUp()
    const first = calls.callBots({ kind: 'list_targets' })
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    expect(await first).toMatchObject({ ok: false, code: 'timeout' })
    const second = calls.callBots({ kind: 'list_targets' })
    calls.botResult(sent[1]!.callId, { ok: true, data: ['new'] })
    expect(await second).toEqual({ ok: true, data: ['new'] })
    calls.botResult(sent[0]!.callId, { ok: true, data: ['old'] })
    expect(lateBotTargets).not.toHaveBeenCalled()
  })

  it('answers what still waits when the host stops', async () => {
    const { calls } = setUp()
    const listing = calls.callHost({ kind: 'list_targets' })
    calls.stop()
    expect(await listing).toMatchObject({ ok: false, code: 'offline' })
  })
})
