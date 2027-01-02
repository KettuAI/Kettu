import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FailedReads } from './failed-reads'
import { openLog, TooLargeError } from './lines'
import type { FileCursor, LogReader, ScanContext, UsageRow } from './model'
import { createCodexReader } from './readers/codex'
import { createGooseReader } from './readers/goose'

const LIMIT = 4_096
const PARENT = '11111111-1111-4111-8111-111111111111'
const GROWING = '22222222-2222-4222-8222-222222222222'
const FORKS = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444']

let home: string
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'kettu-failed-reads-'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function scanner(reader: LogReader, extraPaths: readonly string[] = []) {
  const rows: UsageRow[] = []
  const logs: string[] = []
  const cursors = new Map<string, FileCursor>()
  const context: ScanContext = {
    platform: process.platform,
    home,
    env: { CODEX_HOME: path.join(home, '.codex') },
    signal: new AbortController().signal,
    extraPaths,
    cursor: (id) => cursors.get(id) ?? null,
    commit: (batch, cursor) => {
      rows.push(...batch)
      cursors.set(cursor.id, cursor)
    },
    plan: () => {},
    done: () => {},
    log: (_level, message) => logs.push(message),
  }
  return { rows, logs, scan: () => reader.scan(context) }
}

const at = (second: number): string => new Date(Date.UTC(2026, 11, 20, 10, 0, second)).toISOString()

const line = (type: string, second: number, payload: object): string =>
  `${JSON.stringify({ type, timestamp: at(second), payload })}\n`

const count = (second: number, total: number, last = 10): string => {
  const usage = (input: number) => ({
    input_tokens: input,
    cached_input_tokens: 0,
    output_tokens: 0,
  })
  const info = { total_token_usage: usage(total), last_token_usage: usage(last) }
  return line('event_msg', second, { type: 'token_count', info })
}

function rollout(id: string, text: string, compressed = false): string {
  const dir = path.join(home, '.codex', 'sessions', '2026', '12', '20')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `rollout-2026-12-20T10-00-00-${id}.jsonl${compressed ? '.zst' : ''}`)
  writeFileSync(file, compressed ? zstdCompressSync(text) : text)
  return file
}

const start = (id: string, extra: object = {}): string =>
  line('session_meta', 0, { id, cwd: '/repo/demo', ...extra }) +
  line('turn_context', 0, { model: 'gpt-5.4' })

/** Opens with a small limit, and counts how often each file was opened. */
function countingOpen() {
  const opened = new Map<string, number>()
  const open: typeof openLog = (file, options) => {
    opened.set(file, (opened.get(file) ?? 0) + 1)
    return openLog(file, { ...options, limit: LIMIT })
  }
  return { open, opened }
}

describe('logs that cannot be read', () => {
  it('opens a rollout past the limit once and counts what is within it', async () => {
    const large = rollout(
      PARENT,
      start(PARENT) +
        count(1, 10) +
        line('compacted', 2, { text: 'x'.repeat(LIMIT) }) +
        count(3, 20),
      true,
    )
    const growing = rollout(GROWING, start(GROWING))
    const { open, opened } = countingOpen()
    const { rows, logs, scan } = scanner(createCodexReader('codex', open))

    for (let i = 1; i <= 10; i++) {
      appendFileSync(growing, count(i, i * 10))
      await scan()
    }

    expect(opened.get(growing)).toBe(10)
    expect(opened.get(large)).toBe(1)
    expect(rows).toHaveLength(11)
    expect(logs.filter((message) => message.includes(large))).toHaveLength(1)

    rollout(PARENT, start(PARENT) + count(1, 10) + count(3, 20), true)
    await scan()
    expect(opened.get(large)).toBe(2)
  })

  it('leaves the forks of such a rollout alone without inflating it for each', async () => {
    const large = rollout(PARENT, start(PARENT) + ' '.repeat(LIMIT * 2) + '\n' + count(3, 20), true)
    const forks = FORKS.map((id) =>
      rollout(id, start(id, { forked_from_id: PARENT }) + count(4, 30)),
    )
    const growing = rollout(GROWING, start(GROWING))
    const { open, opened } = countingOpen()
    const { scan } = scanner(createCodexReader('codex', open))

    for (let i = 1; i <= 10; i++) {
      appendFileSync(growing, count(i, i * 10))
      await scan()
    }

    expect(opened.get(large)).toBeLessThanOrEqual(2)
    for (const fork of forks) expect(opened.get(fork)).toBe(1)
  })

  it('does not read a broken database at every scan', async () => {
    const file = path.join(home, 'sessions.db')
    writeFileSync(file, 'not a database, though long enough to be looked at as one')
    const { logs, scan } = scanner(createGooseReader(), [file])

    for (let i = 0; i < 10; i++) await scan()

    // At first, and once more at the scan after it.
    expect(logs).toHaveLength(2)
  })

  it('tries again with growing pauses up to an hour, and at once when the file changes', async () => {
    let now = 0
    const failed = new FailedReads(() => now)
    const stamp = { size: 1, mtimeNs: 1n, ino: 1n }
    const pauses: number[] = []
    for (let i = 0; i < 12; i++) {
      await failed.add('a', new Error('locked'), stamp)
      const from = now
      while (failed.waits('a', stamp)) now += 10_000
      pauses.push((now - from) / 1000)
    }
    expect(pauses.slice(0, 5)).toEqual([0, 30, 60, 120, 240])
    expect(pauses.at(-1)).toBe(3600)

    await failed.add('a', new TooLargeError(1), stamp)
    now += 1e12
    expect(failed.waits('a', stamp)).toBe(true)
    expect(failed.waits('a', { ...stamp, size: 2 })).toBe(false)
  })
})

describe('forked rollouts with compressed parents', () => {
  const afterFork = new Date(Date.UTC(2026, 11, 20, 10, 5, 0))
  const forkedStart = (id: string, second: number, extra: object = {}): string =>
    line('session_meta', second, { id, cwd: '/repo/demo', ...extra }) +
    line('turn_context', second, { model: 'gpt-5.4' })

  it('counts a forked rollout once its compressed parent mtime is bumped past the fork cutoff', async () => {
    const parentFile = rollout(PARENT, start(PARENT) + count(1, 10), true)
    utimesSync(parentFile, afterFork, afterFork)
    rollout(
      FORKS[0],
      forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(1, 10) + count(65, 25, 15),
      true,
    )
    const { rows, logs, scan } = scanner(createCodexReader())

    await scan()

    expect(logs.filter((m) => m.includes('has not been written up to the fork yet'))).toEqual([])
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.sessionId === PARENT)?.input).toBe(10)
    expect(rows.find((row) => row.sessionId === FORKS[0])?.input).toBe(15)
  })

  it('counts a thread_spawn child rollout whose compressed parent predates the spawn cutoff', async () => {
    const parentFile = rollout(PARENT, start(PARENT) + count(1, 10), true)
    utimesSync(parentFile, afterFork, afterFork)
    rollout(
      FORKS[1],
      forkedStart(FORKS[1], 60, {
        source: { subagent: { thread_spawn: { parent_thread_id: PARENT } } },
      }) + count(65, 25, 15),
      true,
    )
    const { rows, logs, scan } = scanner(createCodexReader())

    await scan()

    expect(logs.filter((m) => m.includes('has not been written up to the fork yet'))).toEqual([])
    expect(rows.map((row) => row.sessionId).sort()).toEqual([PARENT, FORKS[1]].sort())
  })

  it('still defers when an uncompressed parent copy has mtime past the fork cutoff', async () => {
    const parentText = start(PARENT) + count(1, 10)
    const plainParent = rollout(PARENT, parentText, false)
    utimesSync(plainParent, afterFork, afterFork)
    rollout(
      FORKS[0],
      forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(65, 25, 15),
      true,
    )
    const first = scanner(createCodexReader())
    await first.scan()
    expect(first.logs.some((m) => m.includes('has not been written up to the fork yet'))).toBe(true)
    expect(first.rows.map((row) => row.sessionId)).toEqual([PARENT])

    // Adding a compressed archived copy must not bypass the active uncompressed copy.
    const archivedDir = path.join(home, '.codex', 'archived_sessions')
    mkdirSync(archivedDir, { recursive: true })
    const archivedParent = path.join(archivedDir, `rollout-2026-12-20T10-00-00-${PARENT}.jsonl.zst`)
    writeFileSync(archivedParent, zstdCompressSync(parentText))
    utimesSync(archivedParent, afterFork, afterFork)
    const second = scanner(createCodexReader())
    await second.scan()
    expect(second.logs.some((m) => m.includes('has not been written up to the fork yet'))).toBe(
      true,
    )
    expect(second.rows.map((row) => row.sessionId)).toEqual([PARENT])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'defers settling a compressed parent while a sibling session folder cannot be listed',
    async () => {
      const parentFile = rollout(PARENT, start(PARENT) + count(1, 10), true)
      utimesSync(parentFile, afterFork, afterFork)
      rollout(
        FORKS[0],
        forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(1, 10) + count(65, 25, 15),
        true,
      )
      const unreadableDir = path.join(home, '.codex', 'sessions', '2026', '12', '19')
      mkdirSync(unreadableDir, { recursive: true })
      const { rows, logs, scan } = scanner(createCodexReader())

      chmodSync(unreadableDir, 0o000)
      try {
        await scan()
        expect(
          logs.some((m) =>
            m.includes('cannot be confirmed while a session folder could not be listed'),
          ),
        ).toBe(true)
        expect(rows.map((row) => row.sessionId)).toEqual([PARENT])
      } finally {
        chmodSync(unreadableDir, 0o755)
      }

      await scan()
      expect(rows).toHaveLength(2)
      expect(rows.find((row) => row.sessionId === PARENT)?.input).toBe(10)
      expect(rows.find((row) => row.sessionId === FORKS[0])?.input).toBe(15)
    },
  )

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'still settles a plain parent by mtime while a sibling session folder cannot be listed',
    async () => {
      const beforeFork = new Date(Date.UTC(2026, 11, 20, 10, 0, 30))
      const parentFile = rollout(PARENT, start(PARENT) + count(1, 10), false)
      utimesSync(parentFile, beforeFork, beforeFork)
      rollout(
        FORKS[0],
        forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(1, 10) + count(65, 25, 15),
        true,
      )
      const unreadableDir = path.join(home, '.codex', 'sessions', '2026', '12', '19')
      mkdirSync(unreadableDir, { recursive: true })
      const { rows, logs, scan } = scanner(createCodexReader())

      chmodSync(unreadableDir, 0o000)
      try {
        await scan()
        expect(
          logs.filter((m) =>
            m.includes('cannot be confirmed while a session folder could not be listed'),
          ),
        ).toEqual([])
        expect(rows).toHaveLength(2)
        expect(rows.find((row) => row.sessionId === PARENT)?.input).toBe(10)
        expect(rows.find((row) => row.sessionId === FORKS[0])?.input).toBe(15)
      } finally {
        chmodSync(unreadableDir, 0o755)
      }
    },
  )

  it('prefers the plain copy when .jsonl and .jsonl.zst coexist in the same folder', async () => {
    const parentText = start(PARENT) + count(1, 10)
    const plain = rollout(PARENT, parentText, false)
    utimesSync(plain, afterFork, afterFork)
    const compressed = rollout(PARENT, parentText, true)
    utimesSync(compressed, afterFork, afterFork)
    rollout(
      FORKS[0],
      forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(1, 10) + count(65, 25, 15),
      true,
    )
    const { rows, logs, scan } = scanner(createCodexReader())

    await scan()

    expect(logs.some((m) => m.includes('has not been written up to the fork yet'))).toBe(true)
    expect(rows.map((row) => row.sessionId)).toEqual([PARENT])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'defers settling a compressed parent when a sibling rollout cannot be stat-ed',
    async () => {
      const parentFile = rollout(PARENT, start(PARENT) + count(1, 10), true)
      utimesSync(parentFile, afterFork, afterFork)
      rollout(
        FORKS[0],
        forkedStart(FORKS[0], 60, { forked_from_id: PARENT }) + count(1, 10) + count(65, 25, 15),
        true,
      )
      const siblingDir = path.join(home, '.codex', 'sessions', '2026', '12', '19')
      mkdirSync(siblingDir, { recursive: true })
      const siblingId = '01950000-0000-7000-8000-000000000099'
      writeFileSync(
        path.join(siblingDir, `rollout-2026-12-19T10-00-00-${siblingId}.jsonl`),
        start(siblingId) + count(1, 10),
      )
      const { rows, logs, scan } = scanner(createCodexReader())

      chmodSync(siblingDir, 0o444)
      try {
        await scan()
        expect(logs.some((m) => m.includes('Cannot stat'))).toBe(true)
        expect(
          logs.some((m) =>
            m.includes('cannot be confirmed while a session folder could not be listed'),
          ),
        ).toBe(true)
        expect(rows.map((row) => row.sessionId)).toEqual([PARENT])
      } finally {
        chmodSync(siblingDir, 0o755)
      }

      await scan()
      expect(rows).toHaveLength(3)
      expect(rows.find((row) => row.sessionId === PARENT)?.input).toBe(10)
      expect(rows.find((row) => row.sessionId === FORKS[0])?.input).toBe(15)
      expect(rows.find((row) => row.sessionId === siblingId)?.input).toBe(10)
    },
  )
})
