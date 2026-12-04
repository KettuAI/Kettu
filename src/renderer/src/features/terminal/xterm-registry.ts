import type { ITheme, Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { isBotWorkSession } from '@shared/bots'
import { TERMINAL_FLOW } from '@shared/terminal-host'
import { emitAppEvent } from '@renderer/app/events'
import { openSessionLink } from '@renderer/features/session/open-link'
import { createCssColorResolver } from '@renderer/lib/css-color'
import { notifyTerminal, terminals } from '@renderer/lib/host'
import { isMac, isMod, isWeb } from '@renderer/lib/platform'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { holdsTerminalInput, setSink, useTerminalsStore } from '@renderer/stores/terminals'
import { onColorsChange } from '@renderer/stores/themes'
import { terminalFontStack } from './font-stack'
import { attachShellIntegration, type ShellIntegration } from './shell-integration'
import { createTerminalKeyController } from './terminal-keys'
import { MODERN_UNICODE_PROVIDER, MODERN_UNICODE_VERSION } from './unicode-provider'

// One xterm.js instance per terminal for the terminal's whole life. A tab that is hidden, or a
// project that is not shown, keeps its instance; only its element leaves the page, so switching
// back costs no replay and the scrollback stays intact. A small LRU pool retains recently used
// WebGL contexts across tab and panel switches to avoid shader recompilation and flash on return.

/** Maximum live WebGL2 contexts retained in the pool (well below Chromium's ~16 context limit). */
const MAX_WEBGL_CONTEXTS = 4
const webglPool: Instance[] = []

type Modules = {
  Terminal: typeof import('@xterm/xterm').Terminal
  FitAddon: typeof import('@xterm/addon-fit').FitAddon
  WebglAddon: typeof import('@xterm/addon-webgl').WebglAddon
  WebLinksAddon: typeof import('@xterm/addon-web-links').WebLinksAddon
}

let modules: Promise<Modules> | null = null

function loadModules(): Promise<Modules> {
  modules ??= Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/addon-webgl'),
    import('@xterm/addon-web-links'),
    import('@xterm/xterm/css/xterm.css'),
    loadFont(),
  ]).then(([xterm, fit, webgl, links]) => ({
    Terminal: xterm.Terminal,
    FitAddon: fit.FitAddon,
    WebglAddon: webgl.WebglAddon,
    WebLinksAddon: links.WebLinksAddon,
  }))
  return modules
}

export interface Instance {
  id: string
  term: Terminal
  fit: FitAddon
  element: HTMLDivElement
  container: HTMLElement | null
  savedScroll: { atBottom: boolean; viewportY: number } | null
  visible: boolean
  size: { cols: number; rows: number }
  /** The WebGL renderer while active or pooled, and the canvas its context is on. */
  webgl: { addon: { dispose(): void }; canvas: HTMLCanvasElement | null } | null
  /** OSC 133 command prompt tracker, when attached. */
  shellIntegration?: ShellIntegration
}

const instances = new Map<string, Promise<Instance>>()
const ready = new Map<string, Instance>()

/** xterm.js parses hex and comma rgb()/rgba() cleanly, so normalize modern CSS theme colors. */
function readTheme(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const resolver = createCssColorResolver({
    root: document.documentElement,
    resolveVar: (name) => css.getPropertyValue(name).trim(),
  })
  try {
    const v = (name: string) => {
      const raw = css.getPropertyValue(name).trim()
      return raw ? (resolver.resolve(raw) ?? raw) : ''
    }
    return {
      background: v('--terminal-background'),
      foreground: v('--terminal-foreground'),
      cursor: v('--terminal-cursor'),
      cursorAccent: v('--terminal-background'),
      selectionBackground: v('--terminal-selection'),
      selectionInactiveBackground: v('--terminal-selection-inactive'),
      scrollbarSliderBackground: v('--terminal-scrollbar'),
      scrollbarSliderHoverBackground: v('--terminal-scrollbar-hover'),
      scrollbarSliderActiveBackground: v('--terminal-scrollbar-active'),
      black: v('--ansi-black'),
      red: v('--ansi-red'),
      green: v('--ansi-green'),
      yellow: v('--ansi-yellow'),
      blue: v('--ansi-blue'),
      magenta: v('--ansi-magenta'),
      cyan: v('--ansi-cyan'),
      white: v('--ansi-white'),
      brightBlack: v('--ansi-bright-black'),
      brightRed: v('--ansi-bright-red'),
      brightGreen: v('--ansi-bright-green'),
      brightYellow: v('--ansi-bright-yellow'),
      brightBlue: v('--ansi-bright-blue'),
      brightMagenta: v('--ansi-bright-magenta'),
      brightCyan: v('--ansi-bright-cyan'),
      brightWhite: v('--ansi-bright-white'),
    }
  } finally {
    resolver.dispose()
  }
}

function fontFamily(): string {
  const theme =
    getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'
  return terminalFontStack(useSettingsStore.getState().settings.terminal.fontFamily, theme)
}

/** xterm.js measures its cells as a terminal opens, so the face must be loaded by then. */
async function loadFont(): Promise<void> {
  const size = useSettingsStore.getState().settings.terminal.fontSize
  try {
    await document.fonts.load(`${size}px ${fontFamily()}`)
  } catch (error) {
    console.warn('Terminal font unavailable; using a fallback', error)
  }
}

let watching = false

/** A face must load before xterm.js measures it, so the instances follow once it has. */
function syncFontFamily(): void {
  void loadFont().then(() => {
    const family = fontFamily()
    for (const instance of ready.values()) {
      if (instance.term.options.fontFamily === family) continue
      instance.term.options.fontFamily = family
      if (instance.visible) fitNow(instance)
    }
  })
}

/** Follows the colors, the font and removed terminals for every instance. */
function watchOnce(): void {
  if (watching) return
  watching = true
  onColorsChange(() => {
    const theme = readTheme()
    for (const instance of ready.values()) instance.term.options.theme = theme
    // A theme may name another face for code.
    syncFontFamily()
  })
  useSettingsStore.subscribe((state, previous) => {
    const size = state.settings.terminal.fontSize
    if (size !== previous.settings.terminal.fontSize) {
      for (const instance of ready.values()) {
        instance.term.options.fontSize = size
        if (instance.visible) fitNow(instance)
      }
    }
    if (
      state.settings.terminal.fontFamily !== previous.settings.terminal.fontFamily ||
      state.settings.appearance.fonts.code !== previous.settings.appearance.fonts.code ||
      state.settings.appearance.fonts.codeCjk !== previous.settings.appearance.fonts.codeCjk
    ) {
      syncFontFamily()
    }
  })
  useTerminalsStore.subscribe((state, previous) => {
    for (const id of Object.keys(previous.byId)) if (!(id in state.byId)) dispose(id)
  })
}

/**
 * Opens an http(s) URL Mod-clicked in a terminal through session link routing, using the
 * terminal's owning session when it has one. Mod-click is the terminal's primary link gesture, so
 * it opens at the default planned destination (including localhost in the session browser).
 */
function isTerminalReadOnly(id: string): boolean {
  const terminal = useTerminalsStore.getState().byId[id]
  const sessionId = terminal?.sessionId ?? terminal?.owner?.sessionId
  if (!sessionId) return false
  return isBotWorkSession(useSessionsStore.getState().byId[sessionId])
}

export function openTerminalLink(
  terminalId: string,
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>,
  uri: string,
): boolean {
  if (!isMod(event) || !/^https?:\/\//i.test(uri)) return false
  const terminal = useTerminalsStore.getState().byId[terminalId]
  const sessionId = terminal?.sessionId ?? terminal?.owner?.sessionId ?? null
  const readOnly = sessionId ? isBotWorkSession(useSessionsStore.getState().byId[sessionId]) : false
  return openSessionLink(uri, readOnly ? null : sessionId, { other: readOnly })
}

export function getInstance(id: string): Promise<Instance> {
  const existing = instances.get(id)
  if (existing) return existing
  const created = create(id)
  instances.set(id, created)
  return created
}

async function create(id: string): Promise<Instance> {
  const m = await loadModules()
  watchOnce()
  const term = new m.Terminal({
    allowProposedApi: true,
    scrollback: isWeb ? Math.min(TERMINAL_FLOW.scrollback, 2_000) : TERMINAL_FLOW.scrollback,
    fontFamily: fontFamily(),
    fontSize: useSettingsStore.getState().settings.terminal.fontSize,
    fontWeight: '400',
    fontWeightBold: '600',
    lineHeight: 1.32,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    smoothScrollDuration: 100,
    overviewRuler: { width: 8 },
    cursorStyle: 'bar',
    cursorWidth: 2,
    cursorBlink: true,
    cursorInactiveStyle: 'outline',
    macOptionIsMeta: false,
    theme: readTheme(),
    rightClickSelectsWord: false,
  })
  // Register modern Unicode 15+ widths and grapheme joining for emoji, flags, and CJK.
  if (term.unicode) {
    term.unicode.register(MODERN_UNICODE_PROVIDER)
    term.unicode.activeVersion = MODERN_UNICODE_VERSION
  }
  const shellIntegration = attachShellIntegration(term)
  const fit = new m.FitAddon()
  term.loadAddon(fit)
  term.loadAddon(
    new m.WebLinksAddon((event, uri) => {
      openTerminalLink(id, event, uri)
    }),
  )
  const element = document.createElement('div')
  element.className = 'size-full'
  element.dataset.terminal = id
  const instance: Instance = {
    id,
    term,
    fit,
    element,
    container: null,
    savedScroll: null,
    visible: false,
    size: { cols: 0, rows: 0 },
    webgl: null,
    shellIntegration,
  }

  const keys = createTerminalKeyController({
    isMac,
    ctrlCopyPaste: () => useSettingsStore.getState().settings.terminal.ctrlCopyPaste,
    holdsInput: () => holdsTerminalInput(id),
    readOnly: () => isTerminalReadOnly(id),
    hasSelection: () => instance.term.hasSelection(),
    getSelection: () => instance.term.getSelection(),
    clearSelection: () => instance.term.clearSelection(),
    copy: () =>
      void copySelection(instance).catch((error: unknown) => console.warn('Copy failed', error)),
    paste: () =>
      void pasteClipboard(instance).catch((error: unknown) => console.warn('Paste failed', error)),
    askSelection: () => {
      askAboutSelection(instance)
    },
    openSearch: () => {
      emitAppEvent({ kind: 'find-in-terminal', terminalId: id })
    },
    jumpCommand: (direction) => shellIntegration.jump(direction),
    notifyHeld: () => held(instance),
  })

  term.attachCustomKeyEventHandler((event) => keys.handleKey(event))
  // Keystrokes use one-way fire-and-forget messages to avoid per-key RPC round-trips.
  term.onData((data) => {
    if (isTerminalReadOnly(id)) return
    notifyTerminal('terminals.input', { id, data })
  })
  // While an agent's turn uses the terminal, keys are held back in keyHandler. onData also carries
  // xterm.js's answers to the program, such as focus and cursor reports, so IME text and pastes are
  // held back as they start instead; xterm.js stops a paste event's propagation, hence the capture.
  // The capture handler also suppresses duplicate native paste events after Ctrl+V / Ctrl+Shift+V.
  element.addEventListener(
    'paste',
    (event) => {
      keys.handlePaste(event)
    },
    true,
  )
  element.addEventListener(
    'compositionstart',
    (event) => {
      if (!holdsTerminalInput(id) && !isTerminalReadOnly(id)) return
      // Leaving the field ends the composition before any of its text is sent.
      ;(event.target as HTMLElement | null)?.blur()
      held(instance)
      requestAnimationFrame(() => term.focus())
    },
    true,
  )

  // Output written before the replay arrives would be duplicated by it, so it waits.
  let unacked = 0
  let replayed = false
  const early: string[] = []
  const write = (data: string) => {
    term.write(data, () => {
      unacked += data.length
      if (unacked >= TERMINAL_FLOW.ackChars) {
        const chars = unacked
        unacked = 0
        notifyTerminal('terminals.ack', { id, chars })
      }
    })
    if (!instance.visible) markActivity(id)
  }
  setSink(
    id,
    (data) => {
      if (replayed) write(data)
      else early.push(data)
    },
    // Another host's terminal, attached again or caught up after falling behind.
    (replay) => {
      term.reset()
      term.write(replay)
    },
  )
  try {
    const { replay } = await terminals('terminals.attach', { id })
    if (replay) term.write(replay)
  } catch {
    // A terminal the host no longer knows: the tab shows it as stopped.
  }
  replayed = true
  for (const data of early.splice(0)) write(data)

  ready.set(id, instance)
  return instance
}

function markActivity(id: string): void {
  const t = useTerminalsStore.getState().byId[id]
  if (!t || t.activity) return
  useTerminalsStore.setState((s) => ({ byId: { ...s.byId, [id]: { ...t, activity: true } } }))
}

function clearActivity(id: string): void {
  const t = useTerminalsStore.getState().byId[id]
  if (!t || !t.activity) return
  useTerminalsStore.setState((s) => ({ byId: { ...s.byId, [id]: { ...t, activity: false } } }))
}

function captureScroll(term: Terminal): { atBottom: boolean; viewportY: number } | null {
  const active = term.buffer?.active
  if (!active) return null
  return { atBottom: active.viewportY >= active.baseY, viewportY: active.viewportY }
}

function restoreScroll(
  term: Terminal,
  scroll: { atBottom: boolean; viewportY: number } | null,
): void {
  if (!scroll) return
  if (scroll.atBottom) {
    if (typeof term.scrollToBottom === 'function') term.scrollToBottom()
  } else if (typeof term.scrollToLine === 'function') {
    term.scrollToLine(scroll.viewportY)
  }
}

/**
 * Opens the instance in a container the first time, and moves it there afterwards; with `webgl`,
 * it draws with a pooled WebGL2 context. Preserves scroll position across reparenting
 * (such as moving between side and bottom docks).
 */
export function mount(instance: Instance, container: HTMLElement, webgl: boolean): void {
  const scroll = instance.savedScroll
  instance.savedScroll = null
  instance.container = container
  container.appendChild(instance.element)
  if (!instance.term.element) instance.term.open(instance.element)
  instance.visible = true
  clearActivity(instance.id)
  if (webgl) {
    if (instance.webgl) touchWebglPool(instance)
    else void loadWebgl(instance)
  }
  const resized = fitNow(instance)
  restoreScroll(instance.term, scroll)
  if (typeof instance.term.refresh === 'function' && instance.term.rows > 0) {
    instance.term.refresh(0, instance.term.rows - 1)
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (!instance.visible || instance.container !== container) return
      if (fitNow(instance) || resized) restoreScroll(instance.term, scroll)
    })
  }
}

/**
 * Takes the instance off the page while keeping its buffer, scroll position, and pooled WebGL
 * context so returning to this tab paints immediately without context rebuild flicker.
 */
export function unmount(instance: Instance, container?: HTMLElement | null): void {
  if (container && instance.container !== container) return
  instance.savedScroll = captureScroll(instance.term)
  instance.visible = false
  instance.container = null
  instance.element.remove()
}

function touchWebglPool(instance: Instance): void {
  const idx = webglPool.indexOf(instance)
  if (idx !== -1) webglPool.splice(idx, 1)
  webglPool.push(instance)
}

function removeFromWebglPool(instance: Instance): void {
  const idx = webglPool.indexOf(instance)
  if (idx !== -1) webglPool.splice(idx, 1)
}

function evictWebglIfFull(): void {
  while (webglPool.length >= MAX_WEBGL_CONTEXTS) {
    // Prefer evicting the oldest hidden instance; never evict a visible terminal.
    const victim = webglPool.find((candidate) => !candidate.visible)
    if (!victim) break
    releaseWebgl(victim)
  }
}

async function loadWebgl(instance: Instance): Promise<void> {
  const m = await loadModules()
  // Hidden again, or another call loaded it, while the modules loaded.
  if (!instance.visible || instance.webgl) return
  evictWebglIfFull()
  const screen = instance.term.element
  const before = new Set(screen?.querySelectorAll('canvas'))
  try {
    const addon = new m.WebglAddon()
    // On a lost context, xterm.js falls back to its DOM renderer and keeps the buffer; the next
    // time the terminal shows, it tries WebGL again.
    addon.onContextLoss(() => {
      addon.dispose()
      if (instance.webgl?.addon === addon) {
        instance.webgl = null
        removeFromWebglPool(instance)
      }
    })
    instance.term.loadAddon(addon)
    // The renderer's own canvas, beside the 2D one it adds for links; both have their context
    // by now, so asking for WebGL here creates none.
    const canvas = [...(screen?.querySelectorAll('canvas') ?? [])].find(
      (c) => !before.has(c) && c.getContext('webgl2') !== null,
    )
    instance.webgl = { addon, canvas: canvas ?? null }
    touchWebglPool(instance)
  } catch (error) {
    console.warn('WebGL renderer unavailable; using the DOM renderer', error)
  }
}

function releaseWebgl(instance: Instance): void {
  removeFromWebglPool(instance)
  const webgl = instance.webgl
  if (!webgl) return
  instance.webgl = null
  webgl.addon.dispose()
  // A disposed renderer leaves its context to the garbage collector, which the page's limit on
  // live contexts still counts until then.
  webgl.canvas?.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
}

/**
 * The side panel glides its pane open and closed, and a terminal inside it that fits on the way
 * would tell its shell a width of a few columns. It fits once the glide ends; a bottom-docked
 * terminal sits in `#content` and keeps fitting freely while the side panel glides.
 */
function isGliding(instance: Instance): boolean {
  return (
    instance.element.closest('.kettu-pane-area[data-glide] > [data-panel]:not(#content)') !== null
  )
}

export function fitNow(instance: Instance): boolean {
  if (!instance.visible || !instance.element.isConnected || isGliding(instance)) return false
  const dims = instance.fit.proposeDimensions()
  if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) return false
  const cols = Math.max(2, Math.min(1000, dims.cols))
  const rows = Math.max(1, Math.min(1000, dims.rows))
  if (cols === instance.size.cols && rows === instance.size.rows) return false
  const scroll = captureScroll(instance.term)
  instance.size = { cols, rows }
  instance.term.resize(cols, rows)
  if (scroll?.atBottom && typeof instance.term.scrollToBottom === 'function') {
    instance.term.scrollToBottom()
  }
  void terminals('terminals.resize', { id: instance.id, cols, rows }).catch(() => undefined)
  return true
}

function dispose(id: string): void {
  const pending = instances.get(id)
  instances.delete(id)
  ready.delete(id)
  setSink(id, null)
  void pending?.then((instance) => {
    instance.shellIntegration?.dispose()
    releaseWebgl(instance)
    instance.element.remove()
    instance.term.dispose()
  })
}

export async function copySelection(instance: Instance): Promise<void> {
  const text = instance.term.getSelection()
  if (text) await navigator.clipboard.writeText(text)
}

export async function pasteClipboard(instance: Instance): Promise<void> {
  if (holdsTerminalInput(instance.id) || isTerminalReadOnly(instance.id)) return held(instance)
  const text = await navigator.clipboard.readText()
  if (!text) return
  instance.term.paste(text)
}

/** Typing an agent's turn held back, at the terminal's cursor in the window's coordinates. */
export type HeldListener = (at: { x: number; y: number }) => void
const heldListeners = new Map<string, HeldListener>()

/** Hears the typing held back in a terminal, for the bubble at its cursor; returns the unsubscribe. */
export function onHeld(id: string, listener: HeldListener): () => void {
  heldListeners.set(id, listener)
  return () => {
    if (heldListeners.get(id) === listener) heldListeners.delete(id)
  }
}

function held(instance: Instance): void {
  const { term, element } = instance
  const box = element.getBoundingClientRect()
  const cell = {
    width: box.width / Math.max(1, term.cols),
    height: box.height / Math.max(1, term.rows),
  }
  const cursor = term.buffer.active
  heldListeners.get(instance.id)?.({
    x: box.left + (cursor.cursorX + 0.5) * cell.width,
    y: box.top + cursor.cursorY * cell.height,
  })
}

/** The selection as a fenced block for the composer. */
export function askAboutSelection(instance: Instance): boolean {
  if (isTerminalReadOnly(instance.id)) return false
  const text = instance.term.getSelection().replace(/\s+$/, '')
  if (!text) return false
  const fence = text.includes('```') ? '````' : '```'
  emitAppEvent({
    kind: 'insert-into-composer',
    sessionId: null,
    text: `${fence}\n${text}\n${fence}\n`,
  })
  instance.term.clearSelection()
  return true
}
