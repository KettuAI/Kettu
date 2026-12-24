// Device connections: each one answered as the Noise IK responder, or as the IKpsk1 responder of
// the open pairing code, then hello and welcome, then the device's session as a port to the agent
// host, whose protocol passes through unchanged but for binary values: a request's come from the
// device's uploads, a result's go as byte streams, and media is read from disk here. The device's
// terminals go on a port of their own to the terminal host, and an owner's calls beyond its
// sessions to the host's parent. From protocol version 2 a session outlives its connection for a
// while, what it sends waiting in its outbox, and the device's next connection may take it over.

import { addLogSecret, logLevel, writeLog } from '@shared/log/process-log'
import { randomBytes } from 'node:crypto'
import { open, realpath, stat, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import type { ArtifactTypeInfo } from '@shared/artifact-types'
import type { HostMethod, HostResult } from '@shared/agent-host'
import { errorAnswer, messageHeader } from '@shared/artifact-capabilities'
import { isHtmlPath } from '@shared/artifact-files'
import { ARTIFACT_ID } from '@shared/artifacts'
import { MAX_EMBEDDED_DIAGRAMS_BYTES } from '@shared/diagram-embed'
import type { AdminAnswer } from '@shared/host-control'
import { loggedPortError, t } from '@shared/hosts-text'
import type { PortChannel } from '@shared/port-channel'
import { isPortError, type PortError } from '@shared/port-rpc'
import type { ActivityActor, NewActivity } from '@shared/remote/activity'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import { Channel, MAX_MESSAGE, type ChannelMessage } from '@shared/remote/channel'
import { DATA_LANE_FEATURE } from '@shared/remote/data-lane'
import {
  normalizeDeviceName,
  otherAccount,
  type NewDevice,
  type PairedDevice,
  type PortDevice,
} from '@shared/remote/device'
import {
  DISCOVER_PROLOGUE,
  discoveryNonce,
  type DiscoveryEnd,
  pairCode,
  parsePairCommit,
  parsePairConfirm,
  parsePairReveal,
  REVERSE_HOST_FEATURE,
  revealMatches,
  type PairNonce,
  type PairGroup,
  type PairTranscript,
} from '@shared/remote/discovery'
import {
  isHostAdminMethod,
  type HostAdminEvent,
  type HostAdminMethod,
  type JoinedVia,
} from '@shared/remote/host-admin'
import {
  HOST_KEEPALIVE,
  Keepalive,
  KEEPALIVE_VERSION,
  keepaliveMessage,
  type KeepaliveTimings,
  type Ping,
  type Pong,
} from '@shared/remote/keepalive'
import { Handshake, type KeyPair, type TransportCiphers } from '@shared/remote/noise'
import {
  isP2pMessage,
  P2P_DATA_FEATURE,
  P2P_FEATURE,
  parseP2p,
  PeerAnswers,
  type PeerSystem,
} from '@shared/remote/p2p'
import { pairingCode } from '@shared/remote/pairing'
import { bytesOf, findPlaces, isBinary } from '@shared/remote/places'
import {
  ACCOUNT_ATTACH_FEATURE,
  ARCHIVED_SESSIONS_LAZY_FEATURE,
  BACKGROUND_PACE_MS,
  BACKGROUND_RESUME_MS,
  BROWSER_FEATURE,
  DEVICE_LIST_WATCH_FEATURE,
  IMAGE_REFS_FEATURE,
  isClientId,
  LOAD_FEATURE,
  negotiate,
  parseHello,
  parsePromote,
  RESPONSE_STREAM_FEATURE,
  RESUME_MS,
  RESUME_VERSION,
  SESSION_AUTHORIZED_ROOT_FEATURE,
  SESSION_EXISTING_WORKTREE_FEATURE,
  MANUAL_UNREAD_FEATURE,
  PLUGIN_AGENTS_FEATURE,
  PLUGIN_FRAMES_FEATURE,
  PLUGIN_PAGES_FEATURE,
  SESSION_LIST_DELTA_FEATURE,
  SESSION_SCOPE_FEATURE,
  STANDBY_FEATURE,
  STRUCTURED_DIFF_FEATURE,
  TOOL_DIGESTS_FEATURE,
  TOOL_OUTPUT_APPEND_FEATURE,
  type Addresses,
  type RelayMoved,
  type Closing,
  type ClosingReason,
  type DirectAddress,
  type Hello,
  type HostRenamed,
  type Renamed,
  type ResponseStream,
  type Standby,
  type TerminalAccess,
  type Welcome,
  type WelcomeDaemon,
} from '@shared/remote/protocol'
import {
  NOTIFICATIONS_GET,
  NOTIFICATIONS_SET,
  PUSH_FEATURE,
  PUSH_VERSION,
  parseNotificationsUpdate,
} from '@shared/remote/push'
import { WEB_PUSH_FEATURE, type NotificationsWithdrawn } from '@shared/remote/web-push'
import { removalAt } from '@shared/remote/status'
import {
  privateAddress,
  type DeviceSessionReport,
  type SessionPath,
  type SessionVia,
} from '@shared/remote/sessions'
import { sanitizeInboxFilename } from '@shared/remote/inbox'
import {
  BYTES_FEATURE,
  FILE_TRANSFER_FEATURE,
  HOST_FS_FEATURE,
  isDeviceStream,
  isUploadRef,
  MAX_FILE_STREAMS,
  MAX_MEDIA_STREAMS,
  MAX_UPLOADS,
  STREAMED_RESPONSE_BYTES,
  type FileArchiveResult,
  type FileReadResult,
  type MediaReadResult,
  type StreamCancel,
  type StreamRef,
} from '@shared/remote/streams'
import {
  decodeRelayBytes,
  encodeRelayBytes,
  relayOrigin,
  type HostRelay,
} from '@shared/remote/relay'
import {
  REGIONS_CHANNEL_FEATURE,
  type RelayOwnMessage,
  type RelayRegionsMessage,
} from '@shared/remote/relay-regions'
import type { Transport } from '@shared/remote/transport'
import type { LogFn } from '../agent-host/storage'
import type { ActivityLog } from './activity'
import { DataLaneRouter, HostDataLane } from './data-lane'
import { DeviceDevices, isDeviceMethod } from './device-devices'
import { DeviceRemoteDesktop, isRemoteDesktopRpcMethod } from './device-remote-desktop'
import type { DiscoveryRequests, DiscoverySlot } from './discovery'
import { DeviceTerminal, isTerminalMethod, notAllowed } from './device-terminal'
import type { DeviceStore, RemovedDevice } from './devices'
import { bytesSource, chunkStreamSource, Downloads, fileSource } from './downloads'
import {
  defaultArchiveFilename,
  resolveHostPath,
  verifyProjectScopedRealPath,
} from './file-transfer'
import {
  ZipArchiveError,
  buildZipInputTargets,
  collectZipEntries,
  isZipLimitError,
  isZipPermissionError,
  streamZipEntries,
  type ArchiveTargetSource,
} from './zip-stream'
import { HostForwards } from './forwards'
import { ArtifactFrames, FRAME_PATH } from './frames'
import type { DeviceNotifications } from './notifications'
import { isReadMethod, logDeviceDelivery, logDeviceLiveUpdate } from '@shared/log/requests'
import { wholeJson } from '@shared/whole-text'
import {
  IN_FLIGHT_BYTES,
  Outbox,
  type OutboxLimits,
  type OutboxTrace,
  type OutboxWriteTiming,
} from './outbox'
import type { PairingCode, PairingCodes } from './pairing'
import { SessionTitles } from './titles'
import { UploadCounts, UploadError, Uploads } from './uploads'

/** How long a connection has from being accepted to its hello. */
const HELLO_TIMEOUT_MS = 10_000

/** Refusals report at most once a second, so a flood of them does not flood main with statuses. */
const REFUSED_REPORT_MS = 1_000
/** How often devices not seen for 90 days are looked for. */
const SWEEP_MS = 60 * 60 * 1000

/** Requests whose success a device's activity notes, by method. */
const NOTED = {
  'sessions.create': 'session-created',
  'sessions.archive': 'session-archived',
  'sessions.delete': 'session-deleted',
} as const

/** The requests of one connection waiting for an answer to note; more are not noted. */
const MAX_NOTED = 64

type NotedKind = (typeof NOTED)[keyof typeof NOTED]

type Summary = { id?: unknown; title?: unknown }

const MAX_HOST_NAME = 256

/** Methods only the remote host calls on a device's port, whose answers the device never sees. */
const REMOTE_HOST_ONLY: ReadonlySet<string> = new Set<HostMethod>([
  'media.authorize',
  'artifacts.content',
  'artifacts.runtime',
])

/** The longest name a device may give a frame's stream. */
const STREAM_CHARS = 128

/** A device hears the host's round trips again at most this often when nothing else changed. */
const REGIONS_RTT_MS = 60_000

/** The relay regions as devices hear of them, and their preferences, which the host keeps. */
export interface ServerRegions {
  /** Whether the host holds a verified region list, which welcomes then name. */
  offered(): boolean
  message(): RelayRegionsMessage | null
  /** Current enabled own-relay latency message, or null when off. */
  ownMessage?(): RelayOwnMessage | null
  /** A device's `relay.prefer`, checked there. */
  preferred(deviceId: string, value: unknown): void
  /** A device connected, which keeps its preference. */
  seen(deviceId: string): void
}

export interface RemoteServerOptions {
  staticKey: KeyPair
  devices: DeviceStore
  activity: ActivityLog
  pairing: PairingCodes
  /** Requests from devices of the host's Kettu account, which only the relay brings. */
  discovery?: DiscoveryRequests
  host: Welcome['host']
  /** The folder uploads are assembled in, emptied before the server starts. */
  uploads: string
  /** How long an upload may wait for bytes or a request, a minute unless a test shortens it. */
  uploadIdleMs?: number
  /** Bytes a device's uploads may hold unwritten, MAX_UNWRITTEN unless a test lowers it. */
  maxUnwritten?: number
  /** A port to the agent host for a device's session, or null while the agent host is down. */
  openAgentPort(device: PortDevice): Promise<PortChannel | null>
  /** Whether devices may use the terminal from the start; they may not when absent. */
  terminal?: boolean
  /** The host's id on the Kettu relay and its relays while it uses the relay, for welcomes. */
  relay?(): HostRelay | null
  /**
   * The Kettu account the host is signed in to now, null for none: a device whose hello names
   * another is turned away on every path. Absent, as in tests, the host is signed in to none.
   */
  account?(): string | null
  /**
   * The host's signed-in client id (`token_family.id`) at the Kettu account service, included in
   * welcomes while signed in so paired devices can reconcile this host after renames.
   */
  clientId?(): string | null
  /** The host's id on the relay, which a batch of computers connected to at once must name. */
  relayId?(): string | null
  /** Whether welcomes offer `remote.addReverseHost`, which the host's parent then runs. */
  reverseHosts?(): boolean
  /** 仅 daemon 提供：实时返回纯自建中继标志与客户端元数据，随 Welcome 下发。 */
  daemon?(): WelcomeDaemon | null
  /** A device that was not paired was added, by any path. */
  joined?(device: PairedDevice, via: JoinedVia): void
  /** The relay regions, which devices that read them hear of; none without the relay. */
  regions?: ServerRegions
  /** The devices' notifications, which a host without its signing key has none of. */
  notifications?(): DeviceNotifications | null
  /** WebRTC peer-to-peer backend; null or absent disables P2P signaling on this host. */
  peers?(): PeerSystem | null
  /** A port to the terminal host for a device's terminals, or null while it cannot have one. */
  openTerminalPort?(device: PortDevice): Promise<PortChannel | null>
  /** A port to the device host for a device's mobile devices, or null while it cannot have one. */
  openDevicePort?(device: PortDevice): Promise<PortChannel | null>
  /** A port to the Remote Desktop host service in main, or null where unsupported. */
  openRemoteDesktopPort?(
    device: PortDevice,
    via: 'direct' | 'p2p' | 'relay',
  ): Promise<PortChannel | null>
  /**
   * Hands an owner's call beyond its sessions to the host's parent, which answers it; without it
   * devices are refused these calls.
   */
  admin?(deviceId: string, method: HostAdminMethod, params: unknown): Promise<AdminAnswer>
  /** The devices or the sessions open changed, or refusals did, reported at most once a second. */
  changed(): void
  log: LogFn
  helloTimeoutMs?: number
  /** When a quiet device is pinged and given up, HOST_KEEPALIVE unless a test shortens it. */
  keepalive?: KeepaliveTimings
  /** How long a device the owner disconnected is turned away; 30 s when absent. */
  disconnectHoldMs?: number
  /** How long a session waits for its device to resume it, RESUME_MS unless a test shortens it. */
  resumeMs?: number
  /** The same for a device in the background, BACKGROUND_RESUME_MS unless a test changes it. */
  backgroundResumeMs?: number
  /** What a device's outbox holds, OUTBOX_LIMITS unless a test lowers them. */
  outboxLimits?: Partial<OutboxLimits>
  /** 数据面流路由器；缺省时由 RemoteServer 内部自动创建并通过 `server.dataLaneRouter` 暴露。 */
  dataLaneRouter?: DataLaneRouter
  /** 数据面连接零活跃流时的空闲回收超时（毫秒），默认 60 秒。 */
  dataLaneIdleMs?: number
  now?: () => number
}

/** Authoritative inbound transport classification for a device connection. */
export type AcceptVia = SessionVia

/** What the listener that accepted a connection knows of where it came from. */
export interface AcceptInfo {
  /** The relay's origin, for a connection a relay joined. */
  relay?: string
  /** The peer's address, for a direct connection; reported only when it is private. */
  address?: string
}

/** How often the host times a round trip on each device's connection. */
const PROBE_MS = 60_000

/** A ping not answered in this long is given up for timing; the keepalive judges the connection. */
const PROBE_TIMEOUT_MS = 15_000

/**
 * How long a device the owner disconnected is turned away. An open app tries again after a second,
 * which would look as if nothing had happened.
 */
const DISCONNECT_HOLD_MS = 30_000

/** Bytes a connection carried, which its session adds up over the connections it moves across. */
interface ByteCounts {
  in: number
  out: number
}

/** `transport`, counting the bytes it carries into `counts`. */
function countedTransport(transport: Transport, counts: ByteCounts): Transport {
  return {
    send: (message) => {
      counts.out += message.byteLength
      transport.send(message)
    },
    onMessage: (listener) =>
      transport.onMessage((message) => {
        counts.in += message.byteLength
        listener(message)
      }),
    onClose: (listener) => transport.onClose(listener),
    close: () => transport.close(),
    buffered: () => transport.buffered(),
    drained: () => transport.drained(),
    pause: () => transport.pause(),
    resume: () => transport.resume(),
  }
}

/** True when a connection arrived through any relay (self-hosted or cloud). */
export function isViaRelay(via: AcceptVia): boolean {
  return (
    via === 'own-relay' ||
    via === 'official-relay' ||
    via === 'community-relay' ||
    via === 'main-relay'
  )
}

/** True when a connection arrived through any Kettu cloud relay (official, community, or main). */
export function isViaOfficialRelay(via: AcceptVia): boolean {
  return via === 'official-relay' || via === 'community-relay' || via === 'main-relay'
}

/**
 * True when Remote Desktop streaming is blocked on `via`.
 * Paid `official-relay`, `own-relay`, `p2p`, `ssh`, `direct`, and `lan-direct` are allowed;
 * `community-relay` and `main-relay` are blocked.
 */
export function isRemoteDesktopBlockedVia(via: AcceptVia): boolean {
  return via === 'community-relay' || via === 'main-relay'
}

/** The host's side of every device connection. */
export class RemoteServer {
  /** Connections that have no session yet: in their handshake, hello or pairing. */
  private readonly connections = new Set<DeviceConnection>()
  private readonly sessions = new Set<DeviceSession>()
  /** 已完成认证并运行独立 Data Lane 协议的数据面连接，与控制面会话物理隔离。 */
  private readonly dataLanes = new Set<HostDataLane>()
  /** 数据面流路由器，供插件总线、受控端口转发与文件收件箱模块注册流处理器。 */
  readonly dataLaneRouter: DataLaneRouter
  /** Each session's token for its device's next hello to resume it, used once. */
  private readonly tokens = new Map<string, DeviceSession>()
  /** Most recent `sessions.show` ids per device, retained across backgrounding and disconnects. */
  private readonly focusedByDevice = new Map<string, string[]>()
  /** Until when each device the owner disconnected is turned away. */
  private readonly held = new Map<string, number>()
  private refusedCount = 0
  private refusedTimer: ReturnType<typeof setTimeout> | null = null
  private refusedUnreported = false
  private directAddresses: DirectAddress[] = []
  private terminalAllowed: boolean
  private stopped = false
  private sweeper: ReturnType<typeof setInterval> | null = null
  private prober: ReturnType<typeof setInterval> | null = null
  private timedTimer: ReturnType<typeof setTimeout> | null = null
  private readonly now: () => number
  /** Each device's uploads in flight and their bytes not yet written, over all its connections. */
  readonly uploads: UploadCounts
  /** The artifact frames devices' sessions opened, which the direct port serves. */
  readonly frames = new ArtifactFrames<DeviceSession>()

  constructor(readonly options: RemoteServerOptions) {
    this.now = options.now ?? Date.now
    this.uploads = new UploadCounts(MAX_UPLOADS, options.maxUnwritten)
    this.dataLaneRouter = options.dataLaneRouter ?? new DataLaneRouter()
    // 已配对设备默认始终允许使用终端，保留该字段以兼容握手协议与旧版客户端
    this.terminalAllowed = options.terminal ?? true
  }

  /**
   * Takes a device's connection, which ends at its first message unless that names a device.
   * Only one the relay joined, and so signed in to the host's account, may ask to be added.
   */
  accept(transport: Transport, via: AcceptVia = 'direct', info: AcceptInfo = {}): void {
    if (this.stopped) return transport.close()
    const bytes: ByteCounts = { in: 0, out: 0 }
    this.connections.add(
      new DeviceConnection(countedTransport(transport, bytes), this, via, info, bytes),
    )
  }

  /** The host's Kettu account now, null while it is signed in to none. */
  get account(): string | null {
    return this.options.account?.() ?? null
  }

  /** WebRTC peer-to-peer backend when loaded on this host. */
  peers(): PeerSystem | null {
    return this.options.peers?.() ?? null
  }

  /**
   * The host signed in to another account, or out: devices last seen with another account than
   * the new one are turned away, their sessions closed, and the next welcomes carry it.
   */
  accountChanged(): void {
    const account = this.account
    if (account === null) return
    const away = (id: string | undefined): boolean => {
      const device = id === undefined ? null : this.options.devices.get(id)
      return device !== null && otherAccount(device, account)
    }
    for (const connection of this.connections) {
      if (away(connection.device?.id)) void connection.close('other_account')
    }
    for (const session of this.sessions) {
      if (away(session.device.id)) void session.close('other_account')
    }
    for (const lane of this.dataLanes) {
      if (away(lane.device.id)) void lane.close('other_account')
    }
  }

  /** The welcome's relay, while the host uses it. */
  relay(): { relay?: HostRelay } {
    const relay = this.options.relay?.() ?? null
    return relay ? { relay } : {}
  }

  /** Connections refused, at their first message or by the direct listener's limits. */
  get refused(): number {
    return this.refusedCount
  }

  /** Where devices may connect directly: in each welcome, and sent again when it changes. */
  get addresses(): DirectAddress[] {
    return this.directAddresses
  }

  setAddresses(addresses: DirectAddress[]): void {
    if (JSON.stringify(addresses) === JSON.stringify(this.directAddresses)) return
    this.directAddresses = addresses.map(({ host, port }) => ({ host, port }))
    for (const session of this.sessions) session.sendAddresses(this.directAddresses)
  }

  /** Whether devices may use the terminal: in each welcome, and sent again when it changes. */
  get terminal(): boolean {
    return this.terminalAllowed
  }

  /** The owner allowed devices the terminal or no longer does, which closes their terminals. */
  setTerminal(allowed: boolean): void {
    if (allowed === this.terminalAllowed) return
    this.terminalAllowed = allowed
    for (const session of this.sessions) session.terminalChanged(allowed)
  }

  /** Whether the device shows the session in front now, connected and not in the background. */
  showing(deviceId: string, sessionId: string): boolean {
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.showing(sessionId)) return true
    }
    return false
  }

  /** Whether the device is connected and in the foreground now, as a page in view. */
  foreground(deviceId: string): boolean {
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.foreground) return true
    }
    return false
  }

  /** Sessions the device last showed in front, retained while backgrounded or disconnected. */
  focusedSessions(deviceId: string): readonly string[] {
    return this.focusedByDevice.get(deviceId) ?? []
  }

  /** Records the device's latest `sessions.show` list so Live Activity updates follow it. */
  setFocusedSessions(deviceId: string, sessionIds: string[]): void {
    if (sessionIds.length === 0) {
      this.focusedByDevice.delete(deviceId)
    } else {
      this.focusedByDevice.set(deviceId, sessionIds)
    }
  }

  /**
   * Clears remembered focus when a device starts a fresh session (for example after a cold app
   * relaunch on Home), unless another connected session for the same device currently shows one.
   */
  clearStaleFocusedSessions(deviceId: string): void {
    const active = new Set<string>()
    for (const session of this.sessions) {
      if (session.device.id === deviceId && session.connected) {
        for (const id of session.shownSessions) active.add(id)
      }
    }
    this.setFocusedSessions(deviceId, [...active])
  }

  /** Tells the device's sessions that go on which notifications it should close. */
  withdrawn(deviceId: string, message: NotificationsWithdrawn): void {
    for (const session of this.sessions) {
      if (session.device.id === deviceId) session.withdrawn(message)
    }
  }

  /**
   * Each connected device's session as its owner sees it: the path, the relay, the round trip and
   * the standby. A device with two sessions open reports the newest.
   */
  sessionReports(): DeviceSessionReport[] {
    const byDevice = new Map<string, DeviceSessionReport>()
    for (const session of this.sessions) {
      const report = session.report()
      if (!report) continue
      const before = byDevice.get(report.device)
      if (!before || before.since < report.since) byDevice.set(report.device, report)
    }
    return [...byDevice.values()]
  }

  /** Times a round trip on every device's connection now, as Test all asks. */
  probeSessions(): void {
    for (const session of this.sessions) session.probe()
  }

  /** A round trip was timed: the owner hears it with the next report. */
  sessionTimed(): void {
    if (this.timedTimer || this.stopped) return
    this.timedTimer = setTimeout(() => {
      this.timedTimer = null
      if (!this.stopped) this.options.changed()
    }, 1_000)
  }

  /** The ids of the devices connected to a session now. */
  online(): string[] {
    const ids = new Set<string>()
    for (const session of this.sessions) {
      if (session.connected) ids.add(session.device.id)
    }
    return [...ids]
  }

  /** `via`: how it was added, a code unless the parent or the account vouched for it. */
  async addDevice(
    device: NewDevice,
    via: JoinedVia = 'code',
    store?: () => boolean,
  ): Promise<PairedDevice | null> {
    const key = Buffer.from(device.publicKey, 'base64')
    // Set up again over SSH, as an update does, it is no news to the other devices.
    const before = key.length === 32 ? this.options.devices.withKey(key) : null
    const added = await this.options.devices.add(device, store)
    if (added) {
      this.held.delete(added.id)
      this.options.activity.record(
        added.id,
        via === 'code' ? { kind: 'paired' } : { kind: 'paired', via },
      )
      for (const session of this.sessions) {
        if (session.device.id === added.id) session.syncDevice(added)
      }
      this.options.changed()
      if (!before) this.options.joined?.(added, via)
    }
    return added
  }

  /** Tells a device why and ends all it has open here: sessions, standbys and data lanes. */
  private closeDevice(id: string, reason: ClosingReason): Promise<void>[] {
    return [
      ...[...this.connections]
        .filter((connection) => connection.device?.id === id)
        .map((connection) => connection.close(reason)),
      ...[...this.sessions]
        .filter((session) => session.device.id === id)
        .map((session) => session.close(reason)),
      ...[...this.dataLanes]
        .filter((lane) => lane.device.id === id)
        .map((lane) => lane.close(reason)),
    ]
  }

  /**
   * Ends all of a device's connections and turns it away for a moment. It stays paired, so it
   * connects again after that. False when no such device is paired.
   */
  async disconnectDevice(id: string): Promise<boolean> {
    if (!this.options.devices.get(id)) return false
    this.held.set(id, this.now() + (this.options.disconnectHoldMs ?? DISCONNECT_HOLD_MS))
    // Clients of every version take this reason as a host to try again.
    const closing = this.closeDevice(id, 'unavailable')
    // The owner sees it gone now, not once a slow connection took the closing message.
    this.options.changed()
    await Promise.all(closing)
    return true
  }

  /** Whether the owner disconnected the device a moment ago. */
  holds(id: string): boolean {
    const until = this.held.get(id)
    if (until === undefined) return false
    if (this.now() < until) return true
    this.held.delete(id)
    return false
  }

  /** Forgets a device and ends its sessions at once. */
  async removeDevice(id: string, by: 'owner' | 'unseen' | 'reset' = 'owner'): Promise<boolean> {
    // The store forgets the device before its write, so a handshake meanwhile finds it removed.
    const removing = this.options.devices.remove(id)
    this.held.delete(id)
    const closing = this.closeDevice(id, 'removed')
    const removed = await removing
    await Promise.all(closing)
    if (removed) {
      this.focusedByDevice.delete(id)
      this.options.notifications?.()?.forget(id)
      this.options.activity.record(id, { kind: 'removed', by })
      this.options.changed()
    }
    return removed
  }

  /**
   * Renames a device and tells its open sessions; null when there is no such device or nothing
   * of the name is left once it is cleaned up.
   */
  async renameDevice(id: string, name: unknown, by: ActivityActor): Promise<PairedDevice | null> {
    const kept = normalizeDeviceName(name)
    const before = this.options.devices.get(id)
    if (!kept || !before) return null
    if (kept === before.name) return before
    const renamed = await this.options.devices.rename(id, kept)
    if (!renamed) return null
    this.options.activity.record(id, { kind: 'renamed', from: before.name, to: kept, by })
    for (const session of this.sessions) {
      if (session.device.id === id) session.renamed(kept)
    }
    this.options.changed()
    return renamed
  }

  /** Tells the owner's devices something of the host: every one but `except`, or only `deviceId`. */
  adminEvent(event: HostAdminEvent, deviceId: string | null, except?: string): void {
    for (const session of this.sessions) {
      if (except !== undefined && session.device.id === except) continue
      if (deviceId === null || session.device.id === deviceId) session.adminEvent(event)
    }
  }

  /** Settles once every open device session has delivered admin events queued so far. */
  flushAdminEvents(): Promise<void> {
    return Promise.all([...this.sessions].map((session) => session.flush())).then(() => {})
  }

  /**
   * The host is about to move to another relay, or to none: every device connected hears it.
   * Settles once the devices reached through the relay have everything sent them so far, so the
   * host can leave it then.
   */
  relayMoved(relay: HostRelay | null): Promise<void> {
    const flushed: Promise<void>[] = []
    for (const session of this.sessions) {
      const sent = session.relayMoved(relay)
      if (session.viaRelay) flushed.push(sent)
    }
    return Promise.all(flushed).then(() => {})
  }

  /** The region list or the host's regions changed: the devices that read them hear it. */
  regionsChanged(): void {
    for (const session of this.sessions) session.regionsChanged()
  }

  /** The host's own relay endpoint or host-to-own-relay RTT changed. */
  ownRelayChanged(): void {
    for (const session of this.sessions) session.ownRelayChanged()
  }

  /** The host's new name: the devices connected now hear it, and the next welcomes carry it. */
  setHostName(name: string): void {
    if (name.length === 0 || name.length > MAX_HOST_NAME || name === this.options.host.name) return
    this.options.host = { ...this.options.host, name }
    for (const session of this.sessions) session.hostRenamed(name)
  }

  /** Looks for devices not seen for 90 days now and then every hour, until the server stops. */
  startSweeping(): void {
    if (this.sweeper || this.stopped) return
    void this.sweep()
    this.sweeper = setInterval(() => void this.sweep(), SWEEP_MS)
    this.prober = setInterval(() => this.probeSessions(), PROBE_MS)
    this.prober.unref?.()
  }

  /** Removes the devices not seen for 90 days; one with a session open now is seen. */
  async sweep(): Promise<void> {
    const open = new Set([...this.sessions].map((session) => session.device.id))
    const now = this.now()
    for (const device of this.options.devices.list()) {
      if (!open.has(device.id) && removalAt(device) <= now) {
        await this.removeDevice(device.id, 'unseen')
      }
    }
  }

  /** Removes every device, forgets the removed ones and voids the code, for a new identity. */
  async reset(): Promise<void> {
    this.options.pairing.stop()
    this.options.discovery?.stop()
    for (const device of this.options.devices.list()) await this.removeDevice(device.id, 'reset')
    await this.options.devices.clearRemoved()
    await Promise.all([this.options.devices.flush(), this.options.activity.flush()])
  }

  /** Tells every device why, ends every connection and writes the devices' last connections. */
  async stop(reason: 'remote_off' | 'stopping'): Promise<void> {
    this.stopped = true
    if (this.refusedTimer) clearTimeout(this.refusedTimer)
    this.refusedTimer = null
    if (this.sweeper) clearInterval(this.sweeper)
    this.sweeper = null
    if (this.prober) clearInterval(this.prober)
    this.prober = null
    if (this.timedTimer) clearTimeout(this.timedTimer)
    this.timedTimer = null
    this.options.pairing.stop()
    this.options.discovery?.stop()
    await Promise.all([
      ...[...this.connections].map((connection) => connection.close(reason)),
      ...[...this.sessions].map((session) => session.close(reason)),
      ...[...this.dataLanes].map((lane) => lane.close(reason)),
    ])
    await Promise.all([this.options.devices.flush(), this.options.activity.flush()])
  }

  note(id: string, event: NewActivity): void {
    this.options.activity.record(id, event)
  }

  refusedOne(): void {
    this.refusedCount++
    if (this.refusedTimer) {
      this.refusedUnreported = true
      return
    }
    this.options.changed()
    this.refusedTimer = setTimeout(() => this.reportRefused(), REFUSED_REPORT_MS)
  }

  private reportRefused(): void {
    this.refusedTimer = null
    if (!this.refusedUnreported || this.stopped) return
    this.refusedUnreported = false
    this.options.changed()
    this.refusedTimer = setTimeout(() => this.reportRefused(), REFUSED_REPORT_MS)
  }

  /** A new token for `session`, in place of the one it had. */
  issueToken(session: DeviceSession, previous: string | null): string {
    if (previous) this.tokens.delete(previous)
    const token = randomBytes(32).toString('base64url')
    addLogSecret(token)
    this.tokens.set(token, session)
    return token
  }

  forgetToken(token: string | null): void {
    if (token) this.tokens.delete(token)
  }

  /** The session a hello's token names, when it is `deviceId`'s and still kept; the token is spent. */
  takeSession(token: string, deviceId: string): DeviceSession | null {
    const session = this.findSession(token, deviceId)
    this.tokens.delete(token)
    return session
  }

  /** The same without spending the token, for a connection that joins as the standby. */
  findSession(token: string, deviceId: string): DeviceSession | null {
    const session = this.tokens.get(token)
    return session?.live && session.device.id === deviceId ? session : null
  }

  /** A connection's hello opened a session, which it now belongs to. */
  started(connection: DeviceConnection, session: DeviceSession): void {
    this.connections.delete(connection)
    this.sessions.add(session)
    this.options.devices.connected(session.device.id)
    this.options.activity.opened(session.device.id)
    this.options.changed()
  }

  /** A connection took over a session whose device came back. */
  resumed(connection: DeviceConnection): void {
    this.connections.delete(connection)
    this.options.changed()
  }

  /** 已认证设备进入独立数据面连接：不创建会话、不触发控制面状态变更。 */
  startedDataLane(connection: DeviceConnection, lane: HostDataLane): void {
    this.connections.delete(connection)
    this.dataLanes.add(lane)
    this.options.devices.connected(lane.device.id)
  }

  /** 数据面连接结束：从活跃集合移除并更新设备最近活跃时间。 */
  dataLaneEnded(lane: HostDataLane): void {
    if (!this.dataLanes.delete(lane)) return
    this.options.devices.connected(lane.device.id)
  }

  /** 当前活跃数据面连接数量（可按设备 ID 过滤），供运维观测与测试使用。 */
  dataLaneCount(deviceId?: string): number {
    if (deviceId === undefined) return this.dataLanes.size
    let count = 0
    for (const lane of this.dataLanes) {
      if (lane.device.id === deviceId) count++
    }
    return count
  }

  connectionEnded(connection: DeviceConnection): void {
    this.connections.delete(connection)
  }

  /**
   * Where the file a frame's request names lies: the frame's artifact, the version it asks for
   * or the latest, as the agent host answers its session. Null when there is no such frame, or
   * the version has no such file.
   */
  async frameFile(
    token: string,
    version: number | null,
    path: string,
  ): Promise<{ file: string; size: number; strict: boolean } | null> {
    const frame = this.frames.find(token)
    if (!frame) return null
    const content = await frame.session.artifactContent(frame.artifactId, version)
    const found = content?.files.find((file) => file.path === path)
    if (!content || !found) return null
    if (isHtmlPath(path) && !content.strict) frame.lax = true
    return { file: found.file, size: found.size, strict: content.strict }
  }

  /** The type of the version a frame's token names, or null for a plain artifact or none. */
  async frameType(
    token: string,
    version: number | null,
  ): Promise<{ type: ArtifactTypeInfo; version: number } | null> {
    const frame = this.frames.find(token)
    if (!frame) return null
    const content = await frame.session.artifactContent(frame.artifactId, version)
    return content?.type ? { type: content.type, version: content.version } : null
  }

  /** Embedded diagram snapshots for a document or slide frame's virtual endpoint. */
  async frameEmbeddedDiagrams(
    token: string,
    version: number | null,
  ): Promise<
    { kind: 'ready'; body: Buffer } | { kind: 'unsupported' } | { kind: 'too_large' } | null
  > {
    const frame = this.frames.find(token)
    if (!frame) return null
    const content = await frame.session.artifactContent(frame.artifactId, version)
    if (content?.type?.name !== 'document' && content?.type?.name !== 'slides') return null
    const resolved = await frame.session.artifactEmbeddedDiagrams(frame.artifactId, content.version)
    if (resolved === null) return null
    if ('unsupported' in resolved) return { kind: 'unsupported' }
    const body = Buffer.from(JSON.stringify(resolved.snapshots), 'utf8')
    if (body.length > MAX_EMBEDDED_DIAGRAMS_BYTES) return { kind: 'too_large' }
    return { kind: 'ready', body }
  }

  sessionEnded(session: DeviceSession): void {
    this.sessions.delete(session)
    this.frames.closeAll(session)
    // Last connected is when the session ended, so a device online for months is not unseen.
    this.options.devices.connected(session.device.id)
    this.options.activity.closed(session.device.id)
    this.options.changed()
  }
}

type ConnectionState =
  | 'handshake'
  /** Pairing with a host of the account: the device's commit, then its reveal, before hello. */
  | 'commit'
  | 'reveal'
  | 'hello'
  | 'confirming'
  | 'opening'
  | 'session'
  | 'data'
  | 'closing'
  | 'closed'

/** A connection's request to be added as a device of the host's account, until it is added. */
interface Discovery {
  publicKey: Uint8Array
  slot: DiscoverySlot
  hash: Uint8Array | null
  commit: string | null
  hostNonce: Uint8Array | null
  code: string | null
  transcript: PairTranscript | null
  group: PairGroup | null
}

/** One connection of a device: its handshake and hello, then the session it opened or resumed. */
class DeviceConnection {
  device: PairedDevice | null = null
  /** Whether the device's hello said it reads `relay.regions`. */
  readsRegions = false
  /** 客户端是否在 hello 中声明支持超过 64 KiB 的大响应走字节流分块传输。 */
  responseStream = false
  /** Whether the device's hello advertised explicit device list watch polling. */
  deviceListWatch = false
  /** The removed device whose key the handshake named, told why at its hello. */
  private removed: RemovedDevice | null = null
  private state: ConnectionState = 'handshake'
  channel: Channel | null = null
  private session: DeviceSession | null = null
  private dataLane: HostDataLane | null = null
  private closing: Promise<void> | null = null
  private received = 0
  private readonly timer: ReturnType<typeof setTimeout>
  /** Watches a welcomed device that answers pings for a silence, which ends the connection. */
  private keepalive: Keepalive | null = null
  /** The code this connection's handshake used, its key and handshake hash, until it is added. */
  private pairing: { code: PairingCode; publicKey: Uint8Array; hash: Uint8Array | null } | null =
    null
  /** False once the first message named a key, so it was no attempt at the pairing code. */
  private mayPair = true
  private discovery: Discovery | null = null
  /** Why a discovery handshake is answered only to be closed: another request or a cooldown. */
  private refusal: 'busy' | 'cooling_down' | null = null
  /** The discovery messages before the welcome, each handled after the one before. */
  private steps: Promise<void> = Promise.resolve()

  readonly acceptVia: AcceptVia
  readonly viaRelay: boolean
  readonly viaOfficialRelay: boolean
  readonly viaCommunityRelay: boolean
  readonly viaMainRelay: boolean
  readonly viaBlockedRdRelay: boolean
  /** The origin of the relay that joined it, for a relayed connection. */
  readonly relay: string | null
  /** The peer's address, only when it is private, for a direct connection. */
  readonly address: string | null
  /** The last round trip the host timed on it, in milliseconds. */
  rtt: number | null = null
  /** When the host's ping went out, while it waits for the pong. */
  private probedAt: number | null = null
  /** What the session already counted of `bytes`. */
  private readonly counted: ByteCounts = { in: 0, out: 0 }

  constructor(
    readonly transport: Transport,
    private readonly server: RemoteServer,
    via: AcceptVia,
    info: AcceptInfo = {},
    readonly bytes: ByteCounts = { in: 0, out: 0 },
  ) {
    this.acceptVia = via
    this.relay = isViaRelay(via) && info.relay ? relayOrigin(info.relay) : null
    this.address =
      (via === 'lan-direct' || via === 'direct') && info.address
        ? privateAddress(info.address)
        : null
    this.viaRelay = isViaRelay(via)
    this.viaOfficialRelay = isViaOfficialRelay(via)
    this.viaCommunityRelay = via === 'community-relay'
    this.viaMainRelay = via === 'main-relay'
    this.viaBlockedRdRelay = isRemoteDesktopBlockedVia(via)
    const { options } = server
    this.timer = setTimeout(() => this.end(), options.helloTimeoutMs ?? HELLO_TIMEOUT_MS)
    transport.onClose(() => this.end())
    transport.onMessage((message) => {
      if (this.state === 'closed') return
      this.keepalive?.heard()
      this.received++
      if (this.received === 1) void this.answer(message)
      // The device can write a frame only after the host's answer, which follows the channel.
      else if (this.channel) void this.channel.receive(message)
      else this.end()
    })
  }

  /** Ends the connection, after telling the device why once the channel is up. */
  close(reason: ClosingReason): Promise<void> {
    if (this.session) return this.session.close(reason)
    if (this.dataLane) return this.dataLane.close(reason)
    return this.sayClosing(reason)
  }

  /** Tells the device why its connection ends, then ends it. */
  sayClosing(reason: ClosingReason): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return this.closing ?? Promise.resolve()
    }
    this.state = 'closing'
    this.closing = (async () => {
      if (this.channel) {
        const closing: Closing = { type: 'closing', reason }
        await this.channel.send({ kind: 'json', value: closing }).catch(() => {})
      }
      this.end()
    })()
    return this.closing
  }

  /** Ends the connection without a word, as when another one took its session over. */
  drop(): void {
    this.end()
  }

  private async answer(message: Uint8Array): Promise<void> {
    const known = await this.known(message)
    const discovered = known ? null : await this.discover(message)
    const responder =
      known ?? (discovered === 'refused' ? null : (discovered ?? (await this.pair(message))))
    let reply: Uint8Array
    let ciphers: TransportCiphers
    try {
      if (!responder) throw new Error('Refused')
      reply = await responder.writeMessage()
      ciphers = await responder.split()
      if (this.discovery) this.discovery.hash = responder.handshakeHash
      if (this.pairing) this.pairing.hash = responder.handshakeHash
    } catch {
      // An unknown key, or a first message that is not a handshake's: only counted, never logged
      // with the key or where it came from.
      this.server.refusedOne()
      return this.end()
    }
    if (this.state !== 'handshake') {
      // The connection ended while its handshake was read, after it claimed the code.
      if (this.pairing) this.server.options.pairing.release(this.pairing.code)
      if (this.discovery) this.server.options.discovery?.release(this.discovery.slot)
      return
    }
    this.channel = new Channel(ciphers, {
      write: (frame) => this.transport.send(frame),
      message: (channelMessage) => this.receive(channelMessage),
      end: () => this.end(),
    })
    this.state = discovered && discovered !== 'refused' ? 'commit' : 'hello'
    this.transport.send(reply)
    if (this.refusal) void this.sayClosing(this.refusal)
  }

  /**
   * The first message as the Noise IK of a device of the host's account asking to be added: a
   * handshake to answer, 'refused' when it is one the host does not take now, or null when it
   * is none. One that decrypts as discovery is never an attempt at the pairing code.
   */
  private async discover(message: Uint8Array): Promise<Handshake | 'refused' | null> {
    const { options } = this.server
    let publicKey: Uint8Array | null = null
    let responder: Handshake
    try {
      responder = await Handshake.create({
        pattern: 'IK',
        role: 'responder',
        staticKey: options.staticKey,
        prologue: DISCOVER_PROLOGUE,
        accept: (key) => {
          publicKey = key
          return true
        },
      })
      await responder.readMessage(message)
    } catch {
      // The device's key decrypted only under the discovery prologue.
      return publicKey ? 'refused' : null
    }
    const requests = options.discovery
    if (!publicKey || !this.viaRelay || !requests?.on || this.state !== 'handshake') {
      return 'refused'
    }
    const claim = requests.claim()
    if (typeof claim === 'string') this.refusal = claim
    else {
      this.discovery = {
        publicKey,
        slot: claim,
        hash: null,
        commit: null,
        hostNonce: null,
        code: null,
        transcript: null,
        group: null,
      }
    }
    return responder
  }

  /** The device's commit, reveal and confirm around its hello, in order; anything else ends it. */
  private async discoveryStep(value: unknown): Promise<void> {
    const discovery = this.discovery
    const requests = this.server.options.discovery
    if (!discovery || !requests) return
    switch (this.state) {
      case 'commit': {
        const commit = parsePairCommit(value)
        if (!commit) return void this.close('invalid')
        // A batch is the device's to name, but only one this host is in.
        const own = this.server.options.relayId?.() ?? null
        if (commit.group && (own === null || !commit.group.hosts.includes(own))) {
          return void this.close('invalid')
        }
        discovery.group = commit.group ?? null
        discovery.commit = commit.commit
        discovery.hostNonce = discoveryNonce()
        this.state = 'reveal'
        const answer: PairNonce = {
          type: 'pair-nonce',
          nonce: encodeRelayBytes(discovery.hostNonce),
        }
        return this.channel?.send({ kind: 'json', value: answer }).catch(() => {})
      }
      case 'reveal': {
        const reveal = parsePairReveal(value)
        const nonce = reveal && decodeRelayBytes(reveal.nonce)
        if (!nonce || !(await revealMatches(discovery.commit!, nonce))) {
          return void this.close('invalid')
        }
        const code = await pairCode(discovery.hash!, discovery.hostNonce!, nonce)
        if (this.state !== 'reveal') return
        discovery.code = code
        discovery.transcript = {
          hash: encodeRelayBytes(discovery.hash!),
          hostNonce: encodeRelayBytes(discovery.hostNonce!),
          deviceNonce: encodeRelayBytes(nonce),
        }
        this.state = 'hello'
        return
      }
      case 'hello':
        return void this.hello(value)
      case 'confirming':
        if (parsePairConfirm(value)) return requests.confirm(discovery.slot)
        return void this.close('invalid')
    }
  }

  /** The first message as the Noise IK of a paired or a removed device, or null. */
  private async known(message: Uint8Array): Promise<Handshake | null> {
    const { options } = this.server
    let named = false
    try {
      const responder = await Handshake.create({
        pattern: 'IK',
        role: 'responder',
        staticKey: options.staticKey,
        accept: (publicKey) => {
          named = true
          this.device = options.devices.withKey(publicKey)
          this.removed = this.device ? null : options.devices.removedWithKey(publicKey)
          return this.device !== null || this.removed !== null
        },
      })
      await responder.readMessage(message)
      return responder
    } catch {
      this.device = null
      this.removed = null
      // An IK handshake from a key the host does not know is no attempt at the code: only a message
      // that did not decrypt as IK may be pairing.
      if (named) this.mayPair = false
      return null
    }
  }

  /** The first message as Noise IKpsk1 with the open code's secret, or null. */
  private async pair(message: Uint8Array): Promise<Handshake | null> {
    const { options } = this.server
    const code = this.mayPair ? options.pairing.current() : null
    if (!code) return null
    let publicKey: Uint8Array | null = null
    try {
      const responder = await Handshake.create({
        pattern: 'IKpsk1',
        role: 'responder',
        staticKey: options.staticKey,
        psk: code.secret,
        // Any key may pair; nothing is trusted until the message's last tag shows the secret.
        accept: (key) => {
          publicKey = key
          return true
        },
      })
      await responder.readMessage(message)
      if (!publicKey || !options.pairing.claim(code)) return null
      this.pairing = { code, publicKey, hash: null }
      return responder
    } catch {
      options.pairing.failed(code)
      return null
    }
  }

  private receive(message: ChannelMessage): void {
    if (this.state === 'closed') return
    if (this.dataLane) return this.dataLane.receive(message)
    if (this.keepalive && message.kind === 'json') {
      const keepalive = keepaliveMessage(message.value)
      if (keepalive === 'ping') this.sendNow({ type: 'pong' } satisfies Pong)
      if (keepalive === 'pong') this.timed()
      if (keepalive) return
    }
    if (this.session) return this.session.receive(this, message)
    // A device has nothing to upload before its welcome.
    if (message.kind === 'bytes') return
    if (this.discovery) {
      const { value } = message
      this.steps = this.steps.then(() => this.discoveryStep(value))
      return
    }
    if (this.state === 'hello') void this.hello(message.value)
    // Nothing but the hello comes before the welcome.
    else if (this.state === 'confirming' || this.state === 'opening') void this.close('invalid')
  }

  private async hello(value: unknown): Promise<void> {
    const hello = parseHello(value)
    if (!hello) return this.failPairing('invalid')
    clearTimeout(this.timer)
    this.readsRegions = hello.features?.includes(REGIONS_CHANNEL_FEATURE) === true
    this.responseStream = hello.features?.includes(RESPONSE_STREAM_FEATURE) === true
    this.deviceListWatch = hello.features?.includes(DEVICE_LIST_WATCH_FEATURE) === true
    const version = negotiate(hello.protocol)
    if (typeof version !== 'number') return this.failPairing(version)
    const joining = this.pairing !== null || this.discovery !== null
    // 仅允许已配对设备建立独立数据面连接，禁止在配对/发现确认前声明 data 角色。
    if (hello.role === 'data' && joining) return this.failPairing('invalid')
    // The device may have been removed, or paired again, since its handshake.
    const known = this.device ?? this.removed
    const account = hello.account ?? null
    const hostAccount = this.server.account
    if (account !== null && hostAccount !== null && account !== hostAccount) {
      // Neither a failed try at the code nor a request the owner hears of: the code stays open.
      if (this.device) this.server.options.devices.noteAccount(this.device.id, account)
      this.server.options.log(
        'info',
        `Turned away ${this.device ? `device ${this.device.id}` : 'a device'} of another account`,
      )
      return void this.close('other_account')
    }
    const device = this.discovery
      ? await this.confirmDiscovery(hello)
      : this.pairing
        ? await this.confirm(hello)
        : known && this.server.options.devices.get(known.id)
    if (this.state !== 'hello' && this.state !== 'confirming') return
    if (!device) {
      if (joining) return this.close('invalid')
      // By its id alone, never with the key or where it came from.
      this.server.options.log('info', `Told device ${known?.id} that it was removed`)
      return this.close('removed')
    }
    if (!joining && this.server.holds(device.id)) return this.close('unavailable')
    this.device = device
    if (!joining) {
      this.server.options.devices.noteAccount(device.id, account)
      if (this.server.options.devices.notePlatform(device.id, hello.client.platform)) {
        this.device = this.server.options.devices.get(device.id) ?? device
      }
    }
    if (hello.role === 'data') {
      const welcome: Welcome = {
        type: 'welcome',
        protocol: version,
        host: this.server.options.host,
        features: [DATA_LANE_FEATURE],
        role: 'owner',
        device: { id: this.device.id, name: this.device.name },
        terminal: false,
        addresses: [],
        ...(this.server.account !== null ? { account: this.server.account } : {}),
      }
      this.channel!.send({ kind: 'json', value: welcome }).catch(() => {})
      const lane = new HostDataLane({
        device: this.device,
        via: this.viaRelay ? 'relay' : 'direct',
        acceptVia: this.acceptVia,
        viaOfficialRelay: this.viaOfficialRelay,
        viaCommunityRelay: this.viaCommunityRelay,
        viaMainRelay: this.viaMainRelay,
        version,
        channel: this.channel!,
        transport: this.transport,
        router: this.server.dataLaneRouter,
        log: this.server.options.log,
        idleMs: this.server.options.dataLaneIdleMs,
        keepalive: this.server.options.keepalive,
        onEnded: () => this.end(),
      })
      this.dataLane = lane
      this.state = 'data'
      this.server.startedDataLane(this, lane)
      return
    }
    if (hello.resume && version >= RESUME_VERSION && !joining) {
      if (hello.standby === 'join') {
        const kept = this.server.findSession(hello.resume.token, device.id)
        if (!kept?.join(this)) return this.end()
        return this.joined(kept)
      }
      const kept = this.server.takeSession(hello.resume.token, device.id)
      if (kept?.resume(this, hello.resume.received, hello.standby === 'keep')) {
        return this.joined(kept)
      }
      // Its device received what the host never sent: that session cannot go on.
      kept?.end()
    }
    this.state = 'opening'
    const port = await this.server.options.openAgentPort({
      id: device.id,
      name: device.name,
      ...(hello.features?.includes(BROWSER_FEATURE) ? { browser: true as const } : {}),
      ...(hello.features?.includes(IMAGE_REFS_FEATURE) ? { imageRefs: true as const } : {}),
      ...(hello.features?.includes(TOOL_DIGESTS_FEATURE) ? { toolDigests: true as const } : {}),
      ...(hello.features?.includes(TOOL_OUTPUT_APPEND_FEATURE)
        ? { toolOutputAppend: true as const }
        : {}),
      ...(hello.features?.includes(STRUCTURED_DIFF_FEATURE)
        ? { structuredDiff: true as const }
        : {}),
      ...(hello.features?.includes(PLUGIN_PAGES_FEATURE) ? { pluginPages: true as const } : {}),
      ...(hello.features?.includes(PLUGIN_FRAMES_FEATURE) ? { pluginFrames: true as const } : {}),
      ...(hello.features?.includes(PLUGIN_AGENTS_FEATURE) ? { pluginAgents: true as const } : {}),
    })
    if (this.state !== 'opening') return port?.close()
    if (!port) return this.close('unavailable')
    const session = new DeviceSession(this.server, this.device, version, port)
    this.session = session
    this.state = 'session'
    session.start(this)
    this.keepAlive(version)
    this.server.started(this, session)
  }

  /** The connection now belongs to a session that was there before it, as active or standby. */
  private joined(session: DeviceSession): void {
    this.session = session
    this.state = 'session'
    this.keepAlive(session.version)
    this.server.resumed(this)
  }

  /** Tells the device this connection is its session's standby now. */
  standingBy(): void {
    this.channel
      ?.send({ kind: 'json', value: { type: 'standby' } satisfies Standby })
      .catch(() => {})
  }

  /**
   * Asks whoever opened the code whether to add the device whose secret checked out; the device
   * as added, or null when it was not.
   */
  private async confirm(hello: Hello): Promise<PairedDevice | null> {
    const { code, publicKey, hash } = this.pairing!
    const { options } = this.server
    if (!hello.device) {
      this.failPairing('invalid')
      return null
    }
    this.state = 'confirming'
    const verificationCode = hash ? await pairingCode(hash) : undefined
    if (this.state !== 'confirming') return null
    const { name, model } = hello.device
    const { kind, platform } = hello.client
    const answer = await options.pairing.ask(
      code,
      {
        name,
        model,
        kind,
        platform,
        known: options.devices.withKey(publicKey) !== null,
      },
      verificationCode,
    )
    if (this.state !== 'confirming') return null
    if (!answer?.add) {
      void this.close('rejected')
      return null
    }
    const added = await this.server.addDevice({
      publicKey: Buffer.from(publicKey).toString('base64'),
      name: normalizeDeviceName(answer.name) ?? name,
      model,
      kind,
      platform,
      account: hello.account ?? null,
    })
    if (!added || this.state !== 'confirming') return null
    options.pairing.added(code, added)
    this.pairing = null
    return added
  }

  /**
   * Asks the owner whether to add the device of the account, which is added once the owner said
   * add and the device said the codes match; the device as added, or null when it was not.
   */
  private async confirmDiscovery(hello: Hello): Promise<PairedDevice | null> {
    const { publicKey, slot, code, transcript, group } = this.discovery!
    const { options } = this.server
    const requests = options.discovery
    if (!hello.device || !requests || code === null || transcript === null) {
      void this.close('invalid')
      return null
    }
    this.state = 'confirming'
    const { name, model } = hello.device
    const { kind, platform } = hello.client
    const outcome = await requests.ask(
      slot,
      { name, model, kind, platform, known: options.devices.withKey(publicKey) !== null },
      code,
      transcript,
      group,
    )
    if (this.state !== 'confirming') return null
    const notAdded = (reason: DiscoveryEnd): void => {
      if (reason === 'rejected') void this.close('rejected')
      else if (reason === 'stopped') void this.close('unavailable')
      else this.end()
    }
    if (!outcome.add) {
      notAdded(outcome.reason)
      return null
    }
    // Taken back, or out of time, while it is being added.
    void outcome.ended.then(notAdded)
    const added = await this.server.addDevice(
      {
        publicKey: Buffer.from(publicKey).toString('base64'),
        name: normalizeDeviceName(outcome.name) ?? name,
        model,
        kind,
        platform,
        account: hello.account ?? null,
      },
      'account',
      () => requests.store(slot),
    )
    if (!added || this.state !== 'confirming') return null
    this.discovery = null
    return added
  }

  /** Closes the connection; a pairing one also spends one of its code's attempts. */
  private failPairing(reason: ClosingReason): Promise<void> {
    const code = this.pairing?.code
    const closed = this.close(reason)
    if (!code) return closed
    return closed.then(() => this.server.options.pairing.failed(code))
  }

  /**
   * From version 3, pings the device after a quiet spell, and drops a connection that stays silent
   * after it as if the network went, so its session waits for the device to resume.
   */
  private keepAlive(version: number): void {
    if (version < KEEPALIVE_VERSION) return
    this.keepalive = new Keepalive({
      ...(this.server.options.keepalive ?? HOST_KEEPALIVE),
      ping: () => {
        this.probedAt = Date.now()
        this.sendNow({ type: 'ping' } satisfies Ping)
      },
      silent: () => {
        this.server.options.log('info', `Device ${this.device?.id} stopped answering`)
        this.end()
      },
    })
  }

  /**
   * Pings the device to time a round trip, unless a ping is out; devices before the keepalive do
   * not answer one.
   */
  probe(): void {
    if (!this.keepalive || this.state === 'closed') return
    const now = Date.now()
    if (this.probedAt !== null && now - this.probedAt < PROBE_TIMEOUT_MS) return
    this.probedAt = now
    this.sendNow({ type: 'ping' } satisfies Ping)
  }

  /** A pong came: the round trip since the ping. */
  private timed(): void {
    if (this.probedAt === null) return
    const rtt = Date.now() - this.probedAt
    this.probedAt = null
    if (rtt > PROBE_TIMEOUT_MS) return
    this.rtt = rtt
    this.server.sessionTimed()
  }

  /** The bytes carried since the session last took them, which it now counts as its own. */
  takeBytes(): ByteCounts {
    const taken = { in: this.bytes.in - this.counted.in, out: this.bytes.out - this.counted.out }
    this.counted.in = this.bytes.in
    this.counted.out = this.bytes.out
    return taken
  }

  /** The bytes carried that the session did not take yet. */
  peekBytes(): ByteCounts {
    return { in: this.bytes.in - this.counted.in, out: this.bytes.out - this.counted.out }
  }

  /** Where this connection came in, as its session's report names it. */
  path(): SessionPath {
    return this.relay ? { via: this.acceptVia, relay: this.relay } : { via: this.acceptVia }
  }

  /** Sends on this connection, outside the session's numbered messages. */
  private sendNow(value: Ping | Pong): void {
    this.channel?.send({ kind: 'json', value }, { priority: 'high' }).catch(() => {})
  }

  private end(): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    clearTimeout(this.timer)
    this.keepalive?.stop()
    this.transport.close()
    if (this.pairing) this.server.options.pairing.release(this.pairing.code)
    if (this.discovery) this.server.options.discovery?.release(this.discovery.slot)
    if (this.dataLane) {
      const lane = this.dataLane
      this.dataLane = null
      lane.end()
      this.server.dataLaneEnded(lane)
    } else if (this.session) {
      this.session.detached(this)
    } else {
      this.server.connectionEnded(this)
    }
  }
}

type SessionState = 'open' | 'away' | 'closing' | 'closed'

/**
 * A device's session: its port to the agent host, its terminals, uploads and downloads. It runs on
 * one connection at a time; from version 2 it waits a while for its device once that one drops.
 */
class DeviceSession {
  /** What the device may do, as its welcome says: every paired device is its host's owner. */
  private readonly role: Welcome['role'] = 'owner'
  private state: SessionState = 'open'
  private connection: DeviceConnection | null = null
  /** A second connection the device keeps open, carrying only pings, to take the session over. */
  private standby: DeviceConnection | null = null
  private readonly outbox: Outbox
  private readonly resumable: boolean
  /** Whether the session keeps a standby: it needs the keepalive to notice one that went. */
  private readonly standbys: boolean
  private token: string | null = null
  private awayTimer: ReturnType<typeof setTimeout> | null = null
  private closing: Promise<void> | null = null
  /** The id of the last request the device sent that was read here, which a resume reports. */
  private lastRequest = 0
  /** 已解密、尚待写出回答最后一帧的设备请求，按请求 ID 记录方法名、会话 ID 与解密时刻。 */
  private readonly pendingRequests = new Map<
    number,
    { method: string; sessionId?: string; terminalId?: string; decryptedAt: number }
  >()
  private readonly now: () => number
  private port: PortChannel | null
  private terminal: DeviceTerminal | null = null
  private devices: DeviceDevices | null = null
  private remoteDesktop: DeviceRemoteDesktop | null = null
  /** Requests to note in the device's activity once they succeed, by id, with the title then. */
  private readonly noted = new Map<
    number,
    { kind: NotedKind; sessionId: unknown; title: string | null }
  >()
  private readonly titles = new SessionTitles()
  private readonly uploads: Uploads
  private readonly downloads: Downloads
  private readonly forwards: HostForwards
  /** The remote host's own requests on the port, by their ids, which are negative. */
  private readonly asking = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: PortError) => void }
  >()
  private asked = 0
  /** Media reads being authorized or streamed. */
  private mediaReads = 0
  private fileReads = 0
  /** Whether uploads stopped reading the device until the disk catches up, on any connection. */
  private readingPaused = false
  /** The sessions the device last said it shows in front, and the pace it last asked for. */
  private shown = new Set<string>()
  /** The last explicit focus flag reported with `sessions.show`, if any. */
  private shownFocused: boolean | undefined = undefined
  /** Whether the device said that it shows reminders itself. */
  private shownReminders: boolean | undefined = undefined
  /** Whether a non-empty `sessions.show` list is currently active on the agent host port. */
  private hostShown = false
  /** The Bot workbench view the device last reported in front. */
  private shownBot: { botId: string; chatSessionId?: string | null } | null = null
  /** Whether a non-null `bots.show` selection is currently active on the agent host port. */
  private hostShownBot = false
  /** Sessions the device opened while in the background, which the agent host has not heard of. */
  private openedAway: string[] = []
  private openedBotAway = false
  private paceMs = 0
  /** Whether the last welcome named the regions, and whether the device reads them. */
  private regionsOffered = false
  private readsRegions = false
  /** 设备当前连接是否支持 `response-stream` 大响应流式分块传输。 */
  private responseStream = false
  /** What the device last heard of the regions, and when; and the send held back meanwhile. */
  private regionsSent: { shape: string; rtts: string; at: number } | null = null
  private regionsTimer: ReturnType<typeof setTimeout> | null = null
  /** What the device last heard of the host's own relays and routing policy, plus deferred RTT timer. */
  private ownRelaySent: { key: string; rtts: string; at: number } | null = null
  private ownRelayTimer: ReturnType<typeof setTimeout> | null = null
  /** Whether the latest welcome advertised P2P signaling, and this session's responder state. */
  private offersP2p = false
  private p2p: PeerAnswers | null = null
  /** When the session opened, which its owner's report says. */
  private readonly openedAt: number = Date.now()
  /** Bytes of the connections the session moved off. */
  private readonly moved: ByteCounts = { in: 0, out: 0 }

  constructor(
    private readonly server: RemoteServer,
    public device: PairedDevice,
    readonly version: number,
    port: PortChannel,
  ) {
    const { options } = server
    this.now = options.now ?? Date.now
    this.port = port
    this.resumable = version >= RESUME_VERSION
    this.standbys = version >= KEEPALIVE_VERSION
    this.outbox = new Outbox({
      acks: this.resumable,
      limits: options.outboxLimits,
      now: this.now,
      onWritten: (timing) => this.recordTiming(timing),
      dropped: (count) =>
        options.log('info', `Dropped ${count} messages for device ${device.id}, which is behind`),
      overflowed: () => {
        options.log('warn', `Device ${device.id} fell too far behind, so its session ended`)
        this.end()
      },
    })
    this.uploads = new Uploads({
      folder: options.uploads,
      deviceId: device.id,
      counts: server.uploads,
      transport: {
        pause: () => {
          this.readingPaused = true
          this.connection?.transport.pause()
        },
        resume: () => {
          this.readingPaused = false
          this.connection?.transport.resume()
        },
      },
      ...(options.uploadIdleMs ? { idleMs: options.uploadIdleMs } : {}),
      cancelled: (stream, { log, ...error }) => {
        options.log('warn', `Device ${device.id}'s upload failed: ${log ?? error.message}`)
        this.send({ type: 'stream.cancel', stream, error } satisfies StreamCancel)
      },
    })
    this.downloads = new Downloads({
      channel: { send: (message) => this.outbox.push(message) },
      transport: { buffered: () => this.outbox.buffered(), drained: () => this.outbox.drained() },
      send: (message) => this.send(message),
      failed: (reason) => options.log('warn', `Device ${device.id}'s download failed: ${reason}`),
      ...(this.resumable ? { highWater: IN_FLIGHT_BYTES } : {}),
    })
    this.forwards = new HostForwards({
      send: (message) => this.send(message),
      sendBytes: (stream, data) => {
        if (this.live) this.outbox.push({ kind: 'bytes', stream, data }).catch(() => {})
      },
      transport: { buffered: () => this.outbox.buffered(), drained: () => this.outbox.drained() },
      ...(this.resumable ? { highWater: IN_FLIGHT_BYTES } : {}),
      log: options.log,
    })
  }

  /** Whether the session runs on a connection now. */
  get connected(): boolean {
    return this.state === 'open'
  }

  private countBytes(connection: DeviceConnection): void {
    const taken = connection.takeBytes()
    this.moved.in += taken.in
    this.moved.out += taken.out
  }

  /** The session as its owner's report shows it, while it runs on a connection. */
  report(): DeviceSessionReport | null {
    const connection = this.connection
    if (!connection || this.state !== 'open') return null
    const live = connection.peekBytes()
    return {
      device: this.device.id,
      ...connection.path(),
      ...(connection.address ? { address: connection.address } : {}),
      rtt: connection.rtt,
      since: this.openedAt,
      bytesIn: this.moved.in + live.in,
      bytesOut: this.moved.out + live.out,
      ...(this.standby ? { standby: this.standby.path() } : {}),
    }
  }

  /** Times a round trip on the session's connection, and its standby's. */
  probe(): void {
    if (this.state !== 'open') return
    this.connection?.probe()
    this.standby?.probe()
  }

  /** Whether the device is connected and in the foreground, not asking for the background pace. */
  get foreground(): boolean {
    return this.connected && this.paceMs < BACKGROUND_PACE_MS
  }

  /** Whether the device shows the session in front: connected, in the foreground and showing it. */
  showing(sessionId: string): boolean {
    return this.foreground && this.shown.has(sessionId)
  }

  /** Sessions currently reported on screen by this session. */
  get shownSessions(): ReadonlySet<string> {
    return this.shown
  }

  /** Whether the session goes on, connected or waiting for its device. */
  get live(): boolean {
    return this.state === 'open' || this.state === 'away'
  }

  /** Runs on the connection whose hello opened it. */
  start(connection: DeviceConnection): void {
    this.connection = connection
    this.server.clearStaleFocusedSessions(this.device.id)
    const port = this.port!
    // Sent before the port's listener is set, so nothing from the agent host comes before it.
    this.welcome(connection, null)
    this.outbox.attach({ channel: connection.channel!, transport: connection.transport }, 0)
    this.terminal = this.deviceTerminal(this.device)
    const { server } = this
    this.devices = new DeviceDevices({
      device: {
        id: this.device.id,
        name: this.device.name,
        ...(connection.deviceListWatch ? { deviceListWatch: true as const } : {}),
      },
      viaMainRelay: () => this.connection?.viaMainRelay === true,
      open: (portDevice) => server.options.openDevicePort?.(portDevice) ?? Promise.resolve(null),
      send: (value) => this.send(value),
      log: server.options.log,
    })
    this.remoteDesktop = new DeviceRemoteDesktop({
      device: { id: this.device.id, name: this.device.name },
      via: () =>
        this.connection?.acceptVia === 'p2p'
          ? 'p2p'
          : this.connection?.viaRelay
            ? 'relay'
            : 'direct',
      viaBlockedRelay: () => this.connection?.viaBlockedRdRelay === true,
      open: (portDevice, via) =>
        server.options.openRemoteDesktopPort?.(portDevice, via) ?? Promise.resolve(null),
      send: (value) => this.send(value),
      log: server.options.log,
    })
    port.onMessage((data) => {
      if (this.answered(data)) return
      this.forwards.observe(data)
      this.fromHost(data)
      this.toDevice(data)
    })
    port.onClose(() => void this.close('unavailable'))
    this.welcomed()
  }

  /**
   * Goes on on `connection`, whose device received the first `received` of the messages sent
   * here; false when it cannot have, and the session cannot go on.
   */
  resume(connection: DeviceConnection, received: number, keep = false): boolean {
    if (!this.live || !this.resumable || !this.outbox.canResume(received)) return false
    const wasForeground = this.foreground
    if (this.awayTimer) clearTimeout(this.awayTimer)
    this.awayTimer = null
    const previous = this.connection
    if (previous && previous !== connection) this.countBytes(previous)
    this.connection = connection
    this.state = 'open'
    if (this.standby === connection) this.standby = null
    if (connection.viaBlockedRdRelay) {
      this.remoteDesktop?.movedToBlockedRelay()
    }
    if (connection.viaMainRelay) {
      this.devices?.movedToMainRelay()
    }
    if (!wasForeground && this.foreground) this.syncHostShown()
    // After the switch, so its end is not taken for this session's. The device stopped using the
    // previous one, even when it is this one, so what it had half sent there it sends again.
    if (previous) {
      if (previous !== connection) {
        if (keep && this.standbys) this.standBy(previous)
        else previous.drop()
      }
      this.uploads.dropUnfinished()
      this.forwards.dropConnections()
    }
    this.welcome(connection, { request: this.lastRequest })
    this.outbox.attach({ channel: connection.channel!, transport: connection.transport }, received)
    if (this.readingPaused) connection.transport.pause()
    this.welcomed()
    return true
  }

  /** After each welcome: a device that reads the regions hears them at once. */
  private welcomed(): void {
    this.ownRelaySent = null
    this.sendOwnRelay(true)
    if (!this.readsRegions) return
    this.server.options.regions?.seen(this.device.id)
    this.regionsSent = null
    this.sendRegions()
  }

  /** The host's own relay changed or measured a new round trip. */
  ownRelayChanged(): void {
    this.sendOwnRelay(false)
  }

  private sendOwnRelay(initial: boolean): void {
    if (this.state !== 'open') return
    const message = this.server.options.regions?.ownMessage?.() ?? null
    if (!message) return
    const hasContent = Boolean(
      message.own ||
      (message.owns && message.owns.length > 0) ||
      message.groups !== undefined ||
      message.policy !== undefined,
    )
    if (initial && !hasContent) return
    if (!hasContent && !this.ownRelaySent) return
    const key = JSON.stringify({
      own: message.own ? [message.own.url, message.own.pin ?? ''] : null,
      owns: (message.owns ?? []).map((entry) => [
        entry.id ?? '',
        entry.name ?? '',
        entry.url,
        entry.pin ?? '',
        entry.connected ?? null,
      ]),
      groups: message.groups ?? null,
      policy: message.policy ?? null,
    })
    const rtts = `${message.own?.rtt ?? ''}|${(message.owns ?? []).map((entry) => entry.rtt ?? '').join(',')}`
    const now = (this.server.options.now ?? Date.now)()
    const sent = this.ownRelaySent
    if (sent?.key === key) {
      if (sent.rtts === rtts || this.ownRelayTimer) return
      const wait = sent.at + REGIONS_RTT_MS - now
      if (wait > 0) {
        this.ownRelayTimer = setTimeout(() => {
          this.ownRelayTimer = null
          this.sendOwnRelay(false)
        }, wait)
        return
      }
    }
    if (this.ownRelayTimer) clearTimeout(this.ownRelayTimer)
    this.ownRelayTimer = null
    this.ownRelaySent = hasContent ? { key, rtts, at: now } : null
    this.send(message)
  }

  /** The regions changed: heard at once, or within a minute when only a round trip did. */
  regionsChanged(): void {
    this.sendRegions()
  }

  private sendRegions(): void {
    if (this.state !== 'open' || !this.readsRegions) return
    const message = this.server.options.regions?.message()
    if (!message) return
    const shape = `${message.list.payload} ${message.regions.map((region) => region.id).join()}`
    const rtts = message.regions.map((region) => region.rtt).join()
    const now = (this.server.options.now ?? Date.now)()
    const sent = this.regionsSent
    // Only a change of round trips alone waits; the list or the regions go at once.
    if (sent?.shape === shape) {
      if (sent.rtts === rtts || this.regionsTimer) return
      const wait = sent.at + REGIONS_RTT_MS - now
      if (wait > 0) {
        this.regionsTimer = setTimeout(() => {
          this.regionsTimer = null
          this.sendRegions()
        }, wait)
        return
      }
    }
    if (this.regionsTimer) clearTimeout(this.regionsTimer)
    this.regionsTimer = null
    if (this.ownRelayTimer) clearTimeout(this.ownRelayTimer)
    this.ownRelayTimer = null
    this.regionsSent = { shape, rtts, at: now }
    this.send(message)
  }

  /** Keeps `connection` beside the session's own as its standby; false when it cannot. */
  join(connection: DeviceConnection): boolean {
    if (!this.live || !this.standbys || connection === this.connection) return false
    this.standBy(connection)
    return true
  }

  /** `connection` becomes the standby, in place of the one before. */
  private standBy(connection: DeviceConnection): void {
    const previous = this.standby
    this.standby = connection
    if (previous && previous !== connection) previous.drop()
    connection.standingBy()
  }

  /**
   * The device takes the session over on its standby, or on its own connection after a move
   * that failed; the session ends when it cannot go on from what the device received.
   */
  private promote(connection: DeviceConnection, received: number): void {
    if (this.resume(connection, received)) return
    this.server.options.log('info', `Device ${this.device.id}'s standby could not take over`)
    this.end()
  }

  /** A connection of the session ended: the session waits for its device, or ends with it. */
  detached(connection: DeviceConnection): void {
    if (connection === this.standby) {
      this.standby = null
      return
    }
    if (connection !== this.connection) return
    const wasForeground = this.foreground
    this.countBytes(connection)
    this.connection = null
    this.outbox.detach()
    if (this.state !== 'open') return
    if (!this.resumable) return this.end()
    this.state = 'away'
    if (wasForeground && !this.foreground) {
      this.syncHostShown()
      this.server.options.notifications?.()?.deviceChanged()
    }
    // Their bytes on the way are lost; the device sends them again in uploads of their own.
    this.uploads.dropUnfinished()
    this.forwards.dropConnections()
    const { options } = this.server
    const waitMs =
      this.paceMs >= BACKGROUND_PACE_MS
        ? (options.backgroundResumeMs ?? BACKGROUND_RESUME_MS)
        : (options.resumeMs ?? RESUME_MS)
    this.awayTimer = setTimeout(() => this.end(), waitMs)
    options.changed()
  }

  /** Ends the session, after telling its device why when it is connected. */
  close(reason: ClosingReason): Promise<void> {
    if (this.state === 'closing' || this.state === 'closed') {
      return this.closing ?? Promise.resolve()
    }
    const wasForeground = this.foreground
    this.state = 'closing'
    if (wasForeground && !this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    const port = this.port
    this.port = null
    port?.close()
    this.terminal?.close(null)
    this.devices?.close(null)
    this.remoteDesktop?.close(null)
    const connections = [this.connection, this.standby].filter((kept) => kept !== null)
    this.closing = Promise.all(connections.map((kept) => kept.sayClosing(reason))).then(() =>
      this.end(),
    )
    return this.closing
  }

  /** Ends the session at once: its device's next hello finds no session to resume. */
  end(): void {
    if (this.state === 'closed') return
    const wasForeground = this.foreground
    this.state = 'closed'
    if (wasForeground && !this.foreground) {
      this.server.options.notifications?.()?.deviceChanged()
    }
    if (this.awayTimer) clearTimeout(this.awayTimer)
    this.awayTimer = null
    if (this.regionsTimer) clearTimeout(this.regionsTimer)
    this.regionsTimer = null
    if (this.ownRelayTimer) clearTimeout(this.ownRelayTimer)
    this.ownRelayTimer = null
    this.server.forgetToken(this.token)
    this.token = null
    this.outbox.close()
    this.pendingRequests.clear()
    this.uploads.closeAll()
    this.downloads.closeAll()
    this.forwards.close()
    this.p2p?.close()
    this.p2p = null
    for (const asked of this.asking.values()) asked.reject(ended())
    this.asking.clear()
    const port = this.port
    this.port = null
    port?.close()
    this.terminal?.close(null)
    this.devices?.close(null)
    this.remoteDesktop?.close(null)
    const connection = this.connection
    const standby = this.standby
    this.connection = null
    this.standby = null
    connection?.drop()
    standby?.drop()
    this.server.sessionEnded(this)
  }

  /** Settles once the device has the move and everything before it, or cannot get them now. */
  relayMoved(relay: HostRelay | null): Promise<void> {
    if (!this.live) return Promise.resolve()
    this.send({ type: 'relay', relay } satisfies RelayMoved)
    return this.outbox.flush()
  }

  /** Whether the session runs on a connection that came through the relay. */
  get viaRelay(): boolean {
    return this.connection?.viaRelay === true
  }

  sendAddresses(addresses: DirectAddress[]): void {
    if (this.live) this.send({ type: 'addresses', addresses } satisfies Addresses)
  }

  /** Tells the device whether it may use the terminal; once it may not, its terminals close. */
  terminalChanged(allowed: boolean): void {
    if (!this.live) return
    this.send({ type: 'terminal', allowed } satisfies TerminalAccess)
    if (!allowed) this.terminal?.close(notAllowed())
  }

  /** Something of the host its owner hears, beside the agent host's events. */
  adminEvent(event: HostAdminEvent): void {
    if (this.live && this.role === 'owner') this.send({ type: 'event', event })
  }

  /** Settles once everything queued in the outbox so far has reached the device, or the session closed. */
  flush(): Promise<void> {
    return this.live ? this.outbox.flush() : Promise.resolve()
  }

  hostRenamed(name: string): void {
    if (this.live) this.send({ type: 'host.renamed', name } satisfies HostRenamed)
  }

  withdrawn(message: NotificationsWithdrawn): void {
    if (this.live) this.send(message)
  }

  /** The device's name changed: its sessions hear the new one. */
  renamed(name: string): void {
    this.device = { ...this.device, name }
    if (this.live) this.send({ type: 'renamed', name } satisfies Renamed)
  }

  /** The device's stored record was replaced (e.g. re-added): sync and notify if its name changed. */
  syncDevice(device: PairedDevice): void {
    const nameChanged = this.device.name !== device.name
    this.device = device
    if (nameChanged && this.live)
      this.send({ type: 'renamed', name: device.name } satisfies Renamed)
  }

  /**
   * A message from the device on `connection`, which only the current one may send; the standby
   * may only take the session over.
   */
  receive(connection: DeviceConnection, message: ChannelMessage): void {
    if (this.standbys && message.kind === 'json' && this.live) {
      const received = parsePromote(message.value)
      if (received !== null && (connection === this.standby || connection === this.connection)) {
        return this.promote(connection, received)
      }
    }
    if (connection !== this.connection || this.state !== 'open') return
    if (message.kind === 'bytes') {
      if (this.forwards.bytes(message.stream, message.data)) return
      return this.uploads.bytes(message.stream, message.data)
    }
    this.fromDevice(message.value)
  }

  /** The welcome, straight on the channel ahead of everything the outbox sends again. */
  private welcome(connection: DeviceConnection, resumed: Welcome['resumed'] | null): void {
    if (this.resumable) this.token = this.server.issueToken(this, this.token)
    this.regionsOffered = this.server.options.regions?.offered() === true
    this.readsRegions = this.regionsOffered && connection.readsRegions
    this.responseStream = connection.responseStream
    this.offersP2p = this.server.peers() !== null
    const clientId =
      this.server.account !== null ? (this.server.options.clientId?.() ?? null) : null
    const daemon = this.server.options.daemon?.() ?? null
    const welcome: Welcome = {
      type: 'welcome',
      protocol: this.version,
      host: this.server.options.host,
      features: [
        BYTES_FEATURE,
        LOAD_FEATURE,
        TOOL_OUTPUT_APPEND_FEATURE,
        STRUCTURED_DIFF_FEATURE,
        SESSION_LIST_DELTA_FEATURE,
        ARCHIVED_SESSIONS_LAZY_FEATURE,
        DEVICE_LIST_WATCH_FEATURE,
        SESSION_SCOPE_FEATURE,
        SESSION_AUTHORIZED_ROOT_FEATURE,
        SESSION_EXISTING_WORKTREE_FEATURE,
        MANUAL_UNREAD_FEATURE,
        RESPONSE_STREAM_FEATURE,
        DATA_LANE_FEATURE,
        FILE_TRANSFER_FEATURE,
        HOST_FS_FEATURE,
        ...(this.version >= PUSH_VERSION && this.server.options.notifications?.()
          ? [PUSH_FEATURE, WEB_PUSH_FEATURE]
          : []),
        ...(this.regionsOffered ? [REGIONS_CHANNEL_FEATURE] : []),
        ...(this.standbys ? [STANDBY_FEATURE] : []),
        ...(this.offersP2p ? [P2P_FEATURE, P2P_DATA_FEATURE] : []),
        ...(this.server.options.reverseHosts?.() ? [REVERSE_HOST_FEATURE] : []),
        ...(daemon ? [ACCOUNT_ATTACH_FEATURE] : []),
      ],
      role: this.role,
      device: { id: this.device.id, name: this.device.name },
      terminal: this.server.terminal,
      addresses: this.server.addresses,
      ...this.server.relay(),
      ...(this.token ? { resume: this.token } : {}),
      ...(resumed ? { resumed } : {}),
      ...(this.server.account !== null ? { account: this.server.account } : {}),
      ...(isClientId(clientId) ? { clientId } : {}),
      ...(daemon ? { daemon } : {}),
    }
    connection.channel!.send({ kind: 'json', value: welcome }).catch(() => {})
  }

  /** A message from the device once welcomed. */
  private fromDevice(value: unknown): void {
    if (typeof value !== 'object' || value === null) return
    if (isP2pMessage(value)) return this.signalP2p(value)
    const { type, id, method, name, stream, size, received, ms } = value as Record<string, unknown>
    if (type === 'request' && typeof id === 'number' && Number.isSafeInteger(id)) {
      this.lastRequest = Math.max(this.lastRequest, id)
      if (id >= 0) {
        // 限制挂起请求追踪表上限，防止异常设备只发不读导致内存增长
        if (this.pendingRequests.size >= 4096) {
          const oldest = this.pendingRequests.keys().next().value
          if (oldest !== undefined) this.pendingRequests.delete(oldest)
        }
        const reqParams = (value as { params?: unknown }).params
        const reqSessionId =
          typeof reqParams === 'object' &&
          reqParams !== null &&
          typeof (reqParams as { sessionId?: unknown }).sessionId === 'string'
            ? (reqParams as { sessionId: string }).sessionId
            : undefined
        const terminalId = isTerminalMethod(method)
          ? (reqParams as { id?: unknown } | null)?.id
          : null
        this.pendingRequests.set(id, {
          method: typeof method === 'string' ? method : 'unknown',
          ...(reqSessionId ? { sessionId: reqSessionId } : {}),
          ...(typeof terminalId === 'string' ? { terminalId } : {}),
          decryptedAt: this.now(),
        })
      }
    }
    switch (type) {
      case 'ack':
        return this.outbox.ack(received)
      case 'pace': {
        const wasForeground = this.foreground
        if (typeof ms === 'number' && Number.isFinite(ms)) this.paceMs = ms
        const paced = this.outbox.pace(ms)
        if (wasForeground !== this.foreground) {
          this.syncHostShown()
        }
        if (wasForeground && !this.foreground) {
          this.server.options.notifications?.()?.deviceChanged()
        }
        return paced
      }
      case 'relay.prefer':
        if (this.regionsOffered) this.server.options.regions?.preferred(this.device.id, value)
        return
      case 'rename':
        void this.server.renameDevice(this.device.id, name, 'device').then((renamed) => {
          if (!renamed) {
            this.server.options.log(
              'warn',
              `Device ${this.device.id} asked for a name that is none`,
            )
          }
        })
        return
      case 'stream.open':
        // An id it may not open, or one it opened before, would make every later word on it
        // mean either stream.
        if (!this.uploads.open(stream, size)) void this.close('invalid')
        return
      case 'forward.open':
        if (!this.uploads.takeId(stream)) void this.close('invalid')
        else this.forwards.open(stream, value as Record<string, unknown>)
        return
      case 'stream.end':
        if (typeof stream === 'number' && !this.forwards.end(stream)) this.uploads.end(stream)
        return
      case 'stream.cancel':
        if (isDeviceStream(stream)) {
          if (!this.forwards.cancel(stream)) this.uploads.cancel(stream)
        } else if (typeof stream === 'number') this.downloads.cancel(stream)
        return
    }
    this.toHost(value)
  }

  /** Handles authenticated `p2p.*` signaling without forwarding it to the agent host. */
  private signalP2p(value: unknown): void {
    const message = parseP2p(value)
    if (!message || !this.offersP2p) return
    const system = this.server.peers()
    if (!system) {
      if (message.type === 'p2p.offer') {
        this.send({ type: 'p2p.close', id: message.id, reason: 'unsupported' })
      }
      return
    }
    this.p2p ??= new PeerAnswers({
      system,
      send: (answer) => this.send(answer),
      accept: (transport) => this.server.accept(transport, 'p2p'),
      now: this.now,
    })
    this.p2p.signal(message)
  }

  /** The device's terminals, whose port to the terminal host opens at its first request. */
  private deviceTerminal(device: PairedDevice): DeviceTerminal {
    const { server } = this
    return new DeviceTerminal({
      device: { id: device.id, name: device.name },
      allowed: () => server.terminal,
      open: (portDevice) => server.options.openTerminalPort?.(portDevice) ?? Promise.resolve(null),
      send: (value) => this.send(value),
      opened: (terminalId, projectPath) =>
        server.options.activity.terminalOpened(device.id, terminalId, projectPath),
      closed: (terminalId, projectPath, left) =>
        server.options.activity.terminalClosed(device.id, terminalId, projectPath, left),
      log: server.options.log,
    })
  }

  /** A request from the device, unless it is one a device may not make. */
  private toHost(value: object): void {
    const { type, id, method, params } = value as Record<string, unknown>
    // Only requests reach the agent host; anything else a newer device sends is dropped.
    if (type !== 'request') return
    // The remote host's own requests on the port have negative ids, and their answers stay here.
    if (typeof id === 'number' && id < 0) {
      this.server.options.log('warn', `Device ${this.device.id} sent a request with a negative id`)
      return
    }
    const refused =
      typeof method === 'string' &&
      (forbiddenToDevices(method, params) || REMOTE_HOST_ONLY.has(method))
    if (refused) {
      this.server.options.log(
        'warn',
        `Device ${this.device.id} asked for ${method}, which devices may not call`,
      )
      if (typeof id === 'number') {
        this.send({
          type: 'error',
          id,
          error: { code: 'forbidden', message: t('remote.deviceMayNotCall', { method }) },
        })
      }
      return
    }
    if (typeof method === 'string' && isHostAdminMethod(method)) {
      return void this.admin(id, method, params)
    }
    if (isTerminalMethod(method)) {
      this.terminal?.request({ type, id, method, params })
      return
    }
    if (isDeviceMethod(method)) {
      this.devices?.request({ type, id, method, params })
      return
    }
    if (isRemoteDesktopRpcMethod(method)) {
      this.remoteDesktop?.request({ type, id, method, params })
      return
    }
    if (method === NOTIFICATIONS_GET || method === NOTIFICATIONS_SET) {
      return void this.notificationsRequest(id, method, params)
    }
    if (method === 'media.read') return void this.readMedia(id, params)
    if (method === 'file.read') return void this.readFile(id, params)
    if (method === 'file.archive') return void this.archiveFiles(id, params)
    if (method === 'artifacts.openFrame') return void this.openFrame(id, params)
    if (method === 'artifacts.closeFrame') return this.closeFrame(id, params)
    if (method === 'artifacts.frameRuntime') return this.frameRuntime(id, params)
    const named = findPlaces(value as Record<string, unknown>, 'params', isUploadRef)
    if (named.length === 0) return this.forward(value)
    void this.withUploads(value, id, named)
  }

  /**
   * A device's `notifications.get` or `notifications.set`: its push target and choices for this
   * host, which the remote host keeps with the device and never passes to the agent host.
   */
  private async notificationsRequest(id: unknown, method: string, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (code: string, message: string): void =>
      reply({ type: 'error', id, error: { code, message } })
    const notifications = this.server.options.notifications?.()
    if (!notifications || this.version < PUSH_VERSION) {
      return fail('unavailable', t('remote.noNotifications'))
    }
    if (method === NOTIFICATIONS_GET) {
      return reply({ type: 'response', id, result: notifications.state(this.device.id) })
    }
    const update = parseNotificationsUpdate(params)
    if (!update) return fail('invalid_params', 'The target or the choices are not ones')
    const state = await notifications.update(this.device.id, update)
    if (state === 'invalid') return fail('invalid_params', 'The subscription keys are not ones')
    if (!state) return fail('not_found', t('remote.notPaired'))
    reply({ type: 'response', id, result: state })
  }

  /** An owner's call beyond its sessions, which the host's parent answers. */
  private async admin(id: unknown, method: HostAdminMethod, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const run = this.server.options.admin
    if (this.role !== 'owner' || !run) {
      this.server.options.log(
        'warn',
        `Device ${this.device.id} asked for ${method}, which it may not call`,
      )
      const message = t('remote.deviceMayNotCall', { method })
      return reply({ type: 'error', id, error: { code: 'forbidden', message } })
    }
    const answer = await run(this.device.id, method, params).catch(
      (error: unknown): AdminAnswer => {
        const detail = (error instanceof Error ? error.message : String(error))
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 240)
        this.server.options.log(
          'warn',
          `Device ${this.device.id}'s ${method} failed before answering: ${detail || 'unknown error'}`,
        )
        return {
          error: { code: 'internal', message: t('remote.hostCouldNotAnswer') },
        }
      },
    )
    if ('error' in answer) {
      const detail = (answer.error.log ?? answer.error.message)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240)
      this.server.options.log(
        'warn',
        `Device ${this.device.id}'s ${method} failed (${answer.error.code}): ${detail}`,
      )
      reply({ type: 'error', id, error: onWire(answer.error) })
    } else {
      reply({ type: 'response', id, result: answer.result })
    }
  }

  /** Puts the bytes of the uploads a request names in their places, then passes it on. */
  private async withUploads(
    request: object,
    id: unknown,
    named: ReturnType<typeof findPlaces>,
  ): Promise<void> {
    // Each upload is claimed at once, so one named twice fails here and not later.
    const claims = named.map(({ holder, key }) =>
      this.uploads.claim((holder[key] as { $stream: unknown }).$stream),
    )
    const settled = await Promise.allSettled(claims)
    if (!this.live) return
    const failed = settled.find((result) => result.status === 'rejected')
    if (failed) {
      const reason = failed.reason
      const error: PortError =
        reason instanceof UploadError
          ? onWire(reason.error)
          : { code: 'internal', message: t('remote.uploadUnreadable') }
      if (typeof id === 'number') this.send({ type: 'error', id, error })
      return
    }
    named.forEach(({ holder, key }, index) => {
      holder[key] = (settled[index] as PromiseFulfilledResult<ArrayBuffer>).value
    })
    this.forward(request)
  }

  /**
   * Keeps the agent host's front-shown state aligned with whether this device is actually
   * connected and in the foreground, without forgetting `this.shown` for Live Activity.
   */
  private syncHostShown(): void {
    this.devices?.setForeground(this.foreground)
    if (!this.port) return
    if (this.foreground) {
      if (!this.hostShown && this.shown.size > 0) {
        this.hostShown = true
        void this.ask('sessions.show', {
          sessionIds: [...this.shown],
          ...(this.shownFocused !== undefined ? { focused: this.shownFocused } : {}),
          ...(this.shownReminders !== undefined ? { reminders: this.shownReminders } : {}),
          // Back in the foreground is no opening, but what it asked for while away is one.
          opened: this.openedAway,
        }).catch(() => {})
        this.openedAway = []
      }
      if (!this.hostShownBot && this.shownBot !== null) {
        this.hostShownBot = true
        void this.ask('bots.show', { ...this.shownBot, opened: this.openedBotAway }).catch(() => {})
        this.openedBotAway = false
      }
      return
    }
    if (this.hostShown) {
      this.hostShown = false
      void this.ask('sessions.show', { sessionIds: [] }).catch(() => {})
    }
    if (this.hostShownBot) {
      this.hostShownBot = false
      void this.ask('bots.show', { botId: null }).catch(() => {})
    }
  }

  private forward(request: object): void {
    const { id, method, params } = request as Record<string, unknown>
    this.titles.request(id, method)
    let outgoing: object = request
    if (method === 'sessions.show') {
      const ids = (params as { sessionIds?: unknown } | null)?.sessionIds
      const focused = (params as { focused?: unknown } | null)?.focused
      const reminders = (params as { reminders?: unknown } | null)?.reminders
      const list = Array.isArray(ids)
        ? [...new Set(ids.filter((value): value is string => typeof value === 'string'))]
        : []
      const told = (params as { opened?: unknown } | null)?.opened
      const opened = Array.isArray(told)
        ? list.filter((id) => told.includes(id))
        : list.filter((id) => !this.shown.has(id))
      this.openedAway = this.foreground
        ? []
        : list.filter((id) => opened.includes(id) || this.openedAway.includes(id))
      // The agent host refuses a list that is not one, and the device then shows nothing.
      this.shown = new Set(list)
      this.shownFocused = typeof focused === 'boolean' ? focused : undefined
      this.shownReminders = typeof reminders === 'boolean' ? reminders : undefined
      this.server.setFocusedSessions(this.device.id, list)
      if (!this.foreground) {
        this.hostShown = false
        if (list.length > 0) outgoing = { ...request, params: { sessionIds: [] } }
        this.server.options.notifications?.()?.deviceChanged()
      } else {
        this.hostShown = list.length > 0
      }
    } else if (method === 'bots.show') {
      const botParams = params as { botId?: unknown; chatSessionId?: unknown } | null
      const botId =
        typeof botParams?.botId === 'string' && botParams.botId.length > 0 ? botParams.botId : null
      const chatSessionId =
        typeof botParams?.chatSessionId === 'string'
          ? botParams.chatSessionId
          : botParams?.chatSessionId === null
            ? null
            : undefined
      const before = this.shownBot
      this.shownBot =
        botId !== null ? { botId, ...(chatSessionId !== undefined ? { chatSessionId } : {}) } : null
      const told = (params as { opened?: unknown } | null)?.opened
      const same =
        before?.botId === this.shownBot?.botId &&
        before?.chatSessionId === this.shownBot?.chatSessionId
      this.openedBotAway =
        !this.foreground &&
        this.shownBot !== null &&
        ((typeof told === 'boolean' ? told : !same) || (same && this.openedBotAway))
      if (!this.foreground) {
        this.hostShownBot = false
        if (this.shownBot !== null) outgoing = { ...request, params: { botId: null } }
      } else {
        this.hostShownBot = this.shownBot !== null
      }
    }
    if (typeof id === 'number' && Object.hasOwn(NOTED, method as string)) {
      const kind = NOTED[method as keyof typeof NOTED]
      const sessionId = (params as { sessionId?: unknown } | null)?.sessionId
      const title = this.titles.get(sessionId) ?? null
      if (this.noted.size < MAX_NOTED) this.noted.set(id, { kind, sessionId, title })
    }
    this.port?.send(outgoing)
  }

  /**
   * A device's `media.read`: the agent host checks the file as for a window's `media.open`, and
   * the bytes asked for are streamed from disk here, never through it. The device never hears
   * where the file is.
   */
  private async readMedia(id: unknown, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (error: PortError): void => reply({ type: 'error', id, error: onWire(error) })
    const range = mediaRange(params)
    if (typeof range === 'string') return fail({ code: 'invalid_params', message: range })
    if (this.mediaReads >= MAX_MEDIA_STREAMS) {
      const message = t('remote.mediaBusy')
      return fail({ code: 'busy', message })
    }
    this.mediaReads++
    let streaming = false
    try {
      const { projectPath, path, sessionId, grantSessionId } = (params ?? {}) as Record<
        string,
        unknown
      >
      // The agent host checks these as it checks a window's media.open, or as files.read without
      // a session.
      const answer = await this.ask('media.authorize', {
        projectPath,
        path,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(grantSessionId === undefined ? {} : { grantSessionId }),
      })
      if (answer.kind !== 'granted') {
        return reply({ type: 'response', id, result: { kind: answer.kind } })
      }
      const { path: real, ...media } = answer.file
      const opened = await openMedia(real)
      if (!opened || !this.live) {
        await opened?.handle.close()
        return reply({ type: 'response', id, result: { kind: 'not_found' } })
      }
      const { handle, size, mtimeMs, ctimeMs } = opened
      if (range.offset > size) {
        await handle.close()
        return fail({ code: 'invalid_params', message: 'offset is past the end of the file' })
      }
      const length = Math.min(range.length ?? size, size - range.offset)
      const { stream, finished } = this.downloads.open(fileSource(handle, range.offset, length))
      streaming = true
      void finished.then(() => this.mediaReads--)
      const changedSinceAuthorize =
        size !== media.size || (media.mtimeMs !== undefined && mtimeMs !== media.mtimeMs)
      const result: MediaReadResult = {
        kind: 'granted',
        media: {
          ...media,
          size,
          mtimeMs,
          ...(changedSinceAuthorize ? { version: `${size}:${mtimeMs}:${ctimeMs}` } : {}),
        },
        offset: range.offset,
        length,
        bytes: { $stream: stream, size: length },
      }
      reply({ type: 'response', id, result })
      this.downloads.start(stream)
    } catch (error) {
      fail(isPortError(error) ? error : { code: 'internal', message: t('remote.fileUnreadable') })
    } finally {
      if (!streaming) this.mediaReads--
    }
  }

  /**
   * A paired owner device's `file.read`: streams any host file (absolute, `~/...`, or relative to
   * `projectPath`) directly from disk over the control lane with optional byte range.
   */
  private async readFile(id: unknown, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (error: PortError): void => reply({ type: 'error', id, error: onWire(error) })
    if (this.role !== 'owner') {
      return fail({
        code: 'forbidden',
        message: t('remote.deviceMayNotCall', { method: 'file.read' }),
      })
    }
    const range = mediaRange(params)
    if (typeof range === 'string') return fail({ code: 'invalid_params', message: range })
    const record = (typeof params === 'object' && params !== null ? params : {}) as Record<
      string,
      unknown
    >
    const rawPath = typeof record.path === 'string' ? record.path : ''
    const projectPath = typeof record.projectPath === 'string' ? record.projectPath : undefined
    const resolved = resolveHostPath(rawPath, projectPath)
    if (!resolved) {
      return fail({ code: 'invalid_params', message: 'Invalid file path' })
    }
    const scoped = await verifyProjectScopedRealPath(resolved, rawPath, projectPath)
    if (!scoped.ok) {
      if (scoped.reason === 'outside') {
        return fail({ code: 'invalid_params', message: 'File path escapes project root' })
      }
      return reply({ type: 'response', id, result: { kind: 'not_found' } satisfies FileReadResult })
    }
    const targetPath = scoped.fsPath
    if (this.fileReads >= MAX_FILE_STREAMS) {
      const message = t('remote.mediaBusy')
      return fail({ code: 'busy', message })
    }
    this.fileReads++
    let streaming = false
    let handle: FileHandle | null = null
    try {
      let info
      try {
        info = await stat(targetPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        const kind: FileReadResult['kind'] =
          code === 'EACCES' || code === 'EPERM' ? 'forbidden' : 'not_found'
        return reply({ type: 'response', id, result: { kind } satisfies FileReadResult })
      }
      if (info.isDirectory()) {
        return reply({
          type: 'response',
          id,
          result: { kind: 'is_directory' } satisfies FileReadResult,
        })
      }
      if (!info.isFile()) {
        return reply({
          type: 'response',
          id,
          result: { kind: 'not_found' } satisfies FileReadResult,
        })
      }
      try {
        handle = await open(targetPath, 'r')
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code
        const kind: FileReadResult['kind'] =
          code === 'EACCES' || code === 'EPERM' ? 'forbidden' : 'not_found'
        return reply({ type: 'response', id, result: { kind } satisfies FileReadResult })
      }
      if (!this.live) {
        await handle.close().catch(() => {})
        handle = null
        return
      }
      const statInfo = await handle.stat()
      if (!statInfo.isFile()) {
        await handle.close().catch(() => {})
        handle = null
        return reply({
          type: 'response',
          id,
          result: { kind: 'not_found' } satisfies FileReadResult,
        })
      }
      if (range.offset > statInfo.size) {
        await handle.close().catch(() => {})
        handle = null
        return fail({ code: 'invalid_params', message: 'offset is past the end of the file' })
      }
      const length = Math.min(range.length ?? statInfo.size, statInfo.size - range.offset)
      const ownedHandle = handle
      handle = null
      const { stream, finished } = this.downloads.open(
        fileSource(ownedHandle, range.offset, length),
      )
      streaming = true
      void finished.then(() => this.fileReads--)
      const result: FileReadResult = {
        kind: 'granted',
        name: path.basename(resolved),
        size: statInfo.size,
        mtimeMs: statInfo.mtimeMs,
        offset: range.offset,
        length,
        bytes: { $stream: stream, size: length },
      }
      reply({ type: 'response', id, result })
      this.downloads.start(stream)
    } catch (error) {
      await handle?.close().catch(() => {})
      fail(isPortError(error) ? error : { code: 'internal', message: t('remote.fileUnreadable') })
    } finally {
      if (!streaming) this.fileReads--
    }
  }

  /**
   * A paired owner device's `file.archive`: streams one or more host files/directories as a live
   * ZIP archive over the control lane with zero temporary disk copies.
   */
  private async archiveFiles(id: unknown, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const fail = (error: PortError): void => reply({ type: 'error', id, error: onWire(error) })
    if (this.role !== 'owner') {
      return fail({
        code: 'forbidden',
        message: t('remote.deviceMayNotCall', { method: 'file.archive' }),
      })
    }
    const record = (typeof params === 'object' && params !== null ? params : {}) as Record<
      string,
      unknown
    >
    if (!Array.isArray(record.paths) || record.paths.length === 0 || record.paths.length > 200) {
      return fail({ code: 'invalid_params', message: 'paths must be a non-empty array' })
    }
    const projectPath = typeof record.projectPath === 'string' ? record.projectPath : undefined
    const targetSources: ArchiveTargetSource[] = []
    for (const raw of record.paths) {
      if (typeof raw !== 'string') {
        return fail({ code: 'invalid_params', message: 'Every path must be a string' })
      }
      const resolved = resolveHostPath(raw, projectPath)
      if (!resolved) {
        return fail({ code: 'invalid_params', message: `Invalid path: ${raw}` })
      }
      const scoped = await verifyProjectScopedRealPath(resolved, raw, projectPath)
      if (!scoped.ok) {
        if (scoped.reason === 'outside') {
          return fail({ code: 'invalid_params', message: `Path escapes project root: ${raw}` })
        }
        continue
      }
      targetSources.push({ fsPath: scoped.fsPath, resolvedPath: resolved })
    }
    const targets = buildZipInputTargets(targetSources)
    if (this.fileReads >= MAX_FILE_STREAMS) {
      const message = t('remote.mediaBusy')
      return fail({ code: 'busy', message })
    }
    this.fileReads++
    let streaming = false
    try {
      const abort = new AbortController()
      const entries = await collectZipEntries(targets, abort.signal)
      if (!this.live) return
      if (entries.length === 0) {
        return reply({
          type: 'response',
          id,
          result: { kind: 'not_found' } satisfies FileArchiveResult,
        })
      }
      const rawName =
        typeof record.archiveName === 'string' ? sanitizeInboxFilename(record.archiveName) : null
      const archiveName = rawName
        ? rawName.toLowerCase().endsWith('.zip')
          ? rawName
          : `${rawName}.zip`
        : defaultArchiveFilename(targets.map((entry) => entry.fsPath))
      const { stream, finished } = this.downloads.open(
        chunkStreamSource(streamZipEntries(entries, abort.signal), {
          abort: () => abort.abort(),
        }),
      )
      streaming = true
      void finished.then(() => this.fileReads--)
      const result: FileArchiveResult = {
        kind: 'granted',
        archiveName,
        entryCount: entries.length,
        bytes: { $stream: stream },
      }
      reply({ type: 'response', id, result })
      this.downloads.start(stream)
    } catch (error) {
      if (error instanceof ZipArchiveError) {
        fail({
          code: isZipPermissionError(error)
            ? 'forbidden'
            : isZipLimitError(error)
              ? 'invalid_params'
              : 'internal',
          message: error.message,
          data: { archivePath: error.archivePath, errno: error.code },
        })
      } else if (isPortError(error)) {
        fail(error)
      } else {
        fail({ code: 'internal', message: t('remote.fileUnreadable') })
      }
    } finally {
      if (!streaming) this.fileReads--
    }
  }

  /**
   * A device's `artifacts.openFrame`: the path under which the direct port serves its frame the
   * artifact's files, once the agent host finds the artifact for this session.
   */
  private async openFrame(id: unknown, params: unknown): Promise<void> {
    if (typeof id !== 'number') return
    const reply = (message: unknown): void => {
      if (this.live) this.send(message)
    }
    const artifactId = (params as { id?: unknown } | null)?.id
    if (typeof artifactId !== 'string' || !ARTIFACT_ID.test(artifactId)) {
      const error = { code: 'invalid_params', message: 'id must be an artifact id' }
      return reply({ type: 'error', id, error })
    }
    try {
      await this.ask('artifacts.content', { id: artifactId })
    } catch (error) {
      const failed = isPortError(error) ? error : ended()
      return reply({ type: 'error', id, error: onWire(failed) })
    }
    if (!this.live) return
    const token = this.server.frames.open(this, artifactId)
    reply({ type: 'response', id, result: { path: `${FRAME_PATH}${token}/` } })
  }

  /** A device's `artifacts.closeFrame`: the frame at `path` is gone, and its token with it. */
  private closeFrame(id: unknown, params: unknown): void {
    const path = (params as { path?: unknown } | null)?.path
    if (typeof path === 'string' && path.startsWith(FRAME_PATH) && path.endsWith('/')) {
      this.server.frames.close(this, path.slice(FRAME_PATH.length, -1))
    }
    if (typeof id === 'number') this.send({ type: 'response', id, result: null })
  }

  /**
   * A device's `artifacts.frameRuntime`: a page's message from the frame at `path`, which goes to
   * the agent host as the runtime request of the frame's artifact, untouched. A stream's events
   * come back as the agent host's `artifacts.runtime` events under `stream`.
   */
  private frameRuntime(id: unknown, params: unknown): void {
    if (typeof id !== 'number') return
    const fail = (error: PortError): void => this.send({ type: 'error', id, error })
    const { path, message, stream } = (params ?? {}) as Record<string, unknown>
    const token =
      typeof path === 'string' && path.startsWith(FRAME_PATH) && path.endsWith('/')
        ? path.slice(FRAME_PATH.length, -1)
        : ''
    const frame = this.server.frames.find(token)
    if (!frame || frame.session !== this) {
      return fail({ code: 'not_found', message: t('remote.noFrame') })
    }
    if (stream !== undefined && (typeof stream !== 'string' || stream.length > STREAM_CHARS)) {
      return fail({ code: 'invalid_params', message: 'stream must be a short name' })
    }
    const { kind, cap } = (typeof message === 'object' && message !== null ? message : {}) as {
      kind?: unknown
      cap?: unknown
    }
    if (frame.lax && (cap === 'files' || cap === 'sample')) {
      const header = messageHeader(message)
      const result =
        kind === 'use'
          ? { ...header, ok: true, value: null }
          : errorAnswer(header, 'not_allowed', t('remote.reopenArtifact'))
      return this.send({ type: 'response', id, result })
    }
    this.forward({
      type: 'request',
      id,
      method: 'artifacts.runtime',
      params: {
        artifactId: frame.artifactId,
        message,
        ...(stream === undefined ? {} : { stream }),
      },
    })
  }

  /** Where the files of a version of the artifact lie, or null when the agent host has none. */
  async artifactContent(
    artifactId: string,
    version: number | null,
  ): Promise<HostResult<'artifacts.content'> | null> {
    if (!this.live) return null
    try {
      return await this.ask('artifacts.content', {
        id: artifactId,
        ...(version === null ? {} : { version }),
      })
    } catch (error) {
      if (isPortError(error) && error.code === 'not_found') return null
      throw error
    }
  }

  /** Resolved embedded diagrams for a document or slide version. */
  async artifactEmbeddedDiagrams(
    artifactId: string,
    version: number | null,
  ): Promise<HostResult<'artifacts.embeddedDiagrams'> | { unsupported: true } | null> {
    if (!this.live) return null
    try {
      return await this.ask('artifacts.embeddedDiagrams', {
        id: artifactId,
        ...(version === null ? {} : { version }),
      })
    } catch (error) {
      if (isPortError(error) && error.code === 'not_found') return null
      if (isPortError(error) && (error.code === 'unknown_method' || error.code === 'unsupported')) {
        return { unsupported: true }
      }
      throw error
    }
  }

  /** Asks the agent host on the device's port, under an id no request of the device's has. */
  private ask<M extends HostMethod>(method: M, params: unknown): Promise<HostResult<M>> {
    const port = this.port
    if (!port) return Promise.reject(ended())
    const id = -++this.asked
    return new Promise((resolve, reject) => {
      this.asking.set(id, { resolve: resolve as (result: unknown) => void, reject })
      port.send({ type: 'request', id, method, params })
    })
  }

  /** Whether an answer from the agent host is to one of the remote host's own requests. */
  private answered(data: unknown): boolean {
    if (typeof data !== 'object' || data === null) return false
    const { type, id, result, error } = data as Record<string, unknown>
    if ((type !== 'response' && type !== 'error') || typeof id !== 'number' || id >= 0) {
      return false
    }
    const asked = this.asking.get(id)
    this.asking.delete(id)
    if (type === 'response') asked?.resolve(result)
    else asked?.reject(isPortError(error) ? error : ended())
    return true
  }

  /** A message from the agent host on its way to the device, a result's binary values as streams. */
  private toDevice(data: unknown): void {
    const response = data as { type?: unknown; id?: unknown; result?: unknown }
    const binary =
      typeof data === 'object' && data !== null && response.type === 'response'
        ? findPlaces(response as Record<string, unknown>, 'result', isBinary)
        : []
    if (binary.length === 0) {
      // 客户端支持 response-stream 时，超过 64 KiB 的纯 JSON 回答改走字节流分块发送，避免阻塞高优控制帧。
      if (
        this.responseStream &&
        typeof data === 'object' &&
        data !== null &&
        response.type === 'response' &&
        typeof response.id === 'number' &&
        response.result !== undefined
      ) {
        const json = JSON.stringify(response.result)
        if (json !== undefined) {
          const raw = Buffer.from(wholeJson(json), 'utf8')
          if (raw.length > STREAMED_RESPONSE_BYTES) {
            if (raw.length > MAX_MESSAGE) {
              return this.send({
                type: 'error',
                id: response.id,
                error: { code: 'internal', message: t('remote.answerTooLong') },
              })
            }
            const deflated = deflateRawSync(raw)
            const useDeflate = deflated.length < raw.length
            const payload = useDeflate ? deflated : raw
            const { stream } = this.downloads.open(bytesSource(payload))
            const header: ResponseStream = {
              type: 'response.stream',
              id: response.id,
              stream,
              size: payload.length,
              ...(useDeflate ? { encoding: 'deflate' } : {}),
            }
            this.send(header)
            this.downloads.start(stream)
            return
          }
        }
      }
      return this.send(data)
    }
    const streams = binary.map(({ holder, key }) => {
      const bytes = bytesOf(holder[key] as ArrayBuffer | ArrayBufferView)
      const { stream } = this.downloads.open(bytesSource(bytes))
      holder[key] = { $stream: stream, size: bytes.length } satisfies StreamRef
      return stream
    })
    this.send(data)
    for (const stream of streams) this.downloads.start(stream)
  }

  /**
   * Keeps the titles the device is told, and notes the requests of `NOTED` the agent host
   * answered, before the answer goes on.
   */
  private fromHost(data: unknown): void {
    if (typeof data !== 'object' || data === null) return
    const { type, id, result } = data as Record<string, unknown>
    this.titles.received(data as Record<string, unknown>)
    if (this.noted.size === 0) return
    if ((type !== 'response' && type !== 'error') || typeof id !== 'number') return
    const noted = this.noted.get(id)
    if (!noted) return
    this.noted.delete(id)
    // A new session's id and title are in the answer, the others' in the request.
    const created = noted.kind === 'session-created' ? (result as Summary | null) : null
    const sessionId = created ? created.id : noted.sessionId
    const title = created ? (typeof created.title === 'string' ? created.title : null) : noted.title
    if (type === 'response' && typeof sessionId === 'string') {
      this.server.note(this.device.id, { kind: noted.kind, sessionId, title })
    }
  }

  /** 为即将入队发件箱的消息提取回答或实时更新的送达追踪上下文。 */
  private traceFor(value: unknown): OutboxTrace | undefined {
    if (typeof value !== 'object' || value === null) return undefined
    const msg = value as Record<string, unknown>
    if (
      (msg.type === 'response' || msg.type === 'response.stream' || msg.type === 'error') &&
      typeof msg.id === 'number'
    ) {
      const pending = this.pendingRequests.get(msg.id)
      if (!pending) return undefined
      this.pendingRequests.delete(msg.id)
      const errorCode =
        msg.type === 'error' &&
        typeof msg.error === 'object' &&
        msg.error !== null &&
        typeof (msg.error as { code?: unknown }).code === 'string'
          ? (msg.error as { code: string }).code
          : undefined
      return {
        kind: 'answer',
        method: pending.method,
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        ...(pending.terminalId ? { terminalId: pending.terminalId } : {}),
        startedAt: pending.decryptedAt,
        ...(errorCode ? { error: errorCode } : {}),
      }
    }
    if (msg.type === 'event' && typeof msg.event === 'object' && msg.event !== null) {
      const ev = msg.event as Record<string, unknown>
      if (typeof ev.type !== 'string') return undefined
      const sessionId = liveEventSessionId(ev)
      return {
        kind: 'live',
        eventType: ev.type,
        ...(sessionId ? { sessionId } : {}),
        startedAt: this.now(),
      }
    }
    return undefined
  }

  /** Thresholds above which routine read/sync/paced deliveries still log at info level. */
  private static readonly ROUTINE_SLOW_DELIVERY_MS = 2_000
  private static readonly ROUTINE_SLOW_WRITE_MS = 1_000
  private static readonly ROUTINE_BACKLOG_BYTES = 512 * 1024

  /** Logs outbox delivery timing, keeping routine read/sync/paced updates at debug level. */
  private recordTiming(timing: OutboxWriteTiming): void {
    const { trace, enqueuedAt, sendStartedAt, writtenAt, queuedBytes, bytes, merged } = timing
    const ms = Math.max(0, Math.round(writtenAt - trace.startedAt))
    const queueMs = Math.max(0, Math.round(sendStartedAt - enqueuedAt))
    const writeMs = Math.max(0, Math.round(writtenAt - sendStartedAt))
    if (trace.kind === 'answer') {
      const hostMs = Math.max(0, Math.round(enqueuedAt - trace.startedAt))
      const payload = {
        device: this.device.id,
        ms,
        hostMs,
        queueMs,
        writeMs,
        queuedBytes,
        bytes,
        ...(trace.error ? { error: trace.error } : {}),
      }
      const routine =
        trace.error === undefined &&
        (isReadMethod(trace.method) ||
          trace.method === 'sessions.show' ||
          trace.method.startsWith('sync.'))
      if (
        routine &&
        ms < DeviceSession.ROUTINE_SLOW_DELIVERY_MS &&
        queuedBytes < DeviceSession.ROUTINE_BACKLOG_BYTES
      ) {
        if (logLevel() === 'debug')
          writeLog('debug', 'request', `${trace.method} delivered`, payload)
        return
      }
      logDeviceDelivery(trace.method, payload)
      return
    }
    const unpacedMs = trace.eventType === 'session.patches' ? Math.max(0, ms - this.paceMs) : ms
    const payload = {
      device: this.device.id,
      ms,
      queueMs,
      writeMs,
      queuedBytes,
      bytes,
      ...(merged > 1 ? { merged } : {}),
      ...(trace.sessionId ? { sessionId: trace.sessionId } : {}),
    }
    if (
      unpacedMs < DeviceSession.ROUTINE_SLOW_DELIVERY_MS &&
      writeMs < DeviceSession.ROUTINE_SLOW_WRITE_MS &&
      queuedBytes < DeviceSession.ROUTINE_BACKLOG_BYTES
    ) {
      if (logLevel() === 'debug')
        writeLog('debug', 'request', `${trace.eventType} written`, payload)
      return
    }
    logDeviceLiveUpdate(trace.eventType, payload)
  }

  private send(value: unknown): void {
    if (!this.live) return
    const trace = this.traceFor(value)
    this.outbox.push({ kind: 'json', value }, trace).catch((error: unknown) => {
      if (!this.live) return
      const { type, id } = value as { type?: unknown; id?: unknown }
      this.server.options.log(
        'warn',
        `A message for device ${this.device.id} could not be sent: ${(error as Error).message}`,
      )
      // A response too long for the channel still tells the device its request failed.
      if ((type === 'response' || type === 'error') && typeof id === 'number') {
        const message = t('remote.answerTooLong')
        const failed = { type: 'error', id, error: { code: 'internal', message } }
        const failedTrace: OutboxTrace | undefined =
          trace?.kind === 'answer' ? { ...trace, error: 'internal' } : undefined
        this.outbox.push({ kind: 'json', value: failed }, failedTrace).catch(() => {})
      }
    })
  }
}

/** 从实时事件对象中提取关联会话 ID（若存在）。 */
function liveEventSessionId(event: Record<string, unknown>): string | undefined {
  if (typeof event.sessionId === 'string') return event.sessionId
  const batch = event.batch as { sessionId?: unknown } | undefined
  if (typeof batch?.sessionId === 'string') return batch.sessionId
  const summary = event.summary as { id?: unknown } | undefined
  if (typeof summary?.id === 'string') return summary.id
  return undefined
}

/** Built when needed, so its words follow the language the host was last told. */
function ended(): PortError {
  return loggedPortError('internal', 'remote.connectionEnded')
}

/** An error as a device hears it, without the English line for the log. */
function onWire(error: PortError): PortError {
  return {
    code: error.code,
    message: error.message,
    ...(error.data === undefined ? {} : { data: error.data }),
  }
}

/** The part of a file a `media.read` asks for, or why its numbers are not one. */
function mediaRange(params: unknown): { offset: number; length: number | null } | string {
  const { offset, length } = (typeof params === 'object' && params !== null ? params : {}) as {
    offset?: unknown
    length?: unknown
  }
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  if (offset !== undefined && !count(offset)) return 'offset must be a whole number of bytes'
  if (length !== undefined && !count(length)) return 'length must be a whole number of bytes'
  return {
    offset: (offset as number | undefined) ?? 0,
    length: (length as number | undefined) ?? null,
  }
}

/**
 * The file the agent host authorized, open, when it is still a regular file at the same real
 * path; null otherwise, as when it was swapped for a link since.
 */
async function openMedia(
  real: string,
): Promise<{ handle: FileHandle; size: number; mtimeMs: number; ctimeMs: number } | null> {
  try {
    if ((await realpath(real)) !== real) return null
    const handle = await open(real, 'r')
    const info = await handle.stat().catch(() => null)
    if (info?.isFile()) {
      return { handle, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }
    }
    await handle.close()
    return null
  } catch {
    return null
  }
}
