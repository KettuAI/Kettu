import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import { WorkspaceWatch, type WorkspaceList } from './workspace-watch'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

function setup() {
  const told: WorkspaceList[][] = []
  const state = { wanted: true, commands: ['a'] }
  const watch = new WorkspaceWatch({
    wanted: () => state.wanted,
    tell: (lists) => told.push(lists),
    fromPlugins: async (kind) => (kind === 'commands' ? state.commands : []),
  })
  const routine = (id: string, name: string, extra = {}) =>
    watch.saw({ type: 'routine.changed', routine: { id, name, ...extra } } as unknown as HostEvent)
  return { watch, told, state, routine }
}

describe('workspace.changed', () => {
  it('names each list once for many changes, and none for what the lists do not show', () => {
    const { watch, told, routine } = setup()
    for (let n = 0; n < 50; n++) routine(`r${n}`, 'Morning')
    watch.note('mcpServers')
    vi.advanceTimersByTime(1_000)
    expect(told).toEqual([['routines', 'mcpServers']])
    // Its prompt is no part of the list, so a new one is no change of it.
    routine('r1', 'Morning', { prompt: 'Another' })
    vi.advanceTimersByTime(5_000)
    expect(told).toHaveLength(1)
    routine('r1', 'Evening')
    vi.advanceTimersByTime(1_000)
    expect(told[1]).toEqual(['routines'])
  })

  it('asks what plugins bring only when one changed, and tells when that did', async () => {
    const { watch, told, state } = setup()
    const changed = async () => {
      watch.saw({ type: 'plugins.changed' } as HostEvent)
      await vi.advanceTimersByTimeAsync(1_000)
    }
    await changed()
    told.length = 0
    await changed()
    expect(told).toEqual([])
    state.commands = ['a', 'b']
    await changed()
    expect(told).toEqual([['commands']])
  })

  it('keeps nothing while nobody listens, and tells nothing once it is over', () => {
    const { watch, told, state, routine } = setup()
    state.wanted = false
    routine('r1', 'Morning')
    vi.advanceTimersByTime(1_000)
    state.wanted = true
    routine('r1', 'Morning')
    watch.dispose()
    vi.advanceTimersByTime(5_000)
    expect(told).toEqual([])
  })
})
