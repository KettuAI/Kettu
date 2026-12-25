// Cold-start and token-transition lifecycle of the remote host's cloud and self-hosted relay
// switches: verifies no empty cloud RelayHost is constructed without credentials, that the first
// remote-host:token immediately connects the community relay, and that token refresh, sign-out,
// re-sign-in, relay toggles, and coexisting self-hosted relays all transition cleanly.

import { createPrivateKey, randomBytes, sign } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainToRemoteHost, RemoteHostStatus, RemoteHostToMain } from '@shared/host-control'
import type { ControlChannel } from '@shared/port-channel'
import { FakeRelays } from '@shared/remote/fake-relay'
import {
  HOSTS_FEATURE,
  REGIONS_FEATURE,
  RELAY_CLOSE,
  RELAY_TOKENS_FEATURE,
  importRelayKey,
  newRelaySeed,
  relayHostId,
} from '@shared/remote/relay'
import { REGION_KEYS_ENV } from '@shared/remote/relay-regions'
import vectors from '@shared/remote/relay-vectors.json'

const mockState = vi.hoisted(() => ({
  relays: null as FakeRelays | null,
  signedList: null as unknown,
  infoRequests: [] as string[],
  pullRemoteFileToPath: null as (typeof import('./file-transfer'))['pullRemoteFileToPath'] | null,
  pullRemoteArchiveToPath: null as
    (typeof import('./file-transfer'))['pullRemoteArchiveToPath'] | null,
  pushLocalFileToRemote: null as (typeof import('./file-transfer'))['pushLocalFileToRemote'] | null,
}))

vi.mock('./peers', () => ({
  loadPeers: async () => null,
}))

vi.mock('./file-transfer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./file-transfer')>()
  return {
    ...actual,
    pullRemoteFileToPath: (...args: Parameters<typeof actual.pullRemoteFileToPath>) =>
      mockState.pullRemoteFileToPath
        ? mockState.pullRemoteFileToPath(...args)
        : actual.pullRemoteFileToPath(...args),
    pullRemoteArchiveToPath: (...args: Parameters<typeof actual.pullRemoteArchiveToPath>) =>
      mockState.pullRemoteArchiveToPath
        ? mockState.pullRemoteArchiveToPath(...args)
        : actual.pullRemoteArchiveToPath(...args),
    pushLocalFileToRemote: (...args: Parameters<typeof actual.pushLocalFileToRemote>) =>
      mockState.pushLocalFileToRemote
        ? mockState.pushLocalFileToRemote(...args)
        : actual.pushLocalFileToRemote(...args),
  }
})

vi.mock('./relay-net', () => ({
  jsonOf: (text: string) => JSON.parse(text) as unknown,
  openRelaySocket: (url: string, pin?: string) => {
    if (!mockState.relays) throw new Error('FakeRelays not initialized')
    return mockState.relays.openSocket(url, pin)
  },
  readRelayInfo: async (url: string) => {
    mockState.infoRequests.push(url)
    if (!mockState.relays) return null
    return mockState.relays.fetchInfo(url)
  },
  relayRequest: async (url: string) => {
    const parsed = new URL(url)
    const reply = (status: number, body: unknown = null) => ({
      status,
      header: (name: string) => (name === 'etag' ? '"v1"' : null),
      text: body === null ? '' : JSON.stringify(body),
    })
    if (parsed.pathname === '/v1') {
      mockState.infoRequests.push(url)
      if (!mockState.relays) return reply(503)
      return reply(200, await mockState.relays.fetchInfo(url))
    }
    if (parsed.pathname === '/v1/regions') {
      return mockState.signedList ? reply(200, mockState.signedList) : reply(404)
    }
    if (parsed.pathname === '/v1/ping') {
      return reply(204)
    }
    return reply(404)
  },
}))

const { startRemoteHost } = await import('./start')
const { DiscoveryRequests } = await import('./discovery')
const { DeviceNotifications } = await import('./notifications')
const { RemoteServer } = await import('./server')

const MAIN = 'https://relay.kettu.test'
const COMMUNITY_NODE = 'https://community-1.kettu.test'
const OFFICIAL_NODE = 'https://official-1.kettu.test'
const OWN = 'https://own.relay.example.com'
const ACCESS_KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'

const TEST_SIGN_KEY = createPrivateKey({
  key: Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(vectors.regions.key.seed, 'base64url'),
  ]),
  format: 'der',
  type: 'pkcs8',
})

function signedRegionsList(
  regions: {
    id: string
    url: string
    group: 'official' | 'community'
    name: string
    country: string
    state: 'active' | 'probe'
  }[],
): { key: string; payload: string; signature: string } {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      serial: 1,
      issuedAt: Date.now() - 10_000,
      place: { country: 'US', asn: 13335 },
      regions,
      stun: [],
    }),
  ).toString('base64url')
  const signature = sign(
    null,
    Buffer.from(`${vectors.regions.context}${payload}`),
    TEST_SIGN_KEY,
  ).toString('base64url')
  return { key: vectors.regions.key.id, payload, signature }
}

function makeRelayToken(groups: ('official' | 'community')[]): string {
  const payload = Buffer.from(JSON.stringify({ g: groups })).toString('base64url')
  return `kr1.${payload}.sig`
}

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  mockState.relays = null
  mockState.signedList = null
  mockState.infoRequests.length = 0
  mockState.pullRemoteFileToPath = null
  mockState.pullRemoteArchiveToPath = null
  mockState.pushLocalFileToRemote = null
  vi.unstubAllEnvs()
})

interface Harness {
  relays: FakeRelays
  relayId: string
  messages: RemoteHostToMain[]
  send(message: MainToRemoteHost): void
  latestStatus(): RemoteHostStatus | null
  waitForReady(): Promise<void>
  stop(): Promise<void>
}

async function createHarness(options?: {
  relayInit?: Partial<NonNullable<Extract<MainToRemoteHost, { type: 'remote-host:init' }>['relay']>>
  deferInit?: boolean
  setupRelays?: (relays: FakeRelays) => void
}): Promise<{
  harness: Harness
  initMessage: Extract<MainToRemoteHost, { type: 'remote-host:init' }>
}> {
  const relays = new FakeRelays()
  relays.accounts.set('tok-1', 'acct-1')
  relays.accounts.set('tok-2', 'acct-1')
  relays.accounts.set('tok-3', 'acct-1')
  relays.accounts.set('tok-4', 'acct-1')
  options?.setupRelays?.(relays)
  mockState.relays = relays

  const userDataPath = mkdtempSync(path.join(os.tmpdir(), 'kettu-remote-start-'))
  cleanups.push(() => rmSync(userDataPath, { recursive: true, force: true }))

  const hostPrivateKey = randomBytes(32)
  const relaySeed = await newRelaySeed()
  const relayKey = await importRelayKey(relaySeed)
  const relayId = await relayHostId(relayKey.publicKey)

  let listener: ((message: MainToRemoteHost) => void) | null = null
  const messages: RemoteHostToMain[] = []
  const control: ControlChannel<MainToRemoteHost, RemoteHostToMain> = {
    onMessage(handler) {
      listener = handler
    },
    send(message) {
      messages.push(message)
    },
  }

  startRemoteHost(control, {
    openAgentPort: async () => null,
    openTerminalPort: async () => null,
  })

  let initialized = false
  let nextStopId = 1
  const send = (message: MainToRemoteHost): void => {
    if (message.type === 'remote-host:init') initialized = true
    listener?.(message)
  }
  const stop = async (): Promise<void> => {
    if (!initialized) return
    // Halt regions timers and close serving switches without calling process.exit().
    send({ type: 'remote-host:token', token: null, relay: null })
    const requestId = nextStopId++
    send({ type: 'remote-host:stop-serving', requestId })
    await expect
      .poll(
        () =>
          messages.some(
            (msg) => msg.type === 'remote-host:stop-serving' && msg.requestId === requestId,
          ),
        { timeout: 10_000 },
      )
      .toBe(true)
  }
  cleanups.push(stop)

  const initMessage: Extract<MainToRemoteHost, { type: 'remote-host:init' }> = {
    type: 'remote-host:init',
    userDataPath,
    hostName: 'Test Host',
    platform: 'darwin',
    locale: 'en',
    terminal: true,
    appVersion: '0.1.74',
    privateKey: hostPrivateKey.toString('base64'),
    plainTextKey: true,
    direct: { enabled: false, web: false, port: null, addresses: [] },
    relay: {
      url: MAIN,
      enabled: true,
      officialEnabled: false,
      communityEnabled: true,
      mode: 'priority',
      order: ['official', 'community'],
      token: null,
      relayToken: null,
      key: Buffer.from(relaySeed).toString('base64'),
      ...options?.relayInit,
    },
  }

  const harness: Harness = {
    relays,
    relayId,
    messages,
    send,
    latestStatus: () => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]!
        if (msg.type === 'remote-host:status') return msg.status
      }
      return null
    },
    waitForReady: async () => {
      await expect
        .poll(() => messages.some((msg) => msg.type === 'remote-host:ready'), { timeout: 10_000 })
        .toBe(true)
    },
    stop,
  }

  if (!options?.deferInit) {
    send(initMessage)
    await harness.waitForReady()
  }

  return { harness, initMessage }
}

describe('startRemoteHost relay switch cold start and token transitions', () => {
  it('waits for credentials on cold start and connects communitySwitch on the first token', async () => {
    const { harness } = await createHarness()

    // Cold start with token = null must not create an empty RelayHost or open any socket.
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)
    expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)
    expect(mockState.infoRequests).toHaveLength(0)
    expect(harness.latestStatus()?.relays).toEqual([])
    expect(harness.latestStatus()?.communityRelays).toEqual([])

    // First remote-host:token immediately connects the community relay.
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
    await expect
      .poll(
        () =>
          harness
            .latestStatus()
            ?.communityRelays?.some((r) => r.url === MAIN && r.connection.state === 'connected') ??
          false,
        { timeout: 10_000 },
      )
      .toBe(true)

    // Routine token refresh renews in place on the existing control socket without reconnecting.
    const socketsBeforeRefresh = harness.relays.relay(MAIN).sockets.length
    harness.send({ type: 'remote-host:token', token: 'tok-2', relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).renewed.includes('tok-2'), { timeout: 10_000 })
      .toBe(true)
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(socketsBeforeRefresh)

    // Clearing the token disconnects immediately and updates reported status.
    harness.send({ type: 'remote-host:token', token: null, relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(false)
    await expect
      .poll(() => harness.latestStatus()?.communityRelays?.length ?? -1, { timeout: 10_000 })
      .toBe(0)

    // Signing back in reconnects immediately with the fresh token.
    harness.send({ type: 'remote-host:token', token: 'tok-3', relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
    await expect
      .poll(
        () =>
          harness
            .latestStatus()
            ?.communityRelays?.some((r) => r.url === MAIN && r.connection.state === 'connected') ??
          false,
        { timeout: 10_000 },
      )
      .toBe(true)
  })

  it('does not create an empty community RelayHost when toggled off and on while signed out', async () => {
    const { harness } = await createHarness()

    // Toggle community pool off and back on while token is still null (exercises applyRelay).
    harness.send({
      type: 'remote-host:relay',
      enabled: false,
      officialEnabled: false,
      communityEnabled: false,
    })
    harness.send({
      type: 'remote-host:relay',
      enabled: true,
      officialEnabled: false,
      communityEnabled: true,
    })
    // Wait a tick for applyRelay to settle.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)
    expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)

    // First token arriving after the toggle immediately connects.
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)

    // Toggling off and back on while signed in cleanly disconnects and reconnects.
    harness.send({
      type: 'remote-host:relay',
      enabled: false,
      officialEnabled: false,
      communityEnabled: false,
    })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(false)

    harness.send({
      type: 'remote-host:relay',
      enabled: true,
      officialEnabled: false,
      communityEnabled: true,
    })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
  })

  it('connects when the first token arrives before remote-host:init finishes starting', async () => {
    const { harness, initMessage } = await createHarness({ deferInit: true })

    // Deliver init (with token = null) and token back-to-back in the same turn.
    harness.send(initMessage)
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
    await harness.waitForReady()

    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(1)
  })

  it('keeps self-hosted own relays connected across cloud token transitions', async () => {
    const { harness } = await createHarness({
      setupRelays: (relays) => {
        relays.relay(OWN).useAccessKey(ACCESS_KEY)
      },
      relayInit: {
        own: { id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY },
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      },
    })

    // Own relay connects immediately with its own access key even while cloud token is null.
    await expect
      .poll(() => harness.relays.relay(OWN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)

    // Cloud token connects community relay without disturbing the own relay socket.
    const ownSocketsBefore = harness.relays.relay(OWN).sockets.length
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(true)
    expect(harness.relays.relay(OWN).hosts.has(harness.relayId)).toBe(true)
    expect(harness.relays.relay(OWN).sockets).toHaveLength(ownSocketsBefore)

    // Cloud sign-out disconnects community relay while keeping the own relay online.
    harness.send({ type: 'remote-host:token', token: null, relay: null })
    await expect
      .poll(() => harness.relays.relay(MAIN).hosts.has(harness.relayId), { timeout: 10_000 })
      .toBe(false)
    expect(harness.relays.relay(OWN).hosts.has(harness.relayId)).toBe(true)
  })

  it('connects officialSwitch once an entitled relay token arrives on cold start', async () => {
    vi.stubEnv(REGION_KEYS_ENV, `${vectors.regions.key.id}=${vectors.regions.key.publicKey}`)
    mockState.signedList = signedRegionsList([
      {
        id: 'off-1',
        url: OFFICIAL_NODE,
        group: 'official',
        name: 'Official 1',
        country: 'US',
        state: 'active',
      },
    ])
    const officialRelayToken = makeRelayToken(['official', 'community'])

    const { harness } = await createHarness({
      setupRelays: (relays) => {
        relays.accounts.set(officialRelayToken, 'acct-1')
        relays.relay(MAIN).features = [HOSTS_FEATURE, REGIONS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(OFFICIAL_NODE).features = [HOSTS_FEATURE, RELAY_TOKENS_FEATURE]
      },
      relayInit: {
        officialEnabled: true,
        communityEnabled: false,
      },
    })

    // Signed out: neither official nor main relay has any socket.
    expect(harness.relays.relay(OFFICIAL_NODE).sockets).toHaveLength(0)
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)

    // Entitled relay token activates officialSwitch and signs in to the official region.
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: officialRelayToken })
    await expect
      .poll(() => harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId), {
        timeout: 10_000,
      })
      .toBe(true)
    await expect
      .poll(
        () =>
          harness
            .latestStatus()
            ?.officialRelays?.some(
              (r) => r.url === OFFICIAL_NODE && r.connection.state === 'connected',
            ) ?? false,
        { timeout: 10_000 },
      )
      .toBe(true)
    expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)

    // Clearing token stops officialSwitch and clears reported status.
    harness.send({ type: 'remote-host:token', token: null, relay: null })
    await expect
      .poll(() => harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId), {
        timeout: 10_000,
      })
      .toBe(false)
    await expect
      .poll(() => harness.latestStatus()?.officialRelays?.length ?? -1, { timeout: 10_000 })
      .toBe(0)
  })

  it('connects main and signed community nodes after cold start with empty or null token', async () => {
    vi.stubEnv(REGION_KEYS_ENV, `${vectors.regions.key.id}=${vectors.regions.key.publicKey}`)
    mockState.signedList = signedRegionsList([
      {
        id: 'com-1',
        url: COMMUNITY_NODE,
        group: 'community',
        name: 'Community 1',
        country: 'US',
        state: 'active',
      },
    ])
    const communityRelayToken = makeRelayToken(['community'])

    const { harness } = await createHarness({
      setupRelays: (relays) => {
        relays.accounts.set(communityRelayToken, 'acct-1')
        relays.relay(MAIN).features = [HOSTS_FEATURE, REGIONS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(COMMUNITY_NODE).features = [HOSTS_FEATURE, RELAY_TOKENS_FEATURE]
      },
      relayInit: {
        officialEnabled: false,
        communityEnabled: true,
        token: '',
        relayToken: '',
      },
    })

    // Empty-string credentials on cold start must behave like null and open no sockets.
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)
    expect(harness.relays.relay(COMMUNITY_NODE).sockets).toHaveLength(0)

    // Delivering the first relay token connects both main and the planned community node.
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: communityRelayToken })
    await expect
      .poll(
        () =>
          harness.relays.relay(MAIN).hosts.has(harness.relayId) &&
          harness.relays.relay(COMMUNITY_NODE).hosts.has(harness.relayId),
        { timeout: 10_000 },
      )
      .toBe(true)
    await expect
      .poll(
        () => {
          const relays = harness.latestStatus()?.communityRelays ?? []
          return (
            relays.some((r) => r.url === MAIN && r.connection.state === 'connected') &&
            relays.some((r) => r.url === COMMUNITY_NODE && r.connection.state === 'connected')
          )
        },
        { timeout: 10_000 },
      )
      .toBe(true)
  })

  it('clears cached liveActivity on stop-serving so re-enabling does not replay stale activity', async () => {
    const setActivitySpy = vi.spyOn(DeviceNotifications.prototype, 'setActivity')
    try {
      const { harness, initMessage } = await createHarness()
      const staleActivity = {
        running: [
          {
            sessionId: 'stale-sess-1',
            agentId: 'codex',
            project: 'kettu',
            title: 'Finished earlier',
            turnStartedAt: Date.now() - 120_000,
          },
        ],
        error: [],
        ended: [],
      }

      // Deliver a live-activity snapshot while serving, then stop serving.
      harness.send({ type: 'remote-host:live-activity', activity: staleActivity as never })
      await expect.poll(() => setActivitySpy.mock.calls.length, { timeout: 10_000 }).toBe(1)

      harness.send({ type: 'remote-host:stop-serving', requestId: 42 })
      await expect
        .poll(
          () =>
            harness.messages.some(
              (msg) => msg.type === 'remote-host:stop-serving' && msg.requestId === 42,
            ),
          { timeout: 5_000 },
        )
        .toBe(true)

      setActivitySpy.mockClear()
      const statusCountBeforeServe = harness.messages.filter(
        (msg) => msg.type === 'remote-host:status',
      ).length

      // Re-enable serving; the new DeviceNotifications instance must NOT receive the stale snapshot.
      harness.send({
        type: 'remote-host:serve',
        privateKey: initMessage.privateKey!,
        plainTextKey: initMessage.plainTextKey,
        direct: initMessage.direct!,
        ...(initMessage.relay?.key ? { relayKey: initMessage.relay.key } : {}),
      })
      await expect
        .poll(
          () =>
            harness.messages.filter((msg) => msg.type === 'remote-host:status').length >
            statusCountBeforeServe,
          { timeout: 5_000 },
        )
        .toBe(true)
      expect(setActivitySpy).not.toHaveBeenCalled()
    } finally {
      setActivitySpy.mockRestore()
    }
  })

  it('notifies DeviceNotifications on remote-host:token recovery and remote-host:account change', async () => {
    const tokenSpy = vi.spyOn(DeviceNotifications.prototype, 'tokenChanged')
    const accountSpy = vi.spyOn(DeviceNotifications.prototype, 'accountChanged')
    try {
      const { harness } = await createHarness()
      tokenSpy.mockClear()
      accountSpy.mockClear()

      harness.send({ type: 'remote-host:account', account: 'acct-1' })
      await expect.poll(() => accountSpy.mock.calls.length, { timeout: 5_000 }).toBe(1)

      harness.send({ type: 'remote-host:token', token: null, relay: null })
      harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
      await expect.poll(() => tokenSpy.mock.calls.length, { timeout: 5_000 }).toBe(1)

      harness.send({ type: 'remote-host:account', account: null })
      await expect.poll(() => accountSpy.mock.calls.length, { timeout: 5_000 }).toBe(2)
    } finally {
      tokenSpy.mockRestore()
      accountSpy.mockRestore()
    }
  })

  it('ignores empty relayGroups from main so kr1 official entitlements still activate officialSwitch', async () => {
    vi.stubEnv(REGION_KEYS_ENV, `${vectors.regions.key.id}=${vectors.regions.key.publicKey}`)
    mockState.signedList = signedRegionsList([
      {
        id: 'off-1',
        url: OFFICIAL_NODE,
        group: 'official',
        name: 'Official 1',
        country: 'US',
        state: 'active',
      },
    ])
    const officialRelayToken = makeRelayToken(['official', 'community'])

    const { harness } = await createHarness({
      setupRelays: (relays) => {
        relays.accounts.set(officialRelayToken, 'acct-1')
        relays.relay(MAIN).features = [HOSTS_FEATURE, REGIONS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(OFFICIAL_NODE).features = [HOSTS_FEATURE, RELAY_TOKENS_FEATURE]
      },
      relayInit: {
        officialEnabled: true,
        communityEnabled: false,
        relayGroups: [],
      },
    })

    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: officialRelayToken })
    await expect
      .poll(() => harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId), {
        timeout: 10_000,
      })
      .toBe(true)

    // A later remote-host:relay message with empty relayGroups must not downgrade the kr1 entitlement.
    harness.send({
      type: 'remote-host:relay',
      enabled: true,
      officialEnabled: true,
      communityEnabled: false,
      relayGroups: [],
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId)).toBe(true)
  })

  it('reports saved official regions in the initial client hosts snapshot and clears them on sign-out without serving', async () => {
    vi.stubEnv(REGION_KEYS_ENV, `${vectors.regions.key.id}=${vectors.regions.key.publicKey}`)
    const signed = signedRegionsList([
      {
        id: 'off-1',
        url: OFFICIAL_NODE,
        group: 'official',
        name: 'Official 1',
        country: 'US',
        state: 'active',
      },
    ])
    mockState.signedList = signed
    const officialRelayToken = makeRelayToken(['official', 'community'])

    const { harness, initMessage } = await createHarness({
      deferInit: true,
      setupRelays: (relays) => {
        relays.accounts.set(officialRelayToken, 'acct-1')
        relays.relay(MAIN).features = [HOSTS_FEATURE, REGIONS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(OFFICIAL_NODE).features = [HOSTS_FEATURE, RELAY_TOKENS_FEATURE]
      },
      relayInit: {
        token: 'tok-1',
        relayToken: officialRelayToken,
      },
    })

    // Seed saved relay-regions.json before start, matching subsequent ephemeral discover() runs.
    const remoteDir = path.join(initMessage.userDataPath, 'remote')
    mkdirSync(remoteDir, { recursive: true })
    writeFileSync(
      path.join(remoteDir, 'relay-regions.json'),
      JSON.stringify({
        version: 1,
        saved: { signed, etag: '"v1"', serial: 1 },
      }),
    )

    const clientOnlyInit = { ...initMessage }
    delete clientOnlyInit.privateKey
    harness.send({
      ...clientOnlyInit,
      device: { privateKey: randomBytes(32).toString('base64'), platform: 'macOS 27.0' },
    })
    await harness.waitForReady()

    // Initial remote-host:hosts arrives after regions.update() so saved official regions are present immediately.
    const firstHosts = harness.messages.find(
      (msg): msg is Extract<RemoteHostToMain, { type: 'remote-host:hosts' }> =>
        msg.type === 'remote-host:hosts',
    )
    expect(firstHosts?.relayNodes?.official.map((node) => node.id)).toContain('off-1')

    // Clearing the token (sign-out) while not serving immediately emits an empty official list.
    const hostsCountBefore = harness.messages.filter(
      (msg) => msg.type === 'remote-host:hosts',
    ).length
    harness.send({ type: 'remote-host:token', token: null, relay: null })
    await expect
      .poll(
        () => {
          const reports = harness.messages.filter(
            (msg): msg is Extract<RemoteHostToMain, { type: 'remote-host:hosts' }> =>
              msg.type === 'remote-host:hosts',
          )
          return reports.length > hostsCountBefore ? reports[reports.length - 1] : null
        },
        { timeout: 5_000 },
      )
      .toMatchObject({
        relayNodes: { official: [] },
      })
  })

  it('does not revive relay switches or discovery when stop-serving races with in-flight applyRelay, and re-enables cleanly without conflicts', async () => {
    vi.stubEnv(REGION_KEYS_ENV, `${vectors.regions.key.id}=${vectors.regions.key.publicKey}`)
    mockState.signedList = signedRegionsList([
      {
        id: 'off-1',
        url: OFFICIAL_NODE,
        group: 'official',
        name: 'Official 1',
        country: 'US',
        state: 'active',
      },
    ])
    const officialRelayToken = makeRelayToken(['official', 'community'])

    const { harness, initMessage } = await createHarness({
      setupRelays: (relays) => {
        relays.accounts.set(officialRelayToken, 'acct-1')
        relays.relay(MAIN).features = [HOSTS_FEATURE, REGIONS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(OFFICIAL_NODE).features = [HOSTS_FEATURE, RELAY_TOKENS_FEATURE]
        relays.relay(OWN).useAccessKey(ACCESS_KEY)
      },
      relayInit: {
        officialEnabled: true,
        communityEnabled: true,
        mode: 'priority',
        order: ['official', 'community', 'own:own-1'],
        own: { id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY },
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      },
    })

    harness.send({ type: 'remote-host:discoverable', enabled: true })
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: officialRelayToken })
    await expect
      .poll(
        () =>
          harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId) &&
          harness.relays.relay(MAIN).hosts.has(harness.relayId) &&
          harness.relays.relay(OWN).hosts.has(harness.relayId),
        { timeout: 10_000 },
      )
      .toBe(true)

    let releaseMove!: () => void
    const moveFlush = new Promise<void>((resolve) => {
      releaseMove = resolve
    })
    let moveStarted = false
    const relayMovedSpy = vi.spyOn(RemoteServer.prototype, 'relayMoved').mockImplementation(() => {
      moveStarted = true
      return moveFlush
    })
    const discoverySpy = vi.spyOn(DiscoveryRequests.prototype, 'setEnabled')

    try {
      // Trigger a relay policy change so applyRelay() awaits relayMoved() before updating switches.
      harness.send({
        type: 'remote-host:relay',
        enabled: true,
        officialEnabled: true,
        communityEnabled: true,
        mode: 'auto',
        order: ['official', 'community', 'own:own-1'],
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      })
      await expect.poll(() => moveStarted, { timeout: 10_000 }).toBe(true)

      discoverySpy.mockClear()
      const officialSocketsBeforeStop = harness.relays.relay(OFFICIAL_NODE).sockets.length
      const mainSocketsBeforeStop = harness.relays.relay(MAIN).sockets.length
      const ownSocketsBeforeStop = harness.relays.relay(OWN).sockets.length

      // Turn remote access off while applyRelay() is suspended inside await within(relayMoved).
      harness.send({ type: 'remote-host:stop-serving', requestId: 101 })
      await expect
        .poll(
          () =>
            harness.messages.some(
              (msg) => msg.type === 'remote-host:stop-serving' && msg.requestId === 101,
            ),
          { timeout: 5_000 },
        )
        .toBe(true)

      const statusCountAtStop = harness.messages.filter(
        (msg) => msg.type === 'remote-host:status',
      ).length

      // Finish the in-flight relayMoved flush after stopServing() has completed.
      releaseMove()
      await new Promise((resolve) => setTimeout(resolve, 60))

      // No relay switch, WebSocket, discovery state, or status update may be revived.
      expect(harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(OWN).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(OFFICIAL_NODE).sockets).toHaveLength(officialSocketsBeforeStop)
      expect(harness.relays.relay(MAIN).sockets).toHaveLength(mainSocketsBeforeStop)
      expect(harness.relays.relay(OWN).sockets).toHaveLength(ownSocketsBeforeStop)
      expect(discoverySpy.mock.calls.some(([enabled]) => enabled === true)).toBe(false)
      expect(harness.messages.filter((msg) => msg.type === 'remote-host:status')).toHaveLength(
        statusCountAtStop,
      )

      // Re-enabling remote access with the same relayId connects cleanly without 4409 replaced conflicts.
      harness.send({
        type: 'remote-host:serve',
        privateKey: initMessage.privateKey!,
        plainTextKey: initMessage.plainTextKey,
        direct: initMessage.direct!,
        ...(initMessage.relay?.key ? { relayKey: initMessage.relay.key } : {}),
      })
      await expect
        .poll(
          () =>
            harness.relays.relay(OFFICIAL_NODE).hosts.has(harness.relayId) &&
            harness.relays.relay(MAIN).hosts.has(harness.relayId) &&
            harness.relays.relay(OWN).hosts.has(harness.relayId),
          { timeout: 10_000 },
        )
        .toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 60))

      for (const origin of [OFFICIAL_NODE, MAIN, OWN]) {
        const relay = harness.relays.relay(origin)
        expect(relay.sockets.some((s) => s.closeCode === RELAY_CLOSE.replaced)).toBe(false)
        expect(relay.sockets.filter((s) => s.readyState !== s.CLOSED)).toHaveLength(1)
      }
    } finally {
      releaseMove()
      relayMovedSpy.mockRestore()
      discoverySpy.mockRestore()
    }
  })

  it('does not revive relays from queued applyRelay moves when relayMoved resolves right as stop-serving arrives', async () => {
    const { harness } = await createHarness({
      setupRelays: (relays) => {
        relays.relay(OWN).useAccessKey(ACCESS_KEY)
      },
      relayInit: {
        officialEnabled: false,
        communityEnabled: true,
        mode: 'priority',
        own: { id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY },
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      },
    })

    harness.send({ type: 'remote-host:discoverable', enabled: true })
    harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
    await expect
      .poll(
        () =>
          harness.relays.relay(MAIN).hosts.has(harness.relayId) &&
          harness.relays.relay(OWN).hosts.has(harness.relayId),
        { timeout: 10_000 },
      )
      .toBe(true)

    let releaseFirstMove!: () => void
    const firstMove = new Promise<void>((resolve) => {
      releaseFirstMove = resolve
    })
    let calls = 0
    const relayMovedSpy = vi.spyOn(RemoteServer.prototype, 'relayMoved').mockImplementation(() => {
      calls++
      return calls === 1 ? firstMove : Promise.resolve()
    })
    const discoverySpy = vi.spyOn(DiscoveryRequests.prototype, 'setEnabled')

    try {
      // Start move #1 so it suspends inside relayMoved(), then queue move #2 behind it.
      harness.send({
        type: 'remote-host:relay',
        enabled: true,
        officialEnabled: false,
        communityEnabled: true,
        mode: 'auto',
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      })
      await expect.poll(() => calls, { timeout: 10_000 }).toBe(1)
      harness.send({
        type: 'remote-host:relay',
        enabled: true,
        officialEnabled: false,
        communityEnabled: true,
        mode: 'priority',
        owns: [{ id: 'own-1', name: 'Office', url: OWN, pin: null, key: ACCESS_KEY }],
      })

      discoverySpy.mockClear()
      const mainSocketsBeforeStop = harness.relays.relay(MAIN).sockets.length
      const ownSocketsBeforeStop = harness.relays.relay(OWN).sockets.length

      // Resolve move #1 and send stop-serving in the same turn.
      releaseFirstMove()
      harness.send({ type: 'remote-host:stop-serving', requestId: 102 })
      await expect
        .poll(
          () =>
            harness.messages.some(
              (msg) => msg.type === 'remote-host:stop-serving' && msg.requestId === 102,
            ),
          { timeout: 5_000 },
        )
        .toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 60))

      expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(OWN).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(MAIN).sockets).toHaveLength(mainSocketsBeforeStop)
      expect(harness.relays.relay(OWN).sockets).toHaveLength(ownSocketsBeforeStop)
      expect(discoverySpy.mock.calls.some(([enabled]) => enabled === true)).toBe(false)
    } finally {
      releaseFirstMove()
      relayMovedSpy.mockRestore()
      discoverySpy.mockRestore()
    }
  })

  it('does not revive switches or discovery when token, discoverable, relay, and stop-serving arrive in the same turn', async () => {
    const { harness } = await createHarness({
      relayInit: {
        officialEnabled: false,
        communityEnabled: true,
        token: null,
        relayToken: null,
      },
    })

    // Cold start with token = null has opened no relay sockets yet.
    expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)

    const discoverySpy = vi.spyOn(DiscoveryRequests.prototype, 'setEnabled')
    try {
      // Deliver token + discoverable + relay + stop-serving synchronously in the same turn.
      harness.send({ type: 'remote-host:token', token: 'tok-1', relay: null })
      harness.send({ type: 'remote-host:discoverable', enabled: true })
      harness.send({
        type: 'remote-host:relay',
        enabled: true,
        officialEnabled: false,
        communityEnabled: true,
        mode: 'auto',
      })
      harness.send({ type: 'remote-host:stop-serving', requestId: 103 })

      await expect
        .poll(
          () =>
            harness.messages.some(
              (msg) => msg.type === 'remote-host:stop-serving' && msg.requestId === 103,
            ),
          { timeout: 5_000 },
        )
        .toBe(true)

      await new Promise((resolve) => setTimeout(resolve, 60))

      expect(harness.relays.relay(MAIN).hosts.has(harness.relayId)).toBe(false)
      expect(harness.relays.relay(MAIN).sockets).toHaveLength(0)
      expect(discoverySpy.mock.calls.some(([enabled]) => enabled === true)).toBe(false)
    } finally {
      discoverySpy.mockRestore()
    }
  })
})

describe('startRemoteHost file-transfer display names', () => {
  const transferEventsFor = (harness: Harness, transferId: string) =>
    harness.messages
      .filter(
        (msg): msg is Extract<RemoteHostToMain, { type: 'remote-host:file-transfer-event' }> =>
          msg.type === 'remote-host:file-transfer-event' && msg.item.id === transferId,
      )
      .map((msg) => msg.item)

  it('preserves renamed Save As op.name across pull-file progress and done events', async () => {
    const { harness } = await createHarness()
    let now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      mockState.pullRemoteFileToPath = async (_open, _hostId, _params, options) => {
        now += 200
        options?.onProgress?.({ bytesReceived: 64, totalBytes: 128 })
        now += 200
        return { filename: 'report.log', bytesWritten: 128, sha256: 'abc' }
      }

      harness.send({
        type: 'remote-host:file-transfer-start',
        transferId: 'dl-file-renamed',
        hostId: 'host-1',
        op: {
          kind: 'pull-file',
          path: '/remote/report.log',
          destPath: '/tmp/downloads/report-backup.log',
          name: 'report-backup.log',
        },
      })

      await expect
        .poll(
          () => transferEventsFor(harness, 'dl-file-renamed').some((item) => item.state === 'done'),
          { timeout: 5_000 },
        )
        .toBe(true)

      const events = transferEventsFor(harness, 'dl-file-renamed')
      expect(events.map((e) => e.state)).toEqual(['running', 'running', 'done'])
      expect(events.map((e) => e.name)).toEqual([
        'report-backup.log',
        'report-backup.log',
        'report-backup.log',
      ])
      expect(events[1]).toMatchObject({
        state: 'running',
        bytesDone: 64,
        bytesTotal: 128,
      })
      expect(events[2]).toMatchObject({
        state: 'done',
        name: 'report-backup.log',
        bytesDone: 128,
        bytesTotal: 128,
        savedPath: '/tmp/downloads/report-backup.log',
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('falls back to res.filename on pull-file done when op.name is empty, blank, or omitted', async () => {
    const { harness } = await createHarness()
    mockState.pullRemoteFileToPath = async () => ({
      filename: 'report.log',
      bytesWritten: 256,
      sha256: 'abc',
    })

    const cases: { id: string; name: string | undefined }[] = [
      { id: 'dl-file-empty', name: '' },
      { id: 'dl-file-blank', name: '   ' },
      { id: 'dl-file-omitted', name: undefined },
    ]

    for (const c of cases) {
      harness.send({
        type: 'remote-host:file-transfer-start',
        transferId: c.id,
        hostId: 'host-1',
        op: {
          kind: 'pull-file',
          path: '/remote/report.log',
          destPath: '/tmp/downloads/other.log',
          name: c.name as string,
        },
      })
    }

    for (const c of cases) {
      await expect
        .poll(() => transferEventsFor(harness, c.id).some((item) => item.state === 'done'), {
          timeout: 5_000,
        })
        .toBe(true)
      const events = transferEventsFor(harness, c.id)
      expect(events[0]).toMatchObject({ state: 'running', name: '' })
      expect(events[events.length - 1]).toMatchObject({
        state: 'done',
        name: 'report.log',
        savedPath: '/tmp/downloads/other.log',
      })
    }
  })

  it('preserves renamed Save As op.name across pull-archive progress and done events', async () => {
    const { harness } = await createHarness()
    let now = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      mockState.pullRemoteArchiveToPath = async (_open, _hostId, params, options) => {
        now += 200
        options?.onProgress?.({ bytesReceived: 256, totalBytes: null })
        now += 200
        return {
          archiveName: params.archiveName?.endsWith('.zip')
            ? 'logs.zip'
            : `${params.archiveName ?? 'logs'}.zip`,
          entryCount: 3,
          bytesWritten: 512,
        }
      }

      harness.send({
        type: 'remote-host:file-transfer-start',
        transferId: 'dl-archive-no-ext',
        hostId: 'host-1',
        op: {
          kind: 'pull-archive',
          paths: ['/remote/logs'],
          archiveName: 'logs-backup',
          destPath: '/tmp/downloads/logs-backup',
          name: 'logs-backup',
        },
      })
      harness.send({
        type: 'remote-host:file-transfer-start',
        transferId: 'dl-archive-renamed-zip',
        hostId: 'host-1',
        op: {
          kind: 'pull-archive',
          paths: ['/remote/logs'],
          archiveName: 'custom-archive.zip',
          destPath: '/tmp/downloads/custom-archive.zip',
          name: 'custom-archive.zip',
        },
      })

      for (const [id, expectedName, destPath] of [
        ['dl-archive-no-ext', 'logs-backup', '/tmp/downloads/logs-backup'],
        ['dl-archive-renamed-zip', 'custom-archive.zip', '/tmp/downloads/custom-archive.zip'],
      ] as const) {
        await expect
          .poll(() => transferEventsFor(harness, id).some((item) => item.state === 'done'), {
            timeout: 5_000,
          })
          .toBe(true)
        const events = transferEventsFor(harness, id)
        expect(events.map((e) => e.state)).toEqual(['running', 'running', 'done'])
        expect(events.map((e) => e.name)).toEqual([expectedName, expectedName, expectedName])
        expect(events[2]).toMatchObject({
          state: 'done',
          kind: 'archive',
          name: expectedName,
          bytesDone: 512,
          bytesTotal: 512,
          savedPath: destPath,
        })
      }
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('falls back to res.archiveName on pull-archive done when op.name is empty, blank, or omitted', async () => {
    const { harness } = await createHarness()
    mockState.pullRemoteArchiveToPath = async () => ({
      archiveName: 'logs.zip',
      entryCount: 2,
      bytesWritten: 1024,
    })

    const cases: { id: string; name: string | undefined }[] = [
      { id: 'dl-archive-empty', name: '' },
      { id: 'dl-archive-blank', name: '   ' },
      { id: 'dl-archive-omitted', name: undefined },
    ]

    for (const c of cases) {
      harness.send({
        type: 'remote-host:file-transfer-start',
        transferId: c.id,
        hostId: 'host-1',
        op: {
          kind: 'pull-archive',
          paths: ['/remote/logs'],
          destPath: '/tmp/downloads/other.zip',
          name: c.name as string,
        },
      })
    }

    for (const c of cases) {
      await expect
        .poll(() => transferEventsFor(harness, c.id).some((item) => item.state === 'done'), {
          timeout: 5_000,
        })
        .toBe(true)
      const events = transferEventsFor(harness, c.id)
      expect(events[0]).toMatchObject({ state: 'running', name: '' })
      expect(events[events.length - 1]).toMatchObject({
        state: 'done',
        name: 'logs.zip',
        savedPath: '/tmp/downloads/other.zip',
      })
    }
  })

  it('preserves renamed op.name on pull-file and pull-archive error and cancel events', async () => {
    const { harness } = await createHarness()

    mockState.pullRemoteFileToPath = async (_open, _hostId, params, options) => {
      if (params.path === '/remote/fail.log') {
        throw new Error('disk full')
      }
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('Transfer cancelled')), {
          once: true,
        })
      })
    }
    mockState.pullRemoteArchiveToPath = async (_open, _hostId, params, options) => {
      if (params.paths[0] === '/remote/fail-dir') {
        throw new Error('permission denied')
      }
      return await new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('Archive cancelled')), {
          once: true,
        })
      })
    }

    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'dl-file-err',
      hostId: 'host-1',
      op: {
        kind: 'pull-file',
        path: '/remote/fail.log',
        destPath: '/tmp/downloads/renamed-err.log',
        name: 'renamed-err.log',
      },
    })
    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'dl-file-cancel',
      hostId: 'host-1',
      op: {
        kind: 'pull-file',
        path: '/remote/slow.log',
        destPath: '/tmp/downloads/renamed-cancel.log',
        name: 'renamed-cancel.log',
      },
    })
    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'dl-archive-err',
      hostId: 'host-1',
      op: {
        kind: 'pull-archive',
        paths: ['/remote/fail-dir'],
        destPath: '/tmp/downloads/renamed-err.zip',
        name: 'renamed-err.zip',
      },
    })
    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'dl-archive-cancel',
      hostId: 'host-1',
      op: {
        kind: 'pull-archive',
        paths: ['/remote/slow-dir'],
        destPath: '/tmp/downloads/renamed-cancel.zip',
        name: 'renamed-cancel.zip',
      },
    })

    // Wait until both running events have started, then cancel the two slow transfers.
    await expect
      .poll(
        () =>
          transferEventsFor(harness, 'dl-file-cancel').length > 0 &&
          transferEventsFor(harness, 'dl-archive-cancel').length > 0,
        { timeout: 5_000 },
      )
      .toBe(true)
    harness.send({ type: 'remote-host:file-transfer-cancel', transferId: 'dl-file-cancel' })
    harness.send({ type: 'remote-host:file-transfer-cancel', transferId: 'dl-archive-cancel' })

    for (const [id, expectedState, expectedName, expectedError] of [
      ['dl-file-err', 'error', 'renamed-err.log', 'disk full'],
      ['dl-file-cancel', 'cancelled', 'renamed-cancel.log', 'Transfer cancelled'],
      ['dl-archive-err', 'error', 'renamed-err.zip', 'permission denied'],
      ['dl-archive-cancel', 'cancelled', 'renamed-cancel.zip', 'Archive cancelled'],
    ] as const) {
      await expect
        .poll(() => transferEventsFor(harness, id).some((item) => item.state === expectedState), {
          timeout: 5_000,
        })
        .toBe(true)
      const events = transferEventsFor(harness, id)
      expect(events[events.length - 1]).toMatchObject({
        state: expectedState,
        name: expectedName,
        error: expectedError,
      })
    }
  })

  it('uses res.savedName on push-file done and falls back to op.name when empty', async () => {
    const { harness } = await createHarness()
    mockState.pushLocalFileToRemote = async (_open, _hostId, params) => ({
      done: true,
      savedName: params.filename === 'empty-saved.log' ? '' : 'report (1).log',
      savedPath: '/remote/inbox/report (1).log',
      bytesWritten: 42,
      sha256: 'def',
    })

    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'ul-renamed',
      hostId: 'host-1',
      op: {
        kind: 'push-file',
        localPath: '/tmp/report.log',
        filename: 'report.log',
        name: 'report.log',
      },
    })
    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'ul-fallback',
      hostId: 'host-1',
      op: {
        kind: 'push-file',
        localPath: '/tmp/empty-saved.log',
        filename: 'empty-saved.log',
        name: 'empty-saved.log',
      },
    })

    await expect
      .poll(() => transferEventsFor(harness, 'ul-renamed').some((item) => item.state === 'done'), {
        timeout: 5_000,
      })
      .toBe(true)
    await expect
      .poll(() => transferEventsFor(harness, 'ul-fallback').some((item) => item.state === 'done'), {
        timeout: 5_000,
      })
      .toBe(true)

    const renamedEvents = transferEventsFor(harness, 'ul-renamed')
    expect(renamedEvents[renamedEvents.length - 1]).toMatchObject({
      state: 'done',
      name: 'report (1).log',
      savedPath: '/remote/inbox/report (1).log',
    })
    const fallbackEvents = transferEventsFor(harness, 'ul-fallback')
    expect(fallbackEvents[fallbackEvents.length - 1]).toMatchObject({
      state: 'done',
      name: 'empty-saved.log',
    })
  })

  it('preserves op.name and emits an error if file-transfer-start arrives before init', async () => {
    const { harness } = await createHarness({ deferInit: true })

    harness.send({
      type: 'remote-host:file-transfer-start',
      transferId: 'dl-before-init',
      hostId: 'host-1',
      op: {
        kind: 'pull-file',
        path: '/remote/report.log',
        destPath: '/tmp/downloads/report-backup.log',
        name: 'report-backup.log',
      },
    })

    const events = transferEventsFor(harness, 'dl-before-init')
    expect(events.map((e) => e.state)).toEqual(['running', 'error'])
    expect(events[1]).toMatchObject({
      state: 'error',
      name: 'report-backup.log',
      error: 'Remote host is not running',
    })
  })
})
