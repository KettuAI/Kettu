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
import type { DriverCallOptions } from './driver'
import { ComputerToolsRouter } from './remote-router'
import {
  ComputerUse,
  FRAME_CALL_MS,
  PAUSE_CHECK_MS,
  PAUSE_POLL_MS,
  PAUSE_SETTLE_MS,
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

  async stop(): Promise<void> {}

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

function harness(): Harness {
  const driver = new FakeDriver()
  const h: Omit<Harness, 'service'> = {
    driver,
    settings: {
      enabled: true,
      allowedApps: [],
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
    platform: 'darwin',
    driver,
    self: { pids: [13], ids: ['sh.kettu.app'] },
    settings: () => h.settings,
    turnRefusal: () => null,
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
