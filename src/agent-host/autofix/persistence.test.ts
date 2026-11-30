import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { AutoFixWatch } from '@shared/autofix'
import { schemaAt, SCHEMA_VERSION, ThreadDb } from '../threads/db'

const dirs: string[] = []

function tempDbPath(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-autofix-db-'))
  dirs.push(dir)
  return path.join(dir, 'state', 'threads.db')
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AutoFix SQLite persistence', () => {
  it('migrates schema v15 to v16 with autofix_watches table', () => {
    const file = tempDbPath()
    mkdirSync(path.dirname(file), { recursive: true })
    const raw = new DatabaseSync(file)
    raw.exec(`BEGIN; ${schemaAt(15)} PRAGMA user_version = 15; COMMIT;`)
    raw.close()

    const db = ThreadDb.open(file, () => {})
    try {
      expect(db.autofixAll()).toEqual([])
      const check = new DatabaseSync(file)
      expect(check.prepare('PRAGMA user_version').get()!.user_version).toBe(SCHEMA_VERSION)
      check.close()
    } finally {
      db.close()
    }
  })

  it('persists, updates, queries active watches, and removes records', () => {
    const db = ThreadDb.open(tempDbPath(), () => {})
    try {
      const watchA: AutoFixWatch = {
        prUrl: 'https://github.com/acme/repo/pull/101',
        projectPath: '/tmp/repo',
        owner: 'acme',
        repo: 'repo',
        number: 101,
        headBranch: 'feat/a',
        baseBranch: 'main',
        phase: 'watching',
        lastHeadSha: 'sha1',
        lastReviewId: 'rev1',
        lastTriggerDigest: 'dig1',
        pushedSha: null,
        failCount: 0,
        attemptCount: 1,
        haltReason: null,
        summary: 'Watching PR #101',
        sessionId: null,
        worktreeIsolated: false,
        updatedAt: 1000,
      }
      const watchB: AutoFixWatch = {
        ...watchA,
        prUrl: 'https://github.com/acme/repo/pull/102',
        number: 102,
        headBranch: 'feat/b',
        phase: 'idle',
        updatedAt: 2000,
      }

      db.autofixPut({ watch: watchA })
      db.autofixPut({ watch: watchB })

      expect(db.autofixGet({ prUrl: watchA.prUrl })).toEqual(watchA)
      expect(db.autofixAll().map((w) => w.number)).toEqual([102, 101])
      expect(db.autofixActive().map((w) => w.number)).toEqual([101])

      const updatedA: AutoFixWatch = {
        ...watchA,
        phase: 'halted',
        failCount: 3,
        attemptCount: 3,
        haltReason: 'Failed 3 consecutive attempts',
        worktreeIsolated: true,
        sessionId: 'sess-99',
        updatedAt: 3000,
      }
      db.autofixPut({ watch: updatedA })
      expect(db.autofixGet({ prUrl: watchA.prUrl })).toEqual(updatedA)

      db.autofixRemove({ prUrl: watchA.prUrl })
      expect(db.autofixGet({ prUrl: watchA.prUrl })).toBeNull()
    } finally {
      db.close()
    }
  })
})
