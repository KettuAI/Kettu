import { mkdir, statfs } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  MessageChannelMain,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  session,
  shell,
  systemPreferences,
  webContents,
  type MessagePortMain,
} from 'electron'
import { ATTENTION_SETTING } from '@shared/attention'
import { hostOfSessionKey, rawSessionId } from '@shared/session-keys'
import { tabWindowKey } from '@shared/tab-window'
import { electronApp } from '@electron-toolkit/utils'
import { ARTIFACT_ID, parseArtifactRef } from '@shared/artifacts'
import { BROWSER_PARTITION, isDraftBrowserSession, sessionBrowserTabsOf } from '@shared/browser'
import { inferExtensionDownloadTarget } from '@shared/browser-extension-updates'
import { browserHostFile } from '@shared/browser-host'
import { IDLE_CONTROL } from '@shared/control'
import { guardKettuFetch } from '@shared/kettu-hosts'
import { matchLocale, resolveLocale, type Locale } from '@shared/locale'
import type { MarketAccount, MarketCall } from '@shared/market-publish'
import {
  ARTIFACT_RECORDS,
  type HostAttention,
  type HostUpdatesUnavailableReason,
} from '@shared/remote/host-admin'
import { restartWaitsFor, type UpdateStatus } from '@shared/updates'
import { deviceId } from '@shared/remote/device'
import {
  diffHostDisplayNames,
  hostDisplayName,
  HOSTS_FILE,
  normalizeHostDisplayName,
  type HostsStatus,
} from '@shared/remote/hosts'
import { PUSH_URL, PUSH_URL_ENV, pushUrlFrom } from '@shared/remote/push'
import { RELAY_TOKENS_FEATURE, RELAY_URL, RELAY_URL_ENV, relayUrlFrom } from '@shared/remote/relay'
import type { RemoteStatus } from '@shared/remote/status'
import type { HostInboxStatus, InboxRecentItem } from '@shared/remote/inbox'
import type { UserForwardsStatus } from '@shared/remote/user-forwards'
import {
  isOwnRelaySyncBackendId,
  OWN_RELAY_SYNC_BACKEND_ID,
  parseOwnRelaySyncBackendId,
  type ConfigSyncBackendOption,
  type ConfigSyncOnlinePeer,
} from '@shared/config-sync'
import type {
  PluginRemoteAnswer,
  PluginRemoteCall,
  PluginRemoteHostSummary,
  PluginRemoteInboxStatus,
} from '@shared/plugin-remote'
import type { PluginSlotKey } from '@shared/plugin-slot-key'
import { parsePluginSyncBackendId } from '@shared/plugin-sync'
import { PortRequestError } from '@shared/port-rpc'
import { protocolBridgeFile } from '@shared/protocol-bridge'
import type { ComputerHold } from '@shared/computer-use'
import type { SettingFacts } from '@shared/host-control'
import {
  DEFAULT_INBOX_DIR_NAME,
  effectiveDesktopCloudEnabled,
  isOnboardingModeSelected,
  orderedEnabledOwnRelays,
  resolveEffectiveBrowserProxy,
  shownReduceMotion,
  stepZoom,
  type SettingsFile,
  type ZoomStep,
} from '@shared/settings'
import { AGENTS_FOLDER, KETTU_HOME_FOLDER } from '@shared/storage'
import { Account, NotSignedIn } from './account'
import {
  ACCOUNT_URL,
  AccountApi,
  AccountNetworkError,
  AccountServiceError,
  accountBaseUrl,
  clientInfo,
  DEVICE_LIMIT,
} from './account/service'
import { accountFile, loadAccountDeviceId } from './account/store'
import { AgentFolders } from './agent-folders'
import { AgentHost, followProjectMoves, startAgentHostAhead } from './agent-host'
import { Artifacts, disableDnsPrefetching } from './artifacts'
import { artifactsHostBridge } from './artifacts/host-bridge'
import { artifactScheme } from './artifacts/protocol'
import { RemoteArtifacts } from './artifacts/remote'
import { GenUiFrames, genUiScheme, guardGenUiFrames, serveGenUiFrames } from './genui/frames'
import { renderDecisionHtmlPng } from './genui/render-png'
import { appScheme, serveAppPage } from './app-page'
import { AppStateStore } from './app-state'
import { cleanStaleMounts } from './appimage'
import { cleanStaleCrashpadHandlers } from './mac-crashpad'
import { BetaVerificationService } from './beta-verification'
import {
  APP_USER_MODEL_ID,
  applyAppIcon,
  applyThemeAppIcon,
  flushAppIconSync,
  initAppIcon,
  syncAppIconShortcuts,
} from './app-icon'
import { accountAvatarRequestUrl, Avatars } from './avatars'
import { applyBadgeTo, setBadgeCount, setBadgeEnabled } from './badge'
import { botRemoteSessionUpdateEvent, handleBotRemoteCall } from './bot-remote-dispatch'
import { handleHostBridgeCall } from './host-bridge'
import { chromeOwnsSocket } from './browser/autoconnect-port'
import { RemoteBrowser } from './browser/remote'
import { BrowserTabsReporter } from './browser/tabs-reporter'
import { browserWindowClosed, followBrowserWindow } from './browser/follow-window'
import { BrowserViews } from './browser/views'
import { BrowserExtensionUpdater } from './browser/extension-updates'
import { ExternalBrowserManager } from './browser/external'
import { BrowserTools } from './browser/tools'
import { BrowserOriginStore } from './browser/origins'
import { createNetIconFetch, SiteIcons } from './browser/site-icons'
import { startSignIns } from './browser/signins'
import {
  asksForDebug,
  debugStatus,
  isDebugRun,
  lockData,
  onDebugChanged,
  prepareRelaunch,
  startDebugMode,
} from './debug-mode'
import {
  createDeepLinkDispatcher,
  registerDeepLinkArgvSecrets,
  registerKettuProtocolClient,
} from './deep-link'
import { findKettuDeepLinkInArgv } from '@shared/provider-links'
import { broadcast, sendCommand } from './events'
import { createMainDiagnostics, markStartupStage, startupStep } from './perf'
import { fullDiskAccessStatus } from './file-access'
import { AreaCapture } from './area-capture'
import { GlobalShortcut, toggleMainWindow } from './global-shortcut'
import { HostAdmin } from './host-admin'
import { HostMedia } from './host-media'
import { createOnDemandHostWaker, HostSessions } from './host-sessions'
import type { BotRemoteAnswer, BotRemoteCall } from '@shared/bots'
import {
  toHostTargetProject,
  type HostBridgeAnswer,
  type HostBridgeCall,
} from '@shared/host-dispatch'
import { MAX_PINNED_MODELS, type HostEvent } from '@shared/agent-host'
import { DYNAMIC_ISLAND_PLUGIN_ID, PROTOCOL_BRIDGE_PLUGIN_ID } from '@shared/native-plugins'
import type { PortChannel } from '@shared/port-channel'
import { locale as currentLocale, islandHelperStrings, islandT, setLocale, t } from './i18n'
import {
  enableMainExposeGcSwitch,
  scheduleMainStartupGc,
  type MainStartupGcHandle,
} from './idle-gc'
import { IslandBridge } from './island/bridge'
import { listIslandDisplays, watchIslandDisplays, watchWindowDisplay } from './island/displays'
import { registerIslandDriver } from './island/driver'
import { ISLAND_HOST_EVENTS } from './island/host-feed'
import { appUpdate } from './island/notices'
import { bundledIslandHelperFile, spawnIslandHelper } from './island/helper'
import { IslandHostPort } from './island/host-port'
import { IslandSnapshotWriter, islandSnapshotPath } from './island/snapshot'
import { ClientNativePluginHost } from './native-plugins/host'
import {
  mirrorSourcesFromSignedList,
  type NativePluginFetchResponse,
} from './native-plugins/manifest'
import { ensureProtocolBridge, registerProtocolBridge } from './native-plugins/protocol-bridge'
import { keptRecalls, recallReader } from './native-plugins/recalls'
import type { LogFn } from '../agent-host/storage'
import {
  RemoteDesktopHostService,
  type RemoteDesktopLanePortMessage,
} from './remote-desktop/host-service'
import { followScreenLock, hostSystem } from './remote-desktop/host-system'
import { retireFormerPlugin } from './remote-desktop/former-plugin'
import { bundledProgram } from './remote-desktop/program'
import { mainDiagnostics } from './diagnostics'
import {
  appInfo,
  launchToInteractive,
  registerIpcHandlers,
  registerSignInIpc,
  registerTrayIpc,
} from './ipc'
import { closePortWithPage } from './page-cleanup'
import { configurePageRecovery } from './page-recovery'
import { hasPageRecoveryFlag } from '@shared/page-recovery'
import { RELEASE_NOTES_CACHE_FILE } from './release-notes-cache'
import { Reports } from './report'
import { createStorageCleanupService } from './storage-cleanup'
import { MediaGrants, mediaScheme, serveMedia } from './media'
import { liveContents } from './live-contents'
import { createLogger } from './log'
import { installMenu, syncAlwaysOnTopMenu } from './menu'
import { applyLoginItemChange, loginStart, syncLoginItemOnStartup } from './login-item'
import {
  closeReminder,
  closeRemoteReminder,
  configureThemeSoundResolver,
  notifyAttention,
  notifyDiscovery,
  notifyJoined,
  notifyNotice,
  playAttentionSound,
  playScenarioSound,
  RepeatedNotices,
} from './notifications'
import { notificationSoundPlayer } from './notification-sound'
import { openWindowOverAppScheme } from './open-app-page'
import { createPowerSaveBackend, IdleSleepBlocker } from './power-save'
import {
  BrowserProxySync,
  CustomProxyAuthHandler,
  detectUnsupportedSocksBrowserProxyAuth,
  detectUnsupportedSocksProxyAuth,
  sessionProxy,
} from './proxy'
import { loadSecretStores } from './secret-stores'
import { Sharing } from './sharing'
import { KettuUnauthorized } from './sharing/kettu'
import { onceFetch, type OnceSession } from './sharing/once'
import { SharingStore } from './sharing/store'
import { identityCipher, tokenCipher } from './system-cipher'
import { createDesktopNetworkGate, reconcileDesktopAccountChange } from './onboarding-network-gate'
import { restrictPermissions } from './permissions'
import { QuitFlow } from './quit'
import { loadStoredDevices } from './remote-devices'
import { ScreenWindows } from './remote-desktop/screen-windows'
import { sessionWindows } from './session-windows'
import { tabWindows } from './tab-windows'
import { watchWindowDrag } from './remote-desktop/window-drag'
import { RemoteHost } from './remote-host'
import { RemoteOffers } from './remote-offer'
import { RemoteStatusPace } from './remote-status-pace'
import {
  loadDeviceKey,
  loadIdentity,
  loadRelayKey,
  newIdentity,
  newRelayKey,
} from './remote-identity'
import { watchPresence } from './presence'
import { watchClockJump, type ClockJumpWatcher } from './clock-jump'
import { RelayFeatures, RelayToken, readRelayFeatures } from './relay-token'
import { addOwnRelay, removeOwnRelay, updateOwnRelay, useOwnRelay } from './own-relay'
import {
  OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS,
  OwnRelayCapabilities,
  resolveBotWebhookRoute,
  sameRelayFeatureList,
} from './webhook-route'
import { checkRelayHere, createPinnedRelayFetch } from '../remote-host/relay-net'
import { accessKeyEnd, relayComboInit } from '@shared/remote/own-relay'
import { relayReport } from '@shared/remote/status'
import { withSessions } from '@shared/remote/sessions'
import { EXIT_FLUSH_OPTIONS, flushBeforeExit, readJsonFile } from './json-file'
import { SshAuditLog, sshAuditFile } from './ssh-audit'
import { formatDisplayInboxDir } from '../remote-host/plugin-remote'
import {
  ConfigSyncService,
  createInstalledPluginSyncBackend,
  DesktopLocalSyncAdapter,
  KettuCloudSyncBackend,
  resolveOwnRelaySyncConfigs,
} from './sync'
import { installDiscoveredMcp } from './mcp-install'
import { MarketUnauthorized, runMarketCall } from './market-api'
import { computerModelForRun, readComputerModel as readSystemComputerModel } from './system-model'
import { ComputerOverlay } from './computer-overlay'
import { computerAppIcon, computerUseStatus, serveComputerCapture } from './computer-use'
import { devicePlatformForRun, systemReleaseForRun } from './system-name'
import { isBuiltRenderer, rendererPage, rendererRoot } from './renderer'
import { SettingsStore } from './settings'
import { answerSettingsCall } from './settings-call'
import { answerThemeCall } from './theme-call'
import {
  assertSafeScratchSettingsOnDisk,
  effectiveDirect,
  hostSettings,
  mergeSettings,
  reachesHost,
  terminalSettings,
  validateSettingsPatch,
} from './settings-schema'
import { hasPendingFrame, isRevoked, watchSubframes } from './subframes'
import { DeviceHost } from './device-host'
import { PluginHost } from './plugin-host'
import { desktopPluginSystem } from './plugin-system-desktop'
import { TerminalHost } from './terminal-host'
import { drawsThemes, serveThemeAssets, themeScheme } from './theme-protocol'
import {
  hasSafeThemeFlag,
  THEME_STABILITY_MS,
  themeHealthFile,
  ThemeSafeModeGuard,
} from './theme-safe-mode'
import { readStartThemes, ThemeChecks, themeFilesIn } from './theme-checks'
import { setThemeAppVersion, readThemeSources, ThemeStore } from './themes'
import { watchThemeFolder } from './theme-watch'
import {
  collectAllowedThemeIds,
  readThemeMix,
  resolveMixOwner,
  themeChoice,
} from '@shared/theme-mix'
import { BUILTIN_THEME_ID, resolveThemeIcons } from '@shared/themes'
import type { PowerState } from '@shared/ipc'
import { KettuTray } from './tray'
import { TrayHostAgentsFeed } from './tray-host-agents'
import { openIslandTarget, openTrayTarget, TrayPanel } from './tray-panel'
import { TRAY_HOST_EVENTS } from '@shared/tray'
import { Updater } from './updater'
import { clearUpdateResume, saveUpdateResume } from './update-resume'
import { appDataPath, devUserDataPath } from './user-data'
import {
  applyVerbose,
  cancelPendingSessionEnd,
  checkWindowsUpdateRelaunchGuard,
  clearVerboseRecords,
  logsFolder,
  markCleanExit,
  markPendingSessionEnd,
  markRunning,
  openAppLog,
  waitForRunningMarked,
  watchConsole,
  watchProcesses,
} from './app-log'
import { startGraphics } from './graphics'
import { attachWindowsSessionEndListeners, WindowsSessionEndWatcher } from './windows-session-end'
import { addLogSecret, flushLogSync, redactLogText } from '@shared/log/process-log'
import { settingsPatchForLog, writeReport } from '@shared/log/report-bundle'
import {
  appFocused,
  applyAlwaysOnTop,
  applyTheme,
  applyWindowTheme,
  applyZoom,
  appWindows,
  configureWindows,
  createDevToolsWindow,
  createHiddenBrowserHostWindow,
  createMainWindow,
  currentWindow,
  isAppHidden,
  isAuxiliaryWindow,
  isHiddenOnClose,
  isOverlayWindow,
  isPanelWindow,
  isOwnWindow,
  reloadMainWindow,
  setBeforeShowWindow,
  setWindowHistoryHandler,
  setTrayIcon,
  showMainWindow,
  showOnActivate,
  watchTheme,
  watchWindowVisibility,
  windowForSession,
  WindowStateStore,
} from './window'
import { allowCallStacks, createWindowHangWatch, watchWindowHangs } from './window-hang'
import { attachWindowShortcuts } from './window-shortcuts'

// Outbound patch pace (ms) requested from remote hosts while all desktop windows are hidden/minimized.
const HIDDEN_REMOTE_PACE_MS = 250
// 本地桌面窗口隐藏或被完全遮挡时的流式补丁合并节拍（毫秒）；session.summary 不受此限制。
const HIDDEN_LOCAL_PACE_MS = 2_000

const log = createLogger('main')
const actionLog = createLogger('action')
const keptWindows = [sessionWindows, tabWindows]

const chromiumFeatures = [
  // Lets the app refuse a frame the keyboard by its `allow`, which this Chromium has off: a
  // plugin's page may not take the focus from where the user types.
  'BlockingFocusWithoutUserActivation',
  // Chromium draws classic scrollbars with arrow buttons on Linux; overlay ones take no room and
  // fade when idle, as on macOS. Windows reads the feature before this code runs, so the renderer
  // draws its scrollbars there (globals.css).
  ...(process.platform === 'linux' ? ['OverlayScrollbar'] : []),
]
app.commandLine.appendSwitch('enable-features', chromiumFeatures.join(','))
enableMainExposeGcSwitch(app.commandLine)

// Set before anything reads the data folder and before the single-instance lock, which Electron
// keys on it.
const userDataSwitch = app.commandLine.getSwitchValue('user-data-dir')
const devUserData = devUserDataPath({
  isPackaged: app.isPackaged,
  switchValue: userDataSwitch,
  appData: appDataPath(app, userDataSwitch),
  override: process.env['KETTU_USER_DATA'],
  cwd: process.cwd(),
})
if (devUserData) {
  app.setPath('userData', devUserData)
  log.info(`Development run: data in ${devUserData}`)
}
startGraphics()

async function start(): Promise<void> {
  const userDataPath = app.getPath('userData')
  const themeFiles = themeFilesIn(userDataPath)
  const themeSourcesFile = join(userDataPath, 'theme-sources.json')
  // Read while Electron starts, so the first window already has the right theme and bounds.
  setThemeAppVersion(app.getVersion())
  const settingsLoading = startupStep('settings', () => SettingsStore.load(userDataPath))
  const loading = Promise.all([
    settingsLoading,
    startupStep('windowState', () => WindowStateStore.load(userDataPath)),
    startupStep('appState', () => AppStateStore.load(userDataPath)),
    startupStep('themeSources', () => readThemeSources(themeSourcesFile)),
    startupStep('themes', () =>
      readStartThemes(
        themeFiles,
        settingsLoading.then((loaded) => loaded.get().appearance.colorTheme),
        ThemeChecks.load(
          userDataPath,
          app.getVersion(),
          app.isPackaged ? process.execPath : __filename,
        ),
      ),
    ),
  ])
  const accountLog = createLogger('account')
  const accountDeviceId = (): Promise<string | undefined> =>
    loadAccountDeviceId(userDataPath, (message) => accountLog.warn(message)).catch(
      (error: unknown) => {
        accountLog.warn(`Could not load account device id: ${(error as Error).message}`)
        return undefined
      },
    )
  // What the start needs of plain files further on, read by the time it gets there.
  const filesLoading = Promise.all([
    startupStep('browserOrigins', () => BrowserOriginStore.load(userDataPath)),
    startupStep('accountFile', () => Account.read(accountFile(userDataPath), accountLog)),
    startupStep('sharingFile', () => SharingStore.load(userDataPath, tokenCipher)),
    accountDeviceId(),
  ])
  let ready = false
  let triggerSafeThemeMode: (() => void) | null = null
  // Late-bound quit state so early listeners never hit a TDZ before quitFlow is created.
  let isAppQuitting = (): boolean => false
  const deepLinks = createDeepLinkDispatcher({
    isQuitting: () => isAppQuitting(),
    registerSecret: addLogSecret,
    sendCommand,
    log,
  })
  const initialDeepLink = findKettuDeepLinkInArgv(process.argv)
  if (initialDeepLink) deepLinks.handle(initialDeepLink)
  app.on('open-url', (event, url) => {
    event.preventDefault()
    cancelPendingSessionEnd()
    if (isAppQuitting()) return
    deepLinks.handle(url)
  })
  app.on('second-instance', (_event, argv, _cwd, data) => {
    cancelPendingSessionEnd()
    registerDeepLinkArgvSecrets(argv, addLogSecret)
    const deepLinkUrl = findKettuDeepLinkInArgv(argv)
    log.info('Second instance activated existing app')
    if (isAppQuitting()) return
    if (ready && hasSafeThemeFlag(argv)) {
      triggerSafeThemeMode?.()
    }
    // One Kettu per data folder, so debugging this one takes a restart, which the window asks.
    if (ready && asksForDebug(data) && !isDebugRun()) {
      sendCommand({ kind: 'confirm-debug-restart' })
      return
    }
    if (deepLinkUrl && deepLinks.handle(deepLinkUrl)) return
    if (ready) showMainWindow()
  })

  await app.whenReady()
  const relaunchGuard = await startupStep('updateGuard', checkWindowsUpdateRelaunchGuard)
  if (relaunchGuard.action === 'defer-exit') {
    log.info('Deferring relaunch while Windows update installer is active', {
      currentVersion: app.getVersion(),
      targetVersion: relaunchGuard.toVersion,
      reason: relaunchGuard.reason,
    })
    markCleanExit()
    app.quit()
    return
  }
  registerKettuProtocolClient(app, log)
  watchProcesses()
  void markRunning().catch((error: unknown) => log.error('Could not mark the run', error))
  const agentHostAhead = startAgentHostAhead()
  electronApp.setAppUserModelId(APP_USER_MODEL_ID)
  // The system opens its keychain at the first use, which everything encrypted waits for.
  void startupStep('keychain', () => identityCipher.available()).catch(() => {})
  const wasOpenedAtLogin =
    process.platform === 'darwin' ? app.getLoginItemSettings().wasOpenedAtLogin : false
  // The session holding the computer, which the overlay draws and the Computer pane shows.
  let computerHold: ComputerHold | null = null
  // The window's page only: the menu bar panel's needs no clipboard.
  restrictPermissions(
    session.defaultSession,
    (url) => rendererPage(url) === 'index',
    (contents) => isRevoked(contents) || hasPendingFrame(contents),
    () => !!computerHold?.window,
    (url) => rendererPage(url) === 'screen',
  )
  allowCallStacks(session.defaultSession, (url) => rendererPage(url) !== null)
  const windowHangs = createWindowHangWatch(app.commandLine.hasSwitch('remote-debugging-port'))
  const [settings, windowState, appState, themeSources, startThemes] = await loading
  if (isBuiltRenderer) {
    serveAppPage(session.defaultSession, rendererRoot, (url) => rendererPage(url) === 'index')
  }
  const windowPageReady = openWindowOverAppScheme(appState)
  const start = loginStart(settings.get(), wasOpenedAtLogin)

  // The system's languages are read once; macOS and Windows ask for a restart to change them.
  const systemLocale = matchLocale(app.getPreferredSystemLanguages())
  const localeOf = (file: SettingsFile): Locale =>
    resolveLocale(file.general.language, systemLocale)
  setLocale(localeOf(settings.get()))
  void syncLoginItemOnStartup(settings)
  initAppIcon(appWindows, {
    onWindowTaskbarChanged: applyBadgeTo,
    initialPinnedAppId: appState.get().windowsPinnedAppId,
    initialMacSyncAppBundleIcon: settings.get().appearance.macSyncAppBundleIcon,
    onPinnedAppIdChanged: (windowsPinnedAppId) => appState.update({ windowsPinnedAppId }),
  })
  applyAppIcon(settings.get().appearance.appIcon, {
    deferShortcutSync: true,
    macSyncAppBundleIcon: settings.get().appearance.macSyncAppBundleIcon,
  })
  applyTheme(settings.get().appearance.theme)
  applyZoom(settings.get().appearance.zoom)
  applyAlwaysOnTop(settings.get().appearance.alwaysOnTop)
  let browserSessionForProxyAuth: Electron.Session | null = null
  const proxyAuth = new CustomProxyAuthHandler({
    getProxy: () => settings.get().proxy,
    getBrowserProxy: () => settings.get().browser.proxy,
    isBrowserWebContents: (wc) =>
      browserSessionForProxyAuth !== null && wc.session === browserSessionForProxyAuth,
    onWarn: (message) => log.warn(message),
  })
  app.on('login', (event, wc, details, authInfo, callback) => {
    proxyAuth.handleLogin(event, wc, details, authInfo, callback)
  })
  const warnIfUnsupportedSocksProxy = (proxy: SettingsFile['proxy']): void => {
    const socksAuth = detectUnsupportedSocksProxyAuth(proxy)
    if (!socksAuth) return
    const source = proxy.mode === 'custom' ? 'Custom proxy' : 'Environment proxy'
    log.warn(
      `${source} ${socksAuth.endpoint} includes SOCKS credentials, which Chromium/Electron sessions do not support; use an HTTP/HTTPS proxy or a local unauthenticated SOCKS bridge instead.`,
    )
  }
  const warnIfUnsupportedSocksBrowserProxy = (
    browserProxy: SettingsFile['browser']['proxy'],
  ): void => {
    const socksAuth = detectUnsupportedSocksBrowserProxyAuth(browserProxy)
    if (!socksAuth) return
    log.warn(
      `Browser custom proxy ${socksAuth.endpoint} includes SOCKS credentials, which Chromium/Electron sessions do not support; use an HTTP/HTTPS proxy, follow global / no proxy, or a local unauthenticated SOCKS bridge instead.`,
    )
  }
  warnIfUnsupportedSocksProxy(settings.get().proxy)
  warnIfUnsupportedSocksBrowserProxy(settings.get().browser.proxy)
  // Pull request authors' avatars, on a session of their own so requests follow the proxy setting
  // and keep no cookies or storage.
  const avatarsSession = session.fromPartition('kettu-avatars')
  let avatarsProxy = avatarsSession.setProxy(sessionProxy(settings.get().proxy))
  const avatars = new Avatars(async (url, init) => {
    await avatarsProxy
    return avatarsSession.fetch(url, init) as unknown as Promise<Response>
  })
  // Release notes fetched from GitHub Releases, honoring the app's proxy without cookies or HTTP cache.
  const releaseNotesSession = session.fromPartition('kettu-release-notes', { cache: false })
  let releaseNotesProxy = releaseNotesSession.setProxy(sessionProxy(settings.get().proxy))
  // Offline browser extension update checks and verified zip downloads, honoring proxy without cookies.
  const extensionUpdatesSession = session.fromPartition('kettu-extension-updates', {
    cache: false,
  })
  let extensionUpdatesProxy = extensionUpdatesSession.setProxy(sessionProxy(settings.get().proxy))
  // Tier 3 native component manifests and binaries (such as the protocol converter), honoring
  // Kettu's proxy setting and OS system proxy without cookies or HTTP cache.
  const nativePluginsSession = session.fromPartition('kettu-native-plugins', { cache: false })
  let nativePluginsProxy = nativePluginsSession.setProxy(sessionProxy(settings.get().proxy))
  // Dedicated session pinned to OS system proxy mode so agent-host and plugins can query
  // Chromium's native Windows/macOS/Linux proxy stack (including PAC and bypass rules).
  const systemProxySession = session.fromPartition('kettu-system-proxy', { cache: false })
  const systemProxyReady = systemProxySession.setProxy({ mode: 'system' })
  let accountBase = ACCOUNT_URL
  try {
    accountBase = accountBaseUrl(process.env)
  } catch (error) {
    log.error(`Signing in to ${ACCOUNT_URL} instead`, error)
  }
  const networkGate = createDesktopNetworkGate(() => settings.get(), accountBase)
  const { modeSelected, cloudOn, marketCatalogOn } = networkGate
  // The Kettu account's requests and avatars, on a session of their own for the same reasons.
  const accountSession = session.fromPartition('kettu-account')
  let accountProxy = accountSession.setProxy(sessionProxy(settings.get().proxy))
  const accountFetch = networkGate.sessionFetch(accountSession, () => accountProxy, {
    extraUrls: [accountBase],
  })
  // Anonymous public Marketplace catalog reads stay isolated from `accountSession`.
  const marketPublicSession = session.fromPartition('kettu-marketplace-public', { cache: false })
  let marketPublicProxy = marketPublicSession.setProxy(sessionProxy(settings.get().proxy))
  const marketPublicFetch = networkGate.sessionFetch(marketPublicSession, () => marketPublicProxy, {
    extraUrls: [accountBase],
    publicMarketplace: true,
  })
  networkGate.guardSessions([
    session.defaultSession,
    avatarsSession,
    releaseNotesSession,
    extensionUpdatesSession,
    nativePluginsSession,
    accountSession,
    marketPublicSession,
  ])
  const accountAvatars = new Avatars(accountFetch, (url) =>
    accountAvatarRequestUrl(url, accountBase),
  )
  // Account loads later in startup; Marketplace calls read it lazily once signed in.
  let accountRef: Account | null = null
  const callMarket = (call: MarketCall) =>
    runMarketCall(call, {
      base: accountBase,
      fetch: accountFetch,
      anonymousFetch: marketPublicFetch,
      withToken: (run) =>
        cloudOn() && accountRef
          ? accountRef.withAccessToken(run, (error) => error instanceof MarketUnauthorized)
          : Promise.reject(new NotSignedIn()),
      signedOut: (error) => error instanceof NotSignedIn,
      allowAnonymous: marketCatalogOn,
    })
  // Made once sharing and the updater are, before remote access starts and a device can ask.
  let hostAdmin: HostAdmin | null = null
  let agentFoldersRef: AgentFolders | null = null
  // The overlays follow the themes as the window does; they are made after them.
  const browserViewsRef: { current: BrowserViews | null } = { current: null }
  const computerOverlayRef: { current: ComputerOverlay | null } = { current: null }
  const trayRef: { current: KettuTray | null } = { current: null }
  const themeSafeGuard = new ThemeSafeModeGuard({ file: themeHealthFile(userDataPath) })
  let themeStabilityTimer: ReturnType<typeof setTimeout> | null = null
  const clearThemeStabilityTimer = (): void => {
    if (themeStabilityTimer !== null) {
      clearTimeout(themeStabilityTimer)
      themeStabilityTimer = null
    }
  }
  const scheduleThemeStabilityCheck = (): void => {
    clearThemeStabilityTimer()
    if (themes.isSafeMode() || themes.chosenId() === BUILTIN_THEME_ID) return
    themeStabilityTimer = setTimeout(() => {
      themeStabilityTimer = null
      themeSafeGuard.markHealthy()
    }, THEME_STABILITY_MS)
  }
  let iconSyncGen = 0
  const syncThemeDesktopIcons = (): void => {
    const gen = ++iconSyncGen
    const mode = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
    const mix = readThemeMix(settings.get().appearance)
    const chosenId = themes.isSafeMode() ? BUILTIN_THEME_ID : themes.chosenId()
    const chosen = themes.chosenTheme()
    const icons = chosen ? resolveThemeIcons(chosen, mode) : null
    void (async () => {
      const [appIconPath, trayIconPath] = await Promise.all([
        chosen && mix.appIcon && icons?.app
          ? themes.resolvePackageAssetPath(chosenId, icons.app)
          : Promise.resolve(null),
        chosen && mix.trayIcon && icons?.tray
          ? themes.resolvePackageAssetPath(chosenId, icons.tray)
          : Promise.resolve(null),
      ])
      if (gen !== iconSyncGen) return
      applyThemeAppIcon(appIconPath)
      trayRef.current?.setThemeIcon(trayIconPath)
    })()
  }
  let trackedThemeId = settings.get().appearance.colorTheme
  let configSyncRef: ConfigSyncService | null = null
  let systemShuttingDown = false
  const themes = new ThemeStore(
    startThemes.folder,
    themeSources,
    startThemes.plugin,
    settings.get().appearance.colorTheme,
    {
      ...themeFiles,
      initialTweaks: startThemes.tweaks,
      inUse: startThemes.inUse,
      checked: (folder, plugin) => startThemes.checks.save(folder, plugin),
      sourcesFile: themeSourcesFile,
      market: {
        call: callMarket,
        cloudEnabled: marketCatalogOn,
        signedIn: () => cloudOn() && accountRef?.status().state === 'signed-in',
      },
      select: (id) => {
        const { themeComponents } = settings.get().appearance
        settings.update({ appearance: themeChoice(id, themes.state().installed, themeComponents) })
      },
      changed: (state, chosen) => {
        if (!themes.isSafeMode() && state.chosen !== trackedThemeId) {
          trackedThemeId = state.chosen
          if (state.chosen === BUILTIN_THEME_ID) {
            clearThemeStabilityTimer()
            themeSafeGuard.noteThemeApplied(BUILTIN_THEME_ID, null)
          } else {
            themeSafeGuard.noteThemeApplied(state.chosen, chosen?.name ?? state.chosen)
            scheduleThemeStabilityCheck()
          }
        }
        applyWindowTheme(chosen)
        syncThemeDesktopIcons()
        broadcast('themes:changed', state)
        configSyncRef?.localChanged()
        browserViewsRef.current?.lookChanged()
        computerOverlayRef.current?.settingsChanged()
        hostAdmin?.themesChanged(themes.hostThemes())
      },
    },
  )
  const initialLaunch = themeSafeGuard.evaluateLaunch({
    chosenId: themes.chosenId(),
    chosenName: themes.chosenTheme()?.name ?? null,
    flag: hasSafeThemeFlag(process.argv),
  })
  if (initialLaunch.resetChosenToBuiltin) {
    settings.update({ appearance: { colorTheme: BUILTIN_THEME_ID } })
    themes.choose(BUILTIN_THEME_ID)
    trackedThemeId = BUILTIN_THEME_ID
  }
  if (initialLaunch.safeMode) {
    themes.setSafeMode(initialLaunch.safeMode)
  }
  const allowedThemeIds = (): ReadonlySet<string> =>
    collectAllowedThemeIds(
      themes.chosenId(),
      readThemeMix(settings.get().appearance),
      themes.installedIds(),
      themes.isSafeMode(),
      themes.tweakedIds(),
    )
  const enterThemeSafeMode = () => {
    clearThemeStabilityTimer()
    themes.setSafeMode({ active: true, reason: 'shortcut' })
    return themes.state()
  }
  triggerSafeThemeMode = () => {
    enterThemeSafeMode()
  }
  const exitThemeSafeMode = (keepBuiltin: boolean) => {
    const previous = themes.safeMode()
    themeSafeGuard.clearFallback()
    if (keepBuiltin) {
      clearThemeStabilityTimer()
      trackedThemeId = BUILTIN_THEME_ID
      settings.update({ appearance: { colorTheme: BUILTIN_THEME_ID } })
      themes.choose(BUILTIN_THEME_ID)
      themes.setSafeMode(null)
      return themes.state()
    }
    const restoreId = previous?.themeId
    themes.setSafeMode(null)
    if (restoreId && themes.chosenId() === BUILTIN_THEME_ID && themes.themeById(restoreId)) {
      settings.update({ appearance: { colorTheme: restoreId } })
      themes.choose(restoreId)
    } else if (themes.chosenId() !== BUILTIN_THEME_ID) {
      themeSafeGuard.noteThemeApplied(themes.chosenId(), themes.chosenTheme()?.name ?? null)
      scheduleThemeStabilityCheck()
    }
    return themes.state()
  }
  configureThemeSoundResolver(async (scenario) => {
    if (themes.isSafeMode()) return null
    await themes.whole()
    const mix = readThemeMix(settings.get().appearance)
    const owner = resolveMixOwner(themes.chosenId(), mix.sounds, themes.installedIds())
    const soundTheme = themes.effectiveTheme(owner.id, { includeTweaks: owner.useTweaks })
    const asset = soundTheme?.sounds?.[scenario]
    if (!asset) return null
    return themes.resolvePackageAssetPath(owner.id, asset)
  })
  applyWindowTheme(themes.chosenTheme())
  watchTheme()
  nativeTheme.on('updated', syncThemeDesktopIcons)
  let pendingInitialPageRecovery = hasPageRecoveryFlag(process.argv)
  configureWindows({
    state: windowState,
    systemLocale,
    consumeInitialPageRecovery: () => {
      if (!pendingInitialPageRecovery) return false
      pendingInitialPageRecovery = false
      return true
    },
    onThemeSafeShortcut: enterThemeSafeMode,
    onWindowThemeLoaded: () => scheduleThemeStabilityCheck(),
    onWindowThemeIncident: (kind) => {
      const triggered = themeSafeGuard.noteIncident(kind)
      if (!triggered) return
      clearThemeStabilityTimer()
      trackedThemeId = BUILTIN_THEME_ID
      settings.update({ appearance: { colorTheme: BUILTIN_THEME_ID } })
      themes.choose(BUILTIN_THEME_ID)
      themes.setSafeMode(triggered)
      log.warn(
        `Theme "${triggered.themeName ?? triggered.themeId ?? 'unknown'}" caused repeated ${kind}; fell back to built-in theme`,
      )
    },
  })
  setBadgeEnabled(settings.get().notifications.badge)
  // Shown while general.trayIcon is on, whatever closing the window does. The updater is made later.
  let checkForUpdates = (): void => {}
  // Bound once QuitFlow is constructed so tray, panel, and menu all share one restart path.
  let restartApp = (): void => {}
  // Bound to hide covering BrowserViews once BrowserViews is created below.
  let reloadAppWindow = (target: BrowserWindow | null): boolean => reloadMainWindow(target)
  // The panel's page reads its settings as it starts, so it opens only once main answers calls.
  let ipcReady = false
  let trayHostAgents: TrayHostAgentsFeed | null = null
  const trayPanel =
    process.platform === 'darwin'
      ? new TrayPanel({
          systemLocale,
          open: (target) => openTrayTarget(target),
          restart: () => restartApp(),
          quit: () => app.quit(),
          toggle: (which, action) => {
            if (which === 'island') {
              if (action === 'retry') island.retry()
              else settings.update({ notifications: { island: action === 'on' } })
            } else if (which === 'sound') {
              settings.update({ notifications: { sound: action === 'on' } })
            } else if (which === 'prevent-sleep') {
              const order = ['off', 'ac', 'always'] as const
              const current = settings.get().remote.preventSleep
              const next = order[(order.indexOf(current) + 1) % order.length]!
              settings.update({ remote: { preventSleep: next } })
            } else if (which === 'theme') {
              const order = ['system', 'light', 'dark'] as const
              const current = settings.get().appearance.theme
              const next = order[(order.indexOf(current) + 1) % order.length]!
              settings.update({ appearance: { theme: next } })
            } else if (action === 'retry') {
              // Applying the setting again reads the key anew, which is what failed.
              void remoteHost.setEnabled(settings.get().remote.enabled)
            } else {
              settings.update({ remote: { enabled: action === 'on' } })
            }
          },
          saveWidgets: (widgets) => {
            settings.update({ appearance: { trayWidgets: widgets } })
          },
          onHidden: () => trayHostAgents?.deactivate(),
        })
      : null
  const tray = new KettuTray({
    open: () => {
      if (!isAppQuitting()) showMainWindow()
    },
    reloadWindow: () => {
      if (isAppQuitting()) return
      const target =
        appWindows().find((win) => {
          const contents = liveContents(win)
          return contents !== null && isRevoked(contents)
        }) ?? currentWindow()
      if (!target) {
        showMainWindow()
        return
      }
      if (target.isMinimized()) target.restore()
      if (!target.isVisible()) target.show()
      target.focus()
      reloadAppWindow(target)
    },
    restart: () => restartApp(),
    quit: () => app.quit(),
    newSession: () => sendCommand({ kind: 'new-session' }),
    shortcuts: () => settings.get().shortcuts,
    // As the app menu's item does: Updates shows the answer, the window being closed or not.
    checkForUpdates: () => {
      sendCommand({ kind: 'open-settings', section: 'updates' })
      checkForUpdates()
    },
    openDebugMode: () => sendCommand({ kind: 'open-settings', section: 'advanced' }),
    ...(trayPanel
      ? {
          togglePanel: (bounds: Electron.Rectangle) => {
            if (!ipcReady) return false
            trayPanel.toggle(bounds)
            return true
          },
          hidePanel: () => trayPanel.hide(),
          disposePanel: () => trayPanel.dispose(),
        }
      : {}),
  })
  trayRef.current = tray
  tray.setAppearance(settings.get().appearance)
  tray.setVisible(settings.get().general.trayIcon)
  syncThemeDesktopIcons()

  const mediaGrants = new MediaGrants()
  const [browserOrigins, storedSignIn, sharingStore] = await filesLoading
  // From the pages' own partition, with the cache they loaded the icon into. The file is read in
  // the background; the window asks for the icons and waits for it then.
  const browserSession = session.fromPartition(BROWSER_PARTITION)
  browserSessionForProxyAuth = browserSession
  const browserProxy = new BrowserProxySync(browserSession, {
    onError: (error) => log.warn(`Failed to update built-in browser proxy: ${String(error)}`),
  })
  void browserProxy.sync(settings.get().proxy, settings.get().browser.proxy)
  const siteIcons = SiteIcons.open(userDataPath, {
    fetch: createNetIconFetch({
      request: (options) => net.request(options),
      session: browserSession,
      beforeRequest: () => browserProxy.ready(),
    }),
    changed: (event) => broadcast('browser:site-icon', event),
  })
  // The browser tools need the host to answer them, and the pages need the window, so each takes
  // the other's work through this one late binding.
  let browserTools: BrowserTools | null = null
  // The host shows a new origin in the session's thread; it is made after the pages.
  const hostRef: { current: AgentHost | null } = { current: null }
  const hostSessionsRef: { current: HostSessions | null } = { current: null }
  let remoteBrowserRef: RemoteBrowser | null = null
  const browserSessionHostOf = (sessionId: string): string | null =>
    hostOfSessionKey(sessionId) ??
    remoteBrowserRef?.hostOf(sessionId) ??
    hostSessionsRef.current?.hostOfSession(sessionId) ??
    null
  const browserTabsReporter = new BrowserTabsReporter({
    hostOf: browserSessionHostOf,
    reportLocal: (sessionId, tabs) => hostRef.current?.browserTabs(sessionId, tabs),
    syncLocal: (sessions) => hostRef.current?.syncBrowserTabs(sessions),
    reportRemote: (hostId, sessionId, tabs) =>
      hostSessionsRef.current?.request(hostId, 'browser.reportTabs', {
        sessionId: rawSessionId(sessionId),
        tabs,
      }) ?? false,
  })
  // A page in a window of its own tells only that window, and the session's pages only the others.
  const pageOf = (tabId: string | null) => (window: BrowserWindow) =>
    tabId === null ? !tabWindows.showsPage(window) : tabWindows.windowOfPage(tabId) === window
  const browserViews = new BrowserViews({
    window: (sessionId, tabId) =>
      (tabId !== undefined ? tabWindows.windowOfPage(tabId) : null) ?? windowForSession(sessionId),
    ensureWindow: () => (isAppQuitting() ? null : createHiddenBrowserHostWindow()),
    canEnsureWindow: () => !isAppQuitting(),
    send: (state, tabId) => {
      broadcast('browser:state', state, pageOf(tabId))
      if (tabId !== null) return tabWindows.pageMoved(tabId, state.url)
      if (!isDraftBrowserSession(state.sessionId)) {
        browserTabsReporter.update(state.sessionId, sessionBrowserTabsOf(state))
      }
    },
    dialogOpened: (tabId, type, accepted) => browserTools?.dialogOpened(tabId, type, accepted),
    navigationNotice: (tabId, message) => browserTools?.navigationNotice(tabId, message),
    control: (sessionId) => browserTools?.control(sessionId) ?? IDLE_CONTROL,
    isInjecting: (tabId) => browserTools?.isInjecting(tabId) ?? false,
    overlayRequest: (sessionId, request) => {
      if (request.type === 'take-over') {
        if (!browserTools?.takeOver(sessionId)) externalBrowser.resyncOverlay(sessionId)
      } else if (request.type === 'hand-back') {
        if (!browserTools?.handBack(sessionId)) externalBrowser.resyncOverlay(sessionId)
      } else if (request.type === 'answer') {
        if (!browserTools?.answerAsk(sessionId, request.outcome)) {
          externalBrowser.resyncOverlay(sessionId)
        }
      }
    },
    settings: () => settings.get(),
    themes: () => themes.state(),
    systemLocale,
    created: (tabId, contents) => browserTools?.watch(tabId, contents),
    reattached: (tabId, contents) => browserTools?.reattached(tabId, contents),
    closed: (tabId) => browserTools?.forgetTab(tabId),
    ended: (sessionId) => {
      browserTools?.forget(sessionId)
      remoteBrowser.pageClosed(sessionId)
      browserTabsReporter.clear(sessionId)
    },
    agentTabClosed: (sessionId) => browserTools?.agentTabClosed(sessionId),
    panelClosed: (sessionId) => {
      browserTools?.releaseTakeover(sessionId)
    },
    failed: (sessionId, kind, message) => browserTools?.pageFailed(sessionId, kind, message),
    origins: browserOrigins,
    originAsked: (request) => {
      if (!remoteBrowser.originAsked(request)) hostRef.current?.originAsked(request)
    },
    originAnswered: (request) => {
      if (!remoteBrowser.originAnswered(request)) hostRef.current?.originAnswered(request)
    },
    removed: (sessionId) => {
      remoteBrowser.pageRemoved(sessionId)
      browserTabsReporter.clear(sessionId)
    },
    siteOpened: (pageUrl, favicons) => {
      if (favicons) void siteIcons.favicons(pageUrl, favicons)
      else siteIcons.visited(pageUrl)
    },
    annotated: (event) =>
      broadcast('browser:annotated', event, (window) => tabWindows.hearsPick(window, event)),
    findResult: (result, tabId) => broadcast('browser:find-result', result, pageOf(tabId)),
    consoleErrors: (event, tabId) => broadcast('browser:console-errors', event, pageOf(tabId)),
    openTabWindow: (tab) => tabWindows.openBeside(tab),
    showTabWindow: (tabId) => tabWindows.show(tabWindowKey({ kind: 'browser', id: tabId })),
    tabGone: (tabId) => tabWindows.gone('browser', tabId),
    createDevToolsWindow: (title) => createDevToolsWindow(title),
  })
  browserViewsRef.current = browserViews
  tabWindows.usePages(browserViews)
  let browserExtensionUpdater: BrowserExtensionUpdater | null = null
  const externalBrowser = new ExternalBrowserManager({
    env: {
      verifyChromeListener: chromeOwnsSocket,
      platform: process.platform,
      home: app.getPath('home'),
      localAppData: process.env.LOCALAPPDATA ?? null,
      configHome: process.env.XDG_CONFIG_HOME ?? null,
      programFiles: [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(
        (dir): dir is string => !!dir,
      ),
    },
    appVersion: app.getVersion(),
    helperBinaryPath: app.isPackaged
      ? join(process.resourcesPath, 'helpers', browserHostFile(process.platform))
      : join(app.getAppPath(), 'out', 'helpers', browserHostFile(process.platform)),
    settings: () => settings.get(),
    control: (sessionId) => browserTools?.control(sessionId) ?? IDLE_CONTROL,
    isInjecting: (tabId) => browserTools?.isInjecting(tabId) ?? false,
    gateControl: (sessionId) => browserTools?.gateControl(sessionId) ?? Promise.resolve(),
    checkOrigin: (sessionId, url) => browserViews.checkOrigin(sessionId, url),
    needsOriginApproval: (sessionId, url) => browserViews.needsOriginApproval(sessionId, url),
    watchTarget: (tabId, target) => browserTools?.watch(tabId, target),
    reattachedTarget: (tabId, target) => browserTools?.reattached(tabId, target),
    forgetTarget: (tabId) => browserTools?.forgetTab(tabId),
    dialogOpened: (tabId, type, accepted) => browserTools?.dialogOpened(tabId, type, accepted),
    userTakeOver: (sessionId, tabId) => browserTools?.takeOver(sessionId, tabId),
    revertUserTakeOver: (sessionId, tabId) => browserTools?.revertTakeOver(sessionId, tabId),
    userHandBack: (sessionId, tabId) => browserTools?.handBack(sessionId, tabId),
    userAnswerAsk: (sessionId, outcome, tabId) =>
      browserTools?.answerAsk(sessionId, outcome, tabId),
    agentTabClosed: (sessionId) => browserTools?.agentTabClosed(sessionId),
    focusKettu: () => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
      if (win) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    },
    extensionUpdateFor: (conn) => browserExtensionUpdater?.extensionUpdateFor(conn) ?? null,
    onExtensionConnectionsChanged: (reason) => {
      browserExtensionUpdater?.handleConnectionsChanged(reason)
    },
    onOpenExtensionUpdate: (conn) => {
      showMainWindow()
      if (process.platform === 'darwin') app.focus({ steal: true })
      const target = inferExtensionDownloadTarget(conn.browserId, conn.browserName)
      broadcast('browser:open-extension-update-dialog', { target })
    },
    onSessionState: (state) => {
      if (state.engine === 'builtin') {
        browserViews.reattachVisibleWindow(state.sessionId)
      }
      broadcast('browser:external-state', state)
    },
    onExternalNotice: (notice) => broadcast('browser:external-notice', notice),
    log: (level, message) => log[level](`external-browser: ${message}`),
  })
  let lastNotifiedExtensionLatestVersion: string | null = null
  browserExtensionUpdater = new BrowserExtensionUpdater({
    appVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    fetch: networkGate.sessionFetch(extensionUpdatesSession, () => extensionUpdatesProxy),
    settings: () => settings.get(),
    appState,
    listInstances: () => externalBrowser.listExtensionInstances(),
    downloadsDir: () => app.getPath('downloads'),
    revealPath: (filePath) => shell.showItemInFolder(filePath),
    onChanged: (status) => {
      broadcast('browser:extension-update-changed', status)
      const latestVersion = status.latest?.version ?? null
      if (latestVersion !== lastNotifiedExtensionLatestVersion) {
        lastNotifiedExtensionLatestVersion = latestVersion
        externalBrowser.notifyExtensionUpdateChanged()
      }
    },
    log: (level, message) => log[level](`browser-extension-updates: ${message}`),
  })
  void externalBrowser.startExtensionHost()
  browserTools = new BrowserTools({
    views: browserViews,
    external: externalBrowser,
    controlChanged: (sessionId) => browserViews.controlChanged(sessionId),
    acted: (sessionId, at, click) => browserViews.acted(sessionId, at, click),
    handedBack: (sessionId, ms) => {
      if (!remoteBrowser.handedBack(sessionId, ms))
        hostRef.current?.browserHandedBack(sessionId, ms)
    },
    askAnswered: (sessionId, outcome) => {
      if (!remoteBrowser.askAnswered(sessionId, outcome))
        hostRef.current?.browserAskAnswered(sessionId, outcome)
    },
    opened: (sessionId) => {
      if (!browserViews.agentIsAway(sessionId)) broadcast('browser:opened', { sessionId })
    },
    log: (level, message) => log[level](`browser: ${message}`),
    waiting: (callId, waiting) => hostRef.current?.browserWaiting(callId, waiting),
  })
  // Local artifacts service port (and optional external MCP HTTP port); browser forwards never bind onto them.
  let localServicePort: number | null = null
  let externalServicePort: number | null = null
  // Other hosts' agents drive the pages of the turns this computer sends them.
  const remoteBrowser = new RemoteBrowser({
    run: (callId, sessionId, tool, args, projectPath, waiting, allowTab, options) =>
      browserTools!.call(callId, sessionId, tool, args, projectPath, waiting, allowTab, options),
    forward: (hostId, sessionId, forward) =>
      remoteHost.forward(
        hostId,
        sessionId,
        forward,
        (() => {
          const blocked = [localServicePort, externalServicePort].filter(
            (port): port is number => port !== null,
          )
          return blocked.length > 0 ? blocked : undefined
        })(),
      ),
    closeForwards: (hostId, sessionId) => remoteHost.closeForwards(hostId, sessionId),
    answerOrigin: (sessionId, requestId, decision) =>
      browserViews.answerOrigin(sessionId, requestId, decision),
    request: (hostId, method, params) => hostSessions.request(hostId, method, params),
    turnEnded: (sessionId) => browserTools!.turnEnded(sessionId),
    askAnswered: (sessionId, outcome) => browserTools!.answerAsk(sessionId, outcome),
    log: (level, message) => log[level](`browser: ${message}`),
  })
  remoteBrowserRef = remoteBrowser
  const readOnBattery = (): boolean => {
    try {
      return powerMonitor.isOnBatteryPower()
    } catch {
      return false
    }
  }
  const readPowerState = (): PowerState => {
    const onBattery = readOnBattery()
    let thermalHigh = false
    try {
      const thermal = powerMonitor.getCurrentThermalState?.()
      thermalHigh = thermal === 'serious' || thermal === 'critical'
    } catch {
      // Fall back to battery state when thermal monitoring is unavailable.
    }
    return { onBattery, lowPower: onBattery || thermalHigh }
  }
  const broadcastPowerState = (): void => {
    broadcast('power:changed', readPowerState())
  }
  const initialRemote = settings.get().remote
  const idleSleepBlocker = new IdleSleepBlocker({
    backend: createPowerSaveBackend({
      electronBackend: powerSaveBlocker,
      ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') || undefined,
      ozonePlatformHint: app.commandLine.getSwitchValue('ozone-platform-hint') || undefined,
      log: createLogger('power-save'),
    }),
    onBattery: readOnBattery(),
    remoteEnabled: initialRemote.enabled,
    remotePreventSleep: initialRemote.preventSleep,
  })
  const terminalHost = new TerminalHost({
    settings: () => terminalSettings(settings.get()),
    proxy: () => settings.get().proxy,
    onReady: () => broadcast('terminals:ready', null),
    onHandedBack: (sessionId, ms) => hostRef.current?.terminalHandedBack(sessionId, ms),
  })
  const deviceHost = new DeviceHost({
    allowDevices: () => true,
    onHandedBack: (sessionId, ms) => hostRef.current?.deviceHandedBack(sessionId, ms),
    reconcileLeases: (sessionIds) =>
      hostRef.current?.reconcileDeviceLeases(sessionIds) ?? Promise.resolve(null),
  })
  const pluginHost = new PluginHost({
    handPort: (port) => hostRef.current?.pluginPort(port) ?? false,
  })
  // Set once the sharing service exists; the host reports ready only after that, at each start.
  let reconcileSharing: (() => void) | null = null
  let sharingArtifactsChanged: (() => void) | null = null
  let renderArtifactFrame:
    | ((
        id: string,
        version: number,
        frame: string,
      ) => Promise<{ png: Buffer; width: number; height: number } | null>)
    | null = null
  // Side by side, as the window waits for all of them.
  const [signIns, { marketKeys, sshSecrets, sshVault, ownRelayKeyStore }] = await Promise.all([
    startupStep('signIns', () =>
      startSignIns(userDataPath, browserSession.cookies, (sites) =>
        broadcast('sign-ins:changed', sites),
      ),
    ),
    loadSecretStores(userDataPath, {
      marketServers: () => settings.marketServers(),
      marketKeysChanged: (contents) => {
        hostRef.current?.pushMarketKeys(contents)
        configSyncRef?.localChanged()
      },
      sshSecretsChanged: (secrets) => {
        hostRef.current?.pushSshSecrets(secrets)
        configSyncRef?.localChanged()
      },
      sshVaultChanged: (snapshot) => {
        hostRef.current?.pushSshVault(snapshot)
        configSyncRef?.localChanged()
        broadcast('ssh-vault:changed', snapshot)
        hostAdmin?.sshVaultChanged(snapshot)
      },
    }),
    ...keptWindows.map((windows) =>
      startupStep('keptWindows', () =>
        windows.load(userDataPath, {
          leaving: () => quitFlow.quitting,
          restore: settings.get().general.restoreLastSession,
        }),
      ),
    ),
  ])
  registerSignInIpc(signIns.signIns)
  const sshAudit = new SshAuditLog(sshAuditFile(userDataPath), createLogger('ssh-audit'))
  let remoteDesktopRef: RemoteDesktopHostService | null = null
  const computerOverlay = new ComputerOverlay({
    control: (sessionId, action) => agentHost.computerControl(sessionId, action),
    remoteDesktopControl: (action) => {
      if (action === 'rd-read-only') {
        void remoteDesktopRef?.demoteActiveControllerToReadOnly()
      } else {
        void remoteDesktopRef?.disconnectAll('host_disconnected')
      }
    },
    frame: () => agentHost.computerFrame(),
    appIcon: (path) => computerAppIcon(path),
    settings: () => settings.get(),
    themes: () => themes.state(),
    systemLocale,
  })
  computerOverlayRef.current = computerOverlay
  serveComputerCapture(
    session.defaultSession,
    () => computerHold,
    (url) => rendererPage(url) === 'index',
  )
  // Made with the updater, further down; the island reads it only once it runs.
  let updaterMade: Updater | null = null
  const islandLog = createLogger('island')
  const nativePluginsLog = createLogger('native-plugins')
  const logNativePlugins: LogFn = (level, message) => nativePluginsLog[level](message)
  // 客户端原生插件（Tier 3）通用宿主：负责按 OS 过滤目录、受管目录装卸、验签与生命周期管理。
  const nativePluginsDir = join(app.getPath('userData'), 'native-plugins')
  const nativePlugins = new ClientNativePluginHost({
    baseDir: nativePluginsDir,
    appVersion: app.getVersion(),
    route: () => {
      const mirrors = mirrorSourcesFromSignedList(appState.get().updateSources)
      return {
        downloadSource: settings.get().updates.source,
        cloudEnabled: cloudOn(),
        mirrorSources: mirrors.mirrorSources,
        connectTimeoutMs: mirrors.connectTimeoutMs,
        stallTimeoutMs: mirrors.stallTimeoutMs,
      }
    },
    fetcher: networkGate.sessionFetch(
      nativePluginsSession,
      () => nativePluginsProxy,
    ) as unknown as (
      url: string,
      init?: { headers?: Record<string, string>; signal?: AbortSignal },
    ) => Promise<NativePluginFetchResponse>,
    // A development run installs a bridge built by `pnpm build:bridge`; releases download it.
    bundledSource: (id) =>
      id === DYNAMIC_ISLAND_PLUGIN_ID
        ? bundledIslandHelperFile()
        : id === PROTOCOL_BRIDGE_PLUGIN_ID && !app.isPackaged
          ? join(app.getAppPath(), 'out', 'native-plugins', protocolBridgeFile(process.platform))
          : null,
    legacyDynamicIslandEnabled: () => settings.get().notifications.island,
    log: nativePluginsLog,
    recalls: recallReader({ call: callMarket, allowed: marketCatalogOn, log: logNativePlugins }),
    keptRecalls: () => keptRecalls(userDataPath, logNativePlugins),
    onChanged: (snapshot) => broadcast('native-plugins:changed', snapshot),
  })
  // Every host signed in to an account says its plan limit notices; this computer says each once.
  const repeatedNotices = new RepeatedNotices()
  const colorMode = (): 'light' | 'dark' => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  // Notch island helper is macOS-only; sanitized JSON snapshot exports across all desktop platforms.
  const islandSnapshot = new IslandSnapshotWriter({
    filePath: islandSnapshotPath(userDataPath),
    log: islandLog,
  })
  const island = new IslandBridge({
    enabled: () =>
      process.platform === 'darwin' &&
      nativePlugins.isEnabled(DYNAMIC_ISLAND_PLUGIN_ID) &&
      settings.get().notifications.island,
    snapshotEnabled: () => true,
    allowed: (kind) =>
      kind === 'update'
        ? settings.get().notifications.updates
        : settings.get().notifications[ATTENTION_SETTING[kind]],
    windowFocused: appFocused,
    colorMode,
    reduceMotion: () => shownReduceMotion(settings.get().appearance),
    style: () => settings.get().notifications.islandStyle,
    display: () => settings.get().notifications.islandDisplay,
    version: app.getVersion(),
    locale: () => currentLocale(),
    limitView: () => settings.get().usage.limits,
    strings: () => islandHelperStrings(),
    spawn: () =>
      spawnIslandHelper({
        resolveBinary: () => nativePlugins.getInstalledBinaryPath(DYNAMIC_ISLAND_PLUGIN_ID),
      }),
    connectLocal: (onEvent, onClose) => {
      const port = agentHost.connectMain(ISLAND_HOST_EVENTS)
      if (!port) return null
      const client = new IslandHostPort(port, onEvent, onClose)
      return {
        request: (method, params) => client.request(method, params),
        close: () => client.close(),
      }
    },
    // Another host's session is read and answered through the relay the windows use.
    callRemote: (hostId, method, params) => hostSessions.call(hostId, method, params),
    openRemotes: () => hostSessions.openHosts(),
    open: openIslandTarget,
    updateStatus: () => updaterMade?.getStatus() ?? null,
    pluginLines: () =>
      Object.entries(settings.get().appearance.pluginSlots)
        .filter(([, shown]) => shown)
        .map(([key]) => key as PluginSlotKey),
    noticeAction: (action) => {
      if (typeof action === 'object') {
        openTrayTarget(action)
        return
      }
      if (action !== 'restart') {
        sendCommand({ kind: action === 'usage' ? 'open-usage' : 'open-updates' })
        return
      }
      try {
        updaterMade?.restart()
      } catch (error) {
        islandLog.warn(`Could not restart to update: ${String(error)}`)
      }
    },
    status: (state) => {
      broadcast('island:changed', state)
      nativePlugins.notifyDriverStateChanged(DYNAMIC_ISLAND_PLUGIN_ID)
    },
    log: islandLog,
    localHostName: () => settings.get().remote.name?.trim() || hostname(),
    localPlatform: process.platform,
    snapshot: islandSnapshot,
  })
  const islandDriver = registerIslandDriver({
    nativePlugins,
    settings,
    island,
    log: nativePluginsLog,
  })
  registerProtocolBridge(nativePlugins, {
    appVersion: app.getVersion(),
    stop: () => agentHost.stopProtocolBridge(),
  })
  const remoteDesktopSupported = process.platform === 'darwin' || process.platform === 'win32'
  const remoteDesktop = new RemoteDesktopHostService({
    supported: remoteDesktopSupported,
    platform: process.platform,
    getSettings: () => settings.get().remoteDesktop,
    getComputerUseEnabled: () => settings.get().computerUse.enabled,
    getAllowRemoteAgentAutomation: () => settings.get().computerUse.allowRemoteAgentAutomation,
    getHostName: () => settings.get().remote.name?.trim() || hostname(),
    program: bundledProgram(),
    getComputerHold: () => computerHold,
    pauseComputerUse: (sessionId) => {
      agentHost.computerControl(sessionId, 'take-over')
    },
    onIndicatorChange: (indicator) => computerOverlay.setRemoteDesktop(indicator),
    onPointerInput: (event, onPrimaryDisplay) =>
      computerOverlay.remotePointerInput(event, onPrimaryDisplay),
    ...hostSystem,
    socketDir: join(nativePluginsDir, '.sockets'),
    log: createLogger('remote-desktop'),
  })
  remoteDesktopRef = remoteDesktop
  followScreenLock((locked) => remoteDesktop.onScreenLockChanged(locked))

  function portChannelOf<T = unknown>(port: MessagePortMain): PortChannel<T> {
    return {
      send: (message) => port.postMessage(message),
      onMessage: (listener) => {
        port.on('message', (event) => listener(event.data as T))
        port.start()
      },
      onClose: (listener) => port.on('close', listener),
      close: () => port.close(),
    }
  }

  const formerPluginGone = retireFormerPlugin(nativePluginsDir, () =>
    settings.update({ remoteDesktop: { enabled: false } }),
  ).catch((error: unknown) => nativePluginsLog.error('清理旧的远程桌面插件失败', error))
  void formerPluginGone.then(() => remoteDesktop.start())
  const nativePluginsReady = formerPluginGone
    .then(() => nativePlugins.init())
    .catch((error: unknown) => {
      nativePluginsLog.error('初始化客户端原生插件宿主失败', error)
    })
  const startNativePluginUpdateChecks = (immediate: boolean): void =>
    nativePlugins.startBackgroundUpdateChecks({
      immediate,
      delayMs: 30_000,
      intervalMs: 6 * 60 * 60_000,
      ready: nativePluginsReady,
    })
  if (modeSelected()) startNativePluginUpdateChecks(false)
  nativeTheme.on('updated', () => island.appearanceChanged())
  nativeTheme.on('updated', () => agentHost.pushColorMode(colorMode()))
  let startupGc: MainStartupGcHandle | null = null
  const stopWatchingThemes = watchThemeFolder(themeFiles.dir, () =>
    themes.refresh({ rescan: true }),
  )
  app.on('will-quit', () => {
    startupGc?.cancel()
    startupGc = null
    stopWatchingThemes()
    nativePlugins.stopBackgroundUpdateChecks()
    island.quit()
    void nativePlugins.dispose()
  })
  let botRemoteHandler: (call: BotRemoteCall) => Promise<BotRemoteAnswer> = async () => ({
    ok: false,
    code: 'offline',
    message: 'Remote host sessions are still starting.',
  })
  let hostBridgeHandler: (call: HostBridgeCall) => Promise<HostBridgeAnswer> = async () => ({
    ok: false,
    code: 'offline',
    message: 'Remote host sessions are still starting.',
  })
  let remoteHostRef: RemoteHost | null = null
  let inboxStatusRef: (() => Promise<HostInboxStatus>) | null = null
  let sharingRef: Sharing | null = null
  const ownRelayCaps = new OwnRelayCapabilities()
  let ownRelayKeysRef: () => Readonly<Record<string, string>> = () => ({})
  let accountSignedInRef: () => boolean = () => false
  const primaryOwnRelayKeyOf = (file: SettingsFile = settings.get()): string | null => {
    const keys = ownRelayKeysRef()
    const primary = orderedEnabledOwnRelays(file.remote)[0] ?? file.remote.ownRelays[0]
    if (primary && keys[primary.id]) return keys[primary.id]!
    return keys.default ?? null
  }
  const buildHostSettings = (file: SettingsFile = settings.get()) => {
    const selected = isOnboardingModeSelected(file.onboarding)
    const keys = ownRelayKeysRef()
    const own = file.remote.ownRelay
    const orderedOwns = orderedEnabledOwnRelays(file.remote)
    const resolved = resolveBotWebhookRoute({
      cloudEnabled: effectiveDesktopCloudEnabled(file),
      signedIn: accountSignedInRef(),
      officialRelayEnabled: file.remote.relay,
      officialAccessToken: null,
      ownRelayEnabled: file.remote.ownRelayEnabled,
      ownRelay: own,
      ownRelayKey: primaryOwnRelayKeyOf(file),
      ownRelayFeatures: own ? ownRelayCaps.peek(own.url, own.pin) : null,
      ownRelays: orderedOwns.map((entry) => ({
        id: entry.id,
        url: entry.url,
        pin: entry.pin,
        enabled: entry.enabled,
        key: keys[entry.id] ?? null,
        features: ownRelayCaps.peek(entry.url, entry.pin),
      })),
      webhookRelayId: file.remote.webhookRelayId,
    })
    return {
      ...hostSettings(file, systemLocale, { onboardingPending: !selected }),
      webhookRoute: resolved.info,
    }
  }
  const refreshOwnRelayCapabilities = (): Promise<void> => {
    const file = settings.get()
    const enabled = orderedEnabledOwnRelays(file.remote)
    if (enabled.length === 0) return Promise.resolve()
    return Promise.all(enabled.map((entry) => ownRelayCaps.ensure(entry.url, entry.pin))).then(
      () => {
        agentHost.pushSettings(buildHostSettings())
        void configSyncRef?.onAccountChanged()
      },
    )
  }
  const ensureOwnRelaySyncCapabilities = async (): Promise<void> => {
    const file = settings.get()
    const keys = ownRelayKeysRef()
    const enabled = orderedEnabledOwnRelays(file.remote).filter((entry) => Boolean(keys[entry.id]))
    if (enabled.length === 0) return
    await Promise.all(
      enabled.map((entry) => {
        const before = ownRelayCaps.peek(entry.url, entry.pin)
        return ownRelayCaps.ensureWithin(
          entry.url,
          entry.pin,
          OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS,
          (features, timedOut) => {
            if (!sameRelayFeatureList(before, features)) {
              agentHost.pushSettings(buildHostSettings())
              if (timedOut) {
                void configSyncRef?.onAccountChanged()
              }
            }
          },
        )
      }),
    )
  }
  const agentHost: AgentHost = new AgentHost({
    ahead: agentHostAhead,
    settings: () => buildHostSettings(),
    // The menu bar panel's port takes only the events it draws, never sessions or requests.
    portEvents: (webContents) => (trayPanel?.owns(webContents) ? TRAY_HOST_EVENTS : undefined),
    liveActivityEnabled: () => settings.get().remote.enabled,
    colorMode,
    marketKeys: () => marketKeys.contentsForHost(),
    sshVault: () => sshVault.snapshot(),
    sshSecrets: () => sshSecrets.pushPayload(),
    onSshAudit: (record) => void sshAudit.append(record),
    onSshProbeResults: (results) => void sshVault.applyProbeResults(results),
    onSyncedDataChanged: () => configSyncRef?.localChanged(),
    onBattery: () => (process.platform === 'win32' ? powerMonitor.isOnBatteryPower() : null),
    browserTabs: () => browserTabsReporter.takeLocalSnapshot(),
    browserBoundSessions: () =>
      externalBrowser
        .boundSessionIds()
        .filter((id) => !isDraftBrowserSession(id) && browserSessionHostOf(id) === null),
    onMarketOAuth: (serverId, state) => void marketKeys.setOAuth(serverId, state),
    openBrowser: (url) => shell.openExternal(url),
    pluginSystem: (tell) =>
      desktopPluginSystem({ settings: () => settings.get(), showKettu: showMainWindow, tell }),
    focusWindow: () => {
      showMainWindow()
      if (process.platform === 'darwin') app.focus({ steal: true })
    },
    installMcp: (entries) => installDiscoveredMcp(settings, marketKeys, entries, log),
    mcpBackupKey: () =>
      marketKeys.ensureBackupKey().then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    pluginSecret: (pluginId, key, value) =>
      marketKeys.setPluginSecret(pluginId, key, value).then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    botWebhookSecret: (entryId, value) =>
      marketKeys.setBotWebhookSecret(entryId, value).then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    botChannelSecret: (connectionId, values) =>
      marketKeys.setBotChannelSecrets(connectionId, values).then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    providerKey: (providerId, value, addresses) =>
      marketKeys.setProviderKey(providerId, value, addresses).then(
        () => null,
        (error: unknown) => (error as Error).message,
      ),
    onFirstStart: (harnesses) => settings.firstStart(harnesses),
    onAgentUsed: (agentId) => settings.agentUsed(agentId),
    onPluginThemes: () =>
      void themes.refresh({ rescan: true }).catch((error: unknown) => {
        log.error('Could not read the themes plugins bring', error)
      }),
    onPluginRecalls: (list) => void nativePluginsReady.then(() => nativePlugins.applyRecalls(list)),
    onPluginStateChanged: () => {
      const snapshot = agentHost.pluginPermissionSnapshot()
      remoteHostRef?.pushPluginPermissions(snapshot.permissions, snapshot.titles)
      void configSyncRef?.onPluginBackendsChanged()
    },
    onPluginTunnelsClose: (pluginId) => {
      remoteHostRef?.closePluginTunnels(pluginId)
    },
    pluginRemote: async (pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> => {
      const requiredPermission =
        call.kind === 'hosts.list'
          ? 'remote.hosts'
          : call.kind.startsWith('forward.')
            ? 'remote.forward'
            : 'remote.stream'
      const granted = agentHost.pluginPermissionSnapshot().permissions[pluginId]
      if (!granted || !granted.includes(requiredPermission)) {
        return {
          ok: false,
          code: 'forbidden',
          message: `Plugin ${pluginId} lacks required permission "${requiredPermission}"`,
        }
      }
      if (call.kind === 'inbox.status') {
        const readInbox = inboxStatusRef
        if (!readInbox) {
          return { ok: false, code: 'unavailable', message: 'Inbox status is not ready' }
        }
        const status = await readInbox()
        const result: PluginRemoteInboxStatus = {
          displayDir: formatDisplayInboxDir(status.resolvedDir),
          requireConfirm: status.requireConfirm,
          freeBytes: status.freeBytes,
          minFreeBytes: status.minFreeBytes,
          recent: status.recent.map((item) => ({
            transferId: item.transferId,
            fileName: item.filename,
            sizeBytes: item.sizeBytes,
            fromDeviceId: item.deviceId,
            fromDeviceName: item.deviceName,
            receivedAt: item.receivedAt,
            sha256Verified: item.sha256Verified,
          })),
        }
        return { ok: true, result }
      }
      if (call.kind === 'hosts.list') {
        const known = remoteHostRef?.hosts
        if (known !== null && known !== undefined) {
          const hosts: PluginRemoteHostSummary[] = known
            .filter((host) => !host.removed)
            .map((host) => ({
              id: host.id,
              name: hostDisplayName(host),
              platform: host.platform,
              online: host.connection.state === 'online',
            }))
          return { ok: true, result: hosts }
        }
      }
      if (!remoteHostRef) {
        return { ok: false, code: 'unavailable', message: 'Remote host is not initialized' }
      }
      return remoteHostRef.pluginRemoteCall(pluginId, call)
    },
    onAttention: (message) => {
      // While the island runs, it shows what needs the user in place of a notification.
      if (!repeatedNotices.repeated(message)) {
        island.attention(message)
        if (island.shows(message)) {
          playAttentionSound(message, settings.get())
        } else {
          notifyAttention(message, settings.get(), (sessionId, requestId, optionId) => {
            agentHost.answerPermission(sessionId, requestId, optionId)
            return true
          })
        }
      }
      hostAdmin?.attention(message)
      remoteHost.attention(message)
    },
    onSound: (scenario) => playScenarioSound(scenario, settings.get()),
    onWaiting: (sessions) => remoteHost.setWaiting(sessions),
    onLiveActivity: (activity) => remoteHost.setLiveActivity(activity),
    onSeen: (sessionId) => {
      closeReminder(sessionId)
      remoteHost.seen(sessionId)
    },
    onBadge: (count) => setBadgeCount(count),
    onBusy: (counts) => tray.setBusy(counts),
    onProjects: (paths) => terminalHost.setProjects(paths),
    onArtifactsChanged: () => sharingArtifactsChanged?.(),
    onSessionsEnded: (sessionIds) => {
      externalBrowser.endSessions(sessionIds)
      browserViews.endSessions(sessionIds)
      tabWindows.endSessions(sessionIds)
      terminalHost.endSessions(sessionIds)
      deviceHost.endSessions(sessionIds)
      for (const sessionId of sessionIds) remoteHost.seen(sessionId)
    },
    onAuthCommands: (commands) => terminalHost.setAuthCommands(commands),
    onMediaGrant: (grant) => mediaGrants.add(grant),
    onMediaRevoke: (sessionId) => mediaGrants.revoke(sessionId),
    onProjectMoves: followProjectMoves(settings, browserOrigins, terminalHost),
    onRoutinesWorking: (working) => idleSleepBlocker.setRoutinesWorking(working),
    onBotWorkWorking: (working) => idleSleepBlocker.setBotWorkWorking(working),
    onReady: () => {
      reconcileSharing?.()
      island.localHostReady()
      deviceHost.flushDeferredReconcile()
    },
    onDown: () => {
      island.localHostDown()
      // No turn of this computer's host runs now; another host's turns go on with their pages.
      browserTools?.endTurns(
        browserTools.controls.keys().filter((sessionId) => !remoteBrowser.isRemote(sessionId)),
      )
      deviceHost.turnEnded(null)
      terminalHost.turnEnded(null)
    },
    onDeviceTurnEnded: (sessionId) => deviceHost.turnEnded(sessionId),
    onTerminalTurnEnded: (sessionId) => terminalHost.turnEnded(sessionId),
    terminal: (call) => terminalHost.call(call),
    botRemote: (call) => botRemoteHandler(call),
    hostBridge: (call) => hostBridgeHandler(call),
    onBrowserTurnEnded: (sessionId) => {
      if (!remoteBrowser.isRemote(sessionId)) browserTools?.turnEnded(sessionId)
    },
    onBrowserAskAnswer: (sessionId, outcome) => {
      if (!remoteBrowser.isRemote(sessionId)) browserTools?.answerAsk(sessionId, outcome)
    },
    onServicePort: (port, externalPort) => {
      localServicePort = port
      if (externalPort !== undefined) externalServicePort = externalPort
      browserViews.setServicePort(port, externalPort)
    },
    onOriginDecided: (sessionId, requestId, decision) =>
      browserViews.answerOrigin(sessionId, requestId, decision),
    onComputerAppAllowed: (app) => settings.allowComputerApp(app),
    onComputerHold: (hold) => {
      computerHold = hold
      computerOverlay.setHold(hold)
      remoteDesktop.onComputerHoldChanged()
    },
    browser: (request) =>
      remoteBrowser.claimLocal(request.sessionId)
        ? browserTools!.call(
            request.callId,
            request.sessionId,
            request.tool,
            request.args,
            request.projectPath,
            undefined,
            request.allowTab,
            request.allowTarget ||
              request.allowUpload ||
              request.isolated ||
              request.strictOrigins !== undefined
              ? {
                  allowTarget: request.allowTarget,
                  allowUpload: request.allowUpload,
                  isolated: request.isolated,
                  ...(request.strictOrigins !== undefined
                    ? { strictOrigins: request.strictOrigins }
                    : {}),
                }
              : undefined,
          )
        : Promise.resolve({
            error: { code: 'no_page', message: t('browserRemote.otherHost') },
          }),
    settingsCall: (call) =>
      answerSettingsCall(call, {
        settings,
        desktop: true,
        facts: () => settingsFacts(),
        beforeChange: async (patch, options) => {
          const validated = validateSettingsPatch(patch)
          const merged = mergeSettings(settings.get(), validated, options)
          await assertSafeScratchSettingsOnDisk(merged, validated, {
            userDataPath: settings.dataPath,
          })
          if (validated.general?.openAtLogin !== undefined) {
            await applyLoginItemChange(validated.general.openAtLogin, settings)
          }
        },
        changed: (patch) =>
          actionLog.info('settings.update', { patch: settingsPatchForLog(patch), by: 'agent' }),
        addAgent: async (harnessId, name, configDir) => {
          if (!agentFoldersRef) throw new Error('Agent registry is still starting.')
          agentFoldersRef.remember(configDir)
          return agentFoldersRef.add(harnessId, name, configDir, { readOnlyExisting: true })
        },
      }),
    themeCall: (call) =>
      answerThemeCall(call, {
        themes,
        chosenId: () => settings.get().appearance.colorTheme,
      }),
    resolveSystemProxy: async (url) => {
      await systemProxyReady
      return systemProxySession.resolveProxy(url)
    },
    ensureProtocolBridge: async (onProgress) => {
      await nativePluginsReady
      return ensureProtocolBridge(nativePlugins, (progress) => onProgress(progress.percent))
    },
    renderDecisionPreview: async (target) => {
      if (target.kind === 'html') {
        return renderDecisionHtmlPng(target.html, target.width, target.height)
      }
      return renderArtifactFrame?.(target.artifactId, target.version, target.frame) ?? null
    },
    reopenForFileAccess: () => {
      if (!quit) throw new Error('Restart controller is not ready')
      return quit.restart(() => ({}), true)
    },
    marketAccount: () => marketAccount(),
    accountId: () => activeAccountId(),
    market: callMarket,
    pluginHost: (run) => pluginHost.setWanted(run),
    device: (call) =>
      deviceHost.call(call).then((answer) => {
        const opened =
          'result' in answer ? (answer.result.value as { device?: { id?: string } })?.device : null
        if (call.kind === 'open' && opened?.id) {
          broadcast('devices:opened', { sessionId: call.sessionId, deviceId: opened.id })
        }
        return answer
      }),
  })
  hostRef.current = agentHost
  const hostName = (): string => settings.get().remote.name?.trim() || hostname()
  // Set once the sharing and artifacts services exist, which follow the signed-in account.
  let sharingKettuChanged: (() => void) | null = null
  let artifactsAccountChanged: (() => void) | null = null
  let recentInboxItems: InboxRecentItem[] = []
  const defaultInboxDir = join(homedir(), 'Downloads', DEFAULT_INBOX_DIR_NAME)
  /** 读取目标目录所在卷的可用字节数；目录尚未创建时向上逐级回溯已存在的父目录。 */
  const readDirFreeBytes = async (targetDir: string): Promise<number | null> => {
    let probe = targetDir
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const stats = await statfs(probe)
        const avail = Number(stats.bavail) * Number(stats.bsize)
        return Number.isFinite(avail) && avail >= 0 ? Math.floor(avail) : null
      } catch {
        const parent = dirname(probe)
        if (parent === probe) break
        probe = parent
      }
    }
    return null
  }
  let relayUrl = RELAY_URL
  try {
    relayUrl = relayUrlFrom(process.env[RELAY_URL_ENV])
  } catch (error) {
    log.error(`Using the relay at ${RELAY_URL} instead`, error)
  }
  let pushUrl = PUSH_URL
  try {
    pushUrl = pushUrlFrom(process.env[PUSH_URL_ENV])
  } catch (error) {
    log.error(`Using the push gateway at ${PUSH_URL} instead`, error)
  }
  const account = await startupStep('account', () =>
    Account.load({
      file: accountFile(userDataPath),
      signIn: storedSignIn,
      api: new AccountApi(accountBase, accountFetch),
      cipher: identityCipher,
      clientInfo: async () => {
        const [osRelease, deviceId] = await Promise.all([systemReleaseForRun(), accountDeviceId()])
        return clientInfo({
          kind: 'desktop',
          name: hostName(),
          os: osRelease,
          arch: process.arch,
          version: app.getVersion(),
          ...(deviceId ? { device_id: deviceId } : {}),
        })
      },
      deviceName: hostName,
      proxyWarning: () =>
        detectUnsupportedSocksProxyAuth(settings.get().proxy) ? 'socks-proxy-auth' : null,
      initialSignedOutReason: appState.get().lastSignedOut?.reason ?? null,
      onSignedOutReasonChanged: (reason) => {
        appState.update({ lastSignedOut: reason ? { reason, at: Date.now() } : null })
      },
      locale: currentLocale,
      openBrowser: (url) => shell.openExternal(url),
      bringToFront: () => {
        showMainWindow()
        // A window's focus alone leaves the app behind the browser on macOS.
        if (process.platform === 'darwin') app.focus({ steal: true })
      },
      avatar: (url) => accountAvatars.load(url),
      resetAvatarRetry: () => accountAvatars.resetRetryState(),
      failureText: () => t('account.browserFailed'),
      cloud: cloudOn,
      changed: (status) => {
        agentHost.pushAccount(activeAccountId())
        agentHost.pushSettings(buildHostSettings())
        artifactsAccountChanged?.()
        broadcast('account:changed', status)
        sharingKettuChanged?.()
        accountChanged()
        agentHost.pushMarketAccount(marketAccount())
      },
      log: accountLog,
    }),
  )
  accountRef = account
  const signedIn = (): boolean => account.status().state === 'signed-in'
  /** The active Kettu account id scoping artifact ownership and isolation, or null. */
  function activeAccountId(): string | null {
    return cloudOn() ? (account.signedIn()?.id ?? null) : null
  }
  /** The account the Marketplace tools publish with: a sign-in with Kettu's services on. */
  function marketAccount(): MarketAccount | null {
    const status = account.status()
    return cloudOn() && status.state === 'signed-in'
      ? { name: status.account.name, email: status.account.email }
      : null
  }
  // What the relay, push and the account's hosts go by: a sign-in with Kettu's services on.
  const accountInUse = (): boolean => cloudOn() && signedIn()
  ownRelayKeysRef = () => ownRelayKeyStore.current()
  accountSignedInRef = () => signedIn()
  void refreshOwnRelayCapabilities()
  const mainRelay = new RelayFeatures(() => readRelayFeatures(relayUrl))
  const relayToken = new RelayToken({
    current: (refused) => account.currentToken(refused),
    exchange: async () =>
      (await mainRelay.has(RELAY_TOKENS_FEATURE)) ? account.relayToken() : null,
    signedIn: accountInUse,
    needed: () =>
      settings.get().remote.enabled ||
      remoteHost.pairingHosts ||
      (remoteHost.hosts?.length ?? 0) > 0,
    send: (token, relay) => remoteHost.setToken(token, relay),
  })
  // Asks once per other client of the account whether to let it use this computer.
  const remoteOffers = new RemoteOffers({
    eligible: () =>
      accountInUse() && !settings.get().remote.enabled && remoteHost.devices.length === 0,
    clients: () => account.clients(),
    asked: () => appState.get().askedClients,
    keepAsked: (ids) => appState.update({ askedClients: ids }),
    changed: (offer) => broadcast('remote:offer', offer),
  })
  /** The sign-in changed: the relay's token, groups, and the direct connections it holds on without one. */
  function accountChanged(): void {
    relayToken.update()
    remoteHost.accountChanged()
    remoteHost.relayChanged()
    remoteHost.directChanged()
    remoteChanged()
    void remoteOffers.check()
    void configSyncRef?.onAccountChanged()
    betaVerificationRef?.onAccountOrCloudChanged()
  }
  const remoteStatus = (): RemoteStatus => {
    const status = remoteHost.status
    const accountStatus = account.status()
    const remote = settings.get().remote
    const primaryKey = primaryOwnRelayKeyOf(settings.get())
    const liveOwnById = new Map(
      (status?.ownRelays ?? []).map((entry) => [entry.id ?? 'default', entry]),
    )
    const liveOwnByUrl = new Map(
      (status?.ownRelays ?? [])
        .filter((entry) => typeof entry.url === 'string')
        .map((entry) => [entry.url!, entry]),
    )
    const ownRelayEntries = remote.ownRelays.map((config) => {
      const live = liveOwnById.get(config.id) ?? liveOwnByUrl.get(config.url) ?? null
      const cachedFeatures = ownRelayCaps.peek(config.url, config.pin)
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
        keyEnd: accessKeyEnd(ownRelayKeyStore.current()[config.id] ?? null),
        ...(live?.connection ? { connection: live.connection } : {}),
        ...(features ? { features } : {}),
      }
    })
    return {
      state: remoteHost.state,
      hostName: hostName(),
      systemName: hostname(),
      devices: remoteHost.devices,
      online: status?.online ?? [],
      ...withSessions(status?.sessions),
      plainTextKey: status?.plainTextKey ?? false,
      direct: status?.direct ?? { state: 'off' },
      relay: relayReport({
        official: remote.relay,
        officialEnabled: remote.officialRelay,
        communityEnabled: remote.communityRelay,
        mode: remote.relayMode,
        order: remote.relayOrder,
        ownEnabled: remote.ownRelayEnabled,
        cloud: cloudOn(),
        signedIn: signedIn(),
        relays: status?.relays ?? [],
        ...(status?.officialRelays ? { officialRelays: status.officialRelays } : {}),
        ...(status?.communityRelays ? { communityRelays: status.communityRelays } : {}),
        ...(status?.availableRelays ? { available: status.availableRelays } : {}),
        authProblem:
          accountStatus.state === 'signed-in' ? (accountStatus.refreshProblem ?? null) : null,
        own: remote.ownRelay,
        ownStatus: status?.ownRelay ?? null,
        keyEnd: accessKeyEnd(primaryKey),
        ownRelays: ownRelayEntries,
      }),
      ownRelayKeyEnd: accessKeyEnd(primaryKey),
      account: remoteHost.account,
    }
  }
  const windowPace = new RemoteStatusPace(({ status }) => broadcast('remote:changed', status))
  const remoteChanged = (): void => {
    const status = remoteStatus()
    windowPace.changed(status)
    tray.setRemote(status)
    hostAdmin?.remoteChanged(status)
    remoteOffers.refresh()
  }
  let computerModel = ''
  const hostsStatus = (): HostsStatus => ({
    self: {
      name: hostName(),
      systemName: hostname(),
      ...(remoteHost.hostId ? { hostId: remoteHost.hostId } : {}),
      ...(remoteHost.deviceId ? { deviceId: remoteHost.deviceId } : {}),
      platform: process.platform,
      version: app.getVersion(),
      model: computerModel,
    },
    hosts: remoteHost.hosts,
    plainTextKey: remoteHost.plainTextDeviceKey,
    keyFailed: remoteHost.deviceKeyFailed,
    otherAccount: remoteHost.otherAccountHosts,
    ...(remoteHost.relayNodes ? { relayNodes: remoteHost.relayNodes } : {}),
  })
  // What an agent's settings tools read beyond the file: counts, and the account as Settings shows
  // it. A secret goes only as whether it is set.
  const settingsFacts = (): SettingFacts => {
    const facts: SettingFacts = {}
    const status = account.status()
    if (status.state === 'signed-in') {
      facts['account.account'] = status.account.email
      facts['account.subscription'] = status.subscription
      facts['account.points'] = status.points
      if (status.plan && status.usage) {
        facts['account.devices'] =
          `${status.usage.devices} / ${status.plan.maxDevices === null ? '∞' : status.plan.maxDevices}`
      }
    } else {
      facts['account.account'] = null
    }
    facts['hosts.hosts'] = remoteHost.hosts?.length ?? null
    facts['hosts.this-computer'] = hostName()
    facts['remote.devices'] = remoteHost.devices.length
    const shared = sharing.status()
    facts['sharing.kettu'] = shared.kettu.account?.email ?? null
    facts['sharing.auto'] = shared.auto.enabled
    facts['sharing.published'] = shared.published.length
    facts['sharing.cloudflare'] = shared.cloudflare !== null
    const shown = themes.state()
    const chosen = shown.installed.find((theme) => theme.id === shown.chosen)
    facts['appearance.theme'] = chosen?.theme.name ?? 'Kettu'
    const update = updater.getStatus()
    facts['about.update'] =
      update.state.kind === 'available' || update.state.kind === 'ready'
        ? `${update.current} → ${update.state.version}`
        : update.current
    facts['advanced.data-folder'] = app.getPath('userData')
    return facts
  }
  const hostMedia = new HostMedia((hostId, params) =>
    hostSessions.call(hostId, 'media.read', params),
  )
  const hostSessions: HostSessions = new HostSessions({
    browserCall: (hostId, call) => void remoteBrowser.call(hostId, call),
    originDecided: (hostId, event) => remoteBrowser.originDecided(hostId, event),
    browserEvent: (hostId, event) => remoteBrowser.browserEvent(hostId, event),
    attention: (hostId, attention) => {
      const host = remoteHost.hosts?.find((known) => known.id === hostId)
      if (!host || typeof attention !== 'object' || attention === null) return
      if (repeatedNotices.repeated(attention as HostAttention)) return
      // While the island runs, it shows another host's too in place of a notification.
      island.remoteAttention(hostId, attention)
      if (island.shows(attention as HostAttention)) {
        playAttentionSound(attention as HostAttention, settings.get())
        return
      }
      notifyAttention(
        attention as HostAttention,
        settings.get(),
        (sessionId, requestId, optionId) =>
          hostSessions.request(hostId, 'permissions.respond', {
            sessionId: rawSessionId(sessionId),
            requestId,
            optionId,
          }),
        { id: hostId, name: hostDisplayName(host) },
      )
    },
    ended: (hostId) => {
      // The host's turns that used this computer's pages end with its session.
      browserTools?.endTurns(remoteBrowser.sessionsOf(hostId))
      remoteBrowser.hostClosed(hostId)
      browserTabsReporter.hostClosed(hostId)
      remoteArtifacts.ended(hostId)
      island.remoteClosed(hostId)
      trayHostAgents?.ended(hostId)
      agentHost.pushBotRemoteEvent({ kind: 'host_offline', hostId })
      agentHost.pushHostBridgeEvent({ kind: 'host_offline', hostId })
    },
    opened: (hostId) => {
      browserTabsReporter.hostOpened(hostId)
      island.remoteOpened(hostId)
      trayHostAgents?.opened(hostId)
      const known = remoteHost.hosts?.find((h) => h.id === hostId)
      const name = known ? hostDisplayName(known) : hostId
      agentHost.pushBotRemoteEvent({
        kind: 'host_online',
        hostId,
        hostName: name,
      })
      agentHost.pushHostBridgeEvent({
        kind: 'host_online',
        hostId,
        hostName: name,
      })
    },
    event: (hostId, event) => {
      island.remoteEvent(hostId, event)
      closeRemoteReminder(hostId, event)
      trayHostAgents?.event(hostId, event)
      const typed = event as HostEvent
      if (typed?.type === 'projects.changed') {
        const known = remoteHost.hosts?.find((h) => h.id === hostId)
        const projects = known
          ? typed.projects
              .filter((p) => !p.missing)
              .map((p) => toHostTargetProject(p, known.platform))
          : undefined
        agentHost.pushBotRemoteEvent({
          kind: 'projects_changed',
          hostId,
          ...(projects ? { projects } : {}),
        })
        return
      }
      const wantsBot = agentHost.wantsBotRemoteEvents
      const wantsBridge = agentHost.wantsHostBridgeEvents
      if (!wantsBot && !wantsBridge) return
      if (typed?.type === 'session.summary') {
        const s = typed.summary
        if (wantsBot) {
          agentHost.pushBotRemoteEvent(botRemoteSessionUpdateEvent(hostId, s))
        }
        if (wantsBridge) {
          agentHost.pushHostBridgeEvent({
            kind: 'session_update',
            hostId,
            summary: s,
          })
        }
      } else if (typed?.type === 'bot.handoffSettled' && wantsBot) {
        agentHost.pushBotRemoteEvent({
          kind: 'handoff_settled',
          hostId,
          handoffId: typed.handoffId,
          botId: typed.botId,
          botName: typed.botName,
          botHandle: typed.botHandle,
          status: typed.status,
          summary: typed.summary,
          endedAt: typed.endedAt,
          ...(typed.files ? { files: typed.files } : {}),
        })
      } else if (typed?.type === 'session.removed') {
        if (wantsBot) {
          agentHost.pushBotRemoteEvent({
            kind: 'session_removed',
            hostId,
            sessionId: typed.sessionId,
          })
        }
        if (wantsBridge) {
          agentHost.pushHostBridgeEvent({
            kind: 'session_removed',
            hostId,
            sessionId: typed.sessionId,
          })
        }
      }
    },
    resync: (hostId) => {
      island.remoteResync(hostId)
      trayHostAgents?.resync(hostId)
    },
    artifactEvent: (hostId, event) => {
      if (event.type === 'artifacts.runtime') remoteArtifacts.streamed(hostId, event)
      else if (event.type === 'artifacts.changed' || event.type === 'artifacts.version') {
        remoteArtifacts.changed()
      }
    },
    media: hostMedia,
    directWindowEvents: true,
    wakeOnDemand: (hostId) => onDemandWaker.trigger(hostId),
  })
  const onDemandWaker = createOnDemandHostWaker({
    hosts: () => remoteHost.hosts,
    sessions: hostSessions,
    wakeSsh: (hostId) => remoteHost.manageSshHost(hostId, { kind: 'reconnect' }),
    wakeWsl: (hostId) => remoteHost.manageWslHost(hostId, { kind: 'wake' }),
  })
  hostSessionsRef.current = hostSessions
  if (trayPanel) {
    trayHostAgents = new TrayHostAgentsFeed({
      openHosts: () => hostSessions.openHosts(),
      listAgents: (hostId) => hostSessions.call(hostId, 'agents.list', undefined),
      changed: (hosts) => trayPanel.sendHostAgents(hosts),
      warn: (message) => log.warn(message),
    })
  }
  botRemoteHandler = async (call: BotRemoteCall): Promise<BotRemoteAnswer> => {
    return handleBotRemoteCall({
      call,
      hosts: remoteHost.hosts ?? [],
      openHostIds: new Set(hostSessions.openHosts()),
      getAccountContext: async () => {
        const current = accountInUse() ? await account.currentToken().catch(() => null) : null
        const file = settings.get()
        const own = file.remote.ownRelay
        const orderedOwns = orderedEnabledOwnRelays(file.remote)
        const featuresList = await Promise.all(
          orderedOwns.map((entry) => ownRelayCaps.ensure(entry.url, entry.pin)),
        )
        const ownFeatures =
          orderedOwns.length > 0
            ? (featuresList[0] ?? null)
            : file.remote.ownRelayEnabled && own
              ? await ownRelayCaps.ensure(own.url, own.pin)
              : null
        const resolved = resolveBotWebhookRoute({
          cloudEnabled: effectiveDesktopCloudEnabled(file),
          signedIn: signedIn(),
          officialRelayEnabled: file.remote.relay,
          officialAccessToken: current?.token ?? null,
          ownRelayEnabled: file.remote.ownRelayEnabled,
          ownRelay: own,
          ownRelayKey: primaryOwnRelayKeyOf(file),
          ownRelayFeatures: ownFeatures,
          ownRelays: orderedOwns.map((entry, idx) => ({
            id: entry.id,
            url: entry.url,
            pin: entry.pin,
            enabled: entry.enabled,
            key: ownRelayKeyStore.current()[entry.id] ?? null,
            features: featuresList[idx] ?? null,
          })),
          webhookRelayId: file.remote.webhookRelayId,
        })
        return {
          hostId: hostName() || hostname(),
          accessToken: current?.token ?? null,
          webhookRoute: resolved.route,
          webhookUnavailable: resolved.info.unavailable ?? null,
        }
      },
      callHost: (hostId, method, payload) => hostSessions.call(hostId, method, payload),
      ensureHostOnline: (hostId) => onDemandWaker.ensureOnline(hostId),
    })
  }
  hostBridgeHandler = async (call: HostBridgeCall): Promise<HostBridgeAnswer> => {
    return handleHostBridgeCall({
      call,
      hosts: remoteHost.hosts ?? [],
      openHostIds: new Set(hostSessions.openHosts()),
      callHost: (hostId, method, payload) => hostSessions.call(hostId, method, payload),
      ensureHostOnline: (hostId) => onDemandWaker.ensureOnline(hostId),
      remoteDesktopAgentCall: (agentCall) =>
        remoteDesktop.handleAgentCall(
          agentCall.deviceId,
          agentCall.caller,
          agentCall.tool,
          agentCall.input,
        ),
      remoteDesktopAgentControl: (agentControl) => ({
        hold: remoteDesktop.handleAgentControl(
          agentControl.deviceId,
          agentControl.sourceSessionId,
          agentControl.action,
        ),
      }),
    })
  }
  const remoteArtifactsDir = join(userDataPath, 'artifacts', 'remote')
  const remoteArtifacts = new RemoteArtifacts({
    call: (hostId, method, params) => hostSessions.call(hostId, method, params),
    dir: remoteArtifactsDir,
  })
  /** An artifact a window names, on this computer or on another host. */
  const artifactOn = (ref: string): { hostId: string | null; id: string } => {
    const parsed = parseArtifactRef(ref)
    if (!parsed) throw new Error('Not an artifact id')
    return parsed
  }
  /** An id a paired device names, which is this computer's alone: never another host's. */
  const ownArtifact = (id: unknown): unknown => {
    if (typeof id !== 'string' || !ARTIFACT_ID.test(id)) {
      throw new PortRequestError({ code: 'invalid_params', message: 'Not an artifact id' })
    }
    return id
  }
  let lastRemoteHostNames: Map<string, string> | null = null
  const hostsChanged = (): void => {
    const currentHosts = remoteHost.hosts
    hostSessions.connections(currentHosts)
    island.remoteHosts(
      (currentHosts ?? [])
        .filter((host) => !host.removed)
        .map((host) => ({
          id: host.id,
          name: hostDisplayName(host),
          platform: host.platform,
        })),
    )
    if (currentHosts !== null) {
      trayHostAgents?.syncHosts(currentHosts.filter((host) => !host.removed).map((host) => host.id))
      if (lastRemoteHostNames !== null) {
        for (const renamed of diffHostDisplayNames(lastRemoteHostNames, currentHosts)) {
          agentHost.pushBotRemoteEvent({
            kind: 'host_renamed',
            hostId: renamed.hostId,
            hostName: renamed.hostName,
          })
        }
      }
      lastRemoteHostNames = new Map(currentHosts.map((host) => [host.id, hostDisplayName(host)]))
    }
    broadcast('hosts:changed', hostsStatus())
    relayToken.update()
    configSyncRef?.onOnlinePeersChanged()
    configSyncRef?.localChanged()
  }
  const readComputerModel = (): Promise<string> =>
    readSystemComputerModel(computerModelForRun, (model) => {
      if (model !== computerModel) {
        computerModel = model
        hostsChanged()
      }
    })
  const remoteLog = createLogger('remote-devices')
  const notifyOwnRelaysChanged = (): void => {
    remoteHost.relayChanged()
    remoteHost.directChanged()
    remoteChanged()
    agentHost.pushSettings(buildHostSettings())
    void configSyncRef?.onAccountChanged()
  }
  const ownRelayDeps = () => ({
    keyOf: (id: string) => ownRelayKeyStore.current()[id] ?? null,
    saveKeyFor: async (id: string, key: string) => {
      await ownRelayKeyStore.set(id, key)
    },
    deleteKeyFor: async (id: string) => {
      await ownRelayKeyStore.delete(id)
    },
    list: () => settings.get().remote.ownRelays,
    add: (entry: Parameters<typeof settings.addOwnRelay>[0]) => settings.addOwnRelay(entry),
    update: (patch: Parameters<typeof settings.updateOwnRelay>[0]) =>
      settings.updateOwnRelay(patch),
    remove: (id: string) => settings.removeOwnRelay(id),
    flush: () => settings.flush(),
    changed: notifyOwnRelaysChanged,
    check: async (opts: Parameters<typeof checkRelayHere>[0]) => {
      const checked = await checkRelayHere(opts)
      if (checked.ok) ownRelayCaps.seed(checked.url, checked.pin, checked.features)
      return checked
    },
  })
  const remoteHost: RemoteHost = new RemoteHost({
    userDataPath,
    appVersion: app.getVersion(),
    identity: () => loadIdentity(userDataPath, identityCipher),
    newIdentity: () => newIdentity(userDataPath, identityCipher),
    relayKey: () => loadRelayKey(userDataPath, identityCipher),
    newRelayKey: () => newRelayKey(userDataPath, identityCipher),
    relayUrl,
    pushUrl,
    relay: () => {
      const relayGroups = account.knownRelayGroups()
      return {
        ...relayComboInit(settings.get().remote, cloudOn(), ownRelayKeyStore.current()),
        ...(relayGroups !== null ? { relayGroups } : {}),
        regions: settings.get().remote.relayRegions,
      }
    },
    relayPreference: () => settings.get().remote.relayPreference,
    useOwnRelay: (input) => {
      const resolveTargetId = (): string => {
        const list = settings.get().remote.ownRelays
        const normalizedUrl = input.url.trim().replace(/\/+$/, '')
        const byUrl = list.find((entry) => entry.url === normalizedUrl)
        if (byUrl) return byUrl.id
        const fallback =
          list.find((entry) => entry.id === 'default') ?? (list.length === 1 ? list[0] : undefined)
        return fallback?.id ?? 'default'
      }
      return useOwnRelay(input, {
        key: () =>
          ownRelayKeyStore.current()[resolveTargetId()] ?? primaryOwnRelayKeyOf(settings.get()),
        saveKey: async (key) => {
          const targetId = resolveTargetId()
          await ownRelayKeyStore.set(targetId, key)
        },
        current: () => settings.get().remote.ownRelay,
        apply: (own) => settings.useOwnRelay(own),
        changed: notifyOwnRelaysChanged,
        check: async (opts) => {
          const checked = await checkRelayHere(opts)
          if (checked.ok) ownRelayCaps.seed(checked.url, checked.pin, checked.features)
          return checked
        },
      })
    },
    addOwnRelay: (input) => addOwnRelay(input, ownRelayDeps()),
    updateOwnRelay: (input) => updateOwnRelay(input, ownRelayDeps()),
    removeOwnRelay: async (id) => {
      await removeOwnRelay(id, ownRelayDeps())
    },
    reorderRelays: async (order) => {
      settings.reorderRelays(order)
      notifyOwnRelaysChanged()
    },
    setRelayMode: async (mode) => {
      settings.setRelayMode(mode)
      notifyOwnRelaysChanged()
    },
    discoverable: () => settings.get().remote.discoverable,
    account: () => {
      const status = account.status()
      return accountInUse() && status.state === 'signed-in' ? status.account.id : null
    },
    discoveryChanged: (event) => {
      broadcast('remote:discovery', event)
      hostAdmin?.discoveryChanged(event)
      notifyDiscovery(event, settings.get(), () => void showMainWindow())
    },
    deviceJoined: (device, via) => {
      hostAdmin?.deviceJoined(device, via)
      notifyJoined(device, hostName(), settings.get(), () => {
        void showMainWindow()
        sendCommand({ kind: 'remove-device', deviceId: device.id })
      })
    },
    relayTokenReady: () => relayToken.ready(),
    relayUnauthorized: (token) => relayToken.unauthorized(token),
    deviceKey: () => loadDeviceKey(userDataPath, identityCipher),
    devicePlatform: devicePlatformForRun,
    hostsKnown: async () => {
      const read = await readJsonFile(join(userDataPath, ...HOSTS_FILE))
      const hosts = read.kind === 'ok' ? (read.value as { hosts?: unknown } | null)?.hosts : null
      return Array.isArray(hosts) && hosts.length > 0
    },
    hostName,
    devices: () => loadStoredDevices(userDataPath, (level, message) => remoteLog[level](message)),
    direct: () => effectiveDirect(settings.get(), accountInUse(), ownRelayKeyStore.current()),
    // 已配对设备默认始终允许使用主机终端，握手继续向旧客户端回报 terminal: true
    terminal: () => true,
    allowUserForwards: () => settings.get().remote.allowUserForwards,
    allowLanForwards: () => settings.get().remote.allowLanForwards,
    inbox: () => settings.get().remote.inbox,
    blockedForwardPorts: () =>
      [localServicePort, externalServicePort].filter((port): port is number => port !== null),
    userForwardsChanged: () => broadcastUserForwardsChanged(),
    fileTransferEvent: (item) => broadcast('remote:transfer-event', item),
    inboxReceived: (item) => {
      recentInboxItems = [
        item,
        ...recentInboxItems.filter((existing) => existing.transferId !== item.transferId),
      ].slice(0, 10)
      void broadcastInboxChanged()
    },
    inboxAsksChanged: (asks) => broadcast('remote:inbox-asks', asks),
    syncPeerNotified: (notification) => {
      configSyncRef?.handleIncomingPeerNotification(notification)
    },
    syncHandoffConfirm: (prompt) => {
      configSyncRef?.handleIncomingKeyHandoffConfirm(prompt)
    },
    pluginPermissions: () => agentHost.pluginPermissionSnapshot(),
    onPluginRemoteMessage: (msg) => {
      agentHost.deliverPluginRemoteMessage(msg.pluginId, msg.fromHostId, msg.channel, msg.payload)
    },
    openPort: (device) => agentHost.connectDevice(device),
    openTerminalPort: (device) => terminalHost.connectDevice(device),
    openDevicePort: (device) => deviceHost.connectDevice(device),
    openRemoteDesktopPort: (device, via) => {
      const { port1, port2 } = new MessageChannelMain()
      remoteDesktop.connectRemotePort(
        { deviceId: device.id, deviceName: device.name, via, role: 'owner' },
        portChannelOf(port1),
      )
      return port2
    },
    openRemoteDesktopLanePort: ({ device, via, channel, meta }) => {
      const { port1, port2 } = new MessageChannelMain()
      remoteDesktop.connectDataLanePort(
        { deviceId: device.id, deviceName: device.name, via, role: 'owner' },
        channel,
        meta,
        portChannelOf<RemoteDesktopLanePortMessage>(port1),
      )
      return port2
    },
    admin: async (deviceId, method, params) =>
      hostAdmin
        ? hostAdmin.answer(deviceId, method, params)
        : { error: { code: 'unavailable', message: t('hostAdmin.starting') } },
    delegateDaemon: async (info, mode) => {
      if (!accountInUse() || account.status().state !== 'signed-in') {
        return { ok: false, reason: 'signed_out' }
      }
      try {
        const delegated = await account.delegateDaemon(info, mode)
        return {
          ok: true,
          familyId: delegated.familyId,
          account: delegated.account,
          subscription: delegated.subscription,
          refreshToken: delegated.refreshToken,
        }
      } catch (error) {
        if (error instanceof NotSignedIn) return { ok: false, reason: 'signed_out' }
        if (error instanceof AccountNetworkError) return { ok: false, reason: 'network' }
        if (error instanceof AccountServiceError && error.code === DEVICE_LIMIT) {
          return {
            ok: false,
            reason: 'device_limit',
            ...(error.deviceLimit ?? {}),
          }
        }
        remoteLog.warn(`Could not delegate daemon sign-in: ${(error as Error).message}`)
        return { ok: false, reason: 'failed' }
      }
    },
    revokeDaemon: (refreshToken) => account.revokeDaemon(refreshToken),
    accountCheck: () => void account.check(),
    changed: remoteChanged,
    hostsChanged,
    hostOpened: (hostId, port) => hostSessions.opened(hostId, port),
    hostClosed: (hostId, port) => hostSessions.closed(hostId, port),
  })
  remoteHostRef = remoteHost
  const userForwardsStatus = (): UserForwardsStatus => ({
    enabled: settings.get().remote.allowUserForwards,
    activeTunnels: remoteHost.activeUserForwards,
  })
  const broadcastUserForwardsChanged = (): void => {
    const status = userForwardsStatus()
    broadcast('remote:user-forwards-changed', status)
    hostAdmin?.forwardsChanged(status)
  }
  const disconnectAllUserForwards = (): UserForwardsStatus => {
    remoteHost.dropUserForwards()
    const status = userForwardsStatus()
    broadcast('remote:user-forwards-changed', status)
    hostAdmin?.forwardsChanged(status)
    return status
  }
  const inboxStatus = async (): Promise<HostInboxStatus> => {
    const inbox = settings.get().remote.inbox
    const customDir = inbox.dir?.trim() || null
    const resolvedDir = customDir ?? defaultInboxDir
    const freeBytes = await readDirFreeBytes(resolvedDir)
    return {
      resolvedDir,
      defaultDir: defaultInboxDir,
      isCustomDir: customDir !== null,
      freeBytes,
      requireConfirm: inbox.requireConfirm,
      canAsk: true,
      minFreeBytes: inbox.minFreeBytes,
      activeTransfers: 0,
      recent: [...recentInboxItems],
    }
  }
  inboxStatusRef = inboxStatus
  const broadcastInboxChanged = async (): Promise<void> => {
    const status = await inboxStatus()
    broadcast('remote:inbox-changed', status)
    hostAdmin?.inboxChanged(status)
  }
  const chooseInboxDir = async (window: BrowserWindow | null): Promise<HostInboxStatus | null> => {
    const current = settings.get().remote.inbox.dir?.trim() || defaultInboxDir
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs.chooseInboxDir'),
      defaultPath: current,
      properties: ['openDirectory', 'createDirectory'],
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || !result.filePaths[0]) return null
    settings.setInboxDir(result.filePaths[0])
    const nextStatus = await inboxStatus()
    broadcast('remote:inbox-changed', nextStatus)
    return nextStatus
  }
  const openInboxDir = async (): Promise<void> => {
    const targetDir = settings.get().remote.inbox.dir?.trim() || defaultInboxDir
    await mkdir(targetDir, { recursive: true })
    const failed = await shell.openPath(targetDir)
    if (failed) log.warn(`无法打开文件收件箱目录 ${targetDir}: ${failed}`)
  }
  const resolvedAccountDeviceId = (await startupStep('deviceId', accountDeviceId)) ?? hostname()
  const configSyncLog = createLogger('config-sync')
  const configSyncFetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    return accountFetch(url, init ?? {})
  }) as typeof fetch
  const configSyncAccessToken = async (): Promise<string | null> => {
    if (!accountInUse()) return null
    return (await account.currentToken().catch(() => null))?.token ?? null
  }
  const ownRelaySyncConfigs = () =>
    resolveOwnRelaySyncConfigs({
      ownRelays: orderedEnabledOwnRelays(settings.get().remote),
      accessKeys: ownRelayKeyStore.current(),
      featuresFor: (entry) => ownRelayCaps.peek(entry.url, entry.pin),
      createFetch: createPinnedRelayFetch,
    })
  const ownRelaySyncConfigFor = (backendId: string) => {
    const configs = ownRelaySyncConfigs()
    if (backendId === OWN_RELAY_SYNC_BACKEND_ID) {
      const def = configs.find((cfg) => (cfg.id ?? 'default') === 'default')
      if (def?.supportsSync) return def
      return configs.find((cfg) => cfg.supportsSync) ?? def ?? configs[0] ?? null
    }
    const relayId = parseOwnRelaySyncBackendId(backendId)
    return relayId ? (configs.find((cfg) => (cfg.id ?? 'default') === relayId) ?? null) : null
  }
  const configSync = new ConfigSyncService({
    userDataPath,
    getDeviceId: () => resolvedAccountDeviceId,
    getDeviceName: hostName,
    getHostId: async () => {
      const pub = remoteHost.publicKey
      const bytes = pub ? Buffer.from(pub, 'base64') : null
      return bytes && bytes.length === 32 ? deviceId(bytes) : null
    },
    getAccountStatus: () => account.status(),
    isCloudEnabled: cloudOn,
    getAccessToken: configSyncAccessToken,
    accountBaseUrl: accountBase,
    identityCipher,
    adapter: new DesktopLocalSyncAdapter({
      userDataPath,
      settings,
      themes,
      sshVault,
      marketKeys,
      sshSecrets,
      ownRelayKeys: {
        read: () =>
          ownRelayKeyStore.readForSync((reloaded) => {
            if (Object.keys(reloaded).length > 0) {
              remoteHost.relayChanged()
              remoteHost.directChanged()
              remoteChanged()
              agentHost.pushSettings(buildHostSettings())
              if (orderedEnabledOwnRelays(settings.get().remote).length > 0) {
                void refreshOwnRelayCapabilities()
              }
            }
          }),
        set: async (id, key) => {
          const normalized = key.trim()
          if (!normalized) return
          await ownRelayKeyStore.set(id, normalized)
          notifyOwnRelaysChanged()
          if (orderedEnabledOwnRelays(settings.get().remote).length > 0) {
            void refreshOwnRelayCapabilities()
          }
        },
        delete: async (id) => {
          await ownRelayKeyStore.delete(id)
          notifyOwnRelaysChanged()
        },
      },
      cloudflareToken: {
        read: async () => {
          if (!sharingRef) throw new Error('Sharing service is not ready')
          return sharingRef.cloudflareToken()
        },
        write: async (token) => {
          if (!sharingRef) throw new Error('Sharing service is not ready')
          await sharingRef.applySyncedCloudflareToken(token)
        },
      },
      hostAliases: {
        list: () => {
          if (remoteHost.hosts === null) return null
          return remoteHost.knownHosts
            .filter(
              (host) =>
                !host.removed &&
                (host.displayName !== undefined ||
                  (host.relayRoute !== undefined && host.relayRoute !== 'follow')),
            )
            .map((host) => ({
              hostId: host.id,
              ...(host.displayName !== undefined ? { displayName: host.displayName } : {}),
              ...(host.relayRoute !== undefined && host.relayRoute !== 'follow'
                ? { relayRoute: host.relayRoute }
                : {}),
            }))
        },
        apply: async (alias) => {
          if (alias.displayName !== undefined) {
            if (!remoteHost.setHostDisplayName(alias.hostId, alias.displayName)) {
              const pub = remoteHost.publicKey
              const bytes = pub ? Buffer.from(pub, 'base64') : null
              if (bytes && bytes.length === 32 && (await deviceId(bytes)) === alias.hostId) {
                const normalized = normalizeHostDisplayName(alias.displayName)
                const next = normalized === null || normalized === hostname() ? null : normalized
                if (next !== settings.get().remote.name) {
                  settings.update({ remote: { name: next } })
                }
              }
            }
          }
          if (alias.relayRoute !== undefined) {
            remoteHost.setHostRelayRoute(alias.hostId, alias.relayRoute)
          }
        },
        remove: (hostId) => {
          remoteHost.setHostDisplayName(hostId, null)
          remoteHost.setHostRelayRoute(hostId, 'follow')
        },
      },
      agentHost: {
        readSnapshot: () => agentHost.readConfigSyncSnapshot(),
        applyChanges: (request) => agentHost.applyConfigSyncChanges(request),
      },
      log: configSyncLog,
    }),
    listOwnRelaySyncConfigs: ownRelaySyncConfigs,
    ensureOwnRelaySyncCapabilities,
    listPluginBackends: (): ConfigSyncBackendOption[] =>
      agentHost.listPluginSyncBackends().map((backend) => ({
        id: backend.id,
        name: backend.name,
        kind: 'plugin',
        pluginId: backend.pluginId,
        settingsRevision: backend.settingsRevision,
        ...(backend.description ? { description: backend.description } : {}),
        requiresPro: false,
      })),
    createBackend: (backendId) => {
      if (backendId === 'kettu-cloud') {
        return new KettuCloudSyncBackend({
          accountUrl: accountBase,
          getAccessToken: configSyncAccessToken,
          deviceId: resolvedAccountDeviceId,
          fetch: configSyncFetch,
        })
      }
      if (isOwnRelaySyncBackendId(backendId)) {
        const own = ownRelaySyncConfigFor(backendId)
        if (!own || !own.supportsSync) {
          throw new Error('Self-hosted relay sync backend is not available or lacks sync support')
        }
        return new KettuCloudSyncBackend({
          id: backendId,
          syncBaseUrl: `${own.url.replace(/\/+$/, '')}/v1/sync`,
          getAccessToken: own.getAccessKey,
          deviceId: resolvedAccountDeviceId,
          fetch: own.fetch,
        })
      }
      if (parsePluginSyncBackendId(backendId)) {
        return createInstalledPluginSyncBackend({
          backendId,
          availableBackends: agentHost.listPluginSyncBackends(),
          invoke: (call) => agentHost.invokePluginSyncBackend(call),
        })
      }
      throw new Error(`Unsupported sync storage backend: ${backendId}`)
    },
    listOnlinePeers: (): ConfigSyncOnlinePeer[] =>
      (remoteHost.hosts ?? [])
        .filter((host) => !host.removed && host.connection.state === 'online')
        .map((host) => ({
          hostId: host.id,
          name: hostDisplayName(host),
          platform: host.platform,
        })),
    sendPeerNotification: (notification) => remoteHost.sendSyncPeerNotification(notification),
    requestRemoteKeyHandoff: (params) => remoteHost.requestSyncKeyHandoff(params),
    answerRemoteKeyHandoffConfirm: (confirmId, approved, masterKeyBase64) =>
      remoteHost.answerSyncKeyHandoffConfirm(confirmId, approved, masterKeyBase64),
    fetch: configSyncFetch,
    log: configSyncLog,
  })
  configSyncRef = configSync
  configSync.onChange((state) => {
    broadcast('config-sync:changed', state)
    hostAdmin?.syncChanged(state)
  })
  void configSync
    .start()
    .then(() =>
      configSync.startAutomatic({
        hostReady: () => agentHost.state === 'ready',
        online: () => net.isOnline(),
        handOver: () => agentHost.syncedChanges.ask(),
      }),
    )
    .catch((error: unknown) => {
      configSyncLog.warn(`配置云同步初始化失败: ${String(error)}`)
    })
  const genUiFrames = new GenUiFrames()
  const artifacts = new Artifacts({
    ...artifactsHostBridge(agentHost, remoteArtifacts, artifactOn),
    contentDir: join(userDataPath, 'artifacts', 'content'),
    remoteDir: remoteArtifactsDir,
    thumbnailDir: join(userDataPath, 'artifacts', 'thumbnails'),
    importFile: (path, project) => agentHost.artifactImport(path, project),
    viewersDir: join(__dirname, '../viewers'),
    shortcuts: () => settings.get().shortcuts.overrides,
    captureArea: () => settings.get().shortcuts.captureArea,
    passesKeys: (frame) => genUiFrames.passesKeys(frame),
  })
  await startupStep('artifacts', () => artifacts.install(session.defaultSession))
  renderArtifactFrame = (id, version, frame) => artifacts.renderFramePng(id, version, frame)
  serveGenUiFrames(session.defaultSession, genUiFrames)
  artifactsAccountChanged = () => artifacts.accountChanged()
  // The window's page only: the menu bar panel's shows no media.
  serveMedia(session.defaultSession, mediaGrants, (url) => rendererPage(url) === 'index', hostMedia)
  serveThemeAssets(
    session.defaultSession,
    {
      allowedThemeIds,
      isPreviewAsset: (id, asset) => themes.isPreviewAsset(id, asset),
      resolveAssetPath: (id, asset) => themes.resolvePackageAssetPath(id, asset),
    },
    (url) => drawsThemes(rendererPage(url)),
  )
  // A session of its own, so publishing follows the proxy setting rather than the artifacts'
  // window proxy, and keeps no cookies or storage of its own.
  const sharingSession = session.fromPartition('kettu-sharing')
  networkGate.guardSessions([sharingSession])
  await startupStep('sharingProxy', () =>
    sharingSession.setProxy(sessionProxy(settings.get().proxy)),
  )
  const sharing = await startupStep('sharing', () =>
    Sharing.load({
      userDataPath,
      store: sharingStore,
      contentDir: join(userDataPath, 'artifacts', 'content'),
      host: {
        content: (id, version) => agentHost.artifactContent(id, version),
        artifacts: () => agentHost.artifacts(),
        claimOwner: (id, accountId) => agentHost.claimArtifactOwner(id, accountId),
        embeddedDiagrams: (id, version) => agentHost.artifactEmbeddedDiagrams(id, version),
      },
      rasterizeDiagram: (svg, width, height) => artifacts.rasterizeDiagram(svg, width, height),
      kettu: {
        base: accountBase,
        account: () => (cloudOn() ? account.signedIn() : null),
        withToken: (call) =>
          account.withAccessToken(call, (error) => error instanceof KettuUnauthorized),
      },
      viewerFiles: (type, languages) => artifacts.viewers.forPage(type, languages),
      locale: currentLocale,
      cipher: tokenCipher,
      encryptionAvailable: () => identityCipher.available(),
      plainText: () => identityCipher.plainText(),
      // Kettu's hosts alone: the same session publishes to the user's own Cloudflare account.
      fetch: guardKettuFetch(
        (url, init) => sharingSession.fetch(url, init) as unknown as Promise<Response>,
        cloudOn,
        [accountBase],
      ),
      create: guardKettuFetch(
        onceFetch(
          (index) => session.fromPartition(`kettu-sharing-new-${index}`) as unknown as OnceSession,
          () => sessionProxy(settings.get().proxy),
        ),
        cloudOn,
        [accountBase],
      ),
      changed: (status) => {
        broadcast('sharing:changed', status)
        hostAdmin?.sharingChanged(status)
      },
    }),
  )
  sharingRef = sharing
  reconcileSharing = () => void sharing.reconcile()
  sharingKettuChanged = () => sharing.kettuChanged()
  sharingArtifactsChanged = () => sharing.artifactsChanged()
  let quit: QuitFlow | null = null
  const updater = new Updater({
    appState,
    settings: () => settings.get(),
    requestRestart: (confirmed, resumeAfterUpdate = true, options) =>
      quit?.request('update', confirmed, resumeAfterUpdate, options) ?? false,
    clearUpdateResume: () => clearUpdateResume(userDataPath),
    waitableSessions: async (timeoutMs = 2000) => {
      const result = await agentHost.queryBusy(timeoutMs)
      return result.ok ? result.items.filter(restartWaitsFor).length : null
    },
    busyTerminals: async (timeoutMs = 2000) => {
      const result = await terminalHost.queryBusy(timeoutMs)
      return result.ok ? result.items.length : null
    },
    confirmationBusyWork: (timeoutMs = 2000) =>
      quit?.confirmationBusySummary(timeoutMs) ?? Promise.resolve(null),
    requestMove: (options) => quit?.request('move', false, false, options),
    respondUpdateConfirmation: (requestId, action, by) =>
      quit?.respondUpdate(requestId, action, by) ?? false,
    cancelPendingUpdateConfirmation: (requestId, code) =>
      quit?.cancelPendingUpdate(requestId, code) ?? false,
    clearPendingUpdateConfirmation: (requestId) => quit?.clearPendingUpdate(requestId) ?? false,
    isInitiatorOnline: (deviceId) => remoteStatus().online.includes(deviceId),
    flushRemoteEvents: () => remoteHost.flushEvents(1500),
    userDataDir: userDataPath,
    beforeCacheCleanup: waitForRunningMarked,
    releaseNotesCachePath: join(userDataPath, RELEASE_NOTES_CACHE_FILE),
    fetchReleaseNotes: networkGate.sessionFetch(releaseNotesSession, () => releaseNotesProxy),
    changed: (status) => {
      hostAdmin?.updatesChanged(status)
      island.updatesChanged()
      announceUpdate(status)
    },
  })
  updaterMade = updater
  /** Kettu's update is said once a version: on the island while it runs, else as a notification. */
  function announceUpdate(status: UpdateStatus): void {
    const update = appUpdate(status)
    if (!update || appState.get().notifiedUpdate === update.version) return
    appState.update({ notifiedUpdate: update.version })
    const { version, ready } = update
    const words = {
      title: islandT(ready ? 'pop.appReady' : 'pop.appAvailable', { version }),
      body: islandT(ready ? 'pop.appReadyBody' : 'pop.appAvailableBody'),
    }
    if (island.updatePopped(ready, words)) {
      if (settings.get().notifications.updates) playScenarioSound('turnEnded', settings.get())
      return
    }
    if (!settings.get().notifications.updates) return
    notifyNotice(`update:${version}`, words, settings.get(), () =>
      sendCommand({ kind: 'open-updates' }),
    )
  }
  let windowsSessionEnd: WindowsSessionEndWatcher | null = null
  let clockJump: ClockJumpWatcher | null = null
  let betaVerificationRef: BetaVerificationService | null = null
  quit = new QuitFlow({
    settings: () => settings.get(),
    busySessions: (timeoutMs) => agentHost.busy(timeoutMs),
    busyTerminals: (timeoutMs) => terminalHost.busy(timeoutMs),
    queryBusySessions: (timeoutMs) => agentHost.queryBusy(timeoutMs),
    queryBusyTerminals: (timeoutMs) => terminalHost.queryBusy(timeoutMs),
    captureUpdateResume: async (timeoutMs) => {
      const sessions = await agentHost.updateResumeSessions(timeoutMs)
      await saveUpdateResume(userDataPath, {
        fromVersion: app.getVersion(),
        sessions,
      })
    },
    clearUpdateResume: () => clearUpdateResume(userDataPath),
    shutDown: async () => {
      notificationSoundPlayer.dispose()
      browserTabsReporter.dispose()
      clockJump?.stop()
      betaVerificationRef?.stop()
      // While the hosts still run, and never when the system is what waits.
      if (!systemShuttingDown) await configSync.flushAutomatic()
      let stopSyncTimer: ReturnType<typeof setTimeout> | undefined
      const stopConfigSync = Promise.race([
        configSync.stop(),
        new Promise<void>((resolve) => {
          stopSyncTimer = setTimeout(resolve, 3_000)
        }),
      ]).finally(() => clearTimeout(stopSyncTimer))
      account.stop()
      relayToken.stop()
      // Devices hear that Kettu is stopping before their sessions' agent host goes.
      await Promise.all([
        stopConfigSync,
        account.flush(),
        remoteHost.stop().then(() => agentHost.stop()),
        terminalHost.stop(),
        deviceHost.stop(),
        remoteDesktop.dispose(),
        pluginHost.stop(),
        externalBrowser.shutdown(),
        nativePlugins.dispose(),
      ])
      hostSessions.close()
      await flushBeforeExit(
        [
          { name: 'settings', flush: () => settings.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'window-state', flush: () => windowState.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'session-windows', flush: () => sessionWindows.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'tab-windows', flush: () => tabWindows.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'app-state', flush: () => appState.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'updater', flush: () => updater.flush() },
          { name: 'sharing', flush: () => sharing.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'market-keys', flush: () => marketKeys.flush() },
          { name: 'ssh-audit', flush: () => sshAudit.flush() },
          { name: 'browser-origins', flush: () => browserOrigins.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'sign-ins', flush: () => signIns.store.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'site-icons', flush: () => siteIcons.flush(EXIT_FLUSH_OPTIONS) },
          { name: 'app-icon', flush: () => flushAppIconSync() },
          { name: 'theme-checks', flush: () => startThemes.checks.flush() },
        ],
        log,
      )
    },
    onBeforeHideWindows: () => windowState.captureAll(),
    keptWindow: (window) => keptWindows.forEach((windows) => windows.kept(window)),
    leavingWindows: () => keptWindows.forEach((windows) => windows.putAside()),
    onExitCommitted: () => {
      clearThemeStabilityTimer()
      themeSafeGuard.markCleanExit()
      markCleanExit()
      tray.stop()
      island.quit()
      computerOverlay.setHold(null)
      computerOverlay.setRemoteDesktop(null)
      browserViews.closeAll()
    },
    onCleanExit: (reason) => {
      clearThemeStabilityTimer()
      themeSafeGuard.markCleanExit()
      windowsSessionEnd?.stop()
      if (reason === 'restart') updater.skipInstallOnQuit()
      else updater.recordPendingQuitInstall()
      markCleanExit()
    },
    installUpdate: () => updater.installNow(),
    moveApp: () => updater.moveNow(),
    restartWhenIdle: (initiator, requestId, busy) =>
      void updater.restartWhenIdle(initiator, requestId, busy).catch((error: unknown) => {
        log.warn(`Could not wait to restart to update: ${String(error)}`)
      }),
    updateVersion: () => updater.targetVersion(),
    onUpdateConfirmation: (confirmation) => updater.handleUpdateConfirmation(confirmation),
    onUpdateCancelled: (info) => updater.handleUpdateCancelled(info),
    onUpdateRestarting: async (info) => {
      // An installer on Windows may end this process before `shutDown` saves anything.
      await appState.flush().catch(() => {})
      return updater.prepareRestartForInstall(info)
    },
  })
  const quitFlow = quit
  isAppQuitting = () => quitFlow.quitting
  restartApp = () => {
    quitFlow.restart(() => prepareRelaunch(isDebugRun()))
  }
  configurePageRecovery({
    restart: () => quitFlow.restart(() => prepareRelaunch(isDebugRun(), { pageRecovery: true })),
    quit: () => app.quit(),
    quitting: () => quitFlow.quitting,
    beforeReload: (target) => browserViews.hideWindow(target),
  })
  checkForUpdates = () => void updater.check()
  const agentFolders = new AgentFolders(
    settings,
    join(homedir(), KETTU_HOME_FOLDER, AGENTS_FOLDER),
    (folder) => shell.trashItem(folder),
    (message) => log.warn(message),
    homedir(),
    {
      beforeRemove: (id) => agentHost.prepareAgentRemove(id),
      onRemoveFailed: (id) => agentHost.prepareAgentRemove(id, { release: true }),
    },
  )
  agentFoldersRef = agentFolders
  await startupStep('agentFolders', () =>
    agentFolders.moveCreatedAgents(join(userDataPath, 'agent-config')),
  )
  const reportsFolder = join(userDataPath, 'reports')
  const reports = new Reports(
    {
      build: async (params) => {
        if (agentHost.answers) return agentHost.report(params)
        // The agent host is what the report is often about; main reads the logs itself then.
        return writeReport(
          {
            request: params.request,
            now: Date.now(),
            parent: params.parent,
            settings: params.settings,
            host: null,
            logDir: logsFolder(),
            crashDir: params.crashDir,
            screenshot: params.screenshot
              ? new Uint8Array(Buffer.from(params.screenshot, 'base64'))
              : null,
            redact: redactLogText,
          },
          reportsFolder,
        )
      },
      parent: () =>
        mainDiagnostics({ agentHost, terminalHost, launchToInteractiveMs: launchToInteractive() }),
      settings: () => settings.get(),
      setVerbose: (until) => void settings.update({ diagnostics: { verboseUntil: until } }),
      verboseUntil: () => settings.get().diagnostics.verboseUntil,
      onRecording: (recording) => {
        broadcast('report:recording-changed', recording)
        hostAdmin?.diagnosticsChanged(diagnosticsStatus())
      },
      onRecorded: (span) => sendCommand({ kind: 'report-problem', span }),
      submit: (upload) => account.submitReport(upload),
      about: async () => {
        const info = await appInfo()
        return { version: info.version, system: info.system }
      },
    },
    reportsFolder,
  )
  void reports.clearFolder()

  const betaVerification = new BetaVerificationService({
    appState,
    currentVersion: () => app.getVersion(),
    isSignedIn: signedIn,
    isCloudEnabled: cloudOn,
    isBetaChannel: () => settings.get().updates.channel === 'beta',
    fetchStatus: (version) => account.betaStatus(version),
    submitVote: (input) => account.betaVote(input),
    submitDiagnosticReport: async (description) => {
      const prepared = await reports.prepare(null, {
        description,
        range: { kind: 'hour' },
        extras: [],
        context: null,
      })
      try {
        const submitted = await reports.submit(prepared.id)
        return submitted.ok ? submitted.id : null
      } finally {
        reports.discard(prepared.id)
      }
    },
    onChanged: (snapshot) => broadcast('update:beta-changed', snapshot),
    log: createLogger('beta-verification'),
  })
  betaVerificationRef = betaVerification

  const mainDiagnosticsApi = createMainDiagnostics({
    reports,
    debugStatus,
    clearVerbose: () => clearVerboseRecords(),
    restartNormally: () => {
      // Defer one tick so the RPC response reaches the remote host before shutdown begins.
      setImmediate(() => quitFlow.restart(() => prepareRelaunch(false)))
    },
    onChanged: (status) => hostAdmin?.diagnosticsChanged(status),
    onPerfRecorded: (span) => sendCommand({ kind: 'report-problem', span, perf: true }),
  })
  const diagnosticsStatus = mainDiagnosticsApi.status
  onDebugChanged(() => hostAdmin?.diagnosticsChanged(diagnosticsStatus()))

  const storageCleanup = createStorageCleanupService({
    userDataPath,
    logsDir: () => logsFolder(),
    platform: process.platform,
    currentVersion: app.getVersion(),
    dmgFolder: join(userDataPath, 'updates'),
    isUpdateBusy: () => {
      const status = updater.getStatus()
      return (
        status.state.kind === 'downloading' ||
        status.state.kind === 'ready' ||
        status.state.kind === 'moving' ||
        status.phase === 'accepted' ||
        status.phase === 'downloading' ||
        status.phase === 'ready' ||
        status.phase === 'moving' ||
        status.phase === 'awaiting_confirmation' ||
        status.phase === 'waiting_for_idle' ||
        status.phase === 'awaiting_host_confirmation' ||
        status.phase === 'restarting'
      )
    },
    clearRuntimeCaches: async () => {
      await Promise.allSettled([
        session.defaultSession.clearCache(),
        browserSession.clearCache(),
        avatarsSession.clearCache(),
        accountSession.clearCache(),
        sharingSession.clearCache(),
      ])
    },
    rebuildSearchIndex: () => agentHost.rebuildSearchIndex(),
    log: createLogger('storage-cleanup'),
  })

  hostAdmin = new HostAdmin({
    settings,
    agentFolders,
    platform: process.platform,
    remote: remoteHost,
    remoteStatus,
    info: async () => {
      const updaterState = updater.getStatus().state
      const canUpdate = updaterState.kind !== 'off'
      const updatesUnavailableReason: HostUpdatesUnavailableReason | undefined =
        updaterState.kind === 'off'
          ? updaterState.reason === 'development'
            ? 'development'
            : 'package_manager'
          : undefined
      return {
        ...(await appInfo()),
        sharing: true,
        updates: canUpdate,
        ...(updatesUnavailableReason ? { updatesUnavailableReason } : {}),
        remoteUpdateFlow: canUpdate,
        remoteSwitch: true,
        remotePair: false,
        webRemoteAdmin: false,
        remoteReset: true,
        ownRelay: true,
        dualRelay: true,
        multiRelay: true,
        relayMeasure: true,
        thumbnails: true,
        partThumbnails: true,
        pinnedModels: true,
        refreshOptions: true,
        maxPinnedModels: MAX_PINNED_MODELS,
        sessionImportV2: true,
        migration: true,
        drives: true,
        places: true,
        mkdir: true,
        folderAttachments: true,
        fileAttachments: true,
        computerUse: true,
        remoteDesktop: remoteDesktopSupported,
        diagnostics: true,
        artifactRecords: [...ARTIFACT_RECORDS],
        sshVault: true,
        avatars: true,
        remoteDataControl: true,
        configSync: true,
        storage: true,
      }
    },
    restart: (which) => (which === 'agent' ? agentHost.restart() : terminalHost.restart()),
    sharing,
    updates: updater,
    runningWork: () => quitFlow.runningWork(),
    computerStatus: computerUseStatus,
    remoteDesktopSupported,
    diagnostics: mainDiagnosticsApi.admin,
    storage: storageCleanup,
    themes,
    marketKeys,
    sshVault,
    sshAudit,
    avatars,
    forwards: {
      status: userForwardsStatus,
      disconnectAll: disconnectAllUserForwards,
      listPorts: () => remoteHost.listListeningPorts(),
    },
    inbox: {
      status: inboxStatus,
    },
    sync: configSync,
    thumbnail: (id, version, layout) => artifacts.thumbnail(ownArtifact(id), version, layout),
    partThumbnail: (id, version, part) => artifacts.partThumbnail(ownArtifact(id), version, part),
    png: (id, version, page, size) => artifacts.png(ownArtifact(id), version, page, size),
    printPdf: (id, version) => artifacts.printPdf(ownArtifact(id), version),
    report: (request) => reports.forDevice(request),
    submitReport: (ref) => reports.submit(ref),
    send: (event, deviceId, except) => remoteHost.adminEvent(event, deviceId, except),
  })

  const menuDeps = {
    checkForUpdates: () => void updater.check(),
    browserFocused: () => {
      const focused = webContents.getFocusedWebContents()
      return !!focused && browserViews.owns(focused)
    },
    toggleBrowserDevTools: () =>
      browserViews.toggleFocusedDevTools(webContents.getFocusedWebContents()),
    zoom: (step: ZoomStep) => {
      const zoom = stepZoom(settings.get().appearance.zoom, step)
      settings.update({ appearance: { zoom } })
      return zoom
    },
    alwaysOnTop: () =>
      sessionWindows.pinOf(BrowserWindow.getFocusedWindow()) ??
      tabWindows.pinOf(BrowserWindow.getFocusedWindow()) ??
      settings.get().appearance.alwaysOnTop,
    toggleAlwaysOnTop: () => {
      const window = BrowserWindow.getFocusedWindow()
      if (sessionWindows.togglePin(window) || tabWindows.togglePin(window)) return
      settings.update({ appearance: { alwaysOnTop: !settings.get().appearance.alwaysOnTop } })
    },
    shortcuts: () => settings.get().shortcuts.overrides,
    reloadWindow: (win: BrowserWindow | null) => {
      const target = win && !win.isDestroyed() ? win : currentWindow()
      if (target) reloadAppWindow(target)
    },
    restart: () => restartApp(),
    reportProblem: () => sendCommand({ kind: 'report-problem' }),
    enterThemeSafeMode,
  }
  reloadAppWindow = (target) => reloadMainWindow(target, (win) => browserViews.hideWindow(win))
  const applyDiagnostics = (until: number | null): void =>
    applyVerbose(
      until,
      () => settings.update({ diagnostics: { verboseUntil: null } }),
      (level, verbose) => agentHost.setLogLevel(level, verbose),
    )
  applyDiagnostics(settings.get().diagnostics.verboseUntil)
  const globalToggleShortcut = new GlobalShortcut({
    name: 'toggle',
    registry: globalShortcut,
    onTrigger: () => {
      toggleMainWindow({
        platform: process.platform,
        isQuitting: () => isAppQuitting(),
        isAppHidden,
        currentWindow,
        hideApp: typeof app.hide === 'function' ? () => app.hide() : undefined,
        showApp: typeof app.show === 'function' ? () => app.show() : undefined,
        focusApp:
          process.platform === 'darwin' && typeof app.focus === 'function'
            ? () => app.focus({ steal: true })
            : undefined,
        showMainWindow: () => {
          showMainWindow()
        },
      })
    },
    onStatusChange: (status) =>
      broadcast('shortcuts:global-status-changed', { id: 'toggleWindow', status }),
  })
  globalToggleShortcut.sync(settings.get().shortcuts.toggleWindow)
  const areaCapture = new AreaCapture({
    platform: process.platform,
    tempDir: app.getPath('temp'),
    mayRecordScreen: () => systemPreferences.getMediaAccessStatus('screen') === 'granted',
    onResult: () => {
      if (isAppQuitting()) return
      if (isAppHidden()) app.show()
      sendCommand({ kind: 'area-captured' })
      app.focus({ steal: true })
    },
  })
  const globalCaptureShortcut = new GlobalShortcut({
    name: 'area capture',
    registry: globalShortcut,
    onTrigger: () => {
      if (!isAppQuitting()) void areaCapture.start()
    },
    onStatusChange: (status) =>
      broadcast('shortcuts:global-status-changed', { id: 'captureArea', status }),
  })
  // Without the background switch the page handles the key itself, while Kettu has the focus.
  const syncCaptureShortcut = ({ captureArea, captureAreaGlobal }: SettingsFile['shortcuts']) =>
    globalCaptureShortcut.sync(
      process.platform === 'darwin' && captureAreaGlobal ? captureArea : '',
    )
  syncCaptureShortcut(settings.get().shortcuts)
  settings.onChange((next, changed) => {
    const transition = networkGate.observeChange(next)

    broadcast('settings:changed', next)
    configSync.localChanged()
    if (changed.has('appearance') || changed.has('general')) {
      browserViews.lookChanged()
      externalBrowser.lookChanged()
    }
    if (changed.has('browser')) externalBrowser.settingsChanged()
    if (changed.has('diagnostics')) applyDiagnostics(next.diagnostics.verboseUntil)
    hostAdmin?.settingsChanged(next)
    const localeChanged = localeOf(next) !== currentLocale()
    if (localeChanged) {
      setLocale(localeOf(next))
      installMenu(menuDeps)
      tray.updateMenu()
      remoteHost.localeChanged()
      terminalHost.localeChanged()
      deviceHost.localeChanged()
    }
    if (changed.has('shortcuts')) {
      if (!localeChanged) installMenu(menuDeps)
      tray.updateMenu()
      globalToggleShortcut.sync(next.shortcuts.toggleWindow)
      syncCaptureShortcut(next.shortcuts)
    }
    if (changed.has('notifications')) {
      islandDriver.syncFromSettings(next.notifications.island)
    }
    island.settingsChanged()
    // The agent host reads `general.sessionTitles`, `general.lightModel`,
    // `general.localizeUpstreamTitles`, `general.sessionTitleConstraints`,
    // `general.thinkingTranslationModel`, `general.scratchRoot`, and
    // `general.scratchSessionSubdirs`, which `reachesHost` cannot single out.
    if (
      reachesHost(changed) ||
      localeChanged ||
      changed.has('general') ||
      changed.has('remote') ||
      changed.has('cloud') ||
      transition.modeSelectionChanged
    ) {
      agentHost.pushSettings(buildHostSettings(next))
    }
    if (changed.has('marketplace')) marketKeys.prune()
    if (changed.has('remote')) {
      if (orderedEnabledOwnRelays(next.remote).length > 0) {
        void refreshOwnRelayCapabilities()
      } else {
        void configSyncRef?.onAccountChanged()
      }
      remoteHost.directChanged()
      remoteHost.terminalChanged()
      remoteHost.relayChanged()
      remoteHost.relayPreferenceChanged()
      remoteHost.discoverableChanged()
      remoteHost.userForwardsChanged()
      remoteHost.inboxChanged()
      relayToken.update()
      agentHost.setLiveActivityEnabled(next.remote.enabled)
      void remoteHost.setEnabled(next.remote.enabled)
      idleSleepBlocker.setRemote(next.remote.enabled, next.remote.preventSleep)
      remoteHost.setHostName(hostName())
      void account.syncClientName()
      remoteChanged()
      broadcastUserForwardsChanged()
      void broadcastInboxChanged()
      hostsChanged()
    }
    if (changed.has('cloud') || transition.effectiveCloudChanged) {
      reconcileDesktopAccountChange(account, next, transition)
      relayToken.update()
      remoteHost.accountChanged()
      remoteHost.relayChanged()
      remoteHost.directChanged()
      agentHost.pushAccount(activeAccountId())
      artifacts.accountChanged()
      sharing.kettuChanged()
      if (transition.nextCloudOn && transition.effectiveCloudChanged) reconcileSharing?.()
      remoteChanged()
      void remoteOffers.check()
      agentHost.pushMarketAccount(marketAccount())
      void configSync.onAccountChanged()
      betaVerification.onAccountOrCloudChanged()
    }
    if (transition.modeJustSelected) startNativePluginUpdateChecks(true)
    else if (transition.modeSelectionChanged && !transition.nextModeSelected)
      nativePlugins.stopBackgroundUpdateChecks()
    if (changed.has('terminal')) {
      terminalHost.pushSettings(terminalSettings(next))
    }
    if (changed.has('remoteDesktop')) {
      remoteDesktop.onSettingsChanged(next.remoteDesktop)
    }
    if (changed.has('computerUse')) {
      remoteDesktop.onComputerUseSettingsChanged(next.computerUse)
    }
    if (changed.has('appearance') || changed.has('general') || changed.has('computerUse')) {
      computerOverlay.settingsChanged()
    }
    if (changed.has('appearance')) {
      applyAppIcon(next.appearance.appIcon, {
        macSyncAppBundleIcon: next.appearance.macSyncAppBundleIcon,
      })
      tray.setAppearance(next.appearance)
      applyTheme(next.appearance.theme)
      applyZoom(next.appearance.zoom)
      applyAlwaysOnTop(next.appearance.alwaysOnTop)
      syncAlwaysOnTopMenu(menuDeps.alwaysOnTop())
      themes.choose(next.appearance.colorTheme)
      syncThemeDesktopIcons()
    }
    if (changed.has('notifications')) setBadgeEnabled(next.notifications.badge)
    if (changed.has('general')) {
      setTrayIcon(tray, next.general.trayIcon, quitFlow.quitting)
    }
    if (changed.has('proxy')) {
      terminalHost.pushProxy(next.proxy)
      proxyAuth.reset()
      warnIfUnsupportedSocksProxy(next.proxy)
      const nextProxy = sessionProxy(
        next.proxy,
        process.env,
        process.platform,
        orderedEnabledOwnRelays(next.remote).map((entry) => entry.url),
      )
      const applySessionProxy = (target: Electron.Session): Promise<void> =>
        target.setProxy(nextProxy).then(() => target.clearAuthCache().catch(() => {}))
      void applySessionProxy(sharingSession)
      avatarsProxy = applySessionProxy(avatarsSession)
      releaseNotesProxy = applySessionProxy(releaseNotesSession)
      extensionUpdatesProxy = applySessionProxy(extensionUpdatesSession)
      nativePluginsProxy = applySessionProxy(nativePluginsSession)
      accountProxy = applySessionProxy(accountSession)
      marketPublicProxy = applySessionProxy(marketPublicSession)
      // 代理切换后清空旧失败/miss 缓存并中止挂起请求，待新代理生效后立即重试账号头像、登录态刷新与中继凭证。
      avatars.resetRetryState()
      accountAvatars.resetRetryState()
      void accountProxy.then(() => {
        account.onProxyChanged()
        relayToken.resume()
      })
      void browserProxy.sync(next.proxy, next.browser.proxy)
      const effectiveBrowser = resolveEffectiveBrowserProxy(next.proxy, next.browser.proxy)
      if (effectiveBrowser.kind === 'custom' && effectiveBrowser.source === 'global') {
        void browserSession.clearAuthCache().catch(() => {})
      }
    }
    if (changed.has('browser')) {
      proxyAuth.reset()
      warnIfUnsupportedSocksBrowserProxy(next.browser.proxy)
      void browserProxy.sync(next.proxy, next.browser.proxy)
      if (resolveEffectiveBrowserProxy(next.proxy, next.browser.proxy).kind === 'custom') {
        void browserSession.clearAuthCache().catch(() => {})
      }
    }
    updater.settingsChanged(next, changed)
    if (changed.has('updates')) {
      betaVerification.onChannelChanged()
    }
    if (changed.has('updates') || changed.has('cloud') || transition.modeSelectionChanged) {
      browserExtensionUpdater.settingsChanged()
    }
  })

  watchIslandDisplays((displays) => broadcast('island:displays-changed', displays))

  registerIpcHandlers({
    settings,
    account,
    accountBase,
    accountFetch,
    agentFolders,
    themes,
    allowedThemeIds,
    enterThemeSafeMode,
    exitThemeSafeMode,
    powerState: readPowerState,
    avatars,
    agentHost,
    terminalHost,
    deviceHost,
    connectRemoteDesktop: (sender) => {
      if (sender.isDestroyed()) return
      const { port1, port2 } = new MessageChannelMain()
      remoteDesktop.connectLocalPort(portChannelOf(port1))
      sender.postMessage('remote-desktop:port', null, [port2])
      closePortWithPage(sender, port1)
    },
    screenWindows: new ScreenWindows({ systemLocale }),
    artifacts,
    genUiFrames,
    browserViews,
    externalBrowser,
    onLocalBrowserBound: (sessionId) => {
      if (isDraftBrowserSession(sessionId)) return
      const hostId = browserSessionHostOf(sessionId)
      if (hostId === null) {
        hostRef.current?.browserBound([sessionId])
      } else {
        hostSessions.request(hostId, 'browser.bind', { sessionId: rawSessionId(sessionId) })
      }
    },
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
    remoteStatus: () => {
      windowPace.read(null)
      return remoteStatus()
    },
    userForwardsStatus,
    disconnectAllUserForwards,
    inboxStatus,
    chooseInboxDir,
    openInboxDir,
    configSync,
    hostsStatus: () => {
      void readComputerModel()
      return hostsStatus()
    },
    computerModel: readComputerModel,
    updater,
    betaVerification,
    quit: quitFlow,
    reports,
    storage: storageCleanup,
    island,
    islandDisplays: listIslandDisplays,
    nativePlugins,
    globalShortcuts: { toggleWindow: globalToggleShortcut, captureArea: globalCaptureShortcut },
    areaCapture,
    onRetryRelay: () => {
      avatars.resetRetryState()
      accountAvatars.resetRetryState()
      account.onProxyChanged()
      relayToken.resume()
    },
    onPageVisibility: (windowId, hidden) => {
      pageHiddenByWindow.set(windowId, hidden)
      syncAllWindowPaces()
    },
    onWindowContent: (contents, content) => windowHangs.setContent(contents, content),
  })
  if (trayPanel && trayHostAgents) registerTrayIpc(trayPanel, trayHostAgents)
  ipcReady = true
  markStartupStage('ipcReady')
  installMenu(menuDeps)
  keptWindows.forEach((windows) =>
    windows.followPins(() => syncAlwaysOnTopMenu(menuDeps.alwaysOnTop())),
  )

  const handleQuerySessionEnd = (reasons?: readonly string[]): void => {
    markPendingSessionEnd(reasons)
    void appState.flush().catch(() => {})
  }
  const handleSessionEndCancelled = (): void => {
    cancelPendingSessionEnd()
  }
  const handleSystemShutdown = (reasons?: readonly string[]): void => {
    if (systemShuttingDown) return
    systemShuttingDown = true
    // Remove the running marker first so even immediate OS termination leaves no stale marker.
    clearThemeStabilityTimer()
    themeSafeGuard.markCleanExit()
    markCleanExit()
    windowsSessionEnd?.markStopped()
    quitFlow.systemShutdown()
    updater.systemShutdown()
    log.info(
      'System session ending',
      reasons && reasons.length > 0 ? { reasons: [...reasons] } : undefined,
    )
    flushLogSync()
    void appState.flush().catch(() => {})
  }
  windowsSessionEnd = new WindowsSessionEndWatcher({
    onQuerySessionEnd: handleQuerySessionEnd,
    onSessionEnd: handleSystemShutdown,
    onSessionEndCancelled: handleSessionEndCancelled,
  })
  // 延迟绑定退出清理，在应用退出前注销 macOS 应用级隐藏通知订阅。
  let stopWindowVisibilityWatch: (() => void) | null = null
  app.on('will-quit', () => {
    globalToggleShortcut.dispose()
    globalCaptureShortcut.dispose()
    areaCapture.dispose()
    stopWindowVisibilityWatch?.()
    stopWindowVisibilityWatch = null
    idleSleepBlocker.dispose()
    windowsSessionEnd?.stop()
    browserExtensionUpdater.stop()
    void externalBrowser.shutdown()
    browserViews.closeAll()
  })

  // 记录渲染进程通过 document.hidden 上报的遮挡状态，按窗口独立控制本地推流节拍。
  const pageHiddenByWindow = new Map<number, boolean>()
  const isWindowVisible = (window: BrowserWindow, appHidden: boolean): boolean =>
    !appHidden &&
    !window.isDestroyed() &&
    !isHiddenOnClose(window) &&
    window.isVisible() &&
    !window.isMinimized() &&
    pageHiddenByWindow.get(window.id) !== true
  const syncWindowPace = (window: BrowserWindow, appHidden: boolean): void => {
    const visible = isWindowVisible(window, appHidden)
    const pace = visible ? 0 : HIDDEN_LOCAL_PACE_MS
    agentHost.setWindowPace(window.id, pace)
    remoteHost.setWindowPace(window.id, pace)
  }
  const syncAllWindowPaces = (): void => {
    if (quitFlow.quitting) return
    const appHidden = isAppHidden()
    const windows = appWindows()
    let anyVisible = false
    for (const w of windows) {
      const visible = isWindowVisible(w, appHidden)
      if (visible) anyVisible = true
      const pace = visible ? 0 : HIDDEN_LOCAL_PACE_MS
      agentHost.setWindowPace(w.id, pace)
      remoteHost.setWindowPace(w.id, pace)
    }
    remoteHost.setClientPace(anyVisible ? 0 : HIDDEN_REMOTE_PACE_MS)
    deviceHost.setWindowsVisible(anyVisible)
  }
  setBeforeShowWindow((window) => {
    // 窗口即将显示前先抢跑恢复 0ms 节拍并冲刷积压补丁，避免首帧闪现旧画面。
    pageHiddenByWindow.set(window.id, false)
    agentHost.setWindowPace(window.id, 0)
    remoteHost.setWindowPace(window.id, 0)
  })
  setWindowHistoryHandler((window, direction) =>
    browserViews.navigateFocusedHistory(window, webContents.getFocusedWebContents(), direction),
  )
  // 统一挂载应用级隐藏/恢复监听，同时同步渲染进程 window-hidden/window-shown 与推流节拍。
  stopWindowVisibilityWatch = watchWindowVisibility({
    app,
    systemPreferences,
    onChange: syncAllWindowPaces,
  })

  app.on('browser-window-created', (_, window) => {
    watchWindowDrag(window, remoteDesktop.drag)
    if (isPanelWindow(window)) watchWindowHangs(windowHangs, window, 'panel')
    else if (isOverlayWindow(window)) watchWindowHangs(windowHangs, window, 'floating')
    else if (!isAuxiliaryWindow(window)) watchWindowHangs(windowHangs, window, 'main')
    // Skip offscreen windows, the menu bar tray panel, computer-use overlays, hidden browser hosts,
    // and detached DevTools windows.
    if (isAuxiliaryWindow(window)) {
      return
    }
    watchWindowDisplay(window, (id) => island.windowDisplayChanged(id))
    // A real app window receives Windows session-end directly, so the tray-only fallback is not needed.
    windowsSessionEnd?.dispose()
    // Handle revoked-window recovery reloads and dev/debug DevTools shortcuts without globally
    // suppressing Ctrl+R in packaged builds so terminals keep shell reverse history search (^R).
    const contents = window.webContents
    attachWindowShortcuts(contents, {
      isPackaged: app.isPackaged,
      isDebugRun: isDebugRun(),
      isRevoked: () => isRevoked(contents),
      reloadWindow: () => {
        reloadAppWindow(window)
      },
      toggleDevTools: () => {
        contents.toggleDevTools()
      },
    })
    watchConsole(contents, 'renderer')
    quitFlow.watchWindow(window)
    followBrowserWindow(window, { views: browserViews, quit: quitFlow })
    if (!isOwnWindow(window)) keptWindows.forEach((windows) => windows.restoreBeside(window))
    watchSubframes(contents, {
      isOpenedArtifact: (url) => artifacts.origins.isOpenedIn(contents, url),
      isOpenedIsolatedFrame: (url) => genUiFrames.isOpenedIn(contents, url),
      onRevoked: () => {
        browserViews.hideWindow(window)
        agentHost.revoke(contents)
        terminalHost.revoke(contents)
        deviceHost.revoke(contents)
      },
    })
    artifacts.watchWindow(contents)
    genUiFrames.watch(contents)
    guardGenUiFrames(contents)
    window.once('show', () => applyBadgeTo(window))
    window.on('focus', () => cancelPendingSessionEnd())
    const wakeWindow = (): void => {
      pageHiddenByWindow.set(window.id, false)
      browserViews.reattachVisibleWindow()
      syncAllWindowPaces()
    }
    window.on('show', wakeWindow)
    window.on('hide', syncAllWindowPaces)
    window.on('minimize', syncAllWindowPaces)
    window.on('restore', wakeWindow)
    // 初始以隐藏或最小化方式启动时立即写入节拍，防止窗口首连期间全速推流。
    syncWindowPace(window, isAppHidden())
    window.on('closed', () => {
      browserWindowClosed(window, { views: browserViews, quit: quitFlow })
      pageHiddenByWindow.delete(window.id)
      agentHost.forgetWindowPace(window.id)
      remoteHost.forgetWindowPace(window.id)
      if (appWindows().length === 0) {
        browserTabsReporter.windowDetached()
        if (process.platform === 'win32' && quitFlow.staysInBackground && !quitFlow.quitting) {
          windowsSessionEnd?.ensureHiddenWatcher()
        }
      }
      syncAllWindowPaces()
    })
    attachWindowsSessionEndListeners(window, {
      onQuerySessionEnd: handleQuerySessionEnd,
      onSessionEnd: handleSystemShutdown,
      onSessionEndCancelled: handleSessionEndCancelled,
    })
  })
  powerMonitor.on('shutdown', () => handleSystemShutdown())
  powerMonitor.on('suspend', () => {
    windowHangs.setSuspended(true)
    betaVerification.pause()
    account.onSuspend()
    agentHost.power('suspend')
  })
  powerMonitor.on('on-battery', () => {
    idleSleepBlocker.setOnBattery(true)
    broadcastPowerState()
    // Elsewhere the host reads the battery itself.
    if (process.platform === 'win32') agentHost.battery(true)
  })
  powerMonitor.on('on-ac', () => {
    idleSleepBlocker.setOnBattery(false)
    broadcastPowerState()
    if (process.platform === 'win32') agentHost.battery(false)
  })
  powerMonitor.on('thermal-state-change', () => {
    broadcastPowerState()
  })
  const resumeConnections = (jumpMs?: number): void => {
    betaVerification.resume()
    idleSleepBlocker.setOnBattery(readOnBattery())
    broadcastPowerState()
    agentHost.power('resume')
    avatars.resetRetryState()
    accountAvatars.resetRetryState()
    account.onResume(jumpMs)
    account.retryAvatar()
    relayToken.resume()
    remoteHost.resume()
    configSync.resumed()
    externalBrowser.probeExtensionsOnResume()
  }
  clockJump = watchClockJump((jumpMs) => {
    log.info(`Wall clock jumped forward by ${Math.round(jumpMs / 1000)}s; resuming connections`)
    resumeConnections(jumpMs)
  })
  powerMonitor.on('resume', () => {
    windowHangs.setSuspended(false)
    clockJump?.reset()
    resumeConnections()
  })

  markStartupStage('agentHostStart')
  agentHost.start()
  // While onboarding has not selected a mode yet, leave any stored account untouched and offline.
  if (modeSelected() && !settings.get().cloud.enabled && account.status().state !== 'signed-out')
    void account.signOut()
  if (accountInUse()) void account.syncClientName()
  relayToken.update()
  if (start === 'hidden' || start === 'minimized') {
    remoteHost.setClientPace(HIDDEN_REMOTE_PACE_MS)
    deviceHost.setWindowsVisible(false)
  }
  // After the paired devices are read, which an offer depends on.
  void remoteHost.setEnabled(settings.get().remote.enabled).finally(() => remoteOffers.start())
  watchPresence((present) => remoteHost.setPresent(present))
  await startupStep('windowPage', () => windowPageReady)
  const window = createMainWindow(start)
  // The page waits for all of the themes before it draws; read now, they are there when it asks.
  void startupStep('allThemes', () => themes.whole()).catch((error: unknown) =>
    log.error('Could not read the themes', error),
  )
  let shortcutSyncScheduled = false
  let hiddenShortcutSyncTimer: ReturnType<typeof setTimeout> | null = null
  const scheduleShortcutSync = (): void => {
    if (shortcutSyncScheduled) return
    shortcutSyncScheduled = true
    if (hiddenShortcutSyncTimer !== null) {
      clearTimeout(hiddenShortcutSyncTimer)
      hiddenShortcutSyncTimer = null
    }
    setImmediate(() => syncAppIconShortcuts())
  }
  let deferredServicesStarted = false
  let deferredServicesTimer: ReturnType<typeof setTimeout> | null = null
  const startDeferredServices = (): void => {
    if (deferredServicesStarted) return
    deferredServicesStarted = true
    if (deferredServicesTimer !== null) {
      clearTimeout(deferredServicesTimer)
      deferredServicesTimer = null
    }
    updater.start()
    if (process.platform === 'linux') {
      void cleanStaleMounts({ log }).catch((error: unknown) =>
        log.warn(`Could not look for mounts left by earlier versions: ${String(error)}`),
      )
    } else if (process.platform === 'darwin' && app.isPackaged) {
      void cleanStaleCrashpadHandlers({
        isPackaged: true,
        crashDumpsDir: app.getPath('crashDumps'),
        productName: app.name,
        currentVersion: app.getVersion(),
        log,
      }).catch(() => log.warn('Could not check for stale crashpad handlers from earlier versions'))
    }
    browserExtensionUpdater.start()
    betaVerification.start()
    remoteArtifacts.schedulePrune()
    // Remembers access that works now, so that a later refusal reads as stale.
    void fullDiskAccessStatus()
    scheduleShortcutSync()
    startupGc = scheduleMainStartupGc({ log })
  }
  if (start === 'hidden') {
    hiddenShortcutSyncTimer = setTimeout(() => {
      hiddenShortcutSyncTimer = null
      scheduleShortcutSync()
    }, 5_000)
    hiddenShortcutSyncTimer.unref?.()
  }
  // Background launches and macOS auto-restarts while locked or headless may not emit `show`
  // right away; start background update and beta-verification timers after a brief fallback so
  // active usage tracking and update checks never stall indefinitely.
  deferredServicesTimer = setTimeout(() => {
    deferredServicesTimer = null
    startDeferredServices()
  }, 10_000)
  deferredServicesTimer.unref?.()
  const onFirstShown = (): void => {
    startDeferredServices()
    void nativePluginsReady.finally(() => island.firstWindowShown())
  }
  if (window.isVisible()) onFirstShown()
  else window.once('show', onFirstShown)
  ready = true
  deepLinks.markReady()

  app.on('activate', () => {
    if (!quitFlow.quitting) showOnActivate()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !quitFlow.staysInBackground) {
      app.quit()
      return
    }
    if (process.platform === 'win32' && quitFlow.staysInBackground && !quitFlow.quitting) {
      windowsSessionEnd?.ensureHiddenWatcher()
    }
  })
}

if (!app.requestSingleInstanceLock(lockData())) {
  app.quit()
} else {
  // Register any embedded deep-link secrets before opening the log so argv keys never leak.
  registerDeepLinkArgvSecrets(process.argv, addLogSecret)
  // Open logs only after acquiring the single-instance lock so secondary launches do not write
  // misleading startup headers or race on log file rotation and pruning with the primary process.
  openAppLog(devUserData ?? (userDataSwitch.trim() ? app.getPath('userData') : null), isDebugRun())
  // Before the app is ready, and only once.
  protocol.registerSchemesAsPrivileged([
    appScheme,
    artifactScheme,
    mediaScheme,
    genUiScheme,
    themeScheme,
  ])
  disableDnsPrefetching()
  startDebugMode(logsFolder())
  start().catch((error: unknown) => {
    log.error('Startup failed', error)
    app.exit(1)
  })
}
