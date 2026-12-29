// When a worktree whose cleanup something held up is looked at again, and when no more.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BotRequest } from '@shared/bots'
import { DeliveryActions } from './delivery-actions'
import { HeldCleanups } from './held-cleanups'
import { HELD_CLEANUP_CHECK_MS } from './manager-timings'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

/**
 * Moves the clock one check at a time and lets each check finish. The async timers of Vitest wait
 * for a real timer at every step: a day is 17,280 of them, over 15 s on a busy machine.
 */
async function advance(ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += HELD_CLEANUP_CHECK_MS) {
    vi.advanceTimersByTime(HELD_CLEANUP_CHECK_MS)
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
}

function setup() {
  const request = {
    id: 'req-1',
    botId: 'bot-1',
    sessionId: 's-1',
    targetHostId: null,
    status: 'delivered',
    archivedAt: null,
    endedAt: Date.now(),
    updatedAt: Date.now(),
  } as BotRequest
  const state = { worktree: true, goesOn: false }
  const deliveryCleaning = new Set<string>()
  type Remove = (
    request: BotRequest,
    why: string,
    options?: { onUnread?: () => void },
  ) => Promise<'removed' | 'merged_kept' | 'kept' | 'gone'>
  const remove = vi.fn<Remove>(async () => 'kept')
  const goesOn = vi.fn(() => state.goesOn)
  const disposed = vi.fn(() => false)
  const requests = new Map([[request.id, request]])
  const actions = new DeliveryActions({
    deps: { log: () => {}, sessions: { isSessionRunning: () => false } },
    requests,
    deliveryCleaning,
    cleanedUndeliveredWorktrees: new Set(),
    now: () => Date.now(),
    disposed,
    requestHasWorktree: () => state.worktree,
    goesOn,
    removeWorkWorktree: remove,
    saveRuntimeSoon: () => {},
  } as unknown as ConstructorParameters<typeof DeliveryActions>[0])
  const { heldCleanups } = actions
  heldCleanups.restore([request.id])
  return { request, state, deliveryCleaning, remove, goesOn, disposed, heldCleanups }
}

describe('a held cleanup', () => {
  it.each(['session', 'worktree'])('is over once its work has no %s', async (what) => {
    const h = setup()
    if (what === 'session') h.request.sessionId = null
    else h.state.worktree = false
    await advance(MINUTE)
    expect(h.heldCleanups.snapshot()).toEqual([])
    expect(h.remove).not.toHaveBeenCalled()
    const checks = h.disposed.mock.calls.length
    await advance(DAY)
    expect(h.disposed).toHaveBeenCalledTimes(checks)
    expect(h.remove).not.toHaveBeenCalled()
  })

  it('is looked at ever less often while something goes on in it, and then goes', async () => {
    const h = setup()
    h.state.goesOn = true
    await advance(DAY)
    expect(h.goesOn.mock.calls.length).toBeLessThan(110)
    expect(h.heldCleanups.snapshot()).toEqual(['req-1'])
    expect(h.remove).not.toHaveBeenCalled()
    h.state.goesOn = false
    h.remove.mockResolvedValue('merged_kept')
    await advance(16 * MINUTE)
    expect(h.remove).toHaveBeenCalledOnce()
  })

  it('waits while another cleanup of it runs', async () => {
    const h = setup()
    h.deliveryCleaning.add('req-1')
    await advance(MINUTE)
    expect(h.heldCleanups.snapshot()).toEqual(['req-1'])
    expect(h.remove).not.toHaveBeenCalled()
  })

  it.each(['answers so', 'throws'])(
    'stays listed while its worktree cannot be looked at, which %s',
    async (how) => {
      const h = setup()
      h.remove.mockImplementation(async (_request, _why, options) => {
        options?.onUnread?.()
        if (how === 'throws') throw new Error('git did not answer')
        return 'kept'
      })
      await advance(DAY)
      expect(h.heldCleanups.snapshot()).toEqual(['req-1'])
      expect(h.remove.mock.calls.length).toBeLessThan(110)
      h.remove.mockResolvedValue('kept')
      await advance(16 * MINUTE)
      expect(h.heldCleanups.snapshot()).toEqual([])
    },
  )
})

it('never comes sooner than set, and backs off when a look changes nothing', async () => {
  const request = { status: 'delivered', endedAt: Date.now(), updatedAt: Date.now() } as BotRequest
  const cleanUp = vi.fn(async () => {})
  const held = new HeldCleanups({
    requests: { get: () => request, recall: async () => {} } as never,
    now: () => Date.now(),
    disposed: () => false,
    log: () => {},
    inUse: () => null,
    cleanUp,
    changed: () => {},
  })
  for (let i = 0; i < 6; i++) held.wait('req-1', true)
  held.wait('req-1', false)
  await advance(2 * MINUTE)
  expect(cleanUp).not.toHaveBeenCalled()
  await advance(MINUTE)
  expect(cleanUp).toHaveBeenCalledOnce()
  await advance(DAY)
  expect(cleanUp.mock.calls.length).toBeLessThan(110)
  held.stop()
})
