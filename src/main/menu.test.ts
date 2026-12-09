import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'

const harness = vi.hoisted(() => ({
  builtTemplate: null as MenuItemConstructorOptions[] | null,
  appliedMenu: undefined as unknown,
  sentCommands: [] as unknown[],
}))

vi.mock('electron', () => ({
  app: { name: 'Kettu', isPackaged: true, quit: vi.fn() },
  BrowserWindow: class {},
  Menu: {
    buildFromTemplate: vi.fn((template: MenuItemConstructorOptions[]) => {
      harness.builtTemplate = template
      return { template }
    }),
    setApplicationMenu: vi.fn((menu: unknown) => {
      harness.appliedMenu = menu
    }),
    getApplicationMenu: vi.fn(() => null),
  },
}))

vi.mock('./debug-mode', () => ({
  isDebugRun: () => false,
}))

vi.mock('./events', () => ({
  sendCommand: vi.fn((command: unknown) => harness.sentCommands.push(command)),
  sendEvent: vi.fn(),
}))

vi.mock('./i18n', () => ({
  t: (key: string) => key,
}))

vi.mock('./window', () => ({
  currentWindow: () => null,
  isDevToolsWindow: () => false,
  isHiddenOnClose: () => false,
}))

import { installMenu, type MenuDeps } from './menu'

const DEPS: MenuDeps = {
  checkForUpdates: () => {},
  browserFocused: () => false,
  zoom: () => {},
  alwaysOnTop: () => false,
  toggleAlwaysOnTop: () => {},
  reportProblem: () => {},
}

const originalPlatform = process.platform

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  harness.builtTemplate = null
  harness.appliedMenu = undefined
  harness.sentCommands = []
})

describe('installMenu File submenu new-session commands', () => {
  it('registers New Session Without Project (CmdOrCtrl+Shift+N) right after New Session on macOS', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    installMenu(DEPS)

    const fileMenu = harness.builtTemplate?.find((item) => item.label === 'menu.file')
    const submenu = (fileMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    const newSessionIndex = submenu.findIndex((item) => item.label === 'menu.newSession')
    expect(newSessionIndex).toBeGreaterThanOrEqual(0)

    const newSessionItem = submenu[newSessionIndex]!
    const noProjectItem = submenu[newSessionIndex + 1]!
    expect(newSessionItem.accelerator).toBe('Cmd+N')
    expect(newSessionItem.registerAccelerator).toBeUndefined()
    expect(noProjectItem.label).toBe('menu.newSessionNoProject')
    expect(noProjectItem.accelerator).toBe('Shift+Cmd+N')
    expect(noProjectItem.registerAccelerator).toBeUndefined()

    newSessionItem.click?.({} as never, undefined, {} as never)
    noProjectItem.click?.({} as never, undefined, {} as never)
    expect(harness.sentCommands).toEqual([
      { kind: 'new-session' },
      { kind: 'new-session-no-project' },
    ])
  })

  it('syncs custom shortcut overrides to macOS menu accelerators and hands focus-isolated handling to renderer', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    installMenu({
      ...DEPS,
      shortcuts: () => ({
        newSession: 'Mod+Shift+E',
        toggleSidebar: 'Alt+Shift+B',
        toggleAlwaysOnTop: 'F8',
      }),
    })

    const fileMenu = harness.builtTemplate?.find((item) => item.label === 'menu.file')
    const fileSub = (fileMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    const newSessionItem = fileSub.find((item) => item.label === 'menu.newSession')
    expect(newSessionItem?.accelerator).toBe('Shift+Cmd+E')
    expect(newSessionItem?.registerAccelerator).toBe(false)

    const viewMenu = harness.builtTemplate?.find((item) => item.label === 'menu.view')
    const viewSub = (viewMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    const sidebarItem = viewSub.find((item) => item.label === 'menu.toggleSidebar')
    expect(sidebarItem?.accelerator).toBe('Alt+Shift+B')
    expect(sidebarItem?.registerAccelerator).toBe(false)

    const windowMenu = harness.builtTemplate?.find((item) => item.label === 'menu.window')
    const windowSub = (windowMenu?.submenu ?? []) as MenuItemConstructorOptions[]
    const pinItem = windowSub.find((item) => item.id === 'window.alwaysOnTop')
    expect(pinItem?.accelerator).toBe('F8')
    expect(pinItem?.registerAccelerator).toBe(false)
  })

  it('clears the application menu on non-macOS platforms', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    installMenu(DEPS)
    expect(harness.appliedMenu).toBeNull()
    expect(harness.builtTemplate).toBeNull()
  })
})
