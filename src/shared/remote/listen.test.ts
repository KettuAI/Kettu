import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, relaysTurnedOn } from '../settings'
import { checkListen, listenText, parseListenText, readListen } from './listen'

describe('where direct connections listen', () => {
  it('reads interfaces, families and addresses as typed, and writes them back', () => {
    for (const text of ['tailscale0', 'eth0/ipv4', 'eth0/ipv6', '100.64.0.1', 'fd7a::1']) {
      expect(listenText(parseListenText(text)!)).toBe(text)
    }
    expect(parseListenText('[FD7A:0::1]')).toEqual({ address: 'fd7a::1' })
    expect(parseListenText('Local Area Connection')).toEqual({
      interface: 'Local Area Connection',
    })
  })

  it('takes no wildcard, multicast, link-local or broken address', () => {
    for (const text of ['0.0.0.0', '::', '[::]', '0:0::0', '::ffff:0.0.0.0', '224.0.0.1']) {
      expect(parseListenText(text)).toBeNull()
    }
    for (const text of ['fe80::1', '300.1.1.1', '1.2.3', 'a/b/ipv4', '', 'lo,eth0', 'eth0,,lo']) {
      expect(parseListenText(text)).toBeNull()
    }
    expect(typeof checkListen([{ address: '0.0.0.0' }])).toBe('string')
    expect(typeof checkListen([{ interface: 'a' }, { interface: 'a' }])).toBe('string')
    expect(typeof checkListen([{ interface: 'lo,eth0' }])).toBe('string')
  })

  it('reads a missing pick as every address, and a damaged one as none', () => {
    expect(readListen(undefined)).toBeNull()
    expect(readListen(null)).toBeNull()
    for (const damaged of ['all', 7, {}, [{ address: '::' }], [null]]) {
      expect(readListen(damaged)).toEqual([])
    }
    expect(readListen([{ interface: 'ts0' }, 'x'])).toEqual([{ interface: 'ts0' }])
  })
})

describe('the relays a computer still uses', () => {
  const own = (id: string, enabled: boolean) => ({
    id,
    name: null,
    url: `https://${id}.example.com`,
    pin: null,
    enabled,
  })
  const remote = (changes: Partial<typeof DEFAULT_SETTINGS.remote>) => ({
    ...DEFAULT_SETTINGS.remote,
    officialRelay: false,
    communityRelay: false,
    ownRelays: [],
    relayOrder: [],
    ...changes,
  })

  it('names every relay turned on, and none when all are off', () => {
    expect(relaysTurnedOn(remote({}), true)).toEqual([])
    expect(relaysTurnedOn(remote({ officialRelay: true }), true)).toEqual(['official'])
    expect(relaysTurnedOn(remote({ communityRelay: true }), true)).toEqual(['community'])
    expect(
      relaysTurnedOn(
        remote({
          officialRelay: true,
          communityRelay: true,
          ownRelays: [own('a', true), own('b', false)],
        }),
        true,
      ),
    ).toEqual(['official', 'community', { name: null, url: 'https://a.example.com' }])
  })

  it('counts only own relays in local mode', () => {
    const both = remote({ officialRelay: true, communityRelay: true })
    expect(relaysTurnedOn(both, false)).toEqual([])
    expect(relaysTurnedOn({ ...both, ownRelays: [own('a', true)] }, false)).toHaveLength(1)
  })
})
