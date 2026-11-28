import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { GENUI_LIMITS, validateGenUiState, type GenUiState } from '@shared/genui'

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

const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

function readHostTheme(): { mode: 'light' | 'dark'; vars: Record<string, string> } {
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

function buildBridgeScript(
  token: string,
  initialState: GenUiState,
  initialReadOnly: boolean,
  theme: { mode: 'light' | 'dark'; vars: Record<string, string> },
): string {
  const safeToken = JSON.stringify(token)
  const safeState = JSON.stringify(initialState).replaceAll('<', '\\u003c')
  const safeTheme = JSON.stringify(theme).replaceAll('<', '\\u003c')
  return `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}" />
<style data-kettu-genui-base>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", sans-serif; }
  html, body { margin: 0; padding: 0; background: transparent; color: var(--text-primary, inherit); font-size: 13px; line-height: 1.5; }
  *, *::before, *::after { box-sizing: border-box; }
</style>
<script>
(function () {
  var TOKEN = ${safeToken};
  var state = ${safeState};
  var readOnly = ${initialReadOnly ? 'true' : 'false'};
  var currentTheme = ${safeTheme};
  var stateListeners = [];
  var themeListeners = [];

  function applyTheme(t) {
    if (!t || typeof t !== 'object') return;
    currentTheme = t;
    document.documentElement.setAttribute('data-theme', t.mode === 'dark' ? 'dark' : 'light');
    document.documentElement.style.colorScheme = t.mode === 'dark' ? 'dark' : 'light';
    if (t.vars && typeof t.vars === 'object') {
      var keys = Object.keys(t.vars);
      for (var i = 0; i < keys.length; i++) {
        document.documentElement.style.setProperty(keys[i], String(t.vars[keys[i]]));
      }
    }
    api.theme = t.mode === 'dark' ? 'dark' : 'light';
  }

  function post(type, extra) {
    try {
      window.parent.postMessage(Object.assign({ channel: 'kettu-genui', token: TOKEN, type: type }, extra || {}), '*');
    } catch (_) {}
  }

  var api = {
    theme: currentTheme.mode === 'dark' ? 'dark' : 'light',
    readOnly: readOnly,
    state: Object.assign({}, state),
    getState: function () { return Object.assign({}, state); },
    setState: function (patch) {
      if (readOnly || !patch || typeof patch !== 'object' || Array.isArray(patch)) return;
      state = Object.assign({}, state, patch);
      api.state = Object.assign({}, state);
      post('saveState', { state: state });
    },
    submit: function (action, opts) {
      if (readOnly) return;
      var o = opts && typeof opts === 'object' ? opts : {};
      var nextState = o.state && typeof o.state === 'object' ? Object.assign({}, state, o.state) : state;
      state = nextState;
      api.state = Object.assign({}, state);
      post('submit', {
        action: typeof action === 'string' && action.trim() ? action.trim() : 'submit',
        label: typeof o.label === 'string' ? o.label : undefined,
        summary: typeof o.summary === 'string' ? o.summary : undefined,
        state: nextState,
        payload: o.payload && typeof o.payload === 'object' ? o.payload : undefined,
      });
    },
    dismiss: function () {
      if (readOnly) return;
      post('dismiss');
    },
    resize: function (height) {
      if (typeof height === 'number' && isFinite(height)) post('resize', { height: height });
    },
    onStateChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      stateListeners.push(fn);
      return function () { stateListeners = stateListeners.filter(function (f) { return f !== fn; }); };
    },
    onThemeChange: function (fn) {
      if (typeof fn !== 'function') return function () {};
      themeListeners.push(fn);
      return function () { themeListeners = themeListeners.filter(function (f) { return f !== fn; }); };
    },
  };

  window.kettuGenUi = api;
  applyTheme(currentTheme);

  window.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (!msg || msg.channel !== 'kettu-genui-host' || msg.token !== TOKEN) return;
    if (msg.type === 'theme' && msg.theme) {
      applyTheme(msg.theme);
      for (var i = 0; i < themeListeners.length; i++) {
        try { themeListeners[i](api.theme, msg.theme.vars || {}); } catch (_) {}
      }
    } else if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
      state = Object.assign({}, msg.state);
      api.state = Object.assign({}, state);
      if (typeof msg.readOnly === 'boolean') {
        readOnly = msg.readOnly;
        api.readOnly = readOnly;
      }
      for (var j = 0; j < stateListeners.length; j++) {
        try { stateListeners[j](api.getState(), readOnly); } catch (_) {}
      }
    }
  });

  function reportHeight() {
    var body = document.body;
    if (!body) return;
    var h = Math.ceil(Math.max(body.scrollHeight, body.offsetHeight));
    if (h > 0) post('resize', { height: h });
  }

  window.addEventListener('DOMContentLoaded', function () {
    reportHeight();
    if (typeof ResizeObserver !== 'undefined' && document.body) {
      new ResizeObserver(reportHeight).observe(document.body);
    }
  });
  window.addEventListener('load', reportHeight);
})();
</script>`
}

/** Assembles the strictly sandboxed `srcDoc` for a Tier-2 GenUI HTML micro-app. */
function buildGenUiSandboxedSrcDoc(
  html: string,
  token: string,
  initialState: GenUiState,
  readOnly: boolean,
  theme: { mode: 'light' | 'dark'; vars: Record<string, string> },
): string {
  const bridge = buildBridgeScript(token, initialState, readOnly, theme)
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${bridge}`)
  }
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${bridge}</head>`)
  }
  return `<!doctype html><html><head>${bridge}</head><body>${html}</body></html>`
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

  const initialStateRef = useRef(state)
  const initialReadOnlyRef = useRef(readOnly)
  const initialThemeRef = useRef(readHostTheme())

  const srcDoc = useMemo(
    () =>
      buildGenUiSandboxedSrcDoc(
        html,
        token,
        initialStateRef.current,
        initialReadOnlyRef.current,
        initialThemeRef.current,
      ),
    [html, token],
  )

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

  return (
    <div className="ks-genui-html-wrap">
      <iframe
        ref={iframeRef}
        title={title}
        className="ks-genui-html-frame"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        style={{ height: `${frameHeight}px` }}
      />
    </div>
  )
})
