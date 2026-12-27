import type {
  ExternalActiveSession,
  ExternalBrowserNotice,
  ExternalBrowserSessionState,
  ExternalBrowserStatus,
  ExternalChromeTabChoice,
  ExternalExtensionPingResult,
  SessionBrowserEngine,
} from './browser'
import type {
  BrowserExtensionDownloadTarget,
  BrowserExtensionUpdateStatus,
} from './browser-extension-updates'

export interface ExternalBrowserInvokeContract {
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
  /** Closes all agent-owned Chrome tabs for `sessionId`, leaving user-shared tabs untouched. */
  'browser:external-close-all-tabs': {
    args: [sessionId: string]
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
}

export interface ExternalBrowserApi {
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
  /** Closes all Kettu-created Chrome tabs for `sessionId`, leaving user-shared tabs untouched. */
  externalCloseAllTabs(sessionId: string): Promise<ExternalBrowserSessionState>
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
