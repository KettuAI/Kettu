// Per-session Antigravity (`agy`) app_data_dir resolution from conversation_summaries.db and
// trajectory files under `<home>/.gemini/<appDataDir>/conversations/`.

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGY_IDE_APP_DATA_DIR,
  AGY_IDEA_APP_DATA_DIR,
  agyAppDataDirOverride,
  agyGeminiDir,
  agySummariesDbFile,
  decodeAgyStoreCursor,
  DEFAULT_AGY_APP_DATA_DIR,
  encodeAgyStoreCursor,
  hasAgyStoreConversations,
  hasAgyTrajectory,
  IDE_AGY_APP_DATA_DIR,
  isSafeAgyAppDataDir,
  isSafeAgySessionId,
  listAgySessionsAcrossStores,
  listPresentAgyExtraAppDataDirs,
  offersSessionArg,
  readAgyAnnotationTitle,
  readAgyConversationMeta,
  resolveAgyAppDataDir,
  resolveAgyAppDataDirInGeminiDir,
  resolveAgyAppDataDirSync,
  SESSION_ARGS_META,
  SESSION_ARGS_PENDING_META,
} from './agy-store'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-store-'))
  dirs.push(dir)
  return dir
}

async function seedSummariesDb(
  home: string,
  rows: readonly { id: string; appDataDir: string; stepCount?: number }[],
  storeDir = DEFAULT_AGY_APP_DATA_DIR,
): Promise<string> {
  const file = agySummariesDbFile(home, storeDir)
  await mkdir(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        step_count INTEGER NOT NULL DEFAULT 0,
        app_data_dir TEXT NOT NULL DEFAULT ''
      );
    `)
    const insert = db.prepare(
      'INSERT INTO conversation_summaries (conversation_id, step_count, app_data_dir) VALUES (?, ?, ?)',
    )
    for (const row of rows) insert.run(row.id, row.stepCount ?? 10, row.appDataDir)
  } finally {
    db.close()
  }
  return file
}

async function writeTrajectory(
  home: string,
  appDataDir: string,
  sessionId: string,
  ext: '.db' | '.pb' = '.db',
): Promise<void> {
  const dir = path.join(home, '.gemini', appDataDir, 'conversations')
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, `${sessionId}${ext}`), 'trajectory')
}

describe('agy-store safety and helpers', () => {
  it('validates session ids and app_data_dir names against traversal and injection', () => {
    expect(isSafeAgySessionId('0ca066b0-19bc-4c18-bbd5-a3c3adbb1d25')).toBe(true)
    expect(isSafeAgySessionId('session_1.2')).toBe(true)
    expect(isSafeAgySessionId('')).toBe(false)
    expect(isSafeAgySessionId('.')).toBe(false)
    expect(isSafeAgySessionId('..')).toBe(false)
    expect(isSafeAgySessionId('../escape')).toBe(false)
    expect(isSafeAgySessionId('a/b')).toBe(false)
    expect(isSafeAgySessionId('a\\b')).toBe(false)
    expect(isSafeAgySessionId('bad id')).toBe(false)

    expect(isSafeAgyAppDataDir('antigravity')).toBe(true)
    expect(isSafeAgyAppDataDir('antigravity-cli')).toBe(true)
    expect(isSafeAgyAppDataDir('antigravity_ide.v2')).toBe(true)
    expect(isSafeAgyAppDataDir('')).toBe(false)
    expect(isSafeAgyAppDataDir('.')).toBe(false)
    expect(isSafeAgyAppDataDir('..')).toBe(false)
    expect(isSafeAgyAppDataDir('../etc')).toBe(false)
    expect(isSafeAgyAppDataDir('antigravity/sub')).toBe(false)
    expect(isSafeAgyAppDataDir('antigravity\\sub')).toBe(false)
    expect(isSafeAgyAppDataDir('antigravity --flag')).toBe(false)
  })

  it('builds platform-appropriate .gemini paths and checks router capability metadata', () => {
    expect(agyGeminiDir('/Users/me', 'darwin')).toBe('/Users/me/.gemini')
    expect(agyGeminiDir('C:\\Users\\me', 'win32')).toBe('C:\\Users\\me\\.gemini')
    expect(offersSessionArg({ [SESSION_ARGS_META]: ['--app-data-dir'] }, '--app-data-dir')).toBe(
      true,
    )
    expect(
      offersSessionArg({ [SESSION_ARGS_PENDING_META]: ['--app-data-dir'] }, '--app-data-dir'),
    ).toBe(true)
    expect(offersSessionArg({ [SESSION_ARGS_META]: ['--other'] }, '--app-data-dir')).toBe(false)
    expect(offersSessionArg({ [SESSION_ARGS_META]: [] }, '--app-data-dir')).toBe(false)
    expect(offersSessionArg(undefined, '--app-data-dir')).toBe(false)
  })
})

describe('resolveAgyAppDataDir', () => {
  it('reads app_data_dir and step_count from conversation_summaries.db', async () => {
    const home = await makeHome()
    await seedSummariesDb(home, [
      { id: 'ide-1', appDataDir: IDE_AGY_APP_DATA_DIR, stepCount: 42 },
      { id: 'cli-1', appDataDir: DEFAULT_AGY_APP_DATA_DIR, stepCount: 7 },
    ])
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'ide-1', '.db')
    await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'cli-1', '.db')

    expect(await readAgyConversationMeta('ide-1', home)).toEqual({
      appDataDir: 'antigravity',
      stepCount: 42,
    })
    expect(await resolveAgyAppDataDir('ide-1', home)).toBe('antigravity')
    expect(await agyAppDataDirOverride('ide-1', home)).toBe('antigravity')

    expect(await resolveAgyAppDataDir('cli-1', home)).toBe('antigravity-cli')
    expect(await agyAppDataDirOverride('cli-1', home)).toBeNull()
  })

  it('falls back to filesystem trajectories (.db and legacy .pb) when summaries db is absent', async () => {
    const home = await makeHome()
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'ide-db', '.db')
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'ide-pb', '.pb')
    await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'cli-pb', '.pb')

    expect(await hasAgyTrajectory('ide-pb', IDE_AGY_APP_DATA_DIR, home)).toBe(true)
    expect(await resolveAgyAppDataDir('ide-db', home)).toBe('antigravity')
    expect(await resolveAgyAppDataDir('ide-pb', home)).toBe('antigravity')
    expect(await resolveAgyAppDataDir('cli-pb', home)).toBe('antigravity-cli')
    expect(await resolveAgyAppDataDir('missing-id', home)).toBeNull()

    expect(resolveAgyAppDataDirSync('ide-db', home)).toBe('antigravity')
    expect(resolveAgyAppDataDirSync('ide-pb', home)).toBe('antigravity')
    expect(resolveAgyAppDataDirSync('cli-pb', home)).toBe('antigravity-cli')
    expect(resolveAgyAppDataDirSync('missing-id', home)).toBeNull()
  })

  it('prefers actual trajectory location when DB app_data_dir is stale, and trusts DB when no file matches', async () => {
    const home = await makeHome()
    await seedSummariesDb(home, [
      { id: 'moved-to-ide', appDataDir: DEFAULT_AGY_APP_DATA_DIR },
      { id: 'moved-to-cli', appDataDir: IDE_AGY_APP_DATA_DIR },
      { id: 'db-only-custom', appDataDir: 'antigravity-ide' },
      { id: 'unsafe-db-dir', appDataDir: '../escape' },
    ])
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'moved-to-ide', '.pb')
    await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'moved-to-cli', '.db')
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'unsafe-db-dir', '.db')

    expect(await resolveAgyAppDataDir('moved-to-ide', home)).toBe('antigravity')
    expect(await resolveAgyAppDataDir('moved-to-cli', home)).toBe('antigravity-cli')
    expect(await resolveAgyAppDataDir('db-only-custom', home)).toBe('antigravity-ide')
    expect(await agyAppDataDirOverride('db-only-custom', home)).toBe('antigravity-ide')
    // Unsafe DB value is ignored and falls back to the trajectory on disk.
    expect(await resolveAgyAppDataDir('unsafe-db-dir', home)).toBe('antigravity')
  })

  it('supports isolated custom home directories (for added --gemini-dir accounts) and rejects unsafe ids', async () => {
    const accountHome = await makeHome()
    await seedSummariesDb(accountHome, [{ id: 'work-ide-1', appDataDir: IDE_AGY_APP_DATA_DIR }])
    await writeTrajectory(accountHome, IDE_AGY_APP_DATA_DIR, 'work-ide-1', '.db')

    expect(await agyAppDataDirOverride('work-ide-1', accountHome)).toBe('antigravity')
    expect(await agyAppDataDirOverride('../work-ide-1', accountHome)).toBeNull()
  })

  it('treats a non-directory store as absent', async () => {
    const home = await makeHome()
    const gemini = agyGeminiDir(home)
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'session')
    await writeFile(path.join(gemini, DEFAULT_AGY_APP_DATA_DIR), 'not a directory')
    expect(await resolveAgyAppDataDirInGeminiDir('session', gemini, true)).toBe(
      IDE_AGY_APP_DATA_DIR,
    )
    expect(await resolveAgyAppDataDirInGeminiDir('absent', gemini, true)).toBeNull()
  })

  it.skipIf(process.platform === 'win32')(
    'checks legacy trajectories after a filesystem error',
    async () => {
      const home = await makeHome()
      const gemini = agyGeminiDir(home)
      const conversations = path.join(gemini, DEFAULT_AGY_APP_DATA_DIR, 'conversations')
      await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'legacy', '.pb')
      await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'desktop', '.db')
      for (const id of ['legacy', 'desktop', 'unreadable']) {
        const file = path.join(conversations, `${id}.db`)
        await symlink(file, file)
      }
      expect(await resolveAgyAppDataDirInGeminiDir('legacy', gemini, true)).toBe(
        DEFAULT_AGY_APP_DATA_DIR,
      )
      expect(await resolveAgyAppDataDirInGeminiDir('desktop', gemini, true)).toBe(
        IDE_AGY_APP_DATA_DIR,
      )
      await expect(
        resolveAgyAppDataDirInGeminiDir('unreadable', gemini, true),
      ).rejects.toHaveProperty('code', 'ELOOP')
      expect(await resolveAgyAppDataDir('unreadable', home)).toBeNull()
    },
  )

  it('gracefully handles corrupt or legacy conversation_summaries.db without app_data_dir column', async () => {
    const home = await makeHome()
    const file = agySummariesDbFile(home, DEFAULT_AGY_APP_DATA_DIR)
    await mkdir(path.dirname(file), { recursive: true })
    const db = new DatabaseSync(file)
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT);')
      db.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('legacy-ide', 'Old')
    } finally {
      db.close()
    }
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'legacy-ide', '.pb')

    expect(await readAgyConversationMeta('legacy-ide', home)).toBeNull()
    expect(await resolveAgyAppDataDir('legacy-ide', home)).toBe('antigravity')
  })

  it('支持探测 antigravity-ide 目录并从 annotations/*.pbtxt 读取真实会话标题', async () => {
    const home = await makeHome()
    await writeTrajectory(home, AGY_IDE_APP_DATA_DIR, 'ide-v2-session', '.db')
    expect(await resolveAgyAppDataDir('ide-v2-session', home)).toBe('antigravity-ide')
    expect(resolveAgyAppDataDirSync('ide-v2-session', home)).toBe('antigravity-ide')

    const annDir = path.join(home, '.gemini', AGY_IDE_APP_DATA_DIR, 'annotations')
    await mkdir(annDir, { recursive: true })
    await writeFile(
      path.join(annDir, 'ide-v2-session.pbtxt'),
      'title: "IDE \\344\\274\\232\\350\\257\\235"\n',
    )
    expect(await readAgyAnnotationTitle('ide-v2-session', home)).toBe('IDE 会话')
  })

  it('resolves non-default store from its own conversation_summaries.db when trajectory file is absent (#4986)', async () => {
    const home = await makeHome()
    await seedSummariesDb(
      home,
      [
        { id: 'desk-summary-only', appDataDir: IDE_AGY_APP_DATA_DIR },
        { id: 'desk-blank-dir', appDataDir: '' },
      ],
      IDE_AGY_APP_DATA_DIR,
    )

    expect(await resolveAgyAppDataDir('desk-summary-only', home)).toBe('antigravity')
    expect(await resolveAgyAppDataDir('desk-blank-dir', home)).toBe('antigravity')
  })
})

describe('multi-store Antigravity discovery and merging (#4986)', () => {
  it('detects only non-default AGY_APP_DATA_DIRS stores with conversations on disk', async () => {
    const home = await makeHome()

    // Empty home has no extra stores to probe.
    expect(await listPresentAgyExtraAppDataDirs(home)).toEqual([])

    // Default store alone does not trigger extra probes.
    await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'cli-only', '.db')
    expect(await listPresentAgyExtraAppDataDirs(home)).toEqual([])

    // Empty directories, non-trajectory files, and 0-row summary DBs are skipped.
    await mkdir(path.join(home, '.gemini', IDE_AGY_APP_DATA_DIR, 'conversations'), {
      recursive: true,
    })
    await writeFile(
      path.join(home, '.gemini', IDE_AGY_APP_DATA_DIR, 'conversations', 'readme.txt'),
      'ignore',
    )
    await seedSummariesDb(home, [], IDE_AGY_APP_DATA_DIR)
    await mkdir(path.join(home, '.gemini', AGY_IDEA_APP_DATA_DIR, 'cache'), { recursive: true })
    expect(await hasAgyStoreConversations(IDE_AGY_APP_DATA_DIR, home)).toBe(false)
    expect(await hasAgyStoreConversations(AGY_IDEA_APP_DATA_DIR, home)).toBe(false)
    expect(await listPresentAgyExtraAppDataDirs(home)).toEqual([])

    // Desktop (.pb), IDE (summary DB row), and JetBrains (.db) are detected in AGY_APP_DATA_DIRS order.
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'desk-1', '.pb')
    await seedSummariesDb(
      home,
      [{ id: 'ide-row-1', appDataDir: AGY_IDE_APP_DATA_DIR }],
      AGY_IDE_APP_DATA_DIR,
    )
    expect(await listPresentAgyExtraAppDataDirs(home)).toEqual([
      IDE_AGY_APP_DATA_DIR,
      AGY_IDE_APP_DATA_DIR,
    ])

    await writeTrajectory(home, AGY_IDEA_APP_DATA_DIR, 'idea-1', '.db')
    expect(await listPresentAgyExtraAppDataDirs(home)).toEqual([
      IDE_AGY_APP_DATA_DIR,
      AGY_IDE_APP_DATA_DIR,
      AGY_IDEA_APP_DATA_DIR,
    ])
  })

  it('uses single-store fast path when no extra stores exist on disk', async () => {
    const home = await makeHome()
    const probed: Array<{ store: string; cursor: string | null }> = []
    const result = await listAgySessionsAcrossStores({
      cursor: null,
      home,
      fetchStore: async (store, cursor) => {
        probed.push({ store, cursor })
        return {
          sessions: [
            { sessionId: 'cli-1', title: 'CLI', updatedAt: '2026-12-01T00:00:00Z', cwd: '/repo' },
          ],
          nextCursor: 'native-cursor-2',
        }
      },
    })

    expect(probed).toEqual([{ store: DEFAULT_AGY_APP_DATA_DIR, cursor: null }])
    expect(result.sessions.map((s) => s.sessionId)).toEqual(['cli-1'])
    expect(result.nextCursor).toBe('native-cursor-2')
  })

  it('probes present stores only, deduplicates preferring owning store or freshest metadata, and sorts newest-first', async () => {
    const home = await makeHome()
    await writeTrajectory(home, DEFAULT_AGY_APP_DATA_DIR, 'cli-1', '.db')
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'desk-1', '.db')
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'dup-owned', '.db')

    const probed: string[] = []
    const result = await listAgySessionsAcrossStores({
      cursor: null,
      home,
      fetchStore: async (store) => {
        probed.push(store)
        if (store === DEFAULT_AGY_APP_DATA_DIR) {
          return {
            sessions: [
              {
                sessionId: 'cli-1',
                title: 'CLI Session',
                updatedAt: '2026-12-09T10:00:00.000Z',
                cwd: '/repo',
              },
              {
                sessionId: 'dup-owned',
                title: 'Stale CLI fallback',
                updatedAt: '2026-12-10T12:00:00.000Z',
                cwd: '/repo/from-cli',
              },
              {
                sessionId: 'dup-unowned',
                title: 'Older title',
                updatedAt: '2026-12-08T00:00:00.000Z',
                cwd: '/repo',
              },
            ],
            nextCursor: null,
          }
        }
        return {
          sessions: [
            {
              sessionId: 'desk-1',
              title: 'Desktop Session',
              updatedAt: '2026-12-10T15:00:00.000Z',
              cwd: '/repo',
            },
            {
              sessionId: 'dup-owned',
              title: null,
              updatedAt: '2026-12-10T11:00:00.000Z',
              cwd: '',
            },
            {
              sessionId: 'dup-unowned',
              title: 'Fresher desktop title',
              updatedAt: '2026-12-10T09:00:00.000Z',
              cwd: '/repo',
            },
          ],
          nextCursor: null,
        }
      },
    })

    // Absent antigravity-ide and antigravity-idea stores are skipped.
    expect(probed).toEqual([DEFAULT_AGY_APP_DATA_DIR, IDE_AGY_APP_DATA_DIR])
    expect(result.nextCursor).toBeNull()
    expect(result.sessions).toEqual([
      {
        sessionId: 'desk-1',
        title: 'Desktop Session',
        updatedAt: '2026-12-10T15:00:00.000Z',
        cwd: '/repo',
      },
      {
        sessionId: 'dup-owned',
        title: 'Stale CLI fallback',
        updatedAt: '2026-12-10T11:00:00.000Z',
        cwd: '/repo/from-cli',
      },
      {
        sessionId: 'dup-unowned',
        title: 'Fresher desktop title',
        updatedAt: '2026-12-10T09:00:00.000Z',
        cwd: '/repo',
      },
      {
        sessionId: 'cli-1',
        title: 'CLI Session',
        updatedAt: '2026-12-09T10:00:00.000Z',
        cwd: '/repo',
      },
    ])
    expect(result.appDataDirs.get('cli-1')).toBe(DEFAULT_AGY_APP_DATA_DIR)
    expect(result.appDataDirs.get('desk-1')).toBe(IDE_AGY_APP_DATA_DIR)
    expect(result.appDataDirs.get('dup-owned')).toBe(IDE_AGY_APP_DATA_DIR)
    expect(result.appDataDirs.get('dup-unowned')).toBe(IDE_AGY_APP_DATA_DIR)
  })

  it('paginates independently per store via composite cursor and survives partial store errors', async () => {
    const home = await makeHome()
    await writeTrajectory(home, IDE_AGY_APP_DATA_DIR, 'desk-1', '.db')
    await writeTrajectory(home, AGY_IDE_APP_DATA_DIR, 'ide-1', '.db')

    const calls: Array<{ store: string; cursor: string | null }> = []
    const storeErrors: string[] = []
    const page1 = await listAgySessionsAcrossStores({
      cursor: null,
      home,
      onStoreError: (store) => storeErrors.push(store),
      fetchStore: async (store, cursor) => {
        calls.push({ store, cursor })
        if (store === AGY_IDE_APP_DATA_DIR) throw new Error('corrupt ide store')
        if (store === DEFAULT_AGY_APP_DATA_DIR) {
          return {
            sessions: [
              { sessionId: 'cli-1', title: 'CLI 1', updatedAt: '2026-12-10T01:00:00Z', cwd: '/r' },
            ],
            nextCursor: null,
          }
        }
        return {
          sessions: [
            { sessionId: 'desk-1', title: 'Desk 1', updatedAt: '2026-12-10T02:00:00Z', cwd: '/r' },
          ],
          nextCursor: 'desk-page-2',
        }
      },
    })

    expect(storeErrors).toEqual([AGY_IDE_APP_DATA_DIR])
    expect(page1.sessions.map((s) => s.sessionId)).toEqual(['desk-1', 'cli-1'])
    expect(page1.nextCursor).not.toBeNull()
    expect(decodeAgyStoreCursor(page1.nextCursor)).toEqual([[IDE_AGY_APP_DATA_DIR, 'desk-page-2']])

    // Second page only queries the store that still had a cursor.
    calls.length = 0
    const page2 = await listAgySessionsAcrossStores({
      cursor: page1.nextCursor,
      home,
      fetchStore: async (store, cursor) => {
        calls.push({ store, cursor })
        return {
          sessions: [
            { sessionId: 'desk-2', title: 'Desk 2', updatedAt: '2026-12-09T01:00:00Z', cwd: '/r' },
          ],
          nextCursor: null,
        }
      },
    })

    expect(calls).toEqual([{ store: IDE_AGY_APP_DATA_DIR, cursor: 'desk-page-2' }])
    expect(page2.sessions.map((s) => s.sessionId)).toEqual(['desk-2'])
    expect(page2.nextCursor).toBeNull()
    expect(encodeAgyStoreCursor({})).toBeNull()
    expect(decodeAgyStoreCursor('plain-upstream-cursor')).toBeNull()

    // When every store fails, the default store's error is re-thrown intact.
    const authErr = new Error('auth required')
    await expect(
      listAgySessionsAcrossStores({
        cursor: null,
        home,
        fetchStore: async (store) => {
          if (store === DEFAULT_AGY_APP_DATA_DIR) throw authErr
          throw new Error(`failed ${store}`)
        },
      }),
    ).rejects.toBe(authErr)
  })
})
