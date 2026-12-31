// Pure policy and anti-loop unit tests for Antigravity idle-boundary proactive `/compact`.

import { afterEach, describe, expect, it, vi } from 'vitest'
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
  afterEach(() => vi.useRealTimers())

  it('shows each command once, and none that was taken back, ended or closed by then', () => {
    vi.useFakeTimers()
    const shown: string[] = []
    const thread = { order: [], byId: {} }
    const context = () => ({ thread, scope: newTurnScope(), now: 0, nextId: () => 'e:1' })
    const targetOf = (id: string) =>
      ({ context, apply: () => shown.push(id) }) as unknown as SessionTarget
    const compacts = new AgyRunningCompacts((id) => (id === 'ended' ? undefined : targetOf(id)))
    for (const id of ['twice', 'twice', 'taken back', 'ended']) compacts.add(id)
    expect(compacts.delete('taken back')).toBe(true)
    vi.runAllTimers()
    expect(shown).toEqual(['twice'])

    compacts.add('closed')
    compacts.clear()
    vi.runAllTimers()
    expect(shown).toEqual(['twice'])
    expect(compacts.delete('closed')).toBe(false)

    // One that was stopped is still known, however often, until its prompt ends.
    compacts.add('stopped')
    for (const id of ['stopped', 'stopped', 'unknown']) compacts.stop(id)
    vi.runAllTimers()
    expect(shown).toEqual(['twice'])
    expect(['stopped', 'stopped', 'unknown'].map((id) => compacts.delete(id))).toEqual([
      null,
      false,
      false,
    ])
  })
})

describe('createAgyCompactionOutput', () => {
  const usage = { used: 9, size: 10, cost: null, tokens: null }
  /** The patches in a thread of these entries, each with what it changes. */
  const patches = (kinds: string[], ...args: [('completed' | 'failed')?, boolean?]) => {
    const entries = kinds.map((kind, at) => {
      const [name, status] = kind.split(' ')
      return { kind: name, id: `e:${at}`, status }
    })
    const byId = Object.fromEntries(entries.map((entry) => [entry.id, entry]))
    const thread = { order: Object.keys(byId), byId, session: { usage } }
    const ctx = { thread, scope: newTurnScope(), now: 0, nextId: () => 'new' }
    const output = createAgyCompactionOutput(ctx as unknown as MapperContext, ...args)
    return output.patches.map((patch) => {
      if (patch.op === 'entry.update') return `${patch.id} ${JSON.stringify(patch.changes)}`
      if (patch.op === 'entry.add') return `add ${(patch.entry as { status?: string }).status}`
      return patch.op === 'session.update' && patch.changes.usage?.pending ? 'pending' : patch.op
    })
  }

  it("ends the last turn's running compaction, else adds one unless told not to", () => {
    const running = ['compaction completed', 'turn_end', 'user', 'compaction in_progress', 'tool']
    expect(patches(running)).toEqual(['e:3 {"status":"completed"}', 'pending'])
    expect(patches(running, 'completed', false)).toEqual(['e:3 {"status":"completed"}', 'pending'])
    expect(patches(running, 'failed')).toEqual(['e:3 {"status":"failed"}'])
    for (const none of [
      ['user'],
      ['compaction in_progress', 'turn_end'],
      ['compaction cancelled'],
    ]) {
      expect(patches(none)).toEqual(['add completed', 'pending'])
      expect(patches(none, 'completed', false)).toEqual([])
    }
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
