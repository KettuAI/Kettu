// Tests for hosted web relayDial: signed-out dual-relay hosts still dial tokenless own relays.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RelayProblem } from '@shared/remote/hosts'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { HostRelay } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import { importRelayKey, newRelaySeed, relayHostId } from '@shared/remote/relay'

vi.mock('./config', () => ({
  relayUrl: 'https://relay.kettu.sh',
}))

const { RelayMiss, relayDial } = await import('./hosts')
import type { DialRegions } from './hosts'

const MAIN = 'https://relay.kettu.sh'
const OWN = 'https://own.example.com'
const OWN_ACCESS_KEY = 'krk_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('hosted relayDial when signed out', () => {
  it('fails with signed_out when no tokenless own-relay endpoint is available', async () => {
    const opened: string[] = []
    class RecordingSocket {
      constructor(url: string) {
        opened.push(url)
      }
    }
    vi.stubGlobal('WebSocket', RecordingSocket)

    const problems: (RelayProblem | null)[] = []
    const relay: HostRelay = { id: 'host-1', urls: [MAIN] }
    const regions: DialRegions = {
      endpoints: () => [{ url: MAIN }],
      dialed: () => {},
      drained: () => {},
    }

    const dial = relayDial(
      relay,
      async () => null,
      (p) => problems.push(p),
      regions,
    )
    await expect(dial()).rejects.toThrow(RelayMiss)
    expect(problems).toEqual(['signed_out'])
    expect(opened).toEqual([])
  })

  it('dials a dual-relay host via its tokenless own relay even when signed out', async () => {
    const relays = new FakeRelays()
    relays.relay(MAIN).mode = 'silent'
    relays.relay(OWN).useAccessKey(OWN_ACCESS_KEY)

    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    const host = new RelayHost({
      main: OWN,
      own: { id: 'own', url: OWN },
      id,
      key,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      log: () => {},
    })
    host.start()
    host.setToken(OWN_ACCESS_KEY)
    await expect.poll(() => relays.relay(OWN).hosts.has(id)).toBe(true)

    const openedUrls: string[] = []
    class FakeBrowserWebSocket {
      constructor(url: string) {
        openedUrls.push(url)
        return relays.openSocket(url) as unknown as FakeBrowserWebSocket
      }
    }
    vi.stubGlobal('WebSocket', FakeBrowserWebSocket)

    try {
      const problems: (RelayProblem | null)[] = []
      const relay: HostRelay = { id, urls: [MAIN], own: { url: OWN } }
      const regions: DialRegions = {
        endpoints: () => [{ url: MAIN }, { url: OWN, token: null }],
        dialed: () => {},
        drained: () => {},
      }

      const dial = relayDial(
        relay,
        async () => null,
        (p) => problems.push(p),
        regions,
      )
      const transport = await dial()
      transport.close()

      expect(problems).toEqual([null])
      expect(openedUrls).toHaveLength(1)
      expect(openedUrls[0]).toContain('own.example.com')
      expect(relays.relay(MAIN).deviceTokens).toEqual([])
      expect(relays.relay(OWN).deviceTokens).toEqual([null])
    } finally {
      host.stop()
    }
  })
})
