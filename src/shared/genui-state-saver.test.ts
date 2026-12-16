import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenUiState } from './genui'
import { createGenUiStateCoordinator, GENUI_STATE_SAVE_DEBOUNCE_MS } from './genui-state-saver'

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

describe('GenUI state persistence and echo reconciliation (#6338)', () => {
  it('flushes pending debounced edits on unmount and preserves in-flight state across immediate remount', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const saveGate = deferred<void>()
    const saved: GenUiState[] = []

    const first = coordinator.open({
      key: 's1:e1',
      initialState: { text: '' },
      status: 'waiting',
      save: async (state) => {
        saved.push(state)
        await saveGate.promise
      },
    })
    first.attach()

    expect(first.editField('text', 'hello')).toEqual({ text: 'hello' })
    await vi.advanceTimersByTimeAsync(150)
    expect(saved).toHaveLength(0)

    // Unmount within the 400 ms debounce window flushes immediately.
    first.dispose()
    expect(coordinator.hasPendingOrInFlight('s1:e1')).toBe(true)

    // Immediate remount before the host RPC resolves still sees the latest local draft, not stale entry.state.
    const second = coordinator.open({
      key: 's1:e1',
      initialState: { text: '' },
      status: 'waiting',
      save: async (state) => {
        saved.push(state)
      },
    })
    second.attach()
    expect(second.currentDraft()).toEqual({ text: 'hello' })

    // Let the queued flush run and settle.
    await Promise.resolve()
    expect(saved).toEqual([{ text: 'hello' }])
    saveGate.resolve()
    await vi.runAllTimersAsync()
    expect(coordinator.hasPendingOrInFlight('s1:e1')).toBe(false)

    // Matching host echo is absorbed cleanly without clobbering or re-triggering.
    expect(second.syncRemote({ text: 'hello' }, 'waiting')).toBeNull()
    expect(second.currentDraft()).toEqual({ text: 'hello' })
    second.dispose()
  })

  it('handles React StrictMode double-effects without spurious saves or lost edits', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const saved: GenUiState[] = []

    const session = coordinator.open({
      key: 's1:strict',
      initialState: { count: 1 },
      status: 'active',
      save: async (state) => {
        saved.push(state)
      },
    })

    // Initial mount -> StrictMode cleanup -> StrictMode remount with no user edits.
    session.attach()
    session.dispose()
    session.attach()
    await vi.runAllTimersAsync()
    expect(saved).toHaveLength(0)

    // Edit once, then flush via pagehide and unmount: must only persist once.
    session.editField('count', 2)
    await session.flushIfScheduled()
    session.dispose()
    await vi.runAllTimersAsync()
    expect(saved).toEqual([{ count: 2 }])
  })

  it('ignores stale local save echoes while newer edits are pending or in-flight', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const firstSave = deferred<void>()
    const saved: GenUiState[] = []

    const session = coordinator.open({
      key: 's1:echo',
      initialState: { text: '' },
      status: 'waiting',
      save: async (state) => {
        saved.push(state)
        if (saved.length === 1) await firstSave.promise
      },
    })
    session.attach()

    // Edit "A", wait 400 ms for save #1 to fire with delayed host response.
    session.editField('text', 'A')
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    expect(saved).toEqual([{ text: 'A' }])

    // Continue typing "AB" while save #1 is still in flight.
    session.editField('text', 'AB')
    expect(session.currentDraft()).toEqual({ text: 'AB' })

    // Delayed echo for "A" arrives: must NOT revert draftState from "AB" back to "A".
    firstSave.resolve()
    await Promise.resolve()
    expect(session.syncRemote({ text: 'A' }, 'waiting')).toBeNull()
    expect(session.currentDraft()).toEqual({ text: 'AB' })

    // Save #2 fires after debounce and its echo settles cleanly.
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    expect(saved).toEqual([{ text: 'A' }, { text: 'AB' }])
    expect(session.syncRemote({ text: 'AB' }, 'waiting')).toBeNull()
    expect(session.currentDraft()).toEqual({ text: 'AB' })
    session.dispose()
  })

  it('handles A -> AB -> A revert without reverting to stale AB echo', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const saved: GenUiState[] = []

    const session = coordinator.open({
      key: 's1:revert',
      initialState: { text: '' },
      status: 'active',
      save: async (state) => {
        saved.push(state)
      },
    })
    session.attach()

    session.editField('text', 'A')
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)

    session.editField('text', 'AB')
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)

    // User deletes 'B' back to 'A' before either echo reaches the renderer.
    session.editField('text', 'A')
    expect(saved).toEqual([{ text: 'A' }, { text: 'AB' }])

    // FIFO echoes for save #1 ("A") and save #2 ("AB") arrive while save #3 ("A") is pending.
    expect(session.syncRemote({ text: 'A' }, 'active')).toBeNull()
    expect(session.currentDraft()).toEqual({ text: 'A' })
    expect(session.syncRemote({ text: 'AB' }, 'active')).toBeNull()
    expect(session.currentDraft()).toEqual({ text: 'A' })

    // Save #3 fires and converges to "A".
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    expect(saved).toEqual([{ text: 'A' }, { text: 'AB' }, { text: 'A' }])
    expect(session.syncRemote({ text: 'A' }, 'active')).toBeNull()
    session.dispose()
  })

  it('applies genuine agent patchState updates cleanly both when idle and while local edits are dirty', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const saveGate = deferred<void>()
    const saved: GenUiState[] = []

    const session = coordinator.open({
      key: 's1:patch',
      initialState: { text: '', progress: 0 },
      status: 'active',
      save: async (state) => {
        saved.push(state)
        if (saved.length === 1) await saveGate.promise
      },
    })
    session.attach()

    // 1. Clean card receives genuine agent patchState.
    expect(session.syncRemote({ text: '', progress: 25 }, 'active')).toEqual({
      text: '',
      progress: 25,
    })
    expect(session.currentDraft()).toEqual({ text: '', progress: 25 })

    // 2. User types "A" -> save #1 fires; user types "AB" (pending).
    session.editField('text', 'A')
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    session.editField('text', 'AB')

    // Host applies save #1 ("A") AND agent patches progress: 80 before save #2 runs.
    // The merged draft keeps user's "AB" while applying the agent's progress: 80.
    expect(session.syncRemote({ text: 'A', progress: 80 }, 'active')).toEqual({
      text: 'AB',
      progress: 80,
    })
    expect(session.currentDraft()).toEqual({ text: 'AB', progress: 80 })

    // Save #2 must carry the merged state (text: "AB" AND progress: 80) so it does not clobber progress.
    saveGate.resolve()
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    expect(saved).toEqual([
      { text: 'A', progress: 25 },
      { text: 'AB', progress: 80 },
    ])
    session.dispose()
  })

  it('suppresses trailing debounced flushes after submit or dismiss, while recovering if submit fails', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    const saved: GenUiState[] = []

    const session = coordinator.open({
      key: 's1:terminal',
      initialState: { answer: '' },
      status: 'waiting',
      save: async (state) => {
        saved.push(state)
      },
    })
    session.attach()

    // User edits and immediately clicks Submit before the 400 ms debounce fires.
    session.editField('answer', 'yes')
    session.beginTerminalAction()
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS * 2)
    expect(saved).toHaveLength(0)

    // Simulated transient submit error unlocks future edits without firing the cancelled timer.
    session.endTerminalAction(false)
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS * 2)
    expect(saved).toHaveLength(0)

    // User edits again and submits successfully: zero trailing saves even on unmount.
    session.editField('answer', 'yes, confirmed')
    session.beginTerminalAction()
    session.endTerminalAction(true)
    expect(session.editField('answer', 'ignored')).toBeNull()
    session.dispose()
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS * 2)
    expect(saved).toHaveLength(0)

    // Settled remote update still applies final authoritative state.
    const reopened = coordinator.open({
      key: 's1:terminal',
      initialState: { answer: 'yes, confirmed' },
      status: 'submitted',
    })
    expect(reopened.currentDraft()).toEqual({ answer: 'yes, confirmed' })
  })

  it('keeps local edits responsive after a transient save failure and accepts later agent patches', async () => {
    vi.useFakeTimers()
    const coordinator = createGenUiStateCoordinator()
    let calls = 0

    const session = coordinator.open({
      key: 's1:fail',
      initialState: { text: '' },
      status: 'active',
      save: async () => {
        calls++
        if (calls === 1) throw new Error('offline')
      },
    })
    session.attach()

    session.editField('text', 'draft')
    await vi.advanceTimersByTimeAsync(GENUI_STATE_SAVE_DEBOUNCE_MS)
    expect(calls).toBe(1)
    expect(session.currentDraft()).toEqual({ text: 'draft' })

    // A genuine agent update after a failed save is not misclassified as an echo.
    expect(session.syncRemote({ text: 'from-agent' }, 'active')).toEqual({ text: 'from-agent' })
    session.dispose()
  })
})
