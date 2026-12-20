import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { requestsSummaryMetric } from '@shared/model-requests'
import { antigravityModelRequests } from '../model-requests/antigravity'
import type { RequestsTarget } from '../model-requests/reader'
import { agyStepReader, readAgyDbStepSupplement } from './agy-metrics'
import { DEFAULT_AGY_APP_DATA_DIR } from './agy-store'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function varint(value: number | bigint): Buffer {
  let n = typeof value === 'bigint' ? value : BigInt(value)
  const out: number[] = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) b |= 0x80
    out.push(b)
  } while (n > 0n)
  return Buffer.from(out)
}

function fVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 0n), varint(value)])
}

function fBytes(field: number, payload: Buffer): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 2n), varint(payload.length), payload])
}

function fStr(field: number, text: string): Buffer {
  return fBytes(field, Buffer.from(text, 'utf8'))
}

function encodeTimestampMs(ms: number): Buffer {
  const sec = Math.floor(ms / 1000)
  const nanos = (ms % 1000) * 1_000_000
  return Buffer.concat([fVarint(1, sec), ...(nanos > 0 ? [fVarint(2, nanos)] : [])])
}

function encodeUsage(opts: {
  modelEnum?: number
  input?: number
  output?: number
  cacheRead?: number
  requestId?: string
  thinking?: number
}): Buffer {
  const parts: Buffer[] = []
  if (opts.modelEnum !== undefined) parts.push(fVarint(1, opts.modelEnum))
  if (opts.input !== undefined) parts.push(fVarint(2, opts.input))
  if (opts.output !== undefined) parts.push(fVarint(3, opts.output))
  if (opts.cacheRead !== undefined) parts.push(fVarint(5, opts.cacheRead))
  if (opts.requestId !== undefined) parts.push(fStr(7, opts.requestId))
  if (opts.thinking !== undefined) parts.push(fVarint(9, opts.thinking))
  return Buffer.concat(parts)
}

function encodeGenRow(opts: {
  modelEnum?: number
  usage?: Buffer
  responseModel?: string
  extraModelEnum?: string
  displayName?: string
  ttftSec?: number
  streamSec?: number
}): Buffer {
  const parts: Buffer[] = []
  if (opts.modelEnum !== undefined) parts.push(fVarint(3, opts.modelEnum))
  if (opts.usage) parts.push(fBytes(4, opts.usage))
  if (opts.ttftSec !== undefined) parts.push(fBytes(11, fVarint(1, opts.ttftSec)))
  if (opts.streamSec !== undefined) parts.push(fBytes(12, fVarint(1, opts.streamSec)))
  if (opts.responseModel !== undefined) parts.push(fStr(19, opts.responseModel))
  if (opts.extraModelEnum !== undefined) {
    parts.push(fBytes(20, Buffer.concat([fStr(1, 'model_enum'), fStr(2, opts.extraModelEnum)])))
  }
  if (opts.displayName !== undefined) parts.push(fStr(21, opts.displayName))
  return fBytes(1, Buffer.concat(parts))
}

function encodeStepRow(opts: {
  stepIndex: number
  sessionId: string
  genMetadataIdx?: number
  createdAtMs?: number
  finishedGeneratingAtMs?: number
  completedAtMs?: number
  usage?: Buffer
  generatorModelEnum?: number
}): Buffer {
  const parts: Buffer[] = []
  if (opts.createdAtMs !== undefined) parts.push(fBytes(1, encodeTimestampMs(opts.createdAtMs)))
  if (opts.finishedGeneratingAtMs !== undefined) {
    parts.push(fBytes(7, encodeTimestampMs(opts.finishedGeneratingAtMs)))
  }
  if (opts.completedAtMs !== undefined) parts.push(fBytes(8, encodeTimestampMs(opts.completedAtMs)))
  if (opts.usage) parts.push(fBytes(9, opts.usage))
  if (opts.generatorModelEnum !== undefined) parts.push(fVarint(11, opts.generatorModelEnum))
  const stepInfoParts = [fVarint(2, opts.stepIndex), fStr(4, opts.sessionId)]
  if (opts.genMetadataIdx !== undefined) stepInfoParts.push(fVarint(3, opts.genMetadataIdx))
  parts.push(fBytes(20, Buffer.concat(stepInfoParts)))
  return Buffer.concat(parts)
}

async function writeTranscript(
  home: string,
  sessionId: string,
  lines: Record<string, unknown>[],
): Promise<void> {
  const dir = path.join(
    home,
    '.gemini',
    DEFAULT_AGY_APP_DATA_DIR,
    'brain',
    sessionId,
    '.system_generated',
    'logs',
  )
  await mkdir(dir, { recursive: true })
  await writeFile(
    path.join(dir, 'transcript.jsonl'),
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
  )
}

async function writeConversationDb(
  home: string,
  sessionId: string,
  setup: (db: DatabaseSync) => void,
): Promise<void> {
  const convDir = path.join(home, '.gemini', DEFAULT_AGY_APP_DATA_DIR, 'conversations')
  await mkdir(convDir, { recursive: true })
  const db = new DatabaseSync(path.join(convDir, `${sessionId}.db`))
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    `)
    setup(db)
  } finally {
    db.close()
  }
}

function requestsTarget(sessionId: string): RequestsTarget {
  return {
    agentId: 'antigravity',
    cwd: '/repo',
    acpSessionId: sessionId,
    configDir: null,
    parentAcpSessionId: null,
  }
}

describe('agyStepReader responseModel priority', () => {
  it('prefers authoritative SQLite responseModel over client transcript model', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-metrics-resp-'))
    tempDirs.push(home)
    const sessionId = '11111111-1111-1111-1111-111111111111'

    await writeTranscript(home, sessionId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        model: 'gemini-4-neon',
        input_tokens: 1_200,
        cache_read_tokens: 4_800,
        output_tokens: 350,
      },
    ])

    const usage = encodeUsage({
      modelEnum: 1535,
      input: 1_200,
      output: 350,
      cacheRead: 4_800,
      requestId: 'req-1',
      thinking: 120,
    })
    await writeConversationDb(home, sessionId, (db) => {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        encodeGenRow({
          modelEnum: 1535,
          usage,
          responseModel: 'gemini-4-neon-exp-0412',
          extraModelEnum: 'MODEL_PLACEHOLDER_M535',
        }),
      )
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        encodeStepRow({
          stepIndex: 1,
          sessionId,
          usage,
          generatorModelEnum: 1535,
        }),
      )
    })

    const sup = await readAgyDbStepSupplement(sessionId, 1, home, DEFAULT_AGY_APP_DATA_DIR)
    expect(sup?.responseModel).toBe('gemini-4-neon-exp-0412')
    expect(sup?.model).toBe('gemini-4-neon-exp-0412')

    const step = await agyStepReader(home)(sessionId)
    expect(step?.model).toBe('gemini-4-neon-exp-0412')
    expect(step?.thinking).toBe(120)
  })

  it('prefers authoritative SQLite responseModel even when transcript held a statically mapped placeholder', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-metrics-static-ph-'))
    tempDirs.push(home)
    const sessionId = '11111111-1111-1111-1111-222222222222'

    await writeTranscript(home, sessionId, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        model: 'MODEL_PLACEHOLDER_M535',
        input_tokens: 900,
        cache_read_tokens: 2_100,
        output_tokens: 200,
      },
    ])

    const usage = encodeUsage({
      modelEnum: 1535,
      input: 900,
      output: 200,
      cacheRead: 2_100,
      requestId: 'req-static-ph',
    })
    await writeConversationDb(home, sessionId, (db) => {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        encodeGenRow({
          modelEnum: 1535,
          usage,
          responseModel: 'gemini-4-neon-routed-v2',
        }),
      )
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        encodeStepRow({ stepIndex: 1, sessionId, usage }),
      )
    })

    const step = await agyStepReader(home)(sessionId)
    expect(step?.model).toBe('gemini-4-neon-routed-v2')
  })

  it('falls back to client transcript model when SQLite responseModel is absent or a placeholder', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-metrics-fallback-'))
    tempDirs.push(home)

    for (const [suffix, responseModel] of [
      ['333333333333', undefined],
      ['444444444444', 'MODEL_PLACEHOLDER_M999'],
      ['555555555555', 'MODEL_PLACEHOLDER_M532'],
      ['666666666666', 'MODEL_UNSPECIFIED'],
    ] as const) {
      const sessionId = `22222222-2222-2222-2222-${suffix}`
      await writeTranscript(home, sessionId, [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-10T10:00:05Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 500,
          cache_read_tokens: 1_500,
          output_tokens: 180,
        },
      ])

      const usage = encodeUsage({
        modelEnum: 1535,
        input: 500,
        output: 180,
        cacheRead: 1_500,
        requestId: `req-${suffix}`,
      })
      await writeConversationDb(home, sessionId, (db) => {
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
          0,
          encodeGenRow({
            modelEnum: 1535,
            usage,
            ...(responseModel !== undefined ? { responseModel } : {}),
            displayName: 'Gemini 4 Neon (XHigh)',
          }),
        )
        db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
          1,
          15,
          3,
          encodeStepRow({ stepIndex: 1, sessionId, usage, generatorModelEnum: 1535 }),
        )
      })

      const step = await agyStepReader(home)(sessionId)
      expect(step?.model).toBe('gemini-4-neon-xhigh')
    }
  })

  it('resolves unknown transcript placeholder via SQLite placeholder map when responseModel is missing', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-metrics-phmap-'))
    tempDirs.push(home)
    const sessionId = '33333333-3333-3333-3333-111111111111'

    await writeTranscript(home, sessionId, [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        model: 'MODEL_PLACEHOLDER_M999',
        input_tokens: 600,
        cache_read_tokens: 1_200,
        output_tokens: 150,
      },
    ])

    const priorUsage = encodeUsage({
      modelEnum: 1999,
      input: 400,
      output: 100,
      cacheRead: 800,
      requestId: 'req-prior',
    })
    const stepUsage = encodeUsage({
      modelEnum: 1999,
      input: 600,
      output: 150,
      cacheRead: 1_200,
      requestId: 'req-current',
    })
    await writeConversationDb(home, sessionId, (db) => {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        encodeGenRow({
          modelEnum: 1999,
          usage: priorUsage,
          responseModel: 'gemini-5-krypton',
          extraModelEnum: 'MODEL_PLACEHOLDER_M999',
        }),
      )
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        2,
        15,
        3,
        encodeStepRow({
          stepIndex: 2,
          sessionId,
          genMetadataIdx: 1,
          usage: stepUsage,
          generatorModelEnum: 1999,
        }),
      )
    })

    const step = await agyStepReader(home)(sessionId)
    expect(step?.model).toBe('gemini-5-krypton')
  })
})

describe('antigravityModelRequests DB enrichment', () => {
  it('prioritizes valid SQLite responseModel over client transcript model and preserves fallbacks', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-req-model-'))
    tempDirs.push(home)
    const sessionId = '44444444-4444-4444-4444-111111111111'

    await writeTranscript(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-10T10:00:00Z',
        content: 'Inspect models',
      },
      // Step 1: client logical model overridden by authoritative server responseModel.
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:02Z',
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 2_000,
        output_tokens: 300,
        content: 'step 1',
      },
      // Step 2: placeholder responseModel must not overwrite client logical model.
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:05Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1_100,
        cache_read_tokens: 2_100,
        output_tokens: 310,
        content: 'step 2',
      },
      // Step 3: missing responseModel must not overwrite client logical model with static enum fallback.
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:08Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 1_200,
        cache_read_tokens: 2_200,
        output_tokens: 320,
        content: 'step 3',
      },
      // Step 4: unknown placeholder in transcript resolves via gen_metadata dynamic placeholder map.
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-10T10:00:11Z',
        model: 'MODEL_PLACEHOLDER_M999',
        input_tokens: 1_300,
        cache_read_tokens: 2_300,
        output_tokens: 330,
        content: 'step 4',
      },
    ])

    const u1 = encodeUsage({
      modelEnum: 1535,
      input: 1_000,
      output: 300,
      cacheRead: 2_000,
      requestId: 'req-1',
      thinking: 140,
    })
    const u2 = encodeUsage({
      modelEnum: 1535,
      input: 1_100,
      output: 310,
      cacheRead: 2_100,
      requestId: 'req-2',
      thinking: 160,
    })
    const u3 = encodeUsage({
      modelEnum: 1535,
      input: 1_200,
      output: 320,
      cacheRead: 2_200,
      requestId: 'req-3',
      thinking: 200,
    })
    const u4 = encodeUsage({
      modelEnum: 1999,
      input: 1_300,
      output: 330,
      cacheRead: 2_300,
      requestId: 'req-4',
    })
    const uSeed = encodeUsage({
      modelEnum: 1999,
      input: 100,
      output: 50,
      cacheRead: 200,
      requestId: 'req-seed',
    })

    await writeConversationDb(home, sessionId, (db) => {
      const insGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
      insGen.run(
        0,
        encodeGenRow({
          modelEnum: 1999,
          usage: uSeed,
          responseModel: 'gemini-5-krypton',
          extraModelEnum: 'MODEL_PLACEHOLDER_M999',
        }),
      )
      insGen.run(
        1,
        encodeGenRow({
          modelEnum: 1535,
          usage: u1,
          responseModel: 'gemini-4-neon-internal-05',
          extraModelEnum: 'MODEL_PLACEHOLDER_M535',
        }),
      )
      insGen.run(
        2,
        encodeGenRow({
          modelEnum: 1535,
          usage: u2,
          responseModel: 'MODEL_PLACEHOLDER_M532',
        }),
      )
      insGen.run(
        3,
        encodeGenRow({
          modelEnum: 1535,
          usage: u3,
          displayName: 'Gemini 4 Neon (XHigh)',
        }),
      )

      const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
      insStep.run(
        1,
        15,
        3,
        encodeStepRow({ stepIndex: 1, sessionId, genMetadataIdx: 1, usage: u1 }),
      )
      insStep.run(
        2,
        15,
        3,
        encodeStepRow({ stepIndex: 2, sessionId, genMetadataIdx: 2, usage: u2 }),
      )
      insStep.run(
        3,
        15,
        3,
        encodeStepRow({ stepIndex: 3, sessionId, genMetadataIdx: 3, usage: u3 }),
      )
      insStep.run(
        4,
        15,
        3,
        encodeStepRow({
          stepIndex: 4,
          sessionId,
          genMetadataIdx: 99,
          usage: u4,
          generatorModelEnum: 1999,
        }),
      )
    })

    const reader = antigravityModelRequests({ home })
    const page = await reader.page(requestsTarget(sessionId), null)
    const reqs = page?.turns[0]?.requests ?? []
    expect(reqs.map((r) => r.model)).toEqual([
      'gemini-4-neon-internal-05',
      'gemini-4-neon-xhigh',
      'gemini-4-neon-xhigh',
      'gemini-5-krypton',
    ])

    const summary = await reader.summary(requestsTarget(sessionId))
    expect(summary?.costUsd).toBeNull()
    expect(summary?.tokens?.reasoning).toBe(500)
    expect(
      requestsSummaryMetric({
        source: summary!.source,
        costUsd: summary!.costUsd,
        tokens: summary!.tokens,
      }),
    ).toEqual({ kind: 'reasoning', tokens: 500 })
  })

  it('calibrates sentAt from meta.createdAtMs when transcript flush timestamp is >= finishedGeneratingAtMs or later', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-req-timing-'))
    tempDirs.push(home)
    const sessionId = '55555555-5555-5555-5555-111111111111'

    const base = Date.parse('2026-12-10T10:00:00.000Z')
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString()

    await writeTranscript(home, sessionId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: iso(0),
        content: 'Measure latency',
      },
      // Step 1: transcript flushed AFTER finishedGeneratingAtMs (+6000ms > +4500ms).
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(6_000),
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        content: 'after finish',
      },
      // Step 2: transcript flushed AT finishedGeneratingAtMs (+14_500ms === +14_500ms).
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(14_500),
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 1_000,
        output_tokens: 250,
        content: 'at finish',
      },
      // Step 3: transcript timestamp mid-generation (+23_000ms between createdAt +20_000ms and end +25_200ms).
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(23_000),
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 2_000,
        output_tokens: 300,
        content: 'mid generation',
      },
      // Step 4: transcript missing created_at entirely.
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 3_000,
        output_tokens: 350,
        content: 'missing created_at',
      },
      // Step 5: transcript timestamp earlier than createdAtMs (e.g. whole-second truncation) stays intact.
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(40_000),
        model: 'gemini-4-neon',
        input_tokens: 1_000,
        cache_read_tokens: 4_000,
        output_tokens: 400,
        content: 'earlier transcript timestamp',
      },
    ])

    await writeConversationDb(home, sessionId, (db) => {
      const insStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
      insStep.run(
        1,
        15,
        3,
        encodeStepRow({
          stepIndex: 1,
          sessionId,
          createdAtMs: base + 1_000,
          finishedGeneratingAtMs: base + 4_500,
        }),
      )
      insStep.run(
        2,
        15,
        3,
        encodeStepRow({
          stepIndex: 2,
          sessionId,
          createdAtMs: base + 10_000,
          finishedGeneratingAtMs: base + 14_500,
        }),
      )
      insStep.run(
        3,
        15,
        3,
        encodeStepRow({
          stepIndex: 3,
          sessionId,
          createdAtMs: base + 20_000,
          finishedGeneratingAtMs: base + 25_200,
        }),
      )
      insStep.run(
        4,
        15,
        3,
        encodeStepRow({
          stepIndex: 4,
          sessionId,
          createdAtMs: base + 30_000,
          completedAtMs: base + 33_750,
        }),
      )
      insStep.run(
        5,
        15,
        3,
        encodeStepRow({
          stepIndex: 5,
          sessionId,
          createdAtMs: base + 40_250,
          finishedGeneratingAtMs: base + 44_000,
        }),
      )
    })

    const reader = antigravityModelRequests({ home })
    const page = await reader.page(requestsTarget(sessionId), null)
    const turn = page!.turns[0]!
    expect(turn.startedAt).toBe(base)

    const [r1, r2, r3, r4, r5] = turn.requests
    expect(r1?.sentAt).toBe(base + 1_000)
    expect(r1?.endedAt).toBe(base + 4_500)
    expect(r1!.endedAt! - r1!.sentAt!).toBe(3_500)

    expect(r2?.sentAt).toBe(base + 10_000)
    expect(r2?.endedAt).toBe(base + 14_500)
    expect(r2!.endedAt! - r2!.sentAt!).toBe(4_500)

    expect(r3?.sentAt).toBe(base + 20_000)
    expect(r3?.endedAt).toBe(base + 25_200)
    expect(r3!.endedAt! - r3!.sentAt!).toBe(5_200)

    expect(r4?.sentAt).toBe(base + 30_000)
    expect(r4?.endedAt).toBe(base + 33_750)
    expect(r4!.endedAt! - r4!.sentAt!).toBe(3_750)

    expect(r5?.sentAt).toBe(base + 40_000)
    expect(r5?.endedAt).toBe(base + 44_000)
    expect(r5!.endedAt! - r5!.sentAt!).toBe(4_000)
  })

  it('calibrates synthetic turn.startedAt when a page begins mid-turn with a late flush timestamp', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-req-midturn-'))
    tempDirs.push(home)
    const sessionId = '66666666-6666-6666-6666-111111111111'

    const base = Date.parse('2026-12-10T10:00:00.000Z')
    await writeTranscript(home, sessionId, [
      {
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(base + 8_000).toISOString(),
        model: 'gemini-4-neon',
        input_tokens: 800,
        cache_read_tokens: 1_200,
        output_tokens: 150,
        content: 'continued turn',
      },
    ])

    await writeConversationDb(home, sessionId, (db) => {
      db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        7,
        15,
        3,
        encodeStepRow({
          stepIndex: 7,
          sessionId,
          createdAtMs: base + 2_000,
          finishedGeneratingAtMs: base + 6_500,
        }),
      )
    })

    const reader = antigravityModelRequests({ home })
    const page = await reader.page(requestsTarget(sessionId), null)
    const turn = page!.turns[0]!
    expect(turn.startedAt).toBe(base + 2_000)
    expect(turn.requests[0]?.sentAt).toBe(base + 2_000)
    expect(turn.requests[0]?.endedAt).toBe(base + 6_500)
  })
})
