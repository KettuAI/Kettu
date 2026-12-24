import type { TFunction } from 'i18next'
import { localizedRegionName } from '@shared/remote/relay-regions'
import { relayOrigin } from '@shared/remote/relay'
import type { DeviceSessionReport, SessionVia } from '@shared/remote/sessions'
import type { RemoteStatus } from '@shared/remote/status'
import {
  linkDirection,
  type PathKind,
  type TopoLink,
  type TopoRelay,
  type Topology,
} from '@shared/remote/topology'
import { isWeb } from '@renderer/lib/platform'
import { relayHostName } from '../settings/relay-text'

export type T = TFunction<'settings'>

/** The order the legend and the breakdowns list path kinds in. */
export const LEGEND_ORDER: readonly PathKind[] = [
  'direct',
  'p2p',
  'ssh',
  'own',
  'official',
  'community',
  'main',
]

/** The CSS variable a path kind is drawn in. */
export const pathColor = (kind: PathKind | 'fail'): string => `var(--topo-${kind})`

/** A path's full name, LAN and VPN told apart. */
export function viaName(t: T, via: SessionVia): string {
  if (via === 'lan-direct') return t('remote.topology.path.lan')
  if (via === 'direct') return t('remote.topology.path.vpn')
  return t(`remote.topology.path.${pathOfVia(via)}`)
}

/** A path's short name for an edge label. */
export function viaShort(t: T, via: SessionVia): string {
  if (via === 'lan-direct') return t('remote.topology.short.lan')
  if (via === 'direct') return t('remote.topology.short.vpn')
  return t(`remote.topology.short.${pathOfVia(via)}`)
}

function pathOfVia(via: SessionVia): PathKind {
  switch (via) {
    case 'lan-direct':
    case 'direct':
      return 'direct'
    case 'own-relay':
      return 'own'
    case 'official-relay':
      return 'official'
    case 'community-relay':
      return 'community'
    case 'main-relay':
      return 'main'
    default:
      return via
  }
}

/** A relay's name: its region, its own name, or its domain. */
export function relayName(relay: TopoRelay | undefined, language: string): string {
  if (!relay) return ''
  return localizedRegionName(relay.name, relay.names, language) ?? relayHostName(relay.origin)
}

/** A relay's round trip, or its state while there is none. */
export function relayStateText(t: T, relay: TopoRelay): string {
  return relay.state === 'down' || relay.rtt === null
    ? t(`remote.topology.relayState.${relay.state}`)
    : t('remote.topology.ms', { ms: relay.rtt })
}

/**
 * The relays of a pool in a line: "Hangzhou 2 · 21 ms", "Hangzhou 2, Guangzhou 2", or the first and
 * how many more. One that does not respond, which stands first, is all that matters.
 */
export function poolRelaysText(t: T, relays: readonly TopoRelay[], language: string): string {
  const [first, second] = relays
  if (!first) return ''
  const name = relayName(first, language)
  if (!second || first.state === 'down') return `${name} · ${relayStateText(t, first)}`
  return relays.length === 2
    ? t('remote.topology.twoRelays', { first: name, second: relayName(second, language) })
    : t('remote.topology.relaysAndMore', { name, count: relays.length - 1 })
}

/** "18 ms", or the relay's leg when that is all this side measured. */
export function rttText(t: T, link: TopoLink): string | null {
  if (link.rtt === null) return null
  return link.rttScope === 'relay'
    ? t('remote.topology.relayMs', { ms: link.rtt })
    : t('remote.topology.ms', { ms: link.rtt })
}

/**
 * Which way a link runs: "Connects to this computer", or to the one it names. Of two computers
 * connected both ways, what the other link adds to this one, when this computer is one of them.
 */
export function directionText(t: T, topology: Topology, link: TopoLink): string {
  const direction = linkDirection(topology, link)
  if (direction.kind === 'there') return t('remote.topology.tip.to', { name: direction.name })
  if (direction.kind === 'here') return t('remote.topology.tip.in')
  const self = topology.ends.find((end) => end.self)?.id
  if (link.from === self) return t('remote.topology.tip.alsoIn')
  return t(link.to === self ? 'remote.topology.tip.alsoOut' : 'remote.topology.tip.both')
}

/** The name of the computer at the center when that is another one than this. */
export function otherCenter(topology: Topology): string | null {
  const center = topology.ends.find((end) => end.id === topology.center)
  return center && (isWeb || !center.self) ? center.name : null
}

/** What the left column says while the computer at the center has remote access off. */
export function remoteOffText(t: T, topology: Topology): string {
  const name = otherCenter(topology)
  return name === null
    ? t('remote.topology.remoteOff')
    : t('remote.topology.remoteOffOther', { name })
}

/** A link's path in a line: "Premium pool · Hangzhou 3 · 18 ms". */
export function linkLine(t: T, topology: Topology, link: TopoLink, language: string): string {
  const relay = link.relay ? topology.relays.find((r) => r.id === link.relay) : undefined
  return [viaShort(t, link.via), relay ? relayName(relay, language) : null, rttText(t, link)]
    .filter(Boolean)
    .join(' · ')
}

/** A byte count as "3.2 MB". */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

/** How long a connection has been open: "2 h 14 min", "41 min", "3 d". */
export function sinceText(t: T, since: number | null, now: number): string | null {
  if (since === null || since <= 0 || since > now) return null
  const minutes = Math.floor((now - since) / 60_000)
  if (minutes < 1) return t('remote.topology.since.now')
  if (minutes < 60) return t('remote.topology.since.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return t('remote.topology.since.hours', { hours, minutes: minutes % 60 })
  }
  return t('remote.topology.since.days', { count: Math.floor(hours / 24) })
}

/** A device session's path in a line, as the Devices list shows it beside the device's kind. */
export function sessionLine(
  t: T,
  session: DeviceSessionReport,
  status: RemoteStatus | null,
  language: string,
): string {
  let relay: string | null = null
  if (session.relay) {
    const relays = status?.relay?.state === 'on' ? status.relay.relays : []
    const own = status?.relay?.ownRelays ?? []
    const cloud = relays.find((entry) => relayOrigin(entry.url) === session.relay)
    const mine = own.find((entry) => relayOrigin(entry.url) === session.relay)
    relay =
      (cloud ? localizedRegionName(cloud.name, cloud.names, language) : null) ??
      mine?.name ??
      relayHostName(session.relay)
  }
  return [
    viaShort(t, session.via),
    relay,
    session.rtt !== null ? t('remote.topology.ms', { ms: session.rtt }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
}
