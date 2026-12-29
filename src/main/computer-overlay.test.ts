import { EventEmitter } from 'node:events'
import type { Rectangle } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COMPUTER_OVERLAY_CHANNELS as CHANNELS } from '@shared/computer-overlay'
import type { ComputerHold } from '@shared/computer-use'
import { DEFAULT_SETTINGS } from '@shared/settings'

class FakeWebContents extends EventEmitter {
  mainFrame = { url: 'http://localhost:5173/computer-overlay.html#label' }
  send = vi.fn()
  setWindowOpenHandler = vi.fn()
}

class FakeBrowserWindow extends EventEmitter {
  bounds: Rectangle = { x: 0, y: 0, width: 480, height: 64 }
  visible = false
  destroyed = false
  readonly webContents = new FakeWebContents()
  setBounds = vi.fn((rect: Rectangle) => {
    this.bounds = { ...rect }
  })
  showInactive = vi.fn(() => {
    this.visible = true
  })
  hide = vi.fn(() => {
    this.visible = false
  })
  destroy = vi.fn(() => {
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  })
  getBounds = (): Rectangle => ({ ...this.bounds })
  isDestroyed = (): boolean => this.destroyed
  isVisible = (): boolean => this.visible
  setIgnoreMouseEvents = vi.fn()
  setAlwaysOnTop = vi.fn()
  setVisibleOnAllWorkspaces = vi.fn()
  moveAbove = vi.fn()
  setContentProtection?: ReturnType<typeof vi.fn>

  constructor(withContentProtection = true) {
    super()
    if (withContentProtection) {
      this.setContentProtection = vi.fn()
    }
  }
}

const mocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void
  const createBus = () => {
    const map = new Map<string, Set<Listener>>()
    return {
      on(event: string, fn: Listener) {
        let set = map.get(event)
        if (!set) {
          set = new Set()
          map.set(event, set)
        }
        set.add(fn)
      },
      emit(event: string, ...args: unknown[]) {
        for (const fn of [...(map.get(event) ?? [])]) fn(...args)
      },
      removeAllListeners() {
        map.clear()
      },
    }
  }
  const appEmitter = createBus()
  const ipcEmitter = createBus()
  const shortcuts = new Map<string, () => void>()
  let focused = false
  let omitContentProtection = false
  let workArea: Rectangle = { x: 100, y: 25, width: 1440, height: 875 }
  const createdWindows: FakeBrowserWindow[] = []

  return {
    appEmitter,
    ipcEmitter,
    shortcuts,
    createdWindows,
    get focused() {
      return focused
    },
    set focused(value: boolean) {
      focused = value
    },
    get omitContentProtection() {
      return omitContentProtection
    },
    set omitContentProtection(value: boolean) {
      omitContentProtection = value
    },
    get workArea() {
      return workArea
    },
    set workArea(value: Rectangle) {
      workArea = value
    },
    ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
    globalShortcut: {
      register: vi.fn((accel: string, cb: () => void) => {
        shortcuts.set(accel, cb)
        return true
      }),
      unregister: vi.fn((accel: string) => {
        shortcuts.delete(accel)
      }),
    },
    screen: {
      getPrimaryDisplay: vi.fn(() => ({
        workArea,
        bounds: { x: workArea.x, y: 0, width: workArea.width, height: 900 },
      })),
      getDisplayMatching: vi.fn(() => ({ workArea })),
      getDisplayNearestPoint: vi.fn(() => ({ workArea })),
      getCursorScreenPoint: vi.fn(() => ({ x: workArea.x + 100, y: workArea.y + 100 })),
      screenToDipRect: vi.fn((_win: unknown, rect: Rectangle) => rect),
    },
    loadRenderer: vi.fn(async () => {}),
    createOverlayWindow: vi.fn(),
  }
})

vi.mock('electron', () => ({
  app: mocks.appEmitter,
  BrowserWindow: FakeBrowserWindow,
  globalShortcut: mocks.globalShortcut,
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      mocks.ipcEmitter.on(channel, listener)
    },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.ipcHandlers.set(channel, handler)
    },
  },
  screen: mocks.screen,
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('./renderer', () => ({
  loadRenderer: mocks.loadRenderer,
  rendererPage: (url: string) =>
    url.includes('computer-overlay.html') ? 'computer-overlay' : null,
}))

vi.mock('./window', () => ({
  appFocused: () => mocks.focused,
  createOverlayWindow: (...args: unknown[]) => mocks.createOverlayWindow(...args),
}))

const { ComputerOverlay, LABEL_TOP, REMOTE_POINTER_PASS_MS } = await import('./computer-overlay')

function makeHold(): ComputerHold {
  return {
    sessionId: 'sess-1',
    agentId: 'codex',
    agentName: 'Codex',
    app: 'Safari',
    appPath: null,
    control: 'agent',
    act: null,
    window: null,
  }
}

function makeEvent(win: FakeBrowserWindow) {
  return {
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  }
}

function createOverlay(overrides?: {
  control?: (sessionId: string, action: 'take-over' | 'hand-back' | 'stop') => void
  remoteDesktopControl?: (action: 'rd-read-only' | 'rd-disconnect') => void
}) {
  const control =
    overrides?.control ??
    vi.fn<(sessionId: string, action: 'take-over' | 'hand-back' | 'stop') => void>()
  const remoteDesktopControl =
    overrides?.remoteDesktopControl ?? vi.fn<(action: 'rd-read-only' | 'rd-disconnect') => void>()
  const overlay = new ComputerOverlay({
    control,
    remoteDesktopControl,
    frame: vi.fn(async () => null),
    appIcon: vi.fn(async () => null),
    settings: () => structuredClone(DEFAULT_SETTINGS),
    themes: () => ({ builtIn: [], user: [], active: 'default' }) as never,
    systemLocale: 'en',
  })
  return { overlay, control, remoteDesktopControl }
}

describe('ComputerOverlay', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.appEmitter.removeAllListeners()
    mocks.ipcEmitter.removeAllListeners()
    mocks.ipcHandlers.clear()
    mocks.shortcuts.clear()
    mocks.createdWindows.length = 0
    mocks.focused = false
    mocks.omitContentProtection = false
    mocks.workArea = { x: 100, y: 25, width: 1440, height: 875 }
    mocks.createOverlayWindow.mockImplementation(() => {
      const win = new FakeBrowserWindow(!mocks.omitContentProtection)
      mocks.createdWindows.push(win)
      return win
    })
  })

  it('toggles setContentProtection(true/false) for Remote Desktop vs Computer Use and guards missing API', () => {
    const { overlay } = createOverlay()

    // Activating Remote Desktop creates the label window and excludes it from screen capture.
    overlay.setRemoteDesktop({
      mode: 'control',
      deviceId: 'dev-1',
      deviceName: 'MacBook Air',
      viewerCount: 1,
    })
    const labelWin = mocks.createdWindows[0]!
    expect(labelWin).toBeDefined()
    expect(labelWin.setContentProtection).toHaveBeenCalledWith(true)

    // Holding Computer Use while Remote Desktop ends restores capture visibility (false).
    overlay.setHold(makeHold())
    labelWin.setContentProtection!.mockClear()
    overlay.setRemoteDesktop(null)
    expect(labelWin.isDestroyed()).toBe(false)
    expect(labelWin.setContentProtection).toHaveBeenCalledWith(false)

    // Re-activating Remote Desktop turns capture exclusion back on; full disconnect restores false.
    labelWin.setContentProtection!.mockClear()
    overlay.setRemoteDesktop({
      mode: 'view',
      deviceId: 'dev-2',
      deviceName: 'iPad Pro',
      viewerCount: 1,
    })
    expect(labelWin.setContentProtection).toHaveBeenCalledWith(true)

    labelWin.setContentProtection!.mockClear()
    overlay.setHold(null)
    overlay.setRemoteDesktop(null)
    expect(labelWin.setContentProtection).toHaveBeenCalledWith(false)
    expect(labelWin.isDestroyed()).toBe(true)

    // Guarded when setContentProtection is unavailable on BrowserWindow.
    mocks.omitContentProtection = true
    expect(() =>
      overlay.setRemoteDesktop({
        mode: 'control',
        deviceId: 'dev-3',
        deviceName: 'Studio',
        viewerCount: 1,
      }),
    ).not.toThrow()
    overlay.setRemoteDesktop(null)
  })

  it('places tucked Remote Desktop pill flush at workArea.y and expanded pill at workArea.y + LABEL_TOP', () => {
    const { overlay } = createOverlay()
    overlay.setRemoteDesktop({
      mode: 'control',
      deviceId: 'dev-1',
      deviceName: 'MacBook Air',
      viewerCount: 1,
    })
    const labelWin = mocks.createdWindows[0]!
    labelWin.webContents.emit('did-finish-load')

    // Expanded pill: centered horizontally, y = workArea.y + LABEL_TOP.
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 480, 62, false)
    expect(labelWin.bounds).toEqual({
      x: 100 + (1440 - 480) / 2,
      y: 25 + LABEL_TOP,
      width: 480,
      height: 62,
    })

    // Tucked tongue: centered horizontally, pinned flush to y = workArea.y.
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 92, 16, true)
    expect(labelWin.bounds).toEqual({
      x: 100 + (1440 - 92) / 2,
      y: 25,
      width: 92,
      height: 16,
    })

    // Switching back to expanded restores y = workArea.y + LABEL_TOP.
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 480, 62, false)
    expect(labelWin.bounds.y).toBe(25 + LABEL_TOP)

    // Switching from tucked Remote Desktop to Computer Use resets tucked placement and offset.
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 92, 16, true)
    mocks.ipcEmitter.emit(CHANNELS.dragX, makeEvent(labelWin), 200)
    overlay.setHold(makeHold())
    overlay.setRemoteDesktop(null)
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 400, 62)
    expect(labelWin.bounds).toEqual({
      x: 100 + (1440 - 400) / 2,
      y: 25 + LABEL_TOP,
      width: 400,
      height: 62,
    })
  })

  it('clamps dragX strictly inside primary display workArea, handles edge expand/tuck, and resets via resetPosition()', () => {
    const { overlay } = createOverlay()
    overlay.setRemoteDesktop({
      mode: 'control',
      deviceId: 'dev-1',
      deviceName: 'MacBook Air',
      viewerCount: 1,
    })
    const labelWin = mocks.createdWindows[0]!
    labelWin.webContents.emit('did-finish-load')

    const event = makeEvent(labelWin)
    mocks.ipcEmitter.emit(CHANNELS.resize, event, 480, 62, false)
    const centerX = 100 + (1440 - 480) / 2 // 580
    expect(labelWin.bounds.x).toBe(centerX)

    // Normal horizontal dragging right and left.
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, 120)
    expect(labelWin.bounds.x).toBe(centerX + 120)
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, -40)
    expect(labelWin.bounds.x).toBe(centerX + 80)

    // Clamp at right edge: max x = area.x + area.width - width = 100 + 1440 - 480 = 1060.
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, 5000)
    expect(labelWin.bounds.x).toBe(1060)

    // Reversing from the clamped edge moves immediately with zero dead zone.
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, -25)
    expect(labelWin.bounds.x).toBe(1035)

    // Clamp at left edge: min x = area.x = 100.
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, -5000)
    expect(labelWin.bounds.x).toBe(100)

    // Drag tucked tongue all the way to the right edge, then expand: expanded pill stays within bounds.
    mocks.ipcEmitter.emit(CHANNELS.resize, event, 92, 16, true)
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, 5000)
    expect(labelWin.bounds.x).toBe(100 + 1440 - 92) // 1448
    mocks.ipcEmitter.emit(CHANNELS.resize, event, 480, 62, false)
    expect(labelWin.bounds.x).toBe(1060) // clamped inside [100, 1060]
    expect(labelWin.bounds.x + labelWin.bounds.width).toBeLessThanOrEqual(100 + 1440)

    // Invalid payloads and spoofed senders are ignored.
    const foreignWin = new FakeBrowserWindow()
    mocks.ipcEmitter.emit(CHANNELS.dragX, makeEvent(foreignWin), -300)
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, Number.NaN)
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, Number.POSITIVE_INFINITY)
    mocks.ipcEmitter.emit(CHANNELS.dragX, event, '100')
    expect(labelWin.bounds.x).toBe(1060)

    // Spoofed resetPosition is ignored; genuine resetPosition re-centers horizontally.
    mocks.ipcEmitter.emit(CHANNELS.resetPosition, makeEvent(foreignWin))
    expect(labelWin.bounds.x).toBe(1060)
    mocks.ipcEmitter.emit(CHANNELS.resetPosition, event)
    expect(labelWin.bounds.x).toBe(centerX)
  })

  it('keeps emergency disconnect global shortcuts active for Remote Desktop and cleans up on disconnect', () => {
    const remoteDesktopControl = vi.fn()
    const { overlay } = createOverlay({ remoteDesktopControl })

    overlay.setRemoteDesktop({
      mode: 'control',
      deviceId: 'dev-1',
      deviceName: 'MacBook Air',
      viewerCount: 1,
    })

    expect(mocks.shortcuts.has('CommandOrControl+Alt+Shift+.')).toBe(true)
    const registeredAccelerators = [...mocks.shortcuts.keys()]
    expect(registeredAccelerators.length).toBeGreaterThanOrEqual(1)

    // Triggering the emergency disconnect shortcut dispatches rd-disconnect.
    mocks.shortcuts.get('CommandOrControl+Alt+Shift+.')!()
    expect(remoteDesktopControl).toHaveBeenCalledWith('rd-disconnect')

    // Disconnecting unregisters all shortcuts.
    overlay.setRemoteDesktop(null)
    expect(mocks.shortcuts.size).toBe(0)
  })

  it('keeps the top indicator pill visible with content protection and sourceHostName while a remote Agent holds this computer (#5903)', () => {
    mocks.focused = true
    const { overlay } = createOverlay()

    // A local hold stays hidden while Kettu itself is focused.
    overlay.setHold(makeHold())
    expect(mocks.createdWindows).toHaveLength(0)

    // A cross-host remote Agent hold must stay visible even when Kettu is focused, with capture protection on.
    overlay.setHold({
      ...makeHold(),
      sourceHostName: 'Office Mac',
      sourceSessionId: 'remote-s1',
    })
    const labelWin = mocks.createdWindows[0]!
    expect(labelWin).toBeDefined()
    expect(labelWin.setContentProtection).toHaveBeenCalledWith(true)
    labelWin.webContents.emit('did-finish-load')
    const stateCall = labelWin.webContents.send.mock.calls.find(
      (call) => call[0] === CHANNELS.state,
    )
    expect(stateCall?.[1]).toMatchObject({ sourceHostName: 'Office Mac' })

    // Resizing the remote-hold pill still positions it even while Kettu is focused.
    mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 420, 56, false)
    expect(labelWin.setBounds).toHaveBeenCalled()

    overlay.setHold(null)
    expect(labelWin.isDestroyed()).toBe(true)
  })

  it('registers global emergency stop shortcut and forwards targetHostName & Remote Desktop agent metadata (#5904)', () => {
    mocks.focused = false
    const control = vi.fn()
    const { overlay } = createOverlay({ control })

    // Calling-host outgoing hold (targetHostName) registers stop shortcut and forwards targetHostName.
    overlay.setHold({
      ...makeHold(),
      targetHostName: 'Studio Mac',
    })
    expect(mocks.shortcuts.size).toBeGreaterThanOrEqual(1)
    const labelWin = mocks.createdWindows[0]!
    labelWin.webContents.emit('did-finish-load')
    const stateCall = labelWin.webContents.send.mock.calls.find(
      (call) => call[0] === CHANNELS.state,
    )
    expect(stateCall?.[1]).toMatchObject({ targetHostName: 'Studio Mac' })

    // Triggering global stop shortcut stops the outgoing session.
    const stopShortcut = [...mocks.shortcuts.values()][0]!
    stopShortcut()
    expect(control).toHaveBeenCalledWith('sess-1', 'stop')

    overlay.setHold(null)
    expect(mocks.shortcuts.size).toBe(0)

    // Target-host Remote Desktop indicator forwards agentName & sourceHostName when caller.kind = 'agent'.
    overlay.setRemoteDesktop({
      mode: 'control',
      deviceId: 'dev-office',
      deviceName: 'Office Mac',
      viewerCount: 1,
      agentName: 'Claude Code',
      sourceHostName: 'Office Mac',
    })
    const rdWin = mocks.createdWindows[1]!
    rdWin.webContents.emit('did-finish-load')
    const rdStateCall = rdWin.webContents.send.mock.calls.find((call) => call[0] === CHANNELS.state)
    expect(rdStateCall?.[1]).toMatchObject({
      remoteDesktop: {
        mode: 'control',
        agentName: 'Claude Code',
        sourceHostName: 'Office Mac',
      },
    })

    overlay.setRemoteDesktop(null)
  })

  describe('remote pointer input over the label (#6119)', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    // The display is 1440x900 at x = 100, and the label 480x62 at (580, 31).
    const over = { x: 0.5, y: 0.05 }
    const away = { x: 0.5, y: 0.5 }

    function shownLabel() {
      const remoteDesktopControl = vi.fn()
      const { overlay } = createOverlay({ remoteDesktopControl })
      overlay.setRemoteDesktop({
        mode: 'control',
        deviceId: 'dev-1',
        deviceName: 'MacBook Air',
        viewerCount: 1,
      })
      const win = mocks.createdWindows[0]!
      win.webContents.emit('did-finish-load')
      mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(win), 480, 62, false)
      return { overlay, win, remoteDesktopControl }
    }

    it('lets clicks through at once and takes them again after the timeout', () => {
      const { overlay, win, remoteDesktopControl } = shownLabel()
      overlay.remotePointerInput({ kind: 'mouseMove', ...over }, true)
      expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true]])

      // The local ways to disconnect work meanwhile.
      mocks.shortcuts.get('CommandOrControl+Alt+Shift+.')!()
      expect(remoteDesktopControl).toHaveBeenCalledWith('rd-disconnect')

      // More input over the label starts the timeout again; input elsewhere does not.
      vi.advanceTimersByTime(REMOTE_POINTER_PASS_MS - 1)
      overlay.remotePointerInput(
        { kind: 'mouseButton', button: 'left', action: 'down', ...over },
        true,
      )
      vi.advanceTimersByTime(REMOTE_POINTER_PASS_MS - 1)
      overlay.remotePointerInput({ kind: 'mouseMove', ...away }, true)
      expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true]])
      vi.advanceTimersByTime(1)
      expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true], [false]])
      expect(vi.getTimerCount()).toBe(0)
      overlay.setRemoteDesktop(null)
    })

    it('stays clickable for input elsewhere or on another display', () => {
      const { overlay, win } = shownLabel()
      overlay.remotePointerInput({ kind: 'mouseMove', ...away }, true)
      overlay.remotePointerInput({ kind: 'mouseMove', ...over }, false)
      overlay.remotePointerInput({ kind: 'mouseMoveRel', dx: 5, dy: 5 }, true)
      expect(win.setIgnoreMouseEvents).not.toHaveBeenCalled()
      overlay.setRemoteDesktop(null)
    })

    it('places input without a position at the pointer', () => {
      const { overlay, win } = shownLabel()
      // The pointer is at (200, 125).
      overlay.remotePointerInput({ kind: 'mouseMoveRel', dx: 500, dy: -80 }, true)
      expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true]])
      vi.advanceTimersByTime(REMOTE_POINTER_PASS_MS)

      mocks.screen.getCursorScreenPoint.mockReturnValueOnce({ x: 700, y: 45 })
      overlay.remotePointerInput({ kind: 'mouseButton', button: 'left', action: 'down' }, true)
      expect(win.setIgnoreMouseEvents.mock.calls).toEqual([[true], [false], [true]])
      overlay.setRemoteDesktop(null)
    })

    it('takes clicks again as soon as Remote Desktop ends', () => {
      const { overlay, win } = shownLabel()
      overlay.setHold(makeHold())
      overlay.remotePointerInput({ kind: 'mouseMove', ...over }, true)
      overlay.setRemoteDesktop(null)
      expect(win.isDestroyed()).toBe(false)
      expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false)
      overlay.setHold(null)
    })
  })

  it('avoids redundant setBounds and label state IPC spam during window frame polling (#13186)', async () => {
    vi.useFakeTimers()
    try {
      const control = vi.fn()
      const frame = vi.fn(async () => ({
        bounds: { x: 200, y: 120, width: 800, height: 600 },
        visible: true,
        title: 'Explorer',
      }))
      const overlay = new ComputerOverlay({
        control,
        frame,
        appIcon: vi.fn(async () => null),
        settings: () => structuredClone(DEFAULT_SETTINGS),
        themes: () => ({ builtIn: [], user: [], active: 'default' }) as never,
        systemLocale: 'en',
      })

      overlay.setHold({
        ...makeHold(),
        control: 'you',
        window: { pid: 42, id: 7, title: 'Explorer' },
      })
      const labelWin = mocks.createdWindows[0]!
      labelWin.webContents.emit('did-finish-load')
      mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 420, 60)

      // Initial resize sets bounds once; repeated identical resize does not churn setBounds.
      expect(labelWin.setBounds).toHaveBeenCalledTimes(1)
      mocks.ipcEmitter.emit(CHANNELS.resize, makeEvent(labelWin), 420, 60)
      expect(labelWin.setBounds).toHaveBeenCalledTimes(1)

      // Run several frame-follow ticks: label window must not be spammed with state updates.
      labelWin.webContents.send.mockClear()
      await vi.advanceTimersByTimeAsync(1_200)
      expect(frame.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(labelWin.webContents.send).not.toHaveBeenCalled()

      // Clicking Hand back on the label dispatches immediately.
      mocks.ipcEmitter.emit(CHANNELS.action, makeEvent(labelWin), 'hand-back')
      expect(control).toHaveBeenCalledWith('sess-1', 'hand-back')

      overlay.setHold(null)
    } finally {
      vi.useRealTimers()
    }
  })
})
