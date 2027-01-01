import type { McpInstallEntry } from '@shared/mcp-discovery'
import { isProjectMoves, type ProjectFolderMove } from '@shared/project-move'
import type { DeviceCall, DeviceCallAnswer } from '@shared/device-agent'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { join } from 'node:path'
import { app, MessageChannelMain, type MessagePortMain, type WebContents } from 'electron'
import {
  errorAnswer,
  isLastAnswer,
  isRuntimeAnswer,
  messageHeader,
  type RuntimeAnswer,
} from '@shared/artifact-capabilities'
import { artifactPathProblem, VERSION_FILES } from '@shared/artifact-files'
import {
  ARTIFACT_ID,
  type ArtifactImportFailure,
  type ArtifactImportResult,
} from '@shared/artifacts'
import type { AttachmentGrant } from '@shared/attachments'
import type { BotRemoteAnswer, BotRemoteCall, BotRemoteEvent } from '@shared/bots'
import type { HostBridgeAnswer, HostBridgeCall, HostBridgeEvent } from '@shared/host-dispatch'
import { formatPortErrorMessage, type PortError } from '@shared/port-rpc'
import {
  isOriginDecision,
  type BrowserCallAnswer,
  type BrowserCallRequest,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
  type SessionBrowserTab,
} from '@shared/browser'
import {
  type ArtifactExportFormat,
  type ExportedFile,
  isArtifactTypeName,
} from '@shared/artifact-types'
import type { SheetResults } from '@shared/artifact-sheet'
import type { DiagramExportPictures } from '@shared/diagram-embed'
import type {
  HostSyncApplyRequest,
  HostSyncApplyResult,
  HostSyncSnapshot,
} from '@shared/config-sync-bridge'
import {
  HOLD_TASKS_AFTER,
  type ArtifactBrief,
  type ArtifactContentResult,
  type ArtifactEmbeddedDiagramsResult,
  type ArtifactExportResult,
  type BackgroundWork,
  type BusyCounts,
  type BusySession,
  type ComputerControlAction,
  type HostToMain,
  type MainToHost,
  type SettingsCallAnswer,
  type ThemeCallAnswer,
} from '@shared/host-control'
import { coreProgram } from '@shared/core-program'
import {
  isComputerApp,
  isComputerFrame,
  isComputerHold,
  type ComputerApp,
  type ComputerFrame,
  type ComputerHold,
} from '@shared/computer-use'
import { isControlOutcome, type ControlOutcome } from '@shared/control'
import type { MarketAccount, MarketCall, MarketCallAnswer } from '@shared/market-publish'
import { isMediaType, MEDIA_TOKEN, type MediaGrantRecord } from '@shared/media'
import {
  isNotificationSoundScenario,
  type NotificationSoundScenario,
} from '@shared/notification-sounds'
import { electronNodeRuntime } from '@shared/node-runtime'
import type { PluginRemoteAnswer, PluginRemoteCall } from '@shared/plugin-remote'
import type {
  PluginSyncBackendAnswer,
  PluginSyncBackendCall,
  PluginSyncBackendInfo,
} from '@shared/plugin-sync'
import type { PluginRecallList } from '@shared/plugin-recalls'
import type { Platform } from '@shared/platform'
import type { PortDevice } from '@shared/remote/device'
import { reportBuildResult, type ReportBuildResult } from '@shared/report'
import type { HostSettings } from '@shared/settings'
import type {
  SshAuditRecord,
  SshSecretsPush,
  SshTestResult,
  SshVaultSnapshot,
} from '@shared/ssh-vault'
import { isUpdateResumeSession, type UpdateResumeSession } from '@shared/update-resume'
import agentHostPath from '../agent-host/index?modulePath'
// The host's own bundle is built without electron-vite's worker plugin, so main builds this one.
import clineHostPath from '../agent-host/cline/cline-host?modulePath'
import { mcpBridgeFile } from '@shared/mcp-bridge'
import sessionRouterPath from '../agent-host/session-router/router?modulePath'
import agyWorkerPath from '../agent-host/acp/agy-worker?modulePath'
import threadWorkerPath from '../agent-host/threads/worker?modulePath'
import usageWorkerPath from '../agent-host/usage/worker?modulePath'
import { processControl, stopTrees, type ProcessId } from '../agent-host/process-tree'
import { ContentCache } from './artifacts/content-cache'
import type { BrowserOriginStore } from './browser/origins'
import { computerHostOptions } from './computer-use'
import { copyProtectedAttachmentInMain, fullDiskAccessStatus, pickAndCopyFile } from './file-access'
import { saveFileAccessReopen } from '../agent-host/file-access/reopen'
import type { AgentId } from '@shared/thread'
import { GrantRequests } from './grant-requests'
import { HostAckRequests } from './host-ack-requests'
import type { HostAhead } from './host-ahead'
import { openExternalHttpUrl, revealLocalPath, trashAll } from './agent-host-shell'
import type { MarketKeysPush } from './market-keys'
import { marketCallOf } from './market-api'
import { t } from './i18n'
import { IslandHostPort } from './island/host-port'
import type { AgentStatus } from '@shared/agent-host'
import { withoutDesktop, type PluginSystemEvent } from '@shared/plugin-system'
import { logLevel, verboseRecords } from '@shared/log/process-log'
import { isMainPerfSampling, markStartupStage, onMainPerfSamplingChanged } from './perf'
import { createLogger } from './log'
import { noteHostMemory } from './memory-log'
import { processControlPath } from './process-control'
import { ChangeHandover } from './sync/change-handover'
import { readRecallList } from '../agent-host/plugins/recall-match'
import { protocolBridgeFailure } from './native-plugins/protocol-bridge'
import type { PluginSystem } from './plugin-system'
import type { SettingsStore } from './settings'
import type { TerminalHost } from './terminal-host'
import { updaterUserAgent } from './update-sources'
import {
  queryUtilityHostBusy,
  startAhead,
  UtilityHost,
  type BusyQueryResult,
  type HostProcess,
  type UtilityHostEvent,
  type UtilityHostState,
} from './utility-host'

const log = createLogger('agent-host')

const HOST_PROCESS: HostProcess = {
  label: 'agent-host',
  modulePath: agentHostPath,
  serviceName: 'Kettu Agent Host',
  env: { UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '16' },
}

/** Has the host's process load its code while main reads what its first message holds. */
export const startAgentHostAhead = (): HostAhead => startAhead(HOST_PROCESS)

/** How this process logs, which the host's does as well. */
function logState(perf = isMainPerfSampling()): MainToHost {
  const level = logLevel() === 'debug' ? 'debug' : 'info'
  return { type: 'host:log-level', level, verbose: verboseRecords(), perf }
}

export interface AgentHostDeps {
  /** Its process forked ahead, for the first start. */
  ahead?: HostAhead
  settings(): HostSettings
  /** The only events a page's port takes, as the menu bar panel's; undefined for every event. */
  portEvents?(webContents: WebContents): readonly string[] | undefined
  /** Whether a consumer (remote access) currently reads `host:live-activity` snapshots. */
  liveActivityEnabled?(): boolean
  /** The Marketplace's key store, values and OAuth sign-ins, which follows init at each start. */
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
  /** The host asks to keep or clear a server's OAuth sign-in; main checks it against the settings. */
  onMarketOAuth?(serverId: unknown, state: unknown): void
  /** The Kettu account the Marketplace tools publish with, which follows init at each start. */
  marketAccount(): MarketAccount | null
  /** The active Kettu account id for artifact ownership and isolation, or null when signed out. */
  accountId?(): string | null
  /** The window's color mode, which follows init at each start. */
  colorMode(): 'light' | 'dark'
  /** On Windows, whether the computer runs on battery, which follows init at each start. */
  onBattery?(): boolean | null
  /** Local sessions' current desktop browser tabs, synced right after init at every start. */
  browserTabs?(): Record<string, SessionBrowserTab[]>
  /** Local sessions with explicit external browser bindings, synced right after init at start. */
  browserBoundSessions?(): string[]
  /** Makes a Marketplace API call of the host's with the account's access token. */
  market?: (call: MarketCall) => Promise<MarketCallAnswer>
  /** Resolves the OS system proxy PAC string for an http(s) URL via Electron's proxy stack. */
  resolveSystemProxy?: (url: string) => Promise<string | null>
  /** The installed protocol converter's binary, downloaded first when missing. */
  ensureProtocolBridge?: (onProgress: (percent: number) => void) => Promise<string>
  /** 在宿主机系统默认浏览器中打开经 http/https 校验的 OAuth 登录页（默认 `shell.openExternal`）。 */
  openBrowser?: (url: string) => Promise<void>
  /** Brings the main desktop window back to the foreground after a browser OAuth callback settles. */
  focusWindow?: () => void
  /** Makes what does the things plugins ask of the system; `tell` says what the user did then. */
  pluginSystem?: (tell: (event: PluginSystemEvent) => void) => PluginSystem
  /** Renders a decision card's HTML or artifact frame preview to a PNG in main. */
  renderDecisionPreview?: (
    target:
      | { kind: 'html'; html: string; width: number; height: number }
      | { kind: 'artifact'; artifactId: string; version: number; frame: string },
  ) => Promise<{ png: Buffer; width: number; height: number } | null>
  /** Relaunches Kettu to apply a newly granted macOS Full Disk Access permission. */
  reopenForFileAccess?: () => boolean
  /** An agent's settings tool reads or changes the settings. */
  settingsCall?: (call: unknown) => SettingsCallAnswer | Promise<SettingsCallAnswer>
  /** An agent's extension tools list, install, or undo themes via ThemeStore. */
  themeCall?: (call: unknown) => Promise<ThemeCallAnswer>
  /** Keeps a plugin's secret in the key store, or clears it; null once the store holds it. */
  installMcp?(entries: McpInstallEntry[]): Promise<string | null>
  /** Makes the key store's backup key if it has none: null once it is there, else why not. */
  mcpBackupKey?(): Promise<string | null>
  pluginSecret?: (pluginId: unknown, key: unknown, value: unknown) => Promise<string | null>
  /** Keeps a Bot webhook entry's secret in the key store, or clears it; null once it holds it. */
  botWebhookSecret?: (entryId: unknown, value: unknown) => Promise<string | null>
  botChannelSecret?: (connectionId: unknown, values: unknown) => Promise<string | null>
  /** 保存或清除（null）模型服务商 API Key；成功落盘后返回 null。 */
  providerKey?: (providerId: unknown, value: unknown, addresses: unknown) => Promise<string | null>
  /** The host's first start found the programs of these harnesses; main adds their agents. */
  onFirstStart?(harnesses: unknown): void
  /** The user started a session with this agent, or switched one to it. */
  onAgentUsed?(agentId: unknown): void
  /** The themes plugins bring changed, so main reads them again. */
  onPluginThemes?(): void
  /** The recalls of malicious plugins, for the native ones this process runs. */
  onPluginRecalls?(list: PluginRecallList): void
  /** 已启用插件的同步后端列表或动态权限快照变化时通知主进程。 */
  onPluginStateChanged?(): void
  /** 插件被禁用或卸载时通知主进程关闭其归属的全部活跃端口隧道。 */
  onPluginTunnelsClose?(pluginId: string): void
  /** 处理插件发起的远程数据原语调用（`remote.*`）。 */
  pluginRemote?: (pluginId: string, call: PluginRemoteCall) => Promise<PluginRemoteAnswer>
  onAttention(message: Extract<HostToMain, { type: 'host:attention' }>): void
  onSound?(scenario: NotificationSoundScenario): void
  /** What waits for the user by session, and a session seen, for the devices' notifications. */
  onWaiting?(sessions: Record<string, string[]>): void
  onLiveActivity?(activity: Extract<HostToMain, { type: 'host:live-activity' }>['activity']): void
  onSeen?(sessionId: string): void
  onBadge(count: number): void
  onBusy(counts: BusyCounts): void
  onProjects(paths: string[]): void
  /** An artifact was made, changed, deleted or restored. */
  onArtifactsChanged?(): void
  onSessionsEnded(sessionIds: string[]): void
  onAuthCommands(commands: string[]): void
  /** A file the host granted, for the media scheme to serve. */
  onMediaGrant(grant: MediaGrantRecord): void
  /** A session's grants are gone, or every grant for null, as when the host stopped. */
  onMediaRevoke(sessionId: string | null): void
  /** Projects given another folder: what this process stored by the old one follows. */
  onProjectMoves(moves: ProjectFolderMove[]): void
  /** Whether any routine run is starting or running, for keeping the computer awake. */
  onRoutinesWorking(working: boolean): void
  onBotWorkWorking(working: boolean): void
  /** The host started and answers requests, at launch and after each restart. */
  onReady?(): void
  /** The host stopped or crashed; it may start again, and `onReady` says when. */
  onDown?(): void
  /** The artifacts service's port, which the browser's pages must never reach. */
  onServicePort?(port: number | null, externalPort?: number | null): void
  /**
   * A browser tool call for main to run on the session's page. Set after construction, since the
   * pages need the host to send their state.
   */
  browser?: (request: BrowserCallRequest) => Promise<BrowserCallAnswer>
  /** An agent's device tool call, run by the device host. Set after construction, like `browser`. */
  device?: (call: DeviceCall) => Promise<DeviceCallAnswer>
  /** Starts the plugin host when a plugin's script needs it, and stops it when none does. */
  pluginHost?: (run: boolean) => void
  /** Runs an agent's terminal call on the terminal host. */
  terminal?: (call: TerminalCall) => Promise<TerminalCallAnswer>
  /** Cross-computer Bot bridge: calls paired remote hosts via main's HostSessions. */
  botRemote?: (call: BotRemoteCall) => Promise<BotRemoteAnswer>
  /** 通用跨机调度桥：经主进程 HostSessions 调用已配对远程主机。 */
  hostBridge?: (call: HostBridgeCall) => Promise<HostBridgeAnswer>
  /** A window's or device's answer to the new origin a page of main's asked for. */
  onOriginDecided?(sessionId: string, requestId: number, decision: BrowserOriginDecision): void
  /** The last running turn that used a page of main's ended. */
  onBrowserTurnEnded?(sessionId: string): void
  /** The turn of a session whose agent acted on a device ended. */
  onDeviceTurnEnded?(sessionId: string): void
  onTerminalTurnEnded?(sessionId: string): void
  /** Done or Skip on the card of a step the agent asked for on a page of main's. */
  onBrowserAskAnswer?(sessionId: string, outcome: ControlOutcome): void
  /** A session's card allowed an app always, for the settings to keep. */
  onComputerAppAllowed?(app: ComputerApp): void
  /** The session holding the computer changed, or let go of it, as when the host stopped. */
  onComputerHold?(hold: ComputerHold | null): void
}

const MAX_LIST = 10_000
const MAX_STRING = 8192
/** How long an agent's tree gets between SIGTERM and SIGKILL after its host died. */
const GRACE_MS = 2_000
/** How long the host gets to take a grant before the attachment counts as not added. */
const GRANT_TIMEOUT_MS = 5_000
/** How long the protocol waits for the host to name a version's files. */
const CONTENT_TIMEOUT_MS = 10_000
/** How long an import waits for the host to make the artifact. */
const IMPORT_TIMEOUT_MS = 10_000
/** How long main waits for the host to list its artifacts. */
const LIST_TIMEOUT_MS = 10_000
/** How long an export may take the host, which converts a whole version. */
const EXPORT_TIMEOUT_MS = 120_000
// Reading two days of logs and packing them can take a while on a busy computer.
const REPORT_TIMEOUT_MS = 120_000
/** 云同步快照读取等待超时（毫秒）。 */
const SYNC_SNAPSHOT_TIMEOUT_MS = 15_000
/** 云同步应用（含远端插件下载安装）等待超时（毫秒）。 */
const SYNC_APPLY_TIMEOUT_MS = 120_000
/** 第三方插件云同步后端单次调用超时（毫秒）。 */
const PLUGIN_SYNC_BACKEND_TIMEOUT_MS = 45_000
const MAX_FORMAT = 1_000
const MAX_ARTIFACTS = 1_000_000

type ImportAnswer = NonNullable<ArtifactImportResult>
const IMPORT_FAILURES: ReadonlySet<string> = new Set<ArtifactImportFailure>([
  'too_large',
  'too_many',
  'no_index',
  'bad_name',
  'not_utf8',
  'unreadable',
  'unavailable',
])
const UNAVAILABLE: ImportAnswer = { failed: 'unavailable' }

/** The copy beside app.asar that a packaged build unpacks a file into; the path itself in dev. */
function unpackedPath(file: string): string {
  if (!app.isPackaged) return file
  return file.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_LIST &&
    value.every((item) => typeof item === 'string' && item.length <= MAX_STRING)
  )
}

function isContentFile(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false
  const { path, file, size } = value as Record<string, unknown>
  return (
    typeof path === 'string' &&
    artifactPathProblem(path) === null &&
    typeof file === 'string' &&
    file.length <= MAX_STRING &&
    isCount(size)
  )
}

function isOwnerAccountId(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.length > 0 && value.length <= 64)
  )
}

function isContentResult(value: unknown): value is ArtifactContentResult {
  if (typeof value !== 'object' || value === null) return false
  const { kind, files, version, title, key, strict, ownerAccountId } = value as Record<
    string,
    unknown
  >
  if (kind === 'not_found' || kind === 'failed') return true
  return (
    kind === 'found' &&
    typeof strict === 'boolean' &&
    Array.isArray(files) &&
    files.length <= VERSION_FILES &&
    files.every(isContentFile) &&
    Number.isSafeInteger(version) &&
    (version as number) >= 1 &&
    typeof title === 'string' &&
    typeof key === 'string' &&
    /^[0-9a-f]{64}$/.test(key) &&
    isTypeInfo((value as Record<string, unknown>).type) &&
    isOwnerAccountId(ownerAccountId)
  )
}

/** A version's type as the host names it: absent or null for a plain artifact. */
function isTypeInfo(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value !== 'object') return false
  const { name, format } = value as Record<string, unknown>
  return (
    isArtifactTypeName(name) &&
    Number.isSafeInteger(format) &&
    (format as number) >= 1 &&
    (format as number) <= MAX_FORMAT
  )
}

function isExportedFile(value: unknown): value is ExportedFile {
  if (typeof value !== 'object' || value === null) return false
  const { path, bytes } = value as Record<string, unknown>
  return (
    typeof path === 'string' && artifactPathProblem(path) === null && bytes instanceof Uint8Array
  )
}

function isExportResult(value: unknown): value is ArtifactExportResult {
  if (typeof value !== 'object' || value === null) return false
  const { kind, title, files, message } = value as Record<string, unknown>
  if (kind === 'not_found') return true
  if (kind === 'failed') return typeof message === 'string'
  return (
    kind === 'exported' &&
    typeof title === 'string' &&
    Array.isArray(files) &&
    files.length >= 1 &&
    files.length <= VERSION_FILES &&
    files.every(isExportedFile)
  )
}

/** Built when needed, so its words follow the interface language. */
function failedExport(message = t('agentHost.down')): ArtifactExportResult {
  return { kind: 'failed', message }
}

function isEmbeddedDiagramsResult(value: unknown): value is ArtifactEmbeddedDiagramsResult {
  if (typeof value !== 'object' || value === null) return false
  const { kind, resolved, message } = value as Record<string, unknown>
  if (kind === 'not_found') return true
  if (kind === 'failed') return typeof message === 'string'
  if (kind !== 'resolved' || typeof resolved !== 'object' || resolved === null) return false
  const r = resolved as Record<string, unknown>
  return (
    typeof r.snapshots === 'object' &&
    r.snapshots !== null &&
    !Array.isArray(r.snapshots) &&
    Array.isArray(r.svgs) &&
    typeof r.digest === 'string'
  )
}

function failedEmbeddedDiagrams(message = t('agentHost.down')): ArtifactEmbeddedDiagramsResult {
  return { kind: 'failed', message }
}

function isBrief(value: unknown): value is ArtifactBrief {
  if (typeof value !== 'object' || value === null) return false
  const { id, version, createdAt, updatedAt, deleted, ownerAccountId } = value as Record<
    string,
    unknown
  >
  return (
    typeof id === 'string' &&
    ARTIFACT_ID.test(id) &&
    Number.isSafeInteger(version) &&
    (version as number) >= 1 &&
    Number.isFinite(createdAt) &&
    Number.isFinite(updatedAt) &&
    typeof deleted === 'boolean' &&
    isOwnerAccountId(ownerAccountId)
  )
}

/** The listed artifacts, or null for a failed or malformed answer. */
function listedArtifacts(value: unknown): ArtifactBrief[] | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, artifacts } = value as Record<string, unknown>
  if (kind !== 'listed' || !Array.isArray(artifacts) || artifacts.length > MAX_ARTIFACTS) {
    return null
  }
  return artifacts.every(isBrief) ? (artifacts as ArtifactBrief[]) : null
}

function isImportAnswer(value: unknown): value is ImportAnswer {
  if (typeof value !== 'object' || value === null) return false
  const { id, failed } = value as Record<string, unknown>
  if (typeof id === 'string') return ARTIFACT_ID.test(id)
  return typeof failed === 'string' && IMPORT_FAILURES.has(failed)
}

function isMediaGrant(value: unknown): value is MediaGrantRecord {
  if (typeof value !== 'object' || value === null) return false
  const { token, path, mimeType, sessionId } = value as Record<string, unknown>
  return (
    typeof token === 'string' &&
    MEDIA_TOKEN.test(token) &&
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= MAX_STRING &&
    isMediaType(mimeType) &&
    (sessionId === null || (typeof sessionId === 'string' && sessionId.length <= MAX_STRING))
  )
}

function isBusySession(value: unknown): value is BusySession {
  if (typeof value !== 'object' || value === null) return false
  const { sessionId, agentId, title, turnStartedAt, background } = value as Record<string, unknown>
  return (
    typeof sessionId === 'string' &&
    typeof agentId === 'string' &&
    (title === null || typeof title === 'string') &&
    (turnStartedAt === null || Number.isFinite(turnStartedAt)) &&
    (background === null || isBackgroundWork(background))
  )
}

function isBackgroundWork(value: unknown): value is BackgroundWork {
  if (typeof value !== 'object' || value === null) return false
  const { commands, tasks, subagents, scheduled, unnamed } = value as Record<string, unknown>
  const names = (list: unknown) =>
    Array.isArray(list) && list.every((name) => typeof name === 'string')
  return (
    names(commands) &&
    names(tasks) &&
    names(subagents) &&
    Number.isInteger(scheduled) &&
    typeof unnamed === 'boolean'
  )
}

/** Tells what this process stores by a project's folder that projects got another one. */
export function followProjectMoves(
  settings: Pick<SettingsStore, 'followMoves'>,
  browserOrigins: Pick<BrowserOriginStore, 'projectsMoved'>,
  terminalHost: Pick<TerminalHost, 'projectsMoved'>,
): (moves: ProjectFolderMove[]) => void {
  const platform = process.platform as Platform
  return (moves) => {
    settings.followMoves(moves, platform)
    browserOrigins.projectsMoved(moves, platform)
    terminalHost.projectsMoved(moves)
  }
}

/** Main's side of the agent host: supervision, ports, and what the host asks main to do. */
export class AgentHost {
  private readonly host: UtilityHost<MainToHost, HostToMain>
  private agentProcesses: ProcessId[] = []
  private readonly busyRequests = new Map<number, (result: BusyQueryResult<BusySession>) => void>()
  private nextBusyId = 1
  private readonly deviceLeaseReconcileRequests = new Map<
    number,
    (endedSessionIds: string[] | null) => void
  >()
  private nextDeviceLeaseReconcileId = 1
  private readonly updateResumeRequests = new Map<
    number,
    (sessions: UpdateResumeSession[]) => void
  >()
  private nextUpdateResumeId = 1
  /** 等待 agent-host 回复的云同步快照读取请求。 */
  private readonly syncSnapshotRequests = new Map<
    number,
    (snapshot: HostSyncSnapshot | null) => void
  >()
  private nextSyncSnapshotId = 1
  readonly syncedChanges = new ChangeHandover((requestId) =>
    this.host.post({ type: 'host:sync-changes-request', requestId }),
  )
  /** 等待 agent-host 回复的云同步落盘应用请求。 */
  private readonly syncApplyRequests = new Map<
    number,
    (result: HostSyncApplyResult | null) => void
  >()
  private nextSyncApplyId = 1
  /** 等待 agent-host 回复的插件云同步后端调用请求。 */
  private readonly syncBackendRequests = new Map<
    number,
    (answer: PluginSyncBackendAnswer) => void
  >()
  private nextSyncBackendId = 1
  /** Pending search index rebuild requests answered by host:storage-rebuild-search. */
  private readonly rebuildSearchRequests = new HostAckRequests()
  /** Pending agent-removal stop/cancel requests answered by host:prepare-agent-remove. */
  private readonly prepareAgentRemoveRequests = new HostAckRequests()
  /** 最近一次由 agent-host 同步上来的插件同步后端列表与权限快照。 */
  private pluginSyncBackends: PluginSyncBackendInfo[] = []
  private pluginPermissions: Record<string, string[]> = {}
  private pluginTitles: Record<string, string> = {}
  private readonly frameRequests = new Map<number, (frame: ComputerFrame | null) => void>()
  private nextFrameId = 1
  private readonly reportRequests = new Map<number, (result: ReportBuildResult) => void>()
  private nextReportId = 1
  private readonly grants = new GrantRequests(
    GRANT_TIMEOUT_MS,
    () => new Error(t('attachments.hostDown')),
  )
  private readonly contentRequests = new Map<number, (result: ArtifactContentResult) => void>()
  private nextContentId = 1
  private readonly contents = new ContentCache((id, version) => this.askContent(id, version))
  private readonly importRequests = new Map<number, (result: ImportAnswer) => void>()
  private nextImportId = 1
  private readonly exportRequests = new Map<number, (result: ArtifactExportResult) => void>()
  private nextExportId = 1
  private readonly embeddedDiagramsRequests = new Map<
    number,
    (result: ArtifactEmbeddedDiagramsResult) => void
  >()
  private nextEmbeddedDiagramsId = 1
  private readonly listRequests = new Map<number, (list: ArtifactBrief[] | null) => void>()
  private nextListId = 1
  private readonly runtimeRequests = new Map<number, (answer: RuntimeAnswer) => void>()
  private nextRuntimeId = 1
  /** Whether local agent-host Bots currently need remote host/session events forwarded. */
  private botRemoteEventsNeeded = false
  private hostBridgeEventsNeeded = false
  /** 各桌面窗口当前的补丁节拍，agent-host 重启后自动重放。 */
  private readonly windowPaces = new Map<number, number>()
  private liveActivityEnabled: boolean

  private readonly pluginSystem: PluginSystem | undefined

  constructor(private readonly deps: AgentHostDeps) {
    this.liveActivityEnabled = deps.liveActivityEnabled?.() ?? true
    this.pluginSystem = deps.pluginSystem?.((event) =>
      this.host.post({ type: 'plugin-system-event', event }),
    )
    this.host = new UtilityHost<MainToHost, HostToMain>({
      ...HOST_PROCESS,
      channel: 'agent-host',
      ...(deps.ahead ? { ahead: deps.ahead } : {}),
      aheadMessages: () => [logState()],
      initMessage: (failedStarts, replacesSilent) => ({
        type: 'host:init',
        userDataPath: app.getPath('userData'),
        appVersion: app.getVersion(),
        platform: process.platform,
        isPackaged: app.isPackaged,
        nodeRuntime: electronNodeRuntime(),
        fakeAgentPath: app.isPackaged
          ? (process.env.KETTU_FAKE_AGENT ?? null)
          : join(app.getAppPath(), 'tools/fake-agent/main.ts'),
        threadWorkerPath,
        usageWorkerPath,
        corePath: coreProgram(
          process.env,
          process.platform,
          app.isPackaged
            ? join(process.resourcesPath, 'helpers')
            : join(app.getAppPath(), 'out', 'helpers'),
        ),
        agyWorkerPath,
        // The router runs on the user's Node.js, which cannot read inside app.asar.
        sessionRouterPath: unpackedPath(sessionRouterPath),
        clineHostPath,
        mcpBridgePath: app.isPackaged
          ? join(process.resourcesPath, 'helpers', mcpBridgeFile(process.platform))
          : join(app.getAppPath(), 'out', 'helpers', mcpBridgeFile(process.platform)),
        processControlPath: processControlPath(),
        appImagePath:
          app.isPackaged && process.platform === 'linux' ? (process.env.APPIMAGE ?? null) : null,
        settings: deps.settings(),
        computer: computerHostOptions(),
        userAgent: updaterUserAgent(app.getVersion(), process.platform, process.arch),
        accountId: deps.accountId?.() ?? null,
        canResolveSystemProxy: deps.resolveSystemProxy !== undefined,
        hasMainBrowser: true,
        isDesktopApp: true,
        liveActivityEnabled: this.liveActivityEnabled,
        holdTasks: failedStarts >= HOLD_TASKS_AFTER,
        replacesSilent,
      }),
      startMessages: () => {
        const onBattery = deps.onBattery?.() ?? null
        return [
          { type: 'host:market-keys', ...deps.marketKeys() },
          ...(deps.sshVault ? [{ type: 'host:ssh-vault' as const, vault: deps.sshVault() }] : []),
          ...(deps.sshSecrets
            ? [{ type: 'host:ssh-secrets' as const, secrets: deps.sshSecrets() }]
            : []),
          { type: 'host:market-account', account: deps.marketAccount() },
          { type: 'host:account', accountId: deps.accountId?.() ?? null },
          { type: 'host:color-mode', mode: deps.colorMode() },
          ...(onBattery === null ? [] : [{ type: 'host:battery' as const, onBattery }]),
          ...(deps.browserTabs
            ? [{ type: 'host:browser-tabs-sync' as const, sessions: deps.browserTabs() }]
            : []),
          ...(deps.browserBoundSessions
            ? [{ type: 'host:browser-bound' as const, sessionIds: deps.browserBoundSessions() }]
            : []),
          ...[...this.windowPaces.entries()].map(([windowId, paceMs]) => ({
            type: 'host:window-pace' as const,
            windowId,
            paceMs,
          })),
        ]
      },
      connectMessage: (windowId, webContents, early) => {
        const events = deps.portEvents?.(webContents)
        // What the menu bar panel shows is none of what a host that still starts can answer.
        if (events) return early ? null : { type: 'host:connect', windowId, events }
        return { type: 'host:connect', windowId, ...(early ? { early } : {}) }
      },
      shutdownMessage: { type: 'host:shutdown' },
      readyType: 'host:ready',
      earlyType: 'host:early',
      stoppedType: 'host:stopped',
      alive: {
        ask: { type: 'host:alive' },
        answer: 'host:alive',
        onAnswer: (message) => message.type === 'host:alive' && noteHostMemory(message),
      },
      renewingType: 'host:renewing',
      slowStartType: 'host:slow-start',
      progressType: 'host:startup-progress',
      stuckType: 'host:stuck',
      onMessage: (message) => this.receive(message),
      onReady: () => {
        markStartupStage('agentHostReady')
        this.deps.onReady?.()
      },
      onExit: (clean) => this.exited(clean),
    })
    this.unsubPerf = onMainPerfSamplingChanged((perf) => {
      this.host.post(logState(perf))
    })
  }

  private readonly unsubPerf: () => void

  get state(): UtilityHostState {
    return this.host.state
  }

  get answers(): boolean {
    return this.host.answers
  }

  history(): UtilityHostEvent[] {
    return this.host.history()
  }

  start(): void {
    this.host.start()
  }

  connect(webContents: WebContents): void {
    this.host.connect(webContents)
  }

  revoke(webContents: WebContents): void {
    this.host.revoke(webContents)
  }

  /** 为指定主窗口设置补丁节流间隔；仅在数值变化时通知宿主，并在退出关闭时清理记录。 */
  setWindowPace(windowId: number, paceMs: number): void {
    if (!Number.isSafeInteger(windowId) || windowId <= 0) return
    const next = Number.isFinite(paceMs) && paceMs > 0 ? Math.round(paceMs) : 0
    const prev = this.windowPaces.get(windowId) ?? 0
    if (next === prev) return
    if (next === 0) this.windowPaces.delete(windowId)
    else this.windowPaces.set(windowId, next)
    this.host.post({ type: 'host:window-pace', windowId, paceMs: next })
  }

  /** 窗口销毁后清理对应的节拍缓存，并通知宿主释放记录。 */
  forgetWindowPace(windowId: number): void {
    if (this.windowPaces.delete(windowId)) {
      this.host.post({ type: 'host:window-pace', windowId, paceMs: 0 })
    }
  }

  /**
   * A port for a paired device's session, which the host serves with what devices may do; null
   * while the host is not running.
   */
  connectDevice(device: PortDevice): MessagePortMain | null {
    if (this.host.state !== 'ready') return null
    const { port1, port2 } = new MessageChannelMain()
    if (this.host.post({ type: 'host:connect', device }, [port1])) return port2
    port1.close()
    port2.close()
    return null
  }

  /** Tells the agent host whether live activity snapshots are consumed by remote access. */
  setLiveActivityEnabled(enabled: boolean): void {
    if (enabled === this.liveActivityEnabled) return
    this.liveActivityEnabled = enabled
    this.host.post({ type: 'host:live-activity-enabled', enabled })
  }

  /**
   * A port of main's own, served as a window's, for the notch island; null while the host is not
   * running. Main calls only the island's methods on it.
   */
  connectMain(events?: readonly string[]): MessagePortMain | null {
    if (this.host.state !== 'ready') return null
    const { port1, port2 } = new MessageChannelMain()
    const message: MainToHost = events
      ? { type: 'host:connect', windowId: -1, events }
      : { type: 'host:connect', windowId: -1 }
    if (this.host.post(message, [port1])) return port2
    port1.close()
    port2.close()
    return null
  }

  /** The agents' statuses as the host has them now, asked over a port of main's own. */
  async agentStatuses(): Promise<AgentStatus[]> {
    const port = this.connectMain([])
    if (!port) throw new Error(t('island.hostNotConnected'))
    const client = new IslandHostPort(
      port,
      () => {},
      () => {},
    )
    try {
      return await client.request('agents.list', undefined)
    } catch (error) {
      throw new Error((error as PortError).message, { cause: error })
    } finally {
      client.close()
    }
  }

  restart(): void {
    this.host.restart()
  }

  pushSettings(settings: HostSettings): void {
    this.host.post({ type: 'host:settings', settings })
  }

  /** The Marketplace's key store, whole; a host started later gets it too. */
  pushMarketKeys(contents: MarketKeysPush): void {
    this.host.post({ type: 'host:market-keys', ...contents })
  }

  /** Pushes the updated Managed SSH topology snapshot to agent-host. */
  pushSshVault(vault: SshVaultSnapshot): void {
    this.host.post({ type: 'host:ssh-vault', vault })
  }

  /** Pushes updated Managed SSH secrets directly into agent-host memory. */
  pushSshSecrets(secrets: SshSecretsPush): void {
    this.host.post({ type: 'host:ssh-secrets', secrets })
  }

  /** The window's color mode, after the system's or the user's choice changed it. */
  pushColorMode(mode: 'light' | 'dark'): void {
    this.host.post({ type: 'host:color-mode', mode })
  }

  /** The Kettu account the Marketplace tools publish with, after a sign-in or a switch changed it. */
  pushMarketAccount(account: MarketAccount | null): void {
    this.host.post({ type: 'host:market-account', account })
  }

  /**
   * The active Kettu account changed: clears main's artifact content cache immediately so the
   * protocol cannot serve the prior account's files, then updates the agent host.
   */
  pushAccount(accountId: string | null): void {
    this.contents.clear()
    this.host.post({ type: 'host:account', accountId })
  }

  /** Records Kettu account ownership onto an unowned local artifact once published to Kettu. */
  claimArtifactOwner(id: string, accountId: string): void {
    this.contents.clear()
    this.host.post({ type: 'host:artifact-claim-owner', id, accountId })
  }

  /** Allow once from a request's notification, which the host answers as its own window would. */
  answerPermission(sessionId: string, requestId: string, optionId: string): void {
    this.host.post({ type: 'host:permission-answer', sessionId, requestId, optionId })
  }

  /** The computer slept or woke, for the routines' schedule timer. */
  power(state: 'suspend' | 'resume'): void {
    this.host.post({ type: 'host:power', state })
  }

  /** The computer moved to or from battery, which the host reads itself except on Windows. */
  battery(onBattery: boolean): void {
    this.host.post({ type: 'host:battery', onBattery })
  }

  /** The log level and detailed records; a host started later takes both from its environment. */
  setLogLevel(level: 'debug' | 'info', verbose: boolean, perf = isMainPerfSampling()): void {
    this.host.post({ type: 'host:log-level', level, verbose, perf })
  }

  /**
   * Queries working sessions from the host, preserving whether the host explicitly confirmed the
   * result (`ok: true`) or timed out / was unavailable (`ok: false`).
   */
  queryBusy(timeoutMs: number): Promise<BusyQueryResult<BusySession>> {
    return queryUtilityHostBusy({
      state: this.host.state,
      timeoutMs,
      nextRequestId: () => this.nextBusyId++,
      pending: this.busyRequests,
      post: (requestId) => this.host.post({ type: 'host:busy-request', requestId }),
      onTimeout: (ms) => log.warn(`No busy answer within ${ms} ms`),
    })
  }

  /** The sessions that are working, or none if the host does not answer within `timeoutMs`. */
  async busy(timeoutMs: number): Promise<BusySession[]> {
    const result = await this.queryBusy(timeoutMs)
    return result.ok ? result.items : []
  }

  /**
   * Asks the agent host which persisted device lease holders are archived, deleted, or ended.
   * Returns null while the agent host is not ready or fails to answer in time.
   */
  reconcileDeviceLeases(sessionIds: string[], timeoutMs = 5_000): Promise<string[] | null> {
    if (sessionIds.length === 0) return Promise.resolve([])
    if (this.host.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextDeviceLeaseReconcileId++
    return new Promise((resolve) => {
      const done = (result: string[] | null): void => {
        clearTimeout(timer)
        this.deviceLeaseReconcileRequests.delete(requestId)
        resolve(result)
      }
      const timer = setTimeout(() => {
        log.warn(`No device lease reconcile answer within ${timeoutMs} ms`)
        done(null)
      }, timeoutMs)
      timer.unref?.()
      this.deviceLeaseReconcileRequests.set(requestId, done)
      if (!this.host.post({ type: 'host:reconcile-device-leases', requestId, sessionIds })) {
        done(null)
      }
    })
  }

  /**
   * Running user sessions that would be interrupted by an immediate update restart, or none if the
   * host is unavailable or does not answer within `timeoutMs`.
   */
  updateResumeSessions(timeoutMs: number): Promise<UpdateResumeSession[]> {
    if (this.host.state !== 'ready') return Promise.resolve([])
    const requestId = this.nextUpdateResumeId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.updateResumeRequests.delete(requestId)
        log.warn(`No update-resume answer within ${timeoutMs} ms`)
        resolve([])
      }, timeoutMs)
      this.updateResumeRequests.set(requestId, (sessions) => {
        clearTimeout(timer)
        resolve(sessions)
      })
      if (!this.host.post({ type: 'host:update-resume-request', requestId })) {
        this.updateResumeRequests.get(requestId)?.([])
        this.updateResumeRequests.delete(requestId)
      }
    })
  }

  /** 向 agent-host 请求读取 5 个托管同步域的当前快照；未就绪或超时返回 null（优雅降级）。 */
  readConfigSyncSnapshot(timeoutMs = SYNC_SNAPSHOT_TIMEOUT_MS): Promise<HostSyncSnapshot | null> {
    if (this.host.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextSyncSnapshotId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncSnapshotRequests.delete(requestId)
        log.warn(`No config sync snapshot answer within ${timeoutMs} ms`)
        resolve(null)
      }, timeoutMs)
      this.syncSnapshotRequests.set(requestId, (snapshot) => {
        clearTimeout(timer)
        resolve(snapshot)
      })
      if (!this.host.post({ type: 'host:sync-snapshot-request', requestId })) {
        this.syncSnapshotRequests.get(requestId)?.(null)
        this.syncSnapshotRequests.delete(requestId)
      }
    })
  }

  /** 将云同步变更下发给 agent-host 的 5 个真实 Store 落盘并刷新 UI；未就绪或超时返回 null。 */
  applyConfigSyncChanges(
    request: HostSyncApplyRequest,
    timeoutMs = SYNC_APPLY_TIMEOUT_MS,
  ): Promise<HostSyncApplyResult | null> {
    if (this.host.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextSyncApplyId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncApplyRequests.delete(requestId)
        log.warn(`No config sync apply answer within ${timeoutMs} ms`)
        resolve(null)
      }, timeoutMs)
      this.syncApplyRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (!this.host.post({ type: 'host:sync-apply-request', requestId, request })) {
        this.syncApplyRequests.get(requestId)?.(null)
        this.syncApplyRequests.delete(requestId)
      }
    })
  }

  /** 返回当前已启用插件声明的同步后端列表副本。 */
  listPluginSyncBackends(): PluginSyncBackendInfo[] {
    return this.pluginSyncBackends.map((item) => ({ ...item }))
  }

  /** Asks agent-host to rebuild and compact search.db online without modifying threads.db. */
  rebuildSearchIndex(timeoutMs = 120_000): Promise<void> {
    return this.rebuildSearchRequests.sendRebuildSearch(
      this.host.state === 'ready',
      timeoutMs,
      (requestId) => this.host.post({ type: 'host:storage-rebuild-search-request', requestId }),
    )
  }

  /** Stops active processes and settles refreshes for `agentId` before deleting its folder. */
  prepareAgentRemove(
    agentId: AgentId,
    options?: { release?: boolean; timeoutMs?: number },
  ): Promise<void> {
    return this.prepareAgentRemoveRequests.sendPrepareAgentRemove(
      this.host.state === 'ready',
      agentId,
      options,
      (requestId, release) =>
        this.host.post({ type: 'host:prepare-agent-remove-request', requestId, agentId, release }),
    )
  }

  /** 返回当前已启用插件的权限与标题快照，供 remote-host 同步鉴权使用。 */
  pluginPermissionSnapshot(): {
    permissions: Record<string, string[]>
    titles: Record<string, string>
  } {
    const permissions: Record<string, string[]> = {}
    for (const [id, list] of Object.entries(this.pluginPermissions)) {
      permissions[id] = [...list]
    }
    return { permissions, titles: { ...this.pluginTitles } }
  }

  /** 经 agent-host 调用指定第三方同步后端插件的 `sync.*` 事件处理器。 */
  invokePluginSyncBackend(
    call: PluginSyncBackendCall,
    timeoutMs = PLUGIN_SYNC_BACKEND_TIMEOUT_MS,
  ): Promise<PluginSyncBackendAnswer> {
    const down: PluginSyncBackendAnswer = {
      ok: false,
      code: 'unavailable',
      message: 'The agent host is down',
    }
    if (this.host.state !== 'ready') return Promise.resolve(down)
    const requestId = this.nextSyncBackendId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.syncBackendRequests.delete(requestId)
        log.warn(`No plugin sync backend answer within ${timeoutMs} ms (${call.action})`)
        resolve({
          ok: false,
          code: 'timeout',
          message: `Sync backend plugin did not answer ${call.action} within ${timeoutMs} ms`,
        })
      }, timeoutMs)
      timer.unref?.()
      this.syncBackendRequests.set(requestId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      if (!this.host.post({ type: 'host:sync-backend-call', requestId, call })) {
        this.syncBackendRequests.get(requestId)?.(down)
        this.syncBackendRequests.delete(requestId)
      }
    })
  }

  /** 向 agent-host 投递来自远端同插件的 Tier 2 轻量消息。 */
  deliverPluginRemoteMessage(
    pluginId: string,
    fromHostId: string,
    channel: string,
    payload: unknown,
  ): void {
    this.host.post({
      type: 'host:plugin-remote-message',
      pluginId,
      fromHostId,
      channel,
      payload,
    })
  }

  /** Ends the protocol bridge the host runs, whose component was recalled. */
  stopProtocolBridge(): void {
    this.host.post({ type: 'protocol-bridge-stop' })
  }

  /** The floating label's buttons and the stop shortcut, for the session holding the computer. */
  computerControl(sessionId: string, action: ComputerControlAction): void {
    this.host.post({ type: 'host:computer-control', sessionId, action })
  }

  /** Where the window the session holding the computer uses is now; null when it cannot tell. */
  computerFrame(timeoutMs = 2_000): Promise<ComputerFrame | null> {
    if (this.host.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextFrameId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.frameRequests.delete(requestId)
        resolve(null)
      }, timeoutMs)
      this.frameRequests.set(requestId, (frame) => {
        clearTimeout(timer)
        resolve(frame)
      })
      if (!this.host.post({ type: 'host:computer-frame-request', requestId })) {
        this.frameRequests.get(requestId)?.(null)
        this.frameRequests.delete(requestId)
      }
    })
  }

  /** A problem report's bundle, which the host writes into its data folder. */
  report(
    params: Omit<Extract<MainToHost, { type: 'host:report-request' }>, 'type' | 'requestId'>,
  ): Promise<ReportBuildResult> {
    const down: ReportBuildResult = { ok: false, reason: 'failed', message: 'Agent host is down' }
    if (this.host.state !== 'ready') return Promise.resolve(down)
    const requestId = this.nextReportId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.reportRequests.delete(requestId)
        log.warn(`No report within ${REPORT_TIMEOUT_MS} ms`)
        resolve({ ok: false, reason: 'failed', message: 'The agent host did not answer in time' })
      }, REPORT_TIMEOUT_MS)
      this.reportRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (!this.host.post({ type: 'host:report-request', requestId, ...params })) {
        this.reportRequests.get(requestId)?.(down)
        this.reportRequests.delete(requestId)
      }
    })
  }

  /**
   * Hands the host the paths behind attachment grants and waits until it holds them, so the
   * renderer, which hears of a grant only after this, never asks for one the host lacks.
   */
  grant(grants: AttachmentGrant[]): Promise<void> {
    if (grants.length === 0) return Promise.resolve()
    if (this.host.state !== 'ready') return Promise.reject(new Error(t('attachments.hostDown')))
    return this.grants.request((requestId) =>
      this.host.post({ type: 'host:grant', requestId, grants }),
    )
  }

  /** The file of an artifact's version, the latest when `version` is null; `failed` without a host. */
  artifactContent(id: string, version: number | null): Promise<ArtifactContentResult> {
    if (this.host.state !== 'ready') return Promise.resolve({ kind: 'failed' })
    return this.contents.get(id, version)
  }

  private askContent(id: string, version: number | null): Promise<ArtifactContentResult> {
    const requestId = this.nextContentId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.contentRequests.delete(requestId)
        log.warn(`No artifact content answer within ${CONTENT_TIMEOUT_MS} ms`)
        resolve({ kind: 'failed' })
      }, CONTENT_TIMEOUT_MS)
      this.contentRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (!this.host.post({ type: 'host:artifact-content-request', requestId, id, version })) {
        this.contentRequests.get(requestId)?.({ kind: 'failed' })
        this.contentRequests.delete(requestId)
      }
    })
  }

  /** Every artifact the host has, Recently deleted included; null when it cannot say. */
  artifacts(): Promise<ArtifactBrief[] | null> {
    if (this.host.state !== 'ready') return Promise.resolve(null)
    const requestId = this.nextListId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.listRequests.delete(requestId)
        log.warn(`No artifact list within ${LIST_TIMEOUT_MS} ms`)
        resolve(null)
      }, LIST_TIMEOUT_MS)
      this.listRequests.set(requestId, (ids) => {
        clearTimeout(timer)
        resolve(ids)
      })
      if (!this.host.post({ type: 'host:artifact-list-request', requestId })) {
        this.listRequests.get(requestId)?.(null)
        this.listRequests.delete(requestId)
      }
    })
  }

  /**
   * Passes a page's message to the host, whose answers go to `answer`: one, or a stream's events
   * and then its end. Returns the cancel, which ends a stream; a host that is gone answers
   * `failed`.
   */
  artifactRuntime(
    artifactId: string,
    message: unknown,
    answer: (answer: RuntimeAnswer) => void,
  ): () => void {
    const gone = (): void =>
      answer(errorAnswer(messageHeader(message), 'failed', 'Kettu cannot answer right now.'))
    if (this.host.state !== 'ready') {
      gone()
      return () => {}
    }
    const requestId = this.nextRuntimeId++
    this.runtimeRequests.set(requestId, (next) => {
      if (isLastAnswer(next)) this.runtimeRequests.delete(requestId)
      answer(next)
    })
    if (!this.host.post({ type: 'host:artifact-runtime', requestId, artifactId, message })) {
      this.runtimeRequests.delete(requestId)
      gone()
    }
    return () => {
      if (this.runtimeRequests.delete(requestId)) {
        this.host.post({ type: 'host:artifact-runtime-cancel', requestId })
      }
    }
  }

  /** `host:browser-waiting`: the call waits on a new origin, so its own limit covers that wait. */
  browserWaiting(callId: number, waiting: boolean): void {
    this.host.post({ type: 'host:browser-waiting', callId, waiting })
  }

  /** `host:device-handed-back`: the user handed a device back; the thread says for how long. */
  deviceHandedBack(sessionId: string, durationMs: number): void {
    this.host.post({
      type: 'host:device-handed-back',
      sessionId,
      durationMs: Math.max(0, Math.round(durationMs)),
    })
  }

  /** Hands the host its port to the plugin host; false while the host is not running. */
  pluginPort(port: MessagePortMain): boolean {
    return this.host.post({ type: 'host:plugin-port' }, [port])
  }

  /** `host:terminal-handed-back`: the user handed a terminal back; the thread says for how long. */
  terminalHandedBack(sessionId: string, durationMs: number): void {
    this.host.post({
      type: 'host:terminal-handed-back',
      sessionId,
      durationMs: Math.max(0, Math.round(durationMs)),
    })
  }

  /** `host:browser-handed-back`: the user handed the page back; the thread says for how long. */
  browserHandedBack(sessionId: string, durationMs: number): void {
    this.host.post({
      type: 'host:browser-handed-back',
      sessionId,
      durationMs: Math.max(0, Math.round(durationMs)),
    })
  }

  /** `host:browser-ask-answered`: the user answered a step on the page with no waiter in flight. */
  browserAskAnswered(sessionId: string, outcome: ControlOutcome): void {
    this.host.post({
      type: 'host:browser-ask-answered',
      sessionId,
      outcome,
    })
  }

  /** `host:browser-tabs`: reports the desktop window's current browser tabs for one session. */
  browserTabs(sessionId: string, tabs: SessionBrowserTab[]): void {
    this.host.post({ type: 'host:browser-tabs', sessionId, tabs })
  }

  /** `host:browser-tabs-sync`: replaces every session's browser tabs reported by main. */
  syncBrowserTabs(sessions: Record<string, SessionBrowserTab[]>): void {
    this.host.post({ type: 'host:browser-tabs-sync', sessions })
  }

  /** `host:browser-bound`: records explicit local browser target bindings in agent-host. */
  browserBound(sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    this.host.post({ type: 'host:browser-bound', sessionIds })
  }

  /** `host:browser-origin-ask`: the session's thread shows the page's new origin, waiting. */
  originAsked(request: { sessionId: string; id: number; origin: string }): void {
    this.host.post({
      type: 'host:browser-origin-ask',
      requestId: request.id,
      sessionId: request.sessionId,
      origin: request.origin,
    })
  }

  /**
   * `host:browser-origin-answer`: how the page's wait ended, from either place, so the session's
   * card takes it; a host that is gone has nothing to show it.
   */
  originAnswered(request: { id: number; decision: BrowserOriginAnswer }): void {
    this.host.post({
      type: 'host:browser-origin-answer',
      requestId: request.id,
      decision: request.decision,
    })
  }

  /** Has the host make an artifact of a file the user chose; `unavailable` without a host. */
  artifactImport(path: string, project: string | null): Promise<ImportAnswer> {
    if (this.host.state !== 'ready') return Promise.resolve(UNAVAILABLE)
    const requestId = this.nextImportId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.importRequests.delete(requestId)
        log.warn(`No artifact import answer within ${IMPORT_TIMEOUT_MS} ms`)
        resolve(UNAVAILABLE)
      }, IMPORT_TIMEOUT_MS)
      this.importRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (!this.host.post({ type: 'host:artifact-import-request', requestId, path, project })) {
        this.importRequests.get(requestId)?.(UNAVAILABLE)
        this.importRequests.delete(requestId)
      }
    })
  }

  /** A typed version converted by the host, for a save dialog's file; `failed` without a host. */
  artifactExport(
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<ArtifactExportResult> {
    if (this.host.state !== 'ready') return Promise.resolve(failedExport())
    const requestId = this.nextExportId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.exportRequests.delete(requestId)
        log.warn(`No artifact export answer within ${EXPORT_TIMEOUT_MS} ms`)
        resolve(failedExport(t('agentHost.silent')))
      }, EXPORT_TIMEOUT_MS)
      this.exportRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (
        !this.host.post({
          type: 'host:artifact-export-request',
          requestId,
          id,
          version,
          format,
          ...(sheet !== undefined && { sheet }),
          ...(results !== undefined && { results: results as SheetResults }),
          ...(diagrams !== undefined && { diagrams }),
        })
      ) {
        this.exportRequests.get(requestId)?.(failedExport())
        this.exportRequests.delete(requestId)
      }
    })
  }

  /** Resolved embedded diagrams of a document or slide version for print, thumbnails, export and publishing. */
  artifactEmbeddedDiagrams(
    id: string,
    version: number | null,
  ): Promise<ArtifactEmbeddedDiagramsResult> {
    if (this.host.state !== 'ready') return Promise.resolve(failedEmbeddedDiagrams())
    const requestId = this.nextEmbeddedDiagramsId++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.embeddedDiagramsRequests.delete(requestId)
        log.warn(`No embedded diagrams answer within ${CONTENT_TIMEOUT_MS} ms`)
        resolve(failedEmbeddedDiagrams(t('agentHost.silent')))
      }, CONTENT_TIMEOUT_MS)
      this.embeddedDiagramsRequests.set(requestId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      if (
        !this.host.post({
          type: 'host:artifact-embedded-diagrams-request',
          requestId,
          id,
          version,
        })
      ) {
        this.embeddedDiagramsRequests.get(requestId)?.(failedEmbeddedDiagrams())
        this.embeddedDiagramsRequests.delete(requestId)
      }
    })
  }

  stop(): Promise<void> {
    this.unsubPerf()
    return this.host.stop()
  }

  private receive(message: HostToMain): void {
    switch (message.type) {
      case 'host:browser-call': {
        this.browserCall(message)
        break
      }
      case 'host:plugin-host': {
        this.deps.pluginHost?.(message.run === true)
        break
      }
      case 'host:plugin-themes': {
        this.deps.onPluginThemes?.()
        break
      }
      case 'host:plugin-recalls': {
        const list = readRecallList(message.list)
        if (list) this.deps.onPluginRecalls?.(list)
        break
      }
      case 'host:plugin-state': {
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
        const nextPermissions: Record<string, string[]> = {}
        if (
          typeof message.permissions === 'object' &&
          message.permissions !== null &&
          !Array.isArray(message.permissions)
        ) {
          for (const [id, perms] of Object.entries(message.permissions)) {
            if (Array.isArray(perms)) {
              nextPermissions[id] = perms.filter((p): p is string => typeof p === 'string')
            }
          }
        }
        const nextTitles: Record<string, string> = {}
        if (
          typeof message.titles === 'object' &&
          message.titles !== null &&
          !Array.isArray(message.titles)
        ) {
          for (const [id, title] of Object.entries(message.titles)) {
            if (typeof title === 'string') nextTitles[id] = title
          }
        }
        this.pluginPermissions = nextPermissions
        this.pluginTitles = nextTitles
        this.deps.onPluginStateChanged?.()
        break
      }
      case 'host:sync-backend-result': {
        const resolve = this.syncBackendRequests.get(message.requestId)
        if (!resolve) break
        this.syncBackendRequests.delete(message.requestId)
        resolve(
          typeof message.answer === 'object' && message.answer !== null
            ? message.answer
            : { ok: false, code: 'invalid_response', message: 'Invalid sync backend response' },
        )
        break
      }
      case 'host:plugin-remote-call': {
        const { callId, pluginId, call } = message
        if (
          !Number.isSafeInteger(callId) ||
          typeof pluginId !== 'string' ||
          typeof call !== 'object' ||
          call === null
        ) {
          break
        }
        const run = this.deps.pluginRemote
        void (
          run
            ? run(pluginId, call)
            : Promise.resolve<PluginRemoteAnswer>({
                ok: false,
                code: 'unavailable',
                message: 'Remote host bridge is not available.',
              })
        )
          .catch<PluginRemoteAnswer>((error: unknown) => ({
            ok: false,
            code: 'failed',
            message: error instanceof Error ? error.message : String(error),
          }))
          .then((answer) => this.host.post({ type: 'plugin-remote-result', callId, answer }))
        break
      }
      case 'host:plugin-tunnels-close': {
        if (typeof message.pluginId === 'string' && message.pluginId.length > 0) {
          this.deps.onPluginTunnelsClose?.(message.pluginId)
        }
        break
      }
      case 'host:device-call': {
        const { callId, call } = message
        if (!Number.isSafeInteger(callId) || typeof call !== 'object' || call === null) break
        const run = this.deps.device
        void (
          run
            ? run(call)
            : Promise.resolve<DeviceCallAnswer>({
                error: { code: 'unavailable', message: 'This build has no device host.' },
              })
        ).then((answer) => this.host.post({ type: 'device-result', callId, answer }))
        break
      }
      case 'host:bot-remote-events': {
        if (typeof message.needed === 'boolean') {
          this.botRemoteEventsNeeded = message.needed
        }
        break
      }
      case 'host:bot-remote-call': {
        const { callId, call } = message
        if (!Number.isSafeInteger(callId) || typeof call !== 'object' || call === null) break
        const run = this.deps.botRemote
        void (
          run
            ? run(call)
            : Promise.resolve<BotRemoteAnswer>({
                ok: false,
                code: 'offline',
                message: 'Remote host bridge is not available.',
              })
        )
          .catch<BotRemoteAnswer>((error: unknown) => ({
            ok: false,
            code: 'failed',
            message: error instanceof Error ? error.message : String(error),
          }))
          .then((answer) => this.host.post({ type: 'bot-remote-result', callId, answer }))
        break
      }
      case 'host:bridge-events': {
        if (typeof message.needed === 'boolean') {
          this.hostBridgeEventsNeeded = message.needed
        }
        break
      }
      case 'host:bridge-call': {
        const { callId, call } = message
        if (!Number.isSafeInteger(callId) || typeof call !== 'object' || call === null) break
        const run = this.deps.hostBridge
        void (
          run
            ? run(call)
            : Promise.resolve<HostBridgeAnswer>({
                ok: false,
                code: 'offline',
                message: 'Remote host bridge is not available.',
              })
        )
          .catch<HostBridgeAnswer>((error: unknown) => ({
            ok: false,
            code: 'failed',
            message: formatPortErrorMessage(error),
          }))
          .then((answer) => this.host.post({ type: 'host-bridge-result', callId, answer }))
        break
      }
      case 'host:trash-call': {
        const { callId, paths } = message
        if (!Number.isSafeInteger(callId)) break
        void trashAll(paths).then((error) =>
          this.host.post({ type: 'trash-result', callId, error }),
        )
        break
      }
      case 'host:reveal-path': {
        const { callId, path: targetPath, isDirectory } = message
        if (!Number.isSafeInteger(callId)) break
        void revealLocalPath(targetPath, isDirectory).then((ok) =>
          this.host.post({ type: 'reveal-path-result', callId, ok }),
        )
        break
      }
      case 'host:open-browser': {
        const { callId, url } = message
        if (!Number.isSafeInteger(callId)) break
        void openExternalHttpUrl(url, this.deps.openBrowser).then((ok) =>
          this.host.post({ type: 'open-browser-result', callId, ok }),
        )
        break
      }
      case 'host:plugin-system': {
        const { callId, call } = message
        if (!Number.isSafeInteger(callId)) break
        void (this.pluginSystem?.run(call) ?? Promise.resolve(withoutDesktop(call))).then(
          (answer) => this.host.post({ type: 'plugin-system-result', callId, answer }),
        )
        break
      }
      case 'host:focus-window': {
        this.deps.focusWindow?.()
        break
      }
      case 'host:decision-render': {
        const { callId, target } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.renderDecisionPreview
        void (run ? run(target).catch(() => null) : Promise.resolve(null)).then((rendered) =>
          this.host.post({
            type: 'decision-render-result',
            callId,
            pngBase64: rendered ? rendered.png.toString('base64') : null,
            ...(rendered ? { width: rendered.width, height: rendered.height } : {}),
          }),
        )
        break
      }
      case 'host:file-access-probe': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        void fullDiskAccessStatus()
          .catch(() => 'unknown' as const)
          .then((status) => this.host.post({ type: 'file-access-probe-result', callId, status }))
        break
      }
      case 'host:file-access-pick-copy': {
        const { callId, sessionId, defaultPath } = message
        if (!Number.isSafeInteger(callId)) break
        void pickAndCopyFile({
          sessionId,
          defaultPath,
          userDataPath: app.getPath('userData'),
        })
          .catch((error: unknown) => ({
            error: error instanceof Error ? error.message : String(error),
          }))
          .then((res) =>
            this.host.post({
              type: 'file-access-pick-copy-result',
              callId,
              ...res,
            }),
          )
        break
      }
      case 'host:file-access-copy-protected': {
        const { callId, sourcePath, destDir } = message
        if (!Number.isSafeInteger(callId)) break
        void copyProtectedAttachmentInMain(sourcePath, destDir)
          .catch((error: unknown) => ({
            copiedPath: null,
            error: error instanceof Error ? error.message : String(error),
          }))
          .then((res) =>
            this.host.post({
              type: 'file-access-copy-protected-result',
              callId,
              ...res,
            }),
          )
        break
      }
      case 'host:file-access-reopen': {
        const { callId, sessionId, entryId, paths, access, source } = message
        if (!Number.isSafeInteger(callId)) break
        void saveFileAccessReopen(app.getPath('userData'), [
          { sessionId, entryId, paths, access, source },
        ])
          .then(() => {
            const ok = this.deps.reopenForFileAccess?.() ?? false
            this.host.post({ type: 'file-access-reopen-result', callId, ok })
          })
          .catch((error: unknown) => {
            this.host.post({
              type: 'file-access-reopen-result',
              callId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          })
        break
      }
      case 'host:resolve-proxy': {
        const { callId, url } = message
        if (!Number.isSafeInteger(callId)) break
        const parsed = typeof url === 'string' && url.length <= 2048 ? URL.parse(url) : null
        const validUrl =
          parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            ? parsed.href
            : null
        const run = this.deps.resolveSystemProxy
        void (
          run && validUrl ? run(validUrl).catch(() => null) : Promise.resolve<string | null>(null)
        ).then((proxy) => this.host.post({ type: 'proxy-result', callId, proxy }))
        break
      }
      case 'host:protocol-bridge': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.ensureProtocolBridge
        if (!run) {
          this.host.post({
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
        void run((percent) => this.host.post({ type: 'protocol-bridge-progress', callId, percent }))
          .then(
            (binary) => ({ path: binary, error: null }),
            (error: unknown) => ({ path: null, error: protocolBridgeFailure(error) }),
          )
          .then((answer) => this.host.post({ type: 'protocol-bridge-result', callId, ...answer }))
        break
      }
      case 'host:mcp-install': {
        const { callId, entries } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.installMcp
        void (run ? run(entries) : Promise.resolve('This build cannot import MCP servers.')).then(
          (error) => this.host.post({ type: 'mcp-install-result', callId, error }),
        )
        break
      }
      case 'host:mcp-backup-key': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.mcpBackupKey
        void (run ? run() : Promise.resolve('This build keeps no backup key.')).then((error) =>
          this.host.post({ type: 'mcp-backup-key-result', callId, error }),
        )
        break
      }
      case 'host:plugin-secret': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.pluginSecret
        void (
          run
            ? run(message.pluginId, message.key, message.value)
            : Promise.resolve('This build keeps no secrets for plugins.')
        ).then((error) => this.host.post({ type: 'plugin-secret-result', callId, error }))
        break
      }
      case 'host:bot-webhook-secret': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.botWebhookSecret
        void (
          run
            ? run(message.entryId, message.value)
            : Promise.resolve('This build keeps no secrets for webhook entries.')
        ).then((error) => this.host.post({ type: 'bot-webhook-secret-result', callId, error }))
        break
      }
      case 'host:bot-channel-secret': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.botChannelSecret
        void (
          run
            ? run(message.connectionId, message.values)
            : Promise.resolve('This build keeps no credentials for Bot channels.')
        ).then((error) => this.host.post({ type: 'bot-channel-secret-result', callId, error }))
        break
      }
      case 'host:provider-key': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.providerKey
        void (
          run
            ? run(message.providerId, message.value, message.addresses)
            : Promise.resolve('This build keeps no API keys for model providers.')
        ).then((error) => this.host.post({ type: 'provider-key-result', callId, error }))
        break
      }
      case 'host:settings-call': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.settingsCall
        void Promise.resolve(
          run ? run(message.call) : { error: 'This build keeps no settings for agents.' },
        )
          .catch((error: unknown): SettingsCallAnswer => ({
            error: error instanceof Error ? error.message : String(error),
          }))
          .then((answer) => this.host.post({ type: 'settings-result', callId, answer }))
        break
      }
      case 'host:theme-call': {
        const { callId } = message
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.themeCall
        void (
          run
            ? run(message.call)
            : Promise.resolve<ThemeCallAnswer>({
                error: 'This build keeps no themes for agents.',
              })
        ).then((answer) => this.host.post({ type: 'theme-result', callId, answer }))
        break
      }
      case 'host:market-call': {
        const { callId } = message
        const call = marketCallOf(message.call)
        if (!Number.isSafeInteger(callId)) break
        const run = this.deps.market
        void (
          run && call
            ? run(call)
            : Promise.resolve<MarketCallAnswer>({
                error: {
                  code: 'unavailable',
                  status: null,
                  message: call
                    ? 'This build reaches no Kettu Marketplace.'
                    : 'Not a Marketplace call.',
                },
              })
        ).then((answer) => this.host.post({ type: 'market-result', callId, answer }))
        break
      }
      case 'host:terminal-call': {
        const { callId, call } = message
        if (!Number.isSafeInteger(callId) || typeof call !== 'object' || call === null) break
        const run = this.deps.terminal
        void (
          run
            ? run(call)
            : Promise.resolve<TerminalCallAnswer>({
                error: { code: 'unavailable', message: 'This build has no terminal host.' },
              })
        ).then((answer) => this.host.post({ type: 'terminal-result', callId, answer }))
        break
      }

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
        this.deps.onSyncedDataChanged?.()
        break
      case 'host:sync-changes':
        this.syncedChanges.answered(message.requestId)
        break
      case 'host:projects':
        if (isStringList(message.paths)) this.deps.onProjects(message.paths)
        break
      case 'host:market-oauth':
        this.deps.onMarketOAuth?.(message.serverId, message.state)
        break
      case 'host:ssh-audit':
        if (typeof message.record === 'object' && message.record !== null) {
          this.deps.onSshAudit?.(message.record)
        }
        break
      case 'host:ssh-probe-results':
        if (Array.isArray(message.results)) {
          this.deps.onSshProbeResults?.(message.results)
        }
        break
      case 'host:first-start':
        this.deps.onFirstStart?.(message.harnesses)
        break
      case 'host:agent-used':
        this.deps.onAgentUsed?.(message.agentId)
        break
      case 'host:artifacts-changed':
        this.contents.clear()
        this.deps.onArtifactsChanged?.()
        break
      case 'host:sessions-ended':
        if (isStringList(message.sessionIds)) this.deps.onSessionsEnded(message.sessionIds)
        break
      case 'host:auth-commands':
        if (isStringList(message.commands)) this.deps.onAuthCommands(message.commands)
        break
      case 'host:computer-app-allow':
        if (isComputerApp(message.app)) this.deps.onComputerAppAllowed?.(message.app)
        break
      case 'host:computer-hold':
        this.deps.onComputerHold?.(isComputerHold(message.hold) ? message.hold : null)
        break
      case 'host:computer-frame': {
        const resolve = this.frameRequests.get(message.requestId)
        if (!resolve) break
        this.frameRequests.delete(message.requestId)
        resolve(isComputerFrame(message.frame) ? message.frame : null)
        break
      }
      case 'host:attention':
        this.deps.onAttention(message)
        break
      case 'host:sound':
        if (isNotificationSoundScenario(message.scenario)) this.deps.onSound?.(message.scenario)
        break
      case 'host:badge':
        if (typeof message.count === 'number') this.deps.onBadge(message.count)
        break
      case 'host:waiting':
        if (typeof message.sessions === 'object' && message.sessions !== null) {
          this.deps.onWaiting?.(message.sessions)
        }
        break
      case 'host:live-activity':
        if (typeof message.activity === 'object' && message.activity !== null) {
          this.deps.onLiveActivity?.(message.activity)
        }
        break
      case 'host:seen':
        if (typeof message.sessionId === 'string') this.deps.onSeen?.(message.sessionId)
        break
      case 'host:busy-changed':
        if (isCount(message.running) && isCount(message.waiting)) {
          this.deps.onBusy({ running: message.running, waiting: message.waiting })
        }
        break
      case 'host:routines-working':
        if (typeof message.working === 'boolean') this.deps.onRoutinesWorking(message.working)
        break
      case 'host:bot-work-working':
        if (typeof message.working === 'boolean') this.deps.onBotWorkWorking(message.working)
        break
      case 'host:busy': {
        const resolve = this.busyRequests.get(message.requestId)
        if (!resolve) break
        this.busyRequests.delete(message.requestId)
        resolve({
          ok: true,
          items: Array.isArray(message.sessions) ? message.sessions.filter(isBusySession) : [],
        })
        break
      }
      case 'host:update-resume': {
        const resolve = this.updateResumeRequests.get(message.requestId)
        if (!resolve) break
        this.updateResumeRequests.delete(message.requestId)
        resolve(
          Array.isArray(message.sessions) ? message.sessions.filter(isUpdateResumeSession) : [],
        )
        break
      }
      case 'host:sync-snapshot': {
        const resolve = this.syncSnapshotRequests.get(message.requestId)
        if (!resolve) break
        this.syncSnapshotRequests.delete(message.requestId)
        if (message.error) {
          log.warn(`Agent host failed to read config sync snapshot: ${message.error}`)
        }
        resolve(message.snapshot ?? null)
        break
      }
      case 'host:sync-apply': {
        const resolve = this.syncApplyRequests.get(message.requestId)
        if (!resolve) break
        this.syncApplyRequests.delete(message.requestId)
        if (message.error) {
          log.warn(`Agent host failed to apply config sync changes: ${message.error}`)
        }
        resolve(message.result ?? null)
        break
      }
      case 'host:storage-rebuild-search':
        this.rebuildSearchRequests.answer(message.requestId, message.ok, message.error)
        break
      case 'host:prepare-agent-remove':
        this.prepareAgentRemoveRequests.answer(message.requestId, message.ok, message.error)
        break
      case 'host:granted':
        this.grants.answered(message.requestId)
        break
      case 'host:report': {
        const resolve = this.reportRequests.get(message.requestId)
        if (!resolve) break
        this.reportRequests.delete(message.requestId)
        resolve(reportBuildResult(message.result))
        break
      }
      case 'host:artifact-content': {
        const resolve = this.contentRequests.get(message.requestId)
        if (!resolve) break
        this.contentRequests.delete(message.requestId)
        resolve(isContentResult(message.result) ? message.result : { kind: 'failed' })
        break
      }
      case 'host:artifact-list': {
        const resolve = this.listRequests.get(message.requestId)
        if (!resolve) break
        this.listRequests.delete(message.requestId)
        resolve(listedArtifacts(message.result))
        break
      }
      case 'host:artifact-export': {
        const resolve = this.exportRequests.get(message.requestId)
        if (!resolve) break
        this.exportRequests.delete(message.requestId)
        resolve(isExportResult(message.result) ? message.result : failedExport())
        break
      }
      case 'host:artifact-embedded-diagrams': {
        const resolve = this.embeddedDiagramsRequests.get(message.requestId)
        if (!resolve) break
        this.embeddedDiagramsRequests.delete(message.requestId)
        resolve(
          isEmbeddedDiagramsResult(message.result) ? message.result : failedEmbeddedDiagrams(),
        )
        break
      }
      case 'host:artifact-import': {
        const resolve = this.importRequests.get(message.requestId)
        if (!resolve) break
        this.importRequests.delete(message.requestId)
        resolve(isImportAnswer(message.result) ? message.result : UNAVAILABLE)
        break
      }
      case 'host:artifact-runtime-answer': {
        const deliver = this.runtimeRequests.get(message.requestId)
        if (!deliver) break
        if (isRuntimeAnswer(message.answer)) deliver(message.answer)
        else {
          log.warn('The host answered a page with something that is not an answer')
          deliver(errorAnswer({ v: 1, id: '' }, 'failed', 'Kettu could not answer.'))
        }
        break
      }
      case 'host:media-grant':
        if (isMediaGrant(message.grant)) this.deps.onMediaGrant(message.grant)
        break
      case 'host:project-moves':
        if (isProjectMoves(message.moves)) this.deps.onProjectMoves(message.moves)
        break
      case 'host:media-revoke':
        if (message.sessionId === null || typeof message.sessionId === 'string') {
          this.deps.onMediaRevoke(message.sessionId)
        }
        break
      case 'host:browser-origin-decide': {
        const { sessionId, requestId, decision } = message
        if (
          typeof sessionId === 'string' &&
          Number.isSafeInteger(requestId) &&
          isOriginDecision(decision)
        ) {
          this.deps.onOriginDecided?.(sessionId, requestId, decision)
        }
        break
      }
      case 'host:device-leases-reconciled': {
        const resolve = this.deviceLeaseReconcileRequests.get(message.requestId)
        if (!resolve) break
        resolve(isStringList(message.endedSessionIds) ? message.endedSessionIds : [])
        break
      }
      case 'host:device-turn-ended':
        if (typeof message.sessionId === 'string') this.deps.onDeviceTurnEnded?.(message.sessionId)
        break
      case 'host:terminal-turn-ended':
        if (typeof message.sessionId === 'string') {
          this.deps.onTerminalTurnEnded?.(message.sessionId)
        }
        break
      case 'host:browser-turn-ended':
        if (typeof message.sessionId === 'string') this.deps.onBrowserTurnEnded?.(message.sessionId)
        break
      case 'host:browser-ask-answer':
        if (typeof message.sessionId === 'string' && isControlOutcome(message.outcome)) {
          this.deps.onBrowserAskAnswer?.(message.sessionId, message.outcome)
        }
        break
      case 'host:service-port': {
        const validPort = (value: unknown): number | null =>
          typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value < 65_536
            ? value
            : null
        this.deps.onServicePort?.(
          validPort(message.port),
          message.externalPort === undefined ? undefined : validPort(message.externalPort),
        )
        break
      }
      case 'host:external-mcp-status':
        break
      default:
        log.warn(`Ignored unknown message "${(message as { type: string }).type}"`)
    }
  }

  /** Runs a call on the session's page and posts its answer; a page that fails says why. */
  private browserCall(message: Extract<HostToMain, { type: 'host:browser-call' }>): void {
    const {
      callId,
      sessionId,
      tool,
      args,
      projectPath,
      allowTab,
      allowTarget,
      allowUpload,
      isolated,
      strictOrigins,
    } = message
    if (
      !Number.isSafeInteger(callId) ||
      typeof sessionId !== 'string' ||
      typeof tool !== 'string' ||
      typeof args !== 'object' ||
      args === null
    ) {
      return
    }
    const run = this.deps.browser
    const answer: Promise<BrowserCallAnswer> = run
      ? run({
          callId,
          sessionId,
          tool: tool as BrowserCallRequest['tool'],
          args,
          projectPath: typeof projectPath === 'string' ? projectPath : '',
          ...(typeof allowTab === 'string' ? { allowTab } : {}),
          ...(typeof allowTarget === 'string' ? { allowTarget } : {}),
          ...(typeof allowUpload === 'string' ? { allowUpload } : {}),
          ...(isolated === true ? { isolated: true } : {}),
          ...(typeof strictOrigins === 'boolean' ? { strictOrigins } : {}),
        })
      : Promise.resolve({
          error: { code: 'no_page', message: 'This build drives no browser.' },
        })
    void answer.then(
      (result) => {
        this.host.post(
          'result' in result
            ? { type: 'browser-result', callId, result: result.result }
            : { type: 'browser-result', callId, error: result.error },
        )
        return undefined
      },
      (error: unknown) => {
        log.warn(`Could not run browser call ${tool}: ${(error as Error).message}`)
        this.host.post({
          type: 'browser-result',
          callId,
          error: { code: 'invalid', message: (error as Error).message },
        })
      },
    )
  }

  /** Whether local Bots currently need remote host/session events forwarded to agent-host. */
  get wantsBotRemoteEvents(): boolean {
    return this.botRemoteEventsNeeded
  }

  /** AgentHost 当前是否需要主进程转发通用跨机主机/会话事件。 */
  get wantsHostBridgeEvents(): boolean {
    return this.hostBridgeEventsNeeded
  }

  /** Pushes remote host lifecycle, project, and session updates into local agent-host. */
  pushBotRemoteEvent(event: BotRemoteEvent): void {
    // Always deliver rename/project updates so BotManager invalidates remoteTargetsCache.
    const always = event.kind === 'host_renamed' || event.kind === 'projects_changed'
    if (!this.botRemoteEventsNeeded && !always) return
    this.host.post({ type: 'host:bot-remote-event', event })
  }

  /** 向本地 AgentHost 推送通用跨机主机上下线和远端会话状态更新。 */
  pushHostBridgeEvent(event: HostBridgeEvent): void {
    if (!this.hostBridgeEventsNeeded) return
    this.host.post({ type: 'host:bridge-event', event })
  }

  private exited(clean: boolean): void {
    this.botRemoteEventsNeeded = false
    this.hostBridgeEventsNeeded = false
    // The plugins it woke are gone with it; its next process asks again.
    this.deps.pluginHost?.(false)
    for (const resolve of this.busyRequests.values()) {
      resolve({ ok: false, reason: 'unavailable' })
    }
    this.busyRequests.clear()
    for (const resolve of this.deviceLeaseReconcileRequests.values()) resolve(null)
    this.deviceLeaseReconcileRequests.clear()
    for (const resolve of this.updateResumeRequests.values()) resolve([])
    this.updateResumeRequests.clear()
    for (const resolve of this.syncSnapshotRequests.values()) resolve(null)
    this.syncSnapshotRequests.clear()
    this.syncedChanges.end()
    for (const resolve of this.syncApplyRequests.values()) resolve(null)
    this.syncApplyRequests.clear()
    for (const resolve of this.syncBackendRequests.values()) {
      resolve({
        ok: false,
        code: 'unavailable',
        message: 'The agent host stopped before answering',
      })
    }
    this.syncBackendRequests.clear()
    this.rebuildSearchRequests.failAll('The agent host stopped before answering')
    this.prepareAgentRemoveRequests.failAll('The agent host stopped before answering')
    const hadPluginState =
      this.pluginSyncBackends.length > 0 || Object.keys(this.pluginPermissions).length > 0
    this.pluginSyncBackends = []
    this.pluginPermissions = {}
    this.pluginTitles = {}
    if (hadPluginState) this.deps.onPluginStateChanged?.()
    this.grants.failAll()
    for (const resolve of this.contentRequests.values()) resolve({ kind: 'failed' })
    this.contentRequests.clear()
    this.contents.clear()
    for (const resolve of this.importRequests.values()) resolve(UNAVAILABLE)
    this.importRequests.clear()
    for (const resolve of this.exportRequests.values()) resolve(failedExport())
    this.exportRequests.clear()
    for (const resolve of this.embeddedDiagramsRequests.values()) resolve(failedEmbeddedDiagrams())
    this.embeddedDiagramsRequests.clear()
    for (const resolve of this.listRequests.values()) resolve(null)
    this.listRequests.clear()
    for (const deliver of [...this.runtimeRequests.values()]) {
      deliver(errorAnswer({ v: 1, id: '' }, 'failed', 'Kettu stopped before it answered.'))
    }
    this.runtimeRequests.clear()
    this.deps.onMediaRevoke(null)
    this.deps.onServicePort?.(null, null)
    this.deps.onRoutinesWorking(false)
    this.deps.onBotWorkWorking(false)
    this.deps.onBadge(0)
    this.deps.onBusy({ running: 0, waiting: 0 })
    for (const resolve of this.frameRequests.values()) resolve(null)
    this.frameRequests.clear()
    this.deps.onComputerHold?.(null)
    this.pluginSystem?.hostStopped()
    this.deps.onDown?.()
    const roots = this.agentProcesses
    this.agentProcesses = []
    // After a clean stop the host has stopped every agent itself, or left it in its own record.
    if (clean || roots.length === 0) return
    log.warn(`Stopping ${roots.length} agent process tree(s) left by the host`)
    // They ran until the host died a moment ago.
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
