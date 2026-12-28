import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BusySession } from '@shared/host-control'
import { DEFAULT_SETTINGS } from '@shared/settings'

const mockState = {
  appEmitter: new EventEmitter(),
  quit: vi.fn(),
  relaunch: vi.fn(),
  hide: vi.fn(),
  showMessageBox: vi.fn<(...args: unknown[]) => Promise<{ response: number }>>(async () => ({
    response: 0,
  })),
  sendEvent: vi.fn(),
  windows: [] as FakeWindow[],
  currentWindow: null as FakeWindow | null,
}

class FakeContents extends EventEmitter {
  readonly id: number
  destroyed = false
  loading = false
  crashed = false

  constructor(id = 1) {
    super()
    this.id = id
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoadingMainFrame(): boolean {
    return this.loading
  }

  isCrashed(): boolean {
    return this.crashed
  }
}

class FakeWindow extends EventEmitter {
  readonly webContents: FakeContents
  destroyed = false
  visible = true
  minimized = false
  fullScreen = false
  readonly show = vi.fn(() => {
    this.visible = true
  })
  readonly hide = vi.fn(() => {
    this.visible = false
  })
  readonly focus = vi.fn()
  readonly restore = vi.fn(() => {
    this.minimized = false
  })
  readonly close = vi.fn()

  constructor(id = 1) {
    super()
    this.webContents = new FakeContents(id)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible && !this.destroyed
  }

  isMinimized(): boolean {
    return this.minimized
  }

  isFullScreen(): boolean {
    return this.fullScreen
  }
}

vi.mock('electron', () => ({
  app: Object.assign(mockState.appEmitter, {
    name: 'Kettu',
    quit: (...args: unknown[]) => mockState.quit(...args),
    relaunch: (...args: unknown[]) => mockState.relaunch(...args),
    hide: (...args: unknown[]) => mockState.hide(...args),
  }),
  BrowserWindow: class {
    static getAllWindows() {
      return mockState.windows
    }
    static getFocusedWindow() {
      return mockState.currentWindow
    }
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => mockState.showMessageBox(...args),
  },
}))

vi.mock('./events', () => ({
  sendEvent: (...args: unknown[]) => mockState.sendEvent(...args),
}))

vi.mock('./log', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

vi.mock('./window', () => ({
  appWindows: () => mockState.windows,
  currentWindow: () => mockState.currentWindow,
  hideOnClose: vi.fn(),
  hidesOnClose: () => false,
  isHiddenOnClose: () => false,
}))

const { CONFIRM_ACK_TIMEOUT_MS, FLUSH_BEFORE_QUIT_TIMEOUT_MS, QuitFlow } = await import('./quit')

const BUSY_SESSION: BusySession = {
  sessionId: 'sess-1',
  agentId: 'codex',
  title: 'Long build',
  turnStartedAt: 1,
  background: null,
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function makeQuitFlow(overrides: Partial<ConstructorParameters<typeof QuitFlow>[0]> = {}) {
  const shutDown = vi.fn(async () => {})
  const installUpdate = vi.fn(async () => {})
  const onCleanExit = vi.fn()
  const quit = new QuitFlow({
    settings: () => DEFAULT_SETTINGS,
    busySessions: async () => [BUSY_SESSION],
    busyTerminals: async () => [],
    shutDown,
    installUpdate,
    onCleanExit,
    moveApp: async () => false,
    restartWhenIdle: vi.fn(),
    ...overrides,
  })
  return { quit, shutDown, installUpdate, onCleanExit }
}

afterEach(() => {
  vi.useRealTimers()
  mockState.appEmitter.removeAllListeners()
  mockState.quit.mockReset()
  mockState.relaunch.mockReset()
  mockState.hide.mockReset()
  mockState.showMessageBox.mockReset()
  mockState.showMessageBox.mockResolvedValue({ response: 0 })
  mockState.sendEvent.mockReset()
  mockState.windows = []
  mockState.currentWindow = null
})

describe('QuitFlow unresponsive page fallback and shutdown handling', () => {
  it('falls back to a native dialog when the page does not acknowledge confirm-quit in time', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(1)
    mockState.windows = [win]
    mockState.currentWindow = win
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const { quit, shutDown } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number } | undefined
    expect(prompt).toBeDefined()
    expect(mockState.showMessageBox).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(CONFIRM_ACK_TIMEOUT_MS)
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      prompt!.id,
    )
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('keeps the renderer confirmation open without a duplicate native dialog once acknowledged', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(2)
    mockState.windows = [win]
    mockState.currentWindow = win

    const { quit, shutDown } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }
    quit.acknowledged(prompt.id, win.webContents as never)

    await vi.advanceTimersByTimeAsync(CONFIRM_ACK_TIMEOUT_MS * 5)
    await flushMicrotasks()

    expect(mockState.showMessageBox).not.toHaveBeenCalled()

    // Repeating quit while the acknowledged dialog is already shown focuses the window without opening a duplicate.
    win.focus.mockClear()
    expect(quit.request('quit')).toBe(false)
    expect(mockState.showMessageBox).not.toHaveBeenCalled()
    expect(win.focus).toHaveBeenCalledTimes(1)

    quit.respond(prompt.id, true)
    await flushMicrotasks()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('falls back once to a native dialog when the window becomes unresponsive and never duplicates it', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(3)
    mockState.windows = [win]
    mockState.currentWindow = win

    let resolveBox!: (value: { response: number }) => void
    mockState.showMessageBox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBox = resolve
        }),
    )

    const { quit, shutDown } = makeQuitFlow()
    quit.watchWindow(win as never)
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }

    // Even after ack, becoming unresponsive switches to the native dialog once.
    quit.acknowledged(prompt.id, win.webContents as never)
    win.emit('unresponsive')
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      prompt.id,
    )

    // Further unresponsive events, quit retries, or timeout advances must not open a second dialog.
    win.emit('unresponsive')
    mockState.appEmitter.emit('before-quit', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    resolveBox({ response: 1 })
    await flushMicrotasks()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('uses the native dialog immediately when the window was already unresponsive before quit', async () => {
    const win = new FakeWindow(4)
    mockState.windows = [win]
    mockState.currentWindow = win
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const { quit, shutDown } = makeQuitFlow()
    quit.watchWindow(win as never)
    win.emit('unresponsive')

    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    expect(mockState.sendEvent).not.toHaveBeenCalled()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(shutDown).toHaveBeenCalledTimes(1)
  })

  it('escalates a repeated quit request to the native dialog instead of dropping it while unacknowledged', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(5)
    mockState.windows = [win]
    mockState.currentWindow = win
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const { quit, shutDown } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()
    expect(mockState.showMessageBox).not.toHaveBeenCalled()

    // Second quit before the timeout fires escalates immediately instead of being dropped.
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('settles a pending quit confirmation immediately on system shutdown without blocking', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(6)
    mockState.windows = [win]
    mockState.currentWindow = win

    const { quit, shutDown, onCleanExit } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }
    expect(shutDown).not.toHaveBeenCalled()

    quit.systemShutdown()
    await flushMicrotasks()

    expect(mockState.sendEvent).toHaveBeenCalledWith(
      win.webContents,
      'app:confirm-quit-resolved',
      prompt.id,
    )
    expect(mockState.showMessageBox).not.toHaveBeenCalled()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(onCleanExit).toHaveBeenCalledWith('quit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('settles a pending restart or update confirmation as a clean quit on system shutdown', async () => {
    const win = new FakeWindow(7)
    mockState.windows = [win]
    mockState.currentWindow = win

    const { quit, shutDown, installUpdate, onCleanExit } = makeQuitFlow()
    expect(quit.restart(() => ({ args: ['--relaunch'] }))).toBe(true)
    await flushMicrotasks()

    quit.systemShutdown()
    await flushMicrotasks()

    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(installUpdate).not.toHaveBeenCalled()
    expect(mockState.relaunch).not.toHaveBeenCalled()
    expect(onCleanExit).toHaveBeenCalledWith('quit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('does not block system shutdown while a native quit confirmation dialog is open', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(8)
    mockState.windows = [win]
    mockState.currentWindow = win
    mockState.showMessageBox.mockImplementationOnce(() => new Promise(() => {}))

    const { quit, shutDown, onCleanExit } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(CONFIRM_ACK_TIMEOUT_MS)
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(shutDown).not.toHaveBeenCalled()

    quit.systemShutdown()
    await flushMicrotasks()

    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(onCleanExit).toHaveBeenCalledWith('quit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending unacknowledged restart confirmation when the user chooses quit', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(9)
    mockState.windows = [win]
    mockState.currentWindow = win
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const { quit, shutDown, onCleanExit } = makeQuitFlow()
    expect(quit.restart(() => ({ args: ['--relaunch'] }))).toBe(true)
    await flushMicrotasks()

    // Requesting quit cancels the stuck restart prompt and proceeds to ask for quit.
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    await vi.advanceTimersByTimeAsync(CONFIRM_ACK_TIMEOUT_MS)
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.relaunch).not.toHaveBeenCalled()
    expect(onCleanExit).toHaveBeenCalledWith('quit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('opens only one native dialog across repeated navigations, page destruction, and unhandled signals (#11870)', async () => {
    const win = new FakeWindow(10)
    mockState.windows = [win]
    mockState.currentWindow = win

    let resolveBox!: (value: { response: number }) => void
    mockState.showMessageBox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBox = resolve
        }),
    )

    const { quit, shutDown } = makeQuitFlow()
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }

    // Two main-frame navigations, page destruction, unhandled IPC, and another quit request must
    // still open only a single native dialog whose result all quit callers share.
    win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    win.webContents.destroyed = true
    win.webContents.emit('destroyed')
    quit.unhandled(prompt.id, win.webContents as never)
    expect(quit.request('quit')).toBe(false)
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    // Cancelling the native dialog resets QuitFlow so a subsequent quit prompts again cleanly.
    resolveBox({ response: 0 })
    await flushMicrotasks()
    expect(shutDown).not.toHaveBeenCalled()
    expect(mockState.quit).not.toHaveBeenCalled()

    const win2 = new FakeWindow(11)
    mockState.windows = [win2]
    mockState.currentWindow = win2
    mockState.showMessageBox.mockResolvedValueOnce({ response: 1 })
    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()
    const prompt2 = mockState.sendEvent.mock.calls.findLast(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }
    quit.unhandled(prompt2.id, win2.webContents as never)
    win2.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    await flushMicrotasks()

    expect(mockState.showMessageBox).toHaveBeenCalledTimes(2)
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('never stacks a second native dialog while an earlier externally settled native dialog is still open (#11870)', async () => {
    const win = new FakeWindow(12)
    win.webContents.loading = true
    mockState.windows = [win]
    mockState.currentWindow = win

    let resolveFirst!: (value: { response: number }) => void
    let resolveSecond!: (value: { response: number }) => void
    mockState.showMessageBox
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve
          }),
      )

    const { quit, shutDown } = makeQuitFlow()
    expect(quit.request('update', false, true, { requestId: 'upd-1' })).toBe(true)
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    // Queue a local quit while the native update dialog is still open, then settle the update
    // externally (e.g. remote cancellation or idle expiry) while the first native box is on screen.
    expect(quit.request('quit')).toBe(true)
    expect(quit.clearPendingUpdate('upd-1')).toBe(true)
    await flushMicrotasks()

    // Must NOT open a second native dialog on top of the still-open first one.
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    // A further quit request shares the waiting prompt rather than opening another box.
    expect(quit.request('quit')).toBe(false)
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    // Once the user dismisses the first native dialog, the queued quit confirmation opens cleanly.
    resolveFirst({ response: 0 })
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(2)

    resolveSecond({ response: 1 })
    await flushMicrotasks()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('skips a waiting native dialog if system shutdown arrives before the previous native box closes (#11870)', async () => {
    const win = new FakeWindow(13)
    win.webContents.loading = true
    mockState.windows = [win]
    mockState.currentWindow = win

    let resolveFirst!: (value: { response: number }) => void
    mockState.showMessageBox.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve
        }),
    )

    const { quit, shutDown, onCleanExit } = makeQuitFlow()
    expect(quit.request('update', false, true, { requestId: 'upd-2' })).toBe(true)
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    expect(quit.request('quit')).toBe(true)
    expect(quit.cancelPendingUpdate('upd-2')).toBe(true)
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)

    quit.systemShutdown()
    await flushMicrotasks()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(onCleanExit).toHaveBeenCalledWith('quit')
    expect(mockState.quit).toHaveBeenCalledTimes(1)

    resolveFirst({ response: 0 })
    await flushMicrotasks()
    expect(mockState.showMessageBox).toHaveBeenCalledTimes(1)
  })
})

describe('QuitFlow pre-shutdown window flush', () => {
  it('flushes windows with pending work and waits for acknowledgement before stopping hosts', async () => {
    const win1 = new FakeWindow(21)
    const win2 = new FakeWindow(22)
    mockState.windows = [win1, win2]
    mockState.currentWindow = win1

    const events: string[] = []
    const shutDown = vi.fn(async () => {
      events.push('shutDown')
    })
    const { quit } = makeQuitFlow({
      busySessions: async () => [],
      shutDown,
    })
    quit.setPendingFlush(win1.webContents as never, true)
    quit.setPendingFlush(win2.webContents as never, true)

    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const flushCalls = mockState.sendEvent.mock.calls.filter(
      ([, channel]) => channel === 'app:flush-before-quit',
    )
    expect(flushCalls).toHaveLength(2)
    const flushId = flushCalls[0]![2] as number
    expect(flushCalls[1]![2]).toBe(flushId)
    expect(shutDown).not.toHaveBeenCalled()
    expect(mockState.quit).not.toHaveBeenCalled()

    // First window finishes; QuitFlow still waits for the second window before stopping hosts.
    events.push('flush-win1')
    quit.flushedBeforeQuit(flushId, win1.webContents as never)
    await flushMicrotasks()
    expect(shutDown).not.toHaveBeenCalled()

    // Second window finishes; hosts stop only now.
    events.push('flush-win2')
    quit.flushedBeforeQuit(flushId, win2.webContents as never)
    await flushMicrotasks()
    expect(events).toEqual(['flush-win1', 'flush-win2', 'shutDown'])
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('caps waiting at FLUSH_BEFORE_QUIT_TIMEOUT_MS and still quits when a window hangs', async () => {
    vi.useFakeTimers()
    const win = new FakeWindow(23)
    mockState.windows = [win]
    mockState.currentWindow = win

    const { quit, shutDown } = makeQuitFlow({
      busySessions: async () => [],
    })
    quit.setPendingFlush(win.webContents as never, true)

    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    expect(
      mockState.sendEvent.mock.calls.filter(([, channel]) => channel === 'app:flush-before-quit'),
    ).toHaveLength(1)
    expect(shutDown).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(FLUSH_BEFORE_QUIT_TIMEOUT_MS - 1)
    await flushMicrotasks()
    expect(shutDown).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    await flushMicrotasks()
    expect(shutDown).toHaveBeenCalledTimes(1)
    expect(mockState.quit).toHaveBeenCalledTimes(1)
  })

  it('does not flush when the user cancels quit or when no window reported pending work', async () => {
    const win = new FakeWindow(24)
    mockState.windows = [win]
    mockState.currentWindow = win

    const { quit, shutDown } = makeQuitFlow()
    quit.setPendingFlush(win.webContents as never, true)

    expect(quit.request('quit')).toBe(true)
    await flushMicrotasks()

    const prompt = mockState.sendEvent.mock.calls.find(
      ([, channel]) => channel === 'app:confirm-quit',
    )?.[2] as { id: number }
    expect(prompt).toBeDefined()
    expect(
      mockState.sendEvent.mock.calls.filter(([, channel]) => channel === 'app:flush-before-quit'),
    ).toHaveLength(0)

    // User cancels quit: must NOT flush pending answers early.
    quit.respond(prompt.id, false)
    await flushMicrotasks()
    expect(
      mockState.sendEvent.mock.calls.filter(([, channel]) => channel === 'app:flush-before-quit'),
    ).toHaveLength(0)
    expect(shutDown).not.toHaveBeenCalled()

    // Once pending work is cleared, quitting skips the flush round-trip entirely.
    quit.setPendingFlush(win.webContents as never, false)
    const { quit: idleQuit, shutDown: idleShutDown } = makeQuitFlow({
      busySessions: async () => [],
    })
    expect(idleQuit.request('quit')).toBe(true)
    await flushMicrotasks()
    expect(
      mockState.sendEvent.mock.calls.filter(([, channel]) => channel === 'app:flush-before-quit'),
    ).toHaveLength(0)
    expect(idleShutDown).toHaveBeenCalledTimes(1)
  })
})
