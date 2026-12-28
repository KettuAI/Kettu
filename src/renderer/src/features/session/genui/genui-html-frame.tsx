import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildGenUiSandboxedSrcDoc,
  clampGenUiHeight,
  GENUI_LIMITS,
  validateGenUiState,
  type GenUiHostTheme,
  type GenUiState,
} from '@shared/genui'
import {
  GENUI_MAX_WHEEL_DELTA_PX,
  normalizeGenUiWheelDelta,
  parseGenUiWheelMessage,
  type GenUiWheelMessage,
} from '@shared/genui-wheel'
import { readFrameTheme, THEME_COLOR_TOKENS } from '@renderer/lib/frame-theme'
import { watchFrameTheme } from '@renderer/lib/watch-frame-theme'
import { lazyPart } from '@renderer/components/lazy-part'

/** Loaded in a browser alone. */
const GenUiShellFrame = lazyPart(() =>
  import('./genui-shell-frame').then((module) => ({ default: module.GenUiShellFrame })),
)

interface DesktopGenUiBridge {
  openFrame(html: string): Promise<string>
  closeFrame(url: string): Promise<void>
}

function getDesktopGenUiBridge(): DesktopGenUiBridge | null {
  if (typeof window === 'undefined') return null
  return window.kettu?.genui ?? null
}

function isDesktopClient(): boolean {
  if (typeof window === 'undefined') return false
  return window.kettu?.client === 'desktop'
}

function hasFrameShell(): boolean {
  return typeof window !== 'undefined' && window.kettu?.frameShell === true
}

function readHostTheme(): GenUiHostTheme {
  const { mode, tokens } = readFrameTheme(THEME_COLOR_TOKENS)
  return { mode, vars: tokens }
}

function isScrollableOverflow(overflow: string): boolean {
  return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay'
}

function canScrollInDirection(el: HTMLElement, dx: number, dy: number): boolean {
  const style = getComputedStyle(el)
  if (dy !== 0 && isScrollableOverflow(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
    if (dy < 0 && el.scrollTop > 0) return true
    if (dy > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true
  }
  if (dx !== 0 && isScrollableOverflow(style.overflowX) && el.scrollWidth > el.clientWidth + 1) {
    if (dx < 0 && el.scrollLeft > 0) return true
    if (dx > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true
  }
  return false
}

function findWheelScrollTarget(
  element: HTMLElement | null,
  dx: number,
  dy: number,
): HTMLElement | null {
  let fallbackScrollable: HTMLElement | null = null
  let overflowContainer: HTMLElement | null = null
  let current = element?.parentElement ?? null
  while (current && current !== document.documentElement) {
    const style = getComputedStyle(current)
    const allowsY = isScrollableOverflow(style.overflowY)
    const allowsX = isScrollableOverflow(style.overflowX)
    if (allowsY || allowsX) {
      if (!overflowContainer) overflowContainer = current
      const hasOverflow =
        (allowsY && current.scrollHeight > current.clientHeight + 1) ||
        (allowsX && current.scrollWidth > current.clientWidth + 1)
      if (hasOverflow) {
        if (canScrollInDirection(current, dx, dy)) return current
        if (!fallbackScrollable) fallbackScrollable = current
      }
    }
    current = current.parentElement
  }
  if (fallbackScrollable) return fallbackScrollable
  if (overflowContainer) return overflowContainer
  const root = document.scrollingElement
  return root instanceof HTMLElement ? root : null
}

function applyForwardedWheel(
  iframe: HTMLIFrameElement,
  scroller: HTMLElement,
  dx: number,
  dy: number,
): void {
  // Notify ancestor scrollers (MessageScroller / Thread viewport) so scrolling up yields
  // auto-scroll and scrolling up at a short thread top still loads older messages.
  if (typeof WheelEvent === 'function') {
    iframe.dispatchEvent(
      new WheelEvent('wheel', {
        deltaX: dx,
        deltaY: dy,
        deltaMode: 0,
        bubbles: true,
        cancelable: false,
      }),
    )
  }
  if (typeof scroller.scrollBy === 'function') {
    scroller.scrollBy({ top: dy, left: dx, behavior: 'instant' })
  } else {
    scroller.scrollTop += dy
    scroller.scrollLeft += dx
  }
}

export interface GenUiHtmlFrameProps {
  title: string
  html: string
  initialHeight?: number
  onHeightChange?: (height: number) => void
  state: GenUiState
  readOnly: boolean
  onStateChange: (state: GenUiState) => void
  onSubmit: (params: {
    action: string
    label?: string
    summary?: string
    state: GenUiState
    payload?: GenUiState
  }) => void
  onDismiss: () => void
}

/**
 * Tier-2 sandboxed HTML/SVG/Canvas micro-app iframe (`sandbox="allow-scripts"`, no same-origin,
 * offline CSP, dynamic Kettu theme variable sync, and bidirectional `window.kettuGenUi` bridge).
 *
 * On desktop Electron, the assembled HTML is registered with main under a per-frame isolated
 * `kettu-genui://` origin URL (never `srcDoc`) so the subframe guard stays intact and the document
 * receives its own offline CSP header instead of inheriting the packaged window's `script-src 'self'`.
 * A web client writes it into the empty document plugins' own pages are shown in, which has a policy
 * of its own too. Where its server or the browser has none, or the card was stopped, the card's
 * markup is shown without its script.
 */
export const GenUiHtmlFrame = memo(function GenUiHtmlFrame({
  title,
  html,
  initialHeight,
  onHeightChange,
  state,
  readOnly,
  onStateChange,
  onSubmit,
  onDismiss,
}: GenUiHtmlFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const onHeightChangeRef = useRef(onHeightChange)
  useEffect(() => {
    onHeightChangeRef.current = onHeightChange
  }, [onHeightChange])
  const [token] = useState(() => `g-${Math.random().toString(36).slice(2)}-${Date.now()}`)
  const [frameHeight, setFrameHeight] = useState<number>(() =>
    clampGenUiHeight(initialHeight ?? GENUI_LIMITS.defaultHeightPx),
  )

  const desktopGenUi = getDesktopGenUiBridge()
  // Never fall back to `srcDoc` on desktop Electron, which would trigger the main subframe guard.
  const useIsolatedSrc = desktopGenUi !== null || isDesktopClient()

  const [stopped, setStopped] = useState<string | null>(null)
  const useShell = !useIsolatedSrc && hasFrameShell() && stopped !== html

  const [initialSnapshot] = useState(() => ({
    state,
    readOnly,
    theme: readHostTheme(),
  }))
  const [opened, setOpened] = useState<{ html: string; url: string } | null>(null)
  const frameUrl = useIsolatedSrc && opened?.html === html ? opened.url : null

  const latestStateRef = useRef(state)
  const latestReadOnlyRef = useRef(readOnly)
  const injectedRef = useRef<{ stateJson: string; readOnly: boolean; themeJson: string }>({
    stateJson: JSON.stringify(initialSnapshot.state),
    readOnly: initialSnapshot.readOnly,
    themeJson: JSON.stringify(initialSnapshot.theme),
  })

  useEffect(() => {
    latestStateRef.current = state
    latestReadOnlyRef.current = readOnly
  }, [readOnly, state])

  const srcDoc = useMemo(
    () =>
      useIsolatedSrc
        ? undefined
        : buildGenUiSandboxedSrcDoc(
            html,
            token,
            initialSnapshot.state,
            initialSnapshot.readOnly,
            initialSnapshot.theme,
          ),
    [html, initialSnapshot, token, useIsolatedSrc],
  )

  // Desktop Electron: register a one-off isolated `kettu-genui://` document in main and free it on
  // HTML update or unmount.
  useEffect(() => {
    if (!desktopGenUi) return
    let cancelled = false
    let openedUrl: string | null = null
    const initialState = latestStateRef.current
    const initialReadOnly = latestReadOnlyRef.current
    const initialTheme = readHostTheme()
    injectedRef.current = {
      stateJson: JSON.stringify(initialState),
      readOnly: initialReadOnly,
      themeJson: JSON.stringify(initialTheme),
    }
    const doc = buildGenUiSandboxedSrcDoc(html, token, initialState, initialReadOnly, initialTheme)
    void desktopGenUi
      .openFrame(doc)
      .then((url) => {
        if (cancelled) {
          void desktopGenUi.closeFrame(url).catch(() => {})
          return
        }
        openedUrl = url
        setOpened({ html, url })
      })
      .catch(() => {
        if (!cancelled) setOpened(null)
      })
    return () => {
      cancelled = true
      if (openedUrl) {
        const urlToClose = openedUrl
        openedUrl = null
        void desktopGenUi.closeFrame(urlToClose).catch(() => {})
      }
    }
  }, [desktopGenUi, html, token])

  // Sync updated state / readOnly into the iframe without reloading it.
  useEffect(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { channel: 'kettu-genui-host', token, type: 'state', state, readOnly },
      '*',
    )
  }, [readOnly, state, token])

  // Sync Kettu theme changes live into the iframe without reloading it.
  useEffect(() => {
    return watchFrameTheme(() => {
      iframeRef.current?.contentWindow?.postMessage(
        { channel: 'kettu-genui-host', token, type: 'theme', theme: readHostTheme() },
        '*',
      )
    })
  }, [token])

  // Receive validated bridge messages from this iframe instance only.
  useEffect(() => {
    let pendingWheel: {
      scroller: HTMLElement
      dx: number
      dy: number
      beforeTop: number
      beforeLeft: number
      nativeScrolled: boolean
      rafId: number
      cleanupScroll: () => void
    } | null = null

    const cancelPendingWheel = () => {
      if (!pendingWheel) return
      cancelAnimationFrame(pendingWheel.rafId)
      pendingWheel.cleanupScroll()
      pendingWheel = null
    }

    const forwardWheel = (wheel: GenUiWheelMessage) => {
      const iframe = iframeRef.current
      if (!iframe) return
      const scroller = findWheelScrollTarget(iframe, wheel.deltaX, wheel.deltaY)
      if (!scroller) return
      const { dx, dy } = normalizeGenUiWheelDelta(
        wheel,
        scroller.clientHeight,
        scroller.clientWidth,
      )
      if (dx === 0 && dy === 0) return

      if (wheel.prevented) {
        cancelPendingWheel()
        applyForwardedWheel(iframe, scroller, dx, dy)
        return
      }

      // Unprevented wheel events may already chain natively outside Windows OOPIF stalls; wait
      // one animation frame and apply only when the outer scroller did not move natively.
      if (pendingWheel && pendingWheel.scroller === scroller) {
        pendingWheel.dx = Math.max(
          -GENUI_MAX_WHEEL_DELTA_PX,
          Math.min(GENUI_MAX_WHEEL_DELTA_PX, pendingWheel.dx + dx),
        )
        pendingWheel.dy = Math.max(
          -GENUI_MAX_WHEEL_DELTA_PX,
          Math.min(GENUI_MAX_WHEEL_DELTA_PX, pendingWheel.dy + dy),
        )
        return
      }
      cancelPendingWheel()
      const entry = {
        scroller,
        dx,
        dy,
        beforeTop: scroller.scrollTop,
        beforeLeft: scroller.scrollLeft,
        nativeScrolled: false,
        rafId: 0,
        cleanupScroll: () => {},
      }
      const onNativeScroll = () => {
        entry.nativeScrolled = true
      }
      scroller.addEventListener('scroll', onNativeScroll, { passive: true })
      entry.cleanupScroll = () => scroller.removeEventListener('scroll', onNativeScroll)
      entry.rafId = requestAnimationFrame(() => {
        entry.cleanupScroll()
        if (pendingWheel === entry) pendingWheel = null
        const liveFrame = iframeRef.current
        if (!liveFrame) return
        if (
          !entry.nativeScrolled &&
          scroller.scrollTop === entry.beforeTop &&
          scroller.scrollLeft === entry.beforeLeft
        ) {
          applyForwardedWheel(liveFrame, scroller, entry.dx, entry.dy)
        }
      })
      pendingWheel = entry
    }

    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      const msg = event.data as Record<string, unknown> | null
      if (!msg || msg.channel !== 'kettu-genui' || msg.token !== token) return

      if (msg.type === 'resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
        const clamped = clampGenUiHeight(msg.height)
        setFrameHeight((prev) => (Math.abs(prev - clamped) < 0.25 ? prev : clamped))
        onHeightChangeRef.current?.(clamped)
        return
      }
      const wheel = parseGenUiWheelMessage(msg)
      if (wheel) {
        forwardWheel(wheel)
        return
      }
      if (readOnly) return

      if (msg.type === 'saveState') {
        const checked = validateGenUiState(msg.state)
        if (checked.ok) onStateChange(checked.value)
        return
      }
      if (msg.type === 'submit') {
        const checkedState = validateGenUiState(msg.state)
        const nextState = checkedState.ok ? checkedState.value : state
        const checkedPayload =
          msg.payload !== undefined ? validateGenUiState(msg.payload) : undefined
        const action =
          typeof msg.action === 'string' && msg.action.trim() ? msg.action.trim() : 'submit'
        onSubmit({
          action,
          ...(typeof msg.label === 'string' && msg.label.trim() ? { label: msg.label.trim() } : {}),
          ...(typeof msg.summary === 'string' && msg.summary.trim()
            ? { summary: msg.summary.trim() }
            : {}),
          state: nextState,
          ...(checkedPayload?.ok ? { payload: checkedPayload.value } : {}),
        })
        return
      }
      if (msg.type === 'dismiss') {
        onDismiss()
      }
    }
    window.addEventListener('message', handleMessage)
    return () => {
      cancelPendingWheel()
      window.removeEventListener('message', handleMessage)
    }
  }, [onDismiss, onStateChange, onSubmit, readOnly, state, token])

  // Re-sync state, readOnly, and theme if any changed while the iframe was opening or loading.
  const handleLoad = () => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const currentState = latestStateRef.current
    const currentReadOnly = latestReadOnlyRef.current
    const currentTheme = readHostTheme()
    const injected = injectedRef.current
    if (
      injected.stateJson !== JSON.stringify(currentState) ||
      injected.readOnly !== currentReadOnly
    ) {
      win.postMessage(
        {
          channel: 'kettu-genui-host',
          token,
          type: 'state',
          state: currentState,
          readOnly: currentReadOnly,
        },
        '*',
      )
    }
    if (injected.themeJson !== JSON.stringify(currentTheme)) {
      win.postMessage(
        { channel: 'kettu-genui-host', token, type: 'theme', theme: currentTheme },
        '*',
      )
    }
  }

  if (useIsolatedSrc) {
    return (
      <div className="ks-genui-html-wrap" style={{ minHeight: `${frameHeight}px` }}>
        {frameUrl && (
          <iframe
            key={frameUrl}
            ref={iframeRef}
            title={title}
            className="ks-genui-html-frame"
            sandbox="allow-scripts"
            allow=""
            referrerPolicy="no-referrer"
            src={frameUrl}
            onLoad={handleLoad}
            style={{ height: `${frameHeight}px` }}
          />
        )}
      </div>
    )
  }

  if (useShell && srcDoc !== undefined) {
    return (
      <div className="ks-genui-html-wrap" style={{ minHeight: `${frameHeight}px` }}>
        <GenUiShellFrame
          key={html}
          card={srcDoc}
          title={title}
          height={frameHeight}
          frameRef={iframeRef}
          onLoad={handleLoad}
          onStop={() => setStopped(html)}
        />
      </div>
    )
  }

  return (
    <div className="ks-genui-html-wrap">
      <iframe
        ref={iframeRef}
        title={title}
        className="ks-genui-html-frame"
        sandbox=""
        allow=""
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        style={{ height: `${frameHeight}px` }}
      />
    </div>
  )
})
