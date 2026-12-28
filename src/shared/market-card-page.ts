import { NO_LINK_LOOKUPS_META } from './artifact-policy'
import { GENUI_SANDBOX_CSP } from './genui'
import { injectSandboxedHtmlHead, safeInlineJson } from './sandbox-html-inject'

// The page of a card from the Marketplace, as its sandbox gets it: offline, with the theme's colors
// and `kettu.card`, through which it is given its table and may send what the user presses.

/** What a card is given to draw, again with every row while its block is written. */
export interface CardData {
  title: string
  /** The block's settings by lower-case name, such as `unit`. */
  set: Readonly<Record<string, string>>
  columns: readonly string[]
  rows: readonly (readonly string[])[]
  /** Whether the block is finished. */
  done: boolean
  /** What the card kept with `kettu.card.keep`, or null. */
  value: unknown
  /** Whether it stands in less room than a phone's width. */
  narrow: boolean
  /** The app's language, as a BCP 47 tag. */
  language: string
}

export interface CardTheme {
  mode: 'light' | 'dark'
  vars: Record<string, string>
}

/** What the page tells Kettu; `token` tells its messages from any other window's. */
export type CardSaid =
  | { type: 'ready' }
  | { type: 'drawn' }
  | { type: 'size'; height: number }
  | { type: 'failed'; message: string }
  | { type: 'send'; text: string }
  | { type: 'keep'; value: unknown }

export const CARD_SAYS = 'kettu-card'
export const CARD_TOLD = 'kettu-card-host'
export const CARD_HEIGHT = { least: 24, most: 900 } as const
export const CARD_SEND_CHARS = 2_000
export const CARD_KEEP_CHARS = 8_000

/** The page with its files in it, in characters: a file named many times is put in as often. */
export const CARD_DOCUMENT_CHARS = 2 * 1024 * 1024

/** The page with the files it names under `assets/` put into it, as far as there is room. */
export function withCardAssets(page: string, assets: Readonly<Record<string, string>>): string {
  let room = CARD_DOCUMENT_CHARS - page.length
  return page.replace(
    /(["'(]\s*)(?:\.\/)?(assets\/[^"')\s?#]+)(?=\s*["')])/g,
    (all, before: string, path: string) => {
      const file = Object.hasOwn(assets, path) ? assets[path]! : null
      if (file === null || file.length > room) return all
      room -= file.length
      return before + file
    },
  )
}

function bridge(token: string, theme: CardTheme): string {
  return `<meta http-equiv="Content-Security-Policy" content="${GENUI_SANDBOX_CSP}" />
${NO_LINK_LOOKUPS_META}
<style data-kettu-card>
  :root { --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; --font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { color: var(--text-primary); font: var(--text-size, 13px)/1.5 var(--font-sans); font-variant-numeric: tabular-nums; overflow-wrap: break-word; }
  *, *::before, *::after { box-sizing: border-box; }
  button, input, select, textarea { font: inherit; color: inherit; }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
</style>
<script>
(function () {
  var TOKEN = ${safeInlineJson(token)};
  var last = null;
  var drawn = false;
  var failed = false;
  var height = 0;
  var listeners = { data: [], theme: [] };

  function post(type, extra) {
    try {
      window.parent.postMessage(Object.assign({ channel: '${CARD_SAYS}', token: TOKEN, type: type }, extra || {}), '*');
    } catch (_) {}
  }
  // Half a table may be too little for a card, so only what it does with a whole one counts.
  function fail(error) {
    if (failed || (last && !last.done)) return;
    failed = true;
    post('failed', { message: String((error && error.message) || error || 'It failed.').slice(0, 300) });
  }
  function setTheme(theme) {
    var root = document.documentElement;
    root.setAttribute('data-theme', theme.mode);
    root.style.colorScheme = theme.mode;
    Object.keys(theme.vars || {}).forEach(function (name) { root.style.setProperty(name, theme.vars[name]); });
    card.theme = theme.mode;
  }
  function measure() {
    var body = document.body;
    if (!body) return;
    // The root's own box holds the margins of the first and last element too; use exact subpixel
    // height so 125%/150% DPI scaling does not bounce between integer-rounded scrollHeight values.
    var exact = Math.max(
      document.documentElement.getBoundingClientRect().height,
      body.getBoundingClientRect().height
    );
    var scroll = body.scrollHeight;
    var raw = scroll > exact + 1 ? scroll : exact;
    var next = raw > 0 ? Math.round(raw * 100) / 100 : 0;
    if (next > 0 && Math.abs(next - height) >= 0.25) { height = next; post('size', { height: next }); }
    if (next > 0 && last && !drawn && !failed) { drawn = true; post('drawn'); }
  }
  function tell(kind, value) {
    listeners[kind].slice().forEach(function (listener) {
      try { listener(value); } catch (error) { fail(error); }
    });
    requestAnimationFrame(measure);
  }

  var card = {
    theme: 'light',
    data: null,
    on: function (kind, listener) {
      if (!listeners[kind] || typeof listener !== 'function') return function () {};
      listeners[kind].push(listener);
      if (kind === 'data' && last) {
        try { listener(last); } catch (error) { fail(error); }
        requestAnimationFrame(measure);
      }
      return function () {
        listeners[kind] = listeners[kind].filter(function (other) { return other !== listener; });
      };
    },
    send: function (text) {
      if (navigator.userActivation && !navigator.userActivation.isActive) return false;
      if (typeof text !== 'string' || text.trim() === '') return false;
      post('send', { text: text.trim().slice(0, ${CARD_SEND_CHARS}) });
      return true;
    },
    keep: function (value) { post('keep', { value: value === undefined ? null : value }); },
  };
  window.kettu = Object.freeze({ card: card });
  setTheme(${safeInlineJson(theme)});

  // What goes wrong after it is drawn, as at a click, leaves the drawing as it is.
  window.addEventListener('error', function (event) { if (!drawn) fail(event.error || event.message); });
  window.addEventListener('unhandledrejection', function (event) { if (!drawn) fail(event.reason); });
  window.addEventListener('message', function (event) {
    var message = event.data;
    if (event.source !== window.parent || !message || message.channel !== '${CARD_TOLD}' || message.token !== TOKEN) return;
    if (message.type === 'data') { last = message.data; card.data = last; tell('data', last); }
    else if (message.type === 'theme') { setTheme(message.theme); tell('theme', card.theme); }
  });
  window.addEventListener('DOMContentLoaded', function () {
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(document.body);
    post('ready');
  });
})();
</script>`
}

/** The whole document of a card's sandbox. */
export function cardDocument(page: string, token: string, theme: CardTheme): string {
  // Without a doctype the body is as tall as the frame, which then never gets lower again.
  const whole = /^\s*(?:<!--[^]*?-->\s*)*<!doctype\b/i.test(page)
    ? page
    : `<!doctype html>\n${page}`
  return injectSandboxedHtmlHead(whole, bridge(token, theme))
}

/** A message of the page, checked: it comes from someone else's code. */
export function readCardSaid(data: unknown, token: string): CardSaid | null {
  if (typeof data !== 'object' || data === null) return null
  const message = data as Record<string, unknown>
  if (message.channel !== CARD_SAYS || message.token !== token) return null
  switch (message.type) {
    case 'ready':
    case 'drawn':
      return { type: message.type }
    case 'size':
      return typeof message.height === 'number' && Number.isFinite(message.height)
        ? {
            type: 'size',
            height:
              Math.round(
                Math.min(CARD_HEIGHT.most, Math.max(CARD_HEIGHT.least, message.height)) * 100,
              ) / 100,
          }
        : null
    case 'failed':
      return { type: 'failed', message: String(message.message ?? '').slice(0, 300) }
    case 'send': {
      const text = typeof message.text === 'string' ? message.text.trim() : ''
      return text === '' ? null : { type: 'send', text: text.slice(0, CARD_SEND_CHARS) }
    }
    case 'keep': {
      const text = JSON.stringify(message.value ?? null)
      return text.length <= CARD_KEEP_CHARS ? { type: 'keep', value: message.value ?? null } : null
    }
    default:
      return null
  }
}
