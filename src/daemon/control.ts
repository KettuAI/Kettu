// The control socket: how the CLI reaches the running daemon, which alone writes the host's state.
// It sits in the data folder, which only the user can open, and carries the envelope of the hosts'
// ports, framed as their sockets frame it.

import type { Server } from 'node:net'
import type { CliAgentsSettings } from '@shared/cli-agents'
import {
  CONFIG_SYNC_CORE_DOMAINS,
  CONFIG_SYNC_OPTIONAL_KEYS,
  type ConfigSyncDomainKey,
  type ConfigSyncRecoveryCodeResult,
  type ConfigSyncState,
} from '@shared/config-sync'
import type { DebugStatus } from '@shared/debug'
import {
  EXTERNAL_MCP_PORT_MAX,
  EXTERNAL_MCP_PORT_MIN,
  isValidExternalMcpPort,
  type ExternalMcpSettings,
  type ExternalMcpStatus,
} from '@shared/external-mcp'
import type { BusySession, BusyTerminal, DirectStatus } from '@shared/host-control'
import type { PortChannel } from '@shared/port-channel'
import { isPort, MIN_OWN_PORT, parseDirectAddress } from '@shared/remote/address'
import {
  DEVICE_ID,
  isDeviceField,
  isDeviceModel,
  normalizeDeviceName,
  type NewDevice,
} from '@shared/remote/device'
import type { Platform } from '@shared/platform'
import type { DiscoveredHosts, DiscoveryRequestEvent } from '@shared/remote/discovery'
import {
  parseSshAddress,
  type HostPairingState,
  type HostStatus as RemoteHostStatus,
  type SshAddress,
} from '@shared/remote/hosts'
import { isPairingAttempt, parsePairingLink, type PairingState } from '@shared/remote/pairing'
import { isRelayHostId, isRelayRoutingMode, type RelayRoutingMode } from '@shared/remote/relay'
import {
  parseReportRequest,
  ReportRequestError,
  type ReportBuildResult,
  type ReportRequest,
} from '@shared/report'
import { canonicalIp, checkListen, type DirectListen } from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import type { RelayReport } from '@shared/remote/status'
import type { OwnRelayCheck } from '@shared/remote/own-relay'
import { normalizeCustomProxyUrl, type ProxySettings } from '@shared/settings'
import { connectPort, listenPorts } from '@shared/socket-port'
import { publicKeyBytes } from '../remote-host/devices'
import type { HostState } from './forked-host'
import { validateDaemonCustomProxy } from './proxy'

/** A host that takes ports; the remote host takes devices' connections instead. */
export type HostName = 'agent' | 'terminal'

export interface HostStatus {
  state: HostState
  pid: number | null
  /** How many times the daemon restarted it after it exited. */
  restarts: number
}

/** A paired device, without its key. */
export interface DeviceSummary {
  id: string
  name: string
  kind: string
  platform: string
  /** It has a session open now. */
  connected: boolean
  lastConnectedAt: number | null
  /** Its last connection named another Kettu account than the daemon's, so it cannot connect. */
  otherAccount?: boolean
}

export interface DaemonStatus {
  version: string
  pid: number
  startedAt: number
  /** It got a signal to stop and is stopping its hosts. */
  stopping: boolean
  dataPath: string
  /** It runs as the service `kettu service install` set up, not in someone's terminal. */
  service: boolean
  key: {
    storage: 'file'
    path: string
    /** Whether only the user can read the file; null when it is missing. */
    private: boolean | null
  }
  hosts: Record<HostName | 'remote', HostStatus>
  /** How many devices are connected, or null while remote access is not running. */
  connectedDevices: number | null
  /** Direct connections as the remote host runs them, or null while remote access is not running. */
  direct: DirectStatus | null
  /** This run's inspectors and their file in a debug run; null or absent, from older daemons, else. */
  debug?: { inspectors: DebugStatus['inspectors']; file: string | null } | null
  /** The Kettu relay, as Settings shows it; absent from older daemons. */
  relay?: RelayReport
  /** Whether paired web clients may manage this daemon's relays, discovery, and device pairing. */
  webRemoteAdmin?: boolean
  /** 已配对出向远端主机统计（总数与在线数）；旧版 daemon 缺省。 */
  remoteHosts?: { total: number; online: number }
  /** Present when the configured proxy could not be applied and the daemon connects directly. */
  proxyWarning?: string
  /** Present when settings.json could not be read or cannot be saved on this daemon. */
  settingsWarning?: string
}

/** Direct connections: what the settings ask for and what the remote host makes of them. */
export interface DirectReport {
  /** The port the settings name, picked at random on the first run. */
  port: number | null
  /** Whether the cleartext HTTP web client is enabled on the direct port. */
  web?: boolean
  /** The owner's own addresses, which devices try first. */
  own: DirectAddress[]
  /** What the owner picked to listen on, or null for every address; absent from older daemons. */
  listen?: DirectListen
  /** True when an invalid `KETTU_DIRECT_LISTEN` keeps direct connections closed for this run. */
  listenEnvInvalid?: boolean
  /** As the remote host runs them, or null while remote access is not running. */
  status: DirectStatus | null
}

/** What the app says when an address of the owner's own is not one. */
export const ADDRESS_PROBLEM =
  'Not an address: enter only a host name or IP address and a port, such as ' +
  'frp.example.com:60021, without https://'

/** What the app says when a port is not one the owner may pick. */
export const PORT_PROBLEM = `Use a port from ${MIN_OWN_PORT} to 65535`

/** What the CLI says when what to listen on is not named as it should be. */
export const LISTEN_PROBLEM =
  'Name all, or interfaces and IP addresses to listen on, such as tailscale0, eth0/ipv4 or ' +
  '100.64.0.1; never 0.0.0.0 or ::'

/** What the app says when an address to add is one no device can reach. */
export const OWN_ADDRESS_PROBLEM =
  'Not reachable from another device: never 0.0.0.0 or ::, never a loopback address ' +
  'such as 127.0.0.1, ::1 or localhost, and no link-local address (fe80::…) without a zone'

/** 运行中守护进程上报的受重启影响工作快照（供 `kettu restart` / `kettu update` 检测使用）。 */
export interface DaemonBusyWorkReport {
  sessions: BusySession[]
  terminals: BusyTerminal[]
  /** Linux systemd `kettu.service`（KillMode=mixed）环境下为 true。 */
  systemdCgroupKill: boolean
  /** agent-host 活跃会话探测是否完整确认（超时或过渡态时为 false）。 */
  sessionsCovered?: boolean
  /** terminal-host 活跃终端探测是否完整确认（超时或过渡态时为 false）。 */
  terminalsCovered?: boolean
}

export interface ControlCalls {
  status: { params: undefined; result: DaemonStatus }
  /** 查询当前活跃会话、活跃内置终端与残留服务 cgroup 后台进程，供重启前确认使用。 */
  'busy.get': { params: { excludePids?: number[] } | undefined; result: DaemonBusyWorkReport }
  /** A host's socket, for a port of its own; the terminal host starts on the first ask. */
  'host.socket': { params: { host: HostName }; result: { path: string } }
  'devices.list': { params: undefined; result: DeviceSummary[] }
  'devices.remove': { params: { id: string }; result: null }
  /**
   * The request of a device of the account that waits now, if any; `added` once the owner said
   * add and only its device's confirmation is left.
   */
  'requests.get': {
    params: undefined
    result: { event: DiscoveryRequestEvent; added: boolean; addedName?: string } | null
  }
  /**
   * Subscribes this connection to live account discovery requests, returning any pending request
   * now so the CLI never misses one that arrived before subscribing.
   */
  'requests.subscribe': {
    params: undefined
    result: { event: DiscoveryRequestEvent; added: boolean; addedName?: string } | null
  }
  /** Answers it; `gone` when it was answered elsewhere first, or ended. */
  'requests.answer': {
    params: { requestId: number; add: boolean; name: string }
    result: 'gone' | null
  }
  /**
   * Opens a pairing code for this connection, voiding any other. Its progress comes as `pairing`
   * events on the connection, and the code is void once the connection closes.
   */
  'pair.open': { params: undefined; result: { codeId: number } }
  /** Adds the device this connection's code was asked about, under `name`, or rejects it. */
  'pair.answer': {
    params: { codeId: number; add: boolean; name: string; attempt?: string }
    result: null
  }
  'direct.get': { params: undefined; result: DirectReport }
  /**
   * Listens on another port, or tries the same one again after it could not be opened; settles
   * with what came of it.
   */
  'direct.port': { params: { port: number }; result: DirectReport }
  /** Adds an address of the owner's own, which devices online get at once. */
  'direct.add': { params: DirectAddress; result: DirectReport }
  'direct.remove': { params: DirectAddress; result: DirectReport }
  /** Listens on every address, or only on the interfaces and addresses named. */
  'direct.listen': { params: { listen: DirectListen }; result: DirectReport }
  /** Enables or disables the cleartext LAN HTTP web client on the direct port. */
  'direct.web': { params: { enabled: boolean }; result: DirectReport }
  /** Whether paired web clients may manage relays, discovery, and device pairing on this host. */
  'web-admin.get': { params: undefined; result: WebAdminReport }
  /** Enables or disables paired web client management of relays, discovery, and device pairing. */
  'web-admin.set': { params: { enabled: boolean }; result: WebAdminReport }
  /** Whether devices may use this computer's terminal. */
  'terminal.get': { params: undefined; result: TerminalReport }
  /** Kept from when devices had to be allowed the terminal; anything but allowing it is refused. */
  'terminal.set': { params: { allowed: boolean }; result: TerminalReport }
  /** The relay devices reach this computer through, as Settings shows it. */
  'relay.get': { params: undefined; result: RelayReport }
  /** Checks the owner's own relay from the link it printed, and uses it once the check passed. */
  'relay.use': { params: { link: string }; result: OwnRelayCheck }
  /** Checks and adds a self-hosted relay entry (with optional display name). */
  'relay.add': { params: { link: string; name?: string }; result: OwnRelayCheck }
  /** Removes a saved self-hosted relay by ID or URL and purges its stored access key. */
  'relay.remove': { params: { target: string }; result: RelayReport }
  /** Enables or disables a relay pool (`official`, `community`) or a self-hosted relay (by ID or URL). */
  'relay.toggle': { params: { target: string; enabled: boolean }; result: RelayReport }
  /** Reorders the host's relay priority slots (`official`, `community`, `own:<id>`, id, or URL). */
  'relay.order': { params: { targets: string[] }; result: RelayReport }
  /** Switches the host's routing mode (`priority` or `auto`). */
  'relay.mode': { params: { mode: RelayRoutingMode }; result: RelayReport }
  /** Enables or disables the official Kettu relay and/or the owner's own relay. */
  'relay.set': {
    params: { choice?: 'kettu' | 'off'; official?: boolean; own?: boolean }
    result: RelayReport
  }
  /**
   * What a computer adding this one over SSH connects with, after adding its `device`, whose key
   * came over the login, as a device of the owner's.
   */
  'ssh.setup': { params: { device: NewDevice | null }; result: SshSetup }
  /** A problem report's bundle, written into the data folder for the CLI to move. */
  'report.build': { params: { request: ReportRequest }; result: ReportBuildResult }
  /** Turns the detailed records on for 24 hours, or off; when they end, or null. */
  'verbose.set': { params: { on: boolean }; result: { until: number | null } }
  /** Turns local-only performance logs on (default 30 min, max 24h) or off; no prompts/code. */
  'perf.set': {
    params: { on: boolean; minutes?: number }
    result: { on: boolean; until: number | null; keptByDebugOrVerbose: boolean }
  }
  /** Reads the account file again, as after `kettu login` or `kettu logout` changed it. */
  'account.reload': { params: undefined; result: null }
  /** 列出本 daemon 已配对的所有出向远端主机及其连接状态。 */
  'hosts.list': { params: undefined; result: RemoteHostStatus[] }
  /** 查询同 Kettu 账号下可配对的在线主机列表。 */
  'hosts.discover': { params: undefined; result: DiscoveredHosts }
  /** 通过配对链接添加远端主机；进度通过 `host-pairing` 事件流式推送。 */
  'hosts.pair': { params: { link: string }; result: { pairId: number } }
  /** 通过同账号发现的 relayId 配对远端主机；进度通过 `host-pairing` 事件流式推送。 */
  'hosts.pairDiscovered': { params: { relayId: string }; result: { pairId: number } }
  /** 通过 SSH 添加远端主机；进度通过 `host-pairing` 事件流式推送。 */
  'hosts.addSsh': { params: { address: SshAddress }; result: { pairId: number } }
  /** 确认或否认发现配对的 6 位核对码，reverse 为 true 时同步请求双向互加。 */
  'hosts.pairMatch': {
    params: { pairId: number; match: boolean; reverse?: boolean }
    result: null
  }
  /** 移除指定已配对的出向远端主机并断开连接。 */
  'hosts.remove': { params: { id: string }; result: null }
  /** 查询对外开放 Kettu 内置 MCP 的实时状态与接入信息。 */
  'mcp.external.get': { params: undefined; result: ExternalMcpStatus }
  /** 修改对外开放 Kettu 内置 MCP 开关、HTTP 开关或端口，并返回落稳后的最新状态。 */
  'mcp.external.set': { params: Partial<ExternalMcpSettings>; result: ExternalMcpStatus }
  /** 轮换对外开放 Kettu 内置 MCP 本地 HTTP 端点的 Bearer Token。 */
  'mcp.external.rotateToken': { params: undefined; result: ExternalMcpStatus }
  /** Read local `kettu agents` CLI opt-in state. */
  'agents.cli.get': { params: undefined; result: CliAgentsSettings }
  /** Enable or disable local `kettu agents` CLI control on this daemon. */
  'agents.cli.set': { params: { enabled: boolean }; result: CliAgentsSettings }
  /** 查询本 daemon 的 E2EE 配置云同步实时状态。 */
  'sync.status': { params: undefined; result: ConfigSyncState }
  /** 生成全新 256-bit E2EE 同步主密钥并完成首次同步，返回一次性恢复码。 */
  'sync.init': {
    params: undefined
    result: { state: ConfigSyncState; recovery: ConfigSyncRecoveryCodeResult }
  }
  /** 使用已有恢复码还原同步主密钥并拉取远端密文配置。 */
  'sync.restore': { params: { recoveryCode: string }; result: ConfigSyncState }
  /** 向在线已配对主机经 Noise 通道请求转交 E2EE 同步主密钥。 */
  'sync.handoff': { params: { targetHostId?: string } | undefined; result: ConfigSyncState }
  /** 立即执行一轮双向 E2EE 配置同步。 */
  'sync.now': { params: { acceptGenerationReset?: boolean } | undefined; result: ConfigSyncState }
  /** 开启或暂停本 daemon 的 E2EE 配置云同步。 */
  'sync.setEnabled': { params: { enabled: boolean }; result: ConfigSyncState }
  /** 切换指定核心域或可选扩展域的同步开关。 */
  'sync.setDomain': {
    params: { domain: ConfigSyncDomainKey; enabled: boolean }
    result: ConfigSyncState
  }
  /** 切换 E2EE 密文存储后端（kettu-cloud / own-relay / plugin:*）。 */
  'sync.setBackend': { params: { backendId: string }; result: ConfigSyncState }
  /** 切换已配对设备高信任自动转交同步主密钥策略。 */
  'sync.setAutoTrustHandoff': { params: { enabled: boolean }; result: ConfigSyncState }
  /** 切换新机可执行资产可选 S6 审批门禁策略。 */
  'sync.setRequireExecutableGate': { params: { enabled: boolean }; result: ConfigSyncState }
  /** 重置云端 E2EE 加密库并递增代次。 */
  'sync.reset': { params: undefined; result: ConfigSyncState }
  /** Reads the daemon's current proxy configuration and effective runtime proxy state. */
  'proxy.get': { params: undefined; result: ProxyReport }
  /** Updates the daemon's proxy configuration in settings.json and applies it live. */
  'proxy.set': { params: { proxy: ProxySettings }; result: ProxyReport }
}

export interface ProxyReport {
  mode: ProxySettings['mode']
  /** Configured custom proxy URL with credentials redacted, or null when not in custom mode. */
  url: string | null
  /** Configured user bypass list (`proxy.noProxy`), or empty string when not in custom mode. */
  noProxy: string
  /** Effective proxy URL after applying mode & environment (credentials redacted), or null for direct. */
  effectiveUrl: string | null
  /** Effective `NO_PROXY` value including loopback and auto-bypassed ownRelay host, or null if no proxy active. */
  effectiveNoProxy: string | null
  /** Hostname/IP of the primary active self-hosted relay automatically added to `NO_PROXY`, or null if none. */
  ownRelayHost: string | null
  /** All active self-hosted relay hostnames/IPs automatically added to `NO_PROXY`. */
  ownRelayHosts?: string[]
  /** True when served by a live running daemon; false when read/written offline. */
  live: boolean
  /** Warning about settings.json state (for example unread or newer version). */
  warning?: string
  /** True when the reported proxy is a fallback rather than the persisted configuration. */
  fallback?: boolean
  /** True when the configured proxy is not active and the daemon connects directly instead. */
  inactiveDirect?: boolean
  /** Credential-redacted reason why the configured proxy is not active. */
  inactiveReason?: string
}

/** Why the terminal is not turned off, and what takes a device's access away instead. */
export const TERMINAL_STAYS_ON =
  'The terminal cannot be turned off for paired devices, so nothing was changed. To take access\n' +
  'away from a device, find its id with kettu devices and run kettu devices remove <id>.'

export interface TerminalReport {
  allowed: boolean
}

export interface WebAdminReport {
  enabled: boolean
}

/** What a computer adding this one over SSH connects with. */
export interface SshSetup {
  /** The host's X25519 public key, in base64, which the channel's handshake is made to. */
  publicKey: string
  name: string
  platform: Platform
  version: string
  /** The port it takes channels from SSH on, on 127.0.0.1 alone. */
  port: number
  /** Whether the daemon runs under its installed service, not in the foreground. */
  service?: boolean
}

/** What the daemon tells a connection unasked. */
export type ControlEvent =
  | { type: 'pairing'; codeId: number; pairing: PairingState }
  | { type: 'host-pairing'; pairId: number; pairing: HostPairingState }
  | { type: 'discovery'; event: DiscoveryRequestEvent }

/** One client's connection, as a handler sees it. */
export interface ControlConnection {
  notify(event: ControlEvent): void
  /** Runs once the client is gone. */
  onClose(listener: () => void): void
}

export type ControlMethod = keyof ControlCalls
type Params<M extends ControlMethod> = ControlCalls[M]['params']
type Result<M extends ControlMethod> = ControlCalls[M]['result']

export type ControlErrorCode =
  'unknown_method' | 'invalid_params' | 'not_found' | 'unavailable' | 'internal'

export class ControlError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ControlError'
  }
}

/** No daemon listens on the control socket. */
export class NotRunning extends Error {
  constructor() {
    super('The daemon is not running')
    this.name = 'NotRunning'
  }
}

/** The daemon took the connection, then dropped it without an answer, as one that is closing does. */
export class ConnectionLost extends Error {
  constructor() {
    super('The daemon closed the connection before it answered')
    this.name = 'ConnectionLost'
  }
}

type Request = { type: 'request'; id: number; method: string; params: unknown }
type Reply =
  | { type: 'response'; id: number; result: unknown }
  | { type: 'error'; id: number; error: { code: ControlErrorCode; message: string } }
  | { type: 'event'; event: ControlEvent }

export type ControlHandlers = {
  [M in ControlMethod]: (params: Params<M>, connection: ControlConnection) => Promise<Result<M>>
}

const CLOSE_WAIT_MS = 2000

function none(raw: unknown): undefined {
  if (raw !== undefined && raw !== null) throw new ControlError('invalid_params', 'Takes no params')
  return undefined
}

function record(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ControlError('invalid_params', 'Params must be an object')
  }
  return raw as Record<string, unknown>
}

function address(raw: unknown): DirectAddress {
  const parsed = parseDirectAddress(record(raw))
  if (!parsed) throw new ControlError('invalid_params', ADDRESS_PROBLEM)
  return parsed
}

/** Whether the host of an address to add is one no other device can reach. */
function unreachableHost(host: string): boolean {
  const lower = host.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true
  if (lower.includes(':')) {
    const ip = canonicalIp(lower) ?? lower
    if (ip === '::' || ip === '::1') return true
    const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(ip)
    if (mapped) {
      const hi = Number.parseInt(mapped[1]!, 16)
      return (hi & 0xff00) === 0 || (hi & 0xff00) === 0x7f00 || hi === 0xa9fe
    }
    const head = ip.startsWith('::') ? 0 : Number.parseInt(ip.split(':')[0]!, 16)
    return Number.isNaN(head) ? false : (head & 0xffc0) === 0xfe80
  }
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false
  const [a, b] = parts as [number, number, number, number]
  return a === 0 || a === 127 || (a === 169 && b === 254)
}

function ownAddress(raw: unknown): DirectAddress {
  const parsed = address(raw)
  if (unreachableHost(parsed.host)) throw new ControlError('invalid_params', OWN_ADDRESS_PROBLEM)
  return parsed
}

function newDevice(raw: unknown): NewDevice {
  const { publicKey, name, kind, platform, model } = record(raw)
  if (typeof publicKey !== 'string' || !publicKeyBytes(publicKey)) {
    throw new ControlError('invalid_params', "A device's key is 32 bytes in base64")
  }
  const kept = normalizeDeviceName(name)
  if (kept === null) throw new ControlError('invalid_params', 'The name must not be empty')
  if (!isDeviceField(kind) || !isDeviceField(platform) || !isDeviceModel(model)) {
    throw new ControlError('invalid_params', "The device's kind, platform or model is not one")
  }
  return { publicKey, name: kept, kind, platform, model }
}

const validators: { [M in ControlMethod]: (raw: unknown) => Params<M> } = {
  status: none,
  'busy.get': (raw) => {
    if (raw === undefined || raw === null) return undefined
    const { excludePids } = record(raw)
    if (excludePids === undefined) return {}
    if (
      !Array.isArray(excludePids) ||
      excludePids.length > 32 ||
      !excludePids.every((pid) => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0)
    ) {
      throw new ControlError('invalid_params', 'excludePids must be an array of positive integers')
    }
    return { excludePids }
  },
  'host.socket': (raw) => {
    const { host } = record(raw)
    if (host !== 'agent' && host !== 'terminal') {
      throw new ControlError('invalid_params', 'host must be agent or terminal')
    }
    return { host }
  },
  'devices.list': none,
  'devices.remove': (raw) => {
    const { id } = record(raw)
    if (typeof id !== 'string' || !DEVICE_ID.test(id)) {
      throw new ControlError('invalid_params', "A device's id is 32 hexadecimal digits")
    }
    return { id }
  },
  'requests.get': none,
  'requests.subscribe': none,
  'requests.answer': (raw) => {
    const { requestId, add, name } = record(raw)
    if (!Number.isSafeInteger(requestId)) {
      throw new ControlError('invalid_params', 'requestId must be an integer')
    }
    if (typeof add !== 'boolean') throw new ControlError('invalid_params', 'add must be a boolean')
    const kept = add ? normalizeDeviceName(name) : ''
    if (kept === null) throw new ControlError('invalid_params', 'The name must not be empty')
    return { requestId: requestId as number, add, name: kept }
  },
  'pair.open': none,
  'pair.answer': (raw) => {
    const { codeId, add, name, attempt } = record(raw)
    if (!Number.isSafeInteger(codeId)) {
      throw new ControlError('invalid_params', 'codeId must be an integer')
    }
    if (typeof add !== 'boolean') throw new ControlError('invalid_params', 'add must be a boolean')
    if (attempt !== undefined && !isPairingAttempt(attempt)) {
      throw new ControlError('invalid_params', 'attempt must be a valid pairing attempt id')
    }
    const kept = add ? normalizeDeviceName(name) : ''
    if (kept === null) throw new ControlError('invalid_params', 'The name must not be empty')
    return {
      codeId: codeId as number,
      add,
      name: kept,
      ...(attempt !== undefined ? { attempt } : {}),
    }
  },
  'direct.get': none,
  'direct.port': (raw) => {
    const { port } = record(raw)
    if (!isPort(port) || port < MIN_OWN_PORT) throw new ControlError('invalid_params', PORT_PROBLEM)
    return { port }
  },
  'direct.add': ownAddress,
  'direct.remove': address,
  'direct.listen': (raw) => {
    const listen = checkListen(record(raw).listen)
    if (typeof listen === 'string') throw new ControlError('invalid_params', `listen ${listen}`)
    return { listen }
  },
  'direct.web': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { enabled }
  },
  'web-admin.get': none,
  'web-admin.set': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { enabled }
  },
  'terminal.get': none,
  'relay.get': none,
  'relay.use': (raw) => {
    const { link } = record(raw)
    if (typeof link !== 'string' || link.length > 2048) {
      throw new ControlError('invalid_params', 'link must be the link the relay printed')
    }
    return { link }
  },
  'relay.add': (raw) => {
    const { link, name } = record(raw)
    if (typeof link !== 'string' || link.length > 2048) {
      throw new ControlError('invalid_params', 'link must be the link the relay printed')
    }
    if (name !== undefined && (typeof name !== 'string' || name.length > 128)) {
      throw new ControlError('invalid_params', 'name must be a short string')
    }
    return { link, ...(name !== undefined ? { name } : {}) }
  },
  'relay.remove': (raw) => {
    const { target } = record(raw)
    if (typeof target !== 'string' || target.trim().length === 0 || target.length > 2048) {
      throw new ControlError('invalid_params', 'target must be a relay id or URL')
    }
    return { target: target.trim() }
  },
  'relay.toggle': (raw) => {
    const { target, enabled } = record(raw)
    if (typeof target !== 'string' || target.trim().length === 0 || target.length > 2048) {
      throw new ControlError('invalid_params', 'target must be a relay name, id, or URL')
    }
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { target: target.trim(), enabled }
  },
  'relay.order': (raw) => {
    const { targets } = record(raw)
    if (
      !Array.isArray(targets) ||
      targets.length === 0 ||
      targets.length > 32 ||
      !targets.every((t) => typeof t === 'string' && t.trim().length > 0 && t.length <= 2048)
    ) {
      throw new ControlError('invalid_params', 'targets must be a non-empty list of relay slots')
    }
    return { targets: targets.map((t) => t.trim()) }
  },
  'relay.mode': (raw) => {
    const { mode } = record(raw)
    if (!isRelayRoutingMode(mode)) {
      throw new ControlError('invalid_params', 'mode must be priority or auto')
    }
    return { mode }
  },
  'relay.set': (raw) => {
    const { choice, official, own } = record(raw)
    if (choice !== undefined && choice !== 'kettu' && choice !== 'off') {
      throw new ControlError('invalid_params', 'choice must be kettu or off')
    }
    if (official !== undefined && typeof official !== 'boolean') {
      throw new ControlError('invalid_params', 'official must be a boolean')
    }
    if (own !== undefined && typeof own !== 'boolean') {
      throw new ControlError('invalid_params', 'own must be a boolean')
    }
    if (choice === undefined && official === undefined && own === undefined) {
      throw new ControlError('invalid_params', 'Name official, own or choice')
    }
    return {
      ...(choice !== undefined ? { choice } : {}),
      ...(official !== undefined ? { official } : {}),
      ...(own !== undefined ? { own } : {}),
    }
  },
  'account.reload': none,
  'terminal.set': (raw) => {
    const { allowed } = record(raw)
    if (typeof allowed !== 'boolean') {
      throw new ControlError('invalid_params', 'allowed must be a boolean')
    }
    if (!allowed) throw new ControlError('invalid_params', TERMINAL_STAYS_ON)
    return { allowed }
  },
  'ssh.setup': (raw) => {
    const { device } = record(raw)
    return { device: device === undefined || device === null ? null : newDevice(device) }
  },
  'report.build': (raw) => {
    try {
      return { request: parseReportRequest(record(raw).request) }
    } catch (error) {
      if (error instanceof ReportRequestError) {
        throw new ControlError('invalid_params', error.message)
      }
      throw error
    }
  },
  'verbose.set': (raw) => {
    const { on } = record(raw)
    if (typeof on !== 'boolean') throw new ControlError('invalid_params', 'on must be a boolean')
    return { on }
  },
  'perf.set': (raw) => {
    const { on, minutes } = record(raw)
    if (typeof on !== 'boolean') throw new ControlError('invalid_params', 'on must be a boolean')
    if (minutes !== undefined) {
      if (
        typeof minutes !== 'number' ||
        !Number.isInteger(minutes) ||
        minutes < 1 ||
        minutes > 1440
      ) {
        throw new ControlError('invalid_params', 'minutes must be an integer from 1 to 1440')
      }
    }
    return { on, ...(minutes !== undefined ? { minutes } : {}) }
  },
  'hosts.list': none,
  'hosts.discover': none,
  'hosts.pair': (raw) => {
    const { link } = record(raw)
    if (typeof link !== 'string' || link.length > 4096 || !parsePairingLink(link.trim())) {
      throw new ControlError('invalid_params', 'That is not a valid Kettu pairing link')
    }
    return { link: link.trim() }
  },
  'hosts.pairDiscovered': (raw) => {
    const { relayId } = record(raw)
    if (!isRelayHostId(relayId)) {
      throw new ControlError('invalid_params', 'That is not a valid relay host id')
    }
    return { relayId }
  },
  'hosts.addSsh': (raw) => {
    const address = parseSshAddress(record(raw).address)
    if (!address) {
      throw new ControlError('invalid_params', 'That is not a valid SSH address')
    }
    return { address }
  },
  'hosts.pairMatch': (raw) => {
    const { pairId, match, reverse } = record(raw)
    if (!Number.isSafeInteger(pairId)) {
      throw new ControlError('invalid_params', 'pairId must be an integer')
    }
    if (typeof match !== 'boolean') {
      throw new ControlError('invalid_params', 'match must be a boolean')
    }
    if (reverse !== undefined && typeof reverse !== 'boolean') {
      throw new ControlError('invalid_params', 'reverse must be a boolean')
    }
    return { pairId: pairId as number, match, ...(reverse ? { reverse: true } : {}) }
  },
  'hosts.remove': (raw) => {
    const { id } = record(raw)
    if (typeof id !== 'string' || !DEVICE_ID.test(id)) {
      throw new ControlError('invalid_params', "A host's id is 32 hexadecimal digits")
    }
    return { id }
  },
  'mcp.external.get': none,
  'mcp.external.set': (raw) => {
    const o = record(raw)
    const unknown = Object.keys(o).find(
      (key) => key !== 'enabled' && key !== 'httpEnabled' && key !== 'port',
    )
    if (unknown) throw new ControlError('invalid_params', `Unknown mcp option "${unknown}"`)
    const patch: Partial<ExternalMcpSettings> = {}
    if (o.enabled !== undefined) {
      if (typeof o.enabled !== 'boolean') {
        throw new ControlError('invalid_params', 'enabled must be a boolean')
      }
      patch.enabled = o.enabled
    }
    if (o.httpEnabled !== undefined) {
      if (typeof o.httpEnabled !== 'boolean') {
        throw new ControlError('invalid_params', 'httpEnabled must be a boolean')
      }
      patch.httpEnabled = o.httpEnabled
    }
    if (o.port !== undefined) {
      if (!isValidExternalMcpPort(o.port)) {
        throw new ControlError(
          'invalid_params',
          `port must be 0 (auto) or an integer from ${EXTERNAL_MCP_PORT_MIN} to ${EXTERNAL_MCP_PORT_MAX}`,
        )
      }
      patch.port = o.port
    }
    return patch
  },
  'mcp.external.rotateToken': none,
  'agents.cli.get': none,
  'agents.cli.set': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be true or false')
    }
    return { enabled }
  },
  'sync.status': none,
  'sync.init': none,
  'sync.restore': (raw) => {
    const { recoveryCode } = record(raw)
    if (
      typeof recoveryCode !== 'string' ||
      recoveryCode.trim().length === 0 ||
      recoveryCode.length > 512
    ) {
      throw new ControlError('invalid_params', 'recoveryCode must be a non-empty string')
    }
    return { recoveryCode: recoveryCode.trim() }
  },
  'sync.handoff': (raw) => {
    if (raw === undefined || raw === null) return undefined
    const { targetHostId } = record(raw)
    if (targetHostId === undefined) return {}
    if (
      typeof targetHostId !== 'string' ||
      targetHostId.trim().length === 0 ||
      targetHostId.length > 128
    ) {
      throw new ControlError('invalid_params', 'targetHostId must be a non-empty string')
    }
    return { targetHostId: targetHostId.trim() }
  },
  'sync.now': (raw) => {
    if (raw === undefined || raw === null) return undefined
    const { acceptGenerationReset } = record(raw)
    if (acceptGenerationReset === undefined) return {}
    if (typeof acceptGenerationReset !== 'boolean') {
      throw new ControlError('invalid_params', 'acceptGenerationReset must be a boolean')
    }
    return { acceptGenerationReset }
  },
  'sync.setEnabled': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { enabled }
  },
  'sync.setDomain': (raw) => {
    const { domain, enabled } = record(raw)
    const valid =
      typeof domain === 'string' &&
      ((CONFIG_SYNC_CORE_DOMAINS as readonly string[]).includes(domain) ||
        (CONFIG_SYNC_OPTIONAL_KEYS as readonly string[]).includes(domain))
    if (!valid) {
      throw new ControlError('invalid_params', `Unknown sync domain "${String(domain)}"`)
    }
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { domain: domain as ConfigSyncDomainKey, enabled }
  },
  'sync.setBackend': (raw) => {
    const { backendId } = record(raw)
    if (typeof backendId !== 'string' || backendId.trim().length === 0 || backendId.length > 128) {
      throw new ControlError('invalid_params', 'backendId must be a non-empty string')
    }
    return { backendId: backendId.trim() }
  },
  'sync.setAutoTrustHandoff': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { enabled }
  },
  'sync.setRequireExecutableGate': (raw) => {
    const { enabled } = record(raw)
    if (typeof enabled !== 'boolean') {
      throw new ControlError('invalid_params', 'enabled must be a boolean')
    }
    return { enabled }
  },
  'sync.reset': none,
  'proxy.get': none,
  'proxy.set': (raw) => {
    const { proxy } = record(raw)
    if (typeof proxy !== 'object' || proxy === null || Array.isArray(proxy)) {
      throw new ControlError('invalid_params', 'proxy must be an object')
    }
    const value = proxy as Record<string, unknown>
    if (value.mode === 'environment' || value.mode === 'off') {
      const extra = Object.keys(value).find((key) => key !== 'mode')
      if (extra) throw new ControlError('invalid_params', `Unknown proxy field "${extra}"`)
      return { proxy: { mode: value.mode } }
    }
    if (value.mode !== 'custom') {
      throw new ControlError('invalid_params', 'proxy.mode must be environment, custom, or off')
    }
    const extra = Object.keys(value).find(
      (key) => !['mode', 'url', 'noProxy', 'applyToBrowser'].includes(key),
    )
    if (extra) throw new ControlError('invalid_params', `Unknown proxy field "${extra}"`)
    if (typeof value.url !== 'string' || value.url.length > 2048) {
      throw new ControlError(
        'invalid_params',
        'proxy.url must be a string of at most 2048 characters',
      )
    }
    const problem = validateDaemonCustomProxy({ mode: 'custom', url: value.url, noProxy: '' })
    if (problem !== null) {
      throw new ControlError('invalid_params', problem)
    }
    if (typeof value.noProxy !== 'string' || value.noProxy.length > 4096) {
      throw new ControlError(
        'invalid_params',
        'proxy.noProxy must be a string of at most 4096 characters',
      )
    }
    if (value.applyToBrowser !== undefined && typeof value.applyToBrowser !== 'boolean') {
      throw new ControlError('invalid_params', 'proxy.applyToBrowser must be a boolean')
    }
    return {
      proxy: {
        mode: 'custom',
        url: normalizeCustomProxyUrl(value.url),
        noProxy: value.noProxy.trim(),
        ...(value.applyToBrowser ? { applyToBrowser: true } : {}),
      },
    }
  },
}

export interface ControlServer {
  /** Stops listening and ends every connection. */
  close(): Promise<void>
}

/** Serves the CLI's requests on `socketPath` until it is closed. */
export async function serveControl(
  socketPath: string,
  handlers: ControlHandlers,
  warn: (message: string) => void,
): Promise<ControlServer> {
  const ports = new Set<PortChannel>()
  const server: Server = await listenPorts(socketPath, (port) => {
    ports.add(port)
    port.onClose(() => ports.delete(port))
    const connection: ControlConnection = {
      notify: (event) => port.send({ type: 'event', event } satisfies Reply),
      onClose: (listener) => port.onClose(listener),
    }
    port.onMessage((data) => void answer(port, connection, data))
  })
  return {
    close: () =>
      new Promise((resolve) => {
        // A client that keeps its end open cannot hold the daemon up.
        const timer = setTimeout(resolve, CLOSE_WAIT_MS)
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
        for (const port of ports) port.close()
      }),
  }

  async function answer(
    port: PortChannel,
    connection: ControlConnection,
    data: unknown,
  ): Promise<void> {
    const request = data as Request
    if (
      typeof request !== 'object' ||
      request === null ||
      request.type !== 'request' ||
      !Number.isSafeInteger(request.id)
    ) {
      warn('Ignored a malformed control message')
      return
    }
    const method = request.method as ControlMethod
    let reply: Reply
    try {
      if (typeof method !== 'string' || !Object.hasOwn(validators, method)) {
        throw new ControlError('unknown_method', `Unknown method "${String(method)}"`)
      }
      const params = validators[method](request.params)
      const handler = handlers[method] as (
        params: unknown,
        connection: ControlConnection,
      ) => Promise<unknown>
      const result = await handler(params, connection)
      reply = { type: 'response', id: request.id, result: result ?? null }
    } catch (error) {
      const known = error instanceof ControlError
      if (!known) warn(`Control request ${String(method)} failed: ${(error as Error)?.stack}`)
      reply = {
        type: 'error',
        id: request.id,
        error: known
          ? { code: error.code, message: error.message }
          : { code: 'internal', message: 'The daemon could not answer' },
      }
    }
    port.send(reply)
  }
}

/** A connection to the running daemon, for several requests and the events between them. */
export interface ControlClient {
  call<M extends ControlMethod>(
    method: M,
    params: Params<M>,
    timeoutMs?: number,
  ): Promise<Result<M>>
  onEvent(listener: (event: ControlEvent) => void): void
  /** Runs once the connection is gone, closed by either end. */
  onClose(listener: () => void): void
  close(): void
}

/** Connects to the running daemon; throws `NotRunning` when nothing listens. */
export async function connectControl(socketPath: string): Promise<ControlClient> {
  let port: PortChannel
  try {
    port = await connectPort(socketPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // macOS/BSD returns ENOTSOCK when a stray non-socket entry occupies a Unix socket path
    // (Linux returns ECONNREFUSED); either way, no daemon is listening there.
    if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ENOTSOCK') {
      throw new NotRunning()
    }
    throw error
  }
  const pending = new Map<number, (reply: Reply | null) => void>()
  const eventListeners: ((event: ControlEvent) => void)[] = []
  let nextId = 1
  let closed = false
  port.onClose(() => {
    closed = true
    for (const settle of [...pending.values()]) settle(null)
  })
  port.onMessage((data) => {
    const reply = data as Reply
    if (reply?.type === 'event') {
      for (const listener of eventListeners) listener(reply.event)
    } else if (reply && pending.has(reply.id)) {
      pending.get(reply.id)!(reply)
    }
  })
  return {
    call: (method, params, timeoutMs = 30_000) =>
      new Promise((resolve, reject) => {
        const id = nextId++
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`The daemon did not answer within ${timeoutMs / 1000} s`))
        }, timeoutMs)
        pending.set(id, (reply) => {
          clearTimeout(timer)
          pending.delete(id)
          if (!reply) reject(new ConnectionLost())
          else if (reply.type === 'response') resolve(reply.result as Result<typeof method>)
          else if (reply.type === 'error') {
            reject(new ControlError(reply.error.code, reply.error.message))
          }
        })
        if (closed) pending.get(id)!(null)
        else port.send({ type: 'request', id, method, params } satisfies Request)
      }),
    onEvent: (listener) => void eventListeners.push(listener),
    onClose: (listener) => port.onClose(listener),
    close: () => port.close(),
  }
}

/** One request to the running daemon; throws `NotRunning` when nothing listens. */
export async function callControl<M extends ControlMethod>(
  socketPath: string,
  method: M,
  params: Params<M>,
  timeoutMs = 30_000,
): Promise<Result<M>> {
  const client = await connectControl(socketPath)
  try {
    return await client.call(method, params, timeoutMs)
  } finally {
    client.close()
  }
}
