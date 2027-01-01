// Remote access as Settings and the tray show it, which main puts together from the setting, the
// remote host's reports and the computer's name.

import type { AccountRefreshProblem } from '../account'
import type { DirectStatus } from '../host-control'
import type { PairedDevice } from './device'
import type { DeviceSessionReport, P2pNodeDiagnostics } from './sessions'
import type { RelayRoutingMode } from './relay'
import type { RelayConnection, RelayRegionStatus, RelayStatus } from './relay-host'

export type { RelayRegionStatus }

/** A device not seen for this long is removed. */
export const UNSEEN_DAYS = 90

/** In its last days before removal, a device's row says when. */
export const UNSEEN_NOTICE_DAYS = 7

/**
 * How long a client that read the status hears of new round trips and byte counters at once. Where
 * nothing else changed, any other hears of them within a minute, so a page that shows them reads
 * the status again before this is over.
 */
export const STATUS_LIVE_MS = 30_000

const DAY = 24 * 60 * 60 * 1000

/** When a device not seen since will be removed. */
export function removalAt(device: Pick<PairedDevice, 'addedAt' | 'lastConnectedAt'>): number {
  return (device.lastConnectedAt ?? device.addedAt) + UNSEEN_DAYS * DAY
}

export interface RemoteStatus {
  /**
   * `off` while the setting is; `starting` until the remote host first reports; `on` while it runs;
   * `failed` when it cannot start, as when the system cannot decrypt its key.
   */
  state: 'off' | 'starting' | 'on' | 'failed'
  /** The name devices show for this computer: the owner's, or the system's. */
  hostName: string
  /** The system's name for the computer, which the host's name is until the owner changes it. */
  systemName: string
  devices: PairedDevice[]
  /** The ids of the devices with a session open now. */
  online: string[]
  /**
   * Each connected device's session: its path, relay, round trip and standby. Only the host's
   * owner reads it; absent from older hosts, which report `online` alone.
   */
  sessions?: DeviceSessionReport[]
  /** The key is kept in a file only the user can read, without the system's encryption. */
  plainTextKey: boolean
  /**
   * A service that starts with the computer, which keeps its key in a file on every system since
   * it cannot count on an unlocked keyring; absent from the desktop app and older daemons.
   */
  service?: true
  /** Direct connections, as the remote host last reported them; `off` while it is not running. */
  direct: DirectStatus
  /** Local WebRTC P2P and zero-third-party STUN diagnostics reported by the remote host. */
  p2p?: P2pNodeDiagnostics
  /** The Kettu relay; absent from older daemons. */
  relay?: RelayReport
  /**
   * The last four characters of the access key kept for the owner's own relay, whichever relay is
   * in use, so switching back can keep it; null for none, absent from older hosts.
   */
  ownRelayKeyEnd?: string | null
  /**
   * The Kettu account the host is signed in to, null for none: a device last seen with another
   * cannot connect. Absent from older hosts.
   */
  account?: string | null
}

/**
 * Relay status as Settings shows it: `state` tracks the cloud relay (`off`, `signed_out`,
 * or `on` with `relays`), while `own` / `ownRelays` carry self-hosted relays independently.
 */
export type RelayReport =
  | {
      state: 'off'
      own?: OwnRelayReport
      ownRelays?: OwnRelayReport[]
      mode?: RelayRoutingMode
      order?: string[]
      officialEnabled?: boolean
      communityEnabled?: boolean
    }
  | {
      state: 'signed_out'
      /** Why the host can use no account at all; absent when signing in is all it takes. */
      accountProblem?: string
      own?: OwnRelayReport
      ownRelays?: OwnRelayReport[]
      mode?: RelayRoutingMode
      order?: string[]
      officialEnabled?: boolean
      communityEnabled?: boolean
    }
  | {
      state: 'on'
      relays: RelayStatus[]
      /** Paid official-tier relay connections when enabled and entitled. */
      officialRelays?: RelayStatus[]
      /** Community-tier and fallback main relay connections when enabled. */
      communityRelays?: RelayStatus[]
      /** Every usable cloud region from the signed list with connection state and measured RTT. */
      available?: RelayRegionStatus[]
      /** Account credential refresh error preventing cloud relay auth; omitted when healthy. */
      authProblem?: AccountRefreshProblem
      own?: OwnRelayReport
      ownRelays?: OwnRelayReport[]
      mode?: RelayRoutingMode
      order?: string[]
      officialEnabled?: boolean
      communityEnabled?: boolean
    }

/** One self-hosted relay entry as Settings and status commands report it. */
export interface OwnRelayReport {
  id?: string
  name?: string | null
  url: string
  /** Whether this saved self-hosted relay is enabled in the host chain (defaults to true). */
  enabled?: boolean
  /** Its certificate is trusted by its pin alone, which browsers cannot check. */
  pinned: boolean
  /** The relay program's version, null until it says. */
  version: string | null
  /** The host's round trip to it in milliseconds, null before the first. */
  rtt: number | null
  /** It serves the web client, which a browser pairs on. */
  web: boolean
  /** The access key's last four characters, for telling keys apart; never the key. */
  keyEnd: string | null
  /** Independent connection state of the own relay socket. */
  connection?: RelayConnection
  /** Optional discovered feature flags (e.g. `['web', 'sync', 'webhooks']`). */
  features?: string[]
}

/** The relay part of a host's report: cloud relays and/or self-hosted relays. */
export function relayReport(options: {
  official: boolean
  ownEnabled: boolean
  /** Optional fine-grained official/community toggles (when omitted, inferred from `official`). */
  officialEnabled?: boolean
  communityEnabled?: boolean
  mode?: RelayRoutingMode
  order?: string[]
  /** The Kettu relay may be used here: Kettu's services are on. */
  cloud: boolean
  signedIn: boolean
  /** Why the host can use no account at all, or null. */
  accountProblem?: string | null
  relays: RelayStatus[]
  officialRelays?: RelayStatus[]
  communityRelays?: RelayStatus[]
  available?: RelayRegionStatus[]
  /** Account refresh error surfaced when no cloud relay is connected. */
  authProblem?: AccountRefreshProblem | null
  own: { url: string; pin: string | null } | null
  ownStatus: {
    version: string | null
    rtt: number | null
    web: boolean
    connection?: RelayConnection
    features?: string[]
  } | null
  keyEnd: string | null
  /** Multi-relay self-hosted reports in host order (optional; falls back to legacy `own`). */
  ownRelays?: OwnRelayReport[]
}): RelayReport {
  const { official, ownEnabled, own } = options
  const ownRelays =
    options.ownRelays && options.ownRelays.length > 0 ? options.ownRelays : undefined
  const ownReport: OwnRelayReport | undefined =
    ownRelays?.find((entry) => entry.enabled !== false) ??
    (ownEnabled && own
      ? {
          url: own.url,
          pinned: own.pin !== null,
          version: options.ownStatus?.version ?? null,
          rtt: options.ownStatus?.rtt ?? null,
          web: options.ownStatus?.web ?? false,
          keyEnd: options.keyEnd,
          ...(options.ownStatus?.connection ? { connection: options.ownStatus.connection } : {}),
          ...(options.ownStatus?.features ? { features: options.ownStatus.features } : {}),
        }
      : undefined)
  const meta = {
    ...(options.mode !== undefined ? { mode: options.mode } : {}),
    ...(options.order !== undefined ? { order: options.order } : {}),
    ...(options.officialEnabled !== undefined ? { officialEnabled: options.officialEnabled } : {}),
    ...(options.communityEnabled !== undefined
      ? { communityEnabled: options.communityEnabled }
      : {}),
    ...(ownReport ? { own: ownReport } : {}),
    ...(ownRelays ? { ownRelays } : {}),
  }
  if (!official || !options.cloud) {
    return { state: 'off', ...meta }
  }
  if (!options.signedIn) {
    const { accountProblem } = options
    return { state: 'signed_out', ...(accountProblem ? { accountProblem } : {}), ...meta }
  }
  const officialConnected = options.relays.some((r) => r.connection.state === 'connected')
  const authProblem = !officialConnected && options.authProblem ? options.authProblem : undefined
  return {
    state: 'on',
    relays: options.relays,
    ...(options.officialRelays !== undefined ? { officialRelays: options.officialRelays } : {}),
    ...(options.communityRelays !== undefined ? { communityRelays: options.communityRelays } : {}),
    ...(options.available !== undefined ? { available: options.available } : {}),
    ...(authProblem ? { authProblem } : {}),
    ...meta,
  }
}

/** The relay as one state: connected once any relay (cloud or own) is, else how the rest are doing. */
export type RelaySummary = 'off' | 'signed_out' | 'connected' | 'connecting' | 'conflict' | 'failed'

export function relaySummary(relay: RelayReport | undefined): RelaySummary | null {
  if (!relay) return null
  const states: RelayConnection['state'][] = []
  if (relay.state === 'on') {
    for (const { connection } of relay.relays) states.push(connection.state)
  }
  const ownList =
    relay.ownRelays && relay.ownRelays.length > 0
      ? relay.ownRelays.filter((own) => own.enabled !== false)
      : relay.own
        ? [relay.own]
        : []
  for (const own of ownList) {
    if (own.connection) states.push(own.connection.state)
  }
  if (states.length === 0 && ownList.length > 0) {
    return ownList.some((own) => own.rtt !== null) ? 'connected' : 'connecting'
  }
  if (states.includes('connected')) return 'connected'
  if (states.includes('conflict')) return 'conflict'
  if (states.some((state) => state === 'retrying' || state === 'refused')) return 'failed'
  if (relay.state === 'on' && relay.authProblem) return 'failed'
  if (states.length > 0) return 'connecting'
  return relay.state === 'on' ? 'connecting' : relay.state
}
