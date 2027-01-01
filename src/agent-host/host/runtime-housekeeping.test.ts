import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRuntime } from '../agent-manager/deps'
import { trackHiddenSession } from '../agent-manager/hidden-activity'
import type { Slot } from '../agent-manager/slot'
import { createHostHousekeeping, type HostHousekeeping } from './runtime-housekeeping'

const MINUTE = 60_000
// Comes before every collection, so without it there was none.
const shrink = vi.fn(async () => {})
const host = {
  starting: false,
  hub: { activeRequestCount: 0 },
  turn: false,
  diagnostics: { heardAt: 0 },
}

function open(): HostHousekeeping {
  return createHostHousekeeping({
    isStartupLoading: () => host.starting,
    hub: host.hub,
    sessions: { hasActiveTurn: () => host.turn, sessionFolders: () => [] },
    diagnostics: host.diagnostics,
    threads: { shrinkMemory: shrink },
    usage: { shrinkMemory: async () => {} },
    reminders: { store: { sessionsChanged: () => {} } },
    projects: { terminalPaths: () => [] },
    emitFolders: () => {},
    syncBotWorking: () => {},
    log: () => {},
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  shrink.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the memory clean-up of a host', () => {
  it('comes a minute after use while a device goes on reading', async () => {
    const housekeeping = open()
    housekeeping.noteRequest('sessions.send')
    for (let i = 0; i < 11; i++) {
      await vi.advanceTimersByTimeAsync(5_000)
      housekeeping.noteRequest('providers.list')
    }
    expect(shrink).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(shrink).toHaveBeenCalledTimes(1)
    housekeeping.dispose()
  })

  it('waits for every kind of work', async () => {
    const housekeeping = open()
    housekeeping.checkIdle()
    const runtime = {} as AgentRuntime
    const slot = { runtime } as Slot
    let release = (): void => {}
    const works: [string, (on: boolean) => void][] = [
      ['a start', (on) => (host.starting = on)],
      ['an open request', (on) => (host.hub.activeRequestCount = on ? 1 : 0)],
      ['a turn', (on) => (host.turn = on)],
      [
        'a hidden session',
        (on) => (on ? (release = trackHiddenSession(slot, runtime, () => {})) : release()),
      ],
    ]
    for (const [name, set] of works) {
      housekeeping.noteTurns()
      set(true)
      shrink.mockClear()
      await vi.advanceTimersByTimeAsync(30 * MINUTE)
      expect(shrink, name).not.toHaveBeenCalled()
      set(false)
      await vi.advanceTimersByTimeAsync(2 * MINUTE)
      expect(shrink, name).toHaveBeenCalledTimes(1)
    }

    // An agent that speaks outside of all of them.
    housekeeping.noteTurns()
    shrink.mockClear()
    for (let i = 0; i < 10 * 60; i++) {
      host.diagnostics.heardAt = Date.now()
      await vi.advanceTimersByTimeAsync(1_000)
    }
    expect(shrink).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    expect(shrink).toHaveBeenCalledTimes(1)
    housekeeping.dispose()
  })
})
