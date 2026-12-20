import { describe, expect, it, vi } from 'vitest'
import {
  createArchivedActionGuard,
  createConfirmOnceGuard,
  createKeyedSingleFlight,
  resolveArchivedBotName,
  resolveDeleteArchivedDialogState,
  runArchivedRestore,
  type ArchivedAsyncAction,
  type ArchivedDeleteDialogTarget,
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

  describe('resolveDeleteArchivedDialogState (DeleteArchivedDialog regression)', () => {
    const makeNormalEntry = (
      title: string,
      subSessionCount = 0,
      origin = 'user',
    ): ArchivedDeleteDialogTarget => ({
      summary: { origin, bot: null },
      title,
      subSessionCount,
    })

    const makeBotWorkEntry = (
      title: string,
      opts?: {
        subSessionCount?: number
        botId?: string
        botName?: string
        botHandle?: string
        omitBotRef?: boolean
      },
    ): ArchivedDeleteDialogTarget => ({
      summary: {
        origin: 'bot_work',
        bot: opts?.omitBotRef
          ? null
          : {
              botId: opts?.botId ?? 'bot-1',
              role: 'work',
              ...(opts?.botName !== undefined ? { botName: opts.botName } : {}),
              ...(opts?.botHandle !== undefined ? { botHandle: opts.botHandle } : {}),
            },
      },
      title,
      subSessionCount: opts?.subSessionCount ?? 0,
    })

    it('handles empty shown list in initial/closed dialog state without throwing', () => {
      const state = resolveDeleteArchivedDialogState([], {})

      expect(state.first).toBeNull()
      expect(state.several).toBe(false)
      expect(state.subTotal).toBe(0)
      expect(state.botWorkEntries).toEqual([])
      expect(state.owningBots).toEqual([])
      expect(state.liveOwningBots).toEqual([])
      expect(state.singleBotWork).toBe(false)
      expect(state.singleBotName).toBe('Bot')
      expect(state.description).toEqual({ kind: 'one' })
    })

    it('resolves a single normal archived item with and without sub-sessions', () => {
      const plain = makeNormalEntry('Refactor parser', 0)
      const plainState = resolveDeleteArchivedDialogState([plain], {})
      expect(plainState.first).toBe(plain)
      expect(plainState.several).toBe(false)
      expect(plainState.singleBotWork).toBe(false)
      expect(plainState.subTotal).toBe(0)
      expect(plainState.owningBots).toEqual([])
      expect(plainState.liveOwningBots).toEqual([])
      expect(plainState.description).toEqual({ kind: 'one' })

      const withSubs = makeNormalEntry('Investigate flake', 3)
      const withSubsState = resolveDeleteArchivedDialogState([withSubs], {})
      expect(withSubsState.first).toBe(withSubs)
      expect(withSubsState.several).toBe(false)
      expect(withSubsState.singleBotWork).toBe(false)
      expect(withSubsState.subTotal).toBe(3)
      expect(withSubsState.description).toEqual({ kind: 'oneWithSubs', count: 3 })

      // bot_main is not a bot_work session.
      const botMain: ArchivedDeleteDialogTarget = {
        summary: {
          origin: 'bot_main',
          bot: { botId: 'bot-main', role: 'main', botName: 'Coordinator' },
        },
        title: 'Coordinator chat',
        subSessionCount: 0,
      }
      const botMainState = resolveDeleteArchivedDialogState([botMain], {
        'bot-main': { id: 'bot-main', name: 'Live Coordinator' },
      })
      expect(botMainState.singleBotWork).toBe(false)
      expect(botMainState.botWorkEntries).toEqual([])
      expect(botMainState.owningBots).toEqual([])
      expect(botMainState.description).toEqual({ kind: 'one' })
    })

    it('resolves a single Bot work session with live bot, snapshot fallback, or missing bot ref', () => {
      const liveBot = { id: 'bot-1', name: 'Release Bot' }
      const entry = makeBotWorkEntry('Cut v0.1.88', {
        subSessionCount: 2,
        botId: 'bot-1',
        botName: 'Old Bot Name',
        botHandle: 'release',
      })
      const liveState = resolveDeleteArchivedDialogState([entry], { 'bot-1': liveBot })
      expect(liveState.first).toBe(entry)
      expect(liveState.several).toBe(false)
      expect(liveState.subTotal).toBe(2)
      expect(liveState.singleBotWork).toBe(true)
      expect(liveState.singleBotName).toBe('Release Bot')
      expect(liveState.owningBots).toEqual([{ botId: 'bot-1', name: 'Release Bot', live: liveBot }])
      expect(liveState.liveOwningBots).toEqual([
        { botId: 'bot-1', name: 'Release Bot', live: liveBot },
      ])
      expect(liveState.description).toEqual({ kind: 'oneBotWork', bot: 'Release Bot' })

      // Removed/offline Bot falls back to snapshot botName / @botHandle / 'Bot' and hides live link.
      const snapshotState = resolveDeleteArchivedDialogState([entry], {})
      expect(snapshotState.singleBotWork).toBe(true)
      expect(snapshotState.singleBotName).toBe('Old Bot Name')
      expect(snapshotState.liveOwningBots).toEqual([])
      expect(snapshotState.description).toEqual({ kind: 'oneBotWork', bot: 'Old Bot Name' })

      const handleOnly = makeBotWorkEntry('Triage issue', { botId: 'bot-2', botHandle: 'triage' })
      expect(resolveDeleteArchivedDialogState([handleOnly], {}).singleBotName).toBe('@triage')

      const noMeta = makeBotWorkEntry('Orphan work', { omitBotRef: true })
      const noMetaState = resolveDeleteArchivedDialogState([noMeta], {})
      expect(noMetaState.singleBotWork).toBe(true)
      expect(noMetaState.singleBotName).toBe('Bot')
      expect(noMetaState.description).toEqual({ kind: 'oneBotWork', bot: 'Bot' })
    })

    it('resolves multiple items across normal, single-bot work, multi-bot work, and mixed selections', () => {
      const liveA = { id: 'bot-a', name: 'Alpha Bot' }
      const liveB = { id: 'bot-b', name: 'Beta Bot' }
      const normal1 = makeNormalEntry('Session 1', 1)
      const normal2 = makeNormalEntry('Session 2', 2)
      const workA1 = makeBotWorkEntry('Work A1', { botId: 'bot-a', botName: 'Alpha' })
      const workA2 = makeBotWorkEntry('Work A2', { botId: 'bot-a', botName: 'Alpha' })
      const workB1 = makeBotWorkEntry('Work B1', { botId: 'bot-b', botName: 'Beta' })

      // Multiple normal items.
      const manyNormal = resolveDeleteArchivedDialogState([normal1, normal2], {})
      expect(manyNormal.first).toBe(normal1)
      expect(manyNormal.several).toBe(true)
      expect(manyNormal.subTotal).toBe(3)
      expect(manyNormal.singleBotWork).toBe(false)
      expect(manyNormal.description).toEqual({ kind: 'many' })

      // Multiple Bot work items owned by the same Bot (deduplicates owner, singleBotWork stays false).
      const manySingleBot = resolveDeleteArchivedDialogState([workA1, workA2], {
        'bot-a': liveA,
      })
      expect(manySingleBot.several).toBe(true)
      expect(manySingleBot.singleBotWork).toBe(false)
      expect(manySingleBot.owningBots).toEqual([{ botId: 'bot-a', name: 'Alpha Bot', live: liveA }])
      expect(manySingleBot.liveOwningBots).toHaveLength(1)
      expect(manySingleBot.description).toEqual({
        kind: 'manyBotWorkSingleBot',
        bot: 'Alpha Bot',
      })

      // Multiple Bot work items owned by different Bots.
      const manyMultiBot = resolveDeleteArchivedDialogState([workA1, workB1], {
        'bot-a': liveA,
        'bot-b': liveB,
      })
      expect(manyMultiBot.several).toBe(true)
      expect(manyMultiBot.singleBotWork).toBe(false)
      expect(manyMultiBot.liveOwningBots).toHaveLength(2)
      expect(manyMultiBot.description).toEqual({
        kind: 'manyBotWorkMixed',
        count: 2,
        botNames: ['Alpha Bot', 'Beta Bot'],
      })

      // Mixed normal + Bot work items.
      const mixed = resolveDeleteArchivedDialogState([normal1, workA1], { 'bot-a': liveA })
      expect(mixed.several).toBe(true)
      expect(mixed.singleBotWork).toBe(false)
      expect(mixed.botWorkEntries).toEqual([workA1])
      expect(mixed.description).toEqual({
        kind: 'manyBotWorkMixed',
        count: 1,
        botNames: ['Alpha Bot'],
      })
    })

    it('resolves Bot display name fallback order cleanly', () => {
      expect(
        resolveArchivedBotName(
          { botId: 'b1', role: 'work', botName: 'Snapshot', botHandle: 'handle' },
          { name: 'Live' },
        ),
      ).toBe('Live')
      expect(
        resolveArchivedBotName(
          { botId: 'b1', role: 'work', botName: 'Snapshot', botHandle: 'handle' },
          undefined,
        ),
      ).toBe('Snapshot')
      expect(
        resolveArchivedBotName({ botId: 'b1', role: 'work', botHandle: 'handle' }, undefined),
      ).toBe('@handle')
      expect(resolveArchivedBotName({ botId: 'b1', role: 'work' }, undefined)).toBe('Bot')
    })
  })
})
