import { describe, expect, it, vi } from 'vitest'
import { FrontBotTracker, FrontSessionsTracker, OpenedSessionsTracker } from './front-sessions'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('FrontSessionsTracker', () => {
  it('commits the dedupe key only after sessions.show succeeds and retries after transient failure', async () => {
    const tracker = new FrontSessionsTracker()
    const first = deferred()
    const second = deferred()
    const send = vi
      .fn<(ids: string[]) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)

    // Identical non-forced sync while in flight is coalesced.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)

    // Transient remote disconnect rejects the first call -> key must NOT be committed.
    first.reject(new Error('remote host disconnected'))
    await Promise.resolve()
    await Promise.resolve()

    // Subsequent sync with the same key retries immediately.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)

    second.resolve()
    await Promise.resolve()

    // Once acknowledged, identical non-forced sync is deduplicated.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('re-sends on force (e.g. remote host resync) and when a visible foreground session becomes unread', async () => {
    const tracker = new FrontSessionsTracker()
    const cleared: string[][] = []
    const send = vi.fn<(ids: string[]) => Promise<void>>().mockResolvedValue(undefined)

    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(true)
    await Promise.resolve()

    // Forced sync (resync/opened) bypasses the acknowledged dedupe cache.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        force: true,
        send,
      }),
    ).toBe(true)
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(2)

    // Foreground session receives unread -> self-heals by re-sending sessions.show and clearing locally.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        unreadSessionIds: ['s-remote'],
        send,
        onClearUnread: (ids) => cleared.push([...ids]),
      }),
    ).toBe(true)
    await Promise.resolve()
    expect(send).toHaveBeenCalledTimes(3)
    expect(cleared).toEqual([['s-remote']])
  })

  it('re-sends when unread arrives while an earlier sessions.show with the same key is still in flight', async () => {
    const tracker = new FrontSessionsTracker()
    const first = deferred()
    const second = deferred()
    const send = vi
      .fn<(ids: string[]) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(true)

    // Unread arrives before first RPC resolves -> must send a fresh sessions.show to beat the race.
    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        unreadSessionIds: ['s-remote'],
        send,
      }),
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)

    // Stale first rejection must not overwrite the newer in-flight/acknowledged state.
    first.reject(new Error('stale'))
    second.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(
      tracker.sync({
        sessionIds: ['s-remote'],
        key: 'host-a\0s-remote',
        send,
      }),
    ).toBe(false)
  })

  it('re-sends a previously acknowledged session selection when returning before an intermediate switch settles', async () => {
    const tracker = new FrontSessionsTracker()
    const switchToB = deferred()
    const returnToA = deferred()
    const send = vi
      .fn<(ids: string[]) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(switchToB.promise)
      .mockReturnValueOnce(returnToA.promise)

    expect(tracker.sync({ sessionIds: ['a'], key: '1\n\0a', send })).toBe(true)
    await Promise.resolve()

    expect(tracker.sync({ sessionIds: ['b'], key: '1\n\0b', send })).toBe(true)
    // Returning to A while B is still in flight must queue A again rather than deduplicating against acknowledgedKey.
    expect(tracker.sync({ sessionIds: ['a'], key: '1\n\0a', send })).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenNthCalledWith(3, ['a'])

    // Superseded B completion does not overwrite A's in-flight/acknowledged key.
    switchToB.resolve()
    returnToA.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(tracker.sync({ sessionIds: ['a'], key: '1\n\0a', send })).toBe(false)

    // When a later switch `A -> B` fails on `B`, `acknowledgedKey` resets to `null` so returning to `A` re-sends `A`.
    const failedB = deferred()
    send.mockReturnValueOnce(failedB.promise).mockResolvedValueOnce(undefined)
    expect(tracker.sync({ sessionIds: ['b'], key: '1\n\0b', send })).toBe(true)
    failedB.reject(new Error('partial host failure'))
    await Promise.resolve()
    await Promise.resolve()
    expect(tracker.sync({ sessionIds: ['a'], key: '1\n\0a', send })).toBe(true)
  })
})

describe('FrontBotTracker (#7064)', () => {
  it('commits bots.show only after resolution and retries after transient failure', async () => {
    const tracker = new FrontBotTracker()
    const first = deferred()
    const second = deferred()
    const send = vi
      .fn<
        (
          hostId: string | null,
          params: { botId: string | null; chatSessionId?: string | null },
        ) => Promise<void>
      >()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    expect(
      tracker.sync({
        hostId: null,
        botId: 'bot-1',
        chatSessionId: 'sess-1',
        send,
      }),
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenLastCalledWith(null, { botId: 'bot-1', chatSessionId: 'sess-1' })

    // Coalesces identical in-flight non-forced sync.
    expect(
      tracker.sync({
        hostId: null,
        botId: 'bot-1',
        chatSessionId: 'sess-1',
        send,
      }),
    ).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)

    // Failure leaves the key uncommitted so the next sync retries.
    first.reject(new Error('host restarting'))
    await Promise.resolve()
    await Promise.resolve()

    expect(
      tracker.sync({
        hostId: null,
        botId: 'bot-1',
        chatSessionId: 'sess-1',
        send,
      }),
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)

    second.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(
      tracker.sync({
        hostId: null,
        botId: 'bot-1',
        chatSessionId: 'sess-1',
        send,
      }),
    ).toBe(false)
  })

  it('clears previous hosts on host switch or leave and retries failed clears', async () => {
    const tracker = new FrontBotTracker()
    const calls: Array<{
      hostId: string | null
      params: { botId: string | null; chatSessionId?: string | null }
    }> = []
    let failNextClear = false
    const send = vi.fn(
      async (
        hostId: string | null,
        params: { botId: string | null; chatSessionId?: string | null },
      ) => {
        calls.push({ hostId, params })
        if (params.botId === null && failNextClear) {
          failNextClear = false
          throw new Error('clear failed')
        }
      },
    )

    // Showing nothing initially is a no-op.
    expect(tracker.sync({ hostId: null, botId: null, chatSessionId: null, send })).toBe(false)

    // Show Bot on remote host-a.
    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-a', chatSessionId: 's-a', send })).toBe(
      true,
    )
    await Promise.resolve()
    await Promise.resolve()

    // Switch to local Bot while clearing host-a fails once.
    failNextClear = true
    expect(tracker.sync({ hostId: null, botId: 'bot-local', chatSessionId: 's-l', send })).toBe(
      true,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.slice(-2)).toEqual([
      { hostId: 'host-a', params: { botId: null } },
      { hostId: null, params: { botId: 'bot-local', chatSessionId: 's-l' } },
    ])

    // Next sync retries clearing host-a because its clear failed.
    expect(tracker.sync({ hostId: null, botId: 'bot-local', chatSessionId: 's-l', send })).toBe(
      true,
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.slice(-2)).toEqual([
      { hostId: 'host-a', params: { botId: null } },
      { hostId: null, params: { botId: 'bot-local', chatSessionId: 's-l' } },
    ])

    // Leaving Bot workbench clears the local host once.
    expect(tracker.sync({ hostId: null, botId: null, chatSessionId: null, send })).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.at(-1)).toEqual({ hostId: null, params: { botId: null } })
    expect(tracker.sync({ hostId: null, botId: null, chatSessionId: null, send })).toBe(false)
  })

  it('re-sends a previously acknowledged Bot when returning before an intermediate Bot switch settles', async () => {
    const tracker = new FrontBotTracker()
    const switchToB = deferred()
    const returnToA = deferred()
    const send = vi
      .fn<
        (
          hostId: string | null,
          params: { botId: string | null; chatSessionId?: string | null },
        ) => Promise<void>
      >()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(switchToB.promise)
      .mockReturnValueOnce(returnToA.promise)

    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-a', chatSessionId: null, send })).toBe(true)
    await Promise.resolve()
    await Promise.resolve()

    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-b', chatSessionId: null, send })).toBe(true)
    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-a', chatSessionId: null, send })).toBe(true)
    expect(send).toHaveBeenCalledTimes(3)
    expect(send).toHaveBeenNthCalledWith(3, 'host-a', { botId: 'bot-a' })

    switchToB.resolve()
    returnToA.resolve()
    await Promise.resolve()
    await Promise.resolve()

    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-a', chatSessionId: null, send })).toBe(
      false,
    )

    // Failing switch `bot-a -> bot-b` clears `acknowledgedKey` so returning to `bot-a` re-sends `bot-a`.
    const failedB = deferred()
    send.mockReturnValueOnce(failedB.promise).mockResolvedValueOnce(undefined)
    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-b', chatSessionId: null, send })).toBe(true)
    failedB.reject(new Error('focus or bot RPC rejected'))
    await Promise.resolve()
    await Promise.resolve()
    expect(tracker.sync({ hostId: 'host-a', botId: 'bot-a', chatSessionId: null, send })).toBe(true)
  })
})

describe('OpenedSessionsTracker', () => {
  const view = (shown: string[], held = shown, focused = shown[0] ?? null) => ({
    shown,
    held,
    focused,
  })

  it('counts a session the user opens or comes back to, not one that stays', () => {
    const tracker = new OpenedSessionsTracker()
    expect(tracker.note(view(['a']))).toEqual(['a'])
    expect(tracker.note(view(['a']))).toEqual([])
    expect(tracker.note(view(['a', 'b']))).toEqual(['b'])
    expect(tracker.note(view([]))).toEqual([])
    expect(tracker.note(view(['a']))).toEqual(['a'])
  })

  it('counts nothing the app restored', () => {
    const tracker = new OpenedSessionsTracker()
    expect(tracker.note({ ...view(['a'], ['a', 'b']), automatic: true })).toEqual([])
    expect(tracker.note(view(['a', 'b']))).toEqual([])
  })

  it('counts a folded pane the user turns to, not one that unfolds', () => {
    const tracker = new OpenedSessionsTracker()
    tracker.note(view(['a', 'b']))
    expect(tracker.note(view(['a'], ['a', 'b']))).toEqual([])
    expect(tracker.note(view(['a', 'b']))).toEqual([])
    expect(tracker.note(view(['a'], ['a', 'b']))).toEqual([])
    expect(tracker.note(view(['b'], ['a', 'b']))).toEqual(['b'])
  })

  it('counts a pane opened out of view once it shows', () => {
    const tracker = new OpenedSessionsTracker()
    tracker.note(view(['a']))
    expect(tracker.note(view(['a'], ['a', 'b']))).toEqual([])
    expect(tracker.note(view(['a', 'b']))).toEqual(['b'])
  })
})
