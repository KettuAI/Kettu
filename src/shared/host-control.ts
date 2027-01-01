import type { AttentionReminder } from './attention'
import type { AttentionParts } from './attention-parts'
import type { McpInstallEntry } from './mcp-discovery'
// Messages between main and the hosts: over `utilityProcess` messaging in the desktop app, or the
// IPC of `child_process.fork` when a host runs under Node.js.

import type { ProjectFolderMove } from './project-move'
import type { DeviceCall, DeviceCallAnswer } from './device-agent'
import type { RuntimeAnswer } from './artifact-capabilities'
import type { ArtifactImportResult } from './artifacts'
import type { ArtifactExportFormat, ArtifactTypeInfo, ExportedFile } from './artifact-types'
import type { SheetResults } from './artifact-sheet'
import type { DiagramExportPictures, ResolvedEmbeddedDiagrams } from './diagram-embed'
import type { AttachmentGrant } from './attachments'
import type { BotRemoteAnswer, BotRemoteCall, BotRemoteEvent } from './bots'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeEvent } from './host-dispatch'
import type {
  BrowserForward,
  BrowserOriginAnswer,
  BrowserOriginDecision,
  SessionBrowserTab,
} from './browser'
import type { ComputerApp, ComputerFrame, ComputerHold } from './computer-use'
import type { FileAccessCopiedFile, FileAccessMode, FileAccessStatus } from './file-access'
import type { ExternalMcpStatus } from './external-mcp'
import type { ControlOutcome } from './control'
import type { SshAuditRecord, SshSecretsPush, SshTestResult, SshVaultSnapshot } from './ssh-vault'
import type { Locale } from './locale'
import type { MarketAccount, MarketCall, MarketCallAnswer } from './market-publish'
import type { MediaGrantRecord } from './media'
import type { NotificationSoundScenario } from './notification-sounds'
import type { Platform } from './platform'
import type { RemoteDesktopBinaryViewerOpenParams } from './remote-desktop'
import type { PlanLimitNoticeLevel } from './plan-limits'
import type { PluginSystemAnswer, PluginSystemCall, PluginSystemEvent } from './plugin-system'
import type { PortError } from './port-rpc'
import type { ProtocolBridgeFailureCode } from './protocol-bridge'
import type { DeviceActivity, PairedVia } from './remote/activity'
import type { NewDevice, PairedDevice, PortDevice } from './remote/device'
import type { DeviceSessionReport, P2pNodeDiagnostics } from './remote/sessions'
import type {
  DiscoveredHosts,
  DiscoveryApprover,
  DiscoveryRequestEvent,
  PairGroup,
  ReverseGrant,
  ReverseHost,
} from './remote/discovery'
import type { HostAdminEvent, HostAdminMethod, JoinedDevice, JoinedVia } from './remote/host-admin'
import type {
  ClientRelayNodes,
  HostPairingState,
  HostRelayRoute,
  HostStatus,
  SshAddress,
  SshManageAction,
  SshManageResult,
  WslManageAction,
  WslManageResult,
  WslStartupMode,
} from './remote/hosts'
import type { ConfigSyncDomain, SyncKeyHandoffEnvelope } from './config-sync'
import type {
  HostSyncApplyRequest,
  HostSyncApplyResult,
  HostSyncSnapshot,
} from './config-sync-bridge'
import type { PluginRecallList } from './plugin-recalls'
import type { PluginRemoteAnswer, PluginRemoteCall } from './plugin-remote'
import type {
  PluginSyncBackendAnswer,
  PluginSyncBackendCall,
  PluginSyncBackendInfo,
} from './plugin-sync'
import type { ClientForwardTunnel, RemoteTransferItem } from './remote/transfers'
import type { ActiveUserForwardTunnel, DiscoveredLoopbackPort } from './remote/user-forwards'
import type { InboxAsk, InboxRecentItem } from './remote/inbox'
import type { DaemonDelegationMode } from './account-api'
import type { PairingState } from './remote/pairing'
import type { DirectAddress, WelcomeDaemonClientInfo } from './remote/protocol'
import type { ReportBuildResult, ReportRequest } from './report'
import type { TerminalCall, TerminalCallAnswer } from './terminal-agent'
import type { RelayConnection, RelayRegionStatus, RelayStatus } from './remote/relay-host'
import type { RelayGroup, RelayRoutingMode } from './remote/relay'
import type {
  DirectSettings,
  HostSettings,
  ProxySettings,
  RemoteInboxSettings,
  SettingsFile,
  SettingsPatch,
  TerminalSettings,
} from './settings'
import type { ThemeGithubSource, ThemeInstallResult, ThemeMarketplaceInstallResult } from './themes'
import type { FollowStepState, LiveQuickOptions } from './remote/push'
import type { AgentId, HarnessId } from './thread'
import type { UpdateResumeSession } from './update-resume'

export type { ReportBuildResult }

export interface BusySession {
  sessionId: string
  agentId: AgentId
  title: string | null
  turnStartedAt: number | null // when its running turn started, for how long it has run
  /** What it runs beside a turn, which quitting stops too; null when nothing. */
  background: BackgroundWork | null
}

/** What a session's agent runs beside a turn, which ending the agent stops with it. */
export interface BackgroundWork {
  /** Background commands, by what the agent said they do or their command. */
  commands: string[]
  /** Other background tasks, such as monitors, by what the agent said they do. */
  tasks: string[]
  /** Its subagents that run or wait for the user, by what they were started for. */
  subagents: string[]
  /** Jobs that wake the session later, such as cron and /loop wakeups. */
  scheduled: number
  /** The agent said work runs on in the background without naming it. */
  unnamed: boolean
}

/** Sessions whose turn is running, and how many of them wait for the user to approve something. */
export interface BusyCounts {
  running: number
  waiting: number
}

/** The memory of the host's process in MB: its JavaScript heap, and all of it. */
export interface HostMemory {
  heapMb: number
  rssMb: number
}

/**
 * The program that runs a script as Node.js, for the shell probe and the agents that are scripts:
 * Electron's binary (its LSUIElement Helper binary on macOS) with ELECTRON_RUN_AS_NODE in the
 * desktop app, Node.js itself under Node.js.
 */
export interface NodeRuntime {
  command: string
  /** Variables the program needs to run as Node.js, over the environment it is given. */
  env: Record<string, string>
}

export interface BusyTerminal {
  id: string
  projectPath: string
  /** 前台命令或后台进程摘要。 */
  title: string
  /** 进程 PID（当检测到独立后台进程或残留于服务 cgroup 内的脱离进程时提供）。 */
  pid?: number
  /** 是否为已脱离前台（如 nohup/setsid/后台作业或关闭标签页后仍留在服务 cgroup 内）的进程。 */
  background?: boolean
}

/** What the floating label and the stop shortcut ask of the session holding the computer. */
export type ComputerControlAction = 'take-over' | 'hand-back' | 'stop'

/** After this many failed starts in a row, the agent host starts without its workflow tasks. */
export const HOLD_TASKS_AFTER = 2

export type MainToHost =
  | {
      type: 'host:init'
      userDataPath: string
      appVersion: string
      platform: Platform
      isPackaged: boolean
      nodeRuntime: NodeRuntime
      fakeAgentPath: string | null // tools/fake-agent/main.ts in development, or from KETTU_FAKE_AGENT
      threadWorkerPath: string // the thread worker's bundle, which main builds beside the host's
      usageWorkerPath: string // the usage worker's bundle, built the same way
      // `kettu-core`, which does the usage worker's work in a process of its own; absent for the worker.
      corePath?: string | null
      // The Antigravity SQLite worker's bundle, built the same way; optional in tests.
      agyWorkerPath?: string
      // The session router's bundle, which a per-session agent's process runs under the user's Node.js.
      sessionRouterPath: string
      // The bundle of the process that runs Cline's SDK, which runs on `nodeRuntime`.
      clineHostPath: string
      // The MCP bridge among the helpers, where the build has one; absent from older mains.
      mcpBridgePath?: string | null
      // The macOS addon that tells whether the system suspended main, this host's parent.
      processControlPath?: string | null
      // The daemon's own `kettu`, which its entries in agents' files run; absent in the desktop app.
      mcpCommandPath?: string | null
      // The AppImage the desktop app runs from, whose own files move at every start.
      appImagePath?: string | null
      settings: HostSettings
      // Under Node.js, the local socket the host takes its ports on; the desktop app hands them over.
      socketPath?: string
      // The desktop app's computer use: the driver it ships and Kettu's own process and app ids.
      computer?: { driverPath: string; selfPid: number; selfIds: string[] }
      // What the host's requests to Kettu's download service say they are: the app or the daemon.
      userAgent?: string
      // The currently signed-in Kettu account id when Kettu's services are on; null when signed out.
      accountId?: string | null
      // Whether the parent process answers `host:resolve-proxy` for OS system proxy lookups.
      canResolveSystemProxy?: boolean
      // Whether the host runs inside the desktop app (true) rather than the headless daemon.
      hasMainBrowser?: boolean
      /** True when hosted by the Electron desktop app; false/absent under the headless daemon. */
      isDesktopApp?: boolean
      /** Whether a consumer (such as remote access) currently reads `host:live-activity` snapshots. */
      liveActivityEnabled?: boolean
      /** Leaves running workflow tasks paused, after starts in a row that failed with them. */
      holdTasks?: boolean
      /** The user restarted the host before this one, which did not answer any more. */
      replacesSilent?: boolean
    }
  // The port travels in the transfer list. `events` names the only events the port takes, as the
  // menu bar panel's takes its agents and routines alone; without it the port takes every event.
  // With `early`, the host still starts: it answers the first requests of a launch, keeps the others
  // until it has started, and says so on the port.
  | { type: 'host:connect'; windowId: number; events?: readonly string[]; early?: true }
  // A paired device's session, which may do less than a window. In the desktop app the port
  // travels in the transfer list; under Node.js this is the first message on the socket's port.
  | { type: 'host:connect'; device: PortDevice }
  | { type: 'host:settings'; settings: HostSettings }
  /** Asks for a sign of life, which the host gives at once with `host:alive`. */
  | { type: 'host:alive' }
  // The values of the Marketplace servers' inputs, by server id and input name, all of them each
  // time: right after host:init at every start, and whenever they change.
  // The key store, whole: input values by server id, then input name; and each OAuth server's
  // sign-in, an opaque JSON text only the agent host reads, by server id.
  | {
      type: 'host:market-keys'
      values: Record<string, Record<string, string>>
      oauth?: Record<string, string>
      agentEnv?: Record<string, Record<string, string>>
      // The secrets the plugins declare, by plugin id then key; read by the plugin's own script only.
      pluginSecrets?: Record<string, Record<string, string>>
      // The secrets of Bots' webhook entries, by entry id; they only check calls' signatures.
      botWebhookSecrets?: Record<string, string>
      // Each Bot channel connection's credentials, by connection id; read by its plugin only.
      botChannelSecrets?: Record<string, Record<string, string>>
      // The key that seals the backups of agents' MCP files, once host:mcp-backup-key made one.
      backupKey?: string
      // 模型服务商 API Key 映射（按服务商 ID 索引），仅驻留 agent-host 内存。
      providerKeys?: Record<string, string>
      // The addresses each of those keys was entered for; a key without them predates them.
      providerKeyAddresses?: Record<string, string[]>
      // 为 true 表示密钥保存在仅本人可读的明文文件中（如 daemon 模式）。
      providerKeysPlainText?: boolean
    }
  // Host-local Managed SSH Servers metadata and secret pushes (secrets go to agent-host memory only).
  | { type: 'host:ssh-vault'; vault: SshVaultSnapshot }
  | { type: 'host:ssh-secrets'; secrets: SshSecretsPush }
  | { type: 'mcp-install-result'; callId: number; error: string | null }
  | { type: 'mcp-backup-key-result'; callId: number; error: string | null }
  | { type: 'host:busy-request'; requestId: number }
  // Daemon CLI 查询对外开放 Kettu MCP 的实时状态，或轮换本地 HTTP 令牌。
  | {
      type: 'host:external-mcp-status-request'
      requestId: number
      rotateToken?: boolean
      retry?: boolean
    }
  // User sessions currently interrupted by an immediate update restart; answered by host:update-resume.
  | { type: 'host:update-resume-request'; requestId: number }
  // A problem report's bundle, answered by host:report. The parent adds its own part; the host
  // reads the logs, its agents and sessions, and writes the zip under its data folder.
  | {
      type: 'host:report-request'
      requestId: number
      request: ReportRequest
      parent: Record<string, unknown>
      settings: SettingsFile | null
      crashDir: string | null
      screenshot: string | null // PNG in base64, as a forked host's messages are JSON
    }
  | { type: 'host:grant'; requestId: number; grants: AttachmentGrant[] } // answered by host:granted
  // `artifact.content`: the files of a version, the latest when `version` is null.
  | { type: 'host:artifact-content-request'; requestId: number; id: string; version: number | null }
  // `artifact.list`: the id of every artifact the host has, Recently deleted included.
  | { type: 'host:artifact-list-request'; requestId: number }
  // `artifact.import`: a file or folder the user chose in main's dialog, made an artifact in
  // `project`, or in a new scratch folder when `project` is null.
  | {
      type: 'host:artifact-import-request'
      requestId: number
      path: string
      project: string | null
    }
  // A page's message to the runtime, from the artifact origin main serves it on: answered by
  // host:artifact-runtime-answer under the same id, once, or for a stream with each event and the end.
  | { type: 'host:artifact-runtime'; requestId: number; artifactId: string; message: unknown }
  // The page closed the request, which ends its stream.
  | { type: 'host:artifact-runtime-cancel'; requestId: number }
  // `artifact.export`: a typed version converted on the host, for main to save.
  | {
      type: 'host:artifact-export-request'
      requestId: number
      id: string
      version: number
      format: ArtifactExportFormat
      /** For CSV, the sheet to write, from 0. */
      sheet?: number
      /** For a workbook, its formula cells' results as a viewer worked them out. */
      results?: SheetResults
      /** For a document or slide deck, rendered pictures of its embedded diagrams. */
      diagrams?: DiagramExportPictures
    }
  // `artifact.embeddedDiagrams`: resolved embedded diagrams for print, thumbnails, export and publishing.
  | {
      type: 'host:artifact-embedded-diagrams-request'
      requestId: number
      id: string
      version: number | null
    }
  | { type: 'host:power'; state: 'suspend' | 'resume' }
  // The window's color mode, right after host:init at every start and whenever it changes.
  | { type: 'host:color-mode'; mode: 'light' | 'dark' }
  // On Windows, whether the computer runs on battery, for its load; sent at start and on change.
  | { type: 'host:battery'; onBattery: boolean }
  /** `verbose`: detailed records; `perf`: L1 local performance sampling. */
  | { type: 'host:log-level'; level: 'debug' | 'info'; verbose: boolean; perf?: boolean }
  // Allow once, from a request's notification: answered as one of the host's own windows would.
  | { type: 'host:permission-answer'; sessionId: string; requestId: string; optionId: string }
  // The answer to a host:browser-call, its result or the error that refused it.
  | { type: 'browser-result'; callId: number; result?: unknown; error?: unknown }
  // The answer to a host:device-call, from the device host.
  | { type: 'device-result'; callId: number; answer: DeviceCallAnswer }
  // Asks the agent host which persisted device lease holders are archived, deleted, or ended.
  | { type: 'host:reconcile-device-leases'; requestId: number; sessionIds: string[] }
  // The answer to a host:terminal-call, from the terminal host.
  | { type: 'terminal-result'; callId: number; answer: TerminalCallAnswer }
  // The host's Kettu account while it is signed in with Kettu's services on, which lists the
  // Marketplace tools: right after host:init at every start, and whenever it changes.
  | { type: 'host:market-account'; account: MarketAccount | null }
  // The active Kettu account id for account-scoped state (such as artifact ownership/isolation),
  // null when signed out or when Kettu's services are off.
  | { type: 'host:account'; accountId: string | null }
  // Records Kettu account ownership for an unowned local artifact once published to Kettu.
  | { type: 'host:artifact-claim-owner'; id: string; accountId: string }
  // The answer to a host:market-call.
  | { type: 'market-result'; callId: number; answer: MarketCallAnswer }
  // The answer to a host:trash-call: null once every path is in the trash, else why one is not.
  | { type: 'trash-result'; callId: number; error: string | null }
  // The answer to a host:reveal-path: whether the parent revealed or opened the path.
  | { type: 'reveal-path-result'; callId: number; ok: boolean }
  // `host:open-browser` 的应答：主进程是否成功在宿主机系统默认浏览器中打开链接。
  | { type: 'open-browser-result'; callId: number; ok: boolean }
  // The answer to a host:plugin-system: what a plugin asked of the system, done or why not.
  | { type: 'plugin-system-result'; callId: number; answer: PluginSystemAnswer }
  // The user clicked a plugin's notification, or pressed a combination a plugin holds.
  | { type: 'plugin-system-event'; event: PluginSystemEvent }
  // The answer to a host:resolve-proxy: PAC proxy string from the OS/Chromium proxy stack, or null.
  | { type: 'proxy-result'; callId: number; proxy: string | null }
  // How far the download a host:protocol-bridge started has come, 0 to 100.
  | { type: 'protocol-bridge-progress'; callId: number; percent: number }
  // The bridge was recalled: the running one ends, and the next use asks for it again.
  | { type: 'protocol-bridge-stop' }
  // The answer to a host:protocol-bridge: the installed binary, or why it could not be installed.
  | {
      type: 'protocol-bridge-result'
      callId: number
      path: string | null
      error: { code: ProtocolBridgeFailureCode; message: string } | null
    }
  // The answer to a host:settings-call.
  | { type: 'settings-result'; callId: number; answer: SettingsCallAnswer }
  // The answer to a host:theme-call.
  | { type: 'theme-result'; callId: number; answer: ThemeCallAnswer }
  // The answer to a host:plugin-secret: null once the key store holds the change, else why not.
  | { type: 'plugin-secret-result'; callId: number; error: string | null }
  // The answer to a host:bot-webhook-secret: null once the key store holds the change, else why not.
  | { type: 'bot-webhook-secret-result'; callId: number; error: string | null }
  // The answer to a host:bot-channel-secret: null once the key store holds the change, else why not.
  | { type: 'bot-channel-secret-result'; callId: number; error: string | null }
  // 对 host:provider-key 的应答：成功落盘返回 null，否则返回错误原因。
  | { type: 'provider-key-result'; callId: number; error: string | null }
  // A browser call now waits for the user to answer a new origin, so its limit grows to that wait.
  | { type: 'host:browser-waiting'; callId: number; waiting: boolean }
  // A page waits for a new origin: the session's thread shows it, waiting for the user.
  | { type: 'host:browser-origin-ask'; requestId: number; sessionId: string; origin: string }
  // The wait ended, from the pane or the card, so the session's card takes the answer.
  | { type: 'host:browser-origin-answer'; requestId: number; decision: BrowserOriginAnswer }
  // The user handed the session's page back after taking it over: the thread says for how long.
  | { type: 'host:browser-handed-back'; sessionId: string; durationMs: number }
  // The user answered a step on the session's page while no ask call waited for it.
  | { type: 'host:browser-ask-answered'; sessionId: string; outcome: ControlOutcome }
  // The host's own desktop window's browser tabs for one session; empty clears what main reported.
  | { type: 'host:browser-tabs'; sessionId: string; tabs: SessionBrowserTab[] }
  // Replaces every session's browser tabs reported by main (on host start/restart or window close).
  | { type: 'host:browser-tabs-sync'; sessions: Record<string, SessionBrowserTab[]> }
  // Local sessions whose browser target was explicitly bound in main (engine, profile, shared tab, or draft transfer).
  | { type: 'host:browser-bound'; sessionIds: string[] }
  // The floating label's buttons and the stop shortcut, for the session holding the computer.
  | { type: 'host:computer-control'; sessionId: string; action: ComputerControlAction }
  // Where the window the holding session uses is now; answered by host:computer-frame.
  | { type: 'host:computer-frame-request'; requestId: number }
  // The user handed a device back after taking it over in the session's turn.
  | { type: 'host:device-handed-back'; sessionId: string; durationMs: number }
  // The user handed back a terminal the session's agent started.
  | { type: 'host:terminal-handed-back'; sessionId: string; durationMs: number }
  // The plugin host is ready. In the desktop app its port travels in the transfer list; under
  // Node.js `socketPath` names the socket to connect to.
  | { type: 'host:plugin-port'; socketPath?: string }
  // Result of a cross-computer Bot bridge call returned from main.
  | { type: 'bot-remote-result'; callId: number; answer: BotRemoteAnswer }
  // Remote host online/offline and session state updates forwarded from main to BotManager.
  | { type: 'host:bot-remote-event'; event: BotRemoteEvent }
  // 通用跨机调度桥的调用结果（主进程返回给 AgentHost）。
  | { type: 'host-bridge-result'; callId: number; answer: HostBridgeAnswer }
  // 通用跨机调度桥的远端主机与会话事件（主进程推送给 AgentHost）。
  | { type: 'host:bridge-event'; event: HostBridgeEvent }
  | { type: 'host:window-pace'; windowId: number; paceMs: number }
  // Tells the agent host whether live activity snapshots (`host:live-activity`) are consumed.
  | { type: 'host:live-activity-enabled'; enabled: boolean }
  // Offscreen PNG render result for a `request_decision` HTML or artifact frame preview.
  | {
      type: 'decision-render-result'
      callId: number
      pngBase64: string | null
      width?: number
      height?: number
    }
  // 主进程请求读取 agent-host 托管的 5 个配置同步域真实快照，由 host:sync-snapshot 应答。
  | { type: 'host:sync-snapshot-request'; requestId: number }
  // 主进程下发 5 个配置同步域的远端增量落盘与内存态刷新请求，由 host:sync-apply 应答。
  | { type: 'host:sync-apply-request'; requestId: number; request: HostSyncApplyRequest }
  // Before a quit: a synced change the host still holds back is told now, then host:sync-changes.
  | { type: 'host:sync-changes-request'; requestId: number }
  // 主进程调用 agent-host 执行已启用第三方同步后端插件的 `sync.*` 事件，由 host:sync-backend-result 应答。
  | { type: 'host:sync-backend-call'; requestId: number; call: PluginSyncBackendCall }
  // 主进程向 agent-host 返回插件远程数据原语调用结果。
  | { type: 'plugin-remote-result'; callId: number; answer: PluginRemoteAnswer }
  // 主进程将来自远端配对主机的同插件 Tier 2 轻量消息派发给 agent-host。
  | {
      type: 'host:plugin-remote-message'
      pluginId: string
      fromHostId: string
      channel: string
      payload: unknown
    }
  | { type: 'file-access-probe-result'; callId: number; status: FileAccessStatus }
  | {
      type: 'file-access-pick-copy-result'
      callId: number
      copied?: FileAccessCopiedFile
      cancelled?: boolean
      error?: string
    }
  | {
      type: 'file-access-copy-protected-result'
      callId: number
      copiedPath: string | null
      error?: string
    }
  | { type: 'file-access-reopen-result'; callId: number; ok: boolean; error?: string }
  // Ask agent-host to safely rebuild and compact the derived search index online (threads.db stays read-only).
  | { type: 'host:storage-rebuild-search-request'; requestId: number }
  // Stop active agent processes and cancel/settle in-flight refreshes before removing an agent folder.
  | {
      type: 'host:prepare-agent-remove-request'
      requestId: number
      agentId: AgentId
      release?: boolean
    }
  | { type: 'host:shutdown' }

/**
 * What the settings' owner knows beyond the file, by the row's tool id: an account's email, a
 * list's count, whether a secret is set (never the secret).
 */
export type SettingFacts = Record<string, string | number | boolean | null>

/** The settings as their owner keeps them, for an agent's settings tools. */
export interface SettingsSnapshot {
  file: SettingsFile
  /** The owner is the desktop app, so the rows of its window and its computer apply. */
  desktop: boolean
  facts: SettingFacts
}

/** `plugins`: the change is the plugin service's own, the only one that may remove a plugin's items. */
export type SettingsCall =
  | { kind: 'read' }
  // `plugins` and `copies` are for the plugin and skill services' own patches.
  | { kind: 'change'; patch: SettingsPatch; plugins?: true; copies?: true }
  | { kind: 'addAgent'; harnessId: HarnessId; name: string; configDir: string }

/** The snapshot after the call, or why the owner refused the change, which changed nothing. */
export type SettingsCallAnswer =
  { result: SettingsSnapshot; addedAgentId?: AgentId } | { error: string }

/** Summary of an installed theme returned by main/daemon to agent-host extension tools. */
export interface HostThemeSummary {
  id: string
  name: string
  active: boolean
  source: 'builtin' | 'marketplace' | 'plugin' | 'file' | 'github'
  listingId?: string
  pluginId?: string
  handle?: string
  official?: boolean
  github?: ThemeGithubSource
  /** Absolute disk path (`themes/<id>` or `themes/<id>.json`) for user-installed themes. */
  path?: string
  version?: string | null
  format?: 1 | 2
  optionsCount?: number
  hasCss?: boolean
  swatch?: { bg?: string; fg?: string }
}

/** One validated theme file passed from agent-host to ThemeStore for GitHub theme installation. */
export interface HostThemeInstallFile {
  path: string
  dataBase64: string
}

export type ThemeCall =
  | { kind: 'list'; force?: boolean }
  | { kind: 'installMarketplace'; listingId: string; use: boolean }
  | {
      kind: 'installGithub'
      files: HostThemeInstallFile[]
      github: ThemeGithubSource
      use: boolean
    }
  | { kind: 'installLocal'; path: string; use: boolean }
  | { kind: 'path'; id: string; force?: boolean }
  | { kind: 'remove'; id: string }

export type ThemeCallResult =
  | { kind: 'list'; chosen: string; themes: HostThemeSummary[] }
  | { kind: 'installMarketplace'; result: ThemeMarketplaceInstallResult; chosen: string }
  | { kind: 'installGithub'; result: ThemeInstallResult; chosen: string }
  | { kind: 'installLocal'; result: ThemeInstallResult; chosen: string }
  | { kind: 'path'; path: string | null }
  | { kind: 'remove'; removed: boolean }

export type ThemeCallAnswer = { result: ThemeCallResult } | { error: string }

/** A file of an artifact's version: its path in the artifact, and where its bytes lie on disk. */
export interface ArtifactContentFile {
  path: string
  file: string // in artifacts/content/
  size: number
}

/**
 * The host's answer to `host:artifact-content-request`: the version's files, and `key`, which
 * names what they are together, for its thumbnail.
 */
export type ArtifactContentResult =
  | {
      kind: 'found'
      version: number
      title: string
      key: string
      /** The latest version declares what reads beyond the page, so its pages get no CDN. */
      strict: boolean
      files: ArtifactContentFile[]
      /** Made from a type: its viewer is served in place of the entry page. */
      type?: ArtifactTypeInfo | null
      /** The Kettu account id owning this artifact, or null for an unowned local artifact. */
      ownerAccountId?: string | null
    }
  | { kind: 'not_found' }
  | { kind: 'failed' }

/** The host's answer to `host:artifact-export-request`. */
export type ArtifactExportResult =
  | { kind: 'exported'; title: string; files: ExportedFile[] }
  | { kind: 'not_found' }
  | { kind: 'failed'; message: string }

/** The host's answer to `host:artifact-embedded-diagrams-request`. */
export type ArtifactEmbeddedDiagramsResult =
  | { kind: 'resolved'; resolved: ResolvedEmbeddedDiagrams }
  | { kind: 'unsupported' }
  | { kind: 'not_found' }
  | { kind: 'failed'; message: string }

/** What main needs to know of an artifact to publish it: its latest version and when it was made. */
export interface ArtifactBrief {
  id: string
  version: number
  createdAt: number
  updatedAt: number
  /** In Recently deleted. */
  deleted: boolean
  /** The Kettu account id owning this artifact, or null for an unowned local artifact. */
  ownerAccountId?: string | null
}

/** The host's answer to `host:artifact-list-request`. */
export type ArtifactListResult = { kind: 'listed'; artifacts: ArtifactBrief[] } | { kind: 'failed' }

/** An agent process the host runs; its start time tells it apart from a later one with its pid. */
export interface AgentProcess {
  agentId: AgentId
  pid: number
  startedAt: number
}

/** A request's one-time answer a notification may offer, by the agent's own name for it. */
export interface AttentionAnswer {
  optionId: string
  name: string
}

/**
 * The request behind a permission's attention: the id `host:waiting` lists it under while it
 * waits, and the one-time answers when the request fits in a notification.
 */
export interface AttentionRequest {
  id: string
  allow?: AttentionAnswer
  deny?: AttentionAnswer
  /** Request semantic kind and 2-3 quick options for mobile Live Activities. */
  actionKind?: 'execute' | 'edit' | 'review' | 'question'
  quickOptions?: LiveQuickOptions
  /** Line diff counts for file edit permissions. */
  diffAdded?: number
  diffRemoved?: number
}

/** Lightweight host snapshot forwarded to remote-host to drive mobile Live Activities. */
export interface HostActivityRunning {
  sessionId: string
  agentId: string
  title: string
  turnStartedAt: number
  project?: string
  body?: string
  /** Current running phase (for example thinking, writing, execute, edit). */
  phase?: string
  /** Active tool kind used to pick the semantic icon on the Lock Screen card. */
  activityKind?: string
  plan?: { done: number; total: number; current?: string; lastCompleted?: string }
  parentId?: string | null
  /** The turn is only held open for background work: a device that can say so does not count it. */
  waitsOnBackground?: true
}

export interface HostActivityRecent {
  sessionId: string
  agentId: string
  title: string
  endedAt: number
  body?: string
  project?: string
  /** Duration of the finished turn in milliseconds. */
  workedMs?: number
  /** Number of changed files for a completed turn. */
  changedFiles?: number
  /** Exit code for a failed turn when available. */
  exitCode?: number
}

/** A session whose reply is in while background tasks it started still run. */
export interface HostActivityBackground extends HostActivityRecent {
  /** How many, without scheduled wake-ups; absent when the agent names none. */
  backgroundTasks?: number
  /** The agent holds its turn open meanwhile, so the session has not ended a turn yet. */
  turnOpen?: true
}

export interface HostActivityLimit {
  agentId: string
  label: string
  planLabel?: string
  resetsAt?: number
  pausedSessions?: number
  /** Timestamp (ms) of the latest session paused by this limit, bounding Live Activity TTL. */
  pausedAt?: number
}

export interface HostActivityWaitingMeta {
  agentId: string
  title: string
  since: number
  project?: string
}

/**
 * Ownership and outcome metadata for one session or task entry in `HostActivitySnapshot`, kept
 * under `HostActivitySnapshot.follow` so older consumers and existing snapshot shapes stay intact.
 */
export interface HostActivitySessionMeta {
  /** Owning local Bot id (omitted for sessions whose Bot lives on another host). */
  botId?: string
  /** Owning local Bot display name when known. */
  botName?: string
  /** True for a Bot's main chat (`origin === 'bot_main'`), excluded from project coverage. */
  botMain?: true
  /** Primary project folder path (omitted for scratch sessions and Bot main chats). */
  projectPath?: string
  /** True for a scratch ("No project") session, excluded from project coverage. */
  scratch?: true
  /** Parent session id for subagents, used to include children under a followed session. */
  parentId?: string
  /** Owning workflow task id for task entries or local step sessions. */
  taskId?: string
  /** Ordered workflow step states for a workflow task entry. */
  steps?: FollowStepState[]
  /** Open pull request number when known. */
  pullRequest?: number
  /** Changed files count on the latest turn when known. */
  files?: number
  /** Latest turn summary or error line for a followed subject. */
  lastLine?: string
  /** True when the session's latest turn ended in failure (even if already read on desktop). */
  failed?: true
  /** Timestamp (ms) when the session's latest turn ended. */
  endedAt?: number
  /** Count of waiting scheduled jobs (timers/crons) on this session, when any. */
  scheduled?: number
  /** Earliest next trigger time (epoch ms) among waiting scheduled jobs, when known. */
  nextScheduledAt?: number
}

/** Workflow task summary carried in `HostActivitySnapshot.follow.tasks`. */
export interface HostActivityFollowTask {
  title: string
  projectPath?: string
  status: 'running' | 'done'
  /** True when the task awaits user review, decision, reply, circuit breaker, or blocked step. */
  needsYou?: true
  /** True when the task is stuck or merge-failed with no active parallel work. */
  error?: true
  steps?: FollowStepState[]
  done?: number
  total?: number
  line?: string
  since?: number
  endedAt?: number
  /** Local session ids (step sessions + task id) associated with this task. */
  sessionIds?: string[]
}

/**
 * Ownership metadata and entity existence catalog for followed Live Activities and v4 grouped
 * `running` rows. Never forwarded verbatim to older phones.
 */
export interface HostActivityFollowData {
  bySession: Record<string, HostActivitySessionMeta>
  /** Running entries beyond the general `running` cap so followed subjects stay resolved. */
  running?: HostActivityRunning[]
  /** Background-waiting entries omitted from or beyond the general `background` list. */
  background?: HostActivityBackground[]
  /** Unarchived, non-prepared public session ids currently on this host. */
  sessions?: string[]
  /** Local Bots currently on this host (excluding relocated Bots), keyed by `botId`. */
  bots?: Record<string, { name: string; mainSessionId?: string | null; paused?: true }>
  /** Unarchived projects currently registered on this host, keyed by primary `path`. */
  projects?: Record<string, { name: string }>
  /** Non-archived, non-cancelled, non-dropped workflow tasks on this host, keyed by `taskId`. */
  tasks?: Record<string, HostActivityFollowTask>
}

export interface HostActivitySnapshot {
  running: HostActivityRunning[]
  error: HostActivityRecent[]
  ended: HostActivityRecent[]
  background?: HostActivityBackground[]
  limit: HostActivityLimit | null
  waitingMeta: Record<string, HostActivityWaitingMeta>
  /** Ownership metadata and entity catalog for followed cards and v4 grouped `running` rows. */
  follow?: HostActivityFollowData
}

/** Who had the session in front when it happened: any window or device, whether a local window, and which devices. */
export interface AttentionFront {
  any: boolean
  /** Whether a local desktop window (non-device port) had the session in front. */
  local?: boolean
  devices: string[]
}

export type HostToMain =
  // Keep (or, with null, clear) a server's OAuth sign-in after the host connected, renewed or
  // disconnected it; main stores the text as it stores keys and pushes host:market-keys again.
  | { type: 'host:market-oauth'; serverId: string; state: string | null }
  | { type: 'host:mcp-install'; callId: number; entries: McpInstallEntry[] }
  // Makes the key store's backup key if it has none; main pushes host:market-keys with it, then answers.
  | { type: 'host:mcp-backup-key'; callId: number }
  | { type: 'host:ready' }
  // It still starts, but has read what a launch asks for first, so the app's windows may connect.
  | { type: 'host:early' }
  /** The answer to main's own `host:alive`, with what the process holds. */
  | ({ type: 'host:alive' } & HostMemory)
  // The harnesses whose user program the host's first start found, in the order to add them: the
  // settings' owner adds their default agents and records the first start as done.
  | { type: 'host:first-start'; harnesses: HarnessId[] }
  // The user started a session with this agent, or switched one to it.
  | { type: 'host:agent-used'; agentId: AgentId }
  | { type: 'host:agent-processes'; processes: AgentProcess[] }
  | { type: 'host:projects'; paths: string[] }
  /** An artifact was made, changed, deleted or restored. */
  | { type: 'host:artifacts-changed' }
  /** Sessions archived or deleted, whose terminals end. */
  | { type: 'host:sessions-ended'; sessionIds: string[] }
  | { type: 'host:auth-commands'; commands: string[] } // terminal sign-in commands it built
  | {
      type: 'host:attention'
      sessionId: string
      /** Originating side-chat session ID when this attention came from a side chat of `sessionId`. */
      sideSessionId?: string
      kind: 'permission' | 'turn-ended' | 'error' | 'routine-ended'
      /** 触发通知的智能体标识，供移动端通知副标题展示。 */
      agentId?: AgentId
      /** 回合完成时改动的文件总数，供移动端通知副标题精炼呈现。 */
      changedFiles?: number
      /** Tasks and sub-agents still running after the turn ended, which a notification adds. */
      backgroundTasks?: number
      /** Optional sound scenario override (for example, Bot or subtask turn completion). */
      soundScenario?: NotificationSoundScenario
      /** A reminder came due, sent as a turn that ended since older clients know that kind. */
      reminder?: AttentionReminder
      /** Inbox summary item opened when clicking an auto-archive completion notification. */
      inboxItemId?: string
      title: string
      body: string
      /** What the title and body are made of, for a device that writes them in its own language. */
      parts?: AttentionParts
      // A request the notification may allow once itself, without opening the session.
      allowOnce?: { requestId: string; optionId: string }
      request?: AttentionRequest
      front?: AttentionFront
    }
  // An agent's routines paused at a plan limit; it has no session and opens the Routines page.
  | {
      type: 'host:attention'
      kind: 'routine-paused'
      agentId: AgentId
      title: string
      body: string
    }
  // A plan limit window of an agent's account reached 90%, was used up, or reset after that.
  | {
      type: 'host:attention'
      kind: 'plan-limit'
      agentId: AgentId
      level: PlanLimitNoticeLevel
      /** The account and the window, alike on every host signed in to that account. */
      key: string
      usedPercent: number | null
      /** The session the used-up window stopped, whose own notice this one replaces. */
      sessionId?: string
      title: string
      body: string
    }
  // A workflow task starts to need the user, or it ended or was cancelled; it opens the task.
  | {
      type: 'host:attention'
      kind: 'task-needs-you' | 'task-ended'
      taskId: string
      title: string
      body: string
      // A step's session, for devices, which open sessions rather than tasks.
      sessionId?: string
      front?: AttentionFront
    }
  /** Sound-only notification cue (such as a background subagent finishing without a banner). */
  | { type: 'host:sound'; scenario: NotificationSoundScenario }
  | { type: 'host:badge'; count: number } // pending permission requests across sessions
  // What waits for the user, by session: the ids of the requests, new sites, apps and setups.
  | { type: 'host:waiting'; sessions: Record<string, string[]> }
  // 供移动端实时活动（灵动岛 / 锁屏卡片）消费的运行中会话、最近错误/完成与限额快照。
  | { type: 'host:live-activity'; activity: HostActivitySnapshot }
  // A window or device showed the session, or it was marked read: its turn was seen.
  | { type: 'host:seen'; sessionId: string }
  | ({ type: 'host:busy-changed' } & BusyCounts) // for the tray's state line
  // Whether any routine run is starting or running, for keeping the computer from idle sleep.
  | { type: 'host:routines-working'; working: boolean }
  // Bot work runs on this host, which keeps the computer from idle sleep.
  | { type: 'host:bot-work-working'; working: boolean }
  | { type: 'host:busy'; requestId: number; sessions: BusySession[] }
  // It ends itself and wants to be started again at once, which is no crash.
  | { type: 'host:renewing' }
  // It moves stored files before it can be ready, which may take longer than a start does.
  | { type: 'host:slow-start' }
  // Names the startup phase advancing before host:ready, so the parent keeps waiting up to its
  // total startup ceiling and can log where a stalled start stopped.
  | { type: 'host:startup-progress'; step: string }
  // Every change of a project's folder made here, oldest first, sent at each start: what is stored
  // by the old folder outside the host follows. Whoever takes them makes each once, by its id.
  | { type: 'host:project-moves'; moves: ProjectFolderMove[] }
  // A changed folder's files can be put neither way, so it ends, as every start will until the file
  // the text names can be written.
  | { type: 'host:stuck'; message: string }
  // 回传对外开放 Kettu MCP 的最新实时状态给 daemon CLI。
  | { type: 'host:external-mcp-status'; requestId: number; status: ExternalMcpStatus }
  | { type: 'host:update-resume'; requestId: number; sessions: UpdateResumeSession[] }
  | { type: 'host:report'; requestId: number; result: ReportBuildResult }
  | { type: 'host:granted'; requestId: number }
  | { type: 'host:artifact-content'; requestId: number; result: ArtifactContentResult }
  | { type: 'host:artifact-list'; requestId: number; result: ArtifactListResult }
  | { type: 'host:artifact-import'; requestId: number; result: NonNullable<ArtifactImportResult> }
  | { type: 'host:artifact-runtime-answer'; requestId: number; answer: RuntimeAnswer }
  | { type: 'host:artifact-export'; requestId: number; result: ArtifactExportResult }
  | {
      type: 'host:artifact-embedded-diagrams'
      requestId: number
      result: ArtifactEmbeddedDiagramsResult
    }
  | { type: 'host:media-grant'; grant: MediaGrantRecord }
  | { type: 'host:media-revoke'; sessionId: string | null } // null drops them all
  // A window's or device's answer to the new origin main's page asked for, from the session's card.
  | {
      type: 'host:browser-origin-decide'
      sessionId: string
      requestId: number
      decision: BrowserOriginDecision
    }
  // A browser tool call for main to run on the session's page; answered by browser-result.
  | {
      type: 'host:browser-call'
      callId: number
      sessionId: string
      tool: string
      args: Record<string, unknown>
      /** The calling session's project, which its always-allowed sites are stored under. */
      projectPath: string
      /** A tab of the user's they just allowed the agent. */
      allowTab?: string
      /** 用户刚刚批准切换的外部浏览器目标 ID。 */
      allowTarget?: string
      /** 用户刚刚批准的单次本地文件上传审批令牌。 */
      allowUpload?: string
      /** 是否为隔离 Bot 工作会话（强制锁定内置浏览器）。 */
      isolated?: boolean
      /** Whether external `http(s)` origins require per-site confirmation cards for this session. */
      strictOrigins?: boolean
    }
  // The last running turn that used the session's page ended: the page is nobody's now.
  | { type: 'host:browser-turn-ended'; sessionId: string }
  // Done or Skip on the card of a step the agent asked for, which the page's waiting call takes.
  | { type: 'host:browser-ask-answer'; sessionId: string; outcome: ControlOutcome }
  // An agent's device tool call for the device host; answered by device-result.
  | { type: 'host:device-call'; callId: number; call: DeviceCall }
  // Answers host:reconcile-device-leases with ended/orphaned session IDs.
  | { type: 'host:device-leases-reconciled'; requestId: number; endedSessionIds: string[] }
  // Cross-computer Bot bridge calls routed through main's HostSessions; answered via bot-remote-result.
  | { type: 'host:bot-remote-call'; callId: number; call: BotRemoteCall }
  // Whether local Bots currently need remote host/session events forwarded from main.
  | { type: 'host:bot-remote-events'; needed: boolean }
  // 通用跨机调度桥调用，经主进程 HostSessions 路由到已配对远端主机。
  | { type: 'host:bridge-call'; callId: number; call: HostBridgeCall }
  // 告知主进程 AgentHost 当前是否有活跃跨机追踪需要转发远端事件。
  | { type: 'host:bridge-events'; needed: boolean }
  // The turn of a session whose agent used a device ended: its devices are nobody's now.
  | { type: 'host:device-turn-ended'; sessionId: string }
  // An agent's terminal tool call for the terminal host; answered by terminal-result.
  | { type: 'host:terminal-call'; callId: number; call: TerminalCall }
  // The turn of a session whose agent used a terminal ended: its terminals are nobody's now.
  | { type: 'host:terminal-turn-ended'; sessionId: string }
  // A Marketplace API call, which main or the daemon makes with the account's access token;
  // answered by market-result.
  | { type: 'host:market-call'; callId: number; call: MarketCall }
  // Absolute paths for the system's trash, which only main reaches; answered by trash-result.
  | { type: 'host:trash-call'; callId: number; paths: string[] }
  // Ask main to reveal or open a local path in the system file manager; answered by reveal-path-result.
  | { type: 'host:reveal-path'; callId: number; path: string; isDirectory: boolean }
  // 请求主进程在宿主机系统默认浏览器中打开受信任的 http(s) 登录链接；由 open-browser-result 应答。
  | { type: 'host:open-browser'; callId: number; url: string }
  // What a plugin's script asks of the system, which only main reaches; answered by
  // plugin-system-result.
  | { type: 'host:plugin-system'; callId: number; call: PluginSystemCall }
  // Ask main to bring the desktop window back to the foreground after a browser OAuth callback settles.
  | { type: 'host:focus-window' }
  // Ask main or the daemon to resolve the OS system proxy for an http(s) URL; answered by proxy-result.
  | { type: 'host:resolve-proxy'; callId: number; url: string }
  // Ask main or the daemon for the installed protocol converter, downloading it first when missing;
  // answered by protocol-bridge-result, after protocol-bridge-progress while it downloads.
  | { type: 'host:protocol-bridge'; callId: number }
  // Keeps a plugin's secret in the key store, or with a null value clears it; with a null key it
  // clears every secret of the plugin. Answered by plugin-secret-result, after host:market-keys.
  | {
      type: 'host:plugin-secret'
      callId: number
      pluginId: string
      key: string | null
      value: string | null
    }
  // Keeps a Bot webhook entry's secret in the key store, or with a null value clears it.
  // Answered by bot-webhook-secret-result, after host:market-keys.
  | { type: 'host:bot-webhook-secret'; callId: number; entryId: string; value: string | null }
  // Keeps a Bot channel connection's credentials in the key store, replacing those before, or with
  // null clears them. Answered by bot-channel-secret-result, after host:market-keys.
  | {
      type: 'host:bot-channel-secret'
      callId: number
      connectionId: string
      values: Record<string, string> | null
    }
  // 保存或清除（null）某个模型服务商的 API Key；写盘并下发 host:market-keys 后以 provider-key-result 应答。
  | {
      type: 'host:provider-key'
      callId: number
      providerId: string
      value: string | null
      // The addresses the key was entered for.
      addresses?: string[]
    }
  // An agent's settings tool reads the settings, or changes them through the same checks as the
  // Settings page, from whoever keeps the file: main or the daemon. Answered by settings-result.
  | { type: 'host:settings-call'; callId: number; call: SettingsCall }
  // An agent's extension tools list, install, or undo themes via main or daemon ThemeStore.
  // Answered by theme-result.
  | { type: 'host:theme-call'; callId: number; call: ThemeCall }
  // The artifacts service's port (and optional external HTTP MCP port), which browser pages must never reach.
  | { type: 'host:service-port'; port: number | null; externalPort?: number | null }
  // A session's card allowed an app always: main keeps it in the settings, which come back.
  | { type: 'host:computer-app-allow'; app: ComputerApp }
  // The session holding the computer took it, changed app, window or control, acted, or let go.
  | { type: 'host:computer-hold'; hold: ComputerHold | null }
  // Null when no session holds a window, or the driver could not find it.
  | { type: 'host:computer-frame'; requestId: number; frame: ComputerFrame | null }
  // Whether a plugin's script needs the plugin host; answered by host:plugin-port once it runs.
  | { type: 'host:plugin-host'; run: boolean }
  // The index of the themes plugins bring changed, so the themes are read again.
  | { type: 'host:plugin-themes' }
  // The recalls of malicious plugins as last read, for the native ones, which main or the daemon runs.
  | { type: 'host:plugin-recalls'; list: PluginRecallList }
  // Append one host-local Managed SSH audit record to ssh-audit.jsonl.
  | { type: 'host:ssh-audit'; record: SshAuditRecord }
  // Persist Managed SSH probe results (status, remote OS, known_hosts metadata) into ssh-servers.json.
  | { type: 'host:ssh-probe-results'; results: SshTestResult[] }
  // Ask main to render an HTML preview or artifact canvas frame to PNG for a decision card.
  | {
      type: 'host:decision-render'
      callId: number
      target:
        | { kind: 'html'; html: string; width: number; height: number }
        | { kind: 'artifact'; artifactId: string; version: number; frame: string }
    }
  // agent-host 回传 5 个配置同步域的真实状态快照给主进程。
  | {
      type: 'host:sync-snapshot'
      requestId: number
      snapshot: HostSyncSnapshot | null
      error?: string
    }
  // agent-host 回传 5 个配置同步域的应用结果与非致命告警给主进程。
  | {
      type: 'host:sync-apply'
      requestId: number
      result: HostSyncApplyResult | null
      error?: string
    }
  // Something cloud sync covers may have changed in the agent host's stores.
  | { type: 'host:sync-local-changed' }
  | { type: 'host:sync-changes'; requestId: number }
  // agent-host 推送当前已启用插件的同步后端列表与权限快照（插件启停/增删或语言变化时触发）。
  | {
      type: 'host:plugin-state'
      syncBackends: PluginSyncBackendInfo[]
      permissions: Record<string, string[]>
      titles?: Record<string, string>
    }
  // agent-host 回传第三方同步后端插件执行 `sync.*` 事件的校验结果。
  | { type: 'host:sync-backend-result'; requestId: number; answer: PluginSyncBackendAnswer }
  // Answer to host:storage-rebuild-search-request after the thread workers finish rebuilding search.db.
  | { type: 'host:storage-rebuild-search'; requestId: number; ok: boolean; error?: string }
  // Answer to host:prepare-agent-remove-request once the agent process and refreshes have settled.
  | { type: 'host:prepare-agent-remove'; requestId: number; ok: boolean; error?: string }
  // agent-host 向主进程发起插件远程数据原语调用（`remote.*`），由 plugin-remote-result 应答。
  | { type: 'host:plugin-remote-call'; callId: number; pluginId: string; call: PluginRemoteCall }
  // 插件被禁用或卸载时，通知主进程关闭该插件在 remote-host 中残留的全部端口隧道。
  | { type: 'host:plugin-tunnels-close'; pluginId: string }
  // Ask main to probe macOS Full Disk Access from a fresh child process.
  | { type: 'host:file-access-probe'; callId: number }
  // Ask main to open the single-file picker and copy the picked file into session attachment storage.
  | {
      type: 'host:file-access-pick-copy'
      callId: number
      sessionId: string
      defaultPath: string
      destDir: string
    }
  // Ask main to copy a protected path-only attachment into session attachment storage before sending.
  | {
      type: 'host:file-access-copy-protected'
      callId: number
      sourcePath: string
      destDir: string
    }
  // Ask main to relaunch Kettu after recording a pending Full Disk Access continuation.
  | {
      type: 'host:file-access-reopen'
      callId: number
      sessionId: string
      entryId: string
      paths: string[]
      access: FileAccessMode
      source: 'tool' | 'fallback'
    }
  | { type: 'host:stopped' }

export type MainToTerminalHost =
  | {
      type: 'terminal-host:init'
      platform: Platform
      appVersion: string
      /** The language of the text the host writes for the user and for devices. */
      locale: Locale
      settings: TerminalSettings
      proxy?: ProxySettings
      projects: string[]
      authCommands: string[]
      // Under Node.js, the local socket the host takes its ports on; the desktop app hands them over.
      socketPath?: string
    }
  // The port travels in the transfer list; `device` names the paired device it serves, if any.
  | { type: 'terminal-host:connect'; windowId: number; device?: PortDevice; devicePortId?: number }
  | { type: 'terminal-host:settings'; settings: TerminalSettings }
  | { type: 'terminal-host:proxy'; proxy: ProxySettings }
  | { type: 'terminal-host:locale'; locale: Locale }
  | { type: 'terminal-host:projects'; paths: string[] }
  | { type: 'terminal-host:project-moves'; moves: ProjectFolderMove[] }
  | { type: 'terminal-host:sessions-ended'; sessionIds: string[] }
  | { type: 'terminal-host:auth-commands'; commands: string[] }
  | { type: 'terminal-host:busy-request'; requestId: number; excludePids?: number[] }
  // An agent's terminal tool call; answered by terminal-host:answer.
  | { type: 'terminal-host:call'; callId: number; call: TerminalCall }
  // The turn of a session whose agent used a terminal ended; null: every turn of the host.
  | { type: 'terminal-host:turn-ended'; sessionId: string | null }
  | { type: 'terminal-host:alive' }
  | { type: 'terminal-host:idle-check'; requestId: number }
  | { type: 'terminal-host:shutdown' }

export type TerminalHostToMain =
  | { type: 'terminal-host:ready' }
  | { type: 'terminal-host:alive' }
  | { type: 'terminal-host:idle-status'; requestId: number; idle: boolean }
  | { type: 'terminal-host:activity'; activeCount: number }
  | { type: 'terminal-host:busy'; requestId: number; terminals: BusyTerminal[] }
  | { type: 'terminal-host:answer'; callId: number; answer: TerminalCallAnswer }
  | { type: 'terminal-host:handed-back'; sessionId: string; durationMs: number }
  | { type: 'terminal-host:device-port-closed'; devicePortId: number }
  | { type: 'terminal-host:stopped' }

export type MainToDeviceHost =
  | {
      type: 'device-host:init'
      platform: Platform
      appVersion: string
      /** The language of the text the host writes for the user and for devices. */
      locale: Locale
      nodeRuntime: NodeRuntime
      /** Kettu's data folder, where agent-device keeps its state. */
      dataDir: string
      /** The packaged app's resources, which hold the helpers; null in development. */
      resourcesPath: string | null
      allowDevices: boolean
      /** Whether a desktop window shows; the daemon, which has none, leaves it out. */
      windowsVisible?: boolean
      // Under Node.js, the local socket the host takes its ports on; the desktop app hands them over.
      socketPath?: string
      /** Sessions that ended while the device host was offline before this startup. */
      endedSessionIds?: string[]
      /** When true, the host asks main/daemon to reconcile persisted lease holders on startup. */
      reconcileLeases?: boolean
    }
  // The port travels in the transfer list; `device` names the paired device it serves, if any.
  | { type: 'device-host:connect'; windowId: number; device?: PortDevice; devicePortId?: number }
  | { type: 'device-host:allow-devices'; allowed: boolean }
  // Every desktop window was hidden or minimized, or one shows again.
  | { type: 'device-host:windows-visible'; visible: boolean }
  | { type: 'device-host:locale'; locale: Locale }
  | { type: 'device-host:sessions-ended'; sessionIds: string[] }
  /** Answers device-host:reconcile-leases with the subset of ended/orphaned session IDs. */
  | { type: 'device-host:reconcile-leases-result'; requestId: number; endedSessionIds: string[] }
  /** An agent's device tool call, which the agent host sent its parent. */
  | { type: 'device-host:call'; callId: number; call: DeviceCall }
  /** The turn of a session whose agent used devices ended; null: every turn, as the host stopped. */
  | { type: 'device-host:turn-ended'; sessionId: string | null }
  | { type: 'device-host:shutdown' }

export type DeviceHostToMain =
  | { type: 'device-host:ready' }
  | { type: 'device-host:answer'; callId: number; answer: DeviceCallAnswer }
  /** Asks main/daemon which persisted lease holders are archived, deleted, or disconnected. */
  | { type: 'device-host:reconcile-leases'; requestId: number; sessionIds: string[] }
  /** The user handed a device back to the turn of `sessionId` after holding it for `durationMs`. */
  | { type: 'device-host:handed-back'; sessionId: string; durationMs: number }
  | { type: 'device-host:device-port-closed'; devicePortId: number }
  | { type: 'device-host:stopped' }

export type RemoteHostStopReason = 'remote_off' | 'stopping'

/** How the host's parent answers an owner's call: the result, or the error that refused it. */
export type AdminAnswer = { result: unknown } | { error: PortError }

/** daemon 主机的静态系统信息，由 daemon 传给 remote-host 随 Welcome 下发。 */
export interface DaemonClientMeta {
  os: string
  arch: string
  user?: string
}

/** main 响应 remote-host 代签发 daemon 账号凭证的结果。 */
export type DelegateDaemonAnswer =
  | {
      ok: true
      familyId: string
      account: { id: string; email: string; name: string | null; avatarUrl: string | null }
      subscription: string
      refreshToken: string
    }
  | {
      ok: false
      reason: 'device_limit' | 'signed_out' | 'network' | 'failed'
      devices?: number
      maxDevices?: number
    }

export type MainToRemoteHost =
  | {
      type: 'remote-host:init'
      userDataPath: string
      appVersion: string
      platform: Platform
      /** The language of the text the host writes for the user and for devices. */
      locale: Locale
      /** The name devices show for this computer, and the one it suggests when it pairs. */
      hostName: string
      /** This computer's OS hostname, sent in welcomes so renamed hosts still reconcile. */
      systemName?: string
      /**
       * The 32 bytes of the host's X25519 private key, in base64. Never logged. Absent while remote
       * access is off: the host then listens nowhere and takes no device.
       */
      privateKey?: string
      /** The key is kept in a file only the user can read, without the system's encryption. */
      plainTextKey: boolean
      /** Direct connections on the same network or a VPN; off when absent. */
      direct?: DirectSettings
      /**
       * The folder of the web client's built files the direct port serves; absent in a build
       * without one.
       */
      webRoot?: string
      /** Whether devices may use the terminal; `remote-host:terminal` says when it changes. */
      terminal: boolean
      /**
       * The desktop app as a device of other hosts: the 32 bytes of its own X25519 private key, in
       * base64 and never logged, and its system as its hello names it. Absent under the daemon.
       */
      device?: {
        privateKey: string
        platform: string
        /** 出向客户端类型；缺省为 desktop，无头 daemon 传入 daemon。 */
        kind?: 'desktop' | 'daemon'
        /** 是否在握手中声明支持内置浏览器调用；缺省为 true，无头 daemon 传入 false。 */
        browser?: boolean
      }
      // Under Node.js: the agent host's socket, which each device's session connects to, and a
      // local socket devices may connect on, each connection a stream transport.
      agentHostSocket?: string
      /** Node.js daemon 下的出向主机连接池私有套接字路径，用于承接各远端主机的主协议端口。 */
      hostPortSocket?: string
      socketPath?: string
      /**
       * Under the daemon: the port to take channels from SSH on, on 127.0.0.1 alone, as the last
       * run listened; null for any free one. Absent in the desktop app, which takes none.
       */
      sshPort?: number | null
      /** The Kettu relay, for serving devices through it and reaching other hosts. */
      relay?: RelayInit
      /** The push gateway's origin, which the devices' notifications go through. */
      push?: string
      /** What waits for the user and whether they are at the computer, as last told. */
      waiting?: Record<string, string[]>
      liveActivity?: HostActivitySnapshot
      present?: boolean
      /**
       * Devices of the same Kettu account find this host on the relay and ask to be added;
       * `remote-host:discoverable` says when it changes. Absent, as under the daemon, they do not.
       */
      discoverable?: boolean
      /**
       * The id of the Kettu account this computer is signed in to, null or absent for none, as in
       * Local mode: hosts turn away devices of another account, and hellos name it.
       */
      account?: string | null
      /**
       * The desktop app's client takes another computer as a host when a device asks, so
       * welcomes offer `remote.addReverseHost`. Absent, as under the daemon, they do not.
       */
      reverseHosts?: boolean
      /** The hosts the user disconnected, which stay so when the process restarts. */
      disconnectedHosts?: string[]
      /** Initial outbound patch pace (ms) for connected remote hosts; 0 for foreground streaming. */
      clientPaceMs?: number
      /** 启用桌面窗口直连事件 MessagePort（高频事件直接从 remote-host 发往窗口，不再经主进程中转）。 */
      directWindowEvents?: boolean
      /** 仅 daemon 提供：系统与运行用户元数据，供 remote-host 在 Welcome 中上报。 */
      daemonInfo?: DaemonClientMeta
      /** 是否允许已配对设备通过数据面转发本机回环端口与探测回环监听端口；缺省开启。 */
      allowUserForwards?: boolean
      /** 是否允许已配对设备通过主机转发局域网内其他地址；缺省关闭。 */
      allowLanForwards?: boolean
      /** 主机内置流式文件收件箱配置；缺省使用默认值。 */
      inbox?: RemoteInboxSettings
      /** 禁止受控回环端口转发访问的 Kettu 内部端口列表（如内部 MCP 服务端口）。 */
      blockedForwardPorts?: number[]
    }
  // The answer to remote-host:open-port: the agent host's port travels in the transfer list, and
  // none comes while the agent host is not running. It answers remote-host:open-terminal-port the
  // same way with the terminal host's, none while devices may not use it or it cannot run.
  | { type: 'remote-host:port'; requestId: number }
  // Under Node.js, the answer to remote-host:open-terminal-port: the terminal host's socket, which
  // the remote host connects to itself; null while devices may not use it or it cannot run.
  | { type: 'remote-host:terminal-socket'; requestId: number; socketPath: string | null }
  // Under Node.js, the answer to remote-host:open-device-port: the device host's socket.
  | { type: 'remote-host:device-socket'; requestId: number; socketPath: string | null }
  // The owner allowed devices the terminal or stopped allowing it.
  | { type: 'remote-host:terminal'; allowed: boolean }
  // 主机切换受控端口转发开关、局域网转发开关或更新内部屏蔽端口列表。
  | {
      type: 'remote-host:user-forwards'
      allowed: boolean
      allowLan?: boolean
      blockedPorts?: number[]
    }
  // 一键断开当前所有活跃的受控回环端口转发隧道（不改变开关状态）。
  | { type: 'remote-host:user-forwards-drop' }
  // 主进程请求探测本机回环监听端口列表；由 remote-host:ports-list 应答。
  | { type: 'remote-host:list-ports'; requestId: number }
  // 主机更新内置流式文件收件箱配置。
  | { type: 'remote-host:inbox'; inbox: RemoteInboxSettings }
  // The user's answer to a remote-host:inbox-ask.
  | { type: 'remote-host:inbox-answer'; askId: string; receive: boolean }
  // 主进程向在线配对主机广播配置同步热推通知。
  | { type: 'remote-host:sync-notify'; notification: RemoteSyncPeerNotificationWire }
  // 主进程请求经 Noise 数据面向在线源主机拉取同步主密钥交接信封；由 remote-host:sync-handoff-result 应答。
  | {
      type: 'remote-host:sync-handoff-request'
      requestId: number
      hostId: string
      accountId: string
      targetDeviceId: string
      nonce: string
      ttlMs?: number
    }
  // 主进程回答入站密钥交接确认请求（批准时附带临时主密钥 base64；拒绝时仅传 approved: false）。
  | {
      type: 'remote-host:sync-handoff-confirm-answer'
      confirmId: number
      approved: boolean
      masterKeyBase64?: string
    }
  | { type: 'remote-host:locale'; locale: Locale }
  // Adds a device the parent vouches for: one that set up this host over SSH, or a computer this
  // computer was just added to; every other device hears it joined.
  | { type: 'remote-host:add-device'; device: NewDevice; via?: Exclude<PairedVia, 'account'> }
  // Forgets the device and closes its sessions at once.
  | { type: 'remote-host:remove-device'; id: string }
  /** Ends a device's connections; it stays paired and may connect again a little later. */
  | { type: 'remote-host:disconnect-device'; id: string }
  // The direct connections' settings changed.
  | { type: 'remote-host:direct'; direct: DirectSettings }
  // Remote access turned on while the host runs for other hosts, with what `remote-host:init`
  // would have carried.
  | {
      type: 'remote-host:serve'
      privateKey: string
      plainTextKey: boolean
      direct: DirectSettings
      /** The Ed25519 seed to sign in to the relay with, in base64. Never logged. */
      relayKey?: string
    }
  // Cloud relay groups, routing mode/order, or self-hosted relays changed.
  | {
      type: 'remote-host:relay'
      cloud?: boolean
      enabled: boolean
      officialEnabled?: boolean
      communityEnabled?: boolean
      relayGroups?: RelayGroup[]
      mode?: RelayRoutingMode
      order?: string[]
      own?: OwnRelayInit | null
      owns?: OwnRelayInit[]
      regions?: string[] | null
    }
  // Whether devices of the account find this host on the relay; off ends the open request.
  | { type: 'remote-host:discoverable'; enabled: boolean }
  // An answer to the discovery request `discoveryId`, with the name to add the device under and
  // the paired device that gave it, null for the host's own; a no from the one whose yes counted
  // takes that back until the device is stored; answered by
  // remote-host:discovery-answer under the same id, which says whether it counted.
  | {
      type: 'remote-host:discovery-answer'
      requestId: number
      discoveryId: number
      add: boolean
      name: string
      by: DiscoveryApprover | null
    }
  // Lists the account's hosts this computer may pair with; answered by remote-host:discovered.
  | { type: 'remote-host:discover'; requestId: number }
  // Pairs with a host remote-host:discover listed, by its relay id, as remote-host:pair-host does:
  // in a batch under one code when `group` names it.
  | {
      type: 'remote-host:pair-discovered'
      pairId: number
      relayId: string
      model: string
      group?: PairGroup
    }
  // A device that added this computer keeps the device's own host as a host here; answered by
  // remote-host:reverse-host under the same id.
  | { type: 'remote-host:add-reverse-host'; requestId: number; host: ReverseHost }
  // This computer's user saw the same code on both screens, or not, which ends the pairing;
  // `reverse`: once added, that host is let use this computer too.
  | { type: 'remote-host:pair-match'; pairId: number; match: boolean; reverse?: boolean }
  // A fresh access token of the account this computer is signed in to, or null once signed out,
  // which closes every relay socket; with it, once the main relay takes them, a relay token that
  // the relays get in its place. Never logged.
  | { type: 'remote-host:token'; token: string | null; relay?: string | null }
  // The account this computer is signed in to changed, null once signed in to none.
  | { type: 'remote-host:account'; account: string | null }
  // Retry on the relay: tries every relay now, a conflict included.
  | { type: 'remote-host:relay-retry' }
  // Measures latency to every official relay region; answered by remote-host:relay-measured.
  | { type: 'remote-host:relay-measure'; requestId: number }
  // Updates the desktop client's preferred relay node for connecting to remote hosts.
  | { type: 'remote-host:relay-preference'; preference: string }
  // Measures latency to every official region and known own relay for the client; answered by
  // remote-host:relay-measured.
  | { type: 'remote-host:hosts-measure-relays'; requestId: number }
  // Remote access turned off: devices hear `remote_off` and nothing listens, while the
  // connections to other hosts go on. Answered by remote-host:stop-serving once the device files
  // are written for the last time, which main then reads and changes itself.
  | { type: 'remote-host:stop-serving'; requestId: number }
  // The answer to remote-host:open-host-port: the port travels in the transfer list.
  | { type: 'remote-host:host-port'; requestId: number }
  // Pairs with the host of a pasted link, suggesting this computer's model; its progress comes
  // back as remote-host:host-pairing under the same id. When `hostId` is set, only a link for that
  // host is accepted.
  | { type: 'remote-host:pair-host'; pairId: number; link: string; model: string; hostId?: string }
  // Adds the machine at an SSH address, the same way, and is closed as a pairing is; several
  // run at once under their own ids.
  | { type: 'remote-host:add-ssh-host'; pairId: number; address: SshAddress; model: string }
  // Adds or links a local WSL 2 distribution on Windows, reporting progress via host-pairing.
  | {
      type: 'remote-host:add-wsl-host'
      pairId: number
      distro: string
      startup: WslStartupMode
      model: string
    }
  // Add host closed: the pairing connection ends, unless it was added.
  | { type: 'remote-host:pair-host-close'; pairId: number }
  // Renames this computer on a host it is connected to; the host's `renamed` answers.
  | { type: 'remote-host:rename-on-host'; id: string; name: string }
  // Sets or clears the local custom display name (alias) for a known host.
  | { type: 'remote-host:host-display-name'; id: string; name: string | null }
  // The addresses a known host is tried at, as the owner edited them here.
  | { type: 'remote-host:host-addresses'; id: string; addresses: DirectAddress[] }
  // Per-host relay route preference ('auto', 'own', or 'official') for a known host.
  | { type: 'remote-host:host-relay-route'; id: string; route: HostRelayRoute }
  // Forgets a host here; nothing changes on it.
  | { type: 'remote-host:remove-host'; id: string }
  /** Disconnects from a host until the user reconnects it, without forgetting it. */
  | { type: 'remote-host:disconnect-host'; id: string }
  // An action of the page of a host added over SSH, run there over SSH; answered by
  // remote-host:ssh-managed under the same id.
  | { type: 'remote-host:manage-ssh'; requestId: number; id: string; action: SshManageAction }
  // An action on a local WSL 2 host on Windows; answered by remote-host:wsl-managed.
  | { type: 'remote-host:manage-wsl'; requestId: number; id: string; action: WslManageAction }
  // A port on this computer's loopback that reaches a dev server on a host, for the page of the
  // host's session; answered by remote-host:forwarding under the same id.
  | {
      type: 'remote-host:forward'
      requestId: number
      hostId: string
      sessionId: string
      forward: BrowserForward
      /** Local ports belonging to Kettu itself that the forward must never try to bind directly. */
      reservedPorts?: number[]
    }
  // The session's page is gone: its forwards on that host close.
  | { type: 'remote-host:forward-close'; hostId: string; sessionId: string }
  // The computer woke from sleep, maybe on another network: the direct addresses are read again
  // and the hosts not connected are tried at once. When `retry` is true, explicit offline retry
  // aborts any stalled automatic dial and exposes retrying state.
  | { type: 'remote-host:resume'; retry?: boolean }
  // Renames a paired device; answered by remote-host:device-renamed when requestId is given.
  | { type: 'remote-host:rename-device'; requestId?: number; id: string; name: string }
  // Opens a pairing code for the asker `codeId` names, voiding any code still open; its progress
  // comes back as remote-host:pairing under the same id.
  | { type: 'remote-host:pair'; codeId: number }
  // The asker closed Add device, which voids its code.
  | { type: 'remote-host:pair-close'; codeId: number }
  // The asker's answer to a device whose secret checked out, with the name to add it under.
  | {
      type: 'remote-host:pair-answer'
      codeId: number
      add: boolean
      name: string
      attempt?: string
    }
  // A device's activity; answered by remote-host:activity.
  | { type: 'remote-host:activity'; requestId: number; id: string }
  | { type: 'remote-host:host-name'; name: string }
  // Removes every device and voids the code, before main makes a new identity; answered by
  // remote-host:reset.
  // 受控回环端口转发活跃隧道列表发生变动时推送给主进程。
  | { type: 'remote-host:user-forwards-changed'; tunnels: ActiveUserForwardTunnel[] }
  // 收件箱成功校验并原子落盘一个新文件后上报给主进程。
  | { type: 'remote-host:inbox-received'; item: InboxRecentItem }
  // 收到同账号其他在线配对主机推送的配置同步变更通知。
  | { type: 'remote-host:sync-peer-notify'; notification: RemoteSyncPeerNotificationWire }
  // 源主机收到新设备的 Noise 密钥交接请求，等待主进程主人确认 6 位安全码。
  | { type: 'remote-host:sync-handoff-confirm'; prompt: RemoteSyncHandoffConfirmPrompt }
  // 对出向 `remote-host:sync-handoff-request` 的应答。
  | { type: 'remote-host:sync-handoff-result'; requestId: number; result: RemoteSyncHandoffResult }
  // 对 `remote-host:plugin-remote-call` 的应答。
  | { type: 'remote-host:plugin-remote-result'; requestId: number; answer: PluginRemoteAnswer }
  // 收到对端已配对主机发往本机同 ID 插件的 Tier 2 轻量消息。
  | {
      type: 'remote-host:plugin-remote-message'
      pluginId: string
      fromHostId: string
      channel: string
      payload: unknown
    }
  | { type: 'remote-host:reset'; requestId: number }
  // The answer to remote-host:admin-call under the same id.
  | ({ type: 'remote-host:admin-result'; requestId: number } & AdminAnswer)
  // Something the owner's devices hear of the host: every one, or only `deviceId`'s sessions.
  // `except`: a device that does not hear it, as the one that just joined.
  | {
      type: 'remote-host:admin-event'
      event: HostAdminEvent
      deviceId: string | null
      except?: string
    }
  // Waits until every connected device's outbox has delivered prior admin events, then answers with
  // remote-host:events-flushed under the same id.
  | { type: 'remote-host:flush-events'; requestId: number }
  // What the agent host says needs the user, what waits and what was seen, for the devices'
  // notifications.
  | { type: 'remote-host:attention'; attention: Extract<HostToMain, { type: 'host:attention' }> }
  | { type: 'remote-host:waiting'; sessions: Record<string, string[]> }
  | { type: 'remote-host:live-activity'; activity: HostActivitySnapshot }
  | { type: 'remote-host:seen'; sessionId: string }
  // The desktop app's user is at the computer: its screen unlocked and input in the last two
  // minutes. The daemon sends none, since it cannot tell.
  | { type: 'remote-host:presence'; present: boolean }
  // Outbound patch pace (ms) requested from connected remote hosts (0 when visible, throttled when hidden).
  | { type: 'remote-host:client-pace'; ms: number }
  // 将一个桌面窗口的直连事件 MessagePort 移交给 remote-host，高频事件直发窗口。
  | { type: 'remote-host:connect-window'; windowId: number }
  // 将一个桌面窗口的远程桌面二进制 Data Lane 观看端口移交给 remote-host。
  | {
      type: 'remote-host:open-rd-viewer'
      hostId: string
      params?: RemoteDesktopBinaryViewerOpenParams
    }
  // 按桌面窗口独立设置远端补丁节拍（0ms 立即冲刷积压补丁）。
  | { type: 'remote-host:window-pace'; windowId: number; paceMs: number }
  // 回答 remote-host:delegate-daemon：返回代签发的 daemon 凭证或失败原因。
  | ({ type: 'remote-host:daemon-delegated'; requestId: number } & DelegateDaemonAnswer)
  // 主进程向 remote-host 同步已启用插件的权限快照与标题（用于 PluginStreamBus 鉴权与活跃隧道展示）。
  | {
      type: 'remote-host:plugin-permissions'
      permissions: Record<string, string[]>
      titles?: Record<string, string>
    }
  // 主进程向 remote-host 转发插件远程数据原语调用，由 remote-host:plugin-remote-result 应答。
  | {
      type: 'remote-host:plugin-remote-call'
      requestId: number
      pluginId: string
      call: PluginRemoteCall
    }
  // 插件被禁用或卸载时，要求 remote-host 立即关闭该插件归属的全部端口隧道。
  | { type: 'remote-host:plugin-tunnels-close'; pluginId: string }
  // 内置客户端端口隧道：打开、关闭、列举与探测远端主机监听端口。
  | {
      type: 'remote-host:client-tunnel-open'
      requestId: number
      hostId: string
      remoteHost?: string
      remotePort: number
      localPort?: number
    }
  | { type: 'remote-host:client-tunnel-close'; requestId: number; tunnelId: string }
  | { type: 'remote-host:client-tunnel-list'; requestId: number; hostId?: string }
  | { type: 'remote-host:client-ports-discover'; requestId: number; hostId: string }
  // 内置双向文件/目录流式传输（pull-file / pull-archive / push-file）与取消。
  | {
      type: 'remote-host:file-transfer-start'
      transferId: string
      hostId: string
      op:
        | { kind: 'pull-file'; path: string; projectPath?: string; destPath: string; name: string }
        | {
            kind: 'pull-archive'
            paths: string[]
            projectPath?: string
            archiveName?: string
            destPath: string
            name: string
          }
        | {
            kind: 'push-file'
            localPath: string
            filename?: string
            targetDir?: string
            projectPath?: string
            overwrite?: 'rename' | 'replace'
            name: string
          }
    }
  | {
      type: 'remote-host:file-transfer-probe'
      requestId: number
      hostId: string
      path: string
      projectPath?: string
    }
  | { type: 'remote-host:file-transfer-cancel'; transferId: string }
  // Re-probes local STUN servers and immediately attempts a P2P upgrade for `id` (or all relay hosts).
  | { type: 'remote-host:hosts-retry-p2p'; id: string | null }
  // Tells every device why, then stops.
  | { type: 'remote-host:shutdown'; reason: RemoteHostStopReason }

/** A self-hosted relay entry handed to remote-host with its isolated access key. */
export interface OwnRelayInit {
  id?: string
  name?: string | null
  url: string
  pin: string | null
  /** The relay's access key. Never logged. */
  key: string
}

/** What the remote host starts the relay with. */
export interface RelayInit {
  /** The main relay's origin, which lists the regions. */
  url: string
  /** Whether Kettu cloud services are allowed (false in Local mode). */
  cloud?: boolean
  /** Whether any cloud relay pool (official or community) is enabled. */
  enabled: boolean
  /** Whether the paid official relay pool is enabled on this host. */
  officialEnabled?: boolean
  /** Whether the community relay pool is enabled on this host. */
  communityEnabled?: boolean
  /** Cloud relay groups entitled by the signed-in account. */
  relayGroups?: RelayGroup[]
  /** Host routing mode (`'priority'` or `'auto'`). */
  mode?: RelayRoutingMode
  /** Host routing slot priority order (`'official'`, `'community'`, `'own:<id>'`). */
  order?: string[]
  /**
   * The 32-byte Ed25519 seed the host signs in with, in base64; absent while remote access is
   * off. Never logged.
   */
  key?: string
  /** The account's access token; null while this computer is not signed in. Never logged. */
  token: string | null
  /**
   * The relay token the relays get in the access token's place, once the main relay takes them;
   * null or absent before. Never logged.
   */
  relayToken?: string | null
  /** Legacy primary self-hosted relay; null or absent for none. */
  own?: OwnRelayInit | null
  /** All enabled self-hosted relays in host priority order, each with its own access key. */
  owns?: OwnRelayInit[]
  /** Explicit host-selected official relay region ids, or null/absent for automatic selection. */
  regions?: string[] | null
  /** Serialized client-side relay preference (`'auto'`, `'official:<id>'`, or `'own:<origin>'`). */
  preference?: string
}

/** What the remote host reports to main, for Settings. */
export interface RemoteHostStatus {
  /** The host's X25519 public key, in base64, for pairing codes. */
  publicKey: string
  plainTextKey: boolean
  devices: PairedDevice[]
  /** The ids of the devices with a session open now. */
  online: string[]
  /** Each connected device's session: its path, relay, round trip and standby. */
  sessions?: DeviceSessionReport[]
  /**
   * Connections refused since the remote host started: at their first message, or by the limits
   * on direct connections' handshakes.
   */
  refused: number
  direct: DirectStatus
  /** Local WebRTC P2P and zero-third-party STUN diagnostics. */
  p2p?: P2pNodeDiagnostics
  /**
   * The port channels from SSH reach, on 127.0.0.1 alone; null when none could listen. Absent
   * in the desktop app.
   */
  sshPort?: number | null
  /** Combined cloud relays the host signs in to and how each is doing. */
  relays: RelayStatus[]
  /** Paid official-tier relay connections when enabled and entitled. */
  officialRelays?: RelayStatus[]
  /** Community-tier and fallback main relay connections when enabled. */
  communityRelays?: RelayStatus[]
  /** Every usable cloud region from the signed list with connection state and measured RTT. */
  availableRelays?: RelayRegionStatus[]
  /** Legacy primary self-hosted relay status, kept for backward compatibility. */
  ownRelay?: OwnRelayStatus
  /** All enabled self-hosted relays with their live status, version, RTT, and features. */
  ownRelays?: OwnRelayStatus[]
}

/** Live status of one self-hosted relay reported by the remote host. */
export interface OwnRelayStatus {
  id?: string
  name?: string | null
  url?: string
  pinned?: boolean
  /** The relay program's version, null until it says. */
  version: string | null
  /** The host's round trip to it in milliseconds, null before the first. */
  rtt: number | null
  /** It serves the web client, which a browser pairs on. */
  web: boolean
  /** Independent connection state of the own relay socket. */
  connection?: RelayConnection
  /** Discovered features from `GET /v1`, when known. */
  features?: string[]
}

/** Direct connections, as the remote host runs them. */
export type DirectStatus =
  | { state: 'off' }
  /**
   * `port` is open on every interface, or on the addresses in `on` alone when the owner picked
   * where to listen; `addresses` are what devices are told, the owner's first. `unavailable` says
   * which of the picked ones it is not open on now.
   */
  | {
      state: 'listening'
      port: number
      addresses: DirectAddress[]
      on?: string[]
      unavailable?: DirectUnavailable[]
    }
  /** The port is open nowhere. Picked interfaces and addresses are tried again by themselves. */
  | {
      state: 'failed'
      port: number
      reason: DirectUnavailable['reason']
      unavailable?: DirectUnavailable[]
    }

/** A picked interface or address direct connections do not listen on, and why. */
export interface DirectUnavailable {
  /** As the owner types it: an address, or an interface's name. */
  target: string
  /** `address_missing`: the computer does not have it now. */
  reason: 'port_in_use' | 'not_permitted' | 'address_missing' | 'other'
}

/** 跨进程 JSON 安全的配置同步在线热推变更条目载荷。 */
export interface RemoteSyncPeerChangeWire {
  domain: ConfigSyncDomain
  itemId: string
  revision: number
  deleted: boolean
  etag?: string | null
  schemaVersion?: number
  ciphertextBase64?: string
  updatedAt: number
}

/** 跨进程 JSON 安全的配置同步在线热推通知载荷。 */
export interface RemoteSyncPeerNotificationWire {
  accountId: string
  sourceDeviceId: string
  vaultGeneration: number
  changes: RemoteSyncPeerChangeWire[]
  sentAt: number
}

/** remote-host 上报给主进程的入站 Noise 密钥交接确认请求上下文。 */
export interface RemoteSyncHandoffConfirmPrompt {
  confirmId: number
  accountId: string
  targetDeviceId: string
  requestingDeviceId: string
  requestingDeviceName: string
  via: 'direct' | 'relay'
  sasCode: string
  createdAt: number
  expiresAt: number
}

/** remote-host 响应出向密钥交接拉取的结果。 */
export type RemoteSyncHandoffResult =
  | { ok: true; masterKeyBase64: string; envelope: SyncKeyHandoffEnvelope }
  | { ok: false; code: string; message: string }

export type RemoteHostToMain =
  | { type: 'remote-host:ready' }
  | { type: 'remote-host:status'; status: RemoteHostStatus }
  // A port to the agent host for a device's session; answered by remote-host:port.
  | { type: 'remote-host:open-port'; requestId: number; device: PortDevice }
  // A port to the terminal host for a device's terminals; answered by remote-host:port in the
  // desktop app and by remote-host:terminal-socket under Node.js.
  | { type: 'remote-host:open-terminal-port'; requestId: number; device: PortDevice }
  // A port to the device host for a device's mobile devices; answered by remote-host:port in the
  // desktop app and by remote-host:device-socket under Node.js.
  | { type: 'remote-host:open-device-port'; requestId: number; device: PortDevice }
  // A port to the Remote Desktop host service in main; answered by remote-host:port.
  | {
      type: 'remote-host:open-remote-desktop-port'
      requestId: number
      device: PortDevice
      via?: 'direct' | 'p2p' | 'relay'
    }
  // A binary Data Lane bridge port (`rd/control` or `rd/video`) to main; answered by remote-host:port.
  | {
      type: 'remote-host:open-remote-desktop-lane-port'
      requestId: number
      device: PortDevice
      via: 'direct' | 'p2p' | 'relay'
      channel: string
      meta?: Record<string, unknown>
    }
  | { type: 'remote-host:pairing'; codeId: number; pairing: PairingState }
  // A device of the account asks to be added, or that request ended.
  | { type: 'remote-host:discovery'; event: DiscoveryRequestEvent }
  | { type: 'remote-host:discovered'; requestId: number; result: DiscoveredHosts }
  // Whether the answer to remote-host:discovery-answer was the first and counted.
  | { type: 'remote-host:discovery-answer'; requestId: number; counted: boolean }
  // Whether remote-host:rename-device persisted the new name (sent after the updated status).
  | { type: 'remote-host:device-renamed'; requestId: number; renamed: boolean }
  // A device was added, by any path.
  | { type: 'remote-host:device-joined'; device: JoinedDevice; via: JoinedVia }
  // The answer to remote-host:add-reverse-host: this computer's device, or null when it could not.
  | { type: 'remote-host:reverse-host'; requestId: number; grant: ReverseGrant | null }
  // The known hosts, their connections, and client relay node snapshots, whenever they change.
  | {
      type: 'remote-host:hosts'
      hosts: HostStatus[]
      relayNodes?: ClientRelayNodes
      p2p?: P2pNodeDiagnostics
    }
  | { type: 'remote-host:host-pairing'; pairId: number; pairing: HostPairingState }
  // A port for a host's device session, which carries the host protocol; answered by
  // remote-host:host-port.
  | { type: 'remote-host:open-host-port'; requestId: number; hostId: string }
  // Newest first.
  | { type: 'remote-host:activity'; requestId: number; events: DeviceActivity[] }
  // The port remote-host:forward listens on, null when the host's session or the port is not there.
  | { type: 'remote-host:forwarding'; requestId: number; port: number | null }
  | { type: 'remote-host:ssh-managed'; requestId: number; result: SshManageResult }
  | { type: 'remote-host:wsl-managed'; requestId: number; result: WslManageResult }
  /** Reports spawned/exited wsl.exe child PIDs so Main can reap orphans on utility process crash. */
  | { type: 'remote-host:wsl-pid'; pid: number; alive: boolean }
  // A call an owner's device makes of the host beyond its sessions; answered by
  // remote-host:admin-result.
  | {
      type: 'remote-host:admin-call'
      requestId: number
      deviceId: string
      method: HostAdminMethod
      params: unknown
    }
  | { type: 'remote-host:events-flushed'; requestId: number }
  | { type: 'remote-host:relay-measured'; requestId: number }
  // 向 main 请求为尚未登录账号的 daemon 代签发凭证；由 remote-host:daemon-delegated 应答。
  | {
      type: 'remote-host:delegate-daemon'
      requestId: number
      clientInfo: WelcomeDaemonClientInfo
      mode: DaemonDelegationMode
    }
  // 当代签发后挂载失败、并发撞车或取消时，立即通知 main 撤销多余的 daemon 凭证。
  | { type: 'remote-host:revoke-daemon'; refreshToken: string }
  // 通知 main 刷新账号额度统计（例如 daemon 挂载账号成功后立即更新设备用量）。
  | { type: 'remote-host:account-check' }
  // An official relay refused the active credential (4401); parent refreshes if still current.
  // Never logged.
  | { type: 'remote-host:relay-unauthorized'; token: string }
  // 受控回环端口转发活跃隧道列表发生变动时推送给主进程。
  | { type: 'remote-host:user-forwards-changed'; tunnels: ActiveUserForwardTunnel[] }
  // 应答主进程的本机回环监听端口探测请求。
  | { type: 'remote-host:ports-list'; requestId: number; ports: DiscoveredLoopbackPort[] }
  // 应答内置客户端端口隧道打开/关闭/列举与远端端口探测。
  | {
      type: 'remote-host:client-tunnel-result'
      requestId: number
      ok: boolean
      tunnel?: ClientForwardTunnel
      error?: string
    }
  | {
      type: 'remote-host:client-tunnels-list'
      requestId: number
      tunnels: ClientForwardTunnel[]
    }
  | {
      type: 'remote-host:client-ports-result'
      requestId: number
      ok: boolean
      ports?: DiscoveredLoopbackPort[]
      error?: string
    }
  // 内置文件/目录传输的实时进度与终态事件。
  | { type: 'remote-host:file-transfer-event'; item: RemoteTransferItem }
  // Result of probing whether a remote download target is a file or directory.
  | {
      type: 'remote-host:file-transfer-probe-result'
      requestId: number
      kind: 'file' | 'directory' | 'unknown'
    }
  // 收件箱成功校验并原子落盘一个新文件后上报给主进程。
  | { type: 'remote-host:inbox-received'; item: InboxRecentItem }
  // An offer waits for the user, in the desktop app alone; answered by remote-host:inbox-answer.
  | { type: 'remote-host:inbox-ask'; ask: InboxAsk }
  // It needs no answer any more: the sender cancelled, or its time ran out.
  | { type: 'remote-host:inbox-ask-closed'; askId: string }
  // 收到同账号其他在线配对主机推送的配置同步变更通知。
  | { type: 'remote-host:sync-peer-notify'; notification: RemoteSyncPeerNotificationWire }
  // 源主机收到新设备的 Noise 密钥交接请求，等待主进程主人确认 6 位安全码。
  | { type: 'remote-host:sync-handoff-confirm'; prompt: RemoteSyncHandoffConfirmPrompt }
  // 对出向 `remote-host:sync-handoff-request` 的应答。
  | { type: 'remote-host:sync-handoff-result'; requestId: number; result: RemoteSyncHandoffResult }
  // 对 `remote-host:plugin-remote-call` 的应答。
  | { type: 'remote-host:plugin-remote-result'; requestId: number; answer: PluginRemoteAnswer }
  // 收到对端已配对主机发往本机同 ID 插件的 Tier 2 轻量消息。
  | {
      type: 'remote-host:plugin-remote-message'
      pluginId: string
      fromHostId: string
      channel: string
      payload: unknown
    }
  | { type: 'remote-host:reset'; requestId: number }
  | { type: 'remote-host:stop-serving'; requestId: number }
  | { type: 'remote-host:stopped' }
