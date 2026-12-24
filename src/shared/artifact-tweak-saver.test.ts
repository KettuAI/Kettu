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
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(calls).toHaveLength(0)

    // Editing another param and unmounting flushes both the kept draft and the new param.
    const edited = makeSession()
    edited.change({ border: 2 })
    edited.dispose()
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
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
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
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
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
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
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)

    expect(calls).toHaveLength(0)
    expect(coordinator.committedValues('art-7', 'params:p1', 3)).toEqual({ accent: '#0000ff' })
  })
})

describe('artifact Tweak frame-scoped undo (#8080)', () => {
  it('writes only the current frame baseline against the latest version after interleaved writes to another frame', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    let head = 1
    const baseline: ParamValues = { accent: '#111111', radius: 8 }

    const sessionA = coordinator.open({
      artifactId: 'art-canvas-1',
      frameKey: 'params:frame-a',
      path: 'frames/a.html',
      version: 1,
      save: async (input) => {
        calls.push(input)
        head += 1
        return { version: head }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    sessionA.attach()

    // First tweak on Frame A -> v2.
    sessionA.change({ accent: '#222222' })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(head).toBe(2)

    // Interleaved update to Frame B (or canvas.json) advances the artifact to v3.
    head = 3
    sessionA.setVersion(3)

    // Second tweak on Frame A -> v4.
    sessionA.change({ radius: 16 })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(head).toBe(4)

    // Undo Frame A: must call setParams on frames/a.html against baseVersion 4, never whole-artifact restore.
    const undone = await sessionA.undo(baseline)
    expect(undone).toEqual({ version: 5 })
    expect(calls).toEqual([
      {
        id: 'art-canvas-1',
        baseVersion: 1,
        path: 'frames/a.html',
        values: { accent: '#222222' },
      },
      {
        id: 'art-canvas-1',
        baseVersion: 3,
        path: 'frames/a.html',
        values: { radius: 16 },
      },
      {
        id: 'art-canvas-1',
        baseVersion: 4,
        path: 'frames/a.html',
        values: { accent: '#111111', radius: 8 },
      },
    ])
    expect(coordinator.committedValues('art-canvas-1', 'params:frame-a', 5)).toEqual(baseline)

    // A follow-up tweak on Frame A uses the new head version (v5).
    sessionA.change({ accent: '#333333' })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(calls[3]).toEqual({
      id: 'art-canvas-1',
      baseVersion: 5,
      path: 'frames/a.html',
      values: { accent: '#333333' },
    })
    sessionA.dispose()
  })

  it('undoes immediately after an interleaved update to another frame using the latest observed version', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const baseline: ParamValues = { accent: '#111111' }

    const sessionA = coordinator.open({
      artifactId: 'art-canvas-2',
      frameKey: 'params:frame-a',
      path: 'frames/a.html',
      version: 1,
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
    sessionA.attach()

    sessionA.change({ accent: '#ff0000' })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)

    // Frame B updated externally to v3; viewer notifies Frame A's session.
    sessionA.setVersion(3)

    const undone = await sessionA.undo(baseline)
    expect(undone).toEqual({ version: 4 })
    expect(calls.at(-1)).toEqual({
      id: 'art-canvas-2',
      baseVersion: 3,
      path: 'frames/a.html',
      values: { accent: '#111111' },
    })
    sessionA.dispose()
  })

  it('retries undo on stale baseVersion conflict only when other files changed, never overwriting same-file, held, or deleted conflicts', async () => {
    const coordinator = createArtifactTweakCoordinator()
    const baseline: ParamValues = { accent: '#111111' }
    const isConflict = (reason: unknown) =>
      typeof reason === 'object' &&
      reason !== null &&
      (reason as { code?: string }).code === 'conflict'

    // 1. Conflict listing only another frame's file retries against the reported latest version.
    const otherFileCalls: TweakSaveRequest[] = []
    const otherFileSession = coordinator.open({
      artifactId: 'art-conflict-other',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      isConflict,
      save: async (input) => {
        otherFileCalls.push(input)
        if (input.baseVersion === 2) {
          throw {
            code: 'conflict',
            data: { version: 3, deleted: false, changed: ['frames/b.html'] },
          }
        }
        return { version: 4 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    otherFileSession.attach()
    await expect(otherFileSession.undo(baseline)).resolves.toEqual({ version: 4 })
    expect(otherFileCalls.map((c) => c.baseVersion)).toEqual([2, 3])
    otherFileSession.dispose()

    // 2. Conflict reporting this frame's own file must NOT silently overwrite; succeeds after setVersion.
    const sameFileCalls: TweakSaveRequest[] = []
    const sameFileSession = coordinator.open({
      artifactId: 'art-conflict-same',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      isConflict,
      save: async (input) => {
        sameFileCalls.push(input)
        if (input.baseVersion === 2) {
          throw {
            code: 'conflict',
            data: { version: 3, deleted: false, changed: ['frames/a.html'] },
          }
        }
        return { version: 4 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    sameFileSession.attach()
    await expect(sameFileSession.undo(baseline)).rejects.toMatchObject({ code: 'conflict' })
    expect(sameFileCalls.map((c) => c.baseVersion)).toEqual([2])
    sameFileSession.setVersion(3)
    await expect(sameFileSession.undo(baseline)).resolves.toEqual({ version: 4 })
    expect(sameFileCalls.map((c) => c.baseVersion)).toEqual([2, 3])
    sameFileSession.dispose()

    // 3. Held frame conflict and deleted artifact conflict must never auto-retry.
    for (const data of [
      { version: 3, deleted: false, held: [{ sessionId: 's1', pieces: [] }] },
      { version: 3, deleted: true },
    ]) {
      const calls: TweakSaveRequest[] = []
      const session = coordinator.open({
        artifactId: `art-conflict-${data.deleted ? 'deleted' : 'held'}`,
        frameKey: 'params:a',
        path: 'frames/a.html',
        version: 2,
        isConflict,
        save: async (input) => {
          calls.push(input)
          throw { code: 'conflict', data }
        },
        onPending: vi.fn(),
        onWrote: vi.fn(),
        onFailed: vi.fn(),
        onKeepUnsaved: vi.fn(),
        onDropUnsaved: vi.fn(),
      })
      session.attach()
      await expect(session.undo(baseline)).rejects.toMatchObject({ code: 'conflict' })
      expect(calls).toHaveLength(1)
      session.dispose()
    }
  })

  it('serializes undo behind an in-flight save and cancels queued or debounced edits', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const calls: TweakSaveRequest[] = []
    const inFlight = deferred<{ version: number }>()
    const onWrote = vi.fn()
    const onDropUnsaved = vi.fn()
    const baseline: ParamValues = { accent: '#111111', radius: 8 }

    const session = coordinator.open({
      artifactId: 'art-undo-serial',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 1,
      save: async (input) => {
        calls.push(input)
        if (calls.length === 1) return inFlight.promise
        return { version: input.baseVersion + 1 }
      },
      onPending: vi.fn(),
      onWrote,
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved,
    })
    session.attach()

    // Start an in-flight forward save for accent -> #222222.
    session.change({ accent: '#222222' })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(calls).toHaveLength(1)

    // Schedule another debounced edit while the first save is still in-flight.
    session.change({ radius: 24 })

    // Trigger Undo while the first save is in-flight and the second is debounced.
    const undoPromise = session.undo(baseline)
    expect(coordinator.inFlightValues('art-undo-serial', 'params:a')).toEqual(baseline)
    expect(onDropUnsaved).toHaveBeenCalledTimes(1)

    // Resolve the earlier forward save -> v2. Its callback must be ignored and undo must run next on baseVersion 2.
    inFlight.resolve({ version: 2 })
    const undone = await undoPromise
    expect(undone).toEqual({ version: 3 })
    expect(onWrote).not.toHaveBeenCalled()
    expect(calls).toEqual([
      {
        id: 'art-undo-serial',
        baseVersion: 1,
        path: 'frames/a.html',
        values: { accent: '#222222' },
      },
      {
        id: 'art-undo-serial',
        baseVersion: 2,
        path: 'frames/a.html',
        values: baseline,
      },
    ])

    // Unmounting must not flush the cancelled debounced radius edit.
    session.dispose()
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(calls).toHaveLength(2)
    expect(coordinator.committedValues('art-undo-serial', 'params:a', 3)).toEqual(baseline)
  })

  it('handles superseding edits during queued or in-flight undo without clobbering newer edits', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const baseline: ParamValues = { accent: '#111111' }

    // Subcase A: undo queued behind Frame B is skipped when Frame A gets a newer change before starting.
    const frameBGate = deferred<{ version: number }>()
    const callsA: TweakSaveRequest[] = []
    const frameB = coordinator.open({
      artifactId: 'art-supersede-queued',
      frameKey: 'params:b',
      path: 'frames/b.html',
      version: 2,
      save: async (input) => {
        callsA.push(input)
        return frameBGate.promise
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    frameB.attach()
    frameB.change({ accent: '#00ff00' })
    frameB.dispose()

    const frameA = coordinator.open({
      artifactId: 'art-supersede-queued',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async (input) => {
        callsA.push(input)
        return { version: input.baseVersion + 1 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    frameA.attach()
    const queuedUndo = frameA.undo(baseline)
    frameA.change({ accent: '#444444' })
    frameBGate.resolve({ version: 3 })
    await expect(queuedUndo).resolves.toBeNull()
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(callsA).toEqual([
      {
        id: 'art-supersede-queued',
        baseVersion: 2,
        path: 'frames/b.html',
        values: { accent: '#00ff00' },
      },
      {
        id: 'art-supersede-queued',
        baseVersion: 3,
        path: 'frames/a.html',
        values: { accent: '#444444' },
      },
    ])
    frameA.dispose()

    // Subcase B: undo already on the wire marks itself superseded and lets the newer edit build on its version.
    const wireGate = deferred<{ version: number }>()
    const callsB: TweakSaveRequest[] = []
    const sessionB = coordinator.open({
      artifactId: 'art-supersede-wire',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async (input) => {
        callsB.push(input)
        if (callsB.length === 1) return wireGate.promise
        return { version: input.baseVersion + 1 }
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    sessionB.attach()
    const wireUndo = sessionB.undo(baseline)
    await Promise.resolve()
    await Promise.resolve()
    expect(callsB).toHaveLength(1)

    sessionB.change({ accent: '#555555' })
    wireGate.resolve({ version: 3 })
    await expect(wireUndo).resolves.toEqual({ version: 3, superseded: true })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)
    expect(callsB).toEqual([
      {
        id: 'art-supersede-wire',
        baseVersion: 2,
        path: 'frames/a.html',
        values: { accent: '#111111' },
      },
      {
        id: 'art-supersede-wire',
        baseVersion: 3,
        path: 'frames/a.html',
        values: { accent: '#555555' },
      },
    ])
    sessionB.dispose()

    // Subcase C: failure of an already-superseded undo resolves null instead of rejecting stale errors.
    const failGate = deferred<{ version: number }>()
    const sessionC = coordinator.open({
      artifactId: 'art-supersede-fail',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async () => failGate.promise,
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    sessionC.attach()
    const failingUndo = sessionC.undo(baseline)
    await Promise.resolve()
    await Promise.resolve()
    sessionC.change({ accent: '#666666' })
    failGate.reject(new Error('stale undo failed'))
    await expect(failingUndo).resolves.toBeNull()
    sessionC.cancel()
    sessionC.dispose()
  })

  it('notifies a remounted frame card when an in-flight undo finishes or fails and serializes other frames behind it', async () => {
    vi.useFakeTimers()
    const coordinator = createArtifactTweakCoordinator()
    const undoGate = deferred<{ version: number }>()
    const calls: TweakSaveRequest[] = []
    const baseline: ParamValues = { accent: '#111111' }

    const firstA = coordinator.open({
      artifactId: 'art-remount-undo',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async (input) => {
        calls.push(input)
        return undoGate.promise
      },
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    firstA.attach()
    const undoPromise = firstA.undo(baseline)
    firstA.dispose()

    // Frame B edits while Frame A's undo is still in-flight; Frame B must serialize behind Frame A's undo.
    const frameB = coordinator.open({
      artifactId: 'art-remount-undo',
      frameKey: 'params:b',
      path: 'frames/b.html',
      version: 2,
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
    frameB.attach()
    frameB.change({ accent: '#00aa00' })
    frameB.dispose()

    // Remount Frame A while its undo is still in-flight.
    expect(coordinator.inFlightValues('art-remount-undo', 'params:a')).toEqual(baseline)
    const onUndone = vi.fn()
    const remountedA = coordinator.open({
      artifactId: 'art-remount-undo',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async () => ({ version: 99 }),
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onUndone,
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    remountedA.attach()

    undoGate.resolve({ version: 3 })
    await expect(undoPromise).resolves.toEqual({ version: 3 })
    await vi.advanceTimersByTimeAsync(TWEAK_PARAMS_SAVE_MS)

    expect(onUndone).toHaveBeenCalledWith(3, baseline)
    expect(calls).toEqual([
      { id: 'art-remount-undo', baseVersion: 2, path: 'frames/a.html', values: baseline },
      {
        id: 'art-remount-undo',
        baseVersion: 3,
        path: 'frames/b.html',
        values: { accent: '#00aa00' },
      },
    ])
    remountedA.dispose()

    // Remounted idle card also receives failure notification if an in-flight undo rejects.
    const failGate = deferred<{ version: number }>()
    const failingA = coordinator.open({
      artifactId: 'art-remount-undo-fail',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async () => failGate.promise,
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    failingA.attach()
    const failedUndoPromise = failingA.undo(baseline)
    failingA.dispose()

    const remountedFailed = vi.fn()
    const remountedFailA = coordinator.open({
      artifactId: 'art-remount-undo-fail',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 2,
      save: async () => ({ version: 99 }),
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: remountedFailed,
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    remountedFailA.attach()
    failGate.reject(new Error('offline'))
    await expect(failedUndoPromise).rejects.toThrow('offline')
    expect(remountedFailed).toHaveBeenCalledTimes(1)
    remountedFailA.dispose()

    // Also verify empty baseline is a safe no-op without calling save.
    const emptySave = vi.fn()
    const emptySession = coordinator.open({
      artifactId: 'art-empty-undo',
      frameKey: 'params:a',
      path: 'frames/a.html',
      version: 1,
      save: emptySave,
      onPending: vi.fn(),
      onWrote: vi.fn(),
      onFailed: vi.fn(),
      onKeepUnsaved: vi.fn(),
      onDropUnsaved: vi.fn(),
    })
    await expect(emptySession.undo({})).resolves.toBeNull()
    expect(emptySave).not.toHaveBeenCalled()
    emptySession.dispose()
  })
})
