// 页面接管遮罩层：叠放在被控网页 WebContentsView 之上的透明独立视图。
// Agent 接管期间覆盖整个网页区域，彻底拦截用户的点击、滚动、触控与按键输入，防止误操作干扰 Agent；
// 用户接管后仅收缩至胶囊区域，放行底层页面交互。该视图仅通过专属通道与主进程通信。

import { join } from 'node:path'
import { View, WebContentsView, type BrowserWindow, type Input, type Rectangle } from 'electron'
import {
  OVERLAY_CHANNELS,
  OVERLAY_PILL_BOTTOM,
  OVERLAY_PILL_ROOM,
  parseOverlayRequest,
  type ControlOverlayEvent,
  type ControlOverlayRequest,
  type ControlOverlayState,
  type PillPlace,
} from '@shared/control'
import type { SettingsFile } from '@shared/settings'
import type { ThemesState } from '@shared/themes'
import { createLogger } from '../log'
import { overlayEntry } from '../renderer'
import { markOverlay } from '../window'
import {
  isWindowFocusActive,
  notifyWindowChildBlur,
  notifyWindowChildFocus,
  WINDOW_BLUR_SETTLE_MS,
} from '../window-focus'

const log = createLogger('browser')

/** The pill's box before its page reports it. */
const PILL_DEFAULT = { width: 360, height: 60 }

/** How long a still may take to get on screen before the capture it is for goes on without it. */
const STILL_SHOWN_MS = 400

/** Whether a point in the window's contentView space lies outside the overlay rectangle. */
export function isOutsideBounds(point: { x: number; y: number }, bounds: Rectangle): boolean {
  return (
    point.x < bounds.x ||
    point.x >= bounds.x + bounds.width ||
    point.y < bounds.y ||
    point.y >= bounds.y + bounds.height
  )
}

export interface PageOverlayDeps {
  window(): BrowserWindow | null
  /** The system's language, which the page reads as the window's does. */
  systemLocale: string
  settings(): SettingsFile
  themes(): ThemesState
  /** The app's zoom, which the overlay's page takes as the window's does. */
  zoom(): number
  /** The overlay's page asked for something on the page it covers. */
  request(sessionId: string, request: ControlOverlayRequest): void
  /** A key typed in the overlay; true when it was the app's and went to the window. */
  key(sessionId: string, input: Input): boolean
}

/** The page the overlay sits over, and the view both are added to. */
export interface OverlayParent {
  sessionId: string
  /** The page's own contents. */
  contents: Electron.WebContents
  /** The view it is added to, after the page so it stacks above. */
  parent: View
  /** The page's box in `parent`'s coordinates. */
  bounds: Rectangle
  /** The page's corner radius, in the overlay's CSS pixels. */
  radius: number
}

export class PageOverlay {
  private view: WebContentsView | null = null
  private ready = false
  private queued: ControlOverlayEvent[] = []
  private at: OverlayParent | null = null
  private state: ControlOverlayState | null = null
  private pill = PILL_DEFAULT
  private pillAt: PillPlace | null = null
  private stills = 0
  /** The still its page draws now, and who waits to hear that it is on screen. */
  private still: { id: number; shown: ((shown: boolean) => void) | null } | null = null
  /** Host window currently watched for outside clicks, Escape, focus and blur while the overlay is mounted. */
  private hostWindow: BrowserWindow | null = null
  private unbindHost: (() => void) | null = null
  /** Last resolved OS focus state of the host window sent to the overlay page. */
  private hostFocused = true
  /** Whether the page is resized by a drag, kept while no overlay shows: a turn may start in one. */
  private resizing = false
  /** Short settle timer absorbing transient focus handoffs between host window and child views. */
  private hostBlurTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: PageOverlayDeps) {}

  /** The session whose page it covers now, or null while it covers none. */
  get sessionId(): string | null {
    return this.at?.sessionId ?? null
  }

  /** Covers `at`'s page with `state`, making the overlay's view the first time. */
  show(at: OverlayParent, look: Omit<ControlOverlayState, 'width' | 'resizing'>): void {
    const hostWindow = this.deps.window()
    const keepHostFocus = this.isHostRendererFocused(hostWindow)
    const view = this.view ?? this.create()
    this.hostFocused = this.resolveHostFocused(hostWindow)
    const state: ControlOverlayState = {
      ...look,
      width: this.widthOf(at),
      hostFocused: this.hostFocused,
      resizing: this.resizing,
    }
    // A page made again sits above it, so it is added again over the new one.
    const moved = this.at?.parent !== at.parent || this.at?.contents !== at.contents
    if (moved) {
      if (this.at && this.at.parent !== at.parent) this.at.parent.removeChildView(view)
      at.parent.addChildView(view)
    }
    const covered = this.state?.layout === 'full'
    // A still is of the page it was taken of, while the overlay covers all of it.
    if (moved || state.layout !== 'full') this.dropStill()
    this.at = at
    this.state = state
    this.place()
    this.syncHostWatch()
    this.send({ type: 'state', state })
    // The keys a focused page would take go to the overlay, which holds them back.
    if (state.layout === 'full' && !covered && at.contents.isFocused()) {
      view.webContents.focus()
    } else if (keepHostFocus) {
      this.restoreHostFocus(hostWindow)
    }
  }

  /** The page moved or resized under it. */
  move(at: OverlayParent): void {
    if (this.at?.contents !== at.contents || this.at.parent !== at.parent) return
    this.at = at
    this.place()
    const width = this.widthOf(at)
    if (this.state && this.state.width !== width) {
      this.state = { ...this.state, width }
      this.send({ type: 'state', state: this.state })
    }
  }

  /** A drag that resizes the page started or ended: its light is simple meanwhile. */
  setResizing(resizing: boolean): void {
    if (this.resizing === resizing) return
    this.resizing = resizing
    if (!this.state) return
    this.state = { ...this.state, resizing }
    this.send({ type: 'state', state: this.state })
  }

  /** Whether it covers all of `contents`' page now, so what it draws hides the page. */
  covers(contents: Electron.WebContents): boolean {
    return this.ready && this.at?.contents === contents && this.state?.layout === 'full'
  }

  /**
   * Draws a still of the page over all of it, and settles once it is on screen: true, or false
   * when it did not get there in time or was taken off first.
   */
  showStill(image: string): Promise<boolean> {
    this.dropStill()
    const id = ++this.stills
    return new Promise((resolve) => {
      const timer = setTimeout(() => shown(false), STILL_SHOWN_MS)
      const shown = (on: boolean): void => {
        clearTimeout(timer)
        if (this.still?.id === id) this.still.shown = null
        resolve(on)
      }
      this.still = { id, shown }
      this.send({ type: 'still', id, image })
    })
  }

  /** Takes the still off, so the page shows again. */
  dropStill(): void {
    const still = this.still
    if (!still) return
    this.still = null
    still.shown?.(false)
    this.send({ type: 'still', id: still.id, image: null })
  }

  /** Takes the overlay off the page; it may be shown again. */
  hide(): void {
    this.clearHostWatch()
    if (!this.view || !this.at) return
    const hostWindow = this.deps.window()
    const keepHostFocus = this.isHostRendererFocused(hostWindow)
    const wasFocused =
      !this.view.webContents.isDestroyed() &&
      typeof this.view.webContents.isFocused === 'function' &&
      this.view.webContents.isFocused()
    this.dropStill()
    this.at.parent.removeChildView(this.view)
    this.at = null
    this.state = null
    if (keepHostFocus || wasFocused) this.restoreHostFocus(hostWindow)
  }

  /** Dismisses any visible held-input bubble in the overlay. */
  dismissBubble(): void {
    if (this.state?.layout !== 'full' || this.state.control.kind !== 'agent') return
    this.send({ type: 'dismiss' })
  }

  send(event: ControlOverlayEvent): void {
    if (!this.view) return
    if (!this.ready) {
      // Only the latest state or focus update matters before the page can take it.
      if (event.type === 'state' || event.type === 'focus') {
        this.queued = this.queued.filter((e) => e.type !== event.type)
      }
      this.queued.push(event)
      return
    }
    const contents = this.view.webContents
    if (!contents.isDestroyed()) contents.send(OVERLAY_CHANNELS.event, event)
  }

  /** The settings or the themes changed: the overlay's page follows, as the window does. */
  lookChanged(): void {
    const contents = this.view?.webContents
    if (!contents || contents.isDestroyed()) return
    contents.send(OVERLAY_CHANNELS.settingsChanged, this.deps.settings())
    contents.send(OVERLAY_CHANNELS.themesChanged, this.deps.themes())
    contents.setZoomFactor(this.deps.zoom())
  }

  /** Whether `contents` is the overlay's page. */
  owns(contents: Electron.WebContents): boolean {
    return this.view?.webContents === contents
  }

  destroy(): void {
    const view = this.view
    if (!view) return
    this.hide()
    this.view = null
    this.ready = false
    this.queued = []
    this.still?.shown?.(false)
    this.still = null
    if (!view.webContents.isDestroyed()) view.webContents.close()
  }

  private create(): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/overlay.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        focusOnNavigation: false,
        additionalArguments: [`--kettu-system-locale=${this.deps.systemLocale}`],
      },
    })
    view.setBackgroundColor('#00000000')
    markOverlay(view.webContents)
    this.view = view
    this.ready = false
    const contents = view.webContents
    // 禁止对透明遮罩层本身触发触控板双指捏合缩放，避免遮罩偏移或错位。
    const disableVisualZoom = (): void => {
      if (typeof contents.setVisualZoomLevelLimits === 'function') {
        void contents.setVisualZoomLevelLimits(1, 1).catch(() => {})
      }
    }
    disableVisualZoom()
    contents.on('did-navigate', () => {
      contents.setZoomFactor(this.deps.zoom())
      disableVisualZoom()
    })
    contents.on('will-navigate', (event) => event.preventDefault())
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('render-process-gone', (_event, details) => {
      log.warn(`The page overlay's renderer is gone: ${details.reason}`)
      if (this.view === view) this.destroy()
    })
    contents.on('before-input-event', (event, input) => {
      const sessionId = this.at?.sessionId
      if (sessionId && this.deps.key(sessionId, input)) event.preventDefault()
    })
    contents.on('blur', () => {
      this.dismissBubble()
      notifyWindowChildBlur(this.hostWindow)
      this.scheduleHostFocusCheck()
    })
    contents.on('focus', () => {
      notifyWindowChildFocus(this.hostWindow)
      this.setHostFocused(true)
      if (this.at) return
      this.restoreHostFocus(this.deps.window())
    })
    const ownFrame = (frame: Electron.WebFrameMain | null): boolean =>
      frame !== null && frame === contents.mainFrame && frame.url === overlayEntry().url
    contents.ipc.handle(OVERLAY_CHANNELS.settings, (event) => {
      if (!ownFrame(event.senderFrame)) throw new Error('Not the overlay')
      return this.deps.settings()
    })
    contents.ipc.handle(OVERLAY_CHANNELS.themes, (event) => {
      if (!ownFrame(event.senderFrame)) throw new Error('Not the overlay')
      return this.deps.themes()
    })
    contents.ipc.on(OVERLAY_CHANNELS.request, (event, value: unknown) => {
      if (!ownFrame(event.senderFrame)) return
      const request = parseOverlayRequest(value)
      if (!request) {
        log.warn('Ignored a malformed request from the page overlay')
        return
      }
      if (request.type === 'ready') {
        this.ready = true
        const queued = this.queued
        this.queued = []
        for (const item of queued) this.send(item)
        return
      }
      if (request.type === 'pill') {
        this.pill = { width: request.width, height: request.height }
        this.pillAt = request.at ?? null
        this.place()
        return
      }
      if (request.type === 'still-shown') {
        if (this.still?.id === request.id) this.still.shown?.(true)
        return
      }
      const sessionId = this.at?.sessionId
      if (sessionId) this.deps.request(sessionId, request)
    })
    const entry = overlayEntry()
    const load =
      entry.kind === 'dev-server' ? contents.loadURL(entry.url) : contents.loadFile(entry.path)
    load.catch((error: unknown) => {
      log.warn(`Could not load the page overlay: ${(error as Error).message}`)
    })
    return view
  }

  /** The page's width in the overlay's CSS pixels. */
  private widthOf(at: OverlayParent): number {
    return Math.round(at.bounds.width / this.deps.zoom())
  }

  /** Over the whole page, or over the pill alone, at the page's bottom unless the user moved it. */
  private place(): void {
    const view = this.view
    const at = this.at
    if (!view || !at || !this.state) return
    const { bounds } = at
    if (this.state.layout === 'full') {
      view.setBounds(bounds)
      view.setBorderRadius(Math.round(at.radius * this.deps.zoom()))
      return
    }
    const zoom = this.deps.zoom()
    const width = Math.min(bounds.width, Math.ceil(this.pill.width * zoom))
    const height = Math.min(bounds.height, Math.ceil(this.pill.height * zoom))
    const free = { x: bounds.width - width, y: bounds.height - height }
    const rest = (OVERLAY_PILL_BOTTOM - OVERLAY_PILL_ROOM) * zoom
    view.setBorderRadius(0)
    view.setBounds({
      x: Math.round(bounds.x + free.x * (this.pillAt?.x ?? 0.5)),
      y: Math.round(bounds.y + (this.pillAt ? free.y * this.pillAt.y : free.y - rest)),
      width,
      height,
    })
  }

  /**
   * Watches the host window while the overlay covers the page for an agent turn so clicking any
   * area outside the browser (chat thread, composer, top bar, toolbars), pressing Escape or
   * switching windows dismisses the held-input bubble immediately, and so the overlay tracks real
   * OS window focus for its edge light instead of relying on its own unfocused `document.hasFocus()`.
   */
  private syncHostWatch(): void {
    const watching = this.state?.layout === 'full' && this.state.control.kind === 'agent'
    const window = watching ? this.deps.window() : null
    if (!window || window.isDestroyed()) {
      this.clearHostWatch()
      return
    }
    if (this.hostWindow === window) {
      this.setHostFocused(this.resolveHostFocused(window))
      return
    }
    this.clearHostWatch()
    const hostContents = window.webContents
    const onMouse = (_event: Electron.Event, mouse: Electron.MouseInputEvent): void => {
      if (mouse.type !== 'mouseDown') return
      const bounds = this.at?.bounds
      if (bounds) {
        const zoom = hostContents.isDestroyed() ? 1 : hostContents.getZoomFactor() || 1
        const point = { x: mouse.x * zoom, y: mouse.y * zoom }
        if (!isOutsideBounds(point, bounds)) return
      }
      this.dismissBubble()
    }
    const onInput = (_event: Electron.Event, input: Input): void => {
      if (input.type === 'keyDown' && !input.isAutoRepeat && input.key === 'Escape') {
        this.dismissBubble()
      }
    }
    const onFocus = (): void => {
      this.clearHostBlurTimer()
      this.setHostFocused(true)
    }
    const onVisibleActive = (): void => {
      if (this.resolveHostFocused(window)) {
        this.clearHostBlurTimer()
        this.setHostFocused(true)
      }
    }
    const onBlur = (): void => {
      this.dismissBubble()
      this.scheduleHostFocusCheck()
    }
    const onMinimize = (): void => {
      this.dismissBubble()
      this.clearHostBlurTimer()
      this.setHostFocused(false)
    }
    hostContents.on('before-mouse-event', onMouse)
    hostContents.on('before-input-event', onInput)
    hostContents.on('focus', onFocus)
    window.on('focus', onFocus)
    window.on('show', onVisibleActive)
    window.on('restore', onVisibleActive)
    window.on('blur', onBlur)
    window.on('minimize', onMinimize)
    this.hostWindow = window
    this.setHostFocused(this.resolveHostFocused(window))
    this.unbindHost = () => {
      if (!hostContents.isDestroyed()) {
        hostContents.off('before-mouse-event', onMouse)
        hostContents.off('before-input-event', onInput)
        hostContents.off('focus', onFocus)
      }
      if (!window.isDestroyed()) {
        window.off('focus', onFocus)
        window.off('show', onVisibleActive)
        window.off('restore', onVisibleActive)
        window.off('blur', onBlur)
        window.off('minimize', onMinimize)
      }
    }
  }

  private clearHostWatch(): void {
    this.clearHostBlurTimer()
    this.unbindHost?.()
    this.unbindHost = null
    this.hostWindow = null
  }

  private clearHostBlurTimer(): void {
    if (this.hostBlurTimer !== null) {
      clearTimeout(this.hostBlurTimer)
      this.hostBlurTimer = null
    }
  }

  private resolveHostFocused(window: BrowserWindow | null): boolean {
    if (!window) return false
    return isWindowFocusActive(window)
  }

  private scheduleHostFocusCheck(): void {
    const window = this.hostWindow
    if (!window) return
    this.clearHostBlurTimer()
    const timer = setTimeout(() => {
      this.hostBlurTimer = null
      if (this.hostWindow !== window) return
      this.setHostFocused(this.resolveHostFocused(window))
    }, WINDOW_BLUR_SETTLE_MS)
    timer.unref?.()
    this.hostBlurTimer = timer
  }

  private setHostFocused(focused: boolean): void {
    if (this.hostFocused === focused) return
    this.hostFocused = focused
    if (this.state) this.state = { ...this.state, hostFocused: focused }
    this.send({ type: 'focus', focused })
  }

  private isHostWindowFocused(window: BrowserWindow | null): window is BrowserWindow {
    if (!window || window.isDestroyed()) return false
    if (typeof window.isFocused === 'function' && !window.isFocused()) return false
    if (typeof window.webContents.isDestroyed === 'function' && window.webContents.isDestroyed()) {
      return false
    }
    return true
  }

  private isHostRendererFocused(window: BrowserWindow | null): boolean {
    if (!this.isHostWindowFocused(window)) return false
    return typeof window.webContents.isFocused === 'function' && window.webContents.isFocused()
  }

  private restoreHostFocus(window: BrowserWindow | null): void {
    if (!this.isHostWindowFocused(window)) return
    if (typeof window.webContents.isFocused === 'function' && window.webContents.isFocused()) {
      return
    }
    if (typeof window.webContents.focus === 'function') window.webContents.focus()
  }
}
