// What main knows of each tab of a session's browser and of each pane that shows them: a session's,
// and one for every tab in a window of its own.

import type { BrowserWindow, WebContentsView } from 'electron'
import type {
  BrowserBounds,
  BrowserCertError,
  BrowserConsoleError,
  BrowserDevToolsMode,
  BrowserJavaScriptDialog,
  BrowserNotice,
  PageSize,
} from '@shared/browser'
import type { ControlAgent } from '@shared/control'
import type { TabStrip } from './tabs'

/** The size a page renders at, off screen, until the pane reports its frame. */
export const DEFAULT_BOUNDS: BrowserBounds = { x: 0, y: 0, width: 1280, height: 800, radius: 0 }

/** A navigation that ended, or the Chromium error that stopped it. */
export type NavigateResult =
  | { ok: true; url: string; title: string | null }
  // `not_allowed`: the user refused a new origin, or did not answer in time.
  // `unavailable`: no live desktop window is open to host the built-in browser.
  | { ok: false; error: string; code?: 'not_allowed' | 'unavailable' }

/**
 * The viewport mode chosen for a tab: native pane fill (`fit`), responsive desktop (`desktop`),
 * fixed-width adaptive-height custom viewport (`custom`), or a fixed-aspect mobile device preset (`fixed`).
 */
export type TabSizeChoice =
  | { kind: 'fit' }
  | { kind: 'desktop' }
  | { kind: 'custom'; size: PageSize }
  | { kind: 'fixed'; size: PageSize }

export interface Tab {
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

let nextTab = 1

/** A tab without a page yet, which the agent or the user opened. */
export function newTab(sessionId: string, byAgent: boolean): Tab {
  return {
    id: `t${nextTab++}`,
    sessionId: sessionId,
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
    used: byAgent,
    choice: byAgent ? { kind: 'desktop' } : { kind: 'fit' },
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
}

/**
 * One pane that shows pages: a session's, which shows the selected one of its tabs, or that of a
 * tab in a window of its own, which shows that tab alone.
 */
export interface Browser {
  sessionId: string
  /** The one tab it shows, in a window of its own; null for the session's pane. */
  own: string | null
  /** The session's tabs, which all its panes share. */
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

export function newPane(sessionId: string, strip: TabStrip, own: string | null): Browser {
  return {
    sessionId,
    own,
    strip,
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
}

// Between a session and the tab in a window of its own: no id has one.
export const PANE_MARK = '\u0000'

/**
 * Names the pane a call is about: the session's, or that of the tab whose own window it came from.
 * What takes a session takes this name as well, and then acts on that one tab.
 */
export function browserPaneKey(sessionId: string, tabId: string | null): string {
  return tabId === null ? sessionId : sessionId + PANE_MARK + tabId
}
