import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import { pluginSlotKey, type PluginSlotKey } from '@shared/plugin-slot-key'
import { IslandBridge, type HelperProcess } from './island/bridge'
import { ISLAND_PROTOCOL, type IslandToMain } from './island/protocol'

const KEY = pluginSlotKey('p000000000001', 'line')
const OTHER = pluginSlotKey('p000000000002', 'line')

/** An island that runs, whose reads of the plugins' entries fail while `failing`. */
async function setup() {
  const state = { asked: 0, failing: true, enabled: true, lines: [KEY] as PluginSlotKey[] }
  const warnings: string[] = []
  let spawns = 0
  let say: (chunk: Uint8Array) => void = () => {}
  let exit: (code: number | null, signal: string | null) => void = () => {}
  let hostClosed = () => {}
  let hostSays: (event: HostEvent) => void = () => {}
  const helper: HelperProcess = {
    write: (line) => {
      if ((JSON.parse(line) as { type: string }).type === 'quit') exit(0, null)
    },
    unread: () => 0,
    onStdout: (listener) => (say = listener),
    onStderr: () => {},
    onExit: (listener) => (exit = listener),
    kill: () => {},
  }
  const bridge = new IslandBridge({
    enabled: () => state.enabled,
    allowed: () => true,
    windowFocused: () => false,
    colorMode: () => 'dark',
    version: '0.1.0',
    locale: () => 'en',
    strings: () => ({}),
    spawn: () => {
      spawns++
      return Promise.resolve(helper)
    },
    connectLocal: (onEvent, onClose) => {
      hostSays = onEvent
      hostClosed = onClose
      return {
        request: ((method: string) => {
          if (method === 'bots.list') return Promise.resolve({ bots: [] })
          if (method !== 'plugins.placed') return Promise.resolve([])
          state.asked++
          return state.failing
            ? Promise.reject(new Error('not ready'))
            : Promise.resolve({ entries: [] })
        }) as never,
        close: () => {},
      }
    },
    callRemote: () => Promise.resolve([]),
    openRemotes: () => [],
    open: () => {},
    updateStatus: () => null,
    pluginLines: () => state.lines,
    noticeAction: () => {},
    status: () => {},
    log: { info: () => {}, warn: (message) => warnings.push(message), error: () => {} },
  })
  const emit = (message: IslandToMain) =>
    say(new TextEncoder().encode(`${JSON.stringify(message)}\n`))
  bridge.firstWindowShown()
  await vi.advanceTimersByTimeAsync(0)
  emit({ type: 'ready', protocol: ISLAND_PROTOCOL, version: '0.1.0' })
  await vi.advanceTimersByTimeAsync(0)
  expect(bridge.showing()).toBe(true)
  return {
    state,
    warnings,
    spawns: () => spawns,
    bridge,
    emit,
    restartHost: () => {
      hostClosed()
      bridge.localHostReady()
    },
    hostSays: (event: HostEvent) => hostSays(event),
  }
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)

describe("the plugins' lines on the island after a failed read", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('tries again after 5 and 30 seconds, then only once the settings change', async () => {
    const { state, bridge } = await setup()
    expect(state.asked).toBe(1)
    await pass(4_999)
    expect(state.asked).toBe(1)
    await pass(1)
    expect(state.asked).toBe(2)
    await pass(29_999)
    expect(state.asked).toBe(2)
    await pass(1)
    expect(state.asked).toBe(3)
    await pass(3_600_000)
    expect(state.asked).toBe(3)

    state.failing = false
    bridge.settingsChanged()
    await pass(0)
    expect(state.asked).toBe(4)
    bridge.settingsChanged()
    await pass(3_600_000)
    expect(state.asked).toBe(4)
  })

  it('stops once a retry is answered, and asks at once for another list', async () => {
    const { state, bridge } = await setup()
    state.failing = false
    await pass(5_000)
    expect(state.asked).toBe(2)
    await pass(3_600_000)
    expect(state.asked).toBe(2)
    state.lines = [KEY, OTHER]
    bridge.settingsChanged()
    expect(state.asked).toBe(3)
  })

  it('asks again when the host is back', async () => {
    const { state, restartHost } = await setup()
    await pass(35_000)
    expect(state.asked).toBe(3)
    state.failing = false
    restartHost()
    await pass(3_600_000)
    expect(state.asked).toBe(4)
  })

  it('retries a read that an event of the host asked for', async () => {
    const { state, hostSays } = await setup()
    state.failing = false
    await pass(5_000)
    state.failing = true
    hostSays({ type: 'plugins.changed' } as HostEvent)
    await pass(0)
    expect(state.asked).toBe(3)
    state.failing = false
    await pass(5_000)
    expect(state.asked).toBe(4)
  })

  it('does not retry while collapsed, and goes on once expanded', async () => {
    const { state, emit } = await setup()
    emit({ type: 'expanded' })
    emit({ type: 'collapsed' })
    await pass(3_600_000)
    expect(state.asked).toBe(1)
    emit({ type: 'expanded' })
    expect(state.asked).toBe(2)
    // It collapses before the answer.
    emit({ type: 'collapsed' })
    await pass(3_600_000)
    expect(state.asked).toBe(2)
    emit({ type: 'expanded' })
    await pass(3_600_000)
    expect(state.asked).toBe(3)
  })

  it('stops retrying once it is turned off or has no lines', async () => {
    const { state, warnings, spawns, bridge } = await setup()
    state.enabled = false
    bridge.settingsChanged()
    await pass(1_000)
    warnings.length = 0
    await pass(3_600_000)
    expect(state.asked).toBe(1)
    expect(warnings).toEqual([])
    expect(spawns()).toBe(1)

    const second = await setup()
    second.state.lines = []
    second.bridge.settingsChanged()
    await pass(3_600_000)
    expect(second.state.asked).toBe(1)
  })
})
