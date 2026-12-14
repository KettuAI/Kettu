import { describe, expect, it } from 'vitest'
import { botDeliveryMerged, botDeliveryWaits, type BotDelivery } from '@shared/bot-delivery'
import {
  deliveryCleaned,
  deliveryFromReport,
  deliveryMerged,
  deliveryNextText,
  type BotDeliveryReport,
} from './delivery'

const BASE_REPORT: BotDeliveryReport = {
  summary: 'Shipped feature',
  checks: [{ name: 'Tests', ok: true, count: 4 }],
  checksMs: 1200,
  rule: null,
  steps: [],
}

describe('bot delivery state transitions (#5613)', () => {
  it('keeps merge: done steps on rule-less cards and clears waiting state', () => {
    const initial = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'main', added: 10, removed: 2, files: 1, uncommitted: 0 },
      1000,
    )
    expect(botDeliveryWaits(initial)).toBe(true)
    expect(botDeliveryMerged(initial)).toBe(false)
    expect(initial.steps).toEqual([])

    // Reused work session merges locally and reports merge: done without a card button choice.
    const mergedReport: BotDeliveryReport = {
      ...BASE_REPORT,
      steps: [{ kind: 'merge', state: 'done', into: 'main' }],
    }
    const updated = deliveryFromReport(
      initial,
      mergedReport,
      { base: 'main', added: 0, removed: 0, files: 0, uncommitted: 0 },
      2000,
    )
    expect(botDeliveryMerged(updated)).toBe(true)
    expect(botDeliveryWaits(updated)).toBe(false)
    expect(updated.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'todo' },
    ])
    expect(deliveryNextText(updated)).toContain('The change is merged')
  })

  it('converges a waiting card as merged even when worktree cleanup is deferred', () => {
    const waiting: BotDelivery = {
      summary: 'Feature A',
      checks: [],
      checksMs: null,
      rule: null,
      steps: [],
      base: 'main',
      added: 5,
      removed: 0,
      files: 1,
      stoppedAt: 1500,
      reportedAt: 1000,
    }
    expect(botDeliveryWaits(waiting)).toBe(true)

    const merged = deliveryMerged(waiting)
    expect(botDeliveryMerged(merged)).toBe(true)
    expect(botDeliveryWaits(merged)).toBe(false)
    expect(merged.cleanedAt).toBeUndefined()
    expect(merged.stoppedAt).toBeUndefined()
    expect(merged.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'todo' },
    ])

    // Once the worktree is removed later, cleanup moves to done and cleanedAt is stamped.
    const cleaned = deliveryCleaned(merged, 3000, true)
    expect(botDeliveryMerged(cleaned)).toBe(true)
    expect(botDeliveryWaits(cleaned)).toBe(false)
    expect(cleaned.cleanedAt).toBe(3000)
    expect(cleaned.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'done' },
    ])
  })

  it('adds merge: done when cleaning a merged rule-less card directly', () => {
    const waiting = deliveryFromReport(
      undefined,
      BASE_REPORT,
      { base: 'main', added: 8, removed: 1, files: 2, uncommitted: 0 },
      1000,
    )
    const cleaned = deliveryCleaned(waiting, 2500, true)
    expect(botDeliveryMerged(cleaned)).toBe(true)
    expect(botDeliveryWaits(cleaned)).toBe(false)
    expect(cleaned.cleanedAt).toBe(2500)
    expect(cleaned.steps).toEqual([
      { kind: 'merge', state: 'done', into: 'main' },
      { kind: 'cleanup', state: 'done' },
    ])
  })
})
