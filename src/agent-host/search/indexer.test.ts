import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { queryWords } from '@shared/search-fold'
import type { ThreadEntry } from '@shared/thread'
import { ThreadDb } from '../threads/db'
import type { ThreadWrite } from '../threads/model'
import { INDEX_FILE, INDEX_FORMAT, SearchIndex } from './index'
import { Indexer } from './indexer'
import { MAX_ORDINARY_TOOL_CHARS } from './messages'

const head = { agentId: 'claude-code', acpSessionId: 'acp-1' } as const
const dirs: string[] = []
const logs: string[] = []
const open: { close(): void }[] = []

afterEach(() => {
  for (const item of open.splice(0)) {
    try {
      item.close()
    } catch {
      // Already closed by the test.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  logs.length = 0
})

const say = (
  id: string,
  text: string,
  extra: Partial<Extract<ThreadEntry, { kind: 'user' }>> = {},
): ThreadEntry => ({
  kind: 'user',
  id,
  content: [{ type: 'text', text }],
  ...extra,
})
const reply = (id: string, markdown: string, streaming = false): ThreadEntry => ({
  kind: 'agent',
  id,
  markdown,
  attachments: [],
  streaming,
})
const tool = (id: string): ThreadEntry => ({
  kind: 'tool',
  id,
  title: id,
  toolKind: 'read',
  status: 'completed',
  content: [],
  locations: [],
  permission: null,
  permissionResult: null,
})

interface Setup {
  db: ThreadDb
  index: SearchIndex
  indexer: Indexer
  idle: () => Promise<void>
  /** Writes to the thread database and applies it to the index, as the worker does. */
  write(sessionId: string, entries: ThreadWrite['entries'], replace?: boolean): void
  found(query: string): [string, number, number][]
}

let clock = 0

function setup(options: { start?: boolean } = {}): Setup {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-indexer-'))
  dirs.push(dir)
  const db = ThreadDb.open(
    path.join(dir, 'threads.db'),
    () => {},
    () => ++clock,
  )
  open.push(db)
  const file = path.join(dir, INDEX_FILE)
  const index = SearchIndex.open(file, (_level, message) => logs.push(message))
  let wake: () => void = () => {}
  const indexer = new Indexer(db, index, file, (_level, message) => logs.push(message), {
    startDelayMs: 0,
    retryMs: 5,
    sliceRestMs: 0,
    onIdle: () => wake(),
  })
  open.push({ close: () => indexer.stop() })
  const idle = (): Promise<void> => new Promise((resolve) => (wake = resolve))
  if (options.start) indexer.start()
  return {
    db,
    index,
    indexer,
    idle,
    write(sessionId, entries, replace) {
      const before = indexer.markBefore(sessionId)
      const change: ThreadWrite = { head, entries, ...(replace ? { replace } : {}) }
      db.write(sessionId, change)
      indexer.written(sessionId, change, before)
    },
    found: (query) =>
      indexer
        .current()
        .find(queryWords(query))
        .map((c) => [c.sessionId, c.pos, c.matches]),
  }
}

it('builds the index of threads written before it, newest first, and tells how far it is', async () => {
  const s = setup()
  for (let n = 0; n < 6; n++) {
    s.db.write(`s${n}`, {
      head,
      entries: [{ pos: 0, entry: say(`u${n}`, `question ${n} about indexing`) }],
    })
  }
  const progress: (number | null)[] = []
  const original = s.index.setBuild.bind(s.index)
  s.index.setBuild = (value) => {
    progress.push(value ? value.done : null)
    original(value)
  }
  const done = s.idle()
  s.indexer.start()
  await done
  expect(s.found('indexing').map(([id]) => id)).toEqual(['s5', 's4', 's3', 's2', 's1', 's0'])
  expect(s.index.build()).toBeNull()
  // Announced because it is more than a few sessions, and cleared at the end.
  expect(progress.at(0)).toBe(0)
  expect(progress.at(-1)).toBeNull()
  expect(new Map(s.db.threadMarks())).toEqual(s.index.marks())
})

it("reads a long session in ranges, tool output and Kettu's own messages left out", async () => {
  const s = setup({ start: true })
  const entries: ThreadWrite['entries'] = []
  for (let pos = 0; pos < 1_000; pos++) entries.push({ pos, entry: tool(`t${pos}`) })
  entries[3] = { pos: 3, entry: say('first', 'needle at the start', {}) }
  entries[200] = { pos: 200, entry: say('kettu', 'needle from Kettu', { kettu: true }) }
  entries[450] = { pos: 450, entry: reply('mid', 'needle in the middle') }
  entries[999] = { pos: 999, entry: reply('last', 'needle at the end') }
  s.db.write('long', { head, entries })
  await s.idle()
  expect(s.found('needle')).toEqual([['long', 999, 3]])
})

it('applies each write as it commits, once a reply is final', async () => {
  const s = setup({ start: true })
  await s.idle()
  s.write('s1', [{ pos: 0, entry: say('u0', 'please add search') }])
  s.write('s1', [{ pos: 1, entry: reply('a0', 'adding the sear', true) }])
  expect(s.found('search')).toEqual([['s1', 0, 1]])
  s.write('s1', [{ pos: 1, entry: reply('a0', 'added the search index') }])
  expect(s.found('search')).toEqual([['s1', 1, 2]])
  // The answer Kettu sends for a card and a message Kettu wrote itself are no messages of the
  // user's, and tool output is no text.
  s.write('s1', [
    { pos: 2, entry: say('u1', 'search approved', { approval: true }) },
    { pos: 3, entry: tool('t0') },
    { pos: 4, entry: say('u2', 'search reminder', { kettu: true }) },
  ])
  expect(s.found('approved')).toEqual([])
  expect(s.found('reminder')).toEqual([])
  // A reply written again with other words is found by them.
  s.write('s1', [{ pos: 1, entry: reply('a0', 'built the lookup') }])
  expect(s.found('index')).toEqual([])
  expect(s.found('lookup')).toEqual([['s1', 1, 1]])
  expect(s.indexer.current().mark('s1')).toBe(s.db.threadState('s1')!.updatedAt)
})

it('replaces a rewritten thread and drops a removed one', async () => {
  const s = setup({ start: true })
  await s.idle()
  s.write('s1', [{ pos: 0, entry: say('u0', 'old words') }])
  s.write('s1', [{ pos: 0, entry: say('v0', 'replayed words') }], true)
  expect(s.found('old')).toEqual([])
  expect(s.found('replayed')).toEqual([['s1', 0, 1]])
  s.db.remove(['s1'])
  s.indexer.removed(['s1'])
  expect(s.found('replayed')).toEqual([])
  expect(s.indexer.current().marks().size).toBe(0)
})

it('catches up on what an update missed, and drops what is gone, when it reconciles', async () => {
  const s = setup({ start: true })
  await s.idle()
  s.write('s1', [{ pos: 0, entry: say('u0', 'first message') }])
  // Written to the thread database but never applied, as after a crash.
  s.db.write('s1', { head, entries: [{ pos: 1, entry: say('u1', 'missed message') }] })
  // A later write that is applied cannot make the session look current.
  s.write('s1', [{ pos: 2, entry: say('u2', 'later message') }])
  expect(s.found('missed')).toEqual([])
  expect(s.indexer.current().mark('s1')).not.toBe(s.db.threadState('s1')!.updatedAt)
  // A thread the index still holds but the database lost.
  s.indexer
    .current()
    .replace('ghost', [{ pos: 0, entryId: 'g', role: 'user', text: 'ghost message' }], 1)
  const done = s.idle()
  s.indexer.recovered()
  await done
  expect(s.found('message').map(([id, pos, n]) => [id, pos, n])).toEqual([['s1', 2, 3]])
  expect(s.found('ghost')).toEqual([])
  expect(s.indexer.current().mark('s1')).toBe(s.db.threadState('s1')!.updatedAt)
})

it('does not stop for a failed update: it is logged and checked again', async () => {
  const s = setup({ start: true })
  await s.idle()
  s.write('s1', [{ pos: 0, entry: say('u0', 'kept message') }])
  const failing = s.indexer.current()
  failing.apply = () => {
    throw new Error('disk full')
  }
  const done = s.idle()
  s.write('s1', [{ pos: 1, entry: say('u1', 'missed message') }])
  expect(logs.some((line) => line.includes('disk full'))).toBe(true)
  delete (failing as { apply?: unknown }).apply
  await done
  expect(s.found('missed')).toEqual([['s1', 1, 1]])
})

it('indexes plan cards and tool contents on live writes and full reconciles', async () => {
  const s = setup({ start: true })
  await s.idle()

  const planPending: ThreadEntry = {
    kind: 'tool',
    id: 'plan-1',
    title: 'ExitPlanMode',
    toolKind: 'switch_mode',
    status: 'in_progress',
    content: [],
    locations: [],
    planVersion: 1,
    permission: {
      requestId: 'req-plan-1',
      options: [{ id: 'approve', name: 'Approve', kind: 'allow_once' }],
      plan: {
        markdown: '# Architecture Plan\nVerify PLAN_UNIQUE_TOKEN end to end',
        previous: null,
      },
    },
    permissionResult: null,
  }
  const bashStep: ThreadEntry = {
    kind: 'tool',
    id: 'bash-1',
    title: 'Run vitest',
    toolKind: 'execute',
    status: 'completed',
    rawInput: 'pnpm vitest run --grep TOOL_CMD_TOKEN',
    content: [{ type: 'markdown', markdown: 'Assertion failed: TOOL_OUTPUT_TOKEN' }],
    locations: [],
    permission: null,
    permissionResult: null,
  }
  const genuiCard: ThreadEntry = {
    kind: 'genui',
    id: 'genui-1',
    format: 1,
    mode: 'spec',
    title: 'Release Checklist',
    interaction: 'blocking',
    status: 'waiting',
    spec: { body: [{ type: 'text', content: 'Checklist ready' }] },
    state: {},
    fallbackMarkdown: 'Verify GENUI_RECONCILE_TOKEN',
    after: null,
  }

  // Live write path: plan card is found both globally and in-session; bash tool is found in-session.
  s.write('s1', [
    { pos: 0, entry: say('u0', 'Please draft a rollout plan') },
    { pos: 1, entry: planPending },
    { pos: 2, entry: bashStep },
    { pos: 3, entry: genuiCard },
  ])
  expect(s.found('PLAN_UNIQUE_TOKEN')).toEqual([['s1', 1, 1]])
  expect(s.found('TOOL_OUTPUT_TOKEN')).toEqual([])
  expect(
    s.indexer
      .current()
      .findIn('s1', queryWords('PLAN_UNIQUE_TOKEN'), 10)
      .matches.map((m) => m.entryId),
  ).toEqual(['plan-1'])
  expect(
    s.indexer
      .current()
      .findIn('s1', queryWords('TOOL_CMD_TOKEN'), 10)
      .matches.map((m) => m.entryId),
  ).toEqual(['bash-1'])
  expect(
    s.indexer
      .current()
      .findIn('s1', queryWords('TOOL_OUTPUT_TOKEN'), 10)
      .matches.map((m) => m.entryId),
  ).toEqual(['bash-1'])

  // Full reconcile path via ThreadDb.messagesIn (e.g. rebuilding an index from existing threads).
  const settledPlan: ThreadEntry = {
    ...planPending,
    status: 'completed',
    permission: null,
    content: [{ type: 'markdown', markdown: '# Architecture Plan\nVerify PLAN_SETTLED_TOKEN' }],
    permissionResult: { optionId: 'keep', kind: 'reject_once', note: 'PLAN_NOTE_TOKEN' },
  }
  s.db.write('s2', {
    head,
    entries: [
      { pos: 0, entry: settledPlan },
      { pos: 1, entry: bashStep },
      { pos: 2, entry: genuiCard },
    ],
  })
  const done = s.idle()
  s.indexer.recovered()
  await done

  expect(s.found('PLAN_SETTLED_TOKEN')).toEqual([['s2', 0, 1]])
  expect(s.found('PLAN_NOTE_TOKEN')).toEqual([['s2', 0, 1]])
  expect(s.found('GENUI_RECONCILE_TOKEN')).toEqual([
    ['s2', 2, 1],
    ['s1', 3, 1],
  ])
  expect(s.found('TOOL_OUTPUT_TOKEN')).toEqual([])
  expect(
    s.indexer
      .current()
      .findIn('s2', queryWords('TOOL_OUTPUT_TOKEN'), 10)
      .matches.map((m) => m.entryId),
  ).toEqual(['bash-1'])
})

it('auto-rebuilds a legacy non-incremental index and slims ordinary tool rows while preserving global messages', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-indexer-upgrade-'))
  dirs.push(dir)
  const db = ThreadDb.open(
    path.join(dir, 'threads.db'),
    () => {},
    () => ++clock,
  )
  open.push(db)

  const longGlobalText = `${'global body '.repeat(600)}GLOBAL_TAIL_PRESERVED`
  const hugeToolOutput = `${'log line '.repeat(2_000)}TOOL_TAIL_DROPPED`
  const unchangedBody = Array.from({ length: 600 }, (_, i) => `const keep_${i} = ${i}`).join('\n')
  db.write('s-upgrade', {
    head,
    entries: [
      { pos: 0, entry: say('u0', longGlobalText) },
      { pos: 1, entry: reply('a0', `${'reply '.repeat(1_000)}AGENT_TAIL_PRESERVED`) },
      {
        pos: 2,
        entry: {
          kind: 'tool',
          id: 'tool-big-log',
          title: 'Run long log',
          toolKind: 'execute',
          status: 'completed',
          content: [{ type: 'markdown', markdown: hugeToolOutput }],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      },
      {
        pos: 3,
        entry: {
          kind: 'tool',
          id: 'tool-big-diff',
          title: 'Edit file',
          toolKind: 'edit',
          status: 'completed',
          content: [
            {
              type: 'diff',
              path: '/repo/src/upgraded.ts',
              oldText: `const before = "DIFF_OLD_ONLY"\n${unchangedBody}`,
              newText: `const after = "DIFF_NEW_ONLY"\n${unchangedBody}`,
            },
          ],
          locations: [],
          permission: null,
          permissionResult: null,
        },
      },
    ],
  })

  // 预先放置一个未开启 auto_vacuum 的旧库，验证打开后自动删建并由 Indexer 后台完成瘦身重建。
  const indexFile = path.join(dir, INDEX_FILE)
  const legacy = new DatabaseSync(indexFile)
  legacy.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
    INSERT INTO meta (key, value) VALUES ('format', '${INDEX_FORMAT}'), ('fts', '1');
  `)
  legacy.close()

  const index = SearchIndex.open(indexFile, (_level, message) => logs.push(message))
  expect(index.pragmas().autoVacuum).toBe(2)

  let wake: () => void = () => {}
  const idle = (): Promise<void> => new Promise((resolve) => (wake = resolve))
  const indexer = new Indexer(db, index, indexFile, (_level, message) => logs.push(message), {
    startDelayMs: 0,
    retryMs: 5,
    sliceRestMs: 0,
    onIdle: () => wake(),
  })
  open.push({ close: () => indexer.stop() })
  const done = idle()
  indexer.start()
  await done

  // 全局用户消息与 AI 回复完整保留，尾部关键词依然可搜。
  expect(indexer.current().find(queryWords('GLOBAL_TAIL_PRESERVED'))).toHaveLength(1)
  expect(indexer.current().find(queryWords('AGENT_TAIL_PRESERVED'))).toHaveLength(1)
  // 普通工具被裁剪在 4 KB 内，尾部日志不再膨胀进索引；修改型 diff 仅保留路径与真实变更行。
  expect(
    indexer.current().findIn('s-upgrade', queryWords('TOOL_TAIL_DROPPED'), 10).matches,
  ).toEqual([])
  expect(
    indexer
      .current()
      .findIn('s-upgrade', queryWords('DIFF_NEW_ONLY'), 10)
      .matches.map((m) => m.entryId),
  ).toEqual(['tool-big-diff'])
  expect(indexer.current().findIn('s-upgrade', queryWords('keep_300'), 10).matches).toEqual([])

  // 核实磁盘中落库的普通工具行长度严格受 MAX_ORDINARY_TOOL_CHARS 约束。
  const verify = new DatabaseSync(indexFile, { readOnly: true })
  const toolRows = verify
    .prepare('SELECT entry_id, length(text) AS len FROM message WHERE global = 0')
    .all()
  verify.close()
  expect(toolRows).toHaveLength(2)
  for (const row of toolRows) {
    expect(Number(row.len)).toBeLessThanOrEqual(MAX_ORDINARY_TOOL_CHARS)
  }
})
