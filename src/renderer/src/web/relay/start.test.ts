import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import { importRelayKey, newRelaySeed, relayHostId, type HostRelay } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { isRelayAtOrigin } from './start'

vi.mock('../hosted/config', () => ({
  relayUrl: 'https://relay.kettu.sh',
}))

const { relayDial, RelayMiss } = await import('../hosted/hosts')

const cleanups: (() => void)[] = []

afterEach(() => {
  vi.unstubAllGlobals()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

describe('web relay client dual-relay support', () => {
  it('accepts dual-relay hosts whose relay.own matches the page origin in addition to relay.urls', () => {
    const OWN = 'https://own.example.com'
    const MAIN = 'https://relay.kettu.sh'
    const relayId = 'aeiscmkbkfqxdamrugy4dupb6e'

    expect(isRelayAtOrigin({ id: relayId, urls: [MAIN], own: { url: OWN } }, OWN)).toBe(true)
    expect(isRelayAtOrigin({ id: relayId, urls: [MAIN], own: { url: OWN } }, `${OWN}/`)).toBe(true)
    expect(isRelayAtOrigin({ id: relayId, urls: [OWN] }, OWN)).toBe(true)
    expect(isRelayAtOrigin({ id: relayId, urls: [MAIN] }, OWN)).toBe(false)
    expect(
      isRelayAtOrigin(
        { id: relayId, urls: [MAIN], own: { url: 'https://other.example.com' } },
        OWN,
      ),
    ).toBe(false)
  })
})

describe('hosted web relayDial with dual-relay own endpoint while signed out', () => {
  it('dials a usable token:null own relay endpoint instead of failing with signed_out', async () => {
    const OWN = 'https://own.example.com'
    const MAIN = 'https://relay.kettu.sh'
    const ACCESS_KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
    const relays = new FakeRelays()
    relays.relay(OWN).useAccessKey(ACCESS_KEY)

    const relayKey = await importRelayKey(await newRelaySeed())
    const relayId = await relayHostId(relayKey.publicKey)
    const ownHost = new RelayHost({
      main: OWN,
      own: { id: 'own', url: OWN },
      id: relayId,
      key: relayKey,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      log: () => {},
    })
    ownHost.start()
    ownHost.setToken(ACCESS_KEY)
    cleanups.push(() => ownHost.stop())
    await expect.poll(() => relays.relay(OWN).hosts.has(relayId)).toBe(true)

    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          return relays.openSocket(url) as unknown as WebSocket
        }
      },
    )

    const dualRelay: HostRelay = { id: relayId, urls: [MAIN], own: { url: OWN } }
    const missed: (string | null)[] = []
    const dial = relayDial(
      dualRelay,
      async () => null,
      (problem) => missed.push(problem),
      {
        endpoints: () => [{ url: MAIN }, { url: OWN, token: null }],
        dialed: () => {},
        drained: () => {},
      },
    )
    const transport = await dial()
    cleanups.push(() => transport.close())

    expect(missed).toEqual([null])
    expect(relays.relay(OWN).deviceTokens).toEqual([null])
    expect(relays.relay(MAIN).sockets).toHaveLength(0)

    // Without any tokenless own relay endpoint, signing out still fails with signed_out.
    const officialOnlyMissed: (string | null)[] = []
    const officialOnlyDial = relayDial(
      { id: relayId, urls: [MAIN] },
      async () => null,
      (problem) => officialOnlyMissed.push(problem),
      {
        endpoints: () => [{ url: MAIN }],
        dialed: () => {},
        drained: () => {},
      },
    )
    await expect(officialOnlyDial()).rejects.toBeInstanceOf(RelayMiss)
    expect(officialOnlyMissed).toEqual(['signed_out'])
  })
})
