import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

class FakeWindow extends EventEmitter {
  readonly webContents = { isDestroyed: () => false }
  /** What the user answers when the window has unsaved edits: false keeps it. */
  closes = true

  isDestroyed(): boolean {
    return false
  }

  isVisible(): boolean {
    return true
  }

  isMinimized(): boolean {
    return false
  }

  getBounds() {
    return { x: 0, y: 0, width: 1200, height: 800 }
  }

  close(): void {
    if (this.closes) this.emit('closed')
    else queueMicrotask(() => windows.kept(this as never))
  }
}

const fake = vi.hoisted(() => ({
  open: new Map<string, unknown>(),
  commands: [] as unknown[],
  broadcasts: [] as unknown[],
  forward: [] as unknown[],
  quiet: [] as boolean[],
}))

vi.mock('electron', () => ({
  app: { on: vi.fn() },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  },
}))

vi.mock('./log', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}))

vi.mock('./events', () => ({
  broadcast: (_: string, payload: unknown) => fake.broadcasts.push(payload),
  sendCommand: (command: unknown) => fake.commands.push(command),
}))

vi.mock('./window', () => ({
  WindowStateStore: class {},
  bringForward: (window: unknown) => fake.forward.push(window),
  mainWindow: () => null,
  pinOwnWindow: vi.fn(),
  createTabWindow: vi.fn(),
  sessionWindowOf: (sessionId: string) => fake.open.get(sessionId) ?? null,
  createSessionWindow: (sessionId: string, { quiet }: { quiet: boolean }) => {
    const window = new FakeWindow()
    fake.open.set(sessionId, window)
    fake.quiet.push(quiet)
    window.once('closed', () => fake.open.delete(sessionId))
    return window
  },
}))

const { SessionWindows, parseSessionWindows, registerSessionWindowIpc } =
  await import('./session-windows')
const { newWindowBounds } = await import('./kept-windows')

let folder: string
let leaving: boolean
let windows: InstanceType<typeof SessionWindows>

const a = { sessionId: 'a', projectPath: '/p' }
const b = { sessionId: 'b', projectPath: '/p' }
const windowOf = (sessionId: string) => fake.open.get(sessionId) as FakeWindow
const ids = () => windows.list().map((window) => window.sessionId)

async function savedIds(): Promise<string[]> {
  await windows.flush()
  const text = await readFile(join(folder, 'session-windows.json'), 'utf8')
  return parseSessionWindows(JSON.parse(text)).map((window) => window.sessionId)
}

async function start(restore = true): Promise<void> {
  fake.open.clear()
  windows = new SessionWindows()
  await windows.load(folder, { leaving: () => leaving, restore })
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'kettu-session-windows-'))
  leaving = false
  for (const list of [fake.commands, fake.broadcasts, fake.forward, fake.quiet]) list.length = 0
  await start()
})

afterEach(async () => {
  await windows.flush()
  await rm(folder, { recursive: true, force: true })
})

describe('session-windows.json', () => {
  it('leaves out entries that do not hold together and keeps one per session', () => {
    const state = { bounds: { x: 1, y: 2, width: 900, height: 700 }, maximized: false }
    expect(
      parseSessionWindows({
        version: 1,
        windows: [
          { ...a, pinned: true, state },
          { ...b, pinned: 'yes', state: { bounds: null } },
          { ...b, pinned: false },
          { sessionId: 4, projectPath: '/p' },
          null,
        ],
      }),
    ).toEqual([
      { ...a, pinned: true, state: { ...state, fullScreen: false } },
      { ...b, pinned: false, state: null },
    ])
  })

  it('reads nothing from another version or shape, and opens no endless number of windows', () => {
    for (const raw of [null, [], { version: 2, windows: [a] }, { version: 1, windows: {} }]) {
      expect(parseSessionWindows(raw)).toEqual([])
    }
    const many = Array.from({ length: 500 }, (_, i) => ({ sessionId: `s${i}`, projectPath: '/p' }))
    expect(parseSessionWindows({ version: 1, windows: many })).toHaveLength(32)
  })

  it('survives a damaged file', async () => {
    await writeFile(join(folder, 'session-windows.json'), '{')
    await start()
    expect(windows.list()).toEqual([])
  })
})

describe('the windows that each show one session', () => {
  it('opens one window per session and shows it when asked again', () => {
    windows.open(a)
    windows.open(a)
    expect(ids()).toEqual(['a'])
    expect(fake.quiet).toEqual([false])
    expect(fake.forward).toEqual([windowOf('a')])
  })

  it('brings back the windows a quit closed, and not one the user closed', async () => {
    windows.open(a)
    windows.open(b)
    windowOf('b').close()
    expect(ids()).toEqual(['a'])
    leaving = true
    windowOf('a').close()
    expect(await savedIds()).toEqual(['a'])

    leaving = false
    await start()
    expect(ids()).toEqual(['a'])
    expect(fake.open.size).toBe(0)
    windows.restore()
    expect([...fake.open.keys()]).toEqual(['a'])
    expect(fake.quiet.at(-1)).toBe(true)
  })

  it('starts afresh when the last session is not to be restored', async () => {
    windows.open(a)
    await windows.flush()
    await start(false)
    expect(windows.list()).toEqual([])
    expect(await savedIds()).toEqual([])
  })

  it('opens a window that waits to come back when it is asked for', async () => {
    windows.open(a)
    await windows.flush()
    await start()
    windows.show('a', {})
    expect([...fake.open.keys()]).toEqual(['a'])
    expect(fake.quiet.at(-1)).toBe(false)
  })

  it('comes back with the main window after the app went on without any', () => {
    windows.open(a)
    windows.putAside()
    windowOf('a').close()
    expect(ids()).toEqual(['a'])
    windows.restore()
    expect([...fake.open.keys()]).toEqual(['a'])
  })

  it('leads to a place in the session through its page', () => {
    windows.open(a)
    windows.show('a', { entryId: 'e' })
    expect(fake.commands).toEqual([{ kind: 'open-session', sessionId: 'a', entryId: 'e' }])
    windows.show('gone', { entryId: 'e' })
    expect(fake.commands).toHaveLength(1)
  })

  it('puts the session back only once its window has closed', async () => {
    windows.open(a)
    windowOf('a').closes = false
    await windows.putBack('a')
    expect(ids()).toEqual(['a'])
    expect(fake.commands).toEqual([])

    windowOf('a').closes = true
    await windows.putBack('a')
    expect(ids()).toEqual([])
    expect(fake.commands).toEqual([{ kind: 'open-session', sessionId: 'a' }])
    await windows.putBack('a')
    expect(fake.commands).toHaveLength(1)
  })

  it('tells every page which sessions have windows and which are pinned', () => {
    const sync = vi.fn(() => windows.pinOf(windowOf('a') as never))
    windows.followPins(sync)
    windows.open(a)
    windows.pin('a', true)
    windows.pin('b', true)
    expect(sync.mock.results.map((result) => result.value)).toEqual([true])
    expect(windows.pinOf(null)).toBeNull()
    expect(fake.broadcasts.at(-1)).toEqual([{ sessionId: 'a', pinned: true }])
    expect(windows.togglePin(windowOf('a') as never)).toBe(true)
    expect(windows.list()).toEqual([{ sessionId: 'a', pinned: false }])
    expect(windows.togglePin(null)).toBe(false)
  })
})

it('opens the next window a step further, always within the screen', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 }
  const around = { x: 100, y: 50, width: 1280, height: 820 }
  const size = { width: 920, height: 820 }
  const first = newWindowBounds(around, workArea, 0, size)
  const second = newWindowBounds(around, workArea, 1, size)
  expect(second.x).toBeGreaterThan(first.x)
  for (let open = 0; open < 12; open += 1) {
    const { x, y, width, height } = newWindowBounds(
      { ...around, x: 1300, y: 700 },
      workArea,
      open,
      size,
    )
    expect(x).toBeGreaterThanOrEqual(0)
    expect(y).toBeGreaterThanOrEqual(25)
    expect(x + width).toBeLessThanOrEqual(1440)
    expect(y + height).toBeLessThanOrEqual(900)
  }
  const small = { x: 10, y: 10, width: 640, height: 400 }
  expect(newWindowBounds(small, small, 3, size)).toEqual(small)
})

describe('what pages may ask', () => {
  const calls = new Map<string, (...args: unknown[]) => unknown>()
  const ask = (channel: string, ...args: unknown[]) => calls.get(channel)?.(...args)

  beforeEach(() => {
    registerSessionWindowIpc(
      ((channel: string, _: number, handler: (...args: unknown[]) => unknown) =>
        calls.set(channel, handler)) as never,
      ((channel: string, listener: (...args: unknown[]) => unknown) =>
        calls.set(channel, listener)) as never,
      windows,
    )
  })

  it('ignores values that name no session', () => {
    ask('session-window:open', {}, { sessionId: 'a' })
    ask('session-window:pin', {}, 'a', 'yes')
    ask('session-window:put-back', {}, 7)
    expect(windows.list()).toEqual([])
    expect(() => ask('session-window:close', {}, null)).toThrow()
  })

  it('shows a view in the main window only for the page of a session window', () => {
    windows.open(a)
    const view = { main: { kind: 'usage' }, projectPath: null, settings: null }
    ask('session-window:show-in-main', { sender: {} }, view)
    expect(fake.commands).toEqual([])
    ask('session-window:show-in-main', { sender: windowOf('a').webContents }, view)
    expect(fake.commands).toEqual([{ kind: 'show-view', view }])
  })

  it('archives a session in the main window once its own has closed, asked by that one only', async () => {
    windows.open(a)
    const { webContents } = windowOf('a')
    ask('session-window:archive', { sender: {} }, true)
    ask('session-window:archive', { sender: webContents }, 'yes')
    expect(ids()).toEqual(['a'])

    ask('session-window:archive', { sender: webContents }, false)
    await Promise.resolve()
    expect(ids()).toEqual([])
    expect(fake.commands).toEqual([{ kind: 'archive-session', sessionId: 'a', subSessions: false }])
  })
})
