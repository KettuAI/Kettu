import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PerfOpRing, PerfWindowAggregator } from './perf-node'
import {
  addLogSecret,
  flushLog,
  openProcessLog,
  removeLogSecret,
  resetProcessLogForTests,
  setLogRedactorForTests,
  setPerfSampling,
  writePerfRecord,
} from './process-log'
import { createRedactor } from './redact'

const dirs: string[] = []

afterEach(async () => {
  resetProcessLogForTests()
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('perf-node and perf log redaction', () => {
  it('writes no perf log file until a record is emitted and redacts secrets + home paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-perf-log-'))
    dirs.push(dir)
    const secret = 'sk-perf-secret-token-xyz123456'
    addLogSecret(secret)
    setLogRedactorForTests(createRedactor({ home: '/Users/alice', secrets: () => [secret] }))

    openProcessLog({ dir, name: 'main', echo: false })
    await flushLog()
    const before = await readdir(dir)
    expect(before.some((f) => f.startsWith('perf-'))).toBe(false)

    // PerfWindowAggregator produces zero writes while perfSampling is off.
    const agg = new PerfWindowAggregator({ target: 'main', cat: 'ipc.win', windowMs: 50 })
    agg.record('settings:get', 12)
    agg.flush()
    await flushLog()
    expect((await readdir(dir)).some((f) => f.startsWith('perf-'))).toBe(false)

    // L0 slow record writes lazily and goes through the redactor.
    writePerfRecord('main', 'ipc.slow', {
      channel: 'test:op',
      ms: 350,
      note: `/Users/alice/work Bearer ${secret}`,
    })
    await flushLog()
    removeLogSecret(secret)

    const content = await readFile(path.join(dir, 'perf-main.log'), 'utf8')
    expect(content).not.toContain(secret)
    expect(content).not.toContain('/Users/alice')
    expect(content).toContain('"cat":"ipc.slow"')
    expect(content).toContain('"ms":350')

    // Turning perfSampling on enables windowed aggregation and flushes cleanly when disabled.
    setPerfSampling(true)
    agg.record('sessions.open', 120, { queueMs: 10, bytes: 2048 })
    agg.record('sessions.open', 340, { queueMs: 25, bytes: 4096, error: true })
    setPerfSampling(false)
    await flushLog()
    agg.dispose()

    const updated = await readFile(path.join(dir, 'perf-main.log'), 'utf8')
    const lines = updated
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    const win = lines.find((l) => l['cat'] === 'ipc.win')
    expect(win).toBeDefined()
    expect(win?.['total']).toBe(2)
    expect(win?.['errs']).toBe(1)
  })

  it('tracks in-flight and bounded recent operations in PerfOpRing', () => {
    const ring = new PerfOpRing(2)
    const t1 = ring.start('sessions.open', 'window', 'p1.1', 100)
    const t2 = ring.start('git.status', 'window', 'p1.2', 120)
    const t3 = ring.start('files.read', 'dev-1', 'p2.1', 150)

    expect(ring.activeCount).toBe(3)
    expect(ring.oldestActiveMs(250)).toBe(150)

    ring.finish(t1, 140)
    ring.finish(t2, 200, 'timeout')
    ring.finish(t3, 210)

    const snap = ring.snapshot(250)
    expect(snap.inFlight).toEqual([])
    expect(snap.recent).toHaveLength(2)
    expect(snap.recent[0]).toMatchObject({ method: 'git.status', ms: 80, error: 'timeout' })
    expect(snap.recent[1]).toMatchObject({ method: 'files.read', ms: 60 })
  })
})
