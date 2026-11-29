import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageDb } from '../db'
import type { FileCursor, ScanContext, UsageRow } from '../model'
import { createCodexReader } from './codex'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function jsonl(lines: readonly object[]): string {
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
}

function createMemoryHarness(home: string) {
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

const SESSION_UUID = '01a0a9cd-1111-4222-8333-444455556666'

function rolloutPath(home: string): string {
  return path.join(
    home,
    '.codex',
    'sessions',
    '2026',
    '09',
    '16',
    `rollout-2026-09-16T18-39-45-${SESSION_UUID}.jsonl`,
  )
}

describe('codex usage log reader model backfill (#3236)', () => {
  it('backfills model for token_count events arriving before the first turn_context in the same scan', async () => {
    const home = await makeTemp('kettu-codex-usage-same-scan-')
    const file = rolloutPath(home)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      jsonl([
        {
          timestamp: '2026-09-16T18:39:45.000Z',
          type: 'session_meta',
          payload: { id: SESSION_UUID, cwd: '/repo', thread_source: 'guardian_review' },
        },
        {
          timestamp: '2026-09-16T18:39:46.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 243955,
                cached_input_tokens: 4864,
                output_tokens: 680,
              },
              last_token_usage: {
                input_tokens: 243955,
                cached_input_tokens: 4864,
                output_tokens: 680,
              },
            },
          },
        },
        {
          timestamp: '2026-09-16T18:39:47.000Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        },
        {
          timestamp: '2026-09-16T18:39:48.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 250000,
                cached_input_tokens: 6000,
                output_tokens: 900,
              },
              last_token_usage: {
                input_tokens: 6045,
                cached_input_tokens: 1136,
                output_tokens: 220,
              },
            },
          },
        },
      ]),
      'utf8',
    )

    const reader = createCodexReader()
    const harness = createMemoryHarness(home)
    expect(await reader.scan(harness.context)).toBe(true)

    const rows = [...harness.committed.values()]
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.model === 'codex-auto-review')).toBe(true)
    expect(rows[0]).toMatchObject({
      sessionId: SESSION_UUID,
      input: 243955 - 4864,
      cacheRead: 4864,
      output: 680,
    })
  })

  it('backfills previously committed empty-model rows across incremental scans and drops the empty model bucket in UsageDb', async () => {
    const home = await makeTemp('kettu-codex-usage-incremental-')
    const file = rolloutPath(home)
    await mkdir(path.dirname(file), { recursive: true })
    // First scan sees session_meta and an early token_count before turn_context is flushed.
    await writeFile(
      file,
      jsonl([
        {
          timestamp: '2026-09-16T18:39:45.000Z',
          type: 'session_meta',
          payload: { id: SESSION_UUID, cwd: '/repo' },
        },
        {
          timestamp: '2026-09-16T18:39:46.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
              last_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
            },
          },
        },
      ]),
      'utf8',
    )

    const db = UsageDb.open(path.join(home, 'usage.db'), () => {})
    try {
      const scanCtx: ScanContext = {
        env: {},
        home,
        platform: 'darwin',
        signal: new AbortController().signal,
        cursor: (id) => db.cursor(id),
        commit: (rows, cursor) => {
          db.write(rows, cursor)
        },
        plan: () => {},
        done: () => {},
        log: () => {},
      }
      const reader = createCodexReader()
      expect(await reader.scan(scanCtx)).toBe(true)

      const day0 = Date.parse('2026-09-16T00:00:00.000Z')
      const day1 = Date.parse('2026-09-17T00:00:00.000Z')
      const before = db.summary([day0, day1], day0, day1, { codex: 'log' })
      expect(before.models.map((m) => m.model)).toEqual([''])

      // Second scan receives turn_context and another token_count.
      await appendFile(
        file,
        jsonl([
          {
            timestamp: '2026-09-16T18:39:47.000Z',
            type: 'turn_context',
            payload: { model: 'gpt-5.4' },
          },
          {
            timestamp: '2026-09-16T18:39:48.000Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 15000,
                  cached_input_tokens: 3000,
                  output_tokens: 500,
                },
                last_token_usage: {
                  input_tokens: 5000,
                  cached_input_tokens: 1000,
                  output_tokens: 200,
                },
              },
            },
          },
        ]),
        'utf8',
      )

      expect(await reader.scan(scanCtx)).toBe(true)

      const after = db.summary([day0, day1], day0, day1, { codex: 'log' })
      expect(after.models).toHaveLength(1)
      expect(after.models[0]).toMatchObject({
        model: 'gpt-5.4',
        requests: 2,
        input: 12000,
        cacheRead: 3000,
        output: 500,
      })
    } finally {
      db.close()
    }
  })

  it('backfills remote compaction token_usage_record arriving before turn_context and ignores later empty model strings', async () => {
    const home = await makeTemp('kettu-codex-usage-compaction-')
    const file = rolloutPath(home)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      jsonl([
        {
          timestamp: '2026-09-16T18:39:45.000Z',
          type: 'session_meta',
          payload: { id: SESSION_UUID, cwd: '/repo' },
        },
        {
          timestamp: '2026-09-16T18:39:46.000Z',
          type: 'token_usage_record',
          payload: {
            response_id: 'resp-1',
            usage: { input_tokens: 5000, cached_input_tokens: 1000, output_tokens: 100 },
          },
        },
        {
          timestamp: '2026-09-16T18:39:47.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
              last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
            },
          },
        },
        {
          timestamp: '2026-09-16T18:39:48.000Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        },
        {
          timestamp: '2026-09-16T18:39:49.000Z',
          type: 'turn_context',
          payload: { model: '' },
        },
        {
          timestamp: '2026-09-16T18:39:50.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 8000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
              last_token_usage: {
                input_tokens: 8000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
            },
          },
        },
      ]),
      'utf8',
    )

    const reader = createCodexReader()
    const harness = createMemoryHarness(home)
    expect(await reader.scan(harness.context)).toBe(true)

    const rows = [...harness.committed.values()]
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.model === 'codex-auto-review')).toBe(true)
  })

  it('rescans unchanged rollouts once when cursor state is from v1 and backfills empty models', async () => {
    const home = await makeTemp('kettu-codex-usage-upgrade-')
    const file = rolloutPath(home)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(
      file,
      jsonl([
        {
          timestamp: '2026-09-16T18:39:45.000Z',
          type: 'session_meta',
          payload: { id: SESSION_UUID, cwd: '/repo' },
        },
        {
          timestamp: '2026-09-16T18:39:46.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
              last_token_usage: {
                input_tokens: 10000,
                cached_input_tokens: 2000,
                output_tokens: 300,
              },
            },
          },
        },
        {
          timestamp: '2026-09-16T18:39:47.000Z',
          type: 'turn_context',
          payload: { model: 'codex-auto-review' },
        },
      ]),
      'utf8',
    )

    const info = await stat(file, { bigint: true })
    const db = UsageDb.open(path.join(home, 'usage.db'), () => {})
    try {
      // Seed the DB as an older v1 reader would have left it: empty model row + v1 cursor at EOF.
      db.write(
        [
          {
            key: `codex:${SESSION_UUID}:1`,
            source: 'log',
            agentId: 'codex',
            sessionId: SESSION_UUID,
            project: '/repo',
            model: '',
            at: Date.parse('2026-09-16T18:39:46.000Z'),
            input: 8000,
            output: 300,
            reasoning: null,
            cacheRead: 2000,
            cacheWrite: 0,
            cacheWrite1h: 0,
            turn: 0,
          },
        ],
        {
          id: path.basename(file),
          agentId: 'codex',
          size: Number(info.size),
          mtimeNs: info.mtimeNs,
          offset: Number(info.size),
          tail: null,
          state: JSON.stringify({ v: 1, model: 'codex-auto-review' }),
        },
      )

      let planned = 0
      const scanCtx: ScanContext = {
        env: {},
        home,
        platform: 'darwin',
        signal: new AbortController().signal,
        cursor: (id) => db.cursor(id),
        commit: (rows, cursor) => {
          db.write(rows, cursor)
        },
        plan: (count) => {
          planned = count
        },
        done: () => {},
        log: () => {},
      }

      const reader = createCodexReader()
      expect(await reader.scan(scanCtx)).toBe(true)
      expect(planned).toBe(1)

      const day0 = Date.parse('2026-09-16T00:00:00.000Z')
      const day1 = Date.parse('2026-09-17T00:00:00.000Z')
      const summary = db.summary([day0, day1], day0, day1, { codex: 'log' })
      expect(summary.models).toHaveLength(1)
      expect(summary.models[0]).toMatchObject({
        model: 'codex-auto-review',
        requests: 1,
        input: 8000,
        cacheRead: 2000,
        output: 300,
      })

      // Once upgraded to v2, the unchanged file is skipped on subsequent scans.
      expect(await reader.scan(scanCtx)).toBe(true)
      expect(planned).toBe(0)
    } finally {
      db.close()
    }
  })
})
