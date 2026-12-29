import { describe, expect, it } from 'vitest'
import { parseRendererPerfBatch } from './perf'

describe('parseRendererPerfBatch', () => {
  const now = 1_700_000_000_000

  it('accepts valid frame, loaf, interaction, and dom records', () => {
    const result = parseRendererPerfBatch(
      [
        {
          cat: 'frame',
          at: now - 1000,
          winMs: 5000,
          frames: 300,
          over20: 12,
          over50: 3,
          over100: 1,
          p50: 16.4,
          p95: 34.8,
          max: 118.2,
          hitchMs: 240.6,
          view: 'session',
        },
        {
          cat: 'loaf',
          at: now - 500,
          ms: 215.4,
          blockMs: 165.2,
          layoutMs: 90.1,
          view: 'session',
          lastAction: 'view.session',
          script: 'markdown.js:renderBlock',
        },
        {
          cat: 'interaction',
          at: now - 200,
          kind: 'pointerdown',
          ms: 142,
          inputDelay: 25,
          processMs: 92,
          presentMs: 25,
          view: 'settings',
        },
        {
          cat: 'dom',
          at: now,
          nodes: 9400,
          heapUsedMb: 185,
          heapLimitMb: 4096,
          sessions: 14,
          entries: 1200,
          longestSession: 320,
          images: 18,
          canvases: 2,
          view: 'session',
        },
      ],
      now,
    )

    expect(result.rejected).toBe(0)
    expect(result.records).toEqual([
      {
        cat: 'frame',
        at: now - 1000,
        winMs: 5000,
        frames: 300,
        over20: 12,
        over50: 3,
        over100: 1,
        p50: 16,
        p95: 35,
        max: 118,
        hitchMs: 241,
        view: 'session',
      },
      {
        cat: 'loaf',
        at: now - 500,
        ms: 215,
        blockMs: 165,
        layoutMs: 90,
        view: 'session',
        lastAction: 'view.session',
        script: 'markdown.js:renderBlock',
      },
      {
        cat: 'interaction',
        at: now - 200,
        kind: 'pointerdown',
        ms: 142,
        inputDelay: 25,
        processMs: 92,
        presentMs: 25,
        view: 'settings',
      },
      {
        cat: 'dom',
        at: now,
        nodes: 9400,
        heapUsedMb: 185,
        heapLimitMb: 4096,
        sessions: 14,
        entries: 1200,
        longestSession: 320,
        images: 18,
        canvases: 2,
        view: 'session',
      },
    ])
  })

  it('rejects non-arrays, unknown categories, negative/non-finite numbers, and unsafe text', () => {
    expect(parseRendererPerfBatch('bad', now)).toEqual({ records: [], rejected: 1 })

    const res = parseRendererPerfBatch(
      [
        { cat: 'unknown', at: now, view: 'session' },
        { cat: 'loaf', at: now, ms: -5, blockMs: 10, view: 'session' },
        { cat: 'loaf', at: now, ms: Number.NaN, blockMs: 10, view: 'session' },
        { cat: 'loaf', at: now, ms: 120, blockMs: 70, view: 'user prompt text with spaces' },
        {
          cat: 'loaf',
          at: now - 10 * 60_000,
          ms: 240,
          blockMs: 190,
          view: 'session',
          // Unsafe text/paths in optional fields are stripped rather than persisted.
          lastAction: 'contains spaces and secret',
          script: '/Users/alice/secret/project file.ts',
        },
      ],
      now,
    )

    expect(res.rejected).toBe(4)
    expect(res.records).toEqual([
      {
        cat: 'loaf',
        at: now,
        ms: 240,
        blockMs: 190,
        view: 'session',
      },
    ])
  })

  it('caps oversized batches to 64 records', () => {
    const batch = Array.from({ length: 80 }, () => ({
      cat: 'loaf',
      at: now,
      ms: 210,
      blockMs: 160,
      view: 'session',
    }))
    const res = parseRendererPerfBatch(batch, now)
    expect(res.records).toHaveLength(64)
    expect(res.rejected).toBe(16)
  })
})
