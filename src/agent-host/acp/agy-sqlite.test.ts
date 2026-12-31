import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BACKGROUND_AGY_SQLITE_OPTIONS,
  DEFAULT_AGY_SQLITE_BUSY_TIMEOUT_MS,
  isSqliteReadyForRead,
  statSqliteWithWal,
  withAgySqliteReadOnly,
} from './agy-sqlite'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-sqlite-'))
  dirs.push(dir)
  return dir
}

describe('agy-sqlite read-only guard', () => {
  it('拒绝不存在、空文件、非 SQLite 头部与存在未提交回滚日志的数据库', async () => {
    const dir = await makeDir()
    const missing = path.join(dir, 'missing.db')
    expect(isSqliteReadyForRead(missing)).toBe(false)

    const empty = path.join(dir, 'empty.db')
    await writeFile(empty, Buffer.alloc(0))
    expect(isSqliteReadyForRead(empty)).toBe(false)

    const invalid = path.join(dir, 'invalid.db')
    await writeFile(invalid, Buffer.alloc(8192, 0x41))
    expect(isSqliteReadyForRead(invalid)).toBe(false)

    const ready = path.join(dir, 'ready.db')
    const db = new DatabaseSync(ready)
    try {
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);')
      db.prepare('INSERT INTO items VALUES (1, ?)').run('ok')
    } finally {
      db.close()
    }
    expect(isSqliteReadyForRead(ready)).toBe(true)

    // 存在非空回滚日志时应跳过读取，避免与宿主写事务冲突。
    await writeFile(`${ready}-journal`, Buffer.alloc(512, 1))
    expect(isSqliteReadyForRead(ready)).toBe(false)
    await rm(`${ready}-journal`)
    expect(isSqliteReadyForRead(ready)).toBe(true)
  })

  it('以只读短连接安全查询 WAL 数据库，并在 statSqliteWithWal 中忽略 0 字节空 WAL', async () => {
    const dir = await makeDir()
    const file = path.join(dir, 'wal.db')
    const db = new DatabaseSync(file)
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER);')
      db.prepare('INSERT INTO t VALUES (?, ?)').run('a', 42)
    } finally {
      db.close()
    }

    const row = await withAgySqliteReadOnly(
      file,
      (conn) => conn.prepare('SELECT v FROM t WHERE k = ?').get('a') as { v: number } | undefined,
    )
    expect(row).toEqual({ v: 42 })

    // 写入 0 字节的空 WAL 文件不应改变增量签名。
    await writeFile(`${file}-wal`, Buffer.alloc(0))
    const statWithEmptyWal = await statSqliteWithWal(file)
    await rm(`${file}-wal`)
    const statWithoutWal = await statSqliteWithWal(file)
    expect(statWithEmptyWal).toEqual(statWithoutWal)

    // 写入非空 WAL 时复合大小应包含 WAL 字节数。
    await writeFile(`${file}-wal`, Buffer.alloc(128, 7))
    const statWithWal = await statSqliteWithWal(file)
    expect(statWithWal).not.toBeNull()
    expect(statWithWal!.size).toBe(statWithoutWal!.size + 128)
  })

  it('按调用场景分级设置 busy_timeout 与 retries（默认热路径 50ms/0次重试，后台可自定义）', async () => {
    const dir = await makeDir()
    const file = path.join(dir, 'timeout.db')
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);')
    } finally {
      db.close()
    }

    // 默认热路径：PRAGMA busy_timeout 应为 50ms，且遇到 SQLITE_BUSY 不额外重试。
    const defaultTimeout = await withAgySqliteReadOnly(file, (conn) => {
      const row = conn.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined
      return row?.timeout ?? null
    })
    expect(defaultTimeout).toBe(DEFAULT_AGY_SQLITE_BUSY_TIMEOUT_MS)

    let defaultAttempts = 0
    await expect(
      withAgySqliteReadOnly(file, () => {
        defaultAttempts += 1
        throw Object.assign(new Error('database is locked'), { errcode: 5 })
      }),
    ).rejects.toThrow('database is locked')
    expect(defaultAttempts).toBe(1)

    // 后台扫描配置：busy_timeout 为 150ms，遇 SQLITE_BUSY 最多重试 2 次并在第 3 次成功。
    let bgAttempts = 0
    const bgTimeout = await withAgySqliteReadOnly(
      file,
      (conn) => {
        bgAttempts += 1
        if (bgAttempts <= 2) {
          throw Object.assign(new Error('SQLITE_BUSY'), { errcode: 5 })
        }
        const row = conn.prepare('PRAGMA busy_timeout').get() as { timeout?: number } | undefined
        return row?.timeout ?? null
      },
      BACKGROUND_AGY_SQLITE_OPTIONS,
    )
    expect(bgAttempts).toBe(3)
    expect(bgTimeout).toBe(150)

    let calls = 0
    const bg = BACKGROUND_AGY_SQLITE_OPTIONS
    const fail = () => {
      throw Object.assign(new Error(`SQLITE_BUSY:${++calls}`), { errcode: 5 })
    }
    await expect(withAgySqliteReadOnly(file, fail, bg)).rejects.toThrow('SQLITE_BUSY:3')

    // 后台扫描配置遇到非 busy 错误应在第 1 次尝试直接抛出，不重试也不等待。
    let nonBusyAttempts = 0
    try {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
      await expect(
        withAgySqliteReadOnly(
          file,
          () => {
            nonBusyAttempts += 1
            throw Object.assign(new Error('SQLITE_ERROR: syntax error'), { errcode: 1 })
          },
          BACKGROUND_AGY_SQLITE_OPTIONS,
        ),
      ).rejects.toThrow('SQLITE_ERROR: syntax error')
      expect(nonBusyAttempts).toBe(1)
      expect(setTimeoutSpy).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })
})
