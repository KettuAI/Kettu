import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MediaGrant, MediaOpenResult } from '@shared/media'
import type { ThreadEntry, ToolEntry } from '@shared/thread'

interface HookEffectSlot {
  deps: readonly unknown[] | undefined
  create: () => void | (() => void)
  cleanup?: (() => void) | void
}

interface HookInstance {
  cursor: number
  states: unknown[]
  effects: (HookEffectSlot | undefined)[]
  pendingEffects: number[]
  mounted: boolean
  renderFn: () => unknown
  lastResult: unknown
}

let activeHook: HookInstance | null = null

function hookDepsChanged(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
  return false
}

function flushHookEffects(inst: HookInstance): void {
  const queue = inst.pendingEffects.splice(0)
  for (const idx of queue) {
    const slot = inst.effects[idx]
    if (!slot) continue
    if (typeof slot.cleanup === 'function') slot.cleanup()
    slot.cleanup = slot.create()
  }
}

function runHookRender<T>(inst: HookInstance): T {
  inst.cursor = 0
  const prev = activeHook
  activeHook = inst
  try {
    inst.lastResult = inst.renderFn()
  } finally {
    activeHook = prev
  }
  flushHookEffects(inst)
  return inst.lastResult as T
}

function mountHook<T>(renderFn: () => T) {
  const inst: HookInstance = {
    cursor: 0,
    states: [],
    effects: [],
    pendingEffects: [],
    mounted: true,
    renderFn,
    lastResult: undefined,
  }
  runHookRender<T>(inst)
  return {
    get current(): T {
      return inst.lastResult as T
    },
    rerender(nextRender?: () => T): T {
      if (nextRender) inst.renderFn = nextRender
      return runHookRender<T>(inst)
    },
    unmount(): void {
      inst.mounted = false
      for (const slot of inst.effects) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      inst.effects.length = 0
    },
  }
}

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const inst = activeHook
      if (!inst) return actual.useState(initial)
      const idx = inst.cursor++
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      const setState = (next: T | ((prev: T) => T)): void => {
        if (!inst.mounted) return
        const prev = inst.states[idx] as T
        const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
        if (!Object.is(prev, value)) {
          inst.states[idx] = value
          runHookRender(inst)
        }
      }
      return [inst.states[idx] as T, setState] as const
    },
    useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
      const inst = activeHook
      if (!inst) {
        actual.useEffect(create, deps)
        return
      }
      const idx = inst.cursor++
      const prev = inst.effects[idx]
      if (!prev || hookDepsChanged(prev.deps, deps)) {
        inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
        inst.pendingEffects.push(idx)
      }
    },
  }
})

const hostMock = vi.fn()

vi.mock('@renderer/lib/host', () => ({
  host: (...args: unknown[]) => hostMock(...args),
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  multiHost: true,
  platform: 'darwin',
  hostPlatform: () => 'darwin',
  hasCaptionButtons: false,
  TITLE_ROW: 44,
  formatShortcut: (shortcut: string) => shortcut,
}))

import {
  clearMediaGrantCache,
  FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS,
  forgetSessionMedia,
  invalidateAllMedia,
  invalidateMediaForProject,
  invalidateMediaForSession,
  MAX_OPEN_MEDIA_CONCURRENCY,
  MAX_REVALIDATE_CONCURRENCY,
  openMedia,
  peekMedia,
  subscribeMedia,
} from '@renderer/features/session/media/grants'
import { markdownFiles, viewerProbeOrder } from '@renderer/features/session/media/viewer-items'
import {
  drawnTiles,
  entryPictures,
  MAX_THUMB_CANDIDATES,
  MAX_THUMBS,
  rememberGoneThumb,
  selectRowThumbs,
  trailingPictures,
  type RowPicture,
} from '@renderer/features/session/entries/row-pictures'
import {
  runSnapshotCacheKey,
  selectCachedRunSnapshot,
} from '@renderer/features/session/entries/run-group-model'
import {
  createMediaFileState,
  reduceMediaFileState,
} from '@renderer/features/session/media/use-media-file'
import {
  createStableVideoSource,
  reconcileStableVideoSource,
} from '@renderer/features/session/media/local-video-source'
import {
  acquireStoredImage,
  resetStoredImageCacheForTest,
  useStoredImage,
} from '@renderer/features/session/media/stored-image'

function makeAudioGrant(token: string, version = '3000:1:1:bad'): MediaGrant {
  return {
    url: `kettu-media://${token}/t.wav?v=1`,
    kind: 'audio',
    mimeType: 'audio/wav',
    size: 3000,
    mtimeMs: 1,
    version,
  }
}

describe('media grants cache', () => {
  afterEach(() => {
    clearMediaGrantCache()
    hostMock.mockReset()
    vi.useRealTimers()
  })

  it('同失效版本内复用 not_found/forbidden 否定结果，失效后重新向后端核验', async () => {
    let calls = 0
    hostMock.mockImplementation(async (method: string) => {
      if (method === 'media.open') {
        calls++
        return calls === 1
          ? { kind: 'not_found' }
          : {
              kind: 'granted',
              grant: {
                url: 'kettu-media://tok-found/missing.png?m=1',
                kind: 'image',
                mimeType: 'image/png',
                size: 100,
                mtimeMs: 1,
                version: '100:1:1:abc',
              },
            }
      }
      return undefined
    })

    expect(await openMedia('/p', '/tmp/missing.png', 's-neg')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // 同一失效版本内再次请求直接命中缓存，不穿透后端
    expect(await openMedia('/p', '/tmp/missing.png', 's-neg')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // 会话媒体失效后重新向后端请求
    invalidateMediaForSession('s-neg')
    const after = await openMedia('/p', '/tmp/missing.png', 's-neg')
    expect(after.kind).toBe('granted')
    expect(calls).toBe(2)
  })

  it('解码持续失败时经 fresh 重申广播不清空 renewed，最多重申 1 次即进入 unsupported 终态', async () => {
    let openCalls = 0
    hostMock.mockImplementation(async (method: string): Promise<MediaOpenResult | undefined> => {
      if (method !== 'media.open') return undefined
      openCalls++
      return { kind: 'granted', grant: makeAudioGrant(`tok${openCalls}`) }
    })

    const initial = await openMedia('/p', 't.wav', 's-wav')
    expect(initial.kind).toBe('granted')
    if (initial.kind !== 'granted') return

    let state = createMediaFileState({ kind: 'granted', grant: initial.grant })
    const unsubscribe = subscribeMedia('/p', 't.wav', 's-wav', (result, { forced }) => {
      state = reduceMediaFileState(state, {
        type: 'subscribed',
        result,
        forced,
        path: 't.wav',
        origin: 'text',
      })
    })

    try {
      // 首次解码失败：置 renewed=true 并触发 1 次 fresh 重申
      state = reduceMediaFileState(state, { type: 'failed', grant: initial.grant, message: null })
      expect(state.shown).toEqual({ kind: 'asking' })
      expect(state.asked).toBe(1)
      expect(state.renewed).toBe(true)

      // 同一旧 URL 重复触发错误回调时保持等待重申，不提前落终态
      const dup = reduceMediaFileState(state, {
        type: 'failed',
        grant: initial.grant,
        message: null,
      })
      expect(dup).toBe(state)

      // 发起 fresh=true 重申；grants.ts 会同步推送 forced: true 给订阅者
      const renewedResult = await openMedia('/p', 't.wav', 's-wav', true)
      expect(renewedResult.kind).toBe('granted')
      if (renewedResult.kind !== 'granted') return
      state = reduceMediaFileState(state, {
        type: 'ask_resolved',
        next: { kind: 'granted', grant: renewedResult.grant },
        fresh: true,
        asked: state.asked,
      })

      // 关键断言：收到自身重申导致的 forced 回调后，renewed 仍保持 true
      expect(state.shown).toEqual({ kind: 'granted', grant: renewedResult.grant })
      expect(state.renewed).toBe(true)

      // 重申后的新 token 再次解码失败：直接进入 unsupported 终态，不再递增 asked
      state = reduceMediaFileState(state, {
        type: 'failed',
        grant: renewedResult.grant,
        message: null,
      })
      expect(state.shown).toEqual({ kind: 'unsupported', grant: renewedResult.grant })
      expect(state.asked).toBe(1)
      expect(openCalls).toBe(2)
    } finally {
      unsubscribe()
    }
  })

  it('带错误信息的加载失败重申 1 次后稳定进入 failed 终态，且手动 retry 可重新发起申请', async () => {
    let openCalls = 0
    hostMock.mockImplementation(async (method: string): Promise<MediaOpenResult | undefined> => {
      if (method !== 'media.open') return undefined
      openCalls++
      return { kind: 'granted', grant: makeAudioGrant(`err${openCalls}`) }
    })

    const first = await openMedia('/p', 't.wav', 's-502')
    if (first.kind !== 'granted') throw new Error('expected granted')

    let state = createMediaFileState({ kind: 'granted', grant: first.grant })
    const unsubscribe = subscribeMedia('/p', 't.wav', 's-502', (result, { forced }) => {
      state = reduceMediaFileState(state, {
        type: 'subscribed',
        result,
        forced,
        path: 't.wav',
        origin: 'text',
      })
    })

    try {
      state = reduceMediaFileState(state, {
        type: 'failed',
        grant: first.grant,
        message: 'HTTP 502',
      })
      expect(state.asked).toBe(1)
      const second = await openMedia('/p', 't.wav', 's-502', true)
      if (second.kind !== 'granted') throw new Error('expected granted')
      state = reduceMediaFileState(state, {
        type: 'ask_resolved',
        next: { kind: 'granted', grant: second.grant },
        fresh: true,
        asked: state.asked,
      })

      state = reduceMediaFileState(state, {
        type: 'failed',
        grant: second.grant,
        message: 'HTTP 502',
      })
      expect(state.shown).toEqual({ kind: 'failed', message: 'HTTP 502' })
      expect(openCalls).toBe(2)

      // 用户手动点重试：重置 renewed 与终态并重新请求
      state = reduceMediaFileState(state, { type: 'retry' })
      expect(state.shown).toEqual({ kind: 'asking' })
      expect(state.renewed).toBe(false)
      expect(state.asked).toBe(2)
      const third = await openMedia('/p', 't.wav', 's-502', true)
      if (third.kind !== 'granted') throw new Error('expected granted')
      expect(state.shown).toEqual({ kind: 'granted', grant: third.grant })
      expect(openCalls).toBe(3)
    } finally {
      unsubscribe()
    }
  })

  it('同路径多实例中已落终态的实例不受同版本 forced 广播回拉，文件磁盘版本变更后自动恢复', async () => {
    vi.useFakeTimers()
    let openCalls = 0
    let currentVersion = '3000:1:1:v1'
    hostMock.mockImplementation(async (method: string): Promise<MediaOpenResult | undefined> => {
      if (method !== 'media.open') return undefined
      openCalls++
      return { kind: 'granted', grant: makeAudioGrant(`multi${openCalls}`, currentVersion) }
    })

    const initial = await openMedia('/p', 't.wav', 's-multi')
    if (initial.kind !== 'granted') throw new Error('expected granted')

    let instA = createMediaFileState({ kind: 'granted', grant: initial.grant })
    const unsubA = subscribeMedia('/p', 't.wav', 's-multi', (result, { forced }) => {
      instA = reduceMediaFileState(instA, {
        type: 'subscribed',
        result,
        forced,
        path: 't.wav',
        origin: 'text',
      })
    })

    try {
      // 实例 A 经一次重申后进入 unsupported 终态
      instA = reduceMediaFileState(instA, { type: 'failed', grant: initial.grant, message: null })
      const g2 = await openMedia('/p', 't.wav', 's-multi', true)
      if (g2.kind !== 'granted') throw new Error('expected granted')
      instA = reduceMediaFileState(instA, { type: 'failed', grant: g2.grant, message: null })
      expect(instA.shown).toEqual({ kind: 'unsupported', grant: g2.grant })

      // 同一路径其他实例发起 fresh=true（仍为旧磁盘版本 v1）：实例 A 保持终态不被拉回
      await openMedia('/p', 't.wav', 's-multi', true)
      expect(instA.shown).toEqual({ kind: 'unsupported', grant: g2.grant })

      // 磁盘文件被覆盖为新版本 v2，外部项目失效触发后台重校验：实例 A 恢复为 granted 且重置 renewed
      currentVersion = '4096:2:2:v2'
      invalidateMediaForProject('/p')
      await vi.advanceTimersByTimeAsync(150)
      expect(instA.shown.kind).toBe('granted')
      if (instA.shown.kind === 'granted') {
        expect(instA.shown.grant.version).toBe('4096:2:2:v2')
      }
      expect(instA.renewed).toBe(false)
    } finally {
      unsubA()
    }
  })

  it('等价路径写法共享 media.open Grant 缓存键、合并并发请求并保留原始请求路径', async () => {
    const requestedPaths: string[] = []
    let resolveFirst!: (result: MediaOpenResult) => void
    const firstPromise = new Promise<MediaOpenResult>((resolve) => {
      resolveFirst = resolve
    })
    hostMock.mockImplementation((method: string, params: { path: string }) => {
      if (method !== 'media.open') return Promise.resolve(undefined)
      requestedPaths.push(params.path)
      return firstPromise
    })

    const root = '/Users/dev/project'
    // 并发以 file:// URI、相对路径与 ./.. 写法请求同一文件：应合并为 1 次后端请求
    const p1 = openMedia(root, 'file:///Users/dev/project/%E5%9B%BE%201.png', 's-alias')
    const p2 = openMedia(root, '图 1.png', 's-alias')
    const p3 = openMedia(root, './sub/../图 1.png', 's-alias')

    expect(requestedPaths).toEqual(['file:///Users/dev/project/%E5%9B%BE%201.png'])

    const granted: MediaOpenResult = {
      kind: 'granted',
      grant: {
        url: 'kettu-media://tok-alias/pic.png?v=1',
        kind: 'image',
        mimeType: 'image/png',
        size: 512,
        mtimeMs: 1,
        version: '512:1:1:abc',
      },
    }
    resolveFirst(granted)

    expect(await p1).toEqual(granted)
    expect(await p2).toEqual(granted)
    expect(await p3).toEqual(granted)

    // 已缓存后，通过其他等价写法 peek 与 open 均直接命中缓存
    expect(peekMedia(root, 'file://localhost/Users/dev/project/图 1.png', 's-alias')).toEqual(
      granted,
    )
    expect(await openMedia(root, '/Users/dev/project/图 1.png', 's-alias')).toEqual(granted)
    expect(requestedPaths).toHaveLength(1)
  })

  it('Windows 大小写/反斜杠与远程 kettu-host 工作区下复用缓存键且跨别名共享订阅更新', async () => {
    vi.useFakeTimers()
    const requestedPaths: string[] = []
    let seq = 0
    hostMock.mockImplementation(async (method: string, params: { path: string }) => {
      if (method !== 'media.open') return undefined
      requestedPaths.push(params.path)
      seq++
      return {
        kind: 'granted',
        grant: {
          url: `kettu-media://tok-win-${seq}/hero.png?v=${seq}`,
          kind: 'image',
          mimeType: 'image/png',
          size: 100 + seq,
          mtimeMs: seq,
          version: `${100 + seq}:${seq}:${seq}:v${seq}`,
        },
      } satisfies MediaOpenResult
    })

    const winRoot = 'kettu-host:0123456789abcdef0123456789abcdef:C:\\Users\\Dev\\Project'
    const updatesA: string[] = []
    const updatesB: string[] = []

    const unsubA = subscribeMedia(
      winRoot,
      'file:///C:/Users/Dev/Project/assets/hero.png',
      's-win',
      (res) => {
        if (res.kind === 'granted') updatesA.push(res.grant.url)
      },
    )
    const unsubB = subscribeMedia(winRoot, 'Assets\\Hero.PNG', 's-win', (res) => {
      if (res.kind === 'granted') updatesB.push(res.grant.url)
    })

    try {
      const first = await openMedia(winRoot, 'Assets\\Hero.PNG', 's-win')
      expect(first.kind).toBe('granted')
      // 两个等价路径的订阅者都收到首次通知
      expect(updatesA).toHaveLength(1)
      expect(updatesB).toHaveLength(1)
      expect(requestedPaths).toEqual(['Assets\\Hero.PNG'])

      // 通过 file:// URI 读取直接命中同一份缓存
      const second = await openMedia(
        winRoot,
        'file://localhost/c%3A/users/dev/project/./sub/../assets/HERO.png',
        's-win',
      )
      expect(second).toEqual(first)
      expect(requestedPaths).toHaveLength(1)

      // 首个订阅者退订后，项目失效重校验改用剩余活跃订阅者 B 的原始路径发起请求
      unsubA()
      invalidateMediaForProject(winRoot)
      await vi.advanceTimersByTimeAsync(150)
      expect(requestedPaths).toEqual(['Assets\\Hero.PNG', 'Assets\\Hero.PNG'])
      expect(updatesA).toHaveLength(1)
      expect(updatesB).toHaveLength(2)
    } finally {
      unsubA()
      unsubB()
    }
  })

  it('keeps an already-granted video URL stable across external forced refreshes and superseded revalidations', async () => {
    vi.useFakeTimers()
    const makeVideoGrant = (token: string, version = '4500000:10:10:v1'): MediaGrant => ({
      url: `kettu-media://${token}/clip.mp4?v=10`,
      kind: 'video',
      mimeType: 'video/mp4',
      size: 4_500_000,
      mtimeMs: 10,
      version,
    })

    let resolveFirst!: (result: MediaOpenResult) => void
    let resolveSecond!: (result: MediaOpenResult) => void
    let call = 0
    hostMock.mockImplementation((method: string) => {
      if (method !== 'media.open') return Promise.resolve(undefined)
      call++
      if (call === 1) {
        return new Promise<MediaOpenResult>((resolve) => {
          resolveFirst = resolve
        })
      }
      if (call === 2) {
        return new Promise<MediaOpenResult>((resolve) => {
          resolveSecond = resolve
        })
      }
      return Promise.resolve({
        kind: 'granted',
        grant: makeVideoGrant(`forced${call}`),
      } satisfies MediaOpenResult)
    })

    const remoteRoot = 'kettu-host:0123456789abcdef0123456789abcdef:/srv/project'
    const notifications: MediaGrant[] = []
    let healthyState = createMediaFileState()
    const unsub = subscribeMedia(remoteRoot, 'clip.mp4', 's-video', (result, { forced }) => {
      if (result.kind === 'granted') notifications.push(result.grant)
      healthyState = reduceMediaFileState(healthyState, {
        type: 'subscribed',
        result,
        forced,
        path: 'clip.mp4',
        origin: 'text',
      })
    })

    try {
      // Initial remote request starts, then stream update invalidates session before it finishes.
      const firstPromise = openMedia(remoteRoot, 'clip.mp4', 's-video')
      invalidateMediaForSession('s-video')
      await vi.advanceTimersByTimeAsync(150)
      expect(call).toBe(2)

      // Request #1 resolves first and mounts the video preview.
      const g1 = makeVideoGrant('tok1')
      resolveFirst({ kind: 'granted', grant: g1 })
      const firstResult = await firstPromise
      expect(firstResult).toEqual({ kind: 'granted', grant: g1 })
      healthyState = reduceMediaFileState(healthyState, {
        type: 'ask_resolved',
        next: { kind: 'granted', grant: g1 },
        fresh: false,
        asked: 0,
      })

      // Request #2 resolves with a rotated token for the exact same file version:
      // grants cache must keep g1 and emit no redundant subscriber update.
      resolveSecond({ kind: 'granted', grant: makeVideoGrant('tok2') })
      await Promise.resolve()
      await Promise.resolve()
      expect(notifications).toHaveLength(0)
      expect(healthyState.shown).toEqual({ kind: 'granted', grant: g1 })

      // Even if another consumer triggers a forced refresh for the same unchanged file version,
      // the healthy video preview keeps its existing URL so <video> never reloads metadata.
      await openMedia(remoteRoot, 'clip.mp4', 's-video', true)
      expect(notifications).toHaveLength(1)
      expect(healthyState.shown).toEqual({ kind: 'granted', grant: g1 })

      // A genuine file update (new version) still updates the healthy preview.
      const gNew = makeVideoGrant('tok-new', '4600000:20:20:v2')
      healthyState = reduceMediaFileState(healthyState, {
        type: 'subscribed',
        result: { kind: 'granted', grant: gNew },
        forced: false,
        path: 'clip.mp4',
        origin: 'text',
      })
      expect(healthyState.shown).toEqual({ kind: 'granted', grant: gNew })
    } finally {
      unsub()
    }
  })

  it('reconciles stable video sources without changing src on token rotation for unchanged clips', () => {
    const g1: MediaGrant = {
      url: 'kettu-media://tok1/demo.mp4?v=1',
      kind: 'video',
      mimeType: 'video/mp4',
      size: 4_500_000,
      mtimeMs: 1,
      version: '4500000:1:1:abc',
    }
    const g1Rotated: MediaGrant = {
      ...g1,
      url: 'kettu-media://tok2/demo.mp4?v=1',
    }
    const g2Edited: MediaGrant = {
      ...g1,
      url: 'kettu-media://tok3/demo.mp4?v=2',
      mtimeMs: 2,
      version: '4500000:2:2:def',
    }

    const initial = createStableVideoSource({ kind: 'file', path: 'demo.mp4', grant: g1 })
    // Re-render with a fresh object wrapper and identical URL returns the same reference.
    expect(
      reconcileStableVideoSource(initial, { kind: 'file', path: 'demo.mp4', grant: { ...g1 } }),
    ).toBe(initial)
    // Token rotation on an unchanged file preserves the mounted URL and playback state.
    expect(
      reconcileStableVideoSource(initial, { kind: 'file', path: 'demo.mp4', grant: g1Rotated }),
    ).toBe(initial)
    // After the previous URL failed to load, adopting the rotated token is allowed.
    const recovered = reconcileStableVideoSource(
      initial,
      { kind: 'file', path: 'demo.mp4', grant: g1Rotated },
      initial.src,
    )
    expect(recovered.src).toBe(g1Rotated.url)
    // Genuine file modification updates the video source.
    const edited = reconcileStableVideoSource(initial, {
      kind: 'file',
      path: 'demo.mp4',
      grant: g2Edited,
    })
    expect(edited.src).toBe(g2Edited.url)

    // Carried video payloads keep their data URL stable across fresh object wrappers.
    const carried = createStableVideoSource({
      kind: 'carried',
      mimeType: 'video/mp4',
      data: 'AAAA',
      size: 3,
    })
    expect(
      reconcileStableVideoSource(carried, {
        kind: 'carried',
        mimeType: 'video/mp4',
        data: 'AAAA',
        size: 3,
      }),
    ).toBe(carried)
  })

  it('preserves settled negative results across unsubscribe/remount until invalidated (#6502)', async () => {
    let calls = 0
    hostMock.mockImplementation(async (method: string) => {
      if (method !== 'media.open') return undefined
      calls++
      return { kind: 'not_found' } satisfies MediaOpenResult
    })

    const unsub = subscribeMedia('/p', '/tmp/shot-1.png', 's-gone', () => {})
    expect(await openMedia('/p', '/tmp/shot-1.png', 's-gone')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // Unmounting the last subscriber must keep the settled negative cache entry.
    unsub()
    expect(peekMedia('/p', '/tmp/shot-1.png', 's-gone')).toEqual({ kind: 'not_found' })
    expect(await openMedia('/p', '/tmp/shot-1.png', 's-gone')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(1)

    // Invalidating the session clears the negative cache so future opens re-check disk.
    invalidateMediaForSession('s-gone')
    expect(peekMedia('/p', '/tmp/shot-1.png', 's-gone')).toBeNull()
    expect(await openMedia('/p', '/tmp/shot-1.png', 's-gone')).toEqual({ kind: 'not_found' })
    expect(calls).toBe(2)

    // Transport failures (never settled lastResult) are still evicted on unsubscribe.
    hostMock.mockRejectedValueOnce(new Error('offline'))
    const unsubErr = subscribeMedia('/p', '/tmp/offline.png', 's-gone', () => {})
    await expect(openMedia('/p', '/tmp/offline.png', 's-gone')).rejects.toThrow('offline')
    unsubErr()
    expect(peekMedia('/p', '/tmp/offline.png', 's-gone')).toBeNull()
  })

  it('bounds row thumbnail fallback probing and remembers gone keys across remounts (#6502)', () => {
    const pictures: RowPicture[] = Array.from({ length: 50 }, (_, index) => ({
      kind: 'file',
      key: `tool-${index}:file:/tmp/shot-${index}.png`,
      entryId: `tool-${index}`,
      path: `/tmp/shot-${index}.png`,
    }))

    // Initial render shows the last MAX_THUMBS pictures and counts the remaining 47.
    const initial = selectRowThumbs(pictures, 's-thumbs', '/proj')
    expect(initial.shown.map((p) => p.entryId)).toEqual(['tool-47', 'tool-48', 'tool-49'])
    expect(initial.more).toBe(47)

    // Marking the last 2 gone shifts within the trailing candidate window while keeping exact `more`.
    rememberGoneThumb('s-thumbs', '/proj', pictures[48]!.key)
    rememberGoneThumb('s-thumbs', '/proj', pictures[49]!.key)
    const afterTwoGone = selectRowThumbs(pictures, 's-thumbs', '/proj')
    expect(afterTwoGone.shown.map((p) => p.entryId)).toEqual(['tool-45', 'tool-46', 'tool-47'])
    expect(afterTwoGone.more).toBe(45)

    // Probing all MAX_THUMB_CANDIDATES trailing files terminates without cascading through the earlier 38.
    let probed = 2
    let step = afterTwoGone
    while (step.shown.length > 0) {
      for (const pic of step.shown) {
        rememberGoneThumb('s-thumbs', '/proj', pic.key)
        probed++
      }
      step = selectRowThumbs(pictures, 's-thumbs', '/proj')
    }
    expect(probed).toBe(MAX_THUMB_CANDIDATES)
    expect(step.shown).toEqual([])
    expect(step.more).toBe(0)

    // Simulated remount with empty component-local state still remembers all gone keys (0 probes).
    const afterRemount = selectRowThumbs(pictures, 's-thumbs', '/proj', new Set())
    expect(afterRemount.shown).toEqual([])
    expect(afterRemount.more).toBe(0)

    // Invalidating another session leaves s-thumbs intact; invalidating s-thumbs or project resets it.
    invalidateMediaForSession('other-session')
    expect(selectRowThumbs(pictures, 's-thumbs', '/proj').shown).toEqual([])

    invalidateMediaForProject('/proj')
    const afterInvalidate = selectRowThumbs(pictures, 's-thumbs', '/proj')
    expect(afterInvalidate.shown).toHaveLength(MAX_THUMBS)
    expect(afterInvalidate.more).toBe(47)

    rememberGoneThumb('s-thumbs', '/proj', pictures[49]!.key)
    invalidateAllMedia()
    expect(selectRowThumbs(pictures, 's-thumbs', '/proj').shown.at(-1)?.entryId).toBe('tool-49')
  })

  it('caches entryPictures per ToolEntry reference and caches RunSnapshot across remounts (#6502)', () => {
    const tool: ToolEntry = {
      kind: 'tool',
      id: 't-1',
      title: 'Run shell',
      toolKind: 'execute',
      status: 'completed',
      content: [],
      locations: [{ path: '/tmp/out-1.png' }],
      permission: null,
      permissionResult: null,
    }

    const firstPics = entryPictures(tool, '/proj-a')
    expect(firstPics).toHaveLength(1)
    expect(entryPictures(tool, '/proj-a')).toBe(firstPics)
    expect(entryPictures(tool, '/proj-b')).not.toBe(firstPics)

    const byId: Record<string, ThreadEntry> = { 't-1': tool }
    const entryIds = ['t-1']
    const key = runSnapshotCacheKey('s-snap', '/proj-a', false, entryIds)

    const firstSelection = selectCachedRunSnapshot({
      key,
      sessionId: 's-snap',
      projectPath: '/proj-a',
      entryIds,
      latest: false,
      byId,
    })

    // Simulated unmount + remount (`localPrev` undefined) with identical `byId` hits the O(1) cache.
    const remountSelection = selectCachedRunSnapshot({
      key,
      sessionId: 's-snap',
      projectPath: '/proj-a',
      entryIds: ['t-1'],
      latest: false,
      byId,
      localPrev: undefined,
    })
    expect(remountSelection).toBe(firstSelection)
    expect(remountSelection.snapshot).toBe(firstSelection.snapshot)

    // Unrelated update to `byId` keeps the same snapshot reference and refreshes cached `byId`.
    const updatedById: Record<string, ThreadEntry> = { ...byId }
    const unchangedSelection = selectCachedRunSnapshot({
      key,
      sessionId: 's-snap',
      projectPath: '/proj-a',
      entryIds: ['t-1'],
      latest: false,
      byId: updatedById,
      localPrev: undefined,
    })
    expect(unchangedSelection.snapshot).toBe(firstSelection.snapshot)

    // Forgetting the session drops its cached run snapshot.
    forgetSessionMedia('s-snap')
    const afterForget = selectCachedRunSnapshot({
      key,
      sessionId: 's-snap',
      projectPath: '/proj-a',
      entryIds: ['t-1'],
      latest: false,
      byId: updatedById,
      localPrev: undefined,
    })
    expect(afterForget).not.toBe(unchangedSelection)
  })

  it('uses a compact structural runSnapshotCacheKey without collisions and scans trailingPictures backwards (#6358)', () => {
    // 5,000 IDs must not allocate a ~50 KB joined string key.
    const hugeIds = Array.from({ length: 5_000 }, (_, i) => `tool-entry-${i}`)
    const hugeKey = runSnapshotCacheKey('s-huge', '/proj-a', false, hugeIds)
    expect(hugeKey.length).toBeLessThan(256)

    // Two runs sharing (length, first, mid, last) but differing at index 1 must NOT collide.
    const makeTool = (id: string, title: string, path?: string): ToolEntry => ({
      kind: 'tool',
      id,
      title,
      toolKind: title === 'generate image' ? 'other' : 'execute',
      status: 'completed',
      content: [],
      locations: path ? [{ path }] : [],
      permission: null,
      permissionResult: null,
    })
    const byId: Record<string, ThreadEntry> = {
      't-0': makeTool('t-0', 'Step 0'),
      't-a': makeTool('t-a', 'Step A'),
      't-b': makeTool('t-b', 'Step B'),
      't-2': makeTool('t-2', 'Step 2'),
      't-3': makeTool('t-3', 'Step 3'),
      't-4': makeTool('t-4', 'Step 4'),
    }
    const idsA = ['t-0', 't-a', 't-2', 't-3', 't-4']
    const idsB = ['t-0', 't-b', 't-2', 't-3', 't-4']
    const keyA = runSnapshotCacheKey('s-col', '/proj-a', false, idsA)
    const keyB = runSnapshotCacheKey('s-col', '/proj-a', false, idsB)
    expect(keyA).toBe(keyB)

    const selA = selectCachedRunSnapshot({
      key: keyA,
      sessionId: 's-col',
      projectPath: '/proj-a',
      entryIds: idsA,
      latest: false,
      byId,
    })
    const selB = selectCachedRunSnapshot({
      key: keyB,
      sessionId: 's-col',
      projectPath: '/proj-a',
      entryIds: idsB,
      latest: false,
      byId,
    })
    expect(selA.snapshot.items[1]?.id).toBe('t-a')
    expect(selB.snapshot.items[1]?.id).toBe('t-b')
    expect(selB).not.toBe(selA)

    // trailingPictures scans backwards, stops extracting ordinary tool media after
    // MAX_THUMB_CANDIDATES trailing pictures and preserves thread order; the pictures tools made
    // are drawnTiles' instead, wherever in the run they are.
    let earlierLocationsRead = 0
    const earlyOrdinary: ToolEntry = {
      kind: 'tool',
      id: 'early-ordinary',
      title: 'Run shell',
      toolKind: 'execute',
      status: 'completed',
      content: [{ type: 'markdown', markdown: 'ok' }],
      get locations() {
        earlierLocationsRead++
        return [{ path: '/tmp/early.png' }]
      },
      permission: null,
      permissionResult: null,
    }
    const earlyGenerated = makeTool('early-gen', 'generate image', '/tmp/generated-0.png')
    const trailingOrdinary = Array.from({ length: MAX_THUMB_CANDIDATES + 5 }, (_, i) =>
      makeTool(`ord-${i}`, 'Screenshot', `/tmp/shot-${i}.png`),
    )
    const lateGenerated = makeTool('late-gen', 'generate image', '/tmp/generated-1.png')

    const steps = [earlyOrdinary, earlyGenerated, ...trailingOrdinary, lateGenerated]
    const pictures = trailingPictures(steps, '/proj-a')

    expect(earlierLocationsRead).toBe(0)
    expect(pictures).toHaveLength(MAX_THUMB_CANDIDATES)
    expect(pictures[0]?.entryId).toBe('ord-5')
    expect(pictures.at(-1)?.entryId).toBe(`ord-${MAX_THUMB_CANDIDATES + 4}`)
    expect(
      drawnTiles([earlyGenerated, lateGenerated], '/proj-a').map((tile) => tile.entryId),
    ).toEqual(['early-gen', 'late-gen'])
  })

  it('throttles focus-triggered invalidateAllMedia within cooldown while keeping explicit invalidation immediate (#7136)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)

    let seq = 0
    const calls: string[] = []
    hostMock.mockImplementation(async (method: string, params: { path: string }) => {
      if (method !== 'media.open') return undefined
      calls.push(params.path)
      seq++
      return {
        kind: 'granted',
        grant: {
          url: `kettu-media://tok-${seq}/${params.path}?v=${seq}`,
          kind: 'image',
          mimeType: 'image/png',
          size: 100 + seq,
          mtimeMs: seq,
          version: `${100 + seq}:${seq}:${seq}:h${seq}`,
        },
      } satisfies MediaOpenResult
    })

    const unsub = subscribeMedia('/p', 'shot.png', 's-focus', () => {})
    try {
      await openMedia('/p', 'shot.png', 's-focus')
      expect(calls).toEqual(['shot.png'])

      // Brief blur -> focus right after settling skips redundant full revalidation.
      await vi.advanceTimersByTimeAsync(300)
      expect(invalidateAllMedia({ minIntervalMs: FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS })).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
      expect(calls).toHaveLength(1)

      // After the cooldown elapses, focus revalidation runs.
      await vi.advanceTimersByTimeAsync(FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS)
      expect(invalidateAllMedia({ minIntervalMs: FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS })).toBe(true)
      await vi.advanceTimersByTimeAsync(150)
      expect(calls).toHaveLength(2)

      // Another brief switch within the cooldown is skipped again.
      await vi.advanceTimersByTimeAsync(1_000)
      expect(invalidateAllMedia({ minIntervalMs: FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS })).toBe(false)
      await vi.advanceTimersByTimeAsync(150)
      expect(calls).toHaveLength(2)

      // Explicit/manual invalidateAllMedia (e.g. host reconnect) ignores the focus cooldown.
      expect(invalidateAllMedia()).toBe(true)
      await vi.advanceTimersByTimeAsync(150)
      expect(calls).toHaveLength(3)
    } finally {
      unsub()
    }
  })

  it('caps flushRevalidations concurrency, deduplicates queued keys, and cancels on unmount or session forget (#7136)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(200_000)

    const waiters = new Map<string, Array<(result: MediaOpenResult) => void>>()
    let inFlight = 0
    let maxInFlight = 0
    let totalCalls = 0
    let seq = 0

    hostMock.mockImplementation((method: string, params: { path: string }) => {
      if (method !== 'media.open') return Promise.resolve(undefined)
      totalCalls++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<MediaOpenResult>((resolve) => {
        const list = waiters.get(params.path) ?? []
        list.push((result) => {
          inFlight--
          resolve(result)
        })
        waiters.set(params.path, list)
      })
    })

    const settle = (file: string): void => {
      const resolve = waiters.get(file)?.shift()
      if (!resolve) throw new Error(`no pending media.open for ${file}`)
      seq++
      resolve({
        kind: 'granted',
        grant: {
          url: `kettu-media://tok-${seq}/${file}?v=${seq}`,
          kind: 'image',
          mimeType: 'image/png',
          size: 100 + seq,
          mtimeMs: seq,
          version: `${100 + seq}:${seq}:${seq}:v${seq}`,
        },
      })
    }

    const totalTargets = MAX_REVALIDATE_CONCURRENCY * 3
    const unsubs = Array.from({ length: totalTargets }, (_, i) =>
      subscribeMedia('/p', `img-${i}.png`, 's-batch', () => {}),
    )
    const unsubOther = subscribeMedia('/p', 'other.png', 's-other', () => {})

    try {
      // Trigger two back-to-back invalidations; debounce + queue must deduplicate them.
      invalidateAllMedia()
      invalidateAllMedia()
      await vi.advanceTimersByTimeAsync(150)

      // Only MAX_REVALIDATE_CONCURRENCY requests run at once instead of firing all 13 simultaneously.
      expect(inFlight).toBe(MAX_REVALIDATE_CONCURRENCY)
      expect(maxInFlight).toBe(MAX_REVALIDATE_CONCURRENCY)
      expect(totalCalls).toBe(MAX_REVALIDATE_CONCURRENCY)

      // Unsubscribe several queued targets and forget the other session before they start.
      for (let i = MAX_REVALIDATE_CONCURRENCY + 2; i < totalTargets; i++) {
        unsubs[i]!()
      }
      forgetSessionMedia('s-other')

      // Drain remaining active + queued targets one by one and confirm concurrency never exceeds the cap.
      const started = () => [...waiters.entries()].filter(([, list]) => list.length > 0)
      while (started().length > 0) {
        const [file] = started()[0]!
        settle(file)
        await Promise.resolve()
        await Promise.resolve()
        expect(maxInFlight).toBe(MAX_REVALIDATE_CONCURRENCY)
      }

      // Only the initial batch plus the 2 targets that stayed subscribed ran; unsubscribed and
      // forgotten targets never hit the host.
      expect(totalCalls).toBe(MAX_REVALIDATE_CONCURRENCY + 2)
      expect(waiters.has('other.png')).toBe(false)
      expect(waiters.has(`img-${totalTargets - 1}.png`)).toBe(false)

      // Clearing cache while a batch is in flight drops queued work cleanly without post-reset leaks.
      invalidateAllMedia()
      await vi.advanceTimersByTimeAsync(150)
      expect(inFlight).toBe(MAX_REVALIDATE_CONCURRENCY)
      const callsBeforeClear = totalCalls
      clearMediaGrantCache()
      for (const [file, list] of [...waiters.entries()]) {
        while (list.length > 0) {
          settle(file)
          await Promise.resolve()
        }
      }
      await Promise.resolve()
      expect(totalCalls).toBe(callsBeforeClear)
    } finally {
      for (const unsub of unsubs) unsub()
      unsubOther()
    }
  })

  it('caps concurrent openMedia RPCs and lets high-priority requests preempt or promote queued work (#7913)', async () => {
    const startedOrder: string[] = []
    const waiters = new Map<string, (result: MediaOpenResult) => void>()
    let inFlight = 0
    let maxInFlight = 0

    hostMock.mockImplementation((method: string, params: { path: string }) => {
      if (method !== 'media.open') return Promise.resolve(undefined)
      startedOrder.push(params.path)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise<MediaOpenResult>((resolve) => {
        waiters.set(params.path, (result) => {
          inFlight--
          resolve(result)
        })
      })
    })

    const settle = (file: string): void => {
      const resolve = waiters.get(file)
      if (!resolve) throw new Error(`no pending media.open for ${file}`)
      waiters.delete(file)
      resolve({
        kind: 'granted',
        grant: {
          url: `kettu-media://tok/${file}?v=1`,
          kind: 'image',
          mimeType: 'image/png',
          size: 128,
          mtimeMs: 1,
          version: `128:1:1:${file}`,
        },
      })
    }

    const total = MAX_OPEN_MEDIA_CONCURRENCY + 4
    const pending = Array.from({ length: total }, (_, i) => openMedia('/p', `bg-${i}.png`, 's-q'))

    // Only MAX_OPEN_MEDIA_CONCURRENCY calls start immediately; the rest stay queued.
    expect(inFlight).toBe(MAX_OPEN_MEDIA_CONCURRENCY)
    expect(maxInFlight).toBe(MAX_OPEN_MEDIA_CONCURRENCY)
    expect(startedOrder).toHaveLength(MAX_OPEN_MEDIA_CONCURRENCY)

    // Promote an already-queued normal item by requesting it with high priority, and add a new
    // high-priority viewer open behind it.
    const promoted = openMedia('/p', `bg-${total - 1}.png`, 's-q', {
      revalidate: true,
      priority: 'high',
    })
    const clicked = openMedia('/p', 'clicked.png', 's-q', { revalidate: true, priority: 'high' })
    expect(promoted).toBe(pending[total - 1])

    // Completing two slots must dispatch the promoted item and the clicked item ahead of bg-4/bg-5.
    settle('bg-0.png')
    await Promise.resolve()
    expect(startedOrder.at(-1)).toBe(`bg-${total - 1}.png`)

    settle('bg-1.png')
    await Promise.resolve()
    expect(startedOrder.at(-1)).toBe('clicked.png')

    while (waiters.size > 0) {
      const [file] = waiters.keys()
      settle(file!)
      await Promise.resolve()
    }

    const results = await Promise.all([...pending, clicked])
    expect(results.every((r) => r.kind === 'granted')).toBe(true)
    expect(maxInFlight).toBe(MAX_OPEN_MEDIA_CONCURRENCY)
  })

  it('orders viewer probes nearest-first around the opened item (#7913)', () => {
    const items = ['a', 'b', 'c', 'd', 'e', 'f'].map((key) => ({ key }))
    expect(viewerProbeOrder(items, 'c').map((item) => item.key)).toEqual([
      'c',
      'd',
      'b',
      'e',
      'a',
      'f',
    ])
    expect(viewerProbeOrder(items, 'f').map((item) => item.key)).toEqual([
      'f',
      'e',
      'd',
      'c',
      'b',
      'a',
    ])
    expect(viewerProbeOrder(items, 'a').map((item) => item.key)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ])
    expect(viewerProbeOrder(items, 'missing').map((item) => item.key)).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
    ])
  })
})

describe('stored image object URL cache', () => {
  afterEach(() => {
    resetStoredImageCacheForTest()
    hostMock.mockReset()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('keeps a retried image URL alive when another view unmounts after the initial read failed (#6666)', async () => {
    vi.useFakeTimers()
    let seq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:stored-${++seq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let calls = 0
    hostMock.mockImplementation((method: string) => {
      if (method !== 'sessions.blob') return Promise.resolve(undefined)
      calls++
      if (calls === 1) return Promise.reject(new Error('temporary read failure'))
      return Promise.resolve({ mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3, 4]) })
    })

    let attemptA = 0
    const viewA = mountHook(() => useStoredImage('s-retry', 'hash-retry', true, attemptA))
    const viewB = mountHook(() => useStoredImage('s-retry', 'hash-retry', true, 0))
    expect(calls).toBe(1)

    await Promise.resolve()
    await Promise.resolve()
    expect(viewA.current).toEqual({ state: 'failed', message: 'temporary read failure' })
    expect(viewB.current).toEqual({ state: 'failed', message: 'temporary read failure' })

    // View A retries and succeeds while View B still holds the failed acquisition.
    attemptA = 1
    viewA.rerender()
    expect(calls).toBe(2)

    await Promise.resolve()
    await Promise.resolve()
    expect(viewA.current).toEqual({ state: 'ready', url: 'blob:stored-1' })

    // Unmounting View B must not decrement the retried entry's reference count or revoke its URL.
    viewB.unmount()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(revokeSpy).not.toHaveBeenCalled()

    // Only after View A releases and the idle keep window elapses may the URL be revoked.
    viewA.unmount()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(revokeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(revokeSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:stored-1')
  })

  it('keeps lease release idempotent so repeated releases never drop another active consumer', async () => {
    vi.useFakeTimers()
    let seq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:idem-${++seq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    hostMock.mockResolvedValue({ mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) })

    const leaseA = acquireStoredImage('s-idem', 'hash-idem')
    const leaseB = acquireStoredImage('s-idem', 'hash-idem')
    expect(await leaseA.url).toBe('blob:idem-1')
    expect(await leaseB.url).toBe('blob:idem-1')

    // Releasing leaseA multiple times must decrement the reference count only once.
    leaseA.release()
    leaseA.release()
    leaseA.release()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(revokeSpy).not.toHaveBeenCalled()

    leaseB.release()
    leaseB.release()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(revokeSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:idem-1')
  })

  it('ignores stale in-flight reads after eviction so idle byte accounting and replacement entries stay intact', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { kettu: { client: 'web' } })
    let seq = 0
    const createSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:stale-${++seq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let resolveStale!: (value: { mimeType: string; bytes: Uint8Array }) => void
    const staleRead = new Promise<{ mimeType: string; bytes: Uint8Array }>((resolve) => {
      resolveStale = resolve
    })
    const twentyMiB = new Uint8Array(20 * 1024 * 1024)
    const tenMiB = new Uint8Array(10 * 1024 * 1024)

    let calls = 0
    hostMock.mockImplementation((method: string, params: { hash: string }) => {
      if (method !== 'sessions.blob') return Promise.resolve(undefined)
      calls++
      if (calls === 1) return staleRead
      if (params.hash === 'hash-race') {
        return Promise.resolve({ mimeType: 'image/png', bytes: twentyMiB })
      }
      return Promise.resolve({ mimeType: 'image/png', bytes: tenMiB })
    })

    // First read becomes idle and is dropped after the 15s web keep window while still in flight.
    const staleLease = acquireStoredImage('s-race', 'hash-race')
    staleLease.release()
    await vi.advanceTimersByTimeAsync(15_000)

    // A replacement entry for the same hash resolves and sits idle at 20 MiB (under 32 MiB cap).
    const freshLease = acquireStoredImage('s-race', 'hash-race')
    expect(await freshLease.url).toBe('blob:stale-1')
    freshLease.release()
    expect(revokeSpy).not.toHaveBeenCalled()

    // Resolving the stale first read with 20 MiB must not create an object URL, inflate idleBytes,
    // or trigger LRU eviction of the replacement entry.
    resolveStale({ mimeType: 'image/png', bytes: twentyMiB })
    await Promise.resolve()
    await Promise.resolve()
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).not.toHaveBeenCalled()

    // Adding a 10 MiB idle entry brings total idle bytes to 30 MiB (still under the 32 MiB cap).
    const otherLease = acquireStoredImage('s-race', 'hash-other')
    expect(await otherLease.url).toBe('blob:stale-2')
    otherLease.release()
    expect(revokeSpy).not.toHaveBeenCalled()

    // Adding another 10 MiB pushes total idle bytes to 40 MiB and evicts only the oldest entry.
    const pushLease = acquireStoredImage('s-race', 'hash-push')
    expect(await pushLease.url).toBe('blob:stale-3')
    pushLease.release()
    expect(revokeSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:stale-1')
  })

  it('clears the idle timer when a released in-flight read rejects and drops oversized idle reads cleanly', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('window', { kettu: { client: 'web' } })
    let seq = 0
    const createSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:edge-${++seq}`)
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let rejectFirst!: (reason: unknown) => void
    const firstRead = new Promise<{ mimeType: string; bytes: Uint8Array }>((_, reject) => {
      rejectFirst = reject
    })
    let resolveHuge!: (value: { mimeType: string; bytes: Uint8Array }) => void
    const hugeRead = new Promise<{ mimeType: string; bytes: Uint8Array }>((resolve) => {
      resolveHuge = resolve
    })

    let failHashCalls = 0
    hostMock.mockImplementation((method: string, params: { hash: string }) => {
      if (method !== 'sessions.blob') return Promise.resolve(undefined)
      if (params.hash === 'hash-fail-idle') {
        failHashCalls++
        if (failHashCalls === 1) return firstRead
        return Promise.resolve({ mimeType: 'image/png', bytes: new Uint8Array([9, 8, 7]) })
      }
      return hugeRead
    })

    // Released in-flight read rejects at t=5s, clearing its original t=15s idle timer.
    const failedLease = acquireStoredImage('s-edge', 'hash-fail-idle')
    failedLease.url.catch(() => {})
    failedLease.release()
    await vi.advanceTimersByTimeAsync(5_000)
    rejectFirst(new Error('network reset'))
    await Promise.resolve()
    await Promise.resolve()

    // Replacement entry created at t=6s and released has its own timer expiring at t=21s.
    await vi.advanceTimersByTimeAsync(1_000)
    const recoveredLease = acquireStoredImage('s-edge', 'hash-fail-idle')
    expect(await recoveredLease.url).toBe('blob:edge-1')
    recoveredLease.release()

    // Passing t=15s (the first entry's old timer deadline) must not touch the replacement entry.
    await vi.advanceTimersByTimeAsync(14_999)
    expect(revokeSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(revokeSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledWith('blob:edge-1')

    // An oversized blob (> 32 MiB web budget) resolving after release is evicted without leaking a URL.
    const hugeLease = acquireStoredImage('s-edge', 'hash-huge')
    hugeLease.release()
    resolveHuge({ mimeType: 'image/png', bytes: new Uint8Array(33 * 1024 * 1024) })
    await Promise.resolve()
    await Promise.resolve()
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(revokeSpy).toHaveBeenCalledTimes(1)
  })
})

describe('markdownFiles with ui gallery cards', () => {
  it('extracts local gallery images in order, deduplicates prose mentions, and skips URLs and nested fences', () => {
    const markdown = [
      'Before.',
      '',
      '```ui gallery',
      'title: Sidebar screenshots',
      '| File | Caption |',
      '|---|---|',
      '| /Users/me/scratch/sidebar-light.png | Light mode |',
      '| ![Dark](</Users/me/My Shots/sidebar (2).png>) | Dark mode |',
      '| https://example.com/remote.png | External link |',
      '| notes.md | Not an image |',
      '```',
      '',
      'Also mentions `/Users/me/scratch/sidebar-light.png` and `/Users/me/scratch/extra.png`.',
      '',
      '````markdown',
      '```ui gallery',
      '| File | Caption |',
      '|---|---|',
      '| /Users/me/scratch/nested-code.png | Should stay code |',
      '```',
      '````',
    ].join('\n')

    expect(markdownFiles(markdown, '/Users/me/project')).toEqual([
      { path: '/Users/me/scratch/sidebar-light.png', alt: 'Light mode' },
      { path: '/Users/me/My Shots/sidebar (2).png', alt: 'Dark mode' },
      { path: '/Users/me/scratch/extra.png', alt: '' },
    ])
  })
})
