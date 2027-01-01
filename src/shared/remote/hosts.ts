// Other hosts this computer connects to as a device: what it keeps of each, how each connection
// is doing, and how pasting a pairing link into Add host goes. The remote host owns the list.

import type { Platform } from '../platform'
import { parseDirectAddress } from './address'
import { DEVICE_ID, isDeviceName, normalizeDeviceName } from './device'
import { isAccountId, isClientId, type DirectAddress } from './protocol'
import {
  isOwnRelayId,
  isRelayGroup,
  parseHostRelay,
  relayOrigin,
  type HostRelay,
  type RelayGroup,
} from './relay'
import {
  MAX_LISTED_REGIONS,
  isRegionId,
  isRegionName,
  parseRegionNames,
  parseRelayPreference,
  serializeRelayPreference,
} from './relay-regions'
import { parseTranscript, type PairTranscript } from './discovery'
import {
  parseDataLaneReport,
  parseP2pLinkStatus,
  type DataLaneReport,
  type P2pLinkStatus,
  type P2pNodeDiagnostics,
} from './sessions'

/** How long pairing waits for a finished handshake before the host counts as unreachable. */
export const PAIR_HOST_TIMEOUT_MS = 15_000

/** Where the list is kept in the data folder; main reads it at launch to know whether to start. */
export const HOSTS_FILE = ['remote', 'hosts.json'] as const

/** The most addresses kept for one host: as many as a welcome may carry. */
export const MAX_HOST_ADDRESSES = 64

/** The most prior names remembered for one host to reconcile account client entries after renames. */
export const MAX_HOST_ALIASES = 8

/** The longest SSH address kept, as long as a host name may be. */
export const MAX_SSH_TARGET = 255

/** The longest key file path kept. */
export const MAX_IDENTITY_FILE = 1024

/** The longest WSL distribution name kept. */
export const MAX_WSL_DISTRO = 255

/** When Kettu automatically connects a host (local WSL 2 or SSH). */
export type HostStartupMode = 'on_launch' | 'on_demand' | 'manual'

/** When Kettu automatically wakes and connects a local WSL 2 distribution on Windows. */
export type WslStartupMode = HostStartupMode

const HOST_STARTUP_MODES: readonly string[] = ['on_launch', 'on_demand', 'manual']

/** Whether `value` is a valid host startup mode. */
export function isHostStartupMode(value: unknown): value is HostStartupMode {
  return typeof value === 'string' && HOST_STARTUP_MODES.includes(value)
}

/** Whether `value` is a valid WSL startup mode. */
export const isWslStartupMode = isHostStartupMode

/** How a local WSL 2 host on Windows is reached, and its lifecycle policy. */
export interface WslRoute {
  /** Exact WSL distribution name passed to `wsl.exe -d <distro>`. */
  distro: string
  /** Port the daemon listens on inside the distro's `127.0.0.1` loopback. */
  port: number
  /** When Kettu automatically wakes and connects this distribution. */
  startup: WslStartupMode
  /** True when the distribution has no systemd and Kettu directly supervises `kettu run`. */
  managedRun?: boolean
}

/** Runtime state reported by `wsl.exe --list --verbose` for a local WSL distribution. */
export type WslDistroState = 'running' | 'stopped' | 'installing' | 'other'

/** A local WSL distribution discovered via `wsl.exe` on Windows. */
export interface WslDistro {
  name: string
  state: WslDistroState
  version: 1 | 2
  isDefault: boolean
  /** The known host whose WSL route targets this distribution, when already added. */
  hostId?: string
}

/** The local WSL distributions Add host may add, or why discovery could not list them. */
export type WslDistros =
  | { state: 'ok'; distros: WslDistro[] }
  | { state: 'failed'; reason: 'wsl_missing' | 'unsupported_platform' | 'failed'; detail?: string }

/** Whether two WSL routes target the same distribution (case-insensitive on Windows). */
export const sameWslDistro = (a: Pick<WslRoute, 'distro'>, b: Pick<WslRoute, 'distro'>): boolean =>
  a.distro.toLowerCase() === b.distro.toLowerCase()

/**
 * Why a local WSL 2 host is intentionally offline instead of retrying automatically:
 * - `'idle'`: configured as `on_demand` or `manual` and not yet woken in this app session
 * - `'disconnected'`: user explicitly clicked Disconnect (keepalive released until woken again)
 * - `'stopped_externally'`: keepalive process was repeatedly terminated outside Kettu
 */
export type WslPauseReason = 'idle' | 'disconnected' | 'stopped_externally'

const WSL_PAUSE_REASONS: readonly string[] = ['idle', 'disconnected', 'stopped_externally']

/**
 * Why an SSH host is intentionally in standby instead of retrying automatically:
 * - `'idle'`: configured as `on_demand` or `manual` and waiting for explicit or on-demand connect
 */
export type SshPauseReason = 'idle'

const SSH_PAUSE_REASONS: readonly string[] = ['idle']

/**
 * How ssh reaches a machine: the address the user typed or the alias their SSH config names,
 * and, for an address typed by hand, the SSH server's port and the key file ssh is to use alone.
 */
export interface SshAddress {
  target: string
  /** Passed to ssh as `-p`, over the config's `Port`. */
  sshPort?: number
  /** An absolute path, passed to ssh as `-i` with `IdentitiesOnly=yes`; only ssh reads it. */
  identityFile?: string
}

/** Minimum and maximum configurable SSH idle auto-disconnect timeout in minutes (`0` = off). */
export const SSH_IDLE_TIMEOUT_MIN = 0
export const SSH_IDLE_TIMEOUT_MAX = 1440

/** Default SSH idle auto-disconnect timeout (minutes) when `startup` is `'on_demand'`. */
export const DEFAULT_SSH_ON_DEMAND_IDLE_MINUTES = 10

/** Preset idle auto-disconnect choices (minutes; `0` disables auto-disconnect). */
export const SSH_IDLE_TIMEOUT_PRESETS = [0, 5, 10, 15, 30, 60] as const

/** Whether `value` is a valid SSH idle timeout in minutes (`0` for off, or `1..1440`). */
export function isSshIdleTimeoutMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= SSH_IDLE_TIMEOUT_MIN &&
    value <= SSH_IDLE_TIMEOUT_MAX
  )
}

/** How a host added over SSH is reached, and the port its daemon takes channels on there. */
export interface SshRoute extends SshAddress {
  /** On that machine's loopback alone. */
  port: number
  /** When Kettu automatically connects this SSH host; omitted means `'on_launch'`. */
  startup?: HostStartupMode
  /**
   * Minutes of inactivity before closing `ssh -W` into standby (`0` = off).
   * Ignored for `'on_launch'`; omitted defaults to `10` for `'on_demand'` and `0` for `'manual'`.
   */
  idleTimeoutMinutes?: number
}

/** Effective startup policy of an SSH host (defaults to `'on_launch'` when omitted). */
export function sshStartupMode(
  route: Pick<SshRoute, 'startup'> | null | undefined,
): HostStartupMode {
  return route?.startup ?? 'on_launch'
}

/**
 * Effective idle auto-disconnect timeout in minutes (`0` means disabled).
 * Always `0` for `'on_launch'`; defaults to `10` for `'on_demand'` and `0` for `'manual'` when omitted.
 */
export function sshIdleTimeoutMinutes(
  route: Pick<SshRoute, 'startup' | 'idleTimeoutMinutes'> | null | undefined,
): number {
  if (!route) return 0
  const mode = sshStartupMode(route)
  if (mode === 'on_launch') return 0
  if (route.idleTimeoutMinutes !== undefined) return route.idleTimeoutMinutes
  return mode === 'on_demand' ? DEFAULT_SSH_ON_DEMAND_IDLE_MINUTES : 0
}

/**
 * Whether a host is configured for `'on_demand'` startup and currently standing by (`idle`)
 * so user interaction or targeted cross-host dispatch may transparently wake it.
 * Manually disconnected (`disconnected: true`) and `'manual'` hosts return `false`.
 */
export function isHostOnDemandStandby(
  host: Pick<HostStatus, 'ssh' | 'wsl' | 'connection'> | null | undefined,
): boolean {
  if (!host || host.connection.state !== 'offline' || host.connection.disconnected) return false
  if (
    host.ssh &&
    sshStartupMode(host.ssh) === 'on_demand' &&
    host.connection.sshPaused === 'idle'
  ) {
    return true
  }
  if (host.wsl?.startup === 'on_demand' && host.connection.wslPaused === 'idle') {
    return true
  }
  return false
}

/**
 * Whether an explicit user action (such as opening New session, choosing the host, or retrying
 * prepare) may wake an `on_demand` host: covers idle standby as well as a previously failed
 * explicit SSH wake, while still never waking `manual` or manually disconnected hosts.
 */
export function isHostOnDemandWakeable(
  host: Pick<HostStatus, 'ssh' | 'wsl' | 'connection'> | null | undefined,
): boolean {
  if (isHostOnDemandStandby(host)) return true
  return Boolean(
    host &&
    host.ssh &&
    sshStartupMode(host.ssh) === 'on_demand' &&
    host.connection.state === 'offline' &&
    !host.connection.disconnected &&
    host.connection.sshFailure !== undefined,
  )
}

/** The most machines Add host lists from the user's SSH config. */
export const MAX_SSH_CONFIG_HOSTS = 200

/** A machine of the user's SSH config, as `ssh -G` resolves its alias. */
export interface SshConfigHost {
  alias: string
  user: string
  hostname: string
  port: number
  /** The jump hosts it is reached through, as the config writes them. */
  proxyJump?: string
  /** The known host whose SSH address is this alias. */
  hostId?: string
}

/** The machines of the user's SSH config Add host may add, or why there are none to show. */
export type SshConfigHosts =
  | { state: 'ok'; hosts: SshConfigHost[] }
  /** No ssh program to resolve the aliases with. */
  | { state: 'failed'; reason: 'ssh_missing' }
  /** A file of the config, at `path`, could not be read; `detail` is the system's error. */
  | { state: 'failed'; reason: 'unreadable'; path: string; detail: string }

/** Whether two SSH addresses log in to the same place, which reaches one daemon. */
export const sameSshAddress = (a: SshAddress, b: SshAddress): boolean =>
  a.target === b.target && a.sshPort === b.sshPort

/**
 * Per-host relay route override:
 * - `'follow'`: follow the host's advertised routing policy (default)
 * - `'auto'`: composite RTT + stability score across all reachable endpoints
 * - `'prefer:official'`: prioritize paid official cloud relays at Tier 0
 * - `'prefer:community'`: prioritize community cloud relays at Tier 0
 * - `'prefer:own:<origin>'`: prioritize a specific self-hosted relay origin at Tier 0
 * - `'own'` / `'official'`: legacy 3-way preferences kept for backward compatibility
 */
export type HostRelayRoute =
  | 'follow'
  | 'auto'
  | 'prefer:official'
  | 'prefer:community'
  | `prefer:own:${string}`
  | 'own'
  | 'official'

const STATIC_HOST_RELAY_ROUTES: readonly string[] = [
  'follow',
  'auto',
  'prefer:official',
  'prefer:community',
  'own',
  'official',
]

/** Whether `value` is a valid per-host relay route preference. */
export function isHostRelayRoute(value: unknown): value is HostRelayRoute {
  if (typeof value !== 'string') return false
  if (STATIC_HOST_RELAY_ROUTES.includes(value)) return true
  if (value.startsWith('prefer:own:')) {
    const origin = value.slice('prefer:own:'.length)
    return origin.length > 0 && relayOrigin(origin) === origin
  }
  return false
}

/** Normalizes a `HostRelayRoute` (canonicalizing `'prefer:own:<url>'` origins). */
export function normalizeHostRelayRoute(value: unknown): HostRelayRoute | undefined {
  if (typeof value !== 'string') return undefined
  if (STATIC_HOST_RELAY_ROUTES.includes(value)) return value as HostRelayRoute
  if (value.startsWith('prefer:own:')) {
    const origin = relayOrigin(value.slice('prefer:own:'.length))
    return origin ? (`prefer:own:${origin}` as HostRelayRoute) : undefined
  }
  return undefined
}

/** A host this computer was added to. */
export interface KnownHost {
  /** The first 16 bytes of the host's X25519 public key's SHA-256, in hex, as hosts derive ids. */
  id: string
  /** Its X25519 public key, in base64. */
  publicKey: string
  name: string
  /** Optional OS hostname reported by the host in its latest welcome, separate from custom `name`. */
  systemName?: string
  /** The device id it connects to other hosts as, from its latest welcome that named one. */
  deviceId?: string
  /** Optional local display name (alias) shown for this host in this computer's UI. */
  displayName?: string
  platform: Platform
  /** Kettu's version on the host. */
  version: string
  /** Where it is tried, all at once: the code's, then each welcome's and addresses message's. */
  addresses: DirectAddress[]
  /** This computer's name on the host. */
  deviceName: string
  addedAt: number
  /** When a connection last opened or ended; while one is open, when it opened. */
  lastOnlineAt: number | null
  /** The host removed this computer, which connects to it no more. */
  removed: boolean
  /** Added over SSH: reached through it alone, never at `addresses`. */
  ssh?: SshRoute
  /** Local WSL 2 distribution on Windows: reached through `wsl.exe` bridge alone. */
  wsl?: WslRoute
  /**
   * The host's id on the Kettu relay and its relays, from the pairing code or a welcome; absent
   * for a host that never said, which is reached directly alone.
   */
  relay?: HostRelay
  /**
   * Optional per-host relay route preference (`'auto'`, `'own'`, or `'official'`), overriding
   * automatic relay-family selection for this host while preserving backward compatibility.
   */
  relayRoute?: HostRelayRoute
  /**
   * The Kettu account its last welcome named, null for none; absent from a host not welcomed
   * since accounts were kept.
   */
  account?: string | null
  /**
   * The account this computer was signed in to when the host turned it away as another
   * account's: folded while it still is, until the next welcome.
   */
  otherAccount?: string
  /**
   * The host's signed-in client id (`token_family.id`) at the Kettu account service, from its
   * latest welcome; absent for hosts not welcomed with one or signed out.
   */
  clientId?: string
  /**
   * Earlier names this host was known by (such as its system hostname or pre-rename display name),
   * kept so account discovery matches renamed hosts whose account client record kept the old name.
   */
  aliases?: string[]
}

/**
 * Whether a host is folded away while this computer is signed in to `current`: it belongs to
 * another account, or turned this one away for it. Signed in to none, it may use every host
 * directly, as a host lets in a device that names no account.
 */
export function foldedHost(
  host: Pick<KnownHost, 'account' | 'otherAccount'>,
  current: string | null,
): boolean {
  if (current === null) return false
  if (host.otherAccount === current) return true
  return host.account !== undefined && host.account !== null && host.account !== current
}

/** Why main could not change a host: renaming needs it online, and the rest need it listed. */
export type HostChangeFailure = 'not_connected' | 'unknown_host'

/**
 * Why a host is not tried again: removed for good, until one side's Kettu is updated, or while
 * this computer is signed in to another account than the host's.
 */
export type HostStop = 'removed' | 'update_client' | 'update_host' | 'other_account'

/** Why an SSH connection attempt failed, surfaced in host status and logs. */
export type SshConnectionProblem =
  | 'missing'
  | 'unreachable'
  | 'auth'
  | 'host_unknown'
  | 'host_changed'
  | 'forwarding'
  | 'refused'
  | 'failed'

const SSH_CONNECTION_PROBLEMS: readonly string[] = [
  'missing',
  'unreachable',
  'auth',
  'host_unknown',
  'host_changed',
  'forwarding',
  'refused',
  'failed',
]

export interface SshConnectionFailure {
  problem: SshConnectionProblem
  detail?: string
}

export type HostConnection =
  /** Trying the addresses, until the first try since the host was last online settles. */
  | { state: 'connecting' }
  /**
   * Welcomed, through the address whose handshake finished first, or through the relay at
   * `relay`, in the `region` its signed list names or, with `own`, the relay the host's owner runs;
   * `terminal` while its owner allows devices the terminal.
   */
  | ({ state: 'online'; address: DirectAddress; terminal?: true; features?: string[] } & PathTiming)
  | ({ state: 'online'; peer: true; terminal?: true; features?: string[] } & PathTiming)
  | ({
      state: 'online'
      relay: string
      region?: string
      regionNames?: Record<string, string>
      own?: true
      terminal?: true
      features?: string[]
    } & PathTiming)
  /**
   * Not reached; tried again with backoff unless `wslPaused` names why a local WSL host is waiting
   * for an explicit wake, or the user `disconnected` it, which lasts until they reconnect it or
   * Kettu restarts. `relay` says what the relay answered, if anything. `sshFailure` surfaces why an
   * explicit SSH wake/reconnect failed instead of silently falling back to standby. `retrying` is
   * set while an explicit reconnect attempt is under way.
   */
  | {
      state: 'offline'
      relay?: RelayProblem
      wslPaused?: WslPauseReason
      sshPaused?: SshPauseReason
      sshFailure?: SshConnectionFailure
      disconnected?: true
      retrying?: true
    }
  | { state: 'stopped'; reason: HostStop }

/** What this computer measured of the path to a host it is online with. */
export interface PathTiming {
  /** The median round trip of the session's pings on this path, end to end; absent before one. */
  rtt?: number
  /** The relay origin of the connection kept on standby beside the session, when it keeps one. */
  standbyRelay?: string
  /** True when `standbyRelay` is a self-hosted relay rather than a Kettu cloud relay. */
  standbyOwn?: true
  /** Cumulative bytes received on this session (Control + Data Lanes). */
  bytesIn?: number
  /** Cumulative bytes sent on this session (Control + Data Lanes). */
  bytesOut?: number
  /** Cumulative bytes received on companion Data Lanes for this host. */
  dataBytesIn?: number
  /** Cumulative bytes sent on companion Data Lanes for this host. */
  dataBytesOut?: number
  /** Currently open companion Data Lane (`role: 'data'`) to this host, when active. */
  dataLane?: DataLaneReport
  /** Per-link WebRTC P2P negotiation state and last failure reason. */
  p2p?: P2pLinkStatus
}

export interface HostStatus extends KnownHost {
  connection: HostConnection
}

/** Whether the user disconnected the host, so nothing but the user connects it again. */
export function isHostDisconnected(connection: HostConnection | null | undefined): boolean {
  return (
    connection?.state === 'offline' &&
    (connection.disconnected === true || connection.wslPaused === 'disconnected')
  )
}

/** 判断远端主机当前是否处于已连接在线状态（用于「在线电脑」动态筛选）。 */
export function isHostOnline(connection: HostConnection | null | undefined): boolean {
  return connection?.state === 'online'
}

/**
 * Why the relay did not reach a host that has one: every relay said it is not signed in, none
 * answered, this computer is signed in to another account than the host's, or to none.
 */
export type RelayProblem = 'host_offline' | 'unreachable' | 'wrong_account' | 'signed_out'

const RELAY_PROBLEMS: readonly string[] = [
  'host_offline',
  'unreachable',
  'wrong_account',
  'signed_out',
]

/** A cloud relay region selectable by the client, with measured RTT and live usage state. */
export interface ClientRelayOfficialNode {
  id: string
  url: string
  name?: string
  names?: Record<string, string>
  group?: RelayGroup
  rtt: number | null
  inUse: boolean
}

/** A self-hosted own relay known from paired hosts, with measured RTT and live usage state. */
export interface ClientRelayOwnNode {
  id?: string
  name?: string
  origin: string
  rtt: number | null
  inUse: boolean
}

/** Client-side relay selection snapshot for Settings › Hosts on desktop and hosted web. */
export interface ClientRelayNodes {
  /** Serialized `RelayPreference` (`'auto'`, `'official:<id>'`, or `'own:<origin>'`). */
  preference: string
  official: ClientRelayOfficialNode[]
  own: ClientRelayOwnNode[]
}

/** Settings › Hosts as main puts it together. */
export interface HostsStatus {
  /** This computer, first in the list. */
  self: {
    name: string
    /** System hostname fallback when no custom local computer name is set. */
    systemName?: string
    /** This computer's host id (`deviceId(hostPublicKey)`) as paired remote hosts know it, while remote access is enabled. */
    hostId?: string
    /** Paired client device id this computer authenticates as when calling remote hosts. */
    deviceId?: string
    platform: Platform
    version: string
    model: string
  }
  /** The known hosts, or null until the remote host first reports them. */
  hosts: HostStatus[] | null
  /** The device key is kept in a file only the user can read, without the system's encryption. */
  plainTextKey: boolean
  /** The system cannot decrypt the device key, so no host is connected. */
  keyFailed: boolean
  /**
   * The known hosts of another Kettu account than the one signed in to now, which `hosts` leaves
   * out; absent from a main before accounts were kept.
   */
  otherAccount?: number
  /** Client-side relay nodes, measured RTTs, live usage flags, and active preference. */
  relayNodes?: ClientRelayNodes
  /** Local WebRTC P2P and zero-third-party STUN capability diagnostics. */
  p2p?: P2pNodeDiagnostics
}

/** Why adding a machine over SSH added no host. */
export type SshAddFailure =
  /** No `ssh` program on this computer. */
  | 'ssh_missing'
  /** The machine did not answer, or its name did not resolve. */
  | 'ssh_unreachable'
  /** It refused every key and method this computer offered. */
  | 'ssh_auth'
  /** Its host key is not in the user's known hosts yet. */
  | 'ssh_host_unknown'
  /** Its host key differs from the one the user's known hosts hold. */
  | 'ssh_host_changed'
  /** Its SSH server does not forward connections, which the channel needs. */
  | 'ssh_forwarding'
  /** Its system or processor has no daemon package; the detail names them. */
  | 'ssh_unsupported'
  /** The install script failed, or no place served signed checksums; the detail says why. */
  | 'ssh_install'
  /** The daemon is installed but not running. */
  | 'ssh_not_running'
  /** Anything else; the detail is the end of what ssh said. */
  | 'ssh_failed'

/** Why adding or connecting a local WSL 2 distribution added no host. */
export type WslAddFailure =
  /** `wsl.exe` is not installed or unavailable on this machine. */
  | 'wsl_missing'
  /** The distribution runs WSL 1 rather than WSL 2. */
  | 'wsl_unsupported_version'
  /** The distribution has not finished first-time Linux user initialization. */
  | 'wsl_uninitialized'
  /** The distribution uses musl (such as Alpine), an unsupported arch, or glibc < 2.28. */
  | 'wsl_unsupported'
  /** The install script failed or could not fetch signed checksums; detail says why. */
  | 'wsl_install'
  /** The daemon is installed inside WSL but could not be started or reached. */
  | 'wsl_not_running'
  /** Anything else reported by `wsl.exe`; detail holds the tail output. */
  | 'wsl_failed'

/** Actions performed on a local WSL 2 host from its host page or sidebar. */
export type WslManageAction =
  /** Installs this computer's version inside the WSL distro and reconnects. */
  | { kind: 'update' }
  /** Uninstalls Kettu inside the WSL distro (plus data with `data`), then forgets it here. */
  | { kind: 'uninstall'; data: boolean }
  /** Explicitly wakes the WSL distro, starts keepalive, ensures daemon is up, and connects. */
  | { kind: 'wake' }
  /** Explicitly disconnects and releases Kettu's keepalive handle without stopping WSL. */
  | { kind: 'disconnect' }
  /** Changes this distribution's startup policy. */
  | { kind: 'startup'; startup: WslStartupMode }

/** Why an action on a local WSL 2 host did not succeed. */
export type WslManageFailure =
  | WslAddFailure
  /** Not known here, or not a local WSL host. */
  | 'unknown_host'
  /** Another action on this host is under way. */
  | 'busy'
  /** The daemon inside the distro has a different key or is missing. */
  | 'other_host'
  /** The daemon runs in the foreground outside Kettu supervision and cannot be restarted. */
  | 'update_foreground'
  /** The install script did not install `kettu` there, at `detail`, which was left alone. */
  | 'uninstall_foreign'
  /** A daemon still runs outside its service; only the service was removed. */
  | 'uninstall_running'
  /** The uninstall script failed; detail holds the tail output. */
  | 'uninstall_failed'

export type WslManageResult =
  { ok: true } | { ok: false; reason: WslManageFailure; detail?: string }

const WSL_MANAGE_FAILURES: readonly string[] = [
  'wsl_missing',
  'wsl_unsupported_version',
  'wsl_uninitialized',
  'wsl_unsupported',
  'wsl_install',
  'wsl_not_running',
  'wsl_failed',
  'unknown_host',
  'busy',
  'other_host',
  'update_foreground',
  'uninstall_foreign',
  'uninstall_running',
  'uninstall_failed',
]

/** A WSL management result as it crosses a process, or null when invalid. */
export function parseWslManageResult(value: unknown): WslManageResult | null {
  if (typeof value !== 'object' || value === null) return null
  const { ok, reason, detail } = value as Record<string, unknown>
  if (ok === true) return { ok }
  if (ok !== false || !WSL_MANAGE_FAILURES.includes(reason as string)) return null
  const failed = { ok, reason: reason as WslManageFailure } as const
  return typeof detail === 'string' && detail.length > 0
    ? { ...failed, detail: detail.slice(-MAX_FAILURE_DETAIL) }
    : failed
}

/** A WSL management action as it crosses a process, or null when invalid. */
export function parseWslManageAction(value: unknown): WslManageAction | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, data, startup } = value as Record<string, unknown>
  if (kind === 'update' || kind === 'wake' || kind === 'disconnect') return { kind }
  if (kind === 'uninstall') return typeof data === 'boolean' ? { kind, data } : null
  if (kind === 'startup') return isWslStartupMode(startup) ? { kind, startup } : null
  return null
}

/** What the page of a host added over SSH does to it over SSH. */
export type SshManageAction =
  /** Installs this computer's version there, as adding does, and connects again. */
  | { kind: 'update' }
  /** Reaches it at another address, once the daemon there has its key. */
  | { kind: 'address'; address: SshAddress }
  /** Uninstalls Kettu there, its sessions and settings too with `data`, then forgets it here. */
  | { kind: 'uninstall'; data: boolean }
  /** Tries it at once, not waiting for the next try; settles once the try did. */
  | { kind: 'reconnect' }
  /** Changes when Kettu automatically connects this SSH host. */
  | { kind: 'startup'; startup: HostStartupMode }
  /** Changes the idle auto-disconnect timeout in minutes (`0` disables auto-disconnect). */
  | { kind: 'idle_timeout'; minutes: number }

/** Why an action on a host added over SSH did not happen. */
export type SshManageFailure =
  | SshAddFailure
  /** Not known here, or not added over SSH. */
  | 'unknown_host'
  /** Another action on it is under way. */
  | 'busy'
  /** The daemon at the address has another key, or there is none: it is another machine. */
  | 'other_host'
  /** The daemon runs in the foreground without a service, so an SSH update cannot restart it. */
  | 'update_foreground'
  /** The install script did not install `kettu` there, at `detail`, which was left alone. */
  | 'uninstall_foreign'
  /** A daemon runs there outside its service; only the service was removed. */
  | 'uninstall_running'
  /** The uninstall script failed; the detail is the end of its output. */
  | 'uninstall_failed'

export type SshManageResult =
  { ok: true } | { ok: false; reason: SshManageFailure; detail?: string }

const MANAGE_FAILURES: readonly string[] = [
  'ssh_missing',
  'ssh_unreachable',
  'ssh_auth',
  'ssh_host_unknown',
  'ssh_host_changed',
  'ssh_forwarding',
  'ssh_unsupported',
  'ssh_install',
  'ssh_not_running',
  'ssh_failed',
  'unknown_host',
  'busy',
  'other_host',
  'update_foreground',
  'uninstall_foreign',
  'uninstall_running',
  'uninstall_failed',
]

/** An action's result as it crosses a process, or null when it is not one. */
export function parseSshManageResult(value: unknown): SshManageResult | null {
  if (typeof value !== 'object' || value === null) return null
  const { ok, reason, detail } = value as Record<string, unknown>
  if (ok === true) return { ok }
  if (ok !== false || !MANAGE_FAILURES.includes(reason as string)) return null
  const failed = { ok, reason: reason as SshManageFailure } as const
  return typeof detail === 'string' && detail.length > 0
    ? { ...failed, detail: detail.slice(-MAX_FAILURE_DETAIL) }
    : failed
}

/** An action as it crosses a process, its address checked, or null when it is not one. */
export function parseSshManageAction(value: unknown): SshManageAction | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, address, data, startup, minutes } = value as Record<string, unknown>
  if (kind === 'update' || kind === 'reconnect') return { kind }
  if (kind === 'uninstall') return typeof data === 'boolean' ? { kind, data } : null
  if (kind === 'startup') return isHostStartupMode(startup) ? { kind, startup } : null
  if (kind === 'idle_timeout') {
    return isSshIdleTimeoutMinutes(minutes) ? { kind, minutes } : null
  }
  if (kind !== 'address') return null
  const parsed = parseSshAddress(address)
  return parsed ? { kind, address: parsed } : null
}

/** Why pasting a link added no host. */
export type HostPairingFailure =
  /** The host ended the handshake: the code expired, was used, or a new one replaced it. */
  | 'void'
  /** The host's owner did not add this computer. */
  | 'rejected'
  /** No handshake finished within 15 seconds. */
  | 'unreachable'
  /** The relay joins only devices signed in to the host's account, which this computer is not. */
  | 'wrong_account'
  /** The code reaches its host only through the relay, which needs a Kettu sign-in. */
  | 'signed_out'
  | 'update_client'
  | 'update_host'
  /** The host of the account is asking its owner about another device. */
  | 'busy'
  /** The host of the account turned down too many requests and takes none for a while. */
  | 'cooling_down'
  /** The host of the account is not on the relay, or no longer lets devices find it. */
  | 'host_offline'
  /** The host is signed in to another Kettu account than this computer. */
  | 'other_account'
  /** The pasted pairing link belongs to a different host than the one being updated. */
  | 'other_host'
  /** 账号已达到套餐允许的设备数量上限，无法再接入新的 daemon。 */
  | 'device_limit'
  | SshAddFailure
  | WslAddFailure

/** Where adding a machine over SSH is, in order; installing or updating only when needed. */
export type SshStep =
  | { step: 'connecting' }
  | { step: 'installing'; version: string }
  | { step: 'updating'; from: string; to: string }
  | { step: 'adding' }
  /** The encrypted channel, through SSH to the daemon. */
  | { step: 'opening' }

/** Where adding a local WSL 2 distribution is, in order. */
export type WslStep =
  | { step: 'waking' }
  | { step: 'connecting' }
  | { step: 'installing'; version: string }
  | { step: 'updating'; from: string; to: string }
  | { step: 'adding' }
  | { step: 'opening' }

/** How pairing with a host goes, for the Add host that pasted its link or typed its SSH address. */
export type HostPairingState =
  | { state: 'connecting' }
  /** The secret checked out; the host's owner decides. `code` is the 6-digit verification code. */
  | { state: 'confirm'; code?: string }
  /**
   * Pairing with a host of the account: both screens show `code`; `matched` once this computer's
   * user said it is the same, while the host's owner still decides. `transcript`: what the code
   * is made of, for the code of a batch.
   */
  | { state: 'compare'; code: string; matched: boolean; transcript?: PairTranscript }
  | ({ state: 'ssh' } & SshStep)
  | ({ state: 'wsl' } & WslStep)
  /**
   * `reverse`, when this computer asked to let the host use it in turn: whether the host now
   * may, or why not, `unsupported` for a host without a client of its own, as a daemon.
   * `updated` is true when the pairing link updated an already-paired host in place.
   */
  | { state: 'added'; host: HostStatus; reverse?: ReverseOutcome; updated?: true }
  /** `detail`: output to show beside the reason, as the end of a failed install's. */
  | { state: 'failed'; reason: HostPairingFailure; detail?: string }

export type ReverseOutcome = 'added' | 'failed' | 'unsupported'

const REVERSE_OUTCOMES: readonly string[] = ['added', 'failed', 'unsupported']

/** What main answers to a pasted link or an SSH address: a pairing under an id, or why not. */
export type HostPairStart =
  | { kind: 'pairing'; pairId: number }
  /** Not a pairing link, or not all of one; not an SSH address. */
  | { kind: 'invalid' }
  /** This computer's own code. */
  | { kind: 'self' }
  /** The pasted link belongs to a different host than the one being updated. */
  | { kind: 'other_host' }
  /** The device key cannot be read. */
  | { kind: 'unavailable' }

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

// eslint-disable-next-line no-control-regex
const ALIAS_CONTROL = /[\u0000-\u001f\u007f-\u009f]/

const isHostAlias = (value: unknown): value is string =>
  isText(value, 256) && value.trim().length > 0 && !ALIAS_CONTROL.test(value)

/** Whether a value is a valid local custom display name for a known host. */
export function isHostDisplayName(value: unknown): value is string {
  return isDeviceName(value) && !ALIAS_CONTROL.test(value)
}

/** Normalizes a user-typed local display name for a host, or returns null when cleared. */
export function normalizeHostDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const stripped = [...value]
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0
      return code >= 0x20 && (code < 0x7f || code > 0x9f)
    })
    .join('')
  return normalizeDeviceName(stripped)
}

/** Effective UI display name for a host: its local alias when set, otherwise its hostname. */
export function hostDisplayName(host: Pick<KnownHost, 'name' | 'displayName'>): string {
  return host.displayName ?? host.name
}

/**
 * Original OS hostname (or reported host name under a legacy local alias) when distinct from the
 * host's effective UI display name, or null when not renamed.
 */
export function hostOriginalName(
  host: Pick<KnownHost, 'name' | 'displayName' | 'systemName'>,
): string | null {
  const shown = hostDisplayName(host)
  const system = host.systemName?.trim()
  if (system && system !== shown) return system
  return host.displayName && host.displayName !== host.name ? host.name : null
}

/**
 * Computes the next canonical `remote.name` patch for a paired host from user input:
 * clears back to `null` (falling back to the host's OS hostname) when blank or equal to
 * `host.systemName`, and marks `changed` whenever either the canonical name differs or a legacy
 * local `displayName` override still needs clearing.
 */
export function nextRemoteHostName(
  host: Pick<KnownHost, 'name' | 'displayName' | 'systemName'>,
  draft: string,
): { changed: boolean; value: string | null } {
  const normalized = normalizeHostDisplayName(draft)
  const system = host.systemName?.trim() || null
  const value =
    normalized === null || (system !== null && normalized === system) ? null : normalized
  const targetName = value ?? system
  const canonicalDiffers = targetName === null ? true : targetName !== host.name
  const hasStaleAlias = host.displayName !== undefined
  return { changed: canonicalDiffers || hasStaleAlias, value }
}

/** Minimal hosts snapshot needed to resolve a live UI label for any host id. */
export interface HostLabelSource {
  self?: Pick<HostsStatus['self'], 'name'> | null
  hosts?: readonly Pick<KnownHost, 'id' | 'name' | 'displayName'>[] | null
  kept?: readonly { id: string; name: string }[] | null
}

/**
 * Resolves the live UI label for `hostId` from a hosts snapshot:
 * - When `hostId` is `undefined` (for example, an SSH endpoint or legacy entry without a host id),
 *   preserves `fallback` without substituting `self.name` or `homeHostId`.
 * - When `homeHostId` is non-null, a null `hostId` refers to that remote home host itself (such as
 *   a remote-hosted Bot's `selfTarget` or home-host grant/request) and resolves through
 *   `homeHostId`'s live `hostDisplayName`.
 * - When both `hostId` and `homeHostId` are null, resolves this computer's live `self.name`.
 * - For a non-null effective host id, uses live `hostDisplayName` from `hosts` once loaded,
 *   falling back to cached `kept` entries only before initial status loads.
 * - Falls back to `fallback` (trimmed) or `''` when the host is unknown or unnamed.
 */
export function resolveHostDisplayLabel(
  source: HostLabelSource | null | undefined,
  hostId: string | null | undefined,
  fallback?: string | null,
  homeHostId: string | null = null,
): string {
  if (hostId === undefined) return fallback?.trim() || ''
  const effectiveHostId = hostId ?? homeHostId ?? null
  if (effectiveHostId === null) {
    const selfName = source?.self?.name?.trim()
    if (selfName) return selfName
    return fallback?.trim() || ''
  }
  if (Array.isArray(source?.hosts)) {
    const live = source.hosts.find((entry) => entry.id === effectiveHostId)
    if (live) {
      const name = hostDisplayName(live).trim()
      if (name) return name
    }
    return fallback?.trim() || ''
  }
  const kept = source?.kept?.find((entry) => entry.id === effectiveHostId)
  if (kept) {
    const name = kept.name.trim()
    if (name) return name
  }
  return fallback?.trim() || ''
}

/**
 * Returns paired hosts whose effective `hostDisplayName` changed relative to `previous`
 * (ignoring newly added or removed hosts).
 */
export function diffHostDisplayNames(
  previous: ReadonlyMap<string, string>,
  current: readonly Pick<KnownHost, 'id' | 'name' | 'displayName'>[],
): { hostId: string; hostName: string }[] {
  const renamed: { hostId: string; hostName: string }[] = []
  for (const host of current) {
    const nextName = hostDisplayName(host)
    const prevName = previous.get(host.id)
    if (prevName !== undefined && prevName !== nextName) {
      renamed.push({ hostId: host.id, hostName: nextName })
    }
  }
  return renamed
}

/**
 * Merges `extra` names into `previous` aliases for a host now named `currentName`: drops the
 * current name and duplicates case-insensitively, keeps newest names first up to
 * `MAX_HOST_ALIASES`, and returns undefined when none remain.
 */
export function mergeHostAliases(
  currentName: string,
  previous: readonly string[] | undefined,
  extra: readonly (string | null | undefined)[],
): string[] | undefined {
  const seen = new Set<string>([currentName.trim().toLowerCase()])
  const kept: string[] = []
  for (const candidate of [...extra, ...(previous ?? [])]) {
    if (!isHostAlias(candidate)) continue
    const trimmed = candidate.trim()
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(trimmed)
    if (kept.length === MAX_HOST_ALIASES) break
  }
  return kept.length > 0 ? kept : undefined
}

const isPort = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 65535

/**
 * An SSH address trimmed; null when ssh would read it as an option, or it holds a space or a
 * control character.
 */
function sshTargetText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const target = value.trim()
  if (!target || target.length > MAX_SSH_TARGET || target.startsWith('-')) return null
  // eslint-disable-next-line no-control-regex
  return /[\s\u0000-\u001f\u007f]/.test(target) ? null : target
}

/**
 * Splits a non-URI bracketed IPv6 SSH target (`[host]` or `user@[host]`, with optional `:port`)
 * into the bare target OpenSSH accepts and its optional numeric port.
 */
function parseBracketedSshTarget(
  target: string,
):
  | { kind: 'plain' }
  | { kind: 'ok'; target: string; sshPort?: number }
  | { kind: 'error'; problem: 'port' | 'target' } {
  const at = target.lastIndexOf('@')
  const userPrefix = at === -1 ? '' : target.slice(0, at + 1)
  const host = target.slice(at + 1)
  if (!host.includes('[') && !host.includes(']')) return { kind: 'plain' }
  const parts = /^\[([^[\]]+)\](?::([^:]*))?$/.exec(host)
  if (!parts) return { kind: 'error', problem: 'target' }
  const inner = parts[1]!
  // Brackets outside `ssh://` are only for IPv6 literals (which always contain `:`).
  if (!inner.includes(':') || /[/?#]/.test(inner)) return { kind: 'error', problem: 'target' }
  const portText = parts[2]
  if (portText === undefined) return { kind: 'ok', target: `${userPrefix}${inner}` }
  if (!/^\d+$/.test(portText) || !isPort(Number(portText))) {
    return { kind: 'error', problem: 'port' }
  }
  return { kind: 'ok', target: `${userPrefix}${inner}`, sshPort: Number(portText) }
}

/**
 * What is wrong with an SSH address as typed: the port of an `ssh://` or bracketed IPv6 target,
 * or anything else, such as an empty user or host; null when ssh can take it.
 */
export function sshTargetProblem(value: unknown): 'port' | 'target' | null {
  const target = sshTargetText(value)
  if (target === null) return 'target'
  const uri = /^ssh:\/\/(.*?)\/?$/i.exec(target)
  const address = uri ? uri[1]! : target
  // ssh takes the last `@` as the end of the user.
  const at = address.lastIndexOf('@')
  const host = address.slice(at + 1)
  if (at === 0) return 'target'
  // `:22` is a port without a host, while `::1` is an IPv6 address.
  if (!uri) {
    const bracketed = parseBracketedSshTarget(target)
    if (bracketed.kind === 'error') return bracketed.problem
    if (bracketed.kind === 'ok') return null
    return /^(?:$|\/|\[\]|:(?!:))/.test(host) ? 'target' : null
  }
  if (/[/?#]/.test(address) || address.slice(0, Math.max(at, 0)).includes(':')) return 'target'
  // In a URI an IPv6 address stands in brackets, so any other colon starts the port.
  const parts = /^(?:\[[^[\]]+\]|[^:[\]]+)(?::([^:]*))?$/.exec(host)
  if (!parts) return 'target'
  const port = parts[1]
  if (port === undefined) return null
  return /^\d+$/.test(port) && isPort(Number(port)) ? null : 'port'
}

/**
 * Normalizes a typed SSH target into the form OpenSSH accepts (`user@::1` + `sshPort` instead of
 * non-URI bracketed `user@[::1]:2222`, which OpenSSH passes literally and fails to resolve).
 */
export function normalizeSshAddressTarget(
  value: unknown,
): { target: string; sshPort?: number } | null {
  if (sshTargetProblem(value) !== null) return null
  const target = sshTargetText(value)
  if (target === null) return null
  if (/^ssh:\/\//i.test(target)) return { target }
  const bracketed = parseBracketedSshTarget(target)
  if (bracketed.kind === 'ok') {
    return {
      target: bracketed.target,
      ...(bracketed.sshPort !== undefined ? { sshPort: bracketed.sshPort } : {}),
    }
  }
  return { target }
}

/**
 * An SSH address as typed, trimmed: `user@host`, a host, an alias of the user's SSH config or an
 * `ssh://` address; null when something is wrong with it or when a non-URI bracketed target
 * carries a port that requires `normalizeSshAddressTarget` / `parseSshAddress`.
 */
export function parseSshTarget(value: unknown): string | null {
  const normalized = normalizeSshAddressTarget(value)
  if (normalized === null || normalized.sshPort !== undefined) return null
  return normalized.target
}

/** An SSH server's port as typed or kept, 1 to 65535; null otherwise. */
export function parseSshPort(value: unknown): number | null {
  return isPort(value) ? value : null
}

/**
 * A key file's path as chosen or kept: absolute, on POSIX or Windows, and free of control
 * characters, so it reaches ssh as one argument it reads as a file; null otherwise.
 */
export function parseIdentityFile(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTITY_FILE) {
    return null
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
    ? value
    : null
}

/**
 * An SSH address with its options, as it crosses a process: the target normalized for OpenSSH,
 * and each option absent or valid; null when any part is not or when a port is given twice.
 */
export function parseSshAddress(value: unknown): SshAddress | null {
  if (typeof value !== 'object' || value === null) return null
  const { target, sshPort, identityFile } = value as Record<string, unknown>
  const normalized = normalizeSshAddressTarget(target)
  if (normalized === null) return null
  const explicitPort = sshPort === undefined ? undefined : parseSshPort(sshPort)
  const file = identityFile === undefined ? undefined : parseIdentityFile(identityFile)
  if (explicitPort === null || file === null) return null
  if (normalized.sshPort !== undefined && explicitPort !== undefined) return null
  const port = explicitPort ?? normalized.sshPort
  return {
    target: normalized.target,
    ...(port === undefined ? {} : { sshPort: port }),
    ...(file === undefined ? {} : { identityFile: file }),
  }
}

/** An address kept earlier, which stays even when it would not be taken as a new one. */
function keptSshAddress(value: object): SshAddress | null {
  const { target, sshPort, identityFile } = value as Record<string, unknown>
  const parsed = sshTargetText(target)
  if (parsed === null) return null
  const port = sshPort === undefined ? undefined : parseSshPort(sshPort)
  const file = identityFile === undefined ? undefined : parseIdentityFile(identityFile)
  if (port === null || file === null) return null
  return {
    target: parsed,
    ...(port === undefined ? {} : { sshPort: port }),
    ...(file === undefined ? {} : { identityFile: file }),
  }
}

function parseSshRoute(value: unknown): SshRoute | null {
  if (typeof value !== 'object' || value === null) return null
  const { target, port, startup, idleTimeoutMinutes } = value as Record<string, unknown>
  const address = keptSshAddress(value)
  if (address === null || address.target !== target || !isPort(port)) return null
  if (startup !== undefined && !isHostStartupMode(startup)) return null
  if (idleTimeoutMinutes !== undefined && !isSshIdleTimeoutMinutes(idleTimeoutMinutes)) return null
  return {
    ...address,
    port,
    ...(startup !== undefined ? { startup } : {}),
    ...(idleTimeoutMinutes !== undefined ? { idleTimeoutMinutes } : {}),
  }
}

/** A WSL distribution name as selected or persisted: non-empty, no leading `-`, no control chars. */
export function parseWslDistroName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (!name || name.length > MAX_WSL_DISTRO || name.startsWith('-')) return null
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(name) ? null : name
}

function parseWslRoute(value: unknown): WslRoute | null {
  if (typeof value !== 'object' || value === null) return null
  const { distro, port, startup, managedRun } = value as Record<string, unknown>
  const parsedDistro = parseWslDistroName(distro)
  if (parsedDistro === null || parsedDistro !== distro || !isPort(port)) return null
  if (!isWslStartupMode(startup)) return null
  if (managedRun !== undefined && typeof managedRun !== 'boolean') return null
  return {
    distro: parsedDistro,
    port,
    startup,
    ...(managedRun === true ? { managedRun: true } : {}),
  }
}

const isDeviceId = (value: unknown): value is string =>
  typeof value === 'string' && DEVICE_ID.test(value)

/** A known host as it is kept and reported, or null when the value is not one. */
export function parseKnownHost(value: unknown): KnownHost | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.id !== 'string' || !DEVICE_ID.test(v.id)) return null
  if (!isText(v.publicKey, 64) || !isText(v.name, 256)) return null
  if (v.systemName !== undefined && !isHostAlias(v.systemName)) return null
  if (v.deviceId !== undefined && !isDeviceId(v.deviceId)) return null
  if (v.displayName !== undefined && !isHostDisplayName(v.displayName)) return null
  if (!isText(v.platform, 64) || !isText(v.version, 64)) return null
  if (!isDeviceName(v.deviceName) || !isTime(v.addedAt)) return null
  if (!(v.lastOnlineAt === null || isTime(v.lastOnlineAt))) return null
  if (!Array.isArray(v.addresses) || v.addresses.length > MAX_HOST_ADDRESSES) return null
  const addresses = v.addresses.map(parseDirectAddress)
  if (addresses.some((address) => address === null)) return null
  const ssh = v.ssh === undefined ? undefined : parseSshRoute(v.ssh)
  if (ssh === null) return null
  const wsl = v.wsl === undefined ? undefined : parseWslRoute(v.wsl)
  if (wsl === null) return null
  const relay = v.relay === undefined ? undefined : parseHostRelay(v.relay)
  if (relay === null) return null
  if (v.relayRoute !== undefined && !isHostRelayRoute(v.relayRoute)) return null
  if (!(v.account === undefined || v.account === null || isAccountId(v.account))) return null
  if (!(v.otherAccount === undefined || isAccountId(v.otherAccount))) return null
  if (!(v.clientId === undefined || isClientId(v.clientId))) return null
  let aliases: string[] | undefined
  if (v.aliases !== undefined) {
    if (!Array.isArray(v.aliases) || v.aliases.length > MAX_HOST_ALIASES) return null
    if (!v.aliases.every(isHostAlias)) return null
    aliases = mergeHostAliases(v.name, v.aliases, [])
  }
  return {
    id: v.id,
    publicKey: v.publicKey,
    name: v.name,
    ...(v.systemName !== undefined ? { systemName: v.systemName } : {}),
    ...(v.deviceId !== undefined ? { deviceId: v.deviceId } : {}),
    ...(v.displayName !== undefined ? { displayName: v.displayName } : {}),
    platform: v.platform as Platform,
    version: v.version,
    addresses: addresses as DirectAddress[],
    deviceName: v.deviceName,
    addedAt: v.addedAt,
    lastOnlineAt: v.lastOnlineAt,
    removed: v.removed === true,
    ...(ssh ? { ssh } : {}),
    ...(wsl ? { wsl } : {}),
    ...(relay ? { relay } : {}),
    ...(v.relayRoute !== undefined ? { relayRoute: v.relayRoute } : {}),
    ...(v.account !== undefined ? { account: v.account as string | null } : {}),
    ...(v.otherAccount !== undefined ? { otherAccount: v.otherAccount as string } : {}),
    ...(v.clientId !== undefined ? { clientId: v.clientId } : {}),
    ...(aliases ? { aliases } : {}),
  }
}

const STOPS: readonly string[] = ['removed', 'update_client', 'update_host', 'other_account']

function parseConnectionFeatures(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const kept: string[] = []
  const seen = new Set<string>()
  for (const item of value.slice(0, 32)) {
    if (
      typeof item === 'string' &&
      item.length > 0 &&
      item.length <= 64 &&
      // eslint-disable-next-line no-control-regex
      !/[\u0000-\u001f\u007f-\u009f]/.test(item) &&
      !seen.has(item)
    ) {
      seen.add(item)
      kept.push(item)
    }
  }
  return kept.length > 0 ? kept : undefined
}

function parseSshFailure(value: unknown): SshConnectionFailure | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { problem, detail } = value as Record<string, unknown>
  if (typeof problem !== 'string' || !SSH_CONNECTION_PROBLEMS.includes(problem)) return undefined
  const cleanedDetail =
    typeof detail === 'string'
      ? detail
          .replace(/[\r\n]+/g, ' ')
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
          .trim()
          .slice(0, MAX_FAILURE_DETAIL)
      : ''
  return {
    problem: problem as SshConnectionProblem,
    ...(cleanedDetail ? { detail: cleanedDetail } : {}),
  }
}

function parseConnection(value: unknown): HostConnection | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    state,
    address,
    peer,
    relay,
    region,
    regionNames,
    own,
    reason,
    terminal,
    features,
    wslPaused,
    sshPaused,
    sshFailure,
    disconnected,
    retrying,
    rtt,
    standbyRelay,
    standbyOwn,
    bytesIn,
    bytesOut,
    dataBytesIn,
    dataBytesOut,
    dataLane,
    p2p,
  } = value as Record<string, unknown>
  if (state === 'connecting') return { state }
  if (state === 'offline') {
    const paused = WSL_PAUSE_REASONS.includes(wslPaused as string)
      ? (wslPaused as WslPauseReason)
      : undefined
    const sshPause = SSH_PAUSE_REASONS.includes(sshPaused as string)
      ? (sshPaused as SshPauseReason)
      : undefined
    const parsedSshFailure = parseSshFailure(sshFailure)
    return {
      state,
      ...(RELAY_PROBLEMS.includes(relay as string) ? { relay: relay as RelayProblem } : {}),
      ...(paused ? { wslPaused: paused } : {}),
      ...(sshPause ? { sshPaused: sshPause } : {}),
      ...(parsedSshFailure ? { sshFailure: parsedSshFailure } : {}),
      ...(disconnected === true ? { disconnected } : {}),
      ...(retrying === true ? { retrying } : {}),
    }
  }
  if (state === 'online') {
    const parsedFeatures = parseConnectionFeatures(features)
    const standbyOrigin =
      typeof standbyRelay === 'string' && standbyRelay.length <= 300
        ? relayOrigin(standbyRelay)
        : null
    const parsedDataLane = dataLane === undefined ? undefined : parseDataLaneReport(dataLane)
    const parsedP2p = p2p === undefined ? undefined : parseP2pLinkStatus(p2p)
    const extra = {
      ...(terminal === true ? { terminal: true as const } : {}),
      ...(parsedFeatures ? { features: parsedFeatures } : {}),
      ...(isRtt(rtt) ? { rtt: Math.round(rtt) } : {}),
      ...(standbyOrigin ? { standbyRelay: standbyOrigin } : {}),
      ...(standbyOrigin && standbyOwn === true ? { standbyOwn: true as const } : {}),
      ...(isByteCount(bytesIn) ? { bytesIn } : {}),
      ...(isByteCount(bytesOut) ? { bytesOut } : {}),
      ...(isByteCount(dataBytesIn) && dataBytesIn > 0 ? { dataBytesIn } : {}),
      ...(isByteCount(dataBytesOut) && dataBytesOut > 0 ? { dataBytesOut } : {}),
      ...(parsedDataLane ? { dataLane: parsedDataLane } : {}),
      ...(parsedP2p ? { p2p: parsedP2p } : {}),
    }
    if (peer === true) return { state, peer: true, ...extra }
    if (typeof relay === 'string') {
      if (relayOrigin(relay) !== relay) return null
      if (own === true) return { state, relay, own: true, ...extra }
      const parsedNames = parseRegionNames(regionNames)
      return {
        state,
        relay,
        ...(isRegionName(region) ? { region } : {}),
        ...(parsedNames ? { regionNames: parsedNames } : {}),
        ...extra,
      }
    }
    const parsed = parseDirectAddress(address)
    return parsed ? { state, address: parsed, ...extra } : null
  }
  if (state === 'stopped' && STOPS.includes(reason as string)) {
    return { state, reason: reason as HostStop }
  }
  return null
}

/** A host's status as the remote host reports it, checked where it crosses a process. */
export function parseHostStatus(value: unknown): HostStatus | null {
  const host = parseKnownHost(value)
  const connection = parseConnection((value as { connection?: unknown } | null)?.connection)
  return host && connection ? { ...host, connection } : null
}

const isRtt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 60_000

const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Client relay nodes snapshot as the remote host reports it, checked where it crosses a process. */
export function parseClientRelayNodes(value: unknown): ClientRelayNodes | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const fields = value as Record<string, unknown>
  if (
    typeof fields.preference !== 'string' ||
    !Array.isArray(fields.official) ||
    !Array.isArray(fields.own)
  ) {
    return null
  }
  const official: ClientRelayOfficialNode[] = []
  for (const raw of fields.official.slice(0, MAX_LISTED_REGIONS * 2)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const entry = raw as Record<string, unknown>
    if (
      !isRegionId(entry.id) ||
      typeof entry.url !== 'string' ||
      relayOrigin(entry.url) !== entry.url
    ) {
      return null
    }
    if (entry.name !== undefined && !isRegionName(entry.name)) return null
    const names = parseRegionNames(entry.names)
    if (names === null) return null
    if (entry.group !== undefined && !isRelayGroup(entry.group)) return null
    if (entry.rtt !== null && !isRtt(entry.rtt)) return null
    if (typeof entry.inUse !== 'boolean') return null
    official.push({
      id: entry.id,
      url: entry.url,
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      ...(names ? { names } : {}),
      ...(entry.group !== undefined ? { group: entry.group as RelayGroup } : {}),
      rtt: entry.rtt,
      inUse: entry.inUse,
    })
  }
  const own: ClientRelayOwnNode[] = []
  for (const raw of fields.own.slice(0, 100)) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const entry = raw as Record<string, unknown>
    if (typeof entry.origin !== 'string' || relayOrigin(entry.origin) !== entry.origin) return null
    if (entry.id !== undefined && !isOwnRelayId(entry.id)) return null
    if (entry.name !== undefined && !isRegionName(entry.name)) return null
    if (entry.rtt !== null && !isRtt(entry.rtt)) return null
    if (typeof entry.inUse !== 'boolean') return null
    own.push({
      ...(entry.id !== undefined ? { id: entry.id } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      origin: entry.origin,
      rtt: entry.rtt,
      inUse: entry.inUse,
    })
  }
  return {
    preference: serializeRelayPreference(parseRelayPreference(fields.preference)),
    official,
    own,
  }
}

const FAILURES: readonly string[] = [
  'void',
  'rejected',
  'unreachable',
  'wrong_account',
  'signed_out',
  'update_client',
  'update_host',
  'busy',
  'cooling_down',
  'host_offline',
  'other_account',
  'other_host',
  'device_limit',
  'ssh_missing',
  'ssh_unreachable',
  'ssh_auth',
  'ssh_host_unknown',
  'ssh_host_changed',
  'ssh_forwarding',
  'ssh_unsupported',
  'ssh_install',
  'ssh_not_running',
  'ssh_failed',
  'wsl_missing',
  'wsl_unsupported_version',
  'wsl_uninitialized',
  'wsl_unsupported',
  'wsl_install',
  'wsl_not_running',
  'wsl_failed',
]

/** The most of a failure's detail kept, as the last lines of an install's output. */
export const MAX_FAILURE_DETAIL = 4096

const isVersionText = (value: unknown): value is string => isText(value, 64)

function parseSshStep(value: Record<string, unknown>): SshStep | null {
  const { step, version, from, to } = value
  if (step === 'connecting' || step === 'adding' || step === 'opening') return { step }
  if (step === 'installing') return isVersionText(version) ? { step, version } : null
  if (step === 'updating') {
    return isVersionText(from) && isVersionText(to) ? { step, from, to } : null
  }
  return null
}

function parseWslStep(value: Record<string, unknown>): WslStep | null {
  const { step, version, from, to } = value
  if (step === 'waking' || step === 'connecting' || step === 'adding' || step === 'opening') {
    return { step }
  }
  if (step === 'installing') return isVersionText(version) ? { step, version } : null
  if (step === 'updating') {
    return isVersionText(from) && isVersionText(to) ? { step, from, to } : null
  }
  return null
}

/** A pairing state as the remote host reports it, checked where it crosses a process. */
export function parseHostPairingState(value: unknown): HostPairingState | null {
  if (typeof value !== 'object' || value === null) return null
  const fields = value as Record<string, unknown>
  const { state, host, reason, detail } = fields
  if (state === 'connecting') return { state }
  if (state === 'confirm') {
    const { code } = fields
    if (code !== undefined && (typeof code !== 'string' || !/^\d{6}$/.test(code))) return null
    return code === undefined ? { state } : { state, code }
  }
  if (state === 'compare') {
    const { code, matched } = fields
    if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof matched !== 'boolean') {
      return null
    }
    const transcript = fields.transcript === undefined ? null : parseTranscript(fields.transcript)
    if (fields.transcript !== undefined && !transcript) return null
    return transcript ? { state, code, matched, transcript } : { state, code, matched }
  }
  if (state === 'ssh') {
    const step = parseSshStep(fields)
    return step ? { state, ...step } : null
  }
  if (state === 'wsl') {
    const step = parseWslStep(fields)
    return step ? { state, ...step } : null
  }
  if (state === 'added') {
    const parsed = parseHostStatus(host)
    if (!parsed) return null
    const { reverse, updated } = fields
    return {
      state,
      host: parsed,
      ...(typeof reverse === 'string' && REVERSE_OUTCOMES.includes(reverse)
        ? { reverse: reverse as ReverseOutcome }
        : {}),
      ...(updated === true ? { updated: true as const } : {}),
    }
  }
  if (state === 'failed' && FAILURES.includes(reason as string)) {
    const failed = { state, reason: reason as HostPairingFailure } as const
    return typeof detail === 'string' && detail.length > 0
      ? { ...failed, detail: detail.slice(-MAX_FAILURE_DETAIL) }
      : failed
  }
  return null
}
