import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from '@shared/remote/fake-relay'
import type { Paired } from '@shared/remote/pair'
import { encodePairing, PAIRING_VERSION, type PairingPayload } from '@shared/remote/pairing'
import { importRelayKey, newRelaySeed, relayHostId, type HostRelay } from '@shared/remote/relay'
import { RelayHost } from '@shared/remote/relay-host'
import type { HostPoolOptions } from '../host-pool'
import type { LaunchOptions } from '../launch'
import type { WebDevice } from '../storage'
import type { AccountHosts, HostedHost } from '../hosted/hosts'
import { isRelayAtOrigin, startRelayPage, type RelayPageBase } from './start'
import { extractOwnRelayKey, listOwnRelayHosts, relaySupportsHosts } from './discovery'

vi.mock('../hosted/config', () => ({
  relayUrl: 'https://relay.kettu.sh',
}))

/** What the browser keeps and shows, in place of IndexedDB, React and the app. */
const page = vi.hoisted(() => ({
  device: null as unknown,
  records: new Map<string, unknown>(),
  rendered: null as unknown,
  launched: null as unknown,
  pool: null as unknown,
  pair: null as unknown,
}))

vi.mock('../storage', () => ({
  HOSTED_STORE: 'hosted',
  loadDevice: async () => page.device,
  saveDevice: async (device: unknown) => {
    page.device = device
  },
  keepStorage: async () => true,
  run: async (_mode: string, work: (store: unknown) => unknown) =>
    work({
      get: (key: string) => page.records.get(key),
      put: (value: unknown, key: string) => void page.records.set(key, value),
    }),
}))
vi.mock('../launch', () => ({
  launchApp: async (options: unknown) => {
    page.launched = options
  },
}))
vi.mock('../host-pool', () => ({
  HostPool: {
    start: async (options: unknown, paired: unknown) => {
      page.pool = { options, paired }
      return { onChanged: () => () => {}, connected: () => [] }
    },
  },
}))
vi.mock('../pairing-page', () => ({ PairingPage: () => null }))
vi.mock('react-dom/client', () => ({
  createRoot: () => ({
    render: (element: { props: unknown }) => {
      page.rendered = element.props
    },
    unmount: () => {},
  }),
}))
vi.mock('@renderer/stores/settings', () => ({ initSettings: async () => {} }))
vi.mock('@shared/remote/pair', () => ({
  pair: (...args: unknown[]) => (page.pair as (...all: unknown[]) => unknown)(...args),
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

describe('self-hosted relay page start', () => {
  const ORIGIN = 'https://own.example.com'
  const RECORD = `hosts:relay:${ORIGIN}`
  const IDS = ['aeiscmkbkfqxdamrugy4dupb6e', 'beiscmkbkfqxdamrugy4dupb6e'] as const
  const KEPT_DEVICE = {
    key: { privateKey: new Uint8Array(32).fill(9), publicKey: new Uint8Array(32).fill(8) },
    host: null,
  } as unknown as WebDevice

  const computer = (index: 0 | 1, name: string): HostedHost => ({
    hostKey: new Uint8Array(32).fill(index + 1),
    relay: { id: IDS[index], urls: [ORIGIN] },
    name,
    deviceName: 'Browser',
  })
  const codeFor = (host: HostedHost): PairingPayload => ({
    version: PAIRING_VERSION,
    hostKey: host.hostKey,
    secret: new Uint8Array(32).fill(5),
    addresses: [],
    relay: host.relay,
  })
  const accept = (host: HostedHost) => async (): Promise<Paired> =>
    ({
      opened: { channel: { close: () => {} } },
      welcome: {
        host: { name: host.name },
        device: { name: host.deviceName },
        relay: host.relay,
      },
      later: [],
    }) as unknown as Paired

  interface Shown {
    initial: PairingPayload | null
    onBack: (() => void) | null
    onPair(
      code: PairingPayload,
      progress: (state: unknown) => void,
      signal?: AbortSignal,
    ): Promise<boolean>
  }
  const pairing = (): Shown | null => page.rendered as Shown | null
  const app = (): LaunchOptions | null => page.launched as LaunchOptions | null
  const beside = () =>
    page.pool as { options: HostPoolOptions; paired?: { relayId: string; paired: Paired } }
  const kept = (): AccountHosts | undefined => page.records.get(RECORD) as AccountHosts | undefined

  /** Opens the relay's page at `path`, as a load or a refresh does. */
  const open = async (
    path: string,
    features: string[] = [],
  ): Promise<{ replace: ReturnType<typeof vi.fn>; replaceState: ReturnType<typeof vi.fn> }> => {
    page.rendered = null
    page.launched = null
    const url = new URL(path, ORIGIN)
    const replace = vi.fn()
    const replaceState = vi.fn()
    vi.stubGlobal('location', {
      origin: url.origin,
      href: url.href,
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
      replace,
    })
    vi.stubGlobal('history', { replaceState, state: null })
    vi.stubGlobal('window', { location, history, addEventListener: () => {} })
    vi.stubGlobal('fetch', async () =>
      Response.json({ relay: 'kettu', protocol: 1, regions: [], features }),
    )
    await startRelayPage({
      settings: {},
      browser: { browser: 'Chrome', system: 'macOS' },
      client: {},
      root: {},
    } as unknown as RelayPageBase)
    return { replace, replaceState }
  }
  const keep = (...hosts: HostedHost[]): void => {
    page.device = KEPT_DEVICE
    page.records.set(RECORD, { hosts, current: hosts[0]?.relay.id ?? null })
  }

  afterEach(() => {
    page.device = null
    page.records.clear()
    page.pair = null
  })

  const first = computer(0, 'First')
  const second = computer(1, 'Second')

  it('pairs a first computer, with nothing to go back to before', async () => {
    const { replaceState } = await open('/')
    expect(pairing()?.onBack).toBeNull()
    page.pair = accept(first)
    expect(await pairing()!.onPair(codeFor(first), () => {})).toBe(true)
    expect(kept()).toMatchObject({ hosts: [{ name: 'First' }], current: IDS[0] })
    expect(replaceState).toHaveBeenCalledWith(null, '', '/')
    expect(app()?.relayId).toBe(IDS[0])
  })

  it.each([[[]], [['hosts']]])(
    'shows pairing at the pairing address with a computer kept, and a way back (features %j)',
    async (features) => {
      keep(first)
      const { replace } = await open('/pair', features)
      expect(app()).toBeNull()
      expect(pairing()?.initial).toBeNull()
      pairing()!.onBack!()
      expect(replace).toHaveBeenCalledWith('/')
      // The address alone still opens the kept computer.
      await open('/', features)
      expect(pairing()).toBeNull()
      expect(app()?.relayId).toBe(IDS[0])
    },
  )

  it('shows the computer just paired beside the earlier one, also after a refresh', async () => {
    keep(first)
    const { replaceState } = await open(`/pair#${encodePairing(codeFor(second))}`)
    expect(pairing()?.initial).toEqual(codeFor(second))
    page.pair = accept(second)
    expect(await pairing()!.onPair(codeFor(second), () => {})).toBe(true)
    expect(replaceState).toHaveBeenCalledWith(null, '', '/')
    expect(app()?.relayId).toBe(IDS[0])
    // The connection pairing opened is the new computer's, not the page's own.
    expect(app()?.paired).toBeNull()
    expect(beside().options.hosts.map((host) => host.name)).toEqual(['Second'])
    expect(beside().paired?.relayId).toBe(IDS[1])
    await open('/')
    expect(app()?.relayId).toBe(IDS[0])
    expect(beside().options.hosts.map((host) => host.name)).toEqual(['Second'])
    expect(beside().paired).toBeUndefined()
    expect(kept()?.hosts.map((host) => host.name)).toEqual(['First', 'Second'])
  })

  it('keeps one entry for a computer paired again', async () => {
    keep(first, second)
    await open('/pair')
    page.pair = accept({ ...first, name: 'Renamed' })
    await pairing()!.onPair(codeFor(first), () => {})
    expect(
      kept()
        ?.hosts.map((host) => host.name)
        .sort(),
    ).toEqual(['Renamed', 'Second'])
    expect(kept()?.current).toBe(IDS[0])
  })

  it('keeps a computer another tab paired while this page was open', async () => {
    keep(first)
    await open('/pair')
    const third: HostedHost = {
      ...computer(1, 'Other tab'),
      hostKey: new Uint8Array(32).fill(3),
      relay: { id: 'other-tab', urls: [ORIGIN] },
    }
    page.records.set(RECORD, { hosts: [first, third], current: third.relay.id })
    page.pair = accept(second)
    await pairing()!.onPair(codeFor(second), () => {})
    expect(kept()?.hosts.map((host) => host.name)).toEqual(['First', 'Other tab', 'Second'])
  })

  it('leaves the kept computers alone when the code fails or pairing is left midway', async () => {
    keep(first)
    await open('/pair')
    const before = structuredClone(kept())
    page.pair = async () => null
    expect(await pairing()!.onPair(codeFor(second), () => {})).toBe(false)

    const leaving = new AbortController()
    const close = vi.fn()
    page.pair = async () => {
      leaving.abort()
      return { opened: { channel: { close } } }
    }
    expect(await pairing()!.onPair(codeFor(second), () => {}, leaving.signal)).toBe(false)
    expect(close).toHaveBeenCalledOnce()
    expect(kept()).toEqual(before)
    expect(app()).toBeNull()
  })
})
