import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readTabWindowArg, type TabWindowTarget } from '@shared/tab-window'

class FakeWindow extends EventEmitter {
  readonly webContents = { isDestroyed: () => false }

  isDestroyed(): boolean {
    return false
  }

  getBounds() {
    return { x: 100, y: 100, width: 600, height: 500 }
  }

  close(): void {
    this.emit('closed')
  }
}

const fake = vi.hoisted(() => ({
  made: [] as { args: string[]; quiet: boolean; window: unknown }[],
  commands: [] as unknown[],
  forward: [] as unknown[],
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
  broadcast: vi.fn(),
  sendEvent: vi.fn(),
  sendCommand: (command: unknown) => fake.commands.push(command),
}))
vi.mock('./tab-outline', () => ({ tabOutline: { show: vi.fn() } }))
vi.mock('./window', () => ({
  WindowStateStore: class {},
  bringForward: (window: unknown) => fake.forward.push(window),
  mainWindow: () => null,
  pinOwnWindow: vi.fn(),
  sessionWindowOf: () => null,
  createTabWindow: ({ args, quiet }: { args: string[]; quiet: boolean }) => {
    const window = new FakeWindow()
    fake.made.push({ args, quiet, window })
    return window
  },
}))

const { besideWindow, parseTabWindows, shapedContent, TabWindows } = await import('./tab-windows')

const page: TabWindowTarget = { kind: 'browser', id: 't1', sessionId: 's', projectPath: '/p' }
const shell: TabWindowTarget = { kind: 'terminal', id: 'x1', sessionId: 's', projectPath: '/p' }

let folder: string
let leaving: boolean
let windows: InstanceType<typeof TabWindows>
/** The browser's tabs by id, which each run of the app numbers from 1. */
let tabs: Map<string, { url: string; away: boolean }>

const shown = () => fake.made.map(({ args }) => readTabWindowArg(args))

async function start(): Promise<void> {
  fake.made.length = 0
  tabs = new Map()
  windows = new TabWindows()
  await windows.load(folder, { leaving: () => leaving, restore: true })
  const addTab = (url: string) => {
    const id = `t${tabs.size + 1}`
    tabs.set(id, { url, away: false })
    return id
  }
  windows.usePages({
    hasTab: (id) => tabs.has(id),
    popOut: (_, id) => {
      const tab = tabs.get(id)
      if (tab) tab.away = true
      return tab !== undefined
    },
    dock: (id) => {
      const tab = tabs.get(id)
      if (tab) tab.away = false
    },
    restoreTab: (_, url) => addTab(url),
  })
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'kettu-tab-windows-'))
  leaving = false
  fake.commands.length = 0
  fake.forward.length = 0
  await start()
})

afterEach(async () => {
  await windows.flush()
  await rm(folder, { recursive: true, force: true })
})

describe('the window of a tab', () => {
  it('is one for each tab, which asking again brings forward', () => {
    tabs.set('t1', { url: 'https://a.test/', away: false })
    windows.open(page)
    windows.open(page)
    expect(shown()).toEqual([page])
    expect(tabs.get('t1')?.away).toBe(true)
    expect(fake.forward).toEqual([fake.made[0]?.window])
  })

  it('opens none for a page that is gone', () => {
    windows.open(page)
    expect(fake.made).toEqual([])
    expect(windows.list()).toEqual([])
  })

  it('leaves the tab where it came from, and shows it there only when put back', async () => {
    windows.open(shell)
    await windows.close('terminal:x1')
    expect(fake.commands).toEqual([])
    windows.open(shell)
    await windows.putBack('terminal:x1')
    expect(fake.commands).toEqual([{ kind: 'show-tab', tab: shell }])
    expect(windows.list()).toEqual([])
  })

  it('goes with its session', () => {
    windows.open(shell)
    windows.open({ ...shell, id: 'x2', sessionId: 'other' })
    windows.endSessions(['s'])
    expect(windows.list().map(({ id }) => id)).toEqual(['x2'])
  })
})

describe('after a restart', () => {
  it('opens a page at its address, not the one that has its old number now', async () => {
    tabs.set('t1', { url: 'https://a.test/', away: false })
    windows.open(page)
    windows.pageMoved('t1', 'https://a.test/next')
    leaving = true
    await windows.flush()
    const saved: unknown = JSON.parse(await readFile(join(folder, 'tab-windows.json'), 'utf8'))

    leaving = false
    await start()
    expect(parseTabWindows(saved)).toHaveLength(1)
    // The session's side panel opened its own pages first.
    tabs.set('t1', { url: 'https://b.test/', away: false })
    expect(windows.list().map(({ id }) => id)).not.toContain('t1')
    windows.restore()
    expect(shown()).toEqual([{ ...page, id: 't2' }])
    expect(fake.made[0]?.quiet).toBe(true)
    expect(tabs.get('t1')?.away).toBe(false)
    expect(tabs.get('t2')).toEqual({ url: 'https://a.test/next', away: true })
  })

  it('leaves out what does not hold together', () => {
    const entry = { ...shell, pinned: false, state: null, url: null }
    expect(
      parseTabWindows({
        version: 1,
        windows: [
          entry,
          entry,
          { ...entry, kind: 'computer' },
          { ...entry, sessionId: null },
          null,
        ],
      }),
    ).toEqual([entry])
    expect(parseTabWindows({ version: 2, windows: [entry] })).toEqual([])
  })

  it('opens what a session has one of again, and no device, which no session holds by then', () => {
    const entry = { ...shell, kind: 'files', id: 's', pinned: false, state: null, url: null }
    const device = { ...entry, kind: 'devices', id: 'ios:1' }
    expect(parseTabWindows({ version: 1, windows: [device, entry] })).toEqual([entry])
  })
})

describe('a window of a device', () => {
  const upright = { width: 400, height: 800, around: { width: 20, height: 100 } }

  it('fits the screen into the room it had', () => {
    expect(shapedContent({ width: 420, height: 900 }, upright)).toEqual({ width: 420, height: 900 })
    expect(shapedContent({ width: 620, height: 900 }, upright)).toEqual({ width: 420, height: 900 })
  })

  it('lies down with the device, whose screen stays as large', () => {
    const lying = { ...upright, width: 800, height: 400 }
    expect(shapedContent({ width: 420, height: 900 }, lying, upright)).toEqual({
      width: 820,
      height: 500,
    })
  })
})

it('opens beside another window where there is room, else a step from it', () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 }
  const size = { width: 700, height: 500 }
  const from = { x: 20, y: 100, width: 600, height: 500 }
  expect(besideWindow(from, size, area)).toEqual({ x: 632, y: 100, ...size })
  expect(besideWindow({ ...from, x: 800 }, size, area)).toEqual({ x: 88, y: 100, ...size })
  expect(besideWindow({ ...from, x: 400 }, size, area)).toEqual({ x: 428, y: 128, ...size })
})
