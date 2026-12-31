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

  it("keeps a long frame's scripts by our own names only", () => {
    const frame = { cat: 'loaf', at: now, ms: 320, blockMs: 270, view: 'session' }
    const { records } = parseRendererPerfBatch(
      [
        {
          ...frame,
          forcedMs: 120.4,
          lastAction: 'view.session',
          lastActionAgoMs: 42,
          heapMb: 412,
          scripts: [
            {
              ms: 300,
              forcedMs: 120,
              file: 'thread-D4.js',
              pos: 12,
              fn: 'draw',
              by: 'DIV.onclick',
            },
            { ms: 9, file: '/Users/ann/plan.js', pos: 3, fn: 'plan', by: 'H2#plan.onclick' },
            { ms: 8, file: 'thread-D4.js', fn: 'My plan', by: 'kettu-app://app/plan' },
            { ms: 7, file: 'fourth.js' },
          ],
        },
        // Fields that are not what they should be go alone, and an age needs its action.
        { ...frame, forcedMs: 'x', heapMb: -1, scripts: 'plan', lastActionAgoMs: 42 },
      ],
      now,
    )
    expect(records).toEqual([
      {
        ...frame,
        forcedMs: 120,
        lastAction: 'view.session',
        lastActionAgoMs: 42,
        heapMb: 412,
        scripts: [
          { ms: 300, forcedMs: 120, file: 'thread-D4.js', pos: 12, fn: 'draw', by: 'DIV.onclick' },
          { ms: 9 },
          { ms: 8, file: 'thread-D4.js' },
        ],
      },
      frame,
    ])
  })

  it('keeps what a page holds and its first content to numbers and known names', () => {
    const memory = {
      cat: 'memory',
      at: now,
      view: 'session',
      reason: 'timer',
      upMin: 90,
      nodes: 9_000,
      sessions: 8,
      entries: 2_400,
      longestSession: 900,
      keptSessions: 2,
      caches: { runs: 120 },
    }
    const launch = { cat: 'launch', at: now, view: 'session', shown: 'session', ms: 4_100 }
    const res = parseRendererPerfBatch(
      [
        { ...memory, heapMb: 512, caches: { runs: 120, '/Users/ann/plan': 3, webCards: 'plan' } },
        launch,
        { ...memory, reason: 'plan' },
        { ...launch, shown: 'My plan' },
      ],
      now,
    )
    expect(res).toEqual({ records: [{ ...memory, heapMb: 512 }, launch], rejected: 2 })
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

  it('validates span, patch, and worker records while stripping unsafe labels', () => {
    const res = parseRendererPerfBatch(
      [
        {
          cat: 'span',
          at: now,
          name: 'session.switch',
          totalMs: 420.4,
          rpcMs: 280.2,
          applyMs: 18.6,
          paintMs: 121.6,
          cacheHit: 'miss',
          count: 180,
          streaming: true,
          view: 'session',
        },
        {
          cat: 'span',
          at: now,
          name: 'view.switch',
          totalMs: 310,
          paintMs: 310,
          fromView: 'session',
          view: 'settings',
        },
        {
          cat: 'patch',
          at: now,
          winMs: 5000,
          batches: 20,
          patches: 140,
          totalApplyMs: 85,
          maxApplyMs: 36,
          maxBatch: 18,
          refetchCount: 1,
          view: 'session',
        },
        {
          cat: 'worker',
          at: now,
          winMs: 5000,
          kind: 'highlight',
          count: 12,
          queueMaxMs: 45,
          execP95Ms: 110,
          execMaxMs: 230,
          totalExecMs: 890,
          cacheHits: 40,
          view: 'session',
        },
        {
          cat: 'span',
          at: now,
          name: 'bad name with spaces',
          totalMs: 50,
          view: 'session',
        },
      ],
      now,
    )

    expect(res.rejected).toBe(1)
    expect(res.records).toHaveLength(4)
    expect(res.records[0]).toMatchObject({
      cat: 'span',
      name: 'session.switch',
      totalMs: 420,
      rpcMs: 280,
      applyMs: 19,
      paintMs: 122,
      cacheHit: 'miss',
      count: 180,
      streaming: true,
    })
    expect(res.records[2]).toMatchObject({ cat: 'patch', maxApplyMs: 36, refetchCount: 1 })
    expect(res.records[3]).toMatchObject({ cat: 'worker', kind: 'highlight', cacheHits: 40 })
  })
})
