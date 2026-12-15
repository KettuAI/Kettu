import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createArtifactTweakCoordinator,
  TWEAK_PARAMS_SAVE_MS,
  type ParamValues,
  type TweakSaveRequest,
} from './artifact-tweak-saver'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('artifact Tweak parameter flush lifecycle (#6203)', () => {
  it('coalesces rapid edits within the debounce window into one save', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const onWrote = vi.fn()
    const onDropUnsaved = vi.fn()

    const session = coordinator.open({
      artifactId: 'art-1',
      frameKey: 'params:p1',
      path: 'frames/p1.html',
      version: 1,
      save: async (input) => {
        calls.push(input)
        return { version: input.baseVersion + 1 }
      },
      onPending: vi.fn(),
      onWrote,
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved,
    })
    session.attach()

    session.change({ accent: '#ff0000' })
    await vi.advanceTimersByTimeAsync(500)
    expect(calls).toHaveLength(0)

    session.change({ radius: 12 })
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual([
      {
        id: 'art-1',
        baseVersion: 1,
        path: 'frames/p1.html',
        values: { accent: '#ff0000', radius: 12 },
      },
    ])
    expect(onWrote).toHaveBeenCalledWith(2, 1)
    expect(onDropUnsaved).toHaveBeenCalledTimes(1)
    session.dispose()
  })

  it('flushes pending debounced edits immediately on unmount (page switch / panel collapse / close)', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const onKeepUnsaved = vi.fn()
    const onDropUnsaved = vi.fn()

    const session = coordinator.open({
      artifactId: 'art-2',
      frameKey: 'params:home',
      path: 'frames/home.html',
      version: 3,
      save: async (input) => {
        calls.push(input)
        return { version: 4 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved,
      onDropUnsaved,
    })
    session.attach()

    session.change({ spacing: 24, dark: true })
    await vi.advanceTimersByTimeAsync(200)
    expect(calls).toHaveLength(0)

    // Unmount before the 1s debounce window elapses.
    session.dispose()
    // Flushed values are visible synchronously before microtasks resolve.
    expect(coordinator.inFlightValues('art-2', 'params:home')).toEqual({
      spacing: 24,
      dark: true,
    })

    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS * 2)
    expect(calls).toEqual([
      {
        id: 'art-2',
        baseVersion: 3,
        path: 'frames/home.html',
        values: { spacing: 24, dark: true },
      },
    ])
    expect(onKeepUnsaved).not.toHaveBeenCalled()
    expect(onDropUnsaved).toHaveBeenCalledTimes(1)
    expect(coordinator.inFlightValues('art-2', 'params:home')).toBeNull()
    expect(coordinator.committedValues('art-2', 'params:home', 4)).toEqual({
      spacing: 24,
      dark: true,
    })
    // Once a newer version supersedes the committed version, the committed overlay expires.
    expect(coordinator.committedValues('art-2', 'params:home', 5)).toEqual({})
  })

  it('flushes once on pagehide and keeps failed flushed edits in unsaved state after unmount', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const kept: Array<{ values: ParamValues; base: number; reason: unknown }> = []

    const session = coordinator.open({
      artifactId: 'art-3',
      frameKey: 'params:hero',
      path: 'frames/hero.html',
      version: 2,
      save: async (input) => {
        calls.push(input)
        throw new Error('offline')
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: (values, base, reason) => kept.push({ values, base, reason }),
      onDropUnsaved: vi.fn(),
    })
    session.attach()

    session.change({ title: 'Updated' })
    const p = session.flushIfScheduled()
    // Subsequent unmount must not double-send the already-flushed edit.
    session.dispose()
    await p

    expect(calls).toHaveLength(1)
    expect(kept).toHaveLength(1)
    expect(kept[0]!.values).toEqual({ title: 'Updated' })
    expect(kept[0]!.base).toBe(2)
  })

  it('does not auto-retry untouched resting kept drafts on unmount, but flushes on retry or new edit', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []

    const makeSession = () => {
      const s = coordinator.open({
        artifactId: 'art-4',
        frameKey: 'params:card',
        path: 'frames/card.html',
        version: 5,
        keptValues: { accent: '#123456' },
        keptBaseVersion: 4,
        save: async (input) => {
          calls.push(input)
          return { version: 6 }
        },
        onPending: vi.fn(),
        onWrote: vi.fn(),
        onFailed: vi.fn(),
        onKeepUnsaved: vi.fn(),
        onDropUnsaved: vi.fn(),
      })
      s.attach()
      return s
    }

    // Mounting a failed kept draft and unmounting untouched must not re-fire the request.
    const untouched = makeSession()
    untouched.dispose()
    await vi.runAllTimersAsync()
    expect(calls).toHaveLength(0)

    // Editing another param and unmounting flushes both the kept draft and the new param.
    const edited = makeSession()
    edited.change({ border: 2 })
    edited.dispose()
    await vi.runAllTimersAsync()
    expect(calls).toEqual([
      {
        id: 'art-4',
        baseVersion: 4,
        path: 'frames/card.html',
        values: { accent: '#123456', border: 2 },
      },
    ])

    // Explicit retry sends resting kept values immediately.
    const retried = makeSession()
    await retried.retry()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.values).toEqual({ accent: '#123456' })
    retried.dispose()
  })

  it('serializes flushed writes across page switches so the next page uses the new head version', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const pageAGate = deferred<{ version: number }>()

    const pageA = coordinator.open({
      artifactId: 'art-5',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 1,
      save: async (input) => {
        calls.push(input)
        return pageAGate.promise
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    pageA.attach()
    pageA.change({ accent: '#aa0000' })
    // Switch from Page A to Page B before the 1s debounce fires.
    pageA.dispose()

    const pageB = coordinator.open({
      artifactId: 'art-5',
      frameKey: 'params:b',
      path: 'frames/b.html',
      version: 1, // Renderer has not observed version 2 yet.
      save: async (input) => {
        calls.push(input)
        return { version: input.baseVersion + 1 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    pageB.attach()
    pageB.change({ accent: '#00aa00' })
    pageB.dispose()

    // Flush microtasks: Page A is in-flight, Page B waits in queue.
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual([
      {
        id: 'art-5',
        baseVersion: 1,
        path: 'frames/a.html',
        values: { accent: '#aa0000' },
      },
    ])

    pageAGate.resolve({ version: 2 })
    await vi.runAllTimersAsync()
    expect(calls).toEqual([
      {
        id: 'art-5',
        baseVersion: 1,
        path: 'frames/a.html',
        values: { accent: '#aa0000' },
      },
      {
        id: 'art-5',
        baseVersion: 2,
        path: 'frames/b.html',
        values: { accent: '#00aa00' },
      },
    ])
  })

  it('hands off in-flight failure to a remounted card for the same frame so Retry works', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const firstWrite = deferred<{ version: number }>()
    const retryCalls: TweakSaveRequest[] = []

    const first = coordinator.open({
      artifactId: 'art-6',
      frameKey: 'params:p1',
      path: 'frames/p1.html',
      version: 1,
      save: () => firstWrite.promise,
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    first.attach()
    first.change({ size: 20 })
    first.dispose()

    // Remount the same page while the flushed write is still in-flight.
    expect(coordinator.inFlightValues('art-6', 'params:p1')).toEqual({ size: 20 })
    const secondFailed = vi.fn()
    const secondWrote = vi.fn()
    const second = coordinator.open({
      artifactId: 'art-6',
      frameKey: 'params:p1',
      path: 'frames/p1.html',
      version: 1,
      save: async (input) => {
        retryCalls.push(input)
        return { version: 2 }
      },
      onPending: vi.fn(),
      onWrote: secondWrote,
      onFailed: secondFailed,
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    second.attach()

    firstWrite.reject(new Error('network'))
    await vi.runAllTimersAsync()
    expect(secondFailed).toHaveBeenCalledTimes(1)

    // Clicking Retry on the remounted card resends the failed values cleanly.
    await second.retry()
    expect(retryCalls).toEqual([
      {
        id: 'art-6',
        baseVersion: 1,
        path: 'frames/p1.html',
        values: { size: 20 },
      },
    ])
    expect(secondWrote).toHaveBeenCalledWith(2, 1)
    second.dispose()
  })

  it('cancels pending debounced edits on Undo so unmount does not re-write undone values', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []

    const session = coordinator.open({
      artifactId: 'art-7',
      frameKey: 'params:p1',
      path: 'frames/p1.html',
      version: 2,
      save: async (input) => {
        calls.push(input)
        return { version: 3 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    session.attach()

    session.change({ accent: '#ff00ff' })
    session.cancel()
    session.noteRestored(3, { accent: '#0000ff' })
    session.dispose()
    await vi.runAllTimersAsync()

    expect(calls).toHaveLength(0)
    expect(coordinator.committedValues('art-7', 'params:p1', 3)).toEqual({ accent: '#0000ff' })
  })
})
