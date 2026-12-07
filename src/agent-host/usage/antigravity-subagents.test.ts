import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { agent, methods, type SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentId } from '@shared/thread'
import type { AgentManager } from '../agents'
import type { AgyChild } from '../acp/agy-subagents'
import { AcpConnection, inProcessTransport } from '../acp/connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager, type SessionEvents } from '../sessions'
import { returnedFile, sessionsFile } from '../storage'
import { inThreadWorker } from '../testing/thread-worker'
import { inUsageWorker } from '../testing/usage-worker'
import { ThreadStore } from '../threads/store'
import {
  AntigravitySubagentUsageCollector,
  discoverAntigravityDescendants,
} from './antigravity-subagents'
import { UsageDb } from './db'
import { UsageManager } from './manager'
import { agySubagentUsageKey, antigravityReader } from './readers/antigravity'
import { recordRows } from './record'
import { UsageStore } from './store'

const dirs: string[] = []
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn()
  }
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
    thinking?: number
  } = {},
): Buffer {
  const parts: Buffer[] = []
  if (opts.model !== undefined) parts.push(fVarint(3, opts.model))
  if (
    opts.input !== undefined ||
    opts.output !== undefined ||
    opts.cacheRead !== undefined ||
    opts.requestId !== undefined ||
    opts.thinking !== undefined
  ) {
    const usage = Buffer.concat([
      ...(opts.model !== undefined ? [fVarint(1, opts.model)] : []),
      ...(opts.input !== undefined ? [fVarint(2, opts.input)] : []),
      ...(opts.output !== undefined ? [fVarint(3, opts.output)] : []),
      ...(opts.cacheRead !== undefined ? [fVarint(5, opts.cacheRead)] : []),
      ...(opts.requestId ? [fStr(7, opts.requestId)] : []),
      ...(opts.thinking !== undefined ? [fVarint(9, opts.thinking)] : []),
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

interface SummaryRowSpec {
  id: string
  parentId?: string
  appDataDir?: string
  workspaceUris?: string
}

function writeSummariesDb(
  cliRoot: string,
  rows: readonly SummaryRowSpec[],
  extraParents: readonly { id: string; parentId: string }[] = [],
): string {
  const file = path.join(cliRoot, 'conversation_summaries.db')
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        app_data_dir TEXT NOT NULL DEFAULT 'antigravity-cli',
        workspace_uris TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      ) WITHOUT ROWID;
    `)
    const ins = db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries (conversation_id, parent_conversation_id, app_data_dir, workspace_uris) VALUES (?, ?, ?, ?)',
    )
    for (const row of rows) {
      ins.run(
        row.id,
        row.parentId ?? '',
        row.appDataDir ?? 'antigravity-cli',
        row.workspaceUris ?? '',
      )
    }
    const insParent = db.prepare(
      'INSERT OR REPLACE INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)',
    )
    for (const pair of extraParents) {
      insParent.run(pair.id, pair.parentId)
    }
  } finally {
    db.close()
  }
  return file
}

interface ConvStepSpec {
  idx: number
  stepIndex?: number
  sec: number
  originCid: string
  responseModel?: string | null
  modelEnum?: number
  extraModelEnum?: string
  requestId?: string
  input: number
  output: number
  cacheRead: number
  thinking?: number
  genIdx?: number
  /** 为 true 时不生成对应 gen_metadata（模拟 CHECKPOINT 等无 gen 行）。 */
  omitGen?: boolean
}

function writeConvDb(convDir: string, cid: string, steps: readonly ConvStepSpec[]): string {
  const file = path.join(convDir, `${cid}.db`)
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
    `)
    const insGen = db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)')
    const insStep = db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?)')
    let nextGen = 0
    for (const step of steps) {
      let genIdx = step.genIdx
      if (!step.omitGen && step.responseModel !== undefined) {
        genIdx ??= nextGen++
        insGen.run(
          genIdx,
          makeGenMeta(step.responseModel, {
            model: step.modelEnum,
            extraModelEnum: step.extraModelEnum,
            requestId: step.requestId,
            input: step.input,
            output: step.output,
            cacheRead: step.cacheRead,
            thinking: step.thinking,
          }),
        )
      }
      insStep.run(
        step.idx,
        step.omitGen ? 23 : 15,
        3,
        makeStepMeta({
          sec: step.sec,
          stepIndex: step.stepIndex ?? step.idx,
          ...(genIdx !== undefined ? { genIdx } : {}),
          originCid: step.originCid,
          model: step.modelEnum,
          requestId: step.requestId,
          input: step.input,
          output: step.output,
          cacheRead: step.cacheRead,
          thinking: step.thinking,
        }),
      )
    }
  } finally {
    db.close()
  }
  return file
}

async function createUsageFixture(home: string, fromComputer = false) {
  const dbFile = path.join(home, 'state', 'usage.db')
  let managerRef: UsageManager | null = null
  const store = new UsageStore({
    file: dbFile,
    createWorker: (file) => inUsageWorker(file, [antigravityReader]),
    log: () => {},
    onChanged: () => managerRef?.rowsChanged(),
    onProgress: () => {},
    onStatus: (status) => managerRef?.storeStatus(status),
  })
  const manager = new UsageManager({
    store,
    readers: [antigravityReader],
    fromComputer,
    platform: 'darwin',
    home,
    env: async () => ({}),
    isScratch: () => false,
    log: () => {},
    changed: () => {},
    status: () => {},
  })
  managerRef = manager
  await store.ready
  cleanups.push(async () => {
    await manager.close()
  })
  return { dbFile, store, manager }
}

describe('Antigravity invoke_subagent usage collection & deduplication (#4310)', () => {
  it('准确采集多子代理与嵌套子代理的各模型 token，跳过 fork 父步骤与自身循环引用', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-usage-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const parentCid = '10000000-0000-0000-0000-000000000001'
    const child1Cid = '20000000-0000-0000-0000-000000000002'
    const child2Cid = '30000000-0000-0000-0000-000000000003'
    const grandChildCid = '40000000-0000-0000-0000-000000000004'
    const linkedChildCid = '50000000-0000-0000-0000-000000000005'
    const sec = 1_760_000_000
    const atMs = sec * 1000

    // 构造多级父子关系，并故意加入一条循环指回父会话的异常边（验证绝不死循环且绝不把父会话自身重复采集）。
    writeSummariesDb(
      cliRoot,
      [
        { id: parentCid, parentId: child1Cid, workspaceUris: '["file:///Users/me/repo"]' },
        { id: child1Cid, parentId: parentCid, workspaceUris: '["file:///Users/me/repo"]' },
        { id: child2Cid, parentId: parentCid, workspaceUris: '' },
        { id: grandChildCid, parentId: child1Cid, workspaceUris: '' },
      ],
      [{ id: linkedChildCid, parentId: child2Cid }],
    )

    // 父会话 .db（绝不能被子代理采集器误采集入 ob-sub）。
    writeConvDb(convDir, parentCid, [
      {
        idx: 1,
        sec,
        originCid: parentCid,
        responseModel: 'claude-opus-5-5-max',
        modelEnum: 1406,
        requestId: 'p-1',
        input: 99_999,
        output: 88_888,
        cacheRead: 777_777,
      },
    ])

    // 子代理 1：含 1 条正常步（带动态未知占位符模型 + thinking）、1 条 fork 自父会话的克隆步（必须过滤）、1 条无模型压缩步（继承模型）。
    writeConvDb(convDir, child1Cid, [
      {
        idx: 1,
        sec: sec + 10,
        originCid: parentCid,
        responseModel: 'claude-opus-5-5-max',
        modelEnum: 1406,
        requestId: 'forked-parent-step',
        input: 50_000,
        output: 10_000,
        cacheRead: 200_000,
      },
      {
        idx: 2,
        sec: sec + 20,
        originCid: child1Cid,
        responseModel: 'gemini-4-neon-xhigh',
        modelEnum: 1995,
        extraModelEnum: 'MODEL_PLACEHOLDER_M995',
        requestId: 'c1-2',
        input: 4_000,
        output: 1_200,
        cacheRead: 30_000,
        thinking: 800,
      },
      {
        idx: 3,
        sec: sec + 30,
        originCid: child1Cid,
        omitGen: true,
        input: 500,
        output: 300,
        cacheRead: 10_000,
      },
    ])

    // 子代理 2：使用不同模型 gemini-4-hydrogen。
    writeConvDb(convDir, child2Cid, [
      {
        idx: 1,
        sec: sec + 40,
        originCid: child2Cid,
        responseModel: 'gemini-4-hydrogen',
        modelEnum: 1525,
        requestId: 'c2-1',
        input: 2_500,
        output: 900,
        cacheRead: 15_000,
        thinking: 400,
      },
    ])

    // 孙子代理（嵌套深度 2）：仅存在 transcript.jsonl（含 cache_write_tokens、thinking_tokens 与 1 条 fork 父步骤应跳过）。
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
          origin_cascade_id: child1Cid,
          created_at: new Date((sec + 45) * 1000).toISOString(),
          model: 'gemini-4-neon',
          input_tokens: 99_000,
          output_tokens: 9_000,
          cache_read_tokens: 0,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          origin_cascade_id: grandChildCid,
          created_at: new Date((sec + 50) * 1000).toISOString(),
          model: 'gemini-3.8-flash-tiered',
          input_tokens: 1_100,
          output_tokens: 450,
          cache_read_tokens: 6_000,
          cache_write_tokens: 750,
          thinking_tokens: 200,
        }),
      ].join('\n') + '\n',
    )

    // 通过 conversation_parents 表关联的孙子代理（验证跨表发现）。
    writeConvDb(convDir, linkedChildCid, [
      {
        idx: 1,
        sec: sec + 60,
        originCid: linkedChildCid,
        responseModel: 'gemini-4-carbon',
        modelEnum: 1427,
        requestId: 'lc-1',
        input: 600,
        output: 200,
        cacheRead: 3_000,
      },
    ])

    const dbFile = path.join(home, 'state', 'usage.db')
    const usageDb = UsageDb.open(dbFile, () => {})
    cleanups.push(() => usageDb.close())

    const collector = new AntigravitySubagentUsageCollector({
      home,
      platform: 'darwin',
      write: async (rows) => {
        usageDb.write(rows)
      },
      log: () => {},
      retryDelayMs: 0,
    })

    const totals = await collector.collect({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/repo',
    })

    // 父会话绝不出现在子代理采集结果中。
    expect(totals[parentCid]).toBeUndefined()
    // 子代理 1：仅计入 idx=2 与 idx=3（已过滤 idx=1 克隆父步骤），thinking 保留在 thought 且不重复加入 total。
    expect(totals[child1Cid]).toEqual({
      total: 4_500 + 1_500 + 40_000,
      input: 4_500,
      output: 1_500,
      thought: 800,
      cacheRead: 40_000,
      cacheWrite: null,
    })
    expect(totals[child2Cid]).toEqual({
      total: 2_500 + 900 + 15_000,
      input: 2_500,
      output: 900,
      thought: 400,
      cacheRead: 15_000,
      cacheWrite: null,
    })
    expect(totals[grandChildCid]).toEqual({
      total: 1_100 + 450 + 6_000 + 750,
      input: 1_100,
      output: 450,
      thought: 200,
      cacheRead: 6_000,
      cacheWrite: 750,
    })
    expect(totals[linkedChildCid]).toEqual({
      total: 600 + 200 + 3_000,
      input: 600,
      output: 200,
      thought: null,
      cacheRead: 3_000,
      cacheWrite: null,
    })

    // 校验 usage.db 中 source = 'kettu' 的模型拆分、各字段与 reasoning=null（避免 rowTotal 双计）。
    const summary = usageDb.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      { antigravity: 'kettu' },
    )
    const byModel = new Map(summary.models.map((m) => [m.model, m]))
    expect(byModel.has('claude-opus-5-5-max')).toBe(false)
    expect(byModel.get('gemini-4-neon-xhigh')).toMatchObject({
      input: 4_500,
      output: 1_500,
      reasoning: 0,
      cacheRead: 40_000,
      cacheWrite: 0,
      requests: 2,
      turns: 0,
    })
    expect(byModel.get('gemini-4-hydrogen')).toMatchObject({
      input: 2_500,
      output: 900,
      reasoning: 0,
      cacheRead: 15_000,
      cacheWrite: 0,
      requests: 1,
      turns: 0,
    })
    expect(byModel.get('gemini-3.8-flash-tiered')).toMatchObject({
      input: 1_100,
      output: 450,
      reasoning: 0,
      cacheRead: 6_000,
      cacheWrite: 750,
      requests: 1,
      turns: 0,
    })
    expect(byModel.get('gemini-4-carbon')).toMatchObject({
      input: 600,
      output: 200,
      reasoning: 0,
      cacheRead: 3_000,
      cacheWrite: 0,
      requests: 1,
      turns: 0,
    })

    // 确认主键使用 ob-sub 前缀，绝不污染 sessionTurnUsage 的 ob:<sessionId>: 范围查询。
    expect(usageDb.sessionTurnUsage(parentCid)).toEqual({})
    expect(usageDb.sessionTurnUsage(child1Cid)).toEqual({})
  })

  it('重复扫描、跨重启清缓存重扫、多轮唤醒增量追加与离线 log 扫描共存时均 100% 幂等去重', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-idem-'))
    dirs.push(home)

    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const parentKettuId = 'kettu-parent-sess'
    const parentCid = 'aaaa0000-0000-0000-0000-000000000001'
    const childCid = 'bbbb0000-0000-0000-0000-000000000002'
    const sec = 1_760_000_000
    const atMs = sec * 1000

    writeSummariesDb(cliRoot, [
      { id: parentCid, workspaceUris: '["file:///Users/me/proj"]' },
      { id: childCid, parentId: parentCid, workspaceUris: '["file:///Users/me/proj"]' },
    ])

    // 父会话落盘数据（1 步：Opus 5.5）。
    writeConvDb(convDir, parentCid, [
      {
        idx: 1,
        sec,
        originCid: parentCid,
        responseModel: 'claude-opus-5-5',
        modelEnum: 1368,
        requestId: 'p-1',
        input: 10_000,
        output: 2_000,
        cacheRead: 100_000,
      },
    ])

    // 子代理第 1 轮落盘数据（2 步：Gemini 4 Neon）。
    const childDbFile = writeConvDb(convDir, childCid, [
      {
        idx: 1,
        sec: sec + 10,
        originCid: childCid,
        responseModel: 'gemini-4-neon',
        modelEnum: 1532,
        requestId: 'c-1',
        input: 3_000,
        output: 600,
        cacheRead: 20_000,
      },
      {
        idx: 2,
        sec: sec + 20,
        originCid: childCid,
        responseModel: 'gemini-4-neon',
        modelEnum: 1532,
        requestId: 'c-2',
        input: 1_500,
        output: 400,
        cacheRead: 25_000,
      },
    ])
    await utimes(childDbFile, sec + 20, sec + 20)

    const { manager } = await createUsageFixture(home, true)

    // 1. 写入父会话的 Kettu 实时回合记录（模拟 session/prompt 结束）。
    const parentRows = recordRows({
      sessionId: parentKettuId,
      acpSessionId: parentCid,
      agentId: 'antigravity',
      project: '/Users/me/proj',
      turnEntryId: 'e:10',
      at: atMs,
      tokens: {
        total: 112_000,
        input: 10_000,
        output: 2_000,
        thought: null,
        cacheRead: 100_000,
        cacheWrite: null,
      },
      models: [],
      model: 'claude-opus-5-5',
    })
    manager.record(parentRows)

    // 2. 首次采集子代理用量。
    const first = await manager.recordAntigravitySubagents({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/proj',
    })
    expect(first[childCid]).toMatchObject({
      input: 4_500,
      output: 1_000,
      cacheRead: 45_000,
    })

    // 3. 立即重复采集多次（命中签名缓存）并触发离线 log 扫描（source = 'log' 同时存在）。
    await manager.recordAntigravitySubagents({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/proj',
    })
    await manager.sync()

    // 校验 scope = 'kettu' 与 scope = 'computer' 均严格等于 父+子 真实总计，零双计。
    const kettuSummary1 = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'kettu',
    )
    const compSummary1 = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'computer',
    )
    expect(kettuSummary1.days[0]).toMatchObject({
      input: 14_500,
      output: 3_000,
      cacheRead: 145_000,
      turns: 1,
    })
    expect(compSummary1.days[0]).toMatchObject({
      input: 14_500,
      output: 3_000,
      cacheRead: 145_000,
    })

    // 4. 模拟子代理被 send_message 第二次唤醒：追加 idx=3，并推进 mtime。
    const db2 = new DatabaseSync(childDbFile)
    try {
      db2.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        2,
        makeGenMeta('gemini-4-neon', {
          model: 1532,
          requestId: 'c-3',
          input: 2_000,
          output: 500,
          cacheRead: 30_000,
        }),
      )
      db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        3,
        15,
        3,
        makeStepMeta({
          sec: sec + 60,
          stepIndex: 3,
          genIdx: 2,
          originCid: childCid,
          model: 1532,
          requestId: 'c-3',
          input: 2_000,
          output: 500,
          cacheRead: 30_000,
        }),
      )
    } finally {
      db2.close()
    }
    await utimes(childDbFile, sec + 60, sec + 60)

    const second = await manager.recordAntigravitySubagents({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/proj',
    })
    expect(second[childCid]).toMatchObject({
      input: 6_500,
      output: 1_500,
      cacheRead: 75_000,
    })

    // 5. 模拟进程重启后使用全新的采集器对同一个 usage.db 再次采集，验证数据库主键幂等去重。
    const rawDb = UsageDb.open(path.join(home, 'state', 'usage.db'), () => {})
    cleanups.push(() => rawDb.close())
    const restartedCollector = new AntigravitySubagentUsageCollector({
      home,
      platform: 'darwin',
      write: async (rows) => {
        rawDb.write(rows)
      },
      log: () => {},
      retryDelayMs: 0,
    })
    await restartedCollector.collect({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/proj',
    })

    // 再次同步离线 log 源后比对两套口径，必须完全一致且无任何重复计费。
    await manager.sync()
    const kettuSummary2 = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'kettu',
    )
    const compSummary2 = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'computer',
    )
    expect(kettuSummary2.days[0]).toMatchObject({
      input: 16_500,
      output: 3_500,
      cacheRead: 175_000,
      turns: 1,
    })
    expect(compSummary2.days[0]).toMatchObject({
      input: 16_500,
      output: 3_500,
      cacheRead: 175_000,
    })

    // 6. 验证父会话的 sessionTurnUsage 仅返回父会话自身 turn_end，不受 ob-sub 影响。
    const turnUsage = await manager.sessionTurnUsage(parentKettuId, ['e:10'])
    expect(turnUsage['e:10']?.models).toHaveLength(1)
    expect(turnUsage['e:10']?.models[0]).toMatchObject({
      model: 'claude-opus-5-5',
      input: 10_000,
      output: 2_000,
      cacheRead: 100_000,
    })

    // 7. clearRecord 清空 source = 'kettu' 与内存签名缓存后，可重新采集且不影响 source = 'log'。
    await manager.clearRecord()
    const afterClearKettu = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'kettu',
    )
    expect(afterClearKettu.days).toEqual([])
    await manager.recordAntigravitySubagents({
      agentId: 'antigravity',
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      project: '/Users/me/proj',
    })
    const afterReRecord = await manager.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'kettu',
    )
    expect(afterReRecord.days[0]).toMatchObject({
      input: 6_500,
      output: 1_500,
      cacheRead: 75_000,
    })
  })

  it('无 usage 字段、损坏/空文件、非法路径 ID 时安全降级，并支持附加账号 configDir 隔离目录', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-safe-'))
    dirs.push(root)
    const primaryHome = path.join(root, 'primary')
    const extraHome = path.join(root, 'antigravity-work')
    const cliRoot = path.join(extraHome, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(convDir, { recursive: true })

    const parentCid = 'cccc0000-0000-0000-0000-000000000001'
    const corruptDbWithFallbackCid = 'cccc0000-0000-0000-0000-000000000002'
    const emptyLogCid = 'cccc0000-0000-0000-0000-000000000003'
    const noUsageCid = 'cccc0000-0000-0000-0000-000000000004'
    const missingCid = 'cccc0000-0000-0000-0000-000000000005'

    writeSummariesDb(cliRoot, [
      { id: parentCid, workspaceUris: '["file:///Users/me/work-repo"]' },
      { id: corruptDbWithFallbackCid, parentId: parentCid },
      { id: emptyLogCid, parentId: parentCid },
      { id: noUsageCid, parentId: parentCid },
      { id: missingCid, parentId: parentCid },
    ])

    // 1. 损坏的 .db 文件 + 混有坏 JSON 行的 transcript.jsonl 回退（应跳过坏 .db 与坏行，采集有效行）。
    await writeFile(path.join(convDir, `${corruptDbWithFallbackCid}.db`), Buffer.alloc(8192, 0xff))
    const fallbackLog = path.join(
      cliRoot,
      'brain',
      corruptDbWithFallbackCid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(fallbackLog), { recursive: true })
    await writeFile(
      fallbackLog,
      [
        '{not valid json with "_tokens": 123',
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', text: 'hello' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-07T10:00:00Z',
          model: 'gemini-4-neon',
          input_tokens: 800,
          output_tokens: 250,
          cache_read_tokens: 5_000,
          cache_creation_tokens: 150,
        }),
      ].join('\n') + '\n',
    )

    // 2. 空 transcript 文件。
    const emptyLog = path.join(
      cliRoot,
      'brain',
      emptyLogCid,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    await mkdir(path.dirname(emptyLog), { recursive: true })
    await writeFile(emptyLog, '')

    // 3. 有效 .db 但所有步骤均无 usage 字段。
    const noUsageDb = new DatabaseSync(path.join(convDir, `${noUsageCid}.db`))
    try {
      noUsageDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);',
      )
      noUsageDb
        .prepare('INSERT INTO steps VALUES (1, 1, 3, ?)')
        .run(fBytes(1, fVarint(1, 1_760_000_000)))
    } finally {
      noUsageDb.close()
    }

    const written: ReturnType<typeof recordRows> = []
    const collector = new AntigravitySubagentUsageCollector({
      home: primaryHome,
      platform: 'darwin',
      write: async (rows) => {
        written.push(...rows)
      },
      log: () => {},
      retryDelayMs: 0,
    })

    const totals = await collector.collect({
      agentId: 'antigravity~work' as AgentId,
      configDir: extraHome,
      excludeSessionIds: [parentCid],
      parentSessionIds: [parentCid],
      childSessionIds: ['../escape-attempt', 'bad/path'],
      project: null,
    })

    expect(Object.keys(totals)).toEqual([corruptDbWithFallbackCid])
    expect(totals[corruptDbWithFallbackCid]).toEqual({
      total: 800 + 250 + 5_000 + 150,
      input: 800,
      output: 250,
      thought: null,
      cacheRead: 5_000,
      cacheWrite: 150,
    })
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      key: agySubagentUsageKey('antigravity~work' as AgentId, corruptDbWithFallbackCid, 3),
      source: 'kettu',
      agentId: 'antigravity~work',
      sessionId: corruptDbWithFallbackCid,
      project: '/Users/me/work-repo',
      model: 'gemini-4-neon',
      input: 800,
      output: 250,
      reasoning: null,
      cacheRead: 5_000,
      cacheWrite: 150,
    })
  })

  it('发现函数严格排除父会话与不合法会话 ID', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-discover-'))
    dirs.push(home)
    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    await mkdir(cliRoot, { recursive: true })
    writeSummariesDb(cliRoot, [
      { id: 'parent-1', parentId: '' },
      { id: 'child-1', parentId: 'parent-1' },
      { id: '../bad', parentId: 'parent-1' },
    ])

    const found = await discoverAntigravityDescendants({
      home,
      platform: 'darwin',
      excludeSessionIds: ['parent-1'],
      parentSessionIds: ['parent-1'],
      childSessionIds: ['parent-1', '../bad'],
      log: () => {},
    })
    expect(found.map((item) => item.normId)).toEqual(['child-1'])
  })

  it('SessionManager 在 Antigravity 子代理结束与父会话 endTurn 时写入 usage.db 并同步子代理 usage.tokens（二次唤醒不重复累加）', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sub-e2e-'))
    dirs.push(root)
    const home = path.join(root, 'home')
    const repo = path.join(root, 'repo')
    const cliRoot = path.join(home, '.gemini', 'antigravity-cli')
    const convDir = path.join(cliRoot, 'conversations')
    await mkdir(repo, { recursive: true })
    await mkdir(convDir, { recursive: true })

    const parentAcp = 'dddd0000-0000-0000-0000-000000000001'
    const childAcp = 'eeee0000-0000-0000-0000-000000000002'
    const sec = Math.floor(Date.now() / 1000)
    const atMs = sec * 1000

    writeSummariesDb(cliRoot, [
      { id: parentAcp, workspaceUris: `["file://${repo}"]` },
      { id: childAcp, parentId: parentAcp, workspaceUris: `["file://${repo}"]` },
    ])

    // 子代理第 1 轮落盘用量。
    const childDbFile = writeConvDb(convDir, childAcp, [
      {
        idx: 1,
        sec,
        originCid: childAcp,
        responseModel: 'gemini-4-neon',
        modelEnum: 1532,
        requestId: 'e2e-c1',
        input: 3_200,
        output: 800,
        cacheRead: 16_000,
        thinking: 300,
      },
    ])
    await utimes(childDbFile, sec, sec)

    const agyRows: AgyChild[] = []
    const childGate: { resolve: (() => void) | null } = { resolve: null }
    const releaseChild = (): void => {
      childGate.resolve?.()
      childGate.resolve = null
    }
    let promptRound = 0

    const app = agent({ name: 'agy-subagent-usage-e2e' })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { load: {}, close: {} } },
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
        authMethods: [],
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: parentAcp }))
      .onRequest(methods.agent.session.load, async (ctx) => {
        await ctx.client.notify(methods.client.session.update, {
          sessionId: ctx.params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Subagent working.' },
          } as SessionUpdate,
        })
        return {}
      })
      .onRequest(methods.agent.session.prompt, async (ctx) => {
        promptRound++
        const toolName = promptRound === 1 ? 'invoke_subagent' : 'send_message'
        await ctx.client.notify(methods.client.session.update, {
          sessionId: parentAcp,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `call_${promptRound}`,
            name: toolName,
            kind: 'other',
            title: `Run ${toolName}`,
            status: 'completed',
            rawInput:
              promptRound === 1
                ? { Prompt: 'Check code', Role: 'Worker', TypeName: 'self' }
                : { Message: 'Do more', Recipient: childAcp },
          } as unknown as SessionUpdate,
        })
        if (promptRound === 1) {
          agyRows.push({
            id: childAcp,
            parentId: parentAcp,
            status: 'CASCADE_RUN_STATUS_RUNNING',
            killed: false,
            agent: 'self',
            title: 'Worker',
          })
        } else {
          agyRows[0]!.status = 'CASCADE_RUN_STATUS_RUNNING'
        }
        await new Promise<void>((resolve) => {
          childGate.resolve = resolve
        })
        return {
          stopReason: 'end_turn' as const,
          usage: {
            totalTokens: 11_000,
            inputTokens: 1_000,
            outputTokens: 500,
            cachedReadTokens: 9_500,
          },
        }
      })

    const connection = AcpConnection.connect(inProcessTransport(app), {
      traffic: () => {},
      account: () => {},
      ignored: () => {},
      log: () => {},
      agentId: 'antigravity',
      home,
      agyStore: async (parentIds) => agyRows.filter((row) => parentIds.includes(row.parentId)),
    })
    cleanups.push(() => connection.close())
    const init = await connection.initialize('1.0.0')

    const threads = new ThreadStore({
      file: path.join(root, 'state', 'threads.db'),
      createWorker: (data) => inThreadWorker(data),
      log: () => {},
    })
    cleanups.push(async () => {
      await threads.close()
    })
    const { manager: usage } = await createUsageFixture(home, false)

    const runtime = { id: 'antigravity' as const, init, connection }
    const agents = {
      has: (id: string) => id === 'antigravity',
      hasContext: () => false,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Google Antigravity',
      ids: () => ['antigravity' as const],
      ensureReady: async () => runtime,
      runtime: () => runtime,
      whileOpening: (_agentId: string, start: Promise<unknown>) => start,
      sessionsChanged: () => {},
      signedIn: () => {},
      restoreConfig: (_agentId: string, config: unknown[]) => config,
      status: () => ({
        id: 'antigravity',
        state: 'ready',
        name: 'Google Antigravity',
        account: null,
        limits: null,
        capabilities: init.capabilities,
      }),
      runningConfig: () => null,
      environmentConfig: () => null,
      configFolder: () => null,
      modelChoices: () => [],
      authRequired: () => {},
      recordLimit: () => {},
      limitsAllowed: () => {},
      extraUsageChanged: () => {},
      noteSessionCwd: () => {},
      onRuntimeReplaced: () => () => {},
    } as unknown as AgentManager

    const projects = {
      has: () => true,
      get: () => ({ path: repo, name: 'repo' }),
      list: () => [{ path: repo, name: 'repo' }],
      resolveDirectory: async (folder: string) => folder,
      add: async () => {},
    } as unknown as Projects

    const scratch = {
      contains: () => false,
    } as unknown as ScratchFolders

    const events = new Proxy(
      {},
      {
        get: () => () => {},
      },
    ) as SessionEvents

    const sessions = new SessionManager({
      platform: 'darwin',
      agents,
      projects,
      scratch,
      file: sessionsFile(path.join(root, 'state'), () => {}),
      returned: returnedFile(path.join(root, 'state'), () => {}),
      portOpen: () => true,
      threads,
      reportsDir: path.join(root, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      usage,
      settings: () =>
        ({
          startModes: {},
          usage: { fromComputer: false, sidebar: 'today', limits: 'used', tokenUnit: 'locale' },
          promptSuggestions: false,
          memory: { enabled: false },
        }) as never,
    })
    await sessions.load()
    cleanups.push(async () => {
      sessions.shutdown()
      await sessions.flush()
    })

    const created = await sessions.create({
      agentId: 'antigravity',
      projectPath: repo,
    })
    sessions.watch(created.id, 'p1')

    // 辅助等待条件达成。
    const waitFor = async (
      check: () => Promise<boolean> | boolean,
      describeState?: () => Promise<unknown> | unknown,
      timeoutMs = 4_000,
    ) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (await check()) return
        await new Promise((r) => setTimeout(r, 30))
      }
      const state = describeState ? await describeState() : undefined
      throw new Error(`Timed out waiting for condition: ${JSON.stringify(state)}`)
    }

    // 第 1 轮：启动子代理并结束。
    await sessions.prompt(created.id, [{ type: 'text', text: 'Run subagent' }], 'p1')
    await waitFor(
      () => sessions.list().some((s) => s.origin === 'subagent'),
      () => sessions.list(),
    )
    const childSession = sessions.list().find((s) => s.origin === 'subagent')!
    sessions.watch(childSession.id, 'p1')

    agyRows[0]!.status = 'CASCADE_RUN_STATUS_IDLE'
    releaseChild()

    // 等待子代理 usage.tokens 同步完成且 usage.db 写入父+子记录。
    await waitFor(
      async () => {
        const snap = await sessions.snapshot(childSession.id)
        const sum = await usage.summary(
          [atMs - 3_600_000, atMs + 3_600_000],
          atMs - 3_600_000,
          atMs + 3_600_000,
          'kettu',
        )
        return snap.session.usage?.tokens?.input === 3_200 && (sum.days[0]?.input ?? 0) === 4_200
      },
      async () => ({
        parent: (await sessions.snapshot(created.id)).session,
        child: (await sessions.snapshot(childSession.id)).session,
        summary: await usage.summary(
          [atMs - 3_600_000, atMs + 3_600_000],
          atMs - 3_600_000,
          atMs + 3_600_000,
          'kettu',
        ),
      }),
    )

    const snap1 = await sessions.snapshot(childSession.id)
    expect(snap1.session.usage?.tokens).toEqual({
      total: 20_000,
      input: 3_200,
      output: 800,
      thought: 300,
      cacheRead: 16_000,
      cacheWrite: null,
    })

    // 第 2 轮：再次通过 send_message 唤醒同一个子代理，追加 idx=2。
    const db2 = new DatabaseSync(childDbFile)
    try {
      db2.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
        1,
        makeGenMeta('gemini-4-neon', {
          model: 1532,
          requestId: 'e2e-c2',
          input: 1_800,
          output: 400,
          cacheRead: 14_000,
          thinking: 100,
        }),
      )
      db2.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
        2,
        15,
        3,
        makeStepMeta({
          sec: sec + 30,
          stepIndex: 2,
          genIdx: 1,
          originCid: childAcp,
          model: 1532,
          requestId: 'e2e-c2',
          input: 1_800,
          output: 400,
          cacheRead: 14_000,
          thinking: 100,
        }),
      )
    } finally {
      db2.close()
    }
    await utimes(childDbFile, sec + 30, sec + 30)

    await sessions.prompt(created.id, [{ type: 'text', text: 'Wake subagent' }], 'p1')
    await waitFor(() => promptRound === 2 && childGate.resolve !== null)
    agyRows[0]!.status = 'CASCADE_RUN_STATUS_IDLE'
    releaseChild()

    // 第 2 轮后：父会话共 2 轮（input=2000, output=1000, cacheRead=19000），子代理共 2 步（input=5000, output=1200, cacheRead=30000），总计绝无重复累加。
    await waitFor(async () => {
      const snap = await sessions.snapshot(childSession.id)
      const sum = await usage.summary(
        [atMs - 3_600_000, atMs + 3_600_000],
        atMs - 3_600_000,
        atMs + 3_600_000,
        'kettu',
      )
      return snap.session.usage?.tokens?.input === 5_000 && (sum.days[0]?.input ?? 0) === 7_000
    })

    const snap2 = await sessions.snapshot(childSession.id)
    expect(snap2.session.usage?.tokens).toEqual({
      total: 36_200,
      input: 5_000,
      output: 1_200,
      thought: 400,
      cacheRead: 30_000,
      cacheWrite: null,
    })

    const finalSummary = await usage.summary(
      [atMs - 3_600_000, atMs + 3_600_000],
      atMs - 3_600_000,
      atMs + 3_600_000,
      'kettu',
    )
    expect(finalSummary.days[0]).toMatchObject({
      input: 7_000,
      output: 2_200,
      cacheRead: 49_000,
      turns: 2,
    })
  })
})
