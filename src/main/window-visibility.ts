/** Default grace window after window blur before clearing front visibility (avoids dual-monitor glancing). */
export const WINDOW_BLUR_GRACE_MS = 10_000
/** Sliding window for detecting rapid hide/show flicker storms (#13483). */
export const WINDOW_OSCILLATION_WINDOW_MS = 1_000
/** Number of visibility flips within the sliding window before coalescing bursts. */
export const WINDOW_OSCILLATION_MAX_FLIPS = 4
/** Settle delay once an oscillation storm is detected before emitting the final visibility state. */
export const WINDOW_OSCILLATION_SETTLE_MS = 250

/** 参与主窗口可见性追踪的最小窗口抽象，便于与 Electron BrowserWindow 解耦单测。 */
export interface TrackedWindow {
  isDestroyed(): boolean
  isVisible(): boolean
  isMinimized(): boolean
  isFocused?(): boolean
}

/** 主窗口可见性指令类型，与 `@shared/ipc` 中 `AppCommand` 对齐。 */
export type WindowVisibilityCommand = 'window-hidden' | 'window-shown'

export interface WindowVisibilityCommandDetail {
  /** True when the window is still visible on screen and only blurred past the grace window. */
  blurredOnly?: boolean
}

export interface WindowVisibilityDeps<W extends TrackedWindow> {
  /** 返回当前全部主窗口（排除托盘面板、浮层、离屏与 DevTools 等非主窗口）。 */
  getWindows(): readonly W[]
  /** 判断窗口是否正处于关闭隐藏（hideOnClose）态，含全屏退出过渡期。 */
  isHiddenOnClose(window: W): boolean
  /** 读取平台应用级隐藏状态（macOS 上对应 app.isHidden()，其他平台恒为 false）。 */
  isAppHidden(): boolean
  /** 向指定主窗口下发 window-hidden 或 window-shown 指令。 */
  sendCommand(
    window: W,
    command: WindowVisibilityCommand,
    detail?: WindowVisibilityCommandDetail,
  ): void
  /** 当窗口或应用级可见性发生变化时通知外部（例如同步流式节拍与设备可见态）。 */
  onVisibilityChanged?: () => void
  /** Optional override checking OS focus including attached child WebContentsViews. */
  isWindowFocused?(window: W): boolean
  /** Delay in milliseconds after blur before treating the window as away from front. */
  blurGraceMs?: number
  /** Invoked once when rapid hide/show oscillation triggers burst damping for `window`. */
  onOscillationDetected?(window: W): void
  /** Clock override for deterministic tests (defaults to `Date.now`). */
  now?: () => number
}

/** 仅用于挂载应用级可见性事件的最小 Electron app 抽象。 */
export interface AppVisibilitySource {
  isHidden?(): boolean
  on(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}

/** 仅用于挂载 macOS AppKit 本地通知的最小 systemPreferences 抽象。 */
export interface MacLocalNotificationSource {
  subscribeLocalNotification?(event: string | null, callback: () => void): number
  unsubscribeLocalNotification?(id: number): void
}

export const MAC_APP_DID_HIDE_NOTIFICATION = 'NSApplicationDidHideNotification'
export const MAC_APP_DID_UNHIDE_NOTIFICATION = 'NSApplicationDidUnhideNotification'

/**
 * 统一维护主窗口的隐藏/恢复状态并向对应渲染进程发送 `window-hidden` / `window-shown`：
 * - 覆盖红叉/`⌘+W` 关闭隐藏、窗口 `hide`/`minimize`/`show`/`restore` 及 macOS `⌘+H` 应用级隐藏；
 * - 按单窗口记录最近下发态，严格去重避免重复抖动；
 * - 提供多窗口聚合可见性判断，防止单窗隐藏误判全局无可见主窗口。
 */
export class WindowVisibilityTracker<W extends TrackedWindow> {
  /** 每个主窗口最近一次下发给渲染进程的隐藏态；未记录时与渲染进程初始值 false 一致。 */
  private readonly lastSentHidden = new WeakMap<W, boolean>()
  /** Tracks whether the last sent window-hidden represented an actual surface hide (not blur-only). */
  private readonly lastSentSurfaceHidden = new WeakMap<W, boolean>()
  /** 标记尚未完成首次展示的启动中窗口，避免 ready-to-show 前 did-finish-load 产生启动抖动。 */
  private readonly awaitingFirstShow = new WeakSet<W>()
  /** Windows that remained blurred past the grace window and should not suppress unread. */
  private readonly blurredAway = new WeakSet<W>()
  /** Pending blur grace timers keyed by window so focus or close cancels them promptly. */
  private readonly blurTimers = new Map<W, ReturnType<typeof setTimeout>>()
  /** Guards against synchronous re-entrant hide/show recursion on a single window (#13483). */
  private readonly syncingWindows = new WeakSet<W>()
  /** Marks a window needing one trailing sync pass after a re-entrant call unwinds. */
  private readonly pendingResync = new WeakSet<W>()
  /** Recent visibility flip timestamps per window for oscillation detection. */
  private readonly flipTimestamps = new WeakMap<W, number[]>()
  /** Coalesced settle timers active while a window is oscillating rapidly. */
  private readonly oscillationTimers = new Map<W, ReturnType<typeof setTimeout>>()
  /** Tracks windows currently in an oscillation burst so warnings log once per burst. */
  private readonly oscillating = new WeakSet<W>()
  /** macOS 应用级隐藏状态缓存：由显式隐藏/恢复通知驱动，并结合系统 isAppHidden() 实时校准。 */
  private appHidden = false

  constructor(private readonly deps: WindowVisibilityDeps<W>) {}

  /** 当前应用是否处于整体隐藏态（例如 macOS ⌘+H 或「隐藏其他」）。 */
  isAppHidden(): boolean {
    return this.appHidden || this.deps.isAppHidden()
  }

  /** True when the window itself is not visible on screen (excluding blur-only grace). */
  isWindowSurfaceHidden(
    window: W,
    options?: { appHidden?: boolean; forceHidden?: boolean },
  ): boolean {
    if (window.isDestroyed()) return true
    if (options?.forceHidden) return true
    const appHidden = options?.appHidden ?? this.isAppHidden()
    return (
      appHidden || this.deps.isHiddenOnClose(window) || !window.isVisible() || window.isMinimized()
    )
  }

  /** 判断单个主窗口当前是否不可见（应用隐藏、关闭隐藏、窗口隐藏或最小化均视为隐藏）。 */
  isWindowHidden(window: W, options?: { appHidden?: boolean; forceHidden?: boolean }): boolean {
    return this.isWindowSurfaceHidden(window, options) || this.blurredAway.has(window)
  }

  /** 聚合判断是否存在至少一个可见主窗口，用于多窗口全局可见性判定。 */
  hasVisibleWindow(appHidden = this.isAppHidden()): boolean {
    return this.deps.getWindows().some((window) => !this.isWindowHidden(window, { appHidden }))
  }

  /** 注册新建主窗口；非静默隐藏启动需等待 ready-to-show 完成首次展示后再参与初始同步。 */
  registerWindow(window: W, options?: { awaitingFirstShow?: boolean }): void {
    if (options?.awaitingFirstShow) this.awaitingFirstShow.add(window)
    else this.awaitingFirstShow.delete(window)
  }

  /** 页面加载或崩溃重载完成后按实时可见态同步一次（新页面初始 windowHidden 为 false）。 */
  onWindowLoaded(window: W): void {
    if (window.isDestroyed() || this.awaitingFirstShow.has(window)) return
    this.lastSentHidden.set(window, false)
    this.lastSentSurfaceHidden.set(window, false)
    this.syncWindow(window)
    if (!this.isWindowHidden(window) && this.hasWindowFocus(window) === false) {
      this.scheduleBlurGrace(window)
    }
  }

  /** 主窗口触发 hide 事件。 */
  onWindowHide(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    this.syncWindow(window, { forceHidden: true })
    this.deps.onVisibilityChanged?.()
  }

  /** 主窗口触发 minimize 事件。 */
  onWindowMinimize(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    this.syncWindow(window, { forceHidden: true })
    this.deps.onVisibilityChanged?.()
  }

  /** 主窗口进入关闭隐藏（hideOnClose），全屏退出过渡期间即可立即同步隐藏态。 */
  onWindowHideOnClose(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    this.syncWindow(window, { forceHidden: true })
    this.deps.onVisibilityChanged?.()
  }

  /** 主窗口触发 show 事件。 */
  onWindowShow(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    if (this.reconcileAppUnhiddenOnWindowWake()) this.syncAllWindows(false)
    else this.syncWindow(window)
    this.deps.onVisibilityChanged?.()
  }

  /** 主窗口触发 restore 事件。 */
  onWindowRestore(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    if (this.reconcileAppUnhiddenOnWindowWake()) this.syncAllWindows(false)
    else this.syncWindow(window)
    this.deps.onVisibilityChanged?.()
  }

  /**
   * Starts the blur grace timer when a visible window loses focus (e.g. Cmd+Tab to another app).
   * If focus does not return before the grace period expires, marks the window hidden so turns
   * finishing while away are flagged unread.
   */
  onWindowBlur(window: W): void {
    if (window.isDestroyed() || this.awaitingFirstShow.has(window)) return
    if (this.hasWindowFocus(window) === true) {
      this.clearBlurState(window)
      return
    }
    if (this.isWindowHidden(window)) {
      this.clearBlurTimer(window)
      return
    }
    this.scheduleBlurGrace(window)
  }

  /** Child WebContentsView (built-in browser or docked DevTools) gained focus inside `window`. */
  onChildViewFocus(window: W): void {
    this.onWindowFocus(window)
  }

  /** Child WebContentsView lost focus; starts blur grace only if `window` no longer holds focus. */
  onChildViewBlur(window: W): void {
    this.onWindowBlur(window)
  }

  /** 主窗口获得焦点：兜底恢复因平台事件遗漏或失焦超时而进入的隐藏态。 */
  onWindowFocus(window: W): void {
    this.awaitingFirstShow.delete(window)
    const wasBlurredAway = this.blurredAway.has(window)
    this.clearBlurState(window)
    if (this.reconcileAppUnhiddenOnWindowWake()) {
      this.syncAllWindows(false)
      this.deps.onVisibilityChanged?.()
    } else {
      this.syncWindow(window)
      if (wasBlurredAway) this.deps.onVisibilityChanged?.()
    }
  }

  /** 主窗口关闭销毁后清理追踪状态并刷新全局聚合结果。 */
  onWindowClosed(window: W): void {
    this.awaitingFirstShow.delete(window)
    this.clearBlurState(window)
    this.clearOscillationState(window)
    this.lastSentHidden.delete(window)
    this.lastSentSurfaceHidden.delete(window)
    this.deps.onVisibilityChanged?.()
  }

  /** macOS 应用级隐藏（⌘+H / app.hide() / Hide Others）。 */
  onAppHide(): void {
    this.appHidden = true
    this.clearAllBlurTimers()
    this.syncAllWindows(true)
    this.deps.onVisibilityChanged?.()
  }

  /** macOS 应用级恢复显示（Show All / 切回应用 / app.show()）。 */
  onAppShow(): void {
    this.appHidden = false
    for (const window of this.deps.getWindows()) {
      if (this.hasWindowFocus(window) === true) this.clearBlurState(window)
    }
    this.syncAllWindows(false)
    this.deps.onVisibilityChanged?.()
  }

  /** macOS 应用失焦（did-resign-active）：仅系统确认应用已隐藏时置位，普通切窗不误判。 */
  onAppResignActive(): void {
    if (this.deps.isAppHidden()) {
      this.appHidden = true
      this.clearAllBlurTimers()
    }
    this.syncAllWindows()
    this.deps.onVisibilityChanged?.()
  }

  /** macOS 应用激活（did-become-active）：以系统实时隐藏态校准并恢复可见主窗口。 */
  onAppBecomeActive(): void {
    this.appHidden = this.deps.isAppHidden()
    for (const window of this.deps.getWindows()) {
      if (this.hasWindowFocus(window) === true) this.clearBlurState(window)
    }
    this.syncAllWindows()
    this.deps.onVisibilityChanged?.()
  }

  /** 同步全部主窗口的隐藏态，按单窗口去重发送。 */
  syncAllWindows(appHidden = this.isAppHidden()): void {
    for (const window of this.deps.getWindows()) {
      if (this.awaitingFirstShow.has(window)) continue
      this.syncWindow(window, { appHidden })
    }
  }

  /** Synchronizes one window's visibility state, deduplicating flips, guarding re-entrancy, and damping rapid flicker. */
  syncWindow(window: W, options?: { appHidden?: boolean; forceHidden?: boolean }): void {
    if (window.isDestroyed()) return
    if (this.syncingWindows.has(window)) {
      this.pendingResync.add(window)
      return
    }
    this.syncingWindows.add(window)
    try {
      this.applySync(window, options, false)
      // If a synchronous listener triggered another visibility change, run at most one trailing
      // settle pass to avoid infinite hide/show recursion.
      if (this.pendingResync.delete(window) && !window.isDestroyed()) {
        this.applySync(window, undefined, false)
      }
      this.pendingResync.delete(window)
    } finally {
      this.syncingWindows.delete(window)
    }
  }

  private applySync(
    window: W,
    options: { appHidden?: boolean; forceHidden?: boolean } | undefined,
    fromSettleTimer: boolean,
  ): void {
    if (window.isDestroyed()) return
    const surfaceHidden = this.isWindowSurfaceHidden(window, options)
    const nextHidden = surfaceHidden || this.blurredAway.has(window)
    const prevHidden = this.lastSentHidden.get(window) ?? false
    const prevSurfaceHidden = this.lastSentSurfaceHidden.get(window) ?? false
    if (nextHidden === prevHidden && (!nextHidden || surfaceHidden === prevSurfaceHidden)) {
      if (fromSettleTimer) {
        this.oscillating.delete(window)
        this.flipTimestamps.delete(window)
      }
      return
    }
    if (!fromSettleTimer && nextHidden !== prevHidden && this.shouldDampOscillation(window)) {
      this.scheduleOscillationSettle(window)
      return
    }
    if (fromSettleTimer) {
      this.oscillating.delete(window)
      this.flipTimestamps.delete(window)
    } else if (nextHidden !== prevHidden) {
      this.recordFlip(window)
    }
    this.lastSentHidden.set(window, nextHidden)
    this.lastSentSurfaceHidden.set(window, nextHidden ? surfaceHidden : false)
    if (nextHidden) {
      this.deps.sendCommand(
        window,
        'window-hidden',
        surfaceHidden ? undefined : { blurredOnly: true },
      )
    } else {
      this.deps.sendCommand(window, 'window-shown')
    }
  }

  /** Resets cached app-hidden state and clears pending blur grace and oscillation settle timers. */
  resetAppHidden(): void {
    this.appHidden = false
    this.dispose()
  }

  /** Clears all pending blur grace and oscillation settle timers. */
  dispose(): void {
    this.clearAllBlurTimers()
    for (const timer of this.oscillationTimers.values()) clearTimeout(timer)
    this.oscillationTimers.clear()
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private recentFlips(window: W, at: number): number[] {
    const existing = this.flipTimestamps.get(window)
    if (!existing) return []
    const recent = existing.filter((ts) => at - ts < WINDOW_OSCILLATION_WINDOW_MS)
    if (recent.length > 0) this.flipTimestamps.set(window, recent)
    else this.flipTimestamps.delete(window)
    return recent
  }

  private recordFlip(window: W): void {
    const at = this.now()
    const recent = this.recentFlips(window, at)
    recent.push(at)
    this.flipTimestamps.set(window, recent)
  }

  private shouldDampOscillation(window: W): boolean {
    const at = this.now()
    if (this.oscillationTimers.has(window)) return true
    const recent = this.recentFlips(window, at)
    if (recent.length < WINDOW_OSCILLATION_MAX_FLIPS) return false
    if (!this.oscillating.has(window)) {
      this.oscillating.add(window)
      this.deps.onOscillationDetected?.(window)
    }
    return true
  }

  private scheduleOscillationSettle(window: W): void {
    const existing = this.oscillationTimers.get(window)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.oscillationTimers.delete(window)
      if (window.isDestroyed()) return
      this.applySync(window, undefined, true)
      this.deps.onVisibilityChanged?.()
    }, WINDOW_OSCILLATION_SETTLE_MS)
    timer.unref?.()
    this.oscillationTimers.set(window, timer)
  }

  private clearOscillationState(window: W): void {
    const timer = this.oscillationTimers.get(window)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.oscillationTimers.delete(window)
    }
    this.oscillating.delete(window)
    this.flipTimestamps.delete(window)
    this.pendingResync.delete(window)
  }

  private scheduleBlurGrace(window: W): void {
    if (this.blurTimers.has(window) || this.blurredAway.has(window)) return
    const graceMs = this.deps.blurGraceMs ?? WINDOW_BLUR_GRACE_MS
    if (graceMs <= 0) {
      this.markBlurredAway(window)
      return
    }
    const timer = setTimeout(() => {
      this.blurTimers.delete(window)
      if (window.isDestroyed() || this.hasWindowFocus(window) === true) return
      this.markBlurredAway(window)
    }, graceMs)
    timer.unref?.()
    this.blurTimers.set(window, timer)
  }

  private markBlurredAway(window: W): void {
    if (window.isDestroyed()) return
    this.blurredAway.add(window)
    this.syncWindow(window)
    this.deps.onVisibilityChanged?.()
  }

  private hasWindowFocus(window: W): boolean | undefined {
    if (this.deps.isWindowFocused) return this.deps.isWindowFocused(window)
    return window.isFocused?.()
  }

  private clearBlurTimer(window: W): void {
    const timer = this.blurTimers.get(window)
    if (timer === undefined) return
    clearTimeout(timer)
    this.blurTimers.delete(window)
  }

  private clearBlurState(window: W): void {
    this.clearBlurTimer(window)
    this.blurredAway.delete(window)
  }

  private clearAllBlurTimers(): void {
    for (const timer of this.blurTimers.values()) clearTimeout(timer)
    this.blurTimers.clear()
  }

  /** 窗口主动唤醒时若系统已不再处于应用隐藏态，自愈清除残留的 appHidden 缓存。 */
  private reconcileAppUnhiddenOnWindowWake(): boolean {
    if (this.appHidden && !this.deps.isAppHidden()) {
      this.appHidden = false
      return true
    }
    return false
  }
}

export interface AttachAppVisibilityOptions<W extends TrackedWindow> {
  platform: NodeJS.Platform
  app: AppVisibilitySource
  systemPreferences?: MacLocalNotificationSource
  tracker: WindowVisibilityTracker<W>
}

/**
 * 在 macOS 上挂载应用级隐藏/恢复事件监听，并返回取消监听的清理函数。
 * 同时订阅 AppKit 本地通知与 Electron app 事件，覆盖 ⌘+H、后台「隐藏其他」与「显示全部」。
 */
export function attachAppVisibilityListeners<W extends TrackedWindow>({
  platform,
  app,
  systemPreferences,
  tracker,
}: AttachAppVisibilityOptions<W>): () => void {
  if (platform !== 'darwin') return () => {}

  const onResignActive = (): void => tracker.onAppResignActive()
  const onBecomeActive = (): void => tracker.onAppBecomeActive()
  const onAppHide = (): void => tracker.onAppHide()
  const onAppShow = (): void => tracker.onAppShow()

  app.on('did-resign-active', onResignActive)
  app.on('did-become-active', onBecomeActive)
  app.on('hide', onAppHide)
  app.on('show', onAppShow)

  const localSubscriptionIds: number[] = []
  if (typeof systemPreferences?.subscribeLocalNotification === 'function') {
    localSubscriptionIds.push(
      systemPreferences.subscribeLocalNotification(MAC_APP_DID_HIDE_NOTIFICATION, onAppHide),
      systemPreferences.subscribeLocalNotification(MAC_APP_DID_UNHIDE_NOTIFICATION, onAppShow),
    )
  }

  return () => {
    app.off('did-resign-active', onResignActive)
    app.off('did-become-active', onBecomeActive)
    app.off('hide', onAppHide)
    app.off('show', onAppShow)
    if (typeof systemPreferences?.unsubscribeLocalNotification === 'function') {
      for (const id of localSubscriptionIds) {
        systemPreferences.unsubscribeLocalNotification(id)
      }
    }
  }
}
