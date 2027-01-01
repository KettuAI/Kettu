// What a device and the host say on the channel around the host protocol: the device's hello, the
// host's welcome, the device's and the host's names, and why the host ends a connection. After the welcome, the
// channel's other JSON messages are the host protocol's requests, responses and events, as a
// window's port carries them.

import type { Platform } from '../platform'
import { parseDirectAddress } from './address'
import {
  DEVICE_ID,
  isDeviceModel,
  normalizeDeviceName,
  type PairedDevice,
  type PortDevice,
} from './device'
import { parseHostRelay, type HostRelay } from './relay'

/**
 * The newest protocol version this side speaks; one number covers every change on the channel.
 * Version 3 added keeping the connection alive with `ping` and `pong` (see keepalive.ts), and
 * version 4 a device's notifications through the push gateway (see push.ts).
 */
export const PROTOCOL_VERSION = 4

/** The oldest version this side still speaks, raised only by a change an older side cannot read. */
export const MIN_PROTOCOL_VERSION = 1

/**
 * The first version whose device sessions outlive their connection: the hello may resume one, the
 * device acknowledges what it applies and asks for a pace, the host may ask it to resync, and a
 * `session.patches` batch may merge several, saying the first seq it covers in `from`.
 */
export const RESUME_VERSION = 2

/** How long the host keeps a device session after its connection drops, for the device to resume. */
export const RESUME_MS = 60_000

/**
 * How long it keeps the session of a device that asked for the background pace: a phone is
 * suspended soon after it leaves the foreground, so its connection drops while the user is away.
 */
export const BACKGROUND_RESUME_MS = 5 * 60_000

/** The pace a device in the background asks for: a batch of patches a second. */
export const BACKGROUND_PACE_MS = 1000

/** The longest pace a device may ask for. */
export const MAX_PACE_MS = 10_000

export interface ProtocolRange {
  min: number
  max: number
}

const MAX_CLIENT_FIELD = 64

/** The hello's feature of a desktop app, whose main runs the browser calls of the turns it sends. */
export const BROWSER_FEATURE = 'browser'

/**
 * The hello's feature of a client that reads an image the host keeps in its thread store by its
 * hash, asking `sessions.blob` for the bytes as it shows it. Others get the bytes in the thread.
 */
export const IMAGE_REFS_FEATURE = 'image-refs'

/**
 * The hello's feature of a client that reads stored image refs (`{ kind: 'image', blob }`) inside
 * live `session.patches` events, fetching bytes via `sessions.blob` on demand. Clients omitting it
 * keep receiving inline base64 image data in live patches so older peers never drop images.
 */
export const PATCH_IMAGE_REFS_FEATURE = 'patch-image-refs'

/**
 * The hello's feature of a client that draws tool calls folded: in the pages `sessions.open`,
 * `sessions.snapshot` and `sessions.page` give it, a long tool output or input stands as a digest
 * (`ToolContentDigest`, `ToolInputDigest`), and `sessions.entry` reads the entry whole.
 */
export const TOOL_DIGESTS_FEATURE = 'tool-digests'

/**
 * 增量工具输出补丁能力：客户端在 hello 中声明后，流式命令输出可发送 `entry.appendOutput` 增量补丁；
 * 未声明的旧客户端由主机透明降级为完整 `entry.update`。
 */
export const TOOL_OUTPUT_APPEND_FEATURE = 'tool-output-append'

/**
 * Structured diff hunk capability: clients advertising this in `hello.features` natively consume
 * single-hunk inline (`oldStart`/`newStart`/`atStart`/`atEnd`) and multi-hunk (`hunks`) diffs.
 * Legacy clients without this feature receive transparently expanded plain diffs from the host.
 */
export const STRUCTURED_DIFF_FEATURE = 'structured-diff'

/**
 * The hello's feature of a client that draws the pages plugins put together from blocks (the view
 * kind `page`). One without it gets such a view as a plain `detail`, which every client draws.
 */
export const PLUGIN_PAGES_FEATURE = 'plugin-pages'

/**
 * The hello's feature of a client that draws a plugin's own page in a closed frame (the view kind
 * `custom`). One without it gets the view the plugin names for it instead.
 */
export const PLUGIN_FRAMES_FEATURE = 'plugin-frames'

/**
 * The hello's feature of a client that takes agents plugins added, whose ids start with `plugin~`.
 * One without it is told of none, and takes their sessions for those of an agent that was removed.
 */
export const PLUGIN_AGENTS_FEATURE = 'plugin-agents'

/**
 * The welcome's feature of a host that reads its load: `host.load.watch` and `host.load.unwatch`.
 * An older host has neither.
 */
export const LOAD_FEATURE = 'load'

/**
 * 会话列表增量同步能力：主机在 welcome 中声明后，客户端可传 `since` 调用 `sessions.list`
 * 拉取指定修订号之后的增量变更与删除列表，并配合实时事件中的 `rev` 持续推进修订号。
 */
export const SESSION_LIST_DELTA_FEATURE = 'session-list-delta'

/**
 * Lazy archived session loading capability: hosts advertising this in `welcome.features` accept
 * `excludeArchived` on `sessions.list` and serve `sessions.listArchived`, `sessions.archivedStats`,
 * and `sessions.summary` for on-demand hydration and aggregate counts.
 */
export const ARCHIVED_SESSIONS_LAZY_FEATURE = 'archived-sessions-lazy'

/**
 * Explicit device list polling capability: hosts advertise this in `welcome.features` to indicate
 * support for `devices.watchList` / `devices.unwatchList`, and clients advertising it in
 * `hello.features` only trigger periodic device discovery while actively watching the list.
 * Legacy clients omitting it keep polling while their device port is open.
 */
export const DEVICE_LIST_WATCH_FEATURE = 'device-list-watch'

/**
 * The welcome's feature of a host whose `sessions.create` enforces `scope` and records `bot`
 * ownership metadata for cross-host Bot work dispatches.
 */
export const SESSION_SCOPE_FEATURE = 'session-scope'

/**
 * The welcome's feature of a host whose `sessions.create` enforces realpath containment of
 * `projectPath` within `authorizedRoots` for remote Bot subdirectory dispatches.
 */
export const SESSION_AUTHORIZED_ROOT_FEATURE = 'session-authorized-root'

/**
 * The welcome's feature of a host whose `sessions.create` accepts `worktree: { path }` to start
 * a new top-level session on an existing active worktree.
 */
export const SESSION_EXISTING_WORKTREE_FEATURE = 'session-existing-worktree'

/**
 * The welcome's feature of a host whose sessions can be settled: `settledAt` and
 * `organizationRevision` on its summaries, `sessions.settle` and `sessions.undoOrganization`.
 */
export const SESSION_ORGANIZATION_FEATURE = 'session-organization'

/**
 * The welcome's feature of a host that keeps a session or task the user marked unread that way
 * until they open it again, so one in view can be marked too.
 */
export const MANUAL_UNREAD_FEATURE = 'manual-unread'

/**
 * 大响应流式分块传输能力：客户端在 hello 中声明后，超过 64 KiB 的纯 JSON RPC 回答
 * 改以 `response.stream` 控制头配合 `bytes` 字节流与 `stream.end` 分块发送，避免阻塞高优控制帧与实时补丁；
 * 未声明的旧客户端仍接收常规单条 `response`。
 */
export const RESPONSE_STREAM_FEATURE = 'response-stream'

/**
 * daemon 账号挂载能力：仅 daemon 主机在 welcome 中声明，表示支持通过加密通道接收
 * `account.attach` RPC 为未登录的 daemon 写入代签发凭证并自动接入账号与官方中继。
 */
export const ACCOUNT_ATTACH_FEATURE = 'account-attach'

/** daemon 上报给已配对客户端的元数据，用于云端代签发独立设备凭证。 */
export interface WelcomeDaemonClientInfo {
  kind: 'daemon'
  name: string
  os: string
  arch: string
  version: string | null
  user?: string
}

/** 仅 daemon 主机在 welcome 中附带的元数据，用于判定纯自建中继豁免与账号挂载。 */
export interface WelcomeDaemon {
  /** 是否仅启用自建中继且关闭官方中继；为 true 时不强制登录也不占官方设备额度。 */
  ownRelayOnly: boolean
  clientInfo: WelcomeDaemonClientInfo
}

/** 大响应走字节流分块发送时的控制头消息。 */
export interface ResponseStream {
  type: 'response.stream'
  id: number
  stream: number
  /** 字节流传输的精确字节数（压缩后长度或原始 UTF-8 长度）。 */
  size: number
  /** 可选压缩算法：`'deflate'` 为 RFC 1951 raw deflate，缺省为未压缩 UTF-8 JSON。 */
  encoding?: 'deflate'
}

/** The most features a hello names that the host reads. */
const MAX_FEATURES = 16

/** 连接角色：默认 `'control'` 为会话控制面连接，`'data'` 为独立大流量数据面（Data Lane）连接。 */
export type HelloRole = 'control' | 'data'

/**
 * The device's first message once the handshake is done, and its only one until the host answers.
 * Unknown fields are ignored.
 */
export interface Hello {
  type: 'hello'
  protocol: ProtocolRange
  client: {
    /** `ios`, `android`, `web` or `desktop`. */
    kind: string
    version: string
    /**
     * Human-readable OS name with version when known, as "macOS 27.0.1", "iOS 26.1",
     * "Android 15", or "macOS" from a browser.
     */
    platform: string
  }
  /** 连接角色，缺省等同 `'control'`；设为 `'data'` 时主机将其路由到独立 Data Lane，不创建会话。 */
  role?: HelloRole
  /** While pairing: the name the device suggests for itself and its model, as "iPhone 17 Pro". */
  device?: { name: string; model: string }
  /** What the device serves the host beyond the base protocol, as `browser`. */
  features?: string[]
  /**
   * From version 2, the session to take over: the token of the welcome that started or last
   * resumed it, and how many of the host's messages the device received on it since.
   */
  resume?: ResumeRequest
  /**
   * With `resume`, to a host whose welcome named STANDBY_FEATURE: `keep` moves the session here
   * and keeps the connection it was on as its standby; `join` makes this connection the standby.
   */
  standby?: StandbyRequest
  /**
   * The id of the Kettu account the device is signed in to; absent while it is signed out or in
   * Local mode. Reported, not proven: a host of another account closes with `other_account`.
   */
  account?: string
}

export type StandbyRequest = 'keep' | 'join'

/**
 * The welcome's feature of a host that keeps one standby connection per session: a device moving
 * its session keeps the relay connection open, carrying only pings, and promotes it at once when
 * the path it moved to fails.
 */
export const STANDBY_FEATURE = 'standby'

/** The host's word on a connection that became its session's standby. */
export interface Standby {
  type: 'standby'
}

/**
 * The device takes the session over on its standby, or on the connection a failed move left: the
 * host answers as it does a resuming hello, with a welcome naming what it read.
 */
export interface StandbyPromote {
  type: 'standby.promote'
  received: number
}

export interface ResumeRequest {
  token: string
  received: number
}

/** A direct address the device may also try. */
export interface DirectAddress {
  host: string
  port: number
}

/** The host's answer to a hello it can serve; the host protocol follows it. */
export interface Welcome {
  type: 'welcome'
  /** The version both sides speak from here on. */
  protocol: number
  host: {
    name: string
    platform: Platform
    version: string
    systemName?: string
    /** The device id the host connects to other hosts as, which tells it among their devices. */
    deviceId?: string
  }
  /** What the host offers beyond the base protocol. */
  features: string[]
  /** Who this device is on the host: the owner, for every paired device. */
  role: 'owner'
  /** The device as the host knows it, with the name the owner may have given it when pairing. */
  device: { id: string; name: string }
  /** Whether the device may use the host's terminal; a `terminal` message says when it changes. */
  terminal: boolean
  /** Where the device may also connect directly, the owner's own first; none while it is off. */
  addresses: DirectAddress[]
  /**
   * The host's id on the Kettu relay and the relays it signs in to, while it uses the relay;
   * devices paired before the relay learn it here. Older hosts send none.
   */
  relay?: HostRelay
  /**
   * From version 2, the token the device's next hello names to resume this session: it works once,
   * while the session lasts, which is up to RESUME_MS after its connection drops.
   */
  resume?: string
  /**
   * From version 2, present when the hello's session was resumed: the id of the last request the
   * host read on it. The device sends again the requests it sent after that one; anything else
   * the host sent and the device did not receive follows the welcome.
   */
  resumed?: { request: number }
  /** The id of the Kettu account the host is signed in to; absent while it is signed in to none. */
  account?: string
  /**
   * The host's signed-in client id (`token_family.id`) at the Kettu account service, matching
   * `AccountClient.id`; absent while signed out or from older hosts.
   */
  clientId?: string
  /** 仅 daemon 主机携带：自建中继豁免标记及代签发账号所需的客户端元数据。 */
  daemon?: WelcomeDaemon
}

/**
 * From version 2, the device has applied the first `received` of the host's messages on its
 * session, its JSON and its stream bytes alike; the host keeps the rest until it says so.
 */
export interface Ack {
  type: 'ack'
  received: number
}

/** From version 2, how many milliseconds the host waits between batches of patches it sends. */
export interface Pace {
  type: 'pace'
  ms: number
}

/**
 * From version 2, the host dropped session patches for the device, which fell too far behind: the
 * device fetches the snapshots of the sessions it shows again.
 */
export interface Resync {
  type: 'resync'
}

/**
 * The host moves to another relay, or to none: sent to each welcomed device before it signs out of
 * the one it used, so the device reaches it through the new one from then on. Older devices
 * ignore it and learn the new relay from their next welcome.
 */
export interface RelayMoved {
  type: 'relay'
  relay: HostRelay | null
}

/** The relay of a `relay` message: a relay, null for none, or undefined when it is not one. */
export function parseRelayMoved(value: unknown): HostRelay | null | undefined {
  const { type, relay } = (value ?? {}) as Record<string, unknown>
  if (type !== 'relay') return undefined
  if (relay === null) return null
  return parseHostRelay(relay) ?? undefined
}

/** The host's direct addresses again, sent to each welcomed device whenever they change. */
export interface Addresses {
  type: 'addresses'
  addresses: DirectAddress[]
}

/**
 * The owner allowed devices the host's terminal or stopped allowing it, sent to each welcomed
 * device. Once it is not allowed, the device's terminals are closed; they keep running on the host.
 */
export interface TerminalAccess {
  type: 'terminal'
  allowed: boolean
}

/**
 * The device's port to the terminal host ended on the terminal host's side, as when it stopped or
 * restarted; sent once for each such port, never for one the host closed itself. `ids` are the
 * terminals the device had created or attached on it, possibly none, which stream no more. The
 * device's next `terminals.*` request opens a new port.
 */
export interface TerminalsRestarted {
  type: 'terminals.restarted'
  ids: string[]
}

/** The device renames itself, once welcomed. */
export interface Rename {
  type: 'rename'
  name: string
}

/** The device's name changed, by the owner or by the device itself. */
export interface Renamed {
  type: 'renamed'
  name: string
}

/** The host's name changed, sent to each welcomed device; the welcomes after it carry it too. */
export interface HostRenamed {
  type: 'host.renamed'
  name: string
}

export type ClosingReason =
  /** The device speaks only versions older than the host's oldest: update the app. */
  | 'update_client'
  /** The device speaks only versions newer than the host's newest: update Kettu on the host. */
  | 'update_host'
  /** The device broke the protocol, as with a malformed hello. */
  | 'invalid'
  /** The device was removed from the host. */
  | 'removed'
  /** The owner did not add the device that paired with the code; the code is void. */
  | 'rejected'
  /** The owner turned remote access off. */
  | 'remote_off'
  /** Kettu on the host is quitting or restarting. */
  | 'stopping'
  /** The host cannot run sessions now, as while its agent host restarts; connect again. */
  | 'unavailable'
  /** The host of the account is asking its owner about another device. */
  | 'busy'
  /** The host of the account turned down too many devices in a row and takes none for a while. */
  | 'cooling_down'
  /** The host is signed in to another Kettu account than the one the device's hello named. */
  | 'other_account'

/** The host's last message on a connection, saying why it ends. */
export interface Closing {
  type: 'closing'
  reason: ClosingReason
}

const OURS: ProtocolRange = { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION }

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** A resume token: base64url, no longer than this. */
const TOKEN = /^[A-Za-z0-9_-]{1,64}$/

function isClientField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CLIENT_FIELD
}

/** The longest account id a hello or a welcome may carry. */
const MAX_ACCOUNT_ID = 128

/** A Kettu account's id: 1 to 128 characters, none of them a control character. */
export function isAccountId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_ACCOUNT_ID &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  )
}

const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/

/** An account client id (`token_family.id`) as the account service and relay tokens carry it. */
export function isClientId(value: unknown): value is string {
  return typeof value === 'string' && CLIENT_ID.test(value)
}

/** A hello as the host reads it, or null when it is not one, as with an account that is none. */
export function parseHello(value: unknown): Hello | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, protocol, client, role, device, resume, features, standby, account } =
    value as Record<string, unknown>
  if (account !== undefined && !isAccountId(account)) return null
  if (role !== undefined && role !== 'control' && role !== 'data') return null
  if (type !== 'hello' || typeof protocol !== 'object' || protocol === null) return null
  const { min, max } = protocol as Record<string, unknown>
  if (!isVersion(min) || !isVersion(max) || min > max) return null
  if (typeof client !== 'object' || client === null) return null
  const { kind, version, platform } = client as Record<string, unknown>
  if (!isClientField(kind) || !isClientField(version) || !isClientField(platform)) return null
  const hello: Hello = {
    type,
    protocol: { min, max },
    client: { kind, version, platform },
    ...(role !== undefined ? { role } : {}),
  }
  const pairing = parsePairingDevice(device)
  if (pairing) hello.device = pairing
  const resuming = parseResume(resume)
  if (resuming) {
    hello.resume = resuming
    if (standby === 'keep' || standby === 'join') hello.standby = standby
  }
  if (Array.isArray(features)) {
    const kept = features.slice(0, MAX_FEATURES).filter(isClientField)
    if (kept.length > 0) hello.features = kept
  }
  if (account !== undefined) hello.account = account
  return hello
}

/** A `standby.promote`'s count, or null when the value is not one. */
export function parsePromote(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, received } = value as Record<string, unknown>
  return type === 'standby.promote' && isCount(received) ? received : null
}

function parseResume(value: unknown): ResumeRequest | null {
  if (typeof value !== 'object' || value === null) return null
  const { token, received } = value as Record<string, unknown>
  return typeof token === 'string' && TOKEN.test(token) && isCount(received)
    ? { token, received }
    : null
}

/** The name and model a pairing device sends, or null when they are not there or not valid. */
function parsePairingDevice(value: unknown): Hello['device'] | null {
  if (typeof value !== 'object' || value === null) return null
  const { name, model } = value as Record<string, unknown>
  const kept = normalizeDeviceName(name)
  return kept && isDeviceModel(model) ? { name: kept, model } : null
}

const CLOSING_REASONS: readonly string[] = [
  'update_client',
  'update_host',
  'invalid',
  'removed',
  'rejected',
  'remote_off',
  'stopping',
  'unavailable',
  'busy',
  'cooling_down',
  'other_account',
]

/** A closing as the device reads it, or null when the value is not one. */
export function parseClosing(value: unknown): Closing | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, reason } = value as Record<string, unknown>
  if (type !== 'closing' || !CLOSING_REASONS.includes(reason as string)) return null
  return { type, reason: reason as ClosingReason }
}

const MAX_HOST_FIELD = 256
/** The most addresses a device keeps from one welcome or addresses message. */
export const MAX_WELCOME_ADDRESSES = 64

function isHostField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_HOST_FIELD
}

/** The name a `host.renamed` message gives, or null when it is no name a welcome could carry. */
export function parseHostRenamed(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, name } = value as Record<string, unknown>
  return type === 'host.renamed' && isHostField(name) ? name : null
}

/** The addresses of a welcome or addresses message that are ones, the rest dropped. */
export function parseAddresses(value: unknown): DirectAddress[] {
  if (!Array.isArray(value)) return []
  return value
    .slice(0, MAX_WELCOME_ADDRESSES)
    .map(parseDirectAddress)
    .filter((address): address is DirectAddress => address !== null)
}

/** 解析 welcome 中的 daemon 附带信息；字段不完整或类型非法时忽略以兼容旧版本。 */
function parseWelcomeDaemon(value: unknown): WelcomeDaemon | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { ownRelayOnly, clientInfo } = value as Record<string, unknown>
  if (typeof ownRelayOnly !== 'boolean') return null
  if (typeof clientInfo !== 'object' || clientInfo === null || Array.isArray(clientInfo)) {
    return null
  }
  const info = clientInfo as Record<string, unknown>
  if (info.kind !== 'daemon') return null
  if (typeof info.name !== 'string' || info.name.length === 0 || info.name.length > 100) return null
  if (!isClientField(info.os) || !isClientField(info.arch)) return null
  const version = info.version
  if (version !== null && !isClientField(version)) return null
  const user = info.user
  if (user !== undefined && !isClientField(user)) return null
  return {
    ownRelayOnly,
    clientInfo: {
      kind: 'daemon',
      name: info.name,
      os: info.os,
      arch: info.arch,
      version,
      ...(user !== undefined ? { user } : {}),
    },
  }
}

/**
 * A welcome as the device reads it, with the fields it uses, or null when the value is not one
 * or speaks a version this side does not.
 */
export function parseWelcome(value: unknown): Welcome | null {
  if (typeof value !== 'object' || value === null) return null
  const {
    type,
    protocol,
    host,
    features,
    device,
    terminal,
    addresses,
    relay,
    resume,
    resumed,
    account,
    clientId,
    daemon,
  } = value as Record<string, unknown>
  if (type !== 'welcome' || !isVersion(protocol)) return null
  if (protocol < MIN_PROTOCOL_VERSION || protocol > PROTOCOL_VERSION) return null
  if (typeof host !== 'object' || host === null) return null
  const { name, platform, version, systemName, deviceId } = host as Record<string, unknown>
  if (!isHostField(name) || !isClientField(platform) || !isClientField(version)) return null
  if (typeof device !== 'object' || device === null) return null
  const { id, name: deviceName } = device as Record<string, unknown>
  const kept = normalizeDeviceName(deviceName)
  if (typeof id !== 'string' || !DEVICE_ID.test(id) || !kept) return null
  const welcome: Welcome = {
    type,
    protocol,
    host: {
      name,
      platform: platform as Platform,
      version,
      ...(isHostField(systemName) ? { systemName } : {}),
      ...(typeof deviceId === 'string' && DEVICE_ID.test(deviceId) ? { deviceId } : {}),
    },
    features: Array.isArray(features)
      ? features.filter((feature): feature is string => typeof feature === 'string')
      : [],
    role: 'owner',
    device: { id, name: kept },
    terminal: terminal === true,
    addresses: parseAddresses(addresses),
  }
  const onRelay = parseHostRelay(relay)
  if (onRelay) welcome.relay = onRelay
  // An account that is none reads as no account, as from a host before accounts.
  if (isAccountId(account)) {
    welcome.account = account
    if (isClientId(clientId)) welcome.clientId = clientId
  }
  const parsedDaemon = parseWelcomeDaemon(daemon)
  if (parsedDaemon) welcome.daemon = parsedDaemon
  if (protocol < RESUME_VERSION) return welcome
  if (typeof resume === 'string' && TOKEN.test(resume)) welcome.resume = resume
  const request = (resumed as { request?: unknown } | null | undefined)?.request
  if (isCount(request)) welcome.resumed = { request }
  return welcome
}

/** The newest version both sides speak, or which side has to be updated when there is none. */
export function negotiate(
  theirs: ProtocolRange,
  ours: ProtocolRange = OURS,
): number | 'update_client' | 'update_host' {
  if (theirs.max < ours.min) return 'update_client'
  if (theirs.min > ours.max) return 'update_host'
  return Math.min(theirs.max, ours.max)
}

/** Builds a `PortDevice` capability record from a paired device and its `hello.features` list. */
export function portDeviceFromHello(
  device: Pick<PairedDevice, 'id' | 'name' | 'kind'>,
  features: readonly string[] | undefined,
): PortDevice {
  const has = (feature: string): boolean => features?.includes(feature) === true
  return {
    id: device.id,
    name: device.name,
    ...(device.kind ? { kind: device.kind } : {}),
    ...(has(BROWSER_FEATURE) ? { browser: true as const } : {}),
    ...(has(IMAGE_REFS_FEATURE) ? { imageRefs: true as const } : {}),
    ...(has(PATCH_IMAGE_REFS_FEATURE) ? { patchImageRefs: true as const } : {}),
    ...(has(TOOL_DIGESTS_FEATURE) ? { toolDigests: true as const } : {}),
    ...(has(TOOL_OUTPUT_APPEND_FEATURE) ? { toolOutputAppend: true as const } : {}),
    ...(has(STRUCTURED_DIFF_FEATURE) ? { structuredDiff: true as const } : {}),
    ...(has(PLUGIN_PAGES_FEATURE) ? { pluginPages: true as const } : {}),
    ...(has(PLUGIN_FRAMES_FEATURE) ? { pluginFrames: true as const } : {}),
    ...(has(PLUGIN_AGENTS_FEATURE) ? { pluginAgents: true as const } : {}),
  }
}
