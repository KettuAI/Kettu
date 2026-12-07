import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import {
  AGY_EXTRA_HOMES_ENV,
  antigravityReader,
  decodeWorkspaceUri,
  parseWorkspaceUris,
} from './antigravity'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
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

const fVarint = (field: number, value: number | bigint): Buffer =>
  Buffer.concat([varint((BigInt(field) << 3n) | 0n), varint(value)])
const fBytes = (field: number, payload: Buffer): Buffer =>
  Buffer.concat([varint((BigInt(field) << 3n) | 2n), varint(payload.length), payload])
const fStr = (field: number, text: string): Buffer => fBytes(field, Buffer.from(text, 'utf8'))

function makeStepMeta(opts: {
  sec: number
  stepIndex: number
  genIdx?: number
  originCid: string
  model?: number
  generatorModel?: number
  requestId?: string
  input: number
  output: number
  cacheRead: number
  thinking?: number
}): Buffer {
  const usage = Buffer.concat([
    ...(opts.model ? [fVarint(1, opts.model)] : []),
    fVarint(2, opts.input),
    fVarint(3, opts.output),
    fVarint(5, opts.cacheRead),
    ...(opts.requestId ? [fStr(7, opts.requestId)] : []),
    ...(opts.thinking ? [fVarint(9, opts.thinking)] : []),
  ])
  const info = Buffer.concat([
    fVarint(2, opts.stepIndex),
    ...(opts.genIdx !== undefined ? [fVarint(3, opts.genIdx)] : []),
    fStr(4, opts.originCid),
  ])
  return Buffer.concat([
    fBytes(1, fVarint(1, opts.sec)),
    fBytes(9, usage),
    ...(opts.generatorModel ? [fVarint(11, opts.generatorModel)] : []),
    fBytes(20, info),
  ])
}

function makeGenMeta(
  responseModel: string | null,
  opts: {
    model?: number
    extraModelEnum?: string
    displayName?: string
    requestId?: string
    input?: number
    output?: number
    cacheRead?: number
  } = {},
): Buffer {
  const parts: Buffer[] = []
  if (opts.model !== undefined) parts.push(fVarint(3, opts.model))
  if (
    opts.input !== undefined ||
    opts.output !== undefined ||
    opts.cacheRead !== undefined ||
    opts.requestId !== undefined
  ) {
    const usage = Buffer.concat([
      ...(opts.model !== undefined ? [fVarint(1, opts.model)] : []),
      ...(opts.input !== undefined ? [fVarint(2, opts.input)] : []),
      ...(opts.output !== undefined ? [fVarint(3, opts.output)] : []),
      ...(opts.cacheRead !== undefined ? [fVarint(5, opts.cacheRead)] : []),
      ...(opts.requestId ? [fStr(7, opts.requestId)] : []),
    ])
    parts.push(fBytes(4, usage))
  }
  if (responseModel) parts.push(fStr(19, responseModel))
  if (opts.extraModelEnum) {
    parts.push(fBytes(20, Buffer.concat([fStr(1, 'model_enum'), fStr(2, opts.extraModelEnum)])))
  }
  if (opts.displayName) parts.push(fStr(21, opts.displayName))
  return fBytes(1, Buffer.concat(parts))
}

function createScanHarness(home: string) {
  const cursors = new Map<string, FileCursor>()
  const committed = new Map<string, UsageRow>()
  const context: ScanContext = {
    env: {},
    home,
    platform: 'darwin',
    signal: new AbortController().signal,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (rows, cursor) => {
      cursors.set(cursor.id, cursor)
      for (const row of rows) committed.set(row.key, row)
    },
    plan: () => {},
    done: () => {},
    log: () => {},
  }
  return { context, cursors, committed }
}

describe('antigravity usage log reader', () => {
  it('解码跨平台 file:// 工作区 URI', () => {
    expect(decodeWorkspaceUri('file:///Users/me/Dev%20App', 'darwin')).toBe('/Users/me/Dev App')
    expect(decodeWorkspaceUri('file:///C:/Users/me/Repo', 'win32')).toBe('C:\\Users\\me\\Repo')
    expect(parseWorkspaceUris('["file:///repo/a","file:///repo/b"]', 'linux')).toBe('/repo/a')
  })

  it('扫描本地 SQLite 轨迹库，过滤分叉父步骤、推断压缩步模型，并回退读取 transcript.jsonl', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-usage-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const cidDb = '11111111-1111-1111-1111-111111111111'
    const cidParent = '99999999-9999-9999-9999-999999999999'
    const cidFallback = '22222222-2222-2222-2222-222222222222'

    // 1. 写入 conversation_summaries.db 提供工作区映射。
    const sumDb = new DatabaseSync(path.join(cliRoot, 'conversation_summaries.db'))
    try {
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          workspace_uris TEXT NOT NULL DEFAULT ''
        );
      `)
      sumDb
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
        .run(cidDb, '["file:///Users/me/project-a"]')
      sumDb
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
        .run(cidFallback, '["file:///Users/me/project-b"]')
    } finally {
      sumDb.close()
    }

    // 2. 写入 conversations/<cidDb>.db：含 1 条正常步、1 条分叉自父会话的步骤（应过滤）、1 条无模型名压缩步（应推断）。
    const convDb = new DatabaseSync(path.join(convDir, `${cidDb}.db`))
    try {
      convDb.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `)
      convDb
        .prepare('INSERT INTO gen_metadata VALUES (?, ?)')
        .run(1, makeGenMeta('gemini-4-argon-high', { input: 1200, output: 400, cacheRead: 8000 }))
      const ins = convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
      ins.run(
        1,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_000,
          stepIndex: 1,
          genIdx: 1,
          originCid: cidDb,
          model: 1418,
          input: 1200,
          output: 400,
          cacheRead: 8000,
          thinking: 150,
        }),
      )
      ins.run(
        2,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_010,
          stepIndex: 2,
          originCid: cidParent,
          model: 1418,
          input: 9999,
          output: 9999,
          cacheRead: 0,
        }),
      )
      ins.run(
        3,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_020,
          stepIndex: 3,
          originCid: cidDb,
          input: 500,
          output: 300,
          cacheRead: 5000,
        }),
      )
    } finally {
      convDb.close()
    }

    // 3. 写入仅有 transcript.jsonl 的回退会话（模拟旧加密 .pb 会话）。
    const fallbackLog = path.join(
      cliRoot,
      'brain',
      cidFallback,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(fallbackLog), { recursive: true })
    await writeFile(
      fallbackLog,
      [
        JSON.stringify({
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-25T10:00:00Z',
          model: 'claude-opus-5-5-max',
          input_tokens: 700,
          cache_read_tokens: 2000,
          output_tokens: 250,
        }),
      ].join('\n') + '\n',
    )

    const harness = createScanHarness(home)
    expect(await antigravityReader.scan(harness.context)).toBe(true)

    expect([...harness.committed.keys()].sort()).toEqual([
      `antigravity:${cidDb}:1`,
      `antigravity:${cidDb}:3`,
      `antigravity:${cidFallback}:5`,
    ])

    expect(harness.committed.get(`antigravity:${cidDb}:1`)).toMatchObject({
      agentId: 'antigravity',
      source: 'log',
      sessionId: cidDb,
      project: '/Users/me/project-a',
      model: 'gemini-4-argon-high',
      input: 1200,
      output: 400,
      reasoning: null,
      cacheRead: 8000,
    })
    // CHECKPOINT 自动压缩步继承前一步的模型名。
    expect(harness.committed.get(`antigravity:${cidDb}:3`)).toMatchObject({
      model: 'gemini-4-argon-high',
      input: 500,
      output: 300,
      cacheRead: 5000,
    })
    // transcript.jsonl 回退会话也正确入库。
    expect(harness.committed.get(`antigravity:${cidFallback}:5`)).toMatchObject({
      project: '/Users/me/project-b',
      model: 'claude-opus-5-5-max',
      input: 700,
      output: 250,
      cacheRead: 2000,
    })

    // 未发生变更时再次扫描应直接命中游标跳过。
    let commits = 0
    const secondContext: ScanContext = {
      ...harness.context,
      commit: () => {
        commits++
      },
    }
    expect(await antigravityReader.scan(secondContext)).toBe(true)
    expect(commits).toBe(0)
  })

  it('scans extra isolated Antigravity agent directories and deduplicates symlinked paths (#3314)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-multi-usage-'))
    dirs.push(root)
    const home = path.join(root, 'home')
    const isolatedHome = path.join(root, 'agents', 'antigravity~work')
    const aliasHome = path.join(root, 'agents', 'alias-work')

    const isolatedConv = path.join(isolatedHome, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(isolatedConv, { recursive: true })
    await symlink(isolatedHome, aliasHome, 'dir')

    const cidIso = '33333333-3333-3333-3333-333333333333'
    const db = new DatabaseSync(path.join(isolatedConv, `${cidIso}.db`))
    try {
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
      `)
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        makeGenMeta('gemini-4-argon-high', { input: 900, output: 300, cacheRead: 1000 }),
      )
      db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(
        1,
        1,
        makeStepMeta({
          sec: 1_760_000_000,
          stepIndex: 1,
          genIdx: 0,
          originCid: cidIso,
          input: 900,
          output: 300,
          cacheRead: 1000,
        }),
      )
    } finally {
      db.close()
    }

    const env = { [AGY_EXTRA_HOMES_ENV]: JSON.stringify([isolatedHome, aliasHome]) }
    const locs = antigravityReader.locations(env, home)
    expect(locs).toEqual([isolatedConv])

    const harness = createScanHarness(home)
    const ctx: ScanContext = { ...harness.context, env }
    expect(await antigravityReader.scan(ctx)).toBe(true)
    expect([...harness.committed.keys()]).toEqual([`antigravity:${cidIso}:1`])
    expect(harness.committed.get(`antigravity:${cidIso}:1`)).toMatchObject({
      input: 900,
      output: 300,
      cacheRead: 1000,
    })
  })

  it('prevents CHECKPOINT cross-model attribution, matches omitted genIdx=0, resolves dynamic/static placeholders, and resolves transcript fallback', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-3338-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const cidDb = '44444444-4444-4444-4444-444444444444'
    const cidFallback = '55555555-5555-5555-5555-555555555555'

    const convDb = new DatabaseSync(path.join(convDir, `${cidDb}.db`))
    try {
      convDb.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `)
      const insGen = convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
      const insStep = convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')

      // gen_metadata[0]: belongs to step 1 (proto3 omits genIdx=0 on step 1).
      // Uses an unknown placeholder enum 1999 (MODEL_PLACEHOLDER_M999) mapped dynamically to gemini-5-krypton.
      insGen.run(
        0,
        makeGenMeta('gemini-5-krypton', {
          model: 1999,
          extraModelEnum: 'MODEL_PLACEHOLDER_M999',
          displayName: 'Gemini 5 Krypton (High)',
          requestId: 'req-step-1',
          input: 1000,
          output: 200,
          cacheRead: 4000,
        }),
      )
      // gen_metadata[1]: belongs to step 3 (post-compaction reply after model switch to claude-opus-5-5-high).
      // CHECKPOINT step 2 also carries genMetadataIdx=1 even though it belongs to step 3.
      insGen.run(
        1,
        makeGenMeta('claude-opus-5-5-high', {
          model: 1402,
          extraModelEnum: 'MODEL_PLACEHOLDER_M402',
          displayName: 'Claude Opus 5.5 (High)',
          requestId: 'req-step-3',
          input: 1500,
          output: 350,
          cacheRead: 6000,
        }),
      )

      // Step 1: omitted genIdx (proto3 default 0), unknown placeholder enum 1999.
      insStep.run(
        1,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_000,
          stepIndex: 1,
          originCid: cidDb,
          model: 1999,
          requestId: 'req-step-1',
          input: 1000,
          output: 200,
          cacheRead: 4000,
        }),
      )
      // Step 2: CHECKPOINT with genIdx=1 pointing to step 3's gen_metadata, using M999 (resolved via per-DB dynamic map).
      insStep.run(
        2,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_010,
          stepIndex: 2,
          genIdx: 1,
          originCid: cidDb,
          model: 1999,
          requestId: 'req-checkpoint-2',
          input: 800,
          output: 1975,
          cacheRead: 12_000,
        }),
      )
      // Step 3: post-compaction PLANNER_RESPONSE after model switch.
      insStep.run(
        3,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_020,
          stepIndex: 3,
          genIdx: 1,
          originCid: cidDb,
          model: 1402,
          requestId: 'req-step-3',
          input: 1500,
          output: 350,
          cacheRead: 6000,
        }),
      )
      // Step 4: trailing CHECKPOINT with an unseen placeholder (M998, not in static map or gen_metadata).
      // Must be treated as unresolved in toUsageRows and inherit from neighboring step 3.
      insStep.run(
        4,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_030,
          stepIndex: 4,
          genIdx: 2,
          originCid: cidDb,
          model: 1998,
          requestId: 'req-checkpoint-4',
          input: 400,
          output: 250,
          cacheRead: 5000,
        }),
      )
      // Step 5: trailing CHECKPOINT with M532 (static fallback -> gemini-4-neon) and no gen_metadata[3].
      insStep.run(
        5,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_040,
          stepIndex: 5,
          genIdx: 3,
          originCid: cidDb,
          model: 1532,
          requestId: 'req-checkpoint-5',
          input: 300,
          output: 180,
          cacheRead: 2000,
        }),
      )
    } finally {
      convDb.close()
    }

    // Transcript fallback session with raw placeholder models (both static and unknown).
    const fallbackLog = path.join(
      cliRoot,
      'brain',
      cidFallback,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(fallbackLog), { recursive: true })
    await writeFile(
      fallbackLog,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-25T10:00:00Z',
          model: 'MODEL_PLACEHOLDER_M532',
          input_tokens: 700,
          cache_read_tokens: 2000,
          output_tokens: 250,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'CHECKPOINT',
          created_at: '2026-11-25T10:00:10Z',
          model: 'MODEL_PLACEHOLDER_M997',
          input_tokens: 300,
          cache_read_tokens: 1000,
          output_tokens: 120,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-25T10:00:20Z',
          model: 'model_placeholder_m525',
          input_tokens: 500,
          cache_read_tokens: 1500,
          output_tokens: 200,
        }),
      ].join('\n') + '\n',
    )

    const harness = createScanHarness(home)
    expect(await antigravityReader.scan(harness.context)).toBe(true)

    expect(harness.committed.get(`antigravity:${cidDb}:1`)?.model).toBe('gemini-5-krypton')
    // Must stay gemini-5-krypton via per-DB dynamic map, never misattributed to step 3's claude-opus-5-5-high.
    expect(harness.committed.get(`antigravity:${cidDb}:2`)?.model).toBe('gemini-5-krypton')
    expect(harness.committed.get(`antigravity:${cidDb}:3`)?.model).toBe('claude-opus-5-5-high')
    // Unresolved M998 must inherit from neighboring step 3 instead of leaking model_placeholder_m998.
    expect(harness.committed.get(`antigravity:${cidDb}:4`)?.model).toBe('claude-opus-5-5-high')
    // Static fallback M532 must resolve to gemini-4-neon.
    expect(harness.committed.get(`antigravity:${cidDb}:5`)?.model).toBe('gemini-4-neon')

    // Transcript fallback must resolve static placeholders and infer unknown ones from neighbors.
    expect(harness.committed.get(`antigravity:${cidFallback}:1`)?.model).toBe('gemini-4-neon')
    expect(harness.committed.get(`antigravity:${cidFallback}:2`)?.model).toBe('gemini-4-neon')
    expect(harness.committed.get(`antigravity:${cidFallback}:3`)?.model).toBe('gemini-4-hydrogen')
  })

  it('在 cursor.state 中持久化增量游标并与全量扫描 100% 一致，且 idx 重置时回退全量', async () => {
    const { utimes } = await import('node:fs/promises')
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-inc-usage-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const cid = '66666666-6666-6666-6666-666666666666'
    const dbFile = path.join(convDir, `${cid}.db`)
    const sumFile = path.join(cliRoot, 'conversation_summaries.db')

    const sumDb = new DatabaseSync(sumFile)
    try {
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          workspace_uris TEXT NOT NULL DEFAULT ''
        );
      `)
      sumDb
        .prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
        .run(cid, '["file:///Users/me/inc-repo"]')
    } finally {
      sumDb.close()
    }

    // 第 1 阶段写入：gen_metadata[0] 揭示 M999 -> gemini-5-krypton，step 1 使用 M999。
    const db1 = new DatabaseSync(dbFile)
    try {
      db1.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `)
      db1.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        makeGenMeta('gemini-5-krypton', {
          model: 1999,
          extraModelEnum: 'MODEL_PLACEHOLDER_M999',
          requestId: 'req-1',
          input: 1000,
          output: 200,
          cacheRead: 3000,
        }),
      )
      db1.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_000,
          stepIndex: 1,
          originCid: cid,
          model: 1999,
          requestId: 'req-1',
          input: 1000,
          output: 200,
          cacheRead: 3000,
        }),
      )
    } finally {
      db1.close()
    }
    await utimes(dbFile, 1_760_000_010, 1_760_000_010)

    const incremental = createScanHarness(home)
    expect(await antigravityReader.scan(incremental.context)).toBe(true)
    const cursorAfter1 = incremental.cursors.get(dbFile)
    expect(cursorAfter1?.state).toBeTruthy()
    expect(incremental.committed.get(`antigravity:${cid}:1`)?.model).toBe('gemini-5-krypton')

    // 第 2 阶段增量追加：新增 step 2（使用 M999 的 CHECKPOINT，依赖持久化 placeholderMap）与 step 3（无模型压缩步，依赖持久化 lastResolvedModel）。
    const db2 = new DatabaseSync(dbFile)
    try {
      const ins = db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
      ins.run(
        2,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_020,
          stepIndex: 2,
          originCid: cid,
          model: 1999,
          requestId: 'req-cp-2',
          input: 500,
          output: 120,
          cacheRead: 4000,
        }),
      )
      ins.run(
        3,
        23,
        3,
        makeStepMeta({
          sec: 1_760_000_030,
          stepIndex: 3,
          originCid: cid,
          input: 300,
          output: 90,
          cacheRead: 2000,
        }),
      )
    } finally {
      db2.close()
    }
    await utimes(dbFile, 1_760_000_020, 1_760_000_020)

    const secondPassKeys: string[] = []
    const origCommit = incremental.context.commit
    incremental.context.commit = (rows, cursor) => {
      secondPassKeys.push(...rows.map((r) => r.key))
      origCommit(rows, cursor)
    }
    expect(await antigravityReader.scan(incremental.context)).toBe(true)
    // 增量扫描仅提交新增的 step 2 与 step 3，不重复提交 step 1。
    expect(secondPassKeys).toEqual([`antigravity:${cid}:2`, `antigravity:${cid}:3`])

    // 与全新空游标的全量扫描结果逐字段比对，必须 100% 一致。
    const freshFull = createScanHarness(home)
    expect(await antigravityReader.scan(freshFull.context)).toBe(true)
    expect([...incremental.committed.entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual(
      [...freshFull.committed.entries()].sort(([a], [b]) => a.localeCompare(b)),
    )

    // 第 3 阶段：模拟表重建与 idx 重置（只保留新的 step 1，更换模型与用量），增量游标应自动回退全量。
    const db3 = new DatabaseSync(dbFile)
    try {
      db3.exec('DELETE FROM gen_metadata; DELETE FROM steps;')
      db3.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        makeGenMeta('claude-opus-5-5-high', {
          model: 1402,
          requestId: 'req-reset',
          input: 777,
          output: 111,
          cacheRead: 2222,
        }),
      )
      db3.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_100,
          stepIndex: 1,
          originCid: cid,
          model: 1402,
          requestId: 'req-reset',
          input: 777,
          output: 111,
          cacheRead: 2222,
        }),
      )
    } finally {
      db3.close()
    }
    await utimes(dbFile, 1_760_000_030, 1_760_000_030)

    const resetKeys: string[] = []
    incremental.context.commit = (rows, cursor) => {
      resetKeys.push(...rows.map((r) => r.key))
      origCommit(rows, cursor)
    }
    expect(await antigravityReader.scan(incremental.context)).toBe(true)
    expect(resetKeys).toEqual([`antigravity:${cid}:1`])
    expect(incremental.committed.get(`antigravity:${cid}:1`)).toMatchObject({
      model: 'claude-opus-5-5-high',
      input: 777,
      output: 111,
      cacheRead: 2222,
    })
  })

  it('按 AGY_EXTRA_HOMES_ENV 中的 agentId 映射归属附加账号日志，避免混入主账号 antigravity', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-extra-agent-'))
    dirs.push(root)
    const primaryHome = path.join(root, 'primary')
    const extraHome = path.join(root, 'extra-work')
    const primaryConv = path.join(primaryHome, '.gemini', 'antigravity-cli', 'conversations')
    const extraConv = path.join(extraHome, '.gemini', 'antigravity-cli', 'conversations')
    await mkdir(primaryConv, { recursive: true })
    await mkdir(extraConv, { recursive: true })

    const primaryCid = 'aaaaaaaa-1111-1111-1111-111111111111'
    const extraCid = 'bbbbbbbb-2222-2222-2222-222222222222'
    const writeConvDb = (file: string, cid: string, input: number) => {
      const db = new DatabaseSync(file)
      try {
        db.exec(
          'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);',
        )
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
          0,
          makeGenMeta('gemini-4-neon', {
            model: 1401,
            requestId: `r-${cid}`,
            input,
            output: 100,
            cacheRead: 200,
          }),
        )
        db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
          1,
          15,
          3,
          makeStepMeta({
            sec: 1_760_000_000,
            stepIndex: 1,
            originCid: cid,
            model: 1401,
            requestId: `r-${cid}`,
            input,
            output: 100,
            cacheRead: 200,
          }),
        )
      } finally {
        db.close()
      }
    }

    const primaryDbFile = path.join(primaryConv, `${primaryCid}.db`)
    const extraDbFile = path.join(extraConv, `${extraCid}.db`)
    writeConvDb(primaryDbFile, primaryCid, 1_000)
    writeConvDb(extraDbFile, extraCid, 2_500)

    const harness = createScanHarness(primaryHome)
    const context: ScanContext = {
      ...harness.context,
      env: {
        [AGY_EXTRA_HOMES_ENV]: JSON.stringify([{ agentId: 'antigravity~work', home: extraHome }]),
      },
    }

    expect(await antigravityReader.scan(context)).toBe(true)
    expect(harness.committed.get(`antigravity:${primaryCid}:1`)).toMatchObject({
      agentId: 'antigravity',
      input: 1_000,
    })
    expect(harness.committed.get(`antigravity:${extraCid}:1`)).toMatchObject({
      agentId: 'antigravity~work',
      input: 2_500,
    })
    expect(harness.cursors.get(primaryDbFile)?.agentId).toBe('antigravity')
    expect(harness.cursors.get(extraDbFile)?.agentId).toBe('antigravity~work')
  })

  it('子代理缺少 workspace_uris 时沿父链继承工作区，并在 transcript 回退中过滤父会话克隆步骤', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-ws-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const parentCid = '11111111-aaaa-1111-1111-111111111111'
    const childCid = '22222222-bbbb-2222-2222-222222222222'
    const grandChildCid = '33333333-cccc-3333-3333-333333333333'
    const loopA = '44444444-dddd-4444-4444-444444444444'
    const loopB = '55555555-eeee-5555-5555-555555555555'

    const sumDb = new DatabaseSync(path.join(cliRoot, 'conversation_summaries.db'))
    try {
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE conversation_parents (
          conversation_id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL
        ) WITHOUT ROWID;
      `)
      const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)')
      ins.run(parentCid, '', '["file:///Users/me/inherited-repo"]')
      ins.run(childCid, parentCid, '[]')
      ins.run(loopA, loopB, '')
      ins.run(loopB, loopA, '')
      sumDb.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run(grandChildCid, childCid)
    } finally {
      sumDb.close()
    }

    const childDb = new DatabaseSync(path.join(convDir, `${childCid}.db`))
    try {
      childDb.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      `)
      childDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        0,
        makeGenMeta('gemini-4-neon', {
          model: 1532,
          requestId: 'r-child',
          input: 1_200,
          output: 300,
          cacheRead: 4_000,
        }),
      )
      childDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        1,
        15,
        3,
        makeStepMeta({
          sec: 1_760_000_000,
          stepIndex: 1,
          originCid: childCid,
          model: 1532,
          requestId: 'r-child',
          input: 1_200,
          output: 300,
          cacheRead: 4_000,
        }),
      )
    } finally {
      childDb.close()
    }

    const grandLog = path.join(
      cliRoot,
      'brain',
      grandChildCid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(grandLog), { recursive: true })
    await writeFile(
      grandLog,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          origin_cascade_id: childCid,
          created_at: '2026-12-07T10:00:00Z',
          model: 'gemini-4-neon',
          input_tokens: 9_999,
          output_tokens: 888,
          cache_read_tokens: 0,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          origin_cascade_id: grandChildCid,
          created_at: '2026-12-07T10:00:10Z',
          model: 'gemini-3.8-flash',
          input_tokens: 400,
          output_tokens: 150,
          cache_read_tokens: 1_000,
        }),
      ].join('\n') + '\n',
    )

    const harness = createScanHarness(home)
    expect(await antigravityReader.scan(harness.context)).toBe(true)
    expect([...harness.committed.keys()].sort()).toEqual([
      `antigravity:${childCid}:1`,
      `antigravity:${grandChildCid}:2`,
    ])
    expect(harness.committed.get(`antigravity:${childCid}:1`)?.project).toBe(
      '/Users/me/inherited-repo',
    )
    expect(harness.committed.get(`antigravity:${grandChildCid}:2`)).toMatchObject({
      project: '/Users/me/inherited-repo',
      model: 'gemini-3.8-flash',
      input: 400,
      output: 150,
      cacheRead: 1_000,
    })
  })
})
