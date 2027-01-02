// Pure policy and anti-loop unit tests for Antigravity idle-boundary proactive `/compact`.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Patch } from '@shared/thread'
import {
  AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT,
  AGY_AUTO_COMPACT_RETRY_MIN_TURNS,
  AGY_AUTO_COMPACT_THRESHOLD_PERCENT,
  AgyRunningCompacts,
  classifyAgyCompactText,
  compactsAgy,
  createAgyAutoCompactState,
  createAgyCompactionOutput,
  effectiveAgyContextUsage,
  isAgyContextAboveAutoCompactThreshold,
  observeAgyAutoCompactUsage,
  recordAgyAutoCompactAttempt,
  sentCompact,
  shouldTriggerAgyAutoCompact,
} from './agy-compact'
import type { SessionTarget } from '../connection'
import { newTurnScope, type MapperContext } from '../session-updates'
import { isKnownContextUsage } from '../sessions/compact-usage'

describe('AgyRunningCompacts', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  /** A session whose dividers are kept as they show. */
  function session() {
    const dividers: { id: string; kind: string; status: string; streaming?: boolean }[] = []
    const scope = newTurnScope()
    const context = () => ({
      thread: {
        order: dividers.map(({ id }) => id),
        byId: Object.fromEntries(dividers.map((entry) => [entry.id, entry])),
        session: {},
      },
      scope,
      now: 0,
      nextId: () => `${dividers.length}`,
    })
    const apply = ({ patches }: { patches: Patch[] }) => {
      for (const patch of patches) {
        if (patch.op === 'entry.add') dividers.push(patch.entry as (typeof dividers)[number])
        else if (patch.op === 'entry.update') {
          Object.assign(
            dividers.find(({ id }) => id === patch.id)!,
            patch.changes,
          )
        }
      }
    }
    const target = { context, apply } as unknown as SessionTarget
    return { target, scope, dividers, shown: () => dividers.map(({ status }) => status) }
  }

  it('shows one that was sent at once, and a steered one only after this step', () => {
    const { target, shown } = session()
    const compacts = new AgyRunningCompacts(new Map([['s', target]]))
    compacts.start('s')
    expect(shown()).toEqual(['in_progress'])
    compacts.end('s')
    compacts.end('s', 'failed')
    expect(shown()).toEqual(['completed'])

    compacts.start('s', true)
    expect(shown()).toEqual(['completed'])
    vi.runAllTimers()
    expect(shown()).toEqual(['completed', 'in_progress'])
    // One steered in while it runs has no divider of its own.
    compacts.start('s', true)
    vi.runAllTimers()
    expect(shown()).toEqual(['completed', 'in_progress'])
    compacts.end('s', 'failed')
    expect(shown()).toEqual(['completed', 'failed'])
  })

  it('keeps to one divider below a thought that is still open', () => {
    const { target, scope, dividers } = session()
    dividers.push({ id: 't', kind: 'thought', status: '', streaming: true })
    scope.thoughts.set('t', 0)
    const compacts = new AgyRunningCompacts(new Map([['s', target]]))
    compacts.start('s')
    compacts.end('s')
    expect(dividers.slice(1)).toMatchObject([{ kind: 'compaction', status: 'completed' }])
  })

  it('adds none in place of one that the host ended', () => {
    const { target, dividers, shown } = session()
    const compacts = new AgyRunningCompacts(new Map([['s', target]]))
    compacts.start('s')
    dividers[0]!.status = 'cancelled'
    // Another one is sent while the first is still to answer.
    compacts.start('s')
    expect(shown()).toEqual(['cancelled', 'in_progress'])
    dividers[1]!.status = 'cancelled'
    compacts.end('s')
    expect(shown()).toEqual(['cancelled', 'cancelled'])
  })

  it('adds one that ended before it could show', () => {
    const { target, shown } = session()
    const targets = new Map<string, SessionTarget>()
    const compacts = new AgyRunningCompacts(targets)
    // The session has no target for a moment.
    compacts.start('s', true)
    vi.runAllTimers()
    targets.set('s', target)
    compacts.end('s')
    expect(shown()).toEqual(['completed'])

    // It ends in the step it was steered in, and the next one is steered in right then.
    compacts.start('s', true)
    compacts.end('s')
    let between: string[] = []
    setTimeout(() => (between = shown()), 0)
    compacts.start('s', true)
    vi.runAllTimers()
    // The timer of the first left the second alone, whose message had yet to join the thread.
    expect(between).toEqual(['completed', 'completed'])
    expect(shown()).toEqual(['completed', 'completed', 'in_progress'])
  })

  it('shows none once it is closed', () => {
    const { target, shown } = session()
    const compacts = new AgyRunningCompacts(new Map([['s', target]]))
    compacts.start('s', true)
    compacts.clear()
    vi.runAllTimers()
    compacts.end('s')
    expect(shown()).toEqual([])
  })
})

describe('createAgyCompactionOutput', () => {
  const patches = (...args: [('in_progress' | 'completed' | 'failed')?, string?]) => {
    const usage = { used: 9, size: 10, cost: null, tokens: null }
    const thread = { order: [], byId: {}, session: { usage } }
    const ctx = { thread, scope: newTurnScope(), now: 0, nextId: () => 'new' }
    const output = createAgyCompactionOutput(ctx as unknown as MapperContext, ...args)
    return output.patches.map((patch) => {
      if (patch.op === 'entry.update') return `${patch.id} ${JSON.stringify(patch.changes)}`
      if (patch.op === 'entry.add') return `add ${(patch.entry as { status?: string }).status}`
      return patch.op === 'session.update' && patch.changes.usage?.pending ? 'pending' : patch.op
    })
  }

  it('adds a divider or ends the one it is given, and leaves the usage pending once completed', () => {
    expect(patches()).toEqual(['add completed', 'pending'])
    expect(patches('in_progress')).toEqual(['add in_progress'])
    expect(patches('completed', 'c:1')).toEqual(['c:1 {"status":"completed"}', 'pending'])
    expect(patches('failed', 'c:1')).toEqual(['c:1 {"status":"failed"}'])
  })
})

describe('agy-compact helpers', () => {
  it('checks agy version support and /compact prompt prefix', () => {
    expect(compactsAgy(null)).toBe(false)
    expect(compactsAgy('1.5.8')).toBe(false)
    expect(compactsAgy('1.5.9')).toBe(true)
    expect(compactsAgy('1.5.32')).toBe(true)

    expect(sentCompact([{ type: 'text', text: '/compact' }])).toBe(true)
    expect(sentCompact([{ type: 'text', text: '/compact focus on auth' }])).toBe(true)
    expect(sentCompact([{ type: 'text', text: '/compactor' }])).toBe(false)
    expect(sentCompact([{ type: 'text', text: 'run /compact' }])).toBe(false)

    expect(classifyAgyCompactText('/compact')).toBe('bare')
    expect(classifyAgyCompactText('  /compact \n')).toBe('bare')
    expect(classifyAgyCompactText('/compact focus on auth')).toBe('with_args')
    expect(classifyAgyCompactText('/compactor')).toBeNull()
    expect(classifyAgyCompactText('run /compact')).toBeNull()
    expect(classifyAgyCompactText('')).toBeNull()
  })

  it('evaluates known context usage and the 85% threshold accurately', () => {
    expect(AGY_AUTO_COMPACT_THRESHOLD_PERCENT).toBe(85)
    expect(isKnownContextUsage(null)).toBe(false)
    expect(isKnownContextUsage(undefined)).toBe(false)
    expect(isKnownContextUsage({ used: 0, size: 1_000_000 })).toBe(false)
    expect(isKnownContextUsage({ used: 900_000, size: 0 })).toBe(false)
    expect(isKnownContextUsage({ used: 900_000, size: 1_000_000, pending: true })).toBe(false)
    expect(isKnownContextUsage({ used: Number.NaN, size: 1_000_000 })).toBe(false)
    expect(isKnownContextUsage({ used: 1, size: 1_000_000 })).toBe(true)

    // Exact boundary math without floating-point drift.
    expect(isAgyContextAboveAutoCompactThreshold({ used: 849_999, size: 1_000_000 })).toBe(false)
    expect(isAgyContextAboveAutoCompactThreshold({ used: 850_000, size: 1_000_000 })).toBe(true)
    expect(isAgyContextAboveAutoCompactThreshold({ used: 169_999, size: 200_000 })).toBe(false)
    expect(isAgyContextAboveAutoCompactThreshold({ used: 170_000, size: 200_000 })).toBe(true)
    expect(isAgyContextAboveAutoCompactThreshold({ used: 1_000_000, size: 1_000_000 })).toBe(true)
    expect(
      isAgyContextAboveAutoCompactThreshold({ used: 900_000, size: 1_000_000, pending: true }),
    ).toBe(false)
  })

  it('prefers non-pending session usage and falls back to breakdown only when not pending', () => {
    expect(
      effectiveAgyContextUsage(
        { used: 860_000, size: 1_000_000 },
        { used: 700_000, size: 1_000_000 },
      ),
    ).toEqual({ used: 860_000, size: 1_000_000 })

    expect(
      effectiveAgyContextUsage({ used: 0, size: 1_000_000 }, { used: 880_000, size: 1_000_000 }),
    ).toEqual({ used: 880_000, size: 1_000_000 })

    expect(
      effectiveAgyContextUsage(
        { used: 0, size: 1_000_000, pending: true },
        { used: 880_000, size: 1_000_000 },
      ),
    ).toBeNull()
  })
})

describe('shouldTriggerAgyAutoCompact anti-loop policy', () => {
  it('triggers only on an armed clean turn crossing the threshold', () => {
    const state = createAgyAutoCompactState()
    expect(shouldTriggerAgyAutoCompact(state, { used: 900_000, size: 1_000_000 })).toBe(false)

    state.cleanTurnCount = 1
    state.eligibleTurn = 1
    expect(shouldTriggerAgyAutoCompact(state, { used: 849_999, size: 1_000_000 })).toBe(false)
    expect(shouldTriggerAgyAutoCompact(state, { used: 850_000, size: 1_000_000 })).toBe(true)

    // Consuming eligibility prevents duplicate triggers before another clean turn completes.
    state.eligibleTurn = null
    expect(shouldTriggerAgyAutoCompact(state, { used: 900_000, size: 1_000_000 })).toBe(false)
  })

  it('prevents back-to-back retry loops when /compact fails or fails to reduce usage', () => {
    expect(AGY_AUTO_COMPACT_RETRY_MIN_TURNS).toBe(3)
    expect(AGY_AUTO_COMPACT_RETRY_MIN_GROWTH_PERCENT).toBe(5)

    for (const outcome of ['succeeded', 'failed'] as const) {
      const state = createAgyAutoCompactState()
      state.cleanTurnCount = 1
      state.eligibleTurn = 1
      state.lastAttempt = {
        turnCount: 1,
        baselineUsed: 860_000,
        baselineSize: 1_000_000,
        outcome,
      }

      // Same turn: blocked.
      expect(shouldTriggerAgyAutoCompact(state, { used: 950_000, size: 1_000_000 }), outcome).toBe(
        false,
      )

      // 1-2 turns later: blocked even with higher usage.
      state.cleanTurnCount = 2
      state.eligibleTurn = 2
      expect(shouldTriggerAgyAutoCompact(state, { used: 920_000, size: 1_000_000 }), outcome).toBe(
        false,
      )

      state.cleanTurnCount = 3
      state.eligibleTurn = 3
      expect(shouldTriggerAgyAutoCompact(state, { used: 920_000, size: 1_000_000 }), outcome).toBe(
        false,
      )

      // 3 turns later, but without +5% token growth (still stuck at 860k or +40k): blocked.
      state.cleanTurnCount = 4
      state.eligibleTurn = 4
      expect(shouldTriggerAgyAutoCompact(state, { used: 860_000, size: 1_000_000 }), outcome).toBe(
        false,
      )
      expect(shouldTriggerAgyAutoCompact(state, { used: 909_999, size: 1_000_000 }), outcome).toBe(
        false,
      )

      // 3 turns later AND >= +5% growth (+50k -> 910k): allowed once.
      expect(shouldTriggerAgyAutoCompact(state, { used: 910_000, size: 1_000_000 }), outcome).toBe(
        true,
      )
    }
  })

  it('never retries proactively once a prior non-reducing attempt already reached 100%', () => {
    const state = createAgyAutoCompactState()
    state.cleanTurnCount = 10
    state.eligibleTurn = 10
    state.lastAttempt = {
      turnCount: 1,
      baselineUsed: 1_000_000,
      baselineSize: 1_000_000,
      outcome: 'failed',
    }
    expect(shouldTriggerAgyAutoCompact(state, { used: 1_050_000, size: 1_000_000 })).toBe(false)
  })

  it('clamps required token growth near the top of the context window', () => {
    const state = createAgyAutoCompactState()
    state.cleanTurnCount = 4
    state.eligibleTurn = 4
    state.lastAttempt = {
      turnCount: 1,
      baselineUsed: 980_000,
      baselineSize: 1_000_000,
      outcome: 'failed',
    }
    // Only 20k headroom remains below size, so growth requirement clamps to 20k (1_000_000).
    expect(shouldTriggerAgyAutoCompact(state, { used: 999_999, size: 1_000_000 })).toBe(false)
    expect(shouldTriggerAgyAutoCompact(state, { used: 1_000_000, size: 1_000_000 })).toBe(true)
  })

  it('clears cooldown after real non-pending usage drops below threshold, ignoring pending/zero', () => {
    const state = createAgyAutoCompactState()
    state.cleanTurnCount = 2
    state.eligibleTurn = 2
    state.lastAttempt = {
      turnCount: 1,
      baselineUsed: 860_000,
      baselineSize: 1_000_000,
      outcome: 'succeeded',
    }

    // Pending or zero usage after compaction must NOT reset cooldown.
    observeAgyAutoCompactUsage(state, { used: 0, size: 1_000_000, pending: true })
    observeAgyAutoCompactUsage(state, { used: 0, size: 1_000_000 })
    expect(state.lastAttempt).not.toBeNull()

    // Real positive usage below threshold confirms recovery and clears cooldown.
    observeAgyAutoCompactUsage(state, { used: 220_000, size: 1_000_000 })
    expect(state.lastAttempt).toBeNull()
    expect(shouldTriggerAgyAutoCompact(state, { used: 860_000, size: 1_000_000 })).toBe(true)
  })

  it('allows immediate retry on the next clean turn after abort, but keeps cooldown across window denominator flips', () => {
    const aborted = createAgyAutoCompactState()
    aborted.cleanTurnCount = 1
    aborted.eligibleTurn = 1
    aborted.lastAttempt = {
      turnCount: 1,
      baselineUsed: 860_000,
      baselineSize: 1_000_000,
      outcome: 'aborted',
    }
    // Same turn stays blocked; next clean turn is immediately eligible.
    expect(shouldTriggerAgyAutoCompact(aborted, { used: 860_000, size: 1_000_000 })).toBe(false)
    aborted.cleanTurnCount = 2
    aborted.eligibleTurn = 2
    expect(shouldTriggerAgyAutoCompact(aborted, { used: 860_000, size: 1_000_000 })).toBe(true)

    // Window denominator flip (e.g. SQLite 512K vs ACP 1M on the same model) must NOT bypass
    // cooldown or +5% share growth (real model switches reset AgyAutoCompactState directly).
    const flipped = createAgyAutoCompactState()
    flipped.cleanTurnCount = 2
    flipped.eligibleTurn = 2
    flipped.lastAttempt = {
      turnCount: 1,
      baselineUsed: 440_320, // 86% of 512K
      baselineSize: 512_000,
      outcome: 'failed',
    }
    expect(shouldTriggerAgyAutoCompact(flipped, { used: 900_000, size: 1_000_000 })).toBe(false)
    // After 3 clean turns, +4% growth (90%) is still blocked, while +5% growth (91%) triggers.
    flipped.cleanTurnCount = 4
    flipped.eligibleTurn = 4
    expect(shouldTriggerAgyAutoCompact(flipped, { used: 900_000, size: 1_000_000 })).toBe(false)
    expect(shouldTriggerAgyAutoCompact(flipped, { used: 910_000, size: 1_000_000 })).toBe(true)

    // Pending post-compact baseline adopts the first real measurement across denominator flips.
    const pendingFlip = createAgyAutoCompactState()
    pendingFlip.cleanTurnCount = 1
    pendingFlip.lastAttempt = {
      turnCount: 1,
      baselineUsed: null,
      baselineSize: 512_000,
      outcome: 'succeeded',
    }
    observeAgyAutoCompactUsage(pendingFlip, { used: 880_000, size: 1_000_000 })
    expect(pendingFlip.lastAttempt).toEqual({
      turnCount: 1,
      baselineUsed: 880_000,
      baselineSize: 1_000_000,
      outcome: 'succeeded',
    })
  })

  it('honors a custom thresholdPercent and stops triggering when disabled (null)', () => {
    const state = createAgyAutoCompactState()
    state.cleanTurnCount = 1
    state.eligibleTurn = 1

    expect(
      shouldTriggerAgyAutoCompact(
        state,
        { used: 699_999, size: 1_000_000 },
        { thresholdPercent: 70 },
      ),
    ).toBe(false)
    expect(
      shouldTriggerAgyAutoCompact(
        state,
        { used: 700_000, size: 1_000_000 },
        { thresholdPercent: 70 },
      ),
    ).toBe(true)

    expect(
      shouldTriggerAgyAutoCompact(
        state,
        { used: 990_000, size: 1_000_000 },
        { thresholdPercent: null },
      ),
    ).toBe(false)
    expect(isAgyContextAboveAutoCompactThreshold({ used: 990_000, size: 1_000_000 }, null)).toBe(
      false,
    )

    // Recovery check respects the configured threshold and clears cooldown when turned off.
    state.lastAttempt = {
      turnCount: 1,
      baselineUsed: 750_000,
      baselineSize: 1_000_000,
      outcome: 'failed',
    }
    observeAgyAutoCompactUsage(state, { used: 720_000, size: 1_000_000 }, 70)
    expect(state.lastAttempt).not.toBeNull()
    observeAgyAutoCompactUsage(state, { used: 690_000, size: 1_000_000 }, 70)
    expect(state.lastAttempt).toBeNull()
  })

  it('records post-compact usage on success, clears cooldown once below threshold, and avoids locking after 100% success', () => {
    // 1. Successful compaction at 100% that drops below threshold clears lastAttempt immediately.
    const dropped = createAgyAutoCompactState()
    dropped.cleanTurnCount = 1
    recordAgyAutoCompactAttempt(dropped, {
      turnCount: 1,
      outcome: 'succeeded',
      preUsage: { used: 1_000_000, size: 1_000_000 },
      postUsage: { used: 220_000, size: 1_000_000 },
    })
    expect(dropped.lastAttempt).toBeNull()
    dropped.cleanTurnCount = 2
    dropped.eligibleTurn = 2
    expect(shouldTriggerAgyAutoCompact(dropped, { used: 860_000, size: 1_000_000 })).toBe(true)

    // 2. Successful compaction at 100% that only reduces to 90% records post-compact 90% baseline, not 100%.
    const partial = createAgyAutoCompactState()
    partial.cleanTurnCount = 1
    recordAgyAutoCompactAttempt(partial, {
      turnCount: 1,
      outcome: 'succeeded',
      preUsage: { used: 1_000_000, size: 1_000_000 },
      postUsage: { used: 900_000, size: 1_000_000 },
    })
    expect(partial.lastAttempt).toEqual({
      turnCount: 1,
      baselineUsed: 900_000,
      baselineSize: 1_000_000,
      outcome: 'succeeded',
    })
    partial.cleanTurnCount = 4
    partial.eligibleTurn = 4
    expect(shouldTriggerAgyAutoCompact(partial, { used: 949_999, size: 1_000_000 })).toBe(false)
    expect(shouldTriggerAgyAutoCompact(partial, { used: 950_000, size: 1_000_000 })).toBe(true)

    // 3. Successful compaction at 100% with pending post-compact usage does not retain pre-compact 100%,
    //    guards against immediate loops, and adopts the first real post-compact measurement.
    const pending = createAgyAutoCompactState()
    pending.cleanTurnCount = 1
    recordAgyAutoCompactAttempt(pending, {
      turnCount: 1,
      outcome: 'succeeded',
      preUsage: { used: 1_000_000, size: 1_000_000 },
      postUsage: null,
    })
    expect(pending.lastAttempt).toEqual({
      turnCount: 1,
      baselineUsed: null,
      baselineSize: 1_000_000,
      outcome: 'succeeded',
    })
    observeAgyAutoCompactUsage(pending, { used: 880_000, size: 1_000_000 })
    expect(pending.lastAttempt?.baselineUsed).toBe(880_000)
    pending.cleanTurnCount = 2
    pending.eligibleTurn = 2
    expect(shouldTriggerAgyAutoCompact(pending, { used: 880_000, size: 1_000_000 })).toBe(false)
    pending.cleanTurnCount = 4
    pending.eligibleTurn = 4
    expect(shouldTriggerAgyAutoCompact(pending, { used: 930_000, size: 1_000_000 })).toBe(true)

    // 4. Failed compaction at 100% keeps 100% baseline and blocks retry loops.
    const failed = createAgyAutoCompactState()
    failed.cleanTurnCount = 1
    recordAgyAutoCompactAttempt(failed, {
      turnCount: 1,
      outcome: 'failed',
      preUsage: { used: 1_000_000, size: 1_000_000 },
      postUsage: null,
    })
    failed.cleanTurnCount = 10
    failed.eligibleTurn = 10
    expect(shouldTriggerAgyAutoCompact(failed, { used: 1_000_000, size: 1_000_000 })).toBe(false)
  })
})
