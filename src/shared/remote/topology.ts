// The network topology Settings draws: computers, devices and relays as nodes, connections as
// links. It is put together from what the hosts report of their device sessions and what this
// computer knows of its own connections to other hosts, and it carries only what they know:
// a peer's public address never gets here, and a direct connection keeps its address only when it
// is a private one.

import type { PairedDevice } from './device'
import type { DiscoveredHosts } from './discovery'
import { isHostDisconnected, type ClientRelayNodes, type HostConnection } from './hosts'
import { relayOrigin } from './relay'
import {
  isRelayVia,
  privateAddress,
  type DataLaneReport,
  type DeviceSessionReport,
  type P2pLinkStatus,
  type P2pNodeDiagnostics,
  type SessionVia,
} from './sessions'
import type { RemoteStatus } from './status'

/** How a link is drawn: its color. Direct covers the LAN and the owner's VPN or own addresses. */
export type PathKind = 'direct' | 'p2p' | 'ssh' | 'own' | 'official' | 'community' | 'main'

export const PATH_KINDS: readonly PathKind[] = [
  'direct',
  'p2p',
  'ssh',
  'own',
  'official',
  'community',
  'main',
]

export type RelayPool = 'own' | 'official' | 'community' | 'main'

export function pathKindOf(via: SessionVia): PathKind {
  switch (via) {
    case 'lan-direct':
    case 'direct':
      return 'direct'
    case 'p2p':
      return 'p2p'
    case 'ssh':
      return 'ssh'
    case 'own-relay':
      return 'own'
    case 'official-relay':
      return 'official'
    case 'community-relay':
      return 'community'
    case 'main-relay':
      return 'main'
  }
}

/** Whether Remote Desktop may stream over `via`: the sponsor pool and the main relay carry none. */
export function remoteDesktopAllowed(via: SessionVia): boolean {
  return via !== 'community-relay' && via !== 'main-relay'
}

export type RelayState = 'connected' | 'connecting' | 'standby' | 'down'

export interface TopoRelay {
  /** `relay:<origin>`. */
  id: string
  origin: string
  pool: RelayPool
  /** The region's name or the own relay's name; absent for one only its domain names. */
  name?: string
  names?: Record<string, string>
  /** The round trip from the computer that reported it, in milliseconds. */
  rtt: number | null
  state: RelayState
  /** The computers (node ids) signed in to it. */
  signedIn: string[]
}

export interface TopoEnd {
  /** `computer:<hostId|local>` or `device:<deviceId>`. */
  id: string
  kind: 'computer' | 'device'
  name: string
  /** A device's kind (`ios`, `android`, `web`, `desktop`) or a computer's platform. */
  type: string
  /** A device's system, as "iOS 27.2". */
  system?: string
  online: boolean
  /** When it was last connected, for one offline. */
  lastSeen?: number | null
  /** This computer, as opposed to another one it connects to. */
  self?: true
  /** The host id of a computer, null for this one. */
  hostId?: string | null
  /** A device's id on the host it is paired with. */
  deviceId?: string
  /** The host ids of the computers a device is paired with, this one (null) first. */
  pairedWith?: (string | null)[]
  /**
   * For a computer in the all-computers view: whether its sessions are known, or why not. `old`
   * is a version that does not report them; `offline` is not reached now.
   */
  report?: 'ok' | 'offline' | 'old'
  /**
   * One of the account's computers this client has not added: `available` to connect to, signed in
   * with `remote_off`, or `offline`.
   */
  account?: 'available' | 'remote_off' | 'offline'
  /** An `available` one's id on the relay, to connect to it by. */
  relayId?: string
  /** A computer the user disconnected this one from, until they reconnect it. */
  disconnected?: true
}

export interface TopoStandby {
  via: SessionVia
  path: PathKind
  /** The relay node's id, when it is one. */
  relay?: string
}

export interface TopoDataLane {
  via: SessionVia
  path: PathKind
  /** The relay node's id, when the Data Lane runs through a relay. */
  relay?: string
  streams: number
  bytesIn?: number
  bytesOut?: number
}

export interface TopoLink {
  id: string
  /** The end that connected: a device, or a computer as a client. */
  from: string
  /** The computer it connected to. */
  to: string
  via: SessionVia
  path: PathKind
  /** The relay node's id, for a relayed link. */
  relay?: string
  rtt: number | null
  /** `end`: the round trip end to end; `relay`: only to the relay, all this side knows. */
  rttScope: 'end' | 'relay'
  since: number | null
  /** Bytes the host received and sent, when it reported them. */
  bytesIn?: number
  bytesOut?: number
  /** Bytes carried specifically on companion Data Lanes (`role: 'data'`), when any. */
  dataBytesIn?: number
  dataBytesOut?: number
  /** Active companion Data Lane (`kettu-data` or direct/relay `role: 'data'`) when open. */
  dataLane?: TopoDataLane
  /** Per-link WebRTC P2P negotiation state and last failure reason. */
  p2p?: P2pLinkStatus
  /** A private LAN or VPN address of the device, for a direct link. */
  address?: string
  standby?: TopoStandby
  /** The relay that carried a P2P link's signaling, which it keeps as its standby. */
  signal?: string
  /** Who told: the host of an inbound session, or this computer of its own connection. */
  source: 'host' | 'client'
  /** The connected end's id among the devices paired with `to`, for a session `to` reported. */
  device?: string
}

export interface Topology {
  /** The computer the local view centers on; null for all computers. */
  center: string | null
  ends: TopoEnd[]
  relays: TopoRelay[]
  links: TopoLink[]
  /** Local WebRTC P2P and zero-third-party STUN diagnostics for the viewed center computer. */
  p2p?: P2pNodeDiagnostics
}

export const relayNodeId = (origin: string): string => `relay:${origin}`
export const deviceNodeId = (id: string): string => `device:${id}`
export const computerNodeId = (hostId: string | null): string => `computer:${hostId ?? 'local'}`
export const accountNodeId = (key: string): string => `account:${key}`

/** One computer as the views know it. */
export interface TopoComputer {
  hostId: string | null
  name: string
  platform: string
  online: boolean
  self?: boolean
  /** Its remote access status, with its device sessions, when this client could read it. */
  status: RemoteStatus | null
  /** This client's connection to it, for a computer other than this one. */
  connection?: HostConnection
  /** When this client last reached it. */
  lastOnlineAt?: number | null
  /** Added over SSH, which this client reaches it through. */
  ssh?: boolean
  /** The device id it connects to other computers as, when it said. */
  deviceId?: string
}

export interface TopologyInput {
  /**
   * Every computer this client added, this one marked `self`. The local view centers on the
   * first, which is the one Settings shows.
   */
  computers: TopoComputer[]
  /** The relays this client knows, for naming the ones it connects through. */
  relayNodes?: ClientRelayNodes | null
  /** The main relay's origin, which this client's links through it name. */
  mainRelayUrl?: string | null
  /** The id this computer is paired with on other hosts as a device, when known. */
  selfDeviceId?: string | null
  /** What the account lists, to draw its computers that are not added too. */
  account?: DiscoveredHosts | null
  /** Client-process P2P/STUN diagnostics fallback when `center.status` is absent. */
  p2p?: P2pNodeDiagnostics | null
}

const sameName = (a: string, b: string): boolean =>
  a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase()

class Builder {
  readonly ends = new Map<string, TopoEnd>()
  readonly relays = new Map<string, TopoRelay>()
  readonly links: TopoLink[] = []

  constructor(private readonly input: TopologyInput) {}

  relayFor(origin: string, pool: RelayPool): string {
    const id = relayNodeId(origin)
    if (this.relays.has(id)) return id
    const clientNode =
      pool === 'own'
        ? this.input.relayNodes?.own.find((node) => relayOrigin(node.origin) === origin)
        : this.input.relayNodes?.official.find((node) => relayOrigin(node.url) === origin)
    this.relays.set(id, {
      id,
      origin,
      pool,
      ...(clientNode?.name ? { name: clientNode.name } : {}),
      ...(clientNode && 'names' in clientNode && clientNode.names
        ? { names: clientNode.names }
        : {}),
      rtt: clientNode?.rtt ?? null,
      state: 'connected',
      signedIn: [],
    })
    return id
  }

  /** The relays a computer reports it signs in to, with their state and its round trip. */
  addRelays(computer: string, status: RemoteStatus): void {
    const relay = status.relay
    if (!relay) return
    const add = (
      url: string,
      pool: RelayPool,
      rtt: number | null | undefined,
      state: RelayState,
      name?: string,
      names?: Record<string, string>,
    ): void => {
      const origin = relayOrigin(url)
      if (!origin) return
      const id = relayNodeId(origin)
      const known = this.relays.get(id)
      if (known) {
        if (!known.signedIn.includes(computer) && state === 'connected') {
          known.signedIn.push(computer)
        }
        // The worst state any computer reports is the one drawn: a relay down for one is down.
        if (state === 'down' || (known.state !== 'down' && state === 'connected')) {
          known.state = state
        }
        if (known.rtt === null && typeof rtt === 'number') known.rtt = rtt
        if (!known.name && name) known.name = name
        return
      }
      this.relays.set(id, {
        id,
        origin,
        pool,
        ...(name ? { name } : {}),
        ...(names ? { names } : {}),
        rtt: typeof rtt === 'number' ? rtt : null,
        state,
        signedIn: state === 'connected' ? [computer] : [],
      })
    }
    if (relay.state === 'on') {
      for (const entry of relay.relays) {
        const pool: RelayPool =
          entry.group === 'official'
            ? 'official'
            : entry.group === 'community'
              ? 'community'
              : 'main'
        add(entry.url, pool, entry.rtt, relayState(entry.connection.state), entry.name, entry.names)
      }
      for (const entry of relay.available ?? []) {
        if (entry.connection.state !== 'standby') continue
        const pool: RelayPool = entry.group === 'community' ? 'community' : 'official'
        add(entry.url, pool, entry.rtt, 'standby', entry.name, entry.names)
      }
    }
    const own = relay.ownRelays ?? (relay.own ? [relay.own] : [])
    for (const entry of own) {
      if (entry.enabled === false) continue
      const state: RelayState = entry.connection
        ? relayState(entry.connection.state)
        : entry.rtt !== null
          ? 'connected'
          : 'connecting'
      add(entry.url, 'own', entry.rtt, state, entry.name ?? undefined)
    }
  }

  /** A device `computer` is paired with. */
  device(device: PairedDevice, online: boolean, computer: TopoComputer): string {
    const id = deviceNodeId(device.id)
    const known = this.ends.get(id)
    if (known) {
      known.online ||= online
      // Each computer knows only its own sessions with the device: the latest of them all counts.
      if (device.lastConnectedAt !== null) {
        known.lastSeen = Math.max(known.lastSeen ?? 0, device.lastConnectedAt)
      }
      if (computer.self) known.pairedWith?.unshift(computer.hostId)
      else known.pairedWith?.push(computer.hostId)
      return id
    }
    this.ends.set(id, {
      id,
      kind: 'device',
      name: device.name,
      type: device.kind,
      ...(device.platform ? { system: device.platform } : {}),
      online,
      lastSeen: device.lastConnectedAt,
      deviceId: device.id,
      pairedWith: [computer.hostId],
    })
    return id
  }

  computer(computer: TopoComputer): string {
    const id = computerNodeId(computer.hostId)
    if (!this.ends.has(id)) {
      this.ends.set(id, {
        id,
        kind: 'computer',
        name: computer.name,
        type: computer.platform,
        online: computer.online,
        ...(computer.lastOnlineAt !== undefined ? { lastSeen: computer.lastOnlineAt } : {}),
        ...(computer.self ? { self: true as const } : {}),
        hostId: computer.hostId,
        ...(isHostDisconnected(computer.connection) ? { disconnected: true as const } : {}),
      })
    }
    return id
  }

  /**
   * A desktop device that is one of the computers: the same node, connected the other way. The id
   * a computer says it connects as tells for sure. Without one, default names repeat, so a name tells only when one computer and one paired desktop have it, and a
   * computer is never one of the devices paired with it.
   */
  computerOfDevice(device: PairedDevice): string | null {
    const { computers, selfDeviceId } = this.input
    const pairs = (computer: TopoComputer, id: string): boolean =>
      computer.status?.devices.some((entry) => entry.id === id) ?? false
    if (selfDeviceId && device.id === selfDeviceId) {
      const self = computers.find((computer) => computer.self)
      if (self && !pairs(self, device.id)) return computerNodeId(self.hostId)
    }
    if (device.kind !== 'desktop') return null
    const known = computers.find((computer) => computer.deviceId === device.id)
    if (known && !pairs(known, device.id)) return computerNodeId(known.hostId)
    const [match, ...others] = computers.filter((computer) => sameName(computer.name, device.name))
    if (!match || others.length > 0 || pairs(match, device.id)) return null
    // It connects as another device than this one.
    if (match.deviceId) return null
    // This computer's id already names the device it is.
    if (match.self && selfDeviceId && computers.some((entry) => pairs(entry, selfDeviceId))) {
      return null
    }
    const twin = computers.some((computer) =>
      computer.status?.devices.some(
        (entry) =>
          entry.kind === 'desktop' && entry.id !== device.id && sameName(entry.name, device.name),
      ),
    )
    return twin ? null : computerNodeId(match.hostId)
  }

  /** The device sessions `computer` reports, as links into it. */
  addSessions(computer: TopoComputer, to: string): void {
    const status = computer.status
    if (!status) return
    const online = new Set(status.online)
    const sessions = new Map((status.sessions ?? []).map((report) => [report.device, report]))
    for (const device of status.devices) {
      const asComputer = this.computerOfDevice(device)
      const report = sessions.get(device.id)
      if (asComputer) {
        if (report) this.links.push(this.sessionLink(report, asComputer, to))
        continue
      }
      const id = this.device(device, online.has(device.id), computer)
      if (report) this.links.push(this.sessionLink(report, id, to))
    }
  }

  private toTopoDataLane(
    lane: DataLaneReport | undefined,
    fromClient = false,
  ): TopoDataLane | undefined {
    if (!lane) return undefined
    const relay =
      lane.relay && isRelayVia(lane.via) ? this.relayFor(lane.relay, poolOf(lane.via)) : undefined
    const bytesIn = fromClient ? lane.bytesOut : lane.bytesIn
    const bytesOut = fromClient ? lane.bytesIn : lane.bytesOut
    return {
      via: lane.via,
      path: pathKindOf(lane.via),
      ...(relay ? { relay } : {}),
      streams: lane.streams,
      ...(bytesIn !== undefined ? { bytesIn } : {}),
      ...(bytesOut !== undefined ? { bytesOut } : {}),
    }
  }

  sessionLink(report: DeviceSessionReport, from: string, to: string): TopoLink {
    const relay =
      report.relay && isRelayVia(report.via)
        ? this.relayFor(report.relay, poolOf(report.via))
        : undefined
    const standby = report.standby
      ? {
          via: report.standby.via,
          path: pathKindOf(report.standby.via),
          ...(report.standby.relay && isRelayVia(report.standby.via)
            ? { relay: this.relayFor(report.standby.relay, poolOf(report.standby.via)) }
            : {}),
        }
      : undefined
    const dataLane = this.toTopoDataLane(report.dataLane)
    const address =
      report.via === 'lan-direct' || report.via === 'direct' ? privateAddress(report.address) : null
    return {
      id: `${from}>${to}`,
      from,
      to,
      via: report.via,
      path: pathKindOf(report.via),
      ...(relay ? { relay } : {}),
      rtt: report.rtt,
      rttScope: 'end',
      since: report.since,
      bytesIn: report.bytesIn,
      bytesOut: report.bytesOut,
      ...(report.dataBytesIn !== undefined ? { dataBytesIn: report.dataBytesIn } : {}),
      ...(report.dataBytesOut !== undefined ? { dataBytesOut: report.dataBytesOut } : {}),
      ...(dataLane ? { dataLane } : {}),
      ...(report.p2p ? { p2p: report.p2p } : {}),
      ...(address ? { address } : {}),
      ...(standby ? { standby } : {}),
      ...(report.via === 'p2p' && standby?.relay ? { signal: standby.relay } : {}),
      source: 'host',
      device: report.device,
    }
  }

  /** The account's computers that are not drawn yet, whether as a computer or as a device. */
  addAccount(): void {
    const account = this.input.account
    if (account?.state !== 'ok') return
    const add = (id: string, name: string, type: string, rest: Partial<TopoEnd>): void => {
      if (this.ends.has(id)) return
      for (const end of this.ends.values()) {
        const computer = end.kind === 'computer' || end.type === 'desktop'
        if (computer && sameName(end.name, name)) return
      }
      this.ends.set(id, { id, kind: 'computer', name, type, online: false, ...rest })
    }
    for (const host of account.hosts) {
      add(accountNodeId(host.relayId), host.name, host.platform, {
        online: true,
        account: 'available',
        relayId: host.relayId,
      })
    }
    for (const { name, platform, state, lastSeenAt } of account.computers ?? []) {
      if (state === 'added') continue
      add(accountNodeId(name), name, platform, {
        account: state,
        online: state === 'remote_off',
        ...(lastSeenAt !== undefined ? { lastSeen: lastSeenAt } : {}),
      })
    }
  }

  /** This client's own connection to `computer`, unless its host already reported it. */
  relayViaFor(origin: string, own?: boolean): SessionVia {
    if (own) return 'own-relay'
    const known = this.relays.get(relayNodeId(origin))
    if (known) {
      return known.pool === 'own'
        ? 'own-relay'
        : known.pool === 'official'
          ? 'official-relay'
          : known.pool === 'community'
            ? 'community-relay'
            : 'main-relay'
    }
    return relayViaOf(origin, this.input)
  }

  addClientLink(computer: TopoComputer, from: string, to: string): void {
    const connection = computer.connection
    if (!connection || connection.state !== 'online') return
    if (this.links.some((link) => link.from === from && link.to === to)) return
    const via = clientVia(computer, connection, this.input)
    const relay =
      'relay' in connection && isRelayVia(via)
        ? this.relayFor(relayOrigin(connection.relay) ?? connection.relay, poolOf(via))
        : undefined
    if (relay && 'region' in connection && connection.region) {
      const node = this.relays.get(relay)
      if (node && !node.name) node.name = connection.region
      if (node && !node.names && connection.regionNames) node.names = connection.regionNames
    }
    const standbyOrigin = connection.standbyRelay ? relayOrigin(connection.standbyRelay) : null
    const standbyVia = standbyOrigin ? this.relayViaFor(standbyOrigin, connection.standbyOwn) : null
    const standby =
      standbyOrigin && standbyVia
        ? {
            via: standbyVia,
            path: pathKindOf(standbyVia),
            relay: this.relayFor(standbyOrigin, poolOf(standbyVia)),
          }
        : undefined
    const address =
      'address' in connection && (via === 'lan-direct' || via === 'direct')
        ? privateAddress(connection.address.host)
        : null
    const dataLane = this.toTopoDataLane(connection.dataLane, true)
    // `HostConnection` counts from the client's side (`bytesIn` = downloaded from host,
    // `bytesOut` = uploaded to host); normalize to `TopoLink`'s host perspective (`bytesOut` = ↓,
    // `bytesIn` = ↑).
    this.links.push({
      id: `${from}>${to}`,
      from,
      to,
      via,
      path: pathKindOf(via),
      ...(relay ? { relay } : {}),
      // The session's own pings time the path end to end; without one, the relay's leg is known.
      rtt: connection.rtt ?? (relay ? (this.relays.get(relay)?.rtt ?? null) : null),
      rttScope: connection.rtt !== undefined || !relay ? 'end' : 'relay',
      since: computer.lastOnlineAt ?? null,
      ...(connection.bytesOut !== undefined ? { bytesIn: connection.bytesOut } : {}),
      ...(connection.bytesIn !== undefined ? { bytesOut: connection.bytesIn } : {}),
      ...(connection.dataBytesOut !== undefined ? { dataBytesIn: connection.dataBytesOut } : {}),
      ...(connection.dataBytesIn !== undefined ? { dataBytesOut: connection.dataBytesIn } : {}),
      ...(dataLane ? { dataLane } : {}),
      ...(connection.p2p ? { p2p: connection.p2p } : {}),
      ...(address ? { address } : {}),
      ...(standby ? { standby } : {}),
      ...(via === 'p2p' && standby?.relay ? { signal: standby.relay } : {}),
      source: 'client',
    })
  }

  done(center: string | null, p2p?: P2pNodeDiagnostics | null): Topology {
    return {
      center,
      ends: [...this.ends.values()],
      relays: [...this.relays.values()],
      links: this.links,
      ...(p2p ? { p2p } : {}),
    }
  }
}

function relayState(state: string): RelayState {
  if (state === 'connected') return 'connected'
  if (state === 'connecting') return 'connecting'
  return 'down'
}

function poolOf(via: SessionVia): RelayPool {
  return via === 'own-relay'
    ? 'own'
    : via === 'official-relay'
      ? 'official'
      : via === 'main-relay'
        ? 'main'
        : 'community'
}

/** The relay path a client connection through `origin` took, by what this client knows of it. */
function relayViaOf(origin: string, input: TopologyInput): SessionVia {
  if (input.relayNodes?.own.some((node) => relayOrigin(node.origin) === origin)) return 'own-relay'
  const main = input.mainRelayUrl ? relayOrigin(input.mainRelayUrl) : null
  if (main && origin === main) return 'main-relay'
  const node = input.relayNodes?.official.find((entry) => relayOrigin(entry.url) === origin)
  if (node?.id === 'main') return 'main-relay'
  return node?.group === 'official' ? 'official-relay' : 'community-relay'
}

function clientVia(
  computer: TopoComputer,
  connection: Extract<HostConnection, { state: 'online' }>,
  input: TopologyInput,
): SessionVia {
  if (computer.ssh) return 'ssh'
  if ('peer' in connection) return 'p2p'
  if ('relay' in connection) {
    if (connection.own) return 'own-relay'
    return relayViaOf(relayOrigin(connection.relay) ?? connection.relay, input)
  }
  return privateAddress(connection.address.host) ? 'lan-direct' : 'direct'
}

/**
 * One computer at the center: the devices connected to it, from its report, and, for this
 * computer, the computers it connects to. A computer connected both ways is one node.
 */
export function localTopology(input: TopologyInput): Topology {
  const builder = new Builder(input)
  const center = input.computers[0]
  if (!center) return builder.done(null)
  const centerId = builder.computer(center)
  for (const computer of input.computers) if (computer !== center) builder.computer(computer)
  if (center.status) builder.addRelays(centerId, center.status)
  builder.addSessions(center, centerId)
  for (const computer of input.computers) {
    if (computer === center) continue
    builder.addClientLink(computer, centerId, computerNodeId(computer.hostId))
  }
  builder.addAccount()
  return builder.done(centerId, center.status?.p2p ?? (center.self ? input.p2p : null))
}

/**
 * Every computer this client added: each one's device sessions as it reports them, and this
 * client's own connections to the ones that report none.
 */
export function fleetTopology(input: TopologyInput): Topology {
  const builder = new Builder(input)
  const self = input.computers.find((computer) => computer.self) ?? null
  for (const computer of input.computers) {
    const id = builder.computer(computer)
    const end = builder.ends.get(id)!
    end.report = computer.status?.sessions
      ? 'ok'
      : !computer.online && !computer.self
        ? 'offline'
        : computer.status
          ? 'old'
          : 'offline'
  }
  for (const computer of input.computers) {
    if (computer.status) builder.addRelays(computerNodeId(computer.hostId), computer.status)
  }
  for (const computer of input.computers) {
    builder.addSessions(computer, computerNodeId(computer.hostId))
  }
  if (self) {
    const selfId = computerNodeId(self.hostId)
    for (const computer of input.computers) {
      if (computer === self) continue
      builder.addClientLink(computer, selfId, computerNodeId(computer.hostId))
    }
  }
  builder.addAccount()
  return builder.done(null, self?.status?.p2p ?? input.p2p)
}

/** The links a node takes part in, through a relay or straight. */
export function linksOf(topology: Topology, id: string): TopoLink[] {
  return topology.links.filter(
    (link) =>
      link.from === id ||
      link.to === id ||
      link.relay === id ||
      link.dataLane?.relay === id ||
      link.standby?.relay === id ||
      link.signal === id,
  )
}

/** What disconnecting an end does from this computer, or why it cannot be done from here. */
export type DisconnectPlan =
  /** Drop the session of the paired `device`, this computer's connection to `hostId`, or both. */
  | { kind: 'drop'; device?: string; hostId?: string }
  /** The end is the one the user is on. */
  | { kind: 'self' }
  /** Only the computer it is connected to can drop it. */
  | { kind: 'elsewhere'; at: string }

/** How to disconnect `end` from this computer; null when nothing here connects it. */
export function disconnectPlan(topology: Topology, end: TopoEnd): DisconnectPlan | null {
  const here = topology.ends.find((entry) => entry.self)?.id
  const out = topology.links.filter((link) => link.from === end.id)
  if (end.self) return out.length > 0 ? { kind: 'self' } : null
  const device = out.find((link) => link.to === here)?.device
  const added = topology.links.some((link) => link.from === here && link.to === end.id)
  const hostId = added ? end.hostId : null
  if (device || hostId) {
    return { kind: 'drop', ...(device ? { device } : {}), ...(hostId ? { hostId } : {}) }
  }
  const other = out[0]
  return other ? { kind: 'elsewhere', at: other.to } : null
}

/**
 * Which way `link` runs: to this computer, to another one, or `both` when the two ends are also
 * connected the other way.
 */
export function linkDirection(
  topology: Topology,
  link: TopoLink,
): { kind: 'here' | 'both' } | { kind: 'there'; name: string } {
  if (topology.links.some((other) => other.from === link.to && other.to === link.from)) {
    return { kind: 'both' }
  }
  const to = topology.ends.find((end) => end.id === link.to)
  return to?.self ? { kind: 'here' } : { kind: 'there', name: to?.name ?? '' }
}

/** What moved between two readings of a view: a relay that stopped answering, or a link's path. */
export type PathChange =
  | { kind: 'down'; relay: TopoRelay }
  | { kind: 'moved'; link: TopoLink; from?: TopoRelay; to?: TopoRelay }

/**
 * The last path change from `previous` to `topology`, a link's before a relay's. Readings of
 * different views, with another computer at the center or none, are not compared.
 */
export function pathChange(previous: Topology, topology: Topology): PathChange | null {
  if (previous.center !== topology.center) return null
  let change: PathChange | null = null
  for (const relay of topology.relays) {
    const was = previous.relays.find((r) => r.id === relay.id)
    if (relay.state === 'down' && was && was.state !== 'down') change = { kind: 'down', relay }
  }
  for (const link of topology.links) {
    const was = previous.links.find((l) => l.id === link.id)
    if (!was || (was.via === link.via && was.relay === link.relay)) continue
    const from = was.relay
      ? (topology.relays.find((r) => r.id === was.relay) ??
        previous.relays.find((r) => r.id === was.relay))
      : undefined
    const to = link.relay ? topology.relays.find((r) => r.id === link.relay) : undefined
    change = { kind: 'moved', link, ...(from ? { from } : {}), ...(to ? { to } : {}) }
  }
  return change
}
