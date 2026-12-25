import { randomUUID } from 'node:crypto'
import { homedir, networkInterfaces } from 'node:os'
import { basename, isAbsolute, join, posix, win32 } from 'node:path'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  shell,
  type WebContents,
} from 'electron'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import type { Platform } from '@shared/platform'
import { windowContent, type WindowContent } from '@shared/window-content'
import { normalizeWindowsUrlPathname } from '@shared/windows-path'
import { addressKey, parseDirectAddress } from '@shared/remote/address'
import { DEVICE_ID } from '@shared/remote/device'
import {
  accountComputers,
  attachClientKinds,
  parsePairGroup,
  type DiscoveredHosts,
} from '@shared/remote/discovery'
import {
  isHostRelayRoute,
  isHostStartupMode,
  isSshIdleTimeoutMinutes,
  MAX_HOST_ADDRESSES,
  normalizeHostDisplayName,
  parseIdentityFile,
  parseSshAddress,
  parseWslDistroName,
  type HostPairStart,
  type HostRelayRoute,
  type HostsStatus,
  type SshManageAction,
  type SshManageResult,
  type WslManageAction,
  type WslManageResult,
} from '@shared/remote/hosts'
import { parsePairingLink } from '@shared/remote/pairing'
import {
  createShortPairingCode,
  redeemShortPairingCode,
  revokeShortPairingCode,
  type ShortPairingFetch,
} from '@shared/remote/short-pairing'
import { isOwnRelayId, isRelayHostId } from '@shared/remote/relay'
import {
  parseAddOwnRelayInput,
  parseOwnRelayInput,
  parseRelayModeInput,
  parseRelayOrderInput,
  parseUpdateOwnRelayInput,
} from './own-relay'
import type { DirectAddress } from '@shared/remote/protocol'
import type { RemoteStatus } from '@shared/remote/status'
import type { HostInboxStatus } from '@shared/remote/inbox'
import type { UserForwardsStatus } from '@shared/remote/user-forwards'
import {
  BROWSER_DIALOG_LIMITS,
  BROWSER_FIND_TEXT_MAX_CHARS,
  DRAFT_BROWSER_SESSION_MAX_CHARS,
  isBrowserDevToolsMode,
  isDraftBrowserSession,
  PANE_PAGE_SIZE_MODES,
  SESSION_BROWSER_ENGINES,
  type BrowserBounds,
  type BrowserDevToolsMode,
  type BrowserFindOptions,
  type BrowserOpenLinkResult,
  type BrowserOriginDecision,
  type PanePageSizeMode,
  type SessionBrowserEngine,
} from '@shared/browser'
import {
  isBrowserExtensionDownloadTarget,
  normalizeExtensionVersion,
  type BrowserExtensionDownloadTarget,
} from '@shared/browser-extension-updates'
import { isAgentId, isRetiredHarness } from '@shared/agents'
import { isControlOutcome, type ControlAgent } from '@shared/control'
import {
  isNotificationSoundPreset,
  isNotificationSoundScenario,
  type NotificationSoundPreset,
  type NotificationSoundScenario,
} from '@shared/notification-sounds'
import { effectiveDesktopCloudEnabled, isAgentColor } from '@shared/settings'
import type {
  AppInfo,
  DiscoveredPairOptions,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcSendContract,
  PageRect,
  PowerState,
  ReportPrepareResult,
  UnsavedFile,
} from '@shared/ipc'
import { settingsPatchForLog } from '@shared/log/report-bundle'
import { THEME_ID, type ThemesState } from '@shared/themes'
import {
  isReleaseHighlightLang,
  isReleaseHighlightTheme,
  type ReleaseHighlightRequestOptions,
  type ReleaseNotesRangeRequestOptions,
  type ReleaseNotesRequestOptions,
} from '@shared/updates'
import { parseReportRequest, type PreparedReport } from '@shared/report'
import { isHarnessId, type HarnessId } from '@shared/thread'
import { isTraySwitch, isTraySwitchAction, isTrayTarget, isTrayWidgetList } from '@shared/tray'
import { parseCleanableCategories } from '@shared/storage-cleanup'
import type { Account } from './account'
import type { AgentFolders } from './agent-folders'
import type { AgentHost } from './agent-host'
import { grantClipboardFiles, grantPaths } from './attachments'
import type { Artifacts } from './artifacts'
import type { GenUiFrames } from './genui/frames'
import type { Avatars } from './avatars'
import { ReportError, type Reports } from './report'
import type { BrowserViews } from './browser/views'
import type { ExternalBrowserManager } from './browser/external'
import type { SiteIcons } from './browser/site-icons'
import { originOf } from './browser/origins'
import type { SignIns } from './browser/signins/service'
import { offerUrl, signInChoice, signInRequest, signInSite } from './browser/signins/validate'
import type { AreaCapture } from './area-capture'
import { flushAppIconSync, getMacBundleIconStatus } from './app-icon'
import { defaultBrowser } from './default-browser'
import { readMacDockIconStatus } from './mac-dock-status'
import { debugStatus, isDebugRun, prepareRelaunch } from './debug-mode'
import { Editors } from './editors'
import { sendEvent } from './events'
import {
  deviceIdArg,
  deviceName,
  foundProgram,
  pairingCode,
  runnableProgram,
  type AdminStorage,
} from './host-admin'
import { t } from './i18n'
import { applyLoginItemChange, loginItemStatus } from './login-item'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { parseActionBatch } from './action-records'
import { clearVerboseRecords } from './app-log'
import { registerCrashIpc } from './crash-ipc'
import { registerGitMenuIpc } from './git-menu'
import type { MediaGrants } from './media'
import { copyImage, openExternalMedia, revealMedia, saveMediaAs } from './media-actions'
import { requestQuitByShortcut } from './menu'
import type { IslandBridge } from './island/bridge'
import { registerNativePluginIpc, type NativePluginIpcHost } from './native-plugins/ipc'
import { registerConfigSyncIpc, type ConfigSyncIpcHost } from './sync/ipc'
import { registerCaretIpc } from './caret-ipc'
import { registerUnreadFilesIpc } from './unread-files-ipc'
import { notifyTest, previewNotificationSound } from './notifications'
import { locateOutsideItem, openLocalFile, showLocalItem } from './open-file'
import { registerQuitConfirmationIpc, type QuitFlow } from './quit'
import type { HostMedia } from './host-media'
import type { HostSessions } from './host-sessions'
import {
  assertSafeScratchSettingsOnDisk,
  mergeSettings,
  validateSettingsPatch,
} from './settings-schema'
import { parseScreenHandover, screenHostId } from '@shared/screen-window'
import { registerPageClipboardIpc } from './remote-desktop/clipboard'
import type { ScreenWindows } from './remote-desktop/screen-windows'
import type { HostPairingListener, RemoteHost } from './remote-host'
import { listenChoices } from '../remote-host/addresses'
import type { RemoteOffers } from './remote-offer'
import { isRendererUrl, rendererPage } from './renderer'
import type { TrayHostAgentsFeed } from './tray-host-agents'
import { limitKeys } from './tray-limit-reads'
import type { TrayPanel } from './tray-panel'
import { readPanelComponents } from './tray-themes'
import type { SettingsStore } from './settings'
import type { Sharing } from './sharing'
import { listSshConfigHosts } from './ssh-config'
import { listWslDistros } from './wsl-distros'
import { inspectLocalSshKeyFile, resolveSshKeyDialogDefaultPath } from './ssh-key-file'
import type { SshAuditLog } from './ssh-audit'
import type { SshVault } from './ssh-vault'
import type {
  SshAuditQuery,
  SshBatchImportOptions,
  SshBulkUpdatePatch,
  SshCredentialUpsertInput,
  SshImportCandidate,
  SshServerUpsertInput,
  SshTrustHostKeyEntry,
} from '@shared/ssh-vault'
import {
  isGlobalShortcutId,
  type GlobalShortcutId,
  type GlobalShortcutStatus,
} from '@shared/shortcuts'
import type { MarketKeys } from './market-keys'
import { registerComputerIpc } from './computer-ipc'
import {
  fullDiskAccessStatus,
  openFullDiskAccessSettings,
  recoveryForFailedStart,
  startKettuAppDrag,
} from './file-access'
import { framesSettled, isRevoked } from './subframes'
import { systemNameForRun } from './system-name'
import type { TerminalHost } from './terminal-host'
import { saveCapture } from './device-captures'
import type { DeviceHost } from './device-host'
import type {
  ThemePackageExportOptions,
  ThemeTweakAssetCategory,
  ThemeTweakSaveInput,
} from '@shared/theme-tweaks'
import {
  exportThemeFile,
  exportThemePackage,
  installThemeFile,
  installThemeFolder,
  pickThemeTweakAsset,
  revealThemeFile,
} from './theme-dialogs'
import { exportConversationFile } from './conversation-export'
import { PageOwners } from './page-cleanup'
import { exportPluginFile } from './plugin-export'
import { exportUsageFile } from './usage-export'
import { exportBotFile, saveBotWorkspaceFile } from './bot-export'
import type { ThemeStore } from './themes'
import type { BetaVerificationService } from './beta-verification'
import type { BrowserExtensionUpdater } from './browser/extension-updates'
import type { Updater } from './updater'
import {
  isComputerOverlay,
  isDevToolsContents,
  isOverlay,
  isPanel,
  isScreenContents,
  reloadMainWindow,
  syncWindowColorMode,
} from './window'
import { userAtWindow } from './presence'

const log = createLogger('ipc')
const actionLog = createLogger('action')

export interface IpcDeps {
  settings: SettingsStore
  account: Account
  accountBase: string
  accountFetch: ShortPairingFetch
  agentFolders: AgentFolders
  themes: ThemeStore
  allowedThemeIds(): ReadonlySet<string>
  enterThemeSafeMode(): ThemesState
  exitThemeSafeMode(keepBuiltin: boolean): ThemesState
  powerState(): PowerState
  avatars: Avatars
  agentHost: AgentHost
  terminalHost: TerminalHost
  deviceHost: DeviceHost
  connectRemoteDesktop(sender: WebContents): void
  screenWindows: ScreenWindows
  artifacts: Artifacts
  genUiFrames: GenUiFrames
  browserViews: BrowserViews
  externalBrowser: ExternalBrowserManager
  onLocalBrowserBound?(sessionId: string): void
  browserExtensionUpdater: BrowserExtensionUpdater
  siteIcons: SiteIcons
  mediaGrants: MediaGrants
  sharing: Sharing
  marketKeys: MarketKeys
  sshVault: SshVault
  sshAudit: SshAuditLog
  remoteHost: RemoteHost
  remoteOffers: RemoteOffers
  hostSessions: HostSessions
  hostMedia: HostMedia
  remoteStatus(): RemoteStatus
  /** 查询本机受控回环端口转发活跃状态。 */
  userForwardsStatus(): UserForwardsStatus
  /** 断开本机全部活跃的受控回环端口转发隧道。 */
  disconnectAllUserForwards(): UserForwardsStatus
  /** 查询本机流式文件收件箱状态与可用磁盘空间。 */
  inboxStatus(): Promise<HostInboxStatus>
  /** 打开系统目录选择对话框修改本机文件收件箱目录。 */
  chooseInboxDir(window: BrowserWindow | null): Promise<HostInboxStatus | null>
  /** 在系统文件管理器中打开当前本机文件收件箱目录。 */
  openInboxDir(): Promise<void>
  /** 配置 E2EE 云同步主进程编排服务。 */
  configSync: ConfigSyncIpcHost
  /** Settings › Hosts; it reads the computer's model the first time, then says it changed. */
  hostsStatus(): HostsStatus
  /** The computer's model, read once per run. */
  computerModel(): Promise<string>
  updater: Updater
  betaVerification: BetaVerificationService
  quit: QuitFlow
  reports: Reports
  storage: AdminStorage
  island: Pick<IslandBridge, 'state' | 'retry'>
  nativePlugins: NativePluginIpcHost
  globalShortcuts: Record<
    GlobalShortcutId,
    { status(): GlobalShortcutStatus; retry(): GlobalShortcutStatus }
  >
  areaCapture: Pick<AreaCapture, 'start' | 'take'>
  onPageVisibility?: (windowId: number, hidden: boolean) => void
  onWindowContent?: (contents: WebContents, content: WindowContent) => void
  /** 远程访问页点击重试中继时同步清除账号刷新冷却并触发中继凭证重刷。 */
  onRetryRelay?: () => void
}

interface Caller {
  window: BrowserWindow | null
  event: IpcMainInvokeEvent | IpcMainEvent
}

/**
 * Only the app's own pages, in its own windows and with no frame the frame guard refused, may call
 * main.
 */
export function isTrusted(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frame = event.senderFrame
  return (
    frame !== null &&
    frame === event.sender.mainFrame &&
    !isOverlay(event.sender) &&
    !isComputerOverlay(event.sender) &&
    isRendererUrl(frame.url) &&
    !isRevoked(event.sender) &&
    BrowserWindow.fromWebContents(event.sender) !== null
  )
}

/**
 * Whether `event` comes from an app main window's own main frame on the index page, even while
 * subframe revocation refuses normal IPC. Reloading the caller's own window exposes no data and
 * lets `did-navigate` restore trust cleanly once a fresh document commits.
 */
export function canReloadWindow(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  const frame = event.senderFrame
  if (frame === null || frame !== event.sender.mainFrame) return false
  if (
    isOverlay(event.sender) ||
    isComputerOverlay(event.sender) ||
    isDevToolsContents(event.sender)
  ) {
    return false
  }
  if (!isRendererUrl(frame.url) || rendererPage(frame.url) !== 'index') return false
  const window = BrowserWindow.fromWebContents(event.sender)
  if (
    window === null ||
    (typeof window.isDestroyed === 'function' && window.isDestroyed()) ||
    isPanel(event.sender)
  ) {
    return false
  }
  return liveContents(window) === event.sender
}

/**
 * Registers the narrow zero-argument `app:reload-window` recovery trigger. It bypasses subframe
 * revocation and pending-frame holds so a revoked or stalled main window can always reload itself.
 */
export function registerWindowReloadIpc(reloadWindow: (window: BrowserWindow) => void): void {
  ipcMain.on('app:reload-window', (event, ...args: unknown[]) => {
    if (args.length !== 0 || !canReloadWindow(event)) {
      log.warn('Rejected "app:reload-window" message from untrusted sender')
      return
    }
    const window = BrowserWindow.fromWebContents(event.sender)
    if (!window) return
    log.info(`Reloading window ${window.id} at renderer request`)
    reloadWindow(window)
  })
}

/**
 * Runs `run` with `isTrusted`, at once, or while a frame of the page is pending, once every frame
 * has committed. Held calls and messages start in the order they came, before any that come after.
 */
export function whenSettled<T>(
  event: IpcMainInvokeEvent | IpcMainEvent,
  run: (trusted: boolean) => T,
): T | Promise<T> {
  const settling = framesSettled(event.sender)
  return settling ? settling.then<T>(() => run(isTrusted(event))) : run(isTrusted(event))
}

/** The most of a failed start's error that is searched for blocked paths. */
const START_ERROR_LIMIT = 16_384

// What the menu bar panel's page may call: the reads it shares with the window, its host port and
// its own calls. Its preload exposes no other, and main refuses the rest from it all the same.
const PANEL_CHANNELS = new Set<string>([
  'settings:get',
  'themes:get',
  'themes:read-components',
  'remote:status',
  'island:status',
  'agent-host:connect',
  'agent-host:restart',
  'tray:open',
  'tray:restart',
  'tray:quit',
  'tray:hide',
  'tray:resize',
  'tray:switch',
  'tray:save-widgets',
  'tray:limits-due',
  'tray:host-agents',
])

// What the page of a window that shows a computer's screen may call: the look and the language, the
// connection to a computer, and its own window.
const SCREEN_CHANNELS = new Set<string>([
  'settings:get',
  'themes:get',
  'themes:read-css',
  'themes:read-components',
  'remote-desktop:open-viewer',
  'remote-desktop:read-clipboard',
  'remote-desktop:write-clipboard',
  'screen-window:target',
  'screen-window:taken',
  'screen-window:give-back',
  'screen-window:close-own',
])

/** The panel is told by its window, since a page can change its URL with history.pushState. */
const fromPanel = (event: IpcMainInvokeEvent | IpcMainEvent): boolean =>
  isPanel(event.sender) || rendererPage(event.senderFrame?.url) === 'tray'

/** Whether the sender may use `channel`: any for the window's page, the panel's few for its own. */
export function mayUse(event: IpcMainInvokeEvent | IpcMainEvent, channel: string): boolean {
  // The overlays' pages talk only to their own channels, which each checks itself.
  const page = rendererPage(event.senderFrame?.url)
  if (
    isOverlay(event.sender) ||
    isComputerOverlay(event.sender) ||
    isDevToolsContents(event.sender)
  )
    return false
  if (page === 'overlay' || page === 'computer-overlay') return false
  if (isScreenContents(event.sender) || page === 'screen') return SCREEN_CHANNELS.has(channel)
  return !fromPanel(event) || PANEL_CHANNELS.has(channel)
}

function handle<C extends IpcInvokeChannel>(
  channel: C,
  arity: number,
  handler: (caller: Caller, ...args: unknown[]) => IpcInvokeResult<C> | Promise<IpcInvokeResult<C>>,
): void {
  ipcMain.handle(channel, async (event, ...args: unknown[]) =>
    whenSettled(event, (trusted) => {
      if (!trusted || !mayUse(event, channel)) {
        throw new Error(`Rejected "${channel}" call from untrusted sender`)
      }
      if (args.length !== arity) {
        throw new Error(`"${channel}" takes ${arity} argument(s), got ${args.length}`)
      }
      log.debug(channel)
      return handler({ window: BrowserWindow.fromWebContents(event.sender), event }, ...args)
    }),
  )
}

function on<C extends keyof IpcSendContract>(
  channel: C,
  handler: (event: IpcMainEvent, ...args: unknown[]) => void,
): void {
  ipcMain.on(channel, (event, ...args: unknown[]) => {
    void whenSettled(event, (trusted) => {
      if (trusted && mayUse(event, channel)) handler(event, ...args)
      else log.warn(`Rejected "${channel}" message from untrusted sender`)
    })
  })
}

function harnessId(value: unknown): HarnessId {
  if (!isHarnessId(value) || isRetiredHarness(value))
    throw new Error(`Unknown harness "${String(value)}"`)
  return value
}

function releaseHighlightOptions(value: unknown): ReleaseHighlightRequestOptions {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Release highlight options must be an object')
  }
  const record = value as { lang?: unknown; theme?: unknown; revalidate?: unknown }
  if (!isReleaseHighlightLang(record.lang)) {
    throw new Error('Release highlight "lang" must be "zh" or "en"')
  }
  if (!isReleaseHighlightTheme(record.theme)) {
    throw new Error('Release highlight "theme" must be "light" or "dark"')
  }
  if (record.revalidate !== undefined && typeof record.revalidate !== 'boolean') {
    throw new Error('Release highlight "revalidate" must be a boolean')
  }
  return {
    lang: record.lang,
    theme: record.theme,
    ...(record.revalidate ? { revalidate: true } : {}),
  }
}

function releaseNotesOptions(value: unknown): ReleaseNotesRequestOptions | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Release notes options must be an object')
  }
  const revalidate = (value as { revalidate?: unknown }).revalidate
  if (revalidate !== undefined && typeof revalidate !== 'boolean') {
    throw new Error('Release notes "revalidate" must be a boolean')
  }
  return revalidate ? { revalidate: true } : undefined
}

function releaseNotesRangeOptions(value: unknown): ReleaseNotesRangeRequestOptions | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Release notes range options must be an object')
  }
  const record = value as { revalidate?: unknown; fromVersion?: unknown; limit?: unknown }
  if (record.revalidate !== undefined && typeof record.revalidate !== 'boolean') {
    throw new Error('Release notes "revalidate" must be a boolean')
  }
  if (
    record.fromVersion !== undefined &&
    record.fromVersion !== null &&
    typeof record.fromVersion !== 'string'
  ) {
    throw new Error('Release notes "fromVersion" must be a string or null')
  }
  if (
    record.limit !== undefined &&
    (typeof record.limit !== 'number' || !Number.isFinite(record.limit) || record.limit <= 0)
  ) {
    throw new Error('Release notes "limit" must be a positive number')
  }
  return {
    ...(record.revalidate ? { revalidate: true } : {}),
    ...(record.fromVersion !== undefined ? { fromVersion: record.fromVersion } : {}),
    ...(record.limit !== undefined ? { limit: record.limit } : {}),
  }
}

const SESSION_ID_MAX_CHARS = 256
const URL_MAX_CHARS = 8_192
const BOUNDS_MAX = 100_000

/** Whether `value` is a valid browser context id (persisted session id or draft browser key). */
export function isValidBrowserSessionId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false
  const max = isDraftBrowserSession(value) ? DRAFT_BROWSER_SESSION_MAX_CHARS : SESSION_ID_MAX_CHARS
  return value.length <= max
}

/** A session a browser call is for: untrusted input from the renderer. */
function sessionId(value: unknown): string {
  if (!isValidBrowserSessionId(value)) {
    throw new Error(`A session id must be a string of 1 to ${SESSION_ID_MAX_CHARS} characters`)
  }
  return value
}

/** A browser tab's id, as main named it: untrusted input from the renderer. */
export function browserTabId(value: unknown): string {
  if (typeof value !== 'string' || !/^t[0-9]{1,15}$/.test(value)) {
    throw new Error('A browser tab id must be a tab main named')
  }
  return value
}

export function externalTargetId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(value)) {
    throw new Error('An external browser target id must be a valid identifier')
  }
  return value
}

export function externalInstanceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) {
    throw new Error('An external browser instance id must be a valid identifier')
  }
  return value
}

const AGENT_NAME_MAX_CHARS = 200

/** The agent a page's pill names: untrusted input from the renderer. */
function controlAgent(value: unknown): ControlAgent | null {
  if (value === null) return null
  const { id, name, dot } = (value ?? {}) as Record<string, unknown>
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.length > SESSION_ID_MAX_CHARS ||
    !isAgentId(id) ||
    typeof name !== 'string' ||
    name.length > AGENT_NAME_MAX_CHARS ||
    (dot !== null && !isAgentColor(dot))
  ) {
    throw new Error('A page agent must name an agent')
  }
  return { id, name, dot }
}

/** An address the browser may open, and nothing else. */
function browserUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > URL_MAX_CHARS) {
    throw new Error(`A browser URL must be a string of 1 to ${URL_MAX_CHARS} characters`)
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('A browser URL must be absolute')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('A browser URL must be http or https')
  }
  return url.href
}

function browserBounds(value: unknown): BrowserBounds {
  if (typeof value !== 'object' || value === null)
    throw new Error('Browser bounds must be an object')
  const { x, y, width, height, radius } = value as Record<string, unknown>
  const numbers = [x, y, width, height, radius]
  if (
    numbers.some(
      (number) =>
        typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > BOUNDS_MAX,
    )
  ) {
    throw new Error('Browser bounds take five numbers from 0 to 100000')
  }
  return {
    x: Math.round(x as number),
    y: Math.round(y as number),
    width: Math.round(width as number),
    height: Math.round(height as number),
    radius: Math.round(radius as number),
  }
}

/** Validates an in-page search query passed over IPC from the renderer. */
export function browserFindText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > BROWSER_FIND_TEXT_MAX_CHARS ||
    value.includes('\0')
  ) {
    throw new Error(
      `A find query must be a string of at most ${BROWSER_FIND_TEXT_MAX_CHARS} characters`,
    )
  }
  return value
}

/** Validates optional in-page find flags passed over IPC from the renderer. */
export function browserFindOptions(value: unknown): BrowserFindOptions | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Find options must be an object')
  }
  const { forward, findNext, matchCase } = value as Record<string, unknown>
  if (forward !== undefined && typeof forward !== 'boolean') {
    throw new Error('Find option "forward" must be a boolean')
  }
  if (findNext !== undefined && typeof findNext !== 'boolean') {
    throw new Error('Find option "findNext" must be a boolean')
  }
  if (matchCase !== undefined && typeof matchCase !== 'boolean') {
    throw new Error('Find option "matchCase" must be a boolean')
  }
  return {
    ...(forward !== undefined ? { forward } : {}),
    ...(findNext !== undefined ? { findNext } : {}),
    ...(matchCase !== undefined ? { matchCase } : {}),
  }
}

/** Validates a built-in browser DevTools mode passed over IPC from the renderer. */
export function browserDevToolsMode(value: unknown): BrowserDevToolsMode {
  if (!isBrowserDevToolsMode(value)) {
    throw new Error('A DevTools mode must be closed, docked or detached')
  }
  return value
}

/** A rectangle of the caller's page: four finite numbers from 0, at least a pixel in size. */
function pageRect(value: unknown): PageRect {
  if (typeof value !== 'object' || value === null) throw new Error('A rectangle must be an object')
  const { x, y, width, height } = value as Record<string, unknown>
  const numbers = [x, y, width, height]
  if (
    numbers.some(
      (number) =>
        typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > BOUNDS_MAX,
    ) ||
    (width as number) < 1 ||
    (height as number) < 1
  ) {
    throw new Error('A rectangle takes four numbers from 0 to 100000, and a size of at least 1')
  }
  return { x: x as number, y: y as number, width: width as number, height: height as number }
}

const SHOW_ITEM_MAX_CHARS = 4_096

/** An origin Settings lists: scheme, host and port, as it was stored. */
function browserOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > URL_MAX_CHARS) {
    throw new Error(`An origin must be a string of 1 to ${URL_MAX_CHARS} characters`)
  }
  if (originOf(value) !== value) throw new Error('An origin is a scheme, a host and a port')
  return value
}

/** A known host's id: untrusted input from the renderer. */
function hostIdArg(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_ID.test(value)) throw new Error('Not a host id')
  return value
}

/** A local custom display name for a known host, or null to clear back to its hostname. */
function hostDisplayNameArg(value: unknown): string | null {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new Error('"hosts:set-display-name" takes a string or null')
  }
  const trimmed = value.trim()
  if (trimmed === '') return null
  const normalized = normalizeHostDisplayName(trimmed)
  if (!normalized) throw new Error('Invalid host display name')
  return normalized
}

/** The addresses a host is tried at, as the owner edited them: each one once, one at least. */
function hostAddresses(value: unknown): DirectAddress[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_HOST_ADDRESSES) {
    throw new Error(`A host takes 1 to ${MAX_HOST_ADDRESSES} addresses`)
  }
  const addresses = value.map(parseDirectAddress)
  if (addresses.some((address) => address === null)) throw new Error('Not an address')
  const kept = addresses as DirectAddress[]
  if (new Set(kept.map(addressKey)).size !== kept.length) throw new Error('An address is repeated')
  return kept
}

/** Per-host relay route preference, validated at the IPC boundary. */
function hostRelayRouteArg(value: unknown): HostRelayRoute {
  if (!isHostRelayRoute(value)) {
    throw new Error('"hosts:set-relay-route" takes "auto", "own", or "official"')
  }
  return value
}

/** The longest text a pairing link may be: its version, keys and every address it may carry. */
const MAX_PAIRING_LINK = 4096

/** A request id main handed out for a new origin. */
function originRequestId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser origin request id must be a positive integer')
  }
  return value as number
}

/** The user's answer to a new origin, as the pane or the card gives it. */
function originDecision(value: unknown): BrowserOriginDecision {
  if (value !== 'session' && value !== 'project' && value !== 'deny') {
    throw new Error('A browser origin answer must be session, project or deny')
  }
  return value
}

/** Positive integer dialog id issued by main for a pending JavaScript dialog. */
export function browserDialogId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser dialog id must be a positive integer')
  }
  return value as number
}

/** Positive integer id issued by main for a pending TLS certificate error. */
export function browserCertErrorId(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error('A browser certificate error id must be a positive integer')
  }
  return value as number
}

/** Optional prompt text submitted by the user for a `window.prompt()` dialog. */
export function browserDialogPromptText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value !== 'string' || value.length > BROWSER_DIALOG_LIMITS.promptText) {
    throw new Error(
      `A browser dialog prompt must be a string of at most ${BROWSER_DIALOG_LIMITS.promptText} characters`,
    )
  }
  return value
}

/** A path to reveal in the file manager: untrusted input from the renderer. */
export function absolutePath(
  value: unknown,
  platform: Platform = process.platform as Platform,
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > SHOW_ITEM_MAX_CHARS) {
    throw new Error(`A path must be a string of 1 to ${SHOW_ITEM_MAX_CHARS} characters`)
  }
  if (value.includes('\0')) throw new Error('A path must not contain a NUL character')
  const normalized = platform === 'win32' ? normalizeWindowsUrlPathname(value) : value
  if (normalized.length === 0 || normalized.length > SHOW_ITEM_MAX_CHARS) {
    throw new Error(`A path must be a string of 1 to ${SHOW_ITEM_MAX_CHARS} characters`)
  }
  if (normalized.includes('\0')) throw new Error('A path must not contain a NUL character')
  const checkAbsolute = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute
  if (!checkAbsolute(normalized)) throw new Error('A path must be absolute')
  return normalized
}

/** A project's path as the window names it: this computer's, absolute, or another host's. */
function projectPathArg(value: unknown): string {
  if (typeof value === 'string' && /^kettu-host:[0-9a-f]{32}:./.test(value)) {
    if (value.length > SHOW_ITEM_MAX_CHARS || value.includes('\0')) {
      throw new Error('A path must be a string without NUL characters')
    }
    return value
  }
  return absolutePath(value)
}

/** The `text/uri-list` the clipboard holds, as the file manager writes copied files. */
async function clipboardUriList(): Promise<string | null> {
  const [item] = await clipboard.read()
  if (!item?.types.includes('text/uri-list')) return null
  return (await item.getType('text/uri-list')).text()
}

/** Dropped or pasted paths: the renderer passes no more than fit in one message. */
function attachmentPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > ATTACHMENT_LIMIT) {
    throw new Error(`Attachments take a list of at most ${ATTACHMENT_LIMIT} paths`)
  }
  return value.map((item) => absolutePath(item))
}

// A few open files per project, so more than this many is not what the renderer sends.
const UNSAVED_MAX_FILES = 1_000
const UNSAVED_MAX_GUARDS = 100
const UNSAVED_GUARD_NAME_MAX_CHARS = 500

/** The renderer's files with unsaved edits, or null when they are not that shape. */
function unsavedFiles(value: unknown): UnsavedFile[] | null {
  if (!Array.isArray(value) || value.length > UNSAVED_MAX_FILES) return null
  const files: UnsavedFile[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return null
    const { projectPath, path } = item as Record<string, unknown>
    if (typeof projectPath !== 'string' || projectPath.length > SHOW_ITEM_MAX_CHARS) return null
    if (typeof path !== 'string' || path.length > SHOW_ITEM_MAX_CHARS) return null
    files.push({ projectPath, path })
  }
  return files
}

/** The renderer's dirty unsaved-guard editor names, or null when malformed. */
export function unsavedGuardNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > UNSAVED_MAX_GUARDS) return null
  const names: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length > UNSAVED_GUARD_NAME_MAX_CHARS) return null
    names.push(item)
  }
  return names
}

export interface ChooseProgramOptions {
  /** Allow Node.js CLI entry scripts (`.cjs`, `.js`, `.mjs`) and an "All Files" fallback filter on Windows. */
  allowNodeScripts?: boolean
}

const WINDOWS_PROGRAM_EXTENSIONS = ['exe', 'cmd', 'bat', 'com'] as const
const WINDOWS_AGENT_PROGRAM_EXTENSIONS = [
  ...WINDOWS_PROGRAM_EXTENSIONS,
  'cjs',
  'js',
  'mjs',
] as const

/** Builds open-dialog options for picking a runnable program or Node-based agent CLI script. */
export function chooseProgramDialogOptions(
  title: string,
  platform: Platform = process.platform,
  options: ChooseProgramOptions = {},
): Electron.OpenDialogOptions {
  if (platform !== 'win32') {
    return {
      title,
      properties: ['openFile', 'dontAddToRecent'],
    }
  }
  const extensions = options.allowNodeScripts
    ? [...WINDOWS_AGENT_PROGRAM_EXTENSIONS]
    : [...WINDOWS_PROGRAM_EXTENSIONS]
  const filters: Electron.FileFilter[] = [{ name: t('dialogs.programs'), extensions }]
  if (options.allowNodeScripts) {
    filters.push({ name: t('dialogs.allFiles'), extensions: ['*'] })
  }
  return {
    title,
    properties: ['openFile', 'dontAddToRecent'],
    filters,
  }
}

async function chooseProgram(
  window: BrowserWindow | null,
  title: string,
  options: ChooseProgramOptions = {},
): Promise<string | null> {
  const dialogOptions = chooseProgramDialogOptions(title, process.platform, options)
  const result = window
    ? await dialog.showOpenDialog(window, dialogOptions)
    : await dialog.showOpenDialog(dialogOptions)
  const [path] = result.filePaths
  if (result.canceled || !path) return null
  return runnableProgram(path, process.platform, options)
}

/** `app:get-info`, which a device's `host.info` carries too. */
export async function appInfo(): Promise<AppInfo> {
  return {
    name: app.getName(),
    version: app.getVersion(),
    system: await systemNameForRun(),
    userDataPath: app.getPath('userData'),
    logsPath: app.getPath('logs'),
    isPackaged: app.isPackaged,
  }
}

let launchToInteractiveMs: number | null = null

/** How long the first window took to become interactive in this run, once it did. */
export function launchToInteractive(): number | null {
  return launchToInteractiveMs
}

/** A notification sound preset chosen in Settings › Notifications: untrusted input from renderer. */
export function notificationSoundPresetArg(value: unknown): NotificationSoundPreset {
  if (!isNotificationSoundPreset(value)) {
    throw new Error(`Unknown notification sound preset "${String(value)}"`)
  }
  return value
}

/** Optional notification scenario sent with sound previews so theme overrides can be resolved. */
export function optionalNotificationSoundScenarioArg(
  value: unknown,
): NotificationSoundScenario | undefined {
  if (value === null || value === undefined) return undefined
  if (!isNotificationSoundScenario(value)) {
    throw new Error(`Unknown notification sound scenario "${String(value)}"`)
  }
  return value
}

/**
 * Routes a session link open across built-in views, external desktop browsers (Desktop extension
 * or Chrome direct), and the system browser fallback when the external browser is unavailable.
 */
export async function openSessionBrowserLink(
  id: unknown,
  url: unknown,
  deps: {
    browserViews: Pick<BrowserViews, 'isReadOnly' | 'openLink'>
    externalBrowser: Pick<ExternalBrowserManager, 'engineOf' | 'openLink'>
    openExternal?: (targetUrl: string) => Promise<void>
  },
): Promise<BrowserOpenLinkResult> {
  const page = sessionId(id)
  const address = browserUrl(url)
  if (deps.browserViews.isReadOnly(page)) return 'ignored'
  if (deps.externalBrowser.engineOf(page) !== 'builtin') {
    const opened = await deps.externalBrowser.openLink(page, address)
    if (opened) return 'external'
    await (deps.openExternal ?? ((targetUrl) => shell.openExternal(targetUrl)))(address)
    return 'system'
  }
  deps.browserViews.openLink(page, address)
  return 'builtin'
}

/**
 * Opens a managed server's verified SSH config file via `openLocalFile()`.
 * Falls back to revealing the already-verified file only if the OS has no default app
 * bound to extensionless config files; security rejections never trigger `showItemInFolder`.
 */
export async function openSshConfigFile(
  sshVault: Pick<SshVault, 'configFileFor'>,
  serverId?: string,
  deps?: {
    openFile?: typeof openLocalFile
    openPath?: (file: string) => Promise<string>
    showItemInFolder?: (file: string) => void
  },
): Promise<void> {
  const target = await sshVault.configFileFor(serverId)
  const openFile = deps?.openFile ?? openLocalFile
  const openPath = deps?.openPath ?? ((file: string) => shell.openPath(file))
  const showItemInFolder =
    deps?.showItemInFolder ?? ((file: string) => shell.showItemInFolder(file))
  await openFile(target, {
    openPath: async (resolved) => {
      const failure = await openPath(resolved)
      if (failure) showItemInFolder(resolved)
      return ''
    },
  })
}

export function registerIpcHandlers({
  settings,
  account,
  accountBase,
  accountFetch,
  agentFolders,
  themes,
  allowedThemeIds,
  enterThemeSafeMode,
  exitThemeSafeMode,
  powerState,
  avatars,
  agentHost,
  terminalHost,
  deviceHost,
  connectRemoteDesktop,
  screenWindows,
  artifacts,
  genUiFrames,
  browserViews,
  externalBrowser,
  onLocalBrowserBound,
  browserExtensionUpdater,
  siteIcons,
  mediaGrants,
  sharing,
  marketKeys,
  sshVault,
  sshAudit,
  remoteHost,
  remoteOffers,
  hostSessions,
  hostMedia,
  remoteStatus,
  userForwardsStatus,
  disconnectAllUserForwards,
  inboxStatus,
  chooseInboxDir,
  openInboxDir,
  configSync,
  hostsStatus,
  computerModel,
  updater,
  betaVerification,
  quit,
  reports,
  storage,
  island,
  nativePlugins,
  globalShortcuts,
  areaCapture,
  onPageVisibility,
  onWindowContent,
  onRetryRelay,
}: IpcDeps): void {
  handle('app:get-info', 0, () => appInfo())
  handle('app:user-at-window', 0, ({ window }) => window !== null && userAtWindow(window))
  handle('app:default-browser', 0, () => defaultBrowser(app))
  handle('app:dock-icon-status', 0, () => readMacDockIconStatus())
  handle('app:bundle-icon-status', 0, async () => {
    await flushAppIconSync()
    return getMacBundleIconStatus()
  })
  handle('app:capture-rect', 1, async ({ window, event }, value) => {
    const rect = pageRect(value)
    if (!window) return null
    // The page lays out in CSS pixels, which the zoom factor scales into the window's.
    const zoom = event.sender.getZoomFactor()
    const [width, height] = window.getContentSize()
    const x = Math.floor(rect.x * zoom)
    const y = Math.floor(rect.y * zoom)
    const right = Math.min(width, Math.ceil((rect.x + rect.width) * zoom))
    const bottom = Math.min(height, Math.ceil((rect.y + rect.height) * zoom))
    if (right <= x || bottom <= y) return null
    const image = await event.sender.capturePage({ x, y, width: right - x, height: bottom - y })
    if (image.isEmpty()) return null
    return new Uint8Array(image.toPNG({ scaleFactor: Math.max(1, ...image.getScaleFactors()) }))
  })

  handle('app:respond-quit', 2, (_, id, answer) => {
    if (
      !Number.isSafeInteger(id) ||
      (typeof answer !== 'boolean' && answer !== 'background' && answer !== 'when-idle')
    ) {
      throw new Error(
        '"app:respond-quit" takes a request id and a boolean, "background" or "when-idle"',
      )
    }
    quit.respond(id as number, answer)
  })

  handle('app:restart', 0, () => {
    quit.restart(() => prepareRelaunch(isDebugRun()))
  })

  handle('settings:get', 0, () => settings.get())
  handle('settings:update', 1, async (_, patch) => {
    const validated = validateSettingsPatch(patch)
    const merged = mergeSettings(settings.get(), validated)
    await assertSafeScratchSettingsOnDisk(merged, validated, {
      userDataPath: settings.dataPath,
    })
    if (validated.general?.openAtLogin !== undefined) {
      await applyLoginItemChange(validated.general.openAtLogin, settings)
    }
    const next = settings.update(patch)
    actionLog.info('settings.update', { patch: settingsPatchForLog(patch) })
    return next
  })
  handle('settings:add-agent', 4, (_, harness, name, folder, options) =>
    agentFolders.add(harness, name, folder, options),
  )
  handle('settings:rename-agent', 2, (_, id, name) => agentFolders.rename(id, name))
  handle('settings:set-agent-color', 2, (_, id, color) => {
    settings.colorAgent(id, color)
  })
  handle('settings:set-agent-shared-config', 2, (_, id, sharedConfig) =>
    agentFolders.setSharedConfig(id, sharedConfig),
  )
  handle('settings:remove-agent', 2, (_, id, trash) => agentFolders.remove(id, trash))
  handle('login-item:status', 0, () => loginItemStatus())

  handle('themes:get', 0, () => themes.refresh())
  handle('themes:refresh', 0, () => themes.refresh({ force: true }))
  handle('themes:install', 0, ({ window }) => installThemeFile(themes, window))
  handle('themes:install-folder', 0, ({ window }) => installThemeFolder(themes, window))
  handle('themes:replace', 1, (_, token) => themes.replace(token))
  handle('themes:remove', 1, (_, id) => themes.remove(id))
  handle('themes:export', 1, ({ window }, text) => exportThemeFile(themes, window, text))
  handle('themes:reveal', 1, (_, id) => revealThemeFile(themes, id))
  handle('themes:install-marketplace', 2, (_, listingId, options) => {
    const parsed =
      options && typeof options === 'object'
        ? {
            update: (options as { update?: unknown }).update === true,
            use: (options as { use?: unknown }).use === true,
          }
        : undefined
    return themes.installMarketplace(listingId, parsed)
  })
  handle('themes:read-css', 1, async (_, id) => {
    if (typeof id !== 'string' || !THEME_ID.test(id)) return null
    if (!allowedThemeIds().has(id)) return null
    return themes.readPackageCss(id)
  })
  handle('themes:read-components', 1, async ({ event }, id) => {
    if (typeof id !== 'string') return []
    return fromPanel(event)
      ? readPanelComponents(id, allowedThemeIds(), themes)
      : themes.readComponents(id)
  })
  handle('themes:read-tweak-css', 1, async (_, id) => {
    if (typeof id !== 'string' || !THEME_ID.test(id)) return ''
    return themes.readTweakCss(id)
  })
  handle('themes:read-code-theme', 2, async (_, id, asset) => {
    if (typeof id !== 'string' || !THEME_ID.test(id)) return null
    if (typeof asset !== 'string' || !asset.toLowerCase().endsWith('.json')) return null
    if (!allowedThemeIds().has(id)) return null
    const loaded = await themes.readPackageAssetBytes(id, asset)
    return loaded ? loaded.bytes.toString('utf8') : null
  })
  handle('themes:set-tweak', 2, (_, id, input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid theme tweak payload')
    }
    return themes.setTweak(id, input as ThemeTweakSaveInput)
  })
  handle('themes:clear-tweak', 1, (_, id) => themes.clearTweak(id))
  handle('themes:pick-tweak-asset', 2, ({ window }, id, category) => {
    const allowed: readonly ThemeTweakAssetCategory[] = [
      'background',
      'font',
      'icon',
      'sound',
      'code',
      'cssImage',
    ]
    if (typeof category !== 'string' || !allowed.includes(category as ThemeTweakAssetCategory)) {
      throw new Error('Invalid theme tweak asset category')
    }
    return pickThemeTweakAsset(themes, window, id, category as ThemeTweakAssetCategory)
  })
  handle('themes:remove-tweak-asset', 2, (_, id, asset) => themes.removeTweakAsset(id, asset))
  handle('themes:export-package', 1, ({ window }, options) => {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Invalid theme export options')
    }
    const raw = options as Record<string, unknown>
    const format = raw['format'] === 'folder' ? 'folder' : raw['format'] === 'zip' ? 'zip' : null
    if (
      typeof raw['id'] !== 'string' ||
      !format ||
      !raw['metadata'] ||
      typeof raw['metadata'] !== 'object'
    ) {
      throw new Error('Invalid theme export options')
    }
    return exportThemePackage(themes, window, options as ThemePackageExportOptions)
  })
  handle('themes:enter-safe-mode', 0, () => enterThemeSafeMode())
  handle('themes:exit-safe-mode', 1, (_, keepBuiltin) => exitThemeSafeMode(keepBuiltin === true))
  handle('power:get', 0, () => powerState())
  handle('avatars:load', 1, (_, url) => {
    if (typeof url !== 'string' || url.length > URL_MAX_CHARS) {
      throw new Error(`An avatar URL must be a string of at most ${URL_MAX_CHARS} characters`)
    }
    return avatars.load(url)
  })

  handle('dialog:open-project', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.openProject'),
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-scratch-root', 1, async ({ window }, defaultPath) => {
    if (defaultPath !== null && typeof defaultPath !== 'string') {
      throw new Error('defaultPath must be a string or null')
    }
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseScratchRoot'),
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-repository', 1, async ({ window }, defaultPath) => {
    if (defaultPath !== null && typeof defaultPath !== 'string') {
      throw new Error('defaultPath must be a string or null')
    }
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseRepository'),
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-agent-binary', 1, async ({ window }, id) => {
    const harness = harnessId(id)
    const path = await chooseProgram(window, t('dialogs.chooseAgentProgram'), {
      allowNodeScripts: true,
    })
    if (path) settings.setAgentBinary(harness, path)
    return path
  })

  handle('agents:use-found-binary', 2, async (_context, id, path) => {
    const harness = harnessId(id)
    // The page names no program of its own: only the one the agent host found itself is taken.
    const found = foundProgram(await agentHost.agentStatuses(), harness)
    if (found === null || found !== path) throw new Error(t('dialogs.foundProgramChanged'))
    settings.setAgentBinary(harness, await runnableProgram(found, process.platform as Platform))
  })

  handle('dialog:choose-agent-folder', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseAgentFolder'),
      properties: ['openDirectory', 'createDirectory', 'showHiddenFiles', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    const path = result.canceled ? null : (result.filePaths[0] ?? null)
    if (path) agentFolders.remember(path)
    return path
  })

  handle('dialog:choose-mcpb-file', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseMcpbFile'),
      filters: [{ name: 'MCP Bundle', extensions: ['mcpb'] }],
      properties: ['openFile', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-extension-file', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseExtensionFile'),
      filters: [
        {
          name: 'Extensions (.zip, .json, .yaml, .mcpb)',
          extensions: ['zip', 'json', 'yaml', 'yml', 'mcpb'],
        },
      ],
      properties: ['openFile', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-publish-zip', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.choosePublishZip'),
      filters: [{ name: 'Archive (.zip)', extensions: ['zip'] }],
      properties: ['openFile', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-path', 2, async ({ window }, kind, current) => {
    if (kind !== 'folder' && kind !== 'file') throw new Error('kind must be folder or file')
    if (current !== null && typeof current !== 'string') {
      throw new Error('current must be a string or null')
    }
    const options: Electron.OpenDialogOptions = {
      title: t(kind === 'folder' ? 'dialogs.chooseFolder' : 'dialogs.chooseFile'),
      ...(current && isAbsolute(current) ? { defaultPath: current } : {}),
      properties:
        kind === 'folder'
          ? ['openDirectory', 'createDirectory', 'dontAddToRecent']
          : ['openFile', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-migration-folder', 1, async ({ window }, defaultPath) => {
    if (defaultPath !== null && typeof defaultPath !== 'string') {
      throw new Error('defaultPath must be a string or null')
    }
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseMigrationFolder'),
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'showHiddenFiles', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-migration-package', 1, async ({ window }, mode) => {
    if (mode !== 'auto' && mode !== 'file' && mode !== 'folder') {
      throw new Error('mode must be auto, file, or folder')
    }
    const properties: NonNullable<Electron.OpenDialogOptions['properties']> =
      mode === 'folder'
        ? ['openDirectory', 'showHiddenFiles', 'dontAddToRecent']
        : mode === 'file'
          ? ['openFile', 'showHiddenFiles', 'dontAddToRecent']
          : process.platform === 'darwin'
            ? ['openFile', 'openDirectory', 'showHiddenFiles', 'dontAddToRecent']
            : ['openFile', 'showHiddenFiles', 'dontAddToRecent']
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseMigrationPackage'),
      ...(mode !== 'folder'
        ? {
            filters: [
              {
                name: 'Kettu Migration / Bot Export (.zip, .json, .md)',
                extensions: ['zip', 'json', 'md'],
              },
            ],
          }
        : {}),
      properties,
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('dialog:choose-shell', 0, async ({ window }) => {
    const path = await chooseProgram(window, t('dialogs.chooseShell'))
    if (path) settings.setShellPath(path)
    return path
  })

  handle('dialog:export-conversation', 2, ({ window }, title, markdown) =>
    exportConversationFile(window, title, markdown),
  )

  handle('dialog:export-usage', 3, ({ window }, name, format, content) =>
    exportUsageFile(window, name, format, content),
  )

  handle('dialog:export-bot', 2, ({ window }, name, zip) => exportBotFile(window, name, zip))

  handle('dialog:export-file', 2, ({ window }, name, content) =>
    exportPluginFile(window, name, content),
  )
  handle('dialog:save-bot-file', 2, ({ window }, botId, relPath) =>
    saveBotWorkspaceFile(window, botId, relPath),
  )

  handle('dialog:add-attachments', 2, async ({ window }, kind, defaultPath) => {
    if (kind !== 'files' && kind !== 'folder') throw new Error('kind must be files or folder')
    const options: Electron.OpenDialogOptions = {
      title: t(kind === 'files' ? 'dialogs.addFiles' : 'dialogs.addFolder'),
      properties: [
        kind === 'files' ? 'openFile' : 'openDirectory',
        'multiSelections',
        'dontAddToRecent',
      ],
      ...(defaultPath === null ? {} : { defaultPath: absolutePath(defaultPath) }),
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    const granted = await grantPaths(result.filePaths, (grants) => agentHost.grant(grants))
    return granted.flatMap((item) => (item ? [item] : []))
  })

  handle('attachments:grant', 1, (_, paths) =>
    grantPaths(attachmentPaths(paths), (grants) => agentHost.grant(grants)),
  )

  handle('attachments:clipboard-files', 1, async (_, pastedPath) =>
    grantClipboardFiles(absolutePath(pastedPath), await clipboardUriList(), (grants) =>
      agentHost.grant(grants),
    ),
  )

  const prepared = async (run: () => Promise<PreparedReport>): Promise<ReportPrepareResult> => {
    try {
      return { ok: true, report: await run() }
    } catch (error) {
      log.warn(`No problem report: ${(error as Error).message}`)
      const tooLarge = error instanceof ReportError && error.code === 'too_large'
      return { ok: false, reason: tooLarge ? 'too_large' : 'failed' }
    }
  }
  handle('report:capture', 0, async ({ window }) => {
    if (window) await reports.capture(window)
  })
  handle('report:prepare', 1, ({ window }, request) => {
    const checked = parseReportRequest(request)
    actionLog.info('report.prepare', {
      range: checked.range.kind,
      extras: checked.extras.join(','),
    })
    return prepared(() => reports.prepare(window, checked))
  })
  handle('report:adopt', 1, (_, zip) => prepared(() => reports.adopt(zip)))
  handle('report:view', 2, (_, id, path) => reports.view(id, path))
  handle('report:save', 1, ({ window }, id) => reports.save(window, id))
  handle('report:discard', 1, (_, id) => reports.discard(id))
  handle('report:submit', 1, async (_, id) => {
    actionLog.info('report.submit')
    return reports.submit(id)
  })
  handle('report:recording', 0, () => reports.recordingState())
  handle('report:record', 1, (_, on) => {
    if (typeof on !== 'boolean') throw new Error('"report:record" takes a boolean')
    if (on) return reports.startRecording()
    reports.stopRecording()
    return null
  })
  registerCrashIpc(handle, on, quit)

  handle('diagnostics:clear-verbose', 0, async () => {
    const until = settings.get().diagnostics.verboseUntil
    if (until !== null && until > Date.now()) {
      throw new Error('Turn detailed records off before deleting them')
    }
    await clearVerboseRecords()
  })

  handle('storage:scan', 0, () => storage.scan())
  handle('storage:clean', 1, (_, rawCategories) => {
    const categories = parseCleanableCategories(rawCategories)
    if (!categories) {
      throw new Error('categories must be a non-empty list of cleanable storage categories')
    }
    return storage.clean(categories)
  })

  handle('debug:get', 0, () => debugStatus())

  handle('debug:restart', 1, (_, debug) => {
    if (typeof debug !== 'boolean') throw new Error('"debug" must be a boolean')
    quit.restart(() => prepareRelaunch(debug))
  })

  handle('shell:show-data-folder', 0, async () => {
    const error = await shell.openPath(app.getPath('userData'))
    if (error) throw new Error(error)
  })

  const wslDistroForHost = (hostId: string): string | null => {
    if (process.platform !== 'win32') return null
    const found = (remoteHost.hosts ?? []).find((entry) => entry.id === hostId)
    return found?.wsl?.distro ?? null
  }
  const allowedWslDistros = (): ReadonlySet<string> | undefined => {
    if (process.platform !== 'win32') return undefined
    const distros = new Set<string>()
    for (const entry of remoteHost.hosts ?? []) {
      if (entry.wsl?.distro) distros.add(entry.wsl.distro.toLowerCase())
    }
    return distros.size > 0 ? distros : undefined
  }

  // Revealing selects the item in the file manager and never runs it, unlike shell.openPath.
  handle('shell:show-item', 2, (_, target, withinRoot) => {
    if (withinRoot !== undefined) {
      return showLocalItem(target, { withinRoot, allowedWslDistros: allowedWslDistros() })
    }
    shell.showItemInFolder(absolutePath(target))
  })
  handle('shell:locate-item', 1, (_, target) => locateOutsideItem(target))
  // Opens an existing local regular file in its default app after validating it is not a folder or executable.
  handle('shell:open-file', 2, (_, target, withinRoot) =>
    openLocalFile(target, {
      ...(withinRoot !== undefined ? { withinRoot } : {}),
      allowedWslDistros: allowedWslDistros(),
    }),
  )

  const editors = new Editors({ file: join(app.getPath('userData'), 'editors.json') })
  handle('editors:list', 0, () => editors.list())
  handle('editors:open', 2, (_, editorId, target) => editors.open(editorId, target))
  handle('editors:open-default', 1, ({ window }, target) => editors.openDefault(window, target))
  handle('editors:choose', 1, ({ window }, target) => editors.choose(window, target))

  handle('media:copy-image', 2, (_, source, options) =>
    copyImage(source, mediaGrants, hostMedia, options),
  )
  handle('media:save-as', 1, ({ window }, source) =>
    saveMediaAs(window, source, mediaGrants, hostMedia),
  )
  handle('media:reveal', 1, (_, url) =>
    revealMedia(url, mediaGrants, hostMedia, { wslDistroForHost }),
  )

  handle('media:open-external', 1, (_, url) =>
    openExternalMedia(url, mediaGrants, hostMedia, { wslDistroForHost }),
  )

  handle('notifications:test', 0, () => notifyTest(settings.get()))
  handle('notifications:preview-sound', 2, (_, sound, scenario) =>
    previewNotificationSound(
      notificationSoundPresetArg(sound),
      optionalNotificationSoundScenarioArg(scenario),
    ),
  )
  handle('island:status', 0, () => island.state())
  handle('island:retry', 0, () => island.retry())
  registerNativePluginIpc(handle, nativePlugins)
  registerUnreadFilesIpc(handle)
  registerCaretIpc(handle)

  handle('update:get-status', 0, () => updater.getStatus())
  handle('update:check', 0, () => updater.check())
  handle('update:download', 0, () => updater.download())
  handle('update:cancel', 0, () => {
    updater.cancel()
  })
  handle('update:restart', 0, () => {
    updater.restart()
  })
  handle('update:running-work', 0, () => quit.runningWork())
  handle('update:restart-confirmed', 0, () => updater.restartConfirmed())
  handle('update:restart-when-idle', 0, () => updater.restartWhenIdle())
  handle('update:cancel-restart-when-idle', 0, () => updater.cancelRestartWhenIdle())
  handle('update:dismiss', 0, () => updater.dismiss())
  handle('update:skip', 1, (_, version) => {
    if (version !== null && typeof version !== 'string') {
      throw new Error('"update:skip" takes a version string or null')
    }
    return updater.skip(version)
  })
  handle('update:release-notes', 2, (_, version, options) =>
    updater.releaseNotes(version, releaseNotesOptions(options)),
  )
  handle('update:release-notes-range', 2, (_, version, options) =>
    updater.releaseNotesRange(version, releaseNotesRangeOptions(options)),
  )
  handle('update:release-notes-highlight', 2, (_, version, options) =>
    updater.releaseNotesHighlight(version, releaseHighlightOptions(options)),
  )
  handle('update:beta-status', 1, (_, revalidate) => {
    if (revalidate !== undefined && typeof revalidate !== 'boolean') {
      throw new Error('revalidate must be a boolean')
    }
    return betaVerification.getStatus(revalidate === true)
  })
  handle('update:beta-vote', 1, (_, input) => betaVerification.vote(input))
  handle('update:dismiss-beta-prompt', 0, () => betaVerification.dismissPrompt())
  handle('update:snooze-beta-prompt', 0, () => betaVerification.snoozePrompt())

  handle('agent-host:restart', 0, () => {
    agentHost.restart()
  })
  handle('terminal-host:restart', 0, () => {
    terminalHost.restart()
  })
  handle('terminal-host:running', 0, () => terminalHost.running)
  handle('device-host:restart', 0, () => {
    deviceHost.restart()
  })
  handle('devices:save-capture', 3, (_, device, kind, data) =>
    saveCapture(app.getPath('downloads'), device, kind, data),
  )

  handle('artifact:open', 1, ({ event }, id) => artifacts.open(event.sender, id))
  handle('artifact:close', 1, ({ event }, url) => artifacts.close(event.sender, url))
  handle('genui:open-frame', 1, ({ event }, html) => genUiFrames.open(event.sender, html))
  handle('genui:open-plugin-frame', 1, ({ event }, html) =>
    genUiFrames.open(event.sender, html, 'plugin'),
  )
  handle('genui:close-frame', 1, ({ event }, url) => genUiFrames.close(event.sender, url))
  handle('artifact:thumbnail', 3, (_, id, version, layout) =>
    artifacts.thumbnail(id, version, layout),
  )
  handle('artifact:part-thumbnail', 3, (_, id, version, part) =>
    artifacts.partThumbnail(id, version, part),
  )
  handle('artifact:open-external', 2, (_, id, version) => artifacts.openExternal(id, version))
  handle('artifact:reveal', 2, (_, id, version) => artifacts.reveal(id, version))
  handle('artifact:export', 2, ({ window }, id, version) => artifacts.export(window, id, version))
  handle('artifact:page-image', 4, async (_, id, version, page, size) => {
    const image = await artifacts.png(id, version, page, size)
    return image ? image.toString('base64') : null
  })
  handle('artifact:png', 5, ({ window }, id, version, page, size, name) =>
    artifacts.savePng(window, id, version, page, size, name),
  )
  handle('artifact:export-as', 4, ({ window }, id, version, format, sheet) =>
    artifacts.exportAs(window, id, version, format, sheet),
  )
  handle('artifact:import', 2, ({ window }, project, kind) =>
    artifacts.import(window, project, kind),
  )

  handle('account:status', 0, () => account.status())
  handle('account:check', 0, () => account.check())
  handle('account:sign-in', 0, () => account.signIn())
  handle('account:cancel-sign-in', 0, () => {
    account.cancelSignIn()
    return account.status()
  })
  handle('account:sign-out', 0, () => account.signOut())

  handle('sharing:status', 0, () => sharing.status())
  handle('sharing:refresh', 0, () => sharing.refresh())
  handle('sharing:connect', 2, (_, token, accountId) => sharing.connect(token, accountId))
  handle('sharing:remove', 0, () => sharing.remove())
  handle('sharing:publish', 5, (_, id, version, target, access, code) =>
    sharing.publish(id, version, target, access, code),
  )
  handle('sharing:update', 2, (_, id, version) => sharing.update(id, version))
  handle('sharing:set-access', 3, (_, id, access, code) => sharing.setAccess(id, access, code))
  handle('sharing:set-code', 2, (_, id, code) => sharing.setCode(id, code))
  handle('sharing:new-code', 1, (_, id) => sharing.newCode(id))
  handle('sharing:open-link', 1, (_, id) => sharing.openLink(id))
  handle('sharing:visitors', 1, (_, id) => sharing.visitors(id))
  handle('sharing:unpublish', 1, (_, id) => sharing.unpublish(id))
  handle('sharing:open-page', 1, (_, ref) => sharing.openPage(ref))
  handle('sharing:stop-page', 1, (_, ref) => sharing.stopPage(ref))
  handle('sharing:set-auto', 1, (_, enabled) => sharing.setAuto(enabled))
  // The store checks the patch against the server's spec in the settings.
  handle('marketplace:set-keys', 1, (_, patch) => marketKeys.set(patch))
  handle('marketplace:set-agent-env', 3, (_, agentId, variable, value) => {
    if (typeof agentId !== 'string' || typeof variable !== 'string') {
      throw new TypeError('The agent and environment variable must be named')
    }
    if (value !== null && typeof value !== 'string') {
      throw new TypeError('The environment value must be text or null')
    }
    return marketKeys.setAgentEnv(agentId, variable, value)
  })
  handle('ssh-vault:get', 0, () => sshVault.snapshot())
  handle('ssh-vault:set-enabled', 1, (_, enabled) => {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean')
    return sshVault.setEnabled(enabled)
  })
  handle('ssh-vault:upsert-server', 1, (_, input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('input must be an object')
    }
    const raw = input as SshServerUpsertInput
    return sshVault.upsertServer(raw.configFile === null ? raw : { ...raw, configFile: undefined })
  })
  handle('ssh-vault:bulk-update-servers', 2, (_, ids, patch) => {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new TypeError('ids must be a list of strings')
    }
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
      throw new TypeError('patch must be an object')
    }
    return sshVault.bulkUpdateServers(ids, patch as SshBulkUpdatePatch)
  })
  handle('ssh-vault:delete-servers', 1, (_, ids) => {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
      throw new TypeError('ids must be a list of strings')
    }
    return sshVault.deleteServers(ids)
  })
  handle('ssh-vault:trust-host-keys', 1, (_, entries) => {
    if (!Array.isArray(entries)) throw new TypeError('entries must be an array')
    return sshVault.trustHostKeys(entries as SshTrustHostKeyEntry[])
  })
  handle('ssh-vault:upsert-credential', 1, (_, input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('input must be an object')
    }
    return sshVault.upsertCredential(input as SshCredentialUpsertInput)
  })
  handle('ssh-vault:delete-credential', 1, (_, id) => {
    if (typeof id !== 'string' || !id) throw new TypeError('id must be a string')
    return sshVault.deleteCredential(id)
  })
  handle('ssh-vault:discover-config', 0, () => sshVault.discoverFromSshConfig())
  handle('ssh-vault:import-servers', 2, (_, candidates, options) => {
    if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array')
    return sshVault.importServers(
      candidates as SshImportCandidate[],
      options as SshBatchImportOptions | undefined,
    )
  })
  handle('ssh-vault:query-audit', 1, (_, query) =>
    sshAudit.query(query as SshAuditQuery | undefined),
  )
  handle('ssh-vault:export-audit', 0, () => sshAudit.exportJsonl())
  handle('ssh-vault:open-config', 1, async (_, serverId) => {
    if (serverId !== undefined && typeof serverId !== 'string') {
      throw new TypeError('serverId must be a string')
    }
    await openSshConfigFile(sshVault, serverId)
  })
  handle('ssh-vault:choose-key-file', 1, async ({ window }, currentPath) => {
    if (currentPath !== undefined && typeof currentPath !== 'string') {
      throw new TypeError('defaultPath must be a string')
    }
    const defaultPath = await resolveSshKeyDialogDefaultPath(currentPath)
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseSshKey'),
      defaultPath,
      properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  handle('ssh-vault:inspect-key-file', 1, (_, filePath) => {
    if (typeof filePath !== 'string') {
      throw new TypeError('filePath must be a string')
    }
    return inspectLocalSshKeyFile(filePath)
  })

  handle('remote:status', 0, () => remoteStatus())
  // Each code belongs to the page that opened it, which alone hears it and answers it.
  const codeOwners = new PageOwners<WebContents>((id) => remoteHost.closePairing(id))
  handle('remote:pair', 0, ({ event }) => {
    const page = event.sender
    const codeId = remoteHost.pair((pairing) => {
      if (pairing.state === 'added' || pairing.state === 'void') codeOwners.release(codeId!)
      sendEvent(page, 'remote:pairing', { codeId: codeId!, pairing })
    })
    if (codeId === null) return null
    codeOwners.add(codeId, page)
    return codeId
  })
  const ownCode = (sender: WebContents, value: unknown): number | null => {
    const codeId = pairingCode(value)
    return codeOwners.owns(codeId, sender) ? codeId : null
  }
  handle('remote:pair-close', 1, ({ event }, codeId) => {
    const owned = ownCode(event.sender, codeId)
    if (owned === null) return
    codeOwners.release(owned)
    remoteHost.closePairing(owned)
  })
  handle('remote:pair-answer', 3, ({ event }, codeId, add, name) => {
    if (typeof add !== 'boolean') throw new Error('"remote:pair-answer" takes whether to add')
    const owned = ownCode(event.sender, codeId)
    if (owned !== null) remoteHost.answerPairing(owned, add, add ? deviceName(name) : '')
  })
  handle('remote:short-code-create', 2, async (_, value, expiresAt) => {
    if (!effectiveDesktopCloudEnabled(settings.get())) return null
    const link = typeof value === 'string' && value.length <= MAX_PAIRING_LINK ? value.trim() : ''
    if (!parsePairingLink(link)) return null
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null
    const token =
      account.status().state === 'signed-in'
        ? ((await account.currentToken().catch(() => null))?.token ?? null)
        : null
    return createShortPairingCode({
      base: accountBase,
      link,
      expiresAt,
      token,
      fetch: accountFetch,
    })
  })
  handle('remote:short-code-redeem', 1, async (_, code) => {
    if (!effectiveDesktopCloudEnabled(settings.get())) return { ok: false, reason: 'unreachable' }
    if (typeof code !== 'string') return { ok: false, reason: 'invalid' }
    return redeemShortPairingCode({
      base: accountBase,
      code,
      fetch: accountFetch,
    })
  })
  handle('remote:short-code-revoke', 1, async (_, code) => {
    if (!effectiveDesktopCloudEnabled(settings.get()) || typeof code !== 'string') return
    await revokeShortPairingCode({
      base: accountBase,
      code,
      fetch: accountFetch,
    })
  })
  handle('remote:discovery-pending', 0, () => remoteHost.pendingDiscovery())
  handle('remote:discovery-answer', 3, async (_, requestId, add, name) => {
    if (typeof add !== 'boolean') throw new Error('"remote:discovery-answer" takes whether to add')
    const named = add ? deviceName(name) : ''
    return (await remoteHost.answerDiscovery(pairingCode(requestId), add, named)) ? null : 'gone'
  })
  handle('remote:offer', 0, () => remoteOffers.current)
  handle('remote:answer-offer', 2, async (_, clientId, turnOn) => {
    if (typeof clientId !== 'string' || typeof turnOn !== 'boolean') {
      throw new Error('"remote:answer-offer" takes a client and whether to turn remote access on')
    }
    if (remoteOffers.answer(clientId) && turnOn)
      await settings.update({ remote: { enabled: true } })
  })
  handle('remote:rename-device', 2, async (_, id, name) =>
    (await remoteHost.renameDevice(deviceIdArg(id), deviceName(name))) ? null : 'not_renamed',
  )
  handle('remote:remove-device', 1, async (_, id) =>
    (await remoteHost.removeDevice(deviceIdArg(id))) ? null : 'not_removed',
  )
  handle('remote:disconnect-device', 1, (_, id) =>
    remoteHost.disconnectDevice(deviceIdArg(id)) ? null : 'not_disconnected',
  )
  handle('remote:activity', 1, (_, id) => remoteHost.activity(deviceIdArg(id)))
  handle('remote:reset', 0, () => remoteHost.reset())
  handle('remote:retry-direct', 0, () => remoteHost.retryDirect())
  handle('remote:listen-choices', 0, () => listenChoices(networkInterfaces()))
  handle('remote:retry-relay', 0, () => {
    onRetryRelay?.()
    remoteHost.retryRelay()
  })
  handle('remote:measure-relays', 0, () => remoteHost.measureRelays())
  handle('remote:use-own-relay', 1, (_, input) => {
    const parsed = parseOwnRelayInput(input)
    if (!parsed) throw new Error('"remote:use-own-relay" takes an address, a key and a pin')
    return remoteHost.useOwnRelay(parsed)
  })
  handle('remote:add-own-relay', 1, (_, input) => {
    const parsed = parseAddOwnRelayInput(input)
    if (!parsed)
      throw new Error('"remote:add-own-relay" takes an address, a key, a pin and optional name')
    return remoteHost.addOwnRelay(parsed)
  })
  handle('remote:update-own-relay', 1, (_, input) => {
    const parsed = parseUpdateOwnRelayInput(input)
    if (!parsed) throw new Error('"remote:update-own-relay" takes an own relay id and valid fields')
    return remoteHost.updateOwnRelay(parsed)
  })
  handle('remote:remove-own-relay', 1, async (_, id) => {
    if (!isOwnRelayId(id)) throw new Error('"remote:remove-own-relay" takes a valid own relay id')
    await remoteHost.removeOwnRelay(id)
  })
  handle('remote:reorder-relays', 1, async (_, order) => {
    const parsed = parseRelayOrderInput(order)
    if (!parsed) throw new Error('"remote:reorder-relays" takes an array of relay slot identifiers')
    await remoteHost.reorderRelays(parsed)
  })
  handle('remote:set-relay-mode', 1, async (_, mode) => {
    const parsed = parseRelayModeInput(mode)
    if (!parsed) throw new Error('"remote:set-relay-mode" takes "priority" or "auto"')
    await remoteHost.setRelayMode(parsed)
  })
  handle('remote:user-forwards-status', 0, () => userForwardsStatus())
  handle('remote:user-forwards-disconnect-all', 0, () => disconnectAllUserForwards())
  handle('remote:inbox-status', 0, () => inboxStatus())
  handle('remote:inbox-choose-dir', 0, ({ window }) => chooseInboxDir(window))
  handle('remote:inbox-open-dir', 0, () => openInboxDir())
  handle('remote:inbox-asks-pending', 0, () => remoteHost.pendingInboxAsks())
  handle('remote:inbox-answer', 2, (_, askId, receive) => {
    if (typeof askId !== 'string' || typeof receive !== 'boolean') {
      throw new Error('"remote:inbox-answer" takes a request and whether to receive it')
    }
    remoteHost.answerInboxAsk(askId, receive)
  })
  handle('remote:list-host-ports', 0, () => remoteHost.listListeningPorts())
  const remotePathBasename = (remotePath: string): string => {
    const trimmed = remotePath.trim().replace(/[\\/]+$/, '')
    const last = trimmed.split(/[\\/]/).pop() ?? ''
    return last === '.' || last === '..' ? '' : last
  }
  const startRemoteArchiveDownload = async (
    window: BrowserWindow | null,
    params: { hostId: string; paths: string[]; projectPath?: string; archiveName?: string },
  ): Promise<{ transferId: string } | null> => {
    if (window?.isDestroyed()) return null
    const suggestedBase = params.archiveName ? remotePathBasename(params.archiveName) : ''
    const firstBase = remotePathBasename(params.paths[0] ?? '')
    const projectBase = params.projectPath ? remotePathBasename(params.projectPath) : ''
    const rawName = suggestedBase
      ? suggestedBase
      : params.paths.length === 1
        ? `${firstBase || projectBase || 'archive'}.zip`
        : 'kettu-archive.zip'
    const defaultName = rawName.toLowerCase().endsWith('.zip') ? rawName : `${rawName}.zip`
    const saveOpts: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath('downloads'), defaultName),
      filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
    }
    const picked = window
      ? await dialog.showSaveDialog(window, saveOpts)
      : await dialog.showSaveDialog(saveOpts)
    if (picked.canceled || !picked.filePath) return null
    const transferId = `dl-${randomUUID()}`
    const ok = remoteHost.startFileTransfer({
      transferId,
      hostId: params.hostId,
      op: {
        kind: 'pull-archive',
        paths: params.paths,
        ...(params.projectPath ? { projectPath: params.projectPath } : {}),
        archiveName: basename(picked.filePath),
        destPath: picked.filePath,
        name: basename(picked.filePath),
      },
    })
    if (!ok) throw new Error('Remote host is not running')
    return { transferId }
  }
  handle('remote:download-file', 1, async ({ window }, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('Invalid download params')
    const { hostId, path: remotePath, projectPath, suggestedName } = raw as Record<string, unknown>
    if (typeof hostId !== 'string' || !hostId || typeof remotePath !== 'string' || !remotePath) {
      throw new Error('hostId and path are required')
    }
    const normalizedProjectPath =
      typeof projectPath === 'string' && projectPath ? projectPath : undefined
    const cleanSuggested =
      typeof suggestedName === 'string' ? remotePathBasename(suggestedName) : ''
    const targetKind = await remoteHost.probeFileTransferTarget({
      hostId,
      path: remotePath,
      ...(normalizedProjectPath ? { projectPath: normalizedProjectPath } : {}),
    })
    if (window?.isDestroyed()) return null
    if (targetKind === 'directory') {
      return startRemoteArchiveDownload(window, {
        hostId,
        paths: [remotePath],
        ...(normalizedProjectPath ? { projectPath: normalizedProjectPath } : {}),
        ...(cleanSuggested ? { archiveName: cleanSuggested } : {}),
      })
    }
    const defaultName = cleanSuggested || remotePathBasename(remotePath) || 'download'
    const saveOpts: Electron.SaveDialogOptions = {
      defaultPath: join(app.getPath('downloads'), defaultName),
    }
    const picked = window
      ? await dialog.showSaveDialog(window, saveOpts)
      : await dialog.showSaveDialog(saveOpts)
    if (picked.canceled || !picked.filePath) return null
    const transferId = `dl-${randomUUID()}`
    const ok = remoteHost.startFileTransfer({
      transferId,
      hostId,
      op: {
        kind: 'pull-file',
        path: remotePath,
        ...(normalizedProjectPath ? { projectPath: normalizedProjectPath } : {}),
        destPath: picked.filePath,
        name: basename(picked.filePath),
      },
    })
    if (!ok) throw new Error('Remote host is not running')
    return { transferId }
  })
  handle('remote:download-archive', 1, async ({ window }, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('Invalid archive params')
    const { hostId, paths, projectPath, archiveName } = raw as Record<string, unknown>
    if (
      typeof hostId !== 'string' ||
      !hostId ||
      !Array.isArray(paths) ||
      paths.length === 0 ||
      !paths.every((p) => typeof p === 'string' && p.length > 0)
    ) {
      throw new Error('hostId and non-empty paths are required')
    }
    return startRemoteArchiveDownload(window, {
      hostId,
      paths: paths as string[],
      ...(typeof projectPath === 'string' && projectPath ? { projectPath } : {}),
      ...(typeof archiveName === 'string' && archiveName.trim() ? { archiveName } : {}),
    })
  })
  handle('remote:upload-file', 1, async ({ window }, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('Invalid upload params')
    const { hostId, targetDir, projectPath, overwrite } = raw as Record<string, unknown>
    if (typeof hostId !== 'string' || !hostId) throw new Error('hostId is required')
    const openOpts: Electron.OpenDialogOptions = {
      properties: ['openFile', 'multiSelections'],
    }
    const picked = window
      ? await dialog.showOpenDialog(window, openOpts)
      : await dialog.showOpenDialog(openOpts)
    if (picked.canceled || picked.filePaths.length === 0) return null
    const transferIds: string[] = []
    for (const localPath of picked.filePaths) {
      const transferId = `ul-${randomUUID()}`
      const ok = remoteHost.startFileTransfer({
        transferId,
        hostId,
        op: {
          kind: 'push-file',
          localPath,
          filename: basename(localPath),
          ...(typeof targetDir === 'string' && targetDir ? { targetDir } : {}),
          ...(typeof projectPath === 'string' && projectPath ? { projectPath } : {}),
          ...(overwrite === 'replace' || overwrite === 'rename' ? { overwrite } : {}),
          name: basename(localPath),
        },
      })
      if (!ok) throw new Error('Remote host is not running')
      transferIds.push(transferId)
    }
    return { transferIds }
  })
  handle('remote:cancel-transfer', 1, (_, transferId) => {
    if (typeof transferId !== 'string' || !transferId) return
    remoteHost.cancelFileTransfer(transferId)
  })
  handle('remote:open-tunnel', 1, (_, raw) => {
    if (typeof raw !== 'object' || raw === null) throw new Error('Invalid tunnel params')
    const { hostId, remoteHost: targetHost, remotePort, localPort } = raw as Record<string, unknown>
    if (typeof hostId !== 'string' || !hostId || typeof remotePort !== 'number') {
      throw new Error('hostId and remotePort are required')
    }
    return remoteHost.openClientTunnel({
      hostId,
      ...(typeof targetHost === 'string' && targetHost.trim()
        ? { remoteHost: targetHost.trim() }
        : {}),
      remotePort,
      ...(typeof localPort === 'number' ? { localPort } : {}),
    })
  })
  handle('remote:close-tunnel', 1, (_, tunnelId) => {
    if (typeof tunnelId !== 'string' || !tunnelId) throw new Error('tunnelId is required')
    return remoteHost.closeClientTunnel(tunnelId)
  })
  handle('remote:list-tunnels', 1, (_, hostId) =>
    remoteHost.listClientTunnels(typeof hostId === 'string' && hostId ? hostId : undefined),
  )
  handle('remote:discover-ports', 1, (_, hostId) => {
    if (typeof hostId !== 'string' || !hostId) throw new Error('hostId is required')
    return remoteHost.discoverClientPorts(hostId)
  })
  registerConfigSyncIpc(handle, configSync)

  handle('hosts:status', 0, () => hostsStatus())
  // Each pairing belongs to the page that pasted its link or typed the SSH address, which alone
  // hears it.
  const pairOwners = new PageOwners<WebContents>((id) => remoteHost.closeHostPairing(id))
  const pairFor = async (
    page: WebContents,
    start: (listener: HostPairingListener) => Promise<number | null>,
  ): Promise<HostPairStart> => {
    // One can end before its id is back here.
    let over = false
    const pairId = await start((id, pairing) => {
      over ||= pairing.state === 'added' || pairing.state === 'failed'
      if (over) pairOwners.release(id)
      sendEvent(page, 'hosts:pairing', { pairId: id, pairing })
    })
    if (pairId === null) return { kind: 'unavailable' }
    if (!over) pairOwners.add(pairId, page)
    return { kind: 'pairing', pairId }
  }
  handle('hosts:pair', 2, async ({ event }, value, target): Promise<HostPairStart> => {
    const link = typeof value === 'string' && value.length <= MAX_PAIRING_LINK ? value.trim() : ''
    const payload = parsePairingLink(link)
    if (!payload) return { kind: 'invalid' }
    if (target !== null && target !== undefined) hostIdArg(target)
    const hostId = typeof target === 'string' ? target : undefined
    const publicKey = Buffer.from(payload.hostKey).toString('base64')
    if (publicKey === remoteHost.publicKey) return { kind: 'self' }
    if (hostId !== undefined) {
      const existing = remoteHost.knownHosts.find((entry) => entry.id === hostId)
      if (!existing || existing.publicKey !== publicKey) return { kind: 'other_host' }
    }
    const model = await computerModel()
    return pairFor(event.sender, (listener) => remoteHost.pairHost(link, model, listener, hostId))
  })
  handle('hosts:ssh-config', 0, () => listSshConfigHosts({ known: remoteHost.hosts ?? [] }))
  handle('hosts:add-ssh', 1, async ({ event }, value): Promise<HostPairStart> => {
    const address = parseSshAddress(value)
    if (!address) return { kind: 'invalid' }
    const model = await computerModel()
    return pairFor(event.sender, (listener) => remoteHost.addSshHost(address, model, listener))
  })
  handle('hosts:choose-key-file', 0, async ({ window }) => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseSshKey'),
      defaultPath: join(homedir(), '.ssh'),
      properties: ['openFile', 'showHiddenFiles', 'dontAddToRecent'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : parseIdentityFile(result.filePaths[0])
  })
  // 同时支持官方中继（需开启云服务并登录）与自建中继（本地模式或未登录也可免账号发现）。
  handle('hosts:discover', 0, async (): Promise<DiscoveredHosts> => {
    const cloudEnabled = effectiveDesktopCloudEnabled(settings.get())
    const status = cloudEnabled ? account.status() : null
    const [discovered, clients] = await Promise.all([
      remoteHost.discover(),
      cloudEnabled && status?.state === 'signed-in' ? account.clients().catch(() => null) : null,
    ])
    if (clients && status?.state === 'signed-in') void account.syncClientName()
    if (discovered.state !== 'ok' || !clients || status?.state !== 'signed-in') return discovered
    const computers = accountComputers({
      listed: discovered.hosts,
      // Folded hosts too: one of this account that turned this computer away is still added.
      known: remoteHost.knownHosts.filter((host) => !host.removed),
      clients,
      account: status.account.id,
      now: Date.now(),
    })
    const hosts = attachClientKinds(discovered.hosts, clients)
    return { ...discovered, hosts, computers }
  })
  handle('hosts:pair-discovered', 2, async ({ event }, relayId, value): Promise<HostPairStart> => {
    if (!isRelayHostId(relayId)) return { kind: 'invalid' }
    const options = discoveredPairOptions(value)
    if (!options || (options.group && !options.group.hosts.includes(relayId))) {
      return { kind: 'invalid' }
    }
    const model = await computerModel()
    return pairFor(event.sender, (listener) =>
      remoteHost.pairDiscovered(relayId, model, listener, options.group),
    )
  })
  handle('hosts:pair-match', 3, ({ event }, value, match, reverse) => {
    if (typeof match !== 'boolean' || typeof reverse !== 'boolean') {
      throw new Error('"hosts:pair-match" takes whether they match and whether to let it in here')
    }
    const pairId = pairingCode(value)
    // Only a computer that serves devices itself can let the host it connects to in.
    const letIn = reverse && settings.get().remote.enabled
    if (pairOwners.owns(pairId, event.sender)) remoteHost.matchHostPairing(pairId, match, letIn)
  })
  handle('hosts:pair-close', 1, ({ event }, value) => {
    const pairId = pairingCode(value)
    if (!pairOwners.owns(pairId, event.sender)) return
    pairOwners.release(pairId)
    remoteHost.closeHostPairing(pairId)
  })
  handle('hosts:rename', 2, (_, id, name) =>
    remoteHost.renameOnHost(hostIdArg(id), deviceName(name)) ? null : 'not_connected',
  )
  handle('hosts:set-display-name', 2, (_, id, name) =>
    remoteHost.setHostDisplayName(hostIdArg(id), hostDisplayNameArg(name)) ? null : 'unknown_host',
  )
  handle('hosts:set-addresses', 2, (_, id, addresses) =>
    remoteHost.setHostAddresses(hostIdArg(id), hostAddresses(addresses)) ? null : 'unknown_host',
  )
  handle('hosts:set-relay-route', 2, (_, id, route) =>
    remoteHost.setHostRelayRoute(hostIdArg(id), hostRelayRouteArg(route)) ? null : 'unknown_host',
  )
  handle('hosts:remove', 1, (_, id) =>
    remoteHost.removeHost(hostIdArg(id)) ? null : 'unknown_host',
  )
  handle('hosts:disconnect', 1, (_, id) =>
    remoteHost.disconnectHost(hostIdArg(id)) ? null : 'unknown_host',
  )
  handle('hosts:retry', 0, () => remoteHost.resume({ retry: true }))
  handle('hosts:measure-relays', 0, () => remoteHost.measureClientRelays())
  const manageSsh = (id: unknown, action: SshManageAction): Promise<SshManageResult> =>
    remoteHost.manageSshHost(hostIdArg(id), action)
  handle('hosts:update-ssh', 1, (_, id) => manageSsh(id, { kind: 'update' }))
  handle('hosts:change-ssh', 2, (_, id, value) => {
    const address = parseSshAddress(value)
    if (!address) throw new Error('"hosts:change-ssh" takes an SSH address')
    return manageSsh(id, { kind: 'address', address })
  })
  handle('hosts:reconnect', 1, (_, id) => manageSsh(id, { kind: 'reconnect' }))
  handle('hosts:set-ssh-startup', 2, (_, id, startup) => {
    if (!isHostStartupMode(startup)) throw new Error('"hosts:set-ssh-startup" takes a startup mode')
    return manageSsh(id, { kind: 'startup', startup })
  })
  handle('hosts:set-ssh-idle-timeout', 2, (_, id, minutes) => {
    if (!isSshIdleTimeoutMinutes(minutes)) throw new Error('"hosts:set-ssh-idle-timeout" invalid')
    return manageSsh(id, { kind: 'idle_timeout', minutes })
  })
  handle('hosts:uninstall', 2, (_, id, data) => {
    if (typeof data !== 'boolean') throw new Error('"hosts:uninstall" takes whether to delete data')
    return manageSsh(id, { kind: 'uninstall', data })
  })
  handle('hosts:wsl-distros', 0, () => listWslDistros({ known: remoteHost.hosts ?? [] }))
  handle(
    'hosts:add-wsl',
    2,
    async ({ event }, distroValue, startupValue): Promise<HostPairStart> => {
      const distro = parseWslDistroName(distroValue)
      if (!distro) return { kind: 'invalid' }
      const startup = isHostStartupMode(startupValue) ? startupValue : 'on_launch'
      const model = await computerModel()
      return pairFor(event.sender, (listener) =>
        remoteHost.addWslHost(distro, startup, model, listener),
      )
    },
  )
  const manageWsl = (id: unknown, action: WslManageAction): Promise<WslManageResult> =>
    remoteHost.manageWslHost(hostIdArg(id), action)
  handle('hosts:update-wsl', 1, (_, id) => manageWsl(id, { kind: 'update' }))
  handle('hosts:wake-wsl', 1, (_, id) => manageWsl(id, { kind: 'wake' }))
  handle('hosts:disconnect-wsl', 1, (_, id) => manageWsl(id, { kind: 'disconnect' }))
  handle('hosts:set-wsl-startup', 2, (_, id, startup) => {
    if (!isHostStartupMode(startup)) throw new Error('"hosts:set-wsl-startup" takes a startup mode')
    return manageWsl(id, { kind: 'startup', startup })
  })
  handle('hosts:uninstall-wsl', 2, (_, id, data) => {
    if (typeof data !== 'boolean') throw new Error('"hosts:uninstall-wsl" takes a boolean')
    return manageWsl(id, { kind: 'uninstall', data })
  })

  handle('browser:show', 3, (_, id, agent, readOnly) => {
    if (typeof readOnly !== 'boolean')
      throw new Error('"browser:show" takes a boolean readOnly flag')
    browserViews.show(sessionId(id), controlAgent(agent), readOnly)
  })
  handle('browser:hide', 1, (_, id) => browserViews.hide(sessionId(id)))
  handle('browser:close', 1, (_, id) => browserViews.close(sessionId(id)))
  handle('browser:new-tab', 1, (_, id) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.newTab(page)
  })
  handle('browser:open-tab', 2, (_, id, url) => {
    const page = sessionId(id)
    const address = browserUrl(url)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.newTab(page, address)
  })
  handle('browser:restore-tab', 2, (_, id, url) => {
    const page = sessionId(id)
    const address = browserUrl(url)
    if (browserViews.isReadOnly(page)) return null
    return browserViews.restoreTab(page, address)
  })
  handle('browser:select-tab', 2, (_, id, tab) =>
    browserViews.selectTab(sessionId(id), browserTabId(tab)),
  )
  handle('browser:close-tab', 2, (_, id, tab) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return
    browserViews.closeTab(page, browserTabId(tab))
  })
  handle('browser:revoke-tab', 2, (_, id, tab) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return
    browserViews.allowTab(page, browserTabId(tab), false)
  })
  handle('browser:bounds', 2, (_, id, bounds) =>
    browserViews.setBounds(sessionId(id), bounds === null ? null : browserBounds(bounds)),
  )
  handle('browser:resizing', 1, (_, resizing) => {
    if (typeof resizing !== 'boolean') {
      throw new Error('"browser:resizing" takes whether the page is being resized')
    }
    browserViews.setResizing(resizing)
  })
  // The pane's own controls act for the user, except while the agent has the page: they are held
  // back as a click on it is, and only Take over takes it.
  handle('browser:navigate', 2, (_, id, url) => {
    const page = sessionId(id)
    const address = browserUrl(url)
    if (browserViews.paneControl(page)) browserViews.navigate(page, address)
  })
  // Opening a link from the thread selects a matching tab or opens a tab without disturbing the agent's.
  handle('browser:open-link', 2, async (_, id, url) => {
    const page = sessionId(id)
    const outcome = await openSessionBrowserLink(page, url, { browserViews, externalBrowser })
    if (outcome === 'external' || outcome === 'builtin') onLocalBrowserBound?.(page)
    return outcome
  })
  handle('browser:back', 1, (_, id) => {
    if (browserViews.paneControl(sessionId(id))) browserViews.back(sessionId(id))
  })
  handle('browser:forward', 1, (_, id) => {
    if (browserViews.paneControl(sessionId(id))) browserViews.forward(sessionId(id))
  })
  handle('browser:reload', 1, (_, id) => {
    if (browserViews.paneControl(sessionId(id))) browserViews.reload(sessionId(id))
  })
  handle('browser:stop', 1, (_, id) => {
    const page = sessionId(id)
    if (browserViews.paneControl(page)) browserViews.stop(page)
  })
  handle('browser:open-external', 1, (_, id) => browserViews.openExternal(sessionId(id)))
  handle('browser:page-size', 2, async (_, id, size) => {
    if (!(PANE_PAGE_SIZE_MODES as readonly unknown[]).includes(size)) {
      throw new Error('A page size must be fit, desktop, tablet or phone')
    }
    const page = sessionId(id)
    if (browserViews.paneControl(page)) {
      await browserViews.setPageSize(page, size as PanePageSizeMode)
    }
  })
  handle('browser:set-annotate', 2, async (_, id, enabled) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('"browser:set-annotate" takes whether annotation mode is enabled')
    }
    const page = sessionId(id)
    if (enabled && !browserViews.paneControl(page)) return false
    return browserViews.setAnnotate(page, enabled)
  })
  handle('browser:find', 3, (_, id, text, options) =>
    browserViews.findInPage(sessionId(id), browserFindText(text), browserFindOptions(options)),
  )
  handle('browser:stop-find', 1, (_, id) => browserViews.stopFindInPage(sessionId(id)))
  handle('browser:focus-page', 1, (_, id) => browserViews.focusPage(sessionId(id)))
  handle('browser:set-devtools', 2, (_, id, mode) =>
    browserViews.setDevTools(sessionId(id), browserDevToolsMode(mode)),
  )
  handle('browser:devtools-bounds', 2, (_, id, bounds) =>
    browserViews.setDevToolsBounds(sessionId(id), bounds === null ? null : browserBounds(bounds)),
  )
  handle('browser:console-errors', 1, (_, id) => browserViews.consoleErrors(sessionId(id)))
  handle('browser:clear-console-errors', 1, (_, id) =>
    browserViews.clearConsoleErrors(sessionId(id)),
  )
  handle('browser:freeze', 1, (_, id) => browserViews.freeze(sessionId(id)))
  handle('browser:thaw', 1, (_, id) => browserViews.thaw(sessionId(id)))
  handle('browser:freeze-devtools', 1, (_, id) => browserViews.freezeDevTools(sessionId(id)))
  handle('browser:thaw-devtools', 1, (_, id) => browserViews.thawDevTools(sessionId(id)))
  handle('browser:capture', 1, (_, id) => browserViews.capture(sessionId(id)))
  handle('browser:take-over', 1, (_, id) =>
    browserViews.controlRequest(sessionId(id), { type: 'take-over' }),
  )
  handle('browser:hand-back', 1, (_, id) =>
    browserViews.controlRequest(sessionId(id), { type: 'hand-back' }),
  )
  handle('browser:release-takeover', 1, (_, id) => browserViews.releaseTakeover(sessionId(id)))
  handle('browser:transfer', 3, (_, from, to, projectPath) => {
    const source = sessionId(from)
    const target = sessionId(to)
    if (!isDraftBrowserSession(source)) {
      throw new Error('"browser:transfer" source must be a draft browser key')
    }
    if (isDraftBrowserSession(target)) {
      throw new Error('"browser:transfer" target must be a persisted session id')
    }
    const resolvedProject = projectPath === null ? null : projectPathArg(projectPath)
    const movedBuiltIn = browserViews.transferSession(source, target, resolvedProject)
    const movedExternal = externalBrowser.transferSession(source, target)
    if (movedBuiltIn || movedExternal) onLocalBrowserBound?.(target)
    return movedBuiltIn || movedExternal
  })
  handle('browser:answer-ask', 2, (_, id, outcome) => {
    if (!isControlOutcome(outcome)) throw new Error('An answer to a step must be done or skipped')
    browserViews.controlRequest(sessionId(id), { type: 'answer', outcome })
  })
  // The pane's bar and the thread's card both answer through main, so the page and the thread agree.
  handle('browser:answer-origin', 3, (_, id, requestId, decision) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return
    browserViews.answerOrigin(page, originRequestId(requestId), originDecision(decision))
  })
  handle('browser:answer-dialog', 4, (_, id, dialogId, accept, promptText) => {
    const page = sessionId(id)
    if (typeof accept !== 'boolean') {
      throw new Error('"browser:answer-dialog" takes whether the dialog was accepted')
    }
    const idNum = browserDialogId(dialogId)
    const text = browserDialogPromptText(promptText)
    if (browserViews.isReadOnly(page)) return
    browserViews.answerDialog(page, idNum, accept, text)
  })
  handle('browser:accept-cert-error', 2, (_, id, certErrorId) => {
    const page = sessionId(id)
    const errorId = browserCertErrorId(certErrorId)
    if (browserViews.isReadOnly(page)) return false
    return browserViews.acceptCertError(page, errorId)
  })
  handle('browser:revoke-cert-exception', 2, (_, id, origin) => {
    const page = sessionId(id)
    const target = browserOrigin(origin)
    if (browserViews.isReadOnly(page)) return false
    return browserViews.revokeCertException(page, target)
  })
  registerComputerIpc(handle, absolutePath)
  const globalShortcut = (id: unknown) => {
    if (!isGlobalShortcutId(id)) throw new Error('The shortcut must be a global one')
    return globalShortcuts[id]
  }
  handle('shortcuts:global-status', 1, (_, id) => globalShortcut(id).status())
  handle('shortcuts:retry-global', 1, (_, id) => globalShortcut(id).retry())
  handle('area-capture:start', 0, () => {
    // Runs as long as the user takes to choose, so the page does not wait for it.
    void areaCapture.start()
  })
  handle('area-capture:take', 0, () => areaCapture.take())
  handle('file-access:status', 0, () => fullDiskAccessStatus())
  handle('file-access:start-recovery', 1, (_, error) => {
    if (typeof error !== 'string') throw new Error('The error must be a string')
    return recoveryForFailedStart(error.slice(0, START_ERROR_LIMIT))
  })
  handle('file-access:restart', 0, () => {
    quit.restart(() => prepareRelaunch(isDebugRun()))
  })
  handle('file-access:open-settings', 0, () => openFullDiskAccessSettings())
  handle('file-access:start-app-drag', 0, (caller) => startKettuAppDrag(caller.event.sender))
  handle('browser:allowed-sites', 0, () => browserViews.allowedSites())
  handle('browser:remove-allowed-site', 2, (_, projectPath, origin) => {
    browserViews.removeAllowedSite(projectPathArg(projectPath), browserOrigin(origin))
  })
  handle('browser:clear-data', 0, async () => {
    await siteIcons.clear()
    await browserViews.clearData()
  })
  handle('browser:site-icons', 0, () => siteIcons.all())
  handle('browser:load-site-icon', 1, (_, url) => siteIcons.link(browserUrl(url)))
  // Records only the site, never an icon: those come from the browser's own pages.
  handle('browser:site-opened', 1, (_, url) => siteIcons.visited(browserUrl(url)))
  handle('browser:external-status', 0, () => externalBrowser.status())
  handle('browser:external-test', 0, () => externalBrowser.testConnection())
  handle('browser:external-disconnect', 0, () => externalBrowser.disconnect())
  handle('browser:external-session-state', 1, (_, id) =>
    externalBrowser.sessionState(sessionId(id)),
  )
  handle('browser:set-session-engine', 2, (_, id, engine) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page) && engine !== 'builtin') {
      throw new Error('Isolated Bot sessions must use Kettu built-in browser')
    }
    if (!(SESSION_BROWSER_ENGINES as readonly unknown[]).includes(engine)) {
      throw new Error('A session browser engine must be builtin, extension or autoconnect')
    }
    const state = externalBrowser.setSessionEngine(page, engine as SessionBrowserEngine)
    if (state.engine === 'builtin') {
      browserViews.reattachVisibleWindow(page)
    }
    onLocalBrowserBound?.(page)
    return state
  })
  handle('browser:set-session-extension-instance', 2, (_, id, instanceId) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) {
      throw new Error('Isolated Bot sessions must use Kettu built-in browser')
    }
    const state = externalBrowser.setSessionExtensionInstance(page, externalInstanceId(instanceId))
    onLocalBrowserBound?.(page)
    return state
  })
  handle('browser:external-chrome-tabs', 1, (_, id) =>
    externalBrowser.listUserChromeTabs(sessionId(id)),
  )
  handle('browser:external-share-tab', 2, async (_, id, targetId) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return externalBrowser.sessionState(page)
    const state = await externalBrowser.shareTab(page, externalTargetId(targetId), {
      makeActive: true,
    })
    onLocalBrowserBound?.(page)
    return state
  })
  handle('browser:external-revoke-tab', 2, (_, id, targetId) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return externalBrowser.sessionState(page)
    return externalBrowser.revokeTab(page, externalTargetId(targetId))
  })
  handle('browser:external-focus-tab', 1, (_, targetId) =>
    externalBrowser.focusTab(externalTargetId(targetId)),
  )
  handle('browser:external-close-tab', 2, (_, id, targetId) => {
    const page = sessionId(id)
    if (browserViews.isReadOnly(page)) return externalBrowser.sessionState(page)
    return externalBrowser.closeSessionTab(page, externalTargetId(targetId))
  })
  handle('browser:external-register-host', 0, () => externalBrowser.registerNativeHost())
  handle('browser:external-set-default-instance', 1, (_, instanceId) =>
    externalBrowser.setDefaultExtensionInstance(externalInstanceId(instanceId)),
  )
  handle('browser:external-ping-instance', 1, (_, instanceId) =>
    externalBrowser.pingExtensionInstance(externalInstanceId(instanceId)),
  )
  handle('browser:extension-update-status', 0, () => browserExtensionUpdater.getStatus())
  handle('browser:check-extension-updates', 0, () =>
    browserExtensionUpdater.check({ manual: true }),
  )
  handle('browser:download-extension-update', 1, (_, target) => {
    let parsedTarget: BrowserExtensionDownloadTarget | undefined
    if (target !== null && target !== undefined) {
      if (!isBrowserExtensionDownloadTarget(target)) {
        throw new Error('"browser:download-extension-update" takes "chrome", "edge" or null')
      }
      parsedTarget = target
    }
    return browserExtensionUpdater.downloadUpdate(parsedTarget)
  })
  handle('browser:reveal-extension-download', 0, () => browserExtensionUpdater.revealDownload())
  handle('browser:dismiss-extension-update', 1, (_, version) => {
    if (version !== null && typeof version !== 'string') {
      throw new Error('"browser:dismiss-extension-update" takes a version string or null')
    }
    if (version !== null && normalizeExtensionVersion(version) === null) {
      throw new Error('"browser:dismiss-extension-update" takes a valid semver version or null')
    }
    return browserExtensionUpdater.dismiss(version)
  })

  on('agent-host:connect', (event) => agentHost.connect(event.sender))
  on('terminal-host:connect', (event) => terminalHost.connect(event.sender))
  on('device-host:connect', (event) => deviceHost.connect(event.sender))
  on('remote-desktop:connect', (event) => connectRemoteDesktop(event.sender))
  on('remote-desktop:open-viewer', (event, sessionId, hostId, params) => {
    if (
      !Number.isSafeInteger(sessionId) ||
      typeof hostId !== 'string' ||
      hostId.trim().length === 0 ||
      hostId.length > 128
    ) {
      return
    }
    remoteHost.openRemoteDesktopViewer(
      event.sender,
      sessionId as number,
      hostId,
      params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
    )
  })
  registerPageClipboardIpc(handle, clipboard)
  handle('screen-windows:list', 0, () => screenWindows.list())
  handle('screen-window:target', 0, ({ event }) => screenWindows.targetOf(event.sender))
  on('screen-window:open', (_, value) => {
    const handover = parseScreenHandover(value)
    if (handover) screenWindows.open(handover)
  })
  on('screen-window:focus', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.focus(hostId)
  })
  on('screen-window:ask-back', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.askBack(hostId)
  })
  on('screen-window:close', (_, value) => {
    const hostId = screenHostId(value)
    if (hostId) screenWindows.close(hostId)
  })
  on('screen-window:taken', (event) => screenWindows.setTaken(event.sender))
  on('screen-window:give-back', (event, value) => {
    const handover = parseScreenHandover(value)
    if (handover) screenWindows.giveBack(event.sender, handover)
  })
  on('screen-window:close-own', (event) => screenWindows.closeOf(event.sender))
  on('host-sessions:connect', (event) => {
    hostSessions.connect(event.sender)
    remoteHost.connectWindowEvents(event.sender)
  })

  registerQuitConfirmationIpc(on, quit)

  on('app:set-unsaved', (event, files) => {
    const valid = unsavedFiles(files)
    if (valid) quit.setUnsaved(event.sender, valid)
    else log.warn('Rejected "app:set-unsaved" with malformed files')
  })

  on('app:set-unsaved-guards', (event, names) => {
    const valid = unsavedGuardNames(names)
    if (valid) quit.setUnsavedGuards(event.sender, valid)
    else log.warn('Rejected "app:set-unsaved-guards" with malformed names')
  })

  on('app:page-visibility', (event, hidden) => {
    if (typeof hidden !== 'boolean') return
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) onPageVisibility?.(window.id, hidden)
  })

  on('window:color-mode', (event, mode) => {
    if (mode !== 'light' && mode !== 'dark') {
      log.warn('Rejected "window:color-mode" with invalid mode')
      return
    }
    const window = BrowserWindow.fromWebContents(event.sender)
    if (window) syncWindowColorMode(window, mode)
  })

  on('window:content', (event, main, side) => {
    const content = windowContent(main, side)
    if (content) onWindowContent?.(event.sender, content)
    else log.warn('Rejected "window:content" with an unknown kind')
  })

  on('app:close-window', (event) => BrowserWindow.fromWebContents(event.sender)?.close())

  registerWindowReloadIpc((window) => {
    reloadMainWindow(window, (target) => browserViews.hideWindow(target))
  })
  registerGitMenuIpc(on)

  on('app:quit-shortcut', (event) => {
    if (process.platform === 'darwin') return
    requestQuitByShortcut({
      triggeredByAccelerator: true,
      window: BrowserWindow.fromWebContents(event.sender),
    })
  })

  on('browser:sessions', (_event, ids) => {
    if (
      !Array.isArray(ids) ||
      ids.length > 100_000 ||
      !ids.every((id) => isValidBrowserSessionId(id))
    ) {
      log.warn('Rejected "browser:sessions" with malformed ids')
      return
    }
    browserViews.setSessions(ids as string[])
    externalBrowser.setSessions(ids as string[])
  })

  on('browser:active-session', (_event, active) => {
    if (active === null) {
      externalBrowser.setActiveSession(null)
      return
    }
    if (typeof active !== 'object' || Array.isArray(active)) {
      log.warn('Rejected "browser:active-session" with malformed payload')
      return
    }
    const rec = active as Record<string, unknown>
    if (
      !isValidBrowserSessionId(rec.sessionId) ||
      (rec.title !== null && typeof rec.title !== 'string') ||
      (rec.agentName !== null && typeof rec.agentName !== 'string') ||
      typeof rec.readOnly !== 'boolean'
    ) {
      log.warn('Rejected "browser:active-session" with invalid fields')
      return
    }
    externalBrowser.setActiveSession({
      sessionId: rec.sessionId,
      title: rec.title === null ? null : rec.title.slice(0, 200),
      agentName: rec.agentName === null ? null : rec.agentName.slice(0, 100),
      readOnly: rec.readOnly,
    })
  })

  on('diagnostics:actions', (event, actions) => {
    const { records, rejected } = parseActionBatch(actions, Date.now())
    const window = BrowserWindow.fromWebContents(event.sender)?.id ?? null
    for (const record of records) {
      actionLog.info(record.name, { ...record.data, window, at: new Date(record.at).toISOString() })
    }
    if (rejected > 0) log.warn(`Rejected ${rejected} action record(s) from a window`)
  })

  on('perf:interactive', () => {
    const ms = Math.round(process.uptime() * 1000)
    if (launchToInteractiveMs === null) {
      launchToInteractiveMs = ms
      log.info(`perf:interactive ${ms} ms after launch`)
    } else {
      log.info(`perf:interactive again (a reload) at ${ms} ms`)
    }
  })
}

/** The menu bar panel's calls, taken from the panel's own page alone. */
export function registerTrayIpc(panel: TrayPanel, hostAgents: TrayHostAgentsFeed): void {
  on('tray:open', (event, target) => {
    if (panel.owns(event.sender) && isTrayTarget(target)) panel.open(target)
  })
  on('tray:restart', (event) => {
    if (panel.owns(event.sender)) panel.restart()
  })
  on('tray:quit', (event) => {
    if (panel.owns(event.sender)) panel.quit()
  })
  on('tray:hide', (event) => {
    if (panel.owns(event.sender)) panel.hide()
  })
  on('tray:resize', (event, height) => {
    if (panel.owns(event.sender)) panel.resize(height)
  })
  handle('tray:switch', 2, ({ event }, which, action) => {
    if (!panel.owns(event.sender)) {
      throw new Error('Rejected "tray:switch" call from untrusted sender')
    }
    if (!isTraySwitch(which) || !isTraySwitchAction(action)) {
      throw new Error('"tray:switch" takes a switch and an action')
    }
    return panel.switchTile(which, action)
  })
  handle('tray:save-widgets', 1, ({ event }, widgets) => {
    if (!panel.owns(event.sender)) {
      throw new Error('Rejected "tray:save-widgets" call from untrusted sender')
    }
    if (!isTrayWidgetList(widgets)) {
      throw new Error('"tray:save-widgets" takes a valid list of tray widgets')
    }
    return panel.saveWidgets(widgets)
  })
  handle('tray:limits-due', 1, ({ event }, keys) => {
    if (!panel.owns(event.sender)) {
      throw new Error('Rejected "tray:limits-due" call from untrusted sender')
    }
    const parsed = limitKeys(keys)
    if (!parsed) throw new Error('"tray:limits-due" takes a list of account keys')
    return panel.limitsDue(parsed)
  })
  handle('tray:host-agents', 0, ({ event }) => {
    if (!panel.owns(event.sender)) {
      throw new Error('Rejected "tray:host-agents" call from untrusted sender')
    }
    return hostAgents.snapshot()
  })
}

/** Bringing sign-ins from the user's own browsers; nothing these answer holds a cookie's value. */
export function registerSignInIpc(signIns: SignIns): void {
  handle('sign-ins:sources', 0, () => signIns.sources())
  handle('sign-ins:sites', 1, (_, choice) => signIns.sites(signInChoice(choice)))
  handle('sign-ins:bring', 1, (_, request) => signIns.bring(signInRequest(request)))
  handle('sign-ins:cancel', 0, () => signIns.cancel())
  handle('sign-ins:brought', 0, () => signIns.brought())
  handle('sign-ins:remove', 1, (_, site) => signIns.remove(signInSite(site)))
  handle('sign-ins:offer', 1, (_, url) => signIns.offer(offerUrl(url)))
}

/** What a window asks of a pairing with a host of the account, or null when it is not that. */
function discoveredPairOptions(value: unknown): DiscoveredPairOptions | null {
  if (typeof value !== 'object' || value === null) return null
  const { group } = value as Record<string, unknown>
  const parsed = group === undefined ? undefined : parsePairGroup(group)
  if (parsed === null) return null
  return parsed ? { group: parsed } : {}
}
