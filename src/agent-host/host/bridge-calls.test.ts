import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostToMain } from '@shared/host-control'
import type { HostBridgeTarget } from '@shared/host-dispatch'
import { SessionDispatcher } from '../session-dispatcher'
import { requireReachable } from '../unreachable-host'
import { stillAway } from '../bots/bot-targets'
import { BridgeCalls } from './bridge-calls'
import { mainPausedCheck } from './main-paused'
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

// An app's main process as the system reads it, before and after memory ran out.
const RUNNING = 0x1404410
const SUSPENDED = RUNNING | 0x1000

function setUp(main: { flags: number | null } = { flags: RUNNING }) {
  const sent: Extract<HostToMain, { callId: number }>[] = []
  const lateBotTargets = vi.fn()
  const lateDispatch = vi.fn(async () => {})
  const calls = new BridgeCalls({
    send: (message) => sent.push(message as (typeof sent)[number]),
    log: () => {},
    lateDispatch,
    lateBotTargets,
    lateTargets: (data, hostsOnly) => dispatcher.lateTargets(data, hostsOnly),
    mainPaused: mainPausedCheck(
      '/addon.node',
      4321,
      () => {},
      () => ({ flags: (pid) => (pid === 4321 ? main.flags : null) }),
    ),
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
  it('bounds best-effort attachment removal to five seconds', async () => {
    const { calls } = setUp()
    const cleanup = calls.callHost({ kind: 'remove_attachments', hostId: 'laptop', ids: ['one'] })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await cleanup).toMatchObject({ ok: false, remoteCode: 'timeout' })
  })

  it('allows the full attachment RPC timeout plus five seconds for the bridge', async () => {
    const { sent, calls } = setUp()
    const upload = () =>
      calls.callHost({
        kind: 'upload_attachment',
        hostId: 'laptop',
        source: { name: 'a.txt', mimeType: 'text/plain', dataBase64: 'YQ==' },
      })
    const slow = upload()
    await vi.advanceTimersByTimeAsync(120_000)
    calls.hostResult(sent[0]!.callId, { ok: true, data: { id: 'file' } })
    expect(await slow).toMatchObject({ ok: true })
    const stalled = upload()
    await vi.advanceTimersByTimeAsync(125_000)
    expect(await stalled).toMatchObject({ ok: false, remoteCode: 'timeout' })
  })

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

  it('says that macOS paused the app once its main process was suspended', async () => {
    const main: { flags: number | null } = { flags: RUNNING }
    const { sent, calls, dispatcher } = setUp(main)
    const known = dispatcher.listTargets()
    calls.hostResult(sent[0]!.callId, { ok: true, data: [LAPTOP] })
    await known

    main.flags = SUSPENDED
    const asked = dispatcher.resolveHost('Laptop')
    const work = calls.callBots({ kind: 'list_targets' })
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    const laptop = await asked
    expect(laptop).toMatchObject({ online: true, stale: true, paused: true })
    expect(() => requireReachable(laptop)).toThrow(/macOS paused Kettu/)
    const answer = await work
    expect(answer).toMatchObject({ ok: false, code: 'timeout', paused: true })
    expect(answer.ok ? '' : stillAway('Laptop', answer.message).message).toMatch(/macOS paused/)

    // It goes on, and only then stops answering for another reason.
    main.flags = RUNNING
    const again = dispatcher.resolveHost('Laptop')
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    expect(await again).toMatchObject({ stale: true })
    expect((await again).paused).toBeUndefined()
  })

  it('says it of a computer it never got to know, too', async () => {
    const { dispatcher } = setUp({ flags: SUSPENDED })
    const asked = expect(dispatcher.resolveHost('Laptop')).rejects.toThrow(/macOS paused Kettu/)
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    await asked
  })

  it('answers as before where the flags cannot be read', async () => {
    const load = vi.fn((): never => {
      throw new Error('no addon')
    })
    const log = vi.fn()
    const check = mainPausedCheck('/addon.node', 4321, log, load)
    expect([check(), check()]).toEqual([false, false])
    expect(load).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
    expect(mainPausedCheck(null, 4321, log, load)()).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)

    const { calls } = setUp({ flags: null })
    const listing = calls.callBots({ kind: 'list_targets' })
    await vi.advanceTimersByTimeAsync(HOST_BRIDGE_DISCOVERY_TIMEOUT_MS)
    expect(await listing).toEqual({
      ok: false,
      code: 'timeout',
      message: 'Remote Bot bridge timed out after 10000 ms (list_targets).',
    })
  })

  it('answers what still waits when the host stops', async () => {
    const { calls } = setUp()
    const listing = calls.callHost({ kind: 'list_targets' })
    calls.stop()
    expect(await listing).toMatchObject({ ok: false, code: 'offline' })
  })
})
