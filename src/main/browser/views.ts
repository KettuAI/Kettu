// The tabs of each session's browser in the side panel. Main owns every page, since only it holds
// web contents; the renderer draws the pane's frame and tab strip and tells main where the page
// sits.

import { randomUUID } from 'node:crypto'
import { BrowserWindow, session as electronSession, shell, WebContentsView } from 'electron'
import type {
  HandlerDetails,
  Input,
  LoadURLOptions,
  WebContents,
  WindowOpenHandlerResponse,
} from 'electron'
import {
  AGENT_VIEWPORT,
  BROWSER_DIALOG_LIMITS,
  BROWSER_NO_WINDOW,
  BROWSER_PARTITION,
  canonicalBrowserUrl,
  customViewportFor,
  desktopViewportFor,
  fitPageViewport,
  isAnnotatableBrowserUrl,
  isBrowserDialogType,
  isUsableBrowserFrame,
  isUsableDevToolsFrame,
  MAX_SESSION_TABS,
  PAGE_SIZES,
  samePageSize,
  SIZE_LINE_ROOM,
  type BrowserBounds,
  type BrowserCertError,
  type BrowserConsoleError,
  type BrowserConsoleErrorsEvent,
  type BrowserDevToolsFreezeResult,
  type BrowserFreezeResult,
  type BrowserDevToolsMode,
  type BrowserDialogType,
  type BrowserAnnotatedEvent,
  type BrowserElementRect,
  type BrowserFindOptions,
  type BrowserFindResult,
  type BrowserJavaScriptDialog,
  type BrowserNotice,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
  type BrowserState,
  type BrowserTab,
  type PageSize,
  type PanePageSizeMode,
} from '@shared/browser'
import {
  IDLE_CONTROL,
  type ControlAgent,
  type ControlOverlayRequest,
  type ControlPoint,
  type SurfaceControl,
} from '@shared/control'
import type { SettingsFile } from '@shared/settings'
import type { ThemesState } from '@shared/themes'
import { forwardedKey } from '../artifacts/guards'
import { limitBroadcasts } from '../events'
import { sendEvent } from '../events'
import { liveContents } from '../live-contents'
import { createLogger } from '../log'
import { isAuxiliaryWindow } from '../window'
import { notifyWindowChildBlur, notifyWindowChildFocus } from '../window-focus'
import type { AllowedSites } from '@shared/ipc'
import { keepTree } from './accessibility-tree'
import {
  annotationCaptureBounds,
  ANNOTATE_BINDING,
  ANNOTATE_WORLD,
  buildAnnotateInstallScript,
  buildAnnotateTeardownScript,
  parseBindingMessage,
  sanitizeAnnotatedPayload,
} from './annotate'
import {
  BrowserCertExceptions,
  buildBrowserCertError,
  certFingerprintSha256,
  httpsOriginOf,
} from './cert-exceptions'
import { appendConsoleError, parseCdpConsoleError } from './console-errors'
import { deviceCommands, deviceOf, metricsOf } from './emulation'
import { watchLoad } from './load-watch'
import { isBlockingBrowserNotice, isUploadRequest, LocalMediaRangeTracker } from './media-range'
import {
  classifyNavigationGuard,
  formResubmitMessage,
  isMainFrameEvent,
  loadOptionsForPostBody,
  NavigationReplayTracker,
  originRefusalMessage,
  type OriginNavSource,
} from './navigation-replay'
import { originOf, BrowserOrigins, type BrowserOriginStore } from './origins'
import { PageOverlay, type OverlayParent } from './overlay'
import { isHeldMouse, isUserActivationInput, pageKey } from './page-input'
import { encodeNativeImageToDataUrl } from './png-encoder'
import { BrowserPolicy, isAllowedNavigation, isHttp } from './policy'
import {
  IDLE_TAB_RELEASE_MS,
  idleTabsToRelease,
  MAX_LIVE_TABS,
  TabStrip,
  tabsToRelease,
  type LiveTab,
} from './tabs'

const log = createLogger('browser')

/** The size a page renders at, off screen, until the pane reports its frame. */
export const DEFAULT_BOUNDS: BrowserBounds = { x: 0, y: 0, width: 1280, height: 800, radius: 0 }

/** How long a navigation an agent asked for may take. */
export const NAVIGATION_TIMEOUT_MS = 30_000

/** How long a screenshot for a message may take before it gives up. */
export const CAPTURE_TIMEOUT_MS = 10_000

/** How long the overlay stays after the turn ended, while its light and pill leave. */
const OVERLAY_LEAVE_MS = 480

/** How long the overlay's page is kept, off screen, after the last turn that used a page ended. */
const OVERLAY_KEEP_MS = 60_000

/** 截图结束恢复视口/缩放后，撤除静态遮罩前等待新帧提交的最长兜底时限（毫秒）。 */
export const COVER_UNCOVER_TIMEOUT_MS = 250

/** How long a still of a page may take; a page that draws no frame gets no cover. */
const STILL_MS = 500

/** 解冻恢复可见前等待合成器产出首个有效帧的最长时限（毫秒），超时后降级直接显示以避免阻塞。 */
export const THAW_FRAME_TIMEOUT_MS = 120

/** 恢复可见后等待页面提交一帧绘制再通知渲染进程移除静态截图的最长时限（毫秒）。 */
export const THAW_PAINT_TIMEOUT_MS = 48

/** How long a page may take to confirm its size before what waits on it goes on. */
const SIZE_MS = 2_000

/** Grace window pairing a user pointer/touch activation with the resulting WebContents focus event. */
const USER_FOCUS_GRACE_MS = 250

/** Coalescing interval for pushing captured console errors from main to the renderer. */
const CONSOLE_ERROR_FLUSH_MS = 100

/** WebPreferences for built-in browser DevTools views and detached windows. */
const DEVTOOLS_WEB_PREFERENCES: Electron.WebPreferences = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  focusOnNavigation: false,
}

/**
 * WebPreferences shared by every built-in browser tab and adopted popup. `focusOnNavigation: false`
 * stops Electron's `ReadyToCommitNavigation` hook from calling `SetInitialFocus()` on reloads, HMR,
 * or hidden-tab navigations while the user is typing in the main window.
 */
const BROWSER_WEB_PREFERENCES: Electron.WebPreferences = {
  partition: BROWSER_PARTITION,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  webSecurity: true,
  focusOnNavigation: false,
}

/** Thrown when an operation requires a live desktop window to host browser views, but none exists. */
export class NoBrowserWindowError extends Error {
  constructor(message = BROWSER_NO_WINDOW) {
    super(message)
    this.name = 'NoBrowserWindowError'
  }
}

/** A navigation that ended, or the Chromium error that stopped it. */
export type NavigateResult =
  | { ok: true; url: string; title: string | null }
  // `not_allowed`: the user refused a new origin, or did not answer in time.
  // `unavailable`: no live desktop window is open to host the built-in browser.
  | { ok: false; error: string; code?: 'not_allowed' | 'unavailable' }

/** A tab as the agent's `browser_tabs` lists it. */
export interface AgentTabInfo {
  id: string
  url: string | null
  title: string | null
  released: boolean
  by: 'agent' | 'user'
  usable: boolean
}

/** Controls timeout and cancellation for a screenshot run through `BrowserViews.steady`. */
export interface SteadyOptions {
  /** Bounded time limit for the capture; when exceeded, cover and stalled CDP state are recovered. */
  timeoutMs?: number
  /** Aborts the capture immediately when the caller's tool call times out or is cancelled. */
  signal?: AbortSignal
}

/**
 * The viewport mode chosen for a tab: native pane fill (`fit`), responsive desktop (`desktop`),
 * fixed-width adaptive-height custom viewport (`custom`), or a fixed-aspect mobile device preset (`fixed`).
 */
type TabSizeChoice =
  | { kind: 'fit' }
  | { kind: 'desktop' }
  | { kind: 'custom'; size: PageSize }
  | { kind: 'fixed'; size: PageSize }

interface Tab {
  id: string
  sessionId: string
  view: WebContentsView | null
  /** 当前 `view` 实际挂载的宿主窗口（可见主窗口或后台隐藏宿主窗口） */
  hostWindow: BrowserWindow | null
  lastUrl: string | null
  lastTitle: string | null
  notice: BrowserNotice | null
  /** Pending main-frame TLS certificate error waiting on explicit user decision. */
  pendingCertError: BrowserCertError | null
  /** 最近一次可见或离开视野的时间戳（用于上限 LRU 与隐藏空闲释放计时）。 */
  lastShown: number
  /** 当前页面视图是否处于屏幕可见状态，用于在从可见切换为隐藏瞬间刷新 `lastShown`。 */
  shown: boolean
  loading: boolean
  /** When its page last showed that its load gets on, in ms since the epoch. */
  loadAliveAt: () => number
  /** Its page was released to stay within the live limit; showing it loads it again. */
  released: boolean
  /** The navigation that has not ended yet, by the page's promise handlers. */
  pending: ((result: NavigateResult) => void) | null
  /** A navigation waits for the user to answer a new origin. */
  asking: boolean
  /** Restarts the pending navigation's time limit, which a site's wait extends. */
  restartWait: (() => void) | null
  /** An agent used it at least once. */
  used: boolean
  /** The size mode the agent or the user picked for this tab. */
  choice: TabSizeChoice
  /**
   * Minimum desktop logical width locked while an agent actively drives this tab, keeping
   * horizontal responsive breakpoints stable across panel resizes while logical height adapts to
   * fill the pane with zero bottom empty space.
   */
  frozenDesktopWidth: number | null
  /** What its page was last told: the size it keeps and the scale it draws at; null for none. */
  told: { size: PageSize; scale: number } | null
  /** The latest size or scale its page was told and has not confirmed yet. */
  sizing: Promise<void> | null
  /** The pinch zoom limit its page was last told; null when that is not known. */
  pinchMax: number | null
  /** Kept at 1 while a document commits or a double tap resets it, whoever uses the page. */
  pinchHeld: boolean
  /** The latest pinch zoom limit or reset its page has not confirmed yet. */
  pinching: Promise<void> | null
  /** Whether the page is zoomed by a pinch; `maybe` when its history may have brought one back. */
  pinched: 'no' | 'maybe' | 'yes'
  /** The user pinched in this tab before, so its history may hold zoomed pages. */
  everPinched: boolean
  /** Active frame-subscription listeners shared by thaw warmup and hidden-view screenshots. */
  frameSubscribers: Set<() => void>
  /** Active frame-subscription listeners used by docked DevTools thaw warmup. */
  devtoolsFrameSubscribers: Set<() => void>
  /** Whether element annotation mode is active on this tab. */
  annotating: boolean
  annotatingRegion?: true
  /** Random token validating CDP binding messages from the active annotation overlay. */
  annotateToken: string | null
  /** Isolated world execution context id holding the active annotation overlay, if any. */
  annotateContextId: number | null
  /** Monotonic counter preventing stale async annotate enable calls from activating after disable. */
  annotateOp: number
  /** Timestamp of the last non-injected user pointer or touch activation on this tab. */
  lastUserInputAt: number
  /** Pending deferred check returning unsolicited focus from this tab to the host window. */
  focusRestoreTimer: ReturnType<typeof setTimeout> | null
  /** Whether Electron's findInPage currently has active highlights on this tab. */
  findActive: boolean
  /** Current DevTools display mode for this tab. */
  devtoolsMode: BrowserDevToolsMode
  /** Native view hosting Chromium DevTools, reparented between docked and detached modes. */
  devtoolsView: WebContentsView | null
  /** Standalone window hosting `devtoolsView` while detached. */
  devtoolsWindow: BrowserWindow | null
  /** Window that currently mounts `devtoolsView` as a child view. */
  devtoolsHostWindow: BrowserWindow | null
  /** Whether `devtoolsView` is currently marked visible on its host window. */
  devtoolsShown: boolean
  /** Pending interactive JS dialog (`alert`, `confirm`, `prompt`, `beforeunload`) waiting on the user. */
  dialog: BrowserJavaScriptDialog | null
  /** True while `destroy()` is tearing down this tab so any `beforeunload` dialog auto-accepts. */
  closing: boolean
  /** Recent console errors and uncaught exceptions captured over CDP. */
  consoleErrors: BrowserConsoleError[]
  /** Monotonic id counter for console errors captured on this tab. */
  consoleErrorSeq: number
  /** Throttled timer flushing updated console errors to the renderer. */
  consoleErrorFlushTimer: ReturnType<typeof setTimeout> | null
  /** Active HTTP upload request ids tracked via session.webRequest. */
  activeUploads: Set<number>
}

/** Tracks whether a host window's own renderer (e.g. composer) currently owns keyboard focus. */
interface HostFocusState {
  rendererFocused: boolean
  rendererFocusedAt: number
  dispose(): void
}

/** 截图期间覆盖在页面之上的静态遮罩状态（仅追踪所属标签与并发引用计数）。 */
interface Cover {
  tabId: string
  /** 当前共用该遮罩的在途截图数量。 */
  uses: number
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new Error('aborted')
}

function normalizeDialogType(value: unknown): BrowserDialogType {
  return isBrowserDialogType(value) ? value : 'alert'
}

function clampDialogText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) : value
}

function normalizeDialogUrl(value: unknown, fallback: string | null): string | null {
  if (typeof value === 'string' && value.length > 0) {
    return value.slice(0, BROWSER_DIALOG_LIMITS.url)
  }
  return fallback ? fallback.slice(0, BROWSER_DIALOG_LIMITS.url) : null
}

/** What a page's view shows now, or null when it cannot be read in time. */
function stillOf(contents: WebContents): Promise<Electron.NativeImage | null> {
  if (typeof contents.capturePage !== 'function') return Promise.resolve(null)
  return new Promise((resolve) => {
    let settled = false
    const finish = (image: Electron.NativeImage | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(image)
    }
    const timer = setTimeout(() => finish(null), STILL_MS)
    void contents
      .capturePage()
      .then((image) => finish(image))
      .catch(() => finish(null))
  })
}

interface Browser {
  sessionId: string
  strip: TabStrip
  bounds: BrowserBounds
  /** Whether the pane reported a frame; until then `bounds` is a default and no page shows. */
  framed: boolean
  /** True when the page slot temporarily shrank below the minimum usable size and must stay hidden. */
  pageFrameHidden: boolean
  shown: boolean
  frozen: boolean
  /** 当前会话是否处于 Agent 驱动态（用于配合冻结状态统一同步后台节流策略）。 */
  driving: boolean
  /** 单调递增的冻结/解冻操作序号，用于取消并发 freeze/thaw 或面板/标签切换时的过期异步流程。 */
  freezeOp: number
  /** 最近一次成功冻结捕获的截图 dataURL，供解冻中途被再次冻结时直接复用。 */
  frozenStill: string | null
  /** 中断正在等待新帧或绘制确认的解冻流程。 */
  abortThaw: (() => void) | null
  /** The session's agent, as the pane names it, for the overlay's pill. */
  agent: ControlAgent | null
  /** True when this browser belongs to a read-only Bot work session. */
  readOnly: boolean
  /** Monotonic counter canceling stale async freeze/thaw flows on the docked DevTools view. */
  devtoolsFreezeOp: number
  /** Whether the docked DevTools view is hidden behind a renderer overlay still. */
  devtoolsFrozen: boolean
  /** Latest captured still of the docked DevTools view for immediate reuse on re-freeze. */
  devtoolsFrozenStill: string | null
  /** Aborts an in-flight docked DevTools thaw warmup or paint confirmation. */
  abortDevToolsThaw: (() => void) | null
  /** Reported frame of the docked DevTools body slot below the page, or null when closed/detached. */
  devtoolsBounds: BrowserBounds | null
}

/** How far a page zooms with a trackpad pinch, which magnifies it without laying it out again. */
export const MAX_PINCH_ZOOM = 3

/** How long a reset keeps a page at its own size, past Chromium's smart zoom or restored zoom. */
const PINCH_RESET_MS = 300

export interface BrowserViewsDeps {
  /** The window a session's pages sit over, the main one without a session; null while none exists. */
  window(sessionId?: string): BrowserWindow | null
  /** 无可见主窗口时按需创建隐藏宿主窗口承载后台内置浏览器；未提供时保持无窗口报错 */
  ensureWindow?(): BrowserWindow | null
  /** 当前是否允许按需创建隐藏宿主窗口（例如应用退出流程中返回 false） */
  canEnsureWindow?(): boolean
  send(state: BrowserState): void
  /** A tab's page opened a dialog, which was answered at once; the call in flight says so. */
  dialogOpened?(tabId: string, type: string, accepted: boolean): void
  /** A navigation notice for the agent's current action (for example, an approved form POST that needs resubmission). */
  navigationNotice?(tabId: string, message: string): void
  /** Who uses a session's browser, which the pane, the label and the overlay draw. */
  control?(sessionId: string): SurfaceControl
  /** Whether an input event a tab's page reports right now is the agent's own. */
  isInjecting?(tabId: string): boolean
  /** The overlay's Take over, Hand back, Done or Skip on a page. */
  overlayRequest?(sessionId: string, request: ControlOverlayRequest): void
  /** What the overlay's page reads to look as the window does. */
  settings?(): SettingsFile
  themes?(): ThemesState
  systemLocale?: string
  /** A tab's web contents is ready, before its first navigation starts. */
  created?(tabId: string, contents: WebContents): void
  /** A tab's debugger was detached and reattached to recover a stalled CDP command; re-enable domains without re-binding listeners. */
  reattached?(tabId: string, contents: WebContents): void
  /** A tab's web contents is gone: its next one starts afresh. */
  closed?(tabId: string): void
  /** The agent's tab crashed or stopped responding: a call waiting on it fails with `message`. */
  failed?(sessionId: string, kind: 'crashed' | 'unresponsive', message: string): void
  /** The projects' always-allowed origins, which the pages ask for before opening a site. */
  origins: BrowserOriginStore
  /** A page asked for a new origin, for the session's thread. */
  originAsked?(request: { id: number; sessionId: string; origin: string }): void
  /** The wait ended, so the session's card takes the answer too; from either place it is one. */
  originAnswered?(request: { id: number; sessionId: string; decision: BrowserOriginAnswer }): void
  /** A browser went with its session, which the renderer no longer lists. */
  removed?(sessionId: string): void
  /** A session's browser closed its last tab: nothing drives it now. */
  ended?(sessionId: string): void
  /** The agent's current tab closed while other tabs stay open: control of it ended. */
  agentTabClosed?(sessionId: string): void
  /** The user closed the browser side panel while holding takeover control. */
  panelClosed?(sessionId: string): void
  /** A page opened a site, and later named its icons, which links in replies show. */
  siteOpened?(pageUrl: string, favicons?: string[]): void
  /** The user picked an element in a tab while annotation mode was active. */
  annotated?(event: BrowserAnnotatedEvent): void
  /** Electron's findInPage reported match updates or cleared find on a tab. */
  findResult?(result: BrowserFindResult): void
  /** Captured console errors updated for a session's selected tab. */
  consoleErrors?(event: BrowserConsoleErrorsEvent): void
  /** Creates a standalone window to host popped-out built-in browser DevTools. */
  createDevToolsWindow?(title: string): BrowserWindow | null
  /** How long a new origin waits for the user; set only by tests, which cannot wait 2 minutes. */
  originWaitMs?: number
  /** 后台隐藏标签页空闲超时释放时长（毫秒）；未指定时使用 `IDLE_TAB_RELEASE_MS`。 */
  idleReleaseMs?: number
}

/** 底层页面兜底拦截滚轮时触发胶囊轻弹提示的节流间隔（毫秒）。 */
const HELD_WHEEL_THROTTLE_MS = 700

let nextTab = 1

export class BrowserViews {
  private readonly browsers = new Map<string, Browser>()
  private readonly tabs = new Map<string, Tab>()
  private readonly policy: BrowserPolicy
  private readonly browserSession = electronSession.fromPartition(BROWSER_PARTITION)
  /** The running call of each session, which an origin wait holds up. */
  private readonly originWaits = new Map<
    string,
    { callId: number; waiting: (on: boolean) => void }
  >()
  readonly origins: BrowserOrigins
  private readonly overlay: PageOverlay
  /** 上一次因拦截滚轮向遮罩发送提示的时间戳，用于避免触控板惯性滚动高频触发胶囊抖动。 */
  private lastHeldWheelAt = 0
  /** The tab the overlay covers or last covered. */
  private overlayTab: string | null = null
  /** Takes the overlay off its page once its leaving has played. */
  private overlayLeave: ReturnType<typeof setTimeout> | null = null
  /** Lets the overlay's page go once no turn has used a page for a while. */
  private overlayDrop: ReturnType<typeof setTimeout> | null = null
  private cover: Cover | null = null
  /** Last real pane bounds reported by any session, used as initial desktop layout hint before a new browser is framed. */
  private lastBounds: BrowserBounds | null = null
  /** 桌面无可见窗口时按需创建的隐藏宿主窗口 */
  private hiddenHostWindow: BrowserWindow | null = null
  /** 当前处于 HTML 全屏态的主窗口集合，用于暂隐其上的内置浏览器视图避免压盖视频全屏。 */
  private readonly htmlFullscreenWindows = new Set<BrowserWindow>()
  /** Focus ownership tracked per visible host window so background/reloading views never steal focus. */
  private readonly hostFocus = new WeakMap<BrowserWindow, HostFocusState>()
  /** 后台隐藏页面空闲释放的单例按需定时器（无待释放页面时不常驻）。 */
  private idleReleaseTimer: ReturnType<typeof setTimeout> | null = null
  private schedulingIdleRelease = false
  private readonly idleReleaseMs: number
  private readonly certExceptions = new BrowserCertExceptions()
  private readonly navReplay = new NavigationReplayTracker()
  private readonly mediaRange = new LocalMediaRangeTracker()
  private nextDialogId = 1
  private nextCertErrorId = 1

  constructor(private readonly deps: BrowserViewsDeps) {
    this.idleReleaseMs = deps.idleReleaseMs ?? IDLE_TAB_RELEASE_MS
    this.policy = new BrowserPolicy(this.browserSession, {
      downloadBlocked: (contents) => this.downloadBlocked(contents.id),
      requestObserved: (details) => {
        const tab = this.tabByContentsId(details.webContentsId)
        if (!tab) return
        this.navReplay.observeBeforeRequest(tab.id, details)
        if (typeof details.id === 'number' && isUploadRequest(details)) {
          tab.activeUploads.add(details.id)
        }
      },
    })
    this.policy.install()
    this.mediaRange.installWebRequest(this.browserSession.webRequest, {
      tabIdOf: (id) => this.tabByContentsId(id)?.id ?? null,
      onBeforeRedirect: (tabId, d) => this.navReplay.observeBeforeRedirect(tabId, d),
      endUpload: (id) => this.endUpload(id),
      onUnsupported: (tabId, url) => {
        const tab = this.tabs.get(tabId)
        this.mediaRange.applyUnsupported(
          tab,
          url,
          () => {
            if (tab) void this.disableAnnotate(tab, false)
          },
          () => {
            if (tab) this.emitTab(tab)
            this.scheduleIdleRelease()
          },
        )
      },
    })
    this.origins = new BrowserOrigins(deps.origins, {
      asked: (request) => deps.originAsked?.(request),
      settled: (request) => deps.originAnswered?.(request),
      changed: (sessionId) => {
        const browser = this.browsers.get(sessionId)
        if (browser) this.emit(browser)
      },
      ...(deps.settings
        ? { strictPermissions: () => deps.settings!().general.strictPermissions === true }
        : {}),
      ...(deps.originWaitMs !== undefined ? { waitMs: deps.originWaitMs } : {}),
    })
    this.overlay = new PageOverlay({
      window: () => deps.window(this.tabs.get(this.overlayTab ?? '')?.sessionId),
      systemLocale: deps.systemLocale ?? 'en',
      settings: () => deps.settings!(),
      themes: () => deps.themes!(),
      zoom: () => deps.settings?.().appearance.zoom ?? 1,
      request: (sessionId, request) => {
        if (!this.isReadOnly(sessionId)) deps.overlayRequest?.(sessionId, request)
      },
      key: (sessionId, input) => this.appKey(sessionId, input),
    })
  }

  /** The artifacts service's port; a page never reaches it. */
  setServicePort(port: number | null, externalPort?: number | null): void {
    this.policy.setServicePort(port, externalPort)
  }

  /** The project a session's browser belongs to, from the agent's call that drives it. */
  setProject(sessionId: string, projectPath: string): void {
    this.origins.setProject(sessionId, projectPath)
  }

  /** Updates whether external `http(s)` origins require per-site confirmation cards for `sessionId`. */
  setStrictOrigins(sessionId: string, strict: boolean): void {
    this.origins.setStrictOrigins(sessionId, strict)
  }

  /**
   * While an agent's call waits for a new origin, its own time limit grows to the wait's, so the
   * call fails `not_allowed` when the user does not answer rather than timing out first.
   */
  setOriginWait(
    sessionId: string,
    callId: number,
    waiting: ((waiting: boolean) => void) | null,
  ): void {
    if (!waiting) {
      if (this.originWaits.get(sessionId)?.callId === callId) this.originWaits.delete(sessionId)
    } else {
      this.originWaits.set(sessionId, { callId, waiting })
    }
  }

  /** The pane's or the card's answer to a new origin; both show the one request. */
  answerOrigin(sessionId: string, requestId: number, decision: BrowserOriginDecision): void {
    this.origins.answer(sessionId, requestId, decision)
  }

  /**
   * Answers a pending interactive JavaScript dialog on a tab in `sessionId`. Ignores stale or
   * unknown dialog ids so duplicate clicks or late IPC messages never affect a later dialog.
   */
  answerDialog(sessionId: string, dialogId: number, accept: boolean, promptText?: string): boolean {
    const browser = this.browsers.get(sessionId)
    if (!browser) return false
    const tab = this.tabsOf(browser).find((candidate) => candidate.dialog?.id === dialogId)
    if (!tab || !tab.dialog) return false
    const dialog = tab.dialog
    tab.dialog = null
    this.emitTab(tab)
    const contents = this.contentsOf(tab)
    if (contents?.debugger.isAttached()) {
      const accepted = dialog.type === 'alert' ? true : accept
      const params: Record<string, unknown> = { accept: accepted }
      if (dialog.type === 'prompt' && accepted) {
        params.promptText = promptText ?? dialog.defaultPrompt
      }
      void contents.debugger.sendCommand('Page.handleJavaScriptDialog', params).catch(() => {})
    }
    this.scheduleIdleRelease()
    return true
  }

  /**
   * Explicitly grants a session-only in-memory TLS exception for the currently pending certificate
   * error on `sessionId`'s selected tab and reloads that URL. Strictly gated on manual user control
   * (never callable by agents or read-only Bot sessions, and keyed by main's own observed
   * `(origin, cert SHA-256 fingerprint)`).
   */
  acceptCertError(sessionId: string, certErrorId: number): boolean {
    if (this.isReadOnly(sessionId) || !this.paneControl(sessionId)) return false
    const browser = this.browsers.get(sessionId)
    if (!browser) return false
    const tab = this.selectedTab(browser)
    const pending = tab?.pendingCertError
    if (!tab || !pending || pending.id !== certErrorId) return false
    const granted = this.certExceptions.grant({
      origin: pending.origin,
      fingerprint: pending.fingerprint,
      subject: pending.subject,
      issuer: pending.issuer,
      validStart: pending.validStart,
      validExpiry: pending.validExpiry,
      error: pending.error,
    })
    if (!granted) return false
    tab.pendingCertError = null
    tab.notice = null
    this.open(tab, pending.url)
    this.emitAll()
    return true
  }

  /**
   * Revokes an in-memory TLS exception for `origin`, closes pooled session connections so Chromium
   * cannot reuse an existing TLS socket, and reloads any open tabs at that origin to re-enforce TLS.
   */
  async revokeCertException(sessionId: string, origin: string): Promise<boolean> {
    if (this.isReadOnly(sessionId)) return false
    const canonical = httpsOriginOf(origin)
    if (!canonical) return false
    if (!this.certExceptions.revoke(canonical)) return false
    if (typeof this.browserSession.closeAllConnections === 'function') {
      await this.browserSession.closeAllConnections().catch(() => {})
    }
    for (const tab of this.tabs.values()) {
      const tabUrl = this.urlOf(tab)
      if (!tabUrl || httpsOriginOf(tabUrl) !== canonical) continue
      const contents = this.contentsOf(tab)
      if (!contents || contents.isDestroyed()) continue
      tab.pendingCertError = null
      tab.notice = null
      if (typeof contents.reloadIgnoringCache === 'function') {
        contents.reloadIgnoringCache()
      } else {
        contents.reload()
      }
    }
    this.emitAll()
    return true
  }

  /** Whether `url` currently requires user origin approval for `sessionId`. */
  needsOriginApproval(sessionId: string, url: string): boolean {
    return this.origins.needsAsking(sessionId, url)
  }

  /**
   * Checks whether `sessionId` may open `url` under the shared origin policy, asking the user in
   * the session's thread when needed. Used by external browser backends alongside built-in views.
   */
  async checkOrigin(sessionId: string, url: string): Promise<'allow' | 'deny' | 'timeout'> {
    if (!this.origins.needsAsking(sessionId, url)) return 'allow'
    const origin = originOf(url)
    if (origin === null) return 'allow'
    this.originWaiters(sessionId, true)
    try {
      const decision = await this.origins.ask(sessionId, origin)
      if (decision === 'session' || decision === 'project') return 'allow'
      return decision === 'timeout' ? 'timeout' : 'deny'
    } finally {
      this.originWaiters(sessionId, false)
    }
  }

  /** Settings' always-allowed sites, and what its Remove takes away. */
  allowedSites(): AllowedSites[] {
    return this.origins.allowedSites()
  }

  removeAllowedSite(projectPath: string, origin: string): void {
    this.origins.removeAllowedSite(projectPath, origin)
  }

  /** Writes a pending allowed site before the app goes. */
  flushOrigins(): Promise<void> {
    return this.origins.flush()
  }

  isReadOnly(sessionId: string): boolean {
    return this.browsers.get(sessionId)?.readOnly === true
  }

  show(sessionId: string, agent: ControlAgent | null = null, readOnly = false): void {
    const browser = this.browser(sessionId)
    browser.agent = agent
    browser.readOnly = readOnly
    if (readOnly) {
      for (const tab of this.tabsOf(browser)) {
        if (tab.dialog) this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: false })
      }
    }
    for (const other of this.browsers.values()) {
      if (other !== browser && other.shown) {
        other.shown = false
        other.frozen = false
        other.devtoolsFrozen = false
        this.cancelFreeze(other)
        this.syncThrottling(other)
        this.disableBrowserAnnotate(other)
        this.present(other)
      }
    }
    browser.shown = true
    browser.frozen = false
    browser.devtoolsFrozen = false
    this.cancelFreeze(browser)
    this.syncThrottling(browser)
    this.present(browser)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
  }

  hide(sessionId: string): void {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    browser.shown = false
    browser.frozen = false
    browser.devtoolsFrozen = false
    this.cancelFreeze(browser)
    this.syncThrottling(browser)
    this.disableBrowserAnnotate(browser)
    this.present(browser)
    this.syncOverlay()
  }

  /**
   * Hides browser views attached to `window` without closing tabs or interrupting background agent
   * work, so native views cannot cover recovery UI when a window is revoked or reloads.
   */
  hideWindow(window: BrowserWindow): void {
    let changed = false
    for (const browser of this.browsers.values()) {
      const attached =
        this.tabsOf(browser).some(
          (tab) => tab.hostWindow === window || tab.devtoolsHostWindow === window,
        ) || this.visibleWindow(browser.sessionId) === window
      if (!attached) continue
      if (browser.shown || browser.frozen || browser.devtoolsFrozen) {
        browser.shown = false
        browser.frozen = false
        browser.devtoolsFrozen = false
        this.cancelFreeze(browser)
        this.syncThrottling(browser)
        this.disableBrowserAnnotate(browser)
        this.present(browser)
        changed = true
      }
    }
    if (changed) this.syncOverlay()
  }

  /**
   * The user closed the browser side panel while holding takeover control: hide the views and
   * immediately release takeover so the agent and UI do not stay stuck waiting for hand-back.
   */
  releaseTakeover(sessionId: string): void {
    const browser = this.browsers.get(sessionId)
    if (browser) {
      browser.shown = false
      browser.frozen = false
      browser.devtoolsFrozen = false
      this.cancelFreeze(browser)
      this.syncThrottling(browser)
      this.disableBrowserAnnotate(browser)
      this.present(browser)
    }
    this.deps.panelClosed?.(sessionId)
    this.syncOverlay()
  }

  /**
   * Destroys every tab of the session's browser. The session stays, so the next navigation starts
   * a new tab; hiding still only takes the pages off screen. The browser keeps whether the pane
   * shows it and its frame, which the pane reports only when it mounts and its page appears.
   */
  close(sessionId: string): void {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    browser.frozen = false
    browser.devtoolsFrozen = false
    this.cancelFreeze(browser)
    this.disableBrowserAnnotate(browser, false)
    for (const tab of this.tabsOf(browser)) this.dropTab(tab)
    browser.strip.clear()
    this.origins.close(sessionId)
    this.deps.ended?.(sessionId)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
  }

  /** A tab the user opened, blank or at `url`, at the end of the strip and selected. */
  newTab(sessionId: string, url?: string): string | null {
    if (url !== undefined && !isHttp(url)) {
      throw new Error('A browser page opens an http or https address only')
    }
    const browser = this.browser(sessionId)
    if (browser.strip.size >= MAX_SESSION_TABS) return null
    const previous = this.selectedTab(browser)
    if (previous?.findActive) this.clearFind(previous, true)
    this.cancelFreeze(browser)
    this.disableBrowserAnnotate(browser)
    const tab = this.addTab(browser, { select: true, agent: false })
    this.syncThrottling(browser)
    this.present(browser)
    if (url !== undefined) this.open(tab, url)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
    return tab.id
  }

  /**
   * Opens a page an earlier run left in a new tab at the end of the strip. It is selected only when
   * the browser has no other tab, so restoring never moves the user off the page they are on.
   */
  restoreTab(sessionId: string, url: string): string | null {
    if (!isHttp(url)) throw new Error('A browser page opens an http or https address only')
    if (!this.hasWindow()) return null
    const browser = this.browser(sessionId)
    if (browser.strip.size >= MAX_SESSION_TABS) return null
    const tab = this.addTab(browser, { select: false, agent: false })
    this.syncThrottling(browser)
    this.present(browser)
    this.open(tab, url)
    this.syncOverlay()
    return tab.id
  }

  /** The user picked a tab: the pane shows it, and the agent keeps its own. */
  selectTab(sessionId: string, tabId: string): void {
    const browser = this.browsers.get(sessionId)
    const previous = browser ? this.selectedTab(browser) : null
    if (!browser?.strip.select(tabId)) return
    if (previous && previous.id !== tabId && previous.findActive) {
      this.clearFind(previous, true)
    }
    this.cancelFreeze(browser)
    this.syncThrottling(browser)
    this.disableBrowserAnnotate(browser)
    this.present(browser)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
  }

  /** Closes one tab; closing the last one closes the browser. */
  closeTab(sessionId: string, tabId: string): void {
    const browser = this.browsers.get(sessionId)
    if (!browser?.strip.has(tabId)) return
    if (browser.strip.size === 1) return this.close(sessionId)
    const wasSelected = browser.strip.selected === tabId
    if (wasSelected) this.cancelFreeze(browser)
    const wasAgent = browser.strip.agent === tabId
    const tab = this.tabs.get(tabId)
    if (tab) {
      void this.disableAnnotate(tab, false)
      this.dropTab(tab)
    }
    browser.strip.remove(tabId)
    this.origins.cancelTab(sessionId, tabId)
    this.syncThrottling(browser)
    this.disableBrowserAnnotate(browser)
    if (wasAgent && browser.strip.agent === null) {
      this.deps.agentTabClosed?.(sessionId)
    }
    this.present(browser)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
  }

  setBounds(sessionId: string, bounds: BrowserBounds | null): void {
    // Ignore transient pre-frame degenerate strips so they never mark the browser framed, poison
    // `lastBounds`, or freeze an agent tab at an extreme aspect ratio; once framed, hide only the
    // page view while its slot is too small so it cannot cover chrome such as the find bar.
    if (bounds === null || !isUsableBrowserFrame(bounds)) {
      const existing = this.browsers.get(sessionId)
      if (!existing || !existing.framed) return
      if (!existing.pageFrameHidden || existing.frozen) {
        existing.pageFrameHidden = true
        existing.frozen = false
        this.cancelPageFreeze(existing)
        this.syncThrottling(existing)
        this.present(existing)
        this.syncOverlay()
      }
      return
    }
    const browser = this.browser(sessionId)
    const first = !browser.framed
    const wasHidden = browser.pageFrameHidden
    const selectedBefore = this.selectedTab(browser)
    const viewportBefore = selectedBefore ? this.viewportOf(selectedBefore) : null
    browser.bounds = bounds
    browser.framed = true
    browser.pageFrameHidden = false
    this.lastBounds = bounds
    const visible = this.visibleWindow(sessionId)
    const movedSessions = visible
      ? this.reattachToWindow(visible, browser, { deferBrowser: browser })
      : null
    const moved = Boolean(movedSessions && movedSessions.size > 0)
    for (const tab of this.tabsOf(browser)) {
      // Lock the first real pane width floor for an agent turn that started before the pane mounted,
      // clearing any stale pre-frame lock so the tab recovers cleanly once settled.
      if (first) tab.frozenDesktopWidth = null
      this.freezeDesktopIfNeeded(tab)
      this.place(tab)
    }
    if (first || wasHidden || moved) {
      this.present(browser)
      this.syncOverlay()
      if (movedSessions) {
        for (const id of movedSessions) {
          if (id === browser.sessionId) continue
          const movedBrowser = this.browsers.get(id)
          if (movedBrowser) this.emit(movedBrowser)
        }
      }
    }
    const selectedAfter = this.selectedTab(browser)
    const viewportAfter = selectedAfter ? this.viewportOf(selectedAfter) : null
    if (first || !samePageSize(viewportBefore, viewportAfter)) {
      this.emit(browser)
    }
  }

  /** A divider drag that moves or resizes the page started or ended. */
  setResizing(resizing: boolean): void {
    this.overlay.setResizing(resizing)
  }

  /** The user's own navigation, in the selected tab, or a new one when the browser has none. */
  navigate(sessionId: string, url: string): void {
    if (!isHttp(url)) throw new Error('A browser page opens an http or https address only')
    const browser = this.browser(sessionId)
    const tab = this.selectedTab(browser) ?? this.addTab(browser, { select: true, agent: false })
    this.open(tab, url)
  }

  /**
   * Opens a link from the session UI in the session's browser: selects an already-open tab on the
   * same URL without reloading it, else reuses a blank selected user tab, else opens a new tab
   * (falling back to navigating an existing tab when the session is at `MAX_SESSION_TABS`).
   */
  openLink(sessionId: string, url: string): void {
    if (!isHttp(url)) throw new Error('A browser page opens an http or https address only')
    const browser = this.browser(sessionId)
    const target = canonicalBrowserUrl(url)
    const selected = this.selectedTab(browser)
    const match =
      target !== null
        ? selected && canonicalBrowserUrl(this.urlOf(selected)) === target
          ? selected
          : (this.tabsOf(browser).find((tab) => canonicalBrowserUrl(this.urlOf(tab)) === target) ??
            null)
        : null
    if (match) {
      if (browser.strip.select(match.id)) {
        this.cancelFreeze(browser)
        this.syncThrottling(browser)
        this.disableBrowserAnnotate(browser)
        this.present(browser)
        this.emit(browser)
        this.syncOverlay()
      }
      return
    }
    if (this.isReusableBlankTab(browser, selected)) {
      this.open(selected, url)
      return
    }
    if (browser.strip.size >= MAX_SESSION_TABS) {
      const fallback =
        selected && !this.holdsInput(selected)
          ? selected
          : (this.tabsOf(browser).findLast((tab) => !this.holdsInput(tab)) ?? selected)
      if (!fallback) return
      if (browser.strip.select(fallback.id)) {
        this.cancelFreeze(browser)
        this.syncThrottling(browser)
        this.disableBrowserAnnotate(browser)
        this.present(browser)
      }
      this.open(fallback, url)
      this.syncOverlay()
      return
    }
    this.cancelFreeze(browser)
    this.disableBrowserAnnotate(browser)
    const tab = this.addTab(browser, { select: true, agent: false })
    this.syncThrottling(browser)
    this.present(browser)
    this.open(tab, url)
    this.syncOverlay()
  }

  /** The tab the agent's calls act on, which it keeps from then on; null when there is none. */
  agentTab(sessionId: string): string | null {
    return this.browsers.get(sessionId)?.strip.agentTarget() ?? null
  }

  /** A tab's web contents, or null when it has none now. */
  tabContents(tabId: string): WebContents | null {
    return this.contentsOf(this.tabs.get(tabId))
  }

  /** Whether the contents is one of the session pages or a docked DevTools view. */
  owns(contents: WebContents): boolean {
    return [...this.tabs.values()].some(
      (tab) =>
        tab.view?.webContents === contents ||
        (tab.devtoolsMode === 'docked' && tab.devtoolsView?.webContents === contents),
    )
  }

  /**
   * The pages of a browser an agent drives keep rendering timers and animations while hidden or
   * behind the pane; once idle they throttle as any background page does.
   */
  setDriving(sessionId: string, driving: boolean): void {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    browser.driving = driving
    this.syncThrottling(browser)
  }

  /** 判断当前是否存在或可按需创建承载内置浏览器的宿主窗口 */
  hasWindow(): boolean {
    return (
      this.visibleWindow() !== null || this.liveHiddenWindow() !== null || this.canCreateHidden()
    )
  }

  /** 返回承载该会话的可见窗口：会话自己的独立窗口，否则为主窗口 */
  private visibleWindow(sessionId?: string): BrowserWindow | null {
    const window = this.deps.window(sessionId)
    return window !== null && !window.isDestroyed() ? window : null
  }

  /** Whether `window` can show a session's pages: the main window, or one session's own. */
  private isHost(window: BrowserWindow): boolean {
    const shows = (sessionId?: string) => this.visibleWindow(sessionId) === window
    return shows() || [...this.browsers.keys()].some(shows)
  }

  /** Whether a session shows in another window than `window`. */
  private isElsewhere(sessionId: string, window: BrowserWindow): boolean {
    const own = this.visibleWindow(sessionId)
    return own !== null && own !== window
  }

  /** 返回当前存活的后台隐藏宿主窗口 */
  private liveHiddenWindow(): BrowserWindow | null {
    if (this.hiddenHostWindow && !this.hiddenHostWindow.isDestroyed()) {
      return this.hiddenHostWindow
    }
    this.hiddenHostWindow = null
    return null
  }

  /** 当前是否允许按需创建后台隐藏宿主窗口 */
  private canCreateHidden(): boolean {
    return typeof this.deps.ensureWindow === 'function' && (this.deps.canEnsureWindow?.() ?? true)
  }

  /** 创建或复用后台隐藏宿主窗口 */
  private acquireHiddenWindow(): BrowserWindow | null {
    const existing = this.liveHiddenWindow()
    if (existing) return existing
    if (!this.canCreateHidden()) return null
    const created = this.deps.ensureWindow!()
    if (!created || created.isDestroyed()) return null
    this.hiddenHostWindow = created
    if (typeof created.once === 'function') {
      created.once('closed', () => {
        if (this.hiddenHostWindow === created) this.hiddenHostWindow = null
      })
    }
    return created
  }

  /** 优先返回可见桌面主窗口，无可见窗口时按需回退到隐藏宿主窗口 */
  private resolveHostWindow(createIfMissing: boolean, sessionId: string): BrowserWindow | null {
    const visible = this.visibleWindow(sessionId)
    if (visible) return visible
    const hidden = this.liveHiddenWindow()
    if (hidden) return hidden
    return createIfMissing ? this.acquireHiddenWindow() : null
  }

  /** 销毁后台隐藏宿主窗口 */
  private disposeHiddenWindow(): void {
    const hidden = this.hiddenHostWindow
    this.hiddenHostWindow = null
    if (hidden && !hidden.isDestroyed() && typeof hidden.destroy === 'function') {
      hidden.destroy()
    }
  }

  /** 若后台隐藏宿主窗口上已无任何存活的浏览器视图，则及时销毁回收 */
  private reclaimHiddenWindowIfIdle(): void {
    const hidden = this.liveHiddenWindow()
    if (!hidden) return
    for (const tab of this.tabs.values()) {
      if (
        (tab.view && tab.hostWindow === hidden) ||
        (tab.devtoolsView && tab.devtoolsHostWindow === hidden)
      ) {
        return
      }
    }
    this.disposeHiddenWindow()
  }

  /**
   * Moves `tab`'s page view (and docked DevTools view, if any) onto `window` when currently
   * mounted on another window (such as `hiddenHostWindow`) or unmounted.
   */
  private attachTabToWindow(
    tab: Tab,
    window: BrowserWindow,
    options?: { deferVisibility?: boolean },
  ): boolean {
    const defer = options?.deferVisibility === true
    let moved = false
    if (tab.view && tab.hostWindow !== window) {
      const prev = tab.hostWindow
      if (prev && !prev.isDestroyed()) prev.contentView.removeChildView(tab.view)
      tab.hostWindow = window
      const visible = this.isShown(tab)
      if (defer || !visible) this.setVisible(tab, false)
      window.contentView.addChildView(tab.view)
      this.place(tab)
      if (!defer && visible) this.setVisible(tab, true)
      moved = true
    }
    if (tab.devtoolsMode === 'docked' && tab.devtoolsView && tab.devtoolsHostWindow !== window) {
      const prevDtHost = tab.devtoolsHostWindow
      if (prevDtHost && !prevDtHost.isDestroyed()) {
        prevDtHost.contentView.removeChildView(tab.devtoolsView)
      }
      tab.devtoolsHostWindow = window
      const dtVisible = this.isDevToolsShown(tab)
      if (defer || !dtVisible) this.setDevToolsVisible(tab, false)
      window.contentView.addChildView(tab.devtoolsView)
      this.placeDevTools(tab)
      if (!defer && dtVisible) this.setDevToolsVisible(tab, true)
      moved = true
    }
    return moved
  }

  /**
   * Re-attaches views belonging to `browser` (when given) and any views parked on
   * `hiddenHostWindow` or a destroyed/unattached host onto `window`, then reclaims an idle
   * `hiddenHostWindow`. Returns the session IDs whose views moved.
   */
  private reattachToWindow(
    window: BrowserWindow,
    browser?: Browser,
    options?: { deferBrowser?: Browser },
  ): Set<string> {
    const affected = new Set<string>()
    if (window.isDestroyed()) return affected
    const hidden = this.liveHiddenWindow()
    const targets = new Set<Tab>()
    if (browser) {
      for (const tab of this.tabsOf(browser)) {
        const pageNeedsMove = tab.view !== null && tab.hostWindow !== window
        const dtNeedsMove =
          tab.devtoolsMode === 'docked' &&
          tab.devtoolsView !== null &&
          tab.devtoolsHostWindow !== window
        if (pageNeedsMove || dtNeedsMove) targets.add(tab)
      }
    }
    for (const tab of this.tabs.values()) {
      if (this.isElsewhere(tab.sessionId, window)) continue
      const pageStale =
        tab.view !== null &&
        ((hidden !== null && hidden !== window && tab.hostWindow === hidden) ||
          tab.hostWindow === null ||
          tab.hostWindow.isDestroyed())
      const dtStale =
        tab.devtoolsMode === 'docked' &&
        tab.devtoolsView !== null &&
        ((hidden !== null && hidden !== window && tab.devtoolsHostWindow === hidden) ||
          tab.devtoolsHostWindow === null ||
          tab.devtoolsHostWindow.isDestroyed())
      if (pageStale || dtStale) targets.add(tab)
    }
    if (targets.size === 0) {
      this.reclaimHiddenWindowIfIdle()
      return affected
    }
    this.syncHostFocus(window)
    this.preservingHostFocus(window, () => {
      for (const tab of targets) {
        const deferVisibility =
          options?.deferBrowser !== undefined && tab.sessionId === options.deferBrowser.sessionId
        if (this.attachTabToWindow(tab, window, { deferVisibility })) {
          affected.add(tab.sessionId)
        }
      }
    })
    this.reclaimHiddenWindowIfIdle()
    return affected
  }

  /**
   * Re-attaches existing built-in views for `sessionId` (and any views parked on
   * `hiddenHostWindow`) onto the active visible host window, restoring bounds and visibility and
   * reclaiming an idle `hiddenHostWindow`.
   */
  reattachVisibleWindow(sessionId?: string): boolean {
    const window = this.visibleWindow()
    if (!window) return false
    const browser = sessionId !== undefined ? this.browsers.get(sessionId) : undefined
    const movedSessions = this.reattachToWindow(window, browser)
    if (movedSessions.size === 0) return false
    this.syncOverlay()
    for (const id of movedSessions) {
      const movedBrowser = this.browsers.get(id)
      if (movedBrowser) this.emit(movedBrowser)
    }
    return true
  }

  /**
   * 当主窗口进入或退出 HTML 全屏（例如 `<video>` 全屏播放）时，暂隐或无损恢复该窗口上的
   * 内置浏览器页面视图、内嵌 DevTools 与控制浮层，不改变标签与 Agent 状态。
   */
  setHtmlFullscreen(window: BrowserWindow, fullscreen: boolean): void {
    const changed = fullscreen
      ? !this.htmlFullscreenWindows.has(window) && (this.htmlFullscreenWindows.add(window), true)
      : this.htmlFullscreenWindows.delete(window)
    if (!changed) return
    for (const browser of this.browsers.values()) this.present(browser)
    this.syncOverlay()
  }

  /**
   * 当新的可见桌面主窗口创建时，将后台隐藏宿主窗口上存活的内置浏览器视图平滑迁入新窗口，
   * 并销毁不再需要的隐藏宿主窗口。
   */
  attachWindow(window: BrowserWindow): void {
    if (isAuxiliaryWindow(window)) return
    this.syncHostFocus(window)
    let moved = false
    this.preservingHostFocus(window, () => {
      for (const tab of this.tabs.values()) {
        if (this.isElsewhere(tab.sessionId, window)) continue
        if (this.attachTabToWindow(tab, window)) moved = true
      }
    })
    if (this.hiddenHostWindow && this.hiddenHostWindow !== window) {
      this.reclaimHiddenWindowIfIdle()
    }
    if (moved) {
      this.syncOverlay()
      for (const browser of this.browsers.values()) this.emit(browser)
    }
  }

  /**
   * 当最后一个可见主窗口即将关闭而应用继续驻留后台时，将正在被 Agent 驱动的浏览器视图
   * 无损迁入后台隐藏宿主窗口，避免在途或远程浏览器会话被窗口关闭打断。
   */
  parkDrivingViews(closingWindow: BrowserWindow): void {
    // A session's own window leaves every page to the main window, which shows the session next.
    const main = this.visibleWindow()
    const adopting = main !== closingWindow ? main : null
    const toPark: { browser: Browser; tab: Tab }[] = []
    for (const browser of this.browsers.values()) {
      const driving =
        browser.driving || (this.deps.control?.(browser.sessionId) ?? IDLE_CONTROL).kind !== 'idle'
      if (!driving && !adopting) continue
      for (const tab of this.tabsOf(browser)) {
        if (tab.view && tab.hostWindow === closingWindow) {
          toPark.push({ browser, tab })
        }
      }
    }
    if (toPark.length === 0) return
    const hidden = adopting ?? this.acquireHiddenWindow()
    if (!hidden) return
    for (const { browser, tab } of toPark) {
      const view = tab.view
      if (!view) continue
      this.dismissPendingDialog(tab, {
        acceptBeforeUnload: true,
        notifyAgent: this.isAgentControlled(tab),
        emit: false,
      })
      if (!closingWindow.isDestroyed()) closingWindow.contentView.removeChildView(view)
      hidden.contentView.addChildView(view)
      tab.hostWindow = hidden
      if (
        tab.devtoolsMode === 'docked' &&
        tab.devtoolsView &&
        tab.devtoolsHostWindow === closingWindow
      ) {
        if (!closingWindow.isDestroyed())
          closingWindow.contentView.removeChildView(tab.devtoolsView)
        hidden.contentView.addChildView(tab.devtoolsView)
        tab.devtoolsHostWindow = hidden
        this.setDevToolsVisible(tab, false)
      }
      browser.shown = false
      browser.framed = false
      browser.pageFrameHidden = false
      browser.frozen = false
      browser.devtoolsFrozen = false
      this.cancelFreeze(browser)
      browser.devtoolsBounds = null
      this.setVisible(tab, false)
    }
    this.syncOverlay()
  }

  /**
   * 可见窗口关闭后清理仍绑定在该窗口上的非驱动浏览器，保留已停靠在隐藏宿主窗口的后台会话。
   */
  detachWindow(closedWindow: BrowserWindow): void {
    this.hostFocus.get(closedWindow)?.dispose()
    this.hostFocus.delete(closedWindow)
    const hidden = this.liveHiddenWindow()
    for (const [sessionId, browser] of [...this.browsers]) {
      if (this.isElsewhere(sessionId, closedWindow)) continue
      const keptInHidden =
        hidden !== null &&
        this.tabsOf(browser).some((tab) => tab.view !== null && tab.hostWindow === hidden)
      if (keptInHidden) {
        browser.shown = false
        browser.framed = false
        browser.pageFrameHidden = false
        browser.frozen = false
        browser.devtoolsFrozen = false
        this.cancelFreeze(browser)
        browser.devtoolsBounds = null
        for (const tab of this.tabsOf(browser)) {
          if (tab.view && tab.hostWindow === closedWindow) this.destroy(tab)
          else if (tab.devtoolsMode === 'docked' && tab.devtoolsHostWindow === closedWindow) {
            this.closeDevToolsForTab(tab, false)
          }
        }
      } else {
        this.removeBrowser(sessionId, browser, false)
      }
    }
    this.syncOverlay()
    this.reclaimHiddenWindowIfIdle()
    this.scheduleIdleRelease()
  }

  /**
   * Opens `url` in the agent's tab, making one of its own when it has none rather than taking the
   * user's, and settles when the navigation has ended: the page's address and title, or
   * Chromium's error. An origin the page may not open yet is asked for first, and the call fails
   * `not_allowed` without an answer.
   */
  async load(sessionId: string, url: string): Promise<NavigateResult> {
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    const browser = this.browser(sessionId)
    const id = browser.strip.agent
    const tab =
      (id ? this.tabs.get(id) : undefined) ?? this.addTab(browser, { select: true, agent: true })
    if (tab.dialog) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, notifyAgent: true, emit: true })
    }
    await this.fix(tab)
    if (!this.isTabAlive(tab)) {
      return { ok: false, error: 'The page closed.' }
    }
    const asked = await this.askFor(tab, url)
    if (asked) return asked
    if (!this.isTabAlive(tab)) {
      return { ok: false, error: 'The page closed.' }
    }
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    return this.navigateAndWait(tab, url)
  }

  /**
   * The tab of the user's a call would act on, which the agent may use only once they allow it;
   * null when it acts on its own tab, one they allowed, or none yet.
   */
  userTabFor(
    sessionId: string,
    tool: string,
    args: Record<string, unknown>,
  ): { id: string; title: string } | null {
    const browser = this.browsers.get(sessionId)
    if (!browser) return null
    const { strip } = browser
    let id: string | null
    if (tool === 'browser_tabs') {
      if (args.action !== 'select' && args.action !== 'close') return null
      const at = typeof args.index === 'number' ? strip.at(args.index) : null
      id = at?.id ?? (args.action === 'close' && args.index === undefined ? strip.agent : null)
    } else if (tool === 'browser_navigate') {
      // With no tab of its own, the agent opens one.
      id = strip.agent
    } else {
      id = strip.agent ?? strip.selected
    }
    if (id === null || strip.usable(id)) return null
    const tab = this.tabs.get(id)
    return { id, title: tab?.lastTitle || (tab ? this.urlOf(tab) : null) || id }
  }

  /** Allows the agent a tab the user opened in the session's browser, or takes the allow back. */
  allowTab(sessionId: string, tabId: string, allowed: boolean): void {
    const browser = this.browsers.get(sessionId)
    if (browser?.strip.allow(tabId, allowed)) this.emit(browser)
  }

  /** One step back in the agent's tab, settled as `load` is. */
  async backAndWait(sessionId: string): Promise<NavigateResult> {
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    const tab = this.agentTabOf(sessionId)
    const initialHistory = this.contentsOf(tab)?.navigationHistory
    if (!tab || !initialHistory?.canGoBack()) {
      throw new Error('There is no page before this one.')
    }
    const target = initialHistory.getEntryAtIndex(initialHistory.getActiveIndex() - 1)?.url
    if (target !== undefined) {
      const asked = await this.askFor(tab, target)
      if (asked) return asked
    }
    if (!this.isTabAlive(tab)) {
      return { ok: false, error: 'The page closed.' }
    }
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    const contents = this.contentsOf(tab)
    if (!contents) {
      return {
        ok: false,
        error: tab.released ? 'The page was released to save memory.' : 'The page closed.',
      }
    }
    const history = contents.navigationHistory
    if (!history.canGoBack()) {
      return { ok: false, error: 'There is no page before this one.' }
    }
    if (tab.dialog) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, notifyAgent: true, emit: true })
    }
    const wait = this.waitForNavigation(tab)
    try {
      history.goBack()
    } catch (error) {
      this.endNavigation(tab, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      return wait
    }
    return wait
  }

  /** Reloads the agent's tab, settled as `load` is. */
  async reloadAndWait(sessionId: string): Promise<NavigateResult> {
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    const tab = this.agentTabOf(sessionId)
    if (!tab) throw new Error('The page has no address to reload.')
    if (!tab.view) {
      if (!tab.lastUrl) throw new Error('The page has no address to reload.')
      return this.load(sessionId, tab.lastUrl)
    }
    const initialContents = this.contentsOf(tab)
    if (!initialContents) {
      return {
        ok: false,
        error: tab.released ? 'The page was released to save memory.' : 'The page closed.',
      }
    }
    const target = initialContents.getURL()
    if (target) {
      const asked = await this.askFor(tab, target)
      if (asked) return asked
    }
    if (!this.isTabAlive(tab)) {
      return { ok: false, error: 'The page closed.' }
    }
    if (!this.hasWindow()) {
      return { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW }
    }
    const contents = this.contentsOf(tab)
    if (!contents) {
      return {
        ok: false,
        error: tab.released ? 'The page was released to save memory.' : 'The page closed.',
      }
    }
    if (tab.dialog) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, notifyAgent: true, emit: true })
    }
    const wait = this.waitForNavigation(tab)
    try {
      contents.reload()
    } catch (error) {
      this.endNavigation(tab, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
      return wait
    }
    return wait
  }

  /**
   * Readies the agent's tab for a call that reads or acts on it: from its first use its page keeps
   * the agent's size, and a released one loads its page again.
   */
  async readyAgentTab(sessionId: string): Promise<void> {
    if (!this.hasWindow()) throw new NoBrowserWindowError()
    const tab = this.agentTabOf(sessionId)
    if (!tab) return
    if (tab.dialog) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, notifyAgent: true, emit: true })
    }
    await this.fix(tab)
    if (!this.isTabAlive(tab)) return
    if (tab.released && !tab.view && tab.lastUrl) {
      const result = await this.navigateAndWait(tab, tab.lastUrl)
      if (!result.ok && result.code === 'unavailable') {
        throw new NoBrowserWindowError(result.error)
      }
    }
    this.size(tab)
    await this.pointScale(tab.id)
  }

  /**
   * The scale a tab's page draws at in its view, once the page has its latest size. The debugger
   * takes a mouse event's point in the view's pixels, so an agent's point on a page of a fixed
   * size is scaled by it.
   */
  async pointScale(tabId: string): Promise<number> {
    const tab = this.tabs.get(tabId)
    if (!tab) return 1
    while (tab.sizing) await tab.sizing
    return this.drawnScale(tab)
  }

  /**
   * Runs a screenshot of a tab's page with bounded timeout/cancellation and compositor recovery.
   * Hidden views subscribe to frames temporarily so Chromium's compositor produces a surface frame
   * instead of stalling `Page.captureScreenshot`, and emulated visible views are masked with a
   * still on the overlay while Chromium briefly draws unscaled.
   */
  async steady<T>(tabId: string, capture: () => Promise<T>, options?: SteadyOptions): Promise<T> {
    const tab = this.tabs.get(tabId)
    if (!tab) return capture()
    const signal = options?.signal
    if (signal?.aborted) throw abortReason(signal)

    const timeoutMs = options?.timeoutMs
    const startedAt = timeoutMs !== undefined ? Date.now() : 0
    // Hidden views (sidebar closed, another tab/session shown, frozen, or hidden window) do not
    // pump compositor frames on macOS Chromium unless a frame subscription holds a capturer ref.
    let releaseFrames: (() => void) | null = null
    if (!this.isShown(tab) || !this.isWindowVisible(tab.sessionId)) {
      releaseFrames = this.subscribeFrames(tab)
      this.invalidateTab(tab)
    }

    let covered = false
    let cleaned = false
    const cleanup = (kind: 'ok' | 'error' | 'stalled'): void => {
      if (cleaned) return
      cleaned = true
      releaseFrames?.()
      releaseFrames = null
      if (kind === 'ok') {
        // The capture ends by putting back the scale it began with, which a resize may have changed.
        if (tab.told) this.size(tab, true)
        if (covered) void this.uncover(tab)
        return
      }
      // On failure, timeout, or abort, drop the still cover immediately instead of polling capturePage.
      if (covered) this.dropCover(tab.id)
      if (kind === 'stalled') {
        this.recoverStalledDebugger(tab)
      } else {
        if (tab.told) this.size(tab, 'afresh')
        this.invalidateTab(tab)
      }
    }

    try {
      if (tab.told) covered = await this.coverPage(tab)
      if (signal?.aborted) {
        cleanup('error')
        throw abortReason(signal)
      }
      const remainingMs =
        timeoutMs !== undefined ? Math.max(0, timeoutMs - (Date.now() - startedAt)) : undefined
      if (remainingMs !== undefined && remainingMs === 0) {
        cleanup('error')
        throw new Error('timed out')
      }

      let captureSettled = false
      const pending = Promise.resolve().then(capture)
      // Suppress unhandled rejections if the underlying CDP command rejects after abort/timeout.
      void pending.catch(() => {})

      return await new Promise<T>((resolve, reject) => {
        let done = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const detach = (): void => {
          if (timer) clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        }
        const onAbort = (): void => {
          if (done) return
          done = true
          detach()
          // Run recovery synchronously before rejecting so follow-up calls see a healthy debugger.
          cleanup(captureSettled ? 'error' : 'stalled')
          reject(abortReason(signal))
        }
        if (signal) {
          if (signal.aborted) {
            onAbort()
            return
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        if (remainingMs !== undefined) {
          timer = setTimeout(() => {
            if (done) return
            done = true
            detach()
            cleanup('stalled')
            reject(new Error('timed out'))
          }, remainingMs)
        }
        pending.then(
          (value) => {
            captureSettled = true
            if (done) return
            done = true
            detach()
            cleanup('ok')
            resolve(value)
          },
          (error) => {
            captureSettled = true
            if (done) return
            done = true
            detach()
            cleanup('error')
            reject(error)
          },
        )
      })
    } catch (error) {
      cleanup('error')
      throw error
    }
  }

  /** The session's tabs in the strip's order, the agent's current one and the selected one. */
  agentTabs(sessionId: string): {
    tabs: AgentTabInfo[]
    current: string | null
    selected: string | null
  } {
    const browser = this.browsers.get(sessionId)
    if (!browser) return { tabs: [], current: null, selected: null }
    return {
      tabs: this.tabsOf(browser).map((tab) => ({
        id: tab.id,
        url: this.urlOf(tab),
        title: tab.lastTitle,
        released: tab.released,
        by: browser.strip.byOf(tab.id) ?? 'user',
        usable: browser.strip.usable(tab.id),
      })),
      current: browser.strip.agent,
      selected: browser.strip.selected,
    }
  }

  /**
   * A blank tab the agent opened, which becomes its current tab. The pane follows it only when it
   * showed the agent's tab, so a user reading another tab keeps it.
   */
  agentNewTab(sessionId: string): string | null {
    if (!this.hasWindow()) throw new NoBrowserWindowError()
    const browser = this.browser(sessionId)
    if (browser.strip.size >= MAX_SESSION_TABS) return null
    const select = this.following(browser)
    if (select) this.cancelFreeze(browser)
    const tab = this.addTab(browser, { select, agent: true })
    this.syncThrottling(browser)
    this.present(browser)
    this.emit(browser)
    this.syncOverlay()
    return tab.id
  }

  /** The agent switched to another tab, which loads again when it was released. */
  async agentSelectTab(sessionId: string, tabId: string): Promise<void> {
    if (!this.hasWindow()) throw new NoBrowserWindowError()
    const browser = this.browsers.get(sessionId)
    const tab = this.tabs.get(tabId)
    if (!browser || !tab || !browser.strip.has(tabId)) return
    const follow = this.following(browser)
    browser.strip.setAgent(tabId)
    if (follow) {
      this.cancelFreeze(browser)
      this.disableBrowserAnnotate(browser)
      browser.strip.select(tabId)
    }
    this.syncThrottling(browser)
    this.syncDesktopFreeze(browser)
    this.present(browser)
    this.emit(browser)
    this.syncOverlay()
    if (tab.dialog && this.shouldAutoHandleDialog(tab)) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, notifyAgent: true, emit: true })
    }
    await this.fix(tab)
    if (!this.isTabAlive(tab)) return
    if (tab.released && !tab.view && tab.lastUrl) {
      const result = await this.navigateAndWait(tab, tab.lastUrl)
      if (!result.ok && result.code === 'unavailable') {
        throw new NoBrowserWindowError(result.error)
      }
    }
  }

  /**
   * The user picked a page size mode for the selected tab: native pane fill (`fit`), responsive
   * desktop (`desktop`), or a fixed device preset (`tablet`, `phone`).
   */
  async setPageSize(sessionId: string, mode: PanePageSizeMode): Promise<void> {
    const tab = this.selected(sessionId)
    if (!tab) return
    await this.resize(tab, () => {
      tab.frozenDesktopWidth = null
      tab.choice =
        mode === 'fit'
          ? { kind: 'fit' }
          : mode === 'desktop'
            ? { kind: 'desktop' }
            : { kind: 'fixed', size: PAGE_SIZES[mode] }
    })
  }

  /**
   * Enables or exits annotation mode on the selected tab. Refuses to enable when no
   * annotatable http(s) page is loaded, the page errored/crashed, or an agent actively owns input.
   */
  async setAnnotate(sessionId: string, enabled: boolean | 'region'): Promise<boolean> {
    const browser = this.browsers.get(sessionId)
    const tab = browser ? this.selectedTab(browser) : null
    if (!browser || !tab) return false
    if (!enabled) {
      await this.disableAnnotate(tab)
      return false
    }
    if (!this.canAnnotate(tab)) {
      if (tab.annotateToken !== null) await this.disableAnnotate(tab)
      return false
    }
    const region = enabled === 'region'
    if (tab.annotating && Boolean(tab.annotatingRegion) === region) return true
    for (const other of this.tabsOf(browser)) {
      if (other !== tab && (other.annotating || other.annotateToken !== null)) {
        await this.disableAnnotate(other)
      }
    }
    const contents = this.contentsOf(tab)
    if (!contents || !contents.debugger.isAttached()) return false
    const op = ++tab.annotateOp
    // A mode switch replaces the overlay without resizing the pane through an intermediate
    // "off" state. Invalidate the old binding before installing its replacement.
    const previousContextId = tab.annotateContextId
    const token = randomUUID()
    tab.annotateToken = token
    let contextId: number | null = null
    try {
      await contents.debugger.sendCommand('Runtime.enable')
      const frameTree = (await contents.debugger.sendCommand('Page.getFrameTree')) as {
        frameTree?: { frame?: { id?: string } }
      }
      const frameId = frameTree?.frameTree?.frame?.id
      if (typeof frameId === 'string' && frameId.length > 0) {
        const world = (await contents.debugger.sendCommand('Page.createIsolatedWorld', {
          frameId,
          worldName: ANNOTATE_WORLD,
        })) as { executionContextId?: number }
        if (typeof world?.executionContextId === 'number') {
          contextId = world.executionContextId
        }
      }
      if (region && contextId === null) throw new Error('No isolated world for region annotation')
      await contents.debugger.sendCommand(
        'Runtime.addBinding',
        contextId !== null
          ? { name: ANNOTATE_BINDING, executionContextName: ANNOTATE_WORLD }
          : { name: ANNOTATE_BINDING },
      )
      const installed = (await contents.debugger.sendCommand('Runtime.evaluate', {
        expression: buildAnnotateInstallScript(token, region),
        ...(contextId !== null ? { contextId } : {}),
        returnByValue: true,
      })) as { result?: { value?: boolean }; exceptionDetails?: unknown }
      if (installed.exceptionDetails || (region && installed.result?.value !== true)) {
        throw new Error('Could not install annotation overlay')
      }
      if (tab.annotateOp !== op || this.contentsOf(tab) !== contents || !this.canAnnotate(tab)) {
        void contents.debugger
          .sendCommand('Runtime.evaluate', {
            expression: buildAnnotateTeardownScript(token),
            ...(contextId !== null ? { contextId } : {}),
            returnByValue: true,
          })
          .catch(() => {})
        if (tab.annotateOp === op) {
          tab.annotating = false
          tab.annotateToken = null
          tab.annotateContextId = null
          this.emitTab(tab)
        }
        return false
      }
      tab.annotating = true
      tab.annotatingRegion = region ? true : undefined
      tab.annotateContextId = contextId
      this.emitTab(tab)
      return true
    } catch (error) {
      log.warn(`Could not start page annotation: ${(error as Error).message}`)
      if (tab.annotateOp === op) {
        tab.annotateContextId = contextId ?? previousContextId
        await this.disableAnnotate(tab)
      }
      return false
    }
  }

  /** Starts or steps Electron's in-page find on the selected tab; returns the request id or 0. */
  findInPage(sessionId: string, text: string, options?: BrowserFindOptions): number {
    const tab = this.selected(sessionId)
    const contents = this.contentsOf(tab)
    if (!tab || !contents || contents.isCrashed()) return 0
    if (text.length === 0) {
      this.clearFind(tab, false)
      return 0
    }
    if (typeof contents.findInPage !== 'function') return 0
    const requestId = contents.findInPage(text, {
      forward: options?.forward ?? true,
      // Electron's findNext is true when starting a new session and false when stepping matches.
      findNext: options?.findNext ?? true,
      matchCase: options?.matchCase ?? false,
    })
    tab.findActive = true
    return requestId
  }

  /** Stops in-page find and clears match highlights on the selected tab. */
  stopFindInPage(sessionId: string): void {
    const tab = this.selected(sessionId)
    if (tab) this.clearFind(tab, false)
  }

  /** Returns keyboard focus to the selected tab's page when visible and not agent-controlled. */
  focusPage(sessionId: string): void {
    const tab = this.selected(sessionId)
    const contents = this.contentsOf(tab)
    if (!tab || !contents || contents.isCrashed()) return
    if (!this.isShown(tab) || this.holdsInput(tab)) return
    if (!this.isHostWindowFocused(tab.hostWindow)) return
    this.noteUserActivation(tab)
    if (typeof contents.focus === 'function') contents.focus()
  }

  /**
   * Opens, detaches, redocks, or closes DevTools for the selected tab. Reuses the same DevTools
   * WebContentsView when moving between docked and detached modes so Console/Network history stays intact.
   */
  setDevTools(sessionId: string, mode: BrowserDevToolsMode): BrowserDevToolsMode {
    const browser = this.browsers.get(sessionId)
    const tab = browser ? this.selectedTab(browser) : null
    if (!browser || !tab) return 'closed'
    if (mode === 'closed') {
      this.closeDevToolsForTab(tab)
      return 'closed'
    }
    const contents = this.contentsOf(tab)
    if (!contents || contents.isCrashed()) {
      this.closeDevToolsForTab(tab)
      return 'closed'
    }
    if (mode === 'docked') {
      const hostWindow = this.resolveHostWindow(false, tab.sessionId)
      if (!hostWindow || hostWindow.isDestroyed()) return tab.devtoolsMode
      if (tab.devtoolsMode === 'docked' && tab.devtoolsView) {
        if (tab.devtoolsHostWindow !== hostWindow) {
          this.reparentDevToolsToWindow(tab, hostWindow)
          this.reclaimHiddenWindowIfIdle()
        }
        this.placeDevTools(tab)
        this.setDevToolsVisible(tab, this.isDevToolsShown(tab))
        return 'docked'
      }
      if (tab.devtoolsView) {
        this.reparentDevToolsToWindow(tab, hostWindow)
        this.closeDetachedDevToolsWindow(tab)
        tab.devtoolsMode = 'docked'
        this.placeDevTools(tab)
        this.setDevToolsVisible(tab, this.isDevToolsShown(tab))
        this.emitTab(tab)
        return 'docked'
      }
      const dtView = this.createDevToolsView(tab)
      this.mountDevToolsView(tab, dtView, hostWindow)
      tab.devtoolsMode = 'docked'
      this.placeDevTools(tab)
      this.setDevToolsVisible(tab, this.isDevToolsShown(tab))
      this.attachDevToolsContents(contents, dtView)
      this.emitTab(tab)
      return 'docked'
    }
    // Detached standalone window mode.
    if (
      tab.devtoolsMode === 'detached' &&
      tab.devtoolsWindow &&
      !tab.devtoolsWindow.isDestroyed()
    ) {
      if (typeof tab.devtoolsWindow.focus === 'function') tab.devtoolsWindow.focus()
      return 'detached'
    }
    const popup = this.openDetachedDevToolsWindow(tab)
    if (!popup) return tab.devtoolsMode
    const hadView = tab.devtoolsView !== null
    const dtView = tab.devtoolsView ?? this.createDevToolsView(tab)
    if (hadView) {
      this.reparentDevToolsToWindow(tab, popup)
    } else {
      this.mountDevToolsView(tab, dtView, popup)
    }
    tab.devtoolsWindow = popup
    tab.devtoolsMode = 'detached'
    browser.devtoolsFrozen = false
    this.cancelDevToolsFreeze(browser)
    this.syncThrottling(browser)
    this.fitDevToolsInWindow(dtView, popup)
    this.setDevToolsVisible(tab, true)
    if (!hadView) this.attachDevToolsContents(contents, dtView)
    if (typeof popup.show === 'function') popup.show()
    this.emitTab(tab)
    return 'detached'
  }

  /** Toggles DevTools for the selected tab (closed -> docked, open -> closed). */
  toggleDevTools(sessionId: string): BrowserDevToolsMode {
    const tab = this.selected(sessionId)
    if (!tab) return 'closed'
    return this.setDevTools(sessionId, tab.devtoolsMode === 'closed' ? 'docked' : 'closed')
  }

  /**
   * Toggles DevTools for whichever built-in browser page or DevTools view currently holds focus;
   * returns true when a built-in browser view handled the shortcut.
   */
  toggleFocusedDevTools(focused: WebContents | null): boolean {
    if (!focused) return false
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents === focused || tab.devtoolsView?.webContents === focused) {
        const next = tab.devtoolsMode === 'closed' ? 'docked' : 'closed'
        const browser = this.browsers.get(tab.sessionId)
        if (browser && browser.strip.selected === tab.id) {
          this.setDevTools(tab.sessionId, next)
        } else if (next === 'closed') {
          this.closeDevToolsForTab(tab)
        }
        return true
      }
    }
    return false
  }

  /** Updates the docked DevTools body rectangle reported by the browser pane. */
  setDevToolsBounds(sessionId: string, bounds: BrowserBounds | null): void {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    if (bounds === null || !isUsableDevToolsFrame(bounds)) {
      const hadBounds = browser.devtoolsBounds !== null
      browser.devtoolsBounds = null
      browser.devtoolsFrozen = false
      this.cancelDevToolsFreeze(browser)
      this.syncThrottling(browser)
      for (const tab of this.tabsOf(browser)) {
        if (tab.devtoolsMode === 'docked') this.setDevToolsVisible(tab, false)
      }
      if (hadBounds) this.scheduleIdleRelease()
      return
    }
    browser.devtoolsBounds = bounds
    const selected = this.selectedTab(browser)
    if (selected && selected.devtoolsMode === 'docked') {
      const visible = this.visibleWindow(sessionId)
      if (visible && selected.devtoolsView && selected.devtoolsHostWindow !== visible) {
        this.reparentDevToolsToWindow(selected, visible)
        this.reclaimHiddenWindowIfIdle()
      }
      this.placeDevTools(selected)
      this.setDevToolsVisible(selected, this.isDevToolsShown(selected))
    }
  }

  /** Returns recent console errors captured on the selected tab. */
  consoleErrors(sessionId: string): BrowserConsoleError[] {
    const tab = this.selected(sessionId)
    return tab ? [...tab.consoleErrors] : []
  }

  /** Clears captured console errors on the selected tab and notifies the renderer. */
  clearConsoleErrors(sessionId: string): void {
    const tab = this.selected(sessionId)
    if (!tab) return
    this.resetConsoleErrors(tab)
  }

  /** An agent's `browser_resize` on its tab, whose page keeps the size from then on. */
  async resizeAgentTab(tabId: string, size: PageSize): Promise<PageSize> {
    const tab = this.tabs.get(tabId)
    if (!tab) throw new Error('The tab closed.')
    await this.resize(tab, () => {
      tab.used = true
      tab.frozenDesktopWidth = null
      if (size.name === 'desktop') {
        tab.choice = { kind: 'desktop' }
        this.freezeDesktopIfNeeded(tab)
      } else if (size.mobile) {
        tab.choice = { kind: 'fixed', size }
      } else {
        tab.choice = { kind: 'custom', size }
      }
    })
    return this.viewportOf(tab) ?? AGENT_VIEWPORT
  }

  back(sessionId: string): void {
    const tab = this.selected(sessionId)
    const history = tab?.view?.webContents.navigationHistory
    if (tab && history?.canGoBack()) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
      history.goBack()
    }
  }

  forward(sessionId: string): void {
    const tab = this.selected(sessionId)
    const history = tab?.view?.webContents.navigationHistory
    if (tab && history?.canGoForward()) {
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
      history.goForward()
    }
  }

  /**
   * Routes window-level back/forward navigation (`swipe` / `app-command`) to the focused built-in
   * browser tab inside `window`. Returns `true` when a built-in browser view owns focus (even if
   * the page cannot navigate further or is currently agent-held), `false` otherwise.
   */
  navigateFocusedHistory(
    window: BrowserWindow,
    focused: WebContents | null,
    direction: 'back' | 'forward',
  ): boolean {
    if (!focused) return false
    for (const tab of this.tabs.values()) {
      const matchesPage = tab.view?.webContents === focused
      const matchesDockedDevTools =
        tab.devtoolsMode === 'docked' && tab.devtoolsView?.webContents === focused
      if (!matchesPage && !matchesDockedDevTools) continue
      if (tab.hostWindow !== null && tab.hostWindow !== window) continue
      if (this.holdsInput(tab) || !this.paneControl(tab.sessionId)) return true
      const history = tab.view?.webContents.navigationHistory
      if (direction === 'back') {
        if (history?.canGoBack()) {
          this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
          history.goBack()
        }
      } else {
        if (history?.canGoForward()) {
          this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
          history.goForward()
        }
      }
      return true
    }
    return false
  }

  reload(sessionId: string): void {
    const tab = this.selected(sessionId)
    if (tab) this.reloadTab(tab)
  }

  stop(sessionId: string): void {
    const tab = this.selected(sessionId)
    const contents = this.contentsOf(tab)
    if (!tab || !contents) return
    contents.stop()
    if (tab.loading && !contents.isLoading()) {
      tab.loading = false
      this.emitTab(tab)
      this.scheduleIdleRelease()
    }
  }

  openExternal(sessionId: string): void {
    const url = this.mediaRange.externalUrlOf(this.selected(sessionId), isHttp)
    if (url) void shell.openExternal(url)
  }

  /**
   * Captures the shown page and hides the view so renderer overlays remain clickable even while a
   * page is still loading, crashed, or unresponsive. Returns null when no view is frozen.
   */
  async freeze(sessionId: string): Promise<BrowserFreezeResult | null> {
    const browser = this.browsers.get(sessionId)
    const tab = browser ? this.selectedTab(browser) : null
    const contents = this.contentsOf(tab)
    if (!browser || !tab?.view || !contents || !browser.shown || browser.pageFrameHidden) {
      return null
    }
    // If another freeze arrives mid-thaw, cancel the pending thaw and reuse the cached still.
    if (browser.frozen) {
      browser.freezeOp += 1
      this.abortPendingThaw(browser)
      return { still: browser.frozenStill }
    }
    const op = ++browser.freezeOp
    this.abortPendingThaw(browser)
    const isStale = (): boolean =>
      browser.freezeOp !== op ||
      !browser.shown ||
      browser.pageFrameHidden ||
      this.selectedTab(browser) !== tab ||
      this.contentsOf(tab) !== contents

    // Skip capturePage when no document has committed yet or the page crashed/hung; still hide the
    // native view immediately so menus above it are never obscured or blocked.
    const committedUrl = contents.getURL()
    const canCapture =
      !contents.isCrashed() &&
      tab.notice?.kind !== 'unresponsive' &&
      Boolean(committedUrl) &&
      committedUrl !== 'about:blank'
    const image = canCapture ? await stillOf(contents) : null
    if (isStale()) return null
    const still = image && !image.isEmpty() ? await encodeNativeImageToDataUrl(image) : null
    if (isStale()) return null
    browser.frozen = true
    browser.frozenStill = still
    // Keep the frozen tab unthrottled briefly so resuming visibility wakes the compositor faster.
    this.syncThrottling(browser)
    this.present(browser)
    this.syncOverlay()
    return { still }
  }

  /**
   * The page the pane shows, as PNG bytes for attaching to a message; null when the pane does not
   * show it, since a hidden view draws no frame to capture, or when the capture fails. Through the
   * page's debugger, which reads the page's own frame.
   */
  async capture(sessionId: string): Promise<Uint8Array | null> {
    const browser = this.browsers.get(sessionId)
    const tab = browser ? this.selectedTab(browser) : null
    const contents = this.contentsOf(tab)
    if (!browser?.shown || browser.frozen || browser.pageFrameHidden || !tab || !contents) {
      return null
    }
    const committedUrl = contents.getURL()
    if (
      contents.isCrashed() ||
      tab.loading ||
      tab.notice?.kind === 'unresponsive' ||
      !committedUrl ||
      committedUrl === 'about:blank' ||
      !contents.debugger.isAttached()
    ) {
      return null
    }
    try {
      const shot = (await this.steady(
        tab.id,
        () =>
          contents.debugger.sendCommand('Page.captureScreenshot', {
            format: 'png',
            fromSurface: true,
          }),
        { timeoutMs: CAPTURE_TIMEOUT_MS },
      )) as { data: string }
      return Buffer.from(shot.data, 'base64')
    } catch (error) {
      log.warn(`Could not capture a page: ${(error as Error).message}`)
      return null
    }
  }

  async thaw(sessionId: string): Promise<void> {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    const op = ++browser.freezeOp
    this.abortPendingThaw(browser)
    if (!browser.frozen) {
      browser.frozenStill = null
      this.syncThrottling(browser)
      return
    }
    const tab = this.selectedTab(browser)
    const contents = this.contentsOf(tab)
    const shouldWarm =
      browser.frozenStill !== null &&
      browser.shown &&
      browser.framed &&
      !browser.pageFrameHidden &&
      tab?.view != null &&
      contents !== null &&
      !contents.isCrashed()

    if (!shouldWarm) {
      browser.frozen = false
      browser.frozenStill = null
      this.syncThrottling(browser)
      this.present(browser)
      this.syncOverlay()
      return
    }

    await this.thawContentsView({
      contents,
      subscribers: tab.frameSubscribers,
      isCurrent: () => browser.freezeOp === op,
      getAbort: () => browser.abortThaw,
      setAbort: (abort) => {
        browser.abortThaw = abort
      },
      reveal: () => {
        browser.frozen = false
        browser.frozenStill = null
        this.syncThrottling(browser)
        this.syncHostFocus(this.visibleWindow(browser.sessionId))
        this.preservingHostFocus(this.visibleWindow(browser.sessionId), () => {
          this.present(browser)
          this.syncOverlay()
        })
      },
      skipPaintWait: () => tab.loading,
    })
  }

  /**
   * Captures the docked DevTools view and hides it behind a renderer still while an overlay covers
   * the dock slot. Returns null when DevTools is not docked or the capture is superseded.
   */
  async freezeDevTools(sessionId: string): Promise<BrowserDevToolsFreezeResult | null> {
    const browser = this.browsers.get(sessionId)
    const tab = browser ? this.selectedTab(browser) : null
    const dtContents = this.devtoolsContentsOf(tab)
    if (
      !browser ||
      !browser.shown ||
      !browser.framed ||
      browser.devtoolsBounds === null ||
      !tab ||
      tab.devtoolsMode !== 'docked' ||
      !tab.devtoolsView ||
      !dtContents ||
      dtContents.isCrashed()
    ) {
      return null
    }
    if (browser.devtoolsFrozen) {
      browser.devtoolsFreezeOp += 1
      this.abortPendingDevToolsThaw(browser)
      return { still: browser.devtoolsFrozenStill }
    }
    const op = ++browser.devtoolsFreezeOp
    this.abortPendingDevToolsThaw(browser)
    const image = await stillOf(dtContents)
    const isStale = (): boolean =>
      browser.devtoolsFreezeOp !== op ||
      !browser.shown ||
      !browser.framed ||
      browser.devtoolsBounds === null ||
      this.selectedTab(browser) !== tab ||
      tab.devtoolsMode !== 'docked' ||
      this.devtoolsContentsOf(tab) !== dtContents
    if (isStale()) return null
    const still = image && !image.isEmpty() ? await encodeNativeImageToDataUrl(image) : null
    if (isStale()) return null
    browser.devtoolsFrozen = true
    browser.devtoolsFrozenStill = still
    this.syncThrottling(browser)
    this.present(browser)
    return { still }
  }

  /** Warms up and restores a frozen docked DevTools view so the renderer can clear its still without flashing. */
  async thawDevTools(sessionId: string): Promise<void> {
    const browser = this.browsers.get(sessionId)
    if (!browser) return
    const op = ++browser.devtoolsFreezeOp
    this.abortPendingDevToolsThaw(browser)
    if (!browser.devtoolsFrozen) {
      browser.devtoolsFrozenStill = null
      this.syncThrottling(browser)
      return
    }
    const tab = this.selectedTab(browser)
    const dtContents = this.devtoolsContentsOf(tab)
    const shouldWarm =
      browser.shown &&
      browser.framed &&
      browser.devtoolsBounds !== null &&
      tab?.devtoolsMode === 'docked' &&
      tab.devtoolsView != null &&
      dtContents !== null &&
      !dtContents.isCrashed()

    if (!shouldWarm) {
      browser.devtoolsFrozen = false
      browser.devtoolsFrozenStill = null
      this.syncThrottling(browser)
      this.present(browser)
      return
    }

    await this.thawContentsView({
      contents: dtContents,
      subscribers: tab.devtoolsFrameSubscribers,
      isCurrent: () => browser.devtoolsFreezeOp === op,
      getAbort: () => browser.abortDevToolsThaw,
      setAbort: (abort) => {
        browser.abortDevToolsThaw = abort
      },
      reveal: () => {
        browser.devtoolsFrozen = false
        browser.devtoolsFrozenStill = null
        this.syncThrottling(browser)
        this.syncHostFocus(this.visibleWindow(browser.sessionId))
        this.preservingHostFocus(this.visibleWindow(browser.sessionId), () => {
          this.present(browser)
        })
      },
    })
  }

  /**
   * Shared warmup and reveal handoff for thawing either a page view or a docked DevTools view:
   * warms the hidden GPU surface under the renderer still, reveals the view, then waits one
   * animation frame before resolving so the renderer can remove its still without blanking.
   */
  private async thawContentsView(opts: {
    contents: WebContents
    subscribers: Set<() => void>
    isCurrent: () => boolean
    getAbort: () => (() => void) | null
    setAbort: (abort: (() => void) | null) => void
    reveal: () => void
    skipPaintWait?: () => boolean
  }): Promise<void> {
    const { contents, subscribers, isCurrent, getAbort, setAbort, reveal, skipPaintWait } = opts
    let releaseFrames: (() => void) | null = null
    const endSubscription = (): void => {
      const release = releaseFrames
      releaseFrames = null
      release?.()
    }

    try {
      // Hold a shared frame subscription while the view stays hidden under the renderer still
      // so Chromium composites a fresh GPU frame before `setVisible(true)`.
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (getAbort() === finish) setAbort(null)
          resolve()
        }
        const timer = setTimeout(finish, THAW_FRAME_TIMEOUT_MS)
        setAbort(finish)

        let hasSignal = false
        releaseFrames = this.subscribeContentsFrames(contents, subscribers, finish)
        if (releaseFrames) hasSignal = true
        this.invalidateContents(contents)
        // Static pages may not emit a new frame immediately; sample 1x1 to confirm surface readiness.
        if (typeof contents.capturePage === 'function') {
          hasSignal = true
          void contents
            .capturePage({ x: 0, y: 0, width: 1, height: 1 })
            .then((image) => {
              if (!image.isEmpty()) finish()
            })
            .catch(() => {})
        }
        if (!hasSignal) finish()
      })

      // Abort reveal if freeze / hide / close / tab switch intervened during warmup.
      if (!isCurrent()) return

      // Show the view before releasing the frame subscription so the GPU surface hands off cleanly.
      reveal()
    } finally {
      endSubscription()
    }

    if (
      isCurrent() &&
      !contents.isDestroyed() &&
      !contents.isCrashed() &&
      !(skipPaintWait?.() ?? false) &&
      !(typeof contents.isLoading === 'function' && contents.isLoading()) &&
      typeof contents.executeJavaScript === 'function'
    ) {
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = (): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (getAbort() === finish) setAbort(null)
          resolve()
        }
        const timer = setTimeout(finish, THAW_PAINT_TIMEOUT_MS)
        setAbort(finish)
        void contents
          .executeJavaScript('new Promise((r) => requestAnimationFrame(() => r(true)))', false)
          .then(
            () => finish(),
            () => finish(),
          )
      })
    }
  }

  async clearData(): Promise<void> {
    const hadExceptions = this.certExceptions.clear()
    if (hadExceptions && typeof this.browserSession.closeAllConnections === 'function') {
      await this.browserSession.closeAllConnections().catch(() => {})
    }
    await this.browserSession.clearStorageData()
    await this.browserSession.clearCache()
    if (hadExceptions) this.emitAll()
  }

  /** Tears down a session's browser completely and notifies listeners that it ended and was removed. */
  private removeBrowser(sessionId: string, browser: Browser, notifyState: boolean): void {
    browser.frozen = false
    browser.devtoolsFrozen = false
    this.cancelFreeze(browser)
    for (const tab of this.tabsOf(browser)) this.dropTab(tab)
    browser.strip.clear()
    this.origins.close(sessionId)
    this.browsers.delete(sessionId)
    this.deps.ended?.(sessionId)
    if (notifyState) this.emit(browser)
    this.deps.removed?.(sessionId)
  }

  /** Closes every open browser across all sessions (for example once the app exits). */
  closeAll(): void {
    this.clearIdleReleaseTimer()
    for (const [sessionId, browser] of [...this.browsers]) {
      this.removeBrowser(sessionId, browser, false)
    }
    this.syncOverlay()
    this.disposeHiddenWindow()
  }

  /** Closes the browser of every session that was archived or deleted. */
  endSessions(sessionIds: readonly string[]): void {
    let changed = false
    for (const sessionId of sessionIds) {
      const browser = this.browsers.get(sessionId)
      if (!browser) continue
      this.removeBrowser(sessionId, browser, true)
      changed = true
    }
    if (changed) this.syncOverlay()
  }

  /** Closes the browser of every session that no longer exists in the renderer's list. */
  setSessions(sessionIds: readonly string[]): void {
    const live = new Set(sessionIds)
    for (const [sessionId, browser] of [...this.browsers]) {
      if (live.has(sessionId)) continue
      this.removeBrowser(sessionId, browser, false)
    }
    this.syncOverlay()
  }

  /**
   * Atomically re-keys a draft browser instance (preserving all live tabs, WebContentsViews,
   * DevTools views, console errors, bounds, visibility, and origin allowances) onto a newly
   * created persisted session without hiding or reloading any page. Returns true when a browser
   * existed under `fromSessionId` and moved.
   */
  transferSession(
    fromSessionId: string,
    toSessionId: string,
    projectPath: string | null = null,
  ): boolean {
    if (fromSessionId === toSessionId) return false
    const browser = this.browsers.get(fromSessionId)
    if (!browser) return false
    const existingTarget = this.browsers.get(toSessionId)
    if (existingTarget) {
      this.removeBrowser(toSessionId, existingTarget, false)
    }
    this.browsers.delete(fromSessionId)
    browser.sessionId = toSessionId
    this.browsers.set(toSessionId, browser)
    for (const tab of this.tabsOf(browser)) {
      tab.sessionId = toSessionId
    }
    const wait = this.originWaits.get(fromSessionId)
    if (wait) {
      this.originWaits.delete(fromSessionId)
      this.originWaits.set(toSessionId, wait)
    }
    this.origins.transfer(fromSessionId, toSessionId, projectPath)
    this.emit(browser)
    this.emitConsoleErrorsForBrowser(browser)
    this.syncOverlay()
    this.scheduleIdleRelease()
    return true
  }

  private browser(sessionId: string): Browser {
    let browser = this.browsers.get(sessionId)
    if (!browser) {
      browser = {
        sessionId,
        strip: new TabStrip(),
        bounds: DEFAULT_BOUNDS,
        framed: false,
        pageFrameHidden: false,
        shown: false,
        frozen: false,
        driving: false,
        freezeOp: 0,
        frozenStill: null,
        abortThaw: null,
        agent: null,
        readOnly: false,
        devtoolsFreezeOp: 0,
        devtoolsFrozen: false,
        devtoolsFrozenStill: null,
        abortDevToolsThaw: null,
        devtoolsBounds: null,
      }
      this.browsers.set(sessionId, browser)
    }
    return browser
  }

  /** 中断当前挂起的解冻等待回调（不改动 freezeOp）。 */
  private abortPendingThaw(browser: Browser): void {
    const abort = browser.abortThaw
    browser.abortThaw = null
    abort?.()
  }

  /** Aborts any pending docked DevTools thaw callback without advancing `devtoolsFreezeOp`. */
  private abortPendingDevToolsThaw(browser: Browser): void {
    const abort = browser.abortDevToolsThaw
    browser.abortDevToolsThaw = null
    abort?.()
  }

  /** Cancels in-flight docked DevTools freeze/thaw flows and clears any cached DevTools still. */
  private cancelDevToolsFreeze(browser: Browser): void {
    browser.devtoolsFreezeOp += 1
    browser.devtoolsFrozenStill = null
    this.abortPendingDevToolsThaw(browser)
  }

  /** Cancels in-flight page freeze/thaw flows and clears any cached page still. */
  private cancelPageFreeze(browser: Browser): void {
    browser.freezeOp += 1
    browser.frozenStill = null
    this.abortPendingThaw(browser)
  }

  /** 递增操作序号并终止当前会话在途的异步冻结/解冻流程，同时清理缓存的静态截图。 */
  private cancelFreeze(browser: Browser): void {
    this.cancelPageFreeze(browser)
    this.cancelDevToolsFreeze(browser)
  }

  /** 统一同步会话内各标签的后台节流：Agent 驱动态或当前显示标签处于临时覆盖冻结时保持非节流。 */
  private syncThrottling(browser: Browser): void {
    const driving =
      browser.driving || (this.deps.control?.(browser.sessionId) ?? IDLE_CONTROL).kind !== 'idle'
    const selectedId = browser.strip.selected
    for (const tab of this.tabsOf(browser)) {
      const keepWarm = driving || (browser.shown && browser.frozen && tab.id === selectedId)
      this.contentsOf(tab)?.setBackgroundThrottling(!keepWarm)
      keepTree(this.contentsOf(tab), driving)
      const keepDevToolsWarm = browser.shown && browser.devtoolsFrozen && tab.id === selectedId
      this.devtoolsContentsOf(tab)?.setBackgroundThrottling(!keepDevToolsWarm)
    }
  }

  private tabsOf(browser: Browser): Tab[] {
    return browser.strip.tabs.flatMap((entry) => this.tabs.get(entry.id) ?? [])
  }

  private selectedTab(browser: Browser): Tab | null {
    const id = browser.strip.selected
    return id ? (this.tabs.get(id) ?? null) : null
  }

  private selected(sessionId: string): Tab | null {
    const browser = this.browsers.get(sessionId)
    return browser ? this.selectedTab(browser) : null
  }

  private agentTabOf(sessionId: string): Tab | null {
    const id = this.agentTab(sessionId)
    return id ? (this.tabs.get(id) ?? null) : null
  }

  private isTabAlive(tab: Tab): boolean {
    return (
      this.tabs.get(tab.id) === tab && Boolean(this.browsers.get(tab.sessionId)?.strip.has(tab.id))
    )
  }

  private contentsOf(tab: Tab | null | undefined): WebContents | null {
    const contents = tab?.view?.webContents
    return contents && !contents.isDestroyed() ? contents : null
  }

  private devtoolsContentsOf(tab: Tab | null | undefined): WebContents | null {
    const contents = tab?.devtoolsView?.webContents
    return contents && !contents.isDestroyed() ? contents : null
  }

  /** Whether the pane shows the agent's tab, or nothing, so what the agent opens may take it. */
  private following(browser: Browser): boolean {
    const { selected, agent } = browser.strip
    return selected === null || agent === null || selected === agent
  }

  private addTab(
    browser: Browser,
    how: { select: boolean; agent: boolean; after?: string; opener?: string },
  ): Tab {
    const tab: Tab = {
      id: `t${nextTab++}`,
      sessionId: browser.sessionId,
      view: null,
      hostWindow: null,
      lastUrl: null,
      lastTitle: null,
      notice: null,
      pendingCertError: null,
      lastShown: Date.now(),
      shown: false,
      loading: false,
      loadAliveAt: () => 0,
      released: false,
      pending: null,
      asking: false,
      restartWait: null,
      used: how.agent,
      choice: how.agent ? { kind: 'desktop' } : { kind: 'fit' },
      frozenDesktopWidth: null,
      told: null,
      sizing: null,
      pinchMax: null,
      pinchHeld: false,
      pinching: null,
      pinched: 'no',
      everPinched: false,
      frameSubscribers: new Set(),
      devtoolsFrameSubscribers: new Set(),
      annotating: false,
      annotateToken: null,
      annotateContextId: null,
      annotateOp: 0,
      lastUserInputAt: 0,
      focusRestoreTimer: null,
      findActive: false,
      devtoolsMode: 'closed',
      devtoolsView: null,
      devtoolsWindow: null,
      devtoolsHostWindow: null,
      devtoolsShown: false,
      dialog: null,
      closing: false,
      consoleErrors: [],
      consoleErrorSeq: 0,
      consoleErrorFlushTimer: null,
      activeUploads: new Set(),
    }
    this.tabs.set(tab.id, tab)
    browser.strip.add(tab.id, how)
    return tab
  }

  /** Destroys a tab's page and forgets the tab; the strip is the caller's to update. */
  private dropTab(tab: Tab): void {
    // destroy clears the view before the web contents is gone, so its destroyed listener cannot
    // settle a navigation that is still waiting.
    this.endNavigation(tab, { ok: false, error: 'The page closed.' })
    this.destroy(tab)
    this.tabs.delete(tab.id)
  }

  /**
   * Shows the selected tab's page while the browser is shown and not frozen, and hides every
   * other; a released tab coming into view loads again.
   */
  private present(browser: Browser): void {
    const selected = browser.strip.selected
    const window = this.visibleWindow(browser.sessionId)
    const movedSessions = window
      ? this.reattachToWindow(window, browser.shown ? browser : undefined, {
          deferBrowser: browser,
        })
      : null
    const paneVisible = browser.shown && browser.framed
    this.syncHostFocus(window)
    this.preservingHostFocus(window, () => {
      const tabs = this.tabsOf(browser)
      let shownPageTab: Tab | null = null
      let shownDevToolsTab: Tab | null = null
      // Hide inactive tabs first so their leave timestamps update before reloading a released tab.
      for (const tab of tabs) {
        const host = tab.hostWindow ?? window
        const dtHost = tab.devtoolsHostWindow ?? host
        const pageFullscreen = Boolean(host && this.htmlFullscreenWindows.has(host))
        const dtFullscreen = Boolean(dtHost && this.htmlFullscreenWindows.has(dtHost))
        const isSelected = paneVisible && tab.id === selected
        const pageOn = isSelected && !pageFullscreen && !browser.frozen && !browser.pageFrameHidden
        const dtOn =
          isSelected &&
          !dtFullscreen &&
          !browser.devtoolsFrozen &&
          tab.devtoolsMode === 'docked' &&
          browser.devtoolsBounds !== null
        if (pageOn) {
          shownPageTab = tab
        } else {
          this.setVisible(tab, false)
        }
        if (dtOn) {
          shownDevToolsTab = tab
        } else if (tab.devtoolsMode === 'docked') {
          this.setDevToolsVisible(tab, false)
        }
      }
      if (shownPageTab) {
        shownPageTab.lastShown = Date.now()
        if (shownPageTab.released && !shownPageTab.view && shownPageTab.lastUrl) {
          this.open(shownPageTab, shownPageTab.lastUrl)
        } else if (!shownPageTab.shown) {
          this.place(shownPageTab)
          this.setVisible(shownPageTab, true)
        }
      }
      if (shownDevToolsTab && !shownDevToolsTab.devtoolsShown) {
        this.placeDevTools(shownDevToolsTab)
        this.setDevToolsVisible(shownDevToolsTab, true)
      }
    })
    if (movedSessions && movedSessions.size > 0) {
      this.syncOverlay()
      for (const id of movedSessions) {
        if (id === browser.sessionId) continue
        const movedBrowser = this.browsers.get(id)
        if (movedBrowser) this.emit(movedBrowser)
      }
    }
    this.scheduleIdleRelease()
  }

  /** Loads `url` in the tab, making its page when it has none, and waits for its end. */
  private navigateAndWait(tab: Tab, url: string): Promise<NavigateResult> {
    if (!this.isTabAlive(tab)) {
      return Promise.resolve({ ok: false, error: 'The page closed.' })
    }
    if (!tab.view && !this.hasWindow()) {
      return Promise.resolve({ ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW })
    }
    const wait = this.waitForNavigation(tab)
    try {
      this.open(tab, url)
    } catch (error) {
      this.endNavigation(tab, {
        ok: false,
        ...(error instanceof NoBrowserWindowError ? { code: 'unavailable' as const } : {}),
        error: error instanceof Error ? error.message : String(error),
      })
      if (error instanceof NoBrowserWindowError) return wait
      throw error
    }
    return wait
  }

  /**
   * Asks for a new origin an agent's navigation wants, and settles with the refusal when the user
   * denies it or does not answer; null when it may open, so the caller goes on.
   */
  private async askFor(tab: Tab, url: string): Promise<NavigateResult | null> {
    if (!this.origins.needsAsking(tab.sessionId, url)) return null
    const origin = originOf(url)
    if (origin === null) return null
    this.originWaiters(tab.sessionId, true)
    let decision: BrowserOriginAnswer
    try {
      decision = await this.origins.ask(tab.sessionId, origin, tab.id)
    } finally {
      this.originWaiters(tab.sessionId, false)
    }
    if (!this.isTabAlive(tab)) {
      return { ok: false, error: 'The page closed.' }
    }
    if (decision === 'session' || decision === 'project') return null
    return {
      ok: false,
      code: 'not_allowed',
      error: originRefusalMessage(origin, decision === 'deny' ? 'deny' : 'timeout'),
    }
  }

  /** Tells the call that drives the session's browser that a site wait started or ended. */
  private originWaiters(sessionId: string, waiting: boolean): void {
    this.originWaits.get(sessionId)?.waiting(waiting)
  }

  /** Whether an agent's turn has the session's browser, so its navigation is the agent's. */
  private agentDrives(sessionId: string): boolean {
    return this.deps.control?.(sessionId)?.kind === 'agent'
  }

  /**
   * A link or a redirect in the tab wants to open `url` while an agent drives: a new origin is
   * asked for, and the navigation waits for the answer.
   */
  private navigationWanted(
    tab: Tab,
    url: string,
    opts?: { source?: OriginNavSource; loadOptions?: LoadURLOptions },
  ): void {
    if (!this.agentDrives(tab.sessionId) || !this.origins.needsAsking(tab.sessionId, url)) return
    if (tab.asking) return
    const origin = originOf(url)
    if (origin === null) return
    const pendingNav = opts?.source
      ? this.navReplay.beginOriginPrompt(tab.id, opts.source, url)
      : null
    tab.asking = true
    // Chromium reports the held-up navigation as finished; it settles when the answer comes.
    tab.loading = false
    this.originWaiters(tab.sessionId, true)
    const answer = this.origins.ask(tab.sessionId, origin, tab.id)
    void answer.then((decision) => {
      tab.asking = false
      if (pendingNav) this.navReplay.endOriginPrompt(tab.id, pendingNav)
      this.originWaiters(tab.sessionId, false)
      if (!this.isTabAlive(tab)) return
      if (decision === 'session' || decision === 'project') {
        if (pendingNav?.resubmitRequired) {
          const message = formResubmitMessage(origin)
          tab.notice = { kind: 'form-resubmit', origin }
          if (tab.pending) this.endNavigation(tab, { ok: false, error: message })
          else this.deps.navigationNotice?.(tab.id, message)
          this.emitTab(tab)
          return
        }
        if (!tab.view && !this.hasWindow()) {
          this.endNavigation(tab, { ok: false, code: 'unavailable', error: BROWSER_NO_WINDOW })
          this.emitTab(tab)
          return
        }
        tab.restartWait?.()
        try {
          this.open(tab, url, opts?.loadOptions)
        } catch (error) {
          this.endNavigation(tab, {
            ok: false,
            ...(error instanceof NoBrowserWindowError ? { code: 'unavailable' as const } : {}),
            error: error instanceof Error ? error.message : String(error),
          })
          this.emitTab(tab)
        }
        return
      }
      this.endNavigation(tab, {
        ok: false,
        code: 'not_allowed',
        error: originRefusalMessage(origin, decision === 'deny' ? 'deny' : 'timeout'),
      })
      this.emitTab(tab)
    })
    // Once the above has dealt with the answer, only a load it let through may keep the tab.
    void answer.finally(() => this.scheduleIdleRelease())
  }

  /**
   * Settles with what the page ends at, or the error that stopped it, whichever comes first:
   * `did-stop-loading`, `did-fail-load`, or the time limit.
   */
  private waitForNavigation(tab: Tab): Promise<NavigateResult> {
    tab.pending?.({ ok: false, error: 'The navigation was replaced.' })
    let done = false
    let timer: ReturnType<typeof setTimeout>
    let resolve!: (result: NavigateResult) => void
    const promise = new Promise<NavigateResult>((settle) => (resolve = settle))
    const finish = (result: NavigateResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (tab.pending === finish) tab.pending = null
      if (tab.restartWait === restart) tab.restartWait = null
      resolve(result)
    }
    // A site that waits for the user takes longer than a page load, so the limit starts afresh
    // when the answer comes.
    const restart = (): void => {
      if (done) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        finish({ ok: false, error: 'Navigation timed out' })
        this.scheduleIdleRelease()
      }, NAVIGATION_TIMEOUT_MS)
    }
    restart()
    tab.pending = finish
    tab.restartWait = restart
    return promise
  }

  private resultOf(tab: Tab, result: NavigateResult): NavigateResult {
    if (!result.ok) return result
    const contents = this.contentsOf(tab)
    return {
      ok: true,
      url: contents?.getURL() || tab.lastUrl || result.url,
      title: contents?.getTitle() || tab.lastTitle || result.title,
    }
  }

  /** The page settled after a navigation, successfully or not. */
  private endNavigation(tab: Tab, result: NavigateResult): void {
    tab.pending?.(this.resultOf(tab, result))
    tab.pending = null
  }

  private reloadTab(tab: Tab): void {
    this.syncHostFocus(tab.hostWindow)
    void this.disableAnnotate(tab)
    this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: false })
    tab.pendingCertError = null
    tab.notice = null
    this.navReplay.clearNavigation(tab.id)
    const contents = this.contentsOf(tab)
    const committedUrl = contents?.getURL() ?? ''
    // webContents.reload() is a no-op before any navigation commits (e.g. Stop on a hanging URL).
    if (contents && committedUrl && committedUrl !== 'about:blank') {
      contents.reload()
    } else if (tab.lastUrl) {
      this.open(tab, tab.lastUrl)
    }
    this.emitTab(tab)
  }

  /** Loads `url` in the tab, making its page when it has none. */
  private open(tab: Tab, url: string, loadOptions?: LoadURLOptions): void {
    void this.disableAnnotate(tab)
    this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: false })
    this.navReplay.clearNavigation(tab.id)
    const hadView = tab.view !== null
    const view = tab.view ?? this.create(tab)
    if (hadView) {
      const visible = this.visibleWindow(tab.sessionId)
      if (visible && tab.hostWindow !== visible) {
        const moved = this.reattachToWindow(visible, this.browsers.get(tab.sessionId))
        if (moved.size > 0) this.syncOverlay()
      }
    }
    this.syncHostFocus(tab.hostWindow)
    tab.lastUrl = url
    tab.lastTitle = null
    tab.pendingCertError = null
    tab.notice = null
    tab.loading = true
    this.place(tab)
    this.setVisible(tab, this.isShown(tab))
    const loading = loadOptions
      ? view.webContents.loadURL(url, loadOptions)
      : view.webContents.loadURL(url)
    void loading.catch((error: unknown) => {
      log.warn(`Could not load ${url}: ${(error as Error).message}`)
    })
    this.emitTab(tab)
  }

  /** Whether the pane shows this tab now. */
  private isShown(tab: Tab): boolean {
    const browser = this.browsers.get(tab.sessionId)
    const hostWindow = tab.hostWindow ?? this.visibleWindow(tab.sessionId)
    return (
      !!browser &&
      browser.shown &&
      !browser.frozen &&
      browser.framed &&
      !browser.pageFrameHidden &&
      !(hostWindow && this.htmlFullscreenWindows.has(hostWindow)) &&
      browser.strip.selected === tab.id
    )
  }

  /** Makes the tab's page, adopting a popup's contents that Chromium made for `window.open`. */
  private create(tab: Tab, adopt?: WebContents): WebContentsView {
    const window = this.resolveHostWindow(true, tab.sessionId)
    if (!window || window.isDestroyed()) throw new NoBrowserWindowError()
    this.releaseFor(tab)
    const view = adopt
      ? new WebContentsView({ webContents: adopt })
      : new WebContentsView({ webPreferences: BROWSER_WEB_PREFERENCES })
    tab.view = view
    tab.hostWindow = window
    tab.released = false
    this.syncHostFocus(window)
    this.preservingHostFocus(window, () => {
      this.setVisible(tab, this.isShown(tab))
      window.contentView.addChildView(view)
      this.place(tab)
    })
    // Electron starts a page with pinch zoom off; its first document turns it on.
    tab.pinchMax = 1
    tab.pinchHeld = true
    tab.pinching = null
    tab.pinched = 'no'
    this.wire(tab, view)
    // A popup's page has its frame already; a new page takes its size once its renderer made it.
    tab.told = null
    this.size(tab)
    this.deps.created?.(tab.id, view.webContents)
    this.syncOverlay()
    const browser = this.browsers.get(tab.sessionId)
    if (browser) {
      this.syncThrottling(browser)
    } else {
      const driving = (this.deps.control?.(tab.sessionId) ?? IDLE_CONTROL).kind !== 'idle'
      view.webContents.setBackgroundThrottling(!driving)
    }
    this.scheduleIdleRelease()
    return view
  }

  /** 将指定存活标签页的 WebContents 释放以回收内存，并保留 URL 供再次切回时自动重载。 */
  private releaseTab(tab: Tab): void {
    const url = this.urlOf(tab)
    this.endNavigation(tab, { ok: false, error: 'The page was released to save memory.' })
    this.destroy(tab)
    tab.released = url !== null
    tab.lastUrl = url
    this.emitTab(tab)
  }

  /** Collects live/keep state for every tab, protecting visible, agent, busy, and uploading tabs. */
  private collectLiveTabs(making?: Tab): LiveTab[] {
    return [...this.tabs.values()].map((tab) => {
      const browser = this.browsers.get(tab.sessionId)
      const onScreen = !!browser?.shown && browser.strip.selected === tab.id
      const controlActive = (this.deps.control?.(tab.sessionId) ?? IDLE_CONTROL).kind !== 'idle'
      const agentInTurn = browser?.strip.agent === tab.id && (controlActive || !!browser?.driving)
      const busy =
        tab.asking ||
        tab.pending !== null ||
        tab.dialog !== null ||
        tab.devtoolsMode !== 'closed' ||
        tab.frameSubscribers.size > 0 ||
        tab.activeUploads.size > 0
      return {
        id: tab.id,
        live: tab.view !== null,
        lastShown: tab.lastShown,
        keep: tab === making || onScreen || agentInTurn || busy,
        loadAliveAt: tab.loading ? tab.loadAliveAt() : null,
      }
    })
  }

  /** Releases idle tabs to stay within MAX_LIVE_TABS while keeping busy or uploading tabs alive. */
  private releaseFor(making: Tab): void {
    for (const id of tabsToRelease(this.collectLiveTabs(making), MAX_LIVE_TABS)) {
      const tab = this.tabs.get(id)
      if (!tab) continue
      this.releaseTab(tab)
    }
  }

  private endUpload(requestId: number): void {
    let changed = false
    for (const tab of this.tabs.values()) {
      if (!tab.activeUploads.delete(requestId)) continue
      if (tab.activeUploads.size === 0 && !tab.shown) tab.lastShown = Date.now()
      changed = true
    }
    if (changed) this.scheduleIdleRelease()
  }

  private clearIdleReleaseTimer(): void {
    if (this.idleReleaseTimer !== null) {
      clearTimeout(this.idleReleaseTimer)
      this.idleReleaseTimer = null
    }
  }

  /** 按需调度下一次后台隐藏页面超时释放；若当前无待释放的后台页面则立即停表。 */
  private scheduleIdleRelease(): void {
    if (this.schedulingIdleRelease) return
    this.schedulingIdleRelease = true
    try {
      this.clearIdleReleaseTimer()
      const { release, nextCheckIn } = idleTabsToRelease(
        this.collectLiveTabs(),
        Date.now(),
        this.idleReleaseMs,
      )
      if (release.length > 0) {
        for (const id of release) {
          const tab = this.tabs.get(id)
          if (!tab || !tab.view) continue
          this.releaseTab(tab)
        }
        // Another tab may have become due while the first batch was closing.
        const follow = idleTabsToRelease(this.collectLiveTabs(), Date.now(), this.idleReleaseMs)
        const delay = follow.release.length > 0 ? 1 : follow.nextCheckIn
        if (delay !== null) this.armIdleReleaseTimer(delay)
        return
      }
      if (nextCheckIn !== null) this.armIdleReleaseTimer(nextCheckIn)
    } finally {
      this.schedulingIdleRelease = false
    }
  }

  private armIdleReleaseTimer(delayMs: number): void {
    this.idleReleaseTimer = setTimeout(
      () => {
        this.idleReleaseTimer = null
        this.scheduleIdleRelease()
      },
      Math.max(1, delayMs),
    )
    this.idleReleaseTimer.unref?.()
  }

  /**
   * Puts the page where the pane reported it, its corners rounded as the pane's frame is. Only the
   * page's own radius clips it: a view around it leaves its corners square on macOS.
   */
  private place(tab: Tab): void {
    const { view } = tab
    if (!view) return
    const { x, y, width, height, radius } = this.boundsOf(tab)
    view.setBounds({ x, y, width, height })
    view.setBorderRadius(radius)
    this.size(tab)
    const at = this.overlayParent(tab)
    if (at && this.overlayTab === tab.id) this.overlay.move(at)
  }

  /** The pane frame used to lay out `tab`: its browser's real frame once reported, else the last known frame. */
  private frameFor(tab: Tab): BrowserBounds {
    const browser = this.browsers.get(tab.sessionId)
    if (browser?.framed && isUsableBrowserFrame(browser.bounds)) return browser.bounds
    if (this.lastBounds && isUsableBrowserFrame(this.lastBounds)) return this.lastBounds
    return DEFAULT_BOUNDS
  }

  /** Whether `tab`'s desktop viewport should stay frozen against panel resizes right now. */
  private shouldFreezeDesktop(tab: Tab): boolean {
    if (tab.choice.kind !== 'desktop') return false
    if (!this.agentDrives(tab.sessionId)) return false
    return this.browsers.get(tab.sessionId)?.strip.agent === tab.id
  }

  /** Freezes `tab`'s desktop logical width floor once its browser has a usable real frame. */
  private freezeDesktopIfNeeded(tab: Tab): boolean {
    if (!this.shouldFreezeDesktop(tab) || tab.frozenDesktopWidth !== null) return false
    const browser = this.browsers.get(tab.sessionId)
    if (!browser?.framed || !isUsableBrowserFrame(browser.bounds)) return false
    tab.frozenDesktopWidth = desktopViewportFor(browser.bounds).width
    return true
  }

  /** Updates desktop viewport freeze/unfreeze for every tab in `browser` when agent control changes. */
  private syncDesktopFreeze(browser: Browser): void {
    for (const tab of this.tabsOf(browser)) {
      if (this.shouldFreezeDesktop(tab)) {
        if (this.freezeDesktopIfNeeded(tab)) this.size(tab)
      } else if (tab.frozenDesktopWidth !== null) {
        tab.frozenDesktopWidth = null
        this.place(tab)
      }
    }
  }

  /** The logical viewport the tab's page uses; null when it fills the pane natively (`fit`). */
  private viewportOf(tab: Tab): PageSize | null {
    switch (tab.choice.kind) {
      case 'fit':
        return null
      case 'fixed':
        return tab.choice.size
      case 'custom':
        return customViewportFor(this.frameFor(tab), tab.choice.size)
      case 'desktop':
        return desktopViewportFor(this.frameFor(tab), tab.frozenDesktopWidth ?? undefined)
    }
  }

  /** Fits `tab`'s viewport in its pane frame; desktop and custom non-mobile pages fill the full height with no bottom caption strip. */
  private fitOf(tab: Tab): { bounds: BrowserBounds; scale: number; showSizeLine: boolean } {
    const frame = this.frameFor(tab)
    const viewport = this.viewportOf(tab)
    // Fixed mobile device presets keep room below for their size caption, in the renderer's zoomed pixels.
    return fitPageViewport(frame, viewport, Math.round(SIZE_LINE_ROOM * this.overlayZoom()))
  }

  /** Whether `tab` needs CDP device metrics emulation for its current viewport and scale. */
  private needsEmulation(tab: Tab, viewport: PageSize | null, scale: number): boolean {
    if (!viewport) return false
    // A desktop page in a wide pane fills natively at 1:1 once its browser is framed and shown on
    // a visible host window; keep CDP metrics active while unframed or hidden so Windows never
    // collapses the viewport to 0x0, and while width-locked mid-turn.
    if (viewport.name === 'desktop' && scale === 1 && tab.frozenDesktopWidth === null) {
      const browser = this.browsers.get(tab.sessionId)
      const onVisibleWindow =
        this.isWindowVisible(tab.sessionId) &&
        (tab.hostWindow === null || tab.hostWindow === this.visibleWindow(tab.sessionId))
      if (browser?.framed && this.isShown(tab) && onVisibleWindow) return false
    }
    return true
  }

  private boundsOf(tab: Tab): BrowserBounds {
    return this.fitOf(tab).bounds
  }

  /** The scale the tab's page was last told to draw at. */
  private drawnScale(tab: Tab): number {
    return tab.told ? tab.told.scale : 1
  }

  /**
   * Readies a tab for agent use: on its first use a native-fill tab switches to responsive desktop
   * width, and while an agent actively drives it its desktop dimensions stay frozen.
   */
  private async fix(tab: Tab): Promise<void> {
    await this.resize(tab, () => {
      const wasUsed = tab.used
      tab.used = true
      if (!wasUsed && tab.choice.kind === 'fit') tab.choice = { kind: 'desktop' }
      this.freezeDesktopIfNeeded(tab)
    })
  }

  /**
   * Changes the size a tab's page keeps. A page entering emulation takes its metrics before its
   * view shrinks to fit, so it never lays out at the smaller box; one returning to native fill
   * grows with the frame first and clears emulation cleanly.
   */
  private async resize(tab: Tab, change: () => void): Promise<void> {
    const before = this.viewportOf(tab)
    const emulateBefore = this.needsEmulation(tab, before, this.fitOf(tab).scale)
    change()
    const after = this.viewportOf(tab)
    const emulateAfter = this.needsEmulation(tab, after, this.fitOf(tab).scale)
    if (samePageSize(before, after) && emulateBefore === emulateAfter) return
    if (after && emulateAfter) {
      this.size(tab, true)
      await tab.sizing
    }
    if (!this.isTabAlive(tab)) return
    this.place(tab)
    if (!emulateAfter && tab.sizing) await tab.sizing
    if (!this.isTabAlive(tab)) return
    this.emitTab(tab)
  }

  /**
   * Tells a page how large to lay out and how small to draw in its view, when either changed or
   * `again` asks, and clears emulation when a page fills the frame natively. It goes through the
   * page's debugger, whose overrides every later navigation of the page keeps. `afresh` clears
   * them first, since Chromium does not re-send a size it already holds.
   */
  private size(tab: Tab, again: boolean | 'afresh' = false): void {
    const contents = this.contentsOf(tab)
    if (!contents?.debugger.isAttached()) return
    const viewport = this.viewportOf(tab)
    const { scale } = this.fitOf(tab)
    const emulate = this.needsEmulation(tab, viewport, scale)
    const told = tab.told
    const commands: [string, Record<string, unknown>][] = []
    if (!emulate || !viewport) {
      if (!told) return
      tab.told = null
      commands.push(['Emulation.clearDeviceMetricsOverride', {}])
      if (told.size.mobile) commands.push(...deviceCommands(null))
    } else {
      if (!again && told?.scale === scale && samePageSize(told.size, viewport)) return
      tab.told = { size: viewport, scale }
      if (again === 'afresh') commands.push(['Emulation.clearDeviceMetricsOverride', {}])
      commands.push(['Emulation.setDeviceMetricsOverride', metricsOf(viewport, scale)])
      if (deviceOf(told?.size) !== deviceOf(viewport)) commands.push(...deviceCommands(viewport))
    }
    const command = Promise.all(
      commands.map(([method, params]) => contents.debugger.sendCommand(method, params)),
    ).catch((error: unknown) => {
      log.warn(`Could not size a page: ${(error as Error).message}`)
    })
    if (Boolean(told?.size.mobile) !== Boolean(tab.told?.size.mobile)) {
      const pinched = tab.pinched !== 'no'
      this.syncPinch(tab, true)
      if (pinched) this.resetPinch(tab)
    }
    // A page that went away meanwhile may never answer, and an agent's call waits on this.
    const sent: Promise<void> = Promise.race([command, delay(SIZE_MS)]).then(() => {
      if (tab.sizing === sent) tab.sizing = null
    })
    tab.sizing = sent
  }

  /**
   * Lets the user pinch a tab's page up to `MAX_PINCH_ZOOM`, or keeps it at 1 while the agent has
   * it: Chromium then brings a zoomed page back at once and takes no pinch, so that the agent's
   * points and screenshots stay those of the page at its own size. This is no page zoom factor,
   * so nothing remembers it. A page laid out as a phone or a tablet has Chromium's own limits for
   * a device, which these do not change.
   */
  private syncPinch(tab: Tab, again = false): void {
    const contents = this.contentsOf(tab)
    if (!contents) return
    if (tab.told?.size.mobile) {
      tab.pinchMax = null
      return
    }
    const max = tab.pinchHeld || this.agentHolds(tab) ? 1 : MAX_PINCH_ZOOM
    if (!again && tab.pinchMax === max) return
    tab.pinchMax = max
    if (max === 1) tab.pinched = 'no'
    this.awaitPinch(tab, contents.setVisualZoomLevelLimits(1, max))
  }

  /** Brings a pinched page back to its own size, for the user as well. */
  private resetPinch(tab: Tab, holdMs = 0): void {
    if (tab.told?.size.mobile) {
      if (holdMs === 0) this.resetDevicePinch(tab)
      else setTimeout(() => this.resetDevicePinch(tab), holdMs)
      return
    }
    const release = (): void => {
      tab.pinchHeld = false
      this.syncPinch(tab)
    }
    tab.pinchHeld = true
    this.syncPinch(tab)
    if (holdMs === 0) release()
    else setTimeout(release, holdMs)
  }

  /**
   * Brings a page laid out as a phone or a tablet back to the scale it opened at. The smallest
   * scale takes the visible part back to the page's corner first, which Chromium's reset leaves
   * where it was; the reset itself waits for a layout, which the changed height makes.
   */
  private resetDevicePinch(tab: Tab): void {
    const contents = this.contentsOf(tab)
    const told = tab.told
    if (!contents?.debugger.isAttached() || !told?.size.mobile) return
    tab.pinched = 'no'
    const { size, scale } = told
    const commands: [string, Record<string, unknown>][] = [
      ['Emulation.setPageScaleFactor', { pageScaleFactor: 0.01 }],
      ['Emulation.resetPageScaleFactor', {}],
      [
        'Emulation.setDeviceMetricsOverride',
        metricsOf({ ...size, height: size.height + 1 }, scale),
      ],
      ['Emulation.setDeviceMetricsOverride', metricsOf(size, scale)],
    ]
    this.awaitPinch(
      tab,
      Promise.all(
        commands.map(([method, params]) => contents.debugger.sendCommand(method, params)),
      ),
    )
  }

  private awaitPinch(tab: Tab, command: Promise<unknown>): void {
    const settled = command.catch((error: unknown) => {
      log.warn(`Could not set a page's pinch zoom: ${(error as Error).message}`)
    })
    // A page that went away or hangs may never answer, and an agent's call waits on this.
    const sent: Promise<void> = Promise.race([settled, delay(SIZE_MS)]).then(() => {
      if (tab.pinching === sent) tab.pinching = null
    })
    tab.pinching = sent
  }

  /**
   * Brings the agent's page back from the user's pinch before a step of a call; null when there is
   * nothing to wait for. A pinch during the call is undone the same way before the next step.
   */
  unpinch(tabId: string): Promise<void> | null {
    const tab = this.tabs.get(tabId)
    if (!tab) return null
    this.syncPinch(tab)
    if (tab.told?.size.mobile && tab.pinched !== 'no') this.resetDevicePinch(tab)
    return tab.pinching
  }

  /** Whether the host window can currently present native browser views. */
  private isWindowVisible(sessionId: string): boolean {
    const window = this.deps.window(sessionId)
    if (!window || window.isDestroyed()) return false
    if (typeof window.isVisible === 'function' && !window.isVisible()) return false
    if (typeof window.isMinimized === 'function' && window.isMinimized()) return false
    return true
  }

  /** Requests a repaint from Chromium's compositor when supported by `contents`. */
  private invalidateContents(contents: WebContents | null): void {
    if (!contents || typeof contents.invalidate !== 'function') return
    try {
      contents.invalidate()
    } catch {
      // Ignore views that do not support explicit invalidation or are tearing down.
    }
  }

  /** Requests a repaint from Chromium's compositor when supported by the tab's webContents. */
  private invalidateTab(tab: Tab): void {
    this.invalidateContents(this.contentsOf(tab))
  }

  /**
   * Acquires a reference-counted frame subscription on `contents` so concurrent warmups and
   * screenshots share one `beginFrameSubscription` without clobbering each other.
   */
  private subscribeContentsFrames(
    contents: WebContents | null,
    subscribers: Set<() => void>,
    onFrame?: () => void,
  ): (() => void) | null {
    if (!contents || typeof contents.beginFrameSubscription !== 'function') return null
    const listener = onFrame ?? (() => {})
    const first = subscribers.size === 0
    subscribers.add(listener)
    if (first) {
      try {
        contents.beginFrameSubscription(true, () => {
          for (const subscriber of [...subscribers]) subscriber()
        })
      } catch {
        subscribers.delete(listener)
        return null
      }
    }
    let active = true
    return () => {
      if (!active) return
      active = false
      subscribers.delete(listener)
      if (subscribers.size === 0 && !contents.isDestroyed()) {
        try {
          contents.endFrameSubscription()
        } catch {
          // Ignore teardown errors when the view is already destroyed or unsubscribed.
        }
      }
    }
  }

  /**
   * Acquires a reference-counted frame subscription on `tab` so concurrent thaw warmups and
   * hidden-view screenshots share one `beginFrameSubscription` without clobbering each other.
   * Returns a release callback, or null when the tab cannot subscribe.
   */
  private subscribeFrames(tab: Tab, onFrame?: () => void): (() => void) | null {
    return this.subscribeContentsFrames(this.contentsOf(tab), tab.frameSubscribers, onFrame)
  }

  /**
   * Recovers a tab whose `Page.captureScreenshot` stalled past its timeout: detaching and
   * reattaching the debugger cancels Chromium's in-flight `PageHandler::CaptureScreenshot`
   * callback and compositor/emulation lock, then re-enables CDP domains and re-applies metrics
   * afresh without duplicating `debugger.on('message')` listeners.
   */
  private recoverStalledDebugger(tab: Tab): void {
    const contents = this.contentsOf(tab)
    if (!contents || contents.isCrashed()) return
    const debuggerSession = contents.debugger
    if (debuggerSession.isAttached() && typeof debuggerSession.detach === 'function') {
      if (tab.annotating || tab.annotateToken !== null) void this.disableAnnotate(tab, false)
      this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
      try {
        debuggerSession.detach()
      } catch (error) {
        log.warn(`Could not detach stalled page debugger: ${(error as Error).message}`)
      }
      if (!debuggerSession.isAttached()) {
        try {
          debuggerSession.attach('1.3')
        } catch (error) {
          log.warn(`Could not reattach page debugger: ${(error as Error).message}`)
          this.invalidateTab(tab)
          return
        }
      }
      // Electron preserves existing `message` listeners across detach/attach; only re-enable domains.
      void debuggerSession.sendCommand('Page.enable').catch(() => {})
      void debuggerSession.sendCommand('Runtime.enable').catch(() => {})
      void debuggerSession.sendCommand('Log.enable').catch(() => {})
      this.deps.reattached?.(tab.id, contents)
      // Detach clears Chromium-side device metrics, touch, and mobile UA overrides.
      tab.told = null
      this.size(tab, 'afresh')
    } else if (tab.told) {
      this.size(tab, 'afresh')
    }
    this.invalidateTab(tab)
  }

  /** Has the tab's overlay draw a still of its page over it, while the overlay covers the page. */
  private async coverPage(tab: Tab): Promise<boolean> {
    const reuse = (): boolean => {
      if (!this.cover) return false
      if (this.cover.tabId === tab.id) {
        this.cover.uses += 1
        return true
      }
      return false
    }
    const contents = this.contentsOf(tab)
    if (reuse()) return true
    if (this.cover || !contents || !this.overlay.covers(contents)) return false
    const image = await stillOf(contents)
    // The page may have gone, or the overlay left it, while it was captured.
    if (!image || image.isEmpty()) return false
    if (reuse()) return true
    if (this.cover || this.contentsOf(tab) !== contents || !this.overlay.covers(contents)) {
      return false
    }
    const still = await encodeNativeImageToDataUrl(image)
    if (reuse()) return true
    if (this.cover || this.contentsOf(tab) !== contents || !this.overlay.covers(contents)) {
      return false
    }
    this.cover = { tabId: tab.id, uses: 1 }
    await this.overlay.showStill(still)
    return this.cover?.tabId === tab.id
  }

  /**
   * 截图结束后撤除静态遮罩：先等待恢复后的视口/缩放 `tab.sizing` 应用完成，再等待页面提交新帧
   * （优先两帧 `requestAnimationFrame`，加载中退化为帧订阅，受 250ms 超时兜底），避免重复 GPU Readback。
   */
  private async uncover(tab: Tab): Promise<void> {
    const cover = this.cover
    if (cover?.tabId !== tab.id) return
    cover.uses -= 1
    const left = (): boolean => this.cover !== cover || cover.uses > 0
    if (left()) return

    while (tab.sizing && !left()) {
      await tab.sizing
    }
    if (left()) return

    const contents = this.contentsOf(tab)
    if (!contents || contents.isCrashed()) {
      this.dropCover(tab.id)
      return
    }

    await new Promise<void>((resolve) => {
      let settled = false
      let releaseFrames: (() => void) | null = null
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const release = releaseFrames
        releaseFrames = null
        release?.()
        resolve()
      }
      const timer = setTimeout(finish, COVER_UNCOVER_TIMEOUT_MS)
      const canRunRaf =
        !tab.loading &&
        !(typeof contents.isLoading === 'function' && contents.isLoading()) &&
        typeof contents.executeJavaScript === 'function'

      if (canRunRaf) {
        void contents
          .executeJavaScript(
            'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
            false,
          )
          .then(
            () => finish(),
            () => finish(),
          )
        return
      }

      releaseFrames = this.subscribeFrames(tab, finish)
      if (releaseFrames) {
        this.invalidateTab(tab)
      } else {
        finish()
      }
    })

    if (!left()) this.dropCover(tab.id)
  }

  private dropCover(tabId: string): void {
    if (this.cover?.tabId !== tabId) return
    this.cover = null
    this.overlay.dropStill()
  }

  private isHostWindowFocused(window: BrowserWindow | null): window is BrowserWindow {
    if (!window || window.isDestroyed() || !this.isHost(window)) return false
    if (typeof window.isFocused === 'function' && !window.isFocused()) return false
    return liveContents(window) !== null
  }

  private isHostRendererFocused(window: BrowserWindow | null): boolean {
    if (!this.isHostWindowFocused(window)) return false
    return liveContents(window)?.isFocused?.() === true
  }

  private isContentsFocused(contents: WebContents | null): boolean {
    if (!contents || contents.isDestroyed()) return false
    return typeof contents.isFocused === 'function' && contents.isFocused()
  }

  /** Watches the visible host window's renderer focus transitions without leaking destroyed windows. */
  private watchHostWindow(window: BrowserWindow): HostFocusState | null {
    if (window.isDestroyed() || !this.isHost(window)) return null
    const existing = this.hostFocus.get(window)
    if (existing) return existing
    const contents = liveContents(window)
    if (!contents) return null
    const rendererFocused = this.isHostRendererFocused(window)
    const state: HostFocusState = {
      rendererFocused,
      rendererFocusedAt: rendererFocused ? Date.now() : 0,
      dispose: () => {},
    }
    const onRendererFocus = (): void => {
      state.rendererFocused = true
      state.rendererFocusedAt = Date.now()
    }
    const onClosed = (): void => {
      state.dispose()
      this.hostFocus.delete(window)
    }
    if (typeof contents.on === 'function') contents.on('focus', onRendererFocus)
    if (typeof window.once === 'function') window.once('closed', onClosed)
    state.dispose = () => {
      if (
        !(typeof contents.isDestroyed === 'function' && contents.isDestroyed()) &&
        typeof contents.off === 'function'
      ) {
        contents.off('focus', onRendererFocus)
      }
      if (!window.isDestroyed() && typeof window.off === 'function') {
        window.off('closed', onClosed)
      }
    }
    this.hostFocus.set(window, state)
    return state
  }

  private syncHostFocus(window: BrowserWindow | null): void {
    if (!window) return
    const state = this.watchHostWindow(window)
    if (state && this.isHostRendererFocused(window)) {
      if (!state.rendererFocused) state.rendererFocusedAt = Date.now()
      state.rendererFocused = true
    }
  }

  /**
   * Returns keyboard focus to the host window's renderer only while the host window itself is
   * active, so background operations never steal OS focus from other applications.
   */
  private restoreHostFocus(window: BrowserWindow | null): void {
    if (!this.isHostWindowFocused(window) || this.isHostRendererFocused(window)) return
    liveContents(window)?.focus()
  }

  private preservingHostFocus(window: BrowserWindow | null, run: () => void): void {
    const keep = this.isHostRendererFocused(window)
    run()
    if (keep) this.restoreHostFocus(window)
  }

  private clearFocusRestore(tab: Tab): void {
    if (tab.focusRestoreTimer !== null) {
      clearTimeout(tab.focusRestoreTimer)
      tab.focusRestoreTimer = null
    }
  }

  private isAgentControlled(tab: Tab): boolean {
    return (
      Boolean(this.deps.isInjecting?.(tab.id)) ||
      (this.browsers.get(tab.sessionId)?.strip.agent === tab.id && this.agentDrives(tab.sessionId))
    )
  }

  private noteUserActivation(tab: Tab): void {
    if (!this.isShown(tab) || this.deps.isInjecting?.(tab.id) || this.holdsInput(tab)) return
    tab.lastUserInputAt = Date.now()
    this.clearFocusRestore(tab)
    const hostState = tab.hostWindow ? this.hostFocus.get(tab.hostWindow) : undefined
    if (hostState) hostState.rendererFocused = false
  }

  private shouldSuppressFocus(tab: Tab, focusAt: number): boolean {
    if (!this.isShown(tab)) return true
    if (this.isAgentControlled(tab)) return true
    const hostState = tab.hostWindow ? this.hostFocus.get(tab.hostWindow) : undefined
    if (!hostState?.rendererFocused) return false
    if (tab.lastUserInputAt < hostState.rendererFocusedAt) return true
    return focusAt - tab.lastUserInputAt > USER_FOCUS_GRACE_MS
  }

  private setVisible(tab: Tab, visible: boolean): void {
    if (visible) {
      tab.shown = true
      tab.lastShown = Date.now()
    } else if (tab.shown) {
      // 从可见切换为隐藏瞬间刷新时间戳，保证空闲计时从离开视野时起算。
      tab.shown = false
      tab.lastShown = Date.now()
    }
    if (!visible) {
      this.dropCover(tab.id)
      this.clearFocusRestore(tab)
    }
    const view = tab.view
    if (!view) return
    const hostWindow = tab.hostWindow
    const keepHostFocus = this.isHostRendererFocused(hostWindow)
    const wasTabFocused = !visible && this.isContentsFocused(this.contentsOf(tab))
    view.setVisible(visible)
    if (keepHostFocus || wasTabFocused) this.restoreHostFocus(hostWindow)
    this.size(tab)
  }

  private destroy(tab: Tab): void {
    tab.shown = false
    tab.closing = true
    this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: false })
    this.clearFocusRestore(tab)
    this.clearConsoleErrorFlush(tab)
    this.closeDevToolsForTab(tab, false)
    tab.findActive = false
    tab.pendingCertError = null
    tab.consoleErrors = []
    if (this.overlayTab === tab.id) {
      this.overlay.hide()
      this.overlayTab = null
    }
    this.dropCover(tab.id)
    tab.frameSubscribers.clear()
    tab.activeUploads.clear()
    this.mediaRange.clearTab(tab.id)
    const view = tab.view
    const hostWindow = tab.hostWindow ?? this.visibleWindow(tab.sessionId)
    const keepHostFocus = this.isHostRendererFocused(hostWindow)
    const wasTabFocused = view ? this.isContentsFocused(view.webContents) : false
    tab.view = null
    tab.hostWindow = null
    tab.loading = false
    tab.asking = false
    this.navReplay.forget(tab.id)
    tab.told = null
    tab.annotating = false
    tab.annotateToken = null
    tab.annotateContextId = null
    tab.annotateOp += 1
    if (!view) {
      tab.closing = false
      return
    }
    this.deps.closed?.(tab.id)
    if (hostWindow && !hostWindow.isDestroyed()) hostWindow.contentView.removeChildView(view)
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close()
    } finally {
      tab.closing = false
    }
    if (keepHostFocus || wasTabFocused) this.restoreHostFocus(hostWindow)
    this.reclaimHiddenWindowIfIdle()
    this.scheduleIdleRelease()
  }

  /**
   * A page's `window.open`: a tab right after its opener, with the opener kept, so a sign-in in a
   * popup reaches the page that asked for it. A popup of the agent's call becomes its tab; one to
   * a new site the agent may not open yet asks first and opens without its opener.
   */
  private windowOpen(opener: Tab, details: HandlerDetails): WindowOpenHandlerResponse {
    const { url, disposition } = details
    const browser = this.browsers.get(opener.sessionId)
    if (!browser || (url !== '' && !isAllowedNavigation(url)) || url === 'about:srcdoc') {
      return { action: 'deny' }
    }
    const byAgent = this.agentDrives(opener.sessionId)
    const needsAsking = byAgent && url !== '' && this.origins.needsAsking(opener.sessionId, url)
    const loadOptions = loadOptionsForPostBody(details.postBody)
    if (browser.strip.size >= MAX_SESSION_TABS) {
      if (url !== '') {
        if (needsAsking) this.navigationWanted(opener, url, { loadOptions })
        else this.open(opener, url, loadOptions)
      }
      return { action: 'deny' }
    }
    const select = byAgent
      ? browser.strip.selected === opener.id
      : disposition !== 'background-tab' || browser.strip.selected === null
    if (needsAsking) {
      const tab = this.addTab(browser, { after: opener.id, select, agent: true })
      this.create(tab)
      this.present(browser)
      this.emit(browser)
      this.navigationWanted(tab, url, { loadOptions })
      return { action: 'deny' }
    }
    return {
      action: 'allow',
      // The popup stays when its opener tab closes, as in a browser.
      outlivesOpener: true,
      overrideBrowserWindowOptions: {
        webPreferences: BROWSER_WEB_PREFERENCES,
      },
      createWindow: (options) => {
        const tab = this.addTab(browser, {
          after: opener.id,
          opener: opener.id,
          select,
          agent: byAgent,
        })
        if (url !== '' && url !== 'about:blank') tab.lastUrl = url
        tab.loading = true
        // Electron hands the popup's own contents in `options`, though its types leave them out.
        const guest = (options as { webContents?: WebContents }).webContents
        const view = this.create(tab, guest)
        this.present(browser)
        this.emit(browser)
        this.syncOverlay()
        return view.webContents
      },
    }
  }

  /**
   * A tab's page closed itself, as a popup does once its sign-in is done: the tab goes, and the
   * pane and the agent go back to its opener.
   */
  private closedItself(tab: Tab): void {
    const browser = this.browsers.get(tab.sessionId)
    if (!browser || !browser.strip.has(tab.id)) return
    const wasAgent = browser.strip.agent === tab.id
    this.tabs.delete(tab.id)
    browser.strip.remove(tab.id)
    if (browser.strip.size === 0) {
      this.origins.close(tab.sessionId)
      this.deps.ended?.(tab.sessionId)
      this.emit(browser)
    } else {
      this.origins.cancelTab(tab.sessionId, tab.id)
      if (wasAgent && browser.strip.agent === null) {
        this.deps.agentTabClosed?.(tab.sessionId)
      }
      this.present(browser)
      this.emit(browser)
    }
    this.syncOverlay()
  }

  private wire(tab: Tab, view: WebContentsView): void {
    const contents = view.webContents
    const emit = () => this.emitTab(tab)
    tab.loadAliveAt = watchLoad(contents)
    contents.on('did-start-loading', () => {
      this.syncHostFocus(tab.hostWindow)
      tab.loading = true
      emit()
    })
    contents.on('dom-ready', () => {
      if (tab.view?.webContents !== contents) return
      tab.pinchHeld = false
      this.syncPinch(tab)
    })
    contents.on('did-stop-loading', () => {
      tab.loading = false
      tab.pinchHeld = false
      // Chromium gives a reloaded page or one of the history its zoom back, as late as the first
      // frame after its load.
      if (tab.everPinched && tab.pinched !== 'yes') this.resetPinch(tab, PINCH_RESET_MS)
      else this.syncPinch(tab)
      emit()
      // A navigation held for the user's answer settles when the answer comes.
      if (!tab.asking) {
        this.endNavigation(tab, { ok: true, url: contents.getURL(), title: contents.getTitle() })
      }
      this.mediaRange.checkStandaloneError(tab, contents)
      this.scheduleIdleRelease()
    })
    // Chromium sends the size only to a frame its renderer has made, and sends it again only when a
    // navigation moves to another frame, so a new page's first frame is told here, before its
    // document lays out.
    contents.on('frame-created', (_event, { frame }) => {
      if (tab.view?.webContents === contents && frame === contents.mainFrame) {
        this.size(tab, 'afresh')
      }
    })
    contents.on('did-start-navigation', (details) => {
      if (!details.isMainFrame) return
      if (details.url.startsWith('chrome-error://')) return
      this.syncHostFocus(tab.hostWindow)
      void this.disableAnnotate(tab, details.isSameDocument)
      if (!details.isSameDocument) {
        tab.pendingCertError = null
        this.mediaRange.clearTab(tab.id)
      }
      tab.notice = null
      emit()
    })
    contents.on('did-navigate', (_event, url, code) => {
      this.navReplay.clearNavigation(tab.id)
      // Every document starts at its own size, and one in a new renderer has no limits yet.
      tab.pinchHeld = true
      this.syncPinch(tab, true)
      tab.pinched = tab.everPinched ? 'maybe' : 'no'
      void this.disableAnnotate(tab, false)
      if (tab.dialog) tab.dialog = null
      if (tab.findActive) this.clearFind(tab, true)
      if (tab.consoleErrors.length > 0) this.resetConsoleErrors(tab, false)
      if (code > 0) tab.pendingCertError = null
      if (isAllowedNavigation(url)) tab.lastUrl = url
      this.syncDevToolsWindowTitle(tab)
      // A page that failed to load commits too, with no response.
      if (code > 0 && isHttp(url)) this.deps.siteOpened?.(url)
      emit()
    })
    contents.on('page-favicon-updated', (_event, favicons) => {
      const url = contents.getURL()
      if (isHttp(url)) this.deps.siteOpened?.(url, favicons)
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) void this.disableAnnotate(tab, true)
      if (isMainFrame && isAllowedNavigation(url)) tab.lastUrl = url
      if (isMainFrame) this.syncDevToolsWindowTitle(tab)
      emit()
    })
    contents.on('page-title-updated', (_event, title) => {
      tab.lastTitle = title
      this.syncDevToolsWindowTitle(tab)
      emit()
    })
    contents.on('found-in-page', (_event, result) => {
      if (tab.view?.webContents !== contents) return
      this.deps.findResult?.({
        sessionId: tab.sessionId,
        tabId: tab.id,
        requestId: result.requestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      })
    })
    contents.on('devtools-closed', () => {
      if (tab.view?.webContents !== contents) return
      if (tab.devtoolsMode !== 'closed') {
        this.closeDevToolsForTab(tab)
      }
    })
    contents.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => {
      event.preventDefault()
      const origin = httpsOriginOf(url)
      const fingerprint = certFingerprintSha256(certificate)
      if (!origin || !fingerprint) {
        callback(false)
        return
      }
      const check = this.certExceptions.check(origin, fingerprint)
      if (check.allowed) {
        callback(true)
        return
      }
      if (check.invalidated) {
        // Server presented a different certificate fingerprint; immediately clear stale badges.
        this.emitAll()
      }
      callback(false)
      if (!isMainFrame) return
      const certError = buildBrowserCertError({
        id: this.nextCertErrorId++,
        url,
        origin,
        error,
        certificate,
        fingerprint,
      })
      tab.pendingCertError = certError
      tab.notice = { kind: 'cert-error', error: certError }
      emit()
    })
    contents.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
      // -3 is ERR_ABORTED, which a cancelled or replaced navigation reports.
      if (!isMainFrame || code === -3) return
      void this.disableAnnotate(tab, false)
      log.warn(`A page failed to load: ${description} (${code})`)
      const error = this.mediaRange.applyMainFrameLoadFailure(tab, validatedURL, description, code)
      tab.loading = false
      emit()
      if (tab.asking) return
      this.endNavigation(tab, { ok: false, error })
      this.scheduleIdleRelease()
    })
    // A crashed or hung page shows as it was; the pane says so, with Reload.
    const fail = (kind: 'crashed' | 'unresponsive', message: string): void => {
      void this.disableAnnotate(tab, false)
      tab.notice = { kind }
      tab.loading = false
      emit()
      this.endNavigation(tab, { ok: false, error: message })
      if (this.browsers.get(tab.sessionId)?.strip.agent === tab.id) {
        this.deps.failed?.(tab.sessionId, kind, message)
      }
      this.scheduleIdleRelease()
    }
    contents.on('render-process-gone', (_event, details) => {
      // A page closed on purpose is gone before its renderer.
      if (tab.view?.webContents !== contents) return
      tab.dialog = null
      tab.activeUploads.clear()
      const browser = this.browsers.get(tab.sessionId)
      if (browser && browser.strip.selected === tab.id) this.abortPendingThaw(browser)
      log.warn(`A page's renderer is gone: ${details.reason} (${details.exitCode})`)
      fail('crashed', 'The page crashed.')
    })
    contents.on('unresponsive', () => {
      log.warn('A page stopped responding')
      fail('unresponsive', 'The page stopped responding.')
    })
    contents.on('responsive', () => {
      if (tab.notice?.kind !== 'unresponsive') return
      tab.notice = null
      emit()
    })
    const guard = (
      event: Electron.Event,
      url: string,
      source: OriginNavSource,
      isMainFrame: boolean,
    ): void => {
      const verdict = classifyNavigationGuard({
        url,
        source,
        isMainFrame,
        isAllowedScheme: isAllowedNavigation,
        needsAsking: () => this.origins.needsAsking(tab.sessionId, url),
        agentDrives: () => this.agentDrives(tab.sessionId),
      })
      if (verdict === 'allow') return
      event.preventDefault()
      if (verdict === 'ask-origin') this.navigationWanted(tab, url, { source })
    }
    contents.on('will-navigate', (event, url) => guard(event, url, 'will-navigate', true))
    contents.on('will-redirect', (event, url, _isInPlace, isMainFrame) =>
      guard(event, url, 'will-redirect', isMainFrameEvent(event, isMainFrame)),
    )
    contents.on('will-prevent-unload', (event) => {
      event.preventDefault()
      if (tab.dialog?.type === 'beforeunload') {
        tab.dialog = null
        emit()
      }
    })
    contents.setWindowOpenHandler((details) => this.windowOpen(tab, details))
    contents.on('before-input-event', (event, input) => {
      // A new tab, find bar, and DevTools toggle are the user's own, whoever has this tab.
      const key = pageKey(input, process.platform)
      if (key === 'new-tab') {
        event.preventDefault()
        this.newTabFromKey(tab.sessionId)
        return
      }
      if (key === 'find') {
        event.preventDefault()
        this.openFindFromKey(tab.sessionId)
        return
      }
      if (key === 'devtools') {
        event.preventDefault()
        this.toggleDevTools(tab.sessionId)
        return
      }
      // The overlay takes the keyboard while the agent has the page; a key that still reaches the
      // page, before the overlay is up, is held back as well.
      const held = this.holdsInput(tab)
      if (
        !held &&
        tab.dialog !== null &&
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        input.key === 'Escape'
      ) {
        event.preventDefault()
        this.answerDialog(tab.sessionId, tab.dialog.id, tab.dialog.type === 'alert')
        return
      }
      if (
        !held &&
        tab.annotating &&
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        input.key === 'Escape'
      ) {
        event.preventDefault()
        void this.disableAnnotate(tab)
        return
      }
      if (
        !held &&
        tab.findActive &&
        input.type === 'keyDown' &&
        !input.isAutoRepeat &&
        input.key === 'Escape'
      ) {
        event.preventDefault()
        this.clearFind(tab, true)
        return
      }
      if (!held && this.shortcut(tab, input)) {
        event.preventDefault()
        return
      }
      if (this.appKey(tab.sessionId, input)) {
        event.preventDefault()
        return
      }
      if (!held) return
      event.preventDefault()
      if (input.type === 'keyDown' && !input.isAutoRepeat) {
        if (input.key === 'Escape') this.dismissBubble(tab)
        else this.held(tab, null)
      }
    })
    contents.on('before-mouse-event', (event, mouse) => {
      if (isUserActivationInput(mouse.type)) this.noteUserActivation(tab)
      if (!isHeldMouse(mouse.type) || !this.holdsInput(tab)) return
      event.preventDefault()
      if (mouse.type === 'mouseDown') {
        // 左键在点击处弹出接管提示气泡；中键/右键等非左键仅抖动胶囊提示。
        if (mouse.button === undefined || mouse.button === 'left') {
          this.held(tab, this.toOverlay(tab, mouse, 1))
        } else {
          this.held(tab, null)
        }
      } else if (mouse.type === 'mouseWheel') {
        this.heldWheel(tab)
      }
    })
    contents.on('input-event', (_event, input) => {
      if (isUserActivationInput(input.type)) this.noteUserActivation(tab)
      if (input.type === 'gesturePinchUpdate' || input.type === 'gestureDoubleTap') {
        tab.pinched = 'yes'
        tab.everPinched = true
      }
      // Two fingers tapped twice on a trackpad.
      if (input.type === 'gestureDoubleTap') this.resetPinch(tab, PINCH_RESET_MS)
    })
    contents.on('focus', () => {
      if (tab.view?.webContents !== contents) return
      const focusAt = Date.now()
      const hostWindow = tab.hostWindow
      notifyWindowChildFocus(hostWindow)
      if (!this.isHostWindowFocused(hostWindow)) return
      if (!this.shouldSuppressFocus(tab, focusAt)) return
      this.clearFocusRestore(tab)
      // Defer one tick so a paired mouseDown/touchStart from the same native click cancels the
      // restore and to avoid re-entering Chromium's focus manager synchronously.
      tab.focusRestoreTimer = setTimeout(() => {
        tab.focusRestoreTimer = null
        if (tab.view?.webContents !== contents || contents.isDestroyed()) return
        if (!this.isHostWindowFocused(hostWindow)) return
        if (!this.shouldSuppressFocus(tab, focusAt)) return
        if (typeof contents.isFocused === 'function' && !contents.isFocused()) return
        this.restoreHostFocus(hostWindow)
      }, 0)
    })
    contents.on('blur', () => {
      this.clearFocusRestore(tab)
      notifyWindowChildBlur(tab.hostWindow)
    })
    this.watchDialogs(tab.id, contents)
    contents.once('destroyed', () => {
      // The view drops its contents once they are destroyed, so it is compared itself.
      if (tab.view !== view) return
      tab.dialog = null
      this.clearFocusRestore(tab)
      this.clearConsoleErrorFlush(tab)
      this.closeDevToolsForTab(tab, false)
      tab.findActive = false
      tab.consoleErrors = []
      const browser = this.browsers.get(tab.sessionId)
      if (browser && browser.strip.selected === tab.id) this.cancelFreeze(browser)
      const hostWindow = tab.hostWindow ?? this.visibleWindow(tab.sessionId)
      const keepHostFocus = this.isHostRendererFocused(hostWindow)
      const wasTabFocused = this.isContentsFocused(contents)
      if (hostWindow && !hostWindow.isDestroyed()) hostWindow.contentView.removeChildView(view)
      if (this.overlayTab === tab.id) {
        this.overlay.hide()
        this.overlayTab = null
      }
      this.dropCover(tab.id)
      tab.frameSubscribers.clear()
      tab.activeUploads.clear()
      this.mediaRange.clearTab(tab.id)
      tab.view = null
      tab.hostWindow = null
      tab.loading = false
      tab.asking = false
      tab.told = null
      tab.annotating = false
      tab.annotateToken = null
      tab.annotateContextId = null
      tab.annotateOp += 1
      if (keepHostFocus || wasTabFocused) this.restoreHostFocus(hostWindow)
      this.endNavigation(tab, { ok: false, error: 'The page closed.' })
      this.deps.closed?.(tab.id)
      // Nothing of Kettu's closed it, so the page did: `window.close()`.
      this.closedItself(tab)
      this.reclaimHiddenWindowIfIdle()
    })
  }

  /** Mod+T typed in a page or its overlay: a new tab, whose address field takes the keys. */
  private newTabFromKey(sessionId: string): void {
    if (this.newTab(sessionId) === null) return
    liveContents(this.deps.window(sessionId))?.focus()
  }

  /** Mod+F typed in a page or its overlay: return focus to the window and open the find bar. */
  private openFindFromKey(sessionId: string): void {
    const contents = liveContents(this.deps.window(sessionId))
    if (!contents) return
    contents.focus()
    sendEvent(contents, 'app:shortcut', {
      key: 'f',
      code: 'KeyF',
      shiftKey: false,
      ctrlKey: process.platform !== 'darwin',
      metaKey: process.platform === 'darwin',
      altKey: false,
      browserSession: sessionId,
    })
  }

  private clearFind(tab: Tab, notifyClose: boolean): void {
    const wasActive = tab.findActive
    tab.findActive = false
    const contents = this.contentsOf(tab)
    if (contents && typeof contents.stopFindInPage === 'function') {
      try {
        contents.stopFindInPage('clearSelection')
      } catch {
        // Ignore teardown errors when the page is already closing.
      }
    }
    if (notifyClose && wasActive) {
      this.deps.findResult?.({
        sessionId: tab.sessionId,
        tabId: tab.id,
        requestId: 0,
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
        closed: true,
      })
    }
  }

  private devtoolsTitleOf(tab: Tab): string {
    const label = tab.lastTitle || this.urlOf(tab) || 'Browser'
    return `DevTools - ${label}`
  }

  private syncDevToolsWindowTitle(tab: Tab): void {
    const popup = tab.devtoolsWindow
    if (!popup || popup.isDestroyed() || typeof popup.setTitle !== 'function') return
    popup.setTitle(this.devtoolsTitleOf(tab))
  }

  private isDevToolsShown(tab: Tab): boolean {
    const browser = this.browsers.get(tab.sessionId)
    const hostWindow = tab.devtoolsHostWindow ?? tab.hostWindow ?? this.visibleWindow(tab.sessionId)
    return (
      !!browser &&
      browser.shown &&
      browser.framed &&
      !browser.devtoolsFrozen &&
      !(hostWindow && this.htmlFullscreenWindows.has(hostWindow)) &&
      browser.strip.selected === tab.id &&
      tab.devtoolsMode === 'docked' &&
      browser.devtoolsBounds !== null
    )
  }

  private placeDevTools(tab: Tab): void {
    const dtView = tab.devtoolsView
    const browser = this.browsers.get(tab.sessionId)
    const bounds = browser?.devtoolsBounds
    if (!dtView || !bounds || tab.devtoolsMode !== 'docked') return
    dtView.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height })
    dtView.setBorderRadius(bounds.radius)
  }

  private setDevToolsVisible(tab: Tab, visible: boolean): void {
    const dtView = tab.devtoolsView
    if (!dtView) {
      tab.devtoolsShown = false
      return
    }
    tab.devtoolsShown = visible
    const hostWindow = tab.devtoolsHostWindow
    const keepHostFocus = tab.devtoolsMode === 'docked' && this.isHostRendererFocused(hostWindow)
    const wasFocused = !visible && this.isContentsFocused(dtView.webContents)
    dtView.setVisible(visible)
    if (keepHostFocus || wasFocused) this.restoreHostFocus(hostWindow)
  }

  private createDevToolsView(tab: Tab): WebContentsView {
    const dtView = new WebContentsView({ webPreferences: DEVTOOLS_WEB_PREFERENCES })
    const dtContents = dtView.webContents
    if (typeof dtContents.setWindowOpenHandler === 'function') {
      dtContents.setWindowOpenHandler(({ url }) => {
        if (url && isHttp(url)) void shell.openExternal(url)
        return { action: 'deny' }
      })
    }
    dtContents.on('focus', () => {
      if (tab.devtoolsView !== dtView) return
      notifyWindowChildFocus(tab.devtoolsHostWindow)
    })
    dtContents.on('blur', () => {
      if (tab.devtoolsView !== dtView) return
      notifyWindowChildBlur(tab.devtoolsHostWindow)
    })
    dtContents.on('before-input-event', (event, input) => {
      if (pageKey(input, process.platform) === 'devtools') {
        event.preventDefault()
        this.closeDevToolsForTab(tab)
      }
    })
    dtContents.once('destroyed', () => {
      if (tab.devtoolsView !== dtView) return
      const host = tab.devtoolsHostWindow
      tab.devtoolsView = null
      tab.devtoolsHostWindow = null
      tab.devtoolsShown = false
      tab.devtoolsFrameSubscribers.clear()
      const browser = this.browsers.get(tab.sessionId)
      if (browser && browser.strip.selected === tab.id) {
        browser.devtoolsFrozen = false
        this.cancelDevToolsFreeze(browser)
      }
      if (host && !host.isDestroyed()) host.contentView.removeChildView(dtView)
      this.closeDetachedDevToolsWindow(tab)
      if (tab.devtoolsMode !== 'closed') {
        tab.devtoolsMode = 'closed'
        this.emitTab(tab)
      }
    })
    return dtView
  }

  private mountDevToolsView(tab: Tab, dtView: WebContentsView, hostWindow: BrowserWindow): void {
    tab.devtoolsView = dtView
    tab.devtoolsHostWindow = hostWindow
    tab.devtoolsShown = false
    this.preservingHostFocus(hostWindow, () => {
      hostWindow.contentView.addChildView(dtView)
    })
  }

  private reparentDevToolsToWindow(tab: Tab, targetWindow: BrowserWindow): void {
    const dtView = tab.devtoolsView
    if (!dtView || tab.devtoolsHostWindow === targetWindow) return
    const previous = tab.devtoolsHostWindow
    if (previous && !previous.isDestroyed()) previous.contentView.removeChildView(dtView)
    tab.devtoolsHostWindow = targetWindow
    tab.devtoolsShown = false
    targetWindow.contentView.addChildView(dtView)
  }

  private attachDevToolsContents(pageContents: WebContents, dtView: WebContentsView): void {
    if (typeof pageContents.setDevToolsWebContents === 'function') {
      pageContents.setDevToolsWebContents(dtView.webContents)
    }
    if (typeof pageContents.openDevTools === 'function') {
      pageContents.openDevTools({ mode: 'detach', activate: false })
    }
  }

  private fitDevToolsInWindow(dtView: WebContentsView, popup: BrowserWindow): void {
    if (popup.isDestroyed()) return
    const rect =
      typeof popup.getContentBounds === 'function'
        ? popup.getContentBounds()
        : { width: 960, height: 680 }
    dtView.setBounds({
      x: 0,
      y: 0,
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
    })
    dtView.setBorderRadius(0)
  }

  private openDetachedDevToolsWindow(tab: Tab): BrowserWindow | null {
    const title = this.devtoolsTitleOf(tab)
    const popup = this.deps.createDevToolsWindow
      ? this.deps.createDevToolsWindow(title)
      : new BrowserWindow({
          title,
          width: 960,
          height: 680,
          minWidth: 420,
          minHeight: 300,
          autoHideMenuBar: true,
          webPreferences: DEVTOOLS_WEB_PREFERENCES,
        })
    if (!popup || (typeof popup.isDestroyed === 'function' && popup.isDestroyed())) return null
    limitBroadcasts(liveContents(popup), [])
    if (typeof popup.on === 'function') {
      popup.on('resize', () => {
        if (tab.devtoolsWindow === popup && tab.devtoolsView) {
          this.fitDevToolsInWindow(tab.devtoolsView, popup)
        }
      })
    }
    if (typeof popup.once === 'function') {
      popup.once('closed', () => {
        if (tab.devtoolsWindow !== popup) return
        tab.devtoolsWindow = null
        this.closeDevToolsForTab(tab)
      })
    }
    return popup
  }

  private closeDetachedDevToolsWindow(tab: Tab): void {
    const popup = tab.devtoolsWindow
    tab.devtoolsWindow = null
    if (popup && !popup.isDestroyed() && typeof popup.close === 'function') {
      popup.close()
    }
  }

  private closeDevToolsForTab(tab: Tab, notify = true): void {
    const wasOpen =
      tab.devtoolsMode !== 'closed' || tab.devtoolsView !== null || tab.devtoolsWindow !== null
    tab.devtoolsMode = 'closed'
    const contents = this.contentsOf(tab)
    if (contents && typeof contents.closeDevTools === 'function') {
      try {
        contents.closeDevTools()
      } catch {
        // Ignore teardown errors when the inspected contents are already closing.
      }
    }
    const dtView = tab.devtoolsView
    const dtHost = tab.devtoolsHostWindow
    tab.devtoolsView = null
    tab.devtoolsHostWindow = null
    tab.devtoolsShown = false
    tab.devtoolsFrameSubscribers.clear()
    const browser = this.browsers.get(tab.sessionId)
    if (browser && browser.strip.selected === tab.id) {
      browser.devtoolsFrozen = false
      this.cancelDevToolsFreeze(browser)
    }
    if (dtView) {
      const keepHostFocus =
        dtHost !== null &&
        dtHost === this.visibleWindow(tab.sessionId) &&
        this.isHostRendererFocused(dtHost)
      const wasFocused = this.isContentsFocused(dtView.webContents)
      if (dtHost && !dtHost.isDestroyed()) dtHost.contentView.removeChildView(dtView)
      if (!dtView.webContents.isDestroyed()) dtView.webContents.close()
      if (keepHostFocus || wasFocused) this.restoreHostFocus(this.visibleWindow(tab.sessionId))
    }
    this.closeDetachedDevToolsWindow(tab)
    if (wasOpen && !tab.shown) tab.lastShown = Date.now()
    if (wasOpen && notify) this.emitTab(tab)
    if (wasOpen && tab.view) this.scheduleIdleRelease()
  }

  private clearConsoleErrorFlush(tab: Tab): void {
    if (tab.consoleErrorFlushTimer !== null) {
      clearTimeout(tab.consoleErrorFlushTimer)
      tab.consoleErrorFlushTimer = null
    }
  }

  private recordConsoleError(tabId: string, entry: BrowserConsoleError): void {
    const tab = this.tabs.get(tabId)
    if (!tab) return
    const prevLength = tab.consoleErrors.length
    tab.consoleErrors = appendConsoleError(tab.consoleErrors, entry)
    if (tab.consoleErrors.length !== prevLength) this.emitTab(tab)
    if (tab.consoleErrorFlushTimer !== null) return
    tab.consoleErrorFlushTimer = setTimeout(() => {
      tab.consoleErrorFlushTimer = null
      const browser = this.browsers.get(tab.sessionId)
      if (browser && browser.strip.selected === tab.id) {
        this.emitConsoleErrorsForBrowser(browser)
      }
    }, CONSOLE_ERROR_FLUSH_MS)
  }

  private resetConsoleErrors(tab: Tab, notifyState = true): void {
    this.clearConsoleErrorFlush(tab)
    const hadErrors = tab.consoleErrors.length > 0
    tab.consoleErrors = []
    if (!hadErrors) return
    if (notifyState) this.emitTab(tab)
    const browser = this.browsers.get(tab.sessionId)
    if (browser && browser.strip.selected === tab.id) {
      this.emitConsoleErrorsForBrowser(browser)
    }
  }

  private emitConsoleErrorsForBrowser(browser: Browser): void {
    const selected = this.selectedTab(browser)
    this.deps.consoleErrors?.({
      sessionId: browser.sessionId,
      tabId: selected?.id ?? null,
      errors: selected ? [...selected.consoleErrors] : [],
    })
  }

  /** Back, forward and reload while the page has focus; the app keeps the rest. */
  private shortcut(tab: Tab, input: Input): boolean {
    const key = pageKey(input, process.platform)
    const history = tab.view?.webContents.navigationHistory
    if (key === 'back') {
      if (history?.canGoBack()) {
        this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
        history.goBack()
      }
      return true
    }
    if (key === 'forward') {
      if (history?.canGoForward()) {
        this.dismissPendingDialog(tab, { acceptBeforeUnload: true, emit: true })
        history.goForward()
      }
      return true
    }
    if (key === 'reload') {
      this.reloadTab(tab)
      return true
    }
    return false
  }

  /**
   * Whether a JS dialog on `tab` must be auto-handled immediately rather than waiting for
   * interactive user input in the browser pane: active agent control, automated navigation,
   * read-only Bot work sessions, tab teardown, or headless/hidden-window tabs.
   */
  private shouldAutoHandleDialog(tab: Tab): boolean {
    if (tab.closing) return true
    if (this.isReadOnly(tab.sessionId)) return true
    if (this.isAgentControlled(tab)) return true
    if (tab.pending !== null) return true
    const visible = this.visibleWindow(tab.sessionId)
    if (!visible) return true
    const hidden = this.liveHiddenWindow()
    if (hidden && tab.hostWindow === hidden) return true
    return false
  }

  /**
   * Dismisses a pending interactive dialog on `tab` and unblocks Chromium over CDP when needed
   * (e.g. tab close, navigation, debugger recovery, or an agent taking control of the tab).
   */
  private dismissPendingDialog(
    tab: Tab,
    options?: {
      acceptBeforeUnload?: boolean
      notifyAgent?: boolean
      emit?: boolean
      sendCdp?: boolean
    },
  ): void {
    const pending = tab.dialog
    if (!pending) return
    tab.dialog = null
    const accept =
      pending.type === 'alert' ||
      (pending.type === 'beforeunload' && options?.acceptBeforeUnload !== false)
    if (options?.sendCdp !== false) {
      const contents = this.contentsOf(tab)
      if (contents?.debugger.isAttached()) {
        void contents.debugger
          .sendCommand('Page.handleJavaScriptDialog', { accept })
          .catch(() => {})
      }
    }
    if (options?.notifyAgent) {
      this.deps.dialogOpened?.(tab.id, pending.type, accept)
    }
    if (options?.emit !== false) {
      this.emitTab(tab)
    }
  }

  /**
   * Routes a CDP `Page.javascriptDialogOpening` event either to immediate auto-handling (when an
   * agent or non-interactive flow owns the tab) or to an interactive non-blocking dialog in the
   * browser pane while the user browses manually.
   */
  private handleJavaScriptDialogOpening(
    tabId: string,
    debuggerSession: Electron.Debugger,
    params: Record<string, unknown>,
  ): void {
    const type = normalizeDialogType(params.type)
    const tab = this.tabs.get(tabId)
    if (!tab || this.shouldAutoHandleDialog(tab)) {
      const accepted = type === 'alert' || type === 'beforeunload'
      if (tab?.dialog) {
        tab.dialog = null
        this.emitTab(tab)
      }
      void debuggerSession
        .sendCommand('Page.handleJavaScriptDialog', { accept: accepted })
        .catch(() => {})
      this.deps.dialogOpened?.(tabId, type, accepted)
      return
    }
    if (tab.annotating || tab.annotateToken !== null) {
      tab.annotateOp += 1
      tab.annotating = false
      tab.annotateToken = null
      tab.annotateContextId = null
    }
    tab.dialog = {
      id: this.nextDialogId++,
      tabId,
      type,
      message: clampDialogText(params.message, BROWSER_DIALOG_LIMITS.message),
      defaultPrompt:
        type === 'prompt'
          ? clampDialogText(params.defaultPrompt, BROWSER_DIALOG_LIMITS.defaultPrompt)
          : '',
      url: normalizeDialogUrl(params.url, this.urlOf(tab)),
    }
    this.emitTab(tab)
    this.scheduleIdleRelease()
    // Move keyboard focus from the paused page back to the host window so the dialog bar can
    // receive Enter/Escape or prompt typing immediately without stealing OS focus from other apps.
    if (this.isShown(tab) && this.isHostWindowFocused(tab.hostWindow)) {
      liveContents(tab.hostWindow)?.focus()
    }
  }

  /**
   * Attaches CDP to watch page annotations, console errors, and JavaScript dialogs.
   * Agent-controlled or headless tabs auto-handle dialogs immediately so tool calls never hang;
   * manual browsing tabs present an interactive per-tab dialog in the browser pane.
   */
  private watchDialogs(tabId: string, contents: WebContents): void {
    const debuggerSession = contents.debugger
    try {
      if (!debuggerSession.isAttached()) debuggerSession.attach('1.3')
    } catch (error) {
      log.warn(`Could not watch a page's dialogs: ${(error as Error).message}`)
      return
    }
    // Electron's default `-run-dialog` listener opens a window-blocking OS modal for alert/confirm
    // and synchronously cancels prompt() with false before CDP can answer. Detaching it once CDP
    // is attached lets Page.handleJavaScriptDialog own alert, confirm, and prompt cleanly.
    if (typeof contents.removeAllListeners === 'function') {
      contents.removeAllListeners('-run-dialog')
    }
    contents.on('-cancel-dialogs' as never, () => {
      const tab = this.tabs.get(tabId)
      if (tab?.dialog) {
        this.dismissPendingDialog(tab, { acceptBeforeUnload: false, emit: true })
        this.scheduleIdleRelease()
      }
    })
    debuggerSession.on('message', (_event, method, params) => {
      if (method === 'Runtime.bindingCalled') {
        const record = params as { name?: unknown; payload?: unknown; executionContextId?: unknown }
        if (record.name === ANNOTATE_BINDING) {
          this.handleAnnotateBinding(tabId, record.payload, record.executionContextId)
        }
        return
      }
      if (
        method === 'Runtime.exceptionThrown' ||
        method === 'Runtime.consoleAPICalled' ||
        method === 'Log.entryAdded'
      ) {
        const tab = this.tabs.get(tabId)
        if (tab) {
          const parsed = parseCdpConsoleError(
            method,
            (params ?? {}) as Record<string, unknown>,
            tabId,
            () => `${tabId}:err:${++tab.consoleErrorSeq}`,
          )
          if (parsed) this.recordConsoleError(tabId, parsed)
        }
        return
      }
      if (method === 'Page.frameNavigated' || method === 'Page.frameRequestedNavigation') {
        this.navReplay.observeCdp(tabId, method, (params ?? {}) as Record<string, unknown>)
        return
      }
      if (method === 'Page.javascriptDialogClosed') {
        const tab = this.tabs.get(tabId)
        if (tab?.dialog) {
          tab.dialog = null
          this.emitTab(tab)
          this.scheduleIdleRelease()
        }
        return
      }
      if (method !== 'Page.javascriptDialogOpening') return
      this.handleJavaScriptDialogOpening(
        tabId,
        debuggerSession,
        (params ?? {}) as Record<string, unknown>,
      )
    })
    void debuggerSession.sendCommand('Page.enable').catch(() => {})
    void debuggerSession.sendCommand('Runtime.enable').catch(() => {})
    void debuggerSession.sendCommand('Log.enable').catch(() => {})
  }

  /** Whether `tab` can enter element annotation mode right now. */
  private canAnnotate(tab: Tab): boolean {
    const contents = this.contentsOf(tab)
    if (!contents || contents.isCrashed() || !contents.debugger.isAttached()) return false
    if (tab.loading || tab.dialog !== null) return false
    if (isBlockingBrowserNotice(tab.notice)) return false
    const committedUrl = contents.getURL()
    if (!committedUrl || committedUrl === 'about:blank' || !isAnnotatableBrowserUrl(committedUrl)) {
      return false
    }
    return !this.holdsInput(tab)
  }

  /** Exits annotation mode on `tab`, tearing down injected overlay DOM and listeners when live. */
  private async disableAnnotate(tab: Tab, teardown = true): Promise<void> {
    tab.annotateOp += 1
    const wasActive = tab.annotating || tab.annotateToken !== null
    const contextId = tab.annotateContextId
    tab.annotating = false
    tab.annotatingRegion = undefined
    tab.annotateToken = null
    tab.annotateContextId = null
    if (!wasActive) return
    // Emit immediately so renderer toolbar state updates synchronously while CDP teardown runs.
    this.emitTab(tab)
    if (teardown) {
      const contents = this.contentsOf(tab)
      if (contents?.debugger.isAttached()) {
        await contents.debugger
          .sendCommand('Runtime.evaluate', {
            expression: buildAnnotateTeardownScript(),
            ...(contextId !== null ? { contextId } : {}),
            returnByValue: true,
          })
          .catch(() => {})
      }
    }
  }

  /** Exits annotation mode on every tab of `browser`. */
  private disableBrowserAnnotate(browser: Browser, teardown = true): void {
    for (const tab of this.tabsOf(browser)) {
      if (tab.annotating || tab.annotateToken !== null) {
        void this.disableAnnotate(tab, teardown)
      }
    }
  }

  /** Processes a validated pick or exit message sent from the tab's isolated annotation world. */
  private handleAnnotateBinding(tabId: string, payload: unknown, contextId: unknown): void {
    const tab = this.tabs.get(tabId)
    if (!tab || !tab.annotating) return
    if (tab.annotateContextId !== null && contextId !== tab.annotateContextId) return
    const message = parseBindingMessage(payload, tab.annotateToken)
    if (!message) return
    if (message.type === 'exit') {
      void this.disableAnnotate(tab)
      return
    }
    if (message.type === 'region') {
      if (tab.annotatingRegion) void this.captureAnnotationRegion(tab, message.rect)
      return
    }
    if (tab.annotatingRegion) return
    const annotation = sanitizeAnnotatedPayload(
      message.element,
      this.urlOf(tab),
      tab.lastTitle,
      tab.id,
    )
    if (!annotation) return
    // The note editor lives in the trusted host renderer, not in the page.
    liveContents(tab.hostWindow ?? this.deps.window(tab.sessionId))?.focus()
    this.deps.annotated?.({ sessionId: tab.sessionId, tabId: tab.id, annotation })
  }

  private async captureAnnotationRegion(tab: Tab, rect: BrowserElementRect): Promise<void> {
    const contents = this.contentsOf(tab)
    const view = tab.view
    const sessionId = tab.sessionId
    const op = tab.annotateOp
    const contextId = tab.annotateContextId
    if (!contents || !view || contextId === null) return
    const url = contents.getURL()
    const isSameOverlay = () =>
      tab.sessionId === sessionId &&
      tab.annotateOp === op &&
      this.contentsOf(tab) === contents &&
      contents.getURL() === url
    const isCurrent = () => isSameOverlay() && this.isShown(tab) && this.canAnnotate(tab)
    if (!isCurrent()) return
    const { width, height } = view.getBounds()
    const bounds = annotationCaptureBounds(rect, { width, height })
    try {
      if (!bounds) return
      const image = await this.steady(tab.id, () => contents.capturePage(bounds), {
        timeoutMs: CAPTURE_TIMEOUT_MS,
      })
      if (!isCurrent() || image.isEmpty()) return
      const currentBounds = view.getBounds()
      if (width !== currentBounds.width || height !== currentBounds.height) return
      liveContents(tab.hostWindow ?? this.deps.window())?.focus()
      const bytes = image.toPNG({ scaleFactor: Math.max(1, ...image.getScaleFactors()) })
      this.deps.annotated?.({ sessionId, tabId: tab.id, url, bytes })
    } catch (error) {
      log.warn(`Could not capture a browser region: ${(error as Error).message}`)
    } finally {
      if (isSameOverlay()) {
        void contents.debugger
          .sendCommand('Runtime.evaluate', {
            expression: 'globalThis.__kettuRegionReady?.()',
            contextId,
          })
          .catch((error: unknown) =>
            log.warn(`Could not resume region annotation: ${String(error)}`),
          )
      }
    }
  }

  /**
   * The pane's address field, back, forward or reload, which act on the selected tab only while
   * the agent does not have it; then they nudge its pill instead. True when they may act.
   */
  paneControl(sessionId: string): boolean {
    if (this.isReadOnly(sessionId)) return false
    const tab = this.selected(sessionId)
    if (!tab || !this.holdsInput(tab)) return true
    this.held(tab, null)
    return false
  }

  /** Take over, Hand back, Done or Skip from the pane, the label or the thread. */
  controlRequest(
    sessionId: string,
    request: Extract<ControlOverlayRequest, { type: 'take-over' | 'hand-back' | 'answer' }>,
  ): void {
    if (this.isReadOnly(sessionId)) return
    this.deps.overlayRequest?.(sessionId, request)
  }

  /** The agent acted on its tab, at a point in its CSS pixels or on it as a whole. */
  acted(sessionId: string, at: ControlPoint | null, click: boolean): void {
    const tab = this.overlayTab ? this.tabs.get(this.overlayTab) : undefined
    if (!tab || tab.sessionId !== sessionId) return
    this.overlay.send({
      type: 'act',
      at: at && this.toOverlay(tab, at, this.drawnScale(tab)),
      click,
    })
  }

  /** The app's settings or themes changed: the overlay's page follows. */
  lookChanged(): void {
    this.overlay.lookChanged()
  }

  /** Whether the user's clicks and keys on a tab are held back now: only the agent's, in turn, or read-only Bot work sessions. */
  private holdsInput(tab: Tab): boolean {
    return !this.deps.isInjecting?.(tab.id) && this.agentHolds(tab)
  }

  /** Whether the page is the agent's now, or a read-only Bot work session's. */
  private agentHolds(tab: Tab): boolean {
    if (this.isReadOnly(tab.sessionId)) return true
    if (this.browsers.get(tab.sessionId)?.strip.agent !== tab.id) return false
    return this.deps.control?.(tab.sessionId).kind === 'agent'
  }

  /** A click or key of the user's was held back on the page itself: the overlay shows it. */
  private held(tab: Tab, at: ControlPoint | null): void {
    if (this.overlayTab === tab.id) this.overlay.send({ type: 'held', at })
  }

  /** 滚轮事件被底层页面兜底拦截时，按节流周期通知遮罩抖动胶囊提示。 */
  private heldWheel(tab: Tab): void {
    const now = Date.now()
    if (now - this.lastHeldWheelAt < HELD_WHEEL_THROTTLE_MS) return
    this.lastHeldWheelAt = now
    this.held(tab, null)
  }

  /** Escape on the page itself dismisses any open held-input bubble on its overlay. */
  private dismissBubble(tab: Tab): void {
    if (this.overlayTab === tab.id) this.overlay.dismissBubble()
  }

  /** An app shortcut typed in the page or its overlay goes to the window; true when it was one. */
  private appKey(sessionId: string, input: Input): boolean {
    const keyKind = pageKey(input, process.platform)
    if (keyKind === 'new-tab') {
      this.newTabFromKey(sessionId)
      return true
    }
    if (keyKind === 'find') {
      this.openFindFromKey(sessionId)
      return true
    }
    if (keyKind === 'devtools') {
      this.toggleDevTools(sessionId)
      return true
    }
    // The app's shortcuts still work while the page has focus, as in an artifact's frame.
    const shortcuts = this.deps.settings?.().shortcuts
    const key = forwardedKey(input, process.platform, shortcuts?.overrides, shortcuts?.captureArea)
    if (!key) return false
    const contents = liveContents(this.deps.window(sessionId))
    if (!contents) return true
    // Mod+L goes to the pane's address field, which needs the keyboard back from the page.
    if (key.key.toLowerCase() === 'l' && !key.shiftKey && !key.altKey) contents.focus()
    sendEvent(contents, 'app:shortcut', { ...key, browserSession: sessionId })
    return true
  }

  /**
   * A point in a page's CSS pixels, in its overlay's. `drawn` is the scale the page draws at for a
   * point on the page itself, and 1 for one an input event gives, which is in the view already.
   */
  private toOverlay(tab: Tab, at: ControlPoint, drawn: number): ControlPoint {
    const scale = (this.zoomOf(tab) * drawn) / this.overlayZoom()
    return { x: at.x * scale, y: at.y * scale }
  }

  private zoomOf(tab: Tab): number {
    return this.contentsOf(tab)?.getZoomFactor() || 1
  }

  private overlayZoom(): number {
    return this.deps.settings?.().appearance.zoom ?? 1
  }

  /** The browser the overlay is for: of those in view the one an agent uses, in front first. */
  private overlayBrowser(): Browser | undefined {
    const uses = (b: Browser) => (this.deps.control?.(b.sessionId) ?? IDLE_CONTROL).kind !== 'idle'
    const front = (b: Browser) => this.visibleWindow(b.sessionId)?.isFocused?.() === true
    const seen = [...this.browsers.values()].filter((b) => {
      const window = this.visibleWindow(b.sessionId)
      const covered = window !== null && this.htmlFullscreenWindows.has(window)
      return b.shown && !b.frozen && !b.pageFrameHidden && !covered
    })
    return seen.find((b) => uses(b) && front(b)) ?? seen.find(uses) ?? seen[0]
  }

  /** Where the overlay goes for a tab: beside the page, over the same box. */
  private overlayParent(tab: Tab): OverlayParent | null {
    const window = this.deps.window(tab.sessionId)
    const contents = this.contentsOf(tab)
    if (!tab.view || !contents || !window || window.isDestroyed()) return null
    const browser = this.browsers.get(tab.sessionId)
    if (!browser?.framed || browser.pageFrameHidden) return null
    const { x, y, width, height, radius } = this.boundsOf(tab)
    return {
      sessionId: tab.sessionId,
      contents,
      parent: window.contentView,
      bounds: { x, y, width, height },
      radius: radius / this.overlayZoom(),
    }
  }

  /**
   * Puts the overlay over the agent's tab while a turn uses it and the pane shows that tab, in
   * the layout its state needs, and takes it off once the turn ended and its leaving played. The
   * user's other tabs never get it.
   */
  private syncOverlay(): void {
    const browser = this.overlayBrowser()
    const agentId = browser?.strip.agent ?? null
    const shown =
      browser && agentId !== null && browser.strip.selected === agentId
        ? this.tabs.get(agentId)
        : undefined
    const at = shown ? this.overlayParent(shown) : null
    const control = shown ? (this.deps.control?.(shown.sessionId) ?? IDLE_CONTROL) : IDLE_CONTROL
    if (shown && at && control.kind !== 'idle') {
      if (this.overlayLeave) clearTimeout(this.overlayLeave)
      if (this.overlayDrop) clearTimeout(this.overlayDrop)
      this.overlayLeave = this.overlayDrop = null
      this.overlayTab = shown.id
      this.overlay.show(at, {
        control,
        agent: browser!.agent,
        scope: 'tab',
        layout: browser!.readOnly || control.kind === 'agent' ? 'full' : 'pill',
        radius: at.radius,
        ...(browser!.readOnly ? { readOnly: true } : {}),
      })
      return
    }
    if (this.overlay.sessionId === null) return
    // The tab it covered is still shown and its turn ended: the light and the pill leave first.
    if (shown && shown.id === this.overlayTab && at && !this.overlayLeave) {
      this.overlay.show(at, {
        control: IDLE_CONTROL,
        agent: browser!.agent,
        scope: 'tab',
        layout: 'full',
        radius: at.radius,
      })
      this.overlayLeave = setTimeout(() => {
        this.overlayLeave = null
        this.overlay.hide()
        this.overlayTab = null
        this.dropOverlayLater()
      }, OVERLAY_LEAVE_MS)
      return
    }
    if (shown && shown.id === this.overlayTab && this.overlayLeave) return
    if (this.overlayLeave) clearTimeout(this.overlayLeave)
    this.overlayLeave = null
    this.overlay.hide()
    this.overlayTab = null
    this.dropOverlayLater()
  }

  private dropOverlayLater(): void {
    if (this.overlayDrop) clearTimeout(this.overlayDrop)
    this.overlayDrop = setTimeout(() => {
      this.overlayDrop = null
      if (this.overlay.sessionId === null) this.overlay.destroy()
    }, OVERLAY_KEEP_MS)
  }

  private tabByContentsId(contentsId: number | undefined): Tab | null {
    if (contentsId === undefined) return null
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents.id === contentsId) return tab
    }
    return null
  }

  private downloadBlocked(contentsId: number): void {
    const tab = this.tabByContentsId(contentsId)
    if (!tab) return
    tab.notice = { kind: 'download-blocked' }
    this.emitTab(tab)
  }

  private isReusableBlankTab(browser: Browser, tab: Tab | null): tab is Tab {
    if (!tab) return false
    if (browser.strip.agent === tab.id || browser.strip.byOf(tab.id) === 'agent') return false
    return this.urlOf(tab) === null && !tab.loading && !tab.asking && !tab.released
  }

  private urlOf(tab: Tab): string | null {
    const contents = this.contentsOf(tab)
    const current = contents?.getURL()
    const url = current && current !== 'about:blank' ? current : tab.lastUrl
    return url && url !== 'about:blank' ? url : null
  }

  private emitTab(tab: Tab): void {
    const browser = this.browsers.get(tab.sessionId)
    if (browser?.strip.has(tab.id)) this.emit(browser)
  }

  private emitAll(): void {
    for (const browser of this.browsers.values()) this.emit(browser)
  }

  private emit(browser: Browser): void {
    for (const tab of this.tabsOf(browser)) this.syncPinch(tab)
    const tabs: BrowserTab[] = this.tabsOf(browser).map((tab) => ({
      id: tab.id,
      url: this.urlOf(tab),
      title: tab.lastTitle,
      loading: tab.loading,
      released: tab.released,
      opener: browser.strip.opener(tab.id),
      by: browser.strip.byOf(tab.id) ?? 'user',
      allowed: browser.strip.isAllowed(tab.id),
    }))
    const selected = this.selectedTab(browser)
    const contents = this.contentsOf(selected)
    const committedUrl = contents?.getURL() ?? ''
    const pageReady =
      Boolean(committedUrl) &&
      committedUrl !== 'about:blank' &&
      !committedUrl.startsWith('chrome-error://') &&
      !contents?.isCrashed()
    const selectedUrl = selected ? this.urlOf(selected) : null
    const selectedOrigin = selectedUrl ? httpsOriginOf(selectedUrl) : null
    const certException =
      selectedOrigin && selected?.notice?.kind !== 'cert-error'
        ? this.certExceptions.get(selectedOrigin)
        : null
    this.deps.send({
      sessionId: browser.sessionId,
      tabs,
      selected: browser.strip.selected,
      agentTab: browser.strip.agent,
      url: selectedUrl,
      page: contents !== null,
      pageReady,
      viewport: selected ? this.viewportOf(selected) : null,
      agentUsed: selected?.used ?? false,
      title: selected?.lastTitle ?? null,
      loading: selected?.loading ?? false,
      canGoBack: contents?.navigationHistory.canGoBack() ?? false,
      canGoForward: contents?.navigationHistory.canGoForward() ?? false,
      notice: selected?.notice ?? null,
      certException,
      control: this.deps.control?.(browser.sessionId) ?? IDLE_CONTROL,
      originRequest: this.origins.requestOf(browser.sessionId),
      dialog: selected?.dialog ?? null,
      annotating: selected?.annotating ?? false,
      ...(selected?.annotating && selected.annotatingRegion ? { annotatingRegion: true } : {}),
      devtoolsMode: selected?.devtoolsMode ?? 'closed',
      consoleErrorCount: selected?.consoleErrors.length ?? 0,
    })
  }

  /** Who uses a session's browser changed: sync desktop freeze state, emit, and update overlay. */
  controlChanged(sessionId: string): void {
    const browser = this.browsers.get(sessionId)
    if (browser) {
      for (const tab of this.tabsOf(browser)) {
        if ((tab.annotating || tab.annotateToken !== null) && this.holdsInput(tab)) {
          void this.disableAnnotate(tab)
        }
        if (tab.dialog && this.shouldAutoHandleDialog(tab)) {
          this.dismissPendingDialog(tab, {
            acceptBeforeUnload: true,
            notifyAgent: true,
            emit: false,
          })
        }
      }
      // Agent 结束对浏览器控制时，从此刻重新开始隐藏空闲计时，避免长回合结束后立刻被回收。
      if ((this.deps.control?.(sessionId) ?? IDLE_CONTROL).kind === 'idle') {
        // `setDriving` says so after the check below, or never when the turn changed browsers.
        browser.driving = false
        const agentTab = browser.strip.agent ? this.tabs.get(browser.strip.agent) : null
        if (agentTab && !agentTab.shown) agentTab.lastShown = Date.now()
      }
      this.syncThrottling(browser)
      this.syncDesktopFreeze(browser)
      this.emit(browser)
    }
    this.syncOverlay()
    this.scheduleIdleRelease()
  }
}
