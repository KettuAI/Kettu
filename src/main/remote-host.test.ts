import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MainToRemoteHost, RemoteHostToMain } from '@shared/host-control'
import type { ClientRelayNodes } from '@shared/remote/hosts'
import type { UtilityHostConfig } from './utility-host'

const fakeHosts = vi.hoisted(() => ({
  instances: [] as FakeUtilityHost[],
  onStart: null as ((host: FakeUtilityHost) => void) | null,
}))

class FakeUtilityHost {
  readonly posted: MainToRemoteHost[] = []
  readonly stops: (MainToRemoteHost | undefined)[] = []
  state: 'idle' | 'starting' | 'ready' | 'stopped' = 'idle'
  init: MainToRemoteHost | null = null

  constructor(readonly config: UtilityHostConfig<MainToRemoteHost, RemoteHostToMain>) {
    fakeHosts.instances.push(this)
  }

  start(): void {
    this.state = 'ready'
    this.init = this.config.initMessage()
    fakeHosts.onStart?.(this)
  }

  post(message: MainToRemoteHost): boolean {
    if (this.state === 'stopped') return false
    this.posted.push(message)
    return true
  }

  emit(message: RemoteHostToMain): void {
    this.config.onMessage(message)
  }

  async stop(_timeoutMs?: number, shutdownMessage?: MainToRemoteHost): Promise<void> {
    this.state = 'stopped'
    this.stops.push(shutdownMessage)
  }
}

vi.mock('./utility-host', () => ({
  UtilityHost: FakeUtilityHost,
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  MessageChannelMain: class {},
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
