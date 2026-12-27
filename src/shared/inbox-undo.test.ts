import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INBOX_UNDO_MS, InboxUndoQueue } from './inbox-undo'

describe('InboxUndoQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('commits strictly after 6 seconds and updates subscribers', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    const seen: Array<string | null> = []
    queue.subscribe((meta) => seen.push(meta?.label ?? null))

    const commit = vi.fn(async () => {})
    const onCommitted = vi.fn()
    const onUndo = vi.fn()
    const onError = vi.fn()

    queue.schedule({
      id: 'c1',
      meta: { label: 'Done' },
      commit,
      onCommitted,
      onUndo,
      onError,
    })

    expect(queue.current).toEqual({ label: 'Done' })
    expect(commit).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS - 1)
    expect(commit).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(commit).toHaveBeenCalledTimes(1)
    expect(onCommitted).toHaveBeenCalledTimes(1)
    expect(onUndo).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(queue.current).toBeNull()
    expect(seen).toEqual(['Done', null])
  })

  it('cancels without committing when undone within 6 seconds', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    const commit = vi.fn(async () => {})
    const onUndo = vi.fn()
    const onError = vi.fn()

    queue.schedule({
      id: 'c1',
      meta: { label: 'Later' },
      commit,
      onUndo,
      onError,
    })

    await vi.advanceTimersByTimeAsync(3_000)
    expect(queue.undo()).toBe(true)
    expect(queue.undo()).toBe(false)
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(queue.current).toBeNull()

    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS * 2)
    expect(commit).not.toHaveBeenCalled()
  })

  it('flushes the previous item immediately when a second action is scheduled within 6 seconds', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    const order: string[] = []
    const commit1 = vi.fn(async () => {
      order.push('first')
    })
    const commit2 = vi.fn(async () => {
      order.push('second')
    })

    queue.schedule({
      id: 'c1',
      meta: { label: 'First' },
      commit: commit1,
      onUndo: vi.fn(),
      onError: vi.fn(),
    })
    await vi.advanceTimersByTimeAsync(2_000)

    queue.schedule({
      id: 'c2',
      meta: { label: 'Second' },
      commit: commit2,
      onUndo: vi.fn(),
      onError: vi.fn(),
    })
    expect(queue.current).toEqual({ label: 'Second' })

    // First commits immediately while second waits for its full 6s window.
    await Promise.resolve()
    expect(commit1).toHaveBeenCalledTimes(1)
    expect(commit2).not.toHaveBeenCalled()

    // Undoing now cancels ONLY the second item; first was already committed.
    expect(queue.undo()).toBe(true)
    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS)
    expect(commit2).not.toHaveBeenCalled()
    expect(order).toEqual(['first'])
  })

  it('flushes immediately and strictly once across duplicate unload calls (beforeunload + pagehide)', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    let resolveCommit!: () => void
    const commit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCommit = resolve
        }),
    )

    queue.schedule({
      id: 'c1',
      meta: { label: 'Send' },
      commit,
      onUndo: vi.fn(),
      onError: vi.fn(),
    })

    const p1 = queue.flushNow()
    const p2 = queue.flushNow()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(queue.current).toBeNull()

    resolveCommit()
    await Promise.all([p1, p2])
    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS)
    expect(commit).toHaveBeenCalledTimes(1)
  })

  it('invokes onError when the delayed commit fails', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    const err = new Error('Host unreachable')
    const onError = vi.fn()
    const onCommitted = vi.fn()

    queue.schedule({
      id: 'c1',
      meta: { label: 'Send' },
      commit: async () => {
        throw err
      },
      onCommitted,
      onUndo: vi.fn(),
      onError,
    })

    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS)
    expect(onCommitted).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(err)
  })

  it('tracks hasPendingWork continuously across armed and in-flight states', async () => {
    const queue = new InboxUndoQueue<{ label: string }>(INBOX_UNDO_MS)
    const transitions: boolean[] = []
    queue.subscribeWork((pending) => transitions.push(pending))

    let resolveCommit!: () => void
    queue.schedule({
      id: 'c1',
      meta: { label: 'Send' },
      commit: () =>
        new Promise<void>((resolve) => {
          resolveCommit = resolve
        }),
      onUndo: vi.fn(),
      onError: vi.fn(),
    })
    expect(queue.hasPendingWork).toBe(true)
    expect(transitions).toEqual([true])

    // Firing the timer transitions from armed to in-flight without ever dipping to false.
    await vi.advanceTimersByTimeAsync(INBOX_UNDO_MS)
    expect(queue.current).toBeNull()
    expect(queue.hasPendingWork).toBe(true)
    expect(transitions).toEqual([true])

    resolveCommit()
    await queue.flushNow()
    expect(queue.hasPendingWork).toBe(false)
    expect(transitions).toEqual([true, false])
  })
})
