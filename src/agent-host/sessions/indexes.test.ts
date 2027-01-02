import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentManager } from '../agents'
import { Diagnostics } from '../diagnostics'
import { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import { projectsFile, returnedFile, sessionsFile, type SessionRecord } from '../storage'
import { inUsageWorker } from '../testing/usage-worker'
import { UsageDb } from '../usage/db'
import { UsageManager } from '../usage/manager'
import { UsageStore } from '../usage/store'
import type { SessionEvents } from './deps'
import { SessionIndexes } from './indexes'

function makeRecord(overrides: Partial<SessionRecord> & Pick<SessionRecord, 'id'>): SessionRecord {
  return {
    agentId: 'claude-code',
    acpSessionId: `acp-${overrides.id}`,
    projectPath: '/repo/a',
    title: null,
    description: null,
    branch: null,
    origin: 'user',
    parentId: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    lastViewedAt: null,
    ...overrides,
  }
}

describe('SessionIndexes', () => {
  it('updates projectActivitySnapshot incrementally by evaluating only changed sessions', () => {
    const indexes = new SessionIndexes('darwin')
    const records = new Map<string, SessionRecord>()
    for (let i = 0; i < 40; i++) {
      const rec = makeRecord({
        id: `s-${i}`,
        projectPath: i < 20 ? '/repo/a' : '/repo/b',
        updatedAt: 1_000 + i * 10,
      })
      records.set(rec.id, rec)
      indexes.upsert(rec, { listed: true, inRecords: true, prepared: false })
    }

    const getRecord = vi.fn((id: string) => records.get(id))
    const makeLookup = (scopeKey = 'scope-1') => ({
      scopeKey,
      allSessionIds: () => records.keys(),
      getRecord,
      isPrepared: () => false,
      resolveRoot: (r: SessionRecord) => r,
      isExcluded: () => false,
      isScratch: (r: SessionRecord) => r.scratch === true,
      owningProjectKey: (r: SessionRecord) => r.projectPath,
    })

    // First snapshot builds all 40 sessions once.
    const snap1 = indexes.projectActivitySnapshot(makeLookup())
    expect(snap1.byProject.get('/repo/a')).toBe(1_190)
    expect(snap1.byProject.get('/repo/b')).toBe(1_390)
    expect(getRecord).toHaveBeenCalledTimes(40)

    // Updating a single session only inspects that 1 session on the next snapshot.
    getRecord.mockClear()
    const updated = { ...records.get('s-3')!, updatedAt: 5_000 }
    records.set('s-3', updated)
    indexes.upsert(updated, { listed: true, inRecords: true, prepared: false })

    const snap2 = indexes.projectActivitySnapshot(makeLookup())
    expect(snap2.byProject.get('/repo/a')).toBe(5_000)
    expect(snap2.byProject.get('/repo/b')).toBe(1_390)
    expect(getRecord).toHaveBeenCalledTimes(1)
    expect(getRecord).toHaveBeenCalledWith('s-3')

    // Removing the current max session recomputes only its bucket to the next highest value.
    getRecord.mockClear()
    records.delete('s-3')
    indexes.remove('s-3')
    const snap3 = indexes.projectActivitySnapshot(makeLookup())
    expect(snap3.byProject.get('/repo/a')).toBe(1_190)
    expect(snap3.byProject.get('/repo/b')).toBe(1_390)
    expect(getRecord).toHaveBeenCalledTimes(1)
  })

  it('tracks session folders, unarchived sets, and PR lookup indexes without full scans', () => {
    const indexes = new SessionIndexes('darwin')
    const s1 = makeRecord({
      id: 's1',
      projectPath: '/repo/a',
      branch: 'feat/x',
      pullRequests: ['https://github.com/org/repo/pull/10'],
      worktree: {
        path: '/wt/s1',
        branch: 'feat/x',
        base: 'dev',
        baseOid: 'deadbeef',
      },
    })
    const s2 = makeRecord({
      id: 's2',
      projectPath: '/repo/a',
      branch: 'feat/y',
      archivedAt: 2_000,
    })
    const s3 = makeRecord({
      id: 's3',
      projectPath: '/repo/b',
      branch: 'feat/z',
    })

    indexes.upsert(s1, { listed: true, inRecords: true, prepared: false })
    indexes.upsert(s2, { listed: true, inRecords: true, prepared: false })
    indexes.upsert(s3, { listed: true, inRecords: true, prepared: false })

    expect(indexes.takeFoldersDirty()).toBe(true)
    expect(indexes.sessionFolders().sort()).toEqual(['/repo/a', '/repo/b', '/wt/s1'])
    const unarchived = indexes.unarchivedListedIds()
    expect(unarchived).toEqual(['s1', 's3'])
    expect(indexes.unarchivedTopLevelIds().sort()).toEqual(['s1', 's3'])
    expect(indexes.listedSessionsInProject('/repo/a').sort()).toEqual(['s1', 's2'])

    // Updating a session without changing its folders leaves foldersDirty false.
    indexes.upsert({ ...s1, updatedAt: 9_999 }, { listed: true, inRecords: true, prepared: false })
    expect(indexes.unarchivedListedIds()).toBe(unarchived)
    expect(indexes.takeFoldersDirty()).toBe(false)

    // PR lookup queries branchPullRequests at most once per project, not once per session.
    const branchLookup = vi.fn((projectPath: string) =>
      projectPath === '/repo/a'
        ? new Map([['feat/y', { url: 'https://github.com/org/repo/pull/20' }]])
        : new Map(),
    )
    expect(
      indexes.sessionsMatchingPrUrl('https://github.com/org/repo/pull/20', branchLookup),
    ).toEqual(['s2'])
    expect(branchLookup).toHaveBeenCalledTimes(2) // once for /repo/a, once for /repo/b
    expect(indexes.sessionsMatchingPrUrl('https://github.com/org/repo/pull/10', null)).toEqual([
      's1',
    ])

    // An archived, restored or deleted session changes the ids at once.
    indexes.upsert({ ...s3, archivedAt: 3_000 }, { listed: true, inRecords: true, prepared: false })
    expect(indexes.unarchivedListedIds()).toEqual(['s1'])
    const restored = makeRecord({ id: 's2', projectPath: '/repo/a', branch: 'feat/y' })
    indexes.upsert(restored, { listed: true, inRecords: true, prepared: false })
    expect(indexes.unarchivedListedIds()).toEqual(['s1', 's2'])
    indexes.remove('s1')
    expect(indexes.unarchivedListedIds()).toEqual(['s2'])
  })

  it('indexes exact, cwd, repo, removed, and multi-repo worktree paths across POSIX rules', () => {
    const indexes = new SessionIndexes('linux')
    const state = { listed: true, inRecords: true, prepared: false }
    const oid = (ch: string) => ch.repeat(40)
    indexes.upsert(
      makeRecord({
        id: 'single',
        projectPath: '/repo/single',
        worktree: {
          path: '/wt/single',
          cwd: '/wt/single/app',
          branch: 'feat/s',
          base: 'dev',
          baseOid: oid('a'),
        },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'multi',
        projectPath: '/repo/multi',
        worktree: {
          path: '/wt/multi',
          cwd: '/wt/multi-cwd',
          branch: 'feat/m',
          base: 'dev',
          baseOid: oid('b'),
          repositories: [{ repo: 'r1', path: '/wt/repos/r1', base: 'dev', baseOid: oid('1') }],
        },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'removed',
        projectPath: '/repo/old',
        worktree: {
          path: '/wt/removed',
          cwd: '/wt/removed/sub',
          branch: 'feat/r',
          base: 'dev',
          baseOid: oid('c'),
          removed: 'worktree',
          repositories: [{ repo: 'r2', path: '/wt/removed-r2', base: 'dev', baseOid: oid('2') }],
        },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'empty-wt',
        projectPath: '/repo/ignored',
        worktree: { path: '', branch: 'feat/e', base: 'dev', baseOid: oid('d') },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'root-multi',
        projectPath: '/repo/root',
        worktree: {
          path: '/root-wt',
          branch: 'feat/root',
          base: 'dev',
          baseOid: oid('e'),
          repositories: [{ repo: 'empty', path: '', base: 'dev', baseOid: oid('3') }],
        },
      }),
      state,
    )

    // Exact matches: worktree.path, worktree.cwd, repo.path (including removed worktrees).
    expect(indexes.worktreeProject('/wt/single')).toBe('/repo/single')
    expect(indexes.worktreeProject('/wt/single/')).toBe('/repo/single')
    expect(indexes.worktreeProject('/wt/single/app')).toBe('/repo/single')
    expect(indexes.worktreeProject('/wt/repos/r1')).toBe('/repo/multi')
    expect(indexes.worktreeProject('/wt/removed')).toBe('/repo/old')
    expect(indexes.worktreeProject('/wt/removed/sub')).toBe('/repo/old')
    expect(indexes.worktreeProject('/wt/removed-r2')).toBe('/repo/old')
    // Removed worktree stays excluded from active sessionFolders().
    expect(indexes.sessionFolders()).not.toContain('/wt/removed')

    // Multi-repo nested subdirectories match (even when repo entry has empty path).
    expect(indexes.worktreeProject('/wt/multi/packages/core')).toBe('/repo/multi')
    expect(indexes.worktreeProject('/wt/repos/r1/src/index.ts')).toBe('/repo/multi')
    expect(indexes.worktreeProject('/wt/removed/a/b')).toBe('/repo/old')
    expect(indexes.worktreeProject('/wt/removed-r2/deep')).toBe('/repo/old')
    expect(indexes.worktreeProject('/root-wt/sub')).toBe('/repo/root')

    // Negative cases: non-multi-repo subdirs, cwd subdirs, sibling prefixes, dot-escape, relative, empty.
    expect(indexes.worktreeProject('/wt/single/other')).toBeNull()
    expect(indexes.worktreeProject('/wt/single/app/nested')).toBeNull()
    expect(indexes.worktreeProject('/wt/multi-cwd/nested')).toBeNull()
    expect(indexes.worktreeProject('/wt/multi-other/sub')).toBeNull()
    expect(indexes.worktreeProject('/wt/multi/../other')).toBeNull()
    expect(indexes.worktreeProject('wt/multi/sub')).toBeNull()
    expect(indexes.worktreeProject('')).toBeNull()
    expect(indexes.worktreeProject('/')).toBeNull()

    // POSIX root as multi-repo worktree terminates cleanly and matches strict children only.
    indexes.upsert(
      makeRecord({
        id: 'fs-root',
        projectPath: '/repo/fs-root',
        worktree: {
          path: '/',
          branch: 'feat/fs',
          base: 'dev',
          baseOid: oid('f'),
          repositories: [{ repo: 'x', path: '/x', base: 'dev', baseOid: oid('4') }],
        },
      }),
      state,
    )
    expect(indexes.worktreeProject('/anything/deep')).toBe('/repo/fs-root')
    expect(indexes.worktreeProject('/')).toBe('/repo/fs-root')
  })

  it('handles Windows casing, UNC paths, roots, and file URIs in worktreeProject', () => {
    const indexes = new SessionIndexes('win32')
    const state = { listed: true, inRecords: true, prepared: false }
    const oid = (ch: string) => ch.repeat(40)
    indexes.upsert(
      makeRecord({
        id: 'win-multi',
        projectPath: 'C:\\Projects\\Main',
        worktree: {
          path: 'C:\\Worktrees\\Multi\\',
          cwd: 'C:\\Worktrees\\MultiCwd',
          branch: 'feat/w',
          base: 'dev',
          baseOid: oid('1'),
          repositories: [{ repo: 'pkg', path: 'D:\\Repos\\Pkg', base: 'dev', baseOid: oid('2') }],
        },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'win-single',
        projectPath: 'C:\\Projects\\Single',
        worktree: { path: 'E:\\Single', branch: 'feat/s', base: 'dev', baseOid: oid('3') },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'win-unc',
        projectPath: '\\\\Server\\Share\\Proj',
        worktree: {
          path: '\\\\Server\\Share\\Wt',
          branch: 'feat/u',
          base: 'dev',
          baseOid: oid('4'),
          repositories: [
            { repo: 'u', path: '\\\\Server\\Share\\Wt\\u', base: 'dev', baseOid: oid('5') },
          ],
        },
      }),
      state,
    )
    indexes.upsert(
      makeRecord({
        id: 'win-uri',
        projectPath: 'F:\\Proj',
        worktree: {
          path: 'file:///f%3A/wt/uri',
          branch: 'feat/uri',
          base: 'dev',
          baseOid: oid('6'),
          repositories: [
            { repo: 'r', path: 'file:///f%3A/wt/uri/r', base: 'dev', baseOid: oid('7') },
          ],
        },
      }),
      state,
    )

    expect(indexes.worktreeProject('c:\\worktrees\\multi')).toBe('C:\\Projects\\Main')
    expect(indexes.worktreeProject('c:/worktrees/multi/packages/a')).toBe('C:\\Projects\\Main')
    expect(indexes.worktreeProject('d:\\repos\\pkg\\src')).toBe('C:\\Projects\\Main')
    expect(indexes.worktreeProject('\\\\server\\share\\wt\\sub')).toBe('\\\\Server\\Share\\Proj')
    expect(indexes.worktreeProject('F:\\WT\\URI\\sub')).toBe('F:\\Proj')
    // Negative cases: single-repo subdir, sibling prefix, dot-escape, root, drive-relative.
    expect(indexes.worktreeProject('e:\\single\\sub')).toBeNull()
    expect(indexes.worktreeProject('c:\\worktrees\\multi2\\sub')).toBeNull()
    expect(indexes.worktreeProject('c:\\worktrees\\multi\\..\\other')).toBeNull()
    expect(indexes.worktreeProject('C:\\')).toBeNull()
    expect(indexes.worktreeProject('\\\\server\\share\\')).toBeNull()
    expect(indexes.worktreeProject('C:relative\\path')).toBeNull()
    expect(indexes.worktreeProject('/posix/path')).toBeNull()

    // Drive root as multi-repo worktree terminates and matches children only.
    indexes.upsert(
      makeRecord({
        id: 'win-root',
        projectPath: 'G:\\RootProj',
        worktree: {
          path: 'G:\\',
          branch: 'feat/g',
          base: 'dev',
          baseOid: oid('8'),
          repositories: [{ repo: 'g', path: 'G:\\sub', base: 'dev', baseOid: oid('9') }],
        },
      }),
      state,
    )
    expect(indexes.worktreeProject('g:\\deep\\folder')).toBe('G:\\RootProj')
    expect(indexes.worktreeProject('g:\\')).toBe('G:\\RootProj')
  })

  it('matches children under a Windows UNC share root without a trailing backslash', () => {
    const indexes = new SessionIndexes('win32')
    const oid = (ch: string) => ch.repeat(40)
    indexes.upsert(
      makeRecord({
        id: 'unc-share-root',
        projectPath: '\\\\server\\share\\proj',
        worktree: {
          path: '\\\\server\\share',
          branch: 'feat/unc',
          base: 'dev',
          baseOid: oid('a'),
          repositories: [
            { repo: 'r', path: '\\\\server\\share\\repo', base: 'dev', baseOid: oid('b') },
          ],
        },
      }),
      { listed: true, inRecords: true, prepared: false },
    )
    expect(indexes.worktreeProject('\\\\server\\share\\wt\\sub')).toBe('\\\\server\\share\\proj')
    expect(indexes.worktreeProject('\\\\server\\share')).toBe('\\\\server\\share\\proj')
    expect(indexes.worktreeProject('\\\\other\\share\\wt\\sub')).toBeNull()
  })

  it('refreshes worktree indexes on projectPath moves, worktree changes, prepared transitions, and shared removal', () => {
    const indexes = new SessionIndexes('linux')
    const state = { listed: true, inRecords: true, prepared: false }
    const oid = (ch: string) => ch.repeat(40)
    const multiWt = {
      path: '/wt/shared',
      cwd: '/wt/shared-cwd',
      branch: 'feat/shared',
      base: 'dev',
      baseOid: oid('1'),
      repositories: [{ repo: 'r', path: '/wt/shared-repo', base: 'dev', baseOid: oid('2') }],
    }

    indexes.upsert(makeRecord({ id: 's1', projectPath: '/repo/a', worktree: multiWt }), state)
    indexes.upsert(makeRecord({ id: 's2', projectPath: '/repo/b', worktree: multiWt }), state)
    expect(indexes.worktreeProject('/wt/shared')).toBe('/repo/a')
    expect(indexes.worktreeProject('/wt/shared/sub')).toBe('/repo/a')

    // Changing projectPath alone (same worktree keys) updates both exact and prefix maps in place.
    indexes.upsert(makeRecord({ id: 's1', projectPath: '/repo/a2', worktree: multiWt }), state)
    expect(indexes.worktreeProject('/wt/shared')).toBe('/repo/a2')
    expect(indexes.worktreeProject('/wt/shared/sub')).toBe('/repo/a2')

    // Removing one sharing session falls back to the remaining session.
    indexes.remove('s1')
    expect(indexes.worktreeProject('/wt/shared')).toBe('/repo/b')
    expect(indexes.worktreeProject('/wt/shared/sub')).toBe('/repo/b')

    // Replacing worktree removes stale keys and adds new ones; dropping repositories clears prefix.
    indexes.upsert(
      makeRecord({
        id: 's2',
        projectPath: '/repo/b',
        worktree: { path: '/wt/new', branch: 'feat/new', base: 'dev', baseOid: oid('3') },
      }),
      state,
    )
    expect(indexes.worktreeProject('/wt/shared')).toBeNull()
    expect(indexes.worktreeProject('/wt/shared/sub')).toBeNull()
    expect(indexes.worktreeProject('/wt/new')).toBe('/repo/b')
    expect(indexes.worktreeProject('/wt/new/sub')).toBeNull()

    // Transitioning a session to prepared removes its entries from the index.
    indexes.upsert(
      makeRecord({
        id: 's2',
        projectPath: '/repo/b',
        worktree: { path: '/wt/new', branch: 'feat/new', base: 'dev', baseOid: oid('3') },
      }),
      { listed: false, inRecords: false, prepared: true },
    )
    expect(indexes.worktreeProject('/wt/new')).toBeNull()
  })
})

describe('Projects.list + SessionManager.projectActivitySnapshot integration', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  it('computes project activity via Projects.list() without mutual recursion or clobbering emitted state', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-project-activity-'))
    const repoA = path.join(dir, 'repo-a')
    const repoB = path.join(dir, 'repo-b')
    const scratchDir = path.join(dir, 'scratch-1')
    await mkdir(path.join(dir, 'state'), { recursive: true })
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    await mkdir(scratchDir, { recursive: true })

    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          makeRecord({ id: 's-a1', projectPath: repoA, updatedAt: 10_000 }),
          makeRecord({ id: 's-a2', projectPath: repoA, updatedAt: 25_000, archivedAt: 99_000 }),
          makeRecord({ id: 's-b1', projectPath: repoB, updatedAt: 18_000 }),
          makeRecord({
            id: 's-scratch',
            projectPath: scratchDir,
            scratch: true,
            updatedAt: 30_000,
          }),
        ],
      }),
    )

    const projects = new Projects({
      file: projectsFile(dir, () => {}),
      platform: 'darwin',
      isDirectory: async () => true,
      realpath: async (p) => p,
      watchFolder: () => ({ close: () => {} }),
    })
    await projects.load()
    await projects.add(repoA)
    await projects.add(repoB)

    const agents = {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Agent',
      status: () => ({ id: 'claude-code', state: 'ready', capabilities: {}, limits: [] }),
      runtime: () => null,
      runningConfig: () => null,
      environmentConfig: () => dir,
      sessionsChanged: () => {},
      onExit: () => () => {},
      onSignedIn: () => () => {},
      onAccountChanged: () => () => {},
    } as unknown as AgentManager
    const events = new Proxy({} as Record<string, unknown>, {
      get: (of, key) => of[key as string] ?? (() => {}),
    }) as unknown as SessionEvents

    const sessions = new SessionManager({
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      threads: null,
      agents,
      projects,
      scratch: {
        contains: (folder: string) => folder === scratchDir,
        create: async () => scratchDir,
        removeIfEmpty: async () => {},
      } as unknown as ScratchFolders,
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      platform: 'darwin',
      reportsDir: path.join(dir, 'reports'),
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          promptSuggestions: false,
          startedSessions: { working: 5, reports: 10, unarchived: null },
        }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
      portOpen: () => true,
    } as ConstructorParameters<typeof SessionManager>[0])

    cleanups.push(async () => {
      sessions.shutdown()
      await sessions.flush()
      projects.dispose()
      await projects.flush()
      await rm(dir, { recursive: true, force: true })
    })

    await sessions.load()
    projects.setActivityLookup(() => sessions.projectActivitySnapshot())

    // Must not trigger RangeError: Maximum call stack size exceeded and must report exact times.
    const listed = projects.list()
    expect(listed.find((p) => p.path === repoA)?.lastActivityAt).toBe(25_000)
    expect(listed.find((p) => p.path === repoB)?.lastActivityAt).toBe(18_000)
    expect(projects.noProject().lastActivityAt).toBe(30_000)

    // Subsequent refreshActivity() with unchanged sessions must not emit spurious changes.
    const onChange = vi.fn()
    projects.onChange(onChange)
    projects.refreshActivity()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('attributes active, removed, multi-repo, and prepared worktrees in SessionManager and UsageManager.summary()', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-wt-usage-'))
    const repo = path.join(dir, 'repo')
    const wtActive = path.join(dir, 'wt-active')
    const wtRemoved = path.join(dir, 'wt-removed')
    const wtMulti = path.join(dir, 'wt-multi')
    const wtMultiRepo = path.join(dir, 'wt-multi-repo')
    const wtPrepared = path.join(dir, 'wt-prepared')
    const wtUnindexed = path.join(dir, 'wt-unindexed')
    await mkdir(path.join(dir, 'state'), { recursive: true })
    for (const p of [repo, wtActive, wtRemoved, wtMulti, wtMultiRepo]) {
      await mkdir(p, { recursive: true })
    }

    await writeFile(
      path.join(dir, 'state', 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          makeRecord({
            id: 's-active',
            projectPath: repo,
            worktree: { path: wtActive, branch: 'feat/a', base: 'dev', baseOid: '1'.repeat(40) },
          }),
          makeRecord({
            id: 's-removed',
            projectPath: repo,
            worktree: {
              path: wtRemoved,
              branch: 'feat/r',
              base: 'dev',
              baseOid: '2'.repeat(40),
              removed: 'worktree',
            },
          }),
          makeRecord({
            id: 's-multi',
            projectPath: repo,
            worktree: {
              path: wtMulti,
              branch: 'feat/m',
              base: 'dev',
              baseOid: '3'.repeat(40),
              repositories: [
                { repo: 'sub', path: wtMultiRepo, base: 'dev', baseOid: '4'.repeat(40) },
              ],
            },
          }),
        ],
      }),
    )

    const projects = new Projects({
      file: projectsFile(dir, () => {}),
      platform: 'linux',
      isDirectory: async () => true,
      realpath: async (p) => p,
      watchFolder: () => ({ close: () => {} }),
    })
    await projects.load()
    await projects.add(repo)

    const agents = {
      has: () => true,
      isDisabled: () => false,
      assertEnabled: () => {},
      name: () => 'Agent',
      status: () => ({ id: 'claude-code', state: 'ready', capabilities: {}, limits: [] }),
      runtime: () => null,
      runningConfig: () => null,
      environmentConfig: () => dir,
      sessionsChanged: () => {},
      onExit: () => () => {},
      onSignedIn: () => () => {},
      onAccountChanged: () => () => {},
    } as unknown as AgentManager
    const events = new Proxy({} as Record<string, unknown>, {
      get: (of, key) => of[key as string] ?? (() => {}),
    }) as unknown as SessionEvents

    const sessions = new SessionManager({
      file: sessionsFile(dir, () => {}),
      returned: returnedFile(dir, () => {}),
      threads: null,
      agents,
      projects,
      scratch: {
        contains: () => false,
        create: async () => path.join(dir, 'scratch'),
        removeIfEmpty: async () => {},
      } as unknown as ScratchFolders,
      diagnostics: new Diagnostics(),
      git: () => null,
      events,
      platform: 'linux',
      reportsDir: path.join(dir, 'reports'),
      settings: () =>
        ({
          startModes: {},
          sessionTitles: false,
          promptSuggestions: false,
          startedSessions: { working: 5, reports: 10, unarchived: null },
        }) as ReturnType<ConstructorParameters<typeof SessionManager>[0]['settings']>,
      portOpen: () => true,
    } as ConstructorParameters<typeof SessionManager>[0])

    const usageFile = path.join(dir, 'state', 'usage.db')
    const at = Date.UTC(2026, 11, 18, 9, 0, 0)
    const dayStart = Date.UTC(2026, 11, 18, 0, 0, 0)
    const dayEnd = Date.UTC(2026, 11, 19, 0, 0, 0)
    const directDb = UsageDb.open(usageFile, () => {})
    try {
      directDb.write([
        {
          key: 'k:wt:active',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's-active',
          project: wtActive,
          model: 'claude-sonnet-5-5',
          at,
          input: 1000,
          output: 200,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'k:wt:removed',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's-removed',
          project: wtRemoved,
          model: 'claude-sonnet-5-5',
          at,
          input: 2000,
          output: 300,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
        {
          key: 'k:wt:multi-sub',
          source: 'kettu',
          agentId: 'claude-code',
          sessionId: 's-multi',
          project: path.join(wtMultiRepo, 'packages', 'core'),
          model: 'claude-sonnet-5-5',
          at,
          input: 3000,
          output: 400,
          reasoning: null,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite1h: 0,
          turn: 1,
        },
      ])
    } finally {
      directDb.close()
    }

    const store = new UsageStore({
      file: usageFile,
      createWorker: (dbFile) => inUsageWorker(dbFile, []),
      log: () => {},
      onChanged: () => {},
      onProgress: () => {},
      onStatus: () => {},
    })
    let statsLoaded!: () => void
    const ready = new Promise<void>((resolve) => {
      statsLoaded = resolve
    })
    const usage = new UsageManager({
      store,
      readers: [],
      fromComputer: false,
      platform: 'linux',
      home: dir,
      env: async () => ({}),
      isScratch: () => false,
      worktreeProject: (folder) => sessions.worktreeProject(folder),
      log: () => {},
      changed: () => {},
      status: (st) => {
        if (st.recordSince !== null) statsLoaded()
      },
      timings: { firstScanMs: 60_000, intervalMs: 60_000 },
    })

    const internals = sessions as unknown as {
      live: Map<string, { record: SessionRecord; prepared: object | null }>
      droppedPrepared: WeakSet<object>
      records: Map<string, SessionRecord>
    }
    cleanups.push(async () => {
      internals.live.delete('s-prepared')
      internals.live.delete('s-dropped')
      internals.records.delete('s-unindexed')
      await usage.close()
      sessions.shutdown()
      await sessions.flush()
      projects.dispose()
      await projects.flush()
      await rm(dir, { recursive: true, force: true })
    })

    await sessions.load()

    // Inject a prepared live session (skipped by SessionIndexes) and a raw unindexed record.
    internals.live.set('s-prepared', {
      prepared: {},
      record: makeRecord({
        id: 's-prepared',
        projectPath: repo,
        worktree: { path: wtPrepared, branch: 'feat/p', base: 'dev', baseOid: '5'.repeat(40) },
      }),
    })
    const droppedLive = {
      prepared: null,
      record: makeRecord({
        id: 's-dropped',
        projectPath: repo,
        worktree: {
          path: `${wtPrepared}-dropped`,
          branch: 'feat/d',
          base: 'dev',
          baseOid: '6'.repeat(40),
        },
      }),
    }
    internals.live.set('s-dropped', droppedLive)
    internals.droppedPrepared.add(droppedLive)
    // Verify fallback never scans this.records directly.
    internals.records.set(
      's-unindexed',
      makeRecord({
        id: 's-unindexed',
        projectPath: repo,
        worktree: { path: wtUnindexed, branch: 'feat/u', base: 'dev', baseOid: '7'.repeat(40) },
      }),
    )

    expect(sessions.worktreeProject(wtActive)).toBe(repo)
    expect(sessions.worktreeProject(wtRemoved)).toBe(repo)
    expect(sessions.worktreeProject(path.join(wtMultiRepo, 'packages', 'core'))).toBe(repo)
    expect(sessions.worktreeProject(path.join(wtActive, 'nested'))).toBeNull()
    expect(sessions.worktreeProject(wtPrepared)).toBe(repo)
    expect(sessions.worktreeProject(`${wtPrepared}-dropped`)).toBe(repo)
    expect(sessions.worktreeProject(wtUnindexed)).toBeNull()

    usage.start()
    await ready
    const summary = await usage.summary([dayStart, dayEnd], dayStart, dayEnd, 'kettu')
    expect(summary.projects).toHaveLength(1)
    expect(summary.projects[0]?.project).toBe(repo)
    expect(summary.projects[0]?.input).toBe(6000)
    expect(summary.projects[0]?.output).toBe(900)
  })
})
