import { describe, expect, it } from 'vitest'
import {
  channelKindsDisabledInSystem,
  channelKindsMatchSystem,
  createPluginChannelKindsPool,
  createPluginChannelKindsQueue,
  normalizePluginNoticeKinds,
  PLUGIN_NOTICE_KINDS,
  samePluginNoticeKinds,
  systemEnabledNoticeKinds,
  togglePluginNoticeKind,
  type PluginNoticeKind,
  type SystemNoticeSwitches,
} from './plugin-channels'

const SYSTEM_WITHOUT_TURN_ENDED: SystemNoticeSwitches = {
  permission: true,
  turnEnded: false,
  error: true,
  routines: false,
  planLimits: true,
}

describe('plugin channel system-notification helpers', () => {
  it('lists enabled system notification kinds in canonical order', () => {
    expect(systemEnabledNoticeKinds(SYSTEM_WITHOUT_TURN_ENDED)).toEqual([
      'permission',
      'error',
      'planLimits',
    ])
    expect(
      systemEnabledNoticeKinds({
        permission: false,
        turnEnded: false,
        error: false,
        routines: false,
        planLimits: false,
      }),
    ).toEqual([])
    expect(
      systemEnabledNoticeKinds({
        permission: true,
        turnEnded: true,
        error: true,
        routines: true,
        planLimits: true,
      }),
    ).toEqual([...PLUGIN_NOTICE_KINDS])
  })

  it('reports only channel kinds that are turned off in system notifications', () => {
    // Channel still sends turnEnded and routines even though system notifications turned them off.
    expect(
      channelKindsDisabledInSystem(
        ['routines', 'permission', 'turnEnded', 'turnEnded'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toEqual(['turnEnded', 'routines'])

    // A channel choosing a strict subset of system notifications is intentional and not a mismatch.
    expect(channelKindsDisabledInSystem(['permission'], SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
    expect(channelKindsDisabledInSystem([], SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
  })

  it('detects whether channel kinds match system notifications regardless of order or duplicates', () => {
    expect(
      channelKindsMatchSystem(['planLimits', 'error', 'permission'], SYSTEM_WITHOUT_TURN_ENDED),
    ).toBe(true)
    expect(
      channelKindsMatchSystem(
        ['permission', 'error', 'planLimits', 'error'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toBe(true)
    expect(channelKindsMatchSystem(['permission', 'error'], SYSTEM_WITHOUT_TURN_ENDED)).toBe(false)
    expect(
      channelKindsMatchSystem(
        ['permission', 'turnEnded', 'error', 'planLimits'],
        SYSTEM_WITHOUT_TURN_ENDED,
      ),
    ).toBe(false)
  })

  it('round-trips a one-shot copy from system notifications into a matching channel state', () => {
    const copied = systemEnabledNoticeKinds(SYSTEM_WITHOUT_TURN_ENDED)
    expect(channelKindsMatchSystem(copied, SYSTEM_WITHOUT_TURN_ENDED)).toBe(true)
    expect(channelKindsDisabledInSystem(copied, SYSTEM_WITHOUT_TURN_ENDED)).toEqual([])
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('plugin channel kinds serialized queue (#7156)', () => {
  it('normalizes, toggles, and compares notice kinds in canonical order', () => {
    expect(normalizePluginNoticeKinds(['error', 'turnEnded', 'error'])).toEqual([
      'turnEnded',
      'error',
    ])
    expect(togglePluginNoticeKind(['turnEnded'], 'error', true)).toEqual(['turnEnded', 'error'])
    expect(togglePluginNoticeKind(['turnEnded', 'error'], 'turnEnded', false)).toEqual(['error'])
    expect(samePluginNoticeKinds(['error', 'turnEnded'], ['turnEnded', 'error', 'error'])).toBe(
      true,
    )
    expect(samePluginNoticeKinds(['turnEnded'], ['error'])).toBe(false)
  })

  it('merges two rapid toggles before the first save returns so both selections persist', async () => {
    const requests: PluginNoticeKind[][] = []
    const saves: Array<ReturnType<typeof deferred<PluginNoticeKind[]>>> = []
    let storedOnHost: PluginNoticeKind[] = []

    const queue = createPluginChannelKindsQueue<PluginNoticeKind[]>({
      save: (kinds) => {
        requests.push([...kinds])
        const gate = deferred<PluginNoticeKind[]>()
        saves.push(gate)
        return gate.promise
      },
      onSaved: (saved) => {
        storedOnHost = saved
      },
    })

    // First switch turned on while host state is empty.
    const first = queue.toggle(storedOnHost, 'turnEnded', true)
    expect(requests).toEqual([['turnEnded']])
    expect(queue.effectiveKinds(storedOnHost)).toEqual(['turnEnded'])
    expect(queue.getState().saving).toBe(true)

    // Second switch turned on BEFORE the first save returns (storedOnHost is still []).
    const second = queue.toggle(storedOnHost, 'error', true)
    // Serialized: does not fire a concurrent overlapping save yet.
    expect(requests).toEqual([['turnEnded']])
    expect(queue.effectiveKinds(storedOnHost)).toEqual(['turnEnded', 'error'])

    // Resolve save #1 (host replaces array with ['turnEnded']).
    saves[0]!.resolve(['turnEnded'])
    await Promise.resolve()
    await Promise.resolve()

    // Save #2 runs serially with the merged target containing BOTH selections.
    expect(requests).toEqual([['turnEnded'], ['turnEnded', 'error']])
    expect(storedOnHost).toEqual(['turnEnded'])
    // UI keeps showing the live pending selection instead of flickering back to ['turnEnded'].
    expect(queue.effectiveKinds(storedOnHost)).toEqual(['turnEnded', 'error'])

    // Resolve save #2.
    saves[1]!.resolve(['turnEnded', 'error'])
    expect(await first).toBeNull()
    expect(await second).toBeNull()

    // Re-reading host config retains both selections.
    expect(storedOnHost).toEqual(['turnEnded', 'error'])
    expect(queue.effectiveKinds(storedOnHost)).toEqual(['turnEnded', 'error'])
    expect(queue.getState()).toEqual({ pending: null, saving: false, error: null })
  })

  it('coalesces multiple rapid toggles into a single follow-up save', async () => {
    const requests: PluginNoticeKind[][] = []
    const saves: Array<ReturnType<typeof deferred<PluginNoticeKind[]>>> = []
    let stored: PluginNoticeKind[] = []

    const queue = createPluginChannelKindsQueue<PluginNoticeKind[]>({
      save: (kinds) => {
        requests.push([...kinds])
        const gate = deferred<PluginNoticeKind[]>()
        saves.push(gate)
        return gate.promise
      },
      onSaved: (saved) => {
        stored = saved
      },
    })

    const p1 = queue.toggle(stored, 'turnEnded', true)
    const p2 = queue.toggle(stored, 'error', true)
    const p3 = queue.toggle(stored, 'routines', true)
    const p4 = queue.toggle(stored, 'error', false)

    expect(requests).toEqual([['turnEnded']])
    expect(queue.effectiveKinds(stored)).toEqual(['turnEnded', 'routines'])

    saves[0]!.resolve(['turnEnded'])
    await Promise.resolve()
    await Promise.resolve()

    expect(requests).toEqual([['turnEnded'], ['turnEnded', 'routines']])
    saves[1]!.resolve(['turnEnded', 'routines'])

    await Promise.all([p1, p2, p3, p4])
    expect(stored).toEqual(['turnEnded', 'routines'])
  })

  it('skips a redundant follow-up save when rapid toggles return to the confirmed state', async () => {
    const requests: PluginNoticeKind[][] = []
    const saves: Array<ReturnType<typeof deferred<PluginNoticeKind[]>>> = []
    let stored: PluginNoticeKind[] = []

    const queue = createPluginChannelKindsQueue<PluginNoticeKind[]>({
      save: (kinds) => {
        requests.push([...kinds])
        const gate = deferred<PluginNoticeKind[]>()
        saves.push(gate)
        return gate.promise
      },
      onSaved: (saved) => {
        stored = saved
      },
    })

    const p = queue.toggle(stored, 'turnEnded', true)
    void queue.toggle(stored, 'turnEnded', false)
    void queue.toggle(stored, 'turnEnded', true)

    saves[0]!.resolve(['turnEnded'])
    expect(await p).toBeNull()
    expect(requests).toEqual([['turnEnded']])
    expect(stored).toEqual(['turnEnded'])
  })

  it('reverts to the last confirmed host state and reports the error when a save fails', async () => {
    const requests: PluginNoticeKind[][] = []
    const saves: Array<ReturnType<typeof deferred<PluginNoticeKind[]>>> = []
    let stored: PluginNoticeKind[] = []

    const queue = createPluginChannelKindsQueue<PluginNoticeKind[]>({
      save: (kinds) => {
        requests.push([...kinds])
        const gate = deferred<PluginNoticeKind[]>()
        saves.push(gate)
        return gate.promise
      },
      onSaved: (saved) => {
        stored = saved
      },
    })

    const p1 = queue.toggle(stored, 'turnEnded', true)
    const p2 = queue.toggle(stored, 'error', true)

    // Save #1 succeeds; save #2 fails.
    saves[0]!.resolve(['turnEnded'])
    await Promise.resolve()
    await Promise.resolve()
    saves[1]!.reject(new Error('host offline'))

    expect(await p1).toBe('host offline')
    expect(await p2).toBe('host offline')
    expect(stored).toEqual(['turnEnded'])
    expect(queue.effectiveKinds(stored)).toEqual(['turnEnded'])
    expect(queue.getState()).toEqual({ pending: null, saving: false, error: 'host offline' })
  })

  it('serializes replace (copy from system) after an in-flight toggle and prunes idle pool entries', async () => {
    const requests: PluginNoticeKind[][] = []
    const saves: Array<ReturnType<typeof deferred<PluginNoticeKind[]>>> = []
    let stored: PluginNoticeKind[] = []

    const pool = createPluginChannelKindsPool<PluginNoticeKind[]>({
      onSaved: (saved) => {
        stored = saved
      },
    })
    const queue = pool.get('plugin-a\0alerts', (kinds) => {
      requests.push([...kinds])
      const gate = deferred<PluginNoticeKind[]>()
      saves.push(gate)
      return gate.promise
    })
    const unsub = queue.subscribe(() => {})

    const p1 = queue.toggle(stored, 'turnEnded', true)
    const p2 = queue.replace(stored, ['permission', 'error'])
    expect(requests).toEqual([['turnEnded']])

    // Component unmounts before saves finish; queue stays in pool until flush finishes.
    unsub()
    expect(pool.size()).toBe(1)

    // Reopening the channel while still saving reuses the same live queue.
    const reopened = pool.get('plugin-a\0alerts', () => Promise.resolve([]))
    expect(reopened).toBe(queue)
    expect(reopened.effectiveKinds(stored)).toEqual(['permission', 'error'])

    saves[0]!.resolve(['turnEnded'])
    await Promise.resolve()
    await Promise.resolve()
    expect(requests).toEqual([['turnEnded'], ['permission', 'error']])

    saves[1]!.resolve(['permission', 'error'])
    expect(await p1).toBeNull()
    expect(await p2).toBeNull()

    expect(stored).toEqual(['permission', 'error'])
    expect(pool.size()).toBe(0)
  })
})
