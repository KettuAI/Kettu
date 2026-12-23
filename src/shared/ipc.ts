import type { ThemeComponentSource } from './theme-components/files'
import type { AccountStatus } from './account'
import type { AgentsApi, HostMethod } from './agent-host'
import type { ProviderImportLink, ProviderImportLinkErrorReason } from './provider-links'
import type {
  ArtifactImportKind,
  ArtifactImportResult,
  ThumbnailPage,
  ThumbnailPart,
} from './artifacts'
import type { PageErrorMessage, SelectMessage } from './artifact-runtime/page-messages'
import type { ArtifactExportFormat } from './artifact-types'
import type { GrantedAttachment } from './attachments'
import type {
  BrowserBounds,
  BrowserConsoleError,
  BrowserConsoleErrorsEvent,
  BrowserDevToolsFreezeResult,
  BrowserDevToolsMode,
  BrowserElementAnnotatedEvent,
  BrowserFindOptions,
  BrowserFindResult,
  BrowserOpenLinkResult,
  BrowserOriginDecision,
  BrowserState,
  ExternalActiveSession,
  ExternalBrowserNotice,
  ExternalBrowserSessionState,
  ExternalBrowserStatus,
  ExternalChromeTabChoice,
  ExternalExtensionPingResult,
  PanePageSizeMode,
  SessionBrowserEngine,
} from './browser'
import type {
  BrowserExtensionDownloadTarget,
  BrowserExtensionUpdateStatus,
} from './browser-extension-updates'
import type {
  ConfigSyncApi,
  ConfigSyncBotTakeoverFallback,
  ConfigSyncDomainKey,
  ConfigSyncRecoveryCodeResult,
  ConfigSyncResolveConflictInput,
  ConfigSyncResolveGateInput,
  ConfigSyncState,
  ConfigSyncTakeoverBotResult,
} from './config-sync'
import type { ControlAgent, ControlOutcome } from './control'
import type { DebugStatus } from './debug'
import type { ComputerPermissionKind, ComputerUseStatus } from './computer-use'
import type { FileAccessStatus, StartAccessRecovery } from './file-access'
import type { EditorApp, EditorList } from './editors'
import type { AttentionNotice, AttentionReminder } from './attention'
import type { BusySession, BusyTerminal } from './host-control'
import type { HostSessionChange } from './host-sessions'
import type { Locale } from './locale'
import type { MarketKeysPatch, MarketKeyState } from './marketplace'
import type { CarriedMedia, CopyImageOptions } from './media'
import type { NotificationSoundPreset, NotificationSoundScenario } from './notification-sounds'
import type { Platform } from './platform'
import type { DeviceActivity } from './remote/activity'
import type { HostAdminMethod, JoinedDevice, JoinedVia } from './remote/host-admin'
import type {
  DiscoveredHosts,
  DiscoveryRequestEvent,
  PairGroup,
  RemoteOffer,
} from './remote/discovery'
import type {
  HostPairingState,
  HostPairStart,
  HostRelayRoute,
  HostsStatus,
  SshAddress,
  SshConfigHosts,
  SshManageResult,
  WslDistros,
  WslManageResult,
  WslStartupMode,
} from './remote/hosts'
import type { PairingState } from './remote/pairing'
import type { RedeemShortPairingResult, ShortPairingCode } from './remote/short-pairing'
import type { ListenChoice } from './remote/listen'
import type { DirectAddress } from './remote/protocol'
import type { RemoteStatus } from './remote/status'
import type { DiscoveredLoopbackPort, UserForwardsStatus } from './remote/user-forwards'
import type { HostInboxStatus, InboxAsk } from './remote/inbox'
import type {
  ClientForwardTunnel,
  DownloadRemoteArchiveInput,
  DownloadRemoteFileInput,
  OpenClientTunnelInput,
  RemoteTransferItem,
  UploadRemoteFileInput,
} from './remote/transfers'
import type {
  AddOwnRelayInput,
  OwnRelayCheck,
  OwnRelayInput,
  UpdateOwnRelayInput,
} from './remote/own-relay'
import type {
  AgentColor,
  RelayRoutingMode,
  SettingsFile,
  SettingsPatch,
  ZoomLevel,
} from './settings'
import type {
  BroughtSite,
  SignInChoice,
  SignInOffer,
  SignInRequest,
  SignInResult,
  SignInSite,
  SignInSource,
} from './signins'
import type {
  ShareAccess,
  SharingConnectResult,
  SharingOpenResult,
  SharingResult,
  SharingStatus,
  SharingTarget,
} from './sharing'
import type {
  ManagedSshServer,
  SshAuditQuery,
  SshAuditRecord,
  SshBatchImportOptions,
  SshBulkUpdatePatch,
  SshCredentialMeta,
  SshCredentialUpsertInput,
  SshConfigDiscoveryResult,
  SshImportCandidate,
  SshKeyFileInspection,
  SshServerUpsertInput,
  SshTrustHostKeyEntry,
  SshVaultSnapshot,
} from './ssh-vault'
import type { AreaCaptureResult } from './area-capture'
import type { GlobalShortcutId, GlobalShortcutStatus } from './shortcuts'
import type {
  CleanableStorageCategoryId,
  StorageCleanResult,
  StorageScanResult,
} from './storage-cleanup'
import type { AgentProvidersApi } from './agent-providers'
import type { ProvidersApi } from './providers'
import type { TerminalMethod, TerminalsApi } from './terminal-host'
import type { DeviceCaptureKind, DevicesApi } from './device-host'
import type {
  RemoteDesktopApi,
  RemoteDesktopBinaryViewerOpenParams,
  RemoteDesktopRemoteMethod,
} from './remote-desktop'
import type { ScreenHandover, ScreenWindowState } from './screen-window'
import type { PreparedReport, ReportFileView, ReportRequest, ReportSubmitResult } from './report'
import type {
  ThemePackageExportOptions,
  ThemePackageExportResult,
  ThemeTweakAssetCategory,
  ThemeTweakAssetResult,
  ThemeTweakSaveInput,
  ThemeTweakSaveResult,
} from './theme-tweaks'
import type { ThemeInstallResult, ThemeMarketplaceInstallResult, ThemesState } from './themes'
import type { IslandState } from './island'
import type { NativePluginId, NativePluginRecord, NativePluginsSnapshot } from './native-plugins'
import type { PluginSlotKey } from './plugin-slot-key'
import type { AgentId, HarnessId } from './thread'
import type {
  TrayHostAgents,
  TraySwitch,
  TraySwitchAction,
  TrayTarget,
  TrayWidgetItem,
} from './tray'
import type { WindowMainKind, WindowSideKind } from './window-content'
import type {
  BetaVerificationSnapshot,
  BetaVoteRequest,
  ReleaseHighlightRequestOptions,
  ReleaseNotes,
  ReleaseNotesRange,
  ReleaseNotesRangeRequestOptions,
  ReleaseNotesRequestOptions,
  UpdateStatus,
} from './updates'

/** Optional configuration passed when creating an added agent. */
export interface AddAgentOptions {
  sharedConfig?: boolean
}

/** How a host of the account is connected to: alone, or in a batch under one code. */
export interface DiscoveredPairOptions {
  group?: PairGroup
}

export interface AppInfo {
  name: string
  version: string
  /** The system and its version, then the architecture, as a bug report names them. */
  system: string
  userDataPath: string
  /** The folder of the log files; absent from hosts older than it. */
  logsPath?: string
  isPackaged: boolean
}

/** Steps to reproduce being recorded, in Unix milliseconds. */
export interface ReportRecording {
  startedAt: number
  endsAt: number
}

/** A bundle prepared, or why not: too large for the range and extras chosen, or failed. */
export type ReportPrepareResult =
  { ok: true; report: PreparedReport } | { ok: false; reason: 'too_large' | 'failed' }

/** Something the user did in a window, for the log: ids, counts and switches, never text. */
export interface ActionReport {
  at: number
  name: string
  data?: Record<string, string | number | boolean | null>
}

/** The system's default browser: its name and a small PNG of its icon; null where unknown. */
export interface DefaultBrowser {
  name: string | null
  icon: string | null // a `data:image/png` URL
}

/** The icon of each site opened from Kettu, as a `data:` URL by origin; null for none. */
export type SiteIconMap = Record<string, string | null>

/** A change to the sites' icons. */
export type SiteIconEvent =
  | { kind: 'set'; origin: string; icon: string | null }
  | { kind: 'removed'; origin: string }
  | { kind: 'cleared' }
  /** An icon loaded for a link's site, which that site has not been opened for. */
  | { kind: 'link'; origin: string; icon: string }

/** What the operating system reports for Kettu's login item right now. */
export interface LoginItemStatus {
  /** A development build cannot register one. */
  available: boolean
  /**
   * Actual operating-system login item state when readable, or `null` when unavailable or
   * unreadable. On macOS, `requires-approval` counts as enabled while awaiting approval.
   */
  enabled: boolean | null
  requiresApproval: boolean
  /** Localized message from the most recent failed login-item sync attempt, if any. */
  error?: string | null
}

/** A file the Files pane holds unsaved edits for, by its project and its path in it. */
export interface UnsavedFile {
  projectPath: string
  path: string
}

/**
 * What main asks a window to confirm before it quits, restarts to update or, on macOS, closes
 * with unsaved files.
 */
export interface QuitRequest {
  id: number
  /** `restart`: the user asked for one, as to turn debug mode on or off. */
  reason: 'quit' | 'update' | 'restart' | 'close'
  sessions: BusySession[]
  terminals: BusyTerminal[]
  unsaved: UnsavedFile[]
  /** Dirty unsaved-guard editor names when main asks this window to confirm them first. */
  unsavedGuards?: string[]
  /** The work may keep running in the background, with the windows closed, instead of stopping. */
  keepRunning: boolean
  /** A restart to update may wait for the working sessions to finish instead of stopping them. */
  whenIdle: boolean
}

/** What a restart would stop, as the update dialog shows it. */
export interface RunningWork {
  sessions: BusySession[]
  terminals: BusyTerminal[]
  /** Linux systemd 服务下为 true，说明重启会通过 KillMode=mixed 一并终止服务 cgroup 内的残留后台进程。 */
  systemdCgroupKill?: boolean
}

/** A project and the origins it always lets agents open, as Settings › Browser lists them. */
export interface AllowedSites {
  projectPath: string
  origins: string[]
}

/** Commands main sends to the renderer, from the app menu or a notification. */
export type AppCommand =
  | { kind: 'open-project' }
  | { kind: 'new-session' }
  | { kind: 'new-session-no-project' }
  /** Settings, at a section and one of its rows when they are named. */
  | { kind: 'open-settings'; section?: string; row?: string }
  /** A device that joined this computer: its page in Settings, asking to remove it. */
  | { kind: 'remove-device'; deviceId: string }
  /** Kettu was started again to debug, while this run is a normal one. */
  | { kind: 'confirm-debug-restart' }
  | { kind: 'toggle-sidebar' }
  | { kind: 'toggle-side-panel' }
  | {
      kind: 'open-session'
      sessionId: string
      entryId?: string
      hostId?: string
      fromDeepLink?: boolean
      /** The reminder this handles, whose notice was opened. */
      reminderId?: string
    }
  /** Put a due reminder off: its notice shows in the window, with the times to pick from. */
  | { kind: 'snooze-reminder'; sessionId: string; reminder: AttentionReminder; title: string }
  /** Read-only navigation to an already-registered project from a `kettu://project` deep link. */
  | { kind: 'open-project-target'; path?: string; id?: string; hostId?: string }
  | { kind: 'open-overview-request'; sessionId: string; entryId: string; enlarge?: boolean }
  | { kind: 'open-task'; taskId: string }
  | { kind: 'open-routines' }
  | { kind: 'open-usage' }
  | { kind: 'open-artifacts' }
  | { kind: 'open-marketplace' }
  /** A `kettu://marketplace/...` link: shows that listing's page and installs nothing. */
  | { kind: 'open-marketplace-listing'; address: string }
  /** What a plugin's line outside the window leads to, by its entry and the line's id. */
  | { kind: 'open-plugin-line'; entry: PluginSlotKey; item?: string }
  /** The sidebar's update card, with its list when it has one. */
  | { kind: 'open-updates' }
  | { kind: 'go-back' }
  | { kind: 'go-forward' }
  | { kind: 'show-history' }
  /** The first Mod+Q (Cmd+Q on macOS, Ctrl+Q on Windows/Linux): say a second one quits. */
  | { kind: 'quit-hint'; countdown: { expiresAt: number; duration: number } | null }
  /** The zoom the View menu or its keys just chose, for the window they were used in. */
  | { kind: 'zoom-hint'; zoom: ZoomLevel }
  /** Cmd+W: the page closes the part used last, else the shown session, else the window. */
  | { kind: 'close'; browser?: true }
  /** Report a problem, from the Help menu or the end of a recording, with its span then. */
  | { kind: 'report-problem'; span?: { from: number; to: number } }
  /** A computer's screen comes back from the window of its own that shows it. */
  | { kind: 'show-screen'; handover: ScreenHandover }
  /** An area capture finished, which `area-capture:take` hands over. */
  | { kind: 'area-captured' }
  /** 主窗口因关闭隐藏、隐藏、最小化或 macOS 应用隐藏而不可见，当前页会话不计为前台已读。 */
  | { kind: 'window-hidden' }
  /** 主窗口恢复可见，重新上报当前前台会话。 */
  | { kind: 'window-shown' }
  /** External `kettu://provider/import` link opened the app to prefill a model provider. */
  | { kind: 'import-provider'; draft: ProviderImportLink }
  /** External `kettu://provider/import` link was malformed and could not be imported. */
  | { kind: 'import-provider-invalid'; reason: ProviderImportLinkErrorReason }

/**
 * `artifact:open`: the artifact's origin URL, without a query, or why it cannot be shown:
 * `not_found` when the host does not know it, `unavailable` when the host cannot answer now,
 * `preview_only` in a client that cannot frame it, as the hosted web client, which shows its preview.
 */
export type ArtifactOpenResult =
  { url: string } | { failed: 'not_found' | 'unavailable' | 'preview_only' }

/** A frame of an artifact tried to leave its origin for an http(s) address, which never loads. */
export interface ArtifactBlockedEvent {
  origin: string // the artifact's, as `artifact:open` gave it, without the path
  url: string
  /** The frame the app holds tried it, and shows an error page now, so the app loads it again. */
  reload: boolean
}

/** The process of an artifact's frame stopped, so the frame shows nothing until it reloads. */
export interface ArtifactStoppedEvent {
  origin: string
}

/** A frame the app's page holds on an artifact origin loaded an error answer instead of its page. */
export interface ArtifactFrameFailedEvent {
  origin: string
  /** The address the frame loaded, its file's. */
  url: string
  /** The answer's HTTP status: 404 for a file the host cannot read, 503 for a host not reached. */
  status: number
}

/** A frame the app's page holds on an artifact origin loaded another page, as a link in it led. */
export interface ArtifactNavigatedEvent {
  origin: string
  /** The address the frame loaded. */
  url: string
}

/** A page on an artifact origin the window opened reported a pick; the page's data, checked. */
export interface ArtifactSelectedEvent {
  origin: string // as `artifact:open` gave it, without the path
  message: SelectMessage
}

/** An uncaught error of a page's own script, from a frame of an origin the window opened. */
export interface ArtifactPageErrorEvent {
  origin: string // as `artifact:open` gave it, without the path
  message: PageErrorMessage
}

/** One page of a canvas, by the protocol's numbers, at its own size, for `artifact:png`. */
export interface ArtifactPngPage {
  page: { group: number; index: number; file?: string } | null
  width: number
  height: number
}

/** An app shortcut typed while a page's frame had focus, which main passes to the app's page. */
export interface ForwardedKey {
  key: string
  code: string
  shiftKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  /** 按住快捷键触发的系统自动连发标记，用于防止长按 Ctrl+Q 误判为第二次按下。 */
  repeat?: boolean
  /** The session whose side panel's browser page had focus, when the key was typed there. */
  browserSession?: string
}

/** A rectangle of the page in CSS pixels, as `getBoundingClientRect` gives it. */
export interface PageRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ThemeAssetPayload {
  mimeType: string
  dataBase64: string
}

export interface PowerState {
  onBattery: boolean
  lowPower: boolean
}

export type AppIconDockStatus = 'unsupported' | 'not-pinned' | 'active' | 'legacy-pin' | 'unknown'

export type AppIconBundleStatus =
  'unsupported' | 'idle' | 'applied' | 'reset' | 'unwritable' | 'not-packaged' | 'failed'

/** Request/response contract of every `ipcRenderer.invoke` channel, keyed by channel name. */
export interface IpcInvokeContract {
  'screen-windows:list': { args: []; result: ScreenWindowState[] }
  /** What the calling window, one that shows a computer's screen, is to show. */
  'screen-window:target': { args: []; result: ScreenHandover | null }
  'app:get-info': { args: []; result: AppInfo }
  /** Whether the user is at the computer and the calling window is the one they look at. */
  'app:user-at-window': { args: []; result: boolean }
  'app:default-browser': { args: []; result: DefaultBrowser }
  'app:dock-icon-status': { args: []; result: AppIconDockStatus }
  'app:bundle-icon-status': { args: []; result: AppIconBundleStatus }
  'app:capture-rect': { args: [rect: PageRect]; result: Uint8Array | null }
  // true stops the work and goes on, false stays, 'background' closes the windows and keeps it running.
  'app:respond-quit': {
    args: [id: number, answer: boolean | 'background' | 'when-idle']
    result: void
  }
  'settings:get': { args: []; result: SettingsFile }
  'settings:update': { args: [patch: SettingsPatch]; result: SettingsFile }
  'login-item:status': { args: []; result: LoginItemStatus }
  'themes:get': { args: []; result: ThemesState }
  'themes:refresh': { args: []; result: ThemesState }
  'themes:install': { args: []; result: ThemeInstallResult }
  'themes:install-folder': { args: []; result: ThemeInstallResult }
  // `token`: from the `conflict` answer of the last `themes:install`.
  'themes:replace': { args: [token: string]; result: ThemeInstallResult }
  'themes:remove': { args: [id: string]; result: void }
  // `text`: a whole theme file, which main checks before the save dialog; the saved path, or null
  // when cancelled.
  'themes:export': { args: [text: string]; result: string | null }
  'themes:reveal': { args: [id: string]; result: void }
  // Downloads and validates a theme package from the Kettu Marketplace before writing anything.
  'themes:install-marketplace': {
    args: [listingId: string, options?: { update?: boolean; use?: boolean }]
    result: ThemeMarketplaceInstallResult
  }
  'themes:read-css': { args: [id: string]; result: string | null }
  'themes:read-components': { args: [id: string]; result: ThemeComponentSource[] }
  'themes:read-tweak-css': { args: [id: string]; result: string }
  'themes:read-code-theme': { args: [id: string, asset: string]; result: string | null }
  'themes:set-tweak': {
    args: [id: string, input: ThemeTweakSaveInput]
    result: ThemeTweakSaveResult
  }
  'themes:clear-tweak': { args: [id: string]; result: ThemesState }
  'themes:pick-tweak-asset': {
    args: [id: string, category: ThemeTweakAssetCategory]
    result: ThemeTweakAssetResult
  }
  'themes:remove-tweak-asset': { args: [id: string, asset: string]; result: ThemesState }
  'themes:export-package': {
    args: [options: ThemePackageExportOptions]
    result: ThemePackageExportResult
  }
  'themes:enter-safe-mode': { args: []; result: ThemesState }
  'themes:exit-safe-mode': { args: [keepBuiltin: boolean]; result: ThemesState }
  'power:get': { args: []; result: PowerState }
  // `url`: a trusted GitHub or Gravatar avatar URL; null when it is none or did not load.
  'avatars:load': { args: [url: string]; result: string | null }
  'dialog:open-project': { args: []; result: string | null }
  'dialog:choose-scratch-root': { args: [defaultPath: string | null]; result: string | null }
  'dialog:choose-repository': { args: [defaultPath: string | null]; result: string | null }
  'dialog:choose-agent-binary': { args: [harnessId: HarnessId]; result: string | null }
  'agents:use-found-binary': { args: [harnessId: HarnessId, path: string]; result: void }
  // A folder for an agent to add, which `settings:add-agent` then accepts; null when cancelled.
  'dialog:choose-agent-folder': { args: []; result: string | null }
  'dialog:choose-mcpb-file': { args: []; result: string | null }
  'dialog:choose-extension-file': { args: []; result: string | null }
  'dialog:choose-publish-zip': { args: []; result: string | null }
  // A folder or file of the user's for a setting, starting at the one it holds now.
  'dialog:choose-path': {
    args: [kind: 'folder' | 'file', current: string | null]
    result: string | null
  }
  'dialog:choose-migration-folder': { args: [defaultPath: string | null]; result: string | null }
  'dialog:choose-migration-package': {
    args: [mode: 'auto' | 'file' | 'folder']
    result: string | null
  }
  // `folder`: one the dialog returned, or null for a new folder Kettu makes. Resolves to the id.
  'settings:add-agent': {
    args: [
      harnessId: HarnessId,
      name: string,
      folder: string | null,
      options: AddAgentOptions | null,
    ]
    result: AgentId
  }
  'settings:rename-agent': { args: [agentId: AgentId, name: string]; result: void }
  'settings:set-agent-color': { args: [agentId: AgentId, color: AgentColor]; result: void }
  'settings:set-agent-shared-config': {
    args: [agentId: AgentId, sharedConfig: boolean]
    result: void
  }
  // `trash`: move the folder Kettu made for the agent to the trash.
  'settings:remove-agent': { args: [agentId: AgentId, trash: boolean]; result: void }
  'dialog:choose-shell': { args: []; result: string | null }
  // `title`: the session's, which names the file; the path written, false when cancelled.
  'dialog:export-conversation': { args: [title: string, markdown: string]; result: string | false }
  // `name`: suggested file stem; `format`: csv or json; the path written, false when cancelled.
  'dialog:export-usage': {
    args: [name: string, format: 'csv' | 'json', content: string]
    result: string | false
  }
  // `name`: the zip's file name, as the Bot's host gave it; the path written, false when cancelled.
  'dialog:export-bot': { args: [name: string, zip: ArrayBuffer]; result: string | false }
  'dialog:export-file': { args: [name: string, content: ArrayBuffer]; result: string | false }
  // Copies a file from a local Bot's workspace to where the save dialog chooses; false if cancelled.
  'dialog:save-bot-file': { args: [botId: string, path: string]; result: boolean }
  // `defaultPath`: the folder the dialog opens in, the session's; an empty list when cancelled.
  'dialog:add-attachments': {
    args: [kind: 'files' | 'folder', defaultPath: string | null]
    result: GrantedAttachment[]
  }
  // Paths the preload read off dropped or pasted files, granted as the dialog's are; in their
  // order, null for one that is neither a file nor a folder.
  'attachments:grant': { args: [paths: string[]]; result: (GrantedAttachment | null)[] }
  // Every file copied in the file manager, granted in the order copied, when the clipboard lists
  // `pastedPath`, the first file a paste carried; null when it lists no files or not that one.
  'attachments:clipboard-files': {
    args: [pastedPath: string]
    result: GrantedAttachment[] | null
  }
  'diagnostics:clear-verbose': { args: []; result: void }
  'storage:scan': { args: []; result: StorageScanResult }
  'storage:clean': { args: [categories: CleanableStorageCategoryId[]]; result: StorageCleanResult }
  'debug:get': { args: []; result: DebugStatus }
  // true restarts in debug mode, false normally; through the quit flow, which may ask first.
  'debug:restart': { args: [debug: boolean]; result: void }
  // A problem report: the window's screenshot first, then this computer's bundle or one another
  // host sent, its files to view, and saving or dropping it.
  'report:capture': { args: []; result: void }
  'report:prepare': { args: [request: ReportRequest]; result: ReportPrepareResult }
  'report:adopt': { args: [zip: string]; result: ReportPrepareResult }
  'report:view': { args: [id: string, path: string]; result: ReportFileView }
  'report:save': { args: [id: string]; result: string | null }
  'report:discard': { args: [id: string]; result: void }
  'report:submit': { args: [id: string]; result: ReportSubmitResult }
  'report:recording': { args: []; result: ReportRecording | null }
  'report:record': { args: [on: boolean]; result: ReportRecording | null }
  // When the last run ended unexpectedly, until the notice of it is dismissed.
  'report:crash-notice': { args: []; result: number | null }
  'report:dismiss-crash-notice': { args: []; result: void }
  'shell:show-data-folder': { args: []; result: void }
  'shell:show-item': { args: [path: string, withinRoot?: string]; result: void }
  'shell:locate-item': { args: [path: string]; result: void }
  'shell:open-file': { args: [path: string, withinRoot?: string]; result: void }
  'editors:list': { args: []; result: EditorList }
  // `editorId`: one `editors:list` gave; `path`: an existing file or folder, absolute.
  'editors:open': { args: [editorId: string, path: string]; result: void }
  // Opens `path` in the best available editor, or the macOS default app for files when unset.
  'editors:open-default': { args: [path: string]; result: void }
  // Asks for an app and opens `path` in it; null when the dialog was cancelled.
  'editors:choose': { args: [path: string]; result: EditorApp | null }
  // A media URL main still grants, never a path; copy and save also take the bytes the thread
  // carries. `media:save-as` is false when the save dialog was cancelled.
  'media:copy-image': {
    args: [source: string | CarriedMedia, options: CopyImageOptions | null]
    result: void
  }
  'media:save-as': { args: [source: string | CarriedMedia]; result: boolean }
  'media:reveal': { args: [url: string]; result: void }
  'media:open-external': { args: [url: string]; result: void }
  'notifications:test': { args: []; result: boolean }
  'notifications:preview-sound': {
    args: [sound: NotificationSoundPreset, scenario: NotificationSoundScenario | null]
    result: boolean
  }
  'island:status': { args: []; result: IslandState }
  'island:retry': { args: []; result: void }
  /** 客户端原生插件（Tier 3）：列出、安装、卸载、启停与重启本机原生插件。 */
  'native-plugins:list': { args: []; result: NativePluginRecord[] }
  /** A recalled plugin is installed or turned on only with that recall's id as the user's yes. */
  'native-plugins:install': {
    args: [id: NativePluginId, acceptRecall: string | null]
    result: NativePluginRecord
  }
  'native-plugins:uninstall': { args: [id: NativePluginId]; result: NativePluginRecord }
  'native-plugins:set-enabled': {
    args: [id: NativePluginId, enabled: boolean, acceptRecall: string | null]
    result: NativePluginRecord
  }
  'native-plugins:restart': { args: [id: NativePluginId]; result: NativePluginRecord }
  'native-plugins:check-updates': {
    args: [id?: NativePluginId | null]
    result: NativePluginRecord[]
  }
  'native-plugins:update': { args: [id: NativePluginId]; result: NativePluginRecord }
  'native-plugins:defer-update': {
    args: [id: NativePluginId, defer: boolean]
    result: NativePluginRecord
  }
  'native-plugins:rollback': { args: [id: NativePluginId]; result: NativePluginRecord }
  'update:get-status': { args: []; result: UpdateStatus }
  'update:check': { args: []; result: UpdateStatus }
  'update:download': { args: []; result: void }
  'update:cancel': { args: []; result: void }
  'update:restart': { args: []; result: void }
  'update:running-work': { args: []; result: RunningWork }
  'update:restart-confirmed': { args: []; result: void }
  'update:restart-when-idle': { args: []; result: void }
  'update:cancel-restart-when-idle': { args: []; result: void }
  'update:dismiss': { args: []; result: void }
  'update:skip': { args: [version: string | null]; result: UpdateStatus }
  'update:release-notes': {
    args: [version: string, options?: ReleaseNotesRequestOptions]
    result: ReleaseNotes
  }
  'update:release-notes-range': {
    args: [version: string, options?: ReleaseNotesRangeRequestOptions]
    result: ReleaseNotesRange
  }
  'update:release-notes-highlight': {
    args: [version: string, options: ReleaseHighlightRequestOptions]
    result: string | null
  }
  'update:beta-status': { args: [revalidate?: boolean]; result: BetaVerificationSnapshot }
  'update:beta-vote': { args: [input: BetaVoteRequest]; result: BetaVerificationSnapshot }
  'update:dismiss-beta-prompt': { args: []; result: BetaVerificationSnapshot }
  'update:snooze-beta-prompt': { args: []; result: BetaVerificationSnapshot }
  'agent-host:restart': { args: []; result: void }
  'terminal-host:restart': { args: []; result: void }
  'terminal-host:running': { args: []; result: boolean }
  'device-host:restart': { args: []; result: void }
  // A screenshot or recording of a mobile device, kept in Downloads; the path it was written to.
  'devices:save-capture': {
    args: [device: string, kind: DeviceCaptureKind, data: ArrayBuffer]
    result: string
  }
  'artifact:open': { args: [id: string]; result: ArtifactOpenResult }
  'artifact:close': { args: [url: string]; result: void }
  /** Registers an isolated Tier-2 GenUI HTML document bound to the calling window and returns its URL. */
  'genui:open-frame': { args: [html: string]; result: string }
  /** The same for a plugin's own page, under its stricter policy. */
  'genui:open-plugin-frame': { args: [html: string]; result: string }
  /** Releases and revokes an isolated Tier-2 GenUI frame URL previously opened by the calling window. */
  'genui:close-frame': { args: [url: string]; result: void }
  'artifact:thumbnail': {
    args: [id: string, version: number, layout: ThumbnailPage[] | null]
    result: string | null
  }
  'artifact:part-thumbnail': {
    args: [id: string, version: number, part: ThumbnailPart]
    result: string | null
  }
  'artifact:open-external': { args: [id: string, version: number]; result: void }
  'artifact:reveal': { args: [id: string, version: number]; result: void }
  // The path written; false when the user cancelled the save dialog.
  'artifact:export': { args: [id: string, version: number]; result: string | false }
  // A page's image as a base64 PNG, for a message to an agent; null when it cannot render.
  'artifact:page-image': {
    args: [
      id: string,
      version: number,
      page: ArtifactPngPage['page'],
      size: { width: number; height: number },
    ]
    result: string | null
  }
  // `name` is the file's default name; false when the user cancelled the save dialog.
  'artifact:png': {
    args: [
      id: string,
      version: number,
      page: ArtifactPngPage['page'],
      size: { width: number; height: number },
      name: string,
    ]
    result: boolean
  }
  // `sheet`: for CSV, the workbook's sheet to write, from 0; null for the first.
  'artifact:export-as': {
    args: [id: string, version: number, format: ArtifactExportFormat, sheet: number | null]
    result: string | false
  }
  // `project`: a registered project's folder, or null for No project.
  'artifact:import': {
    args: [project: string | null, kind: ArtifactImportKind]
    result: ArtifactImportResult
  }
  'account:status': { args: []; result: AccountStatus }
  // Reads the account again, refreshing the tokens when needed.
  'account:check': { args: []; result: AccountStatus }
  // Opens the browser at the sign-in page; the rest follows as `account:changed`.
  'account:sign-in': { args: []; result: AccountStatus }
  'account:cancel-sign-in': { args: []; result: AccountStatus }
  'account:sign-out': { args: []; result: AccountStatus }
  'sharing:status': { args: []; result: SharingStatus }
  'sharing:refresh': { args: []; result: SharingStatus }
  // `accountId`: the account the user chose, or null to use the one the token reaches.
  'sharing:connect': {
    args: [token: string, accountId: string | null]
    result: SharingConnectResult
  }
  'sharing:remove': { args: []; result: SharingStatus }
  // The switch for publishing to Kettu on its own; answering the one-time notice turns it on or off.
  'sharing:set-auto': { args: [enabled: boolean]; result: SharingResult }
  // Main reads the version's HTML from the host, so the page never comes from the renderer.
  'sharing:publish': {
    args: [
      id: string,
      version: number,
      target: SharingTarget,
      access: ShareAccess,
      code: string | null,
    ]
    result: SharingResult
  }
  'sharing:update': { args: [id: string, version: number]; result: SharingResult }
  'sharing:set-access': {
    args: [id: string, access: ShareAccess, code: string | null]
    result: SharingResult
  }
  'sharing:set-code': { args: [id: string, code: string]; result: SharingResult }
  'sharing:new-code': { args: [id: string]; result: SharingResult }
  'sharing:open-link': { args: [id: string]; result: SharingOpenResult }
  'sharing:visitors': { args: [id: string]; result: number | null }
  'sharing:unpublish': { args: [id: string]; result: SharingResult }
  // Fills or clears inputs of a server the settings keep; answers which inputs are set, never values.
  'marketplace:set-keys': { args: [patch: MarketKeysPatch]; result: MarketKeyState }
  'marketplace:set-agent-env': {
    args: [agentId: string, variable: string, value: string | null]
    result: void
  }
  'ssh-vault:get': { args: []; result: SshVaultSnapshot }
  'ssh-vault:set-enabled': { args: [enabled: boolean]; result: SshVaultSnapshot }
  'ssh-vault:upsert-server': { args: [input: SshServerUpsertInput]; result: ManagedSshServer }
  'ssh-vault:bulk-update-servers': {
    args: [ids: string[], patch: SshBulkUpdatePatch]
    result: SshVaultSnapshot
  }
  'ssh-vault:delete-servers': { args: [ids: string[]]; result: SshVaultSnapshot }
  'ssh-vault:trust-host-keys': {
    args: [entries: SshTrustHostKeyEntry[]]
    result: SshVaultSnapshot
  }
  'ssh-vault:upsert-credential': {
    args: [input: SshCredentialUpsertInput]
    result: SshCredentialMeta
  }
  'ssh-vault:delete-credential': { args: [id: string]; result: SshVaultSnapshot }
  'ssh-vault:discover-config': {
    args: []
    result: SshConfigDiscoveryResult
  }
  'ssh-vault:import-servers': {
    args: [candidates: SshImportCandidate[], options?: SshBatchImportOptions]
    result: { imported: ManagedSshServer[]; skipped: string[] }
  }
  'ssh-vault:query-audit': { args: [query?: SshAuditQuery]; result: SshAuditRecord[] }
  'ssh-vault:export-audit': { args: []; result: string }
  'ssh-vault:open-config': { args: [serverId?: string]; result: void }
  'ssh-vault:choose-key-file': { args: [defaultPath?: string]; result: string | null }
  'ssh-vault:inspect-key-file': { args: [filePath: string]; result: SshKeyFileInspection }
  'remote:status': { args: []; result: RemoteStatus }
  // A pairing code for this page, voiding any other; null while remote access is not on. Its
  // progress comes as `remote:pairing` under the id.
  'remote:pair': { args: []; result: number | null }
  'remote:pair-close': { args: [codeId: number]; result: void }
  'remote:pair-answer': { args: [codeId: number, add: boolean, name: string]; result: void }
  // Short-lived 8-character alias for a pairing link backed by the Kettu account service.
  'remote:short-code-create': {
    args: [link: string, expiresAt: number]
    result: ShortPairingCode | null
  }
  'remote:short-code-redeem': { args: [code: string]; result: RedeemShortPairingResult }
  'remote:short-code-revoke': { args: [code: string]; result: void }
  // The discovery request the owner is asked about now, for a window that opens after it came.
  'remote:discovery-pending': { args: []; result: DiscoveryRequestEvent | null }
  'remote:discovery-answer': {
    args: [requestId: number, add: boolean, name: string]
    result: 'gone' | null
  }
  // Whether to let another client of the account use this computer: null when nothing is asked.
  'remote:offer': { args: []; result: RemoteOffer | null }
  // Turn on turns remote access on; either answer is kept for every client asked about with it.
  'remote:answer-offer': { args: [clientId: string, turnOn: boolean]; result: void }
  // Null once done, else a code the page words in the user's language.
  'remote:rename-device': { args: [id: string, name: string]; result: 'not_renamed' | null }
  'remote:remove-device': { args: [id: string]; result: 'not_removed' | null }
  // Ends the device's connections; it stays paired and may connect again a little later.
  'remote:disconnect-device': { args: [id: string]; result: 'not_disconnected' | null }
  'remote:activity': { args: [id: string]; result: DeviceActivity[] }
  'remote:reset': { args: []; result: void }
  // Listens for direct connections again on the same port, as after the port was in use.
  'remote:retry-direct': { args: []; result: void }
  // This computer's interfaces and addresses, to pick where direct connections listen.
  'remote:listen-choices': { args: []; result: ListenChoice[] }
  // Tries every relay now, as after a conflict with another copy of Kettu or an error.
  'remote:retry-relay': { args: []; result: void }
  // Measures latency to every official relay region and refreshes host region status.
  'remote:measure-relays': { args: []; result: void }
  'remote:use-own-relay': { args: [input: OwnRelayInput]; result: OwnRelayCheck }
  'remote:add-own-relay': { args: [input: AddOwnRelayInput]; result: OwnRelayCheck }
  'remote:update-own-relay': { args: [input: UpdateOwnRelayInput]; result: OwnRelayCheck }
  'remote:remove-own-relay': { args: [id: string]; result: void }
  'remote:reorder-relays': { args: [order: string[]]; result: void }
  'remote:set-relay-mode': { args: [mode: RelayRoutingMode]; result: void }
  /** 查询本机受控回环端口转发实时状态与活跃隧道列表。 */
  'remote:user-forwards-status': { args: []; result: UserForwardsStatus }
  /** 一键断开本机当前所有活跃的受控回环端口转发隧道。 */
  'remote:user-forwards-disconnect-all': { args: []; result: UserForwardsStatus }
  /** 查询本机流式文件收件箱解析目录、磁盘可用余量与最近接收摘要。 */
  'remote:inbox-status': { args: []; result: HostInboxStatus }
  /** 打开系统目录选择弹窗修改本机文件收件箱路径；取消返回 null。 */
  'remote:inbox-choose-dir': { args: []; result: HostInboxStatus | null }
  /** 在系统访达/文件管理器中打开当前本机文件收件箱目录。 */
  'remote:inbox-open-dir': { args: []; result: void }
  // The inbox offers that wait for the user, for a window that opens after they came.
  'remote:inbox-asks-pending': { args: []; result: InboxAsk[] }
  'remote:inbox-answer': { args: [askId: string, receive: boolean]; result: void }
  /** 探测当前主机本机回环监听端口列表。 */
  'remote:list-host-ports': { args: []; result: DiscoveredLoopbackPort[] }
  /** 弹出保存对话框并从远端主机流式下载任意文件到本地。 */
  'remote:download-file': {
    args: [input: DownloadRemoteFileInput]
    result: { transferId: string } | null
  }
  /** 弹出保存对话框并从远端主机流式打包下载文件或目录（ZIP）。 */
  'remote:download-archive': {
    args: [input: DownloadRemoteArchiveInput]
    result: { transferId: string } | null
  }
  /** 弹出文件选择器并向远端主机（收件箱或指定目录）流式上传文件。 */
  'remote:upload-file': {
    args: [input: UploadRemoteFileInput]
    result: { transferIds: string[] } | null
  }
  /** 取消正在进行的内置文件/目录传输。 */
  'remote:cancel-transfer': { args: [transferId: string]; result: void }
  /** 打开一条本机回环端口 -> 远端主机端口的内置转发隧道。 */
  'remote:open-tunnel': { args: [input: OpenClientTunnelInput]; result: ClientForwardTunnel }
  /** 关闭一条内置客户端转发隧道。 */
  'remote:close-tunnel': { args: [tunnelId: string]; result: void }
  /** 列举当前打开的内置客户端转发隧道。 */
  'remote:list-tunnels': { args: [hostId: string | null]; result: ClientForwardTunnel[] }
  /** 经数据面探测指定已配对远端主机的活跃回环监听端口。 */
  'remote:discover-ports': { args: [hostId: string]; result: DiscoveredLoopbackPort[] }
  /** 工作环境配置 E2EE 云同步全量状态与交互通道。 */
  'config-sync:get-state': { args: []; result: ConfigSyncState }
  'config-sync:enable-fresh': {
    args: []
    result: { state: ConfigSyncState; recovery: ConfigSyncRecoveryCodeResult }
  }
  'config-sync:restore-recovery-code': { args: [code: string]; result: ConfigSyncState }
  'config-sync:request-key-handoff': {
    args: [targetHostId: string | null]
    result: ConfigSyncState
  }
  'config-sync:approve-key-handoff': { args: [requestId: string]; result: ConfigSyncState }
  'config-sync:reject-key-handoff': { args: [requestId: string]; result: ConfigSyncState }
  'config-sync:get-recovery-code': { args: []; result: ConfigSyncRecoveryCodeResult }
  'config-sync:set-enabled': { args: [enabled: boolean]; result: ConfigSyncState }
  'config-sync:set-domain-enabled': {
    args: [domain: ConfigSyncDomainKey, enabled: boolean]
    result: ConfigSyncState
  }
  'config-sync:set-bot-personas-backup-only': {
    args: [backupOnly: boolean]
    result: ConfigSyncState
  }
  'config-sync:takeover-bot': {
    args: [botId: string, fallback: ConfigSyncBotTakeoverFallback | null]
    result: ConfigSyncTakeoverBotResult
  }
  'config-sync:set-relay-push-enabled': { args: [enabled: boolean]; result: ConfigSyncState }
  'config-sync:set-auto-trust-handoff': { args: [enabled: boolean]; result: ConfigSyncState }
  'config-sync:set-require-executable-gate': { args: [enabled: boolean]; result: ConfigSyncState }
  'config-sync:set-backend': { args: [backendId: string]; result: ConfigSyncState }
  'config-sync:sync-now': { args: []; result: ConfigSyncState }
  'config-sync:resolve-gate-items': {
    args: [input: ConfigSyncResolveGateInput]
    result: ConfigSyncState
  }
  'config-sync:resolve-conflict': {
    args: [input: ConfigSyncResolveConflictInput]
    result: ConfigSyncState
  }
  'config-sync:restore-snapshot': { args: [snapshotId: string]; result: ConfigSyncState }
  'config-sync:reset-cloud-vault': { args: []; result: ConfigSyncState }
  'hosts:status': { args: []; result: HostsStatus }
  // Pairs with the host of a pasted link, its progress as `hosts:pairing` under the id.
  // When `hostId` is given, only a link for that host is accepted, updating its relay and addresses.
  'hosts:pair': { args: [link: string, hostId: string | null]; result: HostPairStart }
  // The machines of the user's SSH config Add host may add, read again on each call.
  'hosts:ssh-config': { args: []; result: SshConfigHosts }
  // Adds the machine at an SSH address, its progress as `hosts:pairing` under the id; several
  // run at once.
  'hosts:add-ssh': { args: [address: SshAddress]; result: HostPairStart }
  // A key file for an SSH address typed by hand, from the system's file dialog: its path alone.
  'hosts:choose-key-file': { args: []; result: string | null }
  'hosts:pair-close': { args: [pairId: number]; result: void }
  // The account's hosts on the relay that this computer may pair with: paired ones and itself left
  // out.
  'hosts:discover': { args: []; result: DiscoveredHosts }
  // Pairs with a host `hosts:discover` listed, its progress as `hosts:pairing` under the id.
  // `group`: the batch it is connected to with one code.
  'hosts:pair-discovered': {
    args: [relayId: string, options: DiscoveredPairOptions]
    result: HostPairStart
  }
  // This computer's user saw the same code on both screens, or not, which ends the pairing;
  // `reverse`: once added, let that host use this computer too.
  'hosts:pair-match': { args: [pairId: number, match: boolean, reverse: boolean]; result: void }
  // This computer's name on a connected host. Each change answers null once done, else a code
  // the page words in the user's language.
  'hosts:rename': { args: [id: string, name: string]; result: 'not_connected' | null }
  // Local custom display name (alias) for a known host, or null to fall back to its hostname.
  'hosts:set-display-name': {
    args: [id: string, name: string | null]
    result: 'unknown_host' | null
  }
  'hosts:set-addresses': {
    args: [id: string, addresses: DirectAddress[]]
    result: 'unknown_host' | null
  }
  // Per-host relay route preference ('auto', 'own', or 'official').
  'hosts:set-relay-route': {
    args: [id: string, route: HostRelayRoute]
    result: 'unknown_host' | null
  }
  // Forgets the host here; nothing changes on it.
  'hosts:remove': { args: [id: string]; result: 'unknown_host' | null }
  // Disconnects this computer from the host, and keeps it so until the user reconnects it.
  'hosts:disconnect': { args: [id: string]; result: 'unknown_host' | null }
  // Tries the hosts not connected now, without waiting for the next try.
  'hosts:retry': { args: []; result: void }
  // Measures latency to all official relay regions and known hosts' own relays on demand.
  'hosts:measure-relays': { args: []; result: void }
  // A host added over SSH, from its page, over SSH: installs this computer's version there,
  // moves it to another address of the same machine, tries it now, or uninstalls Kettu there and
  // forgets it here.
  'hosts:update-ssh': { args: [id: string]; result: SshManageResult }
  'hosts:change-ssh': { args: [id: string, address: SshAddress]; result: SshManageResult }
  'hosts:reconnect': { args: [id: string]; result: SshManageResult }
  'hosts:uninstall': { args: [id: string, data: boolean]; result: SshManageResult }
  // Local WSL 2 distributions on Windows: discovery, onboarding, lifecycle, updates, and uninstall.
  'hosts:wsl-distros': { args: []; result: WslDistros }
  'hosts:add-wsl': { args: [distro: string, startup: WslStartupMode]; result: HostPairStart }
  'hosts:update-wsl': { args: [id: string]; result: WslManageResult }
  'hosts:wake-wsl': { args: [id: string]; result: WslManageResult }
  'hosts:disconnect-wsl': { args: [id: string]; result: WslManageResult }
  'hosts:set-wsl-startup': { args: [id: string, startup: WslStartupMode]; result: WslManageResult }
  'hosts:uninstall-wsl': { args: [id: string, data: boolean]; result: WslManageResult }
  // The session's agent names the page's pill while a turn uses it.
  'browser:show': {
    args: [sessionId: string, agent: ControlAgent | null, readOnly: boolean]
    result: void
  }
  'browser:hide': { args: [sessionId: string]; result: void }
  // Destroys the page. The session stays, unlike a session leaving the list.
  'browser:close': { args: [sessionId: string]; result: void }
  /** A blank tab, selected; null when the browser holds all the tabs it may. */
  'browser:new-tab': { args: [sessionId: string]; result: string | null }
  /** A tab at the address, selected; null when the browser holds all the tabs it may. */
  'browser:open-tab': { args: [sessionId: string, url: string]; result: string | null }
  'browser:restore-tab': { args: [sessionId: string, url: string]; result: string | null }
  'browser:select-tab': { args: [sessionId: string, tabId: string]; result: void }
  /** Closing the last tab closes the browser. */
  'browser:close-tab': { args: [sessionId: string, tabId: string]; result: void }
  // Takes back the session's agent the use of a tab the user opened, from the tab's menu.
  'browser:revoke-tab': { args: [sessionId: string, tabId: string]; result: void }
  'browser:bounds': { args: [sessionId: string, bounds: BrowserBounds | null]; result: void }
  // Whether a divider that moves or resizes the page is dragged.
  'browser:resizing': { args: [resizing: boolean]; result: void }
  // A URL the renderer normalised; only http(s) ever reaches the page.
  'browser:navigate': { args: [sessionId: string, url: string]; result: void }
  // Opens a session link: activates a matching tab without reloading, else opens a tab.
  'browser:open-link': { args: [sessionId: string, url: string]; result: BrowserOpenLinkResult }
  'browser:back': { args: [sessionId: string]; result: void }
  'browser:forward': { args: [sessionId: string]; result: void }
  'browser:reload': { args: [sessionId: string]; result: void }
  'browser:stop': { args: [sessionId: string]; result: void }
  'browser:open-external': { args: [sessionId: string]; result: void }
  // The size the selected tab's page keeps, picked in the pane; held back while the agent has it.
  'browser:page-size': { args: [sessionId: string, size: PanePageSizeMode]; result: void }
  // Toggles element annotation (pick & highlight) mode on the selected tab; returns active state.
  'browser:set-annotate': { args: [sessionId: string, enabled: boolean]; result: boolean }
  // Starts or steps an in-page text search on the selected tab; returns Electron's request id.
  'browser:find': {
    args: [sessionId: string, text: string, options?: BrowserFindOptions]
    result: number
  }
  // Stops in-page search and clears match highlights on the selected tab.
  'browser:stop-find': { args: [sessionId: string]; result: void }
  // Returns keyboard focus to the selected tab's page view when visible and user-controlled.
  'browser:focus-page': { args: [sessionId: string]; result: void }
  // Opens, detaches, redocks, or closes DevTools for the selected tab; returns resulting mode.
  'browser:set-devtools': {
    args: [sessionId: string, mode: BrowserDevToolsMode]
    result: BrowserDevToolsMode
  }
  // Where the docked DevTools view sits in window pixels; null while no docked slot is mounted.
  'browser:devtools-bounds': {
    args: [sessionId: string, bounds: BrowserBounds | null]
    result: void
  }
  // Reads captured console errors for the selected tab.
  'browser:console-errors': { args: [sessionId: string]; result: BrowserConsoleError[] }
  // Clears captured console errors for the selected tab.
  'browser:clear-console-errors': { args: [sessionId: string]; result: void }
  // The page as it looks now, for the pane to show while an overlay would cover the view.
  'browser:freeze': { args: [sessionId: string]; result: string | null }
  'browser:capture': { args: [sessionId: string]; result: Uint8Array | null }
  'browser:thaw': { args: [sessionId: string]; result: void }
  // The docked DevTools view as it looks now, for the dock to show while an overlay covers it.
  'browser:freeze-devtools': {
    args: [sessionId: string]
    result: BrowserDevToolsFreezeResult | null
  }
  'browser:thaw-devtools': { args: [sessionId: string]; result: void }
  /** Take over: the page is the user's, and the agent's calls wait, until Hand back. */
  'browser:take-over': { args: [sessionId: string]; result: void }
  /** Hand back: the agent goes on with the page. */
  'browser:hand-back': { args: [sessionId: string]; result: void }
  /** Release takeover when the user closes the browser panel while holding the tab. */
  'browser:release-takeover': { args: [sessionId: string]; result: void }
  /** Atomically transfers a draft New session browser context onto a newly created session. */
  'browser:transfer': {
    args: [fromSessionId: string, toSessionId: string, projectPath: string | null]
    result: boolean
  }
  /** Done or Skip on a step the agent asked the user to do on the page. */
  'browser:answer-ask': { args: [sessionId: string, outcome: ControlOutcome]; result: void }
  /** The pane's bar or the thread's card: what the user answered a new site's request. */
  'browser:answer-origin': {
    args: [sessionId: string, requestId: number, decision: BrowserOriginDecision]
    result: void
  }
  /** Answers a pending JavaScript dialog (`alert`, `confirm`, `prompt`, `beforeunload`) on a tab. */
  'browser:answer-dialog': {
    args: [sessionId: string, dialogId: number, accept: boolean, promptText: string | null]
    result: void
  }
  /** Explicitly accepts a pending TLS certificate error on the selected tab for this app run only. */
  'browser:accept-cert-error': {
    args: [sessionId: string, certErrorId: number]
    result: boolean
  }
  /** Revokes an in-memory TLS certificate exception for `origin` and reloads matching tabs. */
  'browser:revoke-cert-exception': {
    args: [sessionId: string, origin: string]
    result: boolean
  }
  /** The user's own browsers and profiles, with how many sites have sign-ins in each. */
  'sign-ins:sources': { args: []; result: SignInSource[] }
  /** A profile's sites with sign-ins; hosts and times only. */
  'sign-ins:sites': { args: [choice: SignInChoice]; result: SignInSite[] }
  /** Copies the chosen sites' cookies into Kettu's browser; on macOS the system asks first. */
  'sign-ins:bring': { args: [request: SignInRequest]; result: SignInResult }
  /** Stops a bring that waits for the keychain. */
  'sign-ins:cancel': { args: []; result: void }
  'sign-ins:brought': { args: []; result: BroughtSite[] }
  /** Signs Kettu's browser out of a brought site. */
  'sign-ins:remove': { args: [site: string]; result: void }
  /** The sign-in another browser has for a page's site, when Kettu's browser lacks one. */
  'sign-ins:offer': { args: [url: string]; result: SignInOffer | null }
  /** This computer as computer use sees it: the driver, and the permissions on macOS. */
  'computer:status': { args: []; result: ComputerUseStatus }
  /** Asks macOS for a permission computer use needs, or opens its pane in System Settings. */
  'computer:request-permission': { args: [kind: ComputerPermissionKind]; result: void }
  /** The icon of an app a session uses, as a data URL; null when the system has none. */
  'computer:app-icon': { args: [path: string]; result: string | null }
  /** Read-only probe of macOS Full Disk Access from a fresh child process. */
  'file-access:status': { args: []; result: FileAccessStatus }
  /** What fixes a local agent start that failed with this error, when macOS privacy blocked it. */
  'file-access:start-recovery': { args: [error: string]; result: StartAccessRecovery | null }
  /** Restarts Kettu to renew its macOS file access, asking first as quitting does. */
  'file-access:restart': { args: []; result: void }
  /** Opens macOS System Settings › Privacy & Security › Full Disk Access. */
  'file-access:open-settings': { args: []; result: void }
  /** Starts a native drag of the running Kettu.app bundle for dropping into System Settings. */
  'file-access:start-app-drag': { args: []; result: boolean }
  /** The sites each project always lets agents open. */
  'browser:allowed-sites': { args: []; result: AllowedSites[] }
  'browser:remove-allowed-site': { args: [projectPath: string, origin: string]; result: void }
  'browser:clear-data': { args: []; result: void }
  'browser:site-icons': { args: []; result: SiteIconMap }
  /** A link's site has no icon yet: main tries the icon at the site's own root. */
  'browser:load-site-icon': { args: [url: string]; result: void }
  /** A link in Kettu opened the address, in either place, so its site counts as opened. */
  'browser:site-opened': { args: [url: string]; result: void }
  /** Probes installed desktop browsers and Chrome 144+ DevToolsActivePort readiness. */
  'browser:external-status': { args: []; result: ExternalBrowserStatus }
  /** Actively tests connecting to Chrome 144+ DevToolsActivePort (may prompt Chrome Allow). */
  'browser:external-test': { args: []; result: ExternalBrowserStatus }
  /** Disconnects the active external Chrome CDP WebSocket. */
  'browser:external-disconnect': { args: []; result: void }
  /** Reads the external browser session snapshot (engine, tabs, private count, control). */
  'browser:external-session-state': {
    args: [sessionId: string]
    result: ExternalBrowserSessionState
  }
  /** Switches a session between built-in browser and external Chrome AutoConnect. */
  'browser:set-session-engine': {
    args: [sessionId: string, engine: SessionBrowserEngine]
    result: ExternalBrowserSessionState
  }
  /** Switches a session directly to a specific connected browser extension profile. */
  'browser:set-session-extension-instance': {
    args: [sessionId: string, instanceId: string]
    result: ExternalBrowserSessionState
  }
  /** Lists open Chrome tabs for the user's own share-tab picker UI (never exposed to agents). */
  'browser:external-chrome-tabs': {
    args: [sessionId: string]
    result: ExternalChromeTabChoice[]
  }
  /** Explicitly shares a user-opened Chrome tab with `sessionId`. */
  'browser:external-share-tab': {
    args: [sessionId: string, targetId: string]
    result: ExternalBrowserSessionState
  }
  /** Revokes a previously shared user Chrome tab from `sessionId`. */
  'browser:external-revoke-tab': {
    args: [sessionId: string, targetId: string]
    result: ExternalBrowserSessionState
  }
  /** Brings a Chrome tab to the foreground in desktop Chrome. */
  'browser:external-focus-tab': { args: [targetId: string]; result: void }
  /** Closes an agent-created Chrome tab (or unshares a user-shared one). */
  'browser:external-close-tab': {
    args: [sessionId: string, targetId: string]
    result: ExternalBrowserSessionState
  }
  /** Syncs kettu-browser-host and registers Native Messaging manifests across Chromium browsers. */
  'browser:external-register-host': { args: []; result: ExternalBrowserStatus }
  /** Sets the default connected extension profile instance for external browser sessions. */
  'browser:external-set-default-instance': {
    args: [instanceId: string]
    result: ExternalBrowserStatus
  }
  /** Pings a specific connected extension profile instance and measures latency. */
  'browser:external-ping-instance': {
    args: [instanceId: string]
    result: ExternalExtensionPingResult
  }
  /** Reads the current offline browser extension update status. */
  'browser:extension-update-status': {
    args: []
    result: BrowserExtensionUpdateStatus
  }
  /** Checks for newer official offline browser extension releases. */
  'browser:check-extension-updates': {
    args: []
    result: BrowserExtensionUpdateStatus
  }
  /** Downloads and verifies the offline browser extension archive for `target` (null = auto-inferred). */
  'browser:download-extension-update': {
    args: [target: BrowserExtensionDownloadTarget | null]
    result: BrowserExtensionUpdateStatus
  }
  /** Reveals the most recently verified downloaded extension archive in Finder / Explorer. */
  'browser:reveal-extension-download': {
    args: []
    result: boolean
  }
  /** Persists or clears the dismissed offline browser extension release version. */
  'browser:dismiss-extension-update': {
    args: [version: string | null]
    result: BrowserExtensionUpdateStatus
  }
  /** Other connected hosts' agents for the menu bar panel, taken from the panel's page alone. */
  'tray:host-agents': { args: []; result: TrayHostAgents[] }
  /** A switch tile's action in the menu bar panel. */
  'tray:switch': { args: [which: TraySwitch, action: TraySwitchAction]; result: void }
  /** Saves the menu bar panel's customized widgets to settings. */
  'tray:save-widgets': { args: [widgets: TrayWidgetItem[]]; result: void }
  /** Current OS registration status of a desktop global shortcut. */
  'shortcuts:global-status': { args: [id: GlobalShortcutId]; result: GlobalShortcutStatus }
  /** Retries OS registration of a configured desktop global shortcut after a failure. */
  'shortcuts:retry-global': { args: [id: GlobalShortcutId]; result: GlobalShortcutStatus }
  /** Starts the system's area capture; its result waits for `area-capture:take`. macOS only. */
  'area-capture:start': { args: []; result: void }
  /** Hands over the oldest finished capture once; null when none waits. */
  'area-capture:take': { args: []; result: AreaCaptureResult | null }
  /** Of the accounts the panel finds old, the keys it may read now. */
  'tray:limits-due': { args: [keys: string[]]; result: string[] }
}

export type IpcInvokeChannel = keyof IpcInvokeContract
export type IpcInvokeArgs<C extends IpcInvokeChannel> = IpcInvokeContract[C]['args']
export type IpcInvokeResult<C extends IpcInvokeChannel> = IpcInvokeContract[C]['result']

/** Events main sends to the renderer, keyed by channel name. */
export interface IpcEventContract {
  /** The windows that each show one computer's screen. */
  'screen-windows:changed': ScreenWindowState[]
  /** To such a window: the main window wants its screen. */
  'screen-window:asked-back': null
  'settings:changed': SettingsFile
  'themes:changed': ThemesState
  'power:changed': PowerState
  'update:changed': UpdateStatus
  'update:beta-changed': BetaVerificationSnapshot
  'app:confirm-quit': QuitRequest
  /** Dismisses an open quit confirmation dialog when resolved remotely or cancelled by main. */
  'app:confirm-quit-resolved': number
  'debug:changed': DebugStatus
  'app:command': AppCommand
  /** To the focused window: a session's turn ended, failed or waits, in place of a notification. */
  'app:attention': AttentionNotice
  /** 主窗口进入或退出 macOS 原生全屏状态（全屏时隐藏红绿灯，供渲染进程收回顶栏左侧占位）。 */
  'window:fullscreen': boolean
  /** The window gained or lost the system's focus. */
  'window:focus': boolean
  'report:recording-changed': ReportRecording | null
  'app:shortcut': ForwardedKey
  'artifact:blocked': ArtifactBlockedEvent
  'artifact:stopped': ArtifactStoppedEvent
  'artifact:frame-failed': ArtifactFrameFailedEvent
  'artifact:navigated': ArtifactNavigatedEvent
  'artifact:selected': ArtifactSelectedEvent
  'artifact:page-error': ArtifactPageErrorEvent
  'account:changed': AccountStatus
  'sharing:changed': SharingStatus
  'ssh-vault:changed': SshVaultSnapshot
  'remote:changed': RemoteStatus
  /** 本机活跃回环端口隧道列表或开关状态实时更新。 */
  'remote:user-forwards-changed': UserForwardsStatus
  /** 本机流式文件收件箱状态或新文件接收摘要实时更新。 */
  'remote:inbox-changed': HostInboxStatus
  /** Sent to every window: all inbox offers that wait for the user, the first to answer first. */
  'remote:inbox-asks': InboxAsk[]
  /** 内置双向文件/目录传输的实时进度与终态推送。 */
  'remote:transfer-event': RemoteTransferItem
  /** 配置 E2EE 云同步状态、待确认门禁、冲突或密钥转交请求实时推送。 */
  'config-sync:changed': ConfigSyncState
  'island:changed': IslandState
  /** 客户端原生插件（Tier 3）列表、下载进度或运行状态变更推送。 */
  'native-plugins:changed': NativePluginsSnapshot
  /** Sent only to the page that opened the code. */
  'remote:pairing': RemotePairingEvent
  /** Sent to every window: a device of the account asks to be added, or that request ended. */
  'remote:discovery': DiscoveryRequestEvent
  /** Sent to every window: the offer to let another client of the account in, or null. */
  'remote:offer': RemoteOffer | null
  'hosts:changed': HostsStatus
  /** Sent only to the page that pasted the link. */
  'hosts:pairing': HostPairingEvent
  'browser:state': BrowserState
  /** Updated external browser state (tabs, connection, control, private count) for a session. */
  'browser:external-state': ExternalBrowserSessionState
  /** 浏览器扩展共享、暂存、收回或拒绝标签时的轻提示事件。 */
  'browser:external-notice': ExternalBrowserNotice
  /** Broadcast whenever offline browser extension update status changes. */
  'browser:extension-update-changed': BrowserExtensionUpdateStatus
  /** Sent when the extension popup requests opening Kettu's in-app extension update guide dialog. */
  'browser:open-extension-update-dialog': { target?: BrowserExtensionDownloadTarget } | null
  /** An agent's first navigation opened a session's page, so the pane may show it. */
  'browser:opened': { sessionId: string }
  /** The user picked a page element in annotation mode to reference in the session composer. */
  'browser:annotated': BrowserElementAnnotatedEvent
  /** Electron's findInPage match progress or clear notification for a session's selected tab. */
  'browser:find-result': BrowserFindResult
  /** Captured console errors updated for a session's selected tab. */
  'browser:console-errors': BrowserConsoleErrorsEvent
  /** A session's agent opened a mobile device, which the pane shows if the panel is free. */
  'devices:opened': { sessionId: string; deviceId: string }
  'terminals:ready': null
  'browser:site-icon': SiteIconEvent
  /** The sites brought from other browsers changed. */
  'sign-ins:changed': BroughtSite[]
  /** To the menu bar panel: it came forward. */
  'tray:shown': null
  /** To the menu bar panel: it was hidden, so it stops following anything until it shows. */
  'tray:hidden': null
  /** A desktop global shortcut's registration status changed. */
  'shortcuts:global-status-changed': { id: GlobalShortcutId; status: GlobalShortcutStatus }
  /** To the menu bar panel: another connected host's agents changed. */
  'tray:host-agents-changed': TrayHostAgents[]
}

export type IpcEventChannel = keyof IpcEventContract

export interface HostPairingEvent {
  pairId: number
  pairing: HostPairingState
}

export interface RemotePairingEvent {
  codeId: number
  pairing: PairingState
}

/** Messages the renderer sends to main without waiting for an answer. */
export interface IpcSendContract {
  'agent-host:connect': []
  'terminal-host:connect': []
  'device-host:connect': []
  'remote-desktop:connect': []
  /** Opens a zero-base64 binary Data Lane viewer MessagePort to a paired remote host. */
  'remote-desktop:open-viewer': [
    sessionId: number,
    hostId: string,
    params?: RemoteDesktopBinaryViewerOpenParams,
  ]
  /** Opens a computer's screen in a window of its own, or shows the one it has. */
  'screen-window:open': [handover: ScreenHandover]
  'screen-window:focus': [hostId: string]
  'screen-window:ask-back': [hostId: string]
  'screen-window:close': [hostId: string]
  /** From such a window's own page. */
  'screen-window:taken': []
  'screen-window:give-back': [handover: ScreenHandover]
  'screen-window:close-own': []
  /** The window's port to the sessions on other hosts, as `host-sessions:port`. */
  'host-sessions:connect': []
  'perf:interactive': []
  'diagnostics:actions': [actions: ActionReport[]]
  /** The page has no `onConfirmQuit` listener, so main asks with a native dialog instead. */
  'app:confirm-quit-unhandled': [id: number]
  /** Every file with unsaved edits, whenever that changes, so quitting can ask without a round trip. */
  'app:set-unsaved': [files: UnsavedFile[]]
  /** Dirty shared unsaved-guard editor names (e.g. Role editor, Bot memory) for close/quit checks. */
  'app:set-unsaved-guards': [names: string[]]
  /** 渲染进程上报当前窗口页面的 document.hidden 状态，用于按窗口独立控制隐藏态推流节拍。 */
  'app:page-visibility': [hidden: boolean]
  /** Windows 渲染端在主题翻转帧上报生效明暗模式，用于将 titleBarOverlay 符号色与页面过渡对齐。 */
  'window:color-mode': [mode: 'light' | 'dark']
  /** What the page shows, by kind only, for the log to name when it stops responding. */
  'window:content': [main: WindowMainKind, side: WindowSideKind | null]
  /** Closes the sender's window, as the menu's Close Window does. */
  'app:close-window': []
  /** Reloads the sender's own main window, allowed even while subframe revocation refuses normal IPC. */
  'app:reload-window': []
  /** Windows/Linux 桌面端按 Ctrl+Q 请求二次按键退出提示或执行退出。 */
  'app:quit-shortcut': []
  /** The sessions the renderer still lists, so a page closes once its session leaves the host. */
  'browser:sessions': [sessionIds: string[]]
  /** 渲染进程同步当前聚焦的会话摘要，供桌面浏览器扩展定位共享目标。 */
  'browser:active-session': [active: ExternalActiveSession | null]
  /** The menu bar panel's calls, which main takes from the panel's own page alone. */
  'tray:open': [target: TrayTarget]
  'tray:quit': []
  'tray:hide': []
  'tray:resize': [height: number]
}

/** Payload of `agent-host:reset`, `terminal-host:reset`, and `device-host:reset`. */
export interface HostResetEvent {
  /** The host crashed too often and stays down until the renderer calls `restart()`. */
  failed: boolean
  /** Main revoked this window's IPC access until it reloads; the host itself may still be running. */
  revoked?: boolean
  /** Why it stays down, for the user, when the host itself could say. */
  reason?: string
}

/** Messages main sends to the preload alone; they are never forwarded to the page. */
export interface PreloadEventContract {
  'agent-host:port': [] // the MessagePort travels in the event's ports
  'agent-host:reset': HostResetEvent
  'terminal-host:port': []
  'terminal-host:reset': HostResetEvent
  'device-host:port': []
  'device-host:reset': HostResetEvent
  'remote-desktop:port': []
  'remote-desktop:viewer-port': [sessionId: number]
  'remote-desktop:reset': HostResetEvent
  'host-sessions:port': []
  /** remote-host 到渲染窗口的高频远端事件直连端口。 */
  'host-events:port': []
}

/** Auto-lock inactivity durations supported by the web client's browser lock screen (0 = off). */
export type WebLockTimeoutMinutes = 0 | 5 | 15 | 30

/** Current state of the browser-local web client lock screen. */
export interface WebLockState {
  enabled: boolean
  autoLockMinutes: WebLockTimeoutMinutes
}

/** Browser-local password lock controls exposed only by the web client builds. */
export interface WebLockApi {
  getState(): Promise<WebLockState>
  enable(password: string, autoLockMinutes?: WebLockTimeoutMinutes): Promise<void>
  changePassword(currentPassword: string, newPassword: string): Promise<void>
  disable(currentPassword: string): Promise<void>
  setAutoLock(minutes: WebLockTimeoutMinutes): Promise<void>
  lock(): void
  onChanged(listener: (state: WebLockState) => void): () => void
}

/** API the preload script exposes to the renderer as `window.kettu`. */
export interface KettuApi {
  /** The system of the device the page runs on, which picks the shortcuts' modifier. */
  platform: Platform
  /** The desktop app's window, or the web client in a browser, which has no main process. */
  client: 'desktop' | 'web'
  /** The hosted web client, signed in to a Kettu account and reaching its hosts through the relay. */
  hosted?: true
  /** The web client a relay the owner runs serves, with no account: it reaches hosts through it. */
  relayPage?: true
  /** The web client's own build version, set only by the web build. */
  clientVersion?: string
  /** Browser-local lock screen controls, defined only in the web client. */
  webLock?: WebLockApi
  /** The system of the host whose paths the page shows: this computer's, or the one connected. */
  hostPlatform(): Platform
  /** The interface language the system's preferred languages pick, for Language › System. */
  systemLocale: Locale
  app: {
    getInfo(): Promise<AppInfo>
    /** Whether the user is at the computer and this window is the one they look at. */
    userAtWindow(): Promise<boolean>
    /** The browser links open in outside Kettu, read once per run. */
    defaultBrowser(): Promise<DefaultBrowser>
    /** Read-only check of whether Kettu's macOS Dock pin has `dock-extra` enabled. */
    dockIconStatus(): Promise<AppIconDockStatus>
    /** Status of the opt-in macOS `.app` bundle icon sync (after any in-flight update settles). */
    bundleIconStatus(): Promise<AppIconBundleStatus>
    /** That part of this window as it is on screen, as PNG bytes; null where it cannot be read. */
    captureRect(rect: PageRect): Promise<Uint8Array | null>
    respondQuit(id: number, answer: boolean | 'background' | 'when-idle'): Promise<void>
    onConfirmQuit(listener: (request: QuitRequest) => void): () => void
    onConfirmQuitResolved(listener: (id: number) => void): () => void
    setUnsaved(files: UnsavedFile[]): void
    setUnsavedGuards(names: string[]): void
    setPageVisibility?(hidden: boolean): void
    /** 渲染端在主题翻转帧通知主进程对齐原生窗口主题色（仅 Windows 桌面端生效）。 */
    syncColorMode?(mode: 'light' | 'dark'): void
    /** Tells main what the page shows, by kind only. */
    reportContent?(main: WindowMainKind, side: WindowSideKind | null): void
    closeWindow(): void
    /** Reloads the current app window without restarting background hosts. */
    reloadWindow(): void
    /** Windows/Linux 桌面端通过 Ctrl+Q 触发与 macOS Cmd+Q 一致的二次按键退出流程。 */
    quitByShortcut(): void
    onCommand(listener: (command: AppCommand) => void): () => void
    /** 订阅主窗口原生全屏态变更（仅 macOS 桌面端派发，用于同步红绿灯占位）。 */
    onFullScreen?(listener: (fullScreen: boolean) => void): () => void
    /** Whether the window has the system's focus, replayed to a new listener; desktop only. */
    onWindowFocus?(listener: (focused: boolean) => void): () => void
    /** A session's turn ended, failed or waits for the user while this window is in front. */
    onAttention(listener: (notice: AttentionNotice) => void): () => void
    reportInteractive(): void
    /** App shortcuts typed in an artifact's frame, which the page itself never sees. */
    onShortcut(listener: (key: ForwardedKey) => void): () => void
  }
  artifacts: {
    /** Lets the window frame the artifact, if the host knows it. */
    open(id: string): Promise<ArtifactOpenResult>
    /** Undoes one `open`, once the frame is gone. */
    close(url: string): Promise<void>
    /**
     * A version's card image as a `data:` URL, or null when it could not render. A canvas passes
     * its pages laid out, which main cannot find without parsing the HTML.
     */
    thumbnail(id: string, version: number, layout: ThumbnailPage[] | null): Promise<string | null>
    /**
     * The image of one frame, one slide, or a document in one theme, as a `data:` URL; null when
     * it could not render, or the version has no such part.
     */
    partThumbnail(id: string, version: number, part: ThumbnailPart): Promise<string | null>
    /** Opens a copy of the version in the default browser, outside the app's isolation. */
    openExternal(id: string, version: number): Promise<void>
    /** Selects a copy of the version in the system file manager, as `openExternal` would open it. */
    reveal(id: string, version: number): Promise<void>
    /**
     * Asks where to save the version: its HTML file, or a folder for its files when it has
     * several. The path written, true where a browser saved it, or false when the user cancelled.
     */
    export(id: string, version: number): Promise<string | boolean>
    /**
     * Asks where to save a typed version in one of its type's formats, converted on the host:
     * one file, or a folder for Markdown with pictures. Resolves as `export` does. `sheet` is the
     * workbook's sheet a CSV holds, from 0; the first when left out.
     */
    exportAs(
      id: string,
      version: number,
      format: ArtifactExportFormat,
      sheet?: number,
    ): Promise<string | boolean>
    /**
     * Asks for an HTML file or a folder with an `index.html` and makes it an artifact in the
     * project, or in No project when null; null when the user cancelled.
     */
    import(project: string | null, kind: ArtifactImportKind): Promise<ArtifactImportResult>
    onBlocked(listener: (event: ArtifactBlockedEvent) => void): () => void
    onStopped(listener: (event: ArtifactStoppedEvent) => void): () => void
    onFrameFailed(listener: (event: ArtifactFrameFailedEvent) => void): () => void
    /** A page the app's own frames loaded, as a link in an artifact's page led. */
    onNavigated(listener: (event: ArtifactNavigatedEvent) => void): () => void
    /** A page's pick, from a frame of an origin this window opened. */
    onSelected(listener: (event: ArtifactSelectedEvent) => void): () => void
    /** The errors of the pages' own scripts in frames of the origins this window opened. */
    onPageError(listener: (event: ArtifactPageErrorEvent) => void): () => void
    /**
     * Renders a page of the version at its own size, apart from the window, and saves it as a PNG
     * where the user says; false when they cancelled. Only a desktop host renders one.
     */
    png(
      id: string,
      version: number,
      page: ArtifactPngPage['page'],
      size: { width: number; height: number },
      name: string,
    ): Promise<boolean>
    /** Renders a page as `png` does and hands its image back, base64, for a message to an agent. */
    pageImage(
      id: string,
      version: number,
      page: ArtifactPngPage['page'],
      size: { width: number; height: number },
    ): Promise<string | null>
  }
  /** Desktop isolated frames for GenUI micro-apps and plugins' own pages; absent in the web client. */
  genui?: {
    /** Registers an isolated HTML document bound to this window and returns its `kettu-genui://` URL. */
    openFrame(html: string): Promise<string>
    /** The same for a plugin's own page, under its stricter policy. */
    openPluginFrame(html: string): Promise<string>
    /** Revokes and frees a previously opened `kettu-genui://` frame URL. */
    closeFrame(url: string): Promise<void>
  }
  /** The Kettu account; main holds its tokens and makes every request. */
  account: {
    /** What main knows, without the network. */
    status(): Promise<AccountStatus>
    /** Reads the account again; a sign-in the service ended comes back signed out, saying why. */
    check(): Promise<AccountStatus>
    signIn(): Promise<AccountStatus>
    cancelSignIn(): Promise<AccountStatus>
    /** Signs out at the service and forgets the sign-in here. */
    signOut(): Promise<AccountStatus>
    /**
     * The hosted web client's other way out, for a shared computer: asks the hosts to remove this
     * browser, signs out, and clears all the browser keeps; the page then starts over.
     */
    signOutAndClear?(): Promise<void>
    onChanged(listener: (status: AccountStatus) => void): () => void
  }
  /** Publishing artifacts online; main holds the account's token and makes every request. */
  sharing: {
    status(): Promise<SharingStatus>
    /** Reads the Kettu account's pages and storage from the service again. */
    refresh(): Promise<SharingStatus>
    /**
     * Checks the token with Cloudflare and connects the account it reaches; with an account ID, the
     * one chosen.
     */
    connect(token: string, accountId: string | null): Promise<SharingConnectResult>
    /** Forgets the account and its token; published pages stay as they are. */
    remove(): Promise<SharingStatus>
    /**
     * Publishes to the target, at the level a Kettu page takes; an artifact already published is
     * updated where it lives.
     */
    publish(
      id: string,
      version: number,
      target: SharingTarget,
      access: ShareAccess,
      code?: string | null,
    ): Promise<SharingResult>
    /** Puts the version on the artifact's page, at the same URL. */
    update(id: string, version: number): Promise<SharingResult>
    /** Changes who can open a Kettu page, at the same URL; optionally sets a custom access code. */
    setAccess(id: string, access: ShareAccess, code?: string | null): Promise<SharingResult>
    /** Sets a custom 4–16 char alphanumeric access code on a code-protected Kettu page. */
    setCode(id: string, code: string): Promise<SharingResult>
    /** Draws a Kettu page a new random access code. */
    newCode(id: string): Promise<SharingResult>
    /** An address that opens the page for its publisher, without its code or a sign-in. */
    openLink(id: string): Promise<SharingOpenResult>
    /** How many people look at the artifact's page on Kettu now; null when nobody can say. */
    visitors(id: string): Promise<number | null>
    unpublish(id: string): Promise<SharingResult>
    /** Turns publishing to Kettu on its own on or off, which also answers its one-time notice. */
    setAuto(enabled: boolean): Promise<SharingResult>
    onChanged(listener: (status: SharingStatus) => void): () => void
  }
  /** The Marketplace's keys, which the host keeps apart from its settings and never hands back. */
  marketplace: {
    /**
     * Fills or clears the inputs of a server already in the settings' `marketplace.mcp`; null
     * clears one. Answers which inputs of each server are set.
     */
    setKeys(patch: MarketKeysPatch): Promise<MarketKeyState>
    setAgentEnv(agentId: string, variable: string, value: string | null): Promise<void>
  }
  /** Host-local Managed SSH Servers vault, shared credentials, import and audit log. */
  sshVault: {
    get(): Promise<SshVaultSnapshot>
    setEnabled(enabled: boolean): Promise<SshVaultSnapshot>
    upsertServer(input: SshServerUpsertInput): Promise<ManagedSshServer>
    bulkUpdateServers(ids: string[], patch: SshBulkUpdatePatch): Promise<SshVaultSnapshot>
    deleteServers(ids: string[]): Promise<SshVaultSnapshot>
    trustHostKeys(entries: SshTrustHostKeyEntry[]): Promise<SshVaultSnapshot>
    upsertCredential(input: SshCredentialUpsertInput): Promise<SshCredentialMeta>
    deleteCredential(id: string): Promise<SshVaultSnapshot>
    discoverConfig(): Promise<SshConfigDiscoveryResult>
    importServers(
      candidates: SshImportCandidate[],
      options?: SshBatchImportOptions,
    ): Promise<{ imported: ManagedSshServer[]; skipped: string[] }>
    queryAudit(query?: SshAuditQuery): Promise<SshAuditRecord[]>
    exportAudit(): Promise<string>
    openConfig(serverId?: string): Promise<void>
    chooseKeyFile(defaultPath?: string): Promise<string | null>
    inspectKeyFile(filePath: string): Promise<SshKeyFileInspection>
    onChanged(listener: (snapshot: SshVaultSnapshot) => void): () => void
  }
  /** Remote access: devices paired with this computer, and pairing more. */
  remote: {
    status(): Promise<RemoteStatus>
    /** Opens a pairing code for this page; null while remote access is not on. */
    pair(): Promise<number | null>
    /** Add device closed, which voids its code. */
    closePairing(codeId: number): Promise<void>
    /** Adds the device the code paired, under `name`, or rejects it. */
    answerPairing(codeId: number, add: boolean, name: string): Promise<void>
    /** Mints a best-effort 8-character short code for a pairing link; null when cloud is off or unreachable. */
    createShortCode(link: string, expiresAt: number): Promise<ShortPairingCode | null>
    /** Exchanges a user-entered 8-character short code for its underlying pairing link. */
    redeemShortCode(code: string): Promise<RedeemShortPairingResult>
    /** Revokes a minted 8-character short code early (best-effort). */
    revokeShortCode(code: string): Promise<void>
    /** The discovery request waiting for the owner's answer, if any. */
    pendingDiscovery(): Promise<DiscoveryRequestEvent | null>
    /**
     * Adds the device of a discovery request, under `name`, or turns it down; `gone` when it was
     * answered elsewhere first, or ended.
     */
    answerDiscovery(requestId: number, add: boolean, name: string): Promise<'gone' | null>
    onDiscovery(listener: (event: DiscoveryRequestEvent) => void): () => void
    /**
     * A device joined the host: a browser hears it from its host, while the desktop app's own
     * window hears nothing, since main posts a system notification.
     */
    onDeviceJoined(listener: (joined: { device: JoinedDevice; via: JoinedVia }) => void): () => void
    /** Whether to ask about letting another client of the account use this computer. */
    offer(): Promise<RemoteOffer | null>
    answerOffer(clientId: string, turnOn: boolean): Promise<void>
    onOffer(listener: (offer: RemoteOffer | null) => void): () => void
    /** Null once renamed, else why not. */
    renameDevice(id: string, name: string): Promise<'not_renamed' | null>
    /** Removes the device and ends its sessions at once; null once removed, else why not. */
    removeDevice(id: string): Promise<'not_removed' | null>
    /**
     * Ends the device's connections without unpairing it; null once asked, else why not. Only the
     * app on the host itself may: another computer or the web client is refused.
     */
    disconnectDevice(id: string): Promise<'not_disconnected' | null>
    /** The device's activity of the last 30 days, newest first. */
    activity(id: string): Promise<DeviceActivity[]>
    /** Removes every device and gives this computer a new identity. */
    reset(): Promise<void>
    /** Tries the direct connections' port again. */
    retryDirect(): Promise<void>
    /** This computer's interfaces with the addresses direct connections can listen on. */
    listenChoices(): Promise<ListenChoice[]>
    /** Tries every relay again. */
    retryRelay(): Promise<void>
    /** Measures latency to every official relay region on the host. */
    measureRelays(): Promise<void>
    /**
     * Checks the owner's own relay and its key, and makes it the one in use once both pass; the
     * key is written to the host alone and never read back.
     */
    useOwnRelay(input: OwnRelayInput): Promise<OwnRelayCheck>
    /** Validates and adds a new self-hosted relay entry, storing its access key under its own ID. */
    addOwnRelay(input: AddOwnRelayInput): Promise<OwnRelayCheck>
    /** Updates an existing self-hosted relay entry (name, URL, pin, key, or enabled toggle). */
    updateOwnRelay(input: UpdateOwnRelayInput): Promise<OwnRelayCheck>
    /** Removes a saved self-hosted relay entry and immediately purges its access key. */
    removeOwnRelay(id: string): Promise<void>
    /** Updates the host's priority order across `'official'`, `'community'`, and `'own:<id>'` slots. */
    reorderRelays(order: string[]): Promise<void>
    /** Switches the host's relay routing mode between `'priority'` and `'auto'`. */
    setRelayMode(mode: RelayRoutingMode): Promise<void>
    /** 读取本机端口隧道开关与当前活跃隧道列表。 */
    userForwardsStatus(): Promise<UserForwardsStatus>
    /** 一键断开本机全部活跃端口隧道。 */
    disconnectAllUserForwards(): Promise<UserForwardsStatus>
    /** 读取本机文件收件箱目录、磁盘余量与最近接收记录。 */
    inboxStatus(): Promise<HostInboxStatus>
    /** 弹出系统目录选择器修改本机文件收件箱目录；取消返回 null。 */
    chooseInboxDir(): Promise<HostInboxStatus | null>
    /** 在系统访达/文件管理器中打开本机文件收件箱目录。 */
    openInboxDir(): Promise<void>
    /** The inbox offers that wait for this computer's user, the first to answer first. */
    pendingInboxAsks(): Promise<InboxAsk[]>
    /** Takes or declines an offer; one that was answered or withdrawn meanwhile is left alone. */
    answerInboxAsk(askId: string, receive: boolean): Promise<void>
    /** 探测当前主机本机活跃回环监听端口。 */
    listHostPorts(): Promise<DiscoveredLoopbackPort[]>
    /** 从远端主机下载任意文件到本地（桌面端弹出保存框；Web 端直接触发浏览器流式下载）。 */
    downloadFile(input: DownloadRemoteFileInput): Promise<{ transferId: string } | null>
    /** 从远端主机将单个目录或多个文件流式打包下载为 ZIP。 */
    downloadArchive(input: DownloadRemoteArchiveInput): Promise<{ transferId: string } | null>
    /** 选择本地文件流式上传到远端主机收件箱或指定目录。 */
    uploadFile(input: UploadRemoteFileInput): Promise<{ transferIds: string[] } | null>
    /** 取消正在进行的文件/目录传输。 */
    cancelTransfer(transferId: string): Promise<void>
    /** 打开本机回环端口 -> 远端主机端口的内置转发隧道（仅桌面端）。 */
    openTunnel(input: OpenClientTunnelInput): Promise<ClientForwardTunnel>
    /** 关闭一条内置转发隧道。 */
    closeTunnel(tunnelId: string): Promise<void>
    /** 列举当前打开的内置转发隧道。 */
    listTunnels(hostId?: string): Promise<ClientForwardTunnel[]>
    /** 探测指定已配对远端主机上的活跃回环监听端口。 */
    discoverPorts(hostId: string): Promise<DiscoveredLoopbackPort[]>
    onChanged(listener: (status: RemoteStatus) => void): () => void
    onUserForwardsChanged(listener: (status: UserForwardsStatus) => void): () => void
    onInboxChanged(listener: (status: HostInboxStatus) => void): () => void
    onInboxAsks(listener: (asks: InboxAsk[]) => void): () => void
    onTransferEvent(listener: (item: RemoteTransferItem) => void): () => void
    onPairing(listener: (event: RemotePairingEvent) => void): () => void
  }
  /** 工作环境配置 E2EE 云同步。 */
  configSync: ConfigSyncApi
  /** Other hosts this computer connects to as a device. */
  hosts: {
    status(): Promise<HostsStatus>
    /**
     * Pairs with the host of a pasted link, unless it is no link or this computer's own. When
     * `hostId` is given, rejects links belonging to any other host.
     */
    pair(link: string, hostId?: string): Promise<HostPairStart>
    /** The machines of the user's SSH config, resolved by the system's ssh. */
    sshConfig(): Promise<SshConfigHosts>
    /** Adds the machine at an SSH address over the system's ssh, unless it is no SSH address. */
    addSsh(address: SshAddress): Promise<HostPairStart>
    /** A key file's path from the system's file dialog, or null when none was chosen. */
    chooseKeyFile(): Promise<string | null>
    /** Add host closed: a pairing not yet added ends. */
    closePairing(pairId: number): Promise<void>
    /** The account's hosts this computer may pair with. */
    discover(): Promise<DiscoveredHosts>
    /** Pairs with a host `discover` listed. */
    pairDiscovered(relayId: string, options?: DiscoveredPairOptions): Promise<HostPairStart>
    /** Whether the code on both screens is the same; false ends the pairing. */
    matchPairing(pairId: number, match: boolean, reverse?: boolean): Promise<void>
    /** Renames this computer on a connected host; null once renamed, else why not. */
    rename(id: string, name: string): Promise<'not_connected' | null>
    /** Sets or clears a local display name for a known host; null once saved, else why not. */
    setDisplayName(id: string, name: string | null): Promise<'unknown_host' | null>
    setAddresses(id: string, addresses: DirectAddress[]): Promise<'unknown_host' | null>
    /** Sets the per-host relay route preference ('auto', 'own', or 'official'). */
    setRelayRoute(id: string, route: HostRelayRoute): Promise<'unknown_host' | null>
    /** Forgets the host here; nothing changes on it. Null once forgotten, else why not. */
    remove(id: string): Promise<'unknown_host' | null>
    /** Disconnects from the host until `reconnect` or a restart; null once asked, else why not. */
    disconnect(id: string): Promise<'unknown_host' | null>
    /** Tries the hosts not connected now, without waiting for the next try. */
    retry(): Promise<void>
    /** Measures latency to all official relay regions and known hosts' own relays. */
    measureRelays(): Promise<void>
    /** Installs this computer's version on a host added over SSH, then connects to it again. */
    updateSsh(id: string): Promise<SshManageResult>
    /** Reaches a host added over SSH at another address, once it reaches the same daemon there. */
    changeSsh(id: string, address: SshAddress): Promise<SshManageResult>
    /** Tries a host now, one the user disconnected too; settles once the try did. */
    reconnect(id: string): Promise<SshManageResult>
    /** Uninstalls Kettu from a host added over SSH, its data too with `data`, then forgets it. */
    uninstall(id: string, data: boolean): Promise<SshManageResult>
    /** Lists local WSL distributions on Windows via `wsl.exe`. */
    wslDistros(): Promise<WslDistros>
    /** Adds or links a local WSL 2 distribution on Windows, streaming progress via `onPairing`. */
    addWsl(distro: string, startup?: WslStartupMode): Promise<HostPairStart>
    /** Installs this computer's version inside a local WSL 2 host, then reconnects. */
    updateWsl(id: string): Promise<WslManageResult>
    /** Explicitly wakes a local WSL 2 host, acquires keepalive, and connects. */
    wakeWsl(id: string): Promise<WslManageResult>
    /** Explicitly disconnects a local WSL 2 host and releases Kettu's keepalive handle. */
    disconnectWsl(id: string): Promise<WslManageResult>
    /** Updates the startup policy (`on_launch`, `on_demand`, `manual`) of a local WSL 2 host. */
    setWslStartup(id: string, startup: WslStartupMode): Promise<WslManageResult>
    /** Uninstalls Kettu from a local WSL 2 host, its data too with `data`, then forgets it. */
    uninstallWsl(id: string, data: boolean): Promise<WslManageResult>
    onChanged(listener: (status: HostsStatus) => void): () => void
    onPairing(listener: (event: HostPairingEvent) => void): () => void
    /**
     * A request to a connected host's agent host or terminal host, or an owner's call to its
     * parent, which rejects as `agents.request` does; one for a host whose first connection is
     * under way waits for it a while.
     */
    request(
      hostId: string,
      method: HostMethod | HostAdminMethod | TerminalMethod | RemoteDesktopRemoteMethod,
      params: unknown,
    ): Promise<unknown>
    /** Each host's events, and whether its session opened, ended or must be read again. */
    onSession(listener: (hostId: string, change: HostSessionChange) => void): () => void
  }
  settings: {
    get(): Promise<SettingsFile>
    update(patch: SettingsPatch): Promise<SettingsFile>
    onChanged(listener: (settings: SettingsFile) => void): () => void
    /** Adds an agent to a multi-agent harness, in a folder from `chooseAgentFolder` or a new one. */
    addAgent(
      harnessId: HarnessId,
      name: string,
      folder: string | null,
      options?: AddAgentOptions,
    ): Promise<AgentId>
    renameAgent(agentId: AgentId, name: string): Promise<void>
    /** The dot on an added agent's mark. */
    setAgentColor(agentId: AgentId, color: AgentColor): Promise<void>
    /** Toggles whether an added Antigravity agent links `~/.gemini/config`. */
    setAgentSharedConfig(agentId: AgentId, sharedConfig: boolean): Promise<void>
    removeAgent(agentId: AgentId, trash: boolean): Promise<void>
  }
  /** Desktop global shortcut registration status; web clients return a disabled snapshot. */
  shortcuts: {
    globalStatus(id: GlobalShortcutId): Promise<GlobalShortcutStatus>
    retryGlobal(id: GlobalShortcutId): Promise<GlobalShortcutStatus>
    onGlobalStatusChanged(
      listener: (change: { id: GlobalShortcutId; status: GlobalShortcutStatus }) => void,
    ): () => void
  }
  /** Capturing an area of this Mac's screen for the composer; does nothing elsewhere. */
  areaCapture: {
    start(): Promise<void>
    take(): Promise<AreaCaptureResult | null>
  }
  /** The themes folder, which main reads and checks; the page never names a path. */
  themes: {
    /** Reads the validated themes state; pass `force: true` to bypass the metadata fingerprint cache. */
    get(options?: { force?: boolean }): Promise<ThemesState>
    /** Asks for a theme file and installs it, or names the installed theme it would replace. */
    install(): Promise<ThemeInstallResult>
    /** Asks for a theme package folder and installs it, or names the theme it would replace. */
    installFolder(): Promise<ThemeInstallResult>
    /** Installs the file a `conflict` answer named, in place of the installed theme. */
    replace(token: string): Promise<ThemeInstallResult>
    remove(id: string): Promise<void>
    /** Asks where to save a theme file; the saved file's path, or null when the user cancelled. */
    export(text: string): Promise<string | null>
    /** Shows an installed theme's file in the file manager. */
    reveal(id: string): Promise<void>
    /** Downloads a theme package from the Marketplace, checks it in full, and installs it. */
    installMarketplace(
      listingId: string,
      options?: { update?: boolean; use?: boolean },
    ): Promise<ThemeMarketplaceInstallResult>
    /** Validated `theme.css` text (merged base + tweak) for an active theme, or null when absent. */
    readCss(id: string): Promise<string | null>
    /** The templates of the parts an installed theme draws itself. */
    readComponents(id: string): Promise<ThemeComponentSource[]>
    /** User's custom CSS tweak layer for `id`, or empty string when absent. */
    readTweakCss(id: string): Promise<string>
    /** Validated package or tweak TextMate code theme JSON text for an active theme, or null. */
    readCodeTheme(id: string, asset: string): Promise<string | null>
    /** Validates and saves per-theme tweaks (and optional tweak CSS) without mutating base files. */
    setTweak(id: string, input: ThemeTweakSaveInput): Promise<ThemeTweakSaveResult>
    /** Clears all tweaks, custom CSS, and tweak assets for `id` in one step. */
    clearTweak(id: string): Promise<ThemesState>
    /** Picks, validates, and stores a local asset file for a theme tweak. */
    pickTweakAsset(id: string, category: ThemeTweakAssetCategory): Promise<ThemeTweakAssetResult>
    /** Removes a stored tweak asset under `assets/tweaks/`. */
    removeTweakAsset(id: string, asset: string): Promise<ThemesState>
    /** Exports the theme merged with its active tweaks as a validated format 2 folder or `.zip`. */
    exportPackage(options: ThemePackageExportOptions): Promise<ThemePackageExportResult>
    /** Web-only host asset fetch (desktop loads img/font/media through `kettu-theme:`). */
    readAsset?(id: string, asset: string): Promise<ThemeAssetPayload | null>
    /** Switches the app into theme safe mode (built-in Kettu theme). */
    enterSafeMode(): Promise<ThemesState>
    /** Leaves safe mode, optionally keeping the built-in theme as the saved choice. */
    exitSafeMode(keepBuiltin: boolean): Promise<ThemesState>
    onChanged(listener: (state: ThemesState) => void): () => void
  }
  /** Battery and low-power state used to pause animated theme backgrounds. */
  power?: {
    get(): Promise<PowerState>
    onChanged(listener: (state: PowerState) => void): () => void
  }
  /** Pull request authors' avatars, which main fetches from GitHub's avatar host. */
  avatars: {
    /** The picture as a data: URL, or null when it is none or did not load. */
    load(url: string): Promise<string | null>
  }
  loginItem: {
    getStatus(): Promise<LoginItemStatus>
  }
  dialogs: {
    openProject(): Promise<string | null>
    /** 打开原生文件夹选择框选择无项目（Scratch）会话默认根目录。 */
    chooseScratchRoot(defaultPath?: string | null): Promise<string | null>
    chooseRepository(defaultPath?: string | null): Promise<string | null>
    chooseAgentBinary(harnessId: HarnessId): Promise<string | null>
    /**
     * Runs the program of the same name found on PATH in place of the picked one that is gone.
     * `path` is the one the page showed; main takes it only while the agent host names it too.
     */
    useFoundBinary(harnessId: HarnessId, path: string): Promise<void>
    /** Picks or creates a configuration folder for an agent to add, which `addAgent` accepts. */
    chooseAgentFolder(): Promise<string | null>
    chooseMcpbFile(): Promise<string | null>
    /** Picks a local extension file (.zip, .json, .yaml, .yml, .mcpb) for smart auto-detection. */
    chooseExtensionFile(): Promise<string | null>
    /** Picks a local .zip archive for publishing to the Marketplace. */
    choosePublishZip(): Promise<string | null>
    /** Picks a folder or file for a setting, starting at the one it holds now. */
    choosePath(kind: 'folder' | 'file', current?: string | null): Promise<string | null>
    /** Picks an external workbench directory to scan read-only (shows hidden folders). */
    chooseMigrationFolder(defaultPath?: string | null): Promise<string | null>
    /** Picks a standard migration folder (`kettu-migration.json`), Bot `.zip`, or `ROLE.md` folder. */
    chooseMigrationPackage(mode?: 'auto' | 'file' | 'folder'): Promise<string | null>
    chooseShell(): Promise<string | null>
    /**
     * Asks where to save a session's conversation as Markdown, named after its title. The path
     * written, true where a browser saved it, or false when the user cancelled.
     */
    exportConversation(title: string, markdown: string): Promise<string | boolean>
    /**
     * Asks where to save a usage export as CSV or JSON. The path written, true where a browser
     * downloaded it, or false when the user cancelled.
     */
    exportUsage(name: string, format: 'csv' | 'json', content: string): Promise<string | boolean>
    /**
     * Asks where to save a Bot's export, a zip its host made. The path written, true where a
     * browser downloaded it, or false when the user cancelled.
     */
    exportBot(name: string, zip: ArrayBuffer): Promise<string | boolean>
    /**
     * Asks where to save a file a plugin made of what the user exports. The path written, true
     * where a browser downloaded it, or false when the user cancelled.
     */
    exportFile(name: string, content: ArrayBuffer): Promise<string | boolean>
    /**
     * Asks where to save a copy of a local Bot's workspace file. Returns true when saved, or false
     * when the user cancelled.
     */
    saveBotFile(botId: string, path: string): Promise<boolean>
  }
  /** Debug mode: this run's ports, and restarting into it or out of it. */
  debug: {
    get(): Promise<DebugStatus>
    restart(debug: boolean): Promise<void>
    onChanged(listener: (status: DebugStatus) => void): () => void
  }
  report: {
    /** Takes the window's screenshot, before the dialog covers it. */
    capture(): Promise<void>
    prepare(request: ReportRequest): Promise<ReportPrepareResult>
    /** A bundle another host built, in base64, kept here like this computer's. */
    adopt(zip: string): Promise<ReportPrepareResult>
    view(id: string, path: string): Promise<ReportFileView>
    /** Asks where to save the zip; resolves to the path, or null if cancelled. */
    save(id: string): Promise<string | null>
    discard(id: string): Promise<void>
    /** Submits a bundle as the user reviewed it, with the sign-in of the host that built it. */
    submit(id: string): Promise<ReportSubmitResult>
    recording(): Promise<ReportRecording | null>
    /** Starts or stops recording steps to reproduce; stopping opens the dialog. */
    record(on: boolean): Promise<ReportRecording | null>
    onRecording(listener: (recording: ReportRecording | null) => void): () => void
    crashNotice(): Promise<number | null>
    dismissCrashNotice(): Promise<void>
  }
  diagnostics: {
    /** Deletes the detailed records; refused while they are on. */
    clearVerbose(): Promise<void>
    /** Adds what the user did to the log, in batches. */
    recordActions(actions: ActionReport[]): void
  }
  /** Lossless local storage scan and safe cleanup (never modifies threads.db). */
  storage: {
    scan(): Promise<StorageScanResult>
    clean(categories: CleanableStorageCategoryId[]): Promise<StorageCleanResult>
  }
  shell: {
    showDataFolder(): Promise<void>
    /** Shows a file or folder in the system file manager; optional `withinRoot` enforces canonical containment. */
    showItem(path: string, withinRoot?: string): Promise<void>
    /**
     * Selects a file or folder a reply names outside the project in the system file manager, after
     * checking that it still exists. Never opens it.
     */
    locateItem(path: string): Promise<void>
    /** Opens an existing local regular file in the system's default app; optional `withinRoot` enforces canonical containment. */
    openFile(path: string, withinRoot?: string): Promise<void>
  }
  /** Open in editor: the code editors on this computer, which main finds and starts by id. */
  editors: {
    /** The known editors installed, then the apps the user chose; icons read from the apps. */
    list(): Promise<EditorList>
    /** Opens a file or folder, by its absolute path, in a listed editor, the last one from then. */
    open(editorId: string, path: string): Promise<void>
    /** Opens a file or folder in the best available editor (macOS default app first for files when unset). */
    openDefault(path: string): Promise<void>
    /** Asks for an app and opens the path in it, which `list` offers from then; null if cancelled. */
    choose(path: string): Promise<EditorApp | null>
  }
  /** Actions on a file served on the media scheme, by its URL, or on bytes the thread carries. */
  media: {
    /** Puts the picture on the clipboard as an image. */
    copyImage(source: string | CarriedMedia, options?: CopyImageOptions): Promise<void>
    /** Saves a copy where the save dialog says; false when cancelled. */
    saveAs(source: string | CarriedMedia): Promise<boolean>
    /** Shows the file in the system file manager. */
    reveal(url: string): Promise<void>
    /** Opens the file in the system's default app for it. */
    openExternal(url: string): Promise<void>
  }
  notifications: {
    /** Shows a sample notification at once; false when the system does not support them. */
    test(): Promise<boolean>
    /**
     * Plays a short preview of the scenario's active theme sound (if configured) or built-in
     * notification sound preset; false if muted or unavailable.
     */
    previewSound(
      sound: NotificationSoundPreset,
      scenario?: NotificationSoundScenario,
    ): Promise<boolean>
  }
  /** The macOS notch island, as its switch in Settings › Notifications shows it. */
  island: {
    status(): Promise<IslandState>
    /** Starts it again after it stopped on repeated crashes. */
    retry(): Promise<void>
    onChanged(listener: (state: IslandState) => void): () => void
  }
  /** 客户端原生插件（Tier 3）：按需装卸、启停、独立更新与运行状态订阅。 */
  nativePlugins: {
    list(): Promise<NativePluginRecord[]>
    install(id: NativePluginId, acceptRecall?: string): Promise<NativePluginRecord>
    uninstall(id: NativePluginId): Promise<NativePluginRecord>
    setEnabled(
      id: NativePluginId,
      enabled: boolean,
      acceptRecall?: string,
    ): Promise<NativePluginRecord>
    restart(id: NativePluginId): Promise<NativePluginRecord>
    checkUpdates(id?: NativePluginId | null): Promise<NativePluginRecord[]>
    update(id: NativePluginId): Promise<NativePluginRecord>
    deferUpdate(id: NativePluginId, defer?: boolean): Promise<NativePluginRecord>
    rollback(id: NativePluginId): Promise<NativePluginRecord>
    onChanged(listener: (snapshot: NativePluginsSnapshot) => void): () => void
  }
  updates: {
    getStatus(): Promise<UpdateStatus>
    check(): Promise<UpdateStatus>
    /** Update: downloads, then restarts once the download is ready. */
    download(): Promise<void>
    /** Stops a download that `download()` started. */
    cancel(): Promise<void>
    /** Restart into the ready update, asking first about the work it would stop. */
    restart(): Promise<void>
    /** What a restart would stop now, for the update dialog to show before it asks. */
    runningWork(): Promise<RunningWork>
    /** Restart into the ready update from the dialog that showed the work it stops. */
    restartConfirmed(): Promise<void>
    /** Restart into the ready update by itself once the working sessions finish. */
    restartWhenIdle(): Promise<void>
    /** Stops waiting to restart; the update stays ready. */
    cancelRestartWhenIdle(): Promise<void>
    dismiss(): Promise<void>
    /** Skips a version on this computer, or with null stops skipping. */
    skip(version: string | null): Promise<UpdateStatus>
    /** Fetches or reads cached Markdown release notes for a specific version. */
    releaseNotes(version: string, options?: ReleaseNotesRequestOptions): Promise<ReleaseNotes>
    /** 聚合获取从当前版本到目标版本区间内的倒序发布说明（支持离线与单版本回退）。 */
    releaseNotesRange(
      version: string,
      options?: ReleaseNotesRangeRequestOptions,
    ): Promise<ReleaseNotesRange>
    /** Fetches the validated highlight screenshot for `(version, lang, theme)` as a `data:` URL, or null. */
    releaseNotesHighlight(
      version: string,
      options: ReleaseHighlightRequestOptions,
    ): Promise<string | null>
    betaStatus(revalidate?: boolean): Promise<BetaVerificationSnapshot>
    betaVote(input: BetaVoteRequest): Promise<BetaVerificationSnapshot>
    dismissBetaPrompt(): Promise<BetaVerificationSnapshot>
    snoozeBetaPrompt(): Promise<BetaVerificationSnapshot>
    onChanged(listener: (status: UpdateStatus) => void): () => void
    onBetaChanged(listener: (snapshot: BetaVerificationSnapshot) => void): () => void
  }
  /** Agents using the desktop apps of this computer. */
  computer: {
    status(): Promise<ComputerUseStatus>
    requestPermission(kind: ComputerPermissionKind): Promise<void>
    /** The icon of the app at `path`, the bundle on macOS, as a data URL; null when none. */
    appIcon(path: string): Promise<string | null>
  }
  /** macOS Full Disk Access status, System Settings deep link, and Kettu.app drag helper. */
  fileAccess: {
    status(): Promise<FileAccessStatus>
    startRecovery(error: string): Promise<StartAccessRecovery | null>
    restart(): Promise<void>
    openSettings(): Promise<void>
    startAppDrag(): Promise<boolean>
  }
  /** The side panel's browser, one per session with its tabs, all in one profile. */
  browser: {
    /** Shows a session's selected tab, or nothing when it has none yet; `agent` names its pill. */
    show(sessionId: string, agent: ControlAgent | null, readOnly?: boolean): Promise<void>
    /** Hides the pages, keeping them alive for when the pane shows again. */
    hide(sessionId: string): Promise<void>
    /** Destroys every tab and forgets their addresses. The session stays. */
    close(sessionId: string): Promise<void>
    /** Opens a blank tab and selects it; null when the browser holds all the tabs it may. */
    newTab(sessionId: string): Promise<string | null>
    /**
     * Opens the address in a new tab and selects it, in one step so that it never loads in another
     * tab; null when the browser holds all the tabs it may.
     */
    openTab(sessionId: string, url: string): Promise<string | null>
    /**
     * Opens a page an earlier run left in a tab of its own, leaving the selected tab as it is; null
     * when the browser takes no tab now.
     */
    restoreTab(sessionId: string, url: string): Promise<string | null>
    /** Shows another tab; the agent keeps its own. */
    selectTab(sessionId: string, tabId: string): Promise<void>
    /** Closes a tab; closing the last one closes the browser. */
    closeTab(sessionId: string, tabId: string): Promise<void>
    revokeTab(sessionId: string, tabId: string): Promise<void>
    /** Where the pane's page sits, in device-independent pixels; null while it is not shown. */
    setBounds(sessionId: string, bounds: BrowserBounds | null): Promise<void>
    /** Whether a divider that moves or resizes the page is dragged, which simplifies its light. */
    setResizing(resizing: boolean): Promise<void>
    navigate(sessionId: string, url: string): Promise<void>
    /** Opens a link in the session's active browser (built-in or connected external), falling back to the system browser when external is offline. */
    openLink(sessionId: string, url: string): Promise<BrowserOpenLinkResult>
    back(sessionId: string): Promise<void>
    forward(sessionId: string): Promise<void>
    reload(sessionId: string): Promise<void>
    stop(sessionId: string): Promise<void>
    /** Opens the page's current address in the system browser. */
    openExternal(sessionId: string): Promise<void>
    /** The size mode the selected tab's page uses: native pane fill or a named device size. */
    setPageSize(sessionId: string, size: PanePageSizeMode): Promise<void>
    /** Enables or exits element annotation mode on the selected tab; resolves to the resulting state. */
    setAnnotate(sessionId: string, enabled: boolean): Promise<boolean>
    /** Starts or steps in-page text search on the selected tab; resolves to Electron's request id. */
    find(sessionId: string, text: string, options?: BrowserFindOptions): Promise<number>
    /** Stops in-page search and clears highlights on the selected tab. */
    stopFind(sessionId: string): Promise<void>
    /** Returns keyboard focus to the selected tab's page when visible and user-controlled. */
    focusPage(sessionId: string): Promise<void>
    /** Sets the selected tab's DevTools mode (closed, docked, or detached window). */
    setDevTools(sessionId: string, mode: BrowserDevToolsMode): Promise<BrowserDevToolsMode>
    /** Updates the docked DevTools slot rectangle in window pixels, or null when unmounted. */
    setDevToolsBounds(sessionId: string, bounds: BrowserBounds | null): Promise<void>
    /** Reads recent console errors captured on the selected tab. */
    consoleErrors(sessionId: string): Promise<BrowserConsoleError[]>
    /** Clears captured console errors for the selected tab. */
    clearConsoleErrors(sessionId: string): Promise<void>
    /** A still of the page for the pane to show, after which main hides the view. */
    freeze(sessionId: string): Promise<string | null>
    thaw(sessionId: string): Promise<void>
    /** A still of the docked DevTools view, after which main hides the native view. */
    freezeDevTools(sessionId: string): Promise<BrowserDevToolsFreezeResult | null>
    thawDevTools(sessionId: string): Promise<void>
    /** The page as PNG bytes, for attaching to a message; null when there is none to capture. */
    capture(sessionId: string): Promise<Uint8Array | null>
    /** Take over: the page is the user's until Hand back; the agent's calls wait meanwhile. */
    takeOver(sessionId: string): Promise<void>
    /** Hand back: the agent goes on with the page. */
    handBack(sessionId: string): Promise<void>
    /** Release takeover when the user closes the browser panel while holding the tab. */
    releaseTakeover(sessionId: string): Promise<void>
    /** Atomically transfers a draft New session browser context onto a newly created session. */
    transfer(
      fromSessionId: string,
      toSessionId: string,
      projectPath?: string | null,
    ): Promise<boolean>
    /** Done or Skip on a step the agent asked the user to do on the page. */
    answerAsk(sessionId: string, outcome: ControlOutcome): Promise<void>
    /** The pane's bar or the thread's card: what the user answered a new site's request. */
    answerOrigin(
      sessionId: string,
      requestId: number,
      decision: BrowserOriginDecision,
    ): Promise<void>
    /** Answers a pending JavaScript dialog on the session's browser tab. */
    answerDialog(
      sessionId: string,
      dialogId: number,
      accept: boolean,
      promptText?: string | null,
    ): Promise<void>
    /** Explicitly accepts a pending TLS certificate error on the selected tab for this app run only. */
    acceptCertError(sessionId: string, certErrorId: number): Promise<boolean>
    /** Revokes an in-memory TLS certificate exception for `origin` and reloads to re-enforce TLS. */
    revokeCertException(sessionId: string, origin: string): Promise<boolean>
    /** The sites each project always lets agents open. */
    allowedSites(): Promise<AllowedSites[]>
    removeAllowedSite(projectPath: string, origin: string): Promise<void>
    /** Clears the profile's cookies, site storage and cache, and the sites' icons. */
    clearData(): Promise<void>
    /** The icons of the sites the pages opened, which links in replies show. */
    siteIcons(): Promise<SiteIconMap>
    /** Tries the icon at a link's own site when Kettu has none recorded for it yet. */
    loadSiteIcon(url: string): Promise<void>
    onSiteIcon(listener: (event: SiteIconEvent) => void): () => void
    /** A link in Kettu opened `url`, in either place: its site is recorded, without an icon. */
    siteOpened(url: string): Promise<void>
    /** The sessions that still exist; a page whose session does not is closed. */
    setSessions(sessionIds: string[]): void
    onState(listener: (state: BrowserState) => void): () => void
    /** An agent opened a session's page for the first time. */
    onOpened(listener: (event: { sessionId: string }) => void): () => void
    /** The user picked a page element while annotation mode was active. */
    onAnnotated(listener: (event: BrowserElementAnnotatedEvent) => void): () => void
    /** In-page search match progress or close notification for a session's selected tab. */
    onFindResult(listener: (event: BrowserFindResult) => void): () => void
    /** Console errors updated for a session's selected tab. */
    onConsoleErrors(listener: (event: BrowserConsoleErrorsEvent) => void): () => void
    /** Probes installed Chromium browsers and Chrome 144+ DevToolsActivePort status. */
    externalStatus(): Promise<ExternalBrowserStatus>
    /** Actively connects to Chrome 144+ DevToolsActivePort and returns live status. */
    externalTest(): Promise<ExternalBrowserStatus>
    /** Disconnects the active external Chrome CDP WebSocket. */
    externalDisconnect(): Promise<void>
    /** Reads the current external browser state for `sessionId`. */
    externalSessionState(sessionId: string): Promise<ExternalBrowserSessionState>
    /** Switches a session between Kettu built-in and external Chrome AutoConnect. */
    setSessionEngine(
      sessionId: string,
      engine: SessionBrowserEngine,
    ): Promise<ExternalBrowserSessionState>
    /** Switches a session directly to a specific connected browser extension profile. */
    setSessionExtensionInstance(
      sessionId: string,
      instanceId: string,
    ): Promise<ExternalBrowserSessionState>
    /** Lists open user Chrome tabs strictly for the user's share-tab picker UI. */
    externalChromeTabs(sessionId: string): Promise<ExternalChromeTabChoice[]>
    /** Explicitly shares a user Chrome tab into `sessionId`. */
    externalShareTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState>
    /** Revokes a shared user Chrome tab from `sessionId`. */
    externalRevokeTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState>
    /** Focuses a Chrome tab inside the user's desktop Chrome window. */
    externalFocusTab(targetId: string): Promise<void>
    /** Closes a Kettu-created Chrome tab (or revokes a shared tab). */
    externalCloseTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState>
    /** Syncs kettu-browser-host and registers Native Messaging manifests across detected browsers. */
    externalRegisterHost(): Promise<ExternalBrowserStatus>
    /** Selects which connected browser extension profile is the default external target. */
    externalSetDefaultInstance(instanceId: string): Promise<ExternalBrowserStatus>
    /** Pings a connected browser extension profile instance. */
    externalPingInstance(instanceId: string): Promise<ExternalExtensionPingResult>
    /** 向主进程同步当前聚焦的会话，供浏览器扩展一键共享标签页时绑定。 */
    setActiveSession(active: ExternalActiveSession | null): void
    /** Subscribes to external browser state updates for sessions. */
    onExternalState(listener: (state: ExternalBrowserSessionState) => void): () => void
    /** 订阅浏览器扩展共享/暂存/拒绝等轻提示事件。 */
    onExternalNotice(listener: (notice: ExternalBrowserNotice) => void): () => void
    /** Reads the current offline browser extension update status. */
    extensionUpdateStatus(): Promise<BrowserExtensionUpdateStatus>
    /** Checks for newer offline browser extension releases. */
    checkExtensionUpdates(): Promise<BrowserExtensionUpdateStatus>
    /** Downloads and verifies the offline browser extension package into Downloads. */
    downloadExtensionUpdate(
      target?: BrowserExtensionDownloadTarget,
    ): Promise<BrowserExtensionUpdateStatus>
    /** Reveals the last verified downloaded extension package in Finder / Explorer. */
    revealExtensionDownload(): Promise<boolean>
    /** Dismisses or restores notifications for a specific offline browser extension version. */
    dismissExtensionUpdate(version: string | null): Promise<BrowserExtensionUpdateStatus>
    /** Subscribes to offline browser extension update status broadcasts. */
    onExtensionUpdateChanged(listener: (status: BrowserExtensionUpdateStatus) => void): () => void
    /** Subscribes to extension popup requests to open the in-app extension update dialog. */
    onOpenExtensionUpdateDialog(
      listener: (payload: { target?: BrowserExtensionDownloadTarget } | null) => void,
    ): () => void
  }
  /** Sign-ins brought from the user's own browsers into Kettu's, by site. */
  signIns: {
    sources(): Promise<SignInSource[]>
    sites(choice: SignInChoice): Promise<SignInSite[]>
    bring(request: SignInRequest): Promise<SignInResult>
    cancel(): Promise<void>
    brought(): Promise<BroughtSite[]>
    remove(site: string): Promise<void>
    offer(url: string): Promise<SignInOffer | null>
    onChanged(listener: (sites: BroughtSite[]) => void): () => void
  }
  /** What the user chose to attach, granted to the agent host by main; never a path. */
  attachments: {
    /** Shows the system's file or folder dialog, opening in `defaultPath`. */
    pick(kind: 'files' | 'folder', defaultPath: string | null): Promise<GrantedAttachment[]>
    /** Dropped or pasted files, in their order; null for one with no file on disk behind it. */
    fromFiles(files: File[]): Promise<(GrantedAttachment | null)[]>
    /**
     * The files and folders a paste carries, copied in the file manager: all of them, from the
     * clipboard, or the paste's own files without a list there. Null when the first has no file
     * on disk behind it, so the paste is an image or text.
     */
    fromClipboard(files: File[]): Promise<GrantedAttachment[]> | null
  }
  agents: AgentsApi
  providers: ProvidersApi
  agentProviders: AgentProvidersApi
  terminals: TerminalsApi
  /** The mobile devices of this computer, through the device host. */
  devices: DevicesApi & {
    onOpened(listener: (event: { sessionId: string; deviceId: string }) => void): () => void
    /**
     * Keeps a screenshot or recording of `device` in Downloads. The path it was written to, or
     * null where the browser saves it and the page never learns where.
     */
    saveCapture(device: string, kind: DeviceCaptureKind, data: ArrayBuffer): Promise<string | null>
  }
  /** Local Remote Desktop host controls and permission probes (`sh.kettu.remote-desktop`). */
  remoteDesktop: RemoteDesktopApi
  /** Computers' screens in windows of their own, which only the desktop app has. */
  screenWindows?: {
    list(): Promise<ScreenWindowState[]>
    onChanged(listener: (windows: ScreenWindowState[]) => void): () => void
    /** Opens a window for the computer, or shows the one it has. */
    open(handover: ScreenHandover): void
    focus(hostId: string): void
    /** Has the window hand its screen back, which comes as a `show-screen` command. */
    askBack(hostId: string): void
    close(hostId: string): void
  }
}
