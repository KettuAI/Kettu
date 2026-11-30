import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextPollDelayMs } from './github'
import {
  BOARD_REFERENCE_PENDING_MS,
  BOARD_REFERENCE_REFRESH_MS,
  createReferenceWatcher,
  REFERENCE_REFRESH_MS,
} from './references'
import type { PullRequest } from '@shared/git'

function makePr(pending: boolean): PullRequest {
  return {
    owner: 'acme',
    repo: 'app',
    number: 1,
    title: 'Test PR',
    state: 'open',
    url: 'https://github.com/acme/app/pull/1',
    head: 'feat/1',
    base: 'main',
    checks: {
      state: pending ? 'pending' : 'passing',
      passed: pending ? 0 : 1,
      failed: 0,
      pending: pending ? 1 : 0,
      runs: [],
    },
    review: null,
    mergeable: 'clean',
    author: { login: 'dev', name: 'Dev', bot: false },
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    createdAt: 1_000_000,
    mergedAt: null,
    closedAt: null,
    updatedAt: 1_000_000,
  }
}

describe('tiered git/reference refresh cadence', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('refreshes board pending refs at 30s, board steady refs at 60s, and keeps non-board refs cached for 5m', async () => {
    vi.useFakeTimers()
    let clock = 1_000_000
    const boardPending = 'https://github.com/acme/app/pull/1'
    const boardSteady = 'https://github.com/acme/app/pull/2'
    const background = 'https://github.com/acme/app/pull/3'

    const entries = new Map<string, { at: number; live: boolean; pending?: boolean }>([
      [boardPending, { at: clock - BOARD_REFERENCE_PENDING_MS - 1_000, live: true, pending: true }],
      [boardSteady, { at: clock - BOARD_REFERENCE_PENDING_MS - 1_000, live: true, pending: false }],
      [background, { at: clock - 4 * 60_000, live: true, pending: true }],
    ])

    const read = vi.fn<(url: string, fresh?: boolean) => Promise<void>>(async (url) => {
      const prev = entries.get(url)
      if (prev) entries.set(url, { ...prev, at: clock })
    })

    const watcher = createReferenceWatcher({
      now: () => clock,
      cached: (url) => entries.get(url),
      read,
    })

    // On watch start: board items >= 30s refresh immediately with fresh=true;
    // background item aged 4m (< 5m REFERENCE_SHOWN_MS) stays cached!
    watcher.watch('sub-1', [background, boardSteady, boardPending], [boardSteady, boardPending])
    await vi.runAllTicks()
    await Promise.resolve()

    expect(read).toHaveBeenCalledTimes(2)
    expect(read.mock.calls[0]).toEqual([boardSteady, true])
    expect(read.mock.calls[1]).toEqual([boardPending, true])
    read.mockClear()

    // After 30s: only boardPending (pending=true -> 30s) is due; boardSteady (60s) & background (5m) wait.
    clock += BOARD_REFERENCE_PENDING_MS
    await vi.advanceTimersByTimeAsync(15_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith(boardPending, true)
    read.mockClear()

    // After another 30s (total 60s since initial read): boardSteady hits 60s; background hits 5m REFERENCE_REFRESH_MS.
    clock += BOARD_REFERENCE_REFRESH_MS - BOARD_REFERENCE_PENDING_MS
    await vi.advanceTimersByTimeAsync(30_000)
    expect(REFERENCE_REFRESH_MS).toBe(5 * 60_000)
    expect(read.mock.calls.some(([u, fresh]) => u === boardSteady && fresh === true)).toBe(true)
    expect(read.mock.calls.some(([u, fresh]) => u === background && fresh === false)).toBe(true)

    watcher.stop()
  })

  it('polls live session branch PRs at 30s while checks are pending and 60s once settled', () => {
    expect(nextPollDelayMs(null)).toBe(60_000)
    expect(nextPollDelayMs(makePr(true))).toBe(30_000)
    expect(nextPollDelayMs(makePr(false))).toBe(60_000)
  })
})
