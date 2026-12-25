import { describe, expect, it } from 'vitest'
import {
  createSessionMenusCache,
  SESSION_MENUS_READS_KEPT,
  SESSION_MENUS_RETRY_DELAYS_MS,
  type SessionMenus,
} from './session-menus-cache'

interface ScheduledTimer {
  id: number
  delayMs: number
  callback: () => void
  cancelled: boolean
}

function makeHarness(
  fetcher: (sessionId: string) => Promise<SessionMenus>,
  options?: { maxEntries?: number },
) {
  let nextTimerId = 1
  const timers: ScheduledTimer[] = []
  const errors: { sessionId: string; error: unknown }[] = []

  const cache = createSessionMenusCache({
    fetch: fetcher,
    onError: (sessionId, error) => errors.push({ sessionId, error }),
    ...(options?.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    schedule: (callback, delayMs) => {
      const entry: ScheduledTimer = { id: nextTimerId++, delayMs, callback, cancelled: false }
      timers.push(entry)
      return entry
    },
    cancel: (handle) => {
      const entry = handle as ScheduledTimer | undefined
      if (entry) entry.cancelled = true
    },
  })

  const activeTimers = (): ScheduledTimer[] => timers.filter((t) => !t.cancelled)
  const fireNextTimer = (): ScheduledTimer => {
    const next = timers.find((t) => !t.cancelled)
    if (!next) throw new Error('expected an active timer')
    next.cancelled = true
    next.callback()
    return next
  }

  return { cache, timers, activeTimers, fireNextTimer, errors }
}

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

const menusFor = (agent: string, model: string): SessionMenus => ({
  agentId: agent as SessionMenus['agentId'],
  provider: null,
  config: [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      value: model,
      choices: [{ value: model, name: `Model ${model}` }],
    },
  ],
})

describe('session menus cache (#11365)', () => {
  it('never evicts entries still retained by mounted components and evicts unreferenced ones once released', async () => {
    const { cache } = makeHarness(async (id) => menusFor('codex', id))
    const releases: (() => void)[] = []

    // Mount 55 sessions simultaneously (> SESSION_MENUS_READS_KEPT = 50): none may be evicted.
    for (let i = 0; i < SESSION_MENUS_READS_KEPT + 5; i++) {
      const id = `s-${i}`
      releases.push(cache.retain(id))
      cache.request(id, 100)
    }
    await flush()

    for (let i = 0; i < SESSION_MENUS_READS_KEPT + 5; i++) {
      expect(cache.get(`s-${i}`)).not.toBeNull()
    }

    // Keep s-0 pinned while releasing the rest and loading 10 more unreferenced sessions.
    for (let i = 1; i < releases.length; i++) releases[i]!()
    for (let i = 0; i < 10; i++) {
      const id = `extra-${i}`
      const rel = cache.retain(id)
      cache.request(id, 100)
      await flush()
      rel()
    }

    // s-0 is still retained so it survives all evictions.
    expect(cache.get('s-0')).not.toBeNull()
    // Oldest unreferenced entries were evicted to enforce the 50-entry budget.
    expect(cache.get('s-1')).toBeNull()
    expect(cache.get('extra-9')).not.toBeNull()

    // Re-mounting an evicted session reads it again.
    let rereadCalls = 0
    const reread = makeHarness(
      async (id) => {
        rereadCalls++
        return menusFor('codex', id)
      },
      { maxEntries: 2 },
    )
    const r0 = reread.cache.retain('a')
    reread.cache.request('a', 1)
    await flush()
    r0()
    for (const id of ['b', 'c']) {
      const rel = reread.cache.retain(id)
      reread.cache.request(id, 1)
      await flush()
      rel()
    }
    expect(reread.cache.get('a')).toBeNull()
    const r0Again = reread.cache.retain('a')
    reread.cache.request('a', 1)
    await flush()
    expect(reread.cache.get('a')).not.toBeNull()
    expect(rereadCalls).toBe(4)
    r0Again()
  })

  it('does not treat a failed read as empty success and retries with 2s, 10s, 60s backoff up to 3 times', async () => {
    let attempts = 0
    const { cache, activeTimers, fireNextTimer, errors } = makeHarness(async () => {
      attempts++
      throw new Error(`network fail #${attempts}`)
    })
    let notifications = 0
    const unsub = cache.subscribe('s1', () => {
      notifications++
    })

    const release = cache.retain('s1')
    cache.request('s1', 100)
    await flush()

    // Initial failure must NOT write an empty SessionMenus object.
    expect(attempts).toBe(1)
    expect(cache.get('s1')).toBeNull()
    expect(notifications).toBe(0)
    expect(errors).toHaveLength(1)

    const scheduledDelays: number[] = []
    for (const expectedDelay of SESSION_MENUS_RETRY_DELAYS_MS) {
      expect(activeTimers()).toHaveLength(1)
      expect(activeTimers()[0]!.delayMs).toBe(expectedDelay)
      scheduledDelays.push(fireNextTimer().delayMs)
      await flush()
      expect(cache.get('s1')).toBeNull()
    }

    expect(scheduledDelays).toEqual([2_000, 10_000, 60_000])
    // 1 initial attempt + 3 retries = 4 total attempts, then stops.
    expect(attempts).toBe(4)
    expect(activeTimers()).toHaveLength(0)

    // Re-requesting with the same updatedAt after exhaustion does not hammer the host.
    cache.request('s1', 100)
    await flush()
    expect(attempts).toBe(4)

    release()
    unsub()
  })

  it('stops pending retries as soon as all subscribed components unmount', async () => {
    let attempts = 0
    const { cache, activeTimers } = makeHarness(async () => {
      attempts++
      throw new Error('offline')
    })

    const releaseA = cache.retain('s1')
    const releaseB = cache.retain('s1')
    cache.request('s1', 100)
    await flush()

    expect(attempts).toBe(1)
    expect(activeTimers()).toHaveLength(1)
    expect(activeTimers()[0]!.delayMs).toBe(2_000)

    // One component unmounts while another remains mounted: retry stays scheduled.
    releaseA()
    expect(activeTimers()).toHaveLength(1)

    // Last component unmounts: pending retry timer is cancelled immediately.
    releaseB()
    expect(activeTimers()).toHaveLength(0)

    // In-flight failure after unmount must also not schedule a retry.
    let rejectInFlight!: (err: Error) => void
    const inflight = makeHarness(
      () =>
        new Promise<SessionMenus>((_resolve, reject) => {
          rejectInFlight = reject
        }),
    )
    const rel = inflight.cache.retain('s2')
    inflight.cache.request('s2', 100)
    rel()
    rejectInFlight(new Error('late failure'))
    await flush()
    expect(inflight.activeTimers()).toHaveLength(0)
  })

  it('preserves the last successful menus during failed re-reads and recovers when the session updates', async () => {
    let shouldFail = false
    let version = 1
    let calls = 0
    const { cache, activeTimers, fireNextTimer } = makeHarness(async () => {
      calls++
      if (shouldFail) throw new Error('temporary host failure')
      return menusFor('claude-code', `m-v${version}`)
    })

    let notifications = 0
    const unsub = cache.subscribe('s1', () => {
      notifications++
    })
    const release = cache.retain('s1')

    // 1. Initial read succeeds.
    cache.request('s1', 100)
    await flush()
    const v1 = cache.get('s1')
    expect(v1).toEqual(menusFor('claude-code', 'm-v1'))
    expect(notifications).toBe(1)

    // 2. Session updates to updatedAt=200, but reads fail all 4 tries (1 + 3 retries).
    shouldFail = true
    version = 2
    cache.request('s1', 200)
    await flush()
    expect(cache.get('s1')).toBe(v1)
    for (const delay of SESSION_MENUS_RETRY_DELAYS_MS) {
      expect(activeTimers()[0]!.delayMs).toBe(delay)
      fireNextTimer()
      await flush()
      // Last good menus remain intact throughout failures.
      expect(cache.get('s1')).toBe(v1)
    }
    expect(activeTimers()).toHaveLength(0)
    expect(calls).toBe(5)

    // 3. Session updates again to updatedAt=300 and succeeds: retries reset and new menus load.
    shouldFail = false
    version = 3
    cache.request('s1', 300)
    await flush()
    expect(calls).toBe(6)
    expect(cache.get('s1')).toEqual(menusFor('claude-code', 'm-v3'))
    expect(notifications).toBe(2)

    release()
    unsub()
  })

  it('re-reads once an in-flight request finishes if updatedAt changed mid-flight', async () => {
    const pending: { resolve: (m: SessionMenus) => void; reject: (e: Error) => void }[] = []
    const { cache } = makeHarness(
      () =>
        new Promise<SessionMenus>((resolve, reject) => {
          pending.push({ resolve, reject })
        }),
    )

    const release = cache.retain('s1')
    cache.request('s1', 100)
    expect(pending).toHaveLength(1)

    // Session updates while the first fetch is still in flight.
    cache.request('s1', 200)
    expect(pending).toHaveLength(1)

    // Even if the stale fetch fails, the newer updatedAt triggers a fresh fetch immediately.
    pending[0]!.reject(new Error('stale fail'))
    await flush()
    expect(pending).toHaveLength(2)

    pending[1]!.resolve(menusFor('codex', 'fresh-model'))
    await flush()
    expect(cache.get('s1')).toEqual(menusFor('codex', 'fresh-model'))

    release()
  })

  it('recovers on a backoff retry and handles unmount/remount mid-backoff without looping', async () => {
    // 1. Fails twice, then succeeds on retry #2 (after 2s and 10s).
    let attempt = 0
    const recovered = makeHarness(async () => {
      attempt++
      if (attempt < 3) throw new Error('transient')
      return menusFor('codex', 'recovered-model')
    })
    const rel = recovered.cache.retain('s1')
    recovered.cache.request('s1', 100)
    await flush()
    expect(recovered.cache.get('s1')).toBeNull()
    expect(recovered.fireNextTimer().delayMs).toBe(2_000)
    await flush()
    expect(recovered.cache.get('s1')).toBeNull()
    expect(recovered.fireNextTimer().delayMs).toBe(10_000)
    await flush()
    expect(recovered.cache.get('s1')).toEqual(menusFor('codex', 'recovered-model'))
    expect(recovered.activeTimers()).toHaveLength(0)
    rel()

    // 2. Unmount cancels timer; remount resumes and still honors the 3-retry cap.
    let failCount = 0
    const remount = makeHarness(async () => {
      failCount++
      throw new Error('still down')
    })
    const first = remount.cache.retain('s2')
    remount.cache.request('s2', 100)
    await flush()
    expect(failCount).toBe(1)
    expect(remount.activeTimers()[0]!.delayMs).toBe(2_000)
    first()
    expect(remount.activeTimers()).toHaveLength(0)

    const second = remount.cache.retain('s2')
    remount.cache.request('s2', 100)
    await flush()
    expect(failCount).toBe(2)
    expect(remount.activeTimers()[0]!.delayMs).toBe(10_000)
    remount.fireNextTimer()
    await flush()
    expect(failCount).toBe(3)
    expect(remount.activeTimers()[0]!.delayMs).toBe(60_000)
    remount.fireNextTimer()
    await flush()
    expect(failCount).toBe(4)
    expect(remount.activeTimers()).toHaveLength(0)
    second()
  })
})
