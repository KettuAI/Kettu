// Manages external desktop Chromium sessions over both Chrome 144+ native DevToolsActivePort
// CDP and the Kettu MV3 browser extension (Native Messaging).
// Enforces automatic takeover on trusted user input, strict per-session tab isolation,
// origin approval, natural desktop sizing, orange Kettu tab groups, and idle CDP detachment.

import {
  canonicalBrowserUrl,
  idleDetachMs,
  inferExternalBrowserIdFromName,
  MAX_SESSION_TABS,
  PORT_ACCESS_DENIED,
  type BrowserCallAnswer,
  type BrowserCallResult,
  type BrowserCurrentTarget,
  type ExternalActionFeedback,
  type ExternalActiveSession,
  type ExternalBrowserSessionState,
  type ExternalBrowserStatus,
  type ExternalBrowserTabInfo,
  type ExternalBrowserTargetInfo,
  type ExternalChromeTabChoice,
  type ExternalExtensionInstance,
  type ExternalExtensionPingResult,
  type PageSize,
  type SessionBrowserEngine,
} from '@shared/browser'
import type { SurfaceControl } from '@shared/control'
import {
  detectDesktopBrowsers,
  findActivePort,
  PortProbe,
  type DiscoveredActivePort,
} from './autoconnect-port'
import { ToolFailure, type LoadOutcome } from './cdp'
import { ExtensionCdpTarget, formatExtensionTabId, parseExtensionTabId } from './extension-cdp'
import {
  ExtensionServer,
  normalizeReportedTargetId,
  type ExtensionConnection,
  type ExtensionDebuggerDetachMeta,
  type ExtensionDesktopStatePayload,
  type ExtensionDisconnectInfo,
  type ExtensionOverlayConflict,
  type ExtensionTabControlPayload,
  type ExtensionTabRecord,
  type ExtensionUserAction,
} from './extension-server'
import { ExternalCdpClient, ExternalCdpTarget, type RemoteTargetInfo } from './external-cdp'
import {
  buildExternalHeartbeatScript,
  buildExternalOverlayScript,
  buildExternalSetInjectingScript,
  EXTENSION_OVERLAY_HOST_ID,
  EXTERNAL_CONTROL_BINDING,
  EXTERNAL_ISOLATED_WORLD,
  EXTERNAL_OVERLAY_HOST_ID,
} from './external-overlay'
import {
  DIRECT_VISIBILITY_PROBE_TIMEOUT_MS,
  ExternalTabProtectionTracker,
} from './external-tab-cleanup'
import {
  adoptDirectPopupTab,
  applyCloseAllOwnedTabs,
  builtinBrowserTarget,
  classifyExtensionDebuggerDetach,
  extensionDisplayAliases,
  extensionDisplayName,
  formatBrowserTargetsText,
  isAllowedExternalUrl,
  isControllablePageUrl,
  normalizeTargetLabel,
  planEndSessionsTabs,
  probeDirectTabVisibility,
  promoteUngroupedTabToUser,
  pruneSessionTabsByLiveSet,
  removeExtensionInstanceTabs,
  removeTabFromSession,
  type AmbiguousDetachTakeover,
  type CloseTabGuard,
  type DirectOverlayWorld,
  type ExtensionDebuggerDetachDecision,
  type ExtensionKnownTab,
  type ExternalBrowserDeps,
  type ExternalSession,
  type OverlaySyncGuard,
  type PhysicalTabOwner,
  type SessionTargetTransition,
} from './external-tab-lifecycle'
import { registerNativeMessagingHosts } from './native-messaging'
export { builtinBrowserTarget, classifyExtensionDebuggerDetach, formatBrowserTargetsText }
export type { ExtensionDebuggerDetachDecision, ExternalBrowserDeps }
import { opensFreely, originOf } from './origins'
import { isAllowedNavigation, isHttp, isNeverOpened } from './policy'
import { listTabs, tabsText, type ListedTab } from './tabs'
import type { CdpTarget } from './transport'

const NAV_WAIT_MS = 25_000
/** Chrome 直连覆盖层心跳续约周期（毫秒），略小于隔离世界看门狗超时。 */
const DIRECT_OVERLAY_HEARTBEAT_MS = 2_000
/** Bounded timeout for best-effort idle overlay updates during target teardown. */
const TEARDOWN_OVERLAY_TIMEOUT_MS = 2_000
/** Single bounded retry delay when an extension overlay.update request fails transiently. */
const EXTENSION_OVERLAY_RETRY_MS = 250
/** Window within which a `tabActivated` for another tab reverts an ambiguous `canceled_by_user` detach. */
const TAB_SWITCH_DETACH_RECONCILE_MS = 250
/** Bounded timeout for probing `tabs.list` when an older extension sends raw `canceled_by_user`. */
const LEGACY_DETACH_PROBE_TIMEOUT_MS = 1_500
/** Timeout for `tabs.list` requests so wedged/half-open extension pipes do not hang for 20s. */
const EXTENSION_TABS_LIST_TIMEOUT_MS = 8_000
/** Fast liveness ping timeout after an extension request times out. */
const EXTENSION_TIMEOUT_PROBE_MS = 2_000
/** Bounded wait window for an extension to reconnect after a mid-request disconnect/eviction. */
const EXTENSION_RECONNECT_WAIT_MS = 2_500
/** Latency threshold above which manual extension pings log a diagnostic warning. */
const SLOW_EXTENSION_PING_WARN_MS = 1_000
const MOBILE_PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36'
const MOBILE_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

const EXTERNAL_UNAVAILABLE =
  'External Chrome is not connected. Open Chrome 144+, enable remote debugging at ' +
  'chrome://inspect/#remote-debugging, or switch this session back to Kettu built-in browser.'

const EXTENSION_UNAVAILABLE =
  'Kettu browser extension is not connected. Install Kettu Browser Connector in Chrome or Edge ' +
  '(or open your browser profile), or switch this session to Chrome direct / Kettu built-in browser.'

export class ExternalBrowserManager {
  // Chrome 144+ DevToolsActivePort direct-connection state.
  private client: ExternalCdpClient | null = null
  private connecting: Promise<ExternalCdpClient> | null = null
  private activePort: DiscoveredActivePort | null = null
  private browserName: string | null = null
  private browserVersion: string | null = null
  private lastError: string | null = null
  private readonly allKnownPageTargets = new Map<string, RemoteTargetInfo>()

  // Kettu MV3 Extension Native Messaging state.
  private readonly extensionServer: ExtensionServer
  private readonly extTargets = new Map<string, ExtensionCdpTarget>()
  private readonly extKnownTabs = new Map<string, ExtensionKnownTab>()
  /** Bidirectional mapping between extension tab IDs (ext:<instanceId>:<tabId>) and CDP targetIds. */
  private readonly extToCdpTargetId = new Map<string, string>()
  private readonly cdpToExtTabIds = new Map<string, Set<string>>()
  /** Authoritative active controller keyed by canonical physical tab ID (CDP targetId when mapped). */
  private readonly physicalTabOwners = new Map<string, PhysicalTabOwner>()
  private nativeHostRegistered = false
  private nativeHostBrowsers: string[] = []
  private nativeHostPath: string | null = null
  private activeExtensionSessionId: string | null = null
  /** 渲染进程同步的当前聚焦会话摘要；用于让扩展一键共享精准绑定当前对话。 */
  private focusedSession: ExternalActiveSession | null = null
  /** 标记是否已收到过渲染进程的聚焦会话同步（区分真机无会话页与无头单测）。 */
  private hasFocusedSessionSync = false
  /** 无聚焦普通会话时暂存的待绑定共享标签（格式 ext:<instanceId>:<tabId>），打开/新建普通会话后自动认领。 */
  private pendingSharedTabs: string[] = []
  /** 进行中的待绑定标签认领 Promise，避免 setActiveSession 与 BrowserTools.call 并发重复认领。 */
  private pendingClaimPromise: Promise<void> | null = null
  /** 递增操作反馈序号与最近一次反馈，用于向扩展弹窗实时回传成功或拒绝原因。 */
  private actionFeedbackSeq = 0
  private actionFeedback: ExternalActionFeedback | null = null

  // Shared per-session state.
  private readonly sessions = new Map<string, ExternalSession>()
  /** Owned tabs retained after `setSessions()` drops a session until `endSessions()` closes them. */
  private readonly pendingEndedOwnedTabs = new Map<string, Set<string>>()
  private readonly sessionModes = new Map<string, SessionBrowserEngine>()
  private readonly isolatedSessions = new Set<string>()
  private isolationCheck: ((sessionId: string) => boolean) | null = null
  private readonly targetCleanups = new Map<string, () => void>()
  /** Monotonic generation counter guarding async attaches, overlay syncs, and callbacks. */
  private nextGeneration = 1
  private readonly targetGenerations = new Map<string, number>()
  private readonly pendingDetaches = new Map<string, Promise<void>>()
  private readonly pendingOriginChecks = new Map<string, Promise<'allow' | 'deny' | 'timeout'>>()
  private readonly unapprovedOverlayTabs = new Set<string>()
  /** Extension tabs that may currently have a non-idle overlay mounted in the browser. */
  private readonly extensionOverlayTabs = new Set<string>()
  /** Extension tabs whose overlay was active before a disconnect and must be cleared on reconnect. */
  private readonly staleExtensionOverlayTabs = new Set<string>()
  /** Extension tabs whose last overlay.update RPC failed and need resync on timer or tabUpdated. */
  private readonly pendingExtensionOverlayResyncs = new Set<string>()
  /** Bounded single-shot retry timers for failed extension overlay.update requests. */
  private readonly extensionOverlayRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Monotonic per-tab sequence numbers preventing late overlay.update settlements from clobbering newer state. */
  private readonly extensionOverlaySeq = new Map<string, number>()
  /** Recent foreground `canceled_by_user` takeovers eligible for instant reversal if a tab-switch activation arrives right after. */
  private readonly recentCanceledByUserTakeovers = new Map<string, AmbiguousDetachTakeover>()
  private lastDefaultEngine: SessionBrowserEngine
  /** Chrome 144+ direct-mode isolated world ID and generation per target. */
  private readonly directOverlayWorlds = new Map<string, DirectOverlayWorld>()
  private directHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  private readonly tabProtection: ExternalTabProtectionTracker
  /** Waiters notified when an extension instance reconnects within a short recovery window. */
  private readonly extensionReconnectWaiters = new Set<{
    instanceId: string | null
    resolve(conn: ExtensionConnection | null): void
    timer: ReturnType<typeof setTimeout>
  }>()

  constructor(private readonly deps: ExternalBrowserDeps) {
    this.lastDefaultEngine = this.defaultEngine()
    this.tabProtection = new ExternalTabProtectionTracker({
      getClient: () => this.client,
      getExtensionServer: () => this.extensionServer,
      getSessions: () => this.sessions,
      getExtKnownTabs: () => this.extKnownTabs,
      getPendingSharedTabs: () => this.pendingSharedTabs,
      getPendingDetach: (id) => this.pendingDetaches.get(id),
      hasLiveTargetCleanup: (id) => this.targetCleanups.has(id),
      directTargetInfo: (id) => this.directTargetInfo(id),
      equivalentTabIds: (id) => this.equivalentTabIds(id),
      isAutoCloseEnabled: () => this.deps.settings().browser.autoCloseTabs !== false,
      control: (sid) => this.deps.control(sid),
      isTabReferencedAnywhere: (id, exclude) => this.isTabReferencedAnywhere(id, exclude),
      isTabActivelyReferenced: (id) => this.isTabActivelyReferenced(id),
      refreshExtensionTabs: (conn) => this.refreshExtensionTabs(conn),
      onRemovedOwnedTab: (id) => this.recentCanceledByUserTakeovers.delete(id),
      setAgentTab: (session, next) => this.setAgentTab(session, next),
      clearIdleTimer: (sid) => this.clearIdleTimer(sid),
      detachTargetClean: (id) => this.detachTargetClean(id),
      detachAndCloseTab: (id, guard) => this.detachAndCloseTab(id, guard),
      onTurnEndChanged: (sid) => {
        this.syncDirectHeartbeatTimer()
        this.emitSession(sid)
        this.syncExtensionStates()
      },
      log: (level, message) => this.deps.log(level, message),
      teardownTimeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
    })
    this.extensionServer = new ExtensionServer({
      appVersion: deps.appVersion ?? '0.0.0',
      ...deps.extensionServerOptions,
      events: {
        onConnect: (conn, reconnectGapMs) => this.handleExtensionConnect(conn, reconnectGapMs),
        onDisconnect: (conn, info) => this.handleExtensionDisconnect(conn, info),
        onCdpEvent: (conn, tabId, method, params) =>
          this.handleExtensionCdpEvent(conn, tabId, method, params),
        onDebuggerDetached: (conn, tabId, reason, meta) =>
          this.handleExtensionDebuggerDetached(conn, tabId, reason, meta),
        onTabUpdated: (conn, tab) => this.handleExtensionTabUpdated(conn, tab),
        onTabActivated: (conn, tabId, windowId) =>
          this.handleExtensionTabActivated(conn, tabId, windowId),
        onTabRemoved: (conn, tabId) => this.handleExtensionTabRemoved(conn, tabId),
        onUserInteract: () => this.handleExtensionUserInteract(),
        onUserAction: (conn, action, data) => this.handleExtensionUserAction(conn, action, data),
        onOverlayConflict: (conn, conflict) => this.handleExtensionOverlayConflict(conn, conflict),
        initialState: (conn) => this.buildExtensionDesktopState(conn),
        log: (level, message, data) =>
          deps.log(level, data ? `${message} ${JSON.stringify(data)}` : message),
      },
    })
  }

  /** Exposes the underlying ExtensionServer for tests and diagnostics. */
  getExtensionServer(): ExtensionServer {
    return this.extensionServer
  }

  /** Synchronously lists currently connected browser extension instances without disk probes. */
  listExtensionInstances(): ExternalExtensionInstance[] {
    const defaultId = this.extensionServer.getDefaultInstanceId()
    return this.extensionServer.listConnections().map((conn) => {
      let activeTabs = 0
      for (const target of this.extTargets.values()) {
        if (target.instanceId === conn.instanceId && target.isAttached()) activeTabs += 1
      }
      if (activeTabs === 0) {
        for (const tab of this.extKnownTabs.values()) {
          if (tab.instanceId === conn.instanceId && tab.inKettuGroup) activeTabs += 1
        }
      }
      return {
        instanceId: conn.instanceId,
        profileName: conn.profileName,
        browserId: conn.browserId,
        browserName: conn.browserName,
        browserVersion: conn.browserVersion,
        extensionVersion: conn.extensionVersion,
        extensionId: conn.extensionId,
        activeTabs,
        isDefault: conn.instanceId === defaultId,
      }
    })
  }

  /** Pushes fresh desktop state (including `extensionUpdate`) to all connected extensions. */
  notifyExtensionUpdateChanged(): void {
    this.syncExtensionStates()
  }

  /** Starts the local Native Messaging IPC server and registers browser manifests asynchronously. */
  async startExtensionHost(): Promise<void> {
    try {
      await this.extensionServer.start()
      this.deps.log(
        'info',
        `Extension Native Messaging server listening on ${this.extensionServer.ipcPath}`,
      )
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not start extension IPC server: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    await this.registerNativeHostInternal().catch((error) => {
      this.deps.log(
        'warn',
        `Could not register Native Messaging host: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }

  /** Syncs the native host binary and writes Chrome/Edge/Brave/Arc Native Messaging manifests. */
  async registerNativeHost(): Promise<ExternalBrowserStatus> {
    await this.registerNativeHostInternal()
    return this.status()
  }

  /** Selects which connected extension profile is the default external target. */
  async setDefaultExtensionInstance(instanceId: string): Promise<ExternalBrowserStatus> {
    this.extensionServer.setDefaultInstanceId(instanceId)
    this.emitAllSessions()
    this.syncExtensionStates()
    return this.status()
  }

  /** Measures round-trip ping latency to a connected browser extension profile. */
  async pingExtensionInstance(instanceId: string): Promise<ExternalExtensionPingResult> {
    const conn = this.extensionServer.getConnection(instanceId)
    if (!conn) {
      return { ok: false, error: 'Extension profile is not connected' }
    }
    try {
      const latencyMs = await conn.ping(this.deps.extensionPingTimeoutMs)
      if (latencyMs >= SLOW_EXTENSION_PING_WARN_MS) {
        this.deps.log(
          'warn',
          `Slow extension ping: ${conn.browserName} · ${conn.profileName} (${latencyMs}ms, pid=${conn.hostPid ?? 'unknown'})`,
        )
      }
      return { ok: true, latencyMs }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Evict a wedged/half-open connection when a loopback ping times out so Settings updates
      // immediately and the native host exits for fast extension reconnect.
      if (conn.alive && /timed out/i.test(message)) {
        this.extensionServer.evictConnection(conn, 'Extension ping timed out', {
          initiator: 'desktop',
          reason: 'manual_ping_timeout',
          exitCode: null,
        })
      }
      return { ok: false, error: message }
    }
  }

  /** Probes connected browser extensions immediately after system resume or a clock jump. */
  probeExtensionsOnResume(): void {
    this.extensionServer.probeAllConnectionsNow()
  }

  /** 同步渲染进程当前聚焦的会话摘要；若存在暂存共享标签且新焦点为普通会话，立即自动认领。 */
  setActiveSession(active: ExternalActiveSession | null): void {
    this.hasFocusedSessionSync = true
    const prev = this.focusedSession
    const unchanged =
      prev?.sessionId === active?.sessionId &&
      prev?.title === active?.title &&
      prev?.agentName === active?.agentName &&
      prev?.readOnly === active?.readOnly
    this.focusedSession = active
    if (
      active &&
      !this.isIsolated(active.sessionId, active.readOnly) &&
      this.pendingSharedTabs.length > 0
    ) {
      void this.claimPendingSharedTabs(active.sessionId)
      return
    }
    if (!unchanged) {
      this.syncExtensionStates()
    }
  }

  /** 判断当前是否存在等待绑定到下一个普通会话的暂存共享标签。 */
  hasPendingSharedTabs(): boolean {
    return this.pendingSharedTabs.length > 0 || this.pendingClaimPromise !== null
  }

  /** 将暂存的扩展共享标签认领并绑定到指定普通会话，同时切换该会话至桌面扩展引擎。 */
  async claimPendingSharedTabs(sessionId: string): Promise<void> {
    if (this.isIsolated(sessionId)) return
    if (this.pendingClaimPromise) {
      await this.pendingClaimPromise
      if (this.pendingSharedTabs.length === 0) return
    }
    if (this.pendingSharedTabs.length === 0) return
    const toClaim = this.pendingSharedTabs.splice(0, this.pendingSharedTabs.length)
    const run = (async () => {
      let claimedCount = 0
      let lastTitle = ''
      for (const extId of toClaim) {
        try {
          await this.shareTab(sessionId, extId, { makeActive: true })
          const info = this.extKnownTabs.get(extId)
          lastTitle = info?.title || info?.url || lastTitle
          claimedCount += 1
        } catch (err) {
          this.deps.log(
            'warn',
            `Claim pending shared tab failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      if (claimedCount > 0) {
        this.setActionFeedback('ok', 'shared', '')
        this.deps.onExternalNotice?.({
          kind: 'shared',
          sessionId,
          tabTitle: lastTitle,
        })
      }
      this.syncExtensionStates()
    })()
    this.pendingClaimPromise = run
    try {
      await run
    } finally {
      if (this.pendingClaimPromise === run) {
        this.pendingClaimPromise = null
      }
    }
  }

  /**
   * Synchronizes sessions and connected extensions when browser settings change, including
   * migrating sessions that inherit `defaultEngine()` off stale external targets.
   */
  settingsChanged(): void {
    const previousDefault = this.lastDefaultEngine
    const nextDefault = this.defaultEngine()
    this.lastDefaultEngine = nextDefault

    for (const session of this.sessions.values()) {
      if (this.sessionModes.has(session.sessionId)) continue
      if (this.isIsolated(session.sessionId)) continue
      if (
        previousDefault !== nextDefault ||
        this.hasIncompatibleTabsForEngine(session, nextDefault)
      ) {
        void this.transitionSessionTarget(session.sessionId, {
          engine: nextDefault,
          persistMode: false,
          emit: false,
          previousEngine: previousDefault,
        })
      }
    }

    this.syncDirectHeartbeatTimer()
    this.emitAllSessions()
    this.syncExtensionStates()
  }

  /** 返回全局默认浏览器引擎配置。 */
  defaultEngine(): SessionBrowserEngine {
    const configured = this.deps.settings().browser.defaultEngine
    if (configured === 'extension') return 'extension'
    if (configured === 'autoconnect') return 'autoconnect'
    return 'builtin'
  }

  /** Registers an external isolation predicate (for example from BrowserTools / BrowserViews). */
  setIsolationCheck(check: (sessionId: string) => boolean): void {
    this.isolationCheck = check
  }

  /** Marks `sessionId` as an isolated Bot work session permanently locked to built-in browser. */
  markIsolated(sessionId: string): void {
    if (this.isolatedSessions.has(sessionId)) return
    const previousEngine = this.engineOf(sessionId)
    const hadMode = this.sessionModes.delete(sessionId)
    const wasActiveExt = this.activeExtensionSessionId === sessionId
    this.isolatedSessions.add(sessionId)
    if (this.sessions.has(sessionId) || hadMode || wasActiveExt) {
      void this.transitionSessionTarget(sessionId, {
        engine: 'builtin',
        persistMode: false,
        emit: true,
        previousEngine,
      })
    }
  }

  /** True when `sessionId` is restricted to Kettu built-in browser and cannot use external browsers. */
  isIsolated(sessionId: string, explicitIsolated = false): boolean {
    return (
      explicitIsolated ||
      this.isolatedSessions.has(sessionId) ||
      this.deps.isIsolated?.(sessionId) === true ||
      this.isolationCheck?.(sessionId) === true ||
      (this.focusedSession?.sessionId === sessionId && this.focusedSession.readOnly)
    )
  }

  private assertNotIsolated(sessionId: string): void {
    if (!this.isIsolated(sessionId)) return
    throw new ToolFailure(
      'not_allowed',
      'Isolated Bot sessions cannot control your desktop browser. Use Kettu built-in browser instead.',
    )
  }

  /** Resolves the active browser engine for `sessionId` (isolation first, then override, then default). */
  engineOf(sessionId: string, options?: { isolated?: boolean }): SessionBrowserEngine {
    if (this.isIsolated(sessionId, options?.isolated === true)) return 'builtin'
    const explicit = this.sessionModes.get(sessionId)
    if (explicit) return explicit
    return this.defaultEngine()
  }

  /** 记录本会话已获准切换使用的外部浏览器目标 ID。 */
  allowTarget(sessionId: string, targetId: string): void {
    if (this.isIsolated(sessionId)) return
    this.ensureSession(sessionId).allowedTargets.add(targetId)
  }

  /**
   * 供 `browser_targets` 调用：返回当前会话生效引擎、绑定目标、隔离限制状态，
   * 以及全部已连接外部浏览器 Profile / 目标的真实运行态列表。
   */
  async inspectTargets(
    sessionId: string,
    options: { isolated: boolean; builtinOnline: boolean },
  ): Promise<BrowserCallResult> {
    if (options.isolated) this.markIsolated(sessionId)
    const isolated = this.isIsolated(sessionId, options.isolated)
    const defaultEngine = this.defaultEngine()
    const engine = this.engineOf(sessionId, { isolated })
    if (isolated) {
      const currentTarget = builtinBrowserTarget(options.builtinOnline)
      const value = {
        engine,
        defaultEngine,
        isolated: true,
        currentTarget,
        targets: [] as ExternalBrowserTargetInfo[],
      }
      return {
        text: formatBrowserTargetsText(value),
        value,
      }
    }

    const session = this.sessions.get(sessionId)
    const defaultInstanceId = this.extensionServer.getDefaultInstanceId()
    const autoConnected = this.client?.isConnected() ?? false
    const discovered = autoConnected ? this.activePort : await this.discoverPort().catch(() => null)
    const hasAutoConnect = autoConnected || discovered !== null
    const defaultIsAutoConnect = defaultEngine === 'autoconnect' && hasAutoConnect

    let currentTarget: BrowserCurrentTarget
    let currentExternalId: string | null = null

    if (engine === 'builtin') {
      currentTarget = builtinBrowserTarget(options.builtinOnline)
    } else if (engine === 'extension') {
      const conn = this.extensionServer.getConnection(session?.extensionInstanceId)
      if (conn && conn.alive) {
        currentExternalId = conn.instanceId
        currentTarget = {
          id: conn.instanceId,
          engine: 'extension',
          name: extensionDisplayName(conn),
          profileName: conn.profileName,
          browserId: conn.browserId ?? inferExternalBrowserIdFromName(conn.browserName),
          browserName: conn.browserName,
          mode: 'extension',
          online: true,
        }
      } else {
        currentTarget = {
          id: null,
          engine: 'extension',
          name: 'Desktop browser extension (disconnected)',
          profileName: null,
          browserId: null,
          browserName: null,
          mode: 'extension',
          online: false,
        }
      }
    } else {
      const autoName = this.browserName ?? discovered?.browserName ?? 'Google Chrome'
      currentExternalId = hasAutoConnect ? 'autoconnect' : null
      currentTarget = {
        id: 'autoconnect',
        engine: 'autoconnect',
        name: autoName,
        profileName: null,
        browserId:
          this.activePort?.browserId ??
          discovered?.browserId ??
          inferExternalBrowserIdFromName(autoName),
        browserName: autoName,
        mode: 'autoconnect',
        online: autoConnected,
      }
    }

    const targets: ExternalBrowserTargetInfo[] = this.extensionServer
      .listConnections()
      .map((conn) => ({
        id: conn.instanceId,
        name: extensionDisplayName(conn),
        profileName: conn.profileName,
        browserId: conn.browserId ?? inferExternalBrowserIdFromName(conn.browserName),
        browserName: conn.browserName,
        browserVersion: conn.browserVersion || null,
        mode: 'extension',
        extensionVersion: conn.extensionVersion || null,
        online: conn.alive,
        isDefault: !defaultIsAutoConnect && conn.instanceId === defaultInstanceId,
        activeTabs: this.extensionActiveTabsCount(conn.instanceId),
        current: engine === 'extension' && currentExternalId === conn.instanceId,
      }))

    if (hasAutoConnect) {
      const autoName = this.browserName ?? discovered?.browserName ?? 'Google Chrome'
      targets.push({
        id: 'autoconnect',
        name: autoName,
        profileName: null,
        browserId:
          this.activePort?.browserId ??
          discovered?.browserId ??
          inferExternalBrowserIdFromName(autoName),
        browserName: autoName,
        browserVersion: this.browserVersion || null,
        mode: 'autoconnect',
        extensionVersion: null,
        online: autoConnected,
        isDefault: defaultIsAutoConnect,
        activeTabs: this.directActiveTabsCount(),
        current: engine === 'autoconnect',
      })
    }

    const value = {
      engine,
      defaultEngine,
      isolated: false,
      currentTarget,
      targets,
    }
    return {
      text: formatBrowserTargetsText(value),
      value,
    }
  }

  /**
   * 供 `browser_select_target` 调用：按 targetId / Profile 名 / 显示名 / builtin / default / autoconnect
   * 切换当前会话绑定的浏览器目标，执行隔离 Bot 硬拦截与首次跨 Profile 安全审批门禁。
   */
  async selectTarget(
    sessionId: string,
    rawTarget: string,
    options: { isolated: boolean; builtinOnline: boolean; allowTarget?: string },
  ): Promise<BrowserCallAnswer> {
    const query = rawTarget.trim()
    const lower = query.toLowerCase()
    if (options.isolated) this.markIsolated(sessionId)

    // 隔离 Bot 工作会话强制锁定内置浏览器，禁止切换至任何外部桌面浏览器目标。
    if (this.isIsolated(sessionId, options.isolated)) {
      if (lower === 'builtin') {
        const currentTarget = builtinBrowserTarget(options.builtinOnline)
        return {
          result: {
            text: 'This isolated Bot work session is already locked to Kettu built-in browser.',
            value: {
              switched: false,
              engine: 'builtin',
              isolated: true,
              currentTarget,
            },
          },
        }
      }
      return {
        error: {
          code: 'not_allowed',
          message:
            'Isolated Bot work sessions are restricted to Kettu built-in browser and cannot switch to an external desktop browser.',
        },
      }
    }

    // 切回内置浏览器无需额外审批。
    if (lower === 'builtin') {
      const prevEngine = this.engineOf(sessionId)
      const currentTarget = builtinBrowserTarget(options.builtinOnline)
      if (prevEngine === 'builtin') {
        return {
          result: {
            text: 'This session is already bound to Kettu built-in browser.',
            value: {
              switched: false,
              engine: 'builtin',
              isolated: false,
              currentTarget,
            },
          },
        }
      }
      await this.transitionSessionTarget(sessionId, {
        engine: 'builtin',
        persistMode: true,
        emit: true,
      }).teardown
      return {
        result: {
          text: 'Switched this session to Kettu built-in browser. Subsequent browser_* calls will use the built-in browser.',
          value: {
            switched: true,
            engine: 'builtin',
            isolated: false,
            currentTarget,
          },
        },
      }
    }

    const resolved = await this.resolveExternalTargetQuery(query)
    if ('error' in resolved) {
      return { error: resolved.error }
    }

    const targetId = resolved.kind === 'extension' ? resolved.conn.instanceId : 'autoconnect'
    const targetName =
      resolved.kind === 'extension' ? extensionDisplayName(resolved.conn) : resolved.name

    const prevEngine = this.engineOf(sessionId)
    const prevSession = this.sessions.get(sessionId)
    const prevExternalId =
      prevEngine === 'extension'
        ? (this.extensionServer.getConnection(prevSession?.extensionInstanceId)?.instanceId ?? null)
        : prevEngine === 'autoconnect' && this.client?.isConnected()
          ? 'autoconnect'
          : null

    // 幂等检测：已经绑定且在线的同一目标直接返回，无需重复弹窗审批。
    if (
      resolved.kind === 'extension' &&
      prevEngine === 'extension' &&
      prevExternalId === targetId
    ) {
      const session = this.ensureSession(sessionId)
      session.extensionInstanceId = resolved.conn.instanceId
      session.allowedTargets.add(targetId)
      const currentTarget: BrowserCurrentTarget = {
        id: resolved.conn.instanceId,
        engine: 'extension',
        name: targetName,
        profileName: resolved.conn.profileName,
        browserId:
          resolved.conn.browserId ?? inferExternalBrowserIdFromName(resolved.conn.browserName),
        browserName: resolved.conn.browserName,
        mode: 'extension',
        online: true,
      }
      return {
        result: {
          text: `This session is already bound to ${targetName} (id: ${targetId}).`,
          value: {
            switched: false,
            engine: 'extension',
            isolated: false,
            currentTarget,
          },
        },
      }
    }
    if (
      resolved.kind === 'autoconnect' &&
      prevEngine === 'autoconnect' &&
      this.client?.isConnected()
    ) {
      this.ensureSession(sessionId).allowedTargets.add('autoconnect')
      const autoName = this.browserName ?? resolved.name
      const currentTarget: BrowserCurrentTarget = {
        id: 'autoconnect',
        engine: 'autoconnect',
        name: autoName,
        profileName: null,
        browserId: this.activePort?.browserId ?? inferExternalBrowserIdFromName(autoName),
        browserName: autoName,
        mode: 'autoconnect',
        online: true,
      }
      return {
        result: {
          text: `This session is already bound to ${autoName} (Chrome direct).`,
          value: {
            switched: false,
            engine: 'autoconnect',
            isolated: false,
            currentTarget,
          },
        },
      }
    }

    // 审批门禁：本会话首次跨 Profile / 首次切至该外部浏览器目标时要求用户确认。
    if (options.allowTarget === targetId) {
      this.allowTarget(sessionId, targetId)
    }
    const alreadyAllowed = this.sessions.get(sessionId)?.allowedTargets.has(targetId) === true
    if (!alreadyAllowed) {
      return {
        error: {
          code: 'needs_allow',
          message: `Switching this session to external browser target "${targetName}" requires the user's confirmation.`,
          target: { id: targetId, name: targetName },
        },
      }
    }

    const session = this.ensureSession(sessionId)
    if (prevExternalId) session.allowedTargets.add(prevExternalId)
    session.allowedTargets.add(targetId)

    if (resolved.kind === 'extension') {
      const conn = resolved.conn
      if (!conn.alive) {
        return {
          error: {
            code: 'unavailable',
            message: `Browser target "${targetName}" went offline before switching. Call browser_targets to inspect connected profiles.`,
          },
        }
      }
      await this.transitionSessionTarget(sessionId, {
        engine: 'extension',
        extensionInstanceId: conn.instanceId,
        persistMode: true,
        emit: true,
      }).teardown
      const currentTarget: BrowserCurrentTarget = {
        id: conn.instanceId,
        engine: 'extension',
        name: targetName,
        profileName: conn.profileName,
        browserId: conn.browserId ?? inferExternalBrowserIdFromName(conn.browserName),
        browserName: conn.browserName,
        mode: 'extension',
        online: true,
      }
      return {
        result: {
          text: `Switched this session's browser target to ${targetName} (extension, id: ${conn.instanceId}). Subsequent browser_* calls will operate this profile.`,
          value: {
            switched: true,
            engine: 'extension',
            isolated: false,
            currentTarget,
          },
        },
      }
    }

    // 切换到 Chrome 144+ 直连（先确保连接成功，避免切换到离线目标）。
    try {
      await this.ensureConnected()
    } catch (caught) {
      if (caught instanceof ToolFailure) {
        return { error: { code: caught.code, message: caught.message } }
      }
      return {
        error: {
          code: 'unavailable',
          message: caught instanceof Error ? caught.message : String(caught),
        },
      }
    }
    await this.transitionSessionTarget(sessionId, {
      engine: 'autoconnect',
      persistMode: true,
      emit: true,
    }).teardown
    const autoName = this.browserName ?? resolved.name
    const currentTarget: BrowserCurrentTarget = {
      id: 'autoconnect',
      engine: 'autoconnect',
      name: autoName,
      profileName: null,
      browserId: this.activePort?.browserId ?? inferExternalBrowserIdFromName(autoName),
      browserName: autoName,
      mode: 'autoconnect',
      online: true,
    }
    return {
      result: {
        text: `Switched this session's browser target to ${autoName} (Chrome direct). Subsequent browser_* calls will operate this browser.`,
        value: {
          switched: true,
          engine: 'autoconnect',
          isolated: false,
          currentTarget,
        },
      },
    }
  }

  /** Switches a session between Kettu built-in, Kettu extension, and Chrome 144+ direct. */
  setSessionEngine(sessionId: string, engine: SessionBrowserEngine): ExternalBrowserSessionState {
    if (this.isIsolated(sessionId) && engine !== 'builtin') {
      throw new Error('Isolated Bot sessions must use Kettu built-in browser')
    }
    return this.transitionSessionTarget(sessionId, {
      engine,
      persistMode: true,
      emit: true,
    }).state
  }

  /** Switches a session directly to a specific connected browser extension profile (user-initiated). */
  setSessionExtensionInstance(sessionId: string, instanceId: string): ExternalBrowserSessionState {
    if (this.isIsolated(sessionId)) {
      throw new Error('Isolated Bot sessions must use Kettu built-in browser')
    }
    const conn = this.extensionServer.getConnection(instanceId)
    if (!conn || !conn.alive) {
      throw new Error('Selected browser extension profile is not connected')
    }
    const session = this.ensureSession(sessionId)
    // User explicitly picked this profile in the UI, so subsequent agent calls in this session
    // do not prompt again for cross-profile access to this same target.
    session.allowedTargets.add(conn.instanceId)
    return this.transitionSessionTarget(sessionId, {
      engine: 'extension',
      extensionInstanceId: conn.instanceId,
      persistMode: true,
      emit: true,
    }).state
  }

  /** Probes installed Chromium browsers, Chrome 144+ port readiness, and connected extensions. */
  async status(): Promise<ExternalBrowserStatus> {
    const probe = new PortProbe()
    const [detectedBrowsers, discovered] = await Promise.all([
      detectDesktopBrowsers(this.deps.env),
      this.discoverPort().catch(probe.failed),
    ])
    const autoConnected = this.client?.isConnected() ?? false
    if (
      !autoConnected &&
      this.lastError !== probe.error &&
      (probe.error !== null ||
        this.lastError === PORT_ACCESS_DENIED ||
        (discovered !== null && this.lastError === EXTERNAL_UNAVAILABLE) ||
        (discovered === null && this.lastError !== EXTERNAL_UNAVAILABLE))
    ) {
      this.lastError = probe.error
      this.emitAllSessions()
    }
    const extensionInstances = this.listExtensionInstances()

    return {
      connected: autoConnected,
      browserName: autoConnected ? this.browserName : (discovered?.browserName ?? null),
      browserVersion: autoConnected ? this.browserVersion : null,
      port: autoConnected ? (this.activePort?.port ?? null) : (discovered?.port ?? null),
      portPath: autoConnected
        ? (this.activePort?.portPath ?? null)
        : (discovered?.portPath ?? null),
      error: autoConnected ? null : this.lastError,
      detectedBrowsers,
      extensionConnected: extensionInstances.length > 0,
      extensionInstances,
      nativeHostRegistered: this.nativeHostRegistered,
      nativeHostBrowsers: [...this.nativeHostBrowsers],
      nativeHostPath: this.nativeHostPath,
      ipcPath: this.extensionServer.ipcPath,
    }
  }

  /** Actively connects to Chrome 144+ DevToolsActivePort (triggers Chrome's Allow dialog if new). */
  async testConnection(): Promise<ExternalBrowserStatus> {
    try {
      await this.ensureConnected()
      this.lastError = null
      this.emitAllSessions()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.emitAllSessions()
    }
    return this.status()
  }

  /** Cleanly disconnects external CDP connections and stops the extension server on shutdown. */
  disconnect(): void {
    this.stopDirectHeartbeatTimer()
    for (const session of this.sessions.values()) {
      this.clearIdleTimer(session.sessionId)
      this.bumpSessionGeneration(session)
      session.pendingTeardown = null
    }
    const allTargetIds = new Set<string>([
      ...this.targetCleanups.keys(),
      ...this.directOverlayWorlds.keys(),
      ...this.extTargets.keys(),
      ...this.allKnownPageTargets.keys(),
    ])
    for (const id of allTargetIds) {
      this.bumpTargetGeneration(id)
    }
    for (const cleanup of this.targetCleanups.values()) cleanup()
    this.targetCleanups.clear()
    this.directOverlayWorlds.clear()
    for (const timer of this.extensionOverlayRetryTimers.values()) clearTimeout(timer)
    this.extensionOverlayRetryTimers.clear()
    this.pendingExtensionOverlayResyncs.clear()
    this.extensionOverlayTabs.clear()
    this.staleExtensionOverlayTabs.clear()
    this.extensionOverlaySeq.clear()
    this.recentCanceledByUserTakeovers.clear()
    for (const target of this.extTargets.values()) {
      if (!target.isDestroyed()) {
        const conn = this.extensionServer.getConnection(target.instanceId)
        if (conn?.alive) {
          void conn
            .request(
              'overlay.update',
              {
                tabId: target.tabId,
                kind: 'idle',
                agentName: '',
                reason: null,
                locale: this.overlayLocale(),
              },
              TEARDOWN_OVERLAY_TIMEOUT_MS,
            )
            .catch(() => {})
        }
      }
      void target.detach()
      target.markDestroyed()
    }
    this.extTargets.clear()
    this.extToCdpTargetId.clear()
    this.cdpToExtTabIds.clear()
    this.physicalTabOwners.clear()
    this.tabProtection.clearAll()
    this.pendingEndedOwnedTabs.clear()
    this.client?.close()
    this.client = null
    this.activePort = null
    this.browserVersion = null
    this.lastError = null
    this.pendingSharedTabs = []
    this.emitAllSessions()
  }

  /** Closes the Native Messaging IPC server during app shutdown. */
  async shutdown(): Promise<void> {
    for (const waiter of this.extensionReconnectWaiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
    }
    this.extensionReconnectWaiters.clear()
    await this.closeTemporaryTabsOnShutdown()
    this.disconnect()
    await this.extensionServer.close()
  }

  isConnected(): boolean {
    return (
      (this.client?.isConnected() ?? false) || this.extensionServer.listConnections().length > 0
    )
  }

  /** Current agent tab id in external browser for `sessionId`, or null. */
  agentTab(sessionId: string): string | null {
    if (this.isIsolated(sessionId)) return null
    return this.sessions.get(sessionId)?.agentTab ?? null
  }

  /** Returns the attached `CdpTarget` for an external tab (AutoConnect or Extension), or null. */
  tabTarget(tabId: string): CdpTarget | null {
    const ext = this.extTargets.get(tabId)
    if (ext && !ext.isDestroyed() && ext.isAttached()) return ext
    return this.client?.attachedTarget(tabId) ?? null
  }

  /** Returns the mapped CDP targetId for an extension tab ID, or null when unmapped (e.g. 0.1.3). */
  resolvedCdpTargetId(tabId: string): string | null {
    if (parseExtensionTabId(tabId) === null) return null
    return this.extToCdpTargetId.get(tabId) ?? null
  }

  /** Ensures the session's agent tab is attached before a CDP tool call runs. */
  async readyAgentTab(sessionId: string): Promise<void> {
    this.assertNotIsolated(sessionId)
    this.clearIdleTimer(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) session.activitySeq += 1
    const tabId = this.agentTab(sessionId)
    if (!tabId) return
    await this.ensureAttached(sessionId, tabId)
  }

  /**
   * Verifies that the active external tab's current top-level URL/origin is allowed for `sessionId`.
   * Rejects disallowed schemes (`chrome://`, `file://`, `chrome-extension://`, etc.) and enforces
   * `checkOrigin()` under `strictOrigins` before or after page-reading/interacting CDP actions.
   */
  async verifyActiveTabOrigin(
    sessionId: string,
    approvedOrigin?: string | null,
  ): Promise<string | null> {
    const tabId = this.agentTab(sessionId)
    if (!tabId) return null
    const target = this.tabTarget(tabId)
    return this.verifyTargetOrigin(sessionId, tabId, target, undefined, approvedOrigin)
  }

  private knownTabUrl(tabId: string): string {
    if (parseExtensionTabId(tabId) !== null) {
      return this.extKnownTabs.get(tabId)?.url ?? ''
    }
    return this.directTargetInfo(tabId)?.url ?? ''
  }

  private urlNeedsOriginApproval(sessionId: string, url: string): boolean {
    if (url === 'about:blank' || opensFreely(url)) return false
    if (!url || !isAllowedExternalUrl(url)) return true
    if (this.deps.needsOriginApproval) {
      return this.deps.needsOriginApproval(sessionId, url)
    }
    const origin = originOf(url)
    if (origin === null) return true
    return !this.sessions.get(sessionId)?.approvedOrigins.has(origin)
  }

  private async checkOriginDeduped(
    sessionId: string,
    url: string,
  ): Promise<'allow' | 'deny' | 'timeout'> {
    const origin = originOf(url)
    const key = origin === null ? null : `${sessionId}\0${origin}`
    if (key !== null) {
      const existing = this.pendingOriginChecks.get(key)
      if (existing) return existing
    }
    const pending = Promise.resolve()
      .then(() => this.deps.checkOrigin(sessionId, url))
      .then((decision) => {
        if (decision === 'allow' && origin !== null) {
          this.sessions.get(sessionId)?.approvedOrigins.add(origin)
        }
        return decision
      })
    if (key !== null) {
      this.pendingOriginChecks.set(key, pending)
    }
    try {
      return await pending
    } finally {
      if (key !== null && this.pendingOriginChecks.get(key) === pending) {
        this.pendingOriginChecks.delete(key)
      }
    }
  }

  private assertSchemeAllowed(url: string): URL | null {
    if (url === 'about:blank') return null
    if (!url) {
      throw new ToolFailure('not_allowed', 'Cannot verify the active browser tab URL.')
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ToolFailure('not_allowed', `The browser cannot access invalid URL: ${url}`)
    }
    if (!isAllowedExternalUrl(url)) {
      throw new ToolFailure('not_allowed', `The browser cannot open ${parsed.protocol} URLs.`)
    }
    return parsed
  }

  private async assertUrlAllowedForAgent(
    sessionId: string,
    url: string,
    approvedOrigin?: string | null,
  ): Promise<string | null> {
    const parsed = this.assertSchemeAllowed(url)
    if (!parsed || opensFreely(url)) return parsed ? parsed.origin : null
    const origin = parsed.origin
    if (approvedOrigin !== undefined && approvedOrigin !== null && origin === approvedOrigin) {
      return origin
    }
    const decision = await this.checkOriginDeduped(sessionId, url)
    if (decision !== 'allow') {
      throw new ToolFailure(
        'not_allowed',
        decision === 'timeout'
          ? `No answer was given in time to open ${origin}.`
          : `The user did not allow opening ${origin}.`,
      )
    }
    return origin
  }

  private async verifyTargetOrigin(
    sessionId: string,
    tabId: string,
    target: CdpTarget | null,
    extraUrls?: readonly string[],
    approvedOrigin?: string | null,
  ): Promise<string | null> {
    const cachedUrl = target?.getURL() || this.knownTabUrl(tabId) || ''
    let liveUrl = ''
    if (target && !target.isDestroyed()) {
      const tree = await target
        .sendCommand<{ frameTree?: { frame?: { url?: string } } }>('Page.getFrameTree', {})
        .catch(() => null)
      if (typeof tree?.frameTree?.frame?.url === 'string' && tree.frameTree.frame.url !== '') {
        liveUrl = tree.frameTree.frame.url
      }
    }
    const candidates: string[] = []
    const pushUnique = (value: string | undefined): void => {
      if (!value || candidates.includes(value)) return
      candidates.push(value)
    }
    pushUnique(liveUrl)
    pushUnique(cachedUrl)
    if (extraUrls) {
      for (const value of extraUrls) pushUnique(value)
    }
    if (candidates.length === 0) {
      throw new ToolFailure('not_allowed', 'Cannot verify the active browser tab origin.')
    }
    // Fail closed immediately on any disallowed scheme before issuing any origin prompts.
    for (const candidate of candidates) {
      this.assertSchemeAllowed(candidate)
    }
    let verifiedOrigin: string | null = null
    for (const candidate of candidates) {
      const origin = await this.assertUrlAllowedForAgent(sessionId, candidate, approvedOrigin)
      if (origin !== null && !opensFreely(candidate)) {
        verifiedOrigin = origin
      } else if (verifiedOrigin === null && origin !== null) {
        verifiedOrigin = origin
      }
    }
    if (liveUrl && target && !target.isDestroyed()) {
      const prevUrl = target.getURL()
      if (!prevUrl || prevUrl === 'about:blank') {
        if (target instanceof ExtensionCdpTarget || target instanceof ExternalCdpTarget) {
          target.updateMeta({ url: liveUrl })
        }
        this.recordTabUrlMeta(tabId, liveUrl)
      }
    }
    if (this.unapprovedOverlayTabs.delete(tabId) && target && !target.isDestroyed()) {
      const session = this.sessions.get(sessionId)
      if (session && session.agentTab === tabId) {
        void this.syncOverlayForTab(sessionId, target, undefined, {
          sessionGeneration: session.generation,
          targetGeneration: this.targetGeneration(tabId),
        })
      }
    }
    return verifiedOrigin
  }

  private recordTabUrlMeta(tabId: string, url: string): void {
    if (!url) return
    if (parseExtensionTabId(tabId) !== null) {
      const known = this.extKnownTabs.get(tabId)
      if (known) known.url = url
      return
    }
    const known = this.allKnownPageTargets.get(tabId)
    if (known) {
      this.allKnownPageTargets.set(tabId, { ...known, url })
    }
  }

  /**
   * 开关外部标签页全屏锁屏护盾的瞬时通行门：仅在智能体派发 CDP `Input.*` 的瞬间放行，
   * 既避免护盾拦截智能体自身点击/输入，又保持其余时间对用户输入 100% 锁定。
   */
  async setInputInjecting(tabId: string, active: boolean): Promise<void> {
    const ext = this.extTargets.get(tabId)
    if (ext && !ext.isDestroyed() && ext.isAttached()) {
      const conn = this.extensionServer.getConnection(ext.instanceId)
      if (!conn?.alive) return
      await conn.request('overlay.setInjecting', { tabId: ext.tabId, active }).catch(() => {})
      return
    }
    const target = this.client?.attachedTarget(tabId)
    if (!target || target.isDestroyed()) return
    const world = this.directOverlayWorlds.get(tabId)
    if (!world || world.generation !== this.targetGeneration(tabId)) return
    const { contextId, generation } = world
    await target
      .sendCommand('Runtime.evaluate', {
        contextId,
        expression: buildExternalSetInjectingScript(active),
        silent: true,
      })
      .catch(() => {
        const current = this.directOverlayWorlds.get(tabId)
        if (current && current.contextId === contextId && current.generation === generation) {
          this.directOverlayWorlds.delete(tabId)
        }
      })
  }

  /**
   * Lists open desktop browser tabs strictly for the user's own "share tab" picker UI.
   * Never exposed to agents.
   */
  async listUserChromeTabs(sessionId: string): Promise<ExternalChromeTabChoice[]> {
    if (this.isIsolated(sessionId)) return []
    const session = this.sessions.get(sessionId)
    const owned = new Set(session?.ownedTabs ?? [])
    const shared = new Set(session?.sharedTabs ?? [])

    if (this.engineOf(sessionId) === 'extension') {
      const conn = this.requireExtensionConnection(sessionId)
      const tabs = await this.refreshExtensionTabs(conn)
      return tabs
        .filter((tab) => isControllablePageUrl(tab.url))
        .map((tab) => {
          const targetId = formatExtensionTabId(conn.instanceId, tab.tabId)
          return {
            targetId,
            title: tab.title || tab.url || 'New Tab',
            url: tab.url || 'about:blank',
            alreadyShared: shared.has(targetId),
            ownedByKettu: owned.has(targetId) || tab.inKettuGroup,
            inKettuGroup: tab.inKettuGroup,
          }
        })
    }

    const client = await this.ensureConnected()
    const pages = await client.listPageTargets()
    return pages
      .filter((info) => isControllablePageUrl(info.url))
      .map((info) => ({
        targetId: info.targetId,
        title: info.title || info.url || 'New Tab',
        url: info.url || 'about:blank',
        alreadyShared: shared.has(info.targetId),
        ownedByKettu: owned.has(info.targetId),
      }))
  }

  /** Explicitly shares a user-opened desktop browser tab into `sessionId`. */
  async shareTab(
    sessionId: string,
    targetId: string,
    options?: { makeActive?: boolean },
  ): Promise<ExternalBrowserSessionState> {
    this.assertNotIsolated(sessionId)
    const extRef = parseExtensionTabId(targetId)
    if (extRef || this.engineOf(sessionId) === 'extension') {
      const conn = extRef
        ? this.extensionServer.getConnection(extRef.instanceId)
        : this.requireExtensionConnection(sessionId)
      if (!conn) throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
      const tabs = await this.refreshExtensionTabs(conn)
      const numericId = extRef?.tabId
      const info = tabs.find((tab) => tab.tabId === numericId)
      if (!info) {
        throw new ToolFailure('no_page', 'That browser tab is no longer open.')
      }
      if (!isControllablePageUrl(info.url)) {
        throw new ToolFailure('not_allowed', 'Internal browser pages cannot be shared with agents.')
      }
      const extId = formatExtensionTabId(conn.instanceId, info.tabId)
      const session = this.ensureSession(sessionId)
      const currentEngine = this.engineOf(sessionId)
      const currentInstance =
        currentEngine === 'extension' ? this.resolvedExtensionInstanceId(session) : null
      const needsTransition =
        currentEngine !== 'extension' ||
        (currentInstance !== null && currentInstance !== conn.instanceId)
      if (needsTransition) {
        const { teardown } = this.transitionSessionTarget(sessionId, {
          engine: 'extension',
          extensionInstanceId: conn.instanceId,
          persistMode: true,
          emit: false,
        })
        const expectedGen = session.generation
        await teardown
        if (
          this.sessions.get(sessionId) !== session ||
          session.generation !== expectedGen ||
          this.engineOf(sessionId) !== 'extension' ||
          !conn.alive
        ) {
          return this.sessionState(sessionId)
        }
      } else {
        session.extensionInstanceId = conn.instanceId
        this.activeExtensionSessionId = sessionId
      }
      session.allowedTargets.add(conn.instanceId)
      if (!session.ownedTabs.includes(extId) && !session.sharedTabs.includes(extId)) {
        session.sharedTabs.push(extId)
      }
      session.allowedTabs.add(extId)
      // 显式共享新标签时，默认将其置为当前操作标签，确保紧接着的对话直接读取该页面登录态。
      if (options?.makeActive || !session.agentTab) this.setAgentTab(session, extId)
      await this.ensureAttached(sessionId, extId)
      const state = this.sessionState(sessionId)
      this.deps.onSessionState(state)
      this.syncExtensionStates()
      return state
    }

    const client = await this.ensureConnected()
    const pages = await client.listPageTargets()
    const info = pages.find((page) => page.targetId === targetId)
    if (!info) {
      throw new ToolFailure('no_page', 'That Chrome tab is no longer open.')
    }
    if (!isControllablePageUrl(info.url)) {
      throw new ToolFailure('not_allowed', 'Internal browser pages cannot be shared with agents.')
    }
    const session = this.ensureSession(sessionId)
    if (this.engineOf(sessionId) !== 'autoconnect') {
      const { teardown } = this.transitionSessionTarget(sessionId, {
        engine: 'autoconnect',
        persistMode: true,
        emit: false,
      })
      const expectedGen = session.generation
      await teardown
      if (
        this.sessions.get(sessionId) !== session ||
        session.generation !== expectedGen ||
        this.engineOf(sessionId) !== 'autoconnect'
      ) {
        return this.sessionState(sessionId)
      }
    }
    session.allowedTargets.add('autoconnect')
    if (!session.ownedTabs.includes(targetId) && !session.sharedTabs.includes(targetId)) {
      session.sharedTabs.push(targetId)
    }
    session.allowedTabs.add(targetId)
    if (options?.makeActive || !session.agentTab) this.setAgentTab(session, targetId)
    await this.ensureAttached(sessionId, targetId)
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    return state
  }

  /** Revokes a previously shared user browser tab from `sessionId`. */
  async revokeTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState> {
    this.recentCanceledByUserTakeovers.delete(targetId)
    const session = this.sessions.get(sessionId)
    if (session) {
      const wasAgent = session.agentTab === targetId
      const wasTakenOver = wasAgent && this.deps.control(sessionId).kind === 'you'
      session.sharedTabs = session.sharedTabs.filter((id) => id !== targetId)
      session.allowedTabs.delete(targetId)
      const nextAgentTab = wasAgent ? (session.ownedTabs[0] ?? session.sharedTabs[0] ?? null) : null
      if (!this.isTabActivelyReferenced(targetId)) {
        if (wasAgent) {
          this.clearPhysicalTabOwnerIfMatches(targetId, sessionId)
          session.agentTab = nextAgentTab
          if (wasTakenOver) {
            this.deps.agentTabClosed(sessionId)
          } else if (nextAgentTab && this.isTabCompatibleWithSession(session, nextAgentTab)) {
            const nextTarget = this.overlayTarget(nextAgentTab)
            if (nextTarget && !nextTarget.isDestroyed()) {
              void this.syncOverlayForTab(sessionId, nextTarget, undefined, {
                sessionGeneration: session.generation,
                targetGeneration: this.targetGeneration(nextAgentTab),
                allowDetachedExtension:
                  nextTarget instanceof ExtensionCdpTarget && !nextTarget.isAttached(),
              })
            }
          }
        }
        await this.detachTargetClean(targetId)
      } else if (wasAgent) {
        this.setAgentTab(session, nextAgentTab)
        if (wasTakenOver) {
          this.deps.agentTabClosed(sessionId)
        }
      }
      this.syncDirectHeartbeatTimer()
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /**
   * Activates a browser tab and raises its window. For what the user does only: the agent works in
   * background tabs and must never take the foreground.
   */
  async focusTab(targetId: string): Promise<void> {
    this.tabProtection.markUserProtected(targetId)
    for (const session of this.sessions.values()) {
      if (session.ownedTabs.includes(targetId)) {
        session.keptTabs.add(targetId)
      }
    }
    const extRef = parseExtensionTabId(targetId)
    if (extRef) {
      const conn = this.extensionServer.getConnection(extRef.instanceId)
      if (!conn) throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
      await conn.request('tabs.focus', { tabId: extRef.tabId })
      return
    }
    const client = await this.ensureConnected()
    await client.activateTarget(targetId)
  }

  /**
   * Opens a user-clicked http(s) link in the session's connected external desktop browser:
   * focuses an already-linked session tab on the same canonical URL without reloading it, else
   * opens and focuses a new tab linked to this session without attaching a debugger session or
   * disturbing an active agent tab. Returns false when the external browser is offline,
   * unavailable, or at the session tab limit so the caller can fall back cleanly.
   */
  async openLink(sessionId: string, url: string): Promise<boolean> {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('A browser page opens an http or https address only')
    }
    if (!isHttp(url) || isNeverOpened(parsed) || !isAllowedNavigation(url)) {
      throw new Error('A browser page opens an http or https address only')
    }
    if (this.isIsolated(sessionId)) {
      return false
    }

    const engine = this.engineOf(sessionId)
    if (engine === 'builtin') return false
    const targetUrl = canonicalBrowserUrl(url)

    if (engine === 'extension') {
      const existing = this.sessions.get(sessionId)
      const conn = this.extensionServer.getConnection(existing?.extensionInstanceId)
      if (!conn || !conn.alive) return false
      try {
        await this.refreshExtensionTabs(conn)
        if (this.engineOf(sessionId) !== 'extension') return false
        this.clearIdleTimer(sessionId)
        const session = this.ensureSession(sessionId)
        session.extensionInstanceId = conn.instanceId
        session.allowedTargets.add(conn.instanceId)
        this.activeExtensionSessionId = sessionId
        this.pruneDeadTabs(session, true)

        const match =
          targetUrl !== null
            ? ([...session.ownedTabs, ...session.sharedTabs].find((id) => {
                if (parseExtensionTabId(id)?.instanceId !== conn.instanceId) return false
                const known = this.extKnownTabs.get(id)
                const target = this.extTargets.get(id)
                const currentUrl = target?.getURL() || known?.url || null
                return canonicalBrowserUrl(currentUrl) === targetUrl
              }) ?? null)
            : null
        if (match) {
          try {
            await this.focusTab(match)
            this.emitSession(sessionId)
            this.syncExtensionStates()
            return true
          } catch {
            // The tab may have closed concurrently; fall through to open a fresh one.
          }
        }

        if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
          return false
        }

        const tabId = await this.createExtensionTab(conn, url, { background: false })
        // Track user-clicked link tabs as shared (and immediately usable) so ending the session
        // unlinks them without closing tabs the user opened themselves.
        if (!session.ownedTabs.includes(tabId) && !session.sharedTabs.includes(tabId)) {
          session.sharedTabs.push(tabId)
        }
        session.allowedTabs.add(tabId)
        if (
          !session.agentTab ||
          parseExtensionTabId(session.agentTab)?.instanceId !== conn.instanceId
        ) {
          this.setAgentTab(session, tabId)
        }
        await this.focusTab(tabId).catch(() => {})
        this.emitSession(sessionId)
        this.syncExtensionStates()
        return true
      } catch (err) {
        this.deps.log(
          'warn',
          `openLink via extension failed: ${err instanceof Error ? err.message : String(err)}`,
        )
        return false
      }
    }

    try {
      const client = await this.ensureConnected()
      const pages = await client.listPageTargets()
      this.allKnownPageTargets.clear()
      for (const info of pages) {
        this.allKnownPageTargets.set(info.targetId, info)
      }
      if (this.engineOf(sessionId) !== 'autoconnect') return false
      this.clearIdleTimer(sessionId)
      const session = this.ensureSession(sessionId)
      session.allowedTargets.add('autoconnect')
      this.pruneDeadTabs(session, false)

      const match =
        targetUrl !== null
          ? ([...session.ownedTabs, ...session.sharedTabs].find((id) => {
              if (parseExtensionTabId(id) !== null) return false
              const info = this.directTargetInfo(id, client)
              const target = client.attachedTarget(id)
              const currentUrl = target?.getURL() || info?.url || null
              return canonicalBrowserUrl(currentUrl) === targetUrl
            }) ?? null)
          : null
      if (match) {
        try {
          if (session.ownedTabs.includes(match)) {
            session.keptTabs.add(match)
          }
          await client.activateTarget(match)
          this.emitSession(sessionId)
          return true
        } catch {
          // The tab may have closed concurrently; fall through to open a fresh one.
        }
      }

      if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
        return false
      }

      const tabId = await client.createTarget(url, { background: false })
      const known = this.allKnownPageTargets.get(tabId)
      if (!known || !known.url || known.url === 'about:blank') {
        this.allKnownPageTargets.set(tabId, {
          targetId: tabId,
          type: 'page',
          title: known?.title ?? '',
          url,
        })
      }
      if (!session.ownedTabs.includes(tabId) && !session.sharedTabs.includes(tabId)) {
        session.sharedTabs.push(tabId)
      }
      session.allowedTabs.add(tabId)
      if (!session.agentTab || parseExtensionTabId(session.agentTab) !== null) {
        this.setAgentTab(session, tabId)
      }
      await client.activateTarget(tabId).catch(() => {})
      this.emitSession(sessionId)
      return true
    } catch (err) {
      this.deps.log(
        'warn',
        `openLink via Chrome direct failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      return false
    }
  }

  /** Closes a tab that belongs to `sessionId` (or unshares it if it is a user-shared tab). */
  async closeSessionTab(sessionId: string, targetId: string): Promise<ExternalBrowserSessionState> {
    this.recentCanceledByUserTakeovers.delete(targetId)
    const session = this.sessions.get(sessionId)
    if (!session) return this.sessionState(sessionId)
    if (session.sharedTabs.includes(targetId) && !session.ownedTabs.includes(targetId)) {
      return this.revokeTab(sessionId, targetId)
    }
    if (!session.ownedTabs.includes(targetId)) {
      return this.sessionState(sessionId)
    }
    const extInfo = this.tabProtection.equivalentExtensionTabInfo(targetId)
    if (extInfo && !extInfo.inKettuGroup) {
      promoteUngroupedTabToUser(session, targetId)
      return this.revokeTab(sessionId, targetId)
    }
    const wasAgent = session.agentTab === targetId
    const wasTakenOver = wasAgent && this.deps.control(sessionId).kind === 'you'
    session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
    session.allowedTabs.delete(targetId)
    session.keptTabs.delete(targetId)
    session.backgroundCreatedTabs.delete(targetId)
    if (wasAgent) {
      this.setAgentTab(session, session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
      if (wasTakenOver) {
        this.deps.agentTabClosed(sessionId)
      }
    }
    if (!this.isTabReferencedAnywhere(targetId)) {
      await this.detachAndCloseTab(targetId)
    } else if (!this.isTabActivelyReferenced(targetId)) {
      await this.detachTargetClean(targetId)
    } else if (wasAgent) {
      this.reconcileOverlayForReleasedTab(targetId)
    }
    this.syncDirectHeartbeatTimer()

    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Closes all agent-owned tabs belonging to `sessionId`, leaving user-shared tabs untouched. */
  async closeAllSessionTabs(sessionId: string): Promise<ExternalBrowserSessionState> {
    const session = this.sessions.get(sessionId)
    if (!session || session.ownedTabs.length === 0) return this.sessionState(sessionId)
    const wasControlledOwned =
      session.agentTab !== null &&
      session.ownedTabs.includes(session.agentTab) &&
      this.deps.control(sessionId).kind !== 'idle'
    const outcome = applyCloseAllOwnedTabs(session, {
      getExtensionTabInfo: (id) => this.tabProtection.equivalentExtensionTabInfo(id),
      isReferencedElsewhere: (id) => this.isTabReferencedAnywhere(id, sessionId),
      isActivelyReferenced: (id) => this.isTabActivelyReferenced(id),
      onRemovedOwnedTab: (id) => this.recentCanceledByUserTakeovers.delete(id),
      setAgentTab: (next) => this.setAgentTab(session, next),
    })
    if (outcome.replacedAgentTab && wasControlledOwned) {
      this.deps.agentTabClosed(sessionId)
    }
    await Promise.allSettled([
      ...outcome.toClose.map((targetId) => this.detachAndCloseTab(targetId)),
      ...outcome.toDetach.map((targetId) => this.detachTargetClean(targetId)),
    ])
    this.syncDirectHeartbeatTimer()

    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Grants or revokes agent permission for a user-opened tab when tab isolation is relaxed. */
  allowTab(sessionId: string, targetId: string, allowed: boolean): void {
    if (this.isIsolated(sessionId)) return
    const session = this.ensureSession(sessionId)
    if (allowed) {
      session.allowedTabs.add(targetId)
      if (!session.ownedTabs.includes(targetId) && !session.sharedTabs.includes(targetId)) {
        session.sharedTabs.push(targetId)
      }
    } else {
      session.allowedTabs.delete(targetId)
    }
  }

  /**
   * Checks whether an agent call targets a user-opened browser tab that has not been allowed yet.
   * Under default tab isolation (`isolateTabs: true`), unshared user tabs are never visible at all.
   */
  userTabFor(
    sessionId: string,
    tool: string,
    args: Record<string, unknown>,
  ): { id: string; title: string } | null {
    if (this.isIsolated(sessionId)) return null
    const session = this.sessions.get(sessionId)
    if (!session) return null
    let targetId: string | null = null
    if (tool === 'browser_tabs') {
      if (args.action !== 'select' && args.action !== 'close') return null
      if (typeof args.index === 'number') {
        const listed = this.visibleTabs(sessionId)
        targetId = listed[args.index]?.id ?? null
      } else if (args.action === 'close') {
        targetId = session.agentTab
      }
    } else if (tool !== 'browser_navigate') {
      targetId = session.agentTab
    }
    if (!targetId) return null
    if (session.ownedTabs.includes(targetId) || session.allowedTabs.has(targetId)) return null
    const extInfo = this.extKnownTabs.get(targetId)
    if (extInfo) {
      return { id: targetId, title: extInfo.title || extInfo.url || 'Browser tab' }
    }
    const info = this.client?.knownTarget(targetId)
    return { id: targetId, title: info?.title || info?.url || 'Chrome tab' }
  }

  /** Navigates the session's agent tab (creating a new browser tab when the session has none). */
  async load(
    sessionId: string,
    url: string,
    options?: { keepOpen?: boolean },
  ): Promise<LoadOutcome> {
    this.assertNotIsolated(sessionId)
    this.clearIdleTimer(sessionId)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ToolFailure('invalid', `Invalid URL: ${url}`)
    }
    if (!isAllowedExternalUrl(url)) {
      throw new ToolFailure('not_allowed', `The browser cannot open ${parsed.protocol} URLs.`)
    }
    const requestedOrigin = await this.assertUrlAllowedForAgent(sessionId, url)
    // 站点审批可能耗时较长，审批通过后再次校验控制权：若期间用户已接管，立即暂停等待交还。
    await this.deps.gateControl?.(sessionId)

    const session = this.ensureSession(sessionId)
    session.activitySeq += 1
    const activeEngine = this.engineOf(sessionId)
    if (activeEngine === 'builtin') {
      throw new ToolFailure('no_page', 'This session switched to the built-in browser.')
    }
    if (activeEngine === 'extension') {
      const conn = this.requireExtensionConnection(sessionId)
      session.extensionInstanceId = conn.instanceId
      this.activeExtensionSessionId = sessionId
      const sessionGen = session.generation
      let tabId = session.agentTab
      let createdNewTab = false
      if (!tabId || parseExtensionTabId(tabId)?.instanceId !== conn.instanceId) {
        if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
          throw new ToolFailure(
            'invalid',
            `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
          )
        }
        tabId = await this.createExtensionTab(conn, 'about:blank', { background: true })
        session.ownedTabs.push(tabId)
        if (this.extKnownTabs.get(tabId)?.active === false) {
          session.backgroundCreatedTabs.add(tabId)
        }
        this.setAgentTab(session, tabId)
        createdNewTab = true
      }
      let target: ExternalCdpTarget | ExtensionCdpTarget
      let observedUrls: string[]
      try {
        target = await this.ensureAttached(sessionId, tabId)
        await this.deps.gateControl?.(sessionId)
        observedUrls = await this.navigateAndWait(target, url)
        const resolvedUrl = observedUrls.at(-1) || target.getURL() || url
        if (target instanceof ExtensionCdpTarget && resolvedUrl) {
          target.updateMeta({ url: resolvedUrl })
          this.recordTabUrlMeta(tabId, resolvedUrl)
        }
        await this.verifyTargetOrigin(sessionId, tabId, target, observedUrls, requestedOrigin)
      } catch (error) {
        if (createdNewTab) {
          await this.rollbackCreatedTab(session, tabId)
        }
        throw error
      }
      if (options?.keepOpen && session.ownedTabs.includes(tabId)) {
        session.keptTabs.add(tabId)
      }
      await this.syncOverlayForTab(sessionId, target, undefined, {
        sessionGeneration: sessionGen,
        targetGeneration: this.targetGeneration(tabId),
      })
      this.emitSession(sessionId)
      this.syncExtensionStates()
      return {
        url: target.getURL() || observedUrls.at(-1) || url,
        title: target.getTitle() || null,
      }
    }

    const client = await this.ensureConnected()
    const sessionGen = session.generation
    let tabId = session.agentTab
    let createdNewTab = false
    let hadOtherDirectTargets = false
    if (!tabId || parseExtensionTabId(tabId) !== null) {
      if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
        throw new ToolFailure(
          'invalid',
          `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
        )
      }
      hadOtherDirectTargets = this.allKnownPageTargets.size > 0
      tabId = await client.createTarget('about:blank', { background: true })
      session.ownedTabs.push(tabId)
      if (hadOtherDirectTargets) session.backgroundCreatedTabs.add(tabId)
      this.setAgentTab(session, tabId)
      createdNewTab = true
    }
    let target: ExternalCdpTarget | ExtensionCdpTarget
    let observedUrls: string[]
    try {
      target = await this.ensureAttached(sessionId, tabId)
      if (createdNewTab && !hadOtherDirectTargets && target instanceof ExternalCdpTarget) {
        if (
          (await probeDirectTabVisibility(target, DIRECT_VISIBILITY_PROBE_TIMEOUT_MS)) !== 'visible'
        ) {
          session.backgroundCreatedTabs.add(tabId)
        }
      }
      await this.deps.gateControl?.(sessionId)
      observedUrls = await this.navigateAndWait(target, url)
      await this.verifyTargetOrigin(sessionId, tabId, target, observedUrls, requestedOrigin)
    } catch (error) {
      if (createdNewTab) {
        await this.rollbackCreatedTab(session, tabId)
      }
      throw error
    }
    if (options?.keepOpen && session.ownedTabs.includes(tabId)) {
      session.keptTabs.add(tabId)
    }
    await this.syncOverlayForTab(sessionId, target, undefined, {
      sessionGeneration: sessionGen,
      targetGeneration: this.targetGeneration(tabId),
    })
    this.emitSession(sessionId)
    return {
      url: target.getURL() || observedUrls.at(-1) || url,
      title: target.getTitle() || null,
    }
  }

  async back(sessionId: string): Promise<LoadOutcome> {
    this.assertNotIsolated(sessionId)
    const activeSession = this.sessions.get(sessionId)
    if (activeSession) activeSession.activitySeq += 1
    await this.deps.gateControl?.(sessionId)
    const target = await this.requireAttachedAgentTab(sessionId)
    const sessionGen = this.sessions.get(sessionId)?.generation
    const targetId = this.targetIdOf(target)
    const targetGen = targetId ? this.targetGeneration(targetId) : undefined
    const history = await target.sendCommand<{
      currentIndex?: number
      entries?: { id: number; url?: string }[]
    }>('Page.getNavigationHistory')
    const idx = history.currentIndex ?? 0
    const prev = idx > 0 ? history.entries?.[idx - 1] : undefined
    if (!prev) {
      throw new ToolFailure('navigation_failed', 'There is no previous page in this tab.')
    }
    const prevOrigin = await this.assertUrlAllowedForAgent(sessionId, prev.url ?? '')
    await this.deps.gateControl?.(sessionId)
    const observedUrls = await this.runAndWaitForLoad(target, () =>
      target.sendCommand('Page.navigateToHistoryEntry', { entryId: prev.id }),
    )
    if (targetId) {
      await this.verifyTargetOrigin(sessionId, targetId, target, observedUrls, prevOrigin)
    }
    await this.syncOverlayForTab(sessionId, target, undefined, {
      sessionGeneration: sessionGen,
      targetGeneration: targetGen,
    })
    this.emitSession(sessionId)
    return {
      url: target.getURL() || observedUrls.at(-1) || prev.url || '',
      title: target.getTitle() || null,
    }
  }

  async reload(sessionId: string): Promise<LoadOutcome> {
    this.assertNotIsolated(sessionId)
    const activeSession = this.sessions.get(sessionId)
    if (activeSession) activeSession.activitySeq += 1
    await this.deps.gateControl?.(sessionId)
    const target = await this.requireAttachedAgentTab(sessionId)
    const sessionGen = this.sessions.get(sessionId)?.generation
    const targetId = this.targetIdOf(target)
    const targetGen = targetId ? this.targetGeneration(targetId) : undefined
    const observedUrls = await this.runAndWaitForLoad(target, () =>
      target.sendCommand('Page.reload', {}),
    )
    if (targetId) {
      await this.verifyTargetOrigin(sessionId, targetId, target, observedUrls)
    }
    await this.syncOverlayForTab(sessionId, target, undefined, {
      sessionGeneration: sessionGen,
      targetGeneration: targetGen,
    })
    this.emitSession(sessionId)
    return { url: target.getURL() || observedUrls.at(-1) || '', title: target.getTitle() || null }
  }

  /**
   * Sets viewport emulation on a real browser tab: desktop clears overrides to preserve the user's
   * natural window size; tablet/phone/custom applies CDP device metrics emulation.
   */
  async resize(tabId: string, size: PageSize): Promise<PageSize> {
    const target = this.tabTarget(tabId)
    if (!target || target.isDestroyed()) {
      throw new ToolFailure('no_page', 'This session has no active browser tab to resize.')
    }
    if (size.name === 'desktop') {
      await target.sendCommand('Emulation.clearDeviceMetricsOverride', {}).catch(() => {})
      await target
        .sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false })
        .catch(() => {})
      await target.sendCommand('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {})
      return size
    }
    const scale = size.name === 'phone' ? 3 : size.name === 'tablet' ? 2 : 1
    await target.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: scale,
      mobile: size.mobile,
      screenWidth: size.width,
      screenHeight: size.height,
    })
    await target.sendCommand('Emulation.setTouchEmulationEnabled', {
      enabled: size.mobile,
      maxTouchPoints: size.mobile ? 5 : 1,
    })
    await target.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: size.mobile ? (size.name === 'phone' ? MOBILE_PHONE_UA : MOBILE_TABLET_UA) : '',
    })
    return size
  }

  /** Runs `browser_tabs` on external browser while honoring per-session tab isolation. */
  async tabs(sessionId: string, args: Record<string, unknown>): Promise<BrowserCallResult> {
    this.assertNotIsolated(sessionId)
    this.clearIdleTimer(sessionId)
    const activeEngine = this.engineOf(sessionId)
    if (activeEngine === 'builtin') {
      throw new ToolFailure('unavailable', 'External browser is not active for this session.')
    }
    const isExt = activeEngine === 'extension'
    let extConn: ExtensionConnection | null = null
    let cdpClient: ExternalCdpClient | null = null

    if (isExt) {
      extConn = this.requireExtensionConnection(sessionId)
      const requestedInstanceId = extConn.instanceId
      try {
        await this.refreshExtensionTabs(extConn)
      } catch (err) {
        // If a live connection dropped or was evicted mid-list, wait briefly for fast extension
        // reconnect and retry the read-only list once before surfacing unavailable.
        if (args.action === 'list' && !extConn.alive) {
          const recovered = await this.waitForExtensionReconnect(requestedInstanceId)
          if (recovered) {
            extConn = recovered
            await this.refreshExtensionTabs(extConn)
          } else {
            throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
          }
        } else if (!extConn.alive) {
          throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
        } else {
          throw err
        }
      }
      this.activeExtensionSessionId = sessionId
    } else {
      cdpClient = await this.ensureConnected()
      await cdpClient.listPageTargets()
    }

    const session = this.ensureSession(sessionId)
    session.activitySeq += 1
    if (extConn) session.extensionInstanceId = extConn.instanceId
    this.pruneDeadTabs(session, isExt)

    const action = args.action
    const at = (index: unknown): string => {
      const visible = this.visibleTabs(sessionId)
      const tab = typeof index === 'number' ? visible[index] : undefined
      if (!tab) {
        throw new ToolFailure(
          'invalid',
          `There is no tab ${String(index)}. List the tabs with browser_tabs to see their indexes.`,
        )
      }
      return tab.id
    }

    let done: string
    switch (action) {
      case 'list':
        done = 'The browser’s tabs:'
        break
      case 'new': {
        await this.deps.gateControl?.(sessionId)
        if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
          throw new ToolFailure(
            'invalid',
            `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
          )
        }
        const hadOtherDirectTargets = !isExt && this.allKnownPageTargets.size > 0
        const targetId = isExt
          ? await this.createExtensionTab(extConn!, 'about:blank', { background: true })
          : await cdpClient!.createTarget('about:blank', { background: true })
        session.ownedTabs.push(targetId)
        if (isExt) {
          if (this.extKnownTabs.get(targetId)?.active === false) {
            session.backgroundCreatedTabs.add(targetId)
          }
        } else if (hadOtherDirectTargets) {
          session.backgroundCreatedTabs.add(targetId)
        }
        this.setAgentTab(session, targetId)
        const sessionGen = session.generation
        const createdTarget = await this.ensureAttached(sessionId, targetId)
        if (!isExt && !hadOtherDirectTargets && createdTarget instanceof ExternalCdpTarget) {
          if (
            (await probeDirectTabVisibility(createdTarget, DIRECT_VISIBILITY_PROBE_TIMEOUT_MS)) !==
            'visible'
          ) {
            session.backgroundCreatedTabs.add(targetId)
          }
        }
        await this.syncOverlayForTab(sessionId, createdTarget, undefined, {
          sessionGeneration: sessionGen,
          targetGeneration: this.targetGeneration(targetId),
        })
        done = 'Opened a blank tab, now your current tab. Open a page in it with browser_navigate.'
        break
      }
      case 'select': {
        await this.deps.gateControl?.(sessionId)
        const visible = this.visibleTabs(sessionId)
        const chosen = typeof args.index === 'number' ? visible[args.index] : undefined
        if (!chosen) {
          throw new ToolFailure(
            'invalid',
            `There is no tab ${String(args.index)}. List the tabs with browser_tabs to see their indexes.`,
          )
        }
        const id = chosen.id
        const chosenOrigin = await this.assertUrlAllowedForAgent(sessionId, chosen.url)
        await this.deps.gateControl?.(sessionId)
        const prevAgentTab = session.agentTab
        this.setAgentTab(session, id)
        const sessionGen = session.generation
        let selectedTarget: ExternalCdpTarget | ExtensionCdpTarget
        try {
          selectedTarget = await this.ensureAttached(sessionId, id)
          await this.verifyTargetOrigin(sessionId, id, selectedTarget, undefined, chosenOrigin)
        } catch (error) {
          if (session.agentTab === id) {
            this.setAgentTab(session, prevAgentTab)
          }
          throw error
        }
        await this.syncOverlayForTab(sessionId, selectedTarget, undefined, {
          sessionGeneration: sessionGen,
          targetGeneration: this.targetGeneration(id),
        })
        done = `Switched to tab ${String(args.index)}, now your current tab.`
        break
      }
      case 'close': {
        await this.deps.gateControl?.(sessionId)
        const id = args.index === undefined ? session.agentTab : at(args.index)
        if (!id) throw new ToolFailure('no_page', 'The browser has no tab to close.')
        const ungrouped = this.tabProtection.equivalentExtensionTabInfo(id)?.inKettuGroup === false
        if ((session.sharedTabs.includes(id) && !session.ownedTabs.includes(id)) || ungrouped) {
          if (ungrouped) promoteUngroupedTabToUser(session, id)
          await this.revokeTab(sessionId, id)
          done = 'Disconnected the shared tab from this session.'
        } else {
          await this.closeSessionTab(sessionId, id)
          done = 'Closed the tab.'
        }
        break
      }
      default:
        throw new ToolFailure('invalid', 'action must be list, new, select or close.')
    }

    const visible = this.visibleTabs(sessionId)
    const listed: ListedTab[] = listTabs(visible, session.agentTab)
    this.emitSession(sessionId)
    this.syncExtensionStates()
    return {
      text: `${done}\n${tabsText(listed)}`,
      value: { tabs: listed },
    }
  }

  /** Syncs the isolated-world overlay and notifies renderer + extension when control state changes. */
  controlChanged(sessionId: string, state: SurfaceControl): void {
    const session = this.sessions.get(sessionId)
    if (
      (state.kind === 'you' || state.kind === 'asks') &&
      session?.agentTab &&
      session.ownedTabs.includes(session.agentTab)
    ) {
      session.keptTabs.add(session.agentTab)
      this.tabProtection.markUserProtected(session.agentTab)
    }
    if (session?.agentTab && this.isTabCompatibleWithSession(session, session.agentTab)) {
      const agentTabId = session.agentTab
      const sessionGen = session.generation
      const peerTeardown =
        state.kind !== 'idle'
          ? (() => {
              this.claimPhysicalTabOwner(session, agentTabId)
              return this.evictCrossChannelPeers(sessionId, agentTabId)
            })()
          : null
      const target = this.overlayTarget(agentTabId)
      if (target && !target.isDestroyed()) {
        let shouldSync = true
        let effectiveState: SurfaceControl = state
        let allowDetachedExtension = false
        if (target instanceof ExtensionCdpTarget && !target.isAttached()) {
          allowDetachedExtension = true
          const hasOverlay = this.hasStaleOrActiveExtensionOverlay(agentTabId)
          if (!target.hasBeenAttached() && !hasOverlay) {
            shouldSync = false
          } else if (state.kind === 'idle') {
            shouldSync = hasOverlay
          } else if (state.kind === 'agent') {
            if (!this.extensionOverlayTabs.has(agentTabId)) {
              shouldSync = false
            } else if (this.unapprovedOverlayTabs.has(agentTabId)) {
              effectiveState = { kind: 'idle' }
            }
          }
        }
        if (shouldSync) {
          const targetGen = this.targetGeneration(agentTabId)
          const sync = (): void => {
            void this.syncOverlayForTab(sessionId, target, effectiveState, {
              sessionGeneration: sessionGen,
              targetGeneration: targetGen,
              allowDetachedExtension,
            })
          }
          if (peerTeardown) {
            void peerTeardown.then(sync)
          } else {
            sync()
          }
        }
      }
    }
    if (state.kind !== 'you') {
      this.clearAmbiguousDetachTakeoversForSession(sessionId)
    }
    if (state.kind === 'idle') {
      this.scheduleIdleDetach(sessionId)
    } else {
      this.clearIdleTimer(sessionId)
    }
    this.syncDirectHeartbeatTimer()
    this.emitSession(sessionId)
    this.syncExtensionStates()
  }

  /**
   * Force-syncs the active external tab overlay to the session's authoritative control state
   * when a control action (e.g. handBack / takeOver / answer) was a no-op due to state drift.
   */
  resyncOverlay(sessionId: string): void {
    const engine = this.engineOf(sessionId)
    if (engine === 'builtin') return
    const session = this.sessions.get(sessionId)
    const state = this.deps.control(sessionId)
    if (session?.agentTab && this.isTabCompatibleWithSession(session, session.agentTab)) {
      const agentTabId = session.agentTab
      const extRef = parseExtensionTabId(agentTabId)
      if (extRef && engine === 'extension') {
        const conn = this.extensionServer.getConnection(extRef.instanceId)
        if (conn?.alive) {
          void this.syncExtensionOverlayForSession(conn, extRef.tabId, agentTabId, session, state, {
            allowRetry: true,
          })
        }
      } else {
        const target = this.tabTarget(agentTabId)
        if (target && !target.isDestroyed()) {
          void this.syncOverlayForTab(sessionId, target, state, {
            sessionGeneration: session.generation,
            targetGeneration: this.targetGeneration(agentTabId),
            forceDirectWorld: true,
          })
        }
      }
    }
    this.emitSession(sessionId)
    if (engine === 'extension') {
      this.syncExtensionStates()
    }
  }

  /**
   * Called when a session's turn ends: when `browser.autoCloseTabs` is enabled, closes temporary
   * agent-owned external tabs that were neither explicitly kept nor interacted with by the user.
   */
  turnEnded(sessionId: string): void {
    if (this.deps.settings().browser.autoCloseTabs === false) return
    const session = this.sessions.get(sessionId)
    if (!session || session.ownedTabs.length === 0) return
    if (this.deps.control(sessionId).kind !== 'idle') return
    const candidates = session.ownedTabs.filter((id) => !session.keptTabs.has(id))
    if (candidates.length === 0) return
    void this.cleanupTemporaryTabsOnTurnEnd(
      sessionId,
      session.generation,
      session.activitySeq,
      candidates,
    )
  }

  /**
   * Ends archived or deleted sessions: revokes old overlays/control before dropping references,
   * closes unreferenced agent-owned tabs while only detaching user-shared tabs so the user's own
   * browser tabs are never closed.
   */
  endSessions(sessionIds: readonly string[]): void {
    const ownedTabs = new Set<string>()
    const sharedTabs = new Set<string>()
    const controlledTabs = new Set<string>()
    let touched = false

    for (const sessionId of sessionIds) {
      this.clearIdleTimer(sessionId)
      this.clearAmbiguousDetachTakeoversForSession(sessionId)
      const pendingOwned = this.pendingEndedOwnedTabs.get(sessionId)
      if (pendingOwned) {
        this.pendingEndedOwnedTabs.delete(sessionId)
        for (const tabId of pendingOwned) ownedTabs.add(tabId)
        touched = true
      }
      const session = this.sessions.get(sessionId)
      if (session) {
        this.bumpSessionGeneration(session)
        session.pendingTeardown = null
        for (const tabId of session.ownedTabs) ownedTabs.add(tabId)
        for (const tabId of session.sharedTabs) sharedTabs.add(tabId)
        if (session.agentTab) {
          controlledTabs.add(session.agentTab)
          if (!ownedTabs.has(session.agentTab)) sharedTabs.add(session.agentTab)
        }
      }
      const hadSession = this.sessions.delete(sessionId)
      const hadMode = this.sessionModes.delete(sessionId)
      this.isolatedSessions.delete(sessionId)
      if (this.activeExtensionSessionId === sessionId) {
        this.activeExtensionSessionId = null
        touched = true
      }
      if (this.focusedSession?.sessionId === sessionId) {
        this.focusedSession = null
        touched = true
      }
      if (hadSession || hadMode) touched = true
    }

    const actions = planEndSessionsTabs(ownedTabs, sharedTabs, controlledTabs, {
      getEquivalentTabIds: (id) => this.equivalentTabIds(id),
      getExtensionTabInfo: (id) => this.tabProtection.equivalentExtensionTabInfo(id),
      isReferencedAnywhere: (id) => this.isTabReferencedAnywhere(id),
      isActivelyReferenced: (id) => this.isTabActivelyReferenced(id),
    })
    for (const tabId of actions.toClose) void this.detachAndCloseTab(tabId)
    for (const tabId of actions.toDetach) void this.detachTargetClean(tabId)
    for (const tabId of actions.toReconcile) this.reconcileOverlayForReleasedTab(tabId)

    this.syncDirectHeartbeatTimer()
    if (touched) {
      this.syncExtensionStates()
    }
  }

  /** Releases all tracking for a session without closing any browser tabs. */
  forget(sessionId: string, retainOwnedForEnd = false): void {
    this.clearIdleTimer(sessionId)
    this.clearAmbiguousDetachTakeoversForSession(sessionId)
    const session = this.sessions.get(sessionId)
    const tabsToRelease = new Set<string>()
    const prevAgentTab = session?.agentTab ?? null
    if (session) {
      this.bumpSessionGeneration(session)
      session.pendingTeardown = null
      for (const tabId of session.ownedTabs) tabsToRelease.add(tabId)
      for (const tabId of session.sharedTabs) tabsToRelease.add(tabId)
      if (session.agentTab) tabsToRelease.add(session.agentTab)
    }
    if (retainOwnedForEnd && session && session.ownedTabs.length > 0) {
      const shared = new Set(session.sharedTabs.flatMap((id) => this.equivalentTabIds(id)))
      const owned = session.ownedTabs.filter(
        (id) => !this.equivalentTabIds(id).some((eqId) => shared.has(eqId)),
      )
      this.pendingEndedOwnedTabs.delete(sessionId)
      if (owned.length > 0) this.pendingEndedOwnedTabs.set(sessionId, new Set(owned))
    } else {
      this.pendingEndedOwnedTabs.delete(sessionId)
    }
    this.sessions.delete(sessionId)
    this.sessionModes.delete(sessionId)
    this.isolatedSessions.delete(sessionId)
    if (this.activeExtensionSessionId === sessionId) {
      this.activeExtensionSessionId = null
    }
    if (this.focusedSession?.sessionId === sessionId) {
      this.focusedSession = null
    }
    if (!session) return
    for (const tabId of tabsToRelease) {
      if (!this.isTabActivelyReferenced(tabId)) {
        void this.detachTargetClean(tabId)
      } else if (tabId === prevAgentTab) {
        this.reconcileOverlayForReleasedTab(tabId)
      }
    }
    this.syncDirectHeartbeatTimer()
    this.syncExtensionStates()
  }

  /**
   * Re-keys a draft session's external browser mode and shared/owned tabs onto a newly created
   * persisted session without detaching live targets or losing Chrome tab bindings.
   */
  transferSession(fromSessionId: string, toSessionId: string): boolean {
    if (fromSessionId === toSessionId) return false
    const session = this.sessions.get(fromSessionId)
    const mode = this.sessionModes.get(fromSessionId)
    const wasIsolated = this.isolatedSessions.has(fromSessionId)
    if (!session && mode === undefined && !wasIsolated) return false

    const hadIdleTimer = session?.idleTimer !== null && session?.idleTimer !== undefined
    this.clearIdleTimer(fromSessionId)
    if (
      this.sessions.has(toSessionId) ||
      this.sessionModes.has(toSessionId) ||
      this.isolatedSessions.has(toSessionId)
    ) {
      this.forget(toSessionId)
    }

    this.sessionModes.delete(fromSessionId)
    this.isolatedSessions.delete(fromSessionId)
    this.pendingEndedOwnedTabs.delete(fromSessionId)
    this.pendingEndedOwnedTabs.delete(toSessionId)
    if (wasIsolated) {
      this.isolatedSessions.add(toSessionId)
    } else if (mode !== undefined) {
      this.sessionModes.set(toSessionId, mode)
    }

    if (session) {
      this.sessions.delete(fromSessionId)
      this.sessions.set(toSessionId, {
        ...session,
        sessionId: toSessionId,
        idleTimer: null,
      })
      if (hadIdleTimer) this.scheduleIdleDetach(toSessionId)
    }

    if (this.activeExtensionSessionId === fromSessionId) {
      this.activeExtensionSessionId = toSessionId
    }
    if (this.focusedSession?.sessionId === fromSessionId) {
      this.focusedSession = { ...this.focusedSession, sessionId: toSessionId }
    }
    for (const [physicalId, owner] of this.physicalTabOwners) {
      if (owner.sessionId === fromSessionId) {
        this.physicalTabOwners.set(physicalId, { ...owner, sessionId: toSessionId })
      }
    }
    for (const [extId, entry] of this.recentCanceledByUserTakeovers) {
      if (entry.sessionId === fromSessionId) {
        this.recentCanceledByUserTakeovers.set(extId, { ...entry, sessionId: toSessionId })
      }
    }

    this.deps.onSessionState(this.sessionState(toSessionId))
    this.syncExtensionStates()
    return true
  }

  /** Session ids currently holding explicit external browser mode or target bindings. */
  boundSessionIds(): string[] {
    return [...new Set([...this.sessions.keys(), ...this.sessionModes.keys()])]
  }

  /** Releases external browser tracking for sessions or draft keys no longer in the renderer list. */
  setSessions(sessionIds: readonly string[]): void {
    const live = new Set(sessionIds)
    for (const sessionId of live) this.pendingEndedOwnedTabs.delete(sessionId)
    const tracked = new Set<string>([
      ...this.sessions.keys(),
      ...this.sessionModes.keys(),
      ...this.isolatedSessions.keys(),
    ])
    for (const sessionId of tracked) {
      if (!live.has(sessionId)) this.forget(sessionId, true)
    }
  }

  /** Builds the renderer state snapshot for `sessionId`. */
  sessionState(sessionId: string): ExternalBrowserSessionState {
    const engine = this.engineOf(sessionId)
    const session = this.sessions.get(sessionId)

    if (engine === 'extension') {
      const conn = this.extensionServer.getConnection(session?.extensionInstanceId)
      const connected = conn !== null && conn.alive
      const tabs: ExternalBrowserTabInfo[] = []
      const visibleIds = new Set<string>()
      if (session) {
        for (const id of session.ownedTabs) {
          const parsed = parseExtensionTabId(id)
          if (!parsed || (conn && parsed.instanceId !== conn.instanceId)) continue
          const info = this.extKnownTabs.get(id)
          const target = this.extTargets.get(id)
          visibleIds.add(id)
          tabs.push({
            id,
            title: target?.getTitle() || info?.title || info?.url || 'New Tab',
            url: target?.getURL() || info?.url || 'about:blank',
            owner: 'agent',
            shared: false,
            attached: target?.isAttached() ?? false,
            inKettuGroup: info?.inKettuGroup ?? true,
          })
        }
        for (const id of session.sharedTabs) {
          const parsed = parseExtensionTabId(id)
          if (visibleIds.has(id) || !parsed || (conn && parsed.instanceId !== conn.instanceId))
            continue
          const info = this.extKnownTabs.get(id)
          const target = this.extTargets.get(id)
          visibleIds.add(id)
          tabs.push({
            id,
            title: target?.getTitle() || info?.title || info?.url || 'Browser tab',
            url: target?.getURL() || info?.url || 'about:blank',
            owner: 'user',
            shared: true,
            attached: target?.isAttached() ?? false,
            inKettuGroup: info?.inKettuGroup ?? false,
          })
        }
      }
      let privateTabCount = 0
      if (connected && conn) {
        for (const [id, info] of this.extKnownTabs) {
          if (info.instanceId === conn.instanceId && !visibleIds.has(id)) {
            privateTabCount += 1
          }
        }
      }
      return {
        sessionId,
        engine,
        connected,
        browserName: conn?.browserName ?? null,
        browserVersion: conn?.browserVersion ?? null,
        profileName: conn?.profileName ?? null,
        instanceId: conn?.instanceId ?? null,
        control: this.deps.control(sessionId),
        agentTab: session?.agentTab ?? null,
        tabs,
        privateTabCount,
        error: connected ? null : EXTENSION_UNAVAILABLE,
      }
    }

    const connected = this.client?.isConnected() ?? false
    const tabs: ExternalBrowserTabInfo[] = []
    const visibleIds = new Set<string>()
    if (session) {
      for (const id of session.ownedTabs) {
        if (parseExtensionTabId(id)) continue
        const info = this.directTargetInfo(id)
        const target = this.client?.attachedTarget(id)
        visibleIds.add(id)
        tabs.push({
          id,
          title: target?.getTitle() || info?.title || info?.url || 'New Tab',
          url: target?.getURL() || info?.url || 'about:blank',
          owner: 'agent',
          shared: false,
          attached: target !== null,
        })
      }
      for (const id of session.sharedTabs) {
        if (visibleIds.has(id) || parseExtensionTabId(id)) continue
        const info = this.directTargetInfo(id)
        const target = this.client?.attachedTarget(id)
        visibleIds.add(id)
        tabs.push({
          id,
          title: target?.getTitle() || info?.title || info?.url || 'Chrome tab',
          url: target?.getURL() || info?.url || 'about:blank',
          owner: 'user',
          shared: true,
          attached: target !== null,
        })
      }
    }
    let privateTabCount = 0
    if (connected && this.client) {
      // Count known page targets outside this session's visible set for the privacy footer.
      for (const id of this.knownPageIds()) {
        if (!visibleIds.has(id)) privateTabCount += 1
      }
    }
    return {
      sessionId,
      engine,
      connected,
      browserName: this.browserName,
      browserVersion: this.browserVersion,
      profileName: null,
      instanceId: null,
      control: this.deps.control(sessionId),
      agentTab: session?.agentTab ?? null,
      tabs,
      privateTabCount,
      error: connected ? null : this.lastError,
    }
  }

  private async registerNativeHostInternal(): Promise<void> {
    if (this.deps.registerHost) {
      const res = await this.deps.registerHost()
      this.nativeHostPath = res.hostPath
      this.nativeHostBrowsers = res.registeredBrowsers
      this.nativeHostRegistered = res.hostPath !== null && res.registeredBrowsers.length > 0
      return
    }
    if (!this.deps.helperBinaryPath) return
    const res = await registerNativeMessagingHosts({
      sourceBinaryPath: this.deps.helperBinaryPath,
      registerAllIfMissing: true,
    })
    this.nativeHostPath = res.hostPath
    this.nativeHostBrowsers = res.registeredBrowsers
    this.nativeHostRegistered = res.hostPath !== null && res.registeredBrowsers.length > 0
    if (res.error) {
      this.deps.log('warn', res.error)
    } else if (res.registeredBrowsers.length > 0) {
      this.deps.log(
        'info',
        `Registered sh.kettu.browser Native Messaging host for: ${res.registeredBrowsers.join(', ')}`,
      )
    }
  }

  private requireExtensionConnection(sessionId: string): ExtensionConnection {
    const session = this.sessions.get(sessionId)
    const conn = this.extensionServer.getConnection(session?.extensionInstanceId)
    if (!conn || !conn.alive) {
      throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
    }
    return conn
  }

  private waitForExtensionReconnect(
    preferredInstanceId: string | null,
  ): Promise<ExtensionConnection | null> {
    const immediate = this.extensionServer.getConnection(preferredInstanceId)
    if (immediate?.alive) {
      return Promise.resolve(immediate)
    }
    const waitMs = this.deps.extensionReconnectWaitMs ?? EXTENSION_RECONNECT_WAIT_MS
    if (waitMs <= 0) return Promise.resolve(null)
    return new Promise<ExtensionConnection | null>((resolve) => {
      const waiter = {
        instanceId: preferredInstanceId,
        resolve: (conn: ExtensionConnection | null) => {
          this.extensionReconnectWaiters.delete(waiter)
          resolve(conn)
        },
        timer: setTimeout(() => {
          this.extensionReconnectWaiters.delete(waiter)
          resolve(null)
        }, waitMs),
      }
      waiter.timer.unref?.()
      this.extensionReconnectWaiters.add(waiter)
    })
  }

  private async refreshExtensionTabs(conn: ExtensionConnection): Promise<ExtensionTabRecord[]> {
    const timeoutMs = this.deps.extensionTabsListTimeoutMs ?? EXTENSION_TABS_LIST_TIMEOUT_MS
    let res: { tabs?: ExtensionTabRecord[] }
    try {
      res = await conn.request<{ tabs?: ExtensionTabRecord[] }>('tabs.list', undefined, timeoutMs)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (conn.alive && /timed out/i.test(message)) {
        const probeTimeoutMs = this.deps.extensionTimeoutProbeMs ?? EXTENSION_TIMEOUT_PROBE_MS
        const probeOk = await conn
          .ping(probeTimeoutMs)
          .then(() => true)
          .catch(() => false)
        if (!probeOk && conn.alive) {
          this.extensionServer.evictConnection(conn, 'Extension request tabs.list timed out', {
            initiator: 'desktop',
            reason: 'request_timeout_probe_failed',
            exitCode: null,
          })
        }
      }
      throw error
    }
    const tabs = Array.isArray(res?.tabs) ? res.tabs : []
    const liveIds = new Set<string>()
    for (const tab of tabs) {
      liveIds.add(formatExtensionTabId(conn.instanceId, tab.tabId))
    }
    for (const [id, info] of this.extKnownTabs) {
      if (info.instanceId === conn.instanceId) {
        this.extKnownTabs.delete(id)
        if (!liveIds.has(id)) {
          this.clearExtensionTargetMapping(id)
        }
      }
    }
    for (const id of [...this.extToCdpTargetId.keys()]) {
      if (parseExtensionTabId(id)?.instanceId === conn.instanceId && !liveIds.has(id)) {
        this.clearExtensionTargetMapping(id)
      }
    }
    for (const tab of tabs) {
      const id = formatExtensionTabId(conn.instanceId, tab.tabId)
      const normalizedTargetId = normalizeReportedTargetId(tab.targetId)
      const entry: ExtensionKnownTab = { ...tab, instanceId: conn.instanceId }
      if (normalizedTargetId) entry.targetId = normalizedTargetId
      else delete entry.targetId
      this.extKnownTabs.set(id, entry)
      this.extTargets.get(id)?.updateMeta({
        url: tab.url,
        title: tab.title,
        ...(normalizedTargetId ? { cdpTargetId: normalizedTargetId } : {}),
      })
      if (normalizedTargetId) {
        this.recordExtensionTargetMapping(id, normalizedTargetId)
      }
    }
    return tabs
  }

  private async createExtensionTab(
    conn: ExtensionConnection,
    url: string,
    options: { background: boolean },
  ): Promise<string> {
    const res = await conn.request<{ tab?: ExtensionTabRecord }>('tabs.create', {
      url,
      active: !options.background,
    })
    const tab = res?.tab
    if (!tab || typeof tab.tabId !== 'number') {
      throw new ToolFailure('unavailable', 'Browser extension failed to create a new tab.')
    }
    const id = formatExtensionTabId(conn.instanceId, tab.tabId)
    const normalizedTargetId = normalizeReportedTargetId(tab.targetId)
    const entry: ExtensionKnownTab = { ...tab, url: tab.url || url, instanceId: conn.instanceId }
    if (normalizedTargetId) entry.targetId = normalizedTargetId
    else delete entry.targetId
    this.extKnownTabs.set(id, entry)
    if (normalizedTargetId) {
      this.recordExtensionTargetMapping(id, normalizedTargetId)
    }
    return id
  }

  private handleExtensionConnect(conn: ExtensionConnection, reconnectGapMs?: number | null): void {
    const details = [
      `v${conn.extensionVersion}`,
      ...(conn.hostPid !== null ? [`pid=${conn.hostPid}`] : []),
      ...(reconnectGapMs !== null && reconnectGapMs !== undefined
        ? [`reconnectGapMs=${reconnectGapMs}`]
        : []),
      ...(conn.reconnectReport?.reason ? [`extReason=${conn.reconnectReport.reason}`] : []),
      ...(conn.reconnectReport?.swRestarted ? ['swRestarted=true'] : []),
    ]
    this.deps.log(
      'info',
      `Extension connected: ${conn.browserName} · ${conn.profileName} (${details.join(', ')})`,
    )
    for (const waiter of [...this.extensionReconnectWaiters]) {
      if (waiter.instanceId === null || waiter.instanceId === conn.instanceId) {
        clearTimeout(waiter.timer)
        waiter.resolve(conn)
      }
    }
    this.deps.onExtensionConnectionsChanged?.('connect')
    this.emitAllSessions()
    void this.refreshExtensionTabs(conn)
      .then(() => {
        this.clearStaleExtensionOverlaysOnConnect(conn)
        this.emitAllSessions()
        this.syncExtensionStates()
      })
      .catch(() => {
        this.emitAllSessions()
      })
  }

  private handleExtensionDisconnect(
    conn: ExtensionConnection,
    info?: ExtensionDisconnectInfo,
  ): void {
    const details = info
      ? [
          `initiator=${info.initiator}`,
          `reason=${info.reason}`,
          ...(info.exitCode !== null ? [`exitCode=${info.exitCode}`] : []),
          ...(info.hostPid !== null ? [`pid=${info.hostPid}`] : []),
          `uptimeMs=${info.connectedDurationMs}`,
          `lastInboundAgoMs=${info.lastInboundAgoMs}`,
          ...(info.missedHeartbeats > 0 ? [`missedHeartbeats=${info.missedHeartbeats}`] : []),
          ...(info.lastPingLatencyMs !== null
            ? [`lastPingLatencyMs=${info.lastPingLatencyMs}`]
            : []),
        ]
      : []
    const summary =
      details.length > 0
        ? `Extension disconnected: ${conn.browserName} · ${conn.profileName} (${details.join(', ')})`
        : `Extension disconnected: ${conn.browserName} · ${conn.profileName}`
    this.deps.log(info && info.reason !== 'desktop_shutdown' ? 'warn' : 'info', summary)
    this.markInstanceOverlaysStaleOnDisconnect(conn.instanceId)
    const deadIds: string[] = []
    for (const [id, target] of this.extTargets) {
      if (target.instanceId === conn.instanceId) {
        deadIds.push(id)
        target.markDestroyed()
        this.extTargets.delete(id)
      }
    }
    for (const [id, info] of this.extKnownTabs) {
      if (info.instanceId === conn.instanceId) {
        deadIds.push(id)
        this.extKnownTabs.delete(id)
      }
    }
    for (const id of new Set(deadIds)) {
      this.recentCanceledByUserTakeovers.delete(id)
      this.tabProtection.clearTab(id)
      this.clearExtensionTargetMapping(id)
      this.clearPhysicalTabOwnerByTabId(id)
      this.bumpTargetGeneration(id)
      this.targetCleanups.get(id)?.()
      this.targetCleanups.delete(id)
      this.deps.forgetTarget(id)
    }
    for (const [extId, entry] of this.recentCanceledByUserTakeovers) {
      if (entry.instanceId === conn.instanceId) {
        this.recentCanceledByUserTakeovers.delete(extId)
      }
    }
    this.clearMappingsForInstance(conn.instanceId)
    for (const session of this.sessions.values()) {
      if (session.extensionInstanceId !== conn.instanceId) continue
      const hadAgent = session.agentTab !== null
      removeExtensionInstanceTabs(session, conn.instanceId)
      session.extensionInstanceId = null
      if (hadAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
    }
    this.pendingSharedTabs = this.pendingSharedTabs.filter(
      (id) => parseExtensionTabId(id)?.instanceId !== conn.instanceId,
    )
    this.deps.onExtensionConnectionsChanged?.('disconnect')
    this.emitAllSessions()
  }

  private handleExtensionCdpEvent(
    conn: ExtensionConnection,
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const extId = formatExtensionTabId(conn.instanceId, tabId)
    const target = this.extTargets.get(extId)
    if (!target) return
    target.dispatchEvent(method, params)
  }

  private clearAmbiguousDetachTakeoversForSession(sessionId: string): void {
    for (const [extId, entry] of this.recentCanceledByUserTakeovers) {
      if (entry.sessionId === sessionId) {
        this.recentCanceledByUserTakeovers.delete(extId)
      }
    }
  }

  private pruneAmbiguousDetachTakeovers(now = Date.now()): void {
    const windowMs = this.deps.tabSwitchDetachReconcileMs ?? TAB_SWITCH_DETACH_RECONCILE_MS
    for (const [extId, entry] of this.recentCanceledByUserTakeovers) {
      if (now - entry.at > windowMs) {
        this.recentCanceledByUserTakeovers.delete(extId)
      }
    }
  }

  private recordAmbiguousDetachTakeover(extId: string, entry: AmbiguousDetachTakeover): void {
    this.pruneAmbiguousDetachTakeovers(entry.at)
    this.recentCanceledByUserTakeovers.set(extId, entry)
  }

  private async verifyLegacyCanceledDetach(
    conn: ExtensionConnection,
    extId: string,
    tabId: number,
    ownerSession: ExternalSession,
    expectedSessionGen: number,
    expectedTargetGen: number,
  ): Promise<void> {
    if (!conn.alive) return
    let res: { tabs?: ExtensionTabRecord[] } | null
    try {
      res = await conn.request<{ tabs?: ExtensionTabRecord[] }>(
        'tabs.list',
        undefined,
        LEGACY_DETACH_PROBE_TIMEOUT_MS,
      )
    } catch {
      return
    }
    const tabs = Array.isArray(res?.tabs) ? res.tabs : []
    for (const tab of tabs) {
      const id = formatExtensionTabId(conn.instanceId, tab.tabId)
      const prev = this.extKnownTabs.get(id)
      const normalizedTargetId = normalizeReportedTargetId(tab.targetId)
      const entry: ExtensionKnownTab = { ...tab, instanceId: conn.instanceId }
      if (normalizedTargetId) entry.targetId = normalizedTargetId
      else if (prev?.targetId) entry.targetId = prev.targetId
      else delete entry.targetId
      this.extKnownTabs.set(id, entry)
    }
    const match = tabs.find((tab) => tab.tabId === tabId)
    if (!match || match.active !== true) return
    if (
      this.sessions.get(ownerSession.sessionId) !== ownerSession ||
      ownerSession.generation !== expectedSessionGen ||
      ownerSession.agentTab !== extId ||
      !this.isTabCompatibleWithSession(ownerSession, extId) ||
      this.targetGeneration(extId) !== expectedTargetGen ||
      this.deps.control(ownerSession.sessionId).kind !== 'agent'
    ) {
      return
    }
    const wasKeptBefore = ownerSession.keptTabs.has(extId)
    const changed = this.deps.userTakeOver(ownerSession.sessionId, extId)
    const after = this.deps.control(ownerSession.sessionId)
    if ((changed === true || changed === undefined) && after.kind === 'you') {
      this.recordAmbiguousDetachTakeover(extId, {
        sessionId: ownerSession.sessionId,
        instanceId: conn.instanceId,
        tabId,
        windowId: match.windowId ?? null,
        sessionGeneration: ownerSession.generation,
        takeOverSince: after.since,
        wasKeptBefore,
        at: Date.now(),
      })
    }
    this.emitAllSessions()
    this.syncExtensionStates()
  }

  private handleExtensionDebuggerDetached(
    conn: ExtensionConnection,
    tabId: number,
    reason: string,
    meta?: ExtensionDebuggerDetachMeta,
  ): void {
    const extId = formatExtensionTabId(conn.instanceId, tabId)
    const detachTargetGen = this.bumpTargetGeneration(extId)
    const target = this.extTargets.get(extId)
    target?.markDetached()
    this.targetCleanups.get(extId)?.()
    this.targetCleanups.delete(extId)
    this.deps.forgetTarget(extId)
    if (meta?.targetId) {
      this.recordExtensionTargetMapping(extId, meta.targetId, { deferReconcile: true })
    }

    const decision = classifyExtensionDebuggerDetach(tabId, reason, meta)
    const ownerSession = this.findSessionByTabId(extId)
    const isControlledAgentTab =
      ownerSession !== null &&
      ownerSession.agentTab === extId &&
      this.isTabCompatibleWithSession(ownerSession, extId) &&
      this.deps.control(ownerSession.sessionId).kind === 'agent'

    if (isControlledAgentTab && decision === 'takeover_confirmed') {
      this.recentCanceledByUserTakeovers.delete(extId)
      this.deps.userTakeOver(ownerSession.sessionId, extId)
    } else if (isControlledAgentTab && decision === 'takeover_foreground_cancel') {
      const wasKeptBefore = ownerSession.keptTabs.has(extId)
      const changed = this.deps.userTakeOver(ownerSession.sessionId, extId)
      const after = this.deps.control(ownerSession.sessionId)
      if ((changed === true || changed === undefined) && after.kind === 'you') {
        const known = this.extKnownTabs.get(extId)
        this.recordAmbiguousDetachTakeover(extId, {
          sessionId: ownerSession.sessionId,
          instanceId: conn.instanceId,
          tabId,
          windowId: known?.windowId ?? null,
          sessionGeneration: ownerSession.generation,
          takeOverSince: after.since,
          wasKeptBefore,
          at: Date.now(),
        })
      }
    } else if (isControlledAgentTab && decision === 'verify_legacy_active') {
      void this.verifyLegacyCanceledDetach(
        conn,
        extId,
        tabId,
        ownerSession,
        ownerSession.generation,
        detachTargetGen,
      )
    }
    this.emitAllSessions()
    this.syncExtensionStates()
  }

  private handleExtensionTabActivated(
    conn: ExtensionConnection,
    tabId: number,
    windowId: number,
  ): void {
    const activatedExtId = formatExtensionTabId(conn.instanceId, tabId)
    for (const info of this.extKnownTabs.values()) {
      if (info.instanceId !== conn.instanceId) continue
      if (info.tabId === tabId) {
        info.windowId = windowId
        info.active = true
      } else if (info.windowId === windowId && info.active) {
        info.active = false
      }
    }
    for (const session of this.sessions.values()) {
      if (
        session.ownedTabs.includes(activatedExtId) &&
        session.backgroundCreatedTabs.has(activatedExtId)
      ) {
        session.keptTabs.add(activatedExtId)
      }
    }

    const now = Date.now()
    const windowMs = this.deps.tabSwitchDetachReconcileMs ?? TAB_SWITCH_DETACH_RECONCILE_MS
    this.pruneAmbiguousDetachTakeovers(now)

    let revertedAny = false
    for (const [extId, entry] of [...this.recentCanceledByUserTakeovers.entries()]) {
      if (entry.instanceId !== conn.instanceId) continue
      if (entry.tabId === tabId) continue
      if (entry.windowId !== null && entry.windowId !== windowId) continue
      if (now - entry.at > windowMs) {
        this.recentCanceledByUserTakeovers.delete(extId)
        continue
      }
      this.recentCanceledByUserTakeovers.delete(extId)
      const session = this.sessions.get(entry.sessionId)
      const control = this.deps.control(entry.sessionId)
      if (
        !session ||
        session.generation !== entry.sessionGeneration ||
        session.agentTab !== extId ||
        !this.isTabCompatibleWithSession(session, extId) ||
        control.kind !== 'you' ||
        control.since !== entry.takeOverSince
      ) {
        continue
      }
      const reverted = this.deps.revertUserTakeOver
        ? this.deps.revertUserTakeOver(entry.sessionId, extId)
        : this.deps.userHandBack(entry.sessionId, extId)
      if (reverted !== false) {
        if (!entry.wasKeptBefore) {
          session.keptTabs.delete(extId)
          this.tabProtection.unmarkUserProtected(extId)
        }
        revertedAny = true
      }
    }

    if (revertedAny) {
      this.emitAllSessions()
      this.syncExtensionStates()
    }
  }

  private handleExtensionTabUpdated(conn: ExtensionConnection, tab: ExtensionTabRecord): void {
    const extId = formatExtensionTabId(conn.instanceId, tab.tabId)
    const prev = this.extKnownTabs.get(extId)
    const url = tab.url || prev?.url || ''
    const urlChanged = Boolean(url && prev?.url && url !== prev.url)
    const normalizedTargetId = normalizeReportedTargetId(tab.targetId)
    const entry: ExtensionKnownTab = { ...tab, url, instanceId: conn.instanceId }
    if (normalizedTargetId) entry.targetId = normalizedTargetId
    else if (prev?.targetId) entry.targetId = prev.targetId
    else delete entry.targetId
    this.extKnownTabs.set(extId, entry)
    this.extTargets.get(extId)?.updateMeta({
      url,
      title: tab.title,
      ...(normalizedTargetId ? { cdpTargetId: normalizedTargetId } : {}),
    })
    if (normalizedTargetId) {
      this.recordExtensionTargetMapping(extId, normalizedTargetId)
    }
    if (prev?.inKettuGroup && !tab.inKettuGroup) {
      let promoted = false
      for (const session of this.sessions.values()) {
        if (promoteUngroupedTabToUser(session, extId)) {
          promoted = true
        }
      }
      if (promoted) this.syncExtensionStates()
    }
    if (this.pendingExtensionOverlayResyncs.has(extId)) {
      void this.resyncExtensionTabOverlay(extId, { allowRetry: false })
    } else if (urlChanged) {
      const owner = this.findActiveControllerSession(extId)
      if (
        owner &&
        owner.agentTab === extId &&
        this.engineOf(owner.sessionId) === 'extension' &&
        !this.pendingDetaches.has(extId)
      ) {
        const ext = this.extTargets.get(extId)
        const control = this.deps.control(owner.sessionId)
        if ((!ext || !ext.isAttached()) && control.kind !== 'idle') {
          void this.resyncExtensionTabOverlay(extId, { allowRetry: false })
        }
      }
    }
    this.emitAllSessions()
  }

  private handleExtensionTabRemoved(conn: ExtensionConnection, tabId: number): void {
    const extId = formatExtensionTabId(conn.instanceId, tabId)
    this.recentCanceledByUserTakeovers.delete(extId)
    this.tabProtection.clearTab(extId)
    this.clearExtensionOverlayTracking(extId)
    this.clearExtensionTargetMapping(extId)
    this.clearPhysicalTabOwnerByTabId(extId)
    this.bumpTargetGeneration(extId)
    this.pendingSharedTabs = this.pendingSharedTabs.filter((id) => id !== extId)
    this.prunePendingEndedOwnedTab(extId)
    this.extKnownTabs.delete(extId)
    const target = this.extTargets.get(extId)
    target?.markDestroyed()
    this.extTargets.delete(extId)
    this.targetCleanups.get(extId)?.()
    this.targetCleanups.delete(extId)
    this.deps.forgetTarget(extId)

    for (const session of this.sessions.values()) {
      const wasAgent = session.agentTab === extId
      const had = session.ownedTabs.includes(extId) || session.sharedTabs.includes(extId)
      if (!had) continue
      removeTabFromSession(session, extId)
      if (wasAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
      this.emitSession(session.sessionId)
    }
    this.syncExtensionStates()
  }

  /**
   * 外部浏览器已统一采用严格锁屏互斥：智能体控制期间由护盾拦截网页输入，不再因旧版扩展
   * 上报的页面交互或异步 CDP 注入竞态自动抢权；必须由用户显式点击「接管」才切换控制权。
   */
  private handleExtensionUserInteract(): void {
    return
  }

  private handleExtensionUserAction(
    conn: ExtensionConnection,
    action: ExtensionUserAction,
    data: { tabId?: number; targetId?: string; profileName?: string },
  ): void {
    if (action === 'focusKettu') {
      this.deps.focusKettu?.()
      return
    }
    if (action === 'openExtensionUpdate') {
      this.deps.focusKettu?.()
      this.deps.onOpenExtensionUpdate?.(conn)
      return
    }
    if (action === 'renameProfile') {
      this.emitAllSessions()
      return
    }
    const extId =
      typeof data.tabId === 'number' ? formatExtensionTabId(conn.instanceId, data.tabId) : null
    if (extId && data.targetId) {
      this.recordExtensionTargetMapping(extId, data.targetId, {
        deferReconcile: action === 'shareTab',
      })
    }

    if (action === 'shareTab' && extId) {
      void this.handlePopupShareTab(conn, extId)
      return
    }
    if (action === 'revokeTab' && extId) {
      void this.handlePopupRevokeTab(extId)
      return
    }
    const targetSession = extId
      ? this.findSessionByTabId(extId)
      : this.resolveActiveExtensionSession()

    if (action === 'takeOver' || action === 'handBack') {
      const tabControlled =
        targetSession !== null &&
        (action === 'takeOver'
          ? extId !== null &&
            targetSession.agentTab === extId &&
            this.isTabCompatibleWithSession(targetSession, extId)
          : extId === null ||
            (targetSession.agentTab === extId &&
              this.isTabCompatibleWithSession(targetSession, extId)))
      if (!tabControlled) {
        if (typeof data.tabId === 'number') {
          void this.sendExtensionIdleOverlay(conn, data.tabId, {
            timeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
            allowRetry: true,
          })
        }
        this.syncExtensionStates()
        return
      }

      if (extId !== null) {
        this.extensionOverlayTabs.add(extId)
        this.recentCanceledByUserTakeovers.delete(extId)
      }
      const beforeKind = this.deps.control(targetSession.sessionId).kind
      let changed: boolean | void
      if (action === 'takeOver') {
        changed = this.deps.userTakeOver(targetSession.sessionId, extId!)
      } else if (beforeKind === 'asks') {
        changed = this.deps.userAnswerAsk(targetSession.sessionId, 'done', extId ?? undefined)
      } else {
        changed = this.deps.userHandBack(targetSession.sessionId, extId ?? undefined)
      }

      const afterControl = this.deps.control(targetSession.sessionId)
      const didTransition =
        changed === true || (changed === undefined && afterControl.kind !== beforeKind)
      const missingTargetForControlSync =
        typeof data.tabId === 'number' && extId !== null && !this.extTargets.has(extId)
      if (!didTransition || missingTargetForControlSync) {
        if (typeof data.tabId === 'number' && extId !== null) {
          void this.syncExtensionOverlayForSession(
            conn,
            data.tabId,
            extId,
            targetSession,
            afterControl,
            { allowRetry: true },
          )
        } else {
          this.resyncOverlay(targetSession.sessionId)
        }
        this.emitSession(targetSession.sessionId)
        this.syncExtensionStates()
      }
      return
    }

    if (action === 'detachTab' && extId) {
      this.recentCanceledByUserTakeovers.delete(extId)
      if (this.extTargets.has(extId)) {
        void this.detachTargetClean(extId)
      } else if (typeof data.tabId === 'number') {
        void this.sendExtensionIdleOverlay(conn, data.tabId, {
          timeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
          allowRetry: true,
        })
      }
      if (
        targetSession &&
        targetSession.agentTab === extId &&
        this.deps.control(targetSession.sessionId).kind === 'agent'
      ) {
        this.deps.userTakeOver(targetSession.sessionId, extId)
      }
      if (targetSession) {
        this.emitSession(targetSession.sessionId)
      }
      this.syncExtensionStates()
    }
  }

  /** 处理扩展弹窗点击「共享此标签给 Kettu」：绑定当前聚焦会话，无会话时暂存，隔离 Bot 明确拒绝。 */
  private async handlePopupShareTab(conn: ExtensionConnection, extId: string): Promise<void> {
    if (
      this.focusedSession &&
      this.isIsolated(this.focusedSession.sessionId, this.focusedSession.readOnly)
    ) {
      const known = this.extKnownTabs.get(extId)
      this.setActionFeedback(
        'error',
        'bot_isolated',
        'Isolated Bot sessions cannot use desktop browser tabs. Switch to a regular chat first.',
      )
      this.deps.onExternalNotice?.({
        kind: 'rejected',
        sessionId: this.focusedSession.sessionId,
        tabTitle: known?.title || known?.url || '',
        reason: 'bot-isolated',
      })
      this.syncExtensionStates()
      return
    }

    const sessionId = this.resolveTargetExtensionSessionId()
    if (!sessionId) {
      await this.stagePendingSharedTab(conn, extId)
      return
    }

    try {
      await this.shareTab(sessionId, extId, { makeActive: true })
      const info = this.extKnownTabs.get(extId)
      this.setActionFeedback('ok', 'shared', '')
      this.deps.onExternalNotice?.({
        kind: 'shared',
        sessionId,
        tabTitle: info?.title || info?.url || '',
      })
      this.syncExtensionStates()
    } catch (err) {
      const code =
        err instanceof ToolFailure
          ? err.code === 'not_allowed'
            ? 'protected_page'
            : err.code === 'no_page'
              ? 'tab_gone'
              : 'share_failed'
          : 'share_failed'
      const message = err instanceof Error ? err.message : String(err)
      this.deps.log('warn', `Popup shareTab failed: ${message}`)
      this.setActionFeedback('error', code, message)
      this.syncExtensionStates()
    }
  }

  /** 无聚焦普通会话时暂存共享标签，待用户打开或新建普通会话后自动认领绑定。 */
  private async stagePendingSharedTab(conn: ExtensionConnection, extId: string): Promise<void> {
    try {
      const ref = parseExtensionTabId(extId)
      if (!ref) return
      const tabs = await this.refreshExtensionTabs(conn)
      const info = tabs.find((tab) => tab.tabId === ref.tabId)
      if (!info) {
        this.setActionFeedback('error', 'tab_gone', 'That browser tab is no longer open.')
        this.syncExtensionStates()
        return
      }
      if (!isControllablePageUrl(info.url)) {
        this.setActionFeedback(
          'error',
          'protected_page',
          'Internal browser pages cannot be shared with agents.',
        )
        this.syncExtensionStates()
        return
      }
      if (!this.pendingSharedTabs.includes(extId)) {
        this.pendingSharedTabs.push(extId)
      }
      this.setActionFeedback('ok', 'pending_shared', '')
      this.deps.onExternalNotice?.({
        kind: 'pending-shared',
        sessionId: null,
        tabTitle: info.title || info.url || '',
      })
      this.syncExtensionStates()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.log('warn', `Stage pending shareTab failed: ${message}`)
      this.setActionFeedback('error', 'share_failed', message)
      this.syncExtensionStates()
    }
  }

  /** 处理扩展弹窗收回共享标签：同时清理已绑定会话和待绑定暂存队列。 */
  private async handlePopupRevokeTab(extId: string): Promise<void> {
    const info = this.extKnownTabs.get(extId)
    let removed = false
    if (this.pendingSharedTabs.includes(extId)) {
      this.pendingSharedTabs = this.pendingSharedTabs.filter((id) => id !== extId)
      removed = true
    }
    for (const session of this.sessions.values()) {
      if (session.sharedTabs.includes(extId)) {
        await this.revokeTab(session.sessionId, extId)
        removed = true
      }
    }
    if (removed) {
      this.setActionFeedback('ok', 'revoked', '')
      this.deps.onExternalNotice?.({
        kind: 'revoked',
        sessionId: this.resolveTargetExtensionSessionId(),
        tabTitle: info?.title || info?.url || '',
      })
    }
    this.syncExtensionStates()
  }

  private setActionFeedback(kind: 'ok' | 'error', code: string, message: string): void {
    this.actionFeedbackSeq += 1
    this.actionFeedback = {
      seq: this.actionFeedbackSeq,
      kind,
      code,
      message,
    }
  }

  private resolveTargetExtensionSessionId(): string | null {
    // 优先绑定桌面端当前聚焦的非只读普通会话；若渲染进程已同步且当前不在普通会话（如新建会话页），返回 null 以暂存待绑定。
    if (this.hasFocusedSessionSync) {
      if (
        this.focusedSession &&
        !this.isIsolated(this.focusedSession.sessionId, this.focusedSession.readOnly)
      ) {
        return this.focusedSession.sessionId
      }
      return null
    }
    if (
      this.activeExtensionSessionId &&
      this.engineOf(this.activeExtensionSessionId) === 'extension'
    ) {
      return this.activeExtensionSessionId
    }
    for (const [sid, mode] of this.sessionModes) {
      if (mode === 'extension' && !this.isIsolated(sid)) return sid
    }
    for (const session of this.sessions.values()) {
      if (this.engineOf(session.sessionId) === 'extension') return session.sessionId
    }
    return null
  }

  private resolveActiveExtensionSession(): ExternalSession | null {
    const sid = this.resolveTargetExtensionSessionId()
    return sid ? (this.sessions.get(sid) ?? null) : null
  }

  private findSessionByTabId(tabId: string): ExternalSession | null {
    return this.findActiveControllerSession(tabId)
  }

  private buildExtensionDesktopState(conn: ExtensionConnection): ExtensionDesktopStatePayload {
    const browserSettings = this.deps.settings().browser
    const sid = this.resolveTargetExtensionSessionId()
    const session = sid ? this.sessions.get(sid) : null
    const isSessionActiveForConn =
      sid !== null &&
      this.engineOf(sid) === 'extension' &&
      (!session?.extensionInstanceId || session.extensionInstanceId === conn.instanceId)
    const control = isSessionActiveForConn ? this.deps.control(sid) : { kind: 'idle' as const }

    const toNumeric = (ids: string[]): number[] => {
      const out: number[] = []
      for (const id of ids) {
        const parsed = parseExtensionTabId(id)
        if (parsed && parsed.instanceId === conn.instanceId && !out.includes(parsed.tabId)) {
          out.push(parsed.tabId)
        }
      }
      return out
    }
    const activeParsed =
      isSessionActiveForConn && session?.agentTab ? parseExtensionTabId(session.agentTab) : null
    const activeTabId =
      activeParsed && activeParsed.instanceId === conn.instanceId ? activeParsed.tabId : null
    const pendingForConn = toNumeric(this.pendingSharedTabs)
    const sessionSharedForConn =
      isSessionActiveForConn && session ? toNumeric(session.sharedTabs) : []
    const sharedTabIds = [...new Set([...sessionSharedForConn, ...pendingForConn])]
    const sessionTitle =
      sid && this.focusedSession?.sessionId === sid
        ? (this.focusedSession.title ?? this.deps.sessionLabel?.(sid) ?? null)
        : sid
          ? (this.deps.sessionLabel?.(sid) ?? null)
          : null
    const agentName =
      sid && this.focusedSession?.sessionId === sid
        ? (this.focusedSession.agentName ?? this.deps.agentLabel?.(sid) ?? 'Kettu Agent')
        : sid
          ? (this.deps.agentLabel?.(sid) ?? 'Kettu Agent')
          : null

    const tabControls: ExtensionTabControlPayload[] = []
    const seenControlTabs = new Set<number>()
    for (const candidate of this.sessions.values()) {
      if (this.engineOf(candidate.sessionId) !== 'extension') continue
      if (!candidate.agentTab) continue
      const parsed = parseExtensionTabId(candidate.agentTab)
      if (!parsed || parsed.instanceId !== conn.instanceId) continue
      if (!this.isTabCompatibleWithSession(candidate, candidate.agentTab)) continue
      const candidateControl = this.deps.control(candidate.sessionId)
      if (candidateControl.kind === 'idle') continue
      const activeOwner = this.findActiveControllerSession(candidate.agentTab)
      if (activeOwner && activeOwner.sessionId !== candidate.sessionId) continue
      if (seenControlTabs.has(parsed.tabId)) continue
      seenControlTabs.add(parsed.tabId)
      const candidateSessionTitle =
        this.focusedSession?.sessionId === candidate.sessionId
          ? (this.focusedSession.title ?? this.deps.sessionLabel?.(candidate.sessionId) ?? null)
          : (this.deps.sessionLabel?.(candidate.sessionId) ?? null)
      const candidateAgentName =
        this.focusedSession?.sessionId === candidate.sessionId
          ? (this.focusedSession.agentName ??
            this.deps.agentLabel?.(candidate.sessionId) ??
            'Kettu Agent')
          : (this.deps.agentLabel?.(candidate.sessionId) ?? 'Kettu Agent')
      tabControls.push({
        tabId: parsed.tabId,
        sessionId: candidate.sessionId,
        sessionTitle: candidateSessionTitle,
        agentName: candidateAgentName,
        controlKind: candidateControl.kind,
        controlReason: candidateControl.kind === 'asks' ? candidateControl.ask.reason : null,
      })
    }

    return {
      connected: true,
      appVersion: this.deps.appVersion ?? null,
      sessionId: sid,
      sessionTitle,
      agentName,
      controlKind: activeTabId !== null ? control.kind : 'idle',
      controlReason: activeTabId !== null && control.kind === 'asks' ? control.ask.reason : null,
      activeTabId,
      ownedTabIds: isSessionActiveForConn && session ? toNumeric(session.ownedTabs) : [],
      sharedTabIds,
      tabControls,
      isolateTabs: browserSettings.isolateTabs,
      autoTakeOverOnInteract: false,
      idleDetachMs: idleDetachMs(browserSettings.idleDetach),
      pendingShare: !sid && pendingForConn.length > 0,
      actionFeedback: this.actionFeedback,
      extensionUpdate: this.deps.extensionUpdateFor?.(conn) ?? null,
    }
  }

  private syncExtensionStates(): void {
    for (const conn of this.extensionServer.listConnections()) {
      conn.sendStateSync(this.buildExtensionDesktopState(conn))
    }
  }

  private knownPageIds(): string[] {
    if (!this.client) return []
    const ids: string[] = []
    for (const session of this.sessions.values()) {
      for (const id of [...session.ownedTabs, ...session.sharedTabs]) {
        if (this.client.knownTarget(id)?.type === 'page') ids.push(id)
      }
    }
    return [...new Set([...ids, ...this.allKnownPageTargets.keys()])]
  }

  private visibleTabs(sessionId: string): {
    id: string
    url: string
    title: string
    released: boolean
    by: 'agent' | 'user'
    usable: boolean
  }[] {
    const session = this.ensureSession(sessionId)
    const isolate = this.deps.settings().browser.isolateTabs
    const isExt = this.engineOf(sessionId) === 'extension'
    const result: {
      id: string
      url: string
      title: string
      released: boolean
      by: 'agent' | 'user'
      usable: boolean
    }[] = []
    const seen = new Set<string>()

    if (isExt) {
      const conn = this.extensionServer.getConnection(session.extensionInstanceId)
      for (const id of session.ownedTabs) {
        const parsed = parseExtensionTabId(id)
        if (!parsed || (conn && parsed.instanceId !== conn.instanceId)) continue
        const info = this.extKnownTabs.get(id)
        const target = this.extTargets.get(id)
        if (!info && !target) continue
        seen.add(id)
        result.push({
          id,
          url: target?.getURL() || info?.url || 'about:blank',
          title: target?.getTitle() || info?.title || '',
          released: false,
          by: 'agent',
          usable: true,
        })
      }
      for (const id of session.sharedTabs) {
        const parsed = parseExtensionTabId(id)
        if (seen.has(id) || !parsed || (conn && parsed.instanceId !== conn.instanceId)) continue
        const info = this.extKnownTabs.get(id)
        const target = this.extTargets.get(id)
        if (!info && !target) continue
        seen.add(id)
        result.push({
          id,
          url: target?.getURL() || info?.url || 'about:blank',
          title: target?.getTitle() || info?.title || '',
          released: false,
          by: 'user',
          usable: session.allowedTabs.has(id),
        })
      }
      if (!isolate && conn) {
        for (const [id, info] of this.extKnownTabs) {
          if (
            info.instanceId !== conn.instanceId ||
            seen.has(id) ||
            !isControllablePageUrl(info.url)
          ) {
            continue
          }
          seen.add(id)
          result.push({
            id,
            url: info.url || 'about:blank',
            title: info.title || '',
            released: false,
            by: 'user',
            usable: session.allowedTabs.has(id),
          })
        }
      }
      return result
    }

    for (const id of session.ownedTabs) {
      if (parseExtensionTabId(id)) continue
      const info = this.client?.knownTarget(id) ?? this.allKnownPageTargets.get(id)
      const target = this.client?.attachedTarget(id)
      if (!info && !target) continue
      seen.add(id)
      result.push({
        id,
        url: target?.getURL() || info?.url || 'about:blank',
        title: target?.getTitle() || info?.title || '',
        released: false,
        by: 'agent',
        usable: true,
      })
    }
    for (const id of session.sharedTabs) {
      if (seen.has(id) || parseExtensionTabId(id)) continue
      const info = this.client?.knownTarget(id) ?? this.allKnownPageTargets.get(id)
      const target = this.client?.attachedTarget(id)
      if (!info && !target) continue
      seen.add(id)
      result.push({
        id,
        url: target?.getURL() || info?.url || 'about:blank',
        title: target?.getTitle() || info?.title || '',
        released: false,
        by: 'user',
        usable: session.allowedTabs.has(id),
      })
    }
    if (!isolate) {
      for (const [id, info] of this.allKnownPageTargets) {
        if (seen.has(id) || !isControllablePageUrl(info.url)) continue
        seen.add(id)
        result.push({
          id,
          url: info.url || 'about:blank',
          title: info.title || '',
          released: false,
          by: 'user',
          usable: session.allowedTabs.has(id),
        })
      }
    }
    return result
  }

  private async ensureConnected(): Promise<ExternalCdpClient> {
    if (this.client?.isConnected()) return this.client
    if (this.connecting) return this.connecting
    this.connecting = (async () => {
      const discovered = await this.discoverPort()
      if (!discovered) {
        this.lastError = EXTERNAL_UNAVAILABLE
        throw new ToolFailure('unavailable', EXTERNAL_UNAVAILABLE)
      }
      const create =
        this.deps.createClient ??
        ((opts: ConstructorParameters<typeof ExternalCdpClient>[0]) => new ExternalCdpClient(opts))
      const client = create({
        wsUrl: discovered.wsUrl,
        onTargetCreated: (info) => this.handleTargetCreated(info),
        onTargetInfoChanged: (info) => this.handleTargetInfoChanged(info),
        onTargetDestroyed: (targetId) => this.handleTargetDestroyed(targetId),
        onSessionDetached: (_sessionId, targetId) => {
          if (targetId) this.handleTargetDetached(targetId)
        },
        onClose: (reason) => {
          if (this.client !== client) return
          this.client = null
          // Clean up direct-CDP targets only so active extension-side listeners stay intact.
          const directIds = new Set<string>([
            ...this.allKnownPageTargets.keys(),
            ...this.directOverlayWorlds.keys(),
          ])
          for (const id of this.targetCleanups.keys()) {
            if (parseExtensionTabId(id) === null) directIds.add(id)
          }
          this.allKnownPageTargets.clear()
          this.directOverlayWorlds.clear()
          for (const id of directIds) {
            this.bumpTargetGeneration(id)
            this.targetCleanups.get(id)?.()
            this.targetCleanups.delete(id)
            this.deps.forgetTarget(id)
          }
          this.stopDirectHeartbeatTimer()
          this.deps.log('info', `External Chrome disconnected: ${reason}`)
          this.emitAllSessions()
        },
      })
      const version = await client.connect()
      this.client = client
      this.activePort = discovered
      this.browserName = discovered.browserName
      this.browserVersion = version.product
      this.lastError = null
      this.allKnownPageTargets.clear()
      for (const info of await client.listPageTargets()) {
        this.allKnownPageTargets.set(info.targetId, info)
      }
      return client
    })()
    try {
      return await this.connecting
    } catch (error) {
      if (error instanceof ToolFailure) throw error
      const msg = error instanceof Error ? error.message : String(error)
      this.lastError = msg
      throw new ToolFailure('unavailable', msg)
    } finally {
      this.connecting = null
    }
  }

  private discoverPort(): Promise<DiscoveredActivePort | null> {
    return this.deps.discoverPort ? this.deps.discoverPort() : findActivePort(this.deps.env)
  }

  /**
   * Keeps a background tab drawing as if it were shown, without activating it. Otherwise Chrome
   * answers a mouse move there only after 5 s and a wheel event never. Ends with the attachment.
   */
  private async emulateFocus(target: ExternalCdpTarget | ExtensionCdpTarget): Promise<void> {
    await target
      .sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch(() => {})
  }

  private async ensureAttached(
    sessionId: string,
    targetId: string,
  ): Promise<ExternalCdpTarget | ExtensionCdpTarget> {
    const session = this.sessions.get(sessionId)
    if (!session || !this.sessionActivelyOwnsTab(sessionId, targetId)) {
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }
    const sessionGen = session.generation
    if (session.agentTab === targetId) {
      this.claimPhysicalTabOwner(session, targetId)
    }
    const peerTeardown = this.evictCrossChannelPeers(sessionId, targetId)
    if (peerTeardown) await peerTeardown
    await this.waitForPendingTeardown(sessionId, targetId)
    if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen)) {
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }

    const extRef = parseExtensionTabId(targetId)
    if (extRef) {
      const conn = this.extensionServer.getConnection(extRef.instanceId)
      if (!conn || !conn.alive) throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
      let target = this.extTargets.get(targetId)
      if (
        target &&
        !target.isDestroyed() &&
        target.isAttached() &&
        this.targetCleanups.has(targetId)
      ) {
        return target
      }
      if (!target || target.isDestroyed()) {
        const known = this.extKnownTabs.get(targetId)
        target = new ExtensionCdpTarget(conn, extRef.tabId, {
          url: known?.url ?? 'about:blank',
          title: known?.title ?? '',
          cdpTargetId: known?.targetId ?? this.extToCdpTargetId.get(targetId) ?? null,
        })
        this.extTargets.set(targetId, target)
      }
      await target.ensureAttached()
      await this.emulateFocus(target)
      const reportedCdpId = target.getCdpTargetId()
      if (reportedCdpId) {
        this.recordExtensionTargetMapping(targetId, reportedCdpId, { deferReconcile: true })
      }
      if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen) || target.isDestroyed()) {
        if (!this.isTabActivelyReferenced(targetId)) {
          void this.detachTargetClean(targetId)
        }
        throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
      }
      if (session.agentTab === targetId) {
        this.claimPhysicalTabOwner(session, targetId)
      }
      const latePeerTeardown = this.evictCrossChannelPeers(sessionId, targetId)
      if (latePeerTeardown) await latePeerTeardown
      await this.waitForPendingTeardown(sessionId, targetId)
      if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen) || target.isDestroyed()) {
        if (!this.isTabActivelyReferenced(targetId)) {
          void this.detachTargetClean(targetId)
        }
        throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
      }
      const attachGen = this.bumpTargetGeneration(targetId)
      const off = target.onMessage((method, params) => {
        if (this.targetGeneration(targetId) !== attachGen) return
        if (method === 'Page.javascriptDialogOpening') {
          if (!this.isTabActivelyReferenced(targetId)) return
          const type = typeof params.type === 'string' ? params.type : 'alert'
          const accept = type === 'alert' || type === 'beforeunload'
          void target.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => {})
          this.deps.dialogOpened(targetId, type, accept)
          return
        }
        if (method === 'Page.frameNavigated') {
          const frame = params.frame as { parentId?: string; url?: string } | undefined
          if (frame && !frame.parentId) {
            this.handleMainFrameNavigated('extension', targetId, target, attachGen, frame.url)
          }
          return
        }
        if (method === 'Page.navigatedWithinDocument' && typeof params.url === 'string') {
          target.updateMeta({ url: params.url })
          this.recordTabUrlMeta(targetId, params.url)
        }
      })
      this.targetCleanups.get(targetId)?.()
      this.targetCleanups.set(targetId, off)
      this.deps.watchTarget(targetId, target)
      this.deps.reattachedTarget(targetId, target)
      const initialUrl = target.getURL() || this.knownTabUrl(targetId)
      const skipInitialOverlay =
        (initialUrl !== '' && !isAllowedExternalUrl(initialUrl)) ||
        (this.deps.control(sessionId).kind === 'agent' &&
          this.urlNeedsOriginApproval(sessionId, initialUrl))
      if (skipInitialOverlay) {
        this.unapprovedOverlayTabs.add(targetId)
      } else {
        await this.syncOverlayForTab(sessionId, target, undefined, {
          sessionGeneration: sessionGen,
          targetGeneration: attachGen,
        })
      }
      if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen)) {
        throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
      }
      return target
    }

    const client = await this.ensureConnected()
    if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen)) {
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }
    const existing = client.attachedTarget(targetId)
    if (existing && !existing.isDestroyed() && this.targetCleanups.has(targetId)) return existing
    const target = await client.attachTarget(targetId)
    if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen) || target.isDestroyed()) {
      if (!this.isTabActivelyReferenced(targetId)) {
        void this.detachTargetClean(targetId)
      }
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }
    await target.sendCommand('Page.enable', {}).catch(() => {})
    await target.sendCommand('Runtime.enable', {}).catch(() => {})
    await this.emulateFocus(target)
    await target
      .sendCommand('Runtime.addBinding', {
        name: EXTERNAL_CONTROL_BINDING,
        executionContextName: EXTERNAL_ISOLATED_WORLD,
      })
      .catch(() => {})
    if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen) || target.isDestroyed()) {
      if (!this.isTabActivelyReferenced(targetId)) {
        void this.detachTargetClean(targetId)
      }
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }

    const attachGen = this.bumpTargetGeneration(targetId)
    const off = target.onMessage((method, params) => {
      if (this.targetGeneration(targetId) !== attachGen) return
      if (method === 'Page.javascriptDialogOpening') {
        if (!this.isTabActivelyReferenced(targetId)) return
        const type = typeof params.type === 'string' ? params.type : 'alert'
        const accept = type === 'alert' || type === 'beforeunload'
        void target.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => {})
        this.deps.dialogOpened(targetId, type, accept)
        return
      }
      if (method === 'Runtime.bindingCalled' && params.name === EXTERNAL_CONTROL_BINDING) {
        const raw = typeof params.payload === 'string' ? params.payload : ''
        const contextId =
          typeof params.executionContextId === 'number' ? params.executionContextId : undefined
        this.handleOverlayMessage(sessionId, targetId, raw, attachGen, contextId)
        return
      }
      if (method === 'Page.frameNavigated') {
        const frame = params.frame as { parentId?: string; url?: string } | undefined
        if (frame && !frame.parentId) {
          this.handleMainFrameNavigated('autoconnect', targetId, target, attachGen, frame.url)
        }
      }
    })
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.set(targetId, off)
    this.deps.watchTarget(targetId, target)
    this.deps.reattachedTarget(targetId, target)
    const initialUrl = target.getURL() || this.knownTabUrl(targetId)
    const skipInitialOverlay =
      (initialUrl !== '' && !isAllowedExternalUrl(initialUrl)) ||
      (this.deps.control(sessionId).kind === 'agent' &&
        this.urlNeedsOriginApproval(sessionId, initialUrl))
    if (skipInitialOverlay) {
      this.unapprovedOverlayTabs.add(targetId)
    } else {
      await this.syncOverlayForTab(sessionId, target, undefined, {
        sessionGeneration: sessionGen,
        targetGeneration: attachGen,
      })
    }
    if (!this.sessionActivelyOwnsTab(sessionId, targetId, sessionGen)) {
      throw new ToolFailure('no_page', 'This browser tab is no longer active in this session.')
    }
    return target
  }

  private handleMainFrameNavigated(
    sessionEngine: 'extension' | 'autoconnect',
    targetId: string,
    target: ExternalCdpTarget | ExtensionCdpTarget,
    attachGen: number,
    url: string | undefined,
  ): void {
    if (typeof url === 'string' && url !== '') {
      target.updateMeta({ url })
      this.recordTabUrlMeta(targetId, url)
    }
    if (sessionEngine === 'autoconnect') {
      const currentWorld = this.directOverlayWorlds.get(targetId)
      if (currentWorld && currentWorld.generation === attachGen) {
        this.directOverlayWorlds.delete(targetId)
      }
    }
    const owner = this.findActiveControllerSession(targetId)
    if (!owner || owner.agentTab !== targetId || this.engineOf(owner.sessionId) !== sessionEngine) {
      if (sessionEngine === 'autoconnect') this.syncDirectHeartbeatTimer()
      return
    }
    const currentUrl = url || target.getURL() || this.knownTabUrl(targetId)
    const controlKind = this.deps.control(owner.sessionId).kind
    if (currentUrl !== '' && !isAllowedExternalUrl(currentUrl)) {
      this.unapprovedOverlayTabs.add(targetId)
      if (controlKind === 'agent') {
        void target.sendCommand('Page.stopLoading', {}).catch(() => {})
      }
      this.emitSession(owner.sessionId)
      return
    }
    if (controlKind === 'agent' && this.urlNeedsOriginApproval(owner.sessionId, currentUrl)) {
      this.unapprovedOverlayTabs.add(targetId)
      this.emitSession(owner.sessionId)
      return
    }
    this.unapprovedOverlayTabs.delete(targetId)
    void this.syncOverlayForTab(owner.sessionId, target, undefined, {
      sessionGeneration: owner.generation,
      targetGeneration: attachGen,
    })
    this.emitSession(owner.sessionId)
  }

  private handleOverlayMessage(
    _attachingSessionId: string,
    targetId: string,
    raw: string,
    expectedTargetGeneration: number,
    bindingContextId?: number,
  ): void {
    if (parseExtensionTabId(targetId) !== null) return
    if (this.targetGeneration(targetId) !== expectedTargetGeneration) return
    const attached = this.client?.attachedTarget(targetId)
    if (!attached || attached.isDestroyed()) return
    if (bindingContextId !== undefined && !this.directOverlayWorlds.has(targetId)) {
      this.directOverlayWorlds.set(targetId, {
        contextId: bindingContextId,
        generation: expectedTargetGeneration,
      })
    }
    let parsed: { type?: string; conflictingHostId?: unknown }
    try {
      parsed = JSON.parse(raw) as { type?: string; conflictingHostId?: unknown }
    } catch {
      return
    }
    if (parsed.type === 'tab-visible') {
      this.tabProtection.markDirectBackgroundTabVisible(targetId)
      return
    }
    if (parsed.type === 'overlay-conflict') {
      if (typeof parsed.conflictingHostId === 'string') {
        this.arbitrateOverlayConflict('autoconnect', targetId, parsed.conflictingHostId)
      }
      return
    }
    if (parsed.type !== 'take-over' && parsed.type !== 'hand-back' && parsed.type !== 'done') {
      return
    }
    const owner = this.findActiveControllerSession(targetId)
    if (!owner || owner.agentTab !== targetId || this.engineOf(owner.sessionId) !== 'autoconnect') {
      void this.sendIdleOverlay(
        targetId,
        attached,
        expectedTargetGeneration,
        bindingContextId,
        true,
      )
      return
    }
    // Strict exclusive lock: only explicit Take over / Hand back / Done clicks mutate control.
    const beforeKind = this.deps.control(owner.sessionId).kind
    let changed: boolean | void
    if (parsed.type === 'take-over') {
      changed = this.deps.userTakeOver(owner.sessionId, targetId)
    } else if (parsed.type === 'hand-back') {
      changed =
        beforeKind === 'asks'
          ? this.deps.userAnswerAsk(owner.sessionId, 'done', targetId)
          : this.deps.userHandBack(owner.sessionId, targetId)
    } else {
      changed = this.deps.userAnswerAsk(owner.sessionId, 'done', targetId)
    }
    const afterControl = this.deps.control(owner.sessionId)
    const didTransition =
      changed === true || (changed === undefined && afterControl.kind !== beforeKind)
    if (!didTransition) {
      void this.syncOverlayForTab(owner.sessionId, attached, afterControl, {
        sessionGeneration: owner.generation,
        targetGeneration: expectedTargetGeneration,
        forceDirectWorld: true,
      })
      this.emitSession(owner.sessionId)
    }
  }

  private overlayLocale(): string | null {
    const lang = this.deps.settings().general.language
    return lang && lang !== 'system' ? lang : null
  }

  private overlayTheme(): 'light' | 'dark' | null {
    const theme = this.deps.settings().appearance.theme
    return theme === 'light' || theme === 'dark' ? theme : null
  }

  /** Re-syncs active direct overlays when Kettu's theme or language changes. */
  lookChanged(): void {
    for (const session of this.sessions.values()) {
      if (this.engineOf(session.sessionId) !== 'autoconnect') continue
      if (!session.agentTab || parseExtensionTabId(session.agentTab)) continue
      if (this.deps.control(session.sessionId).kind === 'idle') continue
      const target = this.tabTarget(session.agentTab)
      if (target && !target.isDestroyed()) {
        void this.syncOverlayForTab(session.sessionId, target, undefined, {
          sessionGeneration: session.generation,
          targetGeneration: this.targetGeneration(session.agentTab),
        })
      }
    }
  }

  private async syncOverlayForTab(
    sessionId: string,
    target: CdpTarget,
    override?: SurfaceControl,
    guard?: OverlaySyncGuard,
  ): Promise<void> {
    if (target.isDestroyed()) return
    const targetId = this.targetIdOf(target)
    const control = override ?? this.deps.control(sessionId)
    const isExplicitIdle = override?.kind === 'idle'

    const isStillValid = (): boolean => {
      if (target.isDestroyed()) return false
      if (targetId === null) return true
      if (
        guard?.targetGeneration !== undefined &&
        this.targetGeneration(targetId) !== guard.targetGeneration
      ) {
        return false
      }
      if (isExplicitIdle) return true
      if (control.kind !== 'idle' && this.pendingDetaches.has(targetId)) {
        return false
      }
      if (!this.sessionControlsTab(sessionId, targetId, guard?.sessionGeneration)) {
        return false
      }
      if (target instanceof ExtensionCdpTarget) {
        return guard?.allowDetachedExtension ? !target.isDestroyed() : target.isAttached()
      }
      if (target instanceof ExternalCdpTarget) {
        return this.client?.attachedTarget(target.targetId)?.sessionId === target.sessionId
      }
      return true
    }

    if (!isStillValid()) return

    const locale = this.overlayLocale()
    const theme = this.overlayTheme()

    if (target instanceof ExtensionCdpTarget) {
      const conn = this.extensionServer.getConnection(target.instanceId)
      if (!conn?.alive) return
      await this.sendExtensionOverlay(
        conn,
        target.tabId,
        target.id,
        {
          kind: control.kind,
          agentName:
            control.kind === 'idle' ? '' : this.deps.agentLabel?.(sessionId) || 'Kettu Agent',
          reason: control.kind === 'asks' ? control.ask.reason : null,
          locale,
        },
        { allowRetry: true },
      )
      return
    }

    const directId = target instanceof ExternalCdpTarget ? target.targetId : null
    const expectedGen =
      guard?.targetGeneration ?? (directId !== null ? this.targetGeneration(directId) : undefined)
    const isStillValidWithGen = (): boolean => {
      if (!isStillValid()) return false
      if (
        directId !== null &&
        expectedGen !== undefined &&
        this.targetGeneration(directId) !== expectedGen
      ) {
        return false
      }
      return true
    }

    const script = buildExternalOverlayScript({
      kind: control.kind,
      agentName: this.deps.agentLabel?.(sessionId) || 'Kettu Agent',
      reason: control.kind === 'asks' ? control.ask.reason : null,
      locale,
      theme,
    })
    try {
      const cachedWorld = directId ? this.directOverlayWorlds.get(directId) : undefined
      let contextId =
        cachedWorld && (expectedGen === undefined || cachedWorld.generation === expectedGen)
          ? cachedWorld.contextId
          : undefined
      if (contextId === undefined) {
        if (isExplicitIdle && !guard?.forceDirectWorld) return
        const tree = await target.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
          'Page.getFrameTree',
        )
        if (!isStillValidWithGen()) return
        const frameId = tree.frameTree?.frame?.id
        if (!frameId) return
        const world = await target.sendCommand<{ executionContextId?: number }>(
          'Page.createIsolatedWorld',
          { frameId, worldName: EXTERNAL_ISOLATED_WORLD, grantUniveralAccess: false },
        )
        if (!isStillValidWithGen()) return
        if (typeof world.executionContextId !== 'number') return
        contextId = world.executionContextId
        if (directId && expectedGen !== undefined) {
          this.directOverlayWorlds.set(directId, { contextId, generation: expectedGen })
        }
      }
      try {
        if (!isStillValidWithGen()) return
        await target.sendCommand('Runtime.evaluate', {
          contextId,
          expression: script,
          silent: true,
        })
      } catch {
        // 旧隔离世界失效（如页面刚刷新）时重建隔离世界再补发一次状态。
        if (directId) {
          const current = this.directOverlayWorlds.get(directId)
          if (current && current.contextId === contextId) {
            this.directOverlayWorlds.delete(directId)
          }
        }
        if (!isStillValidWithGen() || (isExplicitIdle && !guard?.forceDirectWorld)) return
        const tree = await target.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
          'Page.getFrameTree',
        )
        if (!isStillValidWithGen()) return
        const frameId = tree.frameTree?.frame?.id
        if (!frameId) return
        const world = await target.sendCommand<{ executionContextId?: number }>(
          'Page.createIsolatedWorld',
          { frameId, worldName: EXTERNAL_ISOLATED_WORLD, grantUniveralAccess: false },
        )
        if (!isStillValidWithGen()) return
        if (typeof world.executionContextId !== 'number') return
        if (directId && expectedGen !== undefined) {
          this.directOverlayWorlds.set(directId, {
            contextId: world.executionContextId,
            generation: expectedGen,
          })
        }
        if (!isStillValidWithGen()) return
        await target.sendCommand('Runtime.evaluate', {
          contextId: world.executionContextId,
          expression: script,
          silent: true,
        })
      }
      this.syncDirectHeartbeatTimer()
    } catch {
      // 页面处于跳转过渡或 about:blank 时允许静默跳过，待导航完成后再同步。
    }
  }

  /** 切换会话当前操作标签时，撤销旧标签的锁屏护盾并同步新标签的覆盖层状态，确保同一时刻仅锁定当前操作标签。 */
  private setAgentTab(session: ExternalSession, nextTabId: string | null): void {
    const prevTabId = session.agentTab
    session.agentTab = nextTabId
    if (prevTabId && prevTabId !== nextTabId) {
      this.clearPhysicalTabOwnerIfMatches(prevTabId, session.sessionId)
      this.reconcileOverlayForReleasedTab(prevTabId, session.sessionId)
    }
    if (
      nextTabId &&
      nextTabId !== prevTabId &&
      this.isTabCompatibleWithSession(session, nextTabId)
    ) {
      this.claimPhysicalTabOwner(session, nextTabId)
      const peerTeardown = this.evictCrossChannelPeers(session.sessionId, nextTabId)
      const nextTarget = this.tabTarget(nextTabId)
      if (nextTarget && !nextTarget.isDestroyed()) {
        const sessionGen = session.generation
        const targetGen = this.targetGeneration(nextTabId)
        const sync = (): void => {
          void this.syncOverlayForTab(session.sessionId, nextTarget, undefined, {
            sessionGeneration: sessionGen,
            targetGeneration: targetGen,
          })
        }
        if (peerTeardown) {
          void peerTeardown.then(sync)
        } else {
          sync()
        }
      }
    }
    this.syncDirectHeartbeatTimer()
  }

  private isLockedDirectSession(session: ExternalSession): boolean {
    if (this.engineOf(session.sessionId) !== 'autoconnect') return false
    if (!session.agentTab || parseExtensionTabId(session.agentTab)) return false
    if (this.deps.control(session.sessionId).kind !== 'agent') return false
    const physicalOwner = this.activePhysicalTabOwner(this.canonicalPhysicalTabId(session.agentTab))
    if (physicalOwner && physicalOwner.tabId !== session.agentTab) return false
    const target = this.client?.attachedTarget(session.agentTab)
    return Boolean(target && !target.isDestroyed())
  }

  /** 为 Chrome 直连模式下处于智能体锁定态的标签定时续约心跳，避免护盾看门狗误触发自毁。 */
  private syncDirectHeartbeatTimer(): void {
    let hasLockedDirectTab = false
    for (const session of this.sessions.values()) {
      if (this.isLockedDirectSession(session)) {
        hasLockedDirectTab = true
        break
      }
    }
    if (!hasLockedDirectTab) {
      this.stopDirectHeartbeatTimer()
      return
    }
    if (this.directHeartbeatTimer) return
    const intervalMs = this.deps.directOverlayHeartbeatMs ?? DIRECT_OVERLAY_HEARTBEAT_MS
    this.directHeartbeatTimer = setInterval(() => {
      let anyLocked = false
      for (const session of this.sessions.values()) {
        if (!this.isLockedDirectSession(session)) continue
        const tabId = session.agentTab!
        const target = this.client?.attachedTarget(tabId)
        if (!target || target.isDestroyed()) continue
        anyLocked = true
        const world = this.directOverlayWorlds.get(tabId)
        const sessionGen = session.generation
        const targetGen = this.targetGeneration(tabId)
        if (!world || world.generation !== targetGen) continue
        const { contextId } = world
        void target
          .sendCommand('Runtime.evaluate', {
            contextId,
            expression: buildExternalHeartbeatScript(),
            silent: true,
          })
          .catch(() => {
            const current = this.directOverlayWorlds.get(tabId)
            if (
              current &&
              current.contextId === contextId &&
              current.generation === targetGen &&
              this.sessionControlsTab(session.sessionId, tabId, sessionGen) &&
              this.targetGeneration(tabId) === targetGen
            ) {
              this.directOverlayWorlds.delete(tabId)
            }
          })
      }
      if (!anyLocked) {
        this.stopDirectHeartbeatTimer()
      }
    }, intervalMs)
    this.directHeartbeatTimer.unref?.()
  }

  private stopDirectHeartbeatTimer(): void {
    if (this.directHeartbeatTimer) {
      clearInterval(this.directHeartbeatTimer)
      this.directHeartbeatTimer = null
    }
  }

  private async navigateAndWait(target: CdpTarget, url: string): Promise<string[]> {
    const observedUrls: string[] = []
    let cancelWait = (): void => {}
    const loadDone = new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off()
        resolve()
      }
      cancelWait = finish
      const timer = setTimeout(finish, NAV_WAIT_MS)
      const off = target.onMessage((method, params) => {
        if (method === 'Page.frameNavigated') {
          const frame = params.frame as { parentId?: string; url?: string } | undefined
          if (frame && !frame.parentId && typeof frame.url === 'string' && frame.url !== '') {
            observedUrls.push(frame.url)
          }
          return
        }
        if (method === 'Page.loadEventFired' || method === 'Page.frameStoppedLoading') {
          finish()
        }
      })
    })
    try {
      const nav = await target.sendCommand<{ errorText?: string }>('Page.navigate', { url })
      if (nav?.errorText) {
        throw new ToolFailure('navigation_failed', `Failed to load ${url}: ${nav.errorText}`)
      }
      await loadDone
    } finally {
      cancelWait()
    }
    return observedUrls
  }

  private async runAndWaitForLoad(
    target: CdpTarget,
    action: () => Promise<unknown>,
  ): Promise<string[]> {
    const observedUrls: string[] = []
    let cancelWait = (): void => {}
    const loadDone = new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off()
        resolve()
      }
      cancelWait = finish
      const timer = setTimeout(finish, NAV_WAIT_MS)
      const off = target.onMessage((method, params) => {
        if (method === 'Page.frameNavigated') {
          const frame = params.frame as { parentId?: string; url?: string } | undefined
          if (frame && !frame.parentId && typeof frame.url === 'string' && frame.url !== '') {
            observedUrls.push(frame.url)
          }
          return
        }
        if (method === 'Page.loadEventFired' || method === 'Page.frameStoppedLoading') {
          finish()
        }
      })
    })
    try {
      await action()
      await loadDone
    } finally {
      cancelWait()
    }
    return observedUrls
  }

  private async requireAttachedAgentTab(
    sessionId: string,
  ): Promise<ExternalCdpTarget | ExtensionCdpTarget> {
    const tabId = this.agentTab(sessionId)
    if (!tabId) {
      throw new ToolFailure(
        'no_page',
        'This session has no Chrome tab yet. Use browser_navigate to open one.',
      )
    }
    return this.ensureAttached(sessionId, tabId)
  }

  private handleTargetCreated(info: RemoteTargetInfo): void {
    if (info.type !== 'page') return
    this.allKnownPageTargets.set(info.targetId, info)
    // Popups opened from a session's tab join that session and inherit shared/kept protection.
    if (info.openerId && (!info.url || isAllowedExternalUrl(info.url))) {
      const openerProtectedExternally = this.tabProtection.isTabProtectedAnywhere(info.openerId)
      for (const session of this.sessions.values()) {
        if (this.engineOf(session.sessionId) !== 'autoconnect') continue
        if (
          adoptDirectPopupTab(session, info.targetId, info.openerId, { openerProtectedExternally })
        ) {
          this.setAgentTab(session, info.targetId)
          void this.ensureAttached(session.sessionId, info.targetId).catch(() => {})
          break
        }
      }
    }
    this.emitAllSessions()
  }

  private directTargetInfo(
    targetId: string,
    client: ExternalCdpClient | null = this.client,
  ): RemoteTargetInfo | null {
    const clientInfo = client?.knownTarget(targetId) ?? null
    const fallbackInfo = this.allKnownPageTargets.get(targetId) ?? null
    if (clientInfo && clientInfo.url && clientInfo.url !== 'about:blank') return clientInfo
    return fallbackInfo ?? clientInfo
  }

  private handleTargetInfoChanged(info: RemoteTargetInfo): void {
    if (info.type !== 'page') return
    const prev = this.allKnownPageTargets.get(info.targetId)
    this.allKnownPageTargets.set(
      info.targetId,
      info.url || !prev?.url ? info : { ...info, url: prev.url },
    )
    this.emitAllSessions()
  }

  private handleTargetDestroyed(targetId: string): void {
    this.tabProtection.clearTab(targetId)
    this.clearMappingsForCdpTarget(targetId)
    this.clearPhysicalTabOwnerByTabId(targetId)
    this.bumpTargetGeneration(targetId)
    this.allKnownPageTargets.delete(targetId)
    this.prunePendingEndedOwnedTab(targetId)
    this.directOverlayWorlds.delete(targetId)
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    for (const session of this.sessions.values()) {
      const wasAgent = session.agentTab === targetId
      const had = session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)
      if (!had) continue
      removeTabFromSession(session, targetId)
      if (wasAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
      this.emitSession(session.sessionId)
    }
    this.syncDirectHeartbeatTimer()
  }

  private handleTargetDetached(targetId: string): void {
    this.bumpTargetGeneration(targetId)
    this.directOverlayWorlds.delete(targetId)
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    this.syncDirectHeartbeatTimer()
    this.emitAllSessions()
  }

  private scheduleIdleDetach(sessionId: string): void {
    this.clearIdleTimer(sessionId)
    const delay = idleDetachMs(this.deps.settings().browser.idleDetach)
    if (delay === null) return
    const session = this.sessions.get(sessionId)
    if (!session) return
    const scheduledGen = session.generation
    const run = (): void => {
      session.idleTimer = null
      if (this.sessions.get(sessionId) !== session || session.generation !== scheduledGen) return
      if (this.deps.control(sessionId).kind !== 'idle') return
      for (const tabId of [...session.ownedTabs, ...session.sharedTabs]) {
        if (!this.isTabCompatibleWithSession(session, tabId)) continue
        if (this.isTabActivelyReferenced(tabId, sessionId)) continue
        void this.detachTargetClean(tabId)
      }
      this.emitSession(sessionId)
      this.syncExtensionStates()
    }
    if (delay === 0) {
      run()
      return
    }
    session.idleTimer = setTimeout(run, delay)
    session.idleTimer.unref?.()
  }

  private clearIdleTimer(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (session?.idleTimer) {
      clearTimeout(session.idleTimer)
      session.idleTimer = null
    }
  }

  /** Detaches any active debugger session and closes an agent-owned tab in the external browser. */
  private async detachAndCloseTab(targetId: string, guard?: CloseTabGuard): Promise<void> {
    await this.detachTargetClean(targetId)
    if (this.tabProtection.shouldAbortCloseAfterDetach(targetId, guard)) return
    this.tabProtection.clearTab(targetId)

    const extRef = parseExtensionTabId(targetId)
    if (extRef) {
      this.clearExtensionOverlayTracking(targetId)
      this.clearExtensionTargetMapping(targetId)
      this.clearPhysicalTabOwnerByTabId(targetId)
      const target = this.extTargets.get(targetId)
      target?.markDestroyed()
      this.extTargets.delete(targetId)
      this.extKnownTabs.delete(targetId)
      const conn = this.extensionServer.getConnection(extRef.instanceId)
      if (conn?.alive) {
        await conn.request('tabs.close', { tabId: extRef.tabId }).catch(() => {})
      }
      return
    }

    this.clearMappingsForCdpTarget(targetId)
    this.clearPhysicalTabOwnerByTabId(targetId)
    this.allKnownPageTargets.delete(targetId)
    if (this.client?.isConnected()) {
      await this.client.closeTarget(targetId).catch(() => {})
    }
  }

  /** Rolls back a newly created blank tab when attach, control gating, or initial navigation fails. */
  private async rollbackCreatedTab(session: ExternalSession, tabId: string): Promise<void> {
    removeTabFromSession(session, tabId)
    if (session.agentTab === tabId) {
      this.setAgentTab(session, session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
    }
    await this.detachAndCloseTab(tabId)
    this.emitSession(session.sessionId)
    this.syncExtensionStates()
  }

  private cleanupTemporaryTabsOnTurnEnd(
    sessionId: string,
    expectedGeneration: number,
    expectedActivitySeq: number,
    candidates: readonly string[],
  ): Promise<void> {
    return this.tabProtection.cleanupTemporaryTabsOnTurnEnd(
      sessionId,
      expectedGeneration,
      expectedActivitySeq,
      candidates,
    )
  }

  private closeTemporaryTabsOnShutdown(): Promise<void> {
    return this.tabProtection.closeTemporaryTabsOnShutdown()
  }

  private async detachTargetClean(targetId: string): Promise<void> {
    const inflight = this.pendingDetaches.get(targetId)
    if (inflight) return inflight

    const releaseGen = this.bumpTargetGeneration(targetId)
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    const capturedWorld = this.directOverlayWorlds.get(targetId)
    this.directOverlayWorlds.delete(targetId)
    this.syncDirectHeartbeatTimer()

    const run = (async () => {
      const ext = this.extTargets.get(targetId)
      if (ext) {
        if (
          !ext.isDestroyed() &&
          (ext.isAttached() || this.hasStaleOrActiveExtensionOverlay(targetId))
        ) {
          await this.sendIdleOverlay(targetId, ext, releaseGen)
        }
        if (ext.isAttached() && this.targetGeneration(targetId) === releaseGen) {
          await ext.detach().catch(() => {})
        }
        return
      }
      const directTarget = this.client?.attachedTarget(targetId) ?? null
      if (directTarget && !directTarget.isDestroyed() && capturedWorld !== undefined) {
        await this.sendIdleOverlay(targetId, directTarget, releaseGen, capturedWorld.contextId)
      }
      if (
        directTarget &&
        !directTarget.isDestroyed() &&
        this.targetGeneration(targetId) === releaseGen &&
        this.tabProtection.shouldProbeDirectVisibilityOnDetach(targetId)
      ) {
        const state = await probeDirectTabVisibility(
          directTarget,
          DIRECT_VISIBILITY_PROBE_TIMEOUT_MS,
        )
        this.tabProtection.recordDirectVisibilityProbe(targetId, state)
      }
      if (this.targetGeneration(targetId) === releaseGen && this.client?.isConnected()) {
        await this.client.detachTarget(targetId).catch(() => {})
      }
    })()

    this.pendingDetaches.set(targetId, run)
    try {
      await run
    } finally {
      if (this.pendingDetaches.get(targetId) === run) {
        this.pendingDetaches.delete(targetId)
      }
    }
  }

  private targetGeneration(targetId: string): number {
    return this.targetGenerations.get(targetId) ?? 0
  }

  private bumpTargetGeneration(targetId: string): number {
    const next = ++this.nextGeneration
    this.targetGenerations.set(targetId, next)
    this.unapprovedOverlayTabs.delete(targetId)
    return next
  }

  private bumpSessionGeneration(session: ExternalSession): number {
    session.generation = ++this.nextGeneration
    return session.generation
  }

  private targetIdOf(target: CdpTarget): string | null {
    if (target instanceof ExtensionCdpTarget) return target.id
    if (target instanceof ExternalCdpTarget) return target.targetId
    return null
  }

  private resolvedExtensionInstanceId(session: ExternalSession): string | null {
    if (session.extensionInstanceId) return session.extensionInstanceId
    return this.extensionServer.getDefaultConnection()?.instanceId ?? null
  }

  private sessionReferencesTab(session: ExternalSession, targetId: string): boolean {
    return (
      session.agentTab === targetId ||
      session.ownedTabs.includes(targetId) ||
      session.sharedTabs.includes(targetId)
    )
  }

  private hasIncompatibleTabsForEngine(
    session: ExternalSession,
    engine: SessionBrowserEngine,
  ): boolean {
    const allTabs = [
      ...session.ownedTabs,
      ...session.sharedTabs,
      ...(session.agentTab ? [session.agentTab] : []),
    ]
    if (engine === 'builtin') {
      return allTabs.length > 0 || session.extensionInstanceId !== null
    }
    if (engine === 'autoconnect') {
      return (
        session.extensionInstanceId !== null ||
        allTabs.some((id) => parseExtensionTabId(id) !== null)
      )
    }
    return allTabs.some((id) => parseExtensionTabId(id) === null)
  }

  private isTabCompatibleWithSession(session: ExternalSession, targetId: string): boolean {
    const engine = this.engineOf(session.sessionId)
    const extRef = parseExtensionTabId(targetId)
    if (engine === 'extension') {
      if (!extRef) return false
      const activeInstanceId = this.resolvedExtensionInstanceId(session)
      return activeInstanceId === null || extRef.instanceId === activeInstanceId
    }
    if (engine === 'autoconnect') {
      return extRef === null
    }
    return false
  }

  private sessionActivelyOwnsTab(
    sessionId: string,
    targetId: string,
    expectedSessionGen?: number,
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    if (expectedSessionGen !== undefined && session.generation !== expectedSessionGen) return false
    if (!this.isTabCompatibleWithSession(session, targetId)) return false
    return this.sessionReferencesTab(session, targetId)
  }

  private sessionControlsTab(
    sessionId: string,
    targetId: string,
    expectedSessionGen?: number,
  ): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    if (expectedSessionGen !== undefined && session.generation !== expectedSessionGen) return false
    if (!this.isTabCompatibleWithSession(session, targetId)) return false
    if (session.agentTab !== targetId) return false
    const physicalOwner = this.activePhysicalTabOwner(this.canonicalPhysicalTabId(targetId))
    if (physicalOwner && physicalOwner.tabId !== targetId) return false
    return true
  }

  private isTabActivelyReferenced(targetId: string, excludeSessionId?: string): boolean {
    for (const session of this.sessions.values()) {
      if (excludeSessionId && session.sessionId === excludeSessionId) continue
      if (
        this.isTabCompatibleWithSession(session, targetId) &&
        this.sessionReferencesTab(session, targetId)
      ) {
        return true
      }
    }
    return false
  }

  private findChannelControllerSession(targetId: string): ExternalSession | null {
    let activeAgent: ExternalSession | null = null
    let idleAgent: ExternalSession | null = null
    let fallback: ExternalSession | null = null
    for (const session of this.sessions.values()) {
      if (!this.isTabCompatibleWithSession(session, targetId)) continue
      if (session.agentTab === targetId) {
        const isActive = this.deps.control(session.sessionId).kind !== 'idle'
        if (isActive) {
          if (!activeAgent || session.generation > activeAgent.generation) {
            activeAgent = session
          }
        } else if (!idleAgent || session.generation > idleAgent.generation) {
          idleAgent = session
        }
      } else if (!fallback && this.sessionReferencesTab(session, targetId)) {
        fallback = session
      }
    }
    return activeAgent ?? idleAgent ?? fallback
  }

  private findActiveControllerSession(targetId: string): ExternalSession | null {
    const physicalOwner = this.activePhysicalTabOwner(this.canonicalPhysicalTabId(targetId))
    if (physicalOwner) {
      if (physicalOwner.tabId !== targetId) return null
      const ownerSession = this.sessions.get(physicalOwner.sessionId)
      if (
        ownerSession &&
        this.isTabCompatibleWithSession(ownerSession, targetId) &&
        ownerSession.agentTab === targetId
      ) {
        return ownerSession
      }
    }
    return this.findChannelControllerSession(targetId)
  }

  private async waitForPendingTeardown(sessionId: string, targetId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    const waits: Promise<void>[] = []
    if (session?.pendingTeardown) waits.push(session.pendingTeardown)
    for (const eqId of this.equivalentTabIds(targetId)) {
      const targetDetach = this.pendingDetaches.get(eqId)
      if (targetDetach) waits.push(targetDetach)
    }
    if (waits.length === 0) return
    await Promise.allSettled(waits)
  }

  private canonicalPhysicalTabId(tabId: string): string {
    if (parseExtensionTabId(tabId) !== null) {
      return this.extToCdpTargetId.get(tabId) ?? tabId
    }
    return tabId
  }

  private equivalentTabIds(tabId: string): string[] {
    if (parseExtensionTabId(tabId) !== null) {
      const cdpId = this.extToCdpTargetId.get(tabId)
      if (!cdpId) return [tabId]
      const out = new Set<string>([tabId, cdpId])
      const peers = this.cdpToExtTabIds.get(cdpId)
      if (peers) {
        for (const peerId of peers) out.add(peerId)
      }
      return [...out]
    }
    const extIds = this.cdpToExtTabIds.get(tabId)
    if (!extIds || extIds.size === 0) return [tabId]
    return [tabId, ...extIds]
  }

  private peerChannelTabIds(tabId: string): string[] {
    return this.equivalentTabIds(tabId).filter((id) => id !== tabId)
  }

  private isChannelTargetLive(tabId: string): boolean {
    const ext = this.extTargets.get(tabId)
    if (ext) return !ext.isDestroyed() && ext.isAttached()
    const direct = this.client?.attachedTarget(tabId)
    return Boolean(direct && !direct.isDestroyed())
  }

  private activePhysicalTabOwner(physicalTabId: string): PhysicalTabOwner | null {
    const owner = this.physicalTabOwners.get(physicalTabId)
    if (!owner) return null
    const session = this.sessions.get(owner.sessionId)
    if (
      !session ||
      session.generation !== owner.generation ||
      this.engineOf(session.sessionId) !== owner.engine ||
      session.agentTab !== owner.tabId ||
      !this.isTabCompatibleWithSession(session, owner.tabId) ||
      this.canonicalPhysicalTabId(owner.tabId) !== physicalTabId
    ) {
      this.physicalTabOwners.delete(physicalTabId)
      return null
    }
    return owner
  }

  private claimPhysicalTabOwner(session: ExternalSession, tabId: string): void {
    const engine = this.engineOf(session.sessionId)
    if (engine !== 'autoconnect' && engine !== 'extension') return
    if (!this.isTabCompatibleWithSession(session, tabId)) return
    const physicalId = this.canonicalPhysicalTabId(tabId)
    this.physicalTabOwners.set(physicalId, {
      sessionId: session.sessionId,
      tabId,
      engine,
      generation: session.generation,
    })
  }

  private clearPhysicalTabOwnerIfMatches(tabId: string, sessionId: string): void {
    const physicalId = this.canonicalPhysicalTabId(tabId)
    const owner = this.physicalTabOwners.get(physicalId)
    if (owner && owner.tabId === tabId && owner.sessionId === sessionId) {
      this.physicalTabOwners.delete(physicalId)
    }
  }

  private clearPhysicalTabOwnerByTabId(tabId: string): void {
    for (const [physicalId, owner] of this.physicalTabOwners) {
      if (owner.tabId === tabId || physicalId === tabId) {
        this.physicalTabOwners.delete(physicalId)
      }
    }
  }

  private recordExtensionTargetMapping(
    extId: string,
    rawTargetId: unknown,
    options?: { deferReconcile?: boolean },
  ): void {
    const nextTargetId = normalizeReportedTargetId(rawTargetId)
    if (!nextTargetId) return
    const parsed = parseExtensionTabId(extId)
    if (!parsed) return

    const prevTargetId = this.extToCdpTargetId.get(extId)
    if (prevTargetId === nextTargetId) {
      this.extTargets.get(extId)?.updateMeta({ cdpTargetId: nextTargetId })
      const known = this.extKnownTabs.get(extId)
      if (known) known.targetId = nextTargetId
      return
    }

    if (prevTargetId) {
      const prevSet = this.cdpToExtTabIds.get(prevTargetId)
      if (prevSet) {
        prevSet.delete(extId)
        if (prevSet.size === 0) this.cdpToExtTabIds.delete(prevTargetId)
      }
    }

    // Within the same browser profile instance, one CDP page target belongs to one tabId at a time.
    const existingForCdp = this.cdpToExtTabIds.get(nextTargetId)
    if (existingForCdp) {
      for (const otherExtId of [...existingForCdp]) {
        if (
          otherExtId !== extId &&
          parseExtensionTabId(otherExtId)?.instanceId === parsed.instanceId
        ) {
          existingForCdp.delete(otherExtId)
          if (this.extToCdpTargetId.get(otherExtId) === nextTargetId) {
            this.extToCdpTargetId.delete(otherExtId)
          }
        }
      }
    }

    this.extToCdpTargetId.set(extId, nextTargetId)
    let extSet = this.cdpToExtTabIds.get(nextTargetId)
    if (!extSet) {
      extSet = new Set<string>()
      this.cdpToExtTabIds.set(nextTargetId, extSet)
    }
    extSet.add(extId)
    this.extTargets.get(extId)?.updateMeta({ cdpTargetId: nextTargetId })
    const known = this.extKnownTabs.get(extId)
    if (known) known.targetId = nextTargetId

    // Migrate any unmapped or previous-targetId physical ownership entry onto the new CDP targetId.
    const unmappedOwner = this.physicalTabOwners.get(extId)
    const prevOwner = prevTargetId ? this.physicalTabOwners.get(prevTargetId) : undefined
    const migrated =
      unmappedOwner && unmappedOwner.tabId === extId
        ? unmappedOwner
        : prevOwner && prevOwner.tabId === extId
          ? prevOwner
          : null
    if (unmappedOwner && unmappedOwner.tabId === extId) {
      this.physicalTabOwners.delete(extId)
    }
    if (prevTargetId && prevOwner && prevOwner.tabId === extId) {
      this.physicalTabOwners.delete(prevTargetId)
    }
    if (migrated) {
      const existingOwner = this.activePhysicalTabOwner(nextTargetId)
      if (!existingOwner) {
        this.physicalTabOwners.set(nextTargetId, migrated)
      } else {
        const migratedActive = this.deps.control(migrated.sessionId).kind !== 'idle'
        const existingActive = this.deps.control(existingOwner.sessionId).kind !== 'idle'
        if (
          (migratedActive && !existingActive) ||
          (migratedActive === existingActive && migrated.generation > existingOwner.generation)
        ) {
          this.physicalTabOwners.set(nextTargetId, migrated)
        }
      }
    }

    if (!options?.deferReconcile) {
      this.reconcileCrossChannelConflictIfLive(extId)
    }
  }

  private clearExtensionTargetMapping(extId: string): void {
    const cdpId = this.extToCdpTargetId.get(extId)
    this.extToCdpTargetId.delete(extId)
    if (cdpId) {
      const set = this.cdpToExtTabIds.get(cdpId)
      if (set) {
        set.delete(extId)
        if (set.size === 0) this.cdpToExtTabIds.delete(cdpId)
      }
    }
  }

  private clearMappingsForCdpTarget(cdpTargetId: string): void {
    const extIds = this.cdpToExtTabIds.get(cdpTargetId)
    if (!extIds) return
    for (const extId of extIds) {
      if (this.extToCdpTargetId.get(extId) === cdpTargetId) {
        this.extToCdpTargetId.delete(extId)
      }
    }
    this.cdpToExtTabIds.delete(cdpTargetId)
  }

  private clearMappingsForInstance(instanceId: string): void {
    for (const extId of [...this.extToCdpTargetId.keys()]) {
      if (parseExtensionTabId(extId)?.instanceId === instanceId) {
        this.clearExtensionTargetMapping(extId)
      }
    }
  }

  private revokeTabFromSessions(tabId: string): boolean {
    let changed = false
    for (const session of this.sessions.values()) {
      const wasAgent = session.agentTab === tabId
      const had =
        wasAgent || session.ownedTabs.includes(tabId) || session.sharedTabs.includes(tabId)
      if (!had) continue
      changed = true
      this.bumpSessionGeneration(session)
      removeTabFromSession(session, tabId)
      if (wasAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
      this.emitSession(session.sessionId)
    }
    return changed
  }

  /**
   * Enforces cross-channel physical tab exclusion before a channel attaches or locks a tab:
   * revokes peer-channel controllers/references on the same CDP targetId, sends idle overlays,
   * removes listeners, and detaches peer targets. Returns null when no peer teardown is needed.
   */
  private evictCrossChannelPeers(
    _claimingSessionId: string,
    claimingTabId: string,
  ): Promise<void> | null {
    const peers = this.peerChannelTabIds(claimingTabId)
    if (peers.length === 0) return null

    const teardownTasks: Promise<void>[] = []
    let mutatedSessions = false
    for (const peerId of peers) {
      const currentOwner = this.physicalTabOwners.get(this.canonicalPhysicalTabId(peerId))
      if (currentOwner?.tabId === peerId) {
        this.physicalTabOwners.delete(this.canonicalPhysicalTabId(peerId))
      }
      if (this.revokeTabFromSessions(peerId)) {
        mutatedSessions = true
      }
      if (
        this.isChannelTargetLive(peerId) ||
        this.targetCleanups.has(peerId) ||
        this.directOverlayWorlds.has(peerId) ||
        this.pendingDetaches.has(peerId)
      ) {
        teardownTasks.push(this.detachTargetClean(peerId))
      }
    }

    if (mutatedSessions || teardownTasks.length > 0) {
      this.syncDirectHeartbeatTimer()
      this.syncExtensionStates()
    }
    if (teardownTasks.length === 0) return null
    return Promise.all(teardownTasks).then(() => {})
  }

  private handleExtensionOverlayConflict(
    conn: ExtensionConnection,
    conflict: ExtensionOverlayConflict,
  ): void {
    const extId = formatExtensionTabId(conn.instanceId, conflict.tabId)
    const target = this.extTargets.get(extId)
    if (!target || target.isDestroyed() || !target.isAttached()) return
    if (conflict.targetId) {
      this.recordExtensionTargetMapping(extId, conflict.targetId, { deferReconcile: true })
    }
    this.arbitrateOverlayConflict('extension', extId, conflict.conflictingHostId)
  }

  /**
   * Arbitrates an overlay conflict reported over either trusted isolated-world channel.
   * Verifies main-process authoritative state so webpage-spoofed DOM host IDs never revoke a
   * legitimate controller; only tears down non-authoritative channels that actually exist.
   */
  private arbitrateOverlayConflict(
    reporterChannel: 'autoconnect' | 'extension',
    reporterTabId: string,
    conflictingHostId: string,
  ): void {
    const expectedPeerHostId =
      reporterChannel === 'autoconnect' ? EXTENSION_OVERLAY_HOST_ID : EXTERNAL_OVERLAY_HOST_ID
    if (conflictingHostId !== expectedPeerHostId) return
    if (!this.isChannelTargetLive(reporterTabId)) return

    const livePeers = this.peerChannelTabIds(reporterTabId).filter(
      (id) => this.isChannelTargetLive(id) || this.findChannelControllerSession(id) !== null,
    )
    if (livePeers.length === 0) return

    this.reconcileConflictingChannelTargets(this.canonicalPhysicalTabId(reporterTabId), [
      reporterTabId,
      ...livePeers,
    ])
  }

  private reconcileCrossChannelConflictIfLive(tabId: string): void {
    const candidates = this.equivalentTabIds(tabId).filter(
      (id) => this.isChannelTargetLive(id) || this.findChannelControllerSession(id) !== null,
    )
    if (candidates.length < 2) return
    this.reconcileConflictingChannelTargets(this.canonicalPhysicalTabId(tabId), candidates)
  }

  private resolveAuthoritativeTabId(
    physicalId: string,
    candidates: readonly string[],
  ): string | null {
    if (candidates.length === 0) return null
    const owner = this.activePhysicalTabOwner(physicalId)
    const activeControllers: { tabId: string; session: ExternalSession; active: boolean }[] = []
    for (const tabId of candidates) {
      const controller = this.findChannelControllerSession(tabId)
      if (controller && controller.agentTab === tabId) {
        activeControllers.push({
          tabId,
          session: controller,
          active: this.deps.control(controller.sessionId).kind !== 'idle',
        })
      }
    }
    if (owner && candidates.includes(owner.tabId)) {
      const ownerActive = this.deps.control(owner.sessionId).kind !== 'idle'
      if (ownerActive || !activeControllers.some((entry) => entry.active)) {
        return owner.tabId
      }
    }
    if (activeControllers.length > 0) {
      activeControllers.sort((a, b) => {
        if (a.active !== b.active) return a.active ? -1 : 1
        if (a.session.generation !== b.session.generation) {
          return b.session.generation - a.session.generation
        }
        return this.targetGeneration(b.tabId) - this.targetGeneration(a.tabId)
      })
      return activeControllers[0]!.tabId
    }
    const sorted = [...candidates].sort((a, b) => {
      const aRef = this.isTabActivelyReferenced(a)
      const bRef = this.isTabActivelyReferenced(b)
      if (aRef !== bRef) return aRef ? -1 : 1
      return this.targetGeneration(b) - this.targetGeneration(a)
    })
    return sorted[0] ?? null
  }

  private reconcileConflictingChannelTargets(
    physicalId: string,
    candidates: readonly string[],
  ): void {
    const unique = [...new Set(candidates)]
    if (unique.length < 2) return
    const winner = this.resolveAuthoritativeTabId(physicalId, unique)
    if (!winner) return

    let mutatedSessions = false
    for (const tabId of unique) {
      if (tabId === winner) continue
      this.clearPhysicalTabOwnerByTabId(tabId)
      if (this.revokeTabFromSessions(tabId)) {
        mutatedSessions = true
      }
      if (
        this.isChannelTargetLive(tabId) ||
        this.targetCleanups.has(tabId) ||
        this.directOverlayWorlds.has(tabId)
      ) {
        void this.detachTargetClean(tabId)
      }
    }

    const winnerController = this.findChannelControllerSession(winner)
    if (winnerController && winnerController.agentTab === winner) {
      this.claimPhysicalTabOwner(winnerController, winner)
    }
    this.syncDirectHeartbeatTimer()
    if (mutatedSessions) {
      this.syncExtensionStates()
    }
  }

  private overlayTarget(tabId: string): CdpTarget | null {
    const ext = this.extTargets.get(tabId)
    if (ext && !ext.isDestroyed()) return ext
    return this.client?.attachedTarget(tabId) ?? null
  }

  private hasStaleOrActiveExtensionOverlay(tabId: string): boolean {
    return this.extensionOverlayTabs.has(tabId) || this.pendingExtensionOverlayResyncs.has(tabId)
  }

  private clearExtensionOverlayRetryTimer(extId: string): void {
    const timer = this.extensionOverlayRetryTimers.get(extId)
    if (timer) {
      clearTimeout(timer)
      this.extensionOverlayRetryTimers.delete(extId)
    }
  }

  private clearExtensionOverlayTracking(extId: string): void {
    this.clearExtensionOverlayRetryTimer(extId)
    this.extensionOverlayTabs.delete(extId)
    this.staleExtensionOverlayTabs.delete(extId)
    this.pendingExtensionOverlayResyncs.delete(extId)
    this.extensionOverlaySeq.delete(extId)
  }

  private markInstanceOverlaysStaleOnDisconnect(instanceId: string): void {
    for (const [extId, timer] of [...this.extensionOverlayRetryTimers.entries()]) {
      if (parseExtensionTabId(extId)?.instanceId === instanceId) {
        clearTimeout(timer)
        this.extensionOverlayRetryTimers.delete(extId)
      }
    }
    for (const extId of [...this.extensionOverlayTabs]) {
      if (parseExtensionTabId(extId)?.instanceId === instanceId) {
        this.extensionOverlayTabs.delete(extId)
        this.staleExtensionOverlayTabs.add(extId)
      }
    }
    for (const extId of [...this.pendingExtensionOverlayResyncs]) {
      if (parseExtensionTabId(extId)?.instanceId === instanceId) {
        this.pendingExtensionOverlayResyncs.delete(extId)
        this.staleExtensionOverlayTabs.add(extId)
      }
    }
    for (const extId of [...this.extensionOverlaySeq.keys()]) {
      if (parseExtensionTabId(extId)?.instanceId === instanceId) {
        this.extensionOverlaySeq.delete(extId)
      }
    }
  }

  private clearStaleExtensionOverlaysOnConnect(conn: ExtensionConnection): void {
    for (const extId of [...this.staleExtensionOverlayTabs]) {
      const parsed = parseExtensionTabId(extId)
      if (!parsed || parsed.instanceId !== conn.instanceId) continue
      if (!this.extKnownTabs.has(extId)) {
        this.staleExtensionOverlayTabs.delete(extId)
        continue
      }
      const owner = this.findActiveControllerSession(extId)
      if (
        owner &&
        owner.agentTab === extId &&
        this.engineOf(owner.sessionId) === 'extension' &&
        this.deps.control(owner.sessionId).kind !== 'idle'
      ) {
        this.staleExtensionOverlayTabs.delete(extId)
        continue
      }
      void this.sendExtensionIdleOverlay(conn, parsed.tabId, {
        timeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
        allowRetry: true,
      })
    }
  }

  private scheduleExtensionOverlayRetry(extId: string): void {
    this.clearExtensionOverlayRetryTimer(extId)
    const delay = this.deps.extensionOverlayRetryMs ?? EXTENSION_OVERLAY_RETRY_MS
    const timer = setTimeout(() => {
      if (this.extensionOverlayRetryTimers.get(extId) !== timer) return
      this.extensionOverlayRetryTimers.delete(extId)
      void this.resyncExtensionTabOverlay(extId, { allowRetry: false })
    }, delay)
    timer.unref?.()
    this.extensionOverlayRetryTimers.set(extId, timer)
  }

  private async resyncExtensionTabOverlay(
    extId: string,
    options?: { allowRetry?: boolean },
  ): Promise<void> {
    const parsed = parseExtensionTabId(extId)
    if (!parsed) return
    const conn = this.extensionServer.getConnection(parsed.instanceId)
    if (!conn?.alive) return
    if (!this.extKnownTabs.has(extId) && !this.extTargets.has(extId)) {
      this.clearExtensionOverlayTracking(extId)
      return
    }
    const owner = this.findActiveControllerSession(extId)
    if (
      owner &&
      owner.agentTab === extId &&
      this.engineOf(owner.sessionId) === 'extension' &&
      !this.pendingDetaches.has(extId)
    ) {
      const control = this.deps.control(owner.sessionId)
      await this.syncExtensionOverlayForSession(conn, parsed.tabId, extId, owner, control, options)
      return
    }
    await this.sendExtensionIdleOverlay(conn, parsed.tabId, {
      timeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
      allowRetry: options?.allowRetry,
    })
  }

  private async sendExtensionOverlay(
    conn: ExtensionConnection,
    tabId: number,
    extId: string,
    payload: {
      kind: SurfaceControl['kind']
      agentName: string
      reason: string | null
      locale: string | null
    },
    options?: {
      timeoutMs?: number
      allowRetry?: boolean
    },
  ): Promise<boolean> {
    if (!conn.alive) {
      if (payload.kind !== 'idle') {
        this.extensionOverlayTabs.add(extId)
      }
      return false
    }
    const seq = (this.extensionOverlaySeq.get(extId) ?? 0) + 1
    this.extensionOverlaySeq.set(extId, seq)
    this.clearExtensionOverlayRetryTimer(extId)
    if (payload.kind !== 'idle') {
      this.extensionOverlayTabs.add(extId)
      this.staleExtensionOverlayTabs.delete(extId)
    }
    try {
      await conn.request(
        'overlay.update',
        {
          tabId,
          kind: payload.kind,
          agentName: payload.agentName,
          reason: payload.reason,
          locale: payload.locale,
        },
        options?.timeoutMs,
      )
      if (this.extensionOverlaySeq.get(extId) === seq) {
        this.pendingExtensionOverlayResyncs.delete(extId)
        if (payload.kind === 'idle') {
          this.extensionOverlayTabs.delete(extId)
          this.staleExtensionOverlayTabs.delete(extId)
        } else {
          this.extensionOverlayTabs.add(extId)
          this.staleExtensionOverlayTabs.delete(extId)
        }
      }
      return true
    } catch {
      if (this.extensionOverlaySeq.get(extId) === seq) {
        this.pendingExtensionOverlayResyncs.add(extId)
        if (options?.allowRetry !== false && conn.alive) {
          this.scheduleExtensionOverlayRetry(extId)
        }
      }
      return false
    }
  }

  private sendExtensionIdleOverlay(
    conn: ExtensionConnection,
    tabId: number,
    options?: {
      timeoutMs?: number
      allowRetry?: boolean
    },
  ): Promise<boolean> {
    return this.sendExtensionOverlay(
      conn,
      tabId,
      formatExtensionTabId(conn.instanceId, tabId),
      {
        kind: 'idle',
        agentName: '',
        reason: null,
        locale: this.overlayLocale(),
      },
      options,
    )
  }

  private syncExtensionOverlayForSession(
    conn: ExtensionConnection,
    tabId: number,
    extId: string,
    session: ExternalSession | null,
    control: SurfaceControl,
    options?: {
      timeoutMs?: number
      allowRetry?: boolean
    },
  ): Promise<boolean> {
    if (
      !session ||
      session.agentTab !== extId ||
      control.kind === 'idle' ||
      (control.kind === 'agent' && this.unapprovedOverlayTabs.has(extId))
    ) {
      return this.sendExtensionIdleOverlay(conn, tabId, options)
    }
    return this.sendExtensionOverlay(
      conn,
      tabId,
      extId,
      {
        kind: control.kind,
        agentName: this.deps.agentLabel?.(session.sessionId) || 'Kettu Agent',
        reason: control.kind === 'asks' ? control.ask.reason : null,
        locale: this.overlayLocale(),
      },
      options,
    )
  }

  private async sendIdleOverlay(
    tabId: string,
    target: CdpTarget | null,
    expectedTargetGen?: number,
    capturedContextId?: number,
    forceDirectWorld = false,
  ): Promise<void> {
    if (!target || target.isDestroyed()) return
    if (expectedTargetGen !== undefined && this.targetGeneration(tabId) !== expectedTargetGen) {
      return
    }
    if (target instanceof ExtensionCdpTarget) {
      const conn = this.extensionServer.getConnection(target.instanceId)
      if (!conn?.alive) return
      await this.sendExtensionIdleOverlay(conn, target.tabId, {
        timeoutMs: TEARDOWN_OVERLAY_TIMEOUT_MS,
        allowRetry: true,
      })
      return
    }
    const directId = target instanceof ExternalCdpTarget ? target.targetId : tabId
    const isValid = (): boolean =>
      !target.isDestroyed() &&
      (expectedTargetGen === undefined || this.targetGeneration(tabId) === expectedTargetGen)
    const resolveDirectWorld = async (): Promise<number | undefined> => {
      const tree = await target
        .sendCommand<{ frameTree?: { frame?: { id?: string } } }>('Page.getFrameTree')
        .catch(() => null)
      if (!isValid()) return undefined
      const frameId = tree?.frameTree?.frame?.id
      if (!frameId) return undefined
      const world = await target
        .sendCommand<{ executionContextId?: number }>('Page.createIsolatedWorld', {
          frameId,
          worldName: EXTERNAL_ISOLATED_WORLD,
          grantUniveralAccess: false,
        })
        .catch(() => null)
      if (!isValid()) return undefined
      if (typeof world?.executionContextId !== 'number') return undefined
      if (expectedTargetGen !== undefined) {
        this.directOverlayWorlds.set(directId, {
          contextId: world.executionContextId,
          generation: expectedTargetGen,
        })
      }
      return world.executionContextId
    }
    let contextId = capturedContextId ?? this.directOverlayWorlds.get(directId)?.contextId
    if (contextId === undefined) {
      if (!forceDirectWorld) return
      contextId = await resolveDirectWorld()
      if (contextId === undefined) return
    }
    try {
      await target.sendCommand('Runtime.evaluate', {
        contextId,
        expression: buildExternalOverlayScript({ kind: 'idle', agentName: '' }),
        silent: true,
      })
    } catch {
      const current = this.directOverlayWorlds.get(directId)
      if (current && current.contextId === contextId) {
        this.directOverlayWorlds.delete(directId)
      }
      if (!forceDirectWorld || !isValid()) return
      const refreshed = await resolveDirectWorld()
      if (refreshed === undefined || !isValid()) return
      await target
        .sendCommand('Runtime.evaluate', {
          contextId: refreshed,
          expression: buildExternalOverlayScript({ kind: 'idle', agentName: '' }),
          silent: true,
        })
        .catch(() => {})
    }
  }

  private reconcileOverlayForReleasedTab(tabId: string, releasedBySessionId?: string): void {
    const target = this.overlayTarget(tabId)
    if (!target || target.isDestroyed()) return
    const targetGen = this.targetGeneration(tabId)

    for (const other of this.sessions.values()) {
      if (other.sessionId === releasedBySessionId) continue
      if (other.agentTab !== tabId) continue
      if (!this.isTabCompatibleWithSession(other, tabId)) continue
      const otherControl = this.deps.control(other.sessionId)
      if (otherControl.kind !== 'idle') {
        if (
          target instanceof ExtensionCdpTarget &&
          !target.isAttached() &&
          otherControl.kind === 'agent' &&
          (!this.extensionOverlayTabs.has(tabId) ||
            !target.hasBeenAttached() ||
            this.unapprovedOverlayTabs.has(tabId))
        ) {
          continue
        }
        void this.syncOverlayForTab(other.sessionId, target, otherControl, {
          sessionGeneration: other.generation,
          targetGeneration: targetGen,
          allowDetachedExtension: true,
        })
        return
      }
    }

    if (
      target instanceof ExtensionCdpTarget &&
      !target.isAttached() &&
      !this.hasStaleOrActiveExtensionOverlay(tabId)
    ) {
      return
    }
    void this.sendIdleOverlay(tabId, target, targetGen)
  }

  /**
   * Unified engine and target transition teardown: captures old tab references before dropping or
   * deactivating them, advances monotonic generations, revokes old overlays with `idle`, and
   * cleans listeners / isolated worlds + detaches any target no longer referenced by an active session.
   */
  private transitionSessionTarget(
    sessionId: string,
    next: SessionTargetTransition,
  ): { state: ExternalBrowserSessionState; teardown: Promise<void> } {
    const previousEngine = next.previousEngine ?? this.engineOf(sessionId)
    const session = this.sessions.get(sessionId) ?? null
    const previousInstanceId =
      previousEngine === 'extension' && session ? this.resolvedExtensionInstanceId(session) : null
    const nextInstanceId =
      next.engine === 'extension'
        ? next.extensionInstanceId !== undefined
          ? next.extensionInstanceId
          : (session?.extensionInstanceId ?? null)
        : null

    const engineChanged = previousEngine !== next.engine
    const instanceChanged =
      !engineChanged &&
      next.engine === 'extension' &&
      nextInstanceId !== null &&
      previousInstanceId !== null &&
      previousInstanceId !== nextInstanceId

    const tabsToDrop = new Set<string>()
    const tabsToRelease = new Set<string>()
    const prevAgentTab = session?.agentTab ?? null

    if (session) {
      const allSessionTabs = new Set<string>([
        ...session.ownedTabs,
        ...session.sharedTabs,
        ...(session.agentTab ? [session.agentTab] : []),
      ])
      if (next.engine === 'builtin') {
        for (const id of allSessionTabs) {
          tabsToDrop.add(id)
          tabsToRelease.add(id)
        }
      } else if (next.engine === 'autoconnect') {
        for (const id of allSessionTabs) {
          if (parseExtensionTabId(id) !== null) {
            tabsToDrop.add(id)
            tabsToRelease.add(id)
          }
        }
      } else {
        for (const id of allSessionTabs) {
          const parsed = parseExtensionTabId(id)
          if (parsed === null) {
            tabsToDrop.add(id)
            tabsToRelease.add(id)
          } else if (nextInstanceId !== null && parsed.instanceId !== nextInstanceId) {
            // Keep tabs from other extension profiles in ownedTabs/sharedTabs so switching back
            // restores their tab list, while still releasing their overlay/listeners/debugger now.
            tabsToRelease.add(id)
          }
        }
      }
    }

    this.clearIdleTimer(sessionId)
    if (next.persistMode) {
      this.sessionModes.set(sessionId, next.engine)
    }
    if (next.engine === 'extension') {
      this.activeExtensionSessionId = sessionId
    } else if (this.activeExtensionSessionId === sessionId) {
      this.activeExtensionSessionId = null
    }

    if (session) {
      if (engineChanged || instanceChanged || tabsToRelease.size > 0) {
        this.bumpSessionGeneration(session)
      }
      if (tabsToDrop.size > 0) {
        session.ownedTabs = session.ownedTabs.filter((id) => !tabsToDrop.has(id))
        session.sharedTabs = session.sharedTabs.filter((id) => !tabsToDrop.has(id))
        for (const id of tabsToDrop) {
          session.allowedTabs.delete(id)
          session.keptTabs.delete(id)
          session.backgroundCreatedTabs.delete(id)
        }
      }
      if (next.engine !== 'extension') {
        session.extensionInstanceId = null
      } else if (next.extensionInstanceId !== undefined) {
        session.extensionInstanceId = next.extensionInstanceId
      }

      if (next.engine === 'builtin') {
        session.agentTab = null
      } else if (next.engine === 'autoconnect') {
        if (session.agentTab && parseExtensionTabId(session.agentTab) !== null) {
          session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        }
      } else {
        const targetInst = this.resolvedExtensionInstanceId(session)
        const currentMatches =
          session.agentTab !== null &&
          parseExtensionTabId(session.agentTab) !== null &&
          (targetInst === null || parseExtensionTabId(session.agentTab)?.instanceId === targetInst)
        if (!currentMatches) {
          session.agentTab =
            session.ownedTabs.find((id) => {
              const parsed = parseExtensionTabId(id)
              return parsed !== null && (targetInst === null || parsed.instanceId === targetInst)
            }) ??
            session.sharedTabs.find((id) => {
              const parsed = parseExtensionTabId(id)
              return parsed !== null && (targetInst === null || parsed.instanceId === targetInst)
            }) ??
            null
        }
      }
    }

    const teardownTasks: Promise<void>[] = []
    for (const tabId of tabsToRelease) {
      this.clearPhysicalTabOwnerIfMatches(tabId, sessionId)
      if (!this.isTabActivelyReferenced(tabId)) {
        teardownTasks.push(this.detachTargetClean(tabId))
      } else if (tabId === prevAgentTab) {
        this.reconcileOverlayForReleasedTab(tabId, sessionId)
      }
    }

    if (
      session &&
      session.agentTab &&
      session.agentTab !== prevAgentTab &&
      this.isTabCompatibleWithSession(session, session.agentTab)
    ) {
      this.claimPhysicalTabOwner(session, session.agentTab)
      const peerTeardown = this.evictCrossChannelPeers(sessionId, session.agentTab)
      const nextTarget = this.tabTarget(session.agentTab)
      if (nextTarget && !nextTarget.isDestroyed()) {
        const nextTabId = session.agentTab
        const sessionGen = session.generation
        const targetGen = this.targetGeneration(nextTabId)
        const sync = (): void => {
          void this.syncOverlayForTab(sessionId, nextTarget, undefined, {
            sessionGeneration: sessionGen,
            targetGeneration: targetGen,
          })
        }
        if (peerTeardown) {
          void peerTeardown.then(sync)
        } else {
          sync()
        }
      }
    }

    let teardown: Promise<void> = Promise.resolve()
    if (teardownTasks.length > 0) {
      const run = Promise.all(teardownTasks).then(() => {})
      teardown = run
      if (session) {
        const prev = session.pendingTeardown
        const chained = prev ? prev.then(() => run) : run
        session.pendingTeardown = chained
        void chained.finally(() => {
          if (session.pendingTeardown === chained) {
            session.pendingTeardown = null
          }
        })
      }
    }

    this.syncDirectHeartbeatTimer()

    const state = this.sessionState(sessionId)
    if (next.emit) {
      this.deps.onSessionState(state)
      this.syncExtensionStates()
    }
    return { state, teardown }
  }

  private isTabReferencedAnywhere(targetId: string, excludeSessionId?: string): boolean {
    const ids = this.equivalentTabIds(targetId)
    if (ids.some((id) => this.pendingSharedTabs.includes(id))) return true
    for (const session of this.sessions.values()) {
      if (excludeSessionId && session.sessionId === excludeSessionId) continue
      if (ids.some((id) => this.sessionReferencesTab(session, id))) {
        return true
      }
    }
    return false
  }

  private pruneDeadTabs(session: ExternalSession, isExt: boolean): void {
    if (isExt) {
      pruneSessionTabsByLiveSet(session, true, new Set(this.extKnownTabs.keys()))
      return
    }
    if (!this.client?.isConnected()) return
    pruneSessionTabsByLiveSet(session, false, new Set(this.allKnownPageTargets.keys()))
  }

  /** 统计指定扩展实例当前活跃（已附加调试器或位于 Kettu 标签组内）的标签页数量。 */
  private extensionActiveTabsCount(instanceId: string): number {
    let activeTabs = 0
    for (const target of this.extTargets.values()) {
      if (target.instanceId === instanceId && target.isAttached()) activeTabs += 1
    }
    if (activeTabs === 0) {
      for (const tab of this.extKnownTabs.values()) {
        if (tab.instanceId === instanceId && tab.inKettuGroup) activeTabs += 1
      }
    }
    return activeTabs
  }

  /** 统计 Chrome 144+ 直连当前已附加的活跃标签页数量。 */
  private directActiveTabsCount(): number {
    if (!this.client?.isConnected()) return 0
    const attached = new Set<string>()
    for (const session of this.sessions.values()) {
      if (this.engineOf(session.sessionId) !== 'autoconnect') continue
      for (const id of [...session.ownedTabs, ...session.sharedTabs]) {
        if (!parseExtensionTabId(id) && this.client.attachedTarget(id)) {
          attached.add(id)
        }
      }
    }
    return attached.size
  }

  /** 按用户输入解析待切换的外部浏览器目标（支持 default / autoconnect / targetId / 显示名 / Profile 名）。 */
  private async resolveExternalTargetQuery(
    query: string,
  ): Promise<
    | { kind: 'extension'; conn: ExtensionConnection }
    | { kind: 'autoconnect'; name: string }
    | { error: { code: 'invalid' | 'unavailable'; message: string } }
  > {
    const lower = query.toLowerCase()
    const normalized = normalizeTargetLabel(query)
    const connections = this.extensionServer.listConnections()
    const autoConnected = this.client?.isConnected() ?? false
    const probe = new PortProbe()
    const checkAutoConnect = async (): Promise<DiscoveredActivePort | null> =>
      autoConnected ? this.activePort : await this.discoverPort().catch(probe.failed)

    if (lower === 'default') {
      if (this.defaultEngine() === 'autoconnect') {
        const discovered = await checkAutoConnect()
        if (autoConnected || discovered) {
          return {
            kind: 'autoconnect',
            name: this.browserName ?? discovered?.browserName ?? 'Google Chrome',
          }
        }
      }
      const preferred = this.extensionServer.getDefaultConnection()
      if (preferred && preferred.alive) {
        return { kind: 'extension', conn: preferred }
      }
      const discovered = await checkAutoConnect()
      if (autoConnected || discovered) {
        return {
          kind: 'autoconnect',
          name: this.browserName ?? discovered?.browserName ?? 'Google Chrome',
        }
      }
      return {
        error: {
          code: 'unavailable',
          message:
            probe.error ??
            'No external desktop browser target is currently connected. Call browser_targets to inspect available targets, or connect the Kettu Browser Extension first.',
        },
      }
    }

    if (lower === 'autoconnect') {
      const discovered = await checkAutoConnect()
      if (autoConnected || discovered) {
        return {
          kind: 'autoconnect',
          name: this.browserName ?? discovered?.browserName ?? 'Google Chrome',
        }
      }
      return {
        error: {
          code: 'unavailable',
          message:
            probe.error ??
            'Chrome direct (autoconnect) is not available or offline. Call browser_targets to see connected browser profiles, or enable chrome://inspect/#remote-debugging.',
        },
      }
    }

    // 1. 按稳定 instanceId 精确匹配。
    const byId = connections.find((conn) => conn.instanceId === query)
    if (byId) return { kind: 'extension', conn: byId }

    // Match full and short UI display names (e.g. "Microsoft Edge / Default" or "Edge / Default").
    const byDisplay = connections.filter((conn) => extensionDisplayAliases(conn).has(normalized))
    if (byDisplay.length === 1) return { kind: 'extension', conn: byDisplay[0]! }
    if (byDisplay.length > 1) {
      const choices = byDisplay.map((c) => `"${extensionDisplayName(c)}" (id: ${c.instanceId})`)
      return {
        error: {
          code: 'invalid',
          message: `Multiple connected browser targets match "${query}": ${choices.join(', ')}. Pass the exact target ID from browser_targets.`,
        },
      }
    }

    // 3. 按 Profile 名称忽略大小写匹配（重名时明确提示消歧）。
    const byProfile = connections.filter((conn) => conn.profileName.trim().toLowerCase() === lower)
    if (byProfile.length === 1) return { kind: 'extension', conn: byProfile[0]! }
    if (byProfile.length > 1) {
      const choices = byProfile.map((c) => `"${extensionDisplayName(c)}" (id: ${c.instanceId})`)
      return {
        error: {
          code: 'invalid',
          message: `Multiple connected browser profiles are named "${query}": ${choices.join(', ')}. Pass the exact target ID or display name from browser_targets.`,
        },
      }
    }

    return {
      error: {
        code: 'unavailable',
        message: `No connected browser target matches "${query}". It may be offline or disconnected. Call browser_targets first to see the connected browser profiles.`,
      },
    }
  }

  private prunePendingEndedOwnedTab(tabId: string): void {
    for (const [sessionId, tabs] of this.pendingEndedOwnedTabs) {
      if (tabs.delete(tabId) && tabs.size === 0) this.pendingEndedOwnedTabs.delete(sessionId)
    }
  }

  private ensureSession(sessionId: string): ExternalSession {
    this.pendingEndedOwnedTabs.delete(sessionId)
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = {
        sessionId,
        ownedTabs: [],
        sharedTabs: [],
        allowedTabs: new Set(),
        keptTabs: new Set(),
        backgroundCreatedTabs: new Set(),
        allowedTargets: new Set(),
        approvedOrigins: new Set(),
        agentTab: null,
        idleTimer: null,
        extensionInstanceId: null,
        generation: ++this.nextGeneration,
        activitySeq: 0,
        pendingTeardown: null,
      }
      this.sessions.set(sessionId, session)
    }
    return session
  }

  private emitSession(sessionId: string): void {
    if (this.sessions.has(sessionId) || this.sessionModes.has(sessionId)) {
      this.deps.onSessionState(this.sessionState(sessionId))
    }
  }

  private emitAllSessions(): void {
    const ids = new Set<string>([...this.sessions.keys(), ...this.sessionModes.keys()])
    for (const sessionId of ids) {
      this.deps.onSessionState(this.sessionState(sessionId))
    }
  }
}
