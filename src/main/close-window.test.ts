import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusySession } from '@shared/host-control'
import { CATALOG } from '@shared/settings-catalog'
import { closeBehavior, closeBehaviorPatch } from '@shared/close-behavior'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const state = vi.hoisted(() => ({
  app: null as EventEmitter | null,
  windows: [] as unknown[],
  quit: vi.fn(),
  sendEvent: vi.fn(),
}))

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  state.app = Object.assign(new Emitter(), { name: 'Kettu', quit: state.quit })
  return {
    app: state.app,
    BrowserWindow: { getAllWindows: () => state.windows },
    dialog: {},
  }
})
vi.mock('./events', () => ({ sendEvent: state.sendEvent }))
vi.mock('./window', () => ({
  appWindows: () => state.windows,
  currentWindow: () => state.windows[0] ?? null,
  hideOnClose: vi.fn(),
  hidesOnClose: () => false,
  isHiddenOnClose: () => false,
}))

const { QuitFlow } = await import('./quit')

type General = Partial<SettingsFile['general']>

function settingsWith(general: General = {}, remote = false): SettingsFile {
  return {
    ...DEFAULT_SETTINGS,
    general: { ...DEFAULT_SETTINGS.general, ...general },
    remote: { ...DEFAULT_SETTINGS.remote, enabled: remote },
  }
}

const HIDE = { background: true }
const MINIMIZE = { background: true, minimizeOnClose: true }

let nextId = 1

/** A window whose `close()` asks its listeners first, as Electron's does. */
function openWindow() {
  const contents = Object.assign(new EventEmitter(), {
    id: nextId++,
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    isCrashed: () => false,
  })
  const window = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => !state.windows.includes(window),
    isMinimized: () => false,
    isVisible: () => true,
    show: vi.fn(),
    hide: vi.fn(),
    focus: vi.fn(),
    minimize: vi.fn(),
    close: () => {
      const event = { defaultPrevented: false, preventDefault: () => {} }
      event.preventDefault = () => void (event.defaultPrevented = true)
      window.emit('close', event)
      if (!event.defaultPrevented) state.windows = state.windows.filter((w) => w !== window)
    },
  })
  state.windows.push(window)
  return window
}

function start(settings: SettingsFile, busy: BusySession[] = []) {
  const current = { settings }
  const shutDown = vi.fn(async () => {})
  const installUpdate = vi.fn(async () => {})
  const quit = new QuitFlow({
    settings: () => current.settings,
    busySessions: async () => busy,
    busyTerminals: async () => [],
    shutDown,
    installUpdate,
    moveApp: async () => false,
    restartWhenIdle: () => {},
  })
  const window = openWindow()
  quit.watchWindow(window as never)
  return { quit, window, current, shutDown, installUpdate }
}

async function settled(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

async function onPlatform(platform: NodeJS.Platform, run: () => Promise<void>): Promise<void> {
  const original = process.platform
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    await run()
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true })
  }
}

beforeEach(() => {
  state.windows = []
  state.app?.removeAllListeners()
  vi.clearAllMocks()
})

describe.each(['win32', 'linux'] as const)('closing the last window on %s (#8675)', (platform) => {
  it.each([
    ['quits by default', {}, false, 'quit'],
    ['hides', HIDE, false, 'hide'],
    ['minimizes', MINIMIZE, false, 'minimize'],
    [
      'minimizes what would hide without a tray icon',
      { ...HIDE, trayIcon: false },
      false,
      'minimize',
    ],
    ['hides instead of quitting under remote access', {}, true, 'hide'],
    ['minimizes under remote access', MINIMIZE, true, 'minimize'],
    ['minimizes under remote access without a tray icon', { trayIcon: false }, true, 'minimize'],
  ] as const)('%s', (_, general, remote, expected) =>
    onPlatform(platform, async () => {
      const { quit, window, shutDown } = start(settingsWith(general, remote))
      window.close()
      expect(quit.staysInBackground).toBe(expected !== 'quit')
      await settled()
      expect(shutDown).toHaveBeenCalledTimes(expected === 'quit' ? 1 : 0)
      expect(window.minimize).toHaveBeenCalledTimes(expected === 'minimize' ? 1 : 0)
      expect(state.windows).toHaveLength(expected === 'hide' ? 0 : 1)
    }),
  )

  it('keeps unsaved edits without asking when it minimizes, and closes a second window', () =>
    onPlatform(platform, async () => {
      const { quit, window } = start(settingsWith(MINIMIZE))
      const second = openWindow()
      quit.watchWindow(second as never)
      second.close()
      expect(second.minimize).not.toHaveBeenCalled()
      expect(state.windows).toEqual([window])
      quit.setUnsavedGuards(window.webContents as never, ['Release notes'])
      window.close()
      await settled()
      expect(window.minimize).toHaveBeenCalledTimes(1)
      expect(state.sendEvent).not.toHaveBeenCalled()
    }))

  it('still quits from the menu, for an update and as the system shuts down', () =>
    onPlatform(platform, async () => {
      const menu = start(settingsWith(MINIMIZE))
      state.app!.emit('before-quit', { preventDefault: vi.fn() })
      await settled()
      expect(menu.shutDown).toHaveBeenCalledTimes(1)
      expect(state.quit).toHaveBeenCalledTimes(1)
      menu.window.close()
      expect(menu.window.minimize).not.toHaveBeenCalled()
      expect(state.windows).toEqual([])

      state.app!.removeAllListeners()
      const update = start(settingsWith(MINIMIZE))
      update.quit.request('update')
      await settled()
      expect(update.installUpdate).toHaveBeenCalledTimes(1)
      update.window.close()
      expect(update.window.minimize).not.toHaveBeenCalled()

      state.app!.removeAllListeners()
      const shutdown = start(settingsWith(MINIMIZE))
      shutdown.quit.systemShutdown()
      shutdown.window.close()
      await settled()
      expect(shutdown.window.minimize).not.toHaveBeenCalled()
      expect(shutdown.shutDown).toHaveBeenCalledTimes(1)
    }))

  it.each([true, false])('keeps running work within reach, with a tray icon: %s', (trayIcon) =>
    onPlatform(platform, async () => {
      const busy: BusySession = {
        sessionId: 's',
        agentId: 'codex',
        title: 'Build',
        turnStartedAt: 1,
        background: null,
      }
      const { quit, window, shutDown } = start(settingsWith({ trayIcon }), [busy])
      const ask = async (): Promise<number> => {
        window.close()
        await settled()
        return (state.sendEvent.mock.lastCall![2] as { id: number }).id
      }
      quit.respond(await ask(), 'background')
      await settled()
      expect(shutDown).not.toHaveBeenCalled()
      expect(window.minimize).toHaveBeenCalledTimes(trayIcon ? 0 : 1)
      expect(state.windows).toHaveLength(trayIcon ? 0 : 1)
      if (trayIcon) return
      // The setting still says to quit, so closing the window again asks again.
      quit.respond(await ask(), true)
      await settled()
      expect(shutDown).toHaveBeenCalledTimes(1)
    }),
  )
})

describe('the choice of what closing the window does (#8675)', () => {
  const entry = CATALOG['general.close-window']

  it('comes back once remote access is off or the tray icon is on again', () => {
    for (const choice of ['quit', 'hide', 'minimize'] as const) {
      const { general } = closeBehaviorPatch(choice)
      expect(closeBehavior(settingsWith({ ...general, trayIcon: false }, true))).toBe('minimize')
      expect(closeBehavior(settingsWith(general))).toBe(choice)
    }
  })

  it('refuses an agent what the page does not offer', () => {
    expect(() => entry.patch!('quit', settingsWith({}, true), null)).toThrow()
    expect(() => entry.patch!('hide', settingsWith({ trayIcon: false }), null)).toThrow()
    expect(entry.patch!('minimize', settingsWith({ trayIcon: false }, true), null)).toEqual({
      general: MINIMIZE,
    })
  })
})
