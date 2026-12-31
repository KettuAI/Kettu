import { describe, expect, it } from 'vitest'
import { formatPerfSummaryText, summarizePerfLogs } from './perf-summary'

describe('summarizePerfLogs', () => {
  it('returns null when no performance records are present', () => {
    expect(summarizePerfLogs([])).toBeNull()
    expect(summarizePerfLogs(['not-json', '{"level":"info","message":"hello"}'])).toBeNull()
  })

  it('aggregates metrics and ranks suspects across renderer, GPU, host, DB, and memory', () => {
    const t0 = Date.parse('2026-12-30T00:00:00.000Z')
    const line = (offsetSec: number, proc: string, cat: string, fields: Record<string, unknown>) =>
      JSON.stringify({
        time: new Date(t0 + offsetSec * 1000).toISOString(),
        mono: offsetSec * 1000,
        process: proc,
        cat,
        ...fields,
      })

    const lines = [
      line(0, 'main', 'env', {
        platform: 'darwin',
        arch: 'arm64',
        cpuCores: 12,
        totalMemGb: 32,
        axEnabled: true,
        gpuStatus: { gpu_compositing: 'enabled', '2d_canvas': 'enabled' },
      }),
      line(1, 'agent-host', 'scale', {
        activeSessions: 42,
        archivedSessions: 600,
        projects: 8,
        dbMb: 512.4,
      }),
      line(2, 'main', 'startup', {
        stages: { appStart: 50, appReady: 180, agentHostReady: 420, firstInteractive: 760 },
      }),
      line(5, 'main', 'proc', {
        winMs: 5000,
        elLagMax: 240,
        eluPct: 45,
        rssMb: 180,
        heapUsedMb: 70,
        gcCount: 2,
        gcMs: 12,
        appMetrics: [
          { role: 'Browser', count: 1, cpuPct: 12, memMb: 180 },
          { role: 'Tab', count: 1, cpuPct: 86, memMb: 420 },
          { role: 'GPU', count: 1, cpuPct: 58, memMb: 460 },
        ],
      }),
      line(10, 'agent-host', 'proc', {
        winMs: 5000,
        elLagMax: 320,
        eluPct: 84,
        rssMb: 200,
        heapUsedMb: 110,
        gcCount: 5,
        gcMs: 640,
      }),
      line(20, 'agent-host', 'proc', {
        winMs: 5000,
        elLagMax: 40,
        eluPct: 20,
        rssMb: 390,
        heapUsedMb: 250,
        gcCount: 1,
        gcMs: 20,
      }),
      line(12, 'renderer', 'frame', {
        winMs: 5000,
        frames: 240,
        over20: 45,
        over50: 14,
        over100: 4,
        p50: 17,
        p95: 62,
        max: 195,
        hitchMs: 920,
        view: 'session',
      }),
      line(13, 'renderer', 'loaf', {
        ms: 280,
        blockMs: 230,
        layoutMs: 140,
        view: 'session',
        lastAction: 'view.session',
        script: 'markdown.js:parse',
      }),
      line(14, 'renderer', 'dom', {
        nodes: 12_400,
        heapUsedMb: 430,
        heapLimitMb: 4096,
        sessions: 12,
        entries: 2400,
        longestSession: 800,
        images: 20,
        canvases: 1,
        view: 'session',
      }),
      line(15, 'agent-host', 'rpc.slow', {
        method: 'sessions.open',
        client: 'window',
        ms: 680,
        queueMs: 20,
        bytes: 0,
      }),
      line(15, 'main', 'ipc.slow', {
        channel: 'themes:read-components',
        ms: 340,
        ok: true,
      }),
      line(16, 'agent-host', 'db.slow', {
        db: 'threads',
        op: 'reader.page',
        ms: 240,
        queueMs: 120,
        ok: true,
      }),
      line(17, 'agent-host', 'git.win', {
        winMs: 5000,
        total: 35,
        maxConc: 6,
        top: [{ k: 'status:status', n: 35, p95: 420, max: 1800, totalMs: 9200 }],
      }),
      line(18, 'agent-host', 'pacer.win', {
        winMs: 5000,
        batches: 24,
        rawPatches: 190,
        coalescedPatches: 48,
        bytes: 98_000,
        maxBatchBytes: 18_000,
      }),
      line(19, 'main', 'unresponsive', { window: 1, durationMs: 3200 }),
    ]

    const summary = summarizePerfLogs(lines)
    expect(summary).not.toBeNull()
    expect(summary!.recordCount).toBe(lines.length)
    expect(summary!.range.durationSec).toBe(20)
    expect(summary!.alerts.map((a) => a.code)).toEqual(
      expect.arrayContaining(['accessibility_enabled', 'high_dom_nodes']),
    )

    const buckets = new Set(summary!.suspects.map((s) => s.bucket))
    expect(buckets).toEqual(
      new Set([
        'renderer_js',
        'style_layout_ax',
        'gpu_compositor',
        'agent_host_event_loop',
        'main_process_blocking',
        'sqlite_contention',
        'memory_gc_pressure',
      ]),
    )

    expect(summary!.renderer.frames.hitchMsPerSec).toBe(184)
    expect(summary!.renderer.loaf.topGroups[0]?.script).toBe('markdown.js:parse')
    expect(summary!.hotPaths.rpc[0]?.key).toBe('sessions.open')
    expect(summary!.hotPaths.ipc[0]?.key).toBe('themes:read-components')
    expect(summary!.hotPaths.db[0]?.key).toBe('threads:reader.page')
    expect(summary!.hotPaths.git.totalSpawns).toBe(35)
    expect(summary!.hotPaths.pacer.coalescedPatches).toBe(48)
    expect(summary!.startup['firstInteractive']).toBe(760)
    expect(summary!.incidents).toHaveLength(1)

    const text = formatPerfSummaryText(summary!)
    expect(text).toContain('Suspected Root Causes:')
    expect(text).toContain('sessions.open')
    expect(text).toContain('accessibility_enabled')
  })

  it('summarizes session switches, view switches, patch flushes, and worker pools', () => {
    const t0 = Date.parse('2026-12-30T01:00:00.000Z')
    const line = (offsetSec: number, cat: string, fields: Record<string, unknown>) =>
      JSON.stringify({
        time: new Date(t0 + offsetSec * 1000).toISOString(),
        mono: offsetSec * 1000,
        process: 'renderer',
        cat,
        ...fields,
      })

    const summary = summarizePerfLogs([
      line(1, 'span', {
        name: 'session.switch',
        totalMs: 480,
        rpcMs: 320,
        applyMs: 20,
        paintMs: 140,
        cacheHit: 'miss',
        count: 250,
        streaming: false,
        view: 'session',
      }),
      line(2, 'span', {
        name: 'session.switch',
        totalMs: 290,
        rpcMs: 0,
        applyMs: 0,
        paintMs: 290,
        cacheHit: 'replica',
        count: 250,
        streaming: true,
        view: 'session',
      }),
      line(3, 'span', {
        name: 'view.switch',
        totalMs: 360,
        paintMs: 360,
        fromView: 'session',
        view: 'settings',
      }),
      line(4, 'patch', {
        winMs: 5000,
        batches: 18,
        patches: 120,
        totalApplyMs: 92,
        maxApplyMs: 42,
        maxBatch: 15,
        refetchCount: 2,
        view: 'session',
      }),
      line(5, 'worker', {
        winMs: 5000,
        kind: 'highlight',
        count: 10,
        cacheHits: 24,
        queueMaxMs: 30,
        execP95Ms: 160,
        execMaxMs: 280,
        totalExecMs: 950,
        view: 'session',
      }),
    ])

    expect(summary).not.toBeNull()
    const { spans } = summary!.renderer
    expect(spans.sessionSwitch.count).toBe(2)
    expect(spans.sessionSwitch.maxMs).toBe(480)
    expect(spans.sessionSwitch.avgRpcMs).toBe(160)
    expect(spans.sessionSwitch.byCacheHit['miss']).toEqual({ count: 1, avgMs: 480, maxMs: 480 })
    expect(spans.sessionSwitch.byCacheHit['replica']).toEqual({ count: 1, avgMs: 290, maxMs: 290 })
    expect(spans.viewSwitch.slowest[0]).toMatchObject({
      fromView: 'session',
      toView: 'settings',
      maxMs: 360,
    })
    expect(spans.patchApply).toMatchObject({ batches: 18, maxApplyMs: 42, refetchCount: 2 })
    expect(spans.workers['highlight']).toMatchObject({
      count: 10,
      cacheHits: 24,
      execMaxMs: 280,
    })

    const text = formatPerfSummaryText(summary!)
    expect(text).toContain('Session Switch:')
    expect(text).toContain('session -> settings')
    expect(text).toContain('Patch Apply:')
    expect(text).toContain('Worker (highlight):')
  })

  it('takes the last start alone, and lists what was held and started', () => {
    const t0 = Date.parse('2026-12-30T02:00:00.000Z')
    const line = (minute: number, proc: string, cat: string, fields: Record<string, unknown>) =>
      JSON.stringify({
        time: new Date(t0 + minute * 60_000).toISOString(),
        mono: minute * 60_000,
        process: proc,
        cat,
        ...fields,
      })
    const held = { upMin: 30, nodes: 9_000, sessions: 8, entries: 2_400, keptSessions: 2 }

    const summary = summarizePerfLogs([
      line(0, 'main', 'startup', {
        stages: { firstInteractive: 900, sessionPainted: 5_000 },
        took: { themes: 40, account: 7 },
      }),
      line(60, 'main', 'startup', { stages: { firstInteractive: 800 }, took: { themes: 30 } }),
      line(60, 'agent-host', 'startup', { loadMs: 300, totalMs: 700, took: { construct: 90 } }),
      line(90, 'renderer', 'memory', { ...held, reason: 'timer', heapMb: 512, hostHeapMb: 640 }),
      line(120, 'agent-host', 'spawns', { minutes: 60, git: { focus: 4, timer: 2 } }),
      line(180, 'agent-host', 'spawns', { minutes: 60, git: { timer: 3 }, gh: { timer: 1 } }),
    ])!

    expect(summary.startup).toEqual({ firstInteractive: 800 })
    expect(summary.startupTook).toEqual({ main: { themes: 30 }, 'agent-host': { construct: 90 } })
    expect(summary.memory).toEqual([
      expect.objectContaining({ reason: 'timer', heapMb: 512, processMb: null, hostHeapMb: 640 }),
    ])
    expect(summary.started).toEqual({
      minutes: 120,
      byKind: { git: { focus: 4, timer: 5 }, gh: { timer: 1 } },
    })
    const text = formatPerfSummaryText(summary)
    expect(text).toContain('Slowest Startup Steps of main (ms): themes=30')
    expect(text).toContain('heap=512MB, process=?MB, host heap=640MB')
    expect(text).toContain('git: focus=4, timer=5')
  })
})
