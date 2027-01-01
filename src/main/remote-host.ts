// Main's side of the remote host: it runs while remote access is on, while this computer knows
// another host or while Add host pairs with one. It gets each device's session a port to the
// agent host, takes each other host's session on a port of its own, and relays a pairing's
// progress to whoever opened Add device or Add host.

import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { join, win32 } from 'node:path'
import { BrowserWindow, MessageChannelMain, type MessagePortMain, type WebContents } from 'electron'
import type { DaemonDelegationMode } from '@shared/account-api'
import type {
  AdminAnswer,
  DelegateDaemonAnswer,
  HostToMain,
  MainToRemoteHost,
  RemoteHostStatus,
  RemoteHostStopReason,
  RemoteHostToMain,
  RemoteSyncHandoffConfirmPrompt,
  RemoteSyncHandoffResult,
  RemoteSyncPeerNotificationWire,
  OwnRelayInit,
} from '@shared/host-control'
import type { InboxAsk, InboxRecentItem } from '@shared/remote/inbox'
import type { RemoteDesktopBinaryViewerOpenParams } from '@shared/remote-desktop'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type { ClientForwardTunnel, RemoteTransferItem } from '@shared/remote/transfers'
import type { ActiveUserForwardTunnel, DiscoveredLoopbackPort } from '@shared/remote/user-forwards'
import { pushedAttention } from '@shared/attention'
import type { BrowserForward } from '@shared/browser'
import type { DeviceActivity } from '@shared/remote/activity'
import { isDirectStatus } from '@shared/remote/address'
import { parseP2pNodeDiagnostics, type P2pNodeDiagnostics } from '@shared/remote/sessions'
import {
  parseDiscoveredHosts,
  parseDiscoveryEvent,
  parseReverseGrant,
  type DiscoveredHosts,
  discoveryNow,
  type DiscoveryApprover,
  type DiscoveryRequestEvent,
  type PairGroup,
  type ReverseGrant,
  type ReverseHost,
} from '@shared/remote/discovery'
import {
  deviceId as derivePublicKeyDeviceId,
  parsePortDevice,
  type NewDevice,
  type PairedDevice,
  type PortDevice,
} from '@shared/remote/device'
import { importKeyPair } from '@shared/remote/noise'
import {
  parseClientRelayNodes,
  parseHostPairingState,
  parseHostStatus,
  parseSshManageResult,
  parseWslManageResult,
  type ClientRelayNodes,
  type HostPairingState,
  type HostRelayRoute,
  type HostStatus,
  type SshAddress,
  type SshManageAction,
  type SshManageResult,
  type WslManageAction,
  type WslManageResult,
  type WslStartupMode,
} from '@shared/remote/hosts'
import { isPairingState, type PairingState } from '@shared/remote/pairing'
import {
  parseJoined,
  type HostAdminEvent,
  type JoinedDevice,
  type JoinedVia,
} from '@shared/remote/host-admin'
import type { DirectAddress, WelcomeDaemonClientInfo } from '@shared/remote/protocol'
import type {
  AddOwnRelayInput,
  OwnRelayCheck,
  OwnRelayInput,
  UpdateOwnRelayInput,
} from '@shared/remote/own-relay'
import type { RelayGroup, RelayRoutingMode } from '@shared/remote/relay'
import { parseRelayRegionStatuses, parseRelayStatuses } from '@shared/remote/relay-host'
import { sortOfficialRelayNodes } from '@shared/remote/relay-regions'
import type { DirectSettings, RemoteInboxSettings } from '@shared/settings'
import remoteHostPath from '../remote-host/index?modulePath'
import { locale as currentLocale, t } from './i18n'
import { createLogger } from './log'
import { onPageGone } from './page-cleanup'
import type { StoredDevices } from './remote-devices'
import type { RemoteIdentity } from './remote-identity'
import { UtilityHost } from './utility-host'

const log = createLogger('remote-host')

/** The web client's build, beside main's bundle in out/. */
const WEB_ROOT = join(__dirname, '../web')

const MAX_DEVICES = 1000
const MAX_HOSTS = 100
const MAX_ACTIVITY = 500
/** How long a request to the remote host may take before it answers with nothing. */
const REQUEST_TIMEOUT_MS = 10_000
/** How long an action on a host added over SSH may take: two logins and an install's download. */
const MANAGE_SSH_TIMEOUT_MS = 13 * 60_000

/** How long listing the account's hosts may take: the relay's regions, then each relay's list. */
const DISCOVER_TIMEOUT_MS = 20_000
/** How long probing latency to every official relay region may take. */
const MEASURE_TIMEOUT_MS = 20_000
/** 插件常规远程数据原语调用超时（毫秒）。 */
const PLUGIN_REMOTE_TIMEOUT_MS = 30_000
/** 插件流式文件发送（`remote.inbox.send`）调用超时（毫秒）。 */
const PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS = 120_000

export interface RemoteHostDeps {
  userDataPath: string
  appVersion: string
  /** The identity, made on first use; it rejects when the system cannot decrypt the key. */
  identity(): Promise<RemoteIdentity>
  /** Replaces the identity with a new one, after the remote host removed every device. */
  newIdentity(): Promise<unknown>
  /** The key the host signs in to the relay with, made on first use; rejects like the identity. */
  relayKey(): Promise<RemoteIdentity>
  /** Replaces the relay key, as resetting remote access does. */
  newRelayKey(): Promise<unknown>
  /** The main relay's origin. */
  relayUrl: string
  /** The push gateway's origin. */
  pushUrl: string
  /**
   * The relays to sign in to, as the settings and per-ID access keys are now.
   */
  relay(): {
    cloud?: boolean
    enabled: boolean
    officialEnabled?: boolean
    communityEnabled?: boolean
    relayGroups?: RelayGroup[]
    mode?: RelayRoutingMode
    order?: string[]
    own: OwnRelayInit | null
    owns?: OwnRelayInit[]
    regions?: string[] | null
  }
  /** Serialized client-side relay preference (`'auto'`, `'official:<id>'`, or `'own:<origin>'`). */
  relayPreference?(): string
  /** Checks the owner's own relay and switches to it once it passed. */
  useOwnRelay(input: OwnRelayInput): Promise<OwnRelayCheck>
  /** Adds a new verified self-hosted relay entry. */
  addOwnRelay?(input: AddOwnRelayInput): Promise<OwnRelayCheck>
  /** Updates an existing self-hosted relay entry by ID. */
  updateOwnRelay?(input: UpdateOwnRelayInput): Promise<OwnRelayCheck>
  /** Removes a saved self-hosted relay entry and purges its access key. */
  removeOwnRelay?(id: string): Promise<void>
  /** Updates the host relay slot priority order. */
  reorderRelays?(order: string[]): Promise<void>
  /** Updates the host relay routing mode (`'priority'` or `'auto'`). */
  setRelayMode?(mode: RelayRoutingMode): Promise<void>
  /** Whether devices of the account find this computer on the relay, as the setting is now. */
  discoverable(): boolean
  /**
   * The id of the Kettu account this computer is signed in to with Kettu's services on, null for
   * none: devices of another account are turned away, and hellos to other hosts name it.
   */
  account?(): string | null
  /** A device of the account asks to be added, or that request ended. */
  discoveryChanged?(event: DiscoveryRequestEvent): void
  /** A device that was not paired was added, by any path. */
  deviceJoined?(device: JoinedDevice, via: JoinedVia): void
  /** A pairing is about to start: resolves once the relay's token was handed on, or none can be. */
  relayTokenReady?(): Promise<void>
  /** An official relay refused the active credential (4401); parent refreshes if still current. */
  relayUnauthorized?(token: string): void
  /** The key this computer connects to other hosts with, made on first use; rejects like it. */
  deviceKey(): Promise<RemoteIdentity>
  /** The system as this computer's hello names it, such as "macOS 26.1". */
  devicePlatform(): Promise<string>
  /** Whether the data folder lists any host this computer was added to; read once at launch. */
  hostsKnown(): Promise<boolean>
  /** The name devices show for this computer, and the one it suggests to a host. */
  hostName(): string
  /** The device files, read for while the remote host does not serve devices. */
  devices(): Promise<StoredDevices>
  /** The direct connections' settings now. */
  direct(): DirectSettings
  /** Whether devices may use the terminal now. */
  terminal(): boolean
  /** 当前是否允许已配对设备建立受控端口隧道（默认开启）。 */
  allowUserForwards?(): boolean
  /** 当前是否允许已配对设备经主机转发局域网内非回环地址（默认关闭）。 */
  allowLanForwards?(): boolean
  /** 当前主机流式文件收件箱设置。 */
  inbox?(): RemoteInboxSettings
  /** 需要屏蔽的 Kettu 内部回环端口列表。 */
  blockedForwardPorts?(): number[]
  /** 受控回环端口转发活跃隧道列表变更通知。 */
  userForwardsChanged?(): void
  /** 内置双向文件/目录传输进度与终态事件通知。 */
  fileTransferEvent?(item: RemoteTransferItem): void
  /** 主机收件箱成功接收并校验通过一个文件时的通知。 */
  inboxReceived?(item: InboxRecentItem): void
  /** The inbox offers that wait for the user changed: all of them, the first to answer first. */
  inboxAsksChanged?(asks: InboxAsk[]): void
  /** 收到同账号在线主机热推的配置同步通知。 */
  syncPeerNotified?(notification: RemoteSyncPeerNotificationWire): void
  /** 收到新设备发起的 Noise 密钥交接确认请求。 */
  syncHandoffConfirm?(prompt: RemoteSyncHandoffConfirmPrompt): void
  /** 读取当前已启用插件的权限快照与标题（随 remote-host 启动/重启自动下发）。 */
  pluginPermissions?(): { permissions: Record<string, string[]>; titles?: Record<string, string> }
  /** 收到远端同插件经 Tier 2 通道发来的轻量消息。 */
  onPluginRemoteMessage?(message: {
    pluginId: string
    fromHostId: string
    channel: string
    payload: unknown
  }): void
  /** A port to the agent host for a device's session, or null while it is not running. */
  openPort(device: PortDevice): MessagePortMain | null
  /**
   * A port to the terminal host for a device's terminals, or null while devices may not use it or
   * it cannot run.
   */
  openTerminalPort(device: PortDevice): MessagePortMain | null
  /** A port to the device host for a device's mobile devices, or null while it cannot run. */
  openDevicePort?(device: PortDevice): MessagePortMain | null
  /** A port to the Remote Desktop host service in main, or null where unsupported. */
  openRemoteDesktopPort?(
    device: PortDevice,
    via: 'direct' | 'p2p' | 'relay',
  ): MessagePortMain | null
  /** A binary Data Lane bridge port to main for `sh.kettu.remote-desktop`. */
  openRemoteDesktopLanePort?(params: {
    device: PortDevice
    via: 'direct' | 'p2p' | 'relay'
    channel: string
    meta?: Record<string, unknown>
  }): MessagePortMain | null
  /** Answers an owner's call beyond its sessions, which a device made through the remote host. */
  admin?(deviceId: unknown, method: unknown, params: unknown): Promise<AdminAnswer>
  /** 以当前登录账号为未登录的 daemon 代签发独立凭证。 */
  delegateDaemon?(
    clientInfo: WelcomeDaemonClientInfo,
    mode: DaemonDelegationMode,
  ): Promise<DelegateDaemonAnswer>
  /** 撤销已代签发但未成功挂载的 daemon 凭证。 */
  revokeDaemon?(refreshToken: string): Promise<void>
  /** 触发账号状态与设备额度刷新。 */
  accountCheck?(): void
  /** The state or the report changed, for Settings and the tray. */
  changed?(): void
  /** The known hosts, their connections or the device key changed, for Settings › Hosts. */
  hostsChanged?(): void
  /** A new session with another host opened, on main's end of its port. */
  hostOpened?(hostId: string, port: MessagePortMain): void
  /** That session ended, or the process went; the port is closed. */
  hostClosed?(hostId: string, port: MessagePortMain): void
}

/** Whoever opened Add device hears its code's progress. */
export type PairingListener = (pairing: PairingState) => void

/** Whoever pasted a link into Add host hears how pairing with its host goes, under its id. */
export type HostPairingListener = (pairId: number, pairing: HostPairingState) => void

export type RemoteHostState = 'off' | 'starting' | 'on' | 'failed'

/** A host the remote host stopped connecting to, as another account's. */
const folded = (host: HostStatus): boolean =>
  host.connection.state === 'stopped' && host.connection.reason === 'other_account'

function isStatus(value: unknown): value is RemoteHostStatus {
  if (typeof value !== 'object' || value === null) return false
  const {
    publicKey,
    plainTextKey,
    devices,
    online,
    refused,
    direct,
    relays,
    officialRelays,
    communityRelays,
    availableRelays,
  } = value as Record<string, unknown>
  return (
    parseRelayStatuses(relays) !== null &&
    (officialRelays === undefined || parseRelayStatuses(officialRelays) !== null) &&
    (communityRelays === undefined || parseRelayStatuses(communityRelays) !== null) &&
    (availableRelays === undefined || parseRelayRegionStatuses(availableRelays) !== null) &&
    typeof publicKey === 'string' &&
    typeof plainTextKey === 'boolean' &&
    Array.isArray(devices) &&
    devices.length <= MAX_DEVICES &&
    devices.every(
      (device: unknown) =>
        typeof device === 'object' &&
        device !== null &&
        typeof (device as { id?: unknown }).id === 'string' &&
        typeof (device as { name?: unknown }).name === 'string',
    ) &&
    Array.isArray(online) &&
    online.length <= MAX_DEVICES &&
    online.every((id) => typeof id === 'string') &&
    typeof refused === 'number' &&
    Number.isSafeInteger(refused) &&
    refused >= 0 &&
    isDirectStatus(direct)
  )
}

export class RemoteHost {
  private host: UtilityHost<MainToRemoteHost, RemoteHostToMain> | null = null
  /** Live `wsl.exe` child PIDs reported by `remote-host` so Main can reap orphans if it crashes. */
  private readonly activeWslPids = new Set<number>()
  private changes: Promise<void> = Promise.resolve()
  private latest: RemoteHostStatus | null = null
  private ownKey: string | null = null
  private ownHostId: string | null = null
  private ownDeviceId: string | null = null
  private direct: string | null = null
  /** Whether devices may use the terminal, as the running process was last told. */
  private terminal: boolean | null = null
  /** 受控回环端口转发开关上次同步给子进程的值。 */
  private allowUserForwardsOn: boolean | null = null
  private allowLanForwardsOn: boolean | null = null
  /** 文件收件箱配置上次同步给子进程的序列化快照。 */
  private inboxOn: string | null = null
  /** 当前活跃的受控回环端口转发隧道快照列表。 */
  private activeTunnels: ActiveUserForwardTunnel[] = []
  /** The relay, as the running process was last told, in JSON. */
  private relayOn: string | null = null
  /** The client relay preference, as the running process was last told. */
  private relayPreferenceOn: string | null = null
  /** Whether devices of the account find this computer, as the running process was last told. */
  private discoverableOn: boolean | null = null
  /** The account, as the running process was last told. */
  private accountOn: string | null = null
  /** Listings of the account's hosts under way, which keep the process running. */
  private discovering = 0
  /** Client relay measurements under way, which keep the process running. */
  private measuring = 0
  /** The discovery request the owner is asked about now. */
  private discoveryRequest: DiscoveryRequestEvent | null = null
  /** The inbox offers that wait for the user, in the order they came. */
  private inboxAsks: InboxAsk[] = []
  /** The account's access token, which the process signs in to the relay and other hosts with. */
  private token: string | null = null
  /** The relay token the relays get in its place, once the main relay takes them. */
  private relayToken: string | null = null
  private relayIdentity: RemoteIdentity | null = null
  private quitting = false
  private failed = false
  /** The setting: whether this computer serves devices. */
  private enabled = false
  /** Whether the running process serves them, with `identity`'s key. */
  private serving = false
  private identity: RemoteIdentity | null = null
  private device: RemoteIdentity | null = null
  private deviceFailed = false
  private platform = ''
  private launchRead: Promise<void> | null = null
  private known = false
  private hostList: HostStatus[] | null = null
  /** The hosts the user disconnected, told to the process when it starts again. */
  private disconnectedHosts: string[] = []
  private relayNodesState: ClientRelayNodes | undefined = undefined
  private p2pState: P2pNodeDiagnostics | undefined = undefined
  /**
   * True after a fresh process starts while a retained relay snapshot exists, until that process
   * reports a measured RTT or an explicit client speed test finishes.
   */
  private awaitingRelayProbe = false
  /** Latest unmeasured snapshot received during `awaitingRelayProbe`, for failed explicit probes. */
  private unmeasuredRelayNodes: ClientRelayNodes | undefined = undefined
  private readonly hostPorts = new Map<string, MessagePortMain>()
  private readonly askers = new Map<number, PairingListener>()
  private nextCode = 1
  private readonly hostPairings = new Map<number, HostPairingListener>()
  private nextPair = 1
  private readonly requests = new Map<number, (message: RemoteHostToMain | null) => void>()
  private nextRequest = 1
  /** The device files while the remote host does not serve devices, which leaves them alone. */
  private stored: StoredDevices | null = null
  /** The paired devices as last read, from the remote host's reports or the files. */
  private paired: PairedDevice[] = []
  /** What waits for the user and whether they are at the computer, for each process to start with. */
  private waiting: Record<string, string[]> = {}
  private liveActivity:
    Extract<MainToRemoteHost, { type: 'remote-host:live-activity' }>['activity'] | null = null
  private present: boolean | null = null
  private clientPaceMs = 0
  /** 已注册接收远端高频事件直连 MessagePort 的桌面窗口，随 remote-host 启动/重启自动补发。 */
  private readonly eventWindows = new Map<number, WebContents>()
  /** 各桌面窗口当前的远端补丁节拍，供进程启动与重启时同步。 */
  private readonly windowPaces = new Map<number, number>()

  constructor(private readonly deps: RemoteHostDeps) {}

  /** What the remote host last reported of the devices, or null while it does not serve them. */
  get status(): RemoteHostStatus | null {
    return this.serving ? this.latest : null
  }

  /** The paired devices, whether or not remote access is on. */
  get devices(): PairedDevice[] {
    return this.serving && this.latest ? this.latest.devices : this.paired
  }

  /** 当前所有活跃的受控回环端口转发隧道列表（包含主机入站与插件出站隧道）。 */
  get activeUserForwards(): ActiveUserForwardTunnel[] {
    return this.host ? this.activeTunnels.map((item) => ({ ...item })) : []
  }

  get state(): RemoteHostState {
    if (this.failed) return 'failed'
    if (!this.host || !this.serving) return 'off'
    return this.latest ? 'on' : 'starting'
  }

  /** This computer's public key as a host, once it has served devices in this run. */
  get publicKey(): string | null {
    return this.ownKey
  }

  /** This computer's host id as paired remote hosts know it, while remote access is enabled. */
  get hostId(): string | null {
    return this.enabled ? this.ownHostId : null
  }

  /** This computer's client device id when connecting to paired remote hosts, once loaded. */
  get deviceId(): string | null {
    return this.ownDeviceId
  }

  /** Whether this computer is pairing with a host, listing the account's hosts, or measuring relays. */
  get pairingHosts(): boolean {
    return this.hostPairings.size > 0 || this.discovering > 0 || this.measuring > 0
  }

  /** The discovery request the owner is asked about now, if any. */
  pendingDiscovery(): DiscoveryRequestEvent | null {
    return discoveryNow(this.discoveryRequest)
  }

  /** The inbox offers that wait for the user, the first to answer first. */
  pendingInboxAsks(): InboxAsk[] {
    return this.inboxAsks
  }

  /** Takes or declines an offer; nothing when it was answered already or withdrawn. */
  answerInboxAsk(askId: string, receive: boolean): void {
    if (!this.inboxAsks.some((ask) => ask.askId === askId)) return
    this.host?.post({ type: 'remote-host:inbox-answer', askId, receive })
    this.closeInboxAsk(askId)
  }

  private closeInboxAsk(askId: string): void {
    const left = this.inboxAsks.filter((ask) => ask.askId !== askId)
    if (left.length === this.inboxAsks.length) return
    this.inboxAsks = left
    this.deps.inboxAsksChanged?.(left)
  }

  /**
   * The known hosts, or null while the remote host has not reported them yet; those of another
   * account than the one signed in to now are folded away and left out.
   */
  get hosts(): HostStatus[] | null {
    if (this.hostList) return this.hostList.filter((host) => !folded(host))
    return this.host || this.known ? null : []
  }

  /** Every known host, folded ones included, as the remote host last reported them. */
  get knownHosts(): HostStatus[] {
    return this.hostList ?? []
  }

  /** How many known hosts belong to another account than the one signed in to now. */
  get otherAccountHosts(): number {
    return this.hostList?.filter(folded).length ?? 0
  }

  /** Latest client-side relay selection snapshot from the remote host, retained while idle. */
  get relayNodes(): ClientRelayNodes | undefined {
    return this.relayNodesState
  }

  /** Optional client relay nodes and P2P/STUN diagnostics attached to `HostsStatus`. */
  get hostsExtras(): { relayNodes?: ClientRelayNodes; p2p?: P2pNodeDiagnostics } {
    const p2p = this.latest?.p2p ?? this.p2pState
    return {
      ...(this.relayNodesState ? { relayNodes: this.relayNodesState } : {}),
      ...(p2p ? { p2p } : {}),
    }
  }

  /** The device key is kept in a file only the user can read, without the system's encryption. */
  get plainTextDeviceKey(): boolean {
    return this.device?.plainText ?? false
  }

  /** The system cannot decrypt the device key. */
  get deviceKeyFailed(): boolean {
    return this.deviceFailed
  }

  /** Serves devices while the setting is on; the changes apply in the order they come. */
  setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled
    if (!enabled) this.liveActivity = null
    return this.reconcile()
  }

  /** Tells every device why and stops for good, as when Kettu quits. */
  stop(): Promise<void> {
    this.quitting = true
    const run = this.changes
      .catch(() => {})
      .then(async () => {
        try {
          await this.end('stopping')
        } finally {
          await this.releaseDevices()
        }
      })
    this.changes = run.catch(() => {})
    return run
  }

  /** Pairs a device; false while the host does not serve devices. */
  addDevice(device: NewDevice): boolean {
    return this.toServer({ type: 'remote-host:add-device', device })
  }

  /** Forgets a device and ends its sessions; false when it could not. */
  removeDevice(id: string): Promise<boolean> {
    return this.withDevices(
      () => this.toServer({ type: 'remote-host:remove-device', id }),
      (stored) => stored.remove(id),
    )
  }

  /**
   * Ends a device's connections without unpairing it; false while the host serves none. Only this
   * app's own window asks for it: `HostAdmin` refuses it to every device.
   */
  disconnectDevice(id: string): boolean {
    return this.toServer({ type: 'remote-host:disconnect-device', id })
  }

  /** Passes the direct connections' settings on when they changed; each start reads them anew. */
  directChanged(): void {
    const direct = this.deps.direct()
    const sent = JSON.stringify(direct)
    if (!this.serving || sent === this.direct) return
    if (this.toServer({ type: 'remote-host:direct', direct })) this.direct = sent
  }

  /** Tells the process the interface language changed, for the text it writes; each start reads it. */
  localeChanged(): void {
    this.host?.post({ type: 'remote-host:locale', locale: currentLocale() })
  }

  /** Tells the process when devices may use the terminal or no longer may; each start reads it. */
  terminalChanged(): void {
    const allowed = this.deps.terminal()
    if (allowed === this.terminal) return
    if (this.host?.post({ type: 'remote-host:terminal', allowed })) this.terminal = allowed
  }

  /** 将最新的端口隧道开关、局域网转发开关与内部屏蔽端口列表热同步至 remote-host 子进程。 */
  userForwardsChanged(): void {
    const allowed = this.deps.allowUserForwards?.() !== false
    const allowLan = this.deps.allowLanForwards?.() === true
    const blockedPorts = this.deps.blockedForwardPorts?.()
    if (
      allowed === this.allowUserForwardsOn &&
      allowLan === this.allowLanForwardsOn &&
      !blockedPorts
    ) {
      return
    }
    if (
      this.host?.post({
        type: 'remote-host:user-forwards',
        allowed,
        allowLan,
        ...(blockedPorts ? { blockedPorts } : {}),
      })
    ) {
      this.allowUserForwardsOn = allowed
      this.allowLanForwardsOn = allowLan
    }
    if (!allowed) {
      // 关闭本机入站端口隧道开关时，仅清除入站设备隧道，保留本机插件连往其他主机的出站隧道
      const remaining = this.activeTunnels.filter((item) => item.deviceId.startsWith('plugin:'))
      if (remaining.length !== this.activeTunnels.length) {
        this.activeTunnels = remaining
        this.deps.userForwardsChanged?.()
      }
    }
  }

  /** 主动探测本机回环监听端口列表（通过 remote-host 子进程执行）。 */
  async listListeningPorts(): Promise<DiscoveredLoopbackPort[]> {
    if (!this.host) return []
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:list-ports', requestId }),
      5_000,
    )
    if (answer?.type !== 'remote-host:ports-list' || !Array.isArray(answer.ports)) return []
    return answer.ports
  }

  /** 打开一条本机回环端口 -> 已配对远端主机端口的内置隧道。 */
  async openClientTunnel(params: {
    hostId: string
    remoteHost?: string
    remotePort: number
    localPort?: number
  }): Promise<ClientForwardTunnel> {
    if (!this.host) throw new Error('Remote host is not running')
    const answer = await this.request(
      (requestId) => ({
        type: 'remote-host:client-tunnel-open',
        requestId,
        hostId: params.hostId,
        ...(params.remoteHost ? { remoteHost: params.remoteHost } : {}),
        remotePort: params.remotePort,
        ...(params.localPort !== undefined ? { localPort: params.localPort } : {}),
      }),
      15_000,
    )
    if (answer?.type !== 'remote-host:client-tunnel-result') {
      throw new Error('Timed out opening port tunnel')
    }
    if (!answer.ok || !answer.tunnel) {
      throw new Error(answer.error || 'Could not open port tunnel')
    }
    return answer.tunnel
  }

  /** Closes a built-in client-side port tunnel. */
  async closeClientTunnel(tunnelId: string): Promise<void> {
    if (!this.host) return
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:client-tunnel-close', requestId, tunnelId }),
      5_000,
    )
    if (answer?.type !== 'remote-host:client-tunnel-result') {
      throw new Error('Timed out closing port tunnel')
    }
    if (!answer.ok) {
      throw new Error(answer.error || 'Could not close port tunnel')
    }
  }

  /** Lists currently open built-in client-side port tunnels. */
  async listClientTunnels(hostId?: string): Promise<ClientForwardTunnel[]> {
    if (!this.host) return []
    const answer = await this.request(
      (requestId) => ({
        type: 'remote-host:client-tunnel-list',
        requestId,
        ...(hostId ? { hostId } : {}),
      }),
      5_000,
    )
    if (answer?.type !== 'remote-host:client-tunnels-list' || !Array.isArray(answer.tunnels)) {
      throw new Error('Timed out listing port tunnels')
    }
    return answer.tunnels
  }

  /** 经数据面探测指定已配对远端主机上的活跃回环监听端口。 */
  async discoverClientPorts(hostId: string): Promise<DiscoveredLoopbackPort[]> {
    if (!this.host) return []
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:client-ports-discover', requestId, hostId }),
      10_000,
    )
    if (answer?.type !== 'remote-host:client-ports-result') return []
    if (!answer.ok) throw new Error(answer.error || 'Could not discover remote ports')
    return answer.ports ?? []
  }

  /** Probes whether a remote transfer target is a file or directory before choosing a save path. */
  async probeFileTransferTarget(params: {
    hostId: string
    path: string
    projectPath?: string
  }): Promise<'file' | 'directory' | 'unknown'> {
    if (!this.host) return 'unknown'
    const answer = await this.request(
      (requestId) => ({
        type: 'remote-host:file-transfer-probe',
        requestId,
        hostId: params.hostId,
        path: params.path,
        ...(params.projectPath ? { projectPath: params.projectPath } : {}),
      }),
      15_000,
    )
    if (answer?.type !== 'remote-host:file-transfer-probe-result') return 'unknown'
    return answer.kind
  }

  /** 启动一条内置文件/目录流式传输任务（结果与进度通过 `fileTransferEvent` 推送）。 */
  startFileTransfer(
    message: Omit<Extract<MainToRemoteHost, { type: 'remote-host:file-transfer-start' }>, 'type'>,
  ): boolean {
    return this.host?.post({ type: 'remote-host:file-transfer-start', ...message }) ?? false
  }

  /** 取消正在进行的内置文件/目录传输任务。 */
  cancelFileTransfer(transferId: string): void {
    this.host?.post({ type: 'remote-host:file-transfer-cancel', transferId })
  }

  /** 一键断开当前全部活跃的受控回环端口转发隧道（不关闭主开关）。 */
  dropUserForwards(): void {
    this.host?.post({ type: 'remote-host:user-forwards-drop' })
    if (this.activeTunnels.length > 0) {
      this.activeTunnels = []
      this.deps.userForwardsChanged?.()
    }
  }

  /** 将最新的文件收件箱配置热同步至 remote-host 子进程。 */
  inboxChanged(): void {
    const inbox = this.deps.inbox?.()
    if (!inbox) return
    const serialized = JSON.stringify(inbox)
    if (serialized === this.inboxOn) return
    if (this.host?.post({ type: 'remote-host:inbox', inbox })) {
      this.inboxOn = serialized
    }
  }

  /** 将最新已启用插件权限快照与标题下发给 remote-host。 */
  pushPluginPermissions(
    permissions: Record<string, string[]>,
    titles?: Record<string, string>,
  ): void {
    this.host?.post({
      type: 'remote-host:plugin-permissions',
      permissions,
      ...(titles ? { titles } : {}),
    })
  }

  /** 通知 remote-host 关闭指定插件归属的全部活跃端口隧道。 */
  closePluginTunnels(pluginId: string): void {
    this.host?.post({ type: 'remote-host:plugin-tunnels-close', pluginId })
  }

  /** 向 remote-host 转发插件远程数据原语调用并返回结果。 */
  async pluginRemoteCall(
    pluginId: string,
    call: PluginRemoteCall,
    timeoutMs?: number,
  ): Promise<PluginRemoteAnswer> {
    if (!this.host) {
      if (call.kind === 'hosts.list' || call.kind === 'forward.list') {
        return { ok: true, result: [] }
      }
      return { ok: false, code: 'unavailable', message: 'Remote host is not running' }
    }
    const effectiveTimeout =
      timeoutMs ??
      (call.kind === 'inbox.send' ? PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS : PLUGIN_REMOTE_TIMEOUT_MS)
    const answer = await this.request(
      (requestId) => ({
        type: 'remote-host:plugin-remote-call',
        requestId,
        pluginId,
        call,
      }),
      effectiveTimeout,
    )
    if (answer?.type !== 'remote-host:plugin-remote-result') {
      return {
        ok: false,
        code: 'timeout',
        message: `Remote host did not answer ${call.kind} in time`,
      }
    }
    return answer.answer
  }

  /** 经 remote-host 向在线配对主机热推配置同步变更通知。 */
  sendSyncPeerNotification(notification: RemoteSyncPeerNotificationWire): boolean {
    return this.host?.post({ type: 'remote-host:sync-notify', notification }) ?? false
  }

  /** 经 Noise 独立数据面向指定在线源主机请求转交同步主密钥。 */
  async requestSyncKeyHandoff(params: {
    hostId: string
    accountId: string
    targetDeviceId: string
    nonce: string
    ttlMs?: number
  }): Promise<RemoteSyncHandoffResult> {
    if (!this.host) {
      return { ok: false, code: 'unavailable', message: 'Remote host is not running' }
    }
    const answer = await this.request(
      (requestId) => ({
        type: 'remote-host:sync-handoff-request',
        requestId,
        hostId: params.hostId,
        accountId: params.accountId,
        targetDeviceId: params.targetDeviceId,
        nonce: params.nonce,
        ...(params.ttlMs !== undefined ? { ttlMs: params.ttlMs } : {}),
      }),
      75_000,
    )
    if (answer?.type !== 'remote-host:sync-handoff-result') {
      return { ok: false, code: 'timeout', message: 'Key handoff request timed out' }
    }
    return answer.result
  }

  /** 将源主机主人的 6 位安全码审批结论回传给 remote-host。 */
  answerSyncKeyHandoffConfirm(
    confirmId: number,
    approved: boolean,
    masterKeyBase64?: string,
  ): boolean {
    return (
      this.host?.post({
        type: 'remote-host:sync-handoff-confirm-answer',
        confirmId,
        approved,
        ...(approved && masterKeyBase64 ? { masterKeyBase64 } : {}),
      }) ?? false
    )
  }

  /** Tells the process when the relay to use changed; each start reads it. */
  relayChanged(): void {
    const relay = this.deps.relay()
    const sent = JSON.stringify(relay)
    if (sent === this.relayOn) return
    if (
      this.host?.post({
        type: 'remote-host:relay',
        ...(relay.cloud !== undefined ? { cloud: relay.cloud } : {}),
        enabled: relay.enabled,
        ...(relay.officialEnabled !== undefined ? { officialEnabled: relay.officialEnabled } : {}),
        ...(relay.communityEnabled !== undefined
          ? { communityEnabled: relay.communityEnabled }
          : {}),
        ...(relay.relayGroups !== undefined ? { relayGroups: relay.relayGroups } : {}),
        ...(relay.mode !== undefined ? { mode: relay.mode } : {}),
        ...(relay.order !== undefined ? { order: relay.order } : {}),
        own: relay.own,
        ...(relay.owns !== undefined ? { owns: relay.owns } : {}),
        regions: relay.regions ?? null,
      })
    ) {
      this.relayOn = sent
    }
  }

  /** Tells the process when the desktop client's relay preference changed; each start reads it. */
  relayPreferenceChanged(): void {
    const preference = this.deps.relayPreference?.() ?? 'auto'
    if (this.host) {
      if (preference === this.relayPreferenceOn) return
      if (this.host.post({ type: 'remote-host:relay-preference', preference })) {
        this.relayPreferenceOn = preference
      }
      return
    }
    this.relayPreferenceOn = preference
    if (this.relayNodesState && this.relayNodesState.preference !== preference) {
      this.relayNodesState = { ...this.relayNodesState, preference }
      this.deps.hostsChanged?.()
    }
  }

  /** Tells the process when the account this computer is signed in to changed; each start reads it. */
  accountChanged(): void {
    const account = this.deps.account?.() ?? null
    if (account === this.accountOn) return
    this.host?.post({ type: 'remote-host:account', account })
    this.accountOn = account
    this.awaitingRelayProbe = false
    this.unmeasuredRelayNodes = undefined
    if (this.relayNodesState && (this.relayNodesState.official.length > 0 || !this.host)) {
      this.relayNodesState =
        this.host && this.relayNodesState.own.length > 0
          ? { ...this.relayNodesState, official: [] }
          : undefined
      this.deps.hostsChanged?.()
    }
  }

  /** The account this computer is signed in to, as the running process knows it. */
  get account(): string | null {
    return this.deps.account?.() ?? null
  }

  /** Tells the process when Let devices of the account find it changed; each start reads it. */
  discoverableChanged(): void {
    const enabled = this.deps.discoverable()
    if (enabled === this.discoverableOn) return
    if (this.host?.post({ type: 'remote-host:discoverable', enabled })) {
      this.discoverableOn = enabled
    }
  }

  /**
   * An answer to the discovery request the owner was asked about, from this computer's window or,
   * under `by`, a paired device: true when it was the first and counted.
   */
  async answerDiscovery(
    discoveryId: number,
    add: boolean,
    name: string,
    by: DiscoveryApprover | null = null,
  ): Promise<boolean> {
    if (this.discoveryRequest?.requestId !== discoveryId || !this.serving) return false
    const answer = await this.request((requestId) => ({
      type: 'remote-host:discovery-answer',
      requestId,
      discoveryId,
      add,
      name,
      by,
    }))
    return answer?.type === 'remote-host:discovery-answer' && answer.counted === true
  }

  /**
   * Keeps a computer that this one just added as a host here too, as the device that added it
   * asked; this computer's device as that computer then adds it, or null when it could not be.
   */
  async addReverseHost(host: ReverseHost): Promise<ReverseGrant | null> {
    if (!(await this.loadDevice()) || !this.host) return null
    const answer = await this.request((requestId) => ({
      type: 'remote-host:add-reverse-host',
      requestId,
      host,
    }))
    if (answer?.type !== 'remote-host:reverse-host') return null
    return answer.grant === null ? null : parseReverseGrant(answer.grant)
  }

  /**
   * The hosts of the account this computer may pair with, starting the remote host if it is not
   * running; unavailable when the device key cannot be read or no relay answered.
   */
  async discover(): Promise<DiscoveredHosts> {
    if (!(await this.loadDevice())) return { state: 'unavailable' }
    this.discovering++
    try {
      await this.deps.relayTokenReady?.()
      await this.reconcile()
      const answer = await this.request(
        (requestId) => ({ type: 'remote-host:discover', requestId }),
        DISCOVER_TIMEOUT_MS,
      )
      if (answer?.type !== 'remote-host:discovered') return { state: 'unavailable' }
      return parseDiscoveredHosts(answer.result) ?? { state: 'unavailable' }
    } finally {
      this.discovering--
      this.scheduleReconcile()
    }
  }

  /**
   * Pairs with a host `discover` listed, by its relay id, the way `pairHost` pairs with a link:
   * in the batch `group` names, if any.
   */
  async pairDiscovered(
    relayId: string,
    model: string,
    listener: HostPairingListener,
    group?: PairGroup,
  ): Promise<number | null> {
    if (!(await this.loadDevice())) return null
    const pairId = this.nextPair++
    this.hostPairings.set(pairId, listener)
    await this.deps.relayTokenReady?.()
    await this.reconcile()
    if (!this.hostPairings.has(pairId)) return pairId
    const message: MainToRemoteHost = {
      type: 'remote-host:pair-discovered',
      pairId,
      relayId,
      model,
      ...(group ? { group } : {}),
    }
    if (!this.host?.post(message)) {
      this.finishPairing(pairId, { state: 'failed', reason: 'unreachable' })
    }
    return pairId
  }

  /** Whether the code on both screens is the same; false ends the pairing. */
  matchHostPairing(pairId: number, match: boolean, reverse = false): void {
    if (!this.hostPairings.has(pairId)) return
    this.host?.post({
      type: 'remote-host:pair-match',
      pairId,
      match,
      ...(reverse ? { reverse: true } : {}),
    })
  }

  /**
   * A fresh access token of the account this computer is signed in to, or null once it is not;
   * the process signs in to the relay and reaches other hosts through it with it, or with `relay`,
   * the relay token, once the main relay takes them.
   */
  setToken(token: string | null, relay: string | null = null): void {
    if (token === this.token && relay === this.relayToken) return
    this.token = token
    this.relayToken = relay
    this.host?.post({ type: 'remote-host:token', token, relay })
  }

  /** Checks the owner's own relay and its key, and switches to it once both pass. */
  useOwnRelay(input: OwnRelayInput): Promise<OwnRelayCheck> {
    return this.deps.useOwnRelay(input)
  }

  /** Validates and adds a new self-hosted relay entry. */
  addOwnRelay(input: AddOwnRelayInput): Promise<OwnRelayCheck> {
    if (!this.deps.addOwnRelay) return Promise.resolve({ ok: false, problem: 'unreachable' })
    return this.deps.addOwnRelay(input)
  }

  /** Updates an existing self-hosted relay entry by ID. */
  updateOwnRelay(input: UpdateOwnRelayInput): Promise<OwnRelayCheck> {
    if (!this.deps.updateOwnRelay) return Promise.resolve({ ok: false, problem: 'unreachable' })
    return this.deps.updateOwnRelay(input)
  }

  /** Removes a saved self-hosted relay entry and immediately purges its access key. */
  async removeOwnRelay(id: string): Promise<void> {
    await this.deps.removeOwnRelay?.(id)
  }

  /** Updates the host relay slot order. */
  async reorderRelays(order: string[]): Promise<void> {
    await this.deps.reorderRelays?.(order)
  }

  /** Updates the host relay routing mode (`'priority'` or `'auto'`). */
  async setRelayMode(mode: RelayRoutingMode): Promise<void> {
    await this.deps.setRelayMode?.(mode)
  }

  /** Tries every relay now, after a conflict or an error. */
  retryRelay(): void {
    this.toServer({ type: 'remote-host:relay-retry' })
  }

  /** Measures latency to every official relay region and refreshes host region status. */
  async measureRelays(): Promise<void> {
    if (!this.serving || !this.host) return
    await this.request(
      (requestId) => ({ type: 'remote-host:relay-measure', requestId }),
      MEASURE_TIMEOUT_MS,
    )
  }

  /**
   * Measures latency to every official region and known hosts' own relays for the client, starting
   * the remote host temporarily when it is idle.
   */
  async measureClientRelays(): Promise<void> {
    if (!this.host && !(await this.loadDevice())) return
    this.measuring++
    try {
      if (!this.host) {
        await this.deps.relayTokenReady?.()
        await this.reconcile()
      }
      if (!this.host) return
      const answer = await this.request(
        (requestId) => ({ type: 'remote-host:hosts-measure-relays', requestId }),
        MEASURE_TIMEOUT_MS,
      )
      if (answer?.type === 'remote-host:relay-measured' && this.awaitingRelayProbe) {
        this.awaitingRelayProbe = false
        const pending = this.unmeasuredRelayNodes
        this.unmeasuredRelayNodes = undefined
        if (pending) {
          this.relayNodesState = pending
          this.deps.hostsChanged?.()
        }
      }
    } finally {
      this.measuring--
      this.scheduleReconcile()
    }
  }

  /** Passes the same settings on again, so a port that could not be opened is tried again. */
  retryDirect(): void {
    const direct = this.deps.direct()
    if (this.toServer({ type: 'remote-host:direct', direct })) this.direct = JSON.stringify(direct)
  }

  /** Re-probes STUN and immediately retries WebRTC P2P upgrade for `id` (or all relay hosts). */
  retryP2p(id?: string | null): void {
    this.host?.post({ type: 'remote-host:hosts-retry-p2p', id: id ?? null })
  }

  /** The computer woke from sleep: the host reads its addresses again and tries its hosts. */
  resume(options?: { retry?: boolean }): void {
    this.host?.post(
      options?.retry ? { type: 'remote-host:resume', retry: true } : { type: 'remote-host:resume' },
    )
  }

  /** Renames a device, settled once persisted and reported; false when it could not. */
  renameDevice(id: string, name: string): Promise<boolean> {
    return this.withDevices(
      async () => {
        const answer = await this.request((requestId) => ({
          type: 'remote-host:rename-device',
          requestId,
          id,
          name,
        }))
        return answer?.type === 'remote-host:device-renamed' && answer.renamed === true
      },
      (stored) => stored.rename(id, name),
    )
  }

  /** Tells the owner's devices something of the host: every one, or only `deviceId`. */
  adminEvent(event: HostAdminEvent, deviceId: string | null, except?: string): void {
    this.toServer({
      type: 'remote-host:admin-event',
      event,
      deviceId,
      ...(except === undefined ? {} : { except }),
    })
  }

  /**
   * Waits until connected devices have received previously sent admin events (or `timeoutMs`
   * elapses), so final update transitions reach mobile clients before stopping or handing off to
   * a native installer.
   */
  async flushEvents(timeoutMs = 1500): Promise<void> {
    if (!this.serving || !this.host) return
    await this.request((requestId) => ({ type: 'remote-host:flush-events', requestId }), timeoutMs)
  }

  /** What the agent host says needs the user, which devices may be notified of. */
  attention(message: Extract<HostToMain, { type: 'host:attention' }>): void {
    const attention = pushedAttention(message)
    if (attention) this.toServer({ type: 'remote-host:attention', attention })
  }

  /** What waits for the user now, by session. */
  setWaiting(sessions: Record<string, string[]>): void {
    this.waiting = sessions
    this.host?.post({ type: 'remote-host:waiting', sessions })
  }

  /** 主机实时会话、错误、完成与限额快照，转发给 remote-host 驱动移动端灵动岛。 */
  setLiveActivity(
    activity: Extract<MainToRemoteHost, { type: 'remote-host:live-activity' }>['activity'],
  ): void {
    if (!this.enabled) return
    this.liveActivity = activity
    this.host?.post({ type: 'remote-host:live-activity', activity })
  }

  /** A session was seen, which withdraws its turn's notifications. */
  seen(sessionId: string): void {
    this.toServer({ type: 'remote-host:seen', sessionId })
  }

  /** Whether the user is at this computer, which holds back the notifications devices want away. */
  setPresent(present: boolean): void {
    if (present === this.present) return
    this.present = present
    this.host?.post({ type: 'remote-host:presence', present })
  }

  /** Sets outbound patch pacing (ms) for connected remote hosts (0 when visible, throttled when hidden). */
  setClientPace(ms: number): void {
    if (!Number.isFinite(ms)) return
    const next = Math.max(0, Math.round(ms))
    if (next === this.clientPaceMs) return
    this.clientPaceMs = next
    this.host?.post({ type: 'remote-host:client-pace', ms: next })
  }

  /** 按桌面窗口独立设置远端事件直连端口的补丁节拍；0ms 时立刻冲刷积压补丁。 */
  setWindowPace(windowId: number, paceMs: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return
    const next = Number.isFinite(paceMs) && paceMs > 0 ? Math.round(paceMs) : 0
    const prev = this.windowPaces.get(windowId) ?? 0
    if (next === prev) return
    if (next === 0) this.windowPaces.delete(windowId)
    else this.windowPaces.set(windowId, next)
    this.host?.post({ type: 'remote-host:window-pace', windowId, paceMs: next })
  }

  /** 窗口关闭后清理其远端补丁节拍缓存。 */
  forgetWindowPace(windowId: number): void {
    if (this.windowPaces.delete(windowId)) {
      this.host?.post({ type: 'remote-host:window-pace', windowId, paceMs: 0 })
    }
  }

  /**
   * 登记桌面窗口接收 remote-host 高频远端事件直连端口；
   * 若 remote-host 已就绪立即发放端口，否则待其启动或重启就绪时自动补发。
   */
  connectWindowEvents(webContents: WebContents): void {
    if (webContents.isDestroyed()) return
    const window = BrowserWindow.fromWebContents(webContents)
    if (!window) return
    const windowId = window.id
    // A reloaded page connects again in the same window.
    if (this.eventWindows.get(windowId) !== webContents) {
      this.eventWindows.set(windowId, webContents)
      onPageGone(webContents, () => {
        if (this.eventWindows.get(windowId) === webContents) this.eventWindows.delete(windowId)
      })
    }
    if (this.host?.state === 'ready') {
      this.handOffWindowEvents(this.host, windowId, webContents)
    }
  }

  /** Hands off a direct MessagePort between a renderer window and `remote-host` for binary Remote Desktop. */
  openRemoteDesktopViewer(
    webContents: WebContents,
    sessionId: number,
    hostId: string,
    params?: RemoteDesktopBinaryViewerOpenParams,
  ): void {
    if (webContents.isDestroyed()) return
    const { port1, port2 } = new MessageChannelMain()
    if (
      this.host?.state !== 'ready' ||
      !this.host.post(
        { type: 'remote-host:open-rd-viewer', hostId, ...(params ? { params } : {}) },
        [port1],
      )
    ) {
      port1.postMessage({
        type: 'error',
        error: { code: 'unavailable', message: 'Remote host service is not running' },
      })
      try {
        webContents.postMessage('remote-desktop:viewer-port', sessionId, [port2])
      } finally {
        port1.close()
      }
      return
    }
    webContents.postMessage('remote-desktop:viewer-port', sessionId, [port2])
  }

  private handOffWindowEvents(
    host: UtilityHost<MainToRemoteHost, RemoteHostToMain>,
    windowId: number,
    webContents: WebContents,
  ): void {
    if (webContents.isDestroyed()) {
      this.eventWindows.delete(windowId)
      return
    }
    const { port1, port2 } = new MessageChannelMain()
    if (!host.post({ type: 'remote-host:connect-window', windowId }, [port1])) {
      port1.close()
      port2.close()
      return
    }
    webContents.postMessage('host-events:port', null, [port2])
  }

  private syncEventWindows(host: UtilityHost<MainToRemoteHost, RemoteHostToMain>): void {
    for (const [windowId, webContents] of [...this.eventWindows]) {
      this.handOffWindowEvents(host, windowId, webContents)
    }
    for (const [windowId, paceMs] of this.windowPaces) {
      host.post({ type: 'remote-host:window-pace', windowId, paceMs })
    }
  }

  /** The name the next welcomes carry, and the one pairing suggests to a host. */
  setHostName(name: string): void {
    this.host?.post({ type: 'remote-host:host-name', name })
  }

  /**
   * Opens a pairing code, voiding any other; `listener` hears its progress until it is added or
   * void. The code's id, or null while the host does not serve devices.
   */
  pair(listener: PairingListener): number | null {
    const codeId = this.nextCode++
    if (!this.toServer({ type: 'remote-host:pair', codeId })) return null
    this.askers.set(codeId, listener)
    return codeId
  }

  /** Add device closed, which voids its code. */
  closePairing(codeId: number): void {
    if (!this.askers.delete(codeId)) return
    this.host?.post({ type: 'remote-host:pair-close', codeId })
  }

  /** The answer to the device the code's listener was asked about. */
  answerPairing(codeId: number, add: boolean, name: string, attempt?: string): void {
    if (!this.askers.has(codeId)) return
    this.host?.post({
      type: 'remote-host:pair-answer',
      codeId,
      add,
      name,
      ...(attempt !== undefined ? { attempt } : {}),
    })
  }

  /**
   * Pairs with the host of a pairing link, starting the remote host if it is not running;
   * `listener` hears how it goes until the host is added or it fails. The pairing's id, or null
   * when the device key cannot be read.
   */
  async pairHost(
    link: string,
    model: string,
    listener: HostPairingListener,
    hostId?: string,
  ): Promise<number | null> {
    if (!(await this.loadDevice())) return null
    const pairId = this.nextPair++
    this.hostPairings.set(pairId, listener)
    await this.deps.relayTokenReady?.()
    await this.reconcile()
    if (!this.hostPairings.has(pairId)) return pairId
    if (
      !this.host?.post({
        type: 'remote-host:pair-host',
        pairId,
        link,
        model,
        ...(hostId ? { hostId } : {}),
      })
    ) {
      this.finishPairing(pairId, { state: 'failed', reason: 'unreachable' })
    }
    return pairId
  }

  /**
   * Adds the machine at an SSH address the way `pairHost` pairs with a link, under the same ids;
   * null when the device key cannot be read.
   */
  async addSshHost(
    address: SshAddress,
    model: string,
    listener: HostPairingListener,
  ): Promise<number | null> {
    if (!(await this.loadDevice())) return null
    const pairId = this.nextPair++
    this.hostPairings.set(pairId, listener)
    await this.reconcile()
    if (!this.hostPairings.has(pairId)) return pairId
    if (!this.host?.post({ type: 'remote-host:add-ssh-host', pairId, address, model })) {
      this.finishPairing(pairId, { state: 'failed', reason: 'ssh_failed' })
    }
    return pairId
  }

  /**
   * Adds or links a local WSL 2 distribution on Windows, reporting progress under `pairId`;
   * null when the device key cannot be read.
   */
  async addWslHost(
    distro: string,
    startup: WslStartupMode,
    model: string,
    listener: HostPairingListener,
  ): Promise<number | null> {
    if (!(await this.loadDevice())) return null
    const pairId = this.nextPair++
    this.hostPairings.set(pairId, listener)
    await this.reconcile()
    if (!this.hostPairings.has(pairId)) return pairId
    if (!this.host?.post({ type: 'remote-host:add-wsl-host', pairId, distro, startup, model })) {
      this.finishPairing(pairId, { state: 'failed', reason: 'wsl_failed' })
    }
    return pairId
  }

  /** Add host closed: its pairing ends unless the host was added. */
  closeHostPairing(pairId: number): void {
    if (!this.hostPairings.delete(pairId)) return
    this.host?.post({ type: 'remote-host:pair-host-close', pairId })
    this.scheduleReconcile()
  }

  /** Renames this computer on a host; false when the host is not connected. */
  renameOnHost(id: string, name: string): boolean {
    const host = this.hostList?.find((entry) => entry.id === id)
    if (host?.connection.state !== 'online') return false
    return this.host?.post({ type: 'remote-host:rename-on-host', id, name }) ?? false
  }

  /** Sets or clears a local display name for a known host; false when it is not known. */
  setHostDisplayName(id: string, name: string | null): boolean {
    if (!this.hostList?.some((entry) => entry.id === id)) return false
    return this.host?.post({ type: 'remote-host:host-display-name', id, name }) ?? false
  }

  /** Sets the addresses a host is tried at; false when it is not known. */
  setHostAddresses(id: string, addresses: DirectAddress[]): boolean {
    if (!this.hostList?.some((entry) => entry.id === id)) return false
    return this.host?.post({ type: 'remote-host:host-addresses', id, addresses }) ?? false
  }

  /** Sets the per-host relay route preference ('auto', 'own', or 'official'); false when unknown. */
  setHostRelayRoute(id: string, route: HostRelayRoute): boolean {
    if (!this.hostList?.some((entry) => entry.id === id)) return false
    return this.host?.post({ type: 'remote-host:host-relay-route', id, route }) ?? false
  }

  /**
   * A port on this computer's loopback that reaches a dev server on a host, for the page of one
   * of its sessions; null while the host's session is not open.
   */
  async forward(
    hostId: string,
    sessionId: string,
    forward: BrowserForward,
    reservedPorts?: readonly number[],
  ): Promise<number | null> {
    if (!this.hostList?.some((entry) => entry.id === hostId)) return null
    const answer = await this.request((requestId) => ({
      type: 'remote-host:forward',
      requestId,
      hostId,
      sessionId,
      forward,
      ...(reservedPorts && reservedPorts.length > 0 ? { reservedPorts: [...reservedPorts] } : {}),
    }))
    if (answer?.type !== 'remote-host:forwarding') return null
    const { port } = answer
    return typeof port === 'number' && Number.isSafeInteger(port) && port > 0 && port < 65_536
      ? port
      : null
  }

  /** The session's page is gone: its forwards on that host close. */
  closeForwards(hostId: string, sessionId: string): void {
    this.host?.post({ type: 'remote-host:forward-close', hostId, sessionId })
  }

  /**
   * Runs an action of the page of a host added over SSH; an update downloads and installs a
   * release there, so it may take minutes.
   */
  async manageSshHost(id: string, action: SshManageAction): Promise<SshManageResult> {
    if (!this.hostList?.some((entry) => entry.id === id && entry.ssh)) {
      return { ok: false, reason: 'unknown_host' }
    }
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:manage-ssh', requestId, id, action }),
      MANAGE_SSH_TIMEOUT_MS,
    )
    if (answer?.type !== 'remote-host:ssh-managed') return { ok: false, reason: 'ssh_failed' }
    return parseSshManageResult(answer.result) ?? { ok: false, reason: 'ssh_failed' }
  }

  /** Runs an action on a local WSL 2 host (wake, disconnect, startup policy, update, uninstall). */
  async manageWslHost(id: string, action: WslManageAction): Promise<WslManageResult> {
    if (!this.hostList?.some((entry) => entry.id === id && entry.wsl)) {
      return { ok: false, reason: 'unknown_host' }
    }
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:manage-wsl', requestId, id, action }),
      MANAGE_SSH_TIMEOUT_MS,
    )
    if (answer?.type !== 'remote-host:wsl-managed') return { ok: false, reason: 'wsl_failed' }
    return parseWslManageResult(answer.result) ?? { ok: false, reason: 'wsl_failed' }
  }

  /** Reaps any orphaned `wsl.exe` child PIDs left behind if `remote-host` exits unexpectedly. */
  private reapWslPids(): void {
    if (this.activeWslPids.size === 0) return
    const pids = [...this.activeWslPids]
    this.activeWslPids.clear()
    for (const pid of pids) {
      if (process.platform === 'win32') {
        const systemRoot =
          process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || 'C:\\Windows'
        const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe')
        execFile(taskkill, ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {})
      } else {
        try {
          process.kill(pid)
        } catch {
          // Already exited.
        }
      }
    }
  }

  /** Forgets a host here; false when it is not known. */
  removeHost(id: string): boolean {
    if (!this.hostList?.some((entry) => entry.id === id)) return false
    return this.host?.post({ type: 'remote-host:remove-host', id }) ?? false
  }

  /** Disconnects from a host until the user reconnects it; false when it is not known. */
  disconnectHost(id: string): boolean {
    if (!this.hostList?.some((entry) => entry.id === id)) return false
    return this.host?.post({ type: 'remote-host:disconnect-host', id }) ?? false
  }

  /** A device's activity, newest first; none when it cannot be read. */
  async activity(id: string): Promise<DeviceActivity[]> {
    if (!this.serving) return this.stored?.activity(id) ?? []
    const answer = await this.request((requestId) => ({
      type: 'remote-host:activity',
      requestId,
      id,
    }))
    if (answer?.type !== 'remote-host:activity' || !Array.isArray(answer.events)) return []
    return answer.events.slice(0, MAX_ACTIVITY)
  }

  /**
   * Removes every device, telling each, and gives the host a new identity, so every device has to
   * pair again; the hosts this computer connects to stay connected. Rejects while remote access is
   * not on.
   */
  reset(): Promise<void> {
    const run = this.changes.then(async () => {
      if (!this.host || !this.serving || !this.latest) throw new Error(t('remoteHost.notOn'))
      const answer = await this.request((requestId) => ({ type: 'remote-host:reset', requestId }))
      if (!answer) throw new Error(t('remoteHost.resetFailed'))
      await this.stopServing()
      this.ownKey = null
      this.ownHostId = null
      this.deps.hostsChanged?.()
      await this.deps.newIdentity()
      await this.deps.newRelayKey()
      this.relayIdentity = null
      await this.apply()
    })
    this.changes = run.catch(() => {})
    return run
  }

  private toServer(message: MainToRemoteHost): boolean {
    return this.serving && (this.host?.post(message) ?? false)
  }

  /**
   * Changes a device through the remote host while it serves devices, and in the files
   * otherwise; in turn with starting and stopping, which hand the files over.
   */
  private withDevices(
    served: () => boolean | Promise<boolean>,
    stored: (devices: StoredDevices) => Promise<boolean>,
  ): Promise<boolean> {
    const run = this.changes.then(async () => {
      if (this.serving) return served()
      if (!this.stored) return false
      const changed = await stored(this.stored)
      this.paired = this.stored.list()
      if (changed) this.deps.changed?.()
      return changed
    })
    this.changes = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private request(
    message: (requestId: number) => MainToRemoteHost,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<RemoteHostToMain | null> {
    const requestId = this.nextRequest++
    return new Promise((resolve) => {
      const timer = setTimeout(() => answer(null), timeoutMs)
      const answer = (reply: RemoteHostToMain | null): void => {
        clearTimeout(timer)
        this.requests.delete(requestId)
        resolve(reply)
      }
      this.requests.set(requestId, answer)
      if (!this.host?.post(message(requestId))) answer(null)
    })
  }

  private reconcile(): Promise<void> {
    const run = this.changes.then(() => this.apply())
    this.changes = run.catch(() => {})
    return run
  }

  private scheduleReconcile(): void {
    void this.reconcile().catch((error: unknown) => {
      log.error('Could not reconcile the remote host', error)
    })
  }

  /** Runs the process while anything needs it, serving devices while the setting is on. */
  private async apply(): Promise<void> {
    if (this.quitting) return
    this.launchRead ??= this.deps
      .hostsKnown()
      .then((known) => {
        this.known ||= known
      })
      .catch(() => {})
    await this.launchRead
    // A key that would not decrypt is remote access's failure, which ends with the setting.
    if (!this.enabled) this.failed = false
    // The remote host reads the device files as it starts serving, after what main wrote.
    if (this.enabled) await this.releaseDevices()
    if (!this.enabled && !this.known && !this.pairingHosts) await this.end('remote_off')
    else if (!this.host) await this.begin()
    else if (this.enabled && !this.serving) await this.startServing()
    else if (!this.enabled && this.serving) await this.stopServing()
    else this.deps.changed?.()
    if (!this.serving) await this.takeDevices()
  }

  /** Reads the device files, which the remote host leaves alone while it does not serve. */
  private async takeDevices(): Promise<void> {
    if (this.stored || this.quitting) return
    try {
      this.stored = await this.deps.devices()
    } catch (error) {
      log.error('Could not read the paired devices', error)
      return
    }
    this.paired = this.stored.list()
    this.deps.changed?.()
  }

  /** Hands the device files back to the remote host, with what main still had to write. */
  private async releaseDevices(): Promise<void> {
    const stored = this.stored
    this.stored = null
    await stored?.flush().catch((error: unknown) => {
      log.error('Could not write the paired devices', error)
    })
  }

  /** The device key, loaded once; null when the system cannot decrypt it. */
  private async loadDevice(): Promise<RemoteIdentity | null> {
    if (this.device) return this.device
    try {
      this.device = await this.deps.deviceKey()
      this.platform = await this.deps.devicePlatform()
      this.deviceFailed = false
      this.ownDeviceId = await this.deriveDeviceId(this.device.privateKey)
    } catch (error) {
      log.error('Cannot connect to other hosts without the device key', error)
      this.deviceFailed = true
      this.ownDeviceId = null
    }
    this.deps.hostsChanged?.()
    return this.device
  }

  private async deriveDeviceId(privateKeyBase64: string): Promise<string | null> {
    try {
      const raw = Buffer.from(privateKeyBase64, 'base64')
      if (raw.length !== 32) return null
      const pair = await importKeyPair(raw)
      return await derivePublicKeyDeviceId(pair.publicKey)
    } catch {
      return null
    }
  }

  private async derivePublicKeyHostId(publicKeyBase64: string): Promise<string | null> {
    try {
      const raw = Buffer.from(publicKeyBase64, 'base64')
      if (raw.length !== 32) return null
      return await derivePublicKeyDeviceId(raw)
    } catch {
      return null
    }
  }

  /** The identity, or null when the system cannot decrypt it, which remote access then says. */
  private async loadIdentity(): Promise<RemoteIdentity | null> {
    try {
      this.identity = await this.deps.identity()
      this.failed = false
      this.ownHostId = await this.deriveDeviceId(this.identity.privateKey)
    } catch (error) {
      log.error('Remote access cannot start without its key', error)
      this.identity = null
      this.ownHostId = null
      this.failed = true
    }
    this.deps.hostsChanged?.()
    if (this.identity) await this.loadRelayKey()
    return this.identity
  }

  /** The relay key; without it the host serves devices directly alone. */
  private async loadRelayKey(): Promise<void> {
    try {
      this.relayIdentity = await this.deps.relayKey()
    } catch (error) {
      log.error('The relay cannot be used without its key', error)
      this.relayIdentity = null
    }
  }

  private async begin(): Promise<void> {
    if (this.host || this.quitting) return
    const identity = this.enabled ? await this.loadIdentity() : null
    const device = await this.loadDevice()
    const forHosts = device !== null && (this.known || this.pairingHosts)
    if (!identity && !forHosts) {
      this.deps.changed?.()
      return
    }
    const host = new UtilityHost<MainToRemoteHost, RemoteHostToMain>({
      label: 'remote-host',
      modulePath: remoteHostPath,
      serviceName: 'Kettu Remote Host',
      initMessage: () => this.initMessage(),
      startMessages: () => {
        const snapshot = this.deps.pluginPermissions?.()
        return snapshot
          ? [
              {
                type: 'remote-host:plugin-permissions' as const,
                permissions: snapshot.permissions,
                ...(snapshot.titles ? { titles: snapshot.titles } : {}),
              },
            ]
          : []
      },
      shutdownMessage: { type: 'remote-host:shutdown', reason: 'stopping' },
      readyType: 'remote-host:ready',
      stoppedType: 'remote-host:stopped',
      onReady: () => {
        if (this.host === host) this.syncEventWindows(host)
      },
      onMessage: (message) => this.receive(host, message),
      onExit: () => {
        if (this.host !== host) return
        this.latest = null
        this.awaitingRelayProbe = false
        this.unmeasuredRelayNodes = undefined
        this.reapWslPids()
        this.lost()
      },
    })
    this.host = host
    host.start()
    this.deps.changed?.()
  }

  /** What the process starts with, each time it starts. */
  private initMessage(): MainToRemoteHost {
    const identity = this.enabled ? this.identity : null
    this.serving = identity !== null
    this.awaitingRelayProbe = this.relayNodesState !== undefined
    this.unmeasuredRelayNodes = undefined
    return {
      type: 'remote-host:init',
      userDataPath: this.deps.userDataPath,
      appVersion: this.deps.appVersion,
      platform: process.platform,
      locale: currentLocale(),
      hostName: this.deps.hostName(),
      systemName: hostname(),
      ...(identity ? { privateKey: identity.privateKey } : {}),
      plainTextKey: identity?.plainText ?? false,
      direct: this.initDirect(),
      webRoot: WEB_ROOT,
      terminal: this.initTerminal(),
      allowUserForwards: this.initAllowUserForwards(),
      allowLanForwards: this.initAllowLanForwards(),
      ...(this.initInbox() ? { inbox: this.initInbox()! } : {}),
      ...(this.deps.blockedForwardPorts
        ? { blockedForwardPorts: this.deps.blockedForwardPorts() }
        : {}),
      relay: this.initRelay(identity !== null),
      push: this.deps.pushUrl,
      waiting: this.waiting,
      ...(this.liveActivity ? { liveActivity: this.liveActivity } : {}),
      ...(this.present === null ? {} : { present: this.present }),
      discoverable: this.initDiscoverable(),
      account: this.initAccount(),
      reverseHosts: true,
      directWindowEvents: true,
      ...(this.disconnectedHosts.length > 0 ? { disconnectedHosts: this.disconnectedHosts } : {}),
      ...(this.clientPaceMs > 0 ? { clientPaceMs: this.clientPaceMs } : {}),
      ...(this.device
        ? { device: { privateKey: this.device.privateKey, platform: this.platform } }
        : {}),
    }
  }

  private initDirect(): DirectSettings {
    const direct = this.deps.direct()
    this.direct = JSON.stringify(direct)
    return direct
  }

  private initTerminal(): boolean {
    this.terminal = this.deps.terminal()
    return this.terminal
  }

  private initAllowUserForwards(): boolean {
    this.allowUserForwardsOn = this.deps.allowUserForwards?.() !== false
    return this.allowUserForwardsOn
  }

  private initAllowLanForwards(): boolean {
    this.allowLanForwardsOn = this.deps.allowLanForwards?.() === true
    return this.allowLanForwardsOn
  }

  private initInbox(): RemoteInboxSettings | undefined {
    const inbox = this.deps.inbox?.()
    if (!inbox) return undefined
    this.inboxOn = JSON.stringify(inbox)
    return inbox
  }

  private initAccount(): string | null {
    this.accountOn = this.deps.account?.() ?? null
    return this.accountOn
  }

  private initDiscoverable(): boolean {
    this.discoverableOn = this.deps.discoverable()
    return this.discoverableOn
  }

  private initRelay(
    serving: boolean,
  ): NonNullable<Extract<MainToRemoteHost, { type: 'remote-host:init' }>['relay']> {
    const relay = this.deps.relay()
    this.relayOn = JSON.stringify(relay)
    const preference = this.deps.relayPreference?.() ?? 'auto'
    this.relayPreferenceOn = preference
    const key = serving ? this.relayIdentity?.privateKey : undefined
    return {
      url: this.deps.relayUrl,
      ...(relay.cloud !== undefined ? { cloud: relay.cloud } : {}),
      enabled: relay.enabled,
      ...(relay.officialEnabled !== undefined ? { officialEnabled: relay.officialEnabled } : {}),
      ...(relay.communityEnabled !== undefined ? { communityEnabled: relay.communityEnabled } : {}),
      ...(relay.relayGroups !== undefined ? { relayGroups: relay.relayGroups } : {}),
      ...(relay.mode !== undefined ? { mode: relay.mode } : {}),
      ...(relay.order !== undefined ? { order: relay.order } : {}),
      own: relay.own,
      ...(relay.owns !== undefined ? { owns: relay.owns } : {}),
      regions: relay.regions ?? null,
      preference,
      token: this.token,
      relayToken: this.relayToken,
      ...(key ? { key } : {}),
    }
  }

  private async startServing(): Promise<void> {
    const identity = await this.loadIdentity()
    if (!identity || !this.host || !this.enabled) return this.deps.changed?.()
    const { privateKey, plainText } = identity
    const relayKey = this.relayIdentity?.privateKey
    this.serving = this.host.post({
      type: 'remote-host:serve',
      privateKey,
      plainTextKey: plainText,
      direct: this.initDirect(),
      ...(relayKey ? { relayKey } : {}),
    })
    this.relayChanged()
    this.discoverableChanged()
    this.deps.changed?.()
  }

  /**
   * Devices hear that remote access is off; the connections to other hosts go on. Settles once
   * the remote host wrote the device files for the last time, or after the request timeout.
   */
  private async stopServing(): Promise<void> {
    const stopped = this.request((requestId) => ({ type: 'remote-host:stop-serving', requestId }))
    this.serving = false
    this.latest = null
    const remaining = this.activeTunnels.filter((item) => item.deviceId.startsWith('plugin:'))
    if (remaining.length !== this.activeTunnels.length) {
      this.activeTunnels = remaining
      this.deps.userForwardsChanged?.()
    }
    this.voidCodes()
    this.deps.changed?.()
    if (this.ownHostId !== null) this.deps.hostsChanged?.()
    await stopped
  }

  private async end(reason: RemoteHostStopReason): Promise<void> {
    this.failed = false
    const host = this.host
    if (!host) {
      if (reason === 'stopping') {
        this.awaitingRelayProbe = false
        this.unmeasuredRelayNodes = undefined
        if (this.relayNodesState !== undefined) {
          this.relayNodesState = undefined
          this.deps.hostsChanged?.()
        }
      }
      return this.deps.changed?.()
    }
    this.host = null
    this.latest = null
    this.serving = false
    this.hostList = null
    this.awaitingRelayProbe = false
    this.unmeasuredRelayNodes = undefined
    if (reason === 'stopping') this.relayNodesState = undefined
    this.lost()
    await host.stop(undefined, { type: 'remote-host:shutdown', reason })
  }

  private voidCodes(): void {
    for (const listener of this.askers.values()) listener({ state: 'void', reason: 'stopped' })
    this.askers.clear()
    const request = this.discoveryRequest
    this.discoveryRequest = null
    if (request) {
      const { requestId } = request
      this.deps.discoveryChanged?.({ requestId, request: { state: 'closed', reason: 'stopped' } })
    }
    if (this.inboxAsks.length > 0) {
      this.inboxAsks = []
      this.deps.inboxAsksChanged?.([])
    }
  }

  /** The process is gone: its codes, pairings, ports and unanswered requests with it. */
  private lost(): void {
    this.voidCodes()
    for (const pairId of [...this.hostPairings.keys()]) {
      this.finishPairing(pairId, { state: 'failed', reason: 'unreachable' })
    }
    const ports = [...this.hostPorts]
    this.hostPorts.clear()
    for (const [hostId, port] of ports) {
      port.close()
      this.deps.hostClosed?.(hostId, port)
    }
    this.hostList =
      this.hostList?.map((entry) =>
        entry.connection.state === 'online'
          ? { ...entry, connection: { state: 'offline' } }
          : entry,
      ) ?? null
    if (this.relayNodesState) {
      this.relayNodesState = {
        ...this.relayNodesState,
        official: this.relayNodesState.official.map((node) => ({ ...node, inUse: false })),
        own: this.relayNodesState.own.map((node) => ({ ...node, inUse: false })),
      }
    }
    if (this.activeTunnels.length > 0) {
      this.activeTunnels = []
      this.deps.userForwardsChanged?.()
    }
    for (const answer of [...this.requests.values()]) answer(null)
    this.deps.changed?.()
    this.deps.hostsChanged?.()
  }

  private finishPairing(pairId: number, pairing: HostPairingState): void {
    const listener = this.hostPairings.get(pairId)
    if (!listener) return
    // A host just added is known before its pairing ends, so the process keeps running.
    if (pairing.state === 'added') this.known = true
    if (pairing.state === 'added' || pairing.state === 'failed') {
      this.hostPairings.delete(pairId)
      this.scheduleReconcile()
    }
    listener(pairId, pairing)
  }

  /** Answers an owner's call, under its id, to the process that asked. */
  private async answerAdmin(
    host: UtilityHost<MainToRemoteHost, RemoteHostToMain>,
    message: Extract<RemoteHostToMain, { type: 'remote-host:admin-call' }>,
  ): Promise<void> {
    const { requestId, deviceId, method, params } = message
    if (!Number.isSafeInteger(requestId)) return
    const answer: AdminAnswer = this.deps.admin
      ? await this.deps.admin(deviceId, method, params)
      : { error: { code: 'unavailable', message: t('remoteHost.noAdmin') } }
    if (this.host === host) host.post({ type: 'remote-host:admin-result', requestId, ...answer })
  }

  /** 响应 remote-host 的代签发 daemon 凭证请求。 */
  private async answerDelegateDaemon(
    host: UtilityHost<MainToRemoteHost, RemoteHostToMain>,
    message: Extract<RemoteHostToMain, { type: 'remote-host:delegate-daemon' }>,
  ): Promise<void> {
    const { requestId, clientInfo, mode } = message
    if (!Number.isSafeInteger(requestId)) return
    const validMode = mode === 'new' || mode === 'existing'
    const validInfo =
      typeof clientInfo === 'object' &&
      clientInfo !== null &&
      clientInfo.kind === 'daemon' &&
      typeof clientInfo.name === 'string' &&
      clientInfo.name.length > 0 &&
      typeof clientInfo.os === 'string' &&
      clientInfo.os.length > 0 &&
      typeof clientInfo.arch === 'string' &&
      clientInfo.arch.length > 0 &&
      (clientInfo.version === null || typeof clientInfo.version === 'string') &&
      (clientInfo.user === undefined || typeof clientInfo.user === 'string')
    const answer: DelegateDaemonAnswer =
      validMode && validInfo && this.deps.delegateDaemon
        ? await this.deps.delegateDaemon(clientInfo, mode).catch((): DelegateDaemonAnswer => ({
            ok: false,
            reason: 'failed',
          }))
        : { ok: false, reason: 'failed' }
    if (this.host === host) {
      host.post({ type: 'remote-host:daemon-delegated', requestId, ...answer })
    }
  }

  /** Main's end of a host's session port: kept open for the sessions on other hosts. */
  private openHostPort(
    host: UtilityHost<MainToRemoteHost, RemoteHostToMain>,
    requestId: number,
    hostId: string,
  ): void {
    const { port1, port2 } = new MessageChannelMain()
    if (!host.post({ type: 'remote-host:host-port', requestId }, [port1])) {
      port1.close()
      port2.close()
      return
    }
    const previous = this.hostPorts.get(hostId)
    this.hostPorts.set(hostId, port2)
    if (previous) {
      previous.close()
      this.deps.hostClosed?.(hostId, previous)
    }
    port2.on('close', () => {
      if (this.hostPorts.get(hostId) !== port2) return
      this.hostPorts.delete(hostId)
      this.deps.hostClosed?.(hostId, port2)
    })
    if (this.deps.hostOpened) this.deps.hostOpened(hostId, port2)
    else {
      // Nothing reads the host protocol; started, so nothing piles up unread.
      port2.on('message', () => {})
      port2.start()
    }
  }

  /**
   * Stores an incoming client relay-node snapshot, preserving previously measured RTTs across an
   * ephemeral process restart until the new process completes its probe (or signs out).
   */
  private applyRelayNodes(parsed: ClientRelayNodes): void {
    const signedOut = this.deps.account !== undefined && this.deps.account() === null
    const normalized =
      signedOut && parsed.official.length > 0 ? { ...parsed, official: [] } : parsed
    const hasMeasuredRtt =
      normalized.official.some((node) => node.rtt !== null) ||
      normalized.own.some((node) => node.rtt !== null)
    if (!this.awaitingRelayProbe || normalized.official.length === 0 || hasMeasuredRtt) {
      this.awaitingRelayProbe = false
      this.unmeasuredRelayNodes = undefined
      this.relayNodesState = normalized
      return
    }
    this.unmeasuredRelayNodes = normalized
    const prev = this.relayNodesState
    if (!prev) {
      this.relayNodesState = normalized
      return
    }
    const isMainFallbackOnly =
      normalized.official.length === 1 &&
      normalized.official[0]?.id === 'main' &&
      prev.official.length > 1
    if (isMainFallbackOnly) {
      const mainFallback = normalized.official[0]!
      this.relayNodesState = {
        preference: normalized.preference,
        official: prev.official.map((node) => ({
          ...node,
          inUse: node.url === mainFallback.url ? mainFallback.inUse : false,
        })),
        own: normalized.own,
      }
      return
    }
    const prevOfficialRtt = new Map(prev.official.map((node) => [node.url, node.rtt]))
    const prevOwnRtt = new Map(prev.own.map((node) => [node.origin, node.rtt]))
    this.relayNodesState = {
      preference: normalized.preference,
      official: sortOfficialRelayNodes(
        normalized.official.map((node) => ({
          ...node,
          rtt: node.rtt ?? prevOfficialRtt.get(node.url) ?? null,
        })),
      ),
      own: normalized.own.map((node) => ({
        ...node,
        rtt: node.rtt ?? prevOwnRtt.get(node.origin) ?? null,
      })),
    }
  }

  private receive(
    host: UtilityHost<MainToRemoteHost, RemoteHostToMain>,
    message: RemoteHostToMain,
  ): void {
    switch (message.type) {
      case 'remote-host:open-port': {
        const device = parsePortDevice(message.device)
        if (!Number.isSafeInteger(message.requestId) || !device) {
          log.warn('Ignored a port request that names no device')
          return
        }
        const port = this.deps.openPort(device)
        const answer: MainToRemoteHost = { type: 'remote-host:port', requestId: message.requestId }
        if (!host.post(answer, port ? [port] : [])) port?.close()
        break
      }
      case 'remote-host:open-terminal-port': {
        const device = parsePortDevice(message.device)
        if (!Number.isSafeInteger(message.requestId) || !device) {
          log.warn('Ignored a terminal port request that names no device')
          return
        }
        // Main checks the setting too, so a remote host that misbehaves gets no port.
        const port = this.deps.terminal() ? this.deps.openTerminalPort(device) : null
        const answer: MainToRemoteHost = { type: 'remote-host:port', requestId: message.requestId }
        if (!host.post(answer, port ? [port] : [])) port?.close()
        break
      }
      case 'remote-host:open-device-port': {
        const device = parsePortDevice(message.device)
        if (!Number.isSafeInteger(message.requestId) || !device) {
          log.warn('Ignored a device port request that names no device')
          return
        }
        const port = this.deps.openDevicePort?.(device) ?? null
        const answer: MainToRemoteHost = { type: 'remote-host:port', requestId: message.requestId }
        if (!host.post(answer, port ? [port] : [])) port?.close()
        break
      }
      case 'remote-host:open-remote-desktop-port': {
        const device = parsePortDevice(message.device)
        if (!Number.isSafeInteger(message.requestId) || !device) {
          log.warn('Ignored a remote desktop port request that names no device')
          return
        }
        const via = message.via === 'direct' ? 'direct' : message.via === 'p2p' ? 'p2p' : 'relay'
        const port = this.deps.openRemoteDesktopPort?.(device, via) ?? null
        const answer: MainToRemoteHost = { type: 'remote-host:port', requestId: message.requestId }
        if (!host.post(answer, port ? [port] : [])) port?.close()
        break
      }
      case 'remote-host:open-remote-desktop-lane-port': {
        const device = parsePortDevice(message.device)
        if (
          !Number.isSafeInteger(message.requestId) ||
          !device ||
          typeof message.channel !== 'string'
        ) {
          log.warn('Ignored a malformed remote desktop lane port request')
          return
        }
        const via = message.via === 'direct' ? 'direct' : message.via === 'p2p' ? 'p2p' : 'relay'
        const port =
          this.deps.openRemoteDesktopLanePort?.({
            device,
            via,
            channel: message.channel,
            ...(message.meta !== undefined ? { meta: message.meta } : {}),
          }) ?? null
        const answer: MainToRemoteHost = { type: 'remote-host:port', requestId: message.requestId }
        if (!host.post(answer, port ? [port] : [])) port?.close()
        break
      }
      case 'remote-host:open-host-port':
        if (
          this.host === host &&
          Number.isSafeInteger(message.requestId) &&
          typeof message.hostId === 'string'
        ) {
          this.openHostPort(host, message.requestId, message.hostId)
        }
        break
      case 'remote-host:status':
        if (this.host === host && this.serving && isStatus(message.status)) {
          const prevKey = this.ownKey
          this.latest = message.status
          this.paired = message.status.devices
          this.ownKey = message.status.publicKey
          if (this.ownHostId === null || prevKey !== message.status.publicKey) {
            const publicKey = message.status.publicKey
            void this.derivePublicKeyHostId(publicKey).then((derived) => {
              if (derived === null || this.ownKey !== publicKey || derived === this.ownHostId) {
                return
              }
              this.ownHostId = derived
              this.deps.hostsChanged?.()
            })
          }
          this.deps.changed?.()
        }
        break
      case 'remote-host:hosts': {
        if (this.host !== host || !Array.isArray(message.hosts)) break
        const hosts = message.hosts.slice(0, MAX_HOSTS).map(parseHostStatus)
        if (hosts.some((entry) => entry === null)) {
          log.warn('Ignored a hosts report with a host that is not one')
          break
        }
        if (message.relayNodes !== undefined) {
          const parsedNodes = parseClientRelayNodes(message.relayNodes)
          if (parsedNodes) this.applyRelayNodes(parsedNodes)
        }
        if (message.p2p !== undefined) {
          const parsedP2p = parseP2pNodeDiagnostics(message.p2p)
          if (parsedP2p) this.p2pState = parsedP2p
        }
        this.hostList = hosts as HostStatus[]
        this.disconnectedHosts = this.hostList
          .filter((host) => host.connection.state === 'offline' && host.connection.disconnected)
          .map((host) => host.id)
        const known = this.hostList.length > 0
        const forgotten = this.known && !known
        this.known = known
        this.deps.hostsChanged?.()
        if (forgotten) this.scheduleReconcile()
        break
      }
      case 'remote-host:host-pairing': {
        if (this.host !== host) break
        const pairing = parseHostPairingState(message.pairing)
        if (pairing) this.finishPairing(message.pairId, pairing)
        break
      }
      case 'remote-host:pairing': {
        const listener = this.host === host ? this.askers.get(message.codeId) : undefined
        if (!listener || !isPairingState(message.pairing)) break
        const { pairing } = message
        // A code ends once added or void; a new one has an id of its own.
        if (pairing.state === 'added' || pairing.state === 'void') {
          this.askers.delete(message.codeId)
        }
        listener(pairing)
        break
      }
      case 'remote-host:discovery': {
        const event = parseDiscoveryEvent(message.event)
        if (this.host !== host || !this.serving || !event) break
        if (event.request.state === 'confirm') this.discoveryRequest = event
        else if (this.discoveryRequest?.requestId === event.requestId) this.discoveryRequest = null
        this.deps.discoveryChanged?.(event)
        break
      }
      case 'remote-host:device-joined': {
        if (this.host !== host || !this.serving) break
        const joined = parseJoined(message)
        if (joined) this.deps.deviceJoined?.(joined.device, joined.via)
        break
      }
      case 'remote-host:user-forwards-changed':
        if (this.host === host && Array.isArray(message.tunnels)) {
          this.activeTunnels = message.tunnels
          this.deps.userForwardsChanged?.()
        }
        break
      case 'remote-host:inbox-received':
        if (this.host === host && message.item) {
          this.deps.inboxReceived?.(message.item)
        }
        break
      case 'remote-host:inbox-ask':
        if (this.host === host && message.ask) {
          this.inboxAsks = [...this.inboxAsks, message.ask]
          this.deps.inboxAsksChanged?.(this.inboxAsks)
        }
        break
      case 'remote-host:inbox-ask-closed':
        if (this.host === host) this.closeInboxAsk(message.askId)
        break
      case 'remote-host:file-transfer-event':
        if (this.host === host && message.item) {
          this.deps.fileTransferEvent?.(message.item)
        }
        break
      case 'remote-host:sync-peer-notify':
        if (this.host === host && message.notification) {
          this.deps.syncPeerNotified?.(message.notification)
        }
        break
      case 'remote-host:sync-handoff-confirm':
        if (this.host === host && message.prompt) {
          this.deps.syncHandoffConfirm?.(message.prompt)
        }
        break
      case 'remote-host:plugin-remote-message':
        if (
          this.host === host &&
          typeof message.pluginId === 'string' &&
          typeof message.fromHostId === 'string' &&
          typeof message.channel === 'string'
        ) {
          this.deps.onPluginRemoteMessage?.({
            pluginId: message.pluginId,
            fromHostId: message.fromHostId,
            channel: message.channel,
            payload: message.payload,
          })
        }
        break
      case 'remote-host:activity':
      case 'remote-host:discovery-answer':
      case 'remote-host:device-renamed':
      case 'remote-host:reverse-host':
      case 'remote-host:events-flushed':
      case 'remote-host:relay-measured':
      case 'remote-host:reset':
      case 'remote-host:stop-serving':
      case 'remote-host:forwarding':
      case 'remote-host:ssh-managed':
      case 'remote-host:wsl-managed':
      case 'remote-host:discovered':
      case 'remote-host:ports-list':
      case 'remote-host:client-tunnel-result':
      case 'remote-host:client-tunnels-list':
      case 'remote-host:client-ports-result':
      case 'remote-host:file-transfer-probe-result':
      case 'remote-host:sync-handoff-result':
      case 'remote-host:plugin-remote-result':
        if (this.host === host) this.requests.get(message.requestId)?.(message)
        break
      case 'remote-host:admin-call':
        if (this.host === host) void this.answerAdmin(host, message)
        break
      case 'remote-host:delegate-daemon':
        if (this.host === host) void this.answerDelegateDaemon(host, message)
        break
      case 'remote-host:revoke-daemon':
        if (
          this.host === host &&
          typeof message.refreshToken === 'string' &&
          message.refreshToken.length > 0
        ) {
          void this.deps.revokeDaemon?.(message.refreshToken).catch((error: unknown) => {
            log.warn(`Could not revoke delegated daemon token: ${(error as Error).message}`)
          })
        }
        break
      case 'remote-host:account-check':
        if (this.host === host) this.deps.accountCheck?.()
        break
      case 'remote-host:wsl-pid':
        if (this.host === host && Number.isSafeInteger(message.pid) && message.pid > 0) {
          if (message.alive) this.activeWslPids.add(message.pid)
          else this.activeWslPids.delete(message.pid)
        }
        break
      case 'remote-host:relay-unauthorized':
        if (
          this.host === host &&
          typeof message.token === 'string' &&
          message.token.length > 0 &&
          message.token.length <= 8192
        ) {
          this.deps.relayUnauthorized?.(message.token)
        }
        break
      default:
        log.warn(`Ignored unknown message "${(message as { type: string }).type}"`)
    }
  }
}
