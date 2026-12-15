import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  buildGenUiSandboxedSrcDoc,
  GENUI_LIMITS,
  validateGenUiState,
  type GenUiHostTheme,
  type GenUiState,
} from '@shared/genui'

const THEME_TOKEN_NAMES = [
  '--bg-app',
  '--bg-surface',
  '--bg-subtle',
  '--bg-code-block',
  '--bg-hover',
  '--bg-raised',
  '--border-default',
  '--border-subtle',
  '--border-strong',
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--focus',
  '--primary-from',
  '--primary-hover-from',
  '--primary-foreground',
  '--success',
  '--success-tint',
  '--warning',
  '--warning-tint',
  '--danger',
  '--danger-tint',
  '--danger-border',
  '--attention',
  '--attention-dot',
  '--merged',
  '--agent-teal',
] as const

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

function readHostTheme(): GenUiHostTheme {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { mode: 'light', vars: {} }
  }
  const root = document.documentElement
  const attr = root.getAttribute('data-theme')
  const mode: 'light' | 'dark' =
    attr === 'dark' ||
    (attr !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
      ? 'dark'
      : 'light'
  const style = window.getComputedStyle(root)
  const vars: Record<string, string> = {}
  for (const name of THEME_TOKEN_NAMES) {
    const val = style.getPropertyValue(name).trim()
    if (val) vars[name] = val
  }
  return { mode, vars }
}

export interface GenUiHtmlFrameProps {
  title: string
  html: string
  initialHeight?: number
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
 * On web / SSR clients without Electron IPC, it falls back to `srcDoc`.
 */
export const GenUiHtmlFrame = memo(function GenUiHtmlFrame({
  title,
  html,
  initialHeight,
  state,
  readOnly,
  onStateChange,
  onSubmit,
  onDismiss,
}: GenUiHtmlFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [token] = useState(() => `g-${Math.random().toString(36).slice(2)}-${Date.now()}`)
  const [frameHeight, setFrameHeight] = useState<number>(() =>
    Math.max(
      GENUI_LIMITS.minHeightPx,
      Math.min(GENUI_LIMITS.maxHeightPx, initialHeight ?? GENUI_LIMITS.defaultHeightPx),
    ),
  )

  const desktopGenUi = getDesktopGenUiBridge()
  // Never fall back to `srcDoc` on desktop Electron, which would trigger the main subframe guard.
  const useIsolatedSrc = desktopGenUi !== null || isDesktopClient()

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
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return
    const pushTheme = () => {
      iframeRef.current?.contentWindow?.postMessage(
        { channel: 'kettu-genui-host', token, type: 'theme', theme: readHostTheme() },
        '*',
      )
    }
    const observer = new MutationObserver(pushTheme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'style'],
    })
    return () => observer.disconnect()
  }, [token])

  // Receive validated bridge messages from this iframe instance only.
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      const msg = event.data as Record<string, unknown> | null
      if (!msg || msg.channel !== 'kettu-genui' || msg.token !== token) return

      if (msg.type === 'resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
        const clamped = Math.max(
          GENUI_LIMITS.minHeightPx,
          Math.min(GENUI_LIMITS.maxHeightPx, Math.ceil(msg.height)),
        )
        setFrameHeight(clamped)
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
    return () => window.removeEventListener('message', handleMessage)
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

  return (
    <div className="ks-genui-html-wrap">
      <iframe
        ref={iframeRef}
        title={title}
        className="ks-genui-html-frame"
        sandbox="allow-scripts"
        allow=""
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        style={{ height: `${frameHeight}px` }}
      />
    </div>
  )
})
