import { describe, expect, it, vi } from 'vitest'
import {
  createArchivedActionGuard,
  createConfirmOnceGuard,
  createKeyedSingleFlight,
  runArchivedRestore,
  type ArchivedAsyncAction,
} from './archived-actions'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

describe('archived-actions', () => {
  describe('createArchivedActionGuard with runArchivedRestore (row restore lifecycle)', () => {
    it('keeps restoring=true while restoreOne is pending, blocks duplicate clicks, and resets after success', async () => {
      const guard = createArchivedActionGuard()
      const restoreFlight = createKeyedSingleFlight<string>()
      const rpcFlight = createKeyedSingleFlight<string>()
      const pendingSnapshots: boolean[] = []
      const unsubscribe = guard.subscribe(() => {
        pendingSnapshots.push(guard.isPending())
      })

      const unarchive = deferred<void>()
      const unarchiveSession = vi.fn(() => unarchive.promise)
      const onRestored = vi.fn()
      const onError = vi.fn()

      const onRestore: ArchivedAsyncAction = () =>
        runArchivedRestore({
          key: 'sess-1',
          restoreFlight,
          rpcFlight,
          run: unarchiveSession,
          onRestored,
          onError,
        })

      expect(guard.isPending()).toBe(false)

      // Rapid double-click on the exact same tick before any subscriber / React re-render commits.
      const firstClick = guard.run(onRestore)
      const secondClickBeforeRender = guard.run(onRestore)
      const thirdClickBeforeRender = guard.run(onRestore)

      expect(guard.isPending()).toBe(true)
      expect(pendingSnapshots).toEqual([true])
      expect(await secondClickBeforeRender).toBe(false)
      expect(await thirdClickBeforeRender).toBe(false)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)

      // Must remain true across microtask flushes while unarchiveSession is still in flight.
      await flushMicrotasks()
      expect(guard.isPending()).toBe(true)

      // Additional mid-flight click after re-render must also be ignored.
      const midFlightClick = guard.run(onRestore)
      expect(await midFlightClick).toBe(false)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)
      expect(onRestored).not.toHaveBeenCalled()

      unarchive.resolve()
      expect(await firstClick).toBe(true)

      expect(guard.isPending()).toBe(false)
      expect(pendingSnapshots).toEqual([true, false])
      expect(unarchiveSession).toHaveBeenCalledTimes(1)
      expect(onRestored).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
      expect(restoreFlight.has('sess-1')).toBe(false)
      expect(rpcFlight.has('sess-1')).toBe(false)

      unsubscribe()
    })

    it('keeps restoring=true until restoreOne error settles, resets cleanly, and allows retry', async () => {
      const guard = createArchivedActionGuard()
      const restoreFlight = createKeyedSingleFlight<string>()
      const rpcFlight = createKeyedSingleFlight<string>()
      const pendingSnapshots: boolean[] = []
      guard.subscribe(() => {
        pendingSnapshots.push(guard.isPending())
      })

      const attempt1 = deferred<void>()
      const attempt2 = deferred<void>()
      const unarchiveSession = vi
        .fn<() => Promise<void>>()
        .mockReturnValueOnce(attempt1.promise)
        .mockReturnValueOnce(attempt2.promise)
      const onRestored = vi.fn()
      const onError = vi.fn()

      const onRestore: ArchivedAsyncAction = () =>
        runArchivedRestore({
          key: 'sess-err',
          restoreFlight,
          rpcFlight,
          run: unarchiveSession,
          onRestored,
          onError,
        })

      const firstClick = guard.run(onRestore)
      const duplicateClick = guard.run(onRestore)
      expect(guard.isPending()).toBe(true)
      expect(await duplicateClick).toBe(false)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)

      await flushMicrotasks()
      expect(guard.isPending()).toBe(true)

      const failure = new Error('network timeout')
      attempt1.reject(failure)
      expect(await firstClick).toBe(true)

      expect(guard.isPending()).toBe(false)
      expect(pendingSnapshots).toEqual([true, false])
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith(failure)
      expect(onRestored).not.toHaveBeenCalled()
      expect(restoreFlight.has('sess-err')).toBe(false)
      expect(rpcFlight.has('sess-err')).toBe(false)

      // Retry after error must work cleanly.
      const retryClick = guard.run(onRestore)
      expect(guard.isPending()).toBe(true)
      expect(unarchiveSession).toHaveBeenCalledTimes(2)

      attempt2.resolve()
      expect(await retryClick).toBe(true)
      expect(guard.isPending()).toBe(false)
      expect(pendingSnapshots).toEqual([true, false, true, false])
      expect(onRestored).toHaveBeenCalledTimes(1)
    })

    it('resets restoring cleanly when onRestore rejects unhandled or throws synchronously', async () => {
      const guard = createArchivedActionGuard()
      const pendingSnapshots: boolean[] = []
      guard.subscribe(() => {
        pendingSnapshots.push(guard.isPending())
      })

      // 1. Unhandled rejection without onError option resets pending before re-throwing.
      const rejectDeferred = deferred<void>()
      const run1 = guard.run(() => rejectDeferred.promise)
      expect(guard.isPending()).toBe(true)
      rejectDeferred.reject(new Error('unhandled boom'))
      await expect(run1).rejects.toThrow('unhandled boom')
      expect(guard.isPending()).toBe(false)

      // 2. Unhandled rejection with onError option resets pending before invoking onError.
      const rejectWithHandler = deferred<void>()
      const seenPendingInError: boolean[] = []
      const errors: unknown[] = []
      const run2 = guard.run(() => rejectWithHandler.promise, {
        onError: (error) => {
          seenPendingInError.push(guard.isPending())
          errors.push(error)
        },
      })
      expect(guard.isPending()).toBe(true)
      rejectWithHandler.reject(new Error('handled boom'))
      expect(await run2).toBe(false)
      expect(guard.isPending()).toBe(false)
      expect(seenPendingInError).toEqual([false])
      expect(errors).toHaveLength(1)

      // 3. Synchronous throw inside callback resets pending and does not wedge the guard.
      const syncErrors: unknown[] = []
      const run3 = guard.run(
        () => {
          throw new Error('sync boom')
        },
        {
          onError: (error) => syncErrors.push(error),
        },
      )
      expect(await run3).toBe(false)
      expect(guard.isPending()).toBe(false)
      expect(syncErrors).toHaveLength(1)

      // Guard remains usable afterwards.
      const ok = vi.fn()
      expect(await guard.run(ok)).toBe(true)
      expect(ok).toHaveBeenCalledTimes(1)
      expect(guard.isPending()).toBe(false)
      expect(pendingSnapshots).toEqual([true, false, true, false, true, false, true, false])
    })

    it('supports synchronous void callbacks as ArchivedAsyncAction', async () => {
      const guard = createArchivedActionGuard()
      const calls: number[] = []
      const syncAction: ArchivedAsyncAction = () => {
        calls.push(1)
      }

      expect(await guard.run(syncAction)).toBe(true)
      expect(calls).toEqual([1])
      expect(guard.isPending()).toBe(false)

      expect(await guard.run(syncAction)).toBe(true)
      expect(calls).toEqual([1, 1])
    })

    it('respects canRun pre-flight predicate (such as away project cards) without entering pending', async () => {
      const guard = createArchivedActionGuard()
      const listener = vi.fn()
      guard.subscribe(listener)

      const unarchive = deferred<void>()
      const onRestore = vi.fn(() => unarchive.promise)
      let away = true

      expect(await guard.run(onRestore, { canRun: () => !away })).toBe(false)
      expect(guard.isPending()).toBe(false)
      expect(listener).not.toHaveBeenCalled()
      expect(onRestore).not.toHaveBeenCalled()

      away = false
      const click1 = guard.run(onRestore, { canRun: () => !away })
      const click2 = guard.run(onRestore, { canRun: () => !away })
      expect(guard.isPending()).toBe(true)
      expect(await click2).toBe(false)
      expect(onRestore).toHaveBeenCalledTimes(1)

      unarchive.resolve()
      expect(await click1).toBe(true)
      expect(guard.isPending()).toBe(false)
      expect(listener).toHaveBeenCalledTimes(2)
    })
  })

  describe('createKeyedSingleFlight and cross-component restore deduplication', () => {
    it('deduplicates restore across row remounts while keeping the new row pending until RPC settles', async () => {
      const restoreFlight = createKeyedSingleFlight<string>()
      const rpcFlight = createKeyedSingleFlight<string>()
      const unarchive = deferred<void>()
      const unarchiveSession = vi.fn(() => unarchive.promise)
      const onRestored = vi.fn()
      const onError = vi.fn()

      const restoreOne = () =>
        runArchivedRestore({
          key: 'sess-remount',
          restoreFlight,
          rpcFlight,
          run: unarchiveSession,
          onRestored,
          onError,
        })

      // Initial row starts restore.
      const rowGuard1 = createArchivedActionGuard()
      const run1 = rowGuard1.run(restoreOne)
      expect(rowGuard1.isPending()).toBe(true)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)

      // Row remounts (e.g. group toggle) with a fresh guard and user clicks Restore again mid-flight.
      const rowGuard2 = createArchivedActionGuard()
      const run2 = rowGuard2.run(restoreOne)
      expect(rowGuard2.isPending()).toBe(true)
      await flushMicrotasks()

      // Remounted row stays pending and does not send a second RPC or duplicate toast.
      expect(rowGuard2.isPending()).toBe(true)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)
      expect(onRestored).not.toHaveBeenCalled()

      unarchive.resolve()
      expect(await run1).toBe(true)
      expect(await run2).toBe(true)

      expect(rowGuard1.isPending()).toBe(false)
      expect(rowGuard2.isPending()).toBe(false)
      expect(unarchiveSession).toHaveBeenCalledTimes(1)
      expect(onRestored).toHaveBeenCalledTimes(1)
      expect(onError).not.toHaveBeenCalled()
    })

    it('deduplicates overlapping single-row and bulk restore RPCs for the same session id', async () => {
      const restoreFlight = createKeyedSingleFlight<string>()
      const rpcFlight = createKeyedSingleFlight<string>()
      const s1 = deferred<void>()
      const s2 = deferred<void>()
      const unarchiveCalls: string[] = []
      const unarchiveSession = vi.fn((id: string) => {
        unarchiveCalls.push(id)
        return id === 's-1' ? s1.promise : s2.promise
      })

      const rowPromise = runArchivedRestore({
        key: 's-1',
        restoreFlight,
        rpcFlight,
        run: () => unarchiveSession('s-1'),
        onError: vi.fn(),
      })

      const bulkPromise = (async () => {
        await rpcFlight.run('s-1', () => unarchiveSession('s-1'))
        await rpcFlight.run('s-2', () => unarchiveSession('s-2'))
      })()

      expect(unarchiveCalls).toEqual(['s-1'])
      s1.resolve()
      await rowPromise
      await flushMicrotasks()

      expect(unarchiveCalls).toEqual(['s-1', 's-2'])
      s2.resolve()
      await bulkPromise

      expect(rpcFlight.has('s-1')).toBe(false)
      expect(rpcFlight.has('s-2')).toBe(false)
    })

    it('runs distinct keys concurrently and clears keys on synchronous throws or rejections', async () => {
      const flight = createKeyedSingleFlight<string>()
      const d1 = deferred<string>()
      const d2 = deferred<string>()

      const p1 = flight.run('a', () => d1.promise)
      const p2 = flight.run('b', () => d2.promise)
      expect(flight.has('a')).toBe(true)
      expect(flight.has('b')).toBe(true)

      d2.resolve('two')
      expect(await p2).toBe('two')
      expect(flight.has('b')).toBe(false)
      expect(flight.has('a')).toBe(true)

      d1.reject(new Error('fail-a'))
      await expect(p1).rejects.toThrow('fail-a')
      expect(flight.has('a')).toBe(false)

      await expect(
        flight.run('sync-err', () => {
          throw new Error('sync')
        }),
      ).rejects.toThrow('sync')
      expect(flight.has('sync-err')).toBe(false)
    })
  })

  describe('createConfirmOnceGuard (delete confirmation double-click protection)', () => {
    it('claims an open target list once, ignores duplicates and null, and resets for the next open', () => {
      const guard = createConfirmOnceGuard<string[]>()
      const firstOpen = ['s-1']
      const secondOpen = ['s-1']

      expect(guard.claim(null)).toBe(false)
      expect(guard.claim(firstOpen)).toBe(true)
      // Rapid second click before dialog closes.
      expect(guard.claim(firstOpen)).toBe(false)
      // Click during exit animation when targets is already null.
      expect(guard.claim(null)).toBe(false)

      // Fresh open with a new array reference is allowed even before reset().
      expect(guard.claim(secondOpen)).toBe(true)
      expect(guard.claim(secondOpen)).toBe(false)

      // After reset(), even the same reference can be claimed again.
      guard.reset()
      expect(guard.claim(secondOpen)).toBe(true)
    })
  })
})
