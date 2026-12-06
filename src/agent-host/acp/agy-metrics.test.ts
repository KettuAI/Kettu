import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyPatches, threadFromSnapshot, type ThreadState } from '@shared/thread'
import type { SessionTarget } from '../connection'
import { newTurnScope } from '../session-updates'
import {
  AgyMetrics,
  agyFullTranscriptFile,
  agyStepReader,
  agyTranscriptFile,
  parseAgyPlannerStep,
  readAgyDbStepSupplement,
  readAgyGenPlaceholderMap,
  readLatestAgyStep,
  type AgyStepUsage,
} from './agy-metrics'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function createTarget(turnStartedAt: number | null = 1_000) {
  let thread: ThreadState = threadFromSnapshot({
    session: {
      id: 's',
      agentId: 'antigravity',
      projectPath: '/repo',
      acpSessionId: 'conv-1',
      status: 'running',
      title: null,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt,
      turnStartUsed: null,
      createdAt: 0,
      updatedAt: 0,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
    },
    entries: [],
    seq: 0,
  })
  const scope = newTurnScope()
  const target: SessionTarget = {
    context: () => ({
      thread,
      replaying: false,
      cancelling: false,
      scope,
      now: 5_000,
      nextId: () => 'e:1',
      sessionIdFor: () => null,
    }),
    apply: (output) => {
      thread = applyPatches(thread, output.patches)
    },
    requestPermission: async () => ({ optionId: 'allow' }),
    send: () => {},
    startMode: () => null,
  }
  return { target, session: () => thread.session }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 15))

describe('agy transcript step parsing', () => {
  it('校验会话 ID 并拼接 transcript 路径', () => {
    expect(agyTranscriptFile('../evil', '/home/u')).toBeNull()
    expect(agyFullTranscriptFile('a/b', '/home/u')).toBeNull()
    expect(agyTranscriptFile('abc_123-def', '/home/u')).toBe(
      path.join(
        '/home/u',
        '.gemini',
        'antigravity-cli',
        'brain',
        'abc_123-def',
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    )
  })

  it('仅解析有效的 PLANNER_RESPONSE 行', () => {
    expect(parseAgyPlannerStep('{"type":"GENERIC","step_index":2,"content":"ok"}')).toBeNull()
    expect(parseAgyPlannerStep('not json')).toBeNull()
    expect(
      parseAgyPlannerStep(
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-24T19:29:54Z',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 5683,
          cache_read_tokens: 38953,
          output_tokens: 679,
        }),
      ),
    ).toEqual({
      stepIndex: 5,
      model: 'gemini-4-neon-xhigh',
      createdAt: Date.parse('2026-11-24T19:29:54Z'),
      input: 5683,
      cacheRead: 38953,
      cacheWrite: null,
      output: 679,
    })
  })

  it('从磁盘倒序读取最新一条 PLANNER_RESPONSE，文件缺失时返回 null', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-metrics-'))
    tempDirs.push(dir)
    expect(await readLatestAgyStep(path.join(dir, 'missing.jsonl'))).toBeNull()

    const file = path.join(dir, 'transcript.jsonl')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200,
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'tool result' }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-xhigh',
          input_tokens: 500,
          cache_read_tokens: 1200,
          output_tokens: 350,
        }),
        JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'later tool' }),
      ].join('\n') + '\n',
    )
    expect(await readLatestAgyStep(file)).toMatchObject({
      stepIndex: 3,
      input: 500,
      cacheRead: 1200,
      output: 350,
    })
  })
})

describe('AgyMetrics', () => {
  it('结合流式时间戳与 transcript 单步用量算出精确 TPS 与 lastRequest，且剔除工具耗时', async () => {
    let clock = 1_000
    let latest: AgyStepUsage | null = null
    const { target, session } = createTarget(1_000)
    const metrics = new AgyMetrics(
      async () => latest,
      { target: (id) => (id === 'conv-1' ? target : undefined), now: () => clock },
      [0],
    )

    // 第一步：t=1000 发 prompt，t=2000 首个思考到达，t=6000 发起工具调用，工具跑了 10 秒到 t=16000。
    metrics.onNewSession('conv-1')
    await metrics.preparePrompt('conv-1')
    clock = 2_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan' } },
      false,
    )
    clock = 6_000
    metrics.onUpdate(
      'conv-1',
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'ls',
        status: 'in_progress',
      } as acp.SessionUpdate,
      false,
    )
    // 即使 usage_update 在工具开始后稍晚到达，耗时也以 firstToolAt (6000) 截断。
    clock = 10_000
    latest = {
      stepIndex: 1,
      model: 'gemini-4-neon-xhigh',
      createdAt: 1_000,
      input: 38_952,
      cacheRead: 0,
      cacheWrite: null,
      output: 400,
    }
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 39_352, size: 1_048_576 },
      false,
    )
    await flush()

    expect(session().speed?.last).toEqual({
      tokens: 400,
      ms: 4_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().lastRequest).toEqual({
      at: 1_000,
      input: 38_952,
      cacheRead: 0,
      cacheWrite: null,
      output: 400,
      ms: 5_000,
    })

    // 工具于 t=16000 完成，第二步从 t=16000 开始，t=17000 首个文本到达，t=19000 usage_update。
    clock = 16_000
    metrics.onUpdate(
      'conv-1',
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
      } as acp.SessionUpdate,
      false,
    )
    clock = 17_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
      false,
    )
    clock = 19_000
    latest = {
      stepIndex: 3,
      model: 'gemini-4-neon-xhigh',
      createdAt: 16_000,
      input: 5_000,
      cacheRead: 39_352,
      cacheWrite: null,
      output: 300,
    }
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 44_652, size: 1_048_576 },
      false,
    )
    await flush()

    expect(session().speed?.last).toEqual({
      tokens: 300,
      ms: 2_000,
      approx: false,
      firstTokenMs: 1_000,
    })
    expect(session().speed?.session).toEqual({
      tokens: 700,
      ms: 6_000,
      requests: 2,
      approx: 0,
    })
    expect(session().lastRequest).toEqual({
      at: 16_000,
      input: 5_000,
      cacheRead: 39_352,
      cacheWrite: null,
      output: 300,
      ms: 3_000,
    })

    // 非模型调用（如切换模型）触发的重复 usage_update 不产生重复计数。
    clock = 25_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 44_652, size: 200_000 },
      false,
    )
    await flush()
    expect(session().speed?.session.requests).toBe(2)
  })

  it('无流式输出直接发工具调用时退化为 approx 估算速度', async () => {
    let clock = 1_000
    const { target, session } = createTarget(1_000)
    const latest: AgyStepUsage = {
      stepIndex: 1,
      model: 'gemini-4-neon-xhigh',
      createdAt: 1_000,
      input: 10_000,
      cacheRead: 0,
      cacheWrite: null,
      output: 200,
    }
    const metrics = new AgyMetrics(
      async () => latest,
      { target: () => target, now: () => clock },
      [],
    )
    metrics.onNewSession('conv-1')
    await metrics.preparePrompt('conv-1')
    clock = 3_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 10_200, size: 1_048_576 },
      false,
    )
    await flush()

    expect(session().speed?.last).toEqual({
      tokens: 200,
      ms: 2_000,
      approx: true,
      firstTokenMs: null,
    })
  })

  it('忽略 replay 更新且不重复消费历史基线步骤', async () => {
    let clock = 5_000
    const historical: AgyStepUsage = {
      stepIndex: 10,
      model: 'gemini-4-neon-xhigh',
      createdAt: 100,
      input: 5_000,
      cacheRead: 0,
      cacheWrite: null,
      output: 500,
    }
    const { target, session } = createTarget(5_000)
    const metrics = new AgyMetrics(
      async () => historical,
      { target: () => target, now: () => clock },
      [],
    )
    metrics.onExistingSession('conv-1')
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 5_500, size: 1_048_576 },
      true,
    )
    await metrics.preparePrompt('conv-1')
    clock = 7_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 5_500, size: 1_048_576 },
      false,
    )
    await flush()

    expect(session().speed).toBeUndefined()
    expect(session().lastRequest).toBeUndefined()
  })

  it('优先使用本地轨迹库原生 TTFT/流式耗时，且自动压缩 CHECKPOINT 不污染对话速度', async () => {
    let clock = 1_000
    let latest: AgyStepUsage | null = null
    const { target, session } = createTarget(1_000)
    const metrics = new AgyMetrics(
      async () => latest,
      { target: () => target, now: () => clock },
      [],
    )

    metrics.onNewSession('conv-1')
    await metrics.preparePrompt('conv-1')
    clock = 9_000
    latest = {
      stepIndex: 1,
      model: 'gemini-4-neon',
      createdAt: 1_000,
      input: 2_000,
      cacheRead: 10_000,
      cacheWrite: null,
      output: 500,
      ttftMs: 1_200,
      streamingMs: 2_500,
    }
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 12_500, size: 512_000 },
      false,
    )
    await flush()

    expect(session().speed?.last).toEqual({
      tokens: 500,
      ms: 2_500,
      approx: false,
      firstTokenMs: 1_200,
    })
    expect(session().lastRequest?.ms).toBe(3_700)

    // A CHECKPOINT auto-compaction step must clear stale cache/context state instead of updating speed or lastRequest.
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            usage: {
              used: 490_000,
              size: 512_000,
              cost: null,
              tokens: null,
              cache: { lastRequestAt: 9_000, ttl: null },
            },
          },
        },
      ],
      effects: [],
    })
    clock = 15_000
    latest = {
      stepIndex: 2,
      model: null,
      createdAt: 10_000,
      input: 8_000,
      cacheRead: 200_000,
      cacheWrite: null,
      output: 3_000,
      isCompaction: true,
    }
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 20_000, size: 512_000 },
      false,
    )
    await flush()

    expect(session().speed?.session.requests).toBe(1)
    expect(session().lastRequest).toBeNull()
    expect(session().usage).toMatchObject({ used: 0, size: 512_000, pending: true })
    expect(session().usage?.cache).toBeUndefined()
    expect(session().context?.breakdown ?? null).toBeNull()
  })

  it('ignores stale CHECKPOINT delayed capture when a post-compaction model step has already started', async () => {
    const { target, session } = createTarget(1_000)
    let clock = 2_000
    let readCalls = 0
    let resolveCapture!: (step: AgyStepUsage | null) => void
    const metrics = new AgyMetrics(
      () => {
        readCalls += 1
        return new Promise<AgyStepUsage | null>((resolve) => {
          resolveCapture = resolve
        })
      },
      {
        target: () => target,
        now: () => clock,
      },
      [],
    )

    metrics.onNewSession('conv-race')
    await metrics.preparePrompt('conv-race')
    metrics.onUpdate(
      'conv-race',
      { sessionUpdate: 'usage_update', used: 490_000, size: 512_000 },
      false,
    )
    // Allow queued capture #1 to start and invoke reader().
    await vi.waitFor(() => expect(readCalls).toBe(1))
    // Simulate step 2 completing synchronously before step 1 (CHECKPOINT) SQLite read resolves.
    clock = 5_000
    const nextStep: AgyStepUsage = {
      stepIndex: 2,
      model: 'gemini-4-neon',
      createdAt: 4_500,
      input: 12_000,
      cacheRead: 6_000,
      cacheWrite: null,
      output: 200,
    }
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { usage: { used: 18_200, size: 512_000, cost: null, tokens: null } },
        },
      ],
      effects: [],
    })
    metrics.onUpdate(
      'conv-race',
      { sessionUpdate: 'usage_update', used: 18_200, size: 512_000 },
      false,
    )
    // Resolve capture #1 with CHECKPOINT: must NOT overwrite step 2's usage.
    resolveCapture({
      stepIndex: 1,
      model: null,
      createdAt: 2_000,
      input: 490_000,
      cacheRead: 0,
      cacheWrite: null,
      output: 500,
      isCompaction: true,
    })
    await vi.waitFor(() => expect(readCalls).toBe(2))
    expect(session().usage).toMatchObject({ used: 18_200, size: 512_000 })
    expect(session().usage?.pending).toBeUndefined()
    // Resolve capture #2 with the real post-compaction step.
    resolveCapture(nextStep)
    await vi.waitFor(() =>
      expect(session().lastRequest).toMatchObject({ input: 12_000, cacheRead: 6_000, output: 200 }),
    )
  })

  it('still emits contextRefresh when capture #1 consumes step 2 while capture #2 is already queued', async () => {
    const step2: AgyStepUsage = {
      stepIndex: 2,
      model: 'gemini-4-neon-xhigh',
      createdAt: 5_000,
      input: 12_000,
      cacheRead: 6_000,
      cacheWrite: null,
      output: 200,
    }
    const pendingReads: ((step: AgyStepUsage | null) => void)[] = []
    const { target, session } = createTarget(1_000)
    const effects: unknown[] = []
    const origApply = target.apply.bind(target)
    target.apply = (out) => {
      effects.push(...out.effects)
      origApply(out)
    }

    const metrics = new AgyMetrics(
      async () =>
        new Promise<AgyStepUsage | null>((resolve) => {
          pendingReads.push(resolve)
        }),
      { target: () => target, now: () => 5_000 },
      [0, 0],
    )

    metrics.onNewSession('conv-burst')
    await metrics.preparePrompt('conv-burst')
    metrics.onUpdate(
      'conv-burst',
      { sessionUpdate: 'usage_update', used: 1_000, size: 512_000 },
      false,
    )
    metrics.onUpdate(
      'conv-burst',
      { sessionUpdate: 'usage_update', used: 18_200, size: 512_000 },
      false,
    )

    await vi.waitFor(() => expect(pendingReads).toHaveLength(1))
    // Capture #1 sees step 2 on disk because step 1 + step 2 flushed together before read #1 ran.
    pendingReads[0]!(step2)
    // Capture #2 finds no step > 2 across its retries; contextRefresh must still fire once capture #2 finishes.
    for (const expectedCount of [2, 3, 4]) {
      await vi.waitFor(() => expect(pendingReads).toHaveLength(expectedCount))
      pendingReads[expectedCount - 1]!(step2)
    }
    await vi.waitFor(() => expect(effects).toContainEqual({ kind: 'contextRefresh' }))
    expect(session().lastRequest).toMatchObject({ input: 12_000, cacheRead: 6_000, output: 200 })
  })
})

describe('readAgyDbStepSupplement and agyStepReader DB matching', () => {
  const varint = (v: number): Buffer => {
    let n = BigInt(v)
    const out: number[] = []
    do {
      let b = Number(n & 0x7fn)
      n >>= 7n
      if (n > 0n) b |= 0x80
      out.push(b)
    } while (n > 0n)
    return Buffer.from(out)
  }
  const fV = (f: number, v: number) => Buffer.concat([varint((f << 3) | 0), varint(v)])
  const fB = (f: number, p: Buffer) => Buffer.concat([varint((f << 3) | 2), varint(p.length), p])
  const fS = (f: number, s: string) => fB(f, Buffer.from(s, 'utf8'))

  it('recovers step-1 gen_metadata[0], rejects CHECKPOINT next-step gen_metadata, and avoids placeholder leakage', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const home = await mkdtemp(path.join(os.tmpdir(), 'agy-metrics-db-3338-'))
    tempDirs.push(home)
    const sessionId = '66666666-6666-6666-6666-666666666666'

    const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(convDir, { recursive: true })
    const db = new DatabaseSync(path.join(convDir, `${sessionId}.db`))
    try {
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `)
      // gen_metadata[0] belongs to step 1 (proto3 omits genIdx=0 on step 1).
      const gen0Chat = Buffer.concat([
        fV(3, 1532),
        fB(
          4,
          Buffer.concat([
            fV(1, 1532),
            fV(2, 1000),
            fV(3, 300),
            fV(5, 0),
            fS(7, 'req-1'),
            fV(9, 80),
          ]),
        ),
        fB(11, Buffer.concat([fV(1, 1), fV(2, 500_000_000)])), // TTFT = 1500ms
        fB(12, Buffer.concat([fV(1, 2), fV(2, 400_000_000)])), // Stream = 2400ms
        fS(19, 'gemini-4-neon'),
        fB(20, Buffer.concat([fS(1, 'model_enum'), fS(2, 'MODEL_PLACEHOLDER_M532')])),
      ])
      // gen_metadata[1] belongs to step 3 (unknown enum 1999 -> gemini-5-krypton).
      const gen1Chat = Buffer.concat([
        fV(3, 1999),
        fB(
          4,
          Buffer.concat([
            fV(1, 1999),
            fV(2, 2000),
            fV(3, 500),
            fV(5, 1000),
            fS(7, 'req-3'),
            fV(9, 150),
          ]),
        ),
        fB(11, Buffer.concat([fV(1, 5), fV(2, 0)])), // TTFT = 5000ms
        fB(12, Buffer.concat([fV(1, 3), fV(2, 0)])), // Stream = 3000ms
        fS(19, 'gemini-5-krypton'),
        fB(20, Buffer.concat([fS(1, 'model_enum'), fS(2, 'MODEL_PLACEHOLDER_M999')])),
      ])
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, fB(1, gen0Chat))
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, fB(1, gen1Chat))

      const ins = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
      // Step 1: omitted genMetadataIdx (proto3 default 0), M532.
      ins.run(
        1,
        15,
        3,
        Buffer.concat([
          fB(9, Buffer.concat([fV(1, 1532), fV(2, 1000), fV(3, 300), fV(5, 0), fS(7, 'req-1')])),
          fB(20, Buffer.concat([fV(2, 1), fS(4, sessionId)])),
        ]),
      )
      // Step 2: CHECKPOINT with genMetadataIdx=1 pointing to step 3's gen_metadata, M532.
      ins.run(
        2,
        23,
        3,
        Buffer.concat([
          fB(
            9,
            Buffer.concat([fV(1, 1532), fV(2, 800), fV(3, 1975), fV(5, 5000), fS(7, 'req-cp-2')]),
          ),
          fB(20, Buffer.concat([fV(2, 2), fV(3, 1), fS(4, sessionId)])),
        ]),
      )
      // Step 4: trailing CHECKPOINT with M999 (resolved dynamically from gen_metadata[1]).
      ins.run(
        4,
        23,
        3,
        Buffer.concat([
          fB(
            9,
            Buffer.concat([fV(1, 1999), fV(2, 600), fV(3, 900), fV(5, 2000), fS(7, 'req-cp-4')]),
          ),
          fB(20, Buffer.concat([fV(2, 4), fV(3, 2), fS(4, sessionId)])),
        ]),
      )
      // Step 5: trailing CHECKPOINT with totally unknown M998 (not in static table or gen_metadata).
      ins.run(
        5,
        23,
        3,
        Buffer.concat([
          fB(
            9,
            Buffer.concat([fV(1, 1998), fV(2, 400), fV(3, 200), fV(5, 1000), fS(7, 'req-cp-5')]),
          ),
          fB(20, Buffer.concat([fV(2, 5), fV(3, 3), fS(4, sessionId)])),
        ]),
      )
    } finally {
      db.close()
    }

    // Step 1 must read gen_metadata[0] even when genMetadataIdx was omitted by proto3.
    const sup1 = await readAgyDbStepSupplement(sessionId, 1, home)
    expect(sup1).toEqual({
      thinking: 80,
      ttftMs: 1500,
      streamingMs: 2400,
      model: 'gemini-4-neon',
    })

    // Step 2 (CHECKPOINT) must reject step 3's gen_metadata[1] and resolve M532 statically.
    const sup2 = await readAgyDbStepSupplement(sessionId, 2, home)
    expect(sup2).toEqual({
      thinking: null,
      ttftMs: null,
      streamingMs: null,
      model: 'gemini-4-neon',
    })

    // Step 4 (trailing CHECKPOINT) must resolve M999 dynamically via per-DB gen_metadata map.
    const sup4 = await readAgyDbStepSupplement(sessionId, 4, home)
    expect(sup4).toEqual({
      thinking: null,
      ttftMs: null,
      streamingMs: null,
      model: 'gemini-5-krypton',
    })

    // Step 5 (trailing CHECKPOINT with unresolvable placeholder) must not leak MODEL_PLACEHOLDER_*.
    const transcriptFile = agyTranscriptFile(sessionId, home)!
    await mkdir(path.dirname(transcriptFile), { recursive: true })
    await writeFile(
      transcriptFile,
      JSON.stringify({
        step_index: 5,
        type: 'CHECKPOINT',
        created_at: '2026-11-25T10:05:00Z',
        input_tokens: 400,
        cache_read_tokens: 1000,
        output_tokens: 200,
      }) + '\n',
    )
    const step = await agyStepReader(home)(sessionId)
    expect(step?.model).toBeNull()
  })

  it('readAgyGenPlaceholderMap 按 dbFile 增量缓存 gen_metadata，并在表截断重建时回退全量', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agy-gen-cache-'))
    tempDirs.push(dir)
    const dbFile = path.join(dir, 'placeholder-cache.db')
    const db = new DatabaseSync(dbFile)
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
      const gen0Chat = Buffer.concat([
        fV(3, 1991),
        fS(19, 'gemini-5-alpha'),
        fB(20, Buffer.concat([fS(1, 'model_enum'), fS(2, 'MODEL_PLACEHOLDER_M991')])),
      ])
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, fB(1, gen0Chat))

      // 首次扫描构建缓存。
      const map1 = readAgyGenPlaceholderMap(db, dbFile, 'sig-1')
      expect(map1.get('MODEL_PLACEHOLDER_M991')).toBe('gemini-5-alpha')

      // 相同 statSig 直接命中缓存，不再执行任何 SQL 查询。
      const prepareSpy = vi.spyOn(db, 'prepare')
      const mapHit = readAgyGenPlaceholderMap(db, dbFile, 'sig-1')
      expect(mapHit.get('MODEL_PLACEHOLDER_M991')).toBe('gemini-5-alpha')
      expect(prepareSpy).not.toHaveBeenCalled()

      // 追加新行并变更 statSig：仅执行 COUNT/MAX + WHERE idx > ? 增量查询。
      const gen1Chat = Buffer.concat([
        fV(3, 1992),
        fS(19, 'gemini-5-beta'),
        fB(20, Buffer.concat([fS(1, 'model_enum'), fS(2, 'MODEL_PLACEHOLDER_M992')])),
      ])
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, fB(1, gen1Chat))
      prepareSpy.mockClear()

      const map2 = readAgyGenPlaceholderMap(db, dbFile, 'sig-2')
      expect(map2.get('MODEL_PLACEHOLDER_M991')).toBe('gemini-5-alpha')
      expect(map2.get('MODEL_PLACEHOLDER_M992')).toBe('gemini-5-beta')
      const sqls = prepareSpy.mock.calls.map((call) => String(call[0]))
      expect(sqls.some((sql) => sql.includes('WHERE idx > ?'))).toBe(true)

      // 模拟表截断重建（idx 重置回 0 并替换映射）：应自动回退全量扫描清除旧映射。
      db.exec('DELETE FROM gen_metadata;')
      const genResetChat = Buffer.concat([
        fV(3, 1991),
        fS(19, 'gemini-5-gamma'),
        fB(20, Buffer.concat([fS(1, 'model_enum'), fS(2, 'MODEL_PLACEHOLDER_M991')])),
      ])
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(0, fB(1, genResetChat))
      prepareSpy.mockClear()

      const map3 = readAgyGenPlaceholderMap(db, dbFile, 'sig-3')
      expect(map3.get('MODEL_PLACEHOLDER_M991')).toBe('gemini-5-gamma')
      expect(map3.has('MODEL_PLACEHOLDER_M992')).toBe(false)
      prepareSpy.mockRestore()
    } finally {
      db.close()
    }
  })

  it('异步 capture 晚于 endTurn 清空 turnStartedAt 落盘时，仍保留多步回合统计且不合并相邻单步回合', async () => {
    let clock = 1_000
    let latest: AgyStepUsage | null = null
    let releaseRead: (() => void) | null = null
    const { target, session } = createTarget(1_000)

    const setTurnStartedAt = (turnStartedAt: number | null) => {
      target.apply({
        patches: [{ op: 'session.update', changes: { turnStartedAt } }],
        effects: [],
      })
    }

    const metrics = new AgyMetrics(
      async () => {
        if (releaseRead) {
          await new Promise<void>((resolve) => {
            const done = releaseRead
            releaseRead = () => {
              done?.()
              resolve()
            }
          })
        }
        return latest
      },
      { target: (id) => (id === 'conv-1' ? target : undefined), now: () => clock },
      [0],
    )

    metrics.onNewSession('conv-1')
    // Turn 1 Step 1：回合进行中（turnStartedAt=1000）通过 mid-turn usage_update 落盘。
    await metrics.preparePrompt('conv-1')
    clock = 2_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step1' } },
      false,
    )
    clock = 5_000
    latest = {
      stepIndex: 1,
      model: 'gemini-4-neon',
      createdAt: 5_000,
      input: 8_000,
      cacheRead: 2_000,
      cacheWrite: null,
      output: 200,
      streamingMs: 3_000,
      ttftMs: 500,
    }
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'usage_update', used: 10_000, size: 200_000 },
      false,
    )
    await flush()

    expect(session().turnCache).toMatchObject({
      since: 1_000,
      requests: 1,
      input: 8_000,
      cacheRead: 2_000,
    })
    expect(session().speed?.turn).toMatchObject({ since: 1_000, requests: 1, tokens: 200 })

    // Turn 1 Step 2：onPromptEnd 入队后，endTurn() 立刻同步把 turnStartedAt 清空为 null，随后异步 capture 完成。
    clock = 6_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step2' } },
      false,
    )
    clock = 9_000
    latest = {
      stepIndex: 2,
      model: 'gemini-4-neon',
      createdAt: 9_000,
      input: 100,
      cacheRead: 9_900,
      cacheWrite: null,
      output: 150,
      streamingMs: 2_000,
      ttftMs: 400,
    }
    releaseRead = () => {}
    metrics.onPromptEnd('conv-1', 'end_turn')
    setTurnStartedAt(null)
    await flush()
    releaseRead?.()
    releaseRead = null
    await flush()

    expect(session().turnCache).toMatchObject({
      since: 1_000,
      requests: 2,
      input: 8_100,
      cacheRead: 11_900,
    })
    expect(session().speed?.turn).toMatchObject({
      since: 1_000,
      requests: 2,
      tokens: 350,
    })

    // Turn 2（独立单步回合）：同样在 endTurn() 清空 turnStartedAt 后异步落盘，不得合并到 Turn 1。
    clock = 20_000
    setTurnStartedAt(20_000)
    await metrics.preparePrompt('conv-1')
    clock = 21_000
    metrics.onUpdate(
      'conv-1',
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn2' } },
      false,
    )
    clock = 24_000
    latest = {
      stepIndex: 3,
      model: 'gemini-4-neon',
      createdAt: 24_000,
      input: 500,
      cacheRead: 4_500,
      cacheWrite: null,
      output: 120,
      streamingMs: 1_500,
      ttftMs: 300,
    }
    releaseRead = () => {}
    metrics.onPromptEnd('conv-1', 'end_turn')
    setTurnStartedAt(null)
    await flush()
    releaseRead?.()
    releaseRead = null
    await flush()

    expect(session().turnCache).toMatchObject({
      since: 20_000,
      requests: 1,
      input: 500,
      cacheRead: 4_500,
    })
    expect(session().speed?.turn).toMatchObject({
      since: 20_000,
      requests: 1,
      tokens: 120,
    })
  })
})
