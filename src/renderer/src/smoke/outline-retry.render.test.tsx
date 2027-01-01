import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEntry, ThreadState } from '@shared/thread'
import { forgetOutline, invalidateOutlines } from '@renderer/features/session/outline/outline-cache'
import { useOutline } from '@renderer/features/session/outline/use-outline'
import { shareSignatureSlot } from '@renderer/features/session/thread-items'
import { useThreadsStore } from '@renderer/stores/threads'

const originalAgents = window.kettu.agents

afterEach(() => {
  cleanup()
  Object.assign(window.kettu, { agents: originalAgents })
  useThreadsStore.setState({ replicas: {} })
  forgetOutline('s-recover')
  forgetOutline('s-bounded')
  forgetOutline('s-cancel')
  forgetOutline('s-next')
  forgetOutline('s-reconnect')
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function buildThreadState(sessionId: string, entries: ThreadEntry[]): ThreadState {
  const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
  return {
    session: { id: sessionId } as ThreadState['session'],
    order: entries.map((entry) => entry.id),
    byId,
  }
}

function seedThread(
  sessionId: string,
  entries: ThreadEntry[],
  older: number | null = 5,
  shareWith?: ThreadState,
) {
  const state = buildThreadState(sessionId, entries)
  if (shareWith) shareSignatureSlot(shareWith, state)
  useThreadsStore.setState((s) => ({
    replicas: {
      ...s.replicas,
      [sessionId]: {
        state,
        older,
        gap: null,
      } as never,
    },
  }))
  return state
}

describe('useOutline bounded retry after transient failure', () => {
  it('recovers unloaded outline rows after a transient failure even when streaming entries leave userIds unchanged', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let calls = 0
    const request = vi.fn((method: string) => {
      if (method !== 'sessions.outline') return Promise.resolve({})
      calls++
      if (calls === 1) return Promise.reject(new Error('transient disconnect'))
      return Promise.resolve({
        entries: [
          { entryId: 'u0', pos: 0, text: 'Earlier turn', title: null, body: null, at: 1 },
          { entryId: 'u1', pos: 5, text: 'Loaded turn', title: null, body: null, at: 2 },
        ],
      })
    })
    Object.assign(window.kettu, { agents: { request } })

    const u1 = {
      id: 'u1',
      kind: 'user',
      content: [{ type: 'text', text: 'Loaded turn' }],
      at: 2,
    } as unknown as ThreadEntry
    seedThread('s-recover', [u1], 5)

    const { result } = renderHook(() => useOutline('s-recover'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(calls).toBe(1)
    expect(result.current.rows).toHaveLength(1)

    // 1. Structural agent entry addition (unshared snapshot, matching production entry.add) keeps userIds stable.
    const a1: ThreadEntry = {
      id: 'a1',
      kind: 'agent',
      markdown: 'Streaming...',
      attachments: [],
      streaming: true,
      at: 3,
    }
    let state2!: ThreadState
    act(() => {
      state2 = seedThread('s-recover', [u1, a1], 5)
    })

    // 2. Append-only streaming update links shareSignatureSlot BEFORE setState so the selector takes the O(1) fast path.
    const a1More: ThreadEntry = { ...a1, markdown: 'Streaming... more' }
    const state3 = buildThreadState('s-recover', [u1, a1More])
    shareSignatureSlot(state2, state3)
    const orderVal = state3.order
    let orderReads = 0
    Object.defineProperty(state3, 'order', {
      get: () => {
        orderReads++
        return orderVal
      },
      enumerable: true,
      configurable: true,
    })
    act(() => {
      useThreadsStore.setState((s) => ({
        replicas: {
          ...s.replicas,
          's-recover': { state: state3, older: 5, gap: null } as never,
        },
      }))
    })
    expect(orderReads).toBe(0)
    expect(calls).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(calls).toBe(2)
    expect(result.current.rows.map((r) => r.entryId)).toEqual(['u0', 'u1'])
  })

  it('restarts outline fetching on host reconnect cache invalidation even after retries exhausted and userIds stayed unchanged', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let online = false
    let calls = 0
    const request = vi.fn((method: string) => {
      if (method !== 'sessions.outline') return Promise.resolve({})
      calls++
      if (!online) return Promise.reject(new Error('host offline'))
      return Promise.resolve({
        entries: [
          { entryId: 'u0', pos: 0, text: 'Older turn', title: null, body: null, at: 1 },
          { entryId: 'u1', pos: 5, text: 'Current turn', title: null, body: null, at: 2 },
        ],
      })
    })
    Object.assign(window.kettu, { agents: { request } })

    const u1 = {
      id: 'u1',
      kind: 'user',
      content: [{ type: 'text', text: 'Current turn' }],
      at: 2,
    } as unknown as ThreadEntry
    seedThread('s-reconnect', [u1], 5)

    const { result } = renderHook(() => useOutline('s-reconnect'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(calls).toBe(4)
    expect(result.current.rows).toHaveLength(1)

    // Host reconnects: rewatchAll calls invalidateOutlines(only) while cache is still null and
    // reloads a fresh snapshot with the exact same userIds.
    online = true
    act(() => {
      invalidateOutlines((id) => id === 's-reconnect')
      seedThread('s-reconnect', [u1], 5)
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(calls).toBe(5)
    expect(result.current.rows.map((r) => r.entryId)).toEqual(['u0', 'u1'])
  })

  it('bounds retries to three attempts on persistent failure', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = vi.fn((method: string) =>
      method === 'sessions.outline' ? Promise.reject(new Error('offline')) : Promise.resolve({}),
    )
    Object.assign(window.kettu, { agents: { request } })

    const u1 = {
      id: 'u1',
      kind: 'user',
      content: [{ type: 'text', text: 'Only turn' }],
      at: 1,
    } as unknown as ThreadEntry
    seedThread('s-bounded', [u1], 5)

    renderHook(() => useOutline('s-bounded'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    // Initial attempt + 3 exponential retries (1s, 2s, 4s) = 4 total calls.
    expect(request.mock.calls.filter(([m]) => m === 'sessions.outline')).toHaveLength(4)
  })

  it('cancels pending retries on session switch and unmount', async () => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const requestedFor: string[] = []
    const request = vi.fn((method: string, params?: { sessionId?: string }) => {
      if (method !== 'sessions.outline') return Promise.resolve({})
      if (params?.sessionId) requestedFor.push(params.sessionId)
      return Promise.reject(new Error('offline'))
    })
    Object.assign(window.kettu, { agents: { request } })

    const u1 = {
      id: 'u1',
      kind: 'user',
      content: [{ type: 'text', text: 'Turn' }],
      at: 1,
    } as unknown as ThreadEntry
    seedThread('s-cancel', [u1], 5)
    seedThread('s-next', [u1], 5)

    const { rerender, unmount } = renderHook(({ id }: { id: string }) => useOutline(id), {
      initialProps: { id: 's-cancel' },
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(requestedFor).toEqual(['s-cancel'])

    rerender({ id: 's-next' })
    await act(async () => {
      await Promise.resolve()
    })
    unmount()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(requestedFor).toEqual(['s-cancel', 's-next'])
  })
})
