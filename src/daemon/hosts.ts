import type { McpInstallEntry } from '@shared/mcp-discovery'
import type { ConfigSyncOnlinePeer } from '@shared/config-sync'
import type {
  HostSyncApplyRequest,
  HostSyncApplyResult,
  HostSyncSnapshot,
} from '@shared/config-sync-bridge'
import type {
  PluginSyncBackendAnswer,
  PluginSyncBackendCall,
  PluginSyncBackendInfo,
} from '@shared/plugin-sync'
import type { PluginRecallList } from '@shared/plugin-recalls'
// The daemon's side of the hosts, as main's AgentHost, TerminalHost and RemoteHost are the app's:
// their init, what they ask of main, and what is left after a crash. The daemon has no windows,
// notifications, tray or browser, so what serves those is not answered; remote access is always on,
// and so are its direct connections.

import type { HostEvent } from '@shared/agent-host'
import type { BotRemoteAnswer, BotRemoteCall } from '@shared/bots'
import {
  DEVICE_CALL_TIMEOUT_MS,
  type DeviceCall,
  type DeviceCallAnswer,
} from '@shared/device-agent'
import type { ExternalMcpStatus } from '@shared/external-mcp'
import {
  toHostTargetProject,
  type HostBridgeAnswer,
  type HostBridgeCall,
} from '@shared/host-dispatch'
import { formatPortErrorMessage } from '@shared/port-rpc'
import { isProjectMoves, type ProjectFolderMove } from '@shared/project-move'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import { withoutDesktop } from '@shared/plugin-system'
import {
  TERMINAL_CALL_TIMEOUT_MS,
  type TerminalCall,
  type TerminalCallAnswer,
} from '@shared/terminal-agent'
import { statfs } from 'node:fs/promises'
import path from 'node:path'
import { HOLD_TASKS_AFTER } from '@shared/host-control'
import type {
  AdminAnswer,
  BusySession,
  BusyTerminal,
  DaemonClientMeta,
  DirectStatus,
  HostToMain,
  MainToHost,
  MainToRemoteHost,
  MainToTerminalHost,
  MainToDeviceHost,
  DeviceHostToMain,
  OwnRelayInit,
  RelayInit,
  RemoteHostStatus,
  RemoteHostToMain,
  RemoteSyncHandoffConfirmPrompt,
  RemoteSyncHandoffResult,
  RemoteSyncPeerNotificationWire,
  SettingsCallAnswer,
  TerminalHostToMain,
  ThemeCallAnswer,
} from '@shared/host-control'
import { pushedAttention } from '@shared/attention'
import { mcpBridgeFile } from '@shared/mcp-bridge'
import { BROWSER_UNAVAILABLE } from '@shared/browser'
import { resolveLocale, type Locale } from '@shared/locale'
import type { DeviceActivity } from '@shared/remote/activity'
import { isDirectStatus, isPort } from '@shared/remote/address'
import { deviceId, otherAccount, type NewDevice } from '@shared/remote/device'
import {
  parseDiscoveredHosts,
  parseDiscoveryEvent,
  type DiscoveredHosts,
  discoveryNow,
  type DiscoveryApprover,
  type DiscoveryRequestEvent,
  type ReverseGrant,
  type ReverseHost,
} from '@shared/remote/discovery'
import {
  parseJoined,
  type HostAdminEvent,
  type JoinedDevice,
  type JoinedVia,
} from '@shared/remote/host-admin'
import {
  hostDisplayName,
  parseClientRelayNodes,
  parseHostPairingState,
  parseHostStatus,
  type ClientRelayNodes,
  type HostPairingState,
  type HostRelayRoute,
  type HostStatus as KnownHostStatus,
  type SshAddress,
} from '@shared/remote/hosts'
import { isPairingState, type PairingState } from '@shared/remote/pairing'
import type { RelayGroup, RelayRoutingMode } from '@shared/remote/relay'
import { parseRelayRegionStatuses, parseRelayStatuses } from '@shared/remote/relay-host'
import {
  relayReport,
  type OwnRelayReport,
  type RelayReport,
  type RemoteStatus,
} from '@shared/remote/status'
import { withSessions } from '@shared/remote/sessions'
import { accessKeyEnd, relayComboInit } from '@shared/remote/own-relay'
import type { MarketAccount, MarketCall, MarketCallAnswer } from '@shared/market-publish'
import { reportBuildResult, type ReportBuildResult } from '@shared/report'
import type { HostInboxStatus, InboxRecentItem } from '@shared/remote/inbox'
import type {
  ActiveUserForwardTunnel,
  DiscoveredLoopbackPort,
  UserForwardsStatus,
} from '@shared/remote/user-forwards'
import {
  DEFAULT_INBOX_DIR_NAME,
  orderedEnabledOwnRelays,
  type DirectSettings,
  type RemoteInboxSettings,
  type SettingsFile,
} from '@shared/settings'
import type {
  SshAuditRecord,
  SshSecretsPush,
  SshTestResult,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import { processControl, stopTrees, type ProcessId } from '../agent-host/process-tree'
import { readOsSystemProxy } from '../agent-host/proxy-resolve'
import { botRemoteSessionUpdateEvent, handleBotRemoteCall } from '../main/bot-remote-dispatch'
import { handleHostBridgeCall } from '../main/host-bridge'
import { t } from '../main/i18n'
import { createLogger } from '../main/log'
import { safeHome } from './paths'
import { readRecallList } from '../agent-host/plugins/recall-match'
import { protocolBridgeFailure } from '../main/native-plugins/protocol-bridge'
import { marketCallOf } from '../main/market-api'
import type { MarketKeysPush } from '../main/market-keys'
import { ChangeHandover } from '../main/sync/change-handover'
import {
  hostSettings,
  reachesHost,
  terminalSettings,
  type SettingsSection,
} from '../main/settings-schema'
import {
  OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS,
  OwnRelayCapabilities,
  resolveBotWebhookRoute,
  sameRelayFeatureList,
} from '../main/webhook-route'
import { ControlError, type DeviceSummary, type HostName, type HostStatus } from './control'
import { DaemonHostPool } from './host-pool'
import { PluginHost } from './plugin-host'
import { ForkedHost, type HostState, type HostTimings } from './forked-host'
import { daemonUserAgent } from './update'

type Attention = Extract<HostToMain, { type: 'host:attention' }>
type ReportParams = Omit<Extract<MainToHost, { type: 'host:report-request' }>, 'type' | 'requestId'>

/** Host states with no live child process where empty busy work is confirmed rather than unknown. */
function isInactiveHostState(state: HostState): boolean {
  return state === 'idle' || state === 'stopped' || state === 'failed'
}

const log = createLogger('daemon')
// What each host logs carries its own name, as in the app's log.
const agentLog = createLogger('agent-host')
const remoteLog = createLogger('remote-host')

const MAX_LIST = 10_000
const MAX_STRING = 8192
const MAX_DEVICES = 1000
/** How long an agent's tree gets between SIGTERM and SIGKILL after its host died, as in main. */
const GRACE_MS = 2_000
/** How long a removal waits for the remote host to report the device gone, or an addition added. */
const REMOVE_TIMEOUT_MS = 10_000
/** How long a change of the direct settings waits for the remote host to report what came of it. */
const DIRECT_WAIT_MS = 2_000
/** How long a request to the remote host may take before it is answered with nothing, as in main. */
const REQUEST_TIMEOUT_MS = 10_000
/** 发现同账号在线主机的等待超时毫秒数。 */
const DISCOVER_TIMEOUT_MS = 15_000
/** How long probing latency to every official relay region may take. */
const MEASURE_TIMEOUT_MS = 20_000
const MAX_ACTIVITY = 500
/** How long the agent host may take to build a problem report, as in main. */
const REPORT_TIMEOUT_MS = 120_000
const MAX_PENDING_ENDED_DEVICE_SESSIONS = 2_000
const DEVICE_LEASE_RECONCILE_TIMEOUT_MS = 5_000

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST &&
    value.every((item) => typeof item === 'string' && item.length <= MAX_STRING)
  )
}

function isRemoteStatus(value: unknown): value is RemoteHostStatus {
  if (typeof value !== 'object' || value === null) return false
  const {
    publicKey,
    plainTextKey,
    devices,
    online,
    refused,
    direct,
    sshPort,
    relays,
    officialRelays,
    communityRelays,
    availableRelays,
  } = value as Record<string, unknown>
  const isText = (item: unknown): boolean => typeof item === 'string' && item.length <= MAX_STRING
  return (
    typeof publicKey === 'string' &&
    typeof plainTextKey === 'boolean' &&
    Array.isArray(devices) &&
    devices.length <= MAX_DEVICES &&
    devices.every((device: unknown) => {
      if (typeof device !== 'object' || device === null) return false
      const { id, name, kind, platform, lastConnectedAt } = device as Record<string, unknown>
      return (
        [id, name, kind, platform].every(isText) &&
        (lastConnectedAt === null || Number.isFinite(lastConnectedAt))
      )
    }) &&
    Array.isArray(online) &&
    online.length <= MAX_DEVICES &&
    online.every(isText) &&
    Number.isSafeInteger(refused) &&
    isDirectStatus(direct) &&
    (sshPort === undefined || sshPort === null || isPort(sshPort)) &&
    parseRelayStatuses(relays) !== null &&
    (officialRelays === undefined || parseRelayStatuses(officialRelays) !== null) &&
    (communityRelays === undefined || parseRelayStatuses(communityRelays) !== null) &&
    (availableRelays === undefined || parseRelayRegionStatuses(availableRelays) !== null)
  )
}

export interface HostsOptions {
  /** The folder of the daemon's build, which holds each host's bundle. */
  bundleDir: string
  dataPath: string
  version: string
  systemLocale: Locale
  settings(): SettingsFile
  /** The Marketplace's key store, values and OAuth sign-ins, which follows the agent host's init. */
  marketKeys(): MarketKeysPush
  /** Managed SSH servers topology snapshot pushed to agent-host at start and on change. */
  sshVault?(): SshVaultSnapshot
  /** Managed SSH secrets pushed strictly into agent-host memory at start and on change. */
  sshSecrets?(): SshSecretsPush
  /** Appends an SSH audit record emitted by agent-host to the host-local audit log. */
  onSshAudit?(record: SshAuditRecord): void
  /** Persists Managed SSH probe results emitted by agent-host into ssh-servers.json. */
  onSshProbeResults?(results: SshTestResult[]): void
  /** Something cloud sync covers may have changed in the agent host's stores. */
  onSyncedDataChanged?(): void
  /** The agent host asks to keep or clear a server's OAuth sign-in, checked against the settings. */
  marketOAuth?(serverId: unknown, state: unknown): void
  /** 可选：宿主外部浏览器打开回调；无头 daemon 默认不提供并返回 false。 */
  openBrowser?(url: string): Promise<boolean>
  /** The Kettu account the Marketplace tools publish with, which follows the agent host's init. */
  marketAccount(): MarketAccount | null
  /** Makes a Marketplace API call of the agent host's with the account's access token. */
  marketCall?(call: MarketCall): Promise<MarketCallAnswer>
  /** Projects given another folder, for what the settings hold by the old one. */
  projectMoves?(moves: ProjectFolderMove[]): void
  /** An agent's settings tool reads or changes the daemon's settings. */
  settingsCall?(call: unknown): SettingsCallAnswer | Promise<SettingsCallAnswer>
  /** An agent's extension tools list, install, or undo themes via the daemon's ThemeStore. */
  themeCall?(call: unknown): Promise<ThemeCallAnswer>
  /** The installed protocol converter's binary, downloaded first when missing. */
  ensureProtocolBridge?(onProgress: (percent: number) => void): Promise<string>
  /** Keeps a plugin's secret in the key store, or clears it; null once the store holds it. */
  installMcp?(entries: McpInstallEntry[]): Promise<string | null>
  /** Makes the key store's backup key if it has none: null once it is there, else why not. */
  mcpBackupKey?(): Promise<string | null>
  pluginSecret?(pluginId: unknown, key: unknown, value: unknown): Promise<string | null>
  /** Keeps a Bot webhook entry's secret in the key store, or clears it; null once it holds it. */
  botWebhookSecret?(entryId: unknown, value: unknown): Promise<string | null>
  botChannelSecret?(connectionId: unknown, values: unknown): Promise<string | null>
  providerKey?(providerId: unknown, value: unknown, addresses: unknown): Promise<string | null>
  /** The agent host's first start found the programs of these harnesses; the daemon adds their agents. */
  firstStart?(harnesses: unknown): void
  /** The user started a session with this agent, or switched one to it. */
  agentUsed?(agentId: unknown): void
  /** The themes plugins bring changed, so the daemon reads them again. */
  pluginThemes?(): void
  /** The recalls of malicious plugins, for the native ones the daemon runs. */
  pluginRecalls?(list: PluginRecallList): void
  /** The host's X25519 private key, in base64, for the remote host alone. */
  privateKey: string
  /** daemon 出向连接其他主机使用的独立设备 X25519 私钥（base64）；缺失时不启用出向客户端。 */
  deviceKey?: string | null
  /** daemon 出向连接在握手里声明的系统平台文本，缺省为 process.platform。 */
  devicePlatform?: string
  /** 获取当前账号访问令牌，供 Bot 远端桥 account_context 使用。 */
  accessToken?(): Promise<string | null>
  /** Replaces the host's identity with a new key, as resetting remote access does; its private key. */
  newIdentity(): Promise<string>
  /** The Ed25519 seed the host signs in to the relay with, in base64; null without one. */
  relayKey: string | null
  /** The own relay's access key now, null for none (legacy single-key accessor). */
  accessKey(): string | null
  /** Per-entry self-hosted relay access keys keyed by `OwnRelayConfig.id`. */
  accessKeys?(): Readonly<Record<string, string>>
  /** Account relay groups currently granted (e.g. `['official', 'community']`), or undefined until learned. */
  relayGroups?(): RelayGroup[] | undefined
  /** Replaces the relay key, as resetting remote access does; its seed. */
  newRelayKey(): Promise<string>
  /** The main relay's origin. */
  relayUrl: string
  /** The push gateway's origin. */
  pushUrl: string
  /** Whether the daemon is signed in to a Kettu account now. */
  signedIn(): boolean
  /** Why no Kettu account can be used here, null when one can. */
  accountProblem?: string | null
  /** The id of the Kettu account the daemon is signed in to now, null for none. */
  accountId?(): string | null
  /** The system's name for this computer, which devices show unless the owner names it. */
  hostName: string
  /** daemon 主机的静态系统与用户元数据，供 remote-host 随 Welcome 下发。 */
  daemonInfo?: DaemonClientMeta
  env: NodeJS.ProcessEnv
  timings?: HostTimings
  /** Answers an owner's call beyond its sessions, which a device made through the remote host. */
  admin?(deviceId: unknown, method: unknown, params: unknown): Promise<AdminAnswer>
  /** The port the last run took channels from SSH on, or null for any free one. */
  sshPort: number | null
  /** The remote host listens for SSH on another port, to keep for the next run. */
  sshPortChanged?(port: number): void
  /** A host's inspector in a debug run, by its name, or null once the host is gone. */
  inspector?(name: string, url: string | null): void
  /** A device of the account asks to be added, or that request ended. */
  discoveryChanged?(event: DiscoveryRequestEvent): void
  /** A device that was not paired was added, by any path. */
  deviceJoined?(device: JoinedDevice, via: JoinedVia): void
  /** An official relay refused the active credential (4401); parent refreshes if still current. */
  relayUnauthorized?(token: string): void
  /** 同账号已配对主机经 Noise 推送的配置同步增量通知。 */
  syncPeerNotified?(notification: RemoteSyncPeerNotificationWire): void
  /** 入站同步主密钥转交确认请求（高信任开启时自动放行）。 */
  syncHandoffConfirm?(prompt: RemoteSyncHandoffConfirmPrompt): void
  /** agent-host 已启用第三方同步后端插件列表发生变化。 */
  pluginSyncBackendsChanged?(): void
  /** 自建中继特性能力列表探测或更新完成。 */
  ownRelayCapsChanged?(): void
  /** Optional overrides for sub-host RPC timeouts (defaults to shared timeout constants). */
  callTimeouts?: {
    terminalMs?: number
    deviceMs?: number
  }
  /** 可选自定义自建中继能力探测缓存（主要用于单测注入无网络探针）。 */
  ownRelayCaps?: OwnRelayCapabilities
}

type AnyHost = ForkedHost<unknown, { type: string }>

interface PendingSubhostCall<Answer> {
  settle(answer: Answer): void
  cancel(): void
}

function validTimeoutMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

export class Hosts {
  private readonly agent: ForkedHost<MainToHost, HostToMain>
  private readonly terminal: ForkedHost<MainToTerminalHost, TerminalHostToMain>
  private readonly deviceHost: ForkedHost<MainToDeviceHost, DeviceHostToMain>
  private readonly remote: ForkedHost<MainToRemoteHost, RemoteHostToMain>
  private readonly pluginHost: PluginHost
  private readonly hostPool: DaemonHostPool
  private remoteHosts: KnownHostStatus[] = []
  private remoteHostsReady = false
  private relayNodesState: ClientRelayNodes | undefined = undefined
  private readonly hostsListeners = new Set<() => void>()
  private readonly hostPairings = new Map<number, (pairing: HostPairingState) => void>()
  private nextHostPair = 1
  private wantsHostBridgeEvents = false
  private wantsBotRemoteEvents = false
  private projects: string[] = []
  private authCommands: string[] = []
  private agentProcesses: ProcessId[] = []
  private remoteStatus: RemoteHostStatus | null = null
  private privateKey: string
  private relayKey: string | null
  /** The account's access token, as the remote host was last given it. */
  private token: string | null = null
  /** The relay token the relays get in its place, once the main relay takes them. */
  private relayToken: string | null = null
  /** The language the hosts were last told, for the text they write. */
  private sentLocale: Locale
  /** The relay, as the remote host was last told, in JSON. */
  private sentRelay: string | null = null
  /** The client relay preference, as the remote host was last told. */
  private sentRelayPreference: string | null = null
  private resetting: Promise<void> | null = null
  private sshPort: number | null
  /** The direct settings the remote host was last given, as JSON. */
  private sentDirect: string | null = null
  /** Whether devices may use the terminal, as the remote host was last told. */
  private sentTerminal: boolean | null = null
  private sentAllowUserForwards: boolean | null = null
  private sentAllowLanForwards: boolean | null = null
  private sentInbox: string | null = null
  private activeUserForwards: ActiveUserForwardTunnel[] = []
  private recentInboxItems: InboxRecentItem[] = []
  private readonly forwardsListeners = new Set<(status: UserForwardsStatus) => void>()
  private readonly inboxListeners = new Set<(status: HostInboxStatus) => void>()
  private sentHostName: string | null = null
  private readonly requests = new Map<number, (message: RemoteHostToMain | null) => void>()
  private nextRequest = 1
  /** The discovery request the owner is asked about now. */
  private discoveryRequest: DiscoveryRequestEvent | null = null
  /** The request the owner said add to (and under what name), waiting for its device to confirm. */
  private ownerAdded: { requestId: number; name: string } | null = null
  private readonly settings: () => SettingsFile
  private readonly statusListeners = new Set<() => void>()
  private readonly attentionListeners = new Set<(message: Attention) => void>()
  private readonly busyListeners = new Set<() => void>()
  /** What waits for the user by session, which each remote host process starts with. */
  private waiting: Record<string, string[]> = {}
  private liveActivity: Extract<HostToMain, { type: 'host:live-activity' }>['activity'] | null =
    null
  private readonly askers = new Map<number, (pairing: PairingState) => void>()
  private nextCode = 1
  private readonly reportRequests = new Map<number, (result: ReportBuildResult) => void>()
  private nextReport = 1
  private readonly agentBusyRequests = new Map<
    number,
    (result: { sessions: BusySession[]; covered: boolean }) => void
  >()
  private nextAgentBusy = 1
  private readonly externalMcpRequests = new Map<
    number,
    (status: ExternalMcpStatus | null) => void
  >()
  private nextExternalMcp = 1
  private readonly terminalBusyRequests = new Map<
    number,
    (result: { terminals: BusyTerminal[]; covered: boolean }) => void
  >()
  private nextTerminalBusy = 1
  private readonly terminalCalls = new Map<number, PendingSubhostCall<TerminalCallAnswer>>()
  private nextTerminalCall = 1
  private readonly deviceCalls = new Map<number, PendingSubhostCall<DeviceCallAnswer>>()
  private nextDeviceCall = 1
  private readonly pendingEndedDeviceSessions = new Set<string>()
  private readonly inflightEndedDeviceSessions = new Set<string>()
  private readonly deferredDeviceReconciles = new Map<
    number,
    { sessionIds: string[]; active: boolean; retry: boolean }
  >()
  private readonly deviceLeaseReconcileRequests = new Map<
    number,
    (endedSessionIds: string[] | null) => void
  >()
  private nextDeviceLeaseReconcileId = 1
  private remoteGeneration = 0
  /** The agent host's log level since detailed records last changed; a restart takes it again. */
  private logLevel: { level: 'debug' | 'info'; verbose: boolean } | null = null
  /** 最近一次从 agent-host 同步的已启用插件权限与标题，remote-host 重启后自动重放。 */
  private pluginPermissions: Record<string, string[]> = {}
  private pluginTitles: Record<string, string> = {}
  private pluginSyncBackends: PluginSyncBackendInfo[] = []
  private readonly syncSnapshotRequests = new Map<
    number,
    (snapshot: HostSyncSnapshot | null) => void
  >()
  private nextSyncSnapshotId = 1
  readonly syncedChanges = new ChangeHandover((requestId) =>
    this.agent.post({ type: 'host:sync-changes-request', requestId }),
  )
  private readonly syncApplyRequests = new Map<
    number,
    (result: HostSyncApplyResult | null) => void
  >()
  private nextSyncApplyId = 1
  private readonly syncBackendRequests = new Map<
    number,
    (answer: PluginSyncBackendAnswer) => void
  >()
  private nextSyncBackendId = 1
  private readonly rebuildSearchRequests = new Map<
    number,
    (result: { ok: boolean; error?: string }) => void
  >()
  private nextRebuildSearchId = 1
  private readonly ownRelayCaps: OwnRelayCapabilities

  constructor(private readonly options: HostsOptions) {
    this.ownRelayCaps = options.ownRelayCaps ?? new OwnRelayCapabilities()
    this.settings = options.settings
    this.privateKey = options.privateKey
    this.relayKey = options.relayKey
    this.sshPort = options.sshPort
    this.sentLocale = this.locale()
    const bundle = (name: string): string => path.join(options.bundleDir, name)
    this.agent = new ForkedHost<MainToHost, HostToMain>({
      log: agentLog,
      modulePath: bundle('agent-host.cjs'),
      socketName: 'agent-host',
      env: {
        ...options.env,
        UV_THREADPOOL_SIZE: options.env.UV_THREADPOOL_SIZE || '16',
      },
      inspector: (url) => options.inspector?.('agent-host', url),
      timings: options.timings,
      initMessage: (socketPath, failedStarts) => ({
        type: 'host:init',
        holdTasks: failedStarts >= HOLD_TASKS_AFTER,
        userDataPath: options.dataPath,
        appVersion: options.version,
        platform: process.platform,
        isPackaged: true,
        nodeRuntime: { command: process.execPath, env: {} },
        fakeAgentPath: options.env.KETTU_FAKE_AGENT || null,
        threadWorkerPath: bundle('thread-worker.cjs'),
        usageWorkerPath: bundle('usage-worker.cjs'),
        agyWorkerPath: bundle('agy-worker.cjs'),
        sessionRouterPath: bundle('session-router.cjs'),
        clineHostPath: bundle('cline-host.cjs'),
        // The package keeps the helpers beside the daemon's own folder, as out/ does.
        hasMainBrowser: false,
        mcpBridgePath: path.join(
          options.bundleDir,
          '..',
          'helpers',
          mcpBridgeFile(process.platform),
        ),
        mcpCommandPath: path.join(options.bundleDir, '..', 'bin', 'kettu'),
        settings: this.buildHostSettings(options.settings()),
        socketPath: socketPath ?? undefined,
        userAgent: daemonUserAgent(options.version, process.platform, process.arch),
        accountId: options.accountId?.() ?? null,
        canResolveSystemProxy: true,
      }),
      startMessages: () => [
        { type: 'host:market-keys', ...options.marketKeys() },
        ...(options.sshVault
          ? [{ type: 'host:ssh-vault' as const, vault: options.sshVault() }]
          : []),
        ...(options.sshSecrets
          ? [{ type: 'host:ssh-secrets' as const, secrets: options.sshSecrets() }]
          : []),
        { type: 'host:market-account', account: options.marketAccount() },
        { type: 'host:account', accountId: options.accountId?.() ?? null },
      ],
      shutdownMessage: { type: 'host:shutdown' },
      readyType: 'host:ready',
      stoppedType: 'host:stopped',
      renewingType: 'host:renewing',
      slowStartType: 'host:slow-start',
      progressType: 'host:startup-progress',
      stuckType: 'host:stuck',
      onReady: () => {
        if (this.logLevel) this.agent.post({ type: 'host:log-level', ...this.logLevel })
        this.flushDeferredDeviceReconciles()
      },
      onMessage: (message) => this.receive(message),
      onExit: (clean) => this.agentExited(clean),
    })
    this.terminal = new ForkedHost<MainToTerminalHost, TerminalHostToMain>({
      log: createLogger('terminal-host'),
      modulePath: bundle('terminal-host.cjs'),
      socketName: 'terminal-host',
      env: options.env,
      inspector: (url) => options.inspector?.('terminal-host', url),
      timings: options.timings,
      initMessage: (socketPath) => ({
        type: 'terminal-host:init',
        platform: process.platform,
        appVersion: options.version,
        locale: this.locale(),
        settings: terminalSettings(options.settings()),
        proxy: options.settings().proxy,
        projects: this.projects,
        authCommands: this.authCommands,
        socketPath: socketPath ?? undefined,
      }),
      shutdownMessage: { type: 'terminal-host:shutdown' },
      readyType: 'terminal-host:ready',
      stoppedType: 'terminal-host:stopped',
      onMessage: (message) => {
        if (message.type === 'terminal-host:answer') {
          this.terminalCalls.get(message.callId)?.settle(message.answer)
        } else if (message.type === 'terminal-host:handed-back') {
          const { sessionId, durationMs } = message
          if (
            typeof sessionId === 'string' &&
            Number.isSafeInteger(durationMs) &&
            durationMs >= 0
          ) {
            this.agent.post({ type: 'host:terminal-handed-back', sessionId, durationMs })
          }
        } else if (message.type === 'terminal-host:busy') {
          this.terminalBusyRequests.get(message.requestId)?.({
            terminals: Array.isArray(message.terminals) ? message.terminals : [],
            covered: true,
          })
        } else if (message.type === 'terminal-host:device-port-closed') {
          // Desktop idle shutdown tracking only; daemon keeps socket-backed hosts running.
        } else {
          log.warn(`Ignored terminal host message "${message.type}"`)
        }
      },
      onExit: () => this.terminalExited(),
    })
    // Mobile devices: started by the first agent call or paired device that needs one.
    this.deviceHost = new ForkedHost<MainToDeviceHost, DeviceHostToMain>({
      log: createLogger('device-host'),
      modulePath: bundle('device-host.cjs'),
      socketName: 'device-host',
      env: options.env,
      inspector: (url) => options.inspector?.('device-host', url),
      timings: options.timings,
      initMessage: (socketPath) => {
        const endedSessionIds = [...this.pendingEndedDeviceSessions]
        this.inflightEndedDeviceSessions.clear()
        for (const sessionId of endedSessionIds) this.inflightEndedDeviceSessions.add(sessionId)
        return {
          type: 'device-host:init',
          platform: process.platform,
          appVersion: options.version,
          locale: this.locale(),
          nodeRuntime: { command: process.execPath, env: {} },
          dataDir: options.dataPath,
          resourcesPath: null,
          allowDevices: true,
          socketPath: socketPath ?? undefined,
          ...(endedSessionIds.length > 0 ? { endedSessionIds } : {}),
          reconcileLeases: true,
        }
      },
      shutdownMessage: { type: 'device-host:shutdown' },
      readyType: 'device-host:ready',
      stoppedType: 'device-host:stopped',
      onReady: () => {
        for (const sessionId of this.inflightEndedDeviceSessions) {
          this.pendingEndedDeviceSessions.delete(sessionId)
        }
        this.inflightEndedDeviceSessions.clear()
        this.flushPendingEndedDeviceSessions()
      },
      onMessage: (message) => {
        if (message.type === 'device-host:answer') {
          this.deviceCalls.get(message.callId)?.settle(message.answer)
        } else if (message.type === 'device-host:handed-back') {
          const { sessionId, durationMs } = message
          if (
            typeof sessionId === 'string' &&
            Number.isSafeInteger(durationMs) &&
            durationMs >= 0
          ) {
            this.agent.post({ type: 'host:device-handed-back', sessionId, durationMs })
          }
        } else if (message.type === 'device-host:reconcile-leases') {
          const { requestId, sessionIds } = message
          if (
            Number.isSafeInteger(requestId) &&
            Array.isArray(sessionIds) &&
            sessionIds.every((id) => typeof id === 'string')
          ) {
            this.runDeviceLeaseReconcile(requestId, sessionIds)
          }
        } else if (message.type === 'device-host:device-port-closed') {
          // Desktop idle shutdown tracking only; daemon keeps socket-backed hosts running.
        } else {
          log.warn(`Ignored device host message "${(message as { type: string }).type}"`)
        }
      },
      onExit: () => this.deviceHostExited(),
    })
    // Plugins' scripts: started when the agent host wakes the first one.
    this.pluginHost = new PluginHost({
      modulePath: bundle('plugin-host.cjs'),
      wasmPath: bundle('quickjs.wasm'),
      env: options.env,
      inspector: (url) => options.inspector?.('plugin-host', url),
      timings: options.timings,
      ready: (socketPath) => this.agent.post({ type: 'host:plugin-port', socketPath }),
    })
    this.hostPool = new DaemonHostPool({
      warn: (message) => log.warn(message),
      opened: (hostId) => {
        const known = this.remoteHosts.find((host) => host.id === hostId)
        const hostName = known ? hostDisplayName(known) : hostId
        this.agent.post({
          type: 'host:bot-remote-event',
          event: { kind: 'host_online', hostId, hostName },
        })
        this.agent.post({
          type: 'host:bridge-event',
          event: { kind: 'host_online', hostId, hostName },
        })
      },
      ended: (hostId) => {
        this.agent.post({
          type: 'host:bot-remote-event',
          event: { kind: 'host_offline', hostId },
        })
        this.agent.post({
          type: 'host:bridge-event',
          event: { kind: 'host_offline', hostId },
        })
      },
      event: (hostId, event) => {
        const typed = event as HostEvent
        if (typed?.type === 'projects.changed') {
          const known = this.remoteHosts.find((host) => host.id === hostId)
          const projects = known
            ? typed.projects
                .filter((p) => !p.missing)
                .map((p) => toHostTargetProject(p, known.platform))
            : undefined
          this.agent.post({
            type: 'host:bot-remote-event',
            event: { kind: 'projects_changed', hostId, ...(projects ? { projects } : {}) },
          })
          return
        }
        if (!this.wantsBotRemoteEvents && !this.wantsHostBridgeEvents) return
        if (typed?.type === 'session.summary') {
          const summary = typed.summary
          if (this.wantsBotRemoteEvents) {
            this.agent.post({
              type: 'host:bot-remote-event',
              event: botRemoteSessionUpdateEvent(hostId, summary),
            })
          }
          if (this.wantsHostBridgeEvents) {
            this.agent.post({
              type: 'host:bridge-event',
              event: { kind: 'session_update', hostId, summary },
            })
          }
        } else if (typed?.type === 'session.removed') {
          if (this.wantsBotRemoteEvents) {
            this.agent.post({
              type: 'host:bot-remote-event',
              event: { kind: 'session_removed', hostId, sessionId: typed.sessionId },
            })
          }
          if (this.wantsHostBridgeEvents) {
            this.agent.post({
              type: 'host:bridge-event',
              event: { kind: 'session_removed', hostId, sessionId: typed.sessionId },
            })
          }
        }
      },
    })
    // Devices reach it through its direct connections, as in the desktop app, not a socket.
    this.remote = new ForkedHost<MainToRemoteHost, RemoteHostToMain>({
      log: remoteLog,
      modulePath: bundle('remote-host.cjs'),
      socketName: null,
      env: options.env,
      inspector: (url) => options.inspector?.('remote-host', url),
      timings: options.timings,
      initMessage: () => ({
        type: 'remote-host:init',
        userDataPath: options.dataPath,
        appVersion: options.version,
        platform: process.platform,
        locale: this.locale(),
        hostName: this.initHostName(),
        systemName: this.options.hostName,
        privateKey: this.privateKey,
        plainTextKey: true,
        direct: this.initDirect(),
        // out/web, beside the daemon's build in out/daemon.
        webRoot: path.join(options.bundleDir, '../web'),
        terminal: this.initTerminal(),
        allowUserForwards: this.initAllowUserForwards(),
        allowLanForwards: this.initAllowLanForwards(),
        inbox: this.initInbox(),
        // The agent host's socket outlives its restarts, so a device's session finds it again.
        agentHostSocket: this.agent.socketPath ?? undefined,
        ...(this.options.deviceKey
          ? {
              device: {
                privateKey: this.options.deviceKey,
                platform: this.options.devicePlatform ?? process.platform,
                kind: 'daemon' as const,
                browser: false,
              },
              reverseHosts: true,
              ...(this.hostPool.socketPath ? { hostPortSocket: this.hostPool.socketPath } : {}),
            }
          : {}),
        sshPort: this.sshPort,
        relay: this.initRelay(),
        push: options.pushUrl,
        waiting: this.waiting,
        ...(this.liveActivity ? { liveActivity: this.liveActivity } : {}),
        account: this.sentAccount(),
        discoverable: this.initDiscoverable(),
        ...(options.daemonInfo ? { daemonInfo: options.daemonInfo } : {}),
      }),
      shutdownMessage: { type: 'remote-host:shutdown', reason: 'stopping' },
      readyType: 'remote-host:ready',
      stoppedType: 'remote-host:stopped',
      onReady: () => {
        if (Object.keys(this.pluginPermissions).length > 0) {
          this.remote.post({
            type: 'remote-host:plugin-permissions',
            permissions: this.pluginPermissions,
            titles: this.pluginTitles,
          })
        }
      },
      onMessage: (message) => this.receiveRemote(message),
      onExit: () => {
        this.remoteGeneration += 1
        this.setRemoteStatus(null)
        if (this.relayNodesState) {
          this.relayNodesState = {
            ...this.relayNodesState,
            official: this.relayNodesState.official.map((node) => ({ ...node, inUse: false })),
            own: this.relayNodesState.own.map((node) => ({ ...node, inUse: false })),
          }
        }
        this.remoteHostsReady = false
        this.setRemoteHosts([])
        this.voidCodes()
        this.failHostPairings('unreachable')
        this.discoveryGone()
        for (const answer of [...this.requests.values()]) answer(null)
      },
    })
  }

  /** The language of the text the daemon and its hosts write, as its settings and system say. */
  private locale(): Locale {
    return resolveLocale(this.settings().general.language, this.options.systemLocale)
  }

  /** Starts the agent host and outbound host pool, then the remote host; the terminal host waits. */
  start(): void {
    // 启动阶段立即探测自建中继能力，使 Bot Webhook 与云同步自建后端在守护进程重启后自动就绪。
    void this.refreshOwnRelayCapabilities()
    const poolReady = this.options.deviceKey
      ? this.hostPool.start().catch((error: unknown) => {
          log.error(
            `Outbound host pool could not start: ${(error as Error)?.message ?? String(error)}`,
          )
          return null
        })
      : Promise.resolve(null)
    Promise.all([this.agent.ready(), poolReady]).then(
      () => this.remote.start(),
      () => log.error('Remote access does not start, since the agent host does not'),
    )
  }

  /** A host's socket once it is ready; rejects with `isUnavailable` when it cannot run. */
  async socket(name: HostName): Promise<string> {
    const host = name === 'agent' ? this.agent : this.terminal
    await host.ready()
    return host.socketPath!
  }

  status(): Record<HostName | 'remote', HostStatus> {
    const of = (host: AnyHost): HostStatus => ({
      state: host.state,
      pid: host.pid,
      restarts: host.restarts,
    })
    return { agent: of(this.agent), terminal: of(this.terminal), remote: of(this.remote) }
  }

  /** How many devices have a session open, or null while remote access is not running. */
  connectedDevices(): number | null {
    return this.remoteStatus?.online.length ?? null
  }

  /** The paired devices, as the remote host last reported them. */
  devices(): DeviceSummary[] {
    const status = this.remoteStatus
    if (!status) throw new ControlError('unavailable', 'Remote access is not running')
    return status.devices.map((device) => ({
      id: device.id,
      name: device.name,
      kind: device.kind,
      platform: device.platform,
      connected: status.online.includes(device.id),
      lastConnectedAt: device.lastConnectedAt,
      ...(otherAccount(device, this.options.accountId?.() ?? null) ? { otherAccount: true } : {}),
    }))
  }

  /** Per-ID access key map for self-hosted relays, falling back to legacy single-key accessor. */
  private ownRelayKeys(): Readonly<Record<string, string>> {
    const map = this.options.accessKeys?.()
    if (map) return map
    const legacy = this.options.accessKey()
    return legacy ? { default: legacy } : {}
  }

  /** Primary enabled (or first saved) self-hosted relay access key, or null. */
  private primaryOwnRelayKey(file: SettingsFile = this.settings()): string | null {
    const keys = this.ownRelayKeys()
    const enabled = orderedEnabledOwnRelays(file.remote)
    for (const entry of enabled) {
      if (keys[entry.id]) return keys[entry.id]!
    }
    for (const entry of file.remote.ownRelays) {
      if (keys[entry.id]) return keys[entry.id]!
    }
    return this.options.accessKey()
  }

  /** Remote access as Settings shows it, which is on while the remote host runs. */
  remoteAccess(): RemoteStatus {
    const status = this.remoteStatus
    return {
      state: status ? 'on' : this.remote.state === 'failed' ? 'failed' : 'starting',
      hostName: this.hostName(),
      systemName: this.options.hostName,
      devices: status?.devices ?? [],
      online: status?.online ?? [],
      ...withSessions(status?.sessions),
      plainTextKey: true,
      service: true,
      direct: status?.direct ?? { state: 'off' },
      relay: this.relayReport(),
      ownRelayKeyEnd: accessKeyEnd(this.primaryOwnRelayKey()),
      account: this.options.accountId?.() ?? null,
    }
  }

  /** The relays as Settings and `kettu status` show them. */
  relayReport(): RelayReport {
    const remote = this.settings().remote
    const keys = this.ownRelayKeys()
    const liveOwnById = new Map(
      (this.remoteStatus?.ownRelays ?? []).map((entry) => [entry.id ?? 'default', entry]),
    )
    const liveOwnByUrl = new Map(
      (this.remoteStatus?.ownRelays ?? [])
        .filter((entry) => typeof entry.url === 'string')
        .map((entry) => [entry.url!, entry]),
    )
    const ownRelays: OwnRelayReport[] = remote.ownRelays.map((config) => {
      const live = liveOwnById.get(config.id) ?? liveOwnByUrl.get(config.url) ?? null
      const cachedFeatures = this.ownRelayCaps.peek(config.url, config.pin)
      const features = live?.features ?? (cachedFeatures ? [...cachedFeatures] : undefined)
      return {
        id: config.id,
        name: config.name,
        url: config.url,
        enabled: config.enabled,
        pinned: config.pin !== null,
        version: live?.version ?? null,
        rtt: live?.rtt ?? null,
        web: live?.web ?? false,
        keyEnd: accessKeyEnd(keys[config.id] ?? null),
        ...(live?.connection ? { connection: live.connection } : {}),
        ...(features ? { features } : {}),
      }
    })
    return relayReport({
      official: remote.relay,
      officialEnabled: remote.officialRelay,
      communityEnabled: remote.communityRelay,
      mode: remote.relayMode,
      order: remote.relayOrder,
      ownEnabled: remote.ownRelayEnabled,
      // The daemon has no switch for Kettu's services.
      cloud: true,
      signedIn: this.options.signedIn(),
      accountProblem: this.options.accountProblem ?? null,
      relays: this.remoteStatus?.relays ?? [],
      ...(this.remoteStatus?.officialRelays
        ? { officialRelays: this.remoteStatus.officialRelays }
        : {}),
      ...(this.remoteStatus?.communityRelays
        ? { communityRelays: this.remoteStatus.communityRelays }
        : {}),
      ...(this.remoteStatus?.availableRelays
        ? { available: this.remoteStatus.availableRelays }
        : {}),
      own: remote.ownRelay,
      ownStatus: this.remoteStatus?.ownRelay ?? null,
      keyEnd: accessKeyEnd(this.primaryOwnRelayKey()),
      ...(ownRelays.length > 0 ? { ownRelays } : {}),
    })
  }

  /** The relays and routing policy to sign in to, as the settings and keys are now. */
  private relayInit(): {
    enabled: boolean
    officialEnabled: boolean
    communityEnabled: boolean
    mode: RelayRoutingMode
    order: string[]
    own: OwnRelayInit | null
    owns: OwnRelayInit[]
    relayGroups?: RelayGroup[]
    regions: string[] | null
  } {
    const remote = this.settings().remote
    const relayGroups = this.options.relayGroups?.()
    return {
      ...relayComboInit(remote, true, this.ownRelayKeys()),
      ...(relayGroups !== undefined ? { relayGroups } : {}),
      regions: remote.relayRegions,
    }
  }

  /** Seeds self-hosted relay capabilities after `checkOwnRelay` succeeds. */
  seedOwnRelayFeatures(
    url: string,
    pin: string | null,
    features: readonly string[] | undefined,
  ): void {
    this.ownRelayCaps.seed(url, pin, features)
    this.pushAgentSettings()
    this.options.ownRelayCapsChanged?.()
  }

  /** Reads cached feature flags for a self-hosted relay (used for `sync` and `webhooks` support). */
  ownRelayFeatures(url: string, pin: string | null): readonly string[] | null {
    return this.ownRelayCaps.peek(url, pin)
  }

  /** Idempotently probes capabilities for all enabled self-hosted relays within `waitMs`. */
  async ensureOwnRelayCapabilities(
    waitMs = OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS,
  ): Promise<readonly string[] | null> {
    const file = this.settings()
    const keys = this.ownRelayKeys()
    const active = orderedEnabledOwnRelays(file.remote).filter((entry) => Boolean(keys[entry.id]))
    if (active.length === 0) return null
    const results = await Promise.all(
      active.map((entry) => {
        const before = this.ownRelayCaps.peek(entry.url, entry.pin)
        return this.ownRelayCaps.ensureWithin(
          entry.url,
          entry.pin,
          waitMs,
          (features, timedOut) => {
            if (!sameRelayFeatureList(before, features)) {
              this.pushAgentSettings()
              if (timedOut) {
                this.options.ownRelayCapsChanged?.()
              }
            }
          },
        )
      }),
    )
    return results[0] ?? null
  }

  /** 订阅出向已配对主机列表在线状态变化，供云同步感知在线对端设备。 */
  onHostsChanged(listener: () => void): () => void {
    this.hostsListeners.add(listener)
    return () => this.hostsListeners.delete(listener)
  }

  /** 返回当前在线的已配对对端主机列表，供云同步热推与主密钥交接使用。 */
  onlinePeers(): ConfigSyncOnlinePeer[] {
    return this.remoteHosts
      .filter((host) => !host.removed && host.connection.state === 'online')
      .map((host) => ({
        hostId: host.id,
        name: hostDisplayName(host),
        platform: host.platform,
      }))
  }

  /** 向 agent-host 请求读取托管同步域快照；未就绪或超时时返回 null 优雅降级。 */
  readConfigSyncSnapshot(timeoutMs = 15_000): Promise<HostSyncSnapshot | null> {
    if (this.agent.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextSyncSnapshotId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncSnapshotRequests.delete(requestId)
        resolve(null)
      }, timeoutMs)
      this.syncSnapshotRequests.set(requestId, (snapshot) => {
        clearTimeout(timer)
        resolve(snapshot)
      })
      if (!this.agent.post({ type: 'host:sync-snapshot-request', requestId })) {
        this.syncSnapshotRequests.get(requestId)?.(null)
        this.syncSnapshotRequests.delete(requestId)
      }
    })
  }

  /** 将远端云同步变更下发至 agent-host 真实存储落盘；未就绪或超时返回 null。 */
  applyConfigSyncChanges(
    request: HostSyncApplyRequest,
    timeoutMs = 30_000,
  ): Promise<HostSyncApplyResult | null> {
    if (this.agent.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextSyncApplyId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncApplyRequests.delete(requestId)
        resolve(null)
      }, timeoutMs)
      this.syncApplyRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (!this.agent.post({ type: 'host:sync-apply-request', requestId, request })) {
        this.syncApplyRequests.get(requestId)?.(null)
        this.syncApplyRequests.delete(requestId)
      }
    })
  }

  /** 返回当前已启用插件声明的第三方同步后端列表副本。 */
  listPluginSyncBackends(): PluginSyncBackendInfo[] {
    return this.pluginSyncBackends.map((item) => ({ ...item }))
  }

  /** Asks agent-host to rebuild and compact search.db online without modifying threads.db. */
  rebuildSearchIndex(timeoutMs = 120_000): Promise<void> {
    if (this.agent.state !== 'ready') {
      return Promise.reject(new Error('Agent host is not ready'))
    }
    const requestId = this.nextRebuildSearchId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rebuildSearchRequests.delete(requestId)
        reject(new Error(`Search index rebuild timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      this.rebuildSearchRequests.set(requestId, (result) => {
        clearTimeout(timer)
        if (result.ok) resolve()
        else reject(new Error(result.error ?? 'Failed to rebuild search index'))
      })
      if (!this.agent.post({ type: 'host:storage-rebuild-search-request', requestId })) {
        this.rebuildSearchRequests.get(requestId)?.({
          ok: false,
          error: 'Agent host is not ready',
        })
        this.rebuildSearchRequests.delete(requestId)
      }
    })
  }

  /** 经 agent-host 调用指定第三方同步后端插件的 `sync.*` 事件处理器。 */
  invokePluginSyncBackend(
    call: PluginSyncBackendCall,
    timeoutMs = 30_000,
  ): Promise<PluginSyncBackendAnswer> {
    if (this.agent.state !== 'ready') {
      return Promise.resolve({
        ok: false,
        code: 'unavailable',
        message: 'Agent host is not ready',
      })
    }
    const requestId = this.nextSyncBackendId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncBackendRequests.delete(requestId)
        resolve({ ok: false, code: 'timeout', message: 'Sync backend plugin call timed out' })
      }, timeoutMs)
      this.syncBackendRequests.set(requestId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      if (!this.agent.post({ type: 'host:sync-backend-call', requestId, call })) {
        this.syncBackendRequests.get(requestId)?.({
          ok: false,
          code: 'unavailable',
          message: 'Agent host is not ready',
        })
        this.syncBackendRequests.delete(requestId)
      }
    })
  }

  /** 经 remote-host 向在线配对主机热推配置同步增量通知。 */
  sendSyncPeerNotification(notification: RemoteSyncPeerNotificationWire): boolean {
    return this.remote.post({ type: 'remote-host:sync-notify', notification })
  }

  /** 经 remote-host 向指定在线配对主机发起 Noise 通道同步主密钥交接请求。 */
  async requestSyncKeyHandoff(params: {
    hostId: string
    accountId: string
    targetDeviceId: string
    nonce: string
    ttlMs?: number
  }): Promise<RemoteSyncHandoffResult> {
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
      (params.ttlMs ?? 60_000) + 5_000,
    )
    if (answer?.type !== 'remote-host:sync-handoff-result') {
      return { ok: false, code: 'timeout', message: 'Key handoff request timed out' }
    }
    return answer.result
  }

  /** 应答入站同步主密钥交接确认（高信任自动批准或人工确认）。 */
  answerSyncKeyHandoffConfirm(
    confirmId: number,
    approved: boolean,
    masterKeyBase64?: string,
  ): boolean {
    return this.remote.post({
      type: 'remote-host:sync-handoff-confirm-answer',
      confirmId,
      approved,
      ...(approved && masterKeyBase64 ? { masterKeyBase64 } : {}),
    })
  }

  private buildHostSettings(file: SettingsFile = this.settings()) {
    const keys = this.ownRelayKeys()
    const orderedOwn = orderedEnabledOwnRelays(file.remote)
    const ownRelays = orderedOwn.map((entry) => ({
      id: entry.id,
      url: entry.url,
      pin: entry.pin,
      enabled: entry.enabled,
      key: keys[entry.id] ?? null,
      features: this.ownRelayCaps.peek(entry.url, entry.pin),
    }))
    const own = file.remote.ownRelay
    const resolved = resolveBotWebhookRoute({
      cloudEnabled: true,
      signedIn: this.options.signedIn(),
      officialRelayEnabled: file.remote.relay,
      officialAccessToken: null,
      ownRelayEnabled: file.remote.ownRelayEnabled,
      ownRelay: own,
      ownRelayKey: this.primaryOwnRelayKey(file),
      ownRelayFeatures: own ? this.ownRelayCaps.peek(own.url, own.pin) : null,
      ownRelays,
      webhookRelayId: file.remote.webhookRelayId,
    })
    return {
      ...hostSettings(file, this.options.systemLocale),
      webhookRoute: resolved.info,
    }
  }

  private pushAgentSettings(file: SettingsFile = this.settings()): void {
    this.agent.post({
      type: 'host:settings',
      settings: this.buildHostSettings(file),
    })
  }

  private refreshOwnRelayCapabilities(): Promise<readonly string[] | null> {
    const file = this.settings()
    const active = orderedEnabledOwnRelays(file.remote)
    if (active.length === 0) return Promise.resolve(null)
    return Promise.all(active.map((entry) => this.ownRelayCaps.ensure(entry.url, entry.pin))).then(
      (results) => {
        this.pushAgentSettings()
        this.options.ownRelayCapsChanged?.()
        return results[0] ?? null
      },
    )
  }

  /** Tells the remote host when the relay to use changed; each start reads it. */
  relayChanged(): void {
    const relay = this.relayInit()
    const sent = JSON.stringify(relay)
    if (sent !== this.sentRelay) {
      if (
        this.remote.post({
          type: 'remote-host:relay',
          enabled: relay.enabled,
          officialEnabled: relay.officialEnabled,
          communityEnabled: relay.communityEnabled,
          mode: relay.mode,
          order: relay.order,
          own: relay.own,
          owns: relay.owns,
          ...(relay.relayGroups !== undefined ? { relayGroups: relay.relayGroups } : {}),
          regions: relay.regions,
        })
      ) {
        this.sentRelay = sent
      }
    }
    this.pushAgentSettings()
    if (orderedEnabledOwnRelays(this.settings().remote).length > 0) {
      void this.refreshOwnRelayCapabilities()
    } else {
      this.options.ownRelayCapsChanged?.()
    }
    this.directChanged()
    for (const listener of [...this.statusListeners]) listener()
  }

  /** Tells the remote host when the client-side relay preference changed; each start reads it. */
  relayPreferenceChanged(): void {
    const preference = this.settings().remote.relayPreference
    if (preference === this.sentRelayPreference) return
    if (this.remote.post({ type: 'remote-host:relay-preference', preference })) {
      this.sentRelayPreference = preference
    }
  }

  /** The account the remote host was last told of, which each start reads anew. */
  private account: string | null = null

  private sentAccount(): string | null {
    this.account = this.options.accountId?.() ?? null
    return this.account
  }

  /** The daemon signed in to another account, or out: the remote and agent hosts hear it. */
  accountChanged(): void {
    const account = this.options.accountId?.() ?? null
    if (account === this.account) return
    this.account = account
    this.agent.post({ type: 'host:account', accountId: account })
    this.pushAgentSettings()
    this.remote.post({ type: 'remote-host:account', account })
  }

  /**
   * A fresh access token, or null once signed out, which closes every relay socket; with the relay
   * token the relays get in its place once the main relay takes them.
   */
  setToken(token: string | null, relay: string | null = null): void {
    if (token === this.token && relay === this.relayToken) return
    this.token = token
    this.relayToken = relay
    this.remote.post({ type: 'remote-host:token', token, relay })
    // Without a sign-in, direct connections are the devices' only way, and held on.
    this.directChanged()
  }

  /** Tries every relay now, after a conflict or an error. */
  retryRelay(): void {
    this.remote.post({ type: 'remote-host:relay-retry' })
  }

  /** The computer woke from sleep or the wall clock jumped: wakes relay and host connections. */
  resume(): void {
    this.remote.post({ type: 'remote-host:resume' })
  }

  /** Measures latency to every official relay region and refreshes host region status. */
  async measureRelays(): Promise<void> {
    if (!this.remoteStatus) return
    await this.request(
      (requestId) => ({ type: 'remote-host:relay-measure', requestId }),
      MEASURE_TIMEOUT_MS,
    )
  }

  /** Calls `listener` whenever the remote host reports, or goes; returns how to stop. */
  onRemoteChanged(listener: () => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  /** Calls `listener` with what the agent host says needs the user; returns how to stop. */
  onAttention(listener: (message: Attention) => void): () => void {
    this.attentionListeners.add(listener)
    return () => this.attentionListeners.delete(listener)
  }

  /** Calls `listener` whenever the agent host reports a busy-session count change. */
  onBusyChanged(listener: () => void): () => void {
    this.busyListeners.add(listener)
    return () => this.busyListeners.delete(listener)
  }

  /** Calls `listener` whenever active user forwards or switch state changes. */
  onForwardsChanged(listener: (status: UserForwardsStatus) => void): () => void {
    this.forwardsListeners.add(listener)
    return () => this.forwardsListeners.delete(listener)
  }

  /** Calls `listener` whenever host inbox status or recent items change. */
  onInboxChanged(listener: (status: HostInboxStatus) => void): () => void {
    this.inboxListeners.add(listener)
    return () => this.inboxListeners.delete(listener)
  }

  userForwardsStatus(): UserForwardsStatus {
    return {
      enabled: this.settings().remote.allowUserForwards,
      activeTunnels: [...this.activeUserForwards],
    }
  }

  disconnectAllUserForwards(): UserForwardsStatus {
    this.remote.post({ type: 'remote-host:user-forwards-drop' })
    if (this.activeUserForwards.length > 0) {
      this.activeUserForwards = []
      this.emitForwardsChanged()
    }
    return this.userForwardsStatus()
  }

  async listListeningPorts(): Promise<DiscoveredLoopbackPort[]> {
    const reply = await this.request(
      (requestId) => ({ type: 'remote-host:list-ports', requestId }),
      5_000,
    )
    if (reply?.type !== 'remote-host:ports-list' || !Array.isArray(reply.ports)) return []
    return reply.ports
  }

  async inboxStatus(): Promise<HostInboxStatus> {
    const inbox = this.settings().remote.inbox
    const defaultDir = path.join(
      safeHome(this.options.env) ?? this.options.dataPath,
      'Downloads',
      DEFAULT_INBOX_DIR_NAME,
    )
    const customDir = inbox.dir?.trim() || null
    const resolvedDir = customDir ?? defaultDir
    let freeBytes: number | null = null
    let probe = resolvedDir
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const stats = await statfs(probe)
        const avail = Number(stats.bavail) * Number(stats.bsize)
        freeBytes = Number.isFinite(avail) && avail >= 0 ? Math.floor(avail) : null
        break
      } catch {
        const parent = path.dirname(probe)
        if (parent === probe) break
        probe = parent
      }
    }
    return {
      resolvedDir,
      defaultDir,
      isCustomDir: customDir !== null,
      freeBytes,
      requireConfirm: inbox.requireConfirm,
      canAsk: false,
      minFreeBytes: inbox.minFreeBytes,
      activeTransfers: 0,
      recent: [...this.recentInboxItems],
    }
  }

  /** Renames a device, settled once persisted and reported; false when unknown or not running. */
  async renameDevice(id: string, name: string): Promise<boolean> {
    if (!this.remoteStatus?.devices.some((device) => device.id === id)) return false
    const answer = await this.request((requestId) => ({
      type: 'remote-host:rename-device',
      requestId,
      id,
      name,
    }))
    return answer?.type === 'remote-host:device-renamed' && answer.renamed === true
  }

  /**
   * Removes every device, telling each, and gives the host a new identity, which the remote host
   * restarts on, so every device has to pair again, as main's reset. Rejects while remote access
   * is not running.
   */
  resetRemote(): Promise<void> {
    this.resetting ??= this.reset().finally(() => (this.resetting = null))
    return this.resetting
  }

  private async reset(): Promise<void> {
    if (!this.remoteStatus) throw new ControlError('unavailable', 'Remote access is not running')
    const answer = await this.request((requestId) => ({ type: 'remote-host:reset', requestId }))
    if (answer?.type !== 'remote-host:reset') {
      throw new ControlError('unavailable', 'The remote host did not reset')
    }
    this.privateKey = await this.options.newIdentity()
    this.relayKey = await this.options.newRelayKey()
    log.info('Reset remote access to a new identity')
    await this.remote.renew()
  }

  /** A device's activity, newest first; none when it cannot be read. */
  async activity(id: string): Promise<DeviceActivity[]> {
    const answer = await this.request((requestId) => ({
      type: 'remote-host:activity',
      requestId,
      id,
    }))
    if (answer?.type !== 'remote-host:activity' || !Array.isArray(answer.events)) return []
    return answer.events.slice(0, MAX_ACTIVITY)
  }

  /** The agent host's log level and detailed records, which a restart keeps. */
  setLogLevel(level: 'debug' | 'info', verbose: boolean): void {
    this.logLevel = { level, verbose }
    this.agent.post({ type: 'host:log-level', level, verbose })
  }

  /** Whether the agent host runs, to build a report with its sessions and agents. */
  agentReady(): boolean {
    return this.agent.state === 'ready'
  }

  /** Waits up to `timeoutMs` for an already starting or restarting agent host to become ready. */
  private waitForAgentReady(timeoutMs: number): Promise<boolean> {
    if (this.agent.state === 'ready') return Promise.resolve(true)
    if (timeoutMs <= 0 || (this.agent.state !== 'starting' && this.agent.state !== 'waiting')) {
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (ready: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ready)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      this.agent.ready().then(
        () => finish(this.agent.state === 'ready'),
        () => finish(false),
      )
    })
  }

  /** 向 agent-host 请求对外开放 Kettu MCP 的最新实时状态（可选同步轮换本地 HTTP 令牌）。 */
  async externalMcpStatus(
    rotateToken = false,
    timeoutMs = 10_000,
    retry = false,
    waitForReadyMs = 0,
  ): Promise<ExternalMcpStatus | null> {
    if (this.agent.state !== 'ready') {
      if (waitForReadyMs <= 0 || !(await this.waitForAgentReady(waitForReadyMs))) {
        return null
      }
      if (!this.agentReady()) return null
    }
    const requestId = this.nextExternalMcp++
    return new Promise((resolve) => {
      const done = (status: ExternalMcpStatus | null): void => {
        clearTimeout(timer)
        this.externalMcpRequests.delete(requestId)
        resolve(status)
      }
      const timer = setTimeout(() => done(null), timeoutMs)
      this.externalMcpRequests.set(requestId, done)
      if (
        !this.agent.post({
          type: 'host:external-mcp-status-request',
          requestId,
          ...(rotateToken ? { rotateToken: true } : {}),
          ...(retry ? { retry: true } : {}),
        })
      ) {
        done(null)
      }
    })
  }

  /** 查询 agent-host 上的活跃会话，并标明本次探测是否完整确认（超时、过渡态或宿主退出时 covered 为 false）。 */
  busySessionsChecked(timeoutMs: number): Promise<{ sessions: BusySession[]; covered: boolean }> {
    if (isInactiveHostState(this.agent.state)) {
      return Promise.resolve({ sessions: [], covered: true })
    }
    if (this.agent.state !== 'ready') {
      return Promise.resolve({ sessions: [], covered: false })
    }
    const requestId = this.nextAgentBusy++
    return new Promise((resolve) => {
      const done = (result: { sessions: BusySession[]; covered: boolean }): void => {
        clearTimeout(timer)
        this.agentBusyRequests.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => done({ sessions: [], covered: false }), timeoutMs)
      this.agentBusyRequests.set(requestId, done)
      if (!this.agent.post({ type: 'host:busy-request', requestId })) {
        done({ sessions: [], covered: false })
      }
    })
  }

  /** Working sessions on the agent host, or none when unavailable or silent past `timeoutMs`. */
  busySessions(timeoutMs: number): Promise<BusySession[]> {
    return this.busySessionsChecked(timeoutMs).then((result) => result.sessions)
  }

  /** Busy foreground terminals and shell background children on the terminal host. */
  busyTerminals(timeoutMs: number, excludePids?: readonly number[]): Promise<BusyTerminal[]> {
    return this.busyTerminalsChecked(timeoutMs, excludePids).then((result) => result.terminals)
  }

  /** 查询终端宿主上的活跃终端与后台子进程，并标明本次探测是否完整覆盖（超时、过渡态或宿主退出时 covered 为 false）。 */
  busyTerminalsChecked(
    timeoutMs: number,
    excludePids?: readonly number[],
  ): Promise<{ terminals: BusyTerminal[]; covered: boolean }> {
    if (isInactiveHostState(this.terminal.state)) {
      return Promise.resolve({ terminals: [], covered: true })
    }
    if (this.terminal.state !== 'ready') return Promise.resolve({ terminals: [], covered: false })
    const requestId = this.nextTerminalBusy++
    return new Promise((resolve) => {
      const done = (result: { terminals: BusyTerminal[]; covered: boolean }): void => {
        clearTimeout(timer)
        this.terminalBusyRequests.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => done({ terminals: [], covered: false }), timeoutMs)
      this.terminalBusyRequests.set(requestId, done)
      const payload =
        excludePids && excludePids.length > 0
          ? {
              type: 'terminal-host:busy-request' as const,
              requestId,
              excludePids: [...excludePids],
            }
          : { type: 'terminal-host:busy-request' as const, requestId }
      if (!this.terminal.post(payload)) done({ terminals: [], covered: false })
    })
  }

  /** A problem report's bundle, which the agent host writes into the data folder. */
  report(params: ReportParams): Promise<ReportBuildResult> {
    const down: ReportBuildResult = {
      ok: false,
      reason: 'failed',
      message: t('agentHost.down'),
    }
    if (this.agent.state !== 'ready') return Promise.resolve(down)
    const requestId = this.nextReport++
    return new Promise((resolve) => {
      const timer = setTimeout(() => answer(late), REPORT_TIMEOUT_MS)
      const late: ReportBuildResult = {
        ok: false,
        reason: 'failed',
        message: t('agentHost.silent'),
      }
      const answer = (result: ReportBuildResult): void => {
        clearTimeout(timer)
        this.reportRequests.delete(requestId)
        resolve(result)
      }
      this.reportRequests.set(requestId, answer)
      if (!this.agent.post({ type: 'host:report-request', requestId, ...params })) answer(down)
    })
  }

  /** Starts the agent or terminal host again once it failed; false in any other state. */
  restart(name: HostName): boolean {
    return (name === 'agent' ? this.agent : this.terminal).restart()
  }

  /** Tells the owner's devices something of the host: every one but `except`, or only `deviceId`. */
  adminEvent(event: HostAdminEvent, deviceId: string | null, except?: string): void {
    this.remote.post({
      type: 'remote-host:admin-event',
      event,
      deviceId,
      ...(except === undefined ? {} : { except }),
    })
  }

  /** The request of a device of the account that waits now, if any. */
  pendingDiscovery(): DiscoveryRequestEvent | null {
    return discoveryNow(this.discoveryRequest)
  }

  /** Whether the owner already said add to the request that waits, so only its device is left. */
  discoveryAdded(): boolean {
    return (
      this.ownerAdded !== null && this.ownerAdded.requestId === this.discoveryRequest?.requestId
    )
  }

  /** The name the owner approved for the waiting discovery request, if any. */
  discoveryAddedName(): string | null {
    return this.discoveryAdded() ? this.ownerAdded!.name : null
  }

  /**
   * An answer to that request, from the CLI or, under `by`, a paired device: true when it counted.
   */
  async answerDiscovery(
    discoveryId: number,
    add: boolean,
    name: string,
    by: DiscoveryApprover | null = null,
  ): Promise<boolean> {
    if (this.discoveryRequest?.requestId !== discoveryId) return false
    const answer = await this.request((requestId) => ({
      type: 'remote-host:discovery-answer',
      requestId,
      discoveryId,
      add,
      name,
      by,
    }))
    const counted = answer?.type === 'remote-host:discovery-answer' && answer.counted === true
    if (counted && add) this.ownerAdded = { requestId: discoveryId, name }
    return counted
  }

  /** Whether devices of the account find this computer on the relay, as the setting is now. */
  private sentDiscoverable: boolean | null = null

  private initDiscoverable(): boolean {
    this.sentDiscoverable = this.settings().remote.discoverable
    return this.sentDiscoverable
  }

  private discoverableChanged(): void {
    const enabled = this.settings().remote.discoverable
    if (enabled === this.sentDiscoverable) return
    if (this.remote.post({ type: 'remote-host:discoverable', enabled })) {
      this.sentDiscoverable = enabled
    }
  }

  /** The remote host went, and the request with it. */
  private discoveryGone(): void {
    const request = this.discoveryRequest
    this.discoveryRequest = null
    this.ownerAdded = null
    if (!request) return
    const { requestId } = request
    this.options.discoveryChanged?.({ requestId, request: { state: 'closed', reason: 'stopped' } })
  }

  /** The sign-in changed, so the Marketplace tools are listed or not. */
  marketAccountChanged(): void {
    this.agent.post({ type: 'host:market-account', account: this.options.marketAccount() })
  }

  /** The Marketplace's key store changed; all of it goes to the agent host. */
  marketKeysChanged(contents: MarketKeysPush): void {
    this.agent.post({ type: 'host:market-keys', ...contents })
  }

  /** Ends the protocol bridge the host runs, whose component was recalled. */
  stopProtocolBridge(): void {
    this.agent.post({ type: 'protocol-bridge-stop' })
  }

  /** Pushes updated Managed SSH topology snapshot to agent-host. */
  sshVaultChanged(vault: SshVaultSnapshot): void {
    this.agent.post({ type: 'host:ssh-vault', vault })
  }

  /** Pushes updated Managed SSH secrets directly into agent-host memory. */
  sshSecretsChanged(secrets: SshSecretsPush): void {
    this.agent.post({ type: 'host:ssh-secrets', secrets })
  }

  /** Passes a change of the settings to the hosts that read it, as main does. */
  settingsChanged(changed: ReadonlySet<SettingsSection>): void {
    const settings = this.settings()
    // The agent host reads `general.sessionTitles`, `general.lightModel`,
    // `general.localizeUpstreamTitles`, `general.sessionTitleConstraints`,
    // `general.thinkingTranslationModel`, `general.scratchRoot`, `general.scratchSessionSubdirs`,
    // and the language, which `reachesHost` leaves.
    if (reachesHost(changed) || changed.has('general') || changed.has('remote')) {
      this.pushAgentSettings(settings)
    }
    // Hosts that are not running read it when they start.
    const locale = this.locale()
    if (locale !== this.sentLocale) {
      this.sentLocale = locale
      this.terminal.post({ type: 'terminal-host:locale', locale })
      this.deviceHost.post({ type: 'device-host:locale', locale })
      this.remote.post({ type: 'remote-host:locale', locale })
    }
    if (changed.has('remote')) {
      this.directChanged()
      this.terminalChanged()
      this.userForwardsChanged()
      this.inboxChanged()
      this.relayChanged()
      this.relayPreferenceChanged()
      this.discoverableChanged()
      const name = this.hostName()
      if (name !== this.sentHostName && this.remote.post({ type: 'remote-host:host-name', name })) {
        this.sentHostName = name
      }
    }
    // After the remote host, so devices hear why their terminals close.
    if (changed.has('terminal') || changed.has('remote')) {
      this.terminal.post({ type: 'terminal-host:settings', settings: terminalSettings(settings) })
    }
    if (changed.has('proxy')) {
      this.terminal.post({ type: 'terminal-host:proxy', proxy: settings.proxy })
    }
  }

  /**
   * Adds a device whose key came over an SSH login, which proves it is the owner's, settled once
   * the remote host reports it added.
   */
  async addDevice(device: NewDevice): Promise<void> {
    const id = await deviceId(Buffer.from(device.publicKey, 'base64'))
    await this.untilRemote(
      () =>
        this.remoteStatus?.devices.some(
          (paired) => paired.id === id && paired.name === device.name,
        ) === true,
      () => this.remote.post({ type: 'remote-host:add-device', device }),
      'The remote host did not report it added',
    )
  }

  /** This computer's host X25519 public key in base64 once remote access has started. */
  publicKey(): string | null {
    return this.remoteStatus?.publicKey ?? null
  }

  /** What a computer adding this one over SSH connects with; throws while it cannot. */
  sshInfo(): { publicKey: string; port: number } {
    const status = this.remoteStatus
    if (!status) throw new ControlError('unavailable', 'Remote access is not running')
    if (status.sshPort === undefined || status.sshPort === null) {
      throw new ControlError('unavailable', 'Channels through SSH cannot listen on this computer')
    }
    return { publicKey: status.publicKey, port: status.sshPort }
  }

  /**
   * Posts what `post` sends and settles once a report makes `done` true; rejects when the remote
   * host does not run, stops or does not report it in time.
   */
  private untilRemote(done: () => boolean, post: () => boolean, late: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => settle(new ControlError('unavailable', late)),
        REMOVE_TIMEOUT_MS,
      )
      const listener = (): void => {
        if (done()) settle(null)
        else if (!this.remoteStatus)
          settle(new ControlError('unavailable', 'Remote access stopped'))
      }
      const settle = (error: Error | null): void => {
        clearTimeout(timer)
        this.statusListeners.delete(listener)
        if (error) reject(error)
        else resolve()
      }
      this.statusListeners.add(listener)
      if (!this.remoteStatus || !post()) {
        settle(new ControlError('unavailable', 'Remote access is not running'))
      }
    })
  }

  /** Forgets a device and closes its sessions, settled once the remote host reports it gone. */
  async removeDevice(id: string): Promise<void> {
    if (!this.devices().some((device) => device.id === id)) {
      throw new ControlError('not_found', `No device ${id} is paired with this computer`)
    }
    const gone = (): boolean =>
      this.remoteStatus !== null && !this.remoteStatus.devices.some((device) => device.id === id)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => settle(new ControlError('unavailable', 'The remote host did not report it removed')),
        REMOVE_TIMEOUT_MS,
      )
      const listener = (): void => {
        if (gone()) settle(null)
        else if (!this.remoteStatus)
          settle(new ControlError('unavailable', 'Remote access stopped'))
      }
      const settle = (error: Error | null): void => {
        clearTimeout(timer)
        this.statusListeners.delete(listener)
        if (error) reject(error)
        else resolve()
      }
      this.statusListeners.add(listener)
      if (!this.remote.post({ type: 'remote-host:remove-device', id })) {
        settle(new ControlError('unavailable', 'Remote access is not running'))
      }
    })
  }

  /**
   * Opens a pairing code, voiding any other; `listener` hears its progress until it is added or
   * void. Throws while remote access is not running.
   */
  pair(listener: (pairing: PairingState) => void): number {
    const codeId = this.nextCode++
    if (!this.remoteStatus || !this.remote.post({ type: 'remote-host:pair', codeId })) {
      throw new ControlError('unavailable', 'Remote access is not running')
    }
    this.askers.set(codeId, listener)
    return codeId
  }

  /** The asker went, which voids its code. */
  closePairing(codeId: number): void {
    if (this.askers.delete(codeId)) this.remote.post({ type: 'remote-host:pair-close', codeId })
  }

  /** The answer to the device the code's asker was asked about. */
  answerPairing(codeId: number, add: boolean, name: string, attempt?: string): void {
    if (!this.askers.has(codeId)) throw new ControlError('not_found', 'The code is not open')
    this.remote.post({
      type: 'remote-host:pair-answer',
      codeId,
      add,
      name,
      ...(attempt !== undefined ? { attempt } : {}),
    })
  }

  /** Outbound paired hosts reported by the remote host. */
  knownHosts(): KnownHostStatus[] {
    return [...this.remoteHosts]
  }

  /** Known hosts snapshot once reported by the remote host, or null while not ready yet. */
  knownHostsSnapshot(): KnownHostStatus[] | null {
    return this.remoteHostsReady ? [...this.remoteHosts] : null
  }

  /** Sets the local display alias for a known outbound host; false when unknown. */
  setHostDisplayName(id: string, name: string | null): boolean {
    if (!this.remoteHosts.some((entry) => entry.id === id)) return false
    return this.remote.post({ type: 'remote-host:host-display-name', id, name })
  }

  /** Sets the per-host relay route preference ('auto', 'own', or 'official'); false when unknown. */
  setHostRelayRoute(id: string, route: HostRelayRoute): boolean {
    if (!this.remoteHosts.some((entry) => entry.id === id)) return false
    return this.remote.post({ type: 'remote-host:host-relay-route', id, route })
  }

  /** Client-side relay selection snapshot from the remote host, when reported. */
  relayNodes(): ClientRelayNodes | undefined {
    return this.relayNodesState
  }

  /** 统计已配对且未移除的出向远端主机总数与当前在线数。 */
  remoteHostsSummary(): { total: number; online: number } {
    const active = this.remoteHosts.filter((host) => !host.removed)
    const open = new Set(this.hostPool.openHosts())
    const online = active.filter(
      (host) => open.has(host.id) || host.connection.state === 'online',
    ).length
    return { total: active.length, online }
  }

  /** 将发起双向配对的远端电脑保存为本 daemon 的出向主机，并返回本机设备凭证。 */
  async addReverseHost(host: ReverseHost): Promise<ReverseGrant | 'unsupported' | null> {
    if (!this.options.deviceKey) return 'unsupported'
    const answer = await this.request((requestId) => ({
      type: 'remote-host:add-reverse-host',
      requestId,
      host,
    }))
    if (answer?.type !== 'remote-host:reverse-host') return null
    return answer.grant
  }

  /** 通过中继查询同 Kettu 账号下可配对的在线主机列表。 */
  async discoverHosts(): Promise<DiscoveredHosts> {
    if (!this.options.deviceKey) return { state: 'unavailable' }
    if (this.remote.state !== 'ready') {
      throw new ControlError('unavailable', 'Remote access is not running')
    }
    const answer = await this.request(
      (requestId) => ({ type: 'remote-host:discover', requestId }),
      DISCOVER_TIMEOUT_MS,
    )
    if (answer?.type !== 'remote-host:discovered') return { state: 'unavailable' }
    return parseDiscoveredHosts(answer.result) ?? { state: 'unavailable' }
  }

  /** 通过配对链接发起出向主机配对。 */
  pairHost(link: string, listener: (pairing: HostPairingState) => void): number {
    return this.startHostPairing(listener, (pairId) => ({
      type: 'remote-host:pair-host',
      pairId,
      link,
      model: '',
    }))
  }

  /** 通过同账号发现的 relayId 发起出向主机配对。 */
  pairDiscoveredHost(relayId: string, listener: (pairing: HostPairingState) => void): number {
    return this.startHostPairing(listener, (pairId) => ({
      type: 'remote-host:pair-discovered',
      pairId,
      relayId,
      model: '',
    }))
  }

  /** 通过 SSH 地址添加远端主机。 */
  addSshHost(address: SshAddress, listener: (pairing: HostPairingState) => void): number {
    return this.startHostPairing(listener, (pairId) => ({
      type: 'remote-host:add-ssh-host',
      pairId,
      address,
      model: '',
    }))
  }

  /** 确认或否认出向发现配对的 6 位核对码；reverse 为 true 时同步双向互加。 */
  matchHostPairing(pairId: number, match: boolean, reverse = false): void {
    if (!this.hostPairings.has(pairId)) {
      throw new ControlError('not_found', 'This pairing is not active')
    }
    this.remote.post({
      type: 'remote-host:pair-match',
      pairId,
      match,
      ...(reverse ? { reverse: true } : {}),
    })
  }

  /** 取消或关闭进行中的出向主机配对。 */
  closeHostPairing(pairId: number): void {
    if (this.hostPairings.delete(pairId)) {
      this.remote.post({ type: 'remote-host:pair-host-close', pairId })
    }
  }

  /** 移除一台已配对出向主机并断开连接，等待 remote-host 上报移除完成。 */
  async removeHost(id: string): Promise<void> {
    if (!this.options.deviceKey) {
      throw new ControlError('unavailable', 'Outbound host pairing is not available')
    }
    if (this.remote.state !== 'ready') {
      throw new ControlError('unavailable', 'Remote access is not running')
    }
    if (!this.remoteHosts.some((host) => host.id === id)) {
      throw new ControlError('not_found', `No host ${id} is paired from this computer`)
    }
    const gone = (): boolean => !this.remoteHosts.some((host) => host.id === id)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => settle(new ControlError('unavailable', 'The remote host did not report it removed')),
        REMOVE_TIMEOUT_MS,
      )
      const listener = (): void => {
        if (gone()) settle(null)
        else if (this.remote.state !== 'ready') {
          settle(new ControlError('unavailable', 'Remote access stopped'))
        }
      }
      const settle = (error: Error | null): void => {
        clearTimeout(timer)
        this.hostsListeners.delete(listener)
        if (error) reject(error)
        else resolve()
      }
      this.hostsListeners.add(listener)
      if (!this.remote.post({ type: 'remote-host:remove-host', id })) {
        settle(new ControlError('unavailable', 'Remote access is not running'))
      }
    })
  }

  private startHostPairing(
    listener: (pairing: HostPairingState) => void,
    message: (pairId: number) => MainToRemoteHost,
  ): number {
    if (!this.options.deviceKey) {
      throw new ControlError('unavailable', 'Outbound host pairing is not available')
    }
    const pairId = this.nextHostPair++
    if (this.remote.state !== 'ready' || !this.remote.post(message(pairId))) {
      throw new ControlError('unavailable', 'Remote access is not running')
    }
    this.hostPairings.set(pairId, listener)
    return pairId
  }

  private failHostPairings(reason: 'unreachable'): void {
    const listeners = [...this.hostPairings.values()]
    this.hostPairings.clear()
    for (const listener of listeners) listener({ state: 'failed', reason })
  }

  private setRemoteHosts(hosts: KnownHostStatus[]): void {
    this.remoteHosts = hosts
    this.hostPool.connections(hosts.length > 0 ? hosts : null)
    for (const listener of [...this.hostsListeners]) listener()
  }

  /** Direct connections as the remote host last reported them, or null while it is not running. */
  directStatus(): DirectStatus | null {
    return this.remoteStatus?.direct ?? null
  }

  /** The direct connections as the remote host applies them, held on while no relay is usable. */
  private direct(): DirectSettings {
    const remote = this.settings().remote
    const keys = this.ownRelayKeys()
    const hasOwn = orderedEnabledOwnRelays(remote).some((entry) => Boolean(keys[entry.id]))
    const relayUsed = (remote.relay && this.options.signedIn()) || hasOwn
    return relayUsed ? remote.direct : { ...remote.direct, enabled: true }
  }

  /** Passes the direct connections' settings on when they changed; each start reads them anew. */
  directChanged(): void {
    const direct = this.direct()
    const sent = JSON.stringify(direct)
    if (sent === this.sentDirect) return
    if (this.remote.post({ type: 'remote-host:direct', direct })) this.sentDirect = sent
  }

  /** Passes the same settings on again, so a port that could not be opened is tried again. */
  retryDirect(): void {
    const direct = this.direct()
    if (this.remote.post({ type: 'remote-host:direct', direct })) {
      this.sentDirect = JSON.stringify(direct)
    }
  }

  /**
   * Settles once the remote host reports direct connections other than `before`, or stops, or
   * after a while when they stay as they were, as when a port tried again fails the same way.
   */
  directSettled(before: DirectStatus | null): Promise<void> {
    const was = JSON.stringify(before)
    const settled = (): boolean =>
      !this.remoteStatus || JSON.stringify(this.remoteStatus.direct) !== was
    if (settled()) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(), DIRECT_WAIT_MS)
      const listener = (): void => {
        if (settled()) done()
      }
      const done = (): void => {
        clearTimeout(timer)
        this.statusListeners.delete(listener)
        resolve()
      }
      this.statusListeners.add(listener)
    })
  }

  /** 向远程宿主同步终端放行状态；已配对设备默认始终允许使用终端 */
  private terminalChanged(): void {
    const allowed = true
    if (allowed === this.sentTerminal) return
    if (this.remote.post({ type: 'remote-host:terminal', allowed })) this.sentTerminal = allowed
  }

  private initAllowUserForwards(): boolean {
    this.sentAllowUserForwards = this.settings().remote.allowUserForwards !== false
    return this.sentAllowUserForwards
  }

  private initAllowLanForwards(): boolean {
    this.sentAllowLanForwards = this.settings().remote.allowLanForwards === true
    return this.sentAllowLanForwards
  }

  private initInbox(): RemoteInboxSettings {
    const inbox = this.settings().remote.inbox
    this.sentInbox = JSON.stringify(inbox)
    return inbox
  }

  private userForwardsChanged(): void {
    const allowed = this.settings().remote.allowUserForwards !== false
    const allowLan = this.settings().remote.allowLanForwards === true
    if (allowed === this.sentAllowUserForwards && allowLan === this.sentAllowLanForwards) return
    if (this.remote.post({ type: 'remote-host:user-forwards', allowed, allowLan })) {
      this.sentAllowUserForwards = allowed
      this.sentAllowLanForwards = allowLan
    }
    if (!allowed && this.activeUserForwards.length > 0) {
      this.activeUserForwards = []
    }
    this.emitForwardsChanged()
  }

  private inboxChanged(): void {
    const inbox = this.settings().remote.inbox
    const serialized = JSON.stringify(inbox)
    if (serialized === this.sentInbox) return
    if (this.remote.post({ type: 'remote-host:inbox', inbox })) {
      this.sentInbox = serialized
      void this.emitInboxChanged()
    }
  }

  private emitForwardsChanged(): void {
    const status = this.userForwardsStatus()
    for (const listener of this.forwardsListeners) listener(status)
  }

  private async emitInboxChanged(): Promise<void> {
    if (this.inboxListeners.size === 0) return
    const status = await this.inboxStatus()
    for (const listener of this.inboxListeners) listener(status)
  }

  /** The name devices show for this computer: the owner's, or the system's. */
  private hostName(): string {
    return this.settings().remote.name?.trim() || this.options.hostName
  }

  private initHostName(): string {
    this.sentHostName = this.hostName()
    return this.sentHostName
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
      if (!this.remote.post(message(requestId))) answer(null)
    })
  }

  /** Answers an owner's call under its id. */
  private async answerAdmin(
    message: Extract<RemoteHostToMain, { type: 'remote-host:admin-call' }>,
  ): Promise<void> {
    const { requestId, deviceId, method, params } = message
    if (!Number.isSafeInteger(requestId)) return
    const answer: AdminAnswer = this.options.admin
      ? await this.options.admin(deviceId, method, params)
      : { error: { code: 'unavailable', message: t('remoteHost.noAdmin') } }
    this.remote.post({ type: 'remote-host:admin-result', requestId, ...answer })
  }

  private initTerminal(): boolean {
    this.sentTerminal = true
    return true
  }

  /**
   * Forwards an agent sub-host RPC with bounded timeout and exit cleanup. Allocates a daemon-owned
   * call id so restarting the agent host cannot collide with late answers from a sub-host.
   */
  private async forwardSubhostCall<ToChild, FromChild extends { type: string }, Answer>(params: {
    host: ForkedHost<ToChild, FromChild>
    label: 'terminal' | 'device'
    calls: Map<number, PendingSubhostCall<Answer>>
    hostCallId: number
    agentCallId: number
    timeoutMs: number
    toChild(hostCallId: number): ToChild
    toAgent(agentCallId: number, answer: Answer): MainToHost
    timeoutAnswer(): Answer
    notRunningAnswer(): Answer
  }): Promise<void> {
    const {
      host,
      label,
      calls,
      hostCallId,
      agentCallId,
      timeoutMs,
      toChild,
      toAgent,
      timeoutAnswer,
      notRunningAnswer,
    } = params

    const settle = (answer: Answer): void => {
      if (!calls.delete(hostCallId)) return
      clearTimeout(timer)
      this.agent.post(toAgent(agentCallId, answer))
    }
    const cancel = (): void => {
      if (!calls.delete(hostCallId)) return
      clearTimeout(timer)
    }
    const timer = setTimeout(() => {
      log.warn(`A ${label} call timed out after ${timeoutMs} ms`)
      settle(timeoutAnswer())
    }, timeoutMs)

    calls.set(hostCallId, { settle, cancel })

    try {
      await host.ready()
      if (!calls.has(hostCallId)) return
      if (host.post(toChild(hostCallId))) return
    } catch (error) {
      if (!calls.has(hostCallId)) return
      log.warn(`A ${label} call cannot run: the ${label} host is ${(error as Error).message}`)
    }
    settle(notRunningAnswer())
  }

  /** Runs an agent's device call on the device host, starting it on the first one. */
  private deviceCall(callId: number, call: DeviceCall, timeoutMs?: number): Promise<void> {
    return this.forwardSubhostCall({
      host: this.deviceHost,
      label: 'device',
      calls: this.deviceCalls,
      hostCallId: this.nextDeviceCall++,
      agentCallId: callId,
      timeoutMs: validTimeoutMs(
        timeoutMs ?? this.options.callTimeouts?.deviceMs,
        DEVICE_CALL_TIMEOUT_MS,
      ),
      toChild: (id): MainToDeviceHost => ({ type: 'device-host:call', callId: id, call }),
      toAgent: (agentCallId, answer) => ({ type: 'device-result', callId: agentCallId, answer }),
      timeoutAnswer: (): DeviceCallAnswer => ({
        error: { code: 'failed', message: t('deviceHost.silent') },
      }),
      notRunningAnswer: (): DeviceCallAnswer => ({
        error: { code: 'unavailable', message: t('deviceHost.notRunning') },
      }),
    })
  }

  /** Makes the agent host's Marketplace call with the daemon's sign-in. */
  private async marketCall(callId: number, raw: unknown): Promise<void> {
    const call = marketCallOf(raw)
    const run = this.options.marketCall
    const answer: MarketCallAnswer =
      call && run
        ? await run(call)
        : {
            error: {
              code: call ? 'signed_out' : 'unavailable',
              status: null,
              message: call ? t('daemon.notSignedIn') : 'Not a Marketplace call.',
            },
          }
    this.agent.post({ type: 'market-result', callId, answer })
  }

  /** 执行来自 agent-host 的通用跨机调度桥调用并经 DaemonHostPool 路由至目标主机。 */
  private async hostBridgeCall(callId: number, call: HostBridgeCall): Promise<void> {
    let answer: HostBridgeAnswer
    try {
      answer = await handleHostBridgeCall({
        call,
        hosts: this.remoteHosts,
        openHostIds: new Set(this.hostPool.openHosts()),
        callHost: (hostId, method, payload) => this.hostPool.call(hostId, method, payload),
      })
    } catch (error) {
      answer = {
        ok: false,
        code: 'failed',
        message: formatPortErrorMessage(error),
      }
    }
    this.agent.post({ type: 'host-bridge-result', callId, answer })
  }

  /** 执行来自 agent-host 的 Bot 跨机调度桥调用，与桌面端主进程语义保持完全一致。 */
  private async botRemoteCall(callId: number, call: BotRemoteCall): Promise<void> {
    let answer: BotRemoteAnswer
    try {
      answer = await this.runBotRemoteCall(call)
    } catch (error) {
      answer = {
        ok: false,
        code: 'failed',
        message: formatPortErrorMessage(error),
      }
    }
    this.agent.post({ type: 'bot-remote-result', callId, answer })
  }

  /** 供内部桥接及单元测试调用的 Bot 跨机调用入口，直接复用全覆盖分发器。 */
  runBotRemoteCall(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    return handleBotRemoteCall({
      call,
      hosts: this.remoteHosts,
      openHostIds: new Set(this.hostPool.openHosts()),
      getAccountContext: async () => {
        const accessToken = this.options.accessToken
          ? await this.options.accessToken().catch(() => null)
          : null
        const file = this.settings()
        const keys = this.ownRelayKeys()
        const activeOwn = orderedEnabledOwnRelays(file.remote).filter((entry) =>
          Boolean(keys[entry.id]),
        )
        if (activeOwn.length > 0) {
          const ownRelays = await Promise.all(
            activeOwn.map(async (entry) => ({
              id: entry.id,
              url: entry.url,
              pin: entry.pin,
              enabled: entry.enabled,
              key: keys[entry.id] ?? null,
              features: await this.ownRelayCaps.ensure(entry.url, entry.pin),
            })),
          )
          const first = ownRelays[0]!
          const resolved = resolveBotWebhookRoute({
            cloudEnabled: true,
            signedIn: this.options.signedIn(),
            officialRelayEnabled: file.remote.relay,
            officialAccessToken: accessToken,
            ownRelayEnabled: true,
            ownRelay: { url: first.url, pin: first.pin },
            ownRelayKey: first.key,
            ownRelayFeatures: first.features,
            ownRelays,
            webhookRelayId: file.remote.webhookRelayId,
          })
          return {
            hostId: this.hostName() || this.options.hostName,
            accessToken,
            webhookRoute: resolved.route,
            webhookUnavailable: resolved.info.unavailable ?? null,
          }
        }
        return {
          hostId: this.hostName() || this.options.hostName,
          accessToken,
        }
      },
      callHost: (hostId, method, payload) => this.hostPool.call(hostId, method, payload),
    })
  }

  /** 将 daemon 中插件发起的远程数据原语调用转发至 remote-host 并回传结果。 */
  private async pluginRemoteCall(
    callId: number,
    pluginId: string,
    call: PluginRemoteCall,
  ): Promise<void> {
    const timeoutMs = call.kind === 'inbox.send' ? 120_000 : 30_000
    const reply = await this.request(
      (requestId) => ({
        type: 'remote-host:plugin-remote-call',
        requestId,
        pluginId,
        call,
      }),
      timeoutMs,
    )
    const answer: PluginRemoteAnswer =
      reply?.type === 'remote-host:plugin-remote-result'
        ? reply.answer
        : { ok: false, code: 'unavailable', message: 'Remote host did not answer plugin call' }
    this.agent.post({ type: 'plugin-remote-result', callId, answer })
  }

  /** Runs an agent's terminal call on the terminal host, starting it on the first one. */
  private terminalCall(callId: number, call: TerminalCall, timeoutMs?: number): Promise<void> {
    return this.forwardSubhostCall({
      host: this.terminal,
      label: 'terminal',
      calls: this.terminalCalls,
      hostCallId: this.nextTerminalCall++,
      agentCallId: callId,
      timeoutMs: validTimeoutMs(
        timeoutMs ?? this.options.callTimeouts?.terminalMs,
        TERMINAL_CALL_TIMEOUT_MS,
      ),
      toChild: (id): MainToTerminalHost => ({ type: 'terminal-host:call', callId: id, call }),
      toAgent: (agentCallId, answer) => ({ type: 'terminal-result', callId: agentCallId, answer }),
      timeoutAnswer: (): TerminalCallAnswer => ({
        error: { code: 'failed', message: t('terminalHost.silent') },
      }),
      notRunningAnswer: (): TerminalCallAnswer => ({
        error: { code: 'unavailable', message: t('terminalHost.notRunning') },
      }),
    })
  }

  /** The device host's socket for a paired device's mobile devices, starting it. */
  private async openDevices(requestId: number): Promise<void> {
    const generation = this.remoteGeneration
    let socketPath: string | null = null
    try {
      await this.deviceHost.ready()
      socketPath = this.deviceHost.socketPath
    } catch (error) {
      log.warn(`A device's devices cannot open: the device host is ${(error as Error).message}`)
    }
    if (this.remoteGeneration === generation) {
      this.remote.post({ type: 'remote-host:device-socket', requestId, socketPath })
    }
  }

  /** 为已配对设备的终端请求按需启动终端宿主并返回其套接字路径 */
  private async openTerminal(requestId: number): Promise<void> {
    const generation = this.remoteGeneration
    let socketPath: string | null = null
    try {
      await this.terminal.ready()
      socketPath = this.terminal.socketPath
    } catch (error) {
      log.warn(`A device's terminal cannot open: the terminal host is ${(error as Error).message}`)
    }
    if (this.remoteGeneration === generation) {
      this.remote.post({ type: 'remote-host:terminal-socket', requestId, socketPath })
    }
  }

  private initDirect(): DirectSettings {
    const direct = this.direct()
    this.sentDirect = JSON.stringify(direct)
    return direct
  }

  private initRelay(): RelayInit {
    const relay = this.relayInit()
    this.sentRelay = JSON.stringify(relay)
    const preference = this.settings().remote.relayPreference
    this.sentRelayPreference = preference
    return {
      url: this.options.relayUrl,
      enabled: relay.enabled,
      officialEnabled: relay.officialEnabled,
      communityEnabled: relay.communityEnabled,
      mode: relay.mode,
      order: relay.order,
      own: relay.own,
      owns: relay.owns,
      ...(relay.relayGroups !== undefined ? { relayGroups: relay.relayGroups } : {}),
      regions: relay.regions,
      preference,
      token: this.token,
      relayToken: this.relayToken,
      ...(this.relayKey ? { key: this.relayKey } : {}),
    }
  }

  /** The remote host went, and every code with it. */
  private voidCodes(): void {
    const askers = [...this.askers.values()]
    this.askers.clear()
    for (const listener of askers) listener({ state: 'void', reason: 'stopped' })
  }

  /** Keeps the port the remote host listens for SSH on, so its next start takes it again. */
  private keepSshPort(port: number | null | undefined): void {
    if (typeof port !== 'number' || port === this.sshPort) return
    this.sshPort = port
    this.options.sshPortChanged?.(port)
  }

  /** Stops the hosts as main does when the app quits: devices hear why before the agent host goes. */
  async stop(): Promise<void> {
    await Promise.all([
      this.remote.stop().then(() => Promise.all([this.agent.stop(), this.hostPool.stop()])),
      this.terminal.stop(),
      this.deviceHost.stop(),
      this.pluginHost.stop(),
    ])
    this.terminalExited()
    this.deviceHostExited()
    for (const answer of [...this.agentBusyRequests.values()]) {
      answer({ sessions: [], covered: false })
    }
    for (const answer of [...this.deviceLeaseReconcileRequests.values()]) answer(null)
    this.deviceLeaseReconcileRequests.clear()
  }

  private setRemoteStatus(status: RemoteHostStatus | null): void {
    this.remoteStatus = status
    for (const listener of [...this.statusListeners]) listener()
  }

  private receiveRemote(message: RemoteHostToMain): void {
    switch (message.type) {
      case 'remote-host:status':
        if (!isRemoteStatus(message.status)) break
        this.keepSshPort(message.status.sshPort)
        this.setRemoteStatus(message.status)
        break
      case 'remote-host:pairing': {
        const listener = this.askers.get(message.codeId)
        if (!listener || !isPairingState(message.pairing)) break
        // A code ends once added or void; a new one has an id of its own.
        if (message.pairing.state === 'added' || message.pairing.state === 'void') {
          this.askers.delete(message.codeId)
        }
        listener(message.pairing)
        break
      }
      // Under Node.js the remote host connects to the agent host's socket itself, so a request
      // for a port gets the answer that none comes.
      case 'remote-host:open-port':
        if (Number.isSafeInteger(message.requestId)) {
          this.remote.post({ type: 'remote-host:port', requestId: message.requestId })
        }
        break
      // The terminal host starts on the first device that asks, so its socket is named then.
      case 'remote-host:open-terminal-port':
        if (Number.isSafeInteger(message.requestId)) void this.openTerminal(message.requestId)
        break
      case 'remote-host:open-device-port':
        if (Number.isSafeInteger(message.requestId)) void this.openDevices(message.requestId)
        break
      case 'remote-host:open-remote-desktop-port':
      case 'remote-host:open-remote-desktop-lane-port':
        if (Number.isSafeInteger(message.requestId)) {
          this.remote.post({ type: 'remote-host:port', requestId: message.requestId })
        }
        break
      case 'remote-host:open-host-port':
        // Node.js 下 remote-host 直接连入 hostPortSocket，忽略 Electron transfer 协议请求。
        break
      case 'remote-host:hosts': {
        const parsed = Array.isArray(message.hosts)
          ? message.hosts.flatMap((entry) => {
              const host = parseHostStatus(entry)
              return host ? [host] : []
            })
          : []
        if (message.relayNodes !== undefined) {
          const parsedNodes = parseClientRelayNodes(message.relayNodes)
          if (parsedNodes) this.relayNodesState = parsedNodes
        }
        this.remoteHostsReady = true
        this.setRemoteHosts(parsed)
        break
      }
      case 'remote-host:host-pairing': {
        const listener = this.hostPairings.get(message.pairId)
        const parsed = parseHostPairingState(message.pairing)
        if (!listener || !parsed) break
        if (parsed.state === 'added' || parsed.state === 'failed') {
          this.hostPairings.delete(message.pairId)
        }
        listener(parsed)
        break
      }
      case 'remote-host:discovery': {
        const event = parseDiscoveryEvent(message.event)
        if (!event) break
        if (event.request.state === 'confirm') {
          if (this.discoveryRequest?.requestId !== event.requestId) this.ownerAdded = null
          this.discoveryRequest = event
        } else if (this.discoveryRequest?.requestId === event.requestId) {
          this.discoveryRequest = null
          this.ownerAdded = null
        }
        this.options.discoveryChanged?.(event)
        break
      }
      case 'remote-host:device-joined': {
        const joined = parseJoined(message)
        if (joined) this.options.deviceJoined?.(joined.device, joined.via)
        break
      }
      case 'remote-host:activity':
      case 'remote-host:relay-measured':
      case 'remote-host:reset':
      case 'remote-host:discovery-answer':
      case 'remote-host:device-renamed':
      case 'remote-host:discovered':
      case 'remote-host:ports-list':
      case 'remote-host:reverse-host':
      case 'remote-host:plugin-remote-result':
        this.requests.get(message.requestId)?.(message)
        break
      case 'remote-host:plugin-remote-message':
        if (
          typeof message.pluginId === 'string' &&
          typeof message.fromHostId === 'string' &&
          typeof message.channel === 'string'
        ) {
          this.agent.post({
            type: 'host:plugin-remote-message',
            pluginId: message.pluginId,
            fromHostId: message.fromHostId,
            channel: message.channel,
            payload: message.payload,
          })
        }
        break
      case 'remote-host:user-forwards-changed':
        if (Array.isArray(message.tunnels)) {
          this.activeUserForwards = message.tunnels
          this.emitForwardsChanged()
        }
        break
      case 'remote-host:inbox-received':
        if (message.item) {
          this.recentInboxItems = [
            message.item,
            ...this.recentInboxItems.filter((item) => item.transferId !== message.item.transferId),
          ].slice(0, 10)
          void this.emitInboxChanged()
        }
        break
      case 'remote-host:sync-peer-notify':
        if (message.notification) this.options.syncPeerNotified?.(message.notification)
        break
      case 'remote-host:sync-handoff-confirm':
        if (message.prompt) this.options.syncHandoffConfirm?.(message.prompt)
        break
      case 'remote-host:sync-handoff-result':
        this.requests.get(message.requestId)?.(message)
        break
      case 'remote-host:client-tunnel-result':
      case 'remote-host:client-tunnels-list':
      case 'remote-host:client-ports-result':
      case 'remote-host:file-transfer-event':
      case 'remote-host:file-transfer-probe-result':
        break
      case 'remote-host:admin-call':
        void this.answerAdmin(message)
        break
      case 'remote-host:relay-unauthorized':
        if (
          typeof message.token === 'string' &&
          message.token.length > 0 &&
          message.token.length <= MAX_STRING
        ) {
          this.options.relayUnauthorized?.(message.token)
        }
        break
      default:
        log.warn(`Ignored unknown message "${(message as { type: string }).type}"`)
    }
  }

  private receive(message: HostToMain): void {
    switch (message.type) {
      case 'host:agent-processes':
        if (Array.isArray(message.processes)) {
          this.agentProcesses = message.processes.flatMap((entry) =>
            Number.isSafeInteger(entry?.pid) && entry.pid > 1 && Number.isFinite(entry.startedAt)
              ? [{ pid: entry.pid, startedAt: entry.startedAt }]
              : [],
          )
        }
        break
      case 'host:sync-local-changed':
        this.options.onSyncedDataChanged?.()
        break
      case 'host:sync-changes':
        this.syncedChanges.answered(message.requestId)
        break
      case 'host:projects':
        if (isStringList(message.paths)) {
          this.projects = message.paths
          this.terminal.post({ type: 'terminal-host:projects', paths: message.paths })
        }
        break
      case 'host:market-oauth':
        this.options.marketOAuth?.(message.serverId, message.state)
        break
      case 'host:ssh-audit':
        if (typeof message.record === 'object' && message.record !== null) {
          this.options.onSshAudit?.(message.record)
        }
        break
      case 'host:ssh-probe-results':
        if (Array.isArray(message.results)) {
          this.options.onSshProbeResults?.(message.results)
        }
        break
      case 'host:first-start':
        this.options.firstStart?.(message.harnesses)
        break
      case 'host:agent-used':
        this.options.agentUsed?.(message.agentId)
        break
      case 'host:sessions-ended':
        if (isStringList(message.sessionIds)) {
          this.terminal.post({
            type: 'terminal-host:sessions-ended',
            sessionIds: message.sessionIds,
          })
          if (message.sessionIds.length > 0) {
            const state = this.deviceHost.state
            const posted =
              (state === 'ready' || state === 'starting') &&
              this.deviceHost.post({
                type: 'device-host:sessions-ended',
                sessionIds: message.sessionIds,
              })
            if (!posted) {
              for (const sessionId of message.sessionIds) this.queueEndedDeviceSession(sessionId)
            } else if (state === 'starting') {
              for (const sessionId of message.sessionIds) {
                this.queueEndedDeviceSession(sessionId)
                this.inflightEndedDeviceSessions.add(sessionId)
              }
            }
          }
        }
        break
      case 'host:plugin-host':
        this.pluginHost.setWanted(message.run === true)
        break
      case 'host:plugin-themes':
        this.options.pluginThemes?.()
        break
      case 'host:plugin-recalls': {
        const list = readRecallList(message.list)
        if (list) this.options.pluginRecalls?.(list)
        break
      }
      case 'host:plugin-state':
        this.pluginSyncBackends = Array.isArray(message.syncBackends)
          ? message.syncBackends.filter(
              (item): item is PluginSyncBackendInfo =>
                typeof item === 'object' &&
                item !== null &&
                typeof item.id === 'string' &&
                typeof item.pluginId === 'string' &&
                typeof item.name === 'string',
            )
          : []
        this.options.pluginSyncBackendsChanged?.()
        this.pluginPermissions =
          typeof message.permissions === 'object' &&
          message.permissions !== null &&
          !Array.isArray(message.permissions)
            ? message.permissions
            : {}
        this.pluginTitles =
          typeof message.titles === 'object' &&
          message.titles !== null &&
          !Array.isArray(message.titles)
            ? message.titles
            : {}
        this.remote.post({
          type: 'remote-host:plugin-permissions',
          permissions: this.pluginPermissions,
          titles: this.pluginTitles,
        })
        break
      case 'host:plugin-tunnels-close':
        if (typeof message.pluginId === 'string' && message.pluginId.length > 0) {
          this.remote.post({ type: 'remote-host:plugin-tunnels-close', pluginId: message.pluginId })
        }
        break
      case 'host:plugin-remote-call':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.pluginId === 'string' &&
          typeof message.call === 'object' &&
          message.call !== null
        ) {
          void this.pluginRemoteCall(message.callId, message.pluginId, message.call)
        }
        break
      case 'host:device-call':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.call === 'object' &&
          message.call !== null
        ) {
          void this.deviceCall(message.callId, message.call)
        }
        break
      case 'host:device-turn-ended':
        if (typeof message.sessionId === 'string') {
          this.deviceHost.post({ type: 'device-host:turn-ended', sessionId: message.sessionId })
        }
        break
      case 'host:device-leases-reconciled': {
        const resolve = this.deviceLeaseReconcileRequests.get(message.requestId)
        if (!resolve) break
        resolve(isStringList(message.endedSessionIds) ? message.endedSessionIds : [])
        break
      }
      case 'host:terminal-call':
        if (
          Number.isSafeInteger(message.callId) &&
          typeof message.call === 'object' &&
          message.call !== null
        ) {
          void this.terminalCall(message.callId, message.call)
        }
        break
      case 'host:terminal-turn-ended':
        if (typeof message.sessionId === 'string') {
          this.terminal.post({ type: 'terminal-host:turn-ended', sessionId: message.sessionId })
        }
        break
      case 'host:auth-commands':
        if (isStringList(message.commands)) {
          this.authCommands = message.commands
          this.terminal.post({ type: 'terminal-host:auth-commands', commands: message.commands })
        }
        break
      case 'host:market-call':
        if (Number.isSafeInteger(message.callId)) void this.marketCall(message.callId, message.call)
        break
      case 'host:bridge-events':
        this.wantsHostBridgeEvents = message.needed === true
        break
      case 'host:bridge-call':
        if (Number.isSafeInteger(message.callId) && typeof message.call === 'object') {
          void this.hostBridgeCall(message.callId, message.call)
        }
        break
      case 'host:bot-remote-events':
        this.wantsBotRemoteEvents = message.needed === true
        break
      case 'host:bot-remote-call':
        if (Number.isSafeInteger(message.callId) && typeof message.call === 'object') {
          void this.botRemoteCall(message.callId, message.call)
        }
        break
      case 'host:settings-call':
        if (Number.isSafeInteger(message.callId)) {
          const { callId } = message
          const run = this.options.settingsCall
          void Promise.resolve(
            run ? run(message.call) : { error: 'The daemon keeps no settings for agents.' },
          )
            .catch((error: unknown): SettingsCallAnswer => ({
              error: error instanceof Error ? error.message : String(error),
            }))
            .then((answer) =>
              this.agent.post({
                type: 'settings-result',
                callId,
                answer,
              }),
            )
        }
        break
      case 'host:theme-call':
        if (Number.isSafeInteger(message.callId)) {
          const run = this.options.themeCall
          void (
            run
              ? run(message.call)
              : Promise.resolve<ThemeCallAnswer>({
                  error: 'The daemon keeps no themes for agents.',
                })
          ).then((answer) =>
            this.agent.post({
              type: 'theme-result',
              callId: message.callId,
              answer,
            }),
          )
        }
        break
      case 'host:resolve-proxy': {
        const { callId, url } = message
        if (!Number.isSafeInteger(callId)) break
        const parsed = typeof url === 'string' && url.length <= 2048 ? URL.parse(url) : null
        const validUrl =
          parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            ? parsed.href
            : null
        void (
          validUrl
            ? readOsSystemProxy(validUrl, process.platform).catch(() => null)
            : Promise.resolve<string | null>(null)
        ).then((proxy) => this.agent.post({ type: 'proxy-result', callId, proxy }))
        break
      }
      case 'host:protocol-bridge': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.options.ensureProtocolBridge
        if (!run) {
          this.agent.post({
            type: 'protocol-bridge-result',
            callId,
            path: null,
            error: {
              code: 'not_found',
              message: 'This build cannot install the protocol converter',
            },
          })
          break
        }
        void run((percent) =>
          this.agent.post({ type: 'protocol-bridge-progress', callId, percent }),
        )
          .then(
            (binary) => ({ path: binary, error: null }),
            (error: unknown) => ({ path: null, error: protocolBridgeFailure(error) }),
          )
          .then((answer) => this.agent.post({ type: 'protocol-bridge-result', callId, ...answer }))
        break
      }
      case 'host:mcp-install': {
        const { callId, entries } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.options.installMcp
        void (run ? run(entries) : Promise.resolve('The daemon cannot import MCP servers.')).then(
          (error) => this.agent.post({ type: 'mcp-install-result', callId, error }),
        )
        break
      }
      case 'host:mcp-backup-key': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.options.mcpBackupKey
        void (run ? run() : Promise.resolve('The daemon keeps no backup key.')).then((error) =>
          this.agent.post({ type: 'mcp-backup-key-result', callId, error }),
        )
        break
      }
      case 'host:plugin-secret':
        if (Number.isSafeInteger(message.callId)) {
          const { callId } = message
          const run = this.options.pluginSecret
          void (
            run
              ? run(message.pluginId, message.key, message.value)
              : Promise.resolve('The daemon keeps no secrets for plugins.')
          ).then((error) => this.agent.post({ type: 'plugin-secret-result', callId, error }))
        }
        break
      case 'host:bot-webhook-secret':
        if (Number.isSafeInteger(message.callId)) {
          const { callId } = message
          const run = this.options.botWebhookSecret
          void (
            run
              ? run(message.entryId, message.value)
              : Promise.resolve('The daemon keeps no secrets for webhook entries.')
          ).then((error) => this.agent.post({ type: 'bot-webhook-secret-result', callId, error }))
        }
        break
      case 'host:bot-channel-secret':
        if (Number.isSafeInteger(message.callId)) {
          const { callId } = message
          const run = this.options.botChannelSecret
          void (
            run
              ? run(message.connectionId, message.values)
              : Promise.resolve('The daemon keeps no credentials for Bot channels.')
          ).then((error) => this.agent.post({ type: 'bot-channel-secret-result', callId, error }))
        }
        break
      case 'host:provider-key':
        if (Number.isSafeInteger(message.callId)) {
          const { callId } = message
          const run = this.options.providerKey
          void (
            run
              ? run(message.providerId, message.value, message.addresses)
              : Promise.resolve('The daemon keeps no API keys for model providers.')
          ).then((error) => this.agent.post({ type: 'provider-key-result', callId, error }))
        }
        break
      case 'host:trash-call':
        if (Number.isSafeInteger(message.callId)) {
          // Under Node.js the host reaches no system trash, so a delete there asks to remove for good.
          this.agent.post({
            type: 'trash-result',
            callId: message.callId,
            error: t('daemon.noTrash'),
          })
        }
        break
      case 'host:reveal-path':
        if (Number.isSafeInteger(message.callId)) {
          // 无头 daemon 环境不具备系统文件管理器，直接安全返回 false。
          this.agent.post({
            type: 'reveal-path-result',
            callId: message.callId,
            ok: false,
          })
        }
        break
      case 'host:open-browser':
        if (Number.isSafeInteger(message.callId)) {
          const { callId, url } = message
          const run = this.options.openBrowser
          // 无头 daemon 环境没有图形浏览器，默认安全返回 false，由客户端回退到复制链接。
          void (
            run && typeof url === 'string' ? run(url).catch(() => false) : Promise.resolve(false)
          ).then((ok) =>
            this.agent.post({
              type: 'open-browser-result',
              callId,
              ok: ok === true,
            }),
          )
        }
        break
      case 'host:plugin-system':
        if (Number.isSafeInteger(message.callId)) {
          const { callId, call } = message
          this.agent.post({ type: 'plugin-system-result', callId, answer: withoutDesktop(call) })
        }
        break
      case 'host:focus-window':
        // Headless daemon has no desktop window to focus.
        break
      case 'host:decision-render':
        if (Number.isSafeInteger(message.callId)) {
          // Headless daemon has no offscreen Electron renderer; reply null immediately.
          this.agent.post({
            type: 'decision-render-result',
            callId: message.callId,
            pngBase64: null,
          })
        }
        break
      case 'host:browser-call':
        if (Number.isSafeInteger(message.callId)) {
          this.agent.post({
            type: 'browser-result',
            callId: message.callId,
            error: { code: 'unavailable', message: BROWSER_UNAVAILABLE },
          })
        }
        break
      case 'host:attention': {
        for (const listener of this.attentionListeners) listener(message)
        const attention = pushedAttention(message)
        if (attention) this.remote.post({ type: 'remote-host:attention', attention })
        break
      }
      case 'host:sound':
        // Headless daemon hosts do not play local desktop notification sounds.
        break
      case 'host:waiting':
        if (typeof message.sessions === 'object' && message.sessions !== null) {
          this.waiting = message.sessions
          this.remote.post({ type: 'remote-host:waiting', sessions: message.sessions })
        }
        break
      case 'host:live-activity':
        if (typeof message.activity === 'object' && message.activity !== null) {
          this.liveActivity = message.activity
          this.remote.post({ type: 'remote-host:live-activity', activity: message.activity })
        }
        break
      case 'host:seen':
        if (typeof message.sessionId === 'string') {
          this.remote.post({ type: 'remote-host:seen', sessionId: message.sessionId })
        }
        break
      case 'host:report':
        this.reportRequests.get(message.requestId)?.(reportBuildResult(message.result))
        break
      case 'host:busy': {
        this.agentBusyRequests.get(message.requestId)?.({
          sessions: Array.isArray(message.sessions) ? message.sessions : [],
          covered: true,
        })
        break
      }
      case 'host:external-mcp-status': {
        const resolve = this.externalMcpRequests.get(message.requestId)
        if (resolve) {
          this.externalMcpRequests.delete(message.requestId)
          resolve(message.status)
        }
        break
      }
      case 'host:busy-changed':
        for (const listener of this.busyListeners) listener()
        break
      case 'host:project-moves':
        if (isProjectMoves(message.moves)) {
          this.options.projectMoves?.(message.moves)
          this.terminal.post({ type: 'terminal-host:project-moves', moves: message.moves })
        }
        break
      // The app's badge, tray, power saving, media and artifacts; the answers to requests only
      // main sends.
      case 'host:badge':
      case 'host:routines-working':
      case 'host:bot-work-working':
      case 'host:media-grant':
      case 'host:media-revoke':
      case 'host:service-port':
      case 'host:browser-origin-decide':
      case 'host:browser-turn-ended':
      case 'host:browser-ask-answer':
      case 'host:granted':
      case 'host:artifact-content':
      case 'host:artifact-list':
      case 'host:artifact-import':
        break
      case 'host:sync-snapshot': {
        const resolve = this.syncSnapshotRequests.get(message.requestId)
        if (resolve) {
          this.syncSnapshotRequests.delete(message.requestId)
          resolve(message.snapshot ?? null)
        }
        break
      }
      case 'host:sync-apply': {
        const resolve = this.syncApplyRequests.get(message.requestId)
        if (resolve) {
          this.syncApplyRequests.delete(message.requestId)
          resolve(message.result ?? null)
        }
        break
      }
      case 'host:sync-backend-result': {
        const resolve = this.syncBackendRequests.get(message.requestId)
        if (resolve) {
          this.syncBackendRequests.delete(message.requestId)
          resolve(message.answer)
        }
        break
      }
      case 'host:storage-rebuild-search': {
        const resolve = this.rebuildSearchRequests.get(message.requestId)
        if (resolve) {
          this.rebuildSearchRequests.delete(message.requestId)
          resolve({ ok: message.ok, ...(message.error ? { error: message.error } : {}) })
        }
        break
      }
      default:
        log.warn(`Ignored unknown message "${(message as { type: string }).type}"`)
    }
  }

  private terminalExited(): void {
    const answer: TerminalCallAnswer = {
      error: { code: 'unavailable', message: t('terminalHost.stopped') },
    }
    for (const call of [...this.terminalCalls.values()]) call.settle(answer)
    for (const resolve of [...this.terminalBusyRequests.values()]) {
      resolve({ terminals: [], covered: false })
    }
  }

  private deviceHostExited(): void {
    this.inflightEndedDeviceSessions.clear()
    this.deferredDeviceReconciles.clear()
    const answer: DeviceCallAnswer = {
      error: { code: 'unavailable', message: t('deviceHost.stopped') },
    }
    for (const call of [...this.deviceCalls.values()]) call.settle(answer)
  }

  private queueEndedDeviceSession(sessionId: string): void {
    this.inflightEndedDeviceSessions.delete(sessionId)
    this.pendingEndedDeviceSessions.delete(sessionId)
    this.pendingEndedDeviceSessions.add(sessionId)
    while (this.pendingEndedDeviceSessions.size > MAX_PENDING_ENDED_DEVICE_SESSIONS) {
      const oldest = this.pendingEndedDeviceSessions.values().next().value
      if (oldest === undefined) break
      this.pendingEndedDeviceSessions.delete(oldest)
    }
  }

  private flushPendingEndedDeviceSessions(): void {
    if (this.pendingEndedDeviceSessions.size === 0) return
    const sessionIds = [...this.pendingEndedDeviceSessions]
    this.pendingEndedDeviceSessions.clear()
    if (!this.deviceHost.post({ type: 'device-host:sessions-ended', sessionIds })) {
      for (const sessionId of sessionIds) this.queueEndedDeviceSession(sessionId)
    }
  }

  private reconcileDeviceLeasesWithAgent(sessionIds: string[]): Promise<string[] | null> {
    if (sessionIds.length === 0) return Promise.resolve([])
    if (this.agent.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextDeviceLeaseReconcileId++
    return new Promise((resolve) => {
      const done = (result: string[] | null): void => {
        clearTimeout(timer)
        this.deviceLeaseReconcileRequests.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => done(null), DEVICE_LEASE_RECONCILE_TIMEOUT_MS)
      timer.unref?.()
      this.deviceLeaseReconcileRequests.set(requestId, done)
      if (!this.agent.post({ type: 'host:reconcile-device-leases', requestId, sessionIds })) {
        done(null)
      }
    })
  }

  private runDeviceLeaseReconcile(requestId: number, sessionIds: string[]): void {
    if (sessionIds.length === 0) {
      this.deferredDeviceReconciles.delete(requestId)
      this.deviceHost.post({
        type: 'device-host:reconcile-leases-result',
        requestId,
        endedSessionIds: [],
      })
      return
    }
    const entry = { sessionIds, active: true, retry: false }
    this.deferredDeviceReconciles.set(requestId, entry)
    void this.reconcileDeviceLeasesWithAgent(sessionIds)
      .catch(() => null)
      .then((endedSessionIds) => {
        if (this.deferredDeviceReconciles.get(requestId) !== entry) return
        if (endedSessionIds === null) {
          entry.active = false
          if (this.deviceHost.state !== 'starting' && this.deviceHost.state !== 'ready') {
            this.deferredDeviceReconciles.delete(requestId)
            return
          }
          if (entry.retry) {
            this.runDeviceLeaseReconcile(requestId, sessionIds)
          }
          return
        }
        this.deferredDeviceReconciles.delete(requestId)
        const posted = this.deviceHost.post({
          type: 'device-host:reconcile-leases-result',
          requestId,
          endedSessionIds,
        })
        if (!posted && endedSessionIds.length > 0) {
          for (const sessionId of endedSessionIds) this.queueEndedDeviceSession(sessionId)
        }
      })
  }

  private flushDeferredDeviceReconciles(): void {
    if (this.deferredDeviceReconciles.size === 0) return
    for (const [requestId, entry] of [...this.deferredDeviceReconciles.entries()]) {
      if (entry.active) {
        entry.retry = true
      } else {
        this.runDeviceLeaseReconcile(requestId, entry.sessionIds)
      }
    }
  }

  private agentExited(clean: boolean): void {
    // The plugins it woke are gone with it; its next process asks again.
    this.pluginHost.setWanted(false)
    this.wantsHostBridgeEvents = false
    this.wantsBotRemoteEvents = false
    // Drop in-flight sub-host call waiters belonging to the exited agent host so late replies or
    // timers never post stale callIds to a restarted agent host.
    for (const call of [...this.terminalCalls.values()]) call.cancel()
    for (const call of [...this.deviceCalls.values()]) call.cancel()
    // No turn of the agent host runs now, so none uses a device or a terminal.
    this.deviceHost.post({ type: 'device-host:turn-ended', sessionId: null })
    this.terminal.post({ type: 'terminal-host:turn-ended', sessionId: null })
    for (const answer of [...this.reportRequests.values()]) {
      answer({ ok: false, reason: 'failed', message: t('agentHost.exited') })
    }
    for (const answer of [...this.agentBusyRequests.values()]) {
      answer({ sessions: [], covered: false })
    }
    for (const answer of [...this.deviceLeaseReconcileRequests.values()]) answer(null)
    this.deviceLeaseReconcileRequests.clear()
    for (const answer of [...this.externalMcpRequests.values()]) answer(null)
    for (const answer of [...this.syncSnapshotRequests.values()]) answer(null)
    this.syncSnapshotRequests.clear()
    this.syncedChanges.end()
    for (const answer of [...this.syncApplyRequests.values()]) answer(null)
    this.syncApplyRequests.clear()
    for (const answer of [...this.syncBackendRequests.values()]) {
      answer({ ok: false, code: 'unavailable', message: 'Agent host exited' })
    }
    this.syncBackendRequests.clear()
    for (const answer of [...this.rebuildSearchRequests.values()]) {
      answer({ ok: false, error: 'Agent host exited' })
    }
    this.rebuildSearchRequests.clear()
    if (this.pluginSyncBackends.length > 0) {
      this.pluginSyncBackends = []
      this.options.pluginSyncBackendsChanged?.()
    }
    const roots = this.agentProcesses
    this.agentProcesses = []
    // After a clean stop the host has stopped every agent itself.
    if (clean || roots.length === 0) return
    log.warn(`Stopping ${roots.length} agent process tree(s) left by the agent host`)
    const seenAt = Date.now()
    const trees = roots.map((root) => ({ ...root, seenAt }))
    stopTrees(processControl(process.platform), trees, GRACE_MS, { excludeDetached: true }).then(
      ({ failures }) => {
        for (const { target, error } of failures) log.warn(`Could not stop ${target}: ${error}`)
      },
      (error: unknown) => log.warn(`Could not stop the agents: ${(error as Error).message}`),
    )
  }
}
