import { describe, expect, it } from 'vitest'
import type { PairedDevice } from './device'
import type { DiscoveredHosts } from './discovery'
import type { HostConnection } from './hosts'
import {
  parseSessionReports,
  privateAddress,
  SESSION_VIAS,
  type P2pNodeDiagnostics,
  type SessionVia,
} from './sessions'
import type { RemoteStatus } from './status'
import {
  computerNodeId,
  deviceNodeId,
  disconnectPlan,
  fleetTopology,
  linkDirection,
  linksOf,
  localTopology,
  pathChange,
  pathKindOf,
  relayNodeId,
  remoteDesktopAllowed,
  type TopoComputer,
  type Topology,
  type TopoRelay,
} from './topology'

const HZ = 'https://hz3.relay.example'
const HK = 'https://hk2.relay.example'
const MAIN = 'https://relay.example'
const OWN = 'https://relay.own.example'

function device(id: string, name: string, kind = 'ios'): PairedDevice {
  return {
    id,
    publicKey: 'pk',
    name,
    kind,
    platform: 'iOS 27.2',
    model: '',
    addedAt: 0,
    lastConnectedAt: 1,
    account: null,
  }
}

function status(fields: Partial<RemoteStatus>): RemoteStatus {
  return {
    state: 'on',
    hostName: 'Mac',
    systemName: 'Mac',
    devices: [],
    online: [],
    plainTextKey: false,
    direct: { state: 'off' },
    relay: {
      state: 'on',
      relays: [
        {
          id: 'hz3',
          url: HZ,
          name: 'Hangzhou 3',
          group: 'official',
          connection: { state: 'connected' },
          rtt: 18,
        },
        {
          id: 'hk2',
          url: HK,
          name: 'Hong Kong 2',
          group: 'community',
          connection: { state: 'connected' },
          rtt: 34,
        },
        { id: 'main', url: MAIN, connection: { state: 'connected' }, rtt: 61 },
      ],
      ownRelays: [
        { url: OWN, name: null, pinned: false, version: null, rtt: 46, web: false, keyEnd: null },
      ],
    },
    ...fields,
  }
}

const self = (fields: Partial<TopoComputer> = {}): TopoComputer => ({
  hostId: null,
  name: 'Mac',
  platform: 'darwin',
  online: true,
  self: true,
  status: null,
  ...fields,
})

describe('session reports', () => {
  it('keeps only private, link-local and VPN addresses', () => {
    for (const ok of ['192.168.31.8', '10.0.0.4', '172.20.1.1', '100.84.12.7', '::ffff:10.1.2.3']) {
      expect(privateAddress(ok)).not.toBeNull()
    }
    for (const ok of ['fd7a:115c:a1e0::1', 'fe80::1%en0', '::1']) {
      expect(privateAddress(ok)).not.toBeNull()
    }
    for (const bad of [
      '8.8.8.8',
      '203.0.113.7',
      '100.128.0.1',
      '2001:db8::1',
      '',
      'host.example',
    ]) {
      expect(privateAddress(bad)).toBeNull()
    }
  })

  it('drops a public address, and any address of a relayed session, where reports cross', () => {
    const parsed = parseSessionReports([
      {
        device: 'a',
        via: 'direct',
        address: '203.0.113.7',
        rtt: 9,
        since: 1,
        bytesIn: 2,
        bytesOut: 3,
      },
      {
        device: 'b',
        via: 'lan-direct',
        address: '192.168.1.9',
        rtt: 2,
        since: 1,
        bytesIn: 0,
        bytesOut: 0,
      },
      {
        device: 'c',
        via: 'official-relay',
        relay: `${HZ}/path?x=1`,
        address: '10.0.0.1',
        rtt: 1,
        since: 1,
      },
      { device: 'd', via: 'teleport', rtt: 1, since: 1 },
    ])!
    expect(parsed.map((report) => report.device)).toEqual(['a', 'b', 'c'])
    expect(parsed[0]!.address).toBeUndefined()
    expect(parsed[1]!.address).toBe('192.168.1.9')
    expect(parsed[2]!.address).toBeUndefined()
    expect(parsed[2]!.relay).toBe(HZ)
    expect(JSON.stringify(parsed)).not.toContain('203.0.113.7')
  })

  it('maps all eight inbound paths to the seven path kinds', () => {
    expect(SESSION_VIAS.map(pathKindOf)).toEqual([
      'direct',
      'direct',
      'ssh',
      'p2p',
      'own',
      'official',
      'community',
      'main',
    ])
    expect(SESSION_VIAS.filter((via) => !remoteDesktopAllowed(via))).toEqual([
      'community-relay',
      'main-relay',
    ])
  })

  it('validates P2P link status and Data Lane traffic reports across process boundaries', () => {
    const parsed = parseSessionReports([
      {
        device: 'a',
        via: 'official-relay',
        relay: HZ,
        rtt: 22,
        since: 10,
        bytesIn: 5_000,
        bytesOut: 9_000,
        dataBytesIn: 4_200,
        dataBytesOut: 8_100,
        dataLane: {
          via: 'p2p',
          relay: `${HK}/ignored-for-p2p`,
          streams: 2,
          bytesIn: 4_200,
          bytesOut: 8_100,
        },
        p2p: { state: 'failed', reason: 'symmetric_nat', retryAt: 50_000 },
      },
      {
        device: 'b',
        via: 'official-relay',
        relay: HZ,
        rtt: 19,
        since: 12,
        dataLane: {
          via: 'own-relay',
          relay: `${OWN}/lane?x=1`,
          streams: 1,
        },
        p2p: { state: 'teleported' },
      },
    ])!
    expect(parsed).toHaveLength(2)
    expect(parsed[0]).toMatchObject({
      dataBytesIn: 4_200,
      dataBytesOut: 8_100,
      dataLane: { via: 'p2p', streams: 2, bytesIn: 4_200, bytesOut: 8_100 },
      p2p: { state: 'failed', reason: 'symmetric_nat', retryAt: 50_000 },
    })
    expect(parsed[0]!.dataLane?.relay).toBeUndefined()
    expect(parsed[1]!.dataLane).toEqual({ via: 'own-relay', relay: OWN, streams: 1 })
    expect(parsed[1]!.p2p).toBeUndefined()
  })
})

describe('localTopology', () => {
  const viaRelay: Record<SessionVia, string | undefined> = {
    'lan-direct': undefined,
    direct: undefined,
    ssh: undefined,
    p2p: undefined,
    'own-relay': OWN,
    'official-relay': HZ,
    'community-relay': HK,
    'main-relay': MAIN,
  }

  it('draws each session into this computer through the relay it came by', () => {
    const devices = SESSION_VIAS.map((via, index) => device(`d${index}`, via))
    const topology = localTopology({
      computers: [
        self({
          status: status({
            devices,
            online: devices.map((entry) => entry.id),
            sessions: SESSION_VIAS.map((via, index) => ({
              device: `d${index}`,
              via,
              ...(viaRelay[via] ? { relay: viaRelay[via] } : {}),
              rtt: 10 + index,
              since: 100,
              bytesIn: 1,
              bytesOut: 2,
            })),
          }),
        }),
      ],
    })
    const center = computerNodeId(null)
    expect(topology.center).toBe(center)
    expect(topology.links).toHaveLength(8)
    for (const [index, via] of SESSION_VIAS.entries()) {
      const link = topology.links.find((entry) => entry.from === deviceNodeId(`d${index}`))!
      expect(link.to).toBe(center)
      expect(link.via).toBe(via)
      expect(link.path).toBe(pathKindOf(via))
      expect(link.relay).toBe(viaRelay[via] ? relayNodeId(viaRelay[via]) : undefined)
      expect(link.rttScope).toBe('end')
    }
    const pools = Object.fromEntries(topology.relays.map((relay) => [relay.origin, relay.pool]))
    expect(pools).toEqual({ [HZ]: 'official', [HK]: 'community', [MAIN]: 'main', [OWN]: 'own' })
    expect(topology.relays.find((relay) => relay.origin === HZ)?.name).toBe('Hangzhou 3')
  })

  it('keeps the standby, and the relay a P2P session signals through', () => {
    const phone = device('p', 'Phone', 'android')
    const topology = localTopology({
      computers: [
        self({
          status: status({
            devices: [phone],
            online: ['p'],
            sessions: [
              {
                device: 'p',
                via: 'p2p',
                rtt: 31,
                since: 1,
                bytesIn: 0,
                bytesOut: 0,
                standby: { via: 'community-relay', relay: HK },
              },
            ],
          }),
        }),
      ],
    })
    const [link] = topology.links
    expect(link?.standby).toEqual({
      via: 'community-relay',
      path: 'community',
      relay: relayNodeId(HK),
    })
    expect(link?.signal).toBe(relayNodeId(HK))
  })

  it('collapses offline devices into ends with no link', () => {
    const topology = localTopology({
      computers: [self({ status: status({ devices: [device('x', 'Old phone')], online: [] }) })],
    })
    expect(topology.links).toHaveLength(0)
    expect(topology.ends.find((end) => end.id === deviceNodeId('x'))?.online).toBe(false)
  })

  it('draws a computer connected both ways as one node, with no public address', () => {
    const mason = device('m', 'Mason', 'desktop')
    const connection: HostConnection = {
      state: 'online',
      address: { host: '203.0.113.9', port: 50005 },
      rtt: 12,
    }
    const topology = localTopology({
      computers: [
        self({
          status: status({
            devices: [mason],
            online: ['m'],
            sessions: [
              {
                device: 'm',
                via: 'direct',
                address: '203.0.113.9',
                rtt: 12,
                since: 1,
                bytesIn: 0,
                bytesOut: 0,
              },
            ],
          }),
        }),
        { hostId: 'h1', name: 'Mason', platform: 'darwin', online: true, status: null, connection },
      ],
    })
    const mac = computerNodeId(null)
    const masonNode = computerNodeId('h1')
    expect(topology.ends.filter((end) => end.name === 'Mason')).toHaveLength(1)
    expect(topology.links.map((link) => `${link.from}>${link.to}`).sort()).toEqual(
      [`${mac}>${masonNode}`, `${masonNode}>${mac}`].sort(),
    )
    expect(JSON.stringify(topology)).not.toContain('203.0.113.9')
  })

  it("names this client's relay and says its round trip ends at the relay when unmeasured", () => {
    const topology = localTopology({
      computers: [
        self(),
        {
          hostId: 'h2',
          name: 'Mac mini',
          platform: 'darwin',
          online: true,
          status: null,
          connection: { state: 'online', relay: HZ, region: 'Hangzhou 3' },
        },
      ],
      relayNodes: {
        preference: 'auto',
        official: [{ id: 'hz3', url: HZ, group: 'official', rtt: 21, inUse: true }],
        own: [],
      },
    })
    const [link] = topology.links
    expect(link?.via).toBe('official-relay')
    expect(link?.rtt).toBe(21)
    expect(link?.rttScope).toBe('relay')
    expect(topology.relays[0]?.name).toBe('Hangzhou 3')
  })

  it('surfaces node P2P diagnostics, link P2P failure reason, and Data Lane routes on host and client links', () => {
    const phone = device('p', 'Phone', 'ios')
    const nodeP2p: P2pNodeDiagnostics = {
      available: true,
      nat: 'symmetric_nat',
      stunSources: ['own-relay', 'cloud'],
      stunCount: 3,
    }
    const topology = localTopology({
      p2p: { available: true, nat: 'cone', stunSources: ['cloud'], stunCount: 2 },
      computers: [
        self({
          status: status({
            p2p: nodeP2p,
            devices: [phone],
            online: ['p'],
            sessions: [
              {
                device: 'p',
                via: 'official-relay',
                relay: HZ,
                rtt: 24,
                since: 100,
                bytesIn: 12_000,
                bytesOut: 34_000,
                dataBytesIn: 10_000,
                dataBytesOut: 30_000,
                dataLane: { via: 'own-relay', relay: OWN, streams: 2 },
                p2p: { state: 'failed', reason: 'symmetric_nat', retryAt: 9_000 },
              },
            ],
          }),
        }),
        {
          hostId: 'h2',
          name: 'Studio',
          platform: 'linux',
          online: true,
          status: null,
          connection: {
            state: 'online',
            peer: true,
            standbyRelay: HK,
            rtt: 11,
            bytesIn: 8_000,
            bytesOut: 16_000,
            dataBytesIn: 7_500,
            dataBytesOut: 15_000,
            dataLane: { via: 'p2p', streams: 1 },
            p2p: { state: 'connected' },
          },
        },
      ],
    })
    expect(topology.p2p).toEqual(nodeP2p)
    const inbound = topology.links.find((entry) => entry.from === deviceNodeId('p'))!
    expect(inbound).toMatchObject({
      via: 'official-relay',
      dataBytesIn: 10_000,
      dataBytesOut: 30_000,
      dataLane: { via: 'own-relay', path: 'own', relay: relayNodeId(OWN), streams: 2 },
      p2p: { state: 'failed', reason: 'symmetric_nat', retryAt: 9_000 },
    })
    expect(linksOf(topology, relayNodeId(OWN)).map((entry) => entry.id)).toEqual([inbound.id])

    const outbound = topology.links.find((entry) => entry.to === computerNodeId('h2'))!
    // Outbound client counters (`bytesIn: 8_000` downloaded, `bytesOut: 16_000` uploaded) are
    // normalized to TopoLink's host perspective (`bytesOut` = ↓ download, `bytesIn` = ↑ upload).
    expect(outbound).toMatchObject({
      via: 'p2p',
      signal: relayNodeId(HK),
      standby: { relay: relayNodeId(HK) },
      bytesIn: 16_000,
      bytesOut: 8_000,
      dataBytesIn: 15_000,
      dataBytesOut: 7_500,
      dataLane: { via: 'p2p', path: 'p2p', streams: 1 },
      p2p: { state: 'connected' },
    })
  })

  it('keeps self-hosted standby relay in the own pool when a P2P client link upgrades', () => {
    const ownUrl = 'http://127.0.0.1:48000'
    const topology = localTopology({
      computers: [
        self({
          status: status({
            relay: {
              state: 'off',
              ownRelays: [
                {
                  id: 'own1',
                  name: 'Office Relay',
                  url: ownUrl,
                  pinned: false,
                  version: '0.1.0',
                  rtt: 2,
                  web: false,
                  keyEnd: '1234',
                },
              ],
            },
          }),
        }),
        {
          hostId: 'h-own',
          name: 'Linux Workstation',
          platform: 'linux',
          online: true,
          status: null,
          connection: {
            state: 'online',
            peer: true,
            standbyRelay: ownUrl,
            standbyOwn: true,
            rtt: 2,
            p2p: { state: 'connected' },
          },
        },
      ],
    })
    const link = topology.links.find((l) => l.to === computerNodeId('h-own'))
    expect(link?.via).toBe('p2p')
    expect(link?.standby).toEqual({
      via: 'own-relay',
      path: 'own',
      relay: relayNodeId(ownUrl),
    })
    expect(link?.signal).toBe(relayNodeId(ownUrl))
  })
})

describe("the account's computers", () => {
  const account: DiscoveredHosts = {
    state: 'ok',
    hosts: [{ relayId: 'r1', publicKey: 'pk', name: 'Studio', platform: 'darwin' }],
    computers: [
      { name: 'Added', platform: 'darwin', state: 'added' },
      { name: 'Laptop', platform: 'darwin', state: 'remote_off' },
      { name: 'Box', platform: 'linux', state: 'offline', lastSeenAt: 5 },
      { name: 'Paired', platform: 'darwin', state: 'remote_off' },
    ],
  }
  const added: TopoComputer = {
    hostId: 'h1',
    name: 'Added',
    platform: 'darwin',
    online: false,
    status: null,
  }

  it('draws the ones not added yet with no link, and none twice', () => {
    // Paired is a desktop connected to this computer as a device already.
    const own = self({ status: status({ devices: [device('p', 'Paired', 'desktop')] }) })
    for (const draw of [localTopology, fleetTopology]) {
      const view = draw({ computers: [own, added], account })
      expect(view.ends.filter((end) => end.account)).toEqual([
        expect.objectContaining({ name: 'Studio', account: 'available', relayId: 'r1' }),
        expect.objectContaining({ name: 'Laptop', account: 'remote_off' }),
        expect.objectContaining({ name: 'Box', account: 'offline', online: false, lastSeen: 5 }),
      ])
      expect(view.ends.filter((end) => end.name === 'Paired')).toHaveLength(1)
      expect(view.ends.filter((end) => end.name === 'Added')).toHaveLength(1)
      expect(view.links).toEqual([])
    }
  })

  it('draws none while the account could not be read', () => {
    for (const state of ['signed_out', 'unavailable'] as const) {
      const view = localTopology({ computers: [self()], account: { state } })
      expect(view.ends).toHaveLength(1)
    }
  })
})

describe('fleetTopology', () => {
  it('uses each host report, falls back to the client link, and says why', () => {
    const phone = device('p', 'Phone')
    const mini: TopoComputer = {
      hostId: 'mini',
      name: 'Mac mini',
      platform: 'darwin',
      online: true,
      status: status({
        devices: [phone, device('self-client', 'Mac', 'desktop')],
        online: ['p', 'self-client'],
        sessions: [
          {
            device: 'p',
            via: 'official-relay',
            relay: HZ,
            rtt: 24,
            since: 1,
            bytesIn: 0,
            bytesOut: 0,
          },
          {
            device: 'self-client',
            via: 'official-relay',
            relay: HZ,
            rtt: 21,
            since: 1,
            bytesIn: 0,
            bytesOut: 0,
          },
        ],
      }),
      connection: { state: 'online', relay: HZ },
    }
    const old: TopoComputer = {
      hostId: 'old',
      name: 'tokyo-box',
      platform: 'linux',
      online: true,
      status: status({ devices: [], online: [] }),
      connection: { state: 'online', relay: OWN, own: true },
    }
    const gone: TopoComputer = {
      hostId: 'gone',
      name: 'gpu-box',
      platform: 'linux',
      online: false,
      status: null,
    }
    const topology = fleetTopology({
      computers: [self(), mini, old, gone],
      selfDeviceId: 'self-client',
    })
    const mac = computerNodeId(null)
    const toMini = topology.links.filter((link) => link.to === computerNodeId('mini'))
    expect(toMini.map((link) => [link.from, link.source]).sort()).toEqual(
      [
        [deviceNodeId('p'), 'host'],
        [mac, 'host'],
      ].sort(),
    )
    const toOld = topology.links.find((link) => link.to === computerNodeId('old'))
    expect(toOld?.source).toBe('client')
    expect(toOld?.via).toBe('own-relay')
    const reports = Object.fromEntries(topology.ends.map((end) => [end.id, end.report]))
    expect(reports[computerNodeId('mini')]).toBe('ok')
    expect(reports[computerNodeId('old')]).toBe('old')
    expect(reports[computerNodeId('gone')]).toBe('offline')
  })
})

describe('paired desktops that share a name', () => {
  const session = (id: string) => ({
    device: id,
    via: 'direct' as const,
    rtt: 5,
    since: 1,
    bytesIn: 0,
    bytesOut: 0,
  })
  const reporting = (devices: PairedDevice[]): RemoteStatus =>
    status({
      devices,
      online: devices.map((entry) => entry.id),
      sessions: devices.map((entry) => session(entry.id)),
    })
  const other = (hostId: string, name: string, fields: Partial<TopoComputer> = {}) => ({
    hostId,
    name,
    platform: 'darwin',
    online: true,
    status: null,
    ...fields,
  })
  const linkIds = (topology: Topology): string[] => topology.links.map((link) => link.id).sort()
  const into = (from: string, hostId: string | null = null): string =>
    `${from}>${computerNodeId(hostId)}`

  it('never takes one for the computer that reports it', () => {
    const own = self({ status: reporting([device('d1', 'mac ', 'desktop')]) })
    for (const draw of [localTopology, fleetTopology]) {
      const view = draw({ computers: [own] })
      expect(view.ends.map((end) => end.id)).toEqual([computerNodeId(null), deviceNodeId('d1')])
      expect(linkIds(view)).toEqual([into(deviceNodeId('d1'))])
    }
  })

  it('knows a renamed computer by the id it connects as, under its Kettu name', () => {
    const own = self({ status: reporting([device('d1', 'studio.local', 'desktop')]) })
    const named = (name: string) => other('h1', name, { deviceId: 'd1' })
    for (const draw of [localTopology, fleetTopology]) {
      for (const name of ['Studio', 'Workshop']) {
        const view = draw({ computers: [own, named(name)] })
        expect(view.ends.map((end) => end.name)).toEqual(['Mac', name])
        expect(linkIds(view)).toEqual([into(computerNodeId('h1'))])
      }
    }
  })

  it('takes one for no computer of its name that connects as another device', () => {
    const own = self({ status: reporting([device('d1', 'Studio', 'desktop')]) })
    const view = localTopology({ computers: [own, other('h1', 'Studio', { deviceId: 'd2' })] })
    expect(linkIds(view)).toEqual([into(deviceNodeId('d1'))])
  })

  it('draws two of one name as devices, each with its own link', () => {
    const twins = [device('d1', 'Studio', 'desktop'), device('d2', 'Studio', 'desktop')]
    const computers = [self({ status: reporting(twins) }), other('h1', 'Studio')]
    for (const draw of [localTopology, fleetTopology]) {
      expect(linkIds(draw({ computers }))).toEqual([
        into(deviceNodeId('d1')),
        into(deviceNodeId('d2')),
      ])
    }
  })

  it('takes one for no computer when two have its name', () => {
    const view = fleetTopology({
      computers: [
        self({ status: reporting([device('d1', 'Studio', 'desktop')]) }),
        other('h1', 'Studio'),
        other('h2', 'Studio'),
      ],
    })
    expect(linkIds(view)).toEqual([into(deviceNodeId('d1'))])
  })

  it('takes none for this computer by name when its id is paired too', () => {
    const devices = [device('me', 'Old name', 'desktop'), device('d1', 'Mac', 'desktop')]
    const view = fleetTopology({
      computers: [self(), other('h1', 'Studio', { status: reporting(devices) })],
      selfDeviceId: 'me',
    })
    expect(linkIds(view)).toEqual([
      into(computerNodeId(null), 'h1'),
      into(deviceNodeId('d1'), 'h1'),
    ])
  })

  it('says which computers a device is paired with, this one first', () => {
    const both = device('p', 'Phone')
    const view = fleetTopology({
      computers: [
        other('h1', 'Studio', { status: reporting([both, device('t', 'Tablet')]) }),
        self({ status: reporting([both]) }),
      ],
    })
    const pairedWith = (id: string) =>
      view.ends.find((end) => end.id === deviceNodeId(id))?.pairedWith
    expect(pairedWith('p')).toEqual([null, 'h1'])
    expect(pairedWith('t')).toEqual(['h1'])
  })

  describe('disconnecting an end', () => {
    const plans = (topology: Topology) =>
      Object.fromEntries(topology.ends.map((end) => [end.id, disconnectPlan(topology, end)]))

    it('drops here only what this computer serves or connected to itself', () => {
      const view = fleetTopology({
        computers: [
          self({
            status: reporting([device('p', 'Phone'), device('d1', 'Studio', 'desktop')]),
          }),
          other('h1', 'Studio', {
            status: reporting([device('me', 'Mac', 'desktop'), device('t', 'Tablet')]),
          }),
        ],
        selfDeviceId: 'me',
      })
      expect(plans(view)).toEqual({
        [computerNodeId(null)]: { kind: 'self' },
        [computerNodeId('h1')]: { kind: 'drop', device: 'd1', hostId: 'h1' },
        [deviceNodeId('p')]: { kind: 'drop', device: 'p' },
        [deviceNodeId('t')]: { kind: 'elsewhere', at: computerNodeId('h1') },
      })
    })

    it('has nothing to drop once a computer is disconnected, and says it is', () => {
      const view = localTopology({
        computers: [
          self({ status: reporting([]) }),
          other('h1', 'Studio', {
            online: false,
            connection: { state: 'offline', disconnected: true },
          }),
        ],
      })
      const end = view.ends.find((entry) => entry.id === computerNodeId('h1'))!
      expect(end.disconnected).toBe(true)
      expect(disconnectPlan(view, end)).toBeNull()
    })
  })
})

describe('a device paired with several computers', () => {
  const seen = (...times: (number | null)[]) => {
    const view = fleetTopology({
      computers: times.map((lastConnectedAt, i) => {
        const report = status({ devices: [{ ...device('p', 'Phone'), lastConnectedAt }] })
        return i === 0
          ? self({ status: report })
          : self({ hostId: `h${i}`, name: `Host ${i}`, self: false, status: report })
      }),
    })
    return view.ends.find((end) => end.id === deviceNodeId('p'))?.lastSeen
  }

  it('was last seen when the latest of them says, whatever their order', () => {
    expect(seen(50, 2, 90)).toBe(90)
    expect(seen(90, 50, 2)).toBe(90)
    expect(seen(null, 50)).toBe(50)
    expect(seen(50, null)).toBe(50)
    expect(seen(null, null)).toBeNull()
  })

  it('is said to connect to the computer its session is with', () => {
    const session = {
      device: 'p',
      via: 'lan-direct' as const,
      rtt: 2,
      since: 1,
      bytesIn: 0,
      bytesOut: 0,
    }
    const directions = (on: 'self' | 'h1') => {
      const report = (here: boolean) =>
        status({ devices: [device('p', 'Phone')], sessions: here ? [session] : [] })
      const view = fleetTopology({
        computers: [
          self({ status: report(on === 'self') }),
          self({ hostId: 'h1', name: 'Studio', self: false, status: report(on === 'h1') }),
        ],
      })
      return view.links.map((link) => linkDirection(view, link))
    }
    expect(directions('self')).toEqual([{ kind: 'here' }])
    expect(directions('h1')).toEqual([{ kind: 'there', name: 'Studio' }])
  })

  it('makes no connection both ways out of links with two computers', () => {
    const [phone, local, studio] = [deviceNodeId('p'), computerNodeId(null), computerNodeId('h1')]
    const link = (from: string, to: string) =>
      ({ id: `${from}>${to}`, from, to }) as Topology['links'][number]
    const view = (...links: Topology['links']): Topology => ({
      center: null,
      ends: [{ id: local, kind: 'computer', name: 'Mac', type: '', online: true, self: true }],
      relays: [],
      links,
    })
    const chain = view(link(phone, local), link(local, studio))
    expect(linkDirection(chain, chain.links[0]!)).toEqual({ kind: 'here' })
    const mutual = view(link(studio, local), link(local, studio))
    expect(linkDirection(mutual, mutual.links[0]!)).toEqual({ kind: 'both' })
  })
})

describe('pathChange', () => {
  const relay = (origin: string, state: TopoRelay['state'] = 'connected'): TopoRelay => ({
    id: relayNodeId(origin),
    origin,
    pool: 'official',
    rtt: null,
    state,
    signedIn: [],
  })
  const view = (center: string | null, via: string, relays = [relay(HZ), relay(HK)]): Topology => ({
    center,
    ends: [],
    relays,
    links: [
      {
        id: 'a>b',
        from: 'a',
        to: 'b',
        via: 'official-relay',
        path: 'official',
        relay: relayNodeId(via),
        rtt: null,
        rttScope: 'end',
        since: null,
        source: 'host',
      },
    ],
  })

  it('finds the link that moved and where it was', () => {
    expect(pathChange(view('b', HZ), view('b', HK))).toMatchObject({
      kind: 'moved',
      link: { id: 'a>b' },
      from: { id: relayNodeId(HZ) },
      to: { id: relayNodeId(HK) },
    })
    expect(pathChange(view('b', HZ), view('b', HZ))).toBeNull()
  })

  it('finds a relay that went down', () => {
    expect(pathChange(view('b', HZ), view('b', HZ, [relay(HZ, 'down')]))).toMatchObject({
      kind: 'down',
      relay: { id: relayNodeId(HZ) },
    })
  })

  it('compares nothing between two views', () => {
    const fleet = view(null, HK, [relay(HZ, 'down'), relay(HK)])
    expect(pathChange(view('b', HZ), fleet)).toBeNull()
    expect(pathChange(fleet, view('b', HZ))).toBeNull()
    expect(pathChange(view('b', HZ), view('c', HK))).toBeNull()
  })
})
