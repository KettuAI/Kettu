// Manages external desktop Chromium sessions over both Chrome 144+ native DevToolsActivePort
// CDP and the Kettu MV3 browser extension (Native Messaging).
// Enforces automatic takeover on trusted user input, strict per-session tab isolation,
// origin approval, natural desktop sizing, orange Kettu tab groups, and idle CDP detachment.

import {
  canonicalBrowserUrl,
  idleDetachMs,
  inferExternalBrowserIdFromName,
  MAX_SESSION_TABS,
  type BrowserCallAnswer,
  type BrowserCallResult,
  type BrowserCurrentTarget,
  type ExternalActionFeedback,
  type ExternalActiveSession,
  type ExternalBrowserNotice,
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
import type { ControlOutcome, SurfaceControl } from '@shared/control'
import type { SettingsFile } from '@shared/settings'
import {
  detectDesktopBrowsers,
  findActivePort,
  type AutoConnectEnv,
  type DiscoveredActivePort,
} from './autoconnect-port'
import { ToolFailure, type LoadOutcome } from './cdp'
import { ExtensionCdpTarget, formatExtensionTabId, parseExtensionTabId } from './extension-cdp'
import {
  ExtensionServer,
  type ExtensionConnection,
  type ExtensionDesktopStatePayload,
  type ExtensionTabRecord,
  type ExtensionUserAction,
} from './extension-server'
import { ExternalCdpClient, ExternalCdpTarget, type RemoteTargetInfo } from './external-cdp'
import {
  buildExternalHeartbeatScript,
  buildExternalOverlayScript,
  buildExternalSetInjectingScript,
  EXTERNAL_CONTROL_BINDING,
  EXTERNAL_ISOLATED_WORLD,
} from './external-overlay'
import { registerNativeMessagingHosts, type NativeHostRegistrationResult } from './native-messaging'
import { isAllowedNavigation, isHttp, isNeverOpened } from './policy'
import { listTabs, tabsText, type ListedTab } from './tabs'
import type { CdpTarget } from './transport'

const NAV_WAIT_MS = 25_000
/** Chrome 直连覆盖层心跳续约周期（毫秒），略小于隔离世界看门狗超时。 */
const DIRECT_OVERLAY_HEARTBEAT_MS = 2_000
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

interface ExternalSession {
  readonly sessionId: string
  ownedTabs: string[]
  sharedTabs: string[]
  allowedTabs: Set<string>
  /** 本会话已获准切换使用的外部浏览器目标 ID（扩展 instanceId 或 'autoconnect'）。 */
  allowedTargets: Set<string>
  agentTab: string | null
  idleTimer: ReturnType<typeof setTimeout> | null
  /** Extension profile pinned to this session once it starts using one. */
  extensionInstanceId: string | null
}

interface ExtensionKnownTab extends ExtensionTabRecord {
  instanceId: string
}

export interface ExternalBrowserDeps {
  env: AutoConnectEnv
  appVersion?: string
  helperBinaryPath?: string
  settings(): SettingsFile
  control(sessionId: string): SurfaceControl
  isInjecting(tabId: string): boolean
  /** 在异步导航/标签操作的关键步骤前二次核验控制权，用户接管后立即挂起等待。 */
  gateControl?(sessionId: string): Promise<void>
  checkOrigin(sessionId: string, url: string): Promise<'allow' | 'deny' | 'timeout'>
  watchTarget(tabId: string, target: CdpTarget): void
  reattachedTarget(tabId: string, target: CdpTarget): void
  forgetTarget(tabId: string): void
  dialogOpened(tabId: string, type: string, accepted: boolean): void
  userTakeOver(sessionId: string): void
  userHandBack(sessionId: string): void
  userAnswerAsk(sessionId: string, outcome: ControlOutcome): void
  agentTabClosed(sessionId: string): void
  onSessionState(state: ExternalBrowserSessionState): void
  /** 扩展端触发共享、暂存、收回或被拒绝时回调，供桌面端展示轻提示。 */
  onExternalNotice?(notice: ExternalBrowserNotice): void
  agentLabel?(sessionId: string): string
  sessionLabel?(sessionId: string): string
  focusKettu?(): void
  log(level: 'info' | 'warn' | 'error', message: string): void
  /** Test seam: overrides how `ExternalCdpClient` is instantiated. */
  createClient?(options: ConstructorParameters<typeof ExternalCdpClient>[0]): ExternalCdpClient
  /** Test seam: overrides `findActivePort`. */
  discoverPort?: () => Promise<DiscoveredActivePort | null>
  /** Test seam: custom Native Messaging host registrar. */
  registerHost?: () => Promise<NativeHostRegistrationResult>
  /** Test seam: custom ExtensionServer configuration (e.g. temp socket or loopback TCP). */
  extensionServerOptions?: Partial<ConstructorParameters<typeof ExtensionServer>[0]>
}

function isControllablePageUrl(url: string): boolean {
  if (!url || url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    return !isNeverOpened(parsed) && isAllowedNavigation(url)
  } catch {
    return false
  }
}

/** 生成与设置页一致的外部扩展 Profile 显示名（如 `Google Chrome · test2`）。 */
function extensionDisplayName(
  conn: Pick<ExtensionConnection, 'browserName' | 'profileName'>,
): string {
  return `${conn.browserName} · ${conn.profileName}`
}

/** 归一化目标名称以便匹配（去除首尾空白、折叠多余空格并统一分隔符与大小写）。 */
function normalizeTargetLabel(text: string): string {
  return text
    .trim()
    .replace(/\s*·\s*/g, ' · ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** 构造 Kettu 内置浏览器的当前目标描述对象。 */
export function builtinBrowserTarget(online: boolean): BrowserCurrentTarget {
  return {
    id: 'builtin',
    engine: 'builtin',
    name: 'Kettu built-in browser',
    profileName: null,
    browserId: null,
    browserName: null,
    mode: 'builtin',
    online,
  }
}

/** 将 `browser_targets` 的运行态数据格式化为完整易读的文本摘要。 */
export function formatBrowserTargetsText(data: {
  engine: SessionBrowserEngine
  defaultEngine: SessionBrowserEngine
  isolated: boolean
  currentTarget: BrowserCurrentTarget
  targets: readonly ExternalBrowserTargetInfo[]
}): string {
  const lines: string[] = [
    `Active engine: ${data.engine} (global default: ${data.defaultEngine})`,
    `Current target: ${data.currentTarget.name}` +
      (data.currentTarget.id ? ` [id: ${data.currentTarget.id}]` : '') +
      ` (${data.currentTarget.online ? 'online' : 'offline'})`,
  ]
  if (data.isolated) {
    lines.push(
      'Session policy: isolated Bot work session — locked to Kettu built-in browser; external desktop browser targets are unavailable.',
    )
    return lines.join('\n')
  }
  if (data.targets.length === 0) {
    lines.push('Connected external browser targets: none.')
    return lines.join('\n')
  }
  lines.push(`Connected external browser targets (${data.targets.length}):`)
  for (const t of data.targets) {
    const flags = [
      t.current ? 'current' : null,
      t.isDefault ? 'default external' : null,
      t.mode === 'extension' ? 'extension · Native Messaging' : 'autoconnect · Chrome direct',
      t.extensionVersion ? `ext v${t.extensionVersion}` : null,
      t.online ? 'online' : 'offline',
      `${t.activeTabs} active ${t.activeTabs === 1 ? 'tab' : 'tabs'}`,
    ].filter((part): part is string => part !== null)
    lines.push(`- ${t.name} [id: ${t.id}] (${flags.join(', ')})`)
  }
  return lines.join('\n')
}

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
  private readonly sessionModes = new Map<string, SessionBrowserEngine>()
  private readonly targetCleanups = new Map<string, () => void>()
  /** Chrome 144+ 直连模式每个目标当前隔离世界 ID，供输入通行门与心跳续约复用。 */
  private readonly directOverlayWorlds = new Map<string, number>()
  private directHeartbeatTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: ExternalBrowserDeps) {
    this.extensionServer = new ExtensionServer({
      appVersion: deps.appVersion ?? '0.0.0',
      ...deps.extensionServerOptions,
      events: {
        onConnect: (conn) => this.handleExtensionConnect(conn),
        onDisconnect: (conn) => this.handleExtensionDisconnect(conn),
        onCdpEvent: (conn, tabId, method, params) =>
          this.handleExtensionCdpEvent(conn, tabId, method, params),
        onDebuggerDetached: (conn, tabId, reason) =>
          this.handleExtensionDebuggerDetached(conn, tabId, reason),
        onTabUpdated: (conn, tab) => this.handleExtensionTabUpdated(conn, tab),
        onTabRemoved: (conn, tabId) => this.handleExtensionTabRemoved(conn, tabId),
        onUserInteract: () => this.handleExtensionUserInteract(),
        onUserAction: (conn, action, data) => this.handleExtensionUserAction(conn, action, data),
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
    await this.registerNativeHostInternal().catch(() => {})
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
    if (!conn || conn.instanceId !== instanceId) {
      return { ok: false, error: 'Extension profile is not connected' }
    }
    try {
      const latencyMs = await conn.ping()
      return { ok: true, latencyMs }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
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
    if (active && !active.readOnly && this.pendingSharedTabs.length > 0) {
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
          if (this.engineOf(sessionId) !== 'extension') {
            this.setSessionEngine(sessionId, 'extension')
          }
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

  /** 当浏览器相关设置项变更时，同步刷新所有会话视图与已连接扩展状态。 */
  settingsChanged(): void {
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

  /** Resolves the active browser engine for `sessionId` (session override or global default). */
  engineOf(sessionId: string): SessionBrowserEngine {
    const explicit = this.sessionModes.get(sessionId)
    if (explicit) return explicit
    return this.defaultEngine()
  }

  /** 记录本会话已获准切换使用的外部浏览器目标 ID。 */
  allowTarget(sessionId: string, targetId: string): void {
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
    const defaultEngine = this.defaultEngine()
    if (options.isolated) {
      const currentTarget = builtinBrowserTarget(options.builtinOnline)
      const value = {
        engine: 'builtin' as const,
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

    const engine = this.engineOf(sessionId)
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

    // 隔离 Bot 工作会话强制锁定内置浏览器，禁止切换至任何外部桌面浏览器目标。
    if (options.isolated) {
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
      this.releaseExternalOverlay(sessionId)
      this.setSessionEngine(sessionId, 'builtin')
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
      this.clearIdleTimer(sessionId)
      this.sessionModes.set(sessionId, 'extension')
      session.extensionInstanceId = conn.instanceId
      this.activeExtensionSessionId = sessionId
      const currentBelongsToTarget =
        session.agentTab !== null &&
        parseExtensionTabId(session.agentTab)?.instanceId === conn.instanceId
      if (!currentBelongsToTarget) {
        const matchingTab =
          session.ownedTabs.find((id) => parseExtensionTabId(id)?.instanceId === conn.instanceId) ??
          session.sharedTabs.find(
            (id) => parseExtensionTabId(id)?.instanceId === conn.instanceId,
          ) ??
          null
        this.setAgentTab(session, matchingTab)
      }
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
      this.emitSession(sessionId)
      this.syncExtensionStates()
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
    this.releaseExternalOverlay(sessionId)
    this.setSessionEngine(sessionId, 'autoconnect')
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
    const previous = this.engineOf(sessionId)
    this.sessionModes.set(sessionId, engine)
    if (engine === 'extension') {
      this.activeExtensionSessionId = sessionId
    }
    if (engine === 'builtin') {
      this.clearIdleTimer(sessionId)
    } else if (previous !== engine) {
      // Clear stale tab references from the other external backend when switching engines.
      const session = this.sessions.get(sessionId)
      if (session) {
        const wantExt = engine === 'extension'
        session.ownedTabs = session.ownedTabs.filter(
          (id) => (parseExtensionTabId(id) !== null) === wantExt,
        )
        session.sharedTabs = session.sharedTabs.filter(
          (id) => (parseExtensionTabId(id) !== null) === wantExt,
        )
        if (session.agentTab && (parseExtensionTabId(session.agentTab) !== null) !== wantExt) {
          session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        }
      }
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Switches a session directly to a specific connected browser extension profile (user-initiated). */
  setSessionExtensionInstance(sessionId: string, instanceId: string): ExternalBrowserSessionState {
    const conn = this.extensionServer.getConnection(instanceId)
    if (!conn || !conn.alive || conn.instanceId !== instanceId) {
      throw new Error('Selected browser extension profile is not connected')
    }
    const previousEngine = this.engineOf(sessionId)
    const session = this.ensureSession(sessionId)
    const previousInstanceId = previousEngine === 'extension' ? session.extensionInstanceId : null
    if (
      previousEngine !== 'extension' ||
      (previousInstanceId !== null && previousInstanceId !== conn.instanceId)
    ) {
      this.releaseExternalOverlay(sessionId)
    }
    this.clearIdleTimer(sessionId)
    this.sessionModes.set(sessionId, 'extension')
    if (previousEngine !== 'extension') {
      // Clear stale Chrome direct tab references when entering extension mode.
      session.ownedTabs = session.ownedTabs.filter((id) => parseExtensionTabId(id) !== null)
      session.sharedTabs = session.sharedTabs.filter((id) => parseExtensionTabId(id) !== null)
    }
    session.extensionInstanceId = conn.instanceId
    // User explicitly picked this profile in the UI, so subsequent agent calls in this session
    // do not prompt again for cross-profile access to this same target.
    session.allowedTargets.add(conn.instanceId)
    this.activeExtensionSessionId = sessionId

    const currentBelongsToTarget =
      session.agentTab !== null &&
      parseExtensionTabId(session.agentTab)?.instanceId === conn.instanceId
    if (!currentBelongsToTarget) {
      const matchingTab =
        session.ownedTabs.find((id) => parseExtensionTabId(id)?.instanceId === conn.instanceId) ??
        session.sharedTabs.find((id) => parseExtensionTabId(id)?.instanceId === conn.instanceId) ??
        null
      this.setAgentTab(session, matchingTab)
    }

    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Probes installed Chromium browsers, Chrome 144+ port readiness, and connected extensions. */
  async status(): Promise<ExternalBrowserStatus> {
    const [detectedBrowsers, discovered] = await Promise.all([
      detectDesktopBrowsers(this.deps.env),
      this.discoverPort(),
    ])
    const autoConnected = this.client?.isConnected() ?? false
    // Clear stale direct-connection errors when a fresh port probe contradicts them.
    if (
      !autoConnected &&
      this.lastError !== null &&
      ((discovered !== null && this.lastError === EXTERNAL_UNAVAILABLE) ||
        (discovered === null && this.lastError !== EXTERNAL_UNAVAILABLE))
    ) {
      this.lastError = null
      this.emitAllSessions()
    }
    const defaultId = this.extensionServer.getDefaultInstanceId()
    const extensionInstances: ExternalExtensionInstance[] = this.extensionServer
      .listConnections()
      .map((conn) => {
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
    }
    for (const cleanup of this.targetCleanups.values()) cleanup()
    this.targetCleanups.clear()
    this.directOverlayWorlds.clear()
    for (const target of this.extTargets.values()) {
      void target.detach()
      target.markDestroyed()
    }
    this.extTargets.clear()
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
    return this.sessions.get(sessionId)?.agentTab ?? null
  }

  /** Returns the attached `CdpTarget` for an external tab (AutoConnect or Extension), or null. */
  tabTarget(tabId: string): CdpTarget | null {
    const ext = this.extTargets.get(tabId)
    if (ext && !ext.isDestroyed()) return ext
    return this.client?.attachedTarget(tabId) ?? null
  }

  /** Ensures the session's agent tab is attached before a CDP tool call runs. */
  async readyAgentTab(sessionId: string): Promise<void> {
    this.clearIdleTimer(sessionId)
    const tabId = this.agentTab(sessionId)
    if (!tabId) return
    await this.ensureAttached(sessionId, tabId)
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
    const contextId = this.directOverlayWorlds.get(tabId)
    if (contextId === undefined) return
    await target
      .sendCommand('Runtime.evaluate', {
        contextId,
        expression: buildExternalSetInjectingScript(active),
        silent: true,
      })
      .catch(() => {
        this.directOverlayWorlds.delete(tabId)
      })
  }

  /**
   * Lists open desktop browser tabs strictly for the user's own "share tab" picker UI.
   * Never exposed to agents.
   */
  async listUserChromeTabs(sessionId: string): Promise<ExternalChromeTabChoice[]> {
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
      if (this.engineOf(sessionId) !== 'extension') {
        this.sessionModes.set(sessionId, 'extension')
      }
      const extId = formatExtensionTabId(conn.instanceId, info.tabId)
      const session = this.ensureSession(sessionId)
      session.extensionInstanceId = conn.instanceId
      session.allowedTargets.add(conn.instanceId)
      this.activeExtensionSessionId = sessionId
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
    const session = this.sessions.get(sessionId)
    if (session) {
      session.sharedTabs = session.sharedTabs.filter((id) => id !== targetId)
      session.allowedTabs.delete(targetId)
      if (session.agentTab === targetId) {
        this.setAgentTab(session, session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
      }
      if (!this.isTabReferencedAnywhere(targetId)) {
        await this.detachTargetClean(targetId)
      }
    }
    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Brings a browser tab to focus inside the desktop browser window. */
  async focusTab(targetId: string): Promise<void> {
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
    if (this.focusedSession?.sessionId === sessionId && this.focusedSession.readOnly) {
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

        const tabId = await this.createExtensionTab(conn, url)
        if (!session.ownedTabs.includes(tabId)) {
          session.ownedTabs.push(tabId)
        }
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

      const tabId = await client.createTarget(url)
      const known = this.allKnownPageTargets.get(tabId)
      if (!known || !known.url || known.url === 'about:blank') {
        this.allKnownPageTargets.set(tabId, {
          targetId: tabId,
          type: 'page',
          title: known?.title ?? '',
          url,
        })
      }
      if (!session.ownedTabs.includes(tabId)) {
        session.ownedTabs.push(tabId)
      }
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
    const session = this.sessions.get(sessionId)
    if (!session) return this.sessionState(sessionId)
    if (session.sharedTabs.includes(targetId) && !session.ownedTabs.includes(targetId)) {
      return this.revokeTab(sessionId, targetId)
    }
    session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
    session.allowedTabs.delete(targetId)
    if (session.agentTab === targetId) {
      session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
    }
    await this.detachAndCloseTab(targetId)

    const state = this.sessionState(sessionId)
    this.deps.onSessionState(state)
    this.syncExtensionStates()
    return state
  }

  /** Grants or revokes agent permission for a user-opened tab when tab isolation is relaxed. */
  allowTab(sessionId: string, targetId: string, allowed: boolean): void {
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
  async load(sessionId: string, url: string): Promise<LoadOutcome> {
    this.clearIdleTimer(sessionId)
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new ToolFailure('invalid', `Invalid URL: ${url}`)
    }
    if (isNeverOpened(parsed) || !isAllowedNavigation(url)) {
      throw new ToolFailure('not_allowed', `The browser cannot open ${parsed.protocol} URLs.`)
    }
    const decision = await this.deps.checkOrigin(sessionId, url)
    if (decision !== 'allow') {
      throw new ToolFailure(
        'not_allowed',
        decision === 'timeout'
          ? `No answer was given in time to open ${parsed.origin}.`
          : `The user did not allow opening ${parsed.origin}.`,
      )
    }
    // 站点审批可能耗时较长，审批通过后再次校验控制权：若期间用户已接管，立即暂停等待交还。
    await this.deps.gateControl?.(sessionId)

    const session = this.ensureSession(sessionId)
    if (this.engineOf(sessionId) === 'extension') {
      const conn = this.requireExtensionConnection(sessionId)
      session.extensionInstanceId = conn.instanceId
      this.activeExtensionSessionId = sessionId
      let tabId = session.agentTab
      let createdNewTab = false
      if (!tabId || parseExtensionTabId(tabId)?.instanceId !== conn.instanceId) {
        if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
          throw new ToolFailure(
            'invalid',
            `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
          )
        }
        tabId = await this.createExtensionTab(conn, 'about:blank')
        session.ownedTabs.push(tabId)
        this.setAgentTab(session, tabId)
        createdNewTab = true
      }
      let target: ExternalCdpTarget | ExtensionCdpTarget
      try {
        target = await this.ensureAttached(sessionId, tabId)
        await this.deps.gateControl?.(sessionId)
        await this.navigateAndWait(target, url)
      } catch (error) {
        if (createdNewTab) {
          await this.rollbackCreatedTab(session, tabId)
        }
        throw error
      }
      if (target instanceof ExtensionCdpTarget) {
        target.updateMeta({ url })
        const known = this.extKnownTabs.get(tabId)
        if (known) known.url = url
      }
      await this.syncOverlayForTab(sessionId, target)
      this.emitSession(sessionId)
      this.syncExtensionStates()
      return {
        url: target.getURL() || url,
        title: target.getTitle() || null,
      }
    }

    const client = await this.ensureConnected()
    let tabId = session.agentTab
    let createdNewTab = false
    if (!tabId) {
      if (session.ownedTabs.length + session.sharedTabs.length >= MAX_SESSION_TABS) {
        throw new ToolFailure(
          'invalid',
          `The browser holds at most ${MAX_SESSION_TABS} tabs. Close one first.`,
        )
      }
      tabId = await client.createTarget('about:blank')
      session.ownedTabs.push(tabId)
      this.setAgentTab(session, tabId)
      createdNewTab = true
    }
    let target: ExternalCdpTarget | ExtensionCdpTarget
    try {
      target = await this.ensureAttached(sessionId, tabId)
      await this.deps.gateControl?.(sessionId)
      await this.navigateAndWait(target, url)
    } catch (error) {
      if (createdNewTab) {
        await this.rollbackCreatedTab(session, tabId)
      }
      throw error
    }
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return {
      url: target.getURL() || url,
      title: target.getTitle() || null,
    }
  }

  async back(sessionId: string): Promise<LoadOutcome> {
    await this.deps.gateControl?.(sessionId)
    const target = await this.requireAttachedAgentTab(sessionId)
    const history = await target.sendCommand<{
      currentIndex?: number
      entries?: { id: number; url?: string }[]
    }>('Page.getNavigationHistory')
    const idx = history.currentIndex ?? 0
    const prev = idx > 0 ? history.entries?.[idx - 1] : undefined
    if (!prev) {
      throw new ToolFailure('navigation_failed', 'There is no previous page in this tab.')
    }
    if (prev.url) {
      const decision = await this.deps.checkOrigin(sessionId, prev.url)
      if (decision !== 'allow') {
        throw new ToolFailure('not_allowed', `The user did not allow going back to ${prev.url}.`)
      }
    }
    await this.deps.gateControl?.(sessionId)
    await target.sendCommand('Page.navigateToHistoryEntry', { entryId: prev.id })
    await this.waitForLoadEvent(target)
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return { url: target.getURL(), title: target.getTitle() || null }
  }

  async reload(sessionId: string): Promise<LoadOutcome> {
    await this.deps.gateControl?.(sessionId)
    const target = await this.requireAttachedAgentTab(sessionId)
    await target.sendCommand('Page.reload', {})
    await this.waitForLoadEvent(target)
    await this.syncOverlayForTab(sessionId, target)
    this.emitSession(sessionId)
    return { url: target.getURL(), title: target.getTitle() || null }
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
    this.clearIdleTimer(sessionId)
    const isExt = this.engineOf(sessionId) === 'extension'
    let extConn: ExtensionConnection | null = null
    let cdpClient: ExternalCdpClient | null = null

    if (isExt) {
      extConn = this.requireExtensionConnection(sessionId)
      await this.refreshExtensionTabs(extConn)
      this.activeExtensionSessionId = sessionId
    } else {
      cdpClient = await this.ensureConnected()
      await cdpClient.listPageTargets()
    }

    const session = this.ensureSession(sessionId)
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
        const targetId = isExt
          ? await this.createExtensionTab(extConn!, 'about:blank')
          : await cdpClient!.createTarget('about:blank')
        session.ownedTabs.push(targetId)
        this.setAgentTab(session, targetId)
        const createdTarget = await this.ensureAttached(sessionId, targetId)
        await this.syncOverlayForTab(sessionId, createdTarget)
        done = 'Opened a blank tab, now your current tab. Open a page in it with browser_navigate.'
        break
      }
      case 'select': {
        await this.deps.gateControl?.(sessionId)
        const id = at(args.index)
        this.setAgentTab(session, id)
        const selectedTarget = await this.ensureAttached(sessionId, id)
        await this.syncOverlayForTab(sessionId, selectedTarget)
        await this.focusTab(id).catch(() => {})
        done = `Switched to tab ${String(args.index)}, now your current tab.`
        break
      }
      case 'close': {
        await this.deps.gateControl?.(sessionId)
        const id = args.index === undefined ? session.agentTab : at(args.index)
        if (!id) throw new ToolFailure('no_page', 'The browser has no tab to close.')
        if (session.sharedTabs.includes(id) && !session.ownedTabs.includes(id)) {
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
    if (session?.agentTab) {
      const target = this.tabTarget(session.agentTab)
      if (target && !target.isDestroyed()) {
        void this.syncOverlayForTab(sessionId, target, state)
      }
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
   * Ends archived or deleted sessions: closes unreferenced agent-owned tabs while only detaching
   * user-shared tabs so the user's own browser tabs are never closed.
   */
  endSessions(sessionIds: readonly string[]): void {
    const ownedTabs = new Set<string>()
    const sharedTabs = new Set<string>()
    let touched = false

    for (const sessionId of sessionIds) {
      this.clearIdleTimer(sessionId)
      const session = this.sessions.get(sessionId)
      const hadSession = this.sessions.delete(sessionId)
      const hadMode = this.sessionModes.delete(sessionId)
      if (this.activeExtensionSessionId === sessionId) {
        this.activeExtensionSessionId = null
        touched = true
      }
      if (this.focusedSession?.sessionId === sessionId) {
        this.focusedSession = null
        touched = true
      }
      if (hadSession || hadMode) touched = true
      if (!session) continue
      for (const tabId of session.ownedTabs) ownedTabs.add(tabId)
      for (const tabId of session.sharedTabs) sharedTabs.add(tabId)
    }

    for (const tabId of ownedTabs) {
      if (!this.isTabReferencedAnywhere(tabId)) {
        void this.detachAndCloseTab(tabId)
      }
    }
    for (const tabId of sharedTabs) {
      if (ownedTabs.has(tabId)) continue
      if (!this.isTabReferencedAnywhere(tabId)) {
        void this.detachTargetClean(tabId)
      }
    }

    if (touched) {
      this.syncExtensionStates()
    }
  }

  /** Releases all tracking for a session without closing any browser tabs. */
  forget(sessionId: string): void {
    this.clearIdleTimer(sessionId)
    const session = this.sessions.get(sessionId)
    this.sessions.delete(sessionId)
    this.sessionModes.delete(sessionId)
    if (this.activeExtensionSessionId === sessionId) {
      this.activeExtensionSessionId = null
    }
    if (this.focusedSession?.sessionId === sessionId) {
      this.focusedSession = null
    }
    if (!session) return
    for (const tabId of [...session.ownedTabs, ...session.sharedTabs]) {
      if (!this.isTabReferencedAnywhere(tabId)) {
        void this.detachTargetClean(tabId)
      }
    }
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
    if (!session && mode === undefined) return false

    const hadIdleTimer = session?.idleTimer !== null && session?.idleTimer !== undefined
    this.clearIdleTimer(fromSessionId)
    if (this.sessions.has(toSessionId) || this.sessionModes.has(toSessionId)) {
      this.forget(toSessionId)
    }

    this.sessionModes.delete(fromSessionId)
    if (mode !== undefined) {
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

    this.deps.onSessionState(this.sessionState(toSessionId))
    this.syncExtensionStates()
    return true
  }

  /** Releases external browser tracking for sessions or draft keys no longer in the renderer list. */
  setSessions(sessionIds: readonly string[]): void {
    const live = new Set(sessionIds)
    const tracked = new Set<string>([...this.sessions.keys(), ...this.sessionModes.keys()])
    for (const sessionId of tracked) {
      if (!live.has(sessionId)) this.forget(sessionId)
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

  private async refreshExtensionTabs(conn: ExtensionConnection): Promise<ExtensionTabRecord[]> {
    const res = await conn.request<{ tabs?: ExtensionTabRecord[] }>('tabs.list')
    const tabs = Array.isArray(res?.tabs) ? res.tabs : []
    for (const [id, info] of this.extKnownTabs) {
      if (info.instanceId === conn.instanceId) this.extKnownTabs.delete(id)
    }
    for (const tab of tabs) {
      const id = formatExtensionTabId(conn.instanceId, tab.tabId)
      this.extKnownTabs.set(id, { ...tab, instanceId: conn.instanceId })
      this.extTargets.get(id)?.updateMeta({ url: tab.url, title: tab.title })
    }
    return tabs
  }

  private async createExtensionTab(conn: ExtensionConnection, url: string): Promise<string> {
    const res = await conn.request<{ tab?: ExtensionTabRecord }>('tabs.create', {
      url,
      active: true,
    })
    const tab = res?.tab
    if (!tab || typeof tab.tabId !== 'number') {
      throw new ToolFailure('unavailable', 'Browser extension failed to create a new tab.')
    }
    const id = formatExtensionTabId(conn.instanceId, tab.tabId)
    this.extKnownTabs.set(id, { ...tab, url: tab.url || url, instanceId: conn.instanceId })
    return id
  }

  private handleExtensionConnect(conn: ExtensionConnection): void {
    this.deps.log(
      'info',
      `Extension connected: ${conn.browserName} · ${conn.profileName} (v${conn.extensionVersion})`,
    )
    void this.refreshExtensionTabs(conn)
      .then(() => {
        this.emitAllSessions()
        this.syncExtensionStates()
      })
      .catch(() => {
        this.emitAllSessions()
      })
  }

  private handleExtensionDisconnect(conn: ExtensionConnection): void {
    this.deps.log('info', `Extension disconnected: ${conn.browserName} · ${conn.profileName}`)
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
      this.targetCleanups.get(id)?.()
      this.targetCleanups.delete(id)
      this.deps.forgetTarget(id)
    }
    for (const session of this.sessions.values()) {
      if (session.extensionInstanceId !== conn.instanceId) continue
      const hadAgent = session.agentTab !== null
      session.ownedTabs = session.ownedTabs.filter(
        (id) => parseExtensionTabId(id)?.instanceId !== conn.instanceId,
      )
      session.sharedTabs = session.sharedTabs.filter(
        (id) => parseExtensionTabId(id)?.instanceId !== conn.instanceId,
      )
      session.extensionInstanceId = null
      if (hadAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
    }
    this.pendingSharedTabs = this.pendingSharedTabs.filter(
      (id) => parseExtensionTabId(id)?.instanceId !== conn.instanceId,
    )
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

  private handleExtensionDebuggerDetached(
    conn: ExtensionConnection,
    tabId: number,
    reason: string,
  ): void {
    const extId = formatExtensionTabId(conn.instanceId, tabId)
    const target = this.extTargets.get(extId)
    target?.markDetached()
    this.targetCleanups.get(extId)?.()
    this.targetCleanups.delete(extId)
    this.deps.forgetTarget(extId)

    // When the user opens DevTools or cancels Chrome's yellow bar, gracefully hand control to them.
    if (reason === 'replaced_with_devtools' || reason === 'canceled_by_user') {
      const ownerSession = this.findSessionByTabId(extId)
      if (ownerSession && this.deps.control(ownerSession.sessionId).kind === 'agent') {
        this.deps.userTakeOver(ownerSession.sessionId)
      }
    }
    this.emitAllSessions()
    this.syncExtensionStates()
  }

  private handleExtensionTabUpdated(conn: ExtensionConnection, tab: ExtensionTabRecord): void {
    const extId = formatExtensionTabId(conn.instanceId, tab.tabId)
    const prev = this.extKnownTabs.get(extId)
    const url = tab.url || prev?.url || ''
    this.extKnownTabs.set(extId, { ...tab, url, instanceId: conn.instanceId })
    this.extTargets.get(extId)?.updateMeta({ url, title: tab.title })
    this.emitAllSessions()
  }

  private handleExtensionTabRemoved(conn: ExtensionConnection, tabId: number): void {
    const extId = formatExtensionTabId(conn.instanceId, tabId)
    this.pendingSharedTabs = this.pendingSharedTabs.filter((id) => id !== extId)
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
      session.ownedTabs = session.ownedTabs.filter((id) => id !== extId)
      session.sharedTabs = session.sharedTabs.filter((id) => id !== extId)
      session.allowedTabs.delete(extId)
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
    data: { tabId?: number; profileName?: string },
  ): void {
    if (action === 'focusKettu') {
      this.deps.focusKettu?.()
      return
    }
    if (action === 'renameProfile') {
      this.emitAllSessions()
      return
    }
    const extId =
      typeof data.tabId === 'number' ? formatExtensionTabId(conn.instanceId, data.tabId) : null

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
    if (!targetSession) return

    if (action === 'takeOver') {
      this.deps.userTakeOver(targetSession.sessionId)
    } else if (action === 'handBack') {
      if (this.deps.control(targetSession.sessionId).kind === 'asks') {
        this.deps.userAnswerAsk(targetSession.sessionId, 'done')
      } else {
        this.deps.userHandBack(targetSession.sessionId)
      }
    } else if (action === 'detachTab' && extId) {
      void this.detachTargetClean(extId)
      if (this.deps.control(targetSession.sessionId).kind === 'agent') {
        this.deps.userTakeOver(targetSession.sessionId)
      }
      this.emitSession(targetSession.sessionId)
      this.syncExtensionStates()
    }
  }

  /** 处理扩展弹窗点击「共享此标签给 Kettu」：绑定当前聚焦会话，无会话时暂存，隔离 Bot 明确拒绝。 */
  private async handlePopupShareTab(conn: ExtensionConnection, extId: string): Promise<void> {
    if (this.focusedSession?.readOnly) {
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
      if (this.engineOf(sessionId) !== 'extension') {
        this.setSessionEngine(sessionId, 'extension')
      }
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
      if (this.focusedSession && !this.focusedSession.readOnly) {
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
      if (mode === 'extension') return sid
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
    for (const session of this.sessions.values()) {
      if (
        session.agentTab === tabId ||
        session.ownedTabs.includes(tabId) ||
        session.sharedTabs.includes(tabId)
      ) {
        return session
      }
    }
    return null
  }

  private buildExtensionDesktopState(conn: ExtensionConnection): ExtensionDesktopStatePayload {
    const browserSettings = this.deps.settings().browser
    const sid = this.resolveTargetExtensionSessionId()
    const session = sid ? this.sessions.get(sid) : null
    const control = sid ? this.deps.control(sid) : { kind: 'idle' as const }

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
    const activeParsed = session?.agentTab ? parseExtensionTabId(session.agentTab) : null
    const pendingForConn = toNumeric(this.pendingSharedTabs)
    const sessionSharedForConn = session ? toNumeric(session.sharedTabs) : []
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

    return {
      connected: true,
      appVersion: this.deps.appVersion ?? null,
      sessionId: sid,
      sessionTitle,
      agentName,
      controlKind: control.kind,
      controlReason: control.kind === 'asks' ? control.ask.reason : null,
      activeTabId:
        activeParsed && activeParsed.instanceId === conn.instanceId ? activeParsed.tabId : null,
      ownedTabIds: session ? toNumeric(session.ownedTabs) : [],
      sharedTabIds,
      isolateTabs: browserSettings.isolateTabs,
      autoTakeOverOnInteract: false,
      idleDetachMs: idleDetachMs(browserSettings.idleDetach),
      pendingShare: !sid && pendingForConn.length > 0,
      actionFeedback: this.actionFeedback,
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
          this.allKnownPageTargets.clear()
          for (const cleanup of this.targetCleanups.values()) cleanup()
          this.targetCleanups.clear()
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

  private async ensureAttached(
    sessionId: string,
    targetId: string,
  ): Promise<ExternalCdpTarget | ExtensionCdpTarget> {
    const extRef = parseExtensionTabId(targetId)
    if (extRef) {
      const conn = this.extensionServer.getConnection(extRef.instanceId)
      if (!conn) throw new ToolFailure('unavailable', EXTENSION_UNAVAILABLE)
      let target = this.extTargets.get(targetId)
      if (target && !target.isDestroyed() && target.isAttached()) {
        return target
      }
      if (!target || target.isDestroyed()) {
        const known = this.extKnownTabs.get(targetId)
        target = new ExtensionCdpTarget(conn, extRef.tabId, {
          url: known?.url ?? 'about:blank',
          title: known?.title ?? '',
        })
        this.extTargets.set(targetId, target)
      }
      await target.ensureAttached()
      const off = target.onMessage((method, params) => {
        if (method === 'Page.javascriptDialogOpening') {
          const type = typeof params.type === 'string' ? params.type : 'alert'
          const accept = type === 'alert' || type === 'beforeunload'
          void target.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => {})
          this.deps.dialogOpened(targetId, type, accept)
          return
        }
        if (method === 'Page.frameNavigated') {
          const frame = params.frame as { parentId?: string; url?: string } | undefined
          if (frame && !frame.parentId) {
            if (typeof frame.url === 'string') target.updateMeta({ url: frame.url })
            void this.syncOverlayForTab(sessionId, target)
            this.emitSession(sessionId)
          }
        }
      })
      this.targetCleanups.get(targetId)?.()
      this.targetCleanups.set(targetId, off)
      this.deps.watchTarget(targetId, target)
      this.deps.reattachedTarget(targetId, target)
      await this.syncOverlayForTab(sessionId, target)
      return target
    }

    const client = await this.ensureConnected()
    const existing = client.attachedTarget(targetId)
    if (existing && !existing.isDestroyed()) return existing
    const target = await client.attachTarget(targetId)
    await target.sendCommand('Page.enable', {}).catch(() => {})
    await target.sendCommand('Runtime.enable', {}).catch(() => {})
    await target
      .sendCommand('Runtime.addBinding', {
        name: EXTERNAL_CONTROL_BINDING,
        executionContextName: EXTERNAL_ISOLATED_WORLD,
      })
      .catch(() => {})

    const off = target.onMessage((method, params) => {
      if (method === 'Page.javascriptDialogOpening') {
        const type = typeof params.type === 'string' ? params.type : 'alert'
        const accept = type === 'alert' || type === 'beforeunload'
        void target.sendCommand('Page.handleJavaScriptDialog', { accept }).catch(() => {})
        this.deps.dialogOpened(targetId, type, accept)
        return
      }
      if (method === 'Runtime.bindingCalled' && params.name === EXTERNAL_CONTROL_BINDING) {
        const raw = typeof params.payload === 'string' ? params.payload : ''
        this.handleOverlayMessage(sessionId, targetId, raw)
        return
      }
      if (method === 'Page.frameNavigated') {
        const frame = params.frame as { parentId?: string } | undefined
        if (frame && !frame.parentId) {
          this.directOverlayWorlds.delete(targetId)
          void this.syncOverlayForTab(sessionId, target)
          this.emitSession(sessionId)
        }
      }
    })
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.set(targetId, off)
    this.deps.watchTarget(targetId, target)
    this.deps.reattachedTarget(targetId, target)
    await this.syncOverlayForTab(sessionId, target)
    return target
  }

  private handleOverlayMessage(sessionId: string, _targetId: string, raw: string): void {
    let parsed: { type?: string }
    try {
      parsed = JSON.parse(raw) as { type?: string }
    } catch {
      return
    }
    // 严格锁屏互斥：仅接受用户显式点击「接管 / 交还 / 完成」触发的状态变更，忽略历史自动交互消息。
    if (parsed.type === 'take-over') {
      this.deps.userTakeOver(sessionId)
    } else if (parsed.type === 'hand-back') {
      this.deps.userHandBack(sessionId)
    } else if (parsed.type === 'done') {
      this.deps.userAnswerAsk(sessionId, 'done')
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
      if (!session.agentTab || parseExtensionTabId(session.agentTab)) continue
      if (this.deps.control(session.sessionId).kind === 'idle') continue
      const target = this.tabTarget(session.agentTab)
      if (target && !target.isDestroyed()) {
        void this.syncOverlayForTab(session.sessionId, target)
      }
    }
  }

  private async syncOverlayForTab(
    sessionId: string,
    target: CdpTarget,
    override?: SurfaceControl,
  ): Promise<void> {
    if (target.isDestroyed()) return
    const control = override ?? this.deps.control(sessionId)
    const locale = this.overlayLocale()
    const theme = this.overlayTheme()

    if (target instanceof ExtensionCdpTarget) {
      const conn = this.extensionServer.getConnection(target.instanceId)
      if (!conn?.alive) return
      await conn
        .request('overlay.update', {
          tabId: target.tabId,
          kind: control.kind,
          agentName: this.deps.agentLabel?.(sessionId) || 'Kettu Agent',
          reason: control.kind === 'asks' ? control.ask.reason : null,
          locale,
        })
        .catch(() => {})
      return
    }

    const directId = target instanceof ExternalCdpTarget ? target.targetId : null
    const script = buildExternalOverlayScript({
      kind: control.kind,
      agentName: this.deps.agentLabel?.(sessionId) || 'Kettu Agent',
      reason: control.kind === 'asks' ? control.ask.reason : null,
      locale,
      theme,
    })
    try {
      let contextId = directId ? this.directOverlayWorlds.get(directId) : undefined
      if (contextId === undefined) {
        const tree = await target.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
          'Page.getFrameTree',
        )
        const frameId = tree.frameTree?.frame?.id
        if (!frameId) return
        const world = await target.sendCommand<{ executionContextId?: number }>(
          'Page.createIsolatedWorld',
          { frameId, worldName: EXTERNAL_ISOLATED_WORLD, grantUniveralAccess: false },
        )
        if (typeof world.executionContextId !== 'number') return
        contextId = world.executionContextId
        if (directId) this.directOverlayWorlds.set(directId, contextId)
      }
      try {
        await target.sendCommand('Runtime.evaluate', {
          contextId,
          expression: script,
          silent: true,
        })
      } catch {
        // 旧隔离世界失效（如页面刚刷新）时重建隔离世界再补发一次状态。
        if (directId) this.directOverlayWorlds.delete(directId)
        const tree = await target.sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
          'Page.getFrameTree',
        )
        const frameId = tree.frameTree?.frame?.id
        if (!frameId) return
        const world = await target.sendCommand<{ executionContextId?: number }>(
          'Page.createIsolatedWorld',
          { frameId, worldName: EXTERNAL_ISOLATED_WORLD, grantUniveralAccess: false },
        )
        if (typeof world.executionContextId !== 'number') return
        if (directId) this.directOverlayWorlds.set(directId, world.executionContextId)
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
      const prevTarget = this.tabTarget(prevTabId)
      if (prevTarget && !prevTarget.isDestroyed()) {
        void this.syncOverlayForTab(session.sessionId, prevTarget, { kind: 'idle' })
      }
    }
    if (nextTabId && nextTabId !== prevTabId) {
      const nextTarget = this.tabTarget(nextTabId)
      if (nextTarget && !nextTarget.isDestroyed()) {
        void this.syncOverlayForTab(session.sessionId, nextTarget)
      }
    }
    this.syncDirectHeartbeatTimer()
  }

  /** 为 Chrome 直连模式下处于智能体锁定态的标签定时续约心跳，避免护盾看门狗误触发自毁。 */
  private syncDirectHeartbeatTimer(): void {
    let hasLockedDirectTab = false
    for (const session of this.sessions.values()) {
      if (!session.agentTab || parseExtensionTabId(session.agentTab)) continue
      if (this.deps.control(session.sessionId).kind !== 'agent') continue
      const target = this.client?.attachedTarget(session.agentTab)
      if (target && !target.isDestroyed()) {
        hasLockedDirectTab = true
        break
      }
    }
    if (!hasLockedDirectTab) {
      this.stopDirectHeartbeatTimer()
      return
    }
    if (this.directHeartbeatTimer) return
    this.directHeartbeatTimer = setInterval(() => {
      for (const session of this.sessions.values()) {
        if (!session.agentTab || parseExtensionTabId(session.agentTab)) continue
        if (this.deps.control(session.sessionId).kind !== 'agent') continue
        const target = this.client?.attachedTarget(session.agentTab)
        const contextId = this.directOverlayWorlds.get(session.agentTab)
        if (!target || target.isDestroyed() || contextId === undefined) continue
        void target
          .sendCommand('Runtime.evaluate', {
            contextId,
            expression: buildExternalHeartbeatScript(),
            silent: true,
          })
          .catch(() => {
            this.directOverlayWorlds.delete(session.agentTab!)
          })
      }
    }, DIRECT_OVERLAY_HEARTBEAT_MS)
    this.directHeartbeatTimer.unref?.()
  }

  private stopDirectHeartbeatTimer(): void {
    if (this.directHeartbeatTimer) {
      clearInterval(this.directHeartbeatTimer)
      this.directHeartbeatTimer = null
    }
  }

  private async navigateAndWait(target: CdpTarget, url: string): Promise<void> {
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
      const off = target.onMessage((method) => {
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
  }

  private waitForLoadEvent(target: CdpTarget): Promise<void> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        off()
        resolve()
      }
      const timer = setTimeout(finish, NAV_WAIT_MS)
      const off = target.onMessage((method) => {
        if (method === 'Page.loadEventFired' || method === 'Page.frameStoppedLoading') {
          finish()
        }
      })
    })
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
    // Popups opened from a session's tab join that session automatically.
    if (info.openerId) {
      for (const session of this.sessions.values()) {
        if (
          session.ownedTabs.includes(info.openerId) ||
          session.sharedTabs.includes(info.openerId)
        ) {
          if (!session.ownedTabs.includes(info.targetId)) {
            session.ownedTabs.push(info.targetId)
            this.setAgentTab(session, info.targetId)
            void this.ensureAttached(session.sessionId, info.targetId).catch(() => {})
          }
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
    this.allKnownPageTargets.delete(targetId)
    this.directOverlayWorlds.delete(targetId)
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    for (const session of this.sessions.values()) {
      const wasAgent = session.agentTab === targetId
      const had = session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)
      if (!had) continue
      session.ownedTabs = session.ownedTabs.filter((id) => id !== targetId)
      session.sharedTabs = session.sharedTabs.filter((id) => id !== targetId)
      session.allowedTabs.delete(targetId)
      if (wasAgent) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
        this.deps.agentTabClosed(session.sessionId)
      }
      this.emitSession(session.sessionId)
    }
    this.syncDirectHeartbeatTimer()
  }

  private handleTargetDetached(targetId: string): void {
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
    const run = (): void => {
      session.idleTimer = null
      if (this.deps.control(sessionId).kind !== 'idle') return
      for (const tabId of [...session.ownedTabs, ...session.sharedTabs]) {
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
  private async detachAndCloseTab(targetId: string): Promise<void> {
    await this.detachTargetClean(targetId)

    const extRef = parseExtensionTabId(targetId)
    if (extRef) {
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

    this.allKnownPageTargets.delete(targetId)
    if (this.client?.isConnected()) {
      await this.client.closeTarget(targetId).catch(() => {})
    }
  }

  /** Rolls back a newly created blank tab when attach, control gating, or initial navigation fails. */
  private async rollbackCreatedTab(session: ExternalSession, tabId: string): Promise<void> {
    session.ownedTabs = session.ownedTabs.filter((id) => id !== tabId)
    session.allowedTabs.delete(tabId)
    if (session.agentTab === tabId) {
      this.setAgentTab(session, session.ownedTabs[0] ?? session.sharedTabs[0] ?? null)
    }
    await this.detachAndCloseTab(tabId)
    this.emitSession(session.sessionId)
    this.syncExtensionStates()
  }

  private async detachTargetClean(targetId: string): Promise<void> {
    this.targetCleanups.get(targetId)?.()
    this.targetCleanups.delete(targetId)
    this.deps.forgetTarget(targetId)
    const ext = this.extTargets.get(targetId)
    if (ext) {
      await ext.detach().catch(() => {})
      return
    }
    const directTarget = this.client?.attachedTarget(targetId)
    if (directTarget && !directTarget.isDestroyed()) {
      // 断开直连调试前先移除页面护盾与胶囊，避免残留不可点击的遮罩层。
      const contextId = this.directOverlayWorlds.get(targetId)
      if (contextId !== undefined) {
        await directTarget
          .sendCommand('Runtime.evaluate', {
            contextId,
            expression: buildExternalOverlayScript({ kind: 'idle', agentName: '' }),
            silent: true,
          })
          .catch(() => {})
      }
    }
    this.directOverlayWorlds.delete(targetId)
    this.syncDirectHeartbeatTimer()
    if (this.client?.isConnected()) {
      await this.client.detachTarget(targetId).catch(() => {})
    }
  }

  private isTabReferencedAnywhere(targetId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.ownedTabs.includes(targetId) || session.sharedTabs.includes(targetId)) {
        return true
      }
    }
    return false
  }

  private pruneDeadTabs(session: ExternalSession, isExt: boolean): void {
    if (isExt) {
      const live = new Set(this.extKnownTabs.keys())
      session.ownedTabs = session.ownedTabs.filter((id) => !parseExtensionTabId(id) || live.has(id))
      session.sharedTabs = session.sharedTabs.filter(
        (id) => !parseExtensionTabId(id) || live.has(id),
      )
      if (
        session.agentTab &&
        parseExtensionTabId(session.agentTab) &&
        !live.has(session.agentTab)
      ) {
        session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
      }
      return
    }
    if (!this.client?.isConnected()) return
    const live = new Set(this.allKnownPageTargets.keys())
    session.ownedTabs = session.ownedTabs.filter((id) => parseExtensionTabId(id) || live.has(id))
    session.sharedTabs = session.sharedTabs.filter((id) => parseExtensionTabId(id) || live.has(id))
    if (session.agentTab && !parseExtensionTabId(session.agentTab) && !live.has(session.agentTab)) {
      session.agentTab = session.ownedTabs[0] ?? session.sharedTabs[0] ?? null
    }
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
      for (const id of [...session.ownedTabs, ...session.sharedTabs]) {
        if (!parseExtensionTabId(id) && this.client.attachedTarget(id)) {
          attached.add(id)
        }
      }
    }
    return attached.size
  }

  /** 切离外部浏览器时撤销当前外部操作标签的页面护盾。 */
  private releaseExternalOverlay(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session?.agentTab) return
    const target = this.tabTarget(session.agentTab)
    if (target && !target.isDestroyed()) {
      void this.syncOverlayForTab(sessionId, target, { kind: 'idle' })
    }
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
    const checkAutoConnect = async (): Promise<DiscoveredActivePort | null> =>
      autoConnected ? this.activePort : await this.discoverPort().catch(() => null)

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
      const preferred = this.extensionServer.getConnection(null)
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
            'Chrome direct (autoconnect) is not available or offline. Call browser_targets to see connected browser profiles, or enable chrome://inspect/#remote-debugging.',
        },
      }
    }

    // 1. 按稳定 instanceId 精确匹配。
    const byId = connections.find((conn) => conn.instanceId === query)
    if (byId) return { kind: 'extension', conn: byId }

    // 2. 按完整显示名（如 "Google Chrome · test2" 或 "Google Chrome test2"）忽略大小写匹配。
    const byDisplay = connections.filter((conn) => {
      const full = normalizeTargetLabel(extensionDisplayName(conn))
      const spaced = `${conn.browserName} ${conn.profileName}`
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
      return full === normalized || spaced === normalized
    })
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

  private ensureSession(sessionId: string): ExternalSession {
    let session = this.sessions.get(sessionId)
    if (!session) {
      session = {
        sessionId,
        ownedTabs: [],
        sharedTabs: [],
        allowedTabs: new Set(),
        allowedTargets: new Set(),
        agentTab: null,
        idleTimer: null,
        extensionInstanceId: null,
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
