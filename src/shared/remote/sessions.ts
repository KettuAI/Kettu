// The device sessions a host reports to its owner: for each device connected now, the path its
// connection came in on, the relay it went through, the round trip the host measured, and the
// connection kept on standby. Only what the host itself knows goes in: never a peer's public
// address, nor anything only a relay could see.

import { relayOrigin } from './relay'

/** How a device's connection reached the host, as the host classifies it when it accepts it. */
export type SessionVia =
  | 'lan-direct'
  | 'direct'
  | 'ssh'
  | 'p2p'
  | 'own-relay'
  | 'official-relay'
  | 'community-relay'
  | 'main-relay'

export const SESSION_VIAS: readonly SessionVia[] = [
  'lan-direct',
  'direct',
  'ssh',
  'p2p',
  'own-relay',
  'official-relay',
  'community-relay',
  'main-relay',
]

/** A connection of a session's: its path and, through a relay, the relay's origin. */
export interface SessionPath {
  via: SessionVia
  /** The relay's origin (`https://host[:port]`) when `via` is a relay. */
  relay?: string
}

/** One device's session on a host, as the host reports it to its owner. */
export interface DeviceSessionReport extends SessionPath {
  /** The paired device's id. */
  device: string
  /**
   * The device's address on the host's network, only for a direct connection from a private,
   * link-local or VPN (CGNAT) address; a public address is never reported.
   */
  address?: string
  /** The host's last ping's round trip on the connection, in milliseconds; null before one. */
  rtt: number | null
  /** When the session opened, in epoch milliseconds. */
  since: number
  /** Bytes the host received from and sent to the device during the session. */
  bytesIn: number
  bytesOut: number
  /** The connection the device keeps beside it to take over, when it keeps one. */
  standby?: SessionPath
}

/** The most sessions a report carries, which bounds what a host can make its owner draw. */
export const MAX_SESSION_REPORTS = 256

const MAX_BYTES = Number.MAX_SAFE_INTEGER

export function isSessionVia(value: unknown): value is SessionVia {
  return typeof value === 'string' && (SESSION_VIAS as readonly string[]).includes(value)
}

/** Whether `via` went through a relay of any kind. */
export function isRelayVia(via: SessionVia): boolean {
  return (
    via === 'own-relay' ||
    via === 'official-relay' ||
    via === 'community-relay' ||
    via === 'main-relay'
  )
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
  return numbers.every((n) => n >= 0 && n <= 255) ? numbers : null
}

/**
 * `raw` when it is an address no one outside the host's networks can reach: loopback, private,
 * link-local, or the shared range VPNs such as Tailscale use (100.64.0.0/10); null for any other,
 * which may be the peer's public address.
 */
export function privateAddress(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) return null
  const address = raw.toLowerCase().startsWith('::ffff:') ? raw.slice(7) : raw
  const v4 = ipv4Parts(address)
  if (v4) {
    const [a, b] = v4 as [number, number, number, number]
    const ok =
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    return ok ? address : null
  }
  if (!/^[0-9a-f:]+(%[\w.-]+)?$/i.test(address) || !address.includes(':')) return null
  const lower = address.toLowerCase().replace(/%.*$/, '')
  if (lower === '::1') return lower
  const head = lower.startsWith('::') ? 0 : parseInt(lower.split(':')[0] ?? '', 16)
  if (!Number.isFinite(head)) return null
  // fc00::/7 unique local (Tailscale's fd7a:115c:a1e0::/48 among them), fe80::/10 link-local.
  return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80 ? lower : null
}

function parsePath(value: unknown): SessionPath | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { via, relay } = value as Record<string, unknown>
  if (!isSessionVia(via)) return null
  if (!isRelayVia(via)) return { via }
  const origin = typeof relay === 'string' && relay.length <= 300 ? relayOrigin(relay) : null
  return origin ? { via, relay: origin } : { via }
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_BYTES

/**
 * A host's session reports, checked where they cross a process or arrive from another computer:
 * what is not one is dropped, and an address that is not private is dropped with it.
 */
export function parseSessionReports(value: unknown): DeviceSessionReport[] | undefined {
  if (!Array.isArray(value)) return undefined
  const kept: DeviceSessionReport[] = []
  for (const raw of value.slice(0, MAX_SESSION_REPORTS)) {
    const path = parsePath(raw)
    if (!path) continue
    const fields = raw as Record<string, unknown>
    const { device, address, rtt, since, bytesIn, bytesOut, standby } = fields
    if (typeof device !== 'string' || device.length === 0 || device.length > 128) continue
    if (typeof since !== 'number' || !Number.isFinite(since) || since < 0) continue
    const report: DeviceSessionReport = {
      device,
      ...path,
      rtt:
        typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 && rtt <= 120_000
          ? Math.round(rtt)
          : null,
      since,
      bytesIn: isCount(bytesIn) ? bytesIn : 0,
      bytesOut: isCount(bytesOut) ? bytesOut : 0,
    }
    const direct = path.via === 'lan-direct' || path.via === 'direct'
    const local = direct && typeof address === 'string' ? privateAddress(address) : null
    if (local) report.address = local
    const standbyPath = standby === undefined ? null : parsePath(standby)
    if (standbyPath) report.standby = standbyPath
    kept.push(report)
  }
  return kept
}

/** The `sessions` field of a status, checked, or nothing for a host that reports none. */
export function withSessions(value: unknown): { sessions?: DeviceSessionReport[] } {
  const sessions = parseSessionReports(value)
  return sessions ? { sessions } : {}
}
