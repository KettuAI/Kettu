import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import { importRelayKey, newRelaySeed, relayHostId, type HostRelay } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { isRelayAtOrigin } from './start'
import { extractOwnRelayKey, listOwnRelayHosts, relaySupportsHosts } from './discovery'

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
    expect(
      isRelayAtOrigin(
        {
          id: relayId,
          urls: [MAIN],
          owns: [
            { id: 'primary', name: 'Primary', url: 'https://other.example.com' },
            { id: 'backup', name: 'Backup', url: OWN },
          ],
        },
        OWN,
      ),
    ).toBe(true)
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

describe('self-hosted web relay discovery helpers', () => {
  const ORIGIN = 'https://own.example.com'
  const KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'

  it('extracts access keys directly or from same-origin relay links and rejects other origins', () => {
    expect(extractOwnRelayKey(KEY, ORIGIN)).toEqual({ ok: true, key: KEY })
    expect(extractOwnRelayKey(`${ORIGIN}#key=${KEY}`, ORIGIN)).toEqual({ ok: true, key: KEY })
    expect(extractOwnRelayKey(`https://other.example.com#key=${KEY}`, ORIGIN)).toEqual({
      ok: false,
      reason: 'other_relay',
    })
    expect(extractOwnRelayKey('not-a-key', ORIGIN)).toEqual({ ok: false, reason: 'invalid' })
  })

  it('detects hosts feature and lists online unpaired hosts via Bearer access key', async () => {
    const hostPub = new Uint8Array(32).fill(7)
    const relayId = 'aeiscmkbkfqxdamrugy4dupb6e'
    const keyB64Url = Buffer.from(hostPub).toString('base64url')
    const fetchJson = vi.fn(async (url: string, token?: string | null) => {
      if (url.endsWith('/v1')) {
        return {
          status: 200,
          body: {
            relay: 'kettu',
            protocol: 1,
            regions: [],
            features: ['access-key', 'hosts', 'drain'],
          },
        }
      }
      if (url.endsWith('/v1/hosts')) {
        if (token !== KEY) return { status: 401, body: { error: 'unauthorized' } }
        return {
          status: 200,
          body: {
            hosts: [{ id: relayId, key: keyB64Url, name: 'LinuxBox', platform: 'linux' }],
          },
        }
      }
      return { status: 404, body: null }
    })

    expect(await relaySupportsHosts(ORIGIN, fetchJson)).toBe(true)
    const ok = await listOwnRelayHosts({ origin: ORIGIN, accessKey: KEY, paired: [], fetchJson })
    expect(ok.state).toBe('ok')
    if (ok.state === 'ok') {
      expect(ok.hosts).toHaveLength(1)
      expect(ok.hosts[0]).toMatchObject({
        relayId,
        name: 'LinuxBox',
        platform: 'linux',
        relays: [ORIGIN],
      })
    }
    const refused = await listOwnRelayHosts({
      origin: ORIGIN,
      accessKey: 'krk_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      paired: [],
      fetchJson,
    })
    expect(refused).toEqual({ state: 'signed_out' })
  })
})
