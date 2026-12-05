import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TRAY_BROADCASTS } from '@shared/tray'

interface FakeWindow {
  visible: boolean
  destroyed: boolean
  listeners: Map<string, () => void>
  webContents: { send: ReturnType<typeof vi.fn> } & Record<string, unknown>
  isDestroyed(): boolean
  isVisible(): boolean
  show(): void
  hide(): void
  focus(): void
  destroy(): void
  setBounds(): void
}

const made = vi.hoisted(() => [] as FakeWindow[])
const limits = vi.hoisted(() => [] as { contents: unknown; channels: readonly string[] | null }[])

vi.mock('electron', () => ({
  BrowserWindow: class {
    constructor() {
      const listeners = new Map<string, () => void>()
      const window: FakeWindow = {
        visible: false,
        destroyed: false,
        listeners,
        webContents: {
          send: vi.fn(),
          on: vi.fn(),
          setWindowOpenHandler: vi.fn(),
        },
        isDestroyed: () => window.destroyed,
        isVisible: () => window.visible,
        show: () => (window.visible = true),
        hide: () => (window.visible = false),
        focus: () => {},
        destroy: () => {
          window.destroyed = true
          window.visible = false
          listeners.get('closed')?.()
        },
        setBounds: () => {},
      }
      Object.assign(window, {
        on: (event: string, listener: () => void) => listeners.set(event, listener),
        setAlwaysOnTop: () => {},
        setVisibleOnAllWorkspaces: () => {},
      })
      made.push(window)
      return window
    }
  },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
}))
vi.mock('./log', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))
vi.mock('./renderer', () => ({ loadRenderer: vi.fn(async () => {}), rendererPage: () => 'tray' }))
vi.mock('./window', () => ({ markPanel: vi.fn(), showMainWindow: vi.fn() }))
vi.mock('./events', () => ({
  sendCommand: vi.fn(),
  limitBroadcasts: (contents: unknown, channels: readonly string[] | null) =>
    limits.push({ contents, channels }),
}))

const { KEEP_AFTER_HIDE_MS, TrayPanel } = await import('./tray-panel')

const ICON = { x: 700, y: 0, width: 24, height: 24 }

function makePanel() {
  const onHidden = vi.fn()
  const saveWidgets = vi.fn()
  const panel = new TrayPanel({
    systemLocale: 'en',
    open: vi.fn(),
    quit: vi.fn(),
    toggle: vi.fn(),
    saveWidgets,
    onHidden,
  })
  return { panel, onHidden, saveWidgets }
}

/** Opens the panel and lets its page say its height, as a page that started does. */
function open(panel: InstanceType<typeof TrayPanel>): FakeWindow {
  panel.toggle(ICON)
  panel.resize(300)
  return made.at(-1)!
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(10_000_000)
  made.length = 0
  limits.length = 0
})

afterEach(() => {
  vi.useRealTimers()
})

describe('TrayPanel', () => {
  it('takes broadcasts only while shown and stops what main follows for it on hiding', () => {
    const { panel, onHidden } = makePanel()
    const window = open(panel)
    expect(window.isVisible()).toBe(true)
    expect(limits.at(-1)).toEqual({ contents: window.webContents, channels: TRAY_BROADCASTS })

    panel.hide()
    expect(window.isVisible()).toBe(false)
    expect(limits.at(-1)).toEqual({ contents: window.webContents, channels: [] })
    expect(window.webContents.send).toHaveBeenCalledWith('tray:hidden', null)
    expect(onHidden).toHaveBeenCalledTimes(1)
    // A second hiding while hidden does nothing more.
    panel.hide()
    expect(onHidden).toHaveBeenCalledTimes(1)
  })

  it('closes the window and its page a while after it hides', () => {
    const { panel, onHidden } = makePanel()
    const window = open(panel)
    panel.hide()
    vi.advanceTimersByTime(KEEP_AFTER_HIDE_MS - 1)
    expect(window.isDestroyed()).toBe(false)
    vi.advanceTimersByTime(1)
    expect(window.isDestroyed()).toBe(true)
    expect(onHidden).toHaveBeenCalledTimes(1)
    expect(panel.owns(window.webContents as never)).toBe(false)
  })

  it('shows the same page again when opened within the wait, which then catches up', () => {
    const { panel } = makePanel()
    const window = open(panel)
    panel.hide()
    vi.advanceTimersByTime(KEEP_AFTER_HIDE_MS - 1000)
    // Past the blur guard, so this is a fresh click.
    panel.toggle(ICON)
    expect(made).toHaveLength(1)
    expect(window.webContents.send).toHaveBeenCalledWith('tray:shown', null)
    expect(limits.at(-1)).toEqual({ contents: window.webContents, channels: TRAY_BROADCASTS })
    panel.resize(320)
    expect(window.isVisible()).toBe(true)

    vi.advanceTimersByTime(KEEP_AFTER_HIDE_MS * 2)
    expect(window.isDestroyed()).toBe(false)
  })

  it('makes a new page once the old one closed', () => {
    const { panel } = makePanel()
    open(panel)
    panel.hide()
    vi.advanceTimersByTime(KEEP_AFTER_HIDE_MS)
    const next = open(panel)
    expect(made).toHaveLength(2)
    expect(next.isVisible()).toBe(true)
    // A new page starts as shown; it is not told so.
    expect(next.webContents.send).not.toHaveBeenCalledWith('tray:shown', null)
  })

  it('counts a window that closes while shown as hidden', () => {
    const { panel, onHidden } = makePanel()
    const window = open(panel)
    window.destroy()
    expect(onHidden).toHaveBeenCalledTimes(1)
    const next = open(panel)
    expect(next).not.toBe(window)
    expect(next.isVisible()).toBe(true)
  })

  it('pushes other hosts agents only while shown', () => {
    const { panel } = makePanel()
    const window = open(panel)
    panel.sendHostAgents([])
    expect(window.webContents.send).toHaveBeenCalledWith('tray:host-agents-changed', [])
    panel.hide()
    window.webContents.send.mockClear()
    panel.sendHostAgents([])
    expect(window.webContents.send).not.toHaveBeenCalled()
  })

  it('forwards customized widget lists to deps without hiding the panel', () => {
    const { panel, saveWidgets } = makePanel()
    const window = open(panel)
    const next = [{ kind: 'new-session' as const, size: '4x1' as const }]
    panel.saveWidgets(next)
    expect(saveWidgets).toHaveBeenCalledWith(next)
    expect(window.isVisible()).toBe(true)
  })
})
