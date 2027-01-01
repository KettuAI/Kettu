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

  it('finds the sessions an issue or pull request is linked to, in any case of its name', () => {
    const indexes = new SessionIndexes('darwin')
    const issue = 'https://github.com/Org/Repo/issues/7'
    const pull = 'https://github.com/org/repo/pull/8'
    const listed = { listed: true, inRecords: true, prepared: false }
    indexes.upsert(makeRecord({ id: 'a', links: [{ url: issue, at: 1, by: 'user' }] }), listed)
    indexes.upsert(
      makeRecord({
        id: 'b',
        links: [
          { url: issue, at: 1, by: 'agent' },
          { url: pull, at: 2, by: 'agent' },
        ],
      }),
      listed,
    )

    expect(indexes.sessionsLinkedTo('https://github.com/org/repo/issues/7').sort()).toEqual([
      'a',
      'b',
    ])
    expect(indexes.sessionsMatchingPrUrl(pull, null)).toEqual(['b'])

    indexes.upsert(makeRecord({ id: 'b', links: [{ url: pull, at: 2, by: 'agent' }] }), listed)
    expect(indexes.sessionsLinkedTo(issue)).toEqual(['a'])
    indexes.remove('a')
    expect(indexes.sessionsLinkedTo(issue)).toEqual([])
    expect(indexes.sessionsLinkedTo('https://example.com/x')).toEqual([])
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
})
