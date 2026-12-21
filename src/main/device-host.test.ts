import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceHostToMain, MainToDeviceHost } from '@shared/host-control'
import type { UtilityHostConfig, UtilityHostExitReason, UtilityHostState } from './utility-host'

const mocks = vi.hoisted(() => {
  class FakeMessagePortMain {
    peer: FakeMessagePortMain | null = null
    closed = false
    close(): void {
      this.closed = true
    }
  }

  class FakeMessageChannelMain {
    readonly port1 = new FakeMessagePortMain()
    readonly port2 = new FakeMessagePortMain()
    constructor() {
      this.port1.peer = this.port2
      this.port2.peer = this.port1
    }
  }

  class FakeUtilityHost {
    readonly posted: MainToDeviceHost[] = []
    state: UtilityHostState = 'idle'
    init: MainToDeviceHost | null = null
    inits: MainToDeviceHost[] = []

    constructor(readonly config: UtilityHostConfig<MainToDeviceHost, DeviceHostToMain>) {
      instances.push(this)
    }

    touch(): void {}

    start(): void {
      if (this.state === 'starting' || this.state === 'ready') return
      this.state = 'starting'
      this.init = this.config.initMessage()
      this.inits.push(this.init)
    }

    becomeReady(): void {
      this.state = 'ready'
      this.config.onReady?.()
    }

    exit(clean: boolean, reason: UtilityHostExitReason): void {
      this.state = reason === 'idle' ? 'idle' : reason === 'shutdown' ? 'stopped' : 'waiting'
      this.config.onExit?.(clean, reason)
    }

    post(message: MainToDeviceHost): boolean {
      if (this.state !== 'starting' && this.state !== 'ready') return false
      this.posted.push(message)
      return true
    }

    emit(message: DeviceHostToMain): void {
      this.config.onMessage(message)
    }

    history() {
      return []
    }

    connect(): void {}
    revoke(): void {}
    restart(): void {}
    stop(): Promise<void> {
      this.state = 'stopped'
      return Promise.resolve()
    }
  }

  const instances: FakeUtilityHost[] = []
  return { FakeMessageChannelMain, FakeUtilityHost, instances }
})

vi.mock('./utility-host', () => ({
  UtilityHost: mocks.FakeUtilityHost,
}))

vi.mock('../device-host/index?modulePath', () => ({
  default: '/mock/device-host.cjs',
}))

vi.mock('electron', () => ({
  MessageChannelMain: mocks.FakeMessageChannelMain,
  app: { isPackaged: false, getPath: () => '/tmp/kettu-test', getVersion: () => '0.1.0' },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
}))

import { DeviceHost } from './device-host'

describe('DeviceHost offline sessions-ended buffering and startup reconcile (#6621)', () => {
  beforeEach(() => {
    mocks.instances.length = 0
  })

  it('buffers sessions-ended while idle or after idle-exit and delivers them in init on next start', async () => {
    const deviceHost = new DeviceHost({ allowDevices: () => true })
    const host = mocks.instances[0]!

    // Host has not started yet (idle); archiving a session must buffer instead of dropping.
    deviceHost.endSessions(['s-archived-offline'])
    expect(host.posted).toEqual([])

    // Calling list spawns the host and passes buffered endedSessionIds in init.
    const listPromise = deviceHost.call({ kind: 'list', sessionId: 's-cur' })
    expect(host.init).toMatchObject({
      type: 'device-host:init',
      endedSessionIds: ['s-archived-offline'],
    })
    host.becomeReady()
    const callMsg = host.posted.find(
      (m): m is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
        m.type === 'device-host:call',
    )!
    host.emit({
      type: 'device-host:answer',
      callId: callMsg.callId,
      answer: { result: { text: '' } },
    })
    await listPromise

    // Host goes idle and exits; another session archives while offline.
    host.exit(true, 'idle')
    deviceHost.endSessions(['s-archived-after-idle'])

    // Next start carries only the new buffered ended session (not the already-delivered one).
    const secondList = deviceHost.call({ kind: 'list', sessionId: 's-cur' })
    expect(host.init).toMatchObject({
      type: 'device-host:init',
      endedSessionIds: ['s-archived-after-idle'],
    })
    host.becomeReady()
    const secondCall = host.posted
      .filter(
        (m): m is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
          m.type === 'device-host:call',
      )
      .at(-1)!
    host.emit({
      type: 'device-host:answer',
      callId: secondCall.callId,
      answer: { result: { text: '' } },
    })
    await secondList
  })

  it('preserves sessions-ended across a crash during starting and delivers them on respawn', () => {
    const deviceHost = new DeviceHost({ allowDevices: () => true })
    const host = mocks.instances[0]!

    deviceHost.endSessions(['s-before-start'])
    void deviceHost.call({ kind: 'list', sessionId: 's-cur' })
    // Another session ends while device-host is still starting; posted in FIFO and retained until ready.
    deviceHost.endSessions(['s-during-start'])
    expect(host.posted).toContainEqual({
      type: 'device-host:sessions-ended',
      sessionIds: ['s-during-start'],
    })

    // Crash before ready: both sessions must survive into the respawn initMessage.
    host.exit(false, 'crash')
    host.state = 'idle'
    void deviceHost.call({ kind: 'list', sessionId: 's-cur' })
    expect(host.init).toMatchObject({
      type: 'device-host:init',
      endedSessionIds: ['s-before-start', 's-during-start'],
    })
  })

  it('defers startup lease reconcile when agent-host is not yet ready and flushes once ready', async () => {
    let agentReady = false
    const reconcileLeases = vi.fn(async (sessionIds: string[]) =>
      agentReady ? sessionIds.filter((id) => id === 's-orphan') : null,
    )
    const deviceHost = new DeviceHost({
      allowDevices: () => true,
      reconcileLeases,
    })
    const host = mocks.instances[0]!

    void deviceHost.call({ kind: 'list', sessionId: 's-cur' })
    expect(host.init).toMatchObject({
      type: 'device-host:init',
      reconcileLeases: true,
    })
    host.becomeReady()

    host.emit({
      type: 'device-host:reconcile-leases',
      requestId: 7,
      sessionIds: ['s-orphan', 's-live'],
    })
    await vi.waitFor(() => expect(reconcileLeases).toHaveBeenCalledTimes(1))
    expect(host.posted.filter((m) => m.type === 'device-host:reconcile-leases-result')).toEqual([])

    // Once agent-host reports ready, main flushes the deferred reconcile and delivers the result.
    agentReady = true
    deviceHost.flushDeferredReconcile()
    await vi.waitFor(() =>
      expect(host.posted).toContainEqual({
        type: 'device-host:reconcile-leases-result',
        requestId: 7,
        endedSessionIds: ['s-orphan'],
      }),
    )
  })

  it('transfers activeAgentLeases tracking when device_open reclaims a lease from an idle session', async () => {
    const deviceHost = new DeviceHost({ allowDevices: () => true })
    const host = mocks.instances[0]!

    const open1 = deviceHost.call({
      kind: 'open',
      sessionId: 's-old',
      agentName: 'Agent',
      deviceId: 'android:emulator-5554',
    })
    host.becomeReady()
    const call1 = host.posted.find(
      (m): m is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
        m.type === 'device-host:call',
    )!
    host.emit({
      type: 'device-host:answer',
      callId: call1.callId,
      answer: { result: { text: 'Opened', value: { device: { id: 'android:emulator-5554' } } } },
    })
    await open1
    expect(host.config.isIdle?.()).toBe(false)

    // s-new reclaims android:emulator-5554 from s-old.
    const open2 = deviceHost.call({
      kind: 'open',
      sessionId: 's-new',
      agentName: 'Agent',
      deviceId: 'android:emulator-5554',
      reclaimFrom: { sessionId: 's-old', reason: 'idle_virtual' },
    })
    const call2 = host.posted
      .filter(
        (m): m is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
          m.type === 'device-host:call',
      )
      .at(-1)!
    host.emit({
      type: 'device-host:answer',
      callId: call2.callId,
      answer: {
        result: {
          text: 'Opened',
          value: {
            device: { id: 'android:emulator-5554' },
            reclaimedFrom: 's-old',
            reclaimReason: 'idle_virtual',
          },
        },
      },
    })
    await open2

    // Once s-new closes the device, no stale s-old entry remains to block idle shutdown.
    const close2 = deviceHost.call({
      kind: 'close',
      sessionId: 's-new',
      deviceId: 'android:emulator-5554',
      shutdown: false,
    })
    const call3 = host.posted
      .filter(
        (m): m is Extract<MainToDeviceHost, { type: 'device-host:call' }> =>
          m.type === 'device-host:call',
      )
      .at(-1)!
    host.emit({
      type: 'device-host:answer',
      callId: call3.callId,
      answer: { result: { text: 'Closed.' } },
    })
    await close2
    expect(host.config.isIdle?.()).toBe(true)
  })
})
