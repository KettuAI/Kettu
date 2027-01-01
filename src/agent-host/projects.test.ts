import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Projects } from './projects'
import { projectsFile, type JsonFile, type ProjectRecord, type ProjectsFile } from './storage'

function memoryFile(initial: ProjectsFile = { version: 1, projects: [] }): JsonFile<ProjectsFile> {
  let state = initial
  return {
    load: async () => state,
    save: (next: ProjectsFile) => {
      state = next
    },
    flush: async () => {},
  } as unknown as JsonFile<ProjectsFile>
}

describe('Projects.resolveDirectory', () => {
  let base: string
  let projectDir: string

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-projects-')))
    projectDir = path.join(base, 'repo')
    await mkdir(projectDir)
  })

  afterEach(() => rm(base, { recursive: true, force: true }))

  it('coalesces identical in-flight resolveDirectory bursts and re-checks on subsequent calls (#7136)', async () => {
    let realpathCalls = 0
    let isDirCalls = 0
    let releaseRealpath!: () => void
    let gate = new Promise<void>((resolve) => {
      releaseRealpath = resolve
    })

    const projects = new Projects({
      file: memoryFile(),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      realpath: async (value) => {
        realpathCalls++
        await gate
        return realpath(value)
      },
      isDirectory: async () => {
        isDirCalls++
        return true
      },
    })

    // Fire 10 concurrent resolutions for the same project folder (e.g. during a media.open burst).
    const burst = Array.from({ length: 10 }, () => projects.resolveDirectory(projectDir))
    releaseRealpath()
    const resolved = await Promise.all(burst)

    expect(resolved.every((dir) => dir === projectDir)).toBe(true)
    expect(realpathCalls).toBe(1)
    expect(isDirCalls).toBe(1)

    // A later sequential call after the burst settles re-checks the filesystem freshly.
    gate = Promise.resolve()
    expect(await projects.resolveDirectory(projectDir)).toBe(projectDir)
    expect(realpathCalls).toBe(2)
    expect(isDirCalls).toBe(2)
  })

  it('enforces checkFolder when adding a new project or appending a new folder (#6564)', async () => {
    const blockedDir = path.join(base, 'direct-scratch')
    const extraDir = path.join(base, 'other-ok')
    await mkdir(blockedDir)
    await mkdir(extraDir)

    const projects = new Projects({
      file: memoryFile(),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      checkFolder: (canonical) => {
        if (canonical === blockedDir) throw new Error('conflicts with direct scratch')
      },
    })
    await projects.load()

    await expect(projects.add(blockedDir)).rejects.toThrow(/conflicts with direct scratch/)
    await projects.add(projectDir)
    const record = projects.matchPrimary(projectDir)
    await expect(projects.update(record, { folders: [projectDir, blockedDir] })).rejects.toThrow(
      /conflicts with direct scratch/,
    )
    await expect(
      projects.update(record, { folders: [projectDir, extraDir] }),
    ).resolves.toMatchObject({ path: projectDir })
  })
})

describe("Projects' order of pinned projects of other hosts", () => {
  it('follows a move there once, also after another project took the old folder', async () => {
    const at = (folder: string) => `kettu-host:${'ab'.repeat(16)}:/w/${folder}`
    const P = { id: '1', from: at('app'), to: at('app-old'), at: 1 }
    const D = { id: '2', from: at('app-new'), to: at('app'), at: 2 }
    const file = memoryFile({
      version: 1,
      projects: [],
      pinnedProjectOrder: [at('app-new'), at('app')],
    })
    // Each window and device tells of them, some before the second was made.
    for (const told of [[P], [P, D], [P, D], [P]]) {
      const projects = new Projects({ file, platform: 'linux' })
      await projects.load()
      projects.followMoves(told)
    }
    const projects = new Projects({ file, platform: 'linux' })
    await projects.load()
    expect(projects.noProject().pinnedProjectOrder).toEqual([at('app'), at('app-old')])
  })
})

describe('one project for one folder', () => {
  const windows = (file: JsonFile<ProjectsFile>) =>
    new Projects({
      file,
      platform: 'win32',
      now: () => 5,
      isDirectory: async () => true,
      realpath: async (value) => value,
    })

  it('adds it once when ten ask at the same time', async () => {
    const projects = new Projects({
      file: memoryFile(),
      platform: 'linux',
      isDirectory: async () => true,
      realpath: async (value) => value,
    })
    await projects.load()
    const added = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        projects.add('/work/app', i % 2 === 0 ? undefined : { asNew: true }),
      ),
    )
    expect(new Set(added.map(({ path }) => path))).toEqual(new Set(['/work/app']))
    expect(projects.known()).toHaveLength(1)
  })

  it('adds it once on Windows whatever the case and slashes of the path', async () => {
    const projects = windows(memoryFile())
    await projects.load()
    const spellings = [
      'D:\\code\\App',
      'd:\\CODE\\app',
      'D:/code/App',
      'd:/code/app/',
      'D:\\code\\App\\',
    ]
    await Promise.all([...spellings, ...spellings].map((value) => projects.add(value)))
    expect(projects.known()).toHaveLength(1)
  })

  it('goes on adding after one that is refused', async () => {
    let refused = false
    const projects = new Projects({
      file: memoryFile(),
      platform: 'linux',
      isDirectory: async () => true,
      realpath: async (value) => value,
      checkFolder: () => {
        if (refused) return
        refused = true
        throw new Error('refused')
      },
    })
    await projects.load()
    const results = await Promise.allSettled([
      projects.add('/work/app'),
      projects.add('/work/app'),
      projects.add('/work/app'),
    ])
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(projects.known()).toHaveLength(1)
  })

  describe('stored more than once', () => {
    let dir: string
    let state: string

    beforeEach(async () => {
      dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-projects-')))
      state = path.join(dir, 'state')
      await mkdir(state)
    })

    afterEach(() => rm(dir, { recursive: true, force: true }))

    const stored = async (): Promise<ProjectRecord[]> =>
      (JSON.parse(await readFile(path.join(state, 'projects.json'), 'utf8')) as ProjectsFile)
        .projects

    const write = async (list: ProjectRecord[]): Promise<string> => {
      const text = JSON.stringify({ version: 1, projects: list }, null, 4)
      await writeFile(path.join(state, 'projects.json'), text)
      return text
    }

    it('becomes one with what the user set, and the file as it was is kept', async () => {
      const text = await write([
        { path: 'D:\\code\\App', name: 'App', addedAt: 3, lastOpenedAt: 4, order: 2 },
        { path: 'D:\\code\\Other', name: 'Other', addedAt: 1, lastOpenedAt: 1, order: 1 },
        {
          path: 'd:/code/app',
          name: 'My app',
          customName: true,
          addedAt: 2,
          lastOpenedAt: 9,
          order: 7,
          pinnedAt: 6,
          worktree: { defaultWorkspace: 'worktree' },
          ignoreRepositories: ['vendor'],
        },
        {
          path: 'D:\\code\\App',
          name: 'App',
          addedAt: 3,
          lastOpenedAt: 3,
          archivedAt: 8,
          ignoreRepositories: ['vendor', 'old'],
        },
      ])
      const projects = windows(projectsFile(dir, () => {}))
      await projects.load()
      await projects.flush()
      const app = {
        path: 'D:\\code\\App',
        name: 'My app',
        customName: true,
        addedAt: 2,
        lastOpenedAt: 9,
        order: 2,
        pinnedAt: 6,
        worktree: { defaultWorkspace: 'worktree' },
        ignoreRepositories: ['vendor', 'old'],
      }
      const other = {
        path: 'D:\\code\\Other',
        name: 'Other',
        addedAt: 1,
        lastOpenedAt: 1,
        order: 1,
      }
      expect(await stored()).toEqual([app, other])
      const [copy, ...more] = (await readdir(state)).filter((name) => name.includes('.before-'))
      expect(more).toEqual([])
      expect(await readFile(path.join(state, copy!), 'utf8')).toBe(text)

      // Nothing is left to merge, so the next start keeps no other copy.
      const again = windows(projectsFile(dir, () => {}))
      await again.load()
      await again.flush()
      expect(again.known()).toHaveLength(2)
      expect((await readdir(state)).filter((name) => name.includes('.before-'))).toEqual([copy])
    })

    it('stays as it is when no copy could be kept', async () => {
      const record = { path: 'D:\\code\\App', name: 'App', addedAt: 3, lastOpenedAt: 4 }
      await write([record, record])
      const file = projectsFile(dir, () => {})
      file.keepCopy = async () => false
      const projects = windows(file)
      await projects.load()
      await projects.flush()
      expect(await stored()).toEqual([record, record])
    })
  })

  describe('sidebar pins', () => {
    it('supports global and sidebar pin scopes on projects, No project, groups, and local sort/order', async () => {
      let now = 1_000
      const projects = new Projects({
        file: memoryFile({
          version: 1,
          projects: [
            { path: '/repo/a', name: 'A', addedAt: 1, lastOpenedAt: 2 },
            { path: '/repo/b', name: 'B', addedAt: 1, lastOpenedAt: 2, pinnedAt: 500 },
          ],
        }),
        platform: 'darwin',
        now: () => (now += 10),
      })
      await projects.load()

      // Advertises sidebarPins capability and preserves legacy pinned project untouched.
      expect(projects.noProject().sidebarPins).toBe(true)
      const legacy = projects.matchPrimary('/repo/b')
      expect(legacy.pinnedAt).toBe(500)
      expect(legacy.pinScope).toBeUndefined()

      // Pinning a project globally vs on its computer updates pinScope and refreshes pinnedAt on scope change.
      const a = projects.matchPrimary('/repo/a')
      projects.pin(a, true)
      expect(a.pinnedAt).toBe(1010)
      expect(a.pinScope).toBeUndefined()
      projects.pin(a, true, 'global')
      expect(a.pinnedAt).toBe(1010)
      projects.pin(a, true, 'sidebar')
      expect(a.pinScope).toBe('sidebar')
      expect(a.pinnedAt).toBeGreaterThan(1010)
      const sidebarPinnedAt = a.pinnedAt!
      projects.pin(a, true, 'global')
      expect(a.pinScope).toBeUndefined()
      expect(a.pinnedAt).toBeGreaterThan(sidebarPinnedAt)

      // Archiving a sidebar-pinned project clears both pinnedAt and pinScope.
      projects.pin(a, true, 'sidebar')
      const archived = projects.archive(a)
      expect(archived.pinnedAt).toBeNull()
      expect(archived.pinScope).toBeUndefined()

      // No project supports global and sidebar scopes.
      projects.pinNoProject(true)
      const npHost = projects.noProject()
      expect(npHost.pinnedAt).toEqual(expect.any(Number))
      expect(npHost.pinScope).toBeUndefined()
      projects.pinNoProject(true, 'sidebar')
      const npGlobal = projects.noProject()
      expect(npGlobal.pinScope).toBe('sidebar')
      expect(npGlobal.pinnedAt).toBeGreaterThan(npHost.pinnedAt!)
      projects.pinNoProject(false)
      const npCleared = projects.noProject()
      expect(npCleared.pinnedAt).toBeNull()
      expect(npCleared.pinScope).toBeUndefined()

      // Project group pinning and pinned project sort / pinned bot order.
      const group = projects.createGroup('Work')
      const pinnedGroup = projects.pinGroup(group.id, true)
      expect(pinnedGroup.pinnedAt).toEqual(expect.any(Number))
      projects.setPinnedProjectSort('name')
      expect(projects.noProject().pinnedProjectSort).toBe('name')
      projects.setPinnedProjectSort('custom', [`project-group:${group.id}`, '/repo/b'])
      expect(projects.noProject().pinnedProjectSort).toBe('custom')
      expect(projects.noProject().pinnedProjectOrder).toEqual([
        `project-group:${group.id}`,
        '/repo/b',
      ])
      projects.setPinnedBotOrder(['bot-1', 'kettu-host:abcd1234abcd1234abcd1234abcd1234:bot-2'])
      expect(projects.noProject().pinnedBotOrder).toEqual([
        'bot-1',
        'kettu-host:abcd1234abcd1234abcd1234abcd1234:bot-2',
      ])
      projects.deleteGroup(group.id)
      expect(projects.noProject().pinnedProjectOrder).toEqual(['/repo/b'])

      // Restoring a dissolved pinned group preserves its original pinnedAt timestamp.
      const restoredGroup = projects.createGroup('Work')
      const restoredPin = projects.pinGroup(restoredGroup.id, true, pinnedGroup.pinnedAt)
      expect(restoredPin.pinnedAt).toBe(pinnedGroup.pinnedAt)
    })
  })
})

// macOS reaches /tmp through a link, as a user may reach a folder of theirs: one folder, two paths.
describe.skipIf(process.platform === 'win32')('a folder stored under a link (#2884)', () => {
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
  let dir: string
  let state: string
  let real: string
  let link: string

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-project-link-')))
    state = path.join(dir, 'state')
    real = path.join(dir, 'real')
    link = path.join(dir, 'link')
    await mkdir(state)
    await mkdir(real)
    await symlink(real, link, 'dir')
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  const record = (folder: string, name: string, more: Partial<ProjectRecord> = {}) =>
    ({ path: folder, name, addedAt: 1, lastOpenedAt: 1, ...more }) as ProjectRecord
  const write = (list: ProjectRecord[]) =>
    writeFile(
      path.join(state, 'projects.json'),
      JSON.stringify({ version: 1, projects: list }, null, 4),
    )
  const stored = async (): Promise<ProjectRecord[]> =>
    (JSON.parse(await readFile(path.join(state, 'projects.json'), 'utf8')) as ProjectsFile).projects
  const open = async (file = projectsFile(dir, () => {})) => {
    const projects = new Projects({ file, platform, missingCheckTimeoutMs: 200 })
    await projects.load()
    return projects
  }

  it('opens the project stored under the link when its real folder is added, the first time', async () => {
    await write([record(link, 'Linked')])
    const projects = await open()
    const added = await Promise.all([projects.add(real), projects.add(real), projects.add(link)])
    expect(added.map((project) => project.path)).toEqual([link, link, link])
    expect(projects.known()).toHaveLength(1)
    expect(projects.find(real)?.path).toBe(link)
    expect(projects.spellingOf(real)).toBe(link)
    expect(projects.list()[0]?.aliases).toEqual([real])
  })

  it('makes the two records of one folder one, in either order, and keeps what the user named', async () => {
    await write([record(real, 'Real'), record(link, 'Link')])
    let projects = await open()
    await projects.flush()
    expect(await stored()).toEqual([record(real, 'Real')])
    expect(projects.mergedSpellings()).toEqual(new Map([[link, real]]))
    expect(projects.list()[0]?.aliases).toEqual([link])

    await write([record(link, 'Link'), record(real, 'Mine', { customName: true, pinnedAt: 4 })])
    projects = await open()
    await projects.flush()
    expect(await stored()).toEqual([
      record(link, 'Mine', { customName: true, pinnedAt: 4, lastOpenedAt: 1 }),
    ])
    expect(projects.mergedSpellings()).toEqual(new Map([[real, link]]))
    // Reopened, nothing is left to merge and no second project appears.
    projects = await open()
    await projects.add(real)
    expect(projects.known()).toHaveLength(1)
  })

  it('stays as it is, yet finds one project, when no copy could be kept; a later start merges', async () => {
    const both = [record(real, 'Real'), record(link, 'Link')]
    await write(both)
    const file = projectsFile(dir, () => {})
    file.keepCopy = async () => false
    const projects = await open(file)
    await projects.flush()
    expect(await stored()).toEqual(both)
    expect(projects.mergedSpellings().size).toBe(0)
    expect(projects.find(link)?.path).toBe(real)
    expect((await projects.add(link)).path).toBe(real)

    const again = await open()
    await again.flush()
    expect(again.known()).toHaveLength(1)
    expect(again.mergedSpellings()).toEqual(new Map([[link, real]]))
  })

  it('follows where the link points now, and takes no other folder for it', async () => {
    const other = path.join(dir, 'other')
    await mkdir(other)
    await write([record(link, 'Linked')])
    await rm(link)
    await symlink(other, link, 'dir')
    const projects = await open()
    expect(projects.find(real)).toBeUndefined()
    expect(projects.spellingOf(real)).toBeUndefined()
    expect((await projects.add(other)).path).toBe(link)
    expect((await projects.add(real)).path).toBe(real)
    expect(projects.known()).toHaveLength(2)
  })

  it('takes a link pointed elsewhere while open for the folder it names now', async () => {
    const other = path.join(dir, 'other')
    await mkdir(other)
    await write([record(link, 'Linked')])
    const projects = await open()
    await rm(link)
    await symlink(other, link, 'dir')
    expect((await projects.add(real)).path).toBe(real)
    expect((await projects.add(other)).path).toBe(link)
    expect(projects.known()).toHaveLength(2)
  })

  it('keeps the spellings merged at load in the file until the sessions follow them', async () => {
    const file = async (): Promise<ProjectsFile> =>
      JSON.parse(await readFile(path.join(state, 'projects.json'), 'utf8')) as ProjectsFile
    await write([record(real, 'Real'), record(link, 'Link')])
    await (await open()).flush()
    expect((await file()).mergedSpellings).toEqual({ [link]: real })
    // A start cut short before the sessions were written has them follow again.
    const again = await open()
    expect(again.mergedSpellings()).toEqual(new Map([[link, real]]))
    again.spellingsFollowed()
    await again.flush()
    expect((await file()).mergedSpellings).toBeUndefined()
    expect((await open()).mergedSpellings().size).toBe(0)
  })

  it('edits the folders of a project stored under a link, by either spelling', async () => {
    const extra = path.join(dir, 'extra')
    await mkdir(extra)
    await write([record(link, 'Linked')])
    const projects = await open()
    await projects.update(projects.findPrimary(link)!, { folders: [link, extra] })
    expect(projects.known()).toEqual([{ path: link, name: 'Linked', folders: [extra] }])
    await projects.update(projects.findPrimary(link)!, { folders: [real, extra] })
    expect(projects.known()).toEqual([{ path: link, name: 'Linked', folders: [extra] }])
  })

  it('keeps two projects that share a folder, each with it once', async () => {
    const a = path.join(dir, 'a')
    const b = path.join(dir, 'b')
    await mkdir(a)
    await mkdir(b)
    await write([record(a, 'A', { folders: [link, real] }), record(b, 'B', { folders: [real] })])
    const projects = await open()
    expect(projects.known()).toEqual([
      { path: a, name: 'A', folders: [link] },
      { path: b, name: 'B', folders: [real] },
    ])
  })

  it('keeps a record whose folder cannot be read in time, and starts anyway', async () => {
    const file = memoryFile({ version: 1, projects: [record(link, 'Slow'), record(real, 'Real')] })
    const projects = new Projects({
      file,
      platform,
      missingCheckTimeoutMs: 20,
      isDirectory: async () => true,
      realpath: (value) => (value === link ? new Promise<string>(() => {}) : realpath(value)),
    })
    await projects.load()
    expect(projects.known().map((project) => project.path)).toEqual([link, real])
  })
})

describe('Projects missing-folder recovery, timeout, and coalescing (#11285)', () => {
  let base: string
  let projectDir: string
  let parkedDir: string

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-missing-recovery-')))
    projectDir = path.join(base, 'ext-project')
    parkedDir = path.join(base, 'ext-project-unmounted')
    await mkdir(projectDir)
  })

  afterEach(() => rm(base, { recursive: true, force: true }))

  it('recovers a remounted folder (simulated via rename), stays missing when gone, and skips stat when none are missing', async () => {
    let statCalls = 0
    const projects = new Projects({
      file: memoryFile({
        version: 1,
        projects: [{ path: projectDir, name: 'ext-project', addedAt: 1, lastOpenedAt: 1 }],
      }),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      isDirectory: async (value) => {
        statCalls++
        try {
          const entries = await readdir(value)
          return Array.isArray(entries)
        } catch {
          return false
        }
      },
    })
    const events: boolean[] = []
    projects.onChange((list) => {
      events.push(list[0]?.missing ?? false)
    })

    await projects.load()
    expect(projects.list()[0]?.missing).toBe(false)
    expect(projects.hasMissing()).toBe(false)

    // When no project is missing, recheckMissing must perform zero stat calls.
    statCalls = 0
    await projects.recheckMissing()
    await projects.recheckMissing(projectDir)
    expect(statCalls).toBe(0)

    // Simulate external drive unmount via directory rename.
    await rename(projectDir, parkedDir)
    await projects.refreshMissing()
    expect(projects.list()[0]?.missing).toBe(true)
    expect(projects.hasMissing()).toBe(true)
    expect(projects.hasMissing(projectDir)).toBe(true)
    expect(events).toEqual([true])

    // While truly still absent, recheckMissing keeps it missing without spurious change events.
    statCalls = 0
    const stillGone = await projects.recheckMissing(projectDir)
    expect(statCalls).toBe(1)
    expect(stillGone[0]?.missing).toBe(true)
    expect(events).toEqual([true])

    // Simulate external drive remount via rename back.
    await rename(parkedDir, projectDir)
    const recovered = await projects.recheckMissing()
    expect(recovered[0]?.missing).toBe(false)
    expect(projects.hasMissing()).toBe(false)
    expect(events).toEqual([true, false])

    // Subsequent recheck when everything is healthy skips stat again.
    statCalls = 0
    await projects.recheckMissing()
    expect(statCalls).toBe(0)
  })

  it('bounds hung stat checks with a timeout and coalesces overlapping refreshMissing calls', async () => {
    let calls = 0
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })

    // Hung stat (never settles before timeout) must not hang load or refreshMissing forever.
    const hung = new Projects({
      file: memoryFile({
        version: 1,
        projects: [{ path: projectDir, name: 'ext-project', addedAt: 1, lastOpenedAt: 1 }],
      }),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      missingCheckTimeoutMs: 40,
      isDirectory: () => new Promise<boolean>(() => {}),
    })
    await hung.load()
    const raced = await Promise.race([
      hung.refreshMissing().then(() => 'done' as const),
      new Promise<'timed_out'>((resolve) => setTimeout(() => resolve('timed_out'), 500)),
    ])
    expect(raced).toBe('done')
    // Timed-out probe preserves existing status rather than falsely flipping it.
    expect(hung.list()[0]?.missing).toBe(false)

    // Overlapping calls while a slow stat is in flight must coalesce instead of piling up 5 waves.
    const coalesced = new Projects({
      file: memoryFile({
        version: 1,
        projects: [{ path: projectDir, name: 'ext-project', addedAt: 1, lastOpenedAt: 1 }],
      }),
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      missingCheckTimeoutMs: 1_000,
      isDirectory: async () => {
        calls++
        if (calls === 2) await slowGate
        return false
      },
    })
    await coalesced.load()
    expect(coalesced.hasMissing()).toBe(true)
    const beforeBurst = calls
    const burst = Promise.all([
      coalesced.recheckMissing(),
      coalesced.recheckMissing(),
      coalesced.recheckMissing(),
      coalesced.recheckMissing(),
      coalesced.recheckMissing(),
    ])
    releaseSlow()
    await burst
    expect(calls - beforeBurst).toBeLessThanOrEqual(2)
  })
})
