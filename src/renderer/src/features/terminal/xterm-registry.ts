import type { ILinkHandler, ITheme, Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import { isSummaryBotWorkReadOnly } from '@renderer/stores/bots'
import { isTerminalControlKey, matchesShortcutEvent, resolveShortcut } from '@shared/shortcuts'
import { DEFAULT_TERMINAL_SIZE, TERMINAL_FLOW } from '@shared/terminal-host'
import { TerminalInputQueue, TerminalReplayGate } from '@shared/terminal-input'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import { openSessionLink } from '@renderer/features/session/open-link'
import { isShellResizing } from '@renderer/features/shell/shell-resize'
import { copyOrTell, tellPasteBlocked } from '@renderer/lib/clipboard'
import { ClipboardBlocked, readClipboardText } from '@renderer/lib/clipboard-access'
import { createCssColorResolver } from '@renderer/lib/css-color'
import { notifyTerminal, terminalHost, terminals } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { isMac, isMod, isWeb, platform } from '@renderer/lib/platform'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { holdsTerminalInput, setSink, useTerminalsStore } from '@renderer/stores/terminals'
import { onColorsChange } from '@renderer/stores/themes'
import { attachShellIntegration, type ShellIntegration } from './shell-integration'
import { createTerminalKeyController, terminalPasteShortcut } from './terminal-keys'
import {
  loadTerminalFont,
  setLiveTerminalSizeProvider,
  setWebglAvailable,
  TERMINAL_LINE_HEIGHT,
  TERMINAL_OVERVIEW_RULER_WIDTH,
  terminalFontFamily,
} from './terminal-size'
import { MODERN_UNICODE_PROVIDER, MODERN_UNICODE_VERSION } from './unicode-provider'
import { sharedWebglPolicy } from './webgl-policy'

// 终端实例注册表：保留当前可见终端及最近使用的一小批隐藏 xterm.js 实例，避免频繁切标签页时重复重放；
// 超出离屏 LRU 上限的非 stale 实例会主动 detach 宿主数据流并释放内存，再次切回时通过宿主 replay 恢复。

/** Maximum live WebGL2 contexts retained in the pool (well below Chromium's ~16 context limit). */
const MAX_WEBGL_CONTEXTS = 4
const webglPool: Instance[] = []
let graphicsCheck: Promise<boolean> | null = null

function checkHardwareAcceleration(): Promise<boolean> {
  if (sharedWebglPolicy.isDisabledForSession()) return Promise.resolve(false)
  graphicsCheck ??= (async () => {
    try {
      const status = await window.kettu?.graphics?.get?.()
      if (status && status.active === false) {
        sharedWebglPolicy.disableForSession('hardware-acceleration-disabled')
        setWebglAvailable(false)
        return false
      }
    } catch {
      // Non-desktop or unavailable graphics IPC: keep WebGL enabled until proven unstable.
    }
    return true
  })()
  return graphicsCheck
}

function refreshVisibleDomTerminals(): void {
  for (const instance of ready.values()) {
    if (instance.disposed || !instance.visible) continue
    fitNow(instance)
    if (typeof instance.term.refresh === 'function' && instance.term.rows > 0) {
      instance.term.refresh(0, instance.term.rows - 1)
    }
  }
}

/**
 * Disables WebGL for all terminals for the rest of this renderer session and cleanly falls back
 * any active WebGL terminals to xterm's DOM renderer (#13187).
 */
export function disableTerminalWebgl(reason = 'webgl-fallback'): void {
  sharedWebglPolicy.disableForSession(reason)
  setWebglAvailable(false)
  for (const instance of [...webglPool]) {
    releaseWebgl(instance, { skipLoseContext: true })
  }
  refreshVisibleDomTerminals()
}

sharedWebglPolicy.onDisabled(() => {
  setWebglAvailable(false)
  for (const instance of [...webglPool]) {
    releaseWebgl(instance, { skipLoseContext: true })
  }
})

/** 允许同时驻留内存的隐藏（离屏）xterm.js 实例上限，超出时按 LRU 释放并取消宿主数据订阅。 */
export const MAX_HIDDEN_INSTANCES = 6
const hiddenPool: string[] = []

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
    loadTerminalFont(),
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
  /** Ordered sender for chunked pastes and single-chunk typing. */
  inputQueue?: TerminalInputQueue
  /** Coordinates attach/replay/live phases and suppresses historical query replies. */
  replayGate?: TerminalReplayGate
  /** 防止异步创建与销毁竞态下重复调用 dispose。 */
  disposed?: boolean
}

const instances = new Map<string, Promise<Instance>>()
const ready = new Map<string, Instance>()

setLiveTerminalSizeProvider((panel, split) => {
  if (split) return null
  const store = useTerminalsStore.getState()
  const rightId = store.split[panel] ?? null
  const preferredId =
    rightId && store.focusedSide[panel] === 'right' ? rightId : (store.active[panel] ?? null)
  const candidates = preferredId ? [ready.get(preferredId), ...ready.values()] : [...ready.values()]
  const seen = new Set<Instance>()
  for (const instance of candidates) {
    if (!instance || seen.has(instance)) continue
    seen.add(instance)
    if (!instance.visible || !instance.element.isConnected || isGlidingClosed(instance)) continue
    const host =
      instance.element.closest('[data-bottom-terminal]') ??
      instance.element.closest('[data-side-panel]')
    if (!host) continue
    const hostPanel =
      host.getAttribute('data-bottom-terminal') ?? host.getAttribute('data-side-panel')
    if (hostPanel !== panel) continue
    const dims = instance.fit.proposeDimensions()
    if (!dims || !Number.isFinite(dims.cols) || !Number.isFinite(dims.rows)) continue
    return {
      cols: Math.max(2, Math.min(1000, dims.cols)),
      rows: Math.max(1, Math.min(1000, dims.rows)),
    }
  }
  return null
})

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
      // The line beside the scrollbar; xterm.js draws it in a light color unless told otherwise.
      overviewRulerBorder: v('--terminal-background'),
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

let watching = false

/** A face must load before xterm.js measures it, so the instances follow once it has. */
function syncFontFamily(): void {
  void loadTerminalFont().then(() => {
    const family = terminalFontFamily()
    for (const instance of ready.values()) {
      if (instance.term.options.fontFamily === family) continue
      instance.term.options.fontFamily = family
      if (instance.visible) fitNow(instance)
    }
  })
}

function readCursorStyle(): 'bar' | 'block' | 'underline' {
  const raw = getComputedStyle(document.documentElement)
    .getPropertyValue('--terminal-cursor-style')
    .trim()
  if (raw === 'block' || raw === 'underline') return raw
  return 'bar'
}

/** Follows the colors, the font and removed terminals for every instance. */
function watchOnce(): void {
  if (watching) return
  watching = true
  onColorsChange(() => {
    const theme = readTheme()
    const cursorStyle = readCursorStyle()
    for (const instance of ready.values()) {
      instance.term.options.theme = theme
      instance.term.options.cursorStyle = cursorStyle
    }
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
  return isSummaryBotWorkReadOnly(useSessionsStore.getState().byId[sessionId])
}

export function openTerminalLink(
  terminalId: string,
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>,
  uri: string,
): boolean {
  if (!isMod(event)) return false
  return routeTerminalLink(terminalId, uri)
}

/**
 * Opens the links a program marks itself (OSC 8), whose text may differ from their address: a
 * plain click is enough, and "Open link?" always shows the address first. Without a handler,
 * xterm.js opens an empty window before giving it the address, which main blocks.
 */
export function terminalLinkHandler(terminalId: string): ILinkHandler {
  return {
    activate: (event, uri) => {
      if (event.button === 0) routeTerminalLink(terminalId, uri, true)
    },
  }
}

function routeTerminalLink(terminalId: string, uri: string, ask = false): boolean {
  if (!/^https?:\/\//i.test(uri)) return false
  const terminal = useTerminalsStore.getState().byId[terminalId]
  const sessionId = terminal?.sessionId ?? terminal?.owner?.sessionId ?? null
  const readOnly = sessionId
    ? isSummaryBotWorkReadOnly(useSessionsStore.getState().byId[sessionId])
    : false
  return openSessionLink(uri, readOnly ? null : sessionId, { other: readOnly, ask })
}

export function getInstance(id: string): Promise<Instance> {
  const existing = instances.get(id)
  if (existing) return existing
  const token = { current: null as Promise<Instance> | null }
  const created = create(id, token)
  token.current = created
  instances.set(id, created)
  return created
}

async function create(id: string, token: { current: Promise<Instance> | null }): Promise<Instance> {
  const isCurrent = () => token.current !== null && instances.get(id) === token.current
  const m = await loadModules()
  watchOnce()
  const term = new m.Terminal({
    allowProposedApi: true,
    cols: DEFAULT_TERMINAL_SIZE.cols,
    rows: DEFAULT_TERMINAL_SIZE.rows,
    scrollback: isWeb ? Math.min(TERMINAL_FLOW.scrollback, 2_000) : TERMINAL_FLOW.scrollback,
    fontFamily: terminalFontFamily(),
    fontSize: useSettingsStore.getState().settings.terminal.fontSize,
    fontWeight: '400',
    fontWeightBold: '600',
    lineHeight: TERMINAL_LINE_HEIGHT,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    smoothScrollDuration: 100,
    overviewRuler: { width: TERMINAL_OVERVIEW_RULER_WIDTH },
    cursorStyle: readCursorStyle(),
    cursorWidth: 2,
    cursorBlink: true,
    cursorInactiveStyle: 'outline',
    macOptionIsMeta: false,
    theme: readTheme(),
    rightClickSelectsWord: false,
    linkHandler: terminalLinkHandler(id),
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
    // A browser lets the page have what its own paste brings, even where it may not read the clipboard.
    pastesItself: isWeb,
    paste: () =>
      void pasteClipboard(instance).catch((error: unknown) => console.warn('Paste failed', error)),
    askSelection: () => {
      askAboutSelection(instance)
    },
    openSearch: () => {
      emitAppEvent({ kind: 'find-in-terminal', terminalId: id })
    },
    isToggleTerminalKey: (event) => {
      const binding = resolveShortcut(
        'toggleTerminal',
        useSettingsStore.getState().settings.shortcuts?.overrides,
      )
      return (
        !isTerminalControlKey(binding, platform) && matchesShortcutEvent(event, binding, platform)
      )
    },
    jumpCommand: (direction) => shellIntegration.jump(direction),
    notifyHeld: () => held(instance),
  })

  const inputQueue = new TerminalInputQueue({
    notify: (data) => notifyTerminal('terminals.input', { id, data }),
    request: (data) => terminals('terminals.input', { id, data }),
    onError: () => {
      toast(i18n.t('terminal:view.pasteFailed'), undefined, { tone: 'warning' })
    },
  })
  const replayGate = new TerminalReplayGate(terminalHost(id) === null)
  instance.inputQueue = inputQueue
  instance.replayGate = replayGate

  term.attachCustomKeyEventHandler((event) => keys.handleKey(event))
  // Keystrokes use one-way fire-and-forget messages; oversized pastes chunk and serialize via
  // request-response so nothing is silently dropped or reordered.
  term.onData((data) => {
    if (isTerminalReadOnly(id)) return
    const filtered = replayGate.filterInput(data)
    if (!filtered) return
    inputQueue.send(filtered)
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

  // Track attach/replay phases so replay parses at the PTY's exact size before mount fits,
  // local FIFO pre-attach data is not duplicated, and post-attach bursts stay ordered.
  let unacked = 0
  const ack = (chars: number) => {
    unacked += chars
    if (unacked >= TERMINAL_FLOW.ackChars) {
      const send = unacked
      unacked = 0
      notifyTerminal('terminals.ack', { id, chars: send })
    }
  }
  const write = (data: string) => {
    if (instance.disposed) return
    term.write(data, () => {
      ack(data.length)
    })
    if (!instance.visible) markActivity(id)
  }
  if (!isCurrent()) {
    disposeInstance(instance)
    return instance
  }

  setSink(
    id,
    (data) => replayGate.onData(data, ack, write),
    // Another host's terminal, attached again or caught up after falling behind.
    (replay) => {
      if (instance.disposed) return
      replayGate.onStreamReplay(
        replay,
        (chunk, done) => {
          term.reset()
          if (!chunk) {
            done()
            return
          }
          term.write(chunk, done)
        },
        write,
      )
    },
  )
  let attached = false
  try {
    const { replay, cols, rows, replayed } = await terminals('terminals.attach', { id })
    attached = true
    if (isCurrent()) {
      const validCols =
        typeof cols === 'number' && Number.isInteger(cols) && cols >= 2 && cols <= 1000
          ? cols
          : null
      const validRows =
        typeof rows === 'number' && Number.isInteger(rows) && rows >= 1 && rows <= 1000
          ? rows
          : null
      if (validCols !== null && validRows !== null) {
        if (term.cols !== validCols || term.rows !== validRows) {
          term.resize(validCols, validRows)
        }
        instance.size = { cols: validCols, rows: validRows }
      }
      // Wait for xterm to finish parsing `replay` at the PTY's dimensions before `mount()`
      // resizes to the viewport, suppressing terminal query replies for already-seen history.
      await replayGate.beginAttachReplay(replay, replayed !== false, (chunk, done) => {
        term.write(chunk, done)
      })
    }
  } catch {
    // A terminal the host no longer knows: the tab shows it as stopped.
  }
  if (!isCurrent()) {
    // 创建期间已被销毁或替换：避免残留在 ready 中，若无新实例接管则退订宿主数据流。
    if (attached && !instances.has(id)) notifyTerminal('terminals.detach', { id })
    disposeInstance(instance)
    return instance
  }
  replayGate.enterLive(write)

  ready.set(id, instance)
  // 注册在调用方 .then(mount) 之后：若视图在创建期间已切走从未 mount，则纳入离屏 LRU 池管理。
  void token.current?.then(() => {
    if (!instance.visible && ready.get(id) === instance) {
      touchHiddenPool(id)
      evictHiddenIfFull()
    }
  })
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

function finishMount(
  instance: Instance,
  container: HTMLElement,
  scroll: { atBottom: boolean; viewportY: number } | null,
): void {
  if (instance.disposed || !instance.visible || instance.container !== container) return
  const resized = fitNow(instance)
  restoreScroll(instance.term, scroll)
  if (typeof instance.term.refresh === 'function' && instance.term.rows > 0) {
    instance.term.refresh(0, instance.term.rows - 1)
  }
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (instance.disposed || !instance.visible || instance.container !== container) return
      if (fitNow(instance) || resized) restoreScroll(instance.term, scroll)
    })
  }
}

/**
 * Opens the instance in a container the first time, and moves it there afterwards; with `webgl`,
 * it draws with a pooled WebGL2 context. Preserves scroll position across reparenting
 * (such as moving between side and bottom docks).
 */
export function mount(instance: Instance, container: HTMLElement, webgl: boolean): void {
  if (instance.disposed) return
  const scroll = instance.savedScroll
  instance.savedScroll = null
  instance.container = container
  container.appendChild(instance.element)
  if (!instance.term.element) instance.term.open(instance.element)
  instance.visible = true
  removeFromHiddenPool(instance.id)
  clearActivity(instance.id)
  if (webgl && sharedWebglPolicy.isAllowed()) {
    if (instance.webgl) {
      touchWebglPool(instance)
      finishMount(instance, container, scroll)
    } else {
      // Wait for WebGL attachment (one microtask when modules are cached) before the first fit so
      // we never bounce from DOM cell width to WebGL cell width and still abort cleanly if disposed.
      void loadWebgl(instance).then(() => finishMount(instance, container, scroll))
    }
    return
  }
  finishMount(instance, container, scroll)
}

/**
 * Takes the instance off the page while keeping its buffer, scroll position, and live PTY intact.
 * Releases its WebGL2 context once hidden so offscreen terminals do not hold GPU memory; returning
 * to the tab transparently rebuilds WebGL in `mount()`.
 */
export function unmount(instance: Instance, container?: HTMLElement | null): void {
  if (container && instance.container !== container) return
  instance.savedScroll = captureScroll(instance.term)
  instance.visible = false
  instance.container = null
  instance.element.remove()
  if (instance.webgl) {
    // Defer by one microtask so same-commit reparenting (e.g. side <-> bottom dock) keeps its context.
    queueMicrotask(() => {
      if (!instance.visible && !instance.disposed) releaseWebgl(instance)
    })
  }
  if (ready.get(instance.id) === instance) {
    touchHiddenPool(instance.id)
    evictHiddenIfFull()
  }
}

function touchHiddenPool(id: string): void {
  removeFromHiddenPool(id)
  hiddenPool.push(id)
}

function removeFromHiddenPool(id: string): void {
  const idx = hiddenPool.indexOf(id)
  if (idx !== -1) hiddenPool.splice(idx, 1)
}

/** 离屏实例数超过上限时按 LRU 释放最久未查看的非 stale 终端，并通知宿主停止推送输出流。 */
function evictHiddenIfFull(): void {
  let index = 0
  while (hiddenPool.length > MAX_HIDDEN_INSTANCES && index < hiddenPool.length) {
    const candidateId = hiddenPool[index]!
    const instance = ready.get(candidateId)
    if (!instance || instance.visible) {
      hiddenPool.splice(index, 1)
      continue
    }
    // stale 终端在宿主侧已无 replay，保留其离屏实例以免用户丢失历史屏幕输出。
    if (useTerminalsStore.getState().byId[candidateId]?.stale) {
      index += 1
      continue
    }
    hiddenPool.splice(index, 1)
    dispose(candidateId, true)
  }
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
    // Prefer evicting disposed or oldest hidden instances; never evict a live visible terminal.
    const victim = webglPool.find((candidate) => candidate.disposed || !candidate.visible)
    if (!victim) break
    releaseWebgl(victim)
  }
}

async function loadWebgl(instance: Instance): Promise<void> {
  if (instance.disposed || !instance.visible || instance.webgl || !sharedWebglPolicy.isAllowed()) {
    return
  }
  const accelerated = await checkHardwareAcceleration()
  if (!accelerated || instance.disposed || !instance.visible || instance.webgl) return
  if (!sharedWebglPolicy.isAllowed()) return
  const m = await loadModules()
  // Disposed, hidden again, disabled, or another call loaded it while the modules loaded.
  if (instance.disposed || !instance.visible || instance.webgl || !sharedWebglPolicy.isAllowed()) {
    return
  }
  evictWebglIfFull()
  const screen = instance.term.element
  const before = new Set(screen?.querySelectorAll('canvas'))
  const contextGeneration = sharedWebglPolicy.currentGeneration()
  try {
    const addon = new m.WebglAddon()
    // On a lost context, xterm.js falls back to its DOM renderer and keeps the buffer. Repeated
    // context losses (or a GPU process crash) permanently latch DOM fallback for this session so
    // terminals never keep triggering consecutive GPU crashes (#13187).
    addon.onContextLoss(() => {
      try {
        addon.dispose()
      } catch {
        // Ignore teardown errors on an already-lost context.
      }
      if (instance.webgl?.addon === addon) {
        instance.webgl = null
        removeFromWebglPool(instance)
      }
      const disabled = sharedWebglPolicy.recordContextLoss(contextGeneration)
      if (disabled) {
        console.warn('Repeated WebGL context loss; keeping terminals on the DOM renderer')
        refreshVisibleDomTerminals()
      } else if (!instance.disposed && instance.visible) {
        fitNow(instance)
        if (typeof instance.term.refresh === 'function' && instance.term.rows > 0) {
          instance.term.refresh(0, instance.term.rows - 1)
        }
      }
    })
    instance.term.loadAddon(addon)
    // The renderer's own canvas, beside the 2D one it adds for links; both have their context
    // by now, so asking for WebGL here creates none.
    const canvas = [...(screen?.querySelectorAll('canvas') ?? [])].find(
      (c) => !before.has(c) && c.getContext('webgl2') !== null,
    )
    instance.webgl = { addon, canvas: canvas ?? null }
    setWebglAvailable(true)
    touchWebglPool(instance)
  } catch (error) {
    sharedWebglPolicy.disableForSession('webgl-init-failed')
    setWebglAvailable(false)
    console.warn('WebGL renderer unavailable; using the DOM renderer', error)
  }
}

function releaseWebgl(instance: Instance, options?: { skipLoseContext?: boolean }): void {
  removeFromWebglPool(instance)
  const webgl = instance.webgl
  if (!webgl) return
  instance.webgl = null
  try {
    webgl.addon.dispose()
  } catch {
    // Ignore errors when the renderer has already detached from its canvas.
  }
  if (options?.skipLoseContext) return
  // A disposed renderer leaves its context to the garbage collector, which the page's limit on
  // live contexts still counts until then.
  try {
    const gl = webgl.canvas?.getContext('webgl2')
    if (gl && !gl.isContextLost()) {
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch {
    // Ignore context-loss failures if the canvas context is already gone.
  }
}

/**
 * Opening glides lay out the side panel at its final target width on frame one and animate only
 * `transform`, so terminals can fit immediately; skip fitting only while gliding closed.
 */
function isGlidingClosed(instance: Instance): boolean {
  return (
    instance.element.closest(
      '.kettu-pane-area[data-glide="close"] > [data-panel]:not(#content)',
    ) !== null
  )
}

export function fitNow(instance: Instance): boolean {
  if (
    !instance.visible ||
    !instance.element.isConnected ||
    isGlidingClosed(instance) ||
    isShellResizing(instance.element)
  ) {
    return false
  }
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

function disposeInstance(instance: Instance): void {
  if (instance.disposed) return
  instance.disposed = true
  instance.inputQueue?.dispose()
  instance.replayGate?.dispose()
  instance.visible = false
  instance.container = null
  instance.shellIntegration?.dispose()
  releaseWebgl(instance)
  instance.element.remove()
  instance.term.dispose()
}

function dispose(id: string, detachHost = false): void {
  removeFromHiddenPool(id)
  const pending = instances.get(id)
  const existing = ready.get(id)
  instances.delete(id)
  ready.delete(id)
  setSink(id, null)
  if (detachHost) notifyTerminal('terminals.detach', { id })
  if (existing) {
    disposeInstance(existing)
    return
  }
  void pending?.then(disposeInstance)
}

export async function copySelection(instance: Instance): Promise<void> {
  const text = instance.term.getSelection()
  if (text) await copyOrTell(text)
}

export async function pasteClipboard(instance: Instance): Promise<void> {
  if (holdsTerminalInput(instance.id) || isTerminalReadOnly(instance.id)) return held(instance)
  let text: string
  try {
    text = await readClipboardText()
  } catch (error) {
    if (!(error instanceof ClipboardBlocked)) throw error
    const { ctrlCopyPaste } = useSettingsStore.getState().settings.terminal
    tellPasteBlocked(terminalPasteShortcut(isMac, ctrlCopyPaste))
    // The keys the notice names go to the terminal.
    instance.term.focus()
    return
  }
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
