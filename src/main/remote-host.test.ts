import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MainToRemoteHost, RemoteHostToMain } from '@shared/host-control'
import { deviceId } from '@shared/remote/device'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import type { ClientRelayNodes, HostStatus } from '@shared/remote/hosts'
import { importKeyPair } from '@shared/remote/noise'
import type { UtilityHostConfig } from './utility-host'

const fakeHosts = vi.hoisted(() => ({
  instances: [] as FakeUtilityHost[],
  onStart: null as ((host: FakeUtilityHost) => void) | null,
}))

class FakeMessagePortMain {
  peer: FakeMessagePortMain | null = null
  readonly received: unknown[] = []
  closed = false

  postMessage(message: unknown): void {
    if (this.closed || !this.peer || this.peer.closed) return
    this.peer.received.push(message)
  }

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
  readonly posted: MainToRemoteHost[] = []
  readonly postedTransfers: unknown[][] = []
  readonly stops: (MainToRemoteHost | undefined)[] = []
  state: 'idle' | 'starting' | 'ready' | 'stopped' = 'idle'
  init: MainToRemoteHost | null = null
  nextPostResult: boolean | null = null
  stopError: Error | null = null

  constructor(readonly config: UtilityHostConfig<MainToRemoteHost, RemoteHostToMain>) {
    fakeHosts.instances.push(this)
  }

  start(): void {
    this.state = 'ready'
    this.init = this.config.initMessage(0, false)
    fakeHosts.onStart?.(this)
  }

  post(message: MainToRemoteHost, transfer: unknown[] = []): boolean {
    if (this.nextPostResult !== null) {
      const result = this.nextPostResult
      this.nextPostResult = null
      if (!result) return false
    }
    if (this.state === 'stopped') return false
    this.posted.push(message)
    this.postedTransfers.push(transfer)
    return true
  }

  emit(message: RemoteHostToMain): void {
    this.config.onMessage(message)
  }

  async stop(_timeoutMs?: number, shutdownMessage?: MainToRemoteHost): Promise<void> {
    this.state = 'stopped'
    this.stops.push(shutdownMessage)
    if (this.stopError) {
      const error = this.stopError
      this.stopError = null
      throw error
    }
  }
}

vi.mock('./utility-host', () => ({
  UtilityHost: FakeUtilityHost,
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  MessageChannelMain: FakeMessageChannelMain,
  app: { isPackaged: false, getPath: () => '/tmp', getAppPath: () => '/app' },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  session: { defaultSession: {} },
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false },
}))

vi.mock('../remote-host/index?modulePath', () => ({
  default: '/fake/remote-host.js',
}))

const { RemoteHost } = await import('./remote-host')

beforeEach(() => {
  fakeHosts.instances.length = 0
  fakeHosts.onStart = null
})

function sampleRelayNodes(overrides?: Partial<ClientRelayNodes>): ClientRelayNodes {
  return {
    preference: 'auto',
    official: [
      {
        id: 'sh3',
        url: 'https://sh3.kettu.test',
        name: 'Shanghai 3',
        group: 'official',
        rtt: 16,
        inUse: true,
      },
      {
        id: 'main',
        url: 'https://relay.kettu.test',
        rtt: 42,
        inUse: false,
      },
    ],
    own: [
      {
        origin: 'https://own.relay.test',
        rtt: 8,
        inUse: true,
      },
    ],
    ...overrides,
  }
}

function createRemoteHost(options?: {
  account?: () => string | null
  relayPreference?: () => string
  hostsKnown?: () => Promise<boolean>
  hostsChanged?: () => void
  changed?: () => void
  relayTokenReady?: () => Promise<void>
}) {
  const hostsChanged = vi.fn(options?.hostsChanged ?? (() => {}))
  const changed = vi.fn(options?.changed ?? (() => {}))
  const relayTokenReady = vi.fn(options?.relayTokenReady ?? (async () => {}))
  const host = new RemoteHost({
    userDataPath: '/tmp/kettu-test',
    appVersion: '0.1.82',
    relayUrl: 'https://relay.kettu.test',
    pushUrl: 'https://push.kettu.test',
    identity: vi.fn(async () => ({ privateKey: 'host-key', plainText: false })),
    newIdentity: vi.fn(async () => {}),
    relayKey: vi.fn(async () => ({ privateKey: 'relay-key', plainText: false })),
    newRelayKey: vi.fn(async () => {}),
    deviceKey: vi.fn(async () => ({
      privateKey: Buffer.alloc(32, 7).toString('base64'),
      plainText: false,
    })),
    devicePlatform: vi.fn(async () => 'macOS 27.0'),
    hostsKnown: options?.hostsKnown ?? vi.fn(async () => false),
    hostName: () => 'Test Host',
    devices: vi.fn(async () => ({
      list: () => [],
      remove: async () => false,
      rename: async () => false,
      activity: () => [],
      flush: async () => {},
    })),
    direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
    terminal: () => true,
    relay: () => ({ enabled: true, own: null }) as never,
    useOwnRelay: vi.fn(),
    discoverable: () => false,
    ...(options?.account ? { account: options.account } : {}),
    ...(options?.relayPreference ? { relayPreference: options.relayPreference } : {}),
    relayTokenReady,
    openPort: () => null,
    openTerminalPort: () => null,
    hostsChanged,
    changed,
  })
  return { host, hostsChanged, changed, relayTokenReady }
}

async function flushChanges(host: InstanceType<typeof RemoteHost>): Promise<void> {
  await (host as unknown as { changes: Promise<void> }).changes
}

describe('RemoteHost liveActivity lifecycle', () => {
  it('clears cached liveActivity on setEnabled(false) and drops late updates while disabled', () => {
    const posted: MainToRemoteHost[] = []
    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.64',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(),
      relayIdentity: vi.fn(),
      deviceKey: vi.fn(),
      devicePlatform: vi.fn(),
      hostsKnown: vi.fn(async () => false),
      hostName: () => 'Test Host',
      devices: vi.fn(),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: false }) as never,
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
    } as never)

    const internal = host as unknown as {
      enabled: boolean
      host: { post(message: MainToRemoteHost): void } | null
      liveActivity: unknown
      reconcile: () => Promise<void>
      initMessage: () => MainToRemoteHost
    }
    internal.host = { post: (message) => posted.push(message) }
    internal.reconcile = () => Promise.resolve()

    const activity = {
      updatedAt: 1_000,
      running: 1,
      waiting: 0,
      unread: 0,
      runningSessions: [],
      recentFinished: [],
      recentErrors: [],
      limits: [],
    } as unknown as Extract<MainToRemoteHost, { type: 'remote-host:live-activity' }>['activity']

    // While enabled, liveActivity is cached, forwarded, and included in initMessage.
    void host.setEnabled(true)
    host.setLiveActivity(activity)
    expect(internal.liveActivity).toBe(activity)
    expect(posted).toEqual([{ type: 'remote-host:live-activity', activity }])
    const initWhileOn = internal.initMessage()
    expect(initWhileOn.type === 'remote-host:init' && initWhileOn.liveActivity).toEqual(activity)

    // Disabling clears cached liveActivity and ignores any late in-flight update.
    posted.length = 0
    void host.setEnabled(false)
    expect(internal.liveActivity).toBeNull()
    host.setLiveActivity(activity)
    expect(internal.liveActivity).toBeNull()
    expect(posted).toEqual([])

    // Re-enabling starts without any stale liveActivity until AgentHost pushes a fresh snapshot.
    void host.setEnabled(true)
    const initAfterReEnable = internal.initMessage()
    expect(
      initAfterReEnable.type === 'remote-host:init' && initAfterReEnable.liveActivity,
    ).toBeUndefined()
  })
})

describe('RemoteHost disconnects', () => {
  interface Internal {
    enabled: boolean
    serving: boolean
    identity: { privateKey: string; plainText: boolean } | null
    host: { state: string; post(message: MainToRemoteHost): boolean } | null
    initMessage(): MainToRemoteHost
  }
  const id = '0123456789abcdef0123456789abcdef'

  it("passes the owner's disconnect of a device on only while it serves devices", () => {
    const { host } = createRemoteHost()
    const internal = host as unknown as Internal
    const posted: MainToRemoteHost[] = []
    internal.host = { state: 'ready', post: (message) => posted.push(message) > 0 }
    expect(host.disconnectDevice(id)).toBe(false)
    expect(posted).toEqual([])
    internal.serving = true
    expect(host.disconnectDevice(id)).toBe(true)
    expect(posted).toEqual([{ type: 'remote-host:disconnect-device', id }])
  })

  it('keeps a computer disconnected over a restart of its process', async () => {
    const { host } = createRemoteHost({ hostsKnown: async () => true })
    await host.setEnabled(false)
    await flushChanges(host)
    const fake = fakeHosts.instances.at(-1)!
    const known = {
      id,
      publicKey: Buffer.alloc(32, 3).toString('base64'),
      name: 'Studio',
      platform: 'darwin' as const,
      version: '0.1.96',
      addresses: [],
      deviceName: 'Mac',
      addedAt: 1,
      lastOnlineAt: 1,
      removed: false,
    }
    const report = (connection: HostStatus['connection']): void =>
      fake.emit({ type: 'remote-host:hosts', hosts: [{ ...known, connection }] })
    const restored = (): unknown => (host as unknown as Internal).initMessage()

    expect(host.disconnectHost(id)).toBe(false)
    report({ state: 'connecting' })
    expect(host.disconnectHost(id)).toBe(true)
    expect(fake.posted).toContainEqual({ type: 'remote-host:disconnect-host', id })
    report({ state: 'offline', disconnected: true })
    expect(restored()).toMatchObject({ disconnectedHosts: [id] })
    report({ state: 'connecting' })
    expect(restored()).not.toHaveProperty('disconnectedHosts')
  })
})

describe('RemoteHost relayNodes lifecycle (#6810)', () => {
  it('retains official relay nodes with inUse=false after discover() stops an idle remote-host', async () => {
    const { host, hostsChanged } = createRemoteHost({ account: () => 'acct-1' })

    const discoverPromise = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(1))
    const child = fakeHosts.instances[0]!
    const discoverReq = child.posted.find((msg) => msg.type === 'remote-host:discover')
    expect(discoverReq).toBeDefined()

    child.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes(),
    })
    child.emit({
      type: 'remote-host:discovered',
      requestId: (discoverReq as Extract<MainToRemoteHost, { type: 'remote-host:discover' }>)
        .requestId,
      result: { state: 'ok', hosts: [] },
    })

    const discovered = await discoverPromise
    await flushChanges(host)

    expect(discovered).toEqual({ state: 'ok', hosts: [] })
    expect(child.stops).toEqual([{ type: 'remote-host:shutdown', reason: 'remote_off' }])
    expect(host.hosts).toEqual([])
    expect(host.relayNodes).toEqual({
      preference: 'auto',
      official: [
        {
          id: 'sh3',
          url: 'https://sh3.kettu.test',
          name: 'Shanghai 3',
          group: 'official',
          rtt: 16,
          inUse: false,
        },
        {
          id: 'main',
          url: 'https://relay.kettu.test',
          rtt: 42,
          inUse: false,
        },
      ],
      own: [
        {
          origin: 'https://own.relay.test',
          rtt: 8,
          inUse: false,
        },
      ],
    })
    expect(hostsChanged).toHaveBeenCalled()
  })

  it('preserves cached RTTs across a fresh discover() startup until live probes report', async () => {
    const { host } = createRemoteHost({ account: () => 'acct-1' })

    // First discover populates measured RTTs and stops idle child.
    const first = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(1))
    const child1 = fakeHosts.instances[0]!
    const req1 = child1.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!
    child1.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    child1.emit({
      type: 'remote-host:discovered',
      requestId: req1.requestId,
      result: { state: 'ok', hosts: [] },
    })
    await first
    await flushChanges(host)

    // Second discover spawns a fresh child whose initial report has no measured RTTs yet.
    const second = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(2))
    const child2 = fakeHosts.instances[1]!
    const req2 = child2.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!

    // Main-only fallback before regions load must not clobber the cached multi-region list.
    child2.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: {
        preference: 'auto',
        official: [{ id: 'main', url: 'https://relay.kettu.test', rtt: null, inUse: false }],
        own: [],
      },
    })
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', 16],
      ['main', 42],
    ])

    // Unmeasured full list preserves cached RTTs and keeps fastest node first.
    child2.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: {
        preference: 'auto',
        official: [
          { id: 'main', url: 'https://relay.kettu.test', rtt: null, inUse: false },
          {
            id: 'sh3',
            url: 'https://sh3.kettu.test',
            name: 'Shanghai 3',
            group: 'official',
            rtt: null,
            inUse: false,
          },
        ],
        own: [],
      },
    })
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', 16],
      ['main', 42],
    ])

    // Finishing discover before pings settle still preserves cached RTTs.
    child2.emit({
      type: 'remote-host:discovered',
      requestId: req2.requestId,
      result: { state: 'ok', hosts: [] },
    })
    await second
    await flushChanges(host)
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', 16],
      ['main', 42],
    ])

    // Once a subsequent run reports fresh RTTs, they replace the cached values cleanly.
    const third = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(3))
    const child3 = fakeHosts.instances[2]!
    const req3 = child3.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!
    child3.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: {
        preference: 'auto',
        official: [
          {
            id: 'sh3',
            url: 'https://sh3.kettu.test',
            name: 'Shanghai 3',
            group: 'official',
            rtt: 12,
            inUse: false,
          },
          { id: 'main', url: 'https://relay.kettu.test', rtt: 38, inUse: false },
        ],
        own: [],
      },
    })
    child3.emit({
      type: 'remote-host:discovered',
      requestId: req3.requestId,
      result: { state: 'ok', hosts: [] },
    })
    await third
    await flushChanges(host)
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', 12],
      ['main', 38],
    ])
  })

  it('starts remote-host ephemerally for measureClientRelays() while idle and commits failed probes', async () => {
    let pairingDuringTokenReady = false
    const { host, relayTokenReady } = createRemoteHost({
      account: () => 'acct-1',
      relayTokenReady: async () => {
        pairingDuringTokenReady = host.pairingHosts
      },
    })

    // First probe from idle populates fresh RTTs and stops child afterwards.
    const firstMeasure = host.measureClientRelays()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(1))
    expect(relayTokenReady).toHaveBeenCalledTimes(1)
    expect(pairingDuringTokenReady).toBe(true)

    const child1 = fakeHosts.instances[0]!
    const req1 = child1.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:hosts-measure-relays' }> =>
        msg.type === 'remote-host:hosts-measure-relays',
    )!
    expect(req1).toBeDefined()

    child1.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    child1.emit({ type: 'remote-host:relay-measured', requestId: req1.requestId })
    await firstMeasure
    await flushChanges(host)

    expect(child1.stops).toEqual([{ type: 'remote-host:shutdown', reason: 'remote_off' }])
    expect(host.pairingHosts).toBe(false)
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt, n.inUse])).toEqual([
      ['sh3', 16, false],
      ['main', 42, false],
    ])

    // If a subsequent explicit probe finishes with every region unreachable (rtt=null),
    // the settled post-probe snapshot replaces stale RTTs instead of keeping old ones.
    const secondMeasure = host.measureClientRelays()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(2))
    const child2 = fakeHosts.instances[1]!
    const req2 = child2.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:hosts-measure-relays' }> =>
        msg.type === 'remote-host:hosts-measure-relays',
    )!
    child2.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: {
        preference: 'auto',
        official: [
          {
            id: 'sh3',
            url: 'https://sh3.kettu.test',
            name: 'Shanghai 3',
            group: 'official',
            rtt: null,
            inUse: false,
          },
          { id: 'main', url: 'https://relay.kettu.test', rtt: null, inUse: false },
        ],
        own: [],
      },
    })
    // Before probe finishes, cached RTTs stay visible without flickering.
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', 16],
      ['main', 42],
    ])
    child2.emit({ type: 'remote-host:relay-measured', requestId: req2.requestId })
    await secondMeasure
    await flushChanges(host)
    expect(host.relayNodes?.official.map((n) => [n.id, n.rtt])).toEqual([
      ['sh3', null],
      ['main', null],
    ])
  })

  it('syncs relayPreferenceChanged() into retained relayNodes while idle', async () => {
    let preference = 'auto'
    const { host, hostsChanged } = createRemoteHost({
      account: () => 'acct-1',
      relayPreference: () => preference,
    })

    const discoverPromise = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(1))
    const child = fakeHosts.instances[0]!
    const req = child.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!
    child.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    child.emit({
      type: 'remote-host:discovered',
      requestId: req.requestId,
      result: { state: 'ok', hosts: [] },
    })
    await discoverPromise
    await flushChanges(host)

    hostsChanged.mockClear()
    preference = 'official:sh3'
    host.relayPreferenceChanged()

    expect(host.relayNodes?.preference).toBe('official:sh3')
    expect(hostsChanged).toHaveBeenCalledTimes(1)
  })

  it('clears retained relayNodes on account sign-out, account switch, and strips late official reports when signed out', async () => {
    let currentAccount: string | null = 'acct-1'
    const { host, hostsChanged } = createRemoteHost({
      account: () => currentAccount,
    })

    const runDiscover = async () => {
      const prevCount = fakeHosts.instances.length
      const p = host.discover()
      await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(prevCount + 1))
      const child = fakeHosts.instances[prevCount]!
      const req = child.posted.find(
        (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
          msg.type === 'remote-host:discover',
      )!
      child.emit({
        type: 'remote-host:hosts',
        hosts: [],
        relayNodes: sampleRelayNodes({ own: [] }),
      })
      child.emit({
        type: 'remote-host:discovered',
        requestId: req.requestId,
        result: { state: 'ok', hosts: [] },
      })
      await p
      await flushChanges(host)
    }

    // 1. Sign-out while idle clears retained relayNodes.
    await runDiscover()
    expect(host.relayNodes?.official).toHaveLength(2)
    hostsChanged.mockClear()
    currentAccount = null
    host.accountChanged()
    expect(host.relayNodes).toBeUndefined()
    expect(hostsChanged).toHaveBeenCalledTimes(1)

    // 2. Account switch while idle clears previous account's retained relayNodes.
    currentAccount = 'acct-1'
    await runDiscover()
    expect(host.relayNodes?.official).toHaveLength(2)
    hostsChanged.mockClear()
    currentAccount = 'acct-2'
    host.accountChanged()
    expect(host.relayNodes).toBeUndefined()
    expect(hostsChanged).toHaveBeenCalledTimes(1)

    // 3. Sign-out while running strips official nodes even if a stale hosts report arrives in flight.
    const pendingDiscover = host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(3))
    const child = fakeHosts.instances[2]!
    const req = child.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!
    currentAccount = null
    host.accountChanged()
    child.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    expect(host.relayNodes?.official).toEqual([])
    child.emit({
      type: 'remote-host:discovered',
      requestId: req.requestId,
      result: { state: 'signed_out' },
    })
    await pendingDiscover
    await flushChanges(host)
    expect(host.relayNodes?.official).toEqual([])
  })

  it('clears relayNodes on stop() both when idle and when running', async () => {
    // Case A: stop() while already idle after discover()
    const idle = createRemoteHost({ account: () => 'acct-1' })
    const p1 = idle.host.discover()
    await vi.waitFor(() => expect(fakeHosts.instances).toHaveLength(1))
    const child1 = fakeHosts.instances[0]!
    const req1 = child1.posted.find(
      (msg): msg is Extract<MainToRemoteHost, { type: 'remote-host:discover' }> =>
        msg.type === 'remote-host:discover',
    )!
    child1.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    child1.emit({
      type: 'remote-host:discovered',
      requestId: req1.requestId,
      result: { state: 'ok', hosts: [] },
    })
    await p1
    await flushChanges(idle.host)
    expect(idle.host.relayNodes?.official).toHaveLength(2)

    idle.hostsChanged.mockClear()
    await idle.host.stop()
    expect(idle.host.relayNodes).toBeUndefined()
    expect(idle.hostsChanged).toHaveBeenCalledTimes(1)

    // Case B: stop() while remote-host is actively running
    const running = createRemoteHost({ account: () => 'acct-1' })
    await running.host.setEnabled(true)
    expect(fakeHosts.instances).toHaveLength(2)
    const child2 = fakeHosts.instances[1]!
    child2.emit({
      type: 'remote-host:hosts',
      hosts: [],
      relayNodes: sampleRelayNodes({ own: [] }),
    })
    expect(running.host.relayNodes?.official).toHaveLength(2)

    await running.host.stop()
    expect(child2.stops).toEqual([{ type: 'remote-host:shutdown', reason: 'stopping' }])
    expect(running.host.relayNodes).toBeUndefined()
  })
})

describe('RemoteHost openRemoteDesktopViewer error port handoff (#6929)', () => {
  it('transfers port2 with the unavailable error to webContents when remote-host is not ready or post fails', async () => {
    const { host } = createRemoteHost()
    const webContents = {
      isDestroyed: () => false,
      postMessage: vi.fn(),
    }

    // 1. Remote host utility process is not running yet.
    host.openRemoteDesktopViewer(webContents as never, 11, 'host-1')
    expect(webContents.postMessage).toHaveBeenCalledTimes(1)
    const [ch1, id1, ports1] = webContents.postMessage.mock.calls[0]!
    expect(ch1).toBe('remote-desktop:viewer-port')
    expect(id1).toBe(11)
    const transferred1 = (ports1 as FakeMessagePortMain[])[0]!
    expect(transferred1.closed).toBe(false)
    expect(transferred1.peer?.closed).toBe(true)
    expect(transferred1.received).toEqual([
      {
        type: 'error',
        error: { code: 'unavailable', message: 'Remote host service is not running' },
      },
    ])

    // 2. Remote host exists, is ready, but host.post() refuses the transfer.
    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!
    child.nextPostResult = false
    webContents.postMessage.mockClear()

    host.openRemoteDesktopViewer(webContents as never, 12, 'host-1')
    expect(webContents.postMessage).toHaveBeenCalledTimes(1)
    const [, id2, ports2] = webContents.postMessage.mock.calls[0]!
    expect(id2).toBe(12)
    const transferred2 = (ports2 as FakeMessagePortMain[])[0]!
    expect(transferred2.closed).toBe(false)
    expect(transferred2.peer?.closed).toBe(true)
    expect(transferred2.received).toEqual([
      {
        type: 'error',
        error: { code: 'unavailable', message: 'Remote host service is not running' },
      },
    ])

    // 3. Ready remote-host accepts port1 and transfers port2 cleanly without error.
    webContents.postMessage.mockClear()
    host.openRemoteDesktopViewer(webContents as never, 13, 'host-1', { mode: 'view' })
    expect(webContents.postMessage).toHaveBeenCalledTimes(1)
    const [, id3, ports3] = webContents.postMessage.mock.calls[0]!
    expect(id3).toBe(13)
    const transferred3 = (ports3 as FakeMessagePortMain[])[0]!
    expect(transferred3.closed).toBe(false)
    expect(transferred3.peer?.closed).toBe(false)
    expect(transferred3.received).toEqual([])
    expect(child.posted.at(-1)).toEqual({
      type: 'remote-host:open-rd-viewer',
      hostId: 'host-1',
      params: { mode: 'view' },
    })
    expect(child.postedTransfers.at(-1)).toEqual([transferred3.peer])
  })
})

describe('RemoteHost change queue failure isolation (#6938)', () => {
  it('recovers reconcile() and stop() after a rejection in apply()', async () => {
    let throwChanged = true
    const { host } = createRemoteHost({
      changed: () => {
        if (throwChanged) {
          throwChanged = false
          throw new Error('changed exploded')
        }
      },
    })

    // First reconcile rejects to its caller when apply() throws.
    await expect(host.setEnabled(true)).rejects.toThrow('changed exploded')
    expect(fakeHosts.instances).toHaveLength(1)

    // Subsequent reconcile still executes instead of returning the previous rejection.
    await expect(host.setEnabled(false)).resolves.toBeUndefined()
    expect(fakeHosts.instances[0]!.stops).toEqual([
      { type: 'remote-host:shutdown', reason: 'remote_off' },
    ])

    // Re-enable and then stop() cleanly.
    await expect(host.setEnabled(true)).resolves.toBeUndefined()
    expect(fakeHosts.instances).toHaveLength(2)
    await expect(host.stop()).resolves.toBeUndefined()
    expect(fakeHosts.instances[1]!.stops).toEqual([
      { type: 'remote-host:shutdown', reason: 'stopping' },
    ])
  })

  it('catches rejections from fire-and-forget reconciles without wedging later calls', async () => {
    let throwOnStop = false
    const { host } = createRemoteHost({
      changed: () => {
        if (throwOnStop) {
          throwOnStop = false
          throw new Error('cleanup reconcile failed')
        }
      },
    })

    const pairId = await host.pairHost('kettu://pair', 'Mac', () => {})
    expect(pairId).not.toBeNull()
    expect(fakeHosts.instances).toHaveLength(1)

    throwOnStop = true
    host.closeHostPairing(pairId!)
    await flushChanges(host)

    // Subsequent reconcile and stop still execute cleanly after the background rejection.
    await expect(host.setEnabled(true)).resolves.toBeUndefined()
    await expect(host.stop()).resolves.toBeUndefined()
  })

  it('still flushes devices and isolates the queue when stop() encounters an end() rejection', async () => {
    const flush = vi.fn(async () => {})
    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.82',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(async () => ({ privateKey: 'host-key', plainText: false })),
      newIdentity: vi.fn(async () => {}),
      relayKey: vi.fn(async () => ({ privateKey: 'relay-key', plainText: false })),
      newRelayKey: vi.fn(async () => {}),
      deviceKey: vi.fn(async () => ({
        privateKey: Buffer.alloc(32, 7).toString('base64'),
        plainText: false,
      })),
      devicePlatform: vi.fn(async () => 'macOS 27.0'),
      hostsKnown: vi.fn(async () => false),
      hostName: () => 'Test Host',
      devices: vi.fn(async () => ({
        list: () => [],
        remove: async () => false,
        rename: async () => false,
        activity: () => [],
        flush,
      })),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: true, own: null }) as never,
      useOwnRelay: vi.fn(),
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
    })

    // Start, disable to acquire StoredDevices, then re-enable with a failing stop() child.
    await host.setEnabled(false)
    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!
    // Put a stored handle in place to verify releaseDevices() runs in finally even when end() throws.
    ;(host as unknown as { stored: { flush: () => Promise<void> } | null }).stored = { flush }
    flush.mockClear()
    child.stopError = new Error('stop failed')

    await expect(host.stop()).rejects.toThrow('stop failed')
    expect(flush).toHaveBeenCalledTimes(1)
    // Internal queue remains settled so a follow-up stop() does not replay the old failure.
    await expect(host.stop()).resolves.toBeUndefined()
  })

  it('probes remote file transfer targets via remote-host IPC and falls back to unknown when stopped (#6961)', async () => {
    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.82',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(async () => ({ privateKey: 'host-key', plainText: false })),
      newIdentity: vi.fn(async () => {}),
      relayKey: vi.fn(async () => ({ privateKey: 'relay-key', plainText: false })),
      newRelayKey: vi.fn(async () => {}),
      deviceKey: vi.fn(async () => ({
        privateKey: Buffer.alloc(32, 7).toString('base64'),
        plainText: false,
      })),
      devicePlatform: vi.fn(async () => 'macOS 27.0'),
      hostsKnown: vi.fn(async () => false),
      hostName: () => 'Test Host',
      devices: vi.fn(async () => ({
        list: () => [],
        remove: async () => false,
        rename: async () => false,
        activity: () => [],
        flush: async () => {},
      })),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: true, own: null }) as never,
      useOwnRelay: vi.fn(),
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
    })

    // Returns unknown immediately when the remote-host process is not running.
    await expect(
      host.probeFileTransferTarget({ hostId: 'h1', path: 'docs', projectPath: '/proj' }),
    ).resolves.toBe('unknown')

    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!
    const probe = host.probeFileTransferTarget({
      hostId: 'h1',
      path: 'docs',
      projectPath: '/proj',
    })
    const sent = child.posted.find((m) => m.type === 'remote-host:file-transfer-probe')
    expect(sent).toMatchObject({
      type: 'remote-host:file-transfer-probe',
      hostId: 'h1',
      path: 'docs',
      projectPath: '/proj',
    })
    if (sent?.type === 'remote-host:file-transfer-probe') {
      child.emit({
        type: 'remote-host:file-transfer-probe-result',
        requestId: sent.requestId,
        kind: 'directory',
      })
    }
    await expect(probe).resolves.toBe('directory')
    await host.stop()
  })

  it('rejects listClientTunnels and closeClientTunnel on IPC failure instead of returning empty snapshots (#6914)', async () => {
    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.83',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(async () => ({ privateKey: 'host-key', plainText: false })),
      newIdentity: vi.fn(async () => {}),
      relayKey: vi.fn(async () => ({ privateKey: 'relay-key', plainText: false })),
      newRelayKey: vi.fn(async () => {}),
      deviceKey: vi.fn(async () => ({
        privateKey: Buffer.alloc(32, 7).toString('base64'),
        plainText: false,
      })),
      devicePlatform: vi.fn(async () => 'macOS 27.0'),
      hostsKnown: vi.fn(async () => false),
      hostName: () => 'Test Host',
      devices: vi.fn(async () => ({
        list: () => [],
        remove: async () => false,
        rename: async () => false,
        activity: () => [],
        flush: async () => {},
      })),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: true, own: null }) as never,
      useOwnRelay: vi.fn(),
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
    })

    // When remote-host is not running, no client tunnels can exist.
    await expect(host.listClientTunnels('h1')).resolves.toEqual([])
    await expect(host.closeClientTunnel('t1')).resolves.toBeUndefined()

    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!

    // Normal list reply returns the host's tunnels.
    const sampleTunnel = {
      id: 't1',
      hostId: 'h1',
      localHost: '127.0.0.1' as const,
      localPort: 41001,
      remoteHost: '127.0.0.1',
      remotePort: 3000,
      via: 'direct' as const,
      createdAt: 100,
    }
    const listOk = host.listClientTunnels('h1')
    const listReq = child.posted.find((m) => m.type === 'remote-host:client-tunnel-list')
    expect(listReq).toMatchObject({ type: 'remote-host:client-tunnel-list', hostId: 'h1' })
    if (listReq?.type === 'remote-host:client-tunnel-list') {
      child.emit({
        type: 'remote-host:client-tunnels-list',
        requestId: listReq.requestId,
        tunnels: [sampleTunnel],
      })
    }
    await expect(listOk).resolves.toEqual([sampleTunnel])

    // Failed IPC delivery/timeout rejects instead of fabricating an empty tunnel list.
    child.nextPostResult = false
    await expect(host.listClientTunnels('h1')).rejects.toThrow('Timed out listing port tunnels')

    // Failed IPC delivery/timeout on close rejects instead of silently claiming success.
    child.nextPostResult = false
    await expect(host.closeClientTunnel('t1')).rejects.toThrow('Timed out closing port tunnel')

    // Explicit error reply on close propagates the remote-host error message.
    const closeErr = host.closeClientTunnel('t1')
    const closeReq = child.posted.find((m) => m.type === 'remote-host:client-tunnel-close')
    if (closeReq?.type === 'remote-host:client-tunnel-close') {
      child.emit({
        type: 'remote-host:client-tunnel-result',
        requestId: closeReq.requestId,
        ok: false,
        error: 'Tunnel still busy',
      })
    }
    await expect(closeErr).rejects.toThrow('Tunnel still busy')

    await host.stop()
  })

  it('derives and exposes hostId while remote access is enabled and clears it when disabled or reset (#7686)', async () => {
    const keyA = Buffer.alloc(32, 11)
    const keyB = Buffer.alloc(32, 22)
    const expectedA = await deviceId((await importKeyPair(keyA)).publicKey)
    const expectedB = await deviceId((await importKeyPair(keyB)).publicKey)
    let activeKey = keyA.toString('base64')
    const hostsChanged = vi.fn()

    const host = new RemoteHost({
      userDataPath: '/tmp/kettu-test',
      appVersion: '0.1.86',
      relayUrl: 'https://relay.kettu.test',
      pushUrl: 'https://push.kettu.test',
      identity: vi.fn(async () => ({ privateKey: activeKey, plainText: false })),
      newIdentity: vi.fn(async () => {
        activeKey = keyB.toString('base64')
      }),
      relayKey: vi.fn(async () => ({ privateKey: 'relay-key', plainText: false })),
      newRelayKey: vi.fn(async () => {}),
      deviceKey: vi.fn(async () => ({
        privateKey: Buffer.alloc(32, 7).toString('base64'),
        plainText: false,
      })),
      devicePlatform: vi.fn(async () => 'macOS 27.0'),
      hostsKnown: vi.fn(async () => true),
      hostName: () => 'Test Host',
      devices: vi.fn(async () => ({
        list: () => [],
        remove: async () => false,
        rename: async () => false,
        activity: () => [],
        flush: async () => {},
      })),
      direct: () => ({ enabled: false, mode: 'lan', port: 0 }) as never,
      terminal: () => true,
      relay: () => ({ enabled: true, own: null }) as never,
      useOwnRelay: vi.fn(),
      discoverable: () => false,
      openPort: () => null,
      openTerminalPort: () => null,
      hostsChanged,
    })

    expect(host.hostId).toBeNull()

    await host.setEnabled(true)
    expect(host.hostId).toBe(expectedA)
    expect(host.deviceId).not.toBe(expectedA)
    expect(hostsChanged).toHaveBeenCalled()

    // Turning Remote access off immediately clears hostId and notifies hostsChanged.
    hostsChanged.mockClear()
    const disablePromise = host.setEnabled(false)
    await vi.waitFor(() => {
      const child = fakeHosts.instances[0]!
      const stopReq = child.posted.find((m) => m.type === 'remote-host:stop-serving')
      expect(stopReq).toBeDefined()
      if (stopReq?.type === 'remote-host:stop-serving') {
        child.emit({ type: 'remote-host:stop-serving', requestId: stopReq.requestId })
      }
    })
    await disablePromise
    expect(host.hostId).toBeNull()
    expect(hostsChanged).toHaveBeenCalled()

    // Re-enabling restores hostId; resetting identity rotates it to the new key's id.
    await host.setEnabled(true)
    expect(host.hostId).toBe(expectedA)
    const child = fakeHosts.instances[0]!
    child.emit({
      type: 'remote-host:status',
      status: {
        publicKey: Buffer.from((await importKeyPair(keyA)).publicKey).toString('base64'),
        plainTextKey: false,
        devices: [],
        online: [],
        refused: 0,
        direct: { state: 'off' },
        relays: [],
      },
    })
    const resetPromise = host.reset()
    await vi.waitFor(() => {
      const resetReq = child.posted.find((m) => m.type === 'remote-host:reset')
      expect(resetReq).toBeDefined()
      if (resetReq?.type === 'remote-host:reset') {
        child.emit({ type: 'remote-host:reset', requestId: resetReq.requestId })
      }
    })
    await vi.waitFor(() => {
      const stopReqs = child.posted.filter((m) => m.type === 'remote-host:stop-serving')
      expect(stopReqs.length).toBeGreaterThanOrEqual(2)
      const latestStop = stopReqs[stopReqs.length - 1]!
      if (latestStop.type === 'remote-host:stop-serving') {
        child.emit({ type: 'remote-host:stop-serving', requestId: latestStop.requestId })
      }
    })
    await resetPromise
    expect(host.hostId).toBe(expectedB)

    await host.stop()
  })
})

describe('RemoteHost inbox requests (#8976)', () => {
  it('queues offers in order, answers each once and drops withdrawn ones', async () => {
    const { host } = createRemoteHost()
    const shown: string[][] = []
    const deps = (host as unknown as { deps: { inboxAsksChanged?: unknown } }).deps
    deps.inboxAsksChanged = (asks: { askId: string }[]) => shown.push(asks.map((ask) => ask.askId))
    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!
    const offer = (askId: string): void =>
      child.emit({
        type: 'remote-host:inbox-ask',
        ask: { askId, filename: `${askId}.txt`, sizeBytes: 1, deviceName: 'Studio' },
      })
    const answers = () => child.posted.filter((m) => m.type === 'remote-host:inbox-answer')

    offer('a')
    offer('b')
    offer('c')
    expect(host.pendingInboxAsks().map((ask) => ask.askId)).toEqual(['a', 'b', 'c'])

    // The sender of the second cancels while the first is on screen.
    child.emit({ type: 'remote-host:inbox-ask-closed', askId: 'b' })
    host.answerInboxAsk('b', true)
    expect(answers()).toEqual([])

    // Two windows answer the first: only the first answer counts.
    host.answerInboxAsk('a', false)
    host.answerInboxAsk('a', true)
    expect(answers()).toEqual([{ type: 'remote-host:inbox-answer', askId: 'a', receive: false }])
    expect(shown).toEqual([['a'], ['a', 'b'], ['a', 'b', 'c'], ['a', 'c'], ['c']])

    await host.stop()
    expect(host.pendingInboxAsks()).toEqual([])
    expect(shown.at(-1)).toEqual([])
  })
})

describe('RemoteHost account pairing requests (#10809)', () => {
  it('ends the open request when its process exits, as the next one numbers from 1 again', async () => {
    const { host } = createRemoteHost()
    const events: DiscoveryRequestEvent[] = []
    const deps = (host as unknown as { deps: { discoveryChanged?: unknown } }).deps
    deps.discoveryChanged = (event: DiscoveryRequestEvent) => events.push(event)
    await host.setEnabled(true)
    const child = fakeHosts.instances[0]!
    const nonce = Buffer.alloc(32).toString('base64url')
    child.emit({
      type: 'remote-host:discovery',
      event: {
        requestId: 1,
        request: {
          state: 'confirm',
          code: '123456',
          device: { name: 'Phone', model: 'iPhone', kind: 'ios', platform: 'iOS 27', known: false },
          startedAt: 1,
          expiresAt: 60_001,
          deviceConfirmed: false,
          transcript: { hash: nonce, hostNonce: nonce, deviceNonce: nonce },
        },
      },
    })
    expect(events).toMatchObject([{ requestId: 1, request: { state: 'confirm' } }])

    child.config.onExit?.(false)
    expect(events[1]).toEqual({ requestId: 1, request: { state: 'closed', reason: 'stopped' } })
    await host.stop()
  })
})
