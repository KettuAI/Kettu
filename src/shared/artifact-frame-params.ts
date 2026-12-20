// Bounded preloading, active-frame on-demand loading, pinned LRU caching, and stale-read guards
// for canvas frame `data-kettu-params` declarations.

import { paramsRange, parseParams, type PageParam } from './artifact-params'

/** Maximum number of leading frames preloaded automatically for a canvas sheet. */
export const FRAME_PARAMS_PRELOAD_LIMIT = 60

/** Maximum concurrent host reads issued by background batch preloading. */
export const FRAME_PARAMS_PRELOAD_CONCURRENCY = 6

/** Default capacity of the shared LRU cache across canvas frames and versions. */
export const FRAME_PARAMS_CACHE_MAX = 256

const textDecoder = new TextDecoder()
const EMPTY_PARAMS: ReadonlyMap<string, PageParam[]> = new Map()
const EMPTY_SNAPSHOT: FrameParamsSnapshot = { artifactId: null, params: EMPTY_PARAMS }

export interface FrameParamsPage {
  readonly id: string
  readonly file: string
}

export interface FrameParamsRequest {
  readonly artifactId: string
  readonly version: number | null
  readonly pages: readonly FrameParamsPage[]
  readonly priorityId: string | null
}

export interface FrameParamsSnapshot {
  readonly artifactId: string | null
  readonly params: ReadonlyMap<string, PageParam[]>
}

export interface FrameParamsReadResult {
  readonly ok: boolean
  readonly params: PageParam[]
}

export type FrameParamsFileReader = (input: {
  id: string
  version: number
  path: string
}) => Promise<{ bytes: ArrayBuffer | Uint8Array }>

export interface FrameParamsCache {
  readonly size: number
  readonly maxSize: number
  has(key: string): boolean
  get(key: string): Promise<FrameParamsReadResult> | undefined
  peek(key: string): Promise<FrameParamsReadResult> | undefined
  set(key: string, value: Promise<FrameParamsReadResult>): void
  delete(key: string): boolean
  pin(key: string): void
  unpin(key: string): void
  isPinned(key: string): boolean
  clear(): void
}

export interface FrameParamsLoader {
  readonly cache: FrameParamsCache
  readParams(artifactId: string, version: number, file: string): Promise<FrameParamsReadResult>
  paramsOf(artifactId: string, version: number, file: string): Promise<PageParam[]>
}

export interface FrameParamsController {
  update(request: FrameParamsRequest): void
  getSnapshot(): FrameParamsSnapshot
  subscribe(listener: () => void): () => void
  dispose(): void
}

/** Collision-free cache key for one artifact file at an immutable version. */
export function frameParamsCacheKey(artifactId: string, version: number, file: string): string {
  return JSON.stringify([artifactId, version, file])
}

/** Parses `data-kettu-params` declarations from raw HTML bytes. */
export function parseFrameParamsHtml(bytes: ArrayBuffer | Uint8Array): PageParam[] {
  const html = textDecoder.decode(bytes)
  const range = paramsRange(html)
  return range ? parseParams(html.slice(range.start, range.end)) : []
}

/**
 * Bounded LRU cache that supports ref-counted active-key pinning so background preloading never
 * immediately evicts the currently selected/focused frame.
 */
export function createFrameParamsCache(maxSize = FRAME_PARAMS_CACHE_MAX): FrameParamsCache {
  const limit = Math.max(1, Math.floor(maxSize))
  const entries = new Map<string, Promise<FrameParamsReadResult>>()
  const pins = new Map<string, number>()

  function evict(): void {
    while (entries.size > limit) {
      let victim: string | undefined
      for (const candidate of entries.keys()) {
        if (!pins.has(candidate)) {
          victim = candidate
          break
        }
      }
      if (victim === undefined) break
      entries.delete(victim)
    }
  }

  return {
    get size() {
      return entries.size
    },
    get maxSize() {
      return limit
    },
    has: (key) => entries.has(key),
    get: (key) => {
      const value = entries.get(key)
      if (value !== undefined) {
        entries.delete(key)
        entries.set(key, value)
      }
      return value
    },
    peek: (key) => entries.get(key),
    set: (key, value) => {
      if (entries.has(key)) entries.delete(key)
      entries.set(key, value)
      evict()
    },
    delete: (key) => entries.delete(key),
    pin: (key) => {
      pins.set(key, (pins.get(key) ?? 0) + 1)
      const existing = entries.get(key)
      if (existing !== undefined) {
        entries.delete(key)
        entries.set(key, existing)
      }
    },
    unpin: (key) => {
      const count = pins.get(key)
      if (count === undefined) return
      if (count <= 1) {
        pins.delete(key)
        const existing = entries.get(key)
        if (existing !== undefined) {
          // Leaving an active frame keeps it warm as MRU unless every slot is already pinned.
          entries.delete(key)
          entries.set(key, existing)
        }
      } else {
        pins.set(key, count - 1)
      }
      evict()
    },
    isPinned: (key) => pins.has(key),
    clear: () => {
      entries.clear()
      pins.clear()
    },
  }
}

/**
 * Deduplicated reader for frame `data-kettu-params` backed by a bounded pinned LRU cache.
 * Failed host reads evict themselves so a subsequent retry can succeed instead of staying empty.
 */
export function createFrameParamsLoader(options: {
  readFile: FrameParamsFileReader
  cache?: FrameParamsCache
}): FrameParamsLoader {
  const { readFile } = options
  const cache = options.cache ?? createFrameParamsCache(FRAME_PARAMS_CACHE_MAX)

  function readParams(
    artifactId: string,
    version: number,
    file: string,
  ): Promise<FrameParamsReadResult> {
    const key = frameParamsCacheKey(artifactId, version, file)
    const cached = cache.get(key)
    if (cached) return cached

    let request: Promise<{ bytes: ArrayBuffer | Uint8Array }>
    try {
      request = readFile({ id: artifactId, version, path: file })
    } catch {
      return Promise.resolve({ ok: false, params: [] })
    }

    const pending: Promise<FrameParamsReadResult> = request
      .then(
        ({ bytes }): FrameParamsReadResult => ({
          ok: true,
          params: parseFrameParamsHtml(bytes),
        }),
        (): FrameParamsReadResult => ({ ok: false, params: [] }),
      )
      .then((result) => {
        if (!result.ok && cache.peek(key) === pending) {
          cache.delete(key)
        }
        return result
      })

    cache.set(key, pending)
    return pending
  }

  function paramsOf(artifactId: string, version: number, file: string): Promise<PageParam[]> {
    return readParams(artifactId, version, file).then((res) => res.params)
  }

  return { cache, readParams, paramsOf }
}

function mapsEqual(
  a: ReadonlyMap<string, PageParam[]>,
  b: ReadonlyMap<string, PageParam[]>,
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

/**
 * Coordinates bounded-cap, bounded-concurrency batch preloading with immediate priority on-demand
 * loading for the active selected/focused frame (including 61st+ frames), seamless version-bump
 * bridging, stale response rejection, and clean unmount disposal.
 */
export function createFrameParamsController(options: {
  loader: FrameParamsLoader
  preloadLimit?: number
  preloadConcurrency?: number
}): FrameParamsController {
  const { loader } = options
  const { cache } = loader
  const preloadLimit = Math.max(0, Math.floor(options.preloadLimit ?? FRAME_PARAMS_PRELOAD_LIMIT))
  const preloadConcurrency = Math.max(
    1,
    Math.floor(options.preloadConcurrency ?? FRAME_PARAMS_PRELOAD_CONCURRENCY),
  )

  let currentArtifactId: string | null = null
  let currentVersion: number | null = null
  let currentPages: readonly FrameParamsPage[] = []
  let currentPagesById = new Map<string, FrameParamsPage>()
  let currentPreloadIds = new Set<string>()
  let currentPriorityId: string | null = null

  let currentBatchKey: string | null = null
  let currentPriorityKey: string | null = null
  let batchGen = 0
  let priorityGen = 0
  let batchPending = false
  let priorityPendingId: string | null = null
  let pinnedKey: string | null = null

  // Successful reads for the active (currentArtifactId, currentVersion), keyed by page id.
  const loaded = new Map<string, { file: string; params: PageParam[] }>()

  // Previous version's displayed params for the same artifactId while the new version loads.
  let fallback: { artifactId: string; params: ReadonlyMap<string, PageParam[]> } | null = null
  // The active frame id kept across a version bump so Tweak does not unmount while reloading.
  let bridgedPriorityId: string | null = null

  let snapshot: FrameParamsSnapshot = EMPTY_SNAPSHOT
  const listeners = new Set<() => void>()

  function setPinnedKey(next: string | null): void {
    if (pinnedKey === next) return
    if (pinnedKey !== null) cache.unpin(pinnedKey)
    pinnedKey = next
    if (pinnedKey !== null) cache.pin(pinnedKey)
  }

  function maybeClearFallback(): void {
    if (!batchPending && priorityPendingId === null) {
      fallback = null
      bridgedPriorityId = null
    }
  }

  function commitSnapshot(next: FrameParamsSnapshot): void {
    if (snapshot.artifactId === next.artifactId && mapsEqual(snapshot.params, next.params)) {
      return
    }
    snapshot = next
    for (const listener of [...listeners]) listener()
  }

  function rebuildSnapshot(): void {
    if (currentArtifactId === null) {
      commitSnapshot(EMPTY_SNAPSHOT)
      return
    }
    if (currentVersion === null) {
      const nextParams = snapshot.artifactId === currentArtifactId ? snapshot.params : EMPTY_PARAMS
      commitSnapshot({ artifactId: currentArtifactId, params: nextParams })
      return
    }

    const next = new Map<string, PageParam[]>()
    const activeFallback =
      fallback !== null && fallback.artifactId === currentArtifactId ? fallback.params : null

    for (const page of currentPages) {
      const entry = loaded.get(page.id)
      if (entry && entry.file === page.file) {
        if (entry.params.length > 0) next.set(page.id, entry.params)
        continue
      }
      if (!activeFallback) continue
      const bridged =
        priorityPendingId === page.id
          ? bridgedPriorityId === page.id
          : batchPending && currentPreloadIds.has(page.id)
      if (bridged) {
        const prev = activeFallback.get(page.id)
        if (prev && prev.length > 0) next.set(page.id, prev)
      }
    }

    commitSnapshot({ artifactId: currentArtifactId, params: next })
  }

  async function runBatch(
    gen: number,
    reqArtifact: string,
    reqVersion: number,
    batchPages: readonly FrameParamsPage[],
  ): Promise<void> {
    const results: Array<{ page: FrameParamsPage; ok: boolean; params: PageParam[] } | undefined> =
      new Array(batchPages.length)
    let nextIndex = 0
    const workerCount = Math.min(preloadConcurrency, batchPages.length)

    const worker = async (): Promise<void> => {
      while (
        gen === batchGen &&
        currentArtifactId === reqArtifact &&
        currentVersion === reqVersion
      ) {
        const index = nextIndex++
        if (index >= batchPages.length) return
        const page = batchPages[index]!
        const res = await loader.readParams(reqArtifact, reqVersion, page.file)
        if (
          gen !== batchGen ||
          currentArtifactId !== reqArtifact ||
          currentVersion !== reqVersion
        ) {
          return
        }
        results[index] = { page, ok: res.ok, params: res.params }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    if (gen !== batchGen || currentArtifactId !== reqArtifact || currentVersion !== reqVersion) {
      return
    }

    for (const item of results) {
      if (!item || !item.ok) continue
      const livePage = currentPagesById.get(item.page.id)
      if (livePage && livePage.file === item.page.file) {
        loaded.set(item.page.id, { file: item.page.file, params: item.params })
      }
    }
    batchPending = false
    maybeClearFallback()
    rebuildSnapshot()
  }

  function update(request: FrameParamsRequest): void {
    const { artifactId, version, pages, priorityId } = request
    const artifactChanged = currentArtifactId !== artifactId
    const versionChanged = !artifactChanged && currentVersion !== version
    const prevPriorityId = currentPriorityId

    if (artifactChanged) {
      batchGen++
      priorityGen++
      currentBatchKey = null
      currentPriorityKey = null
      batchPending = false
      priorityPendingId = null
      loaded.clear()
      fallback = null
      bridgedPriorityId = null
      setPinnedKey(null)
    } else if (versionChanged) {
      batchGen++
      priorityGen++
      currentBatchKey = null
      currentPriorityKey = null
      batchPending = false
      priorityPendingId = null
      if (version !== null) {
        fallback =
          snapshot.artifactId === artifactId && snapshot.params.size > 0
            ? { artifactId, params: snapshot.params }
            : null
        bridgedPriorityId =
          fallback !== null && prevPriorityId !== null && prevPriorityId === priorityId
            ? priorityId
            : null
      } else {
        bridgedPriorityId = null
      }
      loaded.clear()
      setPinnedKey(null)
    }

    currentArtifactId = artifactId
    currentVersion = version
    currentPages = pages
    currentPriorityId = priorityId

    const nextPagesById = new Map<string, FrameParamsPage>()
    for (const page of pages) nextPagesById.set(page.id, page)
    currentPagesById = nextPagesById

    const preloadPages = pages.slice(0, preloadLimit)
    const nextPreloadIds = new Set<string>()
    for (const page of preloadPages) nextPreloadIds.add(page.id)
    currentPreloadIds = nextPreloadIds

    for (const [id, entry] of loaded) {
      const livePage = currentPagesById.get(id)
      if (!livePage || livePage.file !== entry.file) loaded.delete(id)
    }

    if (bridgedPriorityId !== null && bridgedPriorityId !== priorityId) {
      bridgedPriorityId = null
    }

    if (version === null) {
      setPinnedKey(null)
      rebuildSnapshot()
      return
    }

    // Prioritize and pin the active selected/focused frame before starting background preloading
    // so it loads immediately regardless of index and is never evicted by batch writes.
    const priorityPage = priorityId !== null ? (currentPagesById.get(priorityId) ?? null) : null
    if (priorityPage === null) {
      setPinnedKey(null)
      if (currentPriorityKey !== null || priorityPendingId !== null) {
        priorityGen++
        currentPriorityKey = null
        priorityPendingId = null
      }
      bridgedPriorityId = null
    } else {
      const pinKey = frameParamsCacheKey(artifactId, version, priorityPage.file)
      const existing = loaded.get(priorityPage.id)
      if (existing && existing.file === priorityPage.file) {
        if (!cache.has(pinKey)) {
          cache.set(pinKey, Promise.resolve({ ok: true, params: existing.params }))
        }
        setPinnedKey(pinKey)
        if (currentPriorityKey !== null || priorityPendingId !== null) {
          priorityGen++
          currentPriorityKey = null
          priorityPendingId = null
        }
        if (bridgedPriorityId === priorityPage.id) bridgedPriorityId = null
      } else {
        setPinnedKey(pinKey)
        const nextPriorityKey = JSON.stringify([
          artifactId,
          version,
          priorityPage.id,
          priorityPage.file,
        ])
        if (currentPriorityKey !== nextPriorityKey) {
          const gen = ++priorityGen
          currentPriorityKey = nextPriorityKey
          priorityPendingId = priorityPage.id
          const reqArtifact = artifactId
          const reqVersion = version
          const reqPage = priorityPage
          void loader.readParams(reqArtifact, reqVersion, reqPage.file).then((res) => {
            if (
              gen !== priorityGen ||
              currentArtifactId !== reqArtifact ||
              currentVersion !== reqVersion
            ) {
              return
            }
            const livePage = currentPagesById.get(reqPage.id)
            if (!livePage || livePage.file !== reqPage.file) return
            priorityPendingId = null
            if (bridgedPriorityId === reqPage.id) bridgedPriorityId = null
            if (res.ok) {
              loaded.set(reqPage.id, { file: reqPage.file, params: res.params })
            }
            maybeClearFallback()
            rebuildSnapshot()
          })
        }
      }
    }

    const nextBatchKey = JSON.stringify([
      artifactId,
      version,
      preloadPages.map((p) => [p.id, p.file]),
    ])
    if (currentBatchKey !== nextBatchKey) {
      const gen = ++batchGen
      currentBatchKey = nextBatchKey
      const missingBatch = preloadPages.filter((p) => loaded.get(p.id)?.file !== p.file)
      if (missingBatch.length === 0) {
        batchPending = false
      } else {
        batchPending = true
        void runBatch(gen, artifactId, version, missingBatch)
      }
    }

    maybeClearFallback()
    rebuildSnapshot()
  }

  function dispose(): void {
    batchGen++
    priorityGen++
    currentBatchKey = null
    currentPriorityKey = null
    batchPending = false
    priorityPendingId = null
    setPinnedKey(null)
  }

  return {
    update,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose,
  }
}
