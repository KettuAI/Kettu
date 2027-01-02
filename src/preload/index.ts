import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { HOST_METHODS, type AgentsApi, type HostEvent } from '@shared/agent-host'
import type { GrantedAttachment } from '@shared/attachments'
import type { AppCommand, KettuApi, QuitRequest } from '@shared/ipc'
import { isLocale, type Locale } from '@shared/locale'
import { TERMINAL_METHODS, type TerminalEvent, type TerminalsApi } from '@shared/terminal-host'
import { DEVICE_METHODS, type DeviceEvent } from '@shared/device-host'
import { REMOTE_DESKTOP_METHODS, type RemoteDesktopEvent } from '@shared/remote-desktop'
import { readSessionWindowArg } from '@shared/session-window'
import { readTabWindowArg } from '@shared/tab-window'
import { hostRequestLimit } from '@shared/host-request-limits'
import { filePaths } from './attachments'
import { HostsClient } from './hosts-client'
import { followSilentHost, hostTransport, invoke, send, subscribe } from './ipc'
import { PortClient, type ClientPort } from './port-client'
import { openRemoteDesktopBinaryViewer, ownClipboard } from './rd-viewer'

const agents = new PortClient<HostEvent>({
  label: 'agent host',
  methods: HOST_METHODS,
  transport: hostTransport('agent-host'),
  lazy: false,
  limitMs: hostRequestLimit,
})

const onSilentHost = followSilentHost()

const requestHost = agents.request.bind(agents) as AgentsApi['request']

const otherHosts = new HostsClient({
  requestPort: () => ipcRenderer.send('host-sessions:connect'),
  onPort: (listener) => {
    ipcRenderer.on('host-sessions:port', (event) => {
      const [port] = event.ports as unknown as ClientPort[]
      if (port) listener(port)
    })
  },
  onEventPort: (listener) => {
    ipcRenderer.on('host-events:port', (event) => {
      const [port] = event.ports as unknown as ClientPort[]
      if (port) listener(port)
    })
  },
  limitMs: hostRequestLimit,
})

const terminals = new PortClient<TerminalEvent>({
  label: 'terminal host',
  methods: TERMINAL_METHODS,
  transport: hostTransport('terminal-host'),
  lazy: true,
})
subscribe('terminals:ready')(() => terminals.connect())
void invoke('terminal-host:running')
  .then((running) => {
    if (running) terminals.connect()
  })
  .catch((error: unknown) => console.warn('Could not read terminal host status', error))

const devices = new PortClient<DeviceEvent>({
  label: 'device host',
  methods: DEVICE_METHODS,
  transport: hostTransport('device-host'),
  lazy: true,
})

const remoteDesktop = new PortClient<RemoteDesktopEvent>({
  label: 'remote desktop',
  methods: REMOTE_DESKTOP_METHODS,
  transport: hostTransport('remote-desktop'),
  lazy: true,
})

// Without a listener, main falls back to a native dialog instead of waiting forever.
const quitListeners = new Set<(request: QuitRequest) => void>()
ipcRenderer.on('app:confirm-quit', (_, request: QuitRequest) => {
  if (quitListeners.size === 0) {
    send('app:confirm-quit-unhandled', request.id)
    return
  }
  for (const listener of quitListeners) listener(request)
  send('app:confirm-quit-shown', request.id)
})

const beforeQuitFlushListeners = new Set<() => Promise<void> | void>()
ipcRenderer.on('app:flush-before-quit', (_, id: number) => {
  if (beforeQuitFlushListeners.size === 0) {
    send('app:flush-before-quit-done', id)
    return
  }
  void Promise.allSettled(
    [...beforeQuitFlushListeners].map((listener) => Promise.resolve().then(() => listener())),
  ).finally(() => send('app:flush-before-quit-done', id))
})

// A command can arrive before the page subscribes, for example from a notification that
// opened the window; it is held for the first listener.
const commandListeners = new Set<(command: AppCommand) => void>()
let heldCommands: AppCommand[] = []
ipcRenderer.on('app:command', (_, command: AppCommand) => {
  if (commandListeners.size === 0) {
    heldCommands = [...heldCommands.slice(-9), command]
    return
  }
  for (const listener of commandListeners) listener(command)
})

// 缓存最近一次主窗口原生全屏态，避免 did-finish-load 早于页面订阅时丢失初始状态。
const fullScreenListeners = new Set<(fullScreen: boolean) => void>()
let lastFullScreen: boolean | null = null
ipcRenderer.on('window:fullscreen', (_, fullScreen: boolean) => {
  lastFullScreen = Boolean(fullScreen)
  for (const listener of fullScreenListeners) listener(lastFullScreen)
})

// Kept for a listener that subscribes after the load's first report.
const focusListeners = new Set<(focused: boolean) => void>()
let lastFocused: boolean | null = null
ipcRenderer.on('window:focus', (_, focused: boolean) => {
  lastFocused = Boolean(focused)
  for (const listener of focusListeners) listener(lastFocused)
})

const onSettingsChanged = subscribe('settings:changed')
const onGlobalShortcutStatusChanged = subscribe('shortcuts:global-status-changed')
const onThemesChanged = subscribe('themes:changed')
const onPowerChanged = subscribe('power:changed')

function systemLocale(): Locale {
  const prefix = '--kettu-system-locale='
  const value = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length)
  return isLocale(value) ? value : 'en'
}
const onUpdateChanged = subscribe('update:changed')
const onBetaChanged = subscribe('update:beta-changed')
const onConfirmQuitResolved = subscribe('app:confirm-quit-resolved')
const onDebugChanged = subscribe('debug:changed')
const onRecordingChanged = subscribe('report:recording-changed')
const onPerfSamplingChanged = subscribe('perf:sampling-changed')
const onPerfRecordingChanged = subscribe('perf:recording-changed')
const onShortcut = subscribe('app:shortcut')
const onAttention = subscribe('app:attention')
const onArtifactBlocked = subscribe('artifact:blocked')
const onArtifactStopped = subscribe('artifact:stopped')
const onArtifactFrameFailed = subscribe('artifact:frame-failed')
const onArtifactNavigated = subscribe('artifact:navigated')
const onArtifactSelected = subscribe('artifact:selected')
const onArtifactPageError = subscribe('artifact:page-error')
const onAccountChanged = subscribe('account:changed')
const onSharingChanged = subscribe('sharing:changed')
const onSshVaultChanged = subscribe('ssh-vault:changed')
const onRemoteChanged = subscribe('remote:changed')
const onRemoteUserForwardsChanged = subscribe('remote:user-forwards-changed')
const onRemoteInboxChanged = subscribe('remote:inbox-changed')
const onRemoteInboxAsks = subscribe('remote:inbox-asks')
const onRemoteTransferEvent = subscribe('remote:transfer-event')
const onConfigSyncChanged = subscribe('config-sync:changed')
const onIslandChanged = subscribe('island:changed')
const onIslandDisplaysChanged = subscribe('island:displays-changed')
const onNativePluginsChanged = subscribe('native-plugins:changed')
const onRemotePairing = subscribe('remote:pairing')
const onRemoteDiscovery = subscribe('remote:discovery')
const onRemoteOffer = subscribe('remote:offer')
const onHostsChanged = subscribe('hosts:changed')
const onHostPairing = subscribe('hosts:pairing')
const onBrowserState = subscribe('browser:state')
const onBrowserExternalState = subscribe('browser:external-state')
const onBrowserExternalNotice = subscribe('browser:external-notice')
const onBrowserExtensionUpdateChanged = subscribe('browser:extension-update-changed')
const onBrowserOpenExtensionUpdateDialog = subscribe('browser:open-extension-update-dialog')
const onBrowserOpened = subscribe('browser:opened')
const onBrowserAnnotated = subscribe('browser:annotated')
const onBrowserFindResult = subscribe('browser:find-result')
const onBrowserConsoleErrors = subscribe('browser:console-errors')
const onDeviceOpened = subscribe('devices:opened')
const onSiteIcon = subscribe('browser:site-icon')
const onSignInsChanged = subscribe('sign-ins:changed')

const pathOf = (file: File) => webUtils.getPathForFile(file)

// Only a drop, a paste or a file input yields a File with a path, so a page names none itself.
async function fromFiles(files: File[]): Promise<(GrantedAttachment | null)[]> {
  const paths = filePaths(files, pathOf)
  const granted = await invoke(
    'attachments:grant',
    paths.filter((path) => path !== ''),
  )
  let next = 0
  return paths.map((path) => (path === '' ? null : (granted[next++] ?? null)))
}

const api: KettuApi = {
  platform: process.platform,
  client: 'desktop',
  hostPlatform: () => process.platform,
  systemLocale: systemLocale(),
  app: {
    getInfo: () => invoke('app:get-info'),
    userAtWindow: () => invoke('app:user-at-window'),
    defaultBrowser: () => invoke('app:default-browser'),
    dockIconStatus: () => invoke('app:dock-icon-status'),
    bundleIconStatus: () => invoke('app:bundle-icon-status'),
    captureRect: (rect) => invoke('app:capture-rect', rect),
    respondQuit: (id, answer) => invoke('app:respond-quit', id, answer),
    restart: () => invoke('app:restart'),
    onConfirmQuit: (listener) => {
      quitListeners.add(listener)
      return () => {
        quitListeners.delete(listener)
      }
    },
    onConfirmQuitResolved,
    onBeforeQuitFlush: (listener) => {
      beforeQuitFlushListeners.add(listener)
      return () => {
        beforeQuitFlushListeners.delete(listener)
      }
    },
    setPendingFlush: (pending) => send('app:set-pending-flush', Boolean(pending)),
    onCommand: (listener) => {
      commandListeners.add(listener)
      const held = heldCommands
      heldCommands = []
      for (const command of held) listener(command)
      return () => {
        commandListeners.delete(listener)
      }
    },
    onFullScreen: (listener) => {
      fullScreenListeners.add(listener)
      if (lastFullScreen !== null) listener(lastFullScreen)
      return () => {
        fullScreenListeners.delete(listener)
      }
    },
    onWindowFocus: (listener) => {
      focusListeners.add(listener)
      if (lastFocused !== null) listener(lastFocused)
      return () => {
        focusListeners.delete(listener)
      }
    },
    onAttention,
    reportInteractive: () => send('perf:interactive'),
    setUnsaved: (files) => send('app:set-unsaved', files),
    setUnsavedGuards: (names) => send('app:set-unsaved-guards', names),
    setPageVisibility: (hidden) => send('app:page-visibility', Boolean(hidden)),
    syncColorMode: (mode) => send('window:color-mode', mode),
    reportContent: (main, side) => send('window:content', main, side),
    closeWindow: () => send('app:close-window'),
    reloadWindow: () => send('app:reload-window'),
    quitByShortcut: () => send('app:quit-shortcut'),
    onShortcut,
  },
  artifacts: {
    open: (id) => invoke('artifact:open', id),
    close: (url) => invoke('artifact:close', url),
    thumbnail: (id, version, layout) => invoke('artifact:thumbnail', id, version, layout),
    partThumbnail: (id, version, part) => invoke('artifact:part-thumbnail', id, version, part),
    openExternal: (id, version) => invoke('artifact:open-external', id, version),
    reveal: (id, version) => invoke('artifact:reveal', id, version),
    export: (id, version) => invoke('artifact:export', id, version),
    exportAs: (id, version, format, sheet) =>
      invoke('artifact:export-as', id, version, format, sheet ?? null),
    import: (project, kind) => invoke('artifact:import', project, kind),
    onSelected: onArtifactSelected,
    onPageError: onArtifactPageError,
    png: (id, version, page, size, name) => invoke('artifact:png', id, version, page, size, name),
    pageImage: (id, version, page, size) => invoke('artifact:page-image', id, version, page, size),
    onBlocked: onArtifactBlocked,
    onStopped: onArtifactStopped,
    onFrameFailed: onArtifactFrameFailed,
    onNavigated: onArtifactNavigated,
  },
  genui: {
    openFrame: (html) => invoke('genui:open-frame', html),
    openPluginFrame: (html) => invoke('genui:open-plugin-frame', html),
    closeFrame: (url) => invoke('genui:close-frame', url),
  },
  remote: {
    status: () => invoke('remote:status'),
    pair: () => invoke('remote:pair'),
    closePairing: (codeId) => invoke('remote:pair-close', codeId),
    answerPairing: (codeId, add, name, attempt) =>
      invoke('remote:pair-answer', codeId, add, name, attempt),
    createShortCode: (link, expiresAt) => invoke('remote:short-code-create', link, expiresAt),
    redeemShortCode: (code) => invoke('remote:short-code-redeem', code),
    revokeShortCode: (code) => invoke('remote:short-code-revoke', code),
    pendingDiscovery: () => invoke('remote:discovery-pending'),
    answerDiscovery: (requestId, add, name) =>
      invoke('remote:discovery-answer', requestId, add, name),
    onDiscovery: onRemoteDiscovery,
    // Main tells this computer's user of a device that joined with a system notification.
    onDeviceJoined: () => () => {},
    offer: () => invoke('remote:offer'),
    answerOffer: (clientId, turnOn) => invoke('remote:answer-offer', clientId, turnOn),
    onOffer: onRemoteOffer,
    renameDevice: (id, name) => invoke('remote:rename-device', id, name),
    removeDevice: (id) => invoke('remote:remove-device', id),
    disconnectDevice: (id) => invoke('remote:disconnect-device', id),
    activity: (id) => invoke('remote:activity', id),
    reset: () => invoke('remote:reset'),
    retryDirect: () => invoke('remote:retry-direct'),
    listenChoices: () => invoke('remote:listen-choices'),
    retryRelay: () => invoke('remote:retry-relay'),
    measureRelays: () => invoke('remote:measure-relays'),
    useOwnRelay: (input) => invoke('remote:use-own-relay', input),
    addOwnRelay: (input) => invoke('remote:add-own-relay', input),
    updateOwnRelay: (input) => invoke('remote:update-own-relay', input),
    removeOwnRelay: (id) => invoke('remote:remove-own-relay', id),
    reorderRelays: (order) => invoke('remote:reorder-relays', order),
    setRelayMode: (mode) => invoke('remote:set-relay-mode', mode),
    userForwardsStatus: () => invoke('remote:user-forwards-status'),
    disconnectAllUserForwards: () => invoke('remote:user-forwards-disconnect-all'),
    inboxStatus: () => invoke('remote:inbox-status'),
    chooseInboxDir: () => invoke('remote:inbox-choose-dir'),
    openInboxDir: () => invoke('remote:inbox-open-dir'),
    pendingInboxAsks: () => invoke('remote:inbox-asks-pending'),
    answerInboxAsk: (askId, receive) => invoke('remote:inbox-answer', askId, receive),
    listHostPorts: () => invoke('remote:list-host-ports'),
    downloadFile: (input) => invoke('remote:download-file', input),
    downloadArchive: (input) => invoke('remote:download-archive', input),
    uploadFile: (input) => invoke('remote:upload-file', input),
    cancelTransfer: (transferId) => invoke('remote:cancel-transfer', transferId),
    openTunnel: (input) => invoke('remote:open-tunnel', input),
    closeTunnel: (tunnelId) => invoke('remote:close-tunnel', tunnelId),
    listTunnels: (hostId) => invoke('remote:list-tunnels', hostId ?? null),
    discoverPorts: (hostId) => invoke('remote:discover-ports', hostId),
    onChanged: onRemoteChanged,
    onUserForwardsChanged: onRemoteUserForwardsChanged,
    onInboxChanged: onRemoteInboxChanged,
    onInboxAsks: onRemoteInboxAsks,
    onTransferEvent: onRemoteTransferEvent,
    onPairing: onRemotePairing,
  },
  configSync: {
    getState: () => invoke('config-sync:get-state'),
    enableFresh: () => invoke('config-sync:enable-fresh'),
    restoreWithRecoveryCode: (code) => invoke('config-sync:restore-recovery-code', code),
    requestKeyHandoff: (targetHostId) =>
      invoke('config-sync:request-key-handoff', targetHostId ?? null),
    approveKeyHandoff: (requestId) => invoke('config-sync:approve-key-handoff', requestId),
    rejectKeyHandoff: (requestId) => invoke('config-sync:reject-key-handoff', requestId),
    getRecoveryCode: () => invoke('config-sync:get-recovery-code'),
    setEnabled: (enabled) => invoke('config-sync:set-enabled', enabled),
    setDomainEnabled: (domain, enabled) =>
      invoke('config-sync:set-domain-enabled', domain, enabled),
    setBotPersonasBackupOnly: (backupOnly) =>
      invoke('config-sync:set-bot-personas-backup-only', backupOnly),
    takeoverBot: (botId, fallback) => invoke('config-sync:takeover-bot', botId, fallback ?? null),
    setRelayPushEnabled: (enabled) => invoke('config-sync:set-relay-push-enabled', enabled),
    setAutoTrustKeyHandoff: (enabled) => invoke('config-sync:set-auto-trust-handoff', enabled),
    setRequireExecutableGate: (enabled) =>
      invoke('config-sync:set-require-executable-gate', enabled),
    setBackend: (backendId) => invoke('config-sync:set-backend', backendId),
    syncNow: () => invoke('config-sync:sync-now'),
    resolveGateItems: (input) => invoke('config-sync:resolve-gate-items', input),
    resolveConflict: (input) => invoke('config-sync:resolve-conflict', input),
    restoreSnapshot: (snapshotId) => invoke('config-sync:restore-snapshot', snapshotId),
    resetCloudVault: () => invoke('config-sync:reset-cloud-vault'),
    onChange: onConfigSyncChanged,
  },
  hosts: {
    status: () => invoke('hosts:status'),
    pair: (link, hostId) => invoke('hosts:pair', link, hostId ?? null),
    sshConfig: () => invoke('hosts:ssh-config'),
    addSsh: (address) => invoke('hosts:add-ssh', address),
    chooseKeyFile: () => invoke('hosts:choose-key-file'),
    closePairing: (pairId) => invoke('hosts:pair-close', pairId),
    discover: () => invoke('hosts:discover'),
    pairDiscovered: (relayId, options) => invoke('hosts:pair-discovered', relayId, options ?? {}),
    matchPairing: (pairId, match, reverse) =>
      invoke('hosts:pair-match', pairId, match, reverse === true),
    rename: (id, name) => invoke('hosts:rename', id, name),
    setDisplayName: (id, name) => invoke('hosts:set-display-name', id, name),
    setAddresses: (id, addresses) => invoke('hosts:set-addresses', id, addresses),
    setRelayRoute: (id, route) => invoke('hosts:set-relay-route', id, route),
    remove: (id) => invoke('hosts:remove', id),
    disconnect: (id) => invoke('hosts:disconnect', id),
    retry: () => invoke('hosts:retry'),
    measureRelays: () => invoke('hosts:measure-relays'),
    updateSsh: (id) => invoke('hosts:update-ssh', id),
    changeSsh: (id, address) => invoke('hosts:change-ssh', id, address),
    reconnect: (id) => invoke('hosts:reconnect', id),
    setSshStartup: (id, startup) => invoke('hosts:set-ssh-startup', id, startup),
    setSshIdleTimeout: (id, minutes) => invoke('hosts:set-ssh-idle-timeout', id, minutes),
    uninstall: (id, data) => invoke('hosts:uninstall', id, data),
    wslDistros: () => invoke('hosts:wsl-distros'),
    addWsl: (distro, startup) => invoke('hosts:add-wsl', distro, startup ?? 'on_launch'),
    updateWsl: (id) => invoke('hosts:update-wsl', id),
    wakeWsl: (id) => invoke('hosts:wake-wsl', id),
    disconnectWsl: (id) => invoke('hosts:disconnect-wsl', id),
    setWslStartup: (id, startup) => invoke('hosts:set-wsl-startup', id, startup),
    uninstallWsl: (id, data) => invoke('hosts:uninstall-wsl', id, data),
    onChanged: onHostsChanged,
    onPairing: onHostPairing,
    request: (hostId, method, params) => otherHosts.request(hostId, method, params),
    onSession: (listener) => otherHosts.onSession(listener),
  },
  account: {
    status: () => invoke('account:status'),
    check: () => invoke('account:check'),
    signIn: () => invoke('account:sign-in'),
    cancelSignIn: () => invoke('account:cancel-sign-in'),
    signOut: () => invoke('account:sign-out'),
    onChanged: onAccountChanged,
  },
  sharing: {
    status: () => invoke('sharing:status'),
    refresh: () => invoke('sharing:refresh'),
    connect: (token, accountId) => invoke('sharing:connect', token, accountId),
    remove: () => invoke('sharing:remove'),
    publish: (id, version, target, access, code) =>
      invoke('sharing:publish', id, version, target, access, code ?? null),
    update: (id, version) => invoke('sharing:update', id, version),
    setAccess: (id, access, code) => invoke('sharing:set-access', id, access, code ?? null),
    setCode: (id, code) => invoke('sharing:set-code', id, code),
    newCode: (id) => invoke('sharing:new-code', id),
    openLink: (id) => invoke('sharing:open-link', id),
    visitors: (id) => invoke('sharing:visitors', id),
    unpublish: (id) => invoke('sharing:unpublish', id),
    openPage: (ref) => invoke('sharing:open-page', ref),
    stopPage: (ref) => invoke('sharing:stop-page', ref),
    setAuto: (enabled) => invoke('sharing:set-auto', enabled),
    onChanged: onSharingChanged,
  },
  marketplace: {
    setKeys: (patch) => invoke('marketplace:set-keys', patch),
    setAgentEnv: (agentId, variable, value) =>
      invoke('marketplace:set-agent-env', agentId, variable, value),
  },
  sshVault: {
    get: () => invoke('ssh-vault:get'),
    setEnabled: (enabled) => invoke('ssh-vault:set-enabled', enabled),
    upsertServer: (input) => invoke('ssh-vault:upsert-server', input),
    bulkUpdateServers: (ids, patch) => invoke('ssh-vault:bulk-update-servers', ids, patch),
    deleteServers: (ids) => invoke('ssh-vault:delete-servers', ids),
    trustHostKeys: (entries) => invoke('ssh-vault:trust-host-keys', entries),
    upsertCredential: (input) => invoke('ssh-vault:upsert-credential', input),
    deleteCredential: (id) => invoke('ssh-vault:delete-credential', id),
    discoverConfig: () => invoke('ssh-vault:discover-config'),
    importServers: (candidates, options) => invoke('ssh-vault:import-servers', candidates, options),
    queryAudit: (query) => invoke('ssh-vault:query-audit', query),
    exportAudit: () => invoke('ssh-vault:export-audit'),
    openConfig: (serverId) => invoke('ssh-vault:open-config', serverId),
    chooseKeyFile: (defaultPath) => invoke('ssh-vault:choose-key-file', defaultPath),
    inspectKeyFile: (filePath) => invoke('ssh-vault:inspect-key-file', filePath),
    onChanged: onSshVaultChanged,
  },
  settings: {
    get: () => invoke('settings:get'),
    update: (patch) => invoke('settings:update', patch),
    onChanged: onSettingsChanged,
    addAgent: (harnessId, name, folder, options) =>
      invoke('settings:add-agent', harnessId, name, folder, options ?? null),
    renameAgent: (agentId, name) => invoke('settings:rename-agent', agentId, name),
    setAgentColor: (agentId, color) => invoke('settings:set-agent-color', agentId, color),
    setAgentSharedConfig: (agentId, sharedConfig) =>
      invoke('settings:set-agent-shared-config', agentId, sharedConfig),
    removeAgent: (agentId, trash, options) =>
      invoke('settings:remove-agent', agentId, trash, options ?? null),
  },
  shortcuts: {
    globalStatus: (id) => invoke('shortcuts:global-status', id),
    retryGlobal: (id) => invoke('shortcuts:retry-global', id),
    onGlobalStatusChanged: onGlobalShortcutStatusChanged,
  },
  areaCapture: {
    start: () => invoke('area-capture:start'),
    take: () => invoke('area-capture:take'),
  },
  themes: {
    get: (options) => (options?.force ? invoke('themes:refresh') : invoke('themes:get')),
    install: () => invoke('themes:install'),
    installFolder: () => invoke('themes:install-folder'),
    replace: (token) => invoke('themes:replace', token),
    remove: (id) => invoke('themes:remove', id),
    export: (text) => invoke('themes:export', text),
    reveal: (id) => invoke('themes:reveal', id),
    installMarketplace: (listingId, options) =>
      invoke('themes:install-marketplace', listingId, options ?? {}),
    readCss: (id) => invoke('themes:read-css', id),
    readComponents: (id) => invoke('themes:read-components', id),
    readTweakCss: (id) => invoke('themes:read-tweak-css', id),
    readCodeTheme: (id, asset) => invoke('themes:read-code-theme', id, asset),
    setTweak: (id, input) => invoke('themes:set-tweak', id, input),
    clearTweak: (id) => invoke('themes:clear-tweak', id),
    pickTweakAsset: (id, category) => invoke('themes:pick-tweak-asset', id, category),
    removeTweakAsset: (id, asset) => invoke('themes:remove-tweak-asset', id, asset),
    exportPackage: (options) => invoke('themes:export-package', options),
    enterSafeMode: () => invoke('themes:enter-safe-mode'),
    exitSafeMode: (keepBuiltin) => invoke('themes:exit-safe-mode', keepBuiltin),
    onChanged: onThemesChanged,
  },
  power: {
    get: () => invoke('power:get'),
    onChanged: onPowerChanged,
  },
  avatars: {
    load: (url) => invoke('avatars:load', url),
  },
  loginItem: {
    getStatus: () => invoke('login-item:status'),
  },
  dialogs: {
    openProject: () => invoke('dialog:open-project'),
    chooseScratchRoot: (defaultPath = null) => invoke('dialog:choose-scratch-root', defaultPath),
    chooseRepository: (defaultPath = null) => invoke('dialog:choose-repository', defaultPath),
    chooseAgentBinary: (harnessId) => invoke('dialog:choose-agent-binary', harnessId),
    useFoundBinary: (harnessId, path) => invoke('agents:use-found-binary', harnessId, path),
    chooseAgentFolder: () => invoke('dialog:choose-agent-folder'),
    chooseMcpbFile: () => invoke('dialog:choose-mcpb-file'),
    chooseExtensionFile: () => invoke('dialog:choose-extension-file'),
    // Only a drop yields a File with a path, so a page names none itself.
    droppedPath: (file) => filePaths([file], pathOf)[0] || null,
    choosePublishZip: () => invoke('dialog:choose-publish-zip'),
    choosePath: (kind, current = null) => invoke('dialog:choose-path', kind, current),
    chooseMigrationFolder: (defaultPath = null) =>
      invoke('dialog:choose-migration-folder', defaultPath),
    chooseMigrationPackage: (mode = 'auto') => invoke('dialog:choose-migration-package', mode),
    chooseShell: () => invoke('dialog:choose-shell'),
    exportConversation: (title, markdown) => invoke('dialog:export-conversation', title, markdown),
    exportUsage: (name, format, content) => invoke('dialog:export-usage', name, format, content),
    exportBot: (name, zip) => invoke('dialog:export-bot', name, zip),
    exportFile: (name, content) => invoke('dialog:export-file', name, content),
    saveBotFile: (botId, path) => invoke('dialog:save-bot-file', botId, path),
  },
  debug: {
    get: () => invoke('debug:get'),
    restart: (debug) => invoke('debug:restart', debug),
    onChanged: onDebugChanged,
  },
  report: {
    capture: () => invoke('report:capture'),
    prepare: (request) => invoke('report:prepare', request),
    adopt: (zip) => invoke('report:adopt', zip),
    view: (id, path) => invoke('report:view', id, path),
    save: (id) => invoke('report:save', id),
    discard: (id) => invoke('report:discard', id),
    submit: (id) => invoke('report:submit', id),
    recording: () => invoke('report:recording'),
    record: (on) => invoke('report:record', on),
    onRecording: onRecordingChanged,
    crashNotice: () => invoke('report:crash-notice'),
    dismissCrashNotice: () => invoke('report:dismiss-crash-notice'),
  },
  graphics: {
    get: () => invoke('graphics:get'),
    setAcceleration: (on) => invoke('graphics:set-acceleration', on),
    dismissNotice: () => invoke('graphics:dismiss-notice'),
    restart: () => invoke('graphics:restart'),
    reportLoad: (load) => send('window:load', load),
  },
  diagnostics: {
    clearVerbose: () => invoke('diagnostics:clear-verbose'),
    recordActions: (actions) => send('diagnostics:actions', actions),
    recordPerf: (records) => send('perf:records', records),
    isPerfSampling: () => invoke('perf:get-sampling'),
    onPerfSamplingChanged,
    perfRecording: () => invoke('perf:recording'),
    recordPerfSession: (on) => invoke('perf:record', on),
    onPerfRecording: onPerfRecordingChanged,
  },
  storage: {
    scan: () => invoke('storage:scan'),
    clean: (categories) => invoke('storage:clean', categories),
  },
  shell: {
    showDataFolder: () => invoke('shell:show-data-folder'),
    showItem: (path, withinRoot) => invoke('shell:show-item', path, withinRoot),
    locateItem: (path) => invoke('shell:locate-item', path),
    openFile: (path, withinRoot) => invoke('shell:open-file', path, withinRoot),
  },
  editors: {
    list: () => invoke('editors:list'),
    open: (editorId, path) => invoke('editors:open', editorId, path),
    openDefault: (path) => invoke('editors:open-default', path),
    choose: (path) => invoke('editors:choose', path),
  },
  media: {
    copyImage: (source, options) => invoke('media:copy-image', source, options ?? null),
    saveAs: (source) => invoke('media:save-as', source),
    reveal: (url) => invoke('media:reveal', url),
    openExternal: (url) => invoke('media:open-external', url),
  },
  notifications: {
    test: () => invoke('notifications:test'),
    previewSound: (sound, scenario) =>
      invoke('notifications:preview-sound', sound, scenario ?? null),
  },
  island: {
    status: () => invoke('island:status'),
    retry: () => invoke('island:retry'),
    onChanged: onIslandChanged,
    displays: () => invoke('island:displays'),
    onDisplaysChanged: onIslandDisplaysChanged,
  },
  nativePlugins: {
    list: () => invoke('native-plugins:list'),
    install: (id, acceptRecall) => invoke('native-plugins:install', id, acceptRecall ?? null),
    uninstall: (id) => invoke('native-plugins:uninstall', id),
    setEnabled: (id, enabled, acceptRecall) =>
      invoke('native-plugins:set-enabled', id, enabled, acceptRecall ?? null),
    restart: (id) => invoke('native-plugins:restart', id),
    checkUpdates: (id) => invoke('native-plugins:check-updates', id ?? null),
    update: (id) => invoke('native-plugins:update', id),
    deferUpdate: (id, defer = true) => invoke('native-plugins:defer-update', id, defer),
    rollback: (id) => invoke('native-plugins:rollback', id),
    onChanged: onNativePluginsChanged,
  },
  computer: {
    status: () => invoke('computer:status'),
    requestPermission: (kind) => invoke('computer:request-permission', kind),
    appIcon: (path) => invoke('computer:app-icon', path),
    pickApp: () => invoke('computer:pick-app'),
  },
  fileAccess: {
    status: () => invoke('file-access:status'),
    startRecovery: (error) => invoke('file-access:start-recovery', error),
    restart: () => invoke('file-access:restart'),
    openSettings: () => invoke('file-access:open-settings'),
    startAppDrag: () => invoke('file-access:start-app-drag'),
  },
  browser: {
    show: (id, agent, readOnly = false) => invoke('browser:show', id, agent, Boolean(readOnly)),
    hide: (id) => invoke('browser:hide', id),
    close: (id) => invoke('browser:close', id),
    newTab: (id) => invoke('browser:new-tab', id),
    openTab: (id, url) => invoke('browser:open-tab', id, url),
    resend: () => invoke('browser:resend'),
    restoreTab: (id, url) => invoke('browser:restore-tab', id, url),
    selectTab: (id, tab) => invoke('browser:select-tab', id, tab),
    closeTab: (id, tab) => invoke('browser:close-tab', id, tab),
    revokeTab: (id, tab) => invoke('browser:revoke-tab', id, tab),
    setBounds: (id, bounds) => invoke('browser:bounds', id, bounds),
    setResizing: (resizing) => invoke('browser:resizing', resizing),
    navigate: (id, url) => invoke('browser:navigate', id, url),
    openLink: (id, url) => invoke('browser:open-link', id, url),
    back: (id) => invoke('browser:back', id),
    forward: (id) => invoke('browser:forward', id),
    reload: (id) => invoke('browser:reload', id),
    stop: (id) => invoke('browser:stop', id),
    openExternal: (id) => invoke('browser:open-external', id),
    setPageSize: (id, size) => invoke('browser:page-size', id, size),
    setAnnotate: (id, enabled) => invoke('browser:set-annotate', id, enabled),
    find: (id, text, options) => invoke('browser:find', id, text, options),
    stopFind: (id) => invoke('browser:stop-find', id),
    focusPage: (id) => invoke('browser:focus-page', id),
    setDevTools: (id, mode) => invoke('browser:set-devtools', id, mode),
    setDevToolsBounds: (id, bounds) => invoke('browser:devtools-bounds', id, bounds),
    consoleErrors: (id) => invoke('browser:console-errors', id),
    clearConsoleErrors: (id) => invoke('browser:clear-console-errors', id),
    freeze: (id) => invoke('browser:freeze', id),
    thaw: (id) => invoke('browser:thaw', id),
    freezeDevTools: (id) => invoke('browser:freeze-devtools', id),
    thawDevTools: (id) => invoke('browser:thaw-devtools', id),
    capture: (id) => invoke('browser:capture', id),
    takeOver: (id) => invoke('browser:take-over', id),
    handBack: (id) => invoke('browser:hand-back', id),
    releaseTakeover: (id) => invoke('browser:release-takeover', id),
    transfer: (from, to, projectPath = null) => invoke('browser:transfer', from, to, projectPath),
    answerAsk: (id, outcome) => invoke('browser:answer-ask', id, outcome),
    answerOrigin: (id, requestId, decision) =>
      invoke('browser:answer-origin', id, requestId, decision),
    answerDialog: (id, dialogId, accept, promptText = null) =>
      invoke('browser:answer-dialog', id, dialogId, accept, promptText),
    acceptCertError: (id, certErrorId) => invoke('browser:accept-cert-error', id, certErrorId),
    revokeCertException: (id, origin) => invoke('browser:revoke-cert-exception', id, origin),
    allowedSites: () => invoke('browser:allowed-sites'),
    removeAllowedSite: (projectPath, origin) =>
      invoke('browser:remove-allowed-site', projectPath, origin),
    clearData: () => invoke('browser:clear-data'),
    siteIcons: () => invoke('browser:site-icons'),
    loadSiteIcon: (url) => invoke('browser:load-site-icon', url),
    onSiteIcon,
    siteOpened: (url) => invoke('browser:site-opened', url),
    setSessions: (ids) => send('browser:sessions', ids),
    onState: onBrowserState,
    onOpened: onBrowserOpened,
    onAnnotated: onBrowserAnnotated,
    onFindResult: onBrowserFindResult,
    onConsoleErrors: onBrowserConsoleErrors,
    externalStatus: () => invoke('browser:external-status'),
    externalTest: () => invoke('browser:external-test'),
    externalDisconnect: () => invoke('browser:external-disconnect'),
    externalSessionState: (id) => invoke('browser:external-session-state', id),
    setSessionEngine: (id, engine) => invoke('browser:set-session-engine', id, engine),
    setSessionExtensionInstance: (id, instanceId) =>
      invoke('browser:set-session-extension-instance', id, instanceId),
    externalChromeTabs: (id) => invoke('browser:external-chrome-tabs', id),
    externalShareTab: (id, targetId) => invoke('browser:external-share-tab', id, targetId),
    externalRevokeTab: (id, targetId) => invoke('browser:external-revoke-tab', id, targetId),
    externalFocusTab: (targetId) => invoke('browser:external-focus-tab', targetId),
    externalCloseTab: (id, targetId) => invoke('browser:external-close-tab', id, targetId),
    externalCloseAllTabs: (id) => invoke('browser:external-close-all-tabs', id),
    externalRegisterHost: () => invoke('browser:external-register-host'),
    externalSetDefaultInstance: (instanceId) =>
      invoke('browser:external-set-default-instance', instanceId),
    externalPingInstance: (instanceId) => invoke('browser:external-ping-instance', instanceId),
    setActiveSession: (active) => send('browser:active-session', active),
    onExternalState: onBrowserExternalState,
    onExternalNotice: onBrowserExternalNotice,
    extensionUpdateStatus: () => invoke('browser:extension-update-status'),
    checkExtensionUpdates: () => invoke('browser:check-extension-updates'),
    downloadExtensionUpdate: (target) =>
      invoke('browser:download-extension-update', target ?? null),
    revealExtensionDownload: () => invoke('browser:reveal-extension-download'),
    dismissExtensionUpdate: (version) => invoke('browser:dismiss-extension-update', version),
    onExtensionUpdateChanged: onBrowserExtensionUpdateChanged,
    onOpenExtensionUpdateDialog: onBrowserOpenExtensionUpdateDialog,
  },
  signIns: {
    sources: () => invoke('sign-ins:sources'),
    sites: (choice) => invoke('sign-ins:sites', choice),
    bring: (request) => invoke('sign-ins:bring', request),
    cancel: () => invoke('sign-ins:cancel'),
    brought: () => invoke('sign-ins:brought'),
    remove: (site) => invoke('sign-ins:remove', site),
    offer: (url) => invoke('sign-ins:offer', url),
    onChanged: onSignInsChanged,
  },
  attachments: {
    pick: (kind, defaultPath) => invoke('dialog:add-attachments', kind, defaultPath),
    fromFiles,
    // Chromium's paste event can carry fewer files than were copied, so main reads them from the
    // clipboard, and only while it lists the file this paste carried.
    fromClipboard: (files) => {
      const [pasted] = filePaths(files, pathOf)
      if (!pasted) return null
      return invoke('attachments:clipboard-files', pasted).then(
        async (granted) =>
          granted ?? (await fromFiles(files)).flatMap((item) => (item ? [item] : [])),
      )
    },
  },
  updates: {
    getStatus: () => invoke('update:get-status'),
    check: () => invoke('update:check'),
    download: () => invoke('update:download'),
    cancel: () => invoke('update:cancel'),
    restart: () => invoke('update:restart'),
    runningWork: () => invoke('update:running-work'),
    restartConfirmed: () => invoke('update:restart-confirmed'),
    restartWhenIdle: () => invoke('update:restart-when-idle'),
    cancelRestartWhenIdle: () => invoke('update:cancel-restart-when-idle'),
    dismiss: () => invoke('update:dismiss'),
    skip: (version) => invoke('update:skip', version),
    releaseNotes: (version, options) => invoke('update:release-notes', version, options),
    releaseNotesRange: (version, options) => invoke('update:release-notes-range', version, options),
    releaseNotesHighlight: (version, options) =>
      invoke('update:release-notes-highlight', version, options),
    betaStatus: (revalidate) => invoke('update:beta-status', revalidate),
    betaVote: (input) => invoke('update:beta-vote', input),
    dismissBetaPrompt: () => invoke('update:dismiss-beta-prompt'),
    snoozeBetaPrompt: () => invoke('update:snooze-beta-prompt'),
    onChanged: onUpdateChanged,
    onBetaChanged,
  },
  agents: {
    request: (method, params, cause) => agents.request(method, params, cause),
    onEvent: (listener) => agents.onEvent(listener),
    onConnection: (listener) => agents.onConnection(listener),
    onSilent: onSilentHost,
    restart: () => invoke('agent-host:restart'),
  } as AgentsApi,
  providers: {
    list: () => requestHost('providers.list', undefined),
    get: (providerId) => requestHost('providers.get', { providerId }),
    presets: (options) => requestHost('providers.presets', options),
    create: (input) => requestHost('providers.create', input),
    update: (providerId, patch) => requestHost('providers.update', { providerId, patch }),
    setKey: (providerId, apiKey) => requestHost('providers.setKey', { providerId, apiKey }),
    confirmKey: (providerId, endpoints) =>
      requestHost('providers.confirmKey', { providerId, endpoints }),
    clearKey: (providerId) => requestHost('providers.clearKey', { providerId }),
    remove: (providerId) => requestHost('providers.remove', { providerId }),
    test: (input) => requestHost('providers.test', input),
    refreshBalance: (providerId) => requestHost('providers.refreshBalance', { providerId }),
    syncModels: (providerId) => requestHost('providers.syncModels', { providerId }),
    applyModelSync: (input) => requestHost('providers.applyModelSync', input),
    refreshModels: (input) => requestHost('providers.refreshModels', input),
    discover: (input) => requestHost('providers.discover', input),
    import: (input) => requestHost('providers.import', input),
    onChanged: (listener) =>
      agents.onEvent((event) => {
        if (event.type === 'providers.changed') listener()
      }),
  },
  agentProviders: {
    listAll: () => requestHost('agentProviders.listAll', undefined),
    get: (agentId) => requestHost('agentProviders.get', { agentId }),
    setSelected: (agentId, selections) =>
      requestHost('agentProviders.setSelected', { agentId, selections }),
    updateBinding: (agentId, binding) =>
      requestHost('agentProviders.updateBinding', { agentId, binding }),
    disconnect: (agentId, providerId) =>
      requestHost('agentProviders.disconnect', { agentId, providerId }),
    setDefault: (agentId, choice) => requestHost('agentProviders.setDefault', { agentId, choice }),
    setOfficialDisabled: (agentId, disabled) =>
      requestHost('agentProviders.setOfficialDisabled', { agentId, disabled }),
    discover: (agentId) => requestHost('agentProviders.discover', { agentId }),
    importDiscovered: (input) => requestHost('agentProviders.import', input),
    onChanged: (listener) =>
      agents.onEvent((event) => {
        if (event.type === 'agentProviders.changed') listener(event.agentId)
      }),
  },
  terminals: {
    request: (method, params) => terminals.request(method, params),
    notify: (method, params) => terminals.notify(method, params),
    onEvent: (listener) => terminals.onEvent(listener),
    onConnection: (listener) => terminals.onConnection(listener),
    restart: () => invoke('terminal-host:restart'),
    running: () => invoke('terminal-host:running'),
  } as TerminalsApi,
  devices: {
    request: (method, params) => devices.request(method, params),
    onEvent: (listener) => devices.onEvent(listener),
    onConnection: (listener) => devices.onConnection(listener),
    restart: () => invoke('device-host:restart'),
    onOpened: onDeviceOpened,
    saveCapture: (device, kind, data) => invoke('devices:save-capture', device, kind, data),
  } as KettuApi['devices'],
  remoteDesktop: {
    request: (method, params) => remoteDesktop.request(method, params),
    onEvent: (listener) => remoteDesktop.onEvent(listener),
    onConnection: (listener) => remoteDesktop.onConnection(listener),
    openBinaryViewer: (hostId, params) => openRemoteDesktopBinaryViewer(hostId, params),
    clipboard: ownClipboard,
  } as KettuApi['remoteDesktop'],
  screenWindows: {
    list: () => invoke('screen-windows:list'),
    onChanged: subscribe('screen-windows:changed'),
    onOpenFailed: subscribe('screen-window:open-failed'),
    onLastFrame: subscribe('screen-window:last-frame'),
    open: (handover) => send('screen-window:open', handover),
    focus: (hostId) => send('screen-window:focus', hostId),
    askBack: (hostId) => send('screen-window:ask-back', hostId),
    close: (hostId) => send('screen-window:close', hostId),
  },
  sessionWindows: {
    own: readSessionWindowArg(process.argv),
    list: () => invoke('session-windows:list'),
    onChanged: subscribe('session-windows:changed'),
    open: (target) => send('session-window:open', target),
    show: (sessionId, place) => send('session-window:show', sessionId, place ?? {}),
    close: (sessionId) => invoke('session-window:close', sessionId),
    putBack: (sessionId) => send('session-window:put-back', sessionId),
    pin: (sessionId, pinned) => send('session-window:pin', sessionId, pinned),
    archive: (subSessions) => send('session-window:archive', subSessions),
    showInMain: (view) => send('session-window:show-in-main', view),
  },
  tabWindows: {
    own: readTabWindowArg(process.argv),
    list: () => invoke('tab-windows:list'),
    onChanged: subscribe('tab-windows:changed'),
    open: (target, at) => send('tab-window:open', target, at ?? null),
    show: (key, page) => send('tab-window:show', key, page ?? null),
    onPage: subscribe('tab-window:page'),
    close: (key) => invoke('tab-window:close', key),
    putBack: (key) => send('tab-window:put-back', key),
    pin: (key, pinned) => send('tab-window:pin', key, pinned),
    showSession: () => send('tab-window:show-session'),
    compose: (content) => send('tab-window:compose', content),
    renewed: (id) => send('tab-window:renewed', id),
    split: (beside) => send('tab-window:split', beside),
    shape: (shape) => send('tab-window:shape', shape),
    outline: (look) => send('tab-window:outline', look),
  },
  caret: {
    usualBlink: () => invoke('caret:usual-blink'),
    onUsualBlinkChanged: subscribe('caret:usual-blink-changed'),
  },
  unreadFiles: {
    list: () => invoke('unread-files:list'),
    retry: () => invoke('unread-files:retry'),
    onChanged: subscribe('unread-files:changed'),
  },
  gitMenu: {
    setState: (state) => send('app:set-git-menu', state),
  },
}

contextBridge.exposeInMainWorld('kettu', api)
