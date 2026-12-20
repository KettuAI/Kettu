import { describe, expect, it, vi } from 'vitest'
import {
  createFrameParamsCache,
  createFrameParamsController,
  createFrameParamsLoader,
  FRAME_PARAMS_PRELOAD_CONCURRENCY,
  FRAME_PARAMS_PRELOAD_LIMIT,
  frameParamsCacheKey,
  type FrameParamsFileReader,
  type FrameParamsPage,
} from './artifact-frame-params'

const encoder = new TextEncoder()

function htmlWithColor(color: string, label = 'Accent'): Uint8Array {
  const json = JSON.stringify({
    accent: { type: 'color', label, value: color },
  })
  return encoder.encode(
    `<!doctype html><html><head><script type="application/json" data-kettu-params>${json}</script></head><body></body></html>`,
  )
}

function htmlWithoutParams(): Uint8Array {
  return encoder.encode('<!doctype html><html><body>plain frame</body></html>')
}

function makePages(count: number, prefix = 'p'): FrameParamsPage[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}${i}`,
    file: `${prefix}${i}.html`,
  }))
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

describe('frameParamsCacheKey', () => {
  it('separates artifact ids, versions, and file paths without delimiter collisions', () => {
    const a = frameParamsCacheKey('host:art', 1, 'a.html')
    const b = frameParamsCacheKey('host', 1, 'art:a.html')
    const c = frameParamsCacheKey('host:art', 2, 'a.html')

    expect(a).not.toBe(b)
    expect(a).not.toBe(c)
  })
})

describe('createFrameParamsCache', () => {
  it('never evicts pinned active keys under heavy eviction pressure and restores LRU trimming after unpin', () => {
    const cache = createFrameParamsCache(3)
    const active = frameParamsCacheKey('art-1', 1, 'p65.html')
    const entry = Promise.resolve({ ok: true, params: [] })

    cache.pin(active)
    cache.set(active, entry)

    for (let i = 0; i < 20; i++) {
      cache.set(
        frameParamsCacheKey('art-1', 1, `p${i}.html`),
        Promise.resolve({ ok: true, params: [] }),
      )
    }

    expect(cache.size).toBe(3)
    expect(cache.has(active)).toBe(true)
    expect(cache.isPinned(active)).toBe(true)
    // Latest 2 unpinned writes remain alongside the pinned active key.
    expect(cache.has(frameParamsCacheKey('art-1', 1, 'p18.html'))).toBe(true)
    expect(cache.has(frameParamsCacheKey('art-1', 1, 'p19.html'))).toBe(true)

    // Unpinning keeps the recently active key warm at MRU, so the next write evicts p18 first.
    cache.unpin(active)
    expect(cache.isPinned(active)).toBe(false)
    cache.set(
      frameParamsCacheKey('art-1', 1, 'p20.html'),
      Promise.resolve({ ok: true, params: [] }),
    )
    expect(cache.has(active)).toBe(true)
    expect(cache.has(frameParamsCacheKey('art-1', 1, 'p18.html'))).toBe(false)
  })

  it('ref-counts pins across multiple viewers and preserves a pinned key even at maxSize 1', () => {
    const cache = createFrameParamsCache(1)
    const k1 = frameParamsCacheKey('art-1', 1, 'p65.html')
    const k2 = frameParamsCacheKey('art-1', 1, 'p0.html')
    const k3 = frameParamsCacheKey('art-1', 1, 'p66.html')

    cache.pin(k1)
    cache.pin(k1)
    cache.set(k1, Promise.resolve({ ok: true, params: [] }))

    // Unpinned write cannot evict the sole pinned slot.
    cache.set(k2, Promise.resolve({ ok: true, params: [] }))
    expect(cache.size).toBe(1)
    expect(cache.has(k1)).toBe(true)
    expect(cache.has(k2)).toBe(false)

    // A second pinned viewer key stays protected until unpinned.
    cache.pin(k3)
    cache.set(k3, Promise.resolve({ ok: true, params: [] }))
    expect(cache.size).toBe(2)
    expect(cache.has(k1)).toBe(true)
    expect(cache.has(k3)).toBe(true)

    // First unpin on k1 still leaves one active pin.
    cache.unpin(k1)
    expect(cache.isPinned(k1)).toBe(true)
    expect(cache.size).toBe(2)

    // Final unpin on k1 trims the cache back down to maxSize=1 while keeping pinned k3.
    cache.unpin(k1)
    expect(cache.isPinned(k1)).toBe(false)
    expect(cache.size).toBe(1)
    expect(cache.has(k3)).toBe(true)
    expect(cache.has(k1)).toBe(false)
  })
})

describe('createFrameParamsController', () => {
  it('bounds initial preloading to 60 frames with bounded concurrency and loads 61st+ frames on demand when selected', async () => {
    const pages = makePages(75)
    let inFlight = 0
    let maxInFlight = 0
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const requested: string[] = []

    const readFile = vi.fn<FrameParamsFileReader>(({ path }) => {
      requested.push(path)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(path, d)
      return d.promise.finally(() => {
        inFlight -= 1
      })
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({ loader })

    controller.update({
      artifactId: 'art-1',
      version: 1,
      pages,
      priorityId: null,
    })

    // Only FRAME_PARAMS_PRELOAD_CONCURRENCY reads are started initially.
    expect(inFlight).toBe(FRAME_PARAMS_PRELOAD_CONCURRENCY)
    expect(requested.length).toBe(FRAME_PARAMS_PRELOAD_CONCURRENCY)

    // Drain the preload queue one wave at a time.
    while (pending.size > 0) {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [path, d] of batch) {
        const bytes = path === 'p0.html' ? htmlWithColor('#112233') : htmlWithoutParams()
        d.resolve({ bytes })
      }
      await flushMicrotasks()
    }

    expect(maxInFlight).toBeLessThanOrEqual(FRAME_PARAMS_PRELOAD_CONCURRENCY)
    expect(requested.length).toBe(FRAME_PARAMS_PRELOAD_LIMIT)
    expect(requested).not.toContain('p60.html')
    expect(requested).not.toContain('p74.html')

    expect(controller.getSnapshot().params.get('p0')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#112233' },
    ])
    expect(controller.getSnapshot().params.has('p1')).toBe(false)
    expect(controller.getSnapshot().params.has('p60')).toBe(false)

    // Select the 61st frame (index 60): triggers an on-demand read for p60 only.
    controller.update({
      artifactId: 'art-1',
      version: 1,
      pages,
      priorityId: 'p60',
    })
    expect(requested.length).toBe(FRAME_PARAMS_PRELOAD_LIMIT + 1)
    expect(requested.at(-1)).toBe('p60.html')

    pending.get('p60.html')!.resolve({ bytes: htmlWithColor('#445566', 'SixtyFirst') })
    pending.delete('p60.html')
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p60')).toEqual([
      { name: 'accent', label: 'SixtyFirst', type: 'color', value: '#445566' },
    ])
    // Preloaded frames stay intact.
    expect(controller.getSnapshot().params.get('p0')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#112233' },
    ])

    // Select the 75th frame (index 74) declaring no params: read once and omitted from map.
    controller.update({
      artifactId: 'art-1',
      version: 1,
      pages,
      priorityId: 'p74',
    })
    expect(requested.length).toBe(FRAME_PARAMS_PRELOAD_LIMIT + 2)
    expect(requested.at(-1)).toBe('p74.html')
    pending.get('p74.html')!.resolve({ bytes: htmlWithoutParams() })
    pending.delete('p74.html')
    await flushMicrotasks()

    expect(controller.getSnapshot().params.has('p74')).toBe(false)

    // Switching back to p60 then p74 reuses loaded/cached data with zero extra reads.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p60' })
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p74' })
    await flushMicrotasks()
    expect(readFile).toHaveBeenCalledTimes(FRAME_PARAMS_PRELOAD_LIMIT + 2)

    controller.dispose()
  })

  it('prioritizes the selected 61st+ frame immediately while background preloading is still blocked and preserves it after preload finishes', async () => {
    const pages = makePages(70)
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(path, d)
      return d.promise
    })

    const cache = createFrameParamsCache(4)
    const loader = createFrameParamsLoader({ readFile, cache })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 12,
      preloadConcurrency: 2,
    })

    // Open directly on the 65th frame (index 64) with tight cache capacity (4 < 12).
    controller.update({
      artifactId: 'art-1',
      version: 1,
      pages,
      priorityId: 'p64',
    })

    // p64 is read immediately alongside the first 2 background preload workers.
    expect(pending.has('p64.html')).toBe(true)
    expect(pending.size).toBe(3)

    // Resolving p64 immediately populates snapshot without waiting for p0..p11.
    pending.get('p64.html')!.resolve({ bytes: htmlWithColor('#abcdef') })
    pending.delete('p64.html')
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p64')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#abcdef' },
    ])

    // Finish all 12 background preload reads (far exceeding cache maxSize=4).
    while (pending.size > 0) {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [path, d] of batch) {
        d.resolve({ bytes: path === 'p1.html' ? htmlWithColor('#00ff00') : htmlWithoutParams() })
      }
      await flushMicrotasks()
    }

    // Batch completion merges with p64 instead of wiping it out.
    expect(controller.getSnapshot().params.get('p64')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#abcdef' },
    ])
    expect(controller.getSnapshot().params.get('p1')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#00ff00' },
    ])
    // Active selected frame was never evicted from the bounded cache despite 12 batch writes.
    expect(cache.has(frameParamsCacheKey('art-1', 1, 'p64.html'))).toBe(true)
    expect(cache.size).toBe(4)

    controller.dispose()
    expect(cache.isPinned(frameParamsCacheKey('art-1', 1, 'p64.html'))).toBe(false)
  })

  it('prioritizes an in-range frame ahead of queued batch reads and deduplicates when batch reaches it', async () => {
    const pages = makePages(20)
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(path, d)
      return d.promise
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 10,
      preloadConcurrency: 2,
    })

    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: null })
    expect([...pending.keys()]).toEqual(['p0.html', 'p1.html'])

    // Select p8 (inside preloadLimit=10, not yet reached by workers): starts immediately!
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p8' })
    expect(pending.has('p8.html')).toBe(true)

    pending.get('p8.html')!.resolve({ bytes: htmlWithColor('#ff00ff') })
    pending.delete('p8.html')
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p8')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#ff00ff' },
    ])

    // Drain remaining batch frames and verify p8 was only fetched once total.
    while (pending.size > 0) {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, d] of batch) d.resolve({ bytes: htmlWithoutParams() })
      await flushMicrotasks()
    }

    const p8Calls = readFile.mock.calls.filter(([arg]) => arg.path === 'p8.html')
    expect(p8Calls).toHaveLength(1)
    expect(controller.getSnapshot().params.get('p8')).toEqual([
      { name: 'accent', label: 'Accent', type: 'color', value: '#ff00ff' },
    ])

    controller.dispose()
  })

  it('bridges an active 61st+ frame across version bumps even when the batch resolves first, and updates cleanly when the frame resolves', async () => {
    const pages = makePages(70)
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ version, path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(`${version}:${path}`, d)
      return d.promise
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 4,
      preloadConcurrency: 4,
    })

    // Load v1 with p64 and p68 visited.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p68' })
    pending.get('1:p68.html')!.resolve({ bytes: htmlWithColor('#888888') })
    for (let i = 0; i < 4; i++) {
      pending
        .get(`1:p${i}.html`)!
        .resolve({ bytes: i === 0 ? htmlWithColor('#101010') : htmlWithoutParams() })
    }
    pending.clear()
    await flushMicrotasks()

    // Switch to p64 on v1.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    pending.get('1:p64.html')!.resolve({ bytes: htmlWithColor('#111111') })
    pending.clear()
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#111111')
    expect(controller.getSnapshot().params.get('p68')![0]!.value).toBe('#888888')

    // Bump version 1 -> 2 while staying on p64.
    controller.update({ artifactId: 'art-1', version: 2, pages, priorityId: 'p64' })

    // Immediately after version bump, p64 stays bridged so Tweak does not unmount; inactive p68 is dropped.
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#111111')
    expect(controller.getSnapshot().params.has('p68')).toBe(false)
    expect(controller.getSnapshot().params.get('p0')![0]!.value).toBe('#101010')

    // Finish v2 batch BEFORE v2 p64 resolves: p0 updates to v2, while p64 STILL stays bridged!
    for (let i = 0; i < 4; i++) {
      pending
        .get(`2:p${i}.html`)!
        .resolve({ bytes: i === 0 ? htmlWithColor('#202020') : htmlWithoutParams() })
    }
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p0')![0]!.value).toBe('#202020')
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#111111')

    // Now resolve v2 p64: updates cleanly to v2 value without ever dropping to undefined.
    pending.get('2:p64.html')!.resolve({ bytes: htmlWithColor('#222222') })
    pending.clear()
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#222222')

    // Bump version 2 -> 3 where p64 removes its params and resolves BEFORE the v3 batch finishes.
    controller.update({ artifactId: 'art-1', version: 3, pages, priorityId: 'p64' })
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#222222')

    pending.get('3:p64.html')!.resolve({ bytes: htmlWithoutParams() })
    await flushMicrotasks()

    // p64 clears immediately once v3 confirms no params, while p0 remains bridged until v3 batch ends.
    expect(controller.getSnapshot().params.has('p64')).toBe(false)
    expect(controller.getSnapshot().params.get('p0')![0]!.value).toBe('#202020')

    for (let i = 0; i < 4; i++) {
      pending.get(`3:p${i}.html`)!.resolve({ bytes: htmlWithoutParams() })
    }
    pending.clear()
    await flushMicrotasks()

    expect(controller.getSnapshot().params.size).toBe(0)

    controller.dispose()
  })

  it('does not bridge a newly selected frame with stale previous-version params while the new version loads', async () => {
    const pages = makePages(70)
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ version, path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(`${version}:${path}`, d)
      return d.promise
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 4,
      preloadConcurrency: 4,
    })

    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    pending.get('1:p64.html')!.resolve({ bytes: htmlWithColor('#111111') })
    for (let i = 0; i < 4; i++) {
      pending
        .get(`1:p${i}.html`)!
        .resolve({ bytes: i === 2 ? htmlWithColor('#222222') : htmlWithoutParams() })
    }
    pending.clear()
    await flushMicrotasks()

    // Bump to v2 while on p64, then before v2 settles switch selection to p2 (in preload slice).
    controller.update({ artifactId: 'art-1', version: 2, pages, priorityId: 'p64' })
    controller.update({ artifactId: 'art-1', version: 2, pages, priorityId: 'p2' })

    // p2 must wait for fresh v2 params instead of transiently showing stale v1 #222222.
    expect(controller.getSnapshot().params.has('p2')).toBe(false)

    pending.get('2:p2.html')!.resolve({ bytes: htmlWithColor('#333333') })
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p2')![0]!.value).toBe('#333333')

    controller.dispose()
  })

  it('ignores stale responses across rapid version bumps, frame switches, artifact switches, and unmounts', async () => {
    const pages = makePages(70)
    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ id, version, path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(`${id}:${version}:${path}`, d)
      return d.promise
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 4,
      preloadConcurrency: 2,
    })

    // Rapid v1 -> v2 -> v3 on p64.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    controller.update({ artifactId: 'art-1', version: 2, pages, priorityId: 'p64' })
    controller.update({ artifactId: 'art-1', version: 3, pages, priorityId: 'p64' })

    // Resolve v3 first, then resolve stale v1 and v2 late: v3 must never be overwritten.
    pending.get('art-1:3:p64.html')!.resolve({ bytes: htmlWithColor('#333333') })
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#333333')

    pending.get('art-1:1:p64.html')!.resolve({ bytes: htmlWithColor('#111111') })
    pending.get('art-1:2:p64.html')!.resolve({ bytes: htmlWithColor('#222222') })
    pending.get('art-1:1:p0.html')!.resolve({ bytes: htmlWithColor('#101010') })
    pending.get('art-1:2:p0.html')!.resolve({ bytes: htmlWithColor('#202020') })
    await flushMicrotasks()

    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#333333')
    expect(controller.getSnapshot().params.has('p0')).toBe(false)
    // Cancelled v1 and v2 batch workers stopped and never requested queued p2.html / p3.html.
    expect(pending.has('art-1:1:p2.html')).toBe(false)
    expect(pending.has('art-1:2:p2.html')).toBe(false)

    // Rapid frame switch p65 -> p66 with out-of-order responses.
    controller.update({ artifactId: 'art-1', version: 3, pages, priorityId: 'p65' })
    controller.update({ artifactId: 'art-1', version: 3, pages, priorityId: 'p66' })

    pending.get('art-1:3:p66.html')!.resolve({ bytes: htmlWithColor('#666666') })
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p66')![0]!.value).toBe('#666666')

    // Late p65 resolves into the shared cache without causing stale state churn while on p66.
    pending.get('art-1:3:p65.html')!.resolve({ bytes: htmlWithColor('#656565') })
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p66')![0]!.value).toBe('#666666')

    // Switching back to p65 hits the cached resolved promise with zero additional host RPC.
    const callsBeforeBack = readFile.mock.calls.length
    controller.update({ artifactId: 'art-1', version: 3, pages, priorityId: 'p65' })
    await flushMicrotasks()
    expect(readFile).toHaveBeenCalledTimes(callsBeforeBack)
    expect(controller.getSnapshot().params.get('p65')![0]!.value).toBe('#656565')

    // Switch artifact: immediately isolates state and ignores late art-1 reads.
    controller.update({ artifactId: 'art-2', version: 1, pages, priorityId: 'p64' })
    expect(controller.getSnapshot().artifactId).toBe('art-2')
    expect(controller.getSnapshot().params.size).toBe(0)

    pending.get('art-1:3:p0.html')?.resolve({ bytes: htmlWithColor('#aaaaaa') })
    await flushMicrotasks()
    expect(controller.getSnapshot().artifactId).toBe('art-2')
    expect(controller.getSnapshot().params.size).toBe(0)

    // Unmount: no further notifications or queued reads fire after dispose().
    const listener = vi.fn()
    controller.subscribe(listener)
    controller.dispose()
    const callsAfterDispose = readFile.mock.calls.length

    pending.get('art-2:1:p64.html')!.resolve({ bytes: htmlWithColor('#999999') })
    pending.get('art-2:1:p0.html')!.resolve({ bytes: htmlWithColor('#888888') })
    await flushMicrotasks()

    expect(listener).not.toHaveBeenCalled()
    expect(readFile).toHaveBeenCalledTimes(callsAfterDispose)
  })

  it('handles React StrictMode dispose/remount, shared files, file path changes, sheet switches, and transient read failures', async () => {
    const pages = makePages(70)
    // Make p65 share p0's file to verify deduplication across distinct frame ids.
    pages[65] = { id: 'p65', file: 'p0.html' }

    const pending = new Map<string, Deferred<{ bytes: Uint8Array }>>()
    const readFile = vi.fn<FrameParamsFileReader>(({ path }) => {
      const d = deferred<{ bytes: Uint8Array }>()
      pending.set(`${path}#${readFile.mock.calls.length}`, d)
      return d.promise
    })

    const loader = createFrameParamsLoader({ readFile })
    const controller = createFrameParamsController({
      loader,
      preloadLimit: 2,
      preloadConcurrency: 2,
    })

    // Simulate StrictMode mount -> dispose -> remount while reads are in flight.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    const callsAfterFirstMount = readFile.mock.calls.length
    controller.dispose()
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    // Remount reuses the in-flight cached promises with zero duplicate RPCs.
    expect(readFile).toHaveBeenCalledTimes(callsAfterFirstMount)

    // Fail p64 transiently on first attempt.
    for (const [key, d] of [...pending.entries()]) {
      if (key.startsWith('p64.html#')) {
        d.reject(new Error('host temporarily offline'))
        pending.delete(key)
      } else if (key.startsWith('p0.html#')) {
        d.resolve({ bytes: htmlWithColor('#010203') })
        pending.delete(key)
      } else {
        d.resolve({ bytes: htmlWithoutParams() })
        pending.delete(key)
      }
    }
    await flushMicrotasks()

    expect(controller.getSnapshot().params.has('p64')).toBe(false)
    expect(loader.cache.has(frameParamsCacheKey('art-1', 1, 'p64.html'))).toBe(false)
    expect(controller.getSnapshot().params.get('p0')![0]!.value).toBe('#010203')

    // Selecting p65 (sharing p0.html) reuses the cached promise with zero extra reads.
    const callsBeforeShared = readFile.mock.calls.length
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p65' })
    await flushMicrotasks()
    expect(readFile).toHaveBeenCalledTimes(callsBeforeShared)
    expect(controller.getSnapshot().params.get('p65')![0]!.value).toBe('#010203')

    // Re-selecting p64 retries cleanly after the earlier transient failure and succeeds.
    controller.update({ artifactId: 'art-1', version: 1, pages, priorityId: 'p64' })
    expect(readFile).toHaveBeenCalledTimes(callsBeforeShared + 1)
    for (const [key, d] of [...pending.entries()]) {
      d.resolve({ bytes: htmlWithColor('#646464') })
      pending.delete(key)
    }
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#646464')

    // Updating p64's file path on the same version reloads the new file.
    const updatedPages = pages.map((p) => (p.id === 'p64' ? { ...p, file: 'p64-v2.html' } : p))
    controller.update({ artifactId: 'art-1', version: 1, pages: updatedPages, priorityId: 'p64' })
    for (const [key, d] of [...pending.entries()]) {
      expect(key.startsWith('p64-v2.html#')).toBe(true)
      d.resolve({ bytes: htmlWithColor('#777777') })
      pending.delete(key)
    }
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('p64')![0]!.value).toBe('#777777')

    // Switching to another canvas sheet on the same version drops old sheet params cleanly.
    const sheet2Pages = makePages(70, 's2-')
    controller.update({ artifactId: 'art-1', version: 1, pages: sheet2Pages, priorityId: 's2-65' })
    expect(controller.getSnapshot().params.has('p0')).toBe(false)
    expect(controller.getSnapshot().params.has('p64')).toBe(false)
    for (const [key, d] of [...pending.entries()]) {
      d.resolve({
        bytes: key.startsWith('s2-65.html#') ? htmlWithColor('#abcdef') : htmlWithoutParams(),
      })
      pending.delete(key)
    }
    await flushMicrotasks()
    expect(controller.getSnapshot().params.get('s2-65')![0]!.value).toBe('#abcdef')

    controller.dispose()
  })
})
