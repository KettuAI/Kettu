import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  isRefusedScreenShortcut,
  normalizeScreenKeyCode,
  parseComputerScreenCall,
} from '@shared/computer-screen'
import type {
  ComputerApp,
  ComputerHold,
  ComputerUseSettings,
  RemoteComputerCaller,
} from '@shared/computer-use'
import { COMPUTER_APP_WAIT_MS } from '@shared/computer-use'
import { CONTROL_WAIT_MS } from '@shared/control'
import type { HostBridgeCall } from '@shared/host-dispatch'
import type { ComputerUseView } from '@shared/thread'
import {
  ComputerDriver,
  ComputerDriverCrashError,
  DRIVER_MCP_ARGS,
  driverEnv,
  isDriverCrashError,
  type DriverCallOptions,
  type DriverClientLike,
  type DriverConnection,
  type DriverTransportLike,
} from './driver'
import { ComputerToolsRouter } from './remote-router'
import {
  APP_ACT_CRASH_LIMIT,
  ComputerUse,
  FRAME_CALL_MS,
  PAUSE_CHECK_MS,
  PAUSE_POLL_MS,
  PAUSE_SETTLE_MS,
  PAUSE_USER_INPUT_MS,
  isMacOs14,
  remoteComputerSessionKey,
  type ComputerUseDeps,
  type DriverLike,
} from './service'
import { COMPUTER_TOOLS, computerCall, extractComputerHost } from './tools'

const APPS = [
  {
    pid: 10,
    name: 'TextEdit',
    bundle_id: 'com.apple.TextEdit',
    launch_path: '/System/Applications/TextEdit.app',
    running: true,
    active: false,
  },
  { pid: 11, name: 'Terminal', bundle_id: 'com.apple.Terminal', running: true, active: false },
  { pid: 12, name: 'Notes', bundle_id: 'com.apple.Notes', running: true, active: false },
  { pid: 13, name: 'Kettu', bundle_id: 'sh.kettu.app', running: true, active: true },
  { pid: 0, name: 'Pages', bundle_id: 'com.apple.iWork.Pages', running: false, active: false },
]

class FakeDriver implements DriverLike {
  calls: { tool: string; args: Record<string, unknown>; options?: DriverCallOptions }[] = []
  /** What `bring_to_front` answers, when not plain success. */
  front: CallToolResult | null = null
  /** The process of the app in front, as `list_apps` reports it. */
  frontPid = 13
  /** Optional per-call interceptor for simulating hangs or timeouts. */
  override:
    | ((
        tool: string,
        args: Record<string, unknown>,
        options?: DriverCallOptions,
      ) => Promise<CallToolResult> | null)
    | null = null

  async call(
    tool: string,
    args: Record<string, unknown>,
    options?: DriverCallOptions,
  ): Promise<CallToolResult> {
    this.calls.push({ tool, args, options })
    const intercepted = this.override?.(tool, args, options)
    if (intercepted) return intercepted
    if (tool === 'bring_to_front' && this.front) return this.front
    if (tool === 'list_apps') {
      const apps = APPS.map((app) => ({ ...app, active: app.pid === this.frontPid }))
      return { content: [{ type: 'text', text: 'apps' }], structuredContent: { apps } }
    }
    if (tool === 'get_window_state') {
      return {
        content: [
          { type: 'text', text: '[1] button "Save"' },
          { type: 'image', data: 'iVBOR', mimeType: 'image/png' },
          { type: 'resource_link', uri: 'file:///tmp/x.png', name: 'x' },
        ],
        structuredContent: {
          snapshot_id: `s${String(args.pid).padStart(8, '0')}`,
          window_title: 'Notes.txt',
          window_bounds: { x: 100, y: 50, width: 400, height: 200 },
          screenshot_width: 800,
          screenshot_height: 400,
          elements: [{ element_index: 1, frame: { x: 140, y: 90, w: 20, h: 20 } }],
        },
      }
    }
    return { content: [{ type: 'text', text: `${tool} done` }] }
  }

  stopCalls = 0

  async stop(): Promise<void> {
    this.stopCalls += 1
  }

  acted(): string[] {
    return this.calls.map((call) => call.tool).filter((tool) => tool !== 'list_apps')
  }
}

interface Harness {
  service: ComputerUse
  driver: FakeDriver
  settings: ComputerUseSettings
  asked: { sessionId: string; requestId: number; app: ComputerApp }[]
  settled: [number, string][]
  always: ComputerApp[]
  holds: (ComputerHold | null)[]
  notes: string[]
}

function harness(
  overrides?: Partial<
    Pick<
      ComputerUseDeps,
      'platform' | 'osRelease' | 'userIdleMs' | 'readPublisher' | 'turnRefusal' | 'hostName'
    >
  > & { driver?: FakeDriver },
): Harness {
  const driver = overrides?.driver ?? new FakeDriver()
  const h: Omit<Harness, 'service'> = {
    driver,
    settings: {
      enabled: true,
      allowedApps: [],
      blockedApps: [],
      pauseOnUse: true,
      stopShortcut: '',
      allowRemoteAgentAutomation: false,
    },
    asked: [],
    settled: [],
    always: [],
    holds: [],
    notes: [],
  }
  const deps: ComputerUseDeps = {
    platform: overrides?.platform ?? 'darwin',
    ...(overrides?.osRelease !== undefined ? { osRelease: overrides.osRelease } : {}),
    ...(overrides?.readPublisher ? { readPublisher: overrides.readPublisher } : {}),
    userIdleMs: overrides?.userIdleMs ?? (async () => 0),
    driver,
    self: { pids: [13], ids: ['sh.kettu.app'] },
    settings: () => h.settings,
    turnRefusal: overrides?.turnRefusal ?? (() => null),
    ...(overrides?.hostName ? { hostName: overrides.hostName } : {}),
    sessionTitle: (sessionId) => `Title of ${sessionId}`,
    asked: (sessionId, requestId, app) => h.asked.push({ sessionId, requestId, app }),
    settled: (requestId, answer) => h.settled.push([requestId, answer]),
    allowAlways: (app) => h.always.push(app),
    using: () => {},
    permissions: async () => ({ accessibility: true, screenRecording: true }),
    setupAsked: () => {},
    setupDone: () => {},
    setupSettled: () => {},
    stopped: () => {},
    handedBack: (sessionId) => h.notes.push(`${sessionId} handed back`),
    paused: (sessionId, app) => h.notes.push(`${sessionId} paused in ${app}`),
    agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
    held: (hold) => h.holds.push(hold),
    log: () => {},
  }
  return Object.assign(h, { service: new ComputerUse(deps) })
}

/** Runs a call that asks the user, answering the question once it shows. */
async function answered(
  h: Harness,
  sessionId: string,
  name: string,
  input: unknown,
  decision: 'session' | 'always' | 'deny',
): Promise<CallToolResult> {
  const before = h.asked.length
  const pending = h.service.call(sessionId, name, input)
  await vi.waitFor(() => expect(h.asked.length).toBeGreaterThan(before))
  expect(h.service.answer(h.asked[h.asked.length - 1]!.requestId, decision)).toBe(true)
  return pending
}

function code(result: CallToolResult): unknown {
  return (result.structuredContent as { code?: unknown } | undefined)?.code
}

const READ = { pid: 10, window_id: 1 }

afterEach(() => {
  vi.useRealTimers()
})

describe('approval', () => {
  it('asks on the first use of an app in a session, then not again', async () => {
    const h = harness()
    const first = await answered(h, 'a', 'computer_get_window_state', READ, 'session')
    expect(first.isError).toBeUndefined()
    // Only text and pictures pass; a link to a file of the driver's does not.
    expect(first.content.map((item) => item.type)).toEqual(['text', 'image'])
    expect(h.asked).toEqual([
      { sessionId: 'a', requestId: 1, app: { id: 'com.apple.textedit', name: 'TextEdit' } },
    ])
    expect(h.settled).toEqual([[1, 'session']])
    await h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    expect(h.asked).toHaveLength(1)
    expect(h.driver.acted()).toEqual(['get_window_state', 'click'])
  })

  it('asks every other session again, and each app on its own', async () => {
    const h = harness()
    await answered(h, 'a', 'computer_list_windows', { pid: 10 }, 'session')
    h.service.turnEnded('a')
    await answered(h, 'b', 'computer_list_windows', { pid: 10 }, 'session')
    await answered(h, 'b', 'computer_list_windows', { pid: 12 }, 'session')
    expect(h.asked.map((ask) => [ask.sessionId, ask.app.id])).toEqual([
      ['a', 'com.apple.textedit'],
      ['b', 'com.apple.textedit'],
      ['b', 'com.apple.notes'],
    ])
  })

  it('keeps a denial for the rest of the turn without asking again', async () => {
    const h = harness()
    expect(code(await answered(h, 'a', 'computer_list_windows', { pid: 10 }, 'deny'))).toBe(
      'not_allowed',
    )
    expect(code(await h.service.call('a', 'computer_list_windows', { pid: 10 }))).toBe(
      'not_allowed',
    )
    expect(h.asked).toHaveLength(1)
    expect(h.driver.acted()).toEqual([])
    h.service.turnEnded('a')
    void h.service.call('a', 'computer_list_windows', { pid: 10 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(2))
  })

  it('hands Always allow to main and asks no more for an app the settings allow', async () => {
    const h = harness()
    await answered(h, 'a', 'computer_list_windows', { pid: 10 }, 'always')
    expect(h.always).toEqual([{ id: 'com.apple.textedit', name: 'TextEdit' }])
    h.settings.allowedApps = [{ id: 'com.apple.notes', name: 'Notes' }]
    await h.service.call('a', 'computer_list_windows', { pid: 12 })
    expect(h.asked).toHaveLength(1)
  })

  it('fails a question nobody answers in time', async () => {
    vi.useFakeTimers()
    const h = harness()
    const pending = h.service.call('a', 'computer_list_windows', { pid: 10 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(COMPUTER_APP_WAIT_MS)
    expect(code(await pending)).toBe('not_allowed')
    expect(h.settled).toEqual([[1, 'timeout']])
  })

  it('ends a question when its turn ends', async () => {
    const h = harness()
    const pending = h.service.call('a', 'computer_list_windows', { pid: 10 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(1))
    h.service.turnEnded('a')
    expect(code(await pending)).toBe('not_allowed')
    expect(h.service.answer(1, 'session')).toBe(false)
  })
})

describe('what is never touched', () => {
  it('blocks terminals and Kettu without asking', async () => {
    const h = harness()
    expect(code(await h.service.call('a', 'computer_list_windows', { pid: 11 }))).toBe('blocked')
    expect(
      code(await h.service.call('a', 'computer_click', { pid: 13, window_id: 1, x: 1, y: 1 })),
    ).toBe('blocked')
    expect(h.asked).toEqual([])
    expect(h.driver.acted()).toEqual([])
  })

  it('refuses shortcuts and menu items that quit', async () => {
    const h = harness()
    h.settings.allowedApps = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
    expect(
      code(await h.service.call('a', 'computer_hotkey', { ...READ, keys: ['cmd', 'q'] })),
    ).toBe('blocked')
    expect(
      code(
        await h.service.call('a', 'computer_invoke_menu', {
          ...READ,
          path: ['TextEdit', 'Quit TextEdit'],
        }),
      ),
    ).toBe('blocked')
    expect(h.driver.acted()).toEqual([])
  })

  it('takes an element token only from a read of the same app', async () => {
    const h = harness()
    h.settings.allowedApps = [
      { id: 'com.apple.textedit', name: 'TextEdit' },
      { id: 'com.apple.notes', name: 'Notes' },
    ]
    expect(
      code(await h.service.call('a', 'computer_click', { ...READ, element_token: 's00000010:1' })),
    ).toBe('invalid')
    await h.service.call('a', 'computer_get_window_state', READ)
    await h.service.call('a', 'computer_get_window_state', { pid: 12, window_id: 2 })
    expect(
      code(
        await h.service.call('a', 'computer_click', {
          pid: 12,
          window_id: 2,
          element_token: 's00000010:1',
        }),
      ),
    ).toBe('invalid')
    const ok = await h.service.call('a', 'computer_click', {
      ...READ,
      element_token: 's00000010:1',
    })
    expect(ok.isError).toBeUndefined()
  })

  it('does not trust a process id it cannot find', async () => {
    const h = harness()
    expect(code(await h.service.call('a', 'computer_list_windows', { pid: 99 }))).toBe('invalid')
    expect(h.asked).toEqual([])
  })
})

describe('who has the app', () => {
  const TEXTEDIT = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
  const last = (h: Harness) => h.holds[h.holds.length - 1]

  it('tells main the window it uses and where each action lands in it', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    const read = await h.service.call('a', 'computer_get_window_state', READ)
    // The frames Kettu asks for are its own; the agent gets the result it always had.
    expect(h.driver.calls.at(-1)?.args.tree_format).toBe('both')
    expect((read.structuredContent as Record<string, unknown>).elements).toBeUndefined()
    expect(last(h)).toMatchObject({
      sessionId: 'a',
      agentName: 'Claude Code',
      app: 'TextEdit',
      window: { pid: 10, id: 1, title: 'Notes.txt' },
      control: 'agent',
      act: null,
    })
    await h.service.call('a', 'computer_click', { ...READ, x: 200, y: 100 })
    expect(last(h)?.act).toEqual({ seq: 1, kind: 'click', x: 0.25, y: 0.25 })
    // An element's centre, from its frame in screen points.
    await h.service.call('a', 'computer_click', { ...READ, element_token: 's00000010:1' })
    expect(last(h)?.act).toEqual({ seq: 2, kind: 'click', x: 0.125, y: 0.25 })
    // A key has no point of its own: the pointer stays where it was.
    await h.service.call('a', 'computer_press_key', { ...READ, key: 'return' })
    expect(last(h)?.act).toEqual({ seq: 3, kind: 'key', x: 0.125, y: 0.25 })
  })

  it('shows the window when only the light above it keeps the driver from confirming', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    const unverified = (focused: number): CallToolResult => ({
      isError: true,
      content: [{ type: 'text', text: 'bring_to_front: exact window was not verified' }],
      structuredContent: { process_activated: true, observed: { focused_window_id: focused } },
    })
    h.driver.front = unverified(1)
    await expect(h.service.show('a')).resolves.toBeUndefined()
    h.driver.front = unverified(2)
    await expect(h.service.show('a')).rejects.toThrow('not verified')
    await expect(h.service.show('b')).resolves.toBeUndefined()
    expect(h.driver.acted().filter((tool) => tool === 'bring_to_front')).toHaveLength(2)
  })

  it('holds the calls while the user has the app, and goes on when they hand it back', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.takeOver('a')
    expect(last(h)?.control).toBe('you')
    let done = false
    const pending = h.service.call('a', 'computer_click', { ...READ, x: 1, y: 1 })
    void pending.then(() => (done = true))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(done).toBe(false)
    expect(h.driver.acted()).toEqual(['get_window_state'])
    h.service.handBack('a')
    expect((await pending).isError).toBeUndefined()
    expect(h.driver.acted()).toEqual(['get_window_state', 'click'])
    expect(last(h)?.control).toBe('agent')
    expect(h.notes).toEqual(['a handed back'])
  })

  it('answers a long wait before the harness gives up, without failing', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.takeOver('a')
    const pending = h.service.call('a', 'computer_click', { ...READ, x: 1, y: 1 })
    await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
    const result = await pending
    expect(result.isError).toBeUndefined()
    expect(code(result)).toBe('user_has_control')
    expect(h.driver.acted()).toEqual(['get_window_state'])
    // Holding the app outlasts the hold's own idle limit.
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(last(h)?.control).toBe('you')
  })

  it('ends the waiting calls as stopped on Stop and at the end of the turn', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.takeOver('a')
    const stopped = h.service.call('a', 'computer_click', { ...READ, x: 1, y: 1 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.service.control('a', 'stop')
    expect(code(await stopped)).toBe('stopped')
    expect(last(h)).toBeNull()

    h.service.turnEnded('a')
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.takeOver('a')
    const ended = h.service.call('a', 'computer_click', { ...READ, x: 1, y: 1 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.service.turnEnded('a')
    expect(code(await ended)).toBe('stopped')
    expect(h.driver.acted().filter((tool) => tool === 'click')).toEqual([])
  })

  it('pauses when the user brings the app it uses to the front, and only then', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.settings.allowedApps = [...TEXTEDIT, { id: 'com.apple.notes', name: 'Notes' }]
    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    // Another app in front leaves the agent alone.
    h.driver.frontPid = 12
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    expect(last(h)?.control).toBe('agent')
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    expect(last(h)?.control).toBe('you')
    expect(h.notes).toEqual(['a paused in TextEdit'])
    h.service.handBack('a')
    expect(last(h)?.control).toBe('agent')
    // Still in front after Hand back: the app has to leave the front and come back to pause again.
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 4)
    expect(last(h)?.control).toBe('agent')
  })

  it('watches the app again in the next turn, whose first read changes nothing', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.turnEnded('a')
    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    expect(last(h)?.control).toBe('you')
  })

  it('does not pause for the app its own call or Show app brought forward, or with the setting off', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    // The app comes forward right after the agent's click.
    await h.service.call('a', 'computer_click', { ...READ, x: 1, y: 1 })
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS * 2)
    expect(last(h)?.control).toBe('agent')
    h.driver.frontPid = 13
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS * 2)
    await h.service.show('a')
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    expect(last(h)?.control).toBe('agent')
    h.driver.frontPid = 13
    h.settings.pauseOnUse = false
    h.service.settingsChanged()
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS * 3)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 4)
    expect(last(h)?.control).toBe('agent')
    expect(h.notes).toEqual([])
  })

  it('lets only the session holding the computer take it over or hand it back', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.service.takeOver('b')
    expect(last(h)?.control).toBe('agent')
    h.service.takeOver('a')
    h.service.handBack('b')
    expect(last(h)?.control).toBe('you')
  })
})

describe('timeout recovery and call isolation', () => {
  const TEXTEDIT = [{ id: 'com.apple.textedit', name: 'TextEdit' }]

  it('reports MCP -32001 timeout as timeout, clears cached apps, and recovers on the next call', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)

    let failedOnce = false
    h.driver.override = (tool) => {
      if (tool === 'click' && !failedOnce) {
        failedOnce = true
        return Promise.reject(new McpError(ErrorCode.RequestTimeout, 'Request timed out'))
      }
      return null
    }

    const timedOut = await h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    expect(timedOut.isError).toBe(true)
    expect(code(timedOut)).toBe('timeout')

    const listCallsBefore = h.driver.calls.filter((c) => c.tool === 'list_apps').length
    const recovered = await h.service.call('a', 'computer_get_window_state', READ)
    expect(recovered.isError).toBeUndefined()
    // Cached app list was invalidated on timeout so the next call re-checks fresh apps.
    expect(h.driver.calls.filter((c) => c.tool === 'list_apps').length).toBeGreaterThan(
      listCallsBefore,
    )
  })

  it('coalesces concurrent frame() polls with a bounded non-resetting timeout', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)

    let resolveFrame!: (result: CallToolResult) => void
    h.driver.override = (tool) => {
      if (tool !== 'list_windows') return null
      return new Promise<CallToolResult>((resolve) => {
        resolveFrame = resolve
      })
    }

    const p1 = h.service.frame()
    const p2 = h.service.frame()
    const p3 = h.service.frame()

    const frameCalls = h.driver.calls.filter((c) => c.tool === 'list_windows')
    expect(frameCalls).toHaveLength(1)
    expect(frameCalls[0]!.options).toEqual({
      timeoutMs: FRAME_CALL_MS,
      resetOnTimeout: false,
    })

    resolveFrame({
      content: [{ type: 'text', text: 'windows' }],
      structuredContent: {
        windows: [
          {
            window_id: 1,
            title: 'Notes.txt',
            bounds: { x: 10, y: 20, width: 300, height: 200 },
            is_on_screen: true,
            on_current_space: true,
          },
        ],
      },
    })

    const results = await Promise.all([p1, p2, p3])
    expect(results).toEqual([
      { bounds: { x: 10, y: 20, width: 300, height: 200 }, visible: true, title: 'Notes.txt' },
      { bounds: { x: 10, y: 20, width: 300, height: 200 }, visible: true, title: 'Notes.txt' },
      { bounds: { x: 10, y: 20, width: 300, height: 200 }, visible: true, title: 'Notes.txt' },
    ])
  })

  it('allows non-blocked apps directly when allowAppsDirectly returns true while still blocking hard-blocked apps', async () => {
    let allowDirectly = true
    const driver = new FakeDriver()
    const asked: Array<{ sessionId: string; app: ComputerApp }> = []
    const service = new ComputerUse({
      platform: 'darwin',
      driver,
      self: { pids: [1], ids: ['sh.kettu.app'] },
      settings: () => ({
        enabled: true,
        pauseOnUse: true,
        stopShortcut: 'CommandOrControl+Alt+.',
        allowedApps: [],
        blockedApps: [],
        allowRemoteAgentAutomation: false,
      }),
      allowAppsDirectly: () => allowDirectly,
      turnRefusal: () => null,
      using: () => {},
      sessionTitle: () => 'Session',
      asked: (sessionId, _requestId, app) => asked.push({ sessionId, app }),
      settled: () => {},
      allowAlways: () => {},
      permissions: async () => ({ accessibility: true, screenRecording: true }),
      setupAsked: () => {},
      setupDone: () => {},
      setupSettled: () => {},
      stopped: () => {},
      handedBack: () => {},
      paused: () => {},
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      held: () => {},
      log: () => {},
    })
    // Non-blocked app succeeds directly without prompting.
    const ok = await service.call('a', 'computer_list_windows', { pid: 10 })
    expect(ok.isError).toBeUndefined()
    expect(asked).toHaveLength(0)

    // Hard-blocked terminal/Kettu apps stay blocked even when allowAppsDirectly is true.
    expect(code(await service.call('a', 'computer_list_windows', { pid: 11 }))).toBe('blocked')
    expect(code(await service.call('a', 'computer_list_windows', { pid: 13 }))).toBe('blocked')

    // Turning strict mode on restores per-app prompts for new sessions.
    service.turnEnded('a')
    allowDirectly = false
    const pending = service.call('b', 'computer_list_windows', { pid: 12 })
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    expect(asked[0]!.app.id).toBe('com.apple.notes')
    service.turnEnded('b')
    expect(code(await pending)).toBe('not_allowed')
  })

  it('runs pause-on-use frontmost checks with bounded non-resetting timeouts', async () => {
    vi.useFakeTimers()
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    h.driver.calls = []

    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(h.driver.calls).toEqual([
      {
        tool: 'list_apps',
        args: {},
        options: { timeoutMs: PAUSE_CHECK_MS, resetOnTimeout: false },
      },
    ])
  })
})

describe('cross-host computer use (#5903)', () => {
  const CALLER: RemoteComputerCaller = {
    sourceHostName: 'Office Mac',
    sourceSessionId: 'remote-sess-1',
    agentId: 'claude-code',
    agentName: 'Claude Code',
    sessionTitle: 'Cross-host task',
  }

  function remoteHarness(overrides?: {
    strictPermissions?: boolean
    allowRemote?: boolean
    enabled?: boolean
    permissions?: { accessibility: boolean; screenRecording: boolean }
  }) {
    const driver = new FakeDriver()
    const settings: ComputerUseSettings = {
      enabled: overrides?.enabled ?? true,
      allowedApps: [{ id: 'com.apple.textedit', name: 'TextEdit' }],
      blockedApps: [],
      pauseOnUse: true,
      stopShortcut: '',
      allowRemoteAgentAutomation: overrides?.allowRemote ?? true,
    }
    let strict = overrides?.strictPermissions ?? false
    const holds: (ComputerHold | null)[] = []
    const localViews: { sessionId: string; view: ComputerUseView | null }[] = []
    const localStopped: string[] = []
    const service = new ComputerUse({
      platform: 'darwin',
      driver,
      self: { pids: [13], ids: ['sh.kettu.app'] },
      settings: () => settings,
      hostName: () => 'Studio Mac',
      strictPermissions: () => strict,
      turnRefusal: () => null,
      sessionTitle: (id) => `Local ${id}`,
      asked: () => {},
      settled: () => {},
      allowAlways: () => {},
      using: (sessionId, view) => localViews.push({ sessionId, view }),
      permissions: async () =>
        overrides?.permissions ?? { accessibility: true, screenRecording: true },
      setupAsked: () => {},
      setupDone: () => {},
      setupSettled: () => {},
      stopped: (sessionId) => localStopped.push(sessionId),
      handedBack: () => {},
      paused: () => {},
      agent: () => ({ id: 'codex', name: 'Codex' }),
      held: (hold) => holds.push(hold),
      log: () => {},
    })
    return {
      service,
      driver,
      settings,
      holds,
      localViews,
      localStopped,
      setStrict: (v: boolean) => {
        strict = v
      },
    }
  }

  it('exposes optional host schema on all 12 computer_* tools and strips host before calling driver', () => {
    expect(COMPUTER_TOOLS).toHaveLength(12)
    for (const tool of COMPUTER_TOOLS) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { type?: string }>
      expect(props.host?.type).toBe('string')
    }
    expect(extractComputerHost({ pid: 10, host: '  Studio Mac  ' })).toEqual({
      host: 'Studio Mac',
      rest: { pid: 10 },
    })
    expect(extractComputerHost({ pid: 10, host: '' })).toEqual({
      host: null,
      rest: { pid: 10 },
    })
    expect(() => extractComputerHost({ host: 123 })).toThrow(/computer id or display name/i)
    expect(() => extractComputerHost({ host: 'x'.repeat(201) })).toThrow(/at most 200 characters/i)
    expect(
      computerCall('computer_list_windows', { pid: 10, host: 'Studio Mac' }, 'darwin'),
    ).toMatchObject({
      tool: 'computer_list_windows',
      driverTool: 'list_windows',
      args: { pid: 10 },
      pid: 10,
      acts: false,
    })
  })

  it('refuses remote calls when allowRemoteAgentAutomation is off, computer use is off, or permissions are missing', async () => {
    const offSwitch = remoteHarness({ allowRemote: false })
    const r1 = await offSwitch.service.callRemote('dev-1', CALLER, 'computer_list_apps', {})
    expect(r1.isError).toBe(true)
    expect(r1.structuredContent?.code).toBe('unavailable')
    expect(String(r1.structuredContent?.message ?? '')).toMatch(/Remote Agent automation/i)
    expect(offSwitch.driver.calls).toHaveLength(0)

    const offCu = remoteHarness({ enabled: false, allowRemote: true })
    const r2 = await offCu.service.callRemote('dev-1', CALLER, 'computer_list_apps', {})
    expect(r2.isError).toBe(true)
    expect(r2.structuredContent?.code).toBe('unavailable')

    const noPerm = remoteHarness({
      allowRemote: true,
      permissions: { accessibility: false, screenRecording: true },
    })
    const r3 = await noPerm.service.callRemote('dev-1', CALLER, 'computer_list_apps', {})
    expect(r3.isError).toBe(true)
    expect(r3.structuredContent?.code).toBe('unavailable')
    expect(String(r3.structuredContent?.message ?? '')).toMatch(/Accessibility/i)
  })

  it('enforces target-host blocklist, strictPermissions allowlist, single-holder mutex, live switch revocation, and control actions', async () => {
    const h = remoteHarness({ allowRemote: true, strictPermissions: false })

    // Hard-blocked apps (Kettu, Terminal) stay blocked remotely.
    const blockedKettu = await h.service.callRemote('dev-1', CALLER, 'computer_list_windows', {
      pid: 13,
    })
    expect(blockedKettu.isError).toBe(true)
    expect(blockedKettu.structuredContent?.code).toBe('blocked')

    const blockedTerm = await h.service.callRemote('dev-1', CALLER, 'computer_list_windows', {
      pid: 11,
    })
    expect(blockedTerm.isError).toBe(true)
    expect(blockedTerm.structuredContent?.code).toBe('blocked')

    // Allowed app succeeds, publishes hold with sourceHostName/sourceSessionId, and never pollutes local session callbacks.
    const ok = await h.service.callRemote('dev-1', CALLER, 'computer_get_window_state', READ)
    expect(ok.isError).toBeUndefined()
    expect(ok.hold).toMatchObject({ app: 'TextEdit', control: 'agent' })
    expect(h.localViews).toHaveLength(0)
    expect(h.localStopped).toHaveLength(0)
    const remoteKey = remoteComputerSessionKey('dev-1', CALLER.sourceSessionId)
    expect(h.holds.at(-1)).toMatchObject({
      sessionId: remoteKey,
      agentName: 'Claude Code',
      sourceHostName: 'Office Mac',
      sourceSessionId: 'remote-sess-1',
    })

    // Single-holder lock blocks another local session and names the remote source host.
    const localBusy = await h.service.call('local-sess', 'computer_get_window_state', READ)
    expect(code(localBusy)).toBe('busy')
    expect((localBusy.structuredContent as { message?: string }).message).toContain('Office Mac')

    // Remote take-over pauses remote calls until hand-back resumes them.
    const taken = h.service.controlRemote('dev-1', CALLER.sourceSessionId, 'take-over')
    expect(taken?.control).toBe('you')
    const callsBefore = h.driver.calls.length
    const pendingWhilePaused = h.service.callRemote(
      'dev-1',
      CALLER,
      'computer_get_window_state',
      READ,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(h.driver.calls.filter((c) => c.tool === 'get_window_state').length).toBe(1)
    const handed = h.service.controlRemote('dev-1', CALLER.sourceSessionId, 'hand-back')
    expect(handed?.control).toBe('agent')
    const resumed = await pendingWhilePaused
    expect(resumed.isError).toBeUndefined()
    expect(h.driver.calls.length).toBeGreaterThan(callsBefore)

    // strictPermissions requires the app to be pre-approved in settings.allowedApps.
    h.setStrict(true)
    const unapproved = await h.service.callRemote('dev-1', CALLER, 'computer_list_windows', {
      pid: 12,
    })
    expect(unapproved.isError).toBe(true)
    expect(unapproved.structuredContent?.code).toBe('not_allowed')

    // Stored mixed-case allowedApps matches case-insensitively in strict mode, while mixed-case blockedApps still wins.
    h.settings.allowedApps = [{ id: 'Com.Apple.Notes', name: 'Notes' }]
    const approvedMixedCase = await h.service.callRemote('dev-1', CALLER, 'computer_list_windows', {
      pid: 12,
    })
    expect(approvedMixedCase.isError).toBeUndefined()
    h.settings.blockedApps = [{ id: 'COM.APPLE.NOTES', name: 'Notes' }]
    const blockedMixedCase = await h.service.callRemote('dev-1', CALLER, 'computer_list_windows', {
      pid: 12,
    })
    expect(blockedMixedCase.isError).toBe(true)
    expect(blockedMixedCase.structuredContent?.code).toBe('blocked')
    h.settings.blockedApps = []

    // Turning allowRemoteAgentAutomation off immediately tears down the active remote hold.
    h.settings.allowRemoteAgentAutomation = false
    h.service.settingsChanged()
    expect(h.holds.at(-1)).toBeNull()
    const afterOff = await h.service.callRemote('dev-1', CALLER, 'computer_get_window_state', READ)
    expect(afterOff.isError).toBe(true)
    expect(afterOff.structuredContent?.code).toBe('unavailable')
  })

  it('routes local vs remote calls in ComputerToolsRouter, enforces local turnRefusal, and syncs view/control lifecycle', async () => {
    const localH = remoteHarness({ allowRemote: false })
    let refusal: string | null = null
    const bridgeCalls: HostBridgeCall[] = []
    const syncedViews: { sessionId: string; view: ComputerUseView | null }[] = []
    const stoppedSessions: string[] = []
    const router = new ComputerToolsRouter({
      local: localH.service,
      resolveHost: async (ref) => {
        if (ref === 'local') {
          return {
            hostId: null,
            name: 'Local Mac',
            platform: 'darwin',
            online: true,
            self: true,
            projects: [],
            agents: [],
            load: null,
          }
        }
        if (ref === 'offline-mac') {
          return {
            hostId: 'h-off',
            name: 'Offline Mac',
            platform: 'darwin',
            online: false,
            self: false,
            projects: [],
            agents: [],
            load: null,
          }
        }
        return {
          hostId: 'h-studio',
          name: 'Studio Mac',
          platform: 'darwin',
          online: true,
          self: false,
          projects: [],
          agents: [],
          load: null,
        }
      },
      bridge: async (call) => {
        bridgeCalls.push(call)
        if (call.kind === 'computer_call') {
          return {
            ok: true,
            data: {
              content: [{ type: 'text', text: 'remote ok' }],
              hold: {
                app: 'TextEdit',
                appPath: null,
                action: 'read',
                control: 'agent',
                window: null,
                act: null,
              },
            },
          }
        }
        if (call.kind === 'computer_control') {
          if (call.action === 'take-over') {
            return {
              ok: true,
              data: {
                hold: {
                  app: 'TextEdit',
                  appPath: null,
                  action: 'read',
                  control: 'you',
                  window: null,
                  act: null,
                },
              },
            }
          }
          return { ok: true, data: { hold: null } }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Office Mac',
      turnRefusal: () => refusal,
      sessionTitle: () => 'My Task',
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      using: (sessionId, view) => syncedViews.push({ sessionId, view }),
      stopped: (sessionId) => stoppedSessions.push(sessionId),
      log: () => {},
    })

    // 1. Local turnRefusal blocks cross-host pivot before hitting HostBridge.
    refusal = 'Isolated Bot sessions cannot use computer use.'
    const blocked = await router.call('s1', 'computer_list_apps', { host: 'Studio Mac' })
    expect(code(blocked)).toBe('unavailable')
    expect(bridgeCalls).toHaveLength(0)

    // 2. Offline target fails cleanly with unavailable.
    refusal = null
    const offline = await router.call('s1', 'computer_list_apps', { host: 'offline-mac' })
    expect(code(offline)).toBe('unavailable')
    expect(bridgeCalls).toHaveLength(0)

    // 3. Online remote target routes over HostBridge and updates local session view with remoteHost.
    const ok = await router.call('s1', 'computer_get_window_state', {
      host: 'Studio Mac',
      pid: 10,
      window_id: 1,
    })
    expect(ok.isError).toBeUndefined()
    expect(bridgeCalls[0]).toMatchObject({
      kind: 'computer_call',
      hostId: 'h-studio',
      tool: 'computer_get_window_state',
      input: { pid: 10, window_id: 1 },
    })
    expect(syncedViews.at(-1)?.view).toMatchObject({
      app: 'TextEdit',
      control: 'agent',
      remoteHost: { hostId: 'h-studio', hostName: 'Studio Mac' },
    })

    // 4. Local take-over forwards computer_control and updates view to control='you'.
    router.control('s1', 'take-over')
    await vi.waitFor(() => expect(syncedViews.at(-1)?.view?.control).toBe('you'))

    // 5. Local stop clears view, marks stopped, and blocks subsequent calls for the turn until turnEnded.
    router.control('s1', 'stop')
    expect(syncedViews.at(-1)?.view).toBeNull()
    expect(stoppedSessions).toEqual(['s1'])
    const afterStop = await router.call('s1', 'computer_list_apps', { host: 'Studio Mac' })
    expect(code(afterStop)).toBe('stopped')

    // 6. turnEnded resets stopped state for the next turn.
    router.turnEnded('s1')
    const nextTurn = await router.call('s1', 'computer_list_apps', { host: 'Studio Mac' })
    expect(nextTurn.isError).toBeUndefined()

    // 7. shutdown releases remaining remote holds.
    await router.shutdown()
    expect(bridgeCalls.at(-1)).toMatchObject({
      kind: 'computer_control',
      hostId: 'h-studio',
      sourceSessionId: 's1',
      action: 'release',
    })
  })

  it('validates computer_screen_* calls, normalizes keys, and blocks dangerous shortcuts (#5904)', () => {
    expect(
      parseComputerScreenCall('computer_screen_snapshot', { display_index: 1 }, 'darwin'),
    ).toEqual({
      tool: 'computer_screen_snapshot',
      displayIndex: 1,
    })
    expect(() =>
      parseComputerScreenCall('computer_screen_snapshot', { display_index: -1 }, 'darwin'),
    ).toThrow(/display_index/)

    expect(
      parseComputerScreenCall(
        'computer_screen_act',
        {
          action: 'click',
          x: 0.25,
          y: 0.75,
          button: 'right',
          modifiers: ['cmd', 'shift'],
        },
        'darwin',
      ),
    ).toEqual({
      tool: 'computer_screen_act',
      action: 'click',
      events: [
        {
          kind: 'mouseButton',
          button: 'right',
          action: 'click',
          x: 0.25,
          y: 0.75,
          modifiers: ['meta', 'shift'],
        },
      ],
      actKind: 'click',
      actPoint: { x: 0.25, y: 0.75 },
      includeScreenshot: false,
    })
    expect(() =>
      parseComputerScreenCall('computer_screen_act', { action: 'click', x: 1.5, y: 0.2 }, 'darwin'),
    ).toThrow(/0 to 1/)

    expect(
      parseComputerScreenCall(
        'computer_screen_act',
        {
          action: 'drag',
          x: 0.1,
          y: 0.2,
          to_x: 0.8,
          to_y: 0.9,
        },
        'darwin',
      ),
    ).toMatchObject({
      action: 'drag',
      actKind: 'drag',
      actPoint: { x: 0.8, y: 0.9 },
      events: [
        { kind: 'mouseButton', button: 'left', action: 'down', x: 0.1, y: 0.2 },
        { kind: 'mouseMove', x: 0.8, y: 0.9 },
        { kind: 'mouseButton', button: 'left', action: 'up', x: 0.8, y: 0.9 },
      ],
    })

    expect(normalizeScreenKeyCode('enter')).toBe('Enter')
    expect(normalizeScreenKeyCode('a')).toBe('KeyA')
    expect(normalizeScreenKeyCode('5')).toBe('Digit5')
    expect(normalizeScreenKeyCode('ArrowDown')).toBe('ArrowDown')

    expect(
      parseComputerScreenCall(
        'computer_screen_act',
        {
          action: 'key',
          key: 'c',
          modifiers: ['cmd'],
        },
        'darwin',
      ),
    ).toMatchObject({
      tool: 'computer_screen_act',
      action: 'key',
      actKind: 'key',
      events: [{ kind: 'key', code: 'KeyC', action: 'press', modifiers: ['meta'] }],
    })

    // Dangerous system shortcuts must be refused before reaching input injection.
    expect(isRefusedScreenShortcut('KeyQ', ['meta'], 'darwin')).toBe(true)
    expect(isRefusedScreenShortcut('KeyQ', ['meta', 'ctrl'], 'darwin')).toBe(true)
    expect(isRefusedScreenShortcut('F4', ['alt'], 'win32')).toBe(true)
    expect(isRefusedScreenShortcut('Delete', ['ctrl', 'alt'], 'win32')).toBe(true)
    expect(() =>
      parseComputerScreenCall(
        'computer_screen_act',
        { action: 'key', key: 'q', modifiers: ['cmd'] },
        'darwin',
      ),
    ).toThrow(/quits an app/i)
    expect(() =>
      parseComputerScreenCall(
        'computer_screen_act',
        { action: 'key', key: 'f4', modifiers: ['alt'] },
        'win32',
      ),
    ).toThrow(/quits an app/i)

    expect(
      parseComputerScreenCall(
        'computer_screen_act',
        { action: 'type', text: '你好 Kettu!' },
        'darwin',
      ),
    ).toMatchObject({
      tool: 'computer_screen_act',
      action: 'type',
      actKind: 'type',
      events: [{ kind: 'text', text: '你好 Kettu!' }],
    })

    expect(
      parseComputerScreenCall(
        'computer_screen_act',
        {
          action: 'ask_user',
          step: 'sign_in',
          reason: 'Please enter your Apple ID password.',
          target: 'System Settings',
        },
        'darwin',
      ),
    ).toEqual({
      tool: 'computer_screen_act',
      action: 'ask_user',
      step: 'sign_in',
      reason: 'Please enter your Apple ID password.',
      target: 'System Settings',
    })
  })

  it('routes local & remote computer_screen_* tools, syncs ask/surface, and publishes calling-host targetHostName hold (#5904)', async () => {
    const localH = remoteHarness({ allowRemote: false })
    const bridgeCalls: HostBridgeCall[] = []
    const syncedViews: { sessionId: string; view: ComputerUseView | null }[] = []
    const outgoingHolds: (ComputerHold | null)[] = []
    const router = new ComputerToolsRouter({
      local: localH.service,
      resolveHost: async () => ({
        hostId: 'h-studio',
        name: 'Studio Mac',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge: async (call) => {
        bridgeCalls.push(call)
        if (call.kind === 'remote_desktop_agent_call') {
          return {
            ok: true,
            data: {
              content: [{ type: 'text', text: 'local screen ok' }],
              hold: {
                app: 'Built-in Retina Display',
                appPath: null,
                action: 'read',
                control: 'agent',
                surface: 'screen',
                window: null,
                act: null,
                ask: { step: 'sign_in', reason: 'Sign in locally', target: 'Safari' },
              },
            },
          }
        }
        if (call.kind === 'computer_call') {
          return {
            ok: true,
            data: {
              content: [{ type: 'text', text: 'remote screen ok' }],
              hold: {
                app: 'Studio Display',
                appPath: null,
                action: 'act',
                control: 'agent',
                surface: 'screen',
                window: null,
                act: { seq: 1, kind: 'click', x: 0.4, y: 0.5 },
              },
            },
          }
        }
        if (call.kind === 'remote_desktop_agent_control' || call.kind === 'computer_control') {
          return { ok: true, data: { hold: null } }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Office Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'Vision Task',
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      using: (sessionId, view) => syncedViews.push({ sessionId, view }),
      stopped: () => {},
      held: (hold) => outgoingHolds.push(hold),
      log: () => {},
    })

    // 1. Local computer_screen_snapshot routes through remote_desktop_agent_call and syncs surface + ask.
    const localSnap = await router.call('s-local', 'computer_screen_snapshot', {})
    expect(localSnap.isError).toBeUndefined()
    expect(bridgeCalls[0]).toMatchObject({
      kind: 'remote_desktop_agent_call',
      deviceId: 'local',
      tool: 'computer_screen_snapshot',
    })
    expect(syncedViews.at(-1)?.view).toMatchObject({
      app: 'Built-in Retina Display',
      surface: 'screen',
      ask: { step: 'sign_in', reason: 'Sign in locally', target: 'Safari' },
    })

    router.control('s-local', 'stop')
    expect(bridgeCalls.at(-1)).toMatchObject({
      kind: 'remote_desktop_agent_control',
      deviceId: 'local',
      sourceSessionId: 's-local',
      action: 'stop',
    })
    expect(code(await router.call('s-local', 'computer_screen_snapshot', {}))).toBe('stopped')
    router.turnEnded('s-local')

    // 2. Cross-host computer_screen_act publishes outgoing targetHostName hold for calling-host emergency stop.
    const remoteAct = await router.call('s-remote', 'computer_screen_act', {
      host: 'Studio Mac',
      action: 'click',
      x: 0.4,
      y: 0.5,
    })
    expect(remoteAct.isError).toBeUndefined()
    expect(syncedViews.at(-1)?.view).toMatchObject({
      surface: 'screen',
      remoteHost: { hostId: 'h-studio', hostName: 'Studio Mac' },
      act: { seq: 1, kind: 'click', x: 0.4, y: 0.5 },
    })
    expect(outgoingHolds.at(-1)).toMatchObject({
      sessionId: 's-remote',
      agentName: 'Claude Code',
      targetHostName: 'Studio Mac',
    })

    // Stopping clears the outgoing hold immediately.
    router.control('s-remote', 'stop')
    expect(outgoingHolds.at(-1)).toBeNull()
  })
})

describe('strict computerUse.enabled enforcement (#6145)', () => {
  it('refuses local execution immediately when computerUse.enabled is false without calling setUp, probing permissions, or starting the driver', async () => {
    const driver = new FakeDriver()
    const permissions = vi.fn(async () => ({ accessibility: false, screenRecording: false }))
    const setupAsked = vi.fn()
    const holds: (ComputerHold | null)[] = []
    let enabled = false
    const service = new ComputerUse({
      platform: 'darwin',
      driver,
      self: { pids: [13], ids: ['sh.kettu.app'] },
      settings: () => ({
        enabled,
        allowedApps: [{ id: 'com.apple.textedit', name: 'TextEdit' }],
        blockedApps: [],
        pauseOnUse: true,
        stopShortcut: '',
        allowRemoteAgentAutomation: false,
      }),
      turnRefusal: () => null,
      sessionTitle: () => 'Session',
      asked: () => {},
      settled: () => {},
      allowAlways: () => {},
      using: () => {},
      permissions,
      setupAsked,
      setupDone: () => {},
      setupSettled: () => {},
      stopped: () => {},
      handedBack: () => {},
      paused: () => {},
      agent: () => ({ id: 'codex', name: 'Codex' }),
      held: (hold) => holds.push(hold),
      log: () => {},
    })

    expect(service.isEnabled()).toBe(false)
    const res = await service.call('s1', 'computer_list_apps', {})
    expect(res.isError).toBe(true)
    expect(code(res)).toBe('unavailable')
    expect(String((res.structuredContent as { message?: string }).message ?? '')).toMatch(
      /disabled/i,
    )
    expect(setupAsked).not.toHaveBeenCalled()
    expect(permissions).not.toHaveBeenCalled()
    expect(driver.calls).toHaveLength(0)
    expect(holds).toHaveLength(0)

    // Turning enabled back on with missing OS permissions still allows the OS permission setup flow,
    // and flipping enabled back off settles that waiting setup immediately.
    const setupSettled = vi.fn()
    enabled = true
    const service2 = new ComputerUse({
      platform: 'darwin',
      driver,
      self: { pids: [13], ids: ['sh.kettu.app'] },
      settings: () => ({
        enabled,
        allowedApps: [],
        blockedApps: [],
        pauseOnUse: true,
        stopShortcut: '',
        allowRemoteAgentAutomation: false,
      }),
      turnRefusal: () => null,
      sessionTitle: () => 'Session',
      asked: () => {},
      settled: () => {},
      allowAlways: () => {},
      using: () => {},
      permissions,
      setupAsked,
      setupDone: () => {},
      setupSettled,
      stopped: () => {},
      handedBack: () => {},
      paused: () => {},
      agent: () => ({ id: 'codex', name: 'Codex' }),
      held: () => {},
      log: () => {},
    })
    const pending = service2.call('s2', 'computer_list_apps', {})
    await vi.waitFor(() => expect(setupAsked).toHaveBeenCalledTimes(1))
    enabled = false
    service2.settingsChanged()
    const afterOff = await pending
    expect(afterOff.isError).toBe(true)
    expect(code(afterOff)).toBe('unavailable')
    expect(setupSettled).toHaveBeenCalledWith(1, 'declined')
  })

  it('refuses local, screen vision, and cross-host calls in ComputerToolsRouter when computerUse.enabled is false', async () => {
    const localH = harness()
    localH.settings.enabled = false
    const bridge = vi.fn(async () => ({ ok: true as const, data: {} }))
    const router = new ComputerToolsRouter({
      local: localH.service,
      enabled: () => localH.settings.enabled,
      resolveHost: async () => ({
        hostId: 'h-studio',
        name: 'Studio Mac',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge,
      localHostName: () => 'Office Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'Task',
      agent: () => ({ id: 'codex', name: 'Codex' }),
      using: () => {},
      stopped: () => {},
      log: () => {},
    })

    expect(router.enabled()).toBe(false)
    for (const [tool, input] of [
      ['computer_list_apps', {}],
      ['computer_screen_snapshot', {}],
      ['computer_list_apps', { host: 'Studio Mac' }],
    ] as const) {
      const res = await router.call('s1', tool, input)
      expect(res.isError).toBe(true)
      expect(code(res)).toBe('unavailable')
    }
    expect(localH.driver.calls).toHaveLength(0)
    expect(bridge).not.toHaveBeenCalled()
  })
})

class FakeDriverStderr extends EventEmitter {
  pushText(text: string): void {
    this.emit('data', Buffer.from(text))
  }
}

interface FakeDriverConnectionHandle {
  readonly index: number
  readonly pid: number
  readonly stderr: FakeDriverStderr
  readonly client: DriverClientLike
  readonly transport: DriverTransportLike
  emitClose: () => void
}

function makeFakeDriverConnection(
  index: number,
  config: {
    connectHandler?: (handle: FakeDriverConnectionHandle) => Promise<void>
    callHandler?: (
      name: string,
      args: Record<string, unknown>,
      handle: FakeDriverConnectionHandle,
    ) => Promise<CallToolResult>
  } = {},
): FakeDriverConnectionHandle {
  const pid = 2000 + index
  let exposedPid: number | null = null
  const stderr = new FakeDriverStderr()
  let closed = false
  const pendingRejects = new Set<(error: Error) => void>()

  const transport: DriverTransportLike = {
    get pid() {
      return exposedPid
    },
    stderr,
    async start() {
      exposedPid = pid
    },
    async close() {
      exposedPid = null
      if (!closed) {
        closed = true
        transport.onclose?.()
      }
    },
  }

  const client: DriverClientLike = {
    async connect(t) {
      const prevOnClose = t.onclose
      t.onclose = () => {
        prevOnClose?.()
        const error = new McpError(ErrorCode.ConnectionClosed, 'Connection closed')
        for (const reject of [...pendingRejects]) reject(error)
        pendingRejects.clear()
        client.onclose?.()
      }
      await t.start?.()
      if (config.connectHandler) {
        await config.connectHandler(handle)
      }
    },
    async callTool(params) {
      if (config.callHandler) {
        return new Promise<CallToolResult>((resolve, reject) => {
          const onReject = (error: Error) => {
            pendingRejects.delete(onReject)
            reject(error)
          }
          pendingRejects.add(onReject)
          config.callHandler!(params.name, params.arguments, handle).then(
            (result) => {
              pendingRejects.delete(onReject)
              resolve(result)
            },
            (error: unknown) => {
              pendingRejects.delete(onReject)
              reject(error)
            },
          )
        })
      }
      return { content: [{ type: 'text', text: `${params.name} ok #${index}` }] }
    },
    async close() {
      await transport.close()
    },
  }

  const handle: FakeDriverConnectionHandle = {
    index,
    pid,
    stderr,
    client,
    transport,
    emitClose: () => {
      if (!closed) {
        closed = true
        transport.onclose?.()
      }
    },
  }
  return handle
}

describe('cua-driver MCP launch protocol', () => {
  it('requests direct legacy per-tool MCP surface with no-overlay, embedded, and offline env switches (#12786)', () => {
    expect(DRIVER_MCP_ARGS).toEqual(['mcp', '--direct', '--legacy-mcp', '--no-overlay'])
    expect(driverEnv({ DISPLAY: ':0', CUA_DRIVER_PERMISSION_MODE: 'unrestricted' })).toEqual({
      DISPLAY: ':0',
      CUA_DRIVER_EMBEDDED: '1',
      DO_NOT_TRACK: '1',
      CUA_DRIVER_RS_UPDATE_CHECK: 'false',
      CUA_DRIVER_DISABLE_UNRESTRICTED: '1',
    })
  })
})

describe('cua-driver crash resilience (#6121)', () => {
  const TEXTEDIT = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
  const NOTES = [{ id: 'com.apple.notes', name: 'Notes' }]

  it('detects macOS 14 (Darwin 23.x) accurately', () => {
    expect(isMacOs14('darwin', '23.6.0')).toBe(true)
    expect(isMacOs14('darwin', '23.0.0')).toBe(true)
    expect(isMacOs14('darwin', '24.1.0')).toBe(false)
    expect(isMacOs14('darwin', '22.6.0')).toBe(false)
    expect(isMacOs14('win32', '23.6.0')).toBe(false)
    expect(isMacOs14('linux', '23.6.0')).toBe(false)
  })

  it('opens a cooldown circuit breaker in ComputerDriver after repeated crashes even with read-only polls interleaved', async () => {
    vi.useFakeTimers()
    let spawns = 0
    const killed: number[] = []
    const driver = new ComputerDriver({
      path: '/fake/cua-driver',
      log: () => {},
      crashLimit: 3,
      crashWindowMs: 60_000,
      crashCooldownMs: 30_000,
      killPid: async (pid) => {
        killed.push(pid)
      },
      createConnection: async (): Promise<DriverConnection> => {
        spawns += 1
        const handle = makeFakeDriverConnection(spawns, {
          callHandler: async (name, _args, current) => {
            if (name === 'list_apps' || name === 'list_windows') {
              return { content: [{ type: 'text', text: `${name} ok` }] }
            }
            current.stderr.pushText('fatal: segmentation fault')
            current.emitClose()
            return new Promise<CallToolResult>(() => {})
          },
        })
        return { client: handle.client, transport: handle.transport }
      },
    })

    // Crash 1 on click while a background list_windows succeeds before it.
    await expect(driver.call('list_apps', {})).resolves.toMatchObject({
      content: [{ text: 'list_apps ok' }],
    })
    const err1 = await driver.call('click', {}).catch((e: unknown) => e)
    expect(isDriverCrashError(err1)).toBe(true)
    expect(err1).toMatchObject({
      crashCount: 1,
      circuitOpen: false,
      blockedByCircuit: false,
      tool: 'click',
      detail: 'fatal: segmentation fault',
    })

    // Interleaved read-only poll respawns and succeeds, but must NOT wipe the sliding crash window.
    await expect(driver.call('list_windows', {})).resolves.toMatchObject({
      content: [{ text: 'list_windows ok' }],
    })
    const err2 = await driver.call('press_key', {}).catch((e: unknown) => e)
    expect(err2).toBeInstanceOf(ComputerDriverCrashError)
    expect(err2).toMatchObject({ crashCount: 2, circuitOpen: false, blockedByCircuit: false })

    // Crash 3 opens the circuit breaker.
    const err3 = await driver.call('type_text', {}).catch((e: unknown) => e)
    expect(err3).toBeInstanceOf(ComputerDriverCrashError)
    expect(err3).toMatchObject({ crashCount: 3, circuitOpen: true, blockedByCircuit: false })
    expect(spawns).toBe(3)

    // Subsequent calls during cooldown are refused immediately WITHOUT spawning another process.
    const blocked = await driver.call('list_windows', {}).catch((e: unknown) => e)
    expect(blocked).toBeInstanceOf(ComputerDriverCrashError)
    expect(blocked).toMatchObject({ crashCount: 3, circuitOpen: true, blockedByCircuit: true })
    expect((blocked as ComputerDriverCrashError).retryAfterMs).toBeGreaterThan(0)
    expect(spawns).toBe(3)

    // Once cooldown expires, a fresh process can start again.
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(driver.call('list_apps', {})).resolves.toMatchObject({
      content: [{ text: 'list_apps ok' }],
    })
    expect(spawns).toBe(4)

    await driver.stop()
    expect(killed).toEqual([])
  })

  it('deduplicates concurrent failures from one driver crash and never counts intentional stop() or MCP timeouts as crashes', async () => {
    let spawns = 0
    let activeHandle: FakeDriverConnectionHandle | null = null
    let mode: 'hang-then-crash' | 'hang-then-stop' | 'timeout' | 'epipe' = 'hang-then-crash'
    const driver = new ComputerDriver({
      path: '/fake/cua-driver',
      log: () => {},
      crashLimit: 2,
      crashWindowMs: 60_000,
      crashCooldownMs: 30_000,
      killPid: async () => {},
      createConnection: async (): Promise<DriverConnection> => {
        spawns += 1
        const handle = makeFakeDriverConnection(spawns, {
          callHandler: async (_name, _args, current) => {
            activeHandle = current
            if (mode === 'timeout') {
              throw new McpError(ErrorCode.RequestTimeout, 'Request timed out')
            }
            if (mode === 'epipe') {
              const err = new Error('write EPIPE') as NodeJS.ErrnoException
              err.code = 'EPIPE'
              throw err
            }
            return new Promise<CallToolResult>(() => {})
          },
        })
        return { client: handle.client, transport: handle.transport }
      },
    })

    // Two concurrent calls on the same crashed session count as ONE crash (not two).
    const p1 = driver.call('click', {})
    const p2 = driver.call('list_windows', {})
    await vi.waitFor(() => expect(activeHandle).not.toBeNull())
    activeHandle!.emitClose()
    const [r1, r2] = await Promise.all([p1.catch((e: unknown) => e), p2.catch((e: unknown) => e)])
    expect(r1).toMatchObject({ crashCount: 1, circuitOpen: false, blockedByCircuit: false })
    expect(r2).toMatchObject({ crashCount: 1, circuitOpen: false, blockedByCircuit: false })

    // MCP -32001 timeout resets the driver but must NOT count as a crash.
    mode = 'timeout'
    const timedOut = await driver.call('click', {}).catch((e: unknown) => e)
    expect(isDriverCrashError(timedOut)).toBe(false)
    expect((timedOut as McpError).code).toBe(ErrorCode.RequestTimeout)

    // EPIPE before onclose counts once (bringing total to 2 and opening the breaker).
    mode = 'epipe'
    const epipe = await driver.call('type_text', {}).catch((e: unknown) => e)
    expect(epipe).toBeInstanceOf(ComputerDriverCrashError)
    expect(epipe).toMatchObject({ crashCount: 2, circuitOpen: true, blockedByCircuit: false })

    // Explicit stop() clears crash state, and stopping an in-flight call is NOT classified as a crash.
    await driver.stop()
    activeHandle = null
    mode = 'hang-then-stop'
    const stoppedCall = driver.call('click', {})
    await vi.waitFor(() => expect(activeHandle).not.toBeNull())
    await driver.stop()
    const stopErr = await stoppedCall.catch((e: unknown) => e)
    expect(isDriverCrashError(stopErr)).toBe(false)
  })

  it('classifies startup crashes during connect() as ComputerDriverCrashError', async () => {
    let spawns = 0
    const driver = new ComputerDriver({
      path: '/fake/cua-driver',
      log: () => {},
      crashLimit: 2,
      killPid: async () => {},
      createConnection: async (): Promise<DriverConnection> => {
        spawns += 1
        const handle = makeFakeDriverConnection(spawns, {
          connectHandler: async (current) => {
            current.emitClose()
            throw new McpError(ErrorCode.ConnectionClosed, 'Connection closed')
          },
        })
        return { client: handle.client, transport: handle.transport }
      },
    })

    const err1 = await driver.call('list_apps', {}).catch((e: unknown) => e)
    expect(err1).toBeInstanceOf(ComputerDriverCrashError)
    expect(err1).toMatchObject({ crashCount: 1, circuitOpen: false, blockedByCircuit: false })

    const err2 = await driver.call('list_apps', {}).catch((e: unknown) => e)
    expect(err2).toBeInstanceOf(ComputerDriverCrashError)
    expect(err2).toMatchObject({ crashCount: 2, circuitOpen: true, blockedByCircuit: false })

    const blocked = await driver.call('list_apps', {}).catch((e: unknown) => e)
    expect(blocked).toMatchObject({ crashCount: 2, circuitOpen: true, blockedByCircuit: true })
    expect(spawns).toBe(2)
    await driver.stop()
  })

  it('clears stale snapshots on driver crash, pauses acting on an app after repeated crashes, and includes macOS 14 guidance', async () => {
    const h = harness({ platform: 'darwin', osRelease: '23.6.0' })
    h.settings.allowedApps = [...TEXTEDIT, ...NOTES]

    // Read window first to populate apps cache + snapshot token.
    const read = await h.service.call('a', 'computer_get_window_state', READ)
    expect(read.isError).toBeUndefined()

    // Crash 1 during computer_click: clears stale snapshots and reports macOS 14 + screen fallback guidance.
    h.driver.override = (tool) => {
      if (tool === 'click' || tool === 'press_key') {
        return Promise.reject(
          new ComputerDriverCrashError('Cua Driver crashed during click', {
            tool,
            crashCount: 1,
            circuitOpen: false,
            blockedByCircuit: false,
          }),
        )
      }
      return null
    }

    const crash1 = await h.service.call('a', 'computer_click', {
      ...READ,
      element_token: 's00000010:1',
    })
    expect(crash1.isError).toBe(true)
    expect(code(crash1)).toBe('failed')
    const msg1 = String((crash1.structuredContent as { message?: string }).message ?? '')
    expect(msg1).toMatch(/crashed unexpectedly/i)
    expect(msg1).toMatch(/macOS 14/i)
    expect(msg1).toContain('computer_screen_snapshot')
    expect(msg1).toContain('computer_screen_act')

    // Stale element token from before the crash is now rejected before reaching the driver.
    const callsBeforeStale = h.driver.calls.length
    const stale = await h.service.call('a', 'computer_click', {
      ...READ,
      element_token: 's00000010:1',
    })
    expect(code(stale)).toBe('invalid')
    expect(h.driver.calls.slice(callsBeforeStale).map((c) => c.tool)).toEqual(['list_apps'])

    // Crash 2 on TextEdit reaches APP_ACT_CRASH_LIMIT (2).
    expect(APP_ACT_CRASH_LIMIT).toBe(2)
    const crash2 = await h.service.call('a', 'computer_press_key', { ...READ, key: 'return' })
    expect(crash2.isError).toBe(true)
    expect(code(crash2)).toBe('failed')
    expect(String((crash2.structuredContent as { message?: string }).message ?? '')).toMatch(
      /paused for the rest of this turn/i,
    )

    // Attempts 3, 4, 5 on TextEdit are refused BEFORE invoking the driver (no crash loop).
    const actedBefore = h.driver.acted().length
    for (let i = 0; i < 3; i++) {
      const blocked = await h.service.call('a', 'computer_click', { ...READ, x: 10, y: 10 })
      expect(blocked.isError).toBe(true)
      expect(code(blocked)).toBe('failed')
      expect(String((blocked.structuredContent as { message?: string }).message ?? '')).toMatch(
        /paused for the rest of this turn/i,
      )
    }
    expect(h.driver.acted()).toHaveLength(actedBefore)

    // Read-only calls on TextEdit and acting calls on another app (Notes) still work.
    h.driver.override = null
    expect((await h.service.call('a', 'computer_get_window_state', READ)).isError).toBeUndefined()
    expect(
      (await h.service.call('a', 'computer_click', { pid: 12, window_id: 2, x: 5, y: 5 })).isError,
    ).toBeUndefined()

    // Next turn resets the per-app crash guard so TextEdit can be used again.
    h.service.turnEnded('a')
    expect(
      (await h.service.call('a', 'computer_click', { ...READ, x: 10, y: 10 })).isError,
    ).toBeUndefined()
  })

  it('omits macOS 14 note outside Darwin 23.x and avoids exact-window bring_to_front only on macOS 14', async () => {
    const mac14 = harness({ platform: 'darwin', osRelease: '23.6.0' })
    mac14.settings.allowedApps = TEXTEDIT
    await mac14.service.call('a', 'computer_get_window_state', READ)
    await mac14.service.show('a')
    expect(mac14.driver.calls.at(-1)).toMatchObject({
      tool: 'bring_to_front',
      args: { pid: 10 },
    })

    const mac15 = harness({ platform: 'darwin', osRelease: '24.2.0' })
    mac15.settings.allowedApps = TEXTEDIT
    await mac15.service.call('a', 'computer_get_window_state', READ)
    await mac15.service.show('a')
    expect(mac15.driver.calls.at(-1)).toMatchObject({
      tool: 'bring_to_front',
      args: { pid: 10, window_id: 1 },
    })

    mac15.driver.override = (tool) =>
      tool === 'click'
        ? Promise.reject(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'))
        : null
    const crash = await mac15.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    const msg = String((crash.structuredContent as { message?: string }).message ?? '')
    expect(msg).toMatch(/crashed unexpectedly/i)
    expect(msg).not.toMatch(/macOS 14/i)
  })

  it('degrades frame() cleanly on driver crash, respects stop() mid-call, and guards blockedByCircuit without blaming the app', async () => {
    const h = harness({ platform: 'darwin', osRelease: '23.6.0' })
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)

    // When the global driver breaker is open, frame() returns null cleanly instead of throwing.
    const circuitErr = new ComputerDriverCrashError('Cua Driver is paused after 3 recent crashes', {
      tool: 'click',
      crashCount: 3,
      circuitOpen: true,
      blockedByCircuit: true,
      retryAfterMs: 25_000,
    })
    h.driver.override = () => Promise.reject(circuitErr)
    await expect(h.service.frame()).resolves.toBeNull()

    // Circuit-blocked calls return cooldown guidance without consuming the per-app crash budget.
    h.driver.override = (tool) => (tool === 'click' ? Promise.reject(circuitErr) : null)
    const blocked1 = await h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    const blocked2 = await h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    expect(String((blocked1.structuredContent as { message?: string }).message ?? '')).toMatch(
      /temporarily paused for 25s/i,
    )
    expect(String((blocked2.structuredContent as { message?: string }).message ?? '')).toMatch(
      /temporarily paused for 25s/i,
    )
    h.driver.override = null
    expect(
      (await h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })).isError,
    ).toBeUndefined()

    // Pressing stop() while a driver call is in flight returns 'stopped' instead of a crash error.
    let rejectInFlight!: (error: Error) => void
    h.driver.override = (tool) => {
      if (tool !== 'click') return null
      return new Promise<CallToolResult>((_resolve, reject) => {
        rejectInFlight = reject
      })
    }
    const pending = h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    await vi.waitFor(() => expect(rejectInFlight).toBeTypeOf('function'))
    h.service.stop('a')
    rejectInFlight(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'))
    expect(code(await pending)).toBe('stopped')
  })

  it('enforces per-app acting crash pauses on callRemote and resets them on remote release', async () => {
    const h = harness({ platform: 'darwin', osRelease: '23.6.0' })
    h.settings.allowRemoteAgentAutomation = true
    h.settings.allowedApps = TEXTEDIT
    const caller: RemoteComputerCaller = {
      sourceHostName: 'Office Mac',
      sourceSessionId: 'remote-crash-1',
      agentId: 'codex',
      agentName: 'Codex',
      sessionTitle: 'Remote crash test',
    }
    h.driver.override = (tool) =>
      tool === 'click'
        ? Promise.reject(new McpError(ErrorCode.ConnectionClosed, 'Connection closed'))
        : null

    const first = await h.service.callRemote('dev-1', caller, 'computer_click', {
      ...READ,
      x: 5,
      y: 5,
    })
    expect(first.isError).toBe(true)
    expect(first.structuredContent?.code).toBe('failed')
    expect(String(first.structuredContent?.message ?? '')).toMatch(/macOS 14/i)

    const second = await h.service.callRemote('dev-1', caller, 'computer_click', {
      ...READ,
      x: 5,
      y: 5,
    })
    expect(second.isError).toBe(true)
    expect(String(second.structuredContent?.message ?? '')).toMatch(
      /paused for the rest of this turn/i,
    )

    const actedBefore = h.driver.acted().length
    const third = await h.service.callRemote('dev-1', caller, 'computer_click', {
      ...READ,
      x: 5,
      y: 5,
    })
    expect(third.isError).toBe(true)
    expect(h.driver.acted()).toHaveLength(actedBefore)

    // Releasing the remote session clears the per-app crash guard.
    h.service.controlRemote('dev-1', caller.sourceSessionId, 'release')
    h.driver.override = null
    const recovered = await h.service.callRemote('dev-1', caller, 'computer_click', {
      ...READ,
      x: 5,
      y: 5,
    })
    expect(recovered.isError).toBeUndefined()
  })
})

describe('delivery_mode escalation & schema/allowlist parity (#8303)', () => {
  const TEXTEDIT = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
  const ACTING_WINDOW_SAMPLES: ReadonlyArray<{
    tool: string
    driverTool: string
    input: Record<string, unknown>
  }> = [
    { tool: 'computer_click', driverTool: 'click', input: { ...READ, x: 10, y: 20 } },
    { tool: 'computer_type_text', driverTool: 'type_text', input: { ...READ, text: 'hello' } },
    { tool: 'computer_press_key', driverTool: 'press_key', input: { ...READ, key: 'return' } },
    { tool: 'computer_hotkey', driverTool: 'hotkey', input: { ...READ, keys: ['cmd', 's'] } },
    {
      tool: 'computer_scroll',
      driverTool: 'scroll',
      input: { ...READ, x: 100, y: 200, direction: 'down', by: 'page', amount: 1 },
    },
    {
      tool: 'computer_drag',
      driverTool: 'drag',
      input: { ...READ, from_x: 10, from_y: 20, to_x: 100, to_y: 200 },
    },
    {
      tool: 'computer_invoke_menu',
      driverTool: 'invoke_menu',
      input: { ...READ, path: ['File', 'Save'] },
    },
  ]

  describe.each([
    { tool: 'computer_get_window_state', driverTool: 'get_window_state', input: READ },
    ...ACTING_WINDOW_SAMPLES,
  ])('$tool window ids', ({ tool, driverTool, input }) => {
    it.each([0, 4_294_967_295, 4_294_967_296, 281_479_003_242_503, Number.MAX_SAFE_INTEGER])(
      'passes safe window id %s unchanged',
      async (window_id) => {
        const args = { ...input, window_id }
        const call = computerCall(tool, args, 'linux')
        expect(call.windowId).toBe(window_id)
        expect(call.args.target ?? call.args).toMatchObject({ pid: 10, window_id })
        const h = harness({ platform: 'linux' })
        expect((await answered(h, 'a', tool, args, 'session')).isError).toBeUndefined()
        const sent = h.driver.calls.find((item) => item.tool === driverTool)
        expect(JSON.parse(JSON.stringify(sent?.args))).toMatchObject(call.args)
        await h.service.shutdown()
      },
    )

    it.each([2 ** 53, -1, 0.5, NaN, Infinity, '1', true, null, undefined, {}])(
      'rejects invalid window id %s',
      (window_id) => {
        expect(() => computerCall(tool, { ...input, window_id }, 'linux')).toThrow(/^window_id /)
      },
    )

    it('keeps the uint32 pid limit', () => {
      const parse = (pid: number) => computerCall(tool, { ...input, pid }, 'linux')
      expect(parse(4_294_967_295).pid).toBe(4_294_967_295)
      expect(() => parse(4_294_967_296)).toThrow(/^pid /)
    })
  })

  it('exposes delivery_mode schema and forwards background/foreground on all acting window tools', () => {
    const byName = new Map(COMPUTER_TOOLS.map((tool) => [tool.name, tool]))
    for (const sample of ACTING_WINDOW_SAMPLES) {
      const schema = byName.get(sample.tool)?.inputSchema
      const prop = (schema?.properties as Record<string, Record<string, unknown>> | undefined)
        ?.delivery_mode
      expect(prop, `${sample.tool} should declare delivery_mode`).toMatchObject({
        type: 'string',
        enum: ['background', 'foreground'],
        default: 'background',
      })

      const defaulted = computerCall(sample.tool, sample.input, 'darwin')
      expect(defaulted.driverTool).toBe(sample.driverTool)
      expect(defaulted.args.delivery_mode).toBe('background')

      const background = computerCall(
        sample.tool,
        { ...sample.input, delivery_mode: 'background' },
        'darwin',
      )
      expect(background.args.delivery_mode).toBe('background')

      const foreground = computerCall(
        sample.tool,
        { ...sample.input, delivery_mode: 'foreground' },
        'darwin',
      )
      expect(foreground.args.delivery_mode).toBe('foreground')

      expect(() =>
        computerCall(sample.tool, { ...sample.input, delivery_mode: 'auto' }, 'darwin'),
      ).toThrow(/delivery_mode must be one of background, foreground/)
      expect(() =>
        computerCall(sample.tool, { ...sample.input, delivery_mode: 123 }, 'darwin'),
      ).toThrow(/delivery_mode must be one of background, foreground/)
    }
  })

  it('rejects delivery_mode on read-only window tools and keeps schema properties aligned with ALLOWED', () => {
    expect(() =>
      computerCall('computer_list_apps', { delivery_mode: 'foreground' }, 'darwin'),
    ).toThrow(/Unknown argument delivery_mode/)
    expect(() =>
      computerCall('computer_list_windows', { pid: 10, delivery_mode: 'foreground' }, 'darwin'),
    ).toThrow(/Unknown argument delivery_mode/)
    expect(() =>
      computerCall('computer_get_window_state', { ...READ, delivery_mode: 'foreground' }, 'darwin'),
    ).toThrow(/Unknown argument delivery_mode/)

    // Every non-host property declared in each window tool's schema must be accepted by computerCall.
    const fullInputs: Record<string, Record<string, unknown>> = {
      computer_list_apps: {},
      computer_list_windows: { pid: 10, on_screen_only: true },
      computer_get_window_state: {
        ...READ,
        query: 'Save',
        since: 'latest',
        max_elements: 50,
        max_depth: 10,
        include_screenshot: true,
        include_accessibility_tree: true,
      },
      computer_click: {
        ...READ,
        x: 10,
        y: 20,
        button: 'left',
        count: 2,
        delivery_mode: 'foreground',
      },
      computer_type_text: {
        ...READ,
        text: 'hello',
        element_token: 's00000010:1',
        delivery_mode: 'foreground',
      },
      computer_press_key: {
        ...READ,
        key: 'return',
        modifiers: ['shift'],
        delivery_mode: 'foreground',
      },
      computer_hotkey: {
        ...READ,
        keys: ['cmd', 's'],
        delivery_mode: 'foreground',
      },
      computer_scroll: {
        ...READ,
        x: 100,
        y: 200,
        direction: 'down',
        amount: 3,
        by: 'page',
        delivery_mode: 'foreground',
      },
      computer_drag: {
        ...READ,
        from_x: 10,
        from_y: 20,
        to_x: 100,
        to_y: 200,
        button: 'left',
        modifier: ['shift'],
        duration_ms: 200,
        steps: 10,
        delivery_mode: 'foreground',
      },
      computer_invoke_menu: {
        ...READ,
        path: ['File', 'Save'],
        delivery_mode: 'foreground',
      },
    }

    for (const tool of COMPUTER_TOOLS) {
      if (!(tool.name in fullInputs)) continue
      const schemaKeys = Object.keys(
        (tool.inputSchema.properties ?? {}) as Record<string, unknown>,
      ).filter((key) => key !== 'host')
      const sample = fullInputs[tool.name]!
      if (sample.window_id !== undefined) {
        expect(tool.inputSchema.properties?.window_id).toMatchObject({
          maximum: Number.MAX_SAFE_INTEGER,
        })
      }
      // computer_click element_token is mutually exclusive with x/y; test it separately.
      const expectedKeys =
        tool.name === 'computer_click'
          ? schemaKeys.filter((key) => key !== 'element_token')
          : schemaKeys
      expect(Object.keys(sample).sort(), `${tool.name} test sample covers schema keys`).toEqual(
        expectedKeys.sort(),
      )
      expect(() => computerCall(tool.name, sample, 'darwin')).not.toThrow()
    }
    expect(() =>
      computerCall(
        'computer_click',
        { ...READ, element_token: 's00000010:1', delivery_mode: 'foreground' },
        'darwin',
      ),
    ).not.toThrow()
  })

  it('forwards computer_scroll delivery_mode through ComputerUse.call and callRemote after background_unavailable', async () => {
    const h = harness()
    h.settings.allowedApps = TEXTEDIT
    h.settings.allowRemoteAgentAutomation = true

    h.driver.override = (tool, args) => {
      if (tool !== 'scroll') return null
      if (args.delivery_mode !== 'foreground') {
        return Promise.resolve({
          content: [
            {
              type: 'text',
              text: 'Background scroll is unavailable. Retry with delivery_mode:"foreground".',
            },
          ],
          structuredContent: {
            code: 'background_unavailable',
            effect: 'refused',
            escalation: { recommended: 'foreground' },
          },
          isError: true,
        })
      }
      return Promise.resolve({
        content: [{ type: 'text', text: 'Sent down scroll (delivery_mode:foreground).' }],
        structuredContent: { path: 'cgevent_fg', verified: false },
      })
    }

    const baseScroll = { ...READ, x: 200, y: 150, direction: 'down', by: 'page', amount: 1 }

    // Default call sends delivery_mode: 'background' and surfaces driver's background_unavailable refusal.
    const refused = await h.service.call('a', 'computer_scroll', baseScroll)
    expect(refused.isError).toBe(true)
    expect(code(refused)).toBe('background_unavailable')
    expect(h.driver.calls.at(-1)).toMatchObject({
      tool: 'scroll',
      args: {
        target: { kind: 'window', pid: 10, window_id: 1 },
        x: 200,
        y: 150,
        direction: 'down',
        by: 'page',
        amount: 1,
        delivery_mode: 'background',
      },
    })

    // Retrying with delivery_mode: 'foreground' passes validation and succeeds via foreground scroll.
    const retried = await h.service.call('a', 'computer_scroll', {
      ...baseScroll,
      delivery_mode: 'foreground',
    })
    expect(retried.isError).toBeUndefined()
    expect(h.driver.calls.at(-1)).toMatchObject({
      tool: 'scroll',
      args: {
        target: { kind: 'window', pid: 10, window_id: 1 },
        x: 200,
        y: 150,
        direction: 'down',
        by: 'page',
        amount: 1,
        delivery_mode: 'foreground',
      },
    })

    // Cross-host callRemote also forwards delivery_mode: 'foreground'.
    h.service.turnEnded('a')
    const remoteRes = await h.service.callRemote(
      'dev-1',
      {
        sourceHostName: 'Office Mac',
        sourceSessionId: 'remote-scroll-1',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        sessionTitle: 'Remote scroll',
      },
      'computer_scroll',
      { ...baseScroll, delivery_mode: 'foreground' },
    )
    expect(remoteRes.isError).toBeUndefined()
    expect(h.driver.calls.at(-1)).toMatchObject({
      tool: 'scroll',
      args: {
        target: { kind: 'window', pid: 10, window_id: 1 },
        delivery_mode: 'foreground',
      },
    })
  })
})

describe('user-blocked apps (#10200)', () => {
  const TEXTEDIT: ComputerApp[] = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
  const NOTES: ComputerApp[] = [{ id: 'com.apple.notes', name: 'Notes' }]

  it('enforces three-layer precedence: built-in -> user blockedApps -> allowedApps', async () => {
    const h = harness()
    // Put Terminal (built-in), Notes (user-blocked), and TextEdit (allowed) into allowedApps too.
    h.settings.allowedApps = [
      { id: 'com.apple.terminal', name: 'Terminal' },
      { id: 'com.apple.notes', name: 'Notes' },
      { id: 'com.apple.textedit', name: 'TextEdit' },
    ]
    h.settings.blockedApps = [
      { id: 'com.apple.terminal', name: 'Terminal' },
      { id: 'Com.Apple.Notes', name: 'Notes' },
    ]

    // Layer 1: Built-in denylist wins even when also present in blockedApps and allowedApps.
    const termRes = await h.service.call('a', 'computer_list_windows', { pid: 11 })
    expect(code(termRes)).toBe('blocked')
    expect(String((termRes.structuredContent as { message?: string }).message ?? '')).toMatch(
      /never uses terminals/i,
    )

    // Layer 2: User blockedApps wins over allowedApps (case-insensitive id match) and warns agent not to work around it.
    const notesRes = await h.service.call('a', 'computer_list_windows', { pid: 12 })
    expect(code(notesRes)).toBe('blocked')
    const notesMsg = String((notesRes.structuredContent as { message?: string }).message ?? '')
    expect(notesMsg).toMatch(/user blocked computer use/i)
    expect(notesMsg).toMatch(/do not try another way/i)
    expect(h.asked).toEqual([])
    expect(h.driver.acted()).toEqual([])

    // Layer 3: Non-blocked app in allowedApps runs without prompting.
    const textEditRes = await h.service.call('a', 'computer_list_windows', { pid: 10 })
    expect(textEditRes.isError).toBeUndefined()
    expect(h.asked).toEqual([])
  })

  it('blocks user-blocked apps across every window tool, list_apps, and remote calls', async () => {
    const h = harness()
    h.settings.allowRemoteAgentAutomation = true
    h.settings.allowedApps = [...TEXTEDIT, ...NOTES]
    // Seed a valid snapshot token for TextEdit before blocking it so element-token calls also hit the blocklist first.
    await h.service.call('a', 'computer_get_window_state', READ)
    h.settings.blockedApps = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
    h.service.settingsChanged()
    h.driver.calls = []

    // computer_list_apps marks user-blocked app unavailable and instructs not to work around it.
    const listed = await h.service.call('a', 'computer_list_apps', {})
    expect(listed.isError).toBeUndefined()
    const listedApps = (
      listed.structuredContent as {
        apps: Array<{ id: string; available: boolean; blockedByUser?: boolean }>
      }
    ).apps
    expect(listedApps.find((a) => a.id === 'com.apple.textedit')).toMatchObject({
      available: false,
      blockedByUser: true,
    })
    expect(listedApps.find((a) => a.id === 'com.apple.notes')).toMatchObject({ available: true })
    expect(listed.content[0]?.type === 'text' ? listed.content[0].text : '').toMatch(
      /blocked by user/i,
    )

    // Every window read/action tool is blocked before calling the driver.
    const calls: Array<[string, Record<string, unknown>]> = [
      ['computer_list_windows', { pid: 10 }],
      ['computer_get_window_state', READ],
      ['computer_click', { ...READ, element_token: 's00000010:1' }],
      ['computer_type_text', { ...READ, text: 'hello' }],
      ['computer_press_key', { ...READ, key: 'return' }],
      ['computer_hotkey', { ...READ, keys: ['cmd', 's'] }],
      ['computer_scroll', { ...READ, x: 10, y: 10, direction: 'down' }],
      ['computer_drag', { ...READ, from_x: 1, from_y: 1, to_x: 5, to_y: 5 }],
      ['computer_invoke_menu', { ...READ, path: ['File', 'Save'] }],
    ]
    for (const [tool, input] of calls) {
      const res = await h.service.call('a', tool, input)
      expect(code(res), tool).toBe('blocked')
      expect(String((res.structuredContent as { message?: string }).message ?? ''), tool).toMatch(
        /do not try another way/i,
      )
    }

    // Remote calls on the blocked app are also blocked even when allowRemoteAgentAutomation is on.
    h.service.turnEnded('a')
    const remoteRes = await h.service.callRemote(
      'dev-1',
      {
        sourceHostName: 'Office Mac',
        sourceSessionId: 'remote-block-1',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        sessionTitle: 'Remote blocked check',
      },
      'computer_get_window_state',
      READ,
    )
    expect(remoteRes.isError).toBe(true)
    expect(remoteRes.structuredContent?.code).toBe('blocked')
    expect(String(remoteRes.structuredContent?.message ?? '')).toMatch(/do not try another way/i)

    // Zero driver actions were invoked for the blocked app.
    expect(h.driver.acted()).toEqual([])
  })

  it('blocks immediately mid-session: stops in-flight action, rejects next action, and keeps other apps usable', async () => {
    const h = harness()
    await answered(h, 'a', 'computer_get_window_state', READ, 'session')
    expect(h.holds.at(-1)).toMatchObject({ app: 'TextEdit' })

    // Start an in-flight click that hangs on the driver.
    let resolveInFlight!: (result: CallToolResult) => void
    h.driver.override = (tool) => {
      if (tool !== 'click') return null
      return new Promise<CallToolResult>((resolve) => {
        resolveInFlight = resolve
      })
    }
    const inFlight = h.service.call('a', 'computer_click', { ...READ, x: 5, y: 5 })
    await vi.waitFor(() => expect(resolveInFlight).toBeTypeOf('function'))

    // User blocks TextEdit mid-action.
    const stopsBefore = h.driver.stopCalls
    h.settings.blockedApps = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
    h.service.settingsChanged()

    // In-flight action stops immediately with code 'blocked' and user-blocked guidance.
    const aborted = await inFlight
    expect(code(aborted)).toBe('blocked')
    expect(String((aborted.structuredContent as { message?: string }).message ?? '')).toMatch(
      /user blocked computer use/i,
    )
    expect(h.driver.stopCalls).toBeGreaterThan(stopsBefore)
    expect(h.holds.at(-1)).toBeNull()
    // Resolving the orphaned driver call later has no effect.
    resolveInFlight({ content: [{ type: 'text', text: 'late' }] })

    // Next action on TextEdit is also immediately blocked without prompting.
    h.driver.override = null
    const next = await h.service.call('a', 'computer_type_text', { ...READ, text: 'secret' })
    expect(code(next)).toBe('blocked')

    // show() and frame() also refuse to touch a newly blocked app even before settingsChanged() runs.
    h.settings.blockedApps = []
    h.settings.allowedApps = NOTES
    await h.service.call('a', 'computer_get_window_state', { pid: 12, window_id: 2 })
    h.driver.calls = []
    h.settings.blockedApps = [{ id: 'com.apple.notes', name: 'Notes' }]
    await expect(h.service.frame()).resolves.toBeNull()
    await h.service.show('a')
    expect(h.driver.calls).toEqual([])
    expect(h.holds.at(-1)).toBeNull()

    // Other non-blocked apps in the same session still work (session is not globally stopped).
    h.settings.blockedApps = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
    const otherOk = await h.service.call('a', 'computer_list_windows', { pid: 12 })
    expect(otherOk.isError).toBeUndefined()
  })

  it('settles a waiting approval card and stops a paused take-over call when the app becomes blocked', async () => {
    const h = harness()
    // 1. Waiting approval card settles immediately and returns 'blocked' rather than 'not_allowed'.
    const pendingAsk = h.service.call('a', 'computer_list_windows', { pid: 10 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(1))
    h.settings.blockedApps = [{ id: 'com.apple.textedit', name: 'TextEdit' }]
    h.service.settingsChanged()
    expect(code(await pendingAsk)).toBe('blocked')
    expect(h.settled).toEqual([[1, 'deny']])
    expect(h.always).toEqual([])

    // Removing the app from blockedApps in the SAME session asks again instead of treating the block as a user denial.
    h.settings.blockedApps = []
    h.service.settingsChanged()
    const reAsk = h.service.call('a', 'computer_list_windows', { pid: 10 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(2))
    h.service.answer(2, 'session')
    expect((await reAsk).isError).toBeUndefined()

    // Stale approval answered with 'always' after the app is already blocked is overridden to 'blocked' without recording a session denial.
    const staleAsk = h.service.call('a', 'computer_list_windows', { pid: 12 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(3))
    h.settings.blockedApps = [{ id: 'com.apple.notes', name: 'Notes' }]
    h.service.answer(3, 'always')
    expect(code(await staleAsk)).toBe('blocked')
    expect(h.always).toEqual([])
    h.settings.blockedApps = []
    h.service.settingsChanged()
    const notesReAsk = h.service.call('a', 'computer_list_windows', { pid: 12 })
    await vi.waitFor(() => expect(h.asked).toHaveLength(4))
    h.service.answer(4, 'session')
    expect((await notesReAsk).isError).toBeUndefined()

    // 2. Call waiting on Take over stops immediately with 'blocked' when its app is blocked.
    h.settings.blockedApps = []
    h.settings.allowedApps = NOTES
    await h.service.call('a', 'computer_get_window_state', { pid: 12, window_id: 2 })
    h.service.takeOver('a')
    const pausedCall = h.service.call('a', 'computer_click', { pid: 12, window_id: 2, x: 2, y: 2 })
    await Promise.resolve()
    await Promise.resolve()
    h.settings.blockedApps = [{ id: 'com.apple.notes', name: 'Notes' }]
    h.service.settingsChanged()
    expect(code(await pausedCall)).toBe('blocked')
    expect(h.holds.at(-1)).toBeNull()
  })

  it('cannot be bypassed by allowAppsDirectly (Full access)', async () => {
    const driver = new FakeDriver()
    const service = new ComputerUse({
      platform: 'darwin',
      driver,
      self: { pids: [13], ids: ['sh.kettu.app'] },
      settings: () => ({
        enabled: true,
        allowedApps: TEXTEDIT,
        blockedApps: TEXTEDIT,
        pauseOnUse: true,
        stopShortcut: '',
        allowRemoteAgentAutomation: false,
      }),
      allowAppsDirectly: () => true,
      turnRefusal: () => null,
      sessionTitle: () => 'Session',
      asked: () => {},
      settled: () => {},
      allowAlways: () => {},
      using: () => {},
      permissions: async () => ({ accessibility: true, screenRecording: true }),
      setupAsked: () => {},
      setupDone: () => {},
      setupSettled: () => {},
      stopped: () => {},
      handedBack: () => {},
      paused: () => {},
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      held: () => {},
      log: () => {},
    })
    const res = await service.call('a', 'computer_list_windows', { pid: 10 })
    expect(code(res)).toBe('blocked')
    expect(driver.acted()).toEqual([])
  })

  it('matches stored mixed-case allowedApps and blockedApps case-insensitively in local calls', async () => {
    // Local call with existing mixed-case allowedApps entry succeeds without prompting.
    const local = harness()
    local.settings.allowedApps = [{ id: 'Com.Apple.TextEdit', name: 'TextEdit' }]
    const localResult = await local.service.call('s1', 'computer_list_windows', { pid: 10 })
    expect(local.asked).toHaveLength(0)
    expect(localResult.isError).toBeUndefined()

    // Mixed-case blockedApps entry still blocks even when allowedApps also lists it.
    local.settings.allowedApps = [{ id: 'Com.Apple.Notes', name: 'Notes' }]
    local.settings.blockedApps = [{ id: 'COM.APPLE.NOTES', name: 'Notes' }]
    expect(code(await local.service.call('s1', 'computer_list_windows', { pid: 12 }))).toBe(
      'blocked',
    )
  })
})

describe('pause-on-use real user input guard (#12657)', () => {
  // On win32 appIdentity derives the app id from launch_path basename ('textedit.app').
  const TEXTEDIT = [{ id: 'textedit.app', name: 'TextEdit' }]
  const last = (h: Harness) => h.holds[h.holds.length - 1]

  it('does not trigger takeover on programmatic foreground switches when keyboard and mouse are idle', async () => {
    vi.useFakeTimers()
    let idleMs: number | null = 97_000
    let idleChecks = 0
    const h = harness({
      platform: 'win32',
      userIdleMs: async () => {
        idleChecks += 1
        return idleMs
      },
    })
    h.settings.allowedApps = TEXTEDIT

    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    // While the app stays in the background, no OS idle probe is spawned.
    expect(idleChecks).toBe(0)

    // External program calls SetForegroundWindow while user has been idle for 97s.
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(idleChecks).toBe(1)
    expect(last(h)?.control).toBe('agent')
    expect(h.notes).toEqual([])

    // Staying in the foreground neither locks out computer_list_windows nor re-spawns idle probes.
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 3)
    expect(idleChecks).toBe(1)
    const listed = await h.service.call('a', 'computer_list_windows', { pid: 10 })
    expect(listed.isError).toBeUndefined()
    expect(code(listed)).toBeUndefined()
    expect(h.driver.acted()).toContain('list_windows')

    // Leaving front and returning with genuine user input still triggers takeover.
    h.driver.frontPid = 13
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    idleMs = 150
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(idleChecks).toBe(2)
    expect(last(h)?.control).toBe('you')
    expect(h.notes).toEqual(['a paused in TextEdit'])
  })

  it('counts real user input even when an async idle probe (such as Windows PowerShell) takes longer than PAUSE_POLL_MS', async () => {
    vi.useFakeTimers()
    const h = harness({
      platform: 'win32',
      userIdleMs: async () => {
        const clickAgeAtStart = 200
        const probeLatency = 1_800
        await new Promise((resolve) => setTimeout(resolve, probeLatency))
        return clickAgeAtStart + probeLatency
      },
    })
    h.settings.allowedApps = TEXTEDIT

    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS + 1_800)
    expect(last(h)?.control).toBe('you')
    expect(h.notes).toEqual(['a paused in TextEdit'])
  })

  it('ignores input timestamps at or before quietSince and falls back when idle probing is unavailable', async () => {
    vi.useFakeTimers()
    let idleMs: number | null = PAUSE_USER_INPUT_MS + 1_000
    const h = harness({
      platform: 'win32',
      userIdleMs: async () => idleMs,
    })
    h.settings.allowedApps = TEXTEDIT

    await h.service.call('a', 'computer_get_window_state', READ)
    // Advance just past PAUSE_SETTLE_MS (1500ms); an input from before quietSince must not pause.
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    idleMs = PAUSE_SETTLE_MS + PAUSE_POLL_MS + 500
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(last(h)?.control).toBe('agent')

    // When OS idle probing returns null (unavailable), foreground transitions still pause as before.
    h.driver.frontPid = 13
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS * 2)
    idleMs = null
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(last(h)?.control).toBe('you')
  })

  it('does not trigger stale takeover if hand-back or an agent call updates quietSince while idle probe is in flight', async () => {
    vi.useFakeTimers()
    let resolveProbe!: (ms: number | null) => void
    const h = harness({
      platform: 'win32',
      userIdleMs: () =>
        new Promise<number | null>((resolve) => {
          resolveProbe = resolve
        }),
    })
    h.settings.allowedApps = TEXTEDIT

    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(resolveProbe).toBeTypeOf('function')

    // Before the slow probe settles, the user explicitly hands back (refreshing quietSince).
    h.service.handBack('a')
    resolveProbe(50)
    await Promise.resolve()
    await Promise.resolve()
    expect(last(h)?.control).toBe('agent')
    expect(h.notes).toEqual([])
  })
})

describe('remote computer-use takeover and hand-back sync (#12890)', () => {
  const TEXTEDIT = [{ id: 'com.apple.textedit', name: 'TextEdit' }]

  it('updates quietSince on handBack so focus returning immediately after hand-back does not re-pause', async () => {
    vi.useFakeTimers()
    const h = harness({ userIdleMs: async () => 0 })
    h.settings.allowedApps = TEXTEDIT
    await h.service.call('a', 'computer_get_window_state', READ)
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)

    // User takes over by bringing the app forward.
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(h.holds.at(-1)?.control).toBe('you')

    // User switches to Kettu to click Hand back, then focus returns to the app within PAUSE_SETTLE_MS.
    h.driver.frontPid = 13
    h.service.handBack('a')
    expect(h.holds.at(-1)?.control).toBe('agent')
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(h.holds.at(-1)?.control).toBe('agent')

    // Read-only calls resume immediately without waiting CONTROL_WAIT_MS.
    const listed = await h.service.call('a', 'computer_list_windows', { pid: 10 })
    expect(listed.isError).toBeUndefined()
    expect(code(listed)).toBeUndefined()
  })

  it('awaits computer_control hand-back, surfaces bridge failures without clearing hold state, and ignores stale call holds', async () => {
    let controlShouldFail = true
    let resolveInFlightCall!: (value: { ok: true; data: unknown }) => void
    const syncedViews: Array<{ sessionId: string; view: ComputerUseView | null }> = []
    const outgoingHolds: Array<ComputerHold | null> = []
    const router = new ComputerToolsRouter({
      local: null,
      resolveHost: async () => ({
        hostId: 'h-studio',
        name: 'Studio Mac',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge: async (call) => {
        if (call.kind === 'computer_call') {
          if (call.tool === 'computer_list_windows') {
            return new Promise((resolve) => {
              resolveInFlightCall = resolve
            })
          }
          return {
            ok: true,
            data: {
              content: [{ type: 'text', text: 'user has control' }],
              structuredContent: { code: 'user_has_control', message: 'user has control' },
              hold: {
                app: 'TextEdit',
                appPath: null,
                action: 'read',
                control: 'you',
                window: { id: 1, title: 'Notes.txt' },
                act: null,
              },
            },
          }
        }
        if (call.kind === 'computer_control') {
          if (controlShouldFail) {
            return { ok: false, code: 'offline', message: 'Host "Studio Mac" is offline.' }
          }
          return {
            ok: true,
            data: {
              hold: {
                app: 'TextEdit',
                appPath: null,
                action: 'read',
                control: call.action === 'take-over' ? 'you' : 'agent',
                window: { id: 1, title: 'Notes.txt' },
                act: null,
              },
            },
          }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Office Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'Remote sync test',
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      using: (sessionId, view) => syncedViews.push({ sessionId, view }),
      stopped: () => {},
      held: (hold) => outgoingHolds.push(hold),
      log: () => {},
    })

    // Seed activeRemote in control='you'.
    await router.call('s1', 'computer_get_window_state', {
      host: 'Studio Mac',
      pid: 10,
      window_id: 1,
    })
    expect(syncedViews.at(-1)?.view?.control).toBe('you')
    expect(outgoingHolds.at(-1)?.control).toBe('you')

    // 1. Failed hand-back rejects (surfacing the error) and preserves activeRemote / view so user can retry.
    await expect(router.control('s1', 'hand-back')).rejects.toThrow(/offline/i)
    expect(syncedViews.at(-1)?.view?.control).toBe('you')
    expect(outgoingHolds.at(-1)?.control).toBe('you')

    // 2. Start an in-flight call that will return a stale user_has_control AFTER hand-back succeeds.
    const staleCall = router.call('s1', 'computer_list_windows', { host: 'Studio Mac', pid: 10 })
    await vi.waitFor(() => expect(resolveInFlightCall).toBeTypeOf('function'))

    // Retrying hand-back now succeeds and reconciles view + outgoing hold to control='agent'.
    controlShouldFail = false
    await expect(router.control('s1', 'hand-back')).resolves.toBeUndefined()
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
    expect(outgoingHolds.at(-1)?.control).toBe('agent')

    // Stale call response arriving late with control='you' must NOT revert the reconciled agent state.
    resolveInFlightCall({
      ok: true,
      data: {
        content: [{ type: 'text', text: 'user has control' }],
        structuredContent: { code: 'user_has_control', message: 'user has control' },
        hold: {
          app: 'TextEdit',
          appPath: null,
          action: 'read',
          control: 'you',
          window: { id: 1, title: 'Notes.txt' },
          act: null,
        },
      },
    })
    await staleCall
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
    expect(outgoingHolds.at(-1)?.control).toBe('agent')
  })

  it('reconciles takeover and hand-back end-to-end across paired hosts when handed back from either host', async () => {
    vi.useFakeTimers()
    const targetHost = harness({ platform: 'darwin', userIdleMs: async () => 0 })
    targetHost.settings.allowRemoteAgentAutomation = true
    targetHost.settings.allowedApps = TEXTEDIT

    const syncedViews: Array<{ sessionId: string; view: ComputerUseView | null }> = []
    const outgoingHolds: Array<ComputerHold | null> = []
    const router = new ComputerToolsRouter({
      local: null,
      resolveHost: async () => ({
        hostId: 'h-target',
        name: 'Target Mac',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge: async (call) => {
        if (call.kind === 'computer_call') {
          const data = await targetHost.service.callRemote(
            'dev-caller',
            call.caller,
            call.tool,
            call.input,
          )
          return { ok: true, data }
        }
        if (call.kind === 'computer_control') {
          const hold = targetHost.service.controlRemote(
            'dev-caller',
            call.sourceSessionId,
            call.action,
          )
          return { ok: true, data: { hold } }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Caller Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'Paired Mac task',
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      using: (sessionId, view) => syncedViews.push({ sessionId, view }),
      stopped: () => {},
      held: (hold) => outgoingHolds.push(hold),
      log: () => {},
    })

    // Initial read establishes the remote hold on Target Mac.
    const first = await router.call('s1', 'computer_get_window_state', {
      host: 'Target Mac',
      ...READ,
    })
    expect(first.isError).toBeUndefined()
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')

    // User manually activates TextEdit on Target Mac -> pauseOnUse triggers takeover.
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    targetHost.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(targetHost.holds.at(-1)?.control).toBe('you')

    // Read call returns user_has_control after CONTROL_WAIT_MS and updates Caller Mac view to 'you'.
    const waiting1 = router.call('s1', 'computer_get_window_state', {
      host: 'Target Mac',
      ...READ,
    })
    await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
    const heldResult = await waiting1
    expect(code(heldResult)).toBe('user_has_control')
    expect(syncedViews.at(-1)?.view?.control).toBe('you')

    // Case A: User hands back from Caller Mac, then Target Mac focus toggles within settle window.
    targetHost.driver.frontPid = 13
    await router.control('s1', 'hand-back')
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
    expect(outgoingHolds.at(-1)?.control).toBe('agent')
    expect(targetHost.holds.at(-1)?.control).toBe('agent')
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    targetHost.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(targetHost.holds.at(-1)?.control).toBe('agent')

    // Subsequent read-only calls succeed immediately (no 20s wait).
    const resumedState = await router.call('s1', 'computer_get_window_state', {
      host: 'Target Mac',
      ...READ,
    })
    expect(resumedState.isError).toBeUndefined()
    expect(code(resumedState)).toBeUndefined()
    const resumedWindows = await router.call('s1', 'computer_list_windows', {
      host: 'Target Mac',
      pid: 10,
    })
    expect(resumedWindows.isError).toBeUndefined()
    expect(code(resumedWindows)).toBeUndefined()

    // Case B: Second takeover on Target Mac, handed back locally on Target Mac's overlay.
    targetHost.driver.frontPid = 13
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    targetHost.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(targetHost.holds.at(-1)?.control).toBe('you')

    // Caller Mac sees 'you' while another read starts waiting.
    const waiting2 = router.call('s1', 'computer_get_window_state', {
      host: 'Target Mac',
      ...READ,
    })
    await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
    expect(code(await waiting2)).toBe('user_has_control')
    expect(syncedViews.at(-1)?.view?.control).toBe('you')

    // User hands back directly on Target Mac (using the remote session key).
    const remoteKey = remoteComputerSessionKey('dev-caller', 's1')
    targetHost.driver.frontPid = 13
    targetHost.service.handBack(remoteKey)
    expect(targetHost.holds.at(-1)?.control).toBe('agent')
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    targetHost.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(targetHost.holds.at(-1)?.control).toBe('agent')

    // Caller Mac read-only call resumes immediately AND reconciles Caller Mac view back to 'agent'.
    const afterTargetHandBack = await router.call('s1', 'computer_list_windows', {
      host: 'Target Mac',
      pid: 10,
    })
    expect(afterTargetHandBack.isError).toBeUndefined()
    expect(code(afterTargetHandBack)).toBeUndefined()
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
    expect(outgoingHolds.at(-1)?.control).toBe('agent')

    // Redundant hand-back click on Caller Mac after Target Mac already handed back is clean and idempotent.
    await expect(router.control('s1', 'hand-back')).resolves.toBeUndefined()
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
  })

  it('forwards hand-back to an in-flight remote call even before activeRemote is populated', async () => {
    const targetHost = harness({ platform: 'darwin', userIdleMs: async () => 0 })
    targetHost.settings.allowRemoteAgentAutomation = true
    targetHost.settings.allowedApps = TEXTEDIT
    const remoteKey = remoteComputerSessionKey('dev-caller', 's-inflight')

    // Pre-seed Target Mac in user-held state from an earlier turn whose release never arrived.
    await targetHost.service.callRemote(
      'dev-caller',
      {
        sourceHostName: 'Caller Mac',
        sourceSessionId: 's-inflight',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        sessionTitle: 'In-flight test',
      },
      'computer_get_window_state',
      READ,
    )
    targetHost.service.takeOver(remoteKey)
    expect(targetHost.holds.at(-1)?.control).toBe('you')

    const syncedViews: Array<{ sessionId: string; view: ComputerUseView | null }> = []
    const router = new ComputerToolsRouter({
      local: null,
      resolveHost: async () => ({
        hostId: 'h-target',
        name: 'Target Mac',
        platform: 'darwin',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge: async (call) => {
        if (call.kind === 'computer_call') {
          const data = await targetHost.service.callRemote(
            'dev-caller',
            call.caller,
            call.tool,
            call.input,
          )
          return { ok: true, data }
        }
        if (call.kind === 'computer_control') {
          const hold = targetHost.service.controlRemote(
            'dev-caller',
            call.sourceSessionId,
            call.action,
          )
          return { ok: true, data: { hold } }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Caller Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'In-flight test',
      agent: () => ({ id: 'claude-code', name: 'Claude Code' }),
      using: (sessionId, view) => syncedViews.push({ sessionId, view }),
      stopped: () => {},
      log: () => {},
    })

    // Fresh router has no activeRemote yet; call blocks waiting on Target Mac takeover.
    const pending = router.call('s-inflight', 'computer_list_windows', {
      host: 'Target Mac',
      pid: 10,
    })
    await Promise.resolve()
    await Promise.resolve()

    // Handing back on Caller Mac reaches Target Mac via pendingRemote and unblocks the call immediately.
    await router.control('s-inflight', 'hand-back')
    const resumed = await pending
    expect(resumed.isError).toBeUndefined()
    expect(code(resumed)).toBeUndefined()
    expect(syncedViews.at(-1)?.view?.control).toBe('agent')
  })
})

describe('Windows/Linux approval identity binding (#13038)', () => {
  it('isolates same-basename apps across install roots and publishers while preserving updates and legacy grants', async () => {
    const winApps = [
      {
        pid: 101,
        name: 'Acme',
        launch_path: 'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-1.0.0\\app.exe',
        running: true,
        active: false,
      },
      {
        pid: 102,
        name: 'Acme',
        launch_path: 'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-2.0.0\\app.exe',
        running: true,
        active: false,
      },
      {
        pid: 103,
        name: 'Acme',
        launch_path: 'C:\\Temp\\Evil\\app.exe',
        running: true,
        active: false,
      },
      {
        pid: 104,
        name: 'Acme Unsigned',
        launch_path: 'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-3.0.0\\app.exe',
        running: true,
        active: false,
      },
    ]
    const driver = new FakeDriver()
    driver.override = (tool) =>
      tool === 'list_apps'
        ? Promise.resolve({
            content: [{ type: 'text', text: 'apps' }],
            structuredContent: { apps: winApps },
          })
        : null
    const publishers: Record<string, string | null> = {
      'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-1.0.0\\app.exe': 'authenticode:cn=acme corp',
      'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-2.0.0\\app.exe': 'authenticode:cn=acme corp',
      'C:\\Temp\\Evil\\app.exe': 'authenticode:cn=evil corp',
      'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-3.0.0\\app.exe': null,
    }
    const h = harness({
      driver,
      platform: 'win32',
      readPublisher: async (launchPath) => publishers[launchPath] ?? null,
    })

    // 1. Always-allowing Acme v1 records installRoot, publisher, and full executable path.
    await answered(h, 's1', 'computer_list_windows', { pid: 101 }, 'always')
    expect(h.asked).toHaveLength(1)
    expect(h.asked[0]!.app).toEqual({
      id: 'app.exe',
      name: 'Acme',
      installRoot: 'c:/users/alice/appdata/local/acme',
      publisher: 'authenticode:cn=acme corp',
      path: 'C:\\Users\\Alice\\AppData\\Local\\Acme\\app-1.0.0\\app.exe',
    })
    h.settings.allowedApps = [...h.always]

    // 2. Updated version (app-2.0.0) under the same installRoot + publisher reuses the saved grant in a new session.
    h.service.turnEnded('s1')
    const updatedRes = await h.service.call('s2', 'computer_list_windows', { pid: 102 })
    expect(updatedRes.isError).toBeUndefined()
    expect(h.asked).toHaveLength(1)

    // 3. Same-basename executable in another directory cannot reuse the grant and shows its full path.
    const evilRes = await answered(h, 's2', 'computer_list_windows', { pid: 103 }, 'deny')
    expect(code(evilRes)).toBe('not_allowed')
    expect(h.asked).toHaveLength(2)
    expect(h.asked[1]!.app.path).toBe('C:\\Temp\\Evil\\app.exe')

    // 4. Denying the unrelated path does not deny the legitimate install root in the same session.
    const legitAgain = await h.service.call('s2', 'computer_list_windows', { pid: 101 })
    expect(legitAgain.isError).toBeUndefined()

    // 5. Unsigned binary even under the same installRoot cannot reuse a publisher-bound grant.
    const unsignedRes = await answered(h, 's2', 'computer_list_windows', { pid: 104 }, 'deny')
    expect(code(unsignedRes)).toBe('not_allowed')
    expect(h.asked).toHaveLength(3)
    expect(h.asked[2]!.app.path).toBe('C:\\Users\\Alice\\AppData\\Local\\Acme\\app-3.0.0\\app.exe')

    // 6. Blocking by basename revokes all session grants for that basename fail-closed.
    h.service.turnEnded('s2')
    await answered(h, 's3', 'computer_list_windows', { pid: 103 }, 'session')
    h.settings.blockedApps = [{ id: 'app.exe', name: 'App' }]
    h.service.settingsChanged()
    expect(code(await h.service.call('s3', 'computer_list_windows', { pid: 103 }))).toBe('blocked')

    // 7. Legacy saved grants without installRoot/publisher remain compatible.
    h.service.turnEnded('s3')
    h.settings.blockedApps = []
    h.settings.allowedApps = [{ id: 'app.exe', name: 'Legacy App' }]
    const legacyRes = await h.service.call('s4', 'computer_list_windows', { pid: 103 })
    expect(legacyRes.isError).toBeUndefined()
  })
})

describe('remote computer-use stop state reset across turns (#13485)', () => {
  it('sends release to stopped remote hosts on turnEnded, retries failed releases on next turn, and resets via turnId', async () => {
    const targetHost = harness({ hostName: () => 'Paired Windows' })
    targetHost.settings.allowRemoteAgentAutomation = true
    let bridgeOfflineForRelease = false
    const bridgeActions: Array<{ kind: string; action?: string; turnId?: string }> = []

    const router = new ComputerToolsRouter({
      local: null,
      resolveHost: async () => ({
        hostId: 'h-win',
        name: 'Paired Windows',
        platform: 'win32',
        online: true,
        self: false,
        projects: [],
        agents: [],
        load: null,
      }),
      bridge: async (call) => {
        if (call.kind === 'computer_call') {
          bridgeActions.push({ kind: call.kind, turnId: call.caller.turnId })
          const res = await targetHost.service.callRemote(
            'dev-mac',
            call.caller,
            call.tool,
            call.input,
          )
          return { ok: true, data: res }
        }
        if (call.kind === 'computer_control') {
          bridgeActions.push({ kind: call.kind, action: call.action })
          if (call.action === 'release' && bridgeOfflineForRelease) {
            return { ok: false, code: 'offline', message: 'Paired Windows briefly offline' }
          }
          const hold = targetHost.service.controlRemote(
            'dev-mac',
            call.sourceSessionId,
            call.action,
          )
          return { ok: true, data: { hold } }
        }
        return { ok: false, code: 'failed', message: 'unexpected' }
      },
      localHostName: () => 'Office Mac',
      turnRefusal: () => null,
      sessionTitle: () => 'Remote Win task',
      agent: () => ({ id: 'codex', name: 'Codex' }),
      using: () => {},
      stopped: () => {},
      log: () => {},
    })

    // Turn 1: list apps succeeds, then target host user presses Stop locally on Windows.
    const t1 = await router.call('s-remote', 'computer_list_apps', { host: 'Paired Windows' })
    expect(t1.isError).toBeUndefined()
    const remoteKey = remoteComputerSessionKey('dev-mac', 's-remote')
    targetHost.service.stop(remoteKey)

    // Still in Turn 1: next call hits remote stopped state with explicit user_stopped reason.
    const t1Stopped = await router.call('s-remote', 'computer_list_apps', {
      host: 'Paired Windows',
    })
    expect(code(t1Stopped)).toBe('stopped')
    expect((t1Stopped.structuredContent as { reason?: string }).reason).toBe('user_stopped')
    expect((t1Stopped.structuredContent as { message?: string }).message).toMatch(
      /not a pairing permission limit/i,
    )

    // Turn 1 ends while Windows briefly drops the release RPC; Turn 2 retries release and succeeds.
    bridgeOfflineForRelease = true
    router.turnEnded('s-remote')
    await Promise.resolve()
    await Promise.resolve()

    bridgeOfflineForRelease = false
    const t2 = await router.call('s-remote', 'computer_list_apps', { host: 'Paired Windows' })
    expect(t2.isError).toBeUndefined()
    expect(
      bridgeActions.filter((entry) => entry.action === 'release').length,
    ).toBeGreaterThanOrEqual(2)

    // Even if an older router never sent release, a new turnId resets stale remote stop state.
    targetHost.service.stop(remoteKey)
    const sameTurn = await targetHost.service.callRemote(
      'dev-mac',
      {
        sourceHostName: 'Office Mac',
        sourceSessionId: 's-remote',
        agentId: 'codex',
        agentName: 'Codex',
        sessionTitle: 'Remote Win task',
        turnId: bridgeActions.findLast((a) => a.kind === 'computer_call')?.turnId,
      },
      'computer_list_apps',
      {},
    )
    expect(sameTurn.isError).toBe(true)
    expect(sameTurn.structuredContent?.code).toBe('stopped')

    const nextTurnDirect = await targetHost.service.callRemote(
      'dev-mac',
      {
        sourceHostName: 'Office Mac',
        sourceSessionId: 's-remote',
        agentId: 'codex',
        agentName: 'Codex',
        sessionTitle: 'Remote Win task',
        turnId: 'fresh-turn-id',
      },
      'computer_list_apps',
      {},
    )
    expect(nextTurnDirect.isError).toBeUndefined()
  })

  it('clears stopped remote sessions on releaseRemoteDevice even when no hold is active and distinguishes stop vs pairing permission vs session state', async () => {
    const h = harness({ hostName: () => 'Paired Windows' })
    h.settings.allowRemoteAgentAutomation = true
    const caller = {
      sourceHostName: 'Office Mac',
      sourceSessionId: 's-disc',
      agentId: 'codex',
      agentName: 'Codex',
      sessionTitle: 'Disconnect test',
    }
    expect(
      (await h.service.callRemote('dev-mac', caller, 'computer_list_apps', {})).isError,
    ).toBeUndefined()
    // Stop clears this.hold to null while keeping remoteKey in this.stopped.
    h.service.stop(remoteComputerSessionKey('dev-mac', 's-disc'))
    expect(h.holds.at(-1)).toBeNull()

    // Disconnecting the paired device must purge stopped state even though this.hold is already null.
    h.service.releaseRemoteDevice('dev-mac')
    const afterReconnect = await h.service.callRemote('dev-mac', caller, 'computer_list_apps', {})
    expect(afterReconnect.isError).toBeUndefined()

    // Pairing permission limit vs session state reasons are distinct in structuredContent.
    h.settings.allowRemoteAgentAutomation = false
    const pairingDenied = await h.service.callRemote('dev-mac', caller, 'computer_list_apps', {})
    expect(pairingDenied.structuredContent?.code).toBe('unavailable')
    expect(pairingDenied.structuredContent?.reason).toBe('pairing_permission')
    expect(String(pairingDenied.structuredContent?.message ?? '')).toMatch(
      /Pairing permission limit/i,
    )

    const localSessionRefused = harness({
      turnRefusal: () => 'Isolated Bot session cannot use computer use.',
    })
    const sessionDenied = await localSessionRefused.service.call('s1', 'computer_list_apps', {})
    expect(sessionDenied.structuredContent?.code).toBe('unavailable')
    expect(sessionDenied.structuredContent?.reason).toBe('session_state')
  })
})

describe('Windows local hand-back and dialog switch control sync (#13186)', () => {
  const lastHold = (h: Harness) => h.holds[h.holds.length - 1]

  it('resets pause watch on app and dialog switches so computer_list_windows and computer_get_window_state do not falsely lock into user_has_control', async () => {
    vi.useFakeTimers()
    let frontPid = 13
    const driver = new FakeDriver()
    driver.override = (tool) =>
      tool === 'list_apps'
        ? Promise.resolve({
            content: [{ type: 'text', text: 'apps' }],
            structuredContent: {
              apps: [
                {
                  pid: 100,
                  name: 'Explorer',
                  launch_path: 'C:\\Windows\\explorer.exe',
                  running: true,
                  active: frontPid === 100,
                },
                {
                  pid: 200,
                  name: 'WPS Office',
                  launch_path: 'C:\\Program Files\\WPS\\wps.exe',
                  running: true,
                  active: frontPid === 200,
                },
                {
                  pid: 13,
                  name: 'Kettu',
                  launch_path: 'C:\\Program Files\\Kettu\\Kettu.exe',
                  running: true,
                  active: frontPid === 13,
                },
              ],
            },
          })
        : null

    // Simulate OS idle probe returning null (fail-open) while switching dialogs/apps on Windows.
    const h = harness({
      driver,
      platform: 'win32',
      userIdleMs: async () => null,
    })
    h.settings.allowedApps = [
      { id: 'explorer.exe', name: 'Explorer' },
      { id: 'wps.exe', name: 'WPS Office' },
    ]

    // 1. Agent reads Explorer (pid 100, window 1).
    await h.service.call('s1', 'computer_get_window_state', { pid: 100, window_id: 1 })
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)

    // 2. App B / File Open dialog (pid 200) comes to front while watch is watching pid 100 -> watch.front becomes false.
    frontPid = 200
    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    expect(lastHold(h)?.control).toBe('agent')

    // 3. Agent lists windows of App B (pid 200) then reads its dialog window (window 2).
    const listed = await h.service.call('s1', 'computer_list_windows', { pid: 200 })
    expect(listed.isError).toBeUndefined()
    expect(code(listed)).toBeUndefined()

    const dialogState = await h.service.call('s1', 'computer_get_window_state', {
      pid: 200,
      window_id: 2,
    })
    expect(dialogState.isError).toBeUndefined()
    expect(code(dialogState)).toBeUndefined()

    // Because PauseWatch reset on the window/pid switch, pid 200 already being front must NOT trigger a false takeover.
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS * 3)
    expect(lastHold(h)?.control).toBe('agent')
    expect(h.notes).toEqual([])

    // 4. Switching to a second dialog window (window 3) of the same app while it is front also stays in agent control.
    const secondDialog = await h.service.call('s1', 'computer_get_window_state', {
      pid: 200,
      window_id: 3,
    })
    expect(secondDialog.isError).toBeUndefined()
    expect(code(secondDialog)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS * 3)
    expect(lastHold(h)?.control).toBe('agent')
  })

  it('ignores pointer-up input right after handBack so Windows local hand-back restores agent control cleanly', async () => {
    vi.useFakeTimers()
    let lastInputAt = 0
    const h = harness({
      platform: 'win32',
      userIdleMs: async () => Math.max(0, Date.now() - lastInputAt),
    })
    h.settings.allowedApps = [{ id: 'textedit.app', name: 'TextEdit' }]

    await h.service.call('s1', 'computer_get_window_state', { pid: 10, window_id: 1 })
    h.service.takeOver('s1')
    expect(lastHold(h)?.control).toBe('you')

    // User clicks Hand back (onPointerDown) and releases mouse 120ms later while app is behind, then app comes front.
    h.driver.frontPid = 13
    h.service.handBack('s1')
    expect(lastHold(h)?.control).toBe('agent')

    await vi.advanceTimersByTimeAsync(120)
    lastInputAt = Date.now() // Mouse button release from clicking Hand back.

    await vi.advanceTimersByTimeAsync(PAUSE_POLL_MS)
    h.driver.frontPid = 10
    await vi.advanceTimersByTimeAsync(PAUSE_SETTLE_MS + PAUSE_POLL_MS)
    expect(lastHold(h)?.control).toBe('agent')

    // Window queries execute immediately instead of waiting 20s for user_has_control.
    const listed = await h.service.call('s1', 'computer_list_windows', { pid: 10 })
    expect(listed.isError).toBeUndefined()
    expect(code(listed)).toBeUndefined()
  })
})
