// What runs first in a plugin's own page: `kettu`, its one way out, and what keeps the page to it.
// It is bundled into the page's document ahead of the plugin's code, on an origin of the frame's
// own, so it holds what it uses in variables: the page may change every global after it.

import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import {
  FRAME_PORT,
  FRAME_READY,
  type FrameSaid,
  type FrameComposer,
  type FrameTheme,
  type FrameTold,
  type PluginFrameConfig,
} from '@shared/plugin-frame/protocol'
import { matchesShortcutEvent } from '@shared/shortcuts'
import { holdsFrame, refuseDroppedFrames, refuseToMakeFrames } from './no-frames'

/** Messages kept for a page that has not asked for them yet. */
const KEPT = 100
/** Connections that no content policy covers in every browser, and what writes markup unseen. */
const TAKEN = /^(?:webkit|moz)?RTC|^WebTransport|^XSLTProcessor$|^documentPictureInPicture$/
/**
 * What writes markup in pieces, which the policy below could not read whole, and what would empty the
 * document and with it take every listener of Kettu's from it.
 */
const REWRITES = /^stream.*html|^open$/i
/**
 * What no text that becomes markup may hold, besides a frame. XML can spell any word in pieces with
 * an entity.
 */
const REFUSED = ['srcdoc', '<!entity', '<!attlist']
/** How often a page says that its height changed. */
const HEIGHT_MS = 100

type Rule = (text: string, type: string, sink: string) => string | null
interface TrustedTypes {
  createPolicy(name: string, rules: Record<string, Rule>): unknown
}

/**
 * Takes what could reach out of the page. The names go from this window, and no frame that would
 * bring them back can come into the page: none is made by name, and text that becomes markup passes
 * the policy below.
 */
function closeDoors(): void {
  const take = (from: object, names: RegExp): void => {
    for (const name of Object.getOwnPropertyNames(from)) {
      if (names.test(name)) delete (from as Record<string, unknown>)[name]
    }
  }
  take(window, TAKEN)
  for (const { prototype } of [Element, ShadowRoot, Document]) take(prototype, REWRITES)
  refuseToMakeFrames()
  refuseDroppedFrames()
  const { trustedTypes } = window as unknown as { trustedTypes?: TrustedTypes }
  // The page may replace any method of a string later on, so the policy calls the browser's own.
  const { apply } = Reflect
  const { indexOf, toLowerCase } = String.prototype
  const holds = (text: string, word: string): boolean =>
    apply(indexOf, apply(toLowerCase, text, []), [word]) >= 0
  trustedTypes?.createPolicy('default', {
    createHTML: (text, _type, sink) => {
      if (holds(sink, 'srcdoc') || holds(sink, 'document write')) return null
      for (let i = 0; i < REFUSED.length; i++) if (holds(text, REFUSED[i]!)) return null
      return holdsFrame(text) ? null : text
    },
    // An address that is code would run in whatever frame it is given to.
    createScript: (text, _type, sink) => (holds(sink, 'location') ? null : text),
    createScriptURL: (url) => url,
  })
  // A library that finds it would make a policy of its own, which this page does not allow.
  Object.defineProperty(window, 'trustedTypes', { value: undefined })
}

export function start(config: PluginFrameConfig): void {
  closeDoors()

  const { parse, stringify } = JSON
  const { apply } = Reflect
  // The port comes after the page's first code, which may have changed what these are read from.
  const { postMessage } = MessagePort.prototype
  const { stopImmediatePropagation } = Event.prototype
  const { set: setListener } = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage')!
  const read = (name: 'data' | 'ports' | 'source'): ((event: MessageEvent) => unknown) => {
    const { get } = Object.getOwnPropertyDescriptor(MessageEvent.prototype, name)!
    return (event) => apply(get!, event, [])
  }
  const dataOf = read('data')
  const portsOf = read('ports')
  const sourceOf = read('source')
  const host = window.parent
  const root = document.documentElement
  const queueError = (error: unknown): void => void setTimeout(() => Promise.reject(error))
  let post: ((said: FrameSaid) => void) | null = null
  const unsent: FrameSaid[] = []
  const say = (said: FrameSaid): void => {
    if (post) post(said)
    else if (unsent.length < KEPT) unsent.push(said)
  }

  const listeners = {
    message: new Set<(message: unknown) => void>(),
    composer: new Set<(value: FrameComposer) => void>(),
    theme: new Set<(theme: FrameTheme) => void>(),
    locale: new Set<(locale: string) => void>(),
  }
  const waiting: unknown[] = []
  const tell = <T>(those: Set<(value: T) => void>, value: T): void => {
    for (const listener of [...those]) {
      try {
        listener(value)
      } catch (error) {
        queueError(error)
      }
    }
  }
  const on = <T>(those: Set<(value: T) => void>, listener: (value: T) => void): (() => void) => {
    if (typeof listener !== 'function') throw new TypeError('The listener must be a function')
    those.add(listener)
    return () => void those.delete(listener)
  }

  let { theme, locale, composer } = config
  const params = Object.freeze({ ...config.params })
  let named: string[] = []
  const dress = (): void => {
    root.lang = locale
    root.dataset.theme = theme.mode
    root.style.colorScheme = theme.mode
    for (const name of named) if (!(name in theme.tokens)) root.style.removeProperty(name)
    named = Object.keys(theme.tokens)
    for (const name of named) root.style.setProperty(name, theme.tokens[name]!)
  }
  dress()

  const kettu = Object.freeze({
    view: config.view,
    params,
    get composer() {
      return composer
    },
    get theme() {
      return theme
    },
    get locale() {
      return locale
    },
    postMessage(message: unknown): void {
      const json = stringify(message)
      if (json === undefined) throw new TypeError('A message is JSON: it cannot be undefined')
      if (json.length > PLUGIN_FRAME_LIMITS.message)
        throw new RangeError('A message is at most 1 MB')
      say({ t: 'message', json })
    },
    onMessage(listener: (message: unknown) => void): () => void {
      const off = on(listeners.message, listener)
      const kept = waiting.splice(0)
      if (kept.length > 0) queueMicrotask(() => kept.forEach((one) => tell(listeners.message, one)))
      return off
    },
    onComposer: (listener: (value: FrameComposer) => void) => on(listeners.composer, listener),
    onTheme: (listener: (theme: FrameTheme) => void) => on(listeners.theme, listener),
    onLocale: (listener: (locale: string) => void) => on(listeners.locale, listener),
  })
  if (!config.card) Object.defineProperty(window, 'kettu', { value: kettu, enumerable: true })

  let wanted: Extract<FrameTold, { t: 'keys' }> | null = null
  const receive = (event: MessageEvent): void => {
    const told = dataOf(event) as FrameTold
    switch (told.t) {
      case 'ping':
        return say({ t: 'pong' })
      case 'composer':
        composer = told.composer
        return tell(listeners.composer, composer)
      case 'theme':
        theme = told.theme
        dress()
        return tell(listeners.theme, theme)
      case 'keys':
        return void (wanted = told)
      case 'locale':
        locale = told.locale
        dress()
        return tell(listeners.locale, locale)
      case 'message': {
        const message: unknown = parse(told.json)
        if (listeners.message.size > 0) return tell(listeners.message, message)
        if (waiting.length < KEPT) waiting.push(message)
      }
    }
  }
  const take = (event: MessageEvent): void => {
    if (post || sourceOf(event) !== host) return
    if ((dataOf(event) as { t?: unknown } | null)?.t !== FRAME_PORT) return
    apply(stopImmediatePropagation, event, [])
    const port = (portsOf(event) as MessagePort[])[0]!
    post = (said) => void apply(postMessage, port, [said])
    apply(setListener!, port, [receive])
    for (const said of unsent.splice(0)) post(said)
  }
  // Ahead of any listener of the page's, which must not get hold of the port.
  window.addEventListener('message', take, true)
  host.postMessage({ t: FRAME_READY }, '*')

  // The window tells a user who went into the page from a page that took the keyboard by itself.
  const press = (event: Event): void => void (event.isTrusted && say({ t: 'pressed' }))
  window.addEventListener('pointerdown', press, true)
  window.addEventListener('pagehide', (event) => void (event.isTrusted && say({ t: 'left' })), true)

  // Kettu's own shortcuts go to the window, which asks for them. Only the user's typing counts, and
  // it is read with the browser's own functions, so the page cannot say another key was typed.
  const typed = (name: keyof KeyboardEvent): ((event: KeyboardEvent) => unknown) => {
    const { get } = Object.getOwnPropertyDescriptor(KeyboardEvent.prototype, name)!
    return (event) => apply(get!, event, [])
  }
  const keyOf = typed('key')
  const codeOf = typed('code')
  const shiftOf = typed('shiftKey')
  const ctrlOf = typed('ctrlKey')
  const metaOf = typed('metaKey')
  const altOf = typed('altKey')
  const repeatOf = typed('repeat')
  window.addEventListener(
    'keydown',
    (event) => {
      if (!wanted || !event.isTrusted || event.isComposing) return
      const key = {
        key: keyOf(event) as string,
        code: codeOf(event) as string,
        shiftKey: shiftOf(event) as boolean,
        ctrlKey: ctrlOf(event) as boolean,
        metaKey: metaOf(event) as boolean,
        altKey: altOf(event) as boolean,
        repeat: repeatOf(event) as boolean,
      }
      const { platform, keys } = wanted
      if (!keys.some((shortcut) => matchesShortcutEvent(key, shortcut, platform))) return
      event.preventDefault()
      apply(stopImmediatePropagation, event, [])
      say({ t: 'key', key })
    },
    true,
  )

  // What the plugin's author has to know: the page has no console the user sees.
  window.addEventListener('error', (event) => {
    if (event.message) say({ t: 'log', text: `${event.message} (line ${event.lineno})` })
  })
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason as { message?: unknown } | null
    say({ t: 'log', text: String(reason?.message ?? event.reason) })
  })
  // The browser says it once for each policy the document has.
  let blocked = ''
  document.addEventListener('securitypolicyviolation', (event) => {
    const what = event.blockedURI || event.sourceFile || 'something inline'
    const text = `Blocked by the page's policy: ${what} (${event.effectiveDirective})`
    if (text !== blocked) say({ t: 'log', text: (blocked = text) })
  })

  // The page stays where it is: a link to an address would only lose it.
  window.addEventListener('click', (event) => {
    if (event.defaultPrevented) return
    const target = event.target instanceof Element ? event.target : null
    const link = target?.closest('a[href]')
    if (link && !link.getAttribute('href')!.startsWith('#')) event.preventDefault()
    // A sandboxed form is never sent and never says so; its own listener hears of it here.
    const button = target?.closest<HTMLButtonElement | HTMLInputElement>('button, input')
    const { form } = button ?? {}
    if (!form || !['submit', 'image'].includes(button!.type) || button!.disabled) return
    event.preventDefault()
    if (!form.noValidate && !button!.formNoValidate && !form.reportValidity()) return
    form.dispatchEvent(
      new SubmitEvent('submit', { submitter: button!, bubbles: true, cancelable: true }),
    )
  })

  if (!config.fit) return
  let height = 0
  let timer = 0
  new ResizeObserver(() => {
    timer ||= window.setTimeout(() => {
      timer = 0
      const px = Math.ceil(root.getBoundingClientRect().height)
      if (px !== height) say({ t: 'height', px: (height = px) })
    }, HEIGHT_MS)
  }).observe(root)
}
