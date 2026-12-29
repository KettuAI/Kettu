import { describe, expect, it } from 'vitest'
import { CoalescedSaveQueue, FrameCoalescer } from './theme-tweak-queue'

interface FakeTimerHost {
  schedule: (callback: () => void, delayMs: number) => number
  cancel: (handle: unknown) => void
  advance: (ms: number) => void
  pendingCount: () => number
}

function createFakeTimers(): FakeTimerHost {
  let now = 0
  let nextId = 1
  const timers = new Map<number, { due: number; callback: () => void }>()

  return {
    schedule: (callback, delayMs) => {
      const id = nextId++
      timers.set(id, { due: now + delayMs, callback })
      return id
    },
    cancel: (handle) => {
      if (typeof handle === 'number') timers.delete(handle)
    },
    advance: (ms) => {
      const target = now + ms
      while (true) {
        let earliestId: number | null = null
        let earliestDue = Infinity
        for (const [id, entry] of timers) {
          if (entry.due <= target && entry.due < earliestDue) {
            earliestDue = entry.due
            earliestId = id
          }
        }
        if (earliestId === null) break
        const entry = timers.get(earliestId)!
        timers.delete(earliestId)
        now = entry.due
        entry.callback()
      }
      now = target
    },
    pendingCount: () => timers.size,
  }
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

describe('CoalescedSaveQueue', () => {
  it('coalesces rapid drag updates into one save after the debounce window', async () => {
    const timers = createFakeTimers()
    const saved: string[] = []
    const queue = new CoalescedSaveQueue<string>({
      save: async (color) => {
        saved.push(color)
        return true
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    })

    for (const color of ['#004400', '#226622', '#66aa66', '#cceecc', '#ffffff']) {
      queue.schedule(color, 160)
      timers.advance(40)
    }
    expect(saved).toEqual([])
    expect(timers.pendingCount()).toBe(1)

    timers.advance(119)
    expect(saved).toEqual([])

    timers.advance(1)
    await Promise.resolve()
    expect(saved).toEqual(['#ffffff'])
  })

  it('keeps the debounce window intact when an earlier in-flight save finishes early', async () => {
    const timers = createFakeTimers()
    const first = createDeferred<boolean>()
    const saved: string[] = []
    let concurrent = 0
    let maxConcurrent = 0

    const queue = new CoalescedSaveQueue<string>({
      save: async (color) => {
        saved.push(color)
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        try {
          if (saved.length === 1) return await first.promise
          return true
        } finally {
          concurrent -= 1
        }
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    })

    // First save starts after its debounce elapses.
    queue.schedule('#111111', 160)
    timers.advance(160)
    expect(saved).toEqual(['#111111'])
    expect(queue.isSaving()).toBe(true)

    // User starts dragging again while the first save is still in flight.
    timers.advance(20)
    queue.schedule('#222222', 160)
    timers.advance(20)
    queue.schedule('#333333', 160)

    // First save returns after only 40ms — must NOT bypass the 160ms debounce for #333333.
    first.resolve(true)
    await flushMicrotasks()
    expect(saved).toEqual(['#111111'])
    expect(queue.hasPending()).toBe(true)

    // Continued dragging resets the debounce and only the final color persists once dragging stops.
    timers.advance(100)
    queue.schedule('#ffffff', 160)
    timers.advance(159)
    expect(saved).toEqual(['#111111'])

    timers.advance(1)
    await Promise.resolve()
    expect(saved).toEqual(['#111111', '#ffffff'])
    expect(maxConcurrent).toBe(1)
  })

  it('immediately drains latest payload when debounce expires during a slow in-flight save', async () => {
    const timers = createFakeTimers()
    const first = createDeferred<boolean>()
    const second = createDeferred<boolean>()
    const saved: string[] = []
    const savingTransitions: boolean[] = []

    const queue = new CoalescedSaveQueue<string>({
      save: async (color) => {
        saved.push(color)
        return saved.length === 1 ? first.promise : second.promise
      },
      onSavingChange: (active) => savingTransitions.push(active),
      schedule: timers.schedule,
      cancel: timers.cancel,
    })

    queue.schedule('#004400', 160)
    timers.advance(160)
    expect(saved).toEqual(['#004400'])
    expect(savingTransitions).toEqual([true])

    // Debounce fires while the slow disk write is still running.
    queue.schedule('#88cc88', 160)
    timers.advance(80)
    queue.schedule('#ffffff', 160)
    timers.advance(160)
    expect(saved).toEqual(['#004400'])

    // Once the first write finishes, the single-flight drain sends only #ffffff without dropping saving.
    first.resolve(true)
    await flushMicrotasks()
    expect(saved).toEqual(['#004400', '#ffffff'])
    expect(savingTransitions).toEqual([true])

    second.resolve(true)
    await flushMicrotasks()
    expect(savingTransitions).toEqual([true, false])
    expect(queue.isSaving()).toBe(false)
  })

  it('awaits both in-flight and newly flushed payloads before resolving flush()', async () => {
    const timers = createFakeTimers()
    const first = createDeferred<boolean>()
    const second = createDeferred<boolean>()
    const saved: Array<{ id: string; color: string; cssText?: string }> = []

    const queue = new CoalescedSaveQueue<{ id: string; color: string; cssText?: string }>({
      merge: (prev, next) => ({
        ...next,
        ...(next.cssText === undefined && prev.id === next.id && prev.cssText !== undefined
          ? { cssText: prev.cssText }
          : {}),
      }),
      save: async (payload) => {
        saved.push(payload)
        return saved.length === 1 ? first.promise : second.promise
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    })

    const firstFlush = queue.flush({ id: 'kettu', color: '#111111' })
    expect(saved).toEqual([{ id: 'kettu', color: '#111111' }])
    // Synchronous latest() still exposes the in-flight payload before any new pending item arrives.
    expect(queue.latest()).toEqual({ id: 'kettu', color: '#111111' })

    // Schedule CSS then tweak update (must preserve cssText via merge), then force immediate flush.
    queue.schedule({ id: 'kettu', color: '#222222', cssText: '.a { opacity: 0.9; }' }, 350)
    queue.schedule({ id: 'kettu', color: '#333333' }, 160)
    let flushDone = false
    const secondFlush = queue.flush().then((ok) => {
      flushDone = true
      return ok
    })

    // First request fails, second succeeds; flush() must not resolve early.
    first.resolve(false)
    await flushMicrotasks()
    expect(flushDone).toBe(false)
    expect(saved).toEqual([
      { id: 'kettu', color: '#111111' },
      { id: 'kettu', color: '#333333', cssText: '.a { opacity: 0.9; }' },
    ])

    second.resolve(true)
    expect(await secondFlush).toBe(true)
    expect(await firstFlush).toBe(true)
    expect(queue.latest()).toBeNull()
  })

  it('drops pending debounced work on cancel()', async () => {
    const timers = createFakeTimers()
    const saved: string[] = []
    const queue = new CoalescedSaveQueue<string>({
      save: async (value) => {
        saved.push(value)
        return true
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    })

    queue.schedule('#123456', 160)
    expect(queue.hasPending()).toBe(true)
    queue.cancel()
    expect(queue.hasPending()).toBe(false)
    expect(timers.pendingCount()).toBe(0)

    timers.advance(500)
    await Promise.resolve()
    expect(saved).toEqual([])
  })
})

describe('FrameCoalescer (#12897)', () => {
  it('coalesces rapid continuous edits into one commit per animation frame and supports flush/cancel', () => {
    let nextId = 1
    const frames = new Map<number, () => void>()
    const committed: string[] = []
    const coalescer = new FrameCoalescer<string>({
      commit: (val) => committed.push(val),
      requestFrame: (cb) => {
        const id = nextId++
        frames.set(id, cb)
        return id
      },
      cancelFrame: (handle) => {
        if (typeof handle === 'number') frames.delete(handle)
      },
    })

    coalescer.schedule('#111111')
    coalescer.schedule('#222222')
    coalescer.schedule('#333333')
    expect(frames.size).toBe(1)
    expect(committed).toEqual([])

    for (const [id, cb] of [...frames]) {
      frames.delete(id)
      cb()
    }
    expect(committed).toEqual(['#333333'])

    coalescer.schedule('#444444')
    coalescer.flush('#555555')
    expect(frames.size).toBe(0)
    expect(committed).toEqual(['#333333', '#555555'])

    coalescer.schedule('#666666')
    coalescer.cancel()
    expect(frames.size).toBe(0)
    expect(committed).toEqual(['#333333', '#555555'])
  })
})
