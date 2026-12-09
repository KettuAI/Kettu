import { execFileSync } from 'node:child_process'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import { isWorktreeFolderAllowed, workDir } from '../sessions'
import { parseProjectsFile, parseSessionsFile, type WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { WorktreeManager } from './manager'
import {
  computeTaskFolderLayout,
  formatTooManyReposMessage,
  lowestCommonAncestor,
  removeContainerSafely,
  resolveAddedRepositoryPath,
  resolveRequestedRepositories,
  selectWorktreeRepositories,
} from './task-folder'

const PLATFORM = process.platform as Platform
const ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...ENV }, encoding: 'utf8' })
}

async function initRepo(dir: string, branch = 'main'): Promise<string> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', branch)
  await commit(dir, 'init.txt', `init ${path.basename(dir)}\n`)
  return realpath(dir)
}

async function commit(cwd: string, file: string, text: string): Promise<string> {
  await writeFile(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `edit ${file}`)
  return git(cwd, 'rev-parse', 'HEAD').trim()
}

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  )
}

describe('task-folder layout helpers', () => {
  it('computes lowest common ancestor on POSIX and Windows, returning null across drives', () => {
    expect(lowestCommonAncestor(['/work/ws/a', '/work/ws/b', '/work/ws'], 'darwin')).toBe(
      '/work/ws',
    )
    expect(lowestCommonAncestor(['/work/app', '/work/sibling'], 'linux')).toBe('/work')
    expect(lowestCommonAncestor(['C:\\Work\\App', 'c:\\work\\Sibling'], 'win32')).toBe('C:\\Work')
    expect(lowestCommonAncestor(['C:\\Work\\App', 'D:\\Extra\\Lib'], 'win32')).toBeNull()
  })

  it('mirrors relative directory layout when a common root exists', () => {
    const plainLayout = computeTaskFolderLayout({
      containerRoot: '/wt/ws-feat',
      projectRoot: '/work/ws',
      sessionCwd: '/work/ws',
      repositories: ['/work/ws/a', '/work/ws/packages/b'],
      platform: 'darwin',
    })
    expect(plainLayout).toEqual({
      mode: 'relative',
      commonRoot: '/work/ws',
      containerRoot: '/wt/ws-feat',
      projectRoot: '/wt/ws-feat',
      cwd: '/wt/ws-feat',
      repositories: [
        { repo: '/work/ws/a', path: '/wt/ws-feat/a' },
        { repo: '/work/ws/packages/b', path: '/wt/ws-feat/packages/b' },
      ],
    })

    const siblingLayout = computeTaskFolderLayout({
      containerRoot: '/wt/app-feat',
      projectRoot: '/work/app',
      sessionCwd: '/work/app',
      repositories: ['/work/app', '/work/sibling'],
      platform: 'linux',
    })
    expect(siblingLayout).toEqual({
      mode: 'relative',
      commonRoot: '/work',
      containerRoot: '/wt/app-feat',
      projectRoot: '/wt/app-feat/app',
      cwd: '/wt/app-feat/app',
      repositories: [
        { repo: '/work/app', path: '/wt/app-feat/app' },
        { repo: '/work/sibling', path: '/wt/app-feat/sibling' },
      ],
    })
  })

  it('falls back to deduplicated flat basenames across Windows drives while keeping nested sub-repos', () => {
    const layout = computeTaskFolderLayout({
      containerRoot: 'C:\\wt\\ws-feat',
      projectRoot: 'C:\\work\\app',
      sessionCwd: 'C:\\work\\app',
      repositories: ['C:\\work\\app', 'C:\\work\\app\\nested', 'D:\\other\\app', 'E:\\more\\APP'],
      platform: 'win32',
    })
    expect(layout.mode).toBe('flat')
    expect(layout.commonRoot).toBeNull()
    expect(layout.projectRoot).toBe('C:\\wt\\ws-feat\\app')
    expect(layout.cwd).toBe('C:\\wt\\ws-feat\\app')
    expect(layout.repositories).toEqual([
      { repo: 'C:\\work\\app', path: 'C:\\wt\\ws-feat\\app' },
      { repo: 'C:\\work\\app\\nested', path: 'C:\\wt\\ws-feat\\app\\nested' },
      { repo: 'D:\\other\\app', path: 'C:\\wt\\ws-feat\\app-2' },
      { repo: 'E:\\more\\APP', path: 'C:\\wt\\ws-feat\\APP-3' },
    ])
  })

  it('resolves runtime-added repository paths inside the container', () => {
    expect(
      resolveAddedRepositoryPath({
        containerRoot: '/wt/ws-feat',
        projectRoot: '/work/ws',
        sessionCwd: '/work/ws',
        existingCwd: '/wt/ws-feat',
        existingRepos: [{ repo: '/work/ws/a', path: '/wt/ws-feat/a' }],
        newRepo: '/work/ws/packages/c',
        platform: 'darwin',
      }),
    ).toBe('/wt/ws-feat/packages/c')

    expect(
      resolveAddedRepositoryPath({
        containerRoot: '/wt/ws-feat',
        projectRoot: '/work/ws',
        sessionCwd: '/work/ws',
        existingCwd: '/wt/ws-feat',
        existingRepos: [{ repo: '/work/ws/a', path: '/wt/ws-feat/a' }],
        newRepo: '/external/a',
        platform: 'darwin',
      }),
    ).toBe('/wt/ws-feat/a-2')
  })

  it('enforces the <= 8 default selection rule and respects settings and explicit picks', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `/ws/r${i + 1}`)
    const nine = [...eight, '/ws/r9']
    expect(selectWorktreeRepositories({ available: eight, platform: 'darwin' })).toEqual({
      ok: true,
      selected: eight,
    })
    expect(selectWorktreeRepositories({ available: nine, platform: 'darwin' })).toEqual({
      ok: false,
      reason: 'too_many',
    })
    expect(
      selectWorktreeRepositories({ available: nine, setting: 'all', platform: 'darwin' }),
    ).toEqual({
      ok: true,
      selected: nine,
    })
    expect(
      selectWorktreeRepositories({
        available: nine,
        requested: ['/ws/r2', '/ws/r5'],
        platform: 'darwin',
      }),
    ).toEqual({ ok: true, selected: ['/ws/r2', '/ws/r5'] })
    expect(
      selectWorktreeRepositories({
        available: eight,
        requested: ['/ws/unknown'],
        platform: 'darwin',
      }),
    ).toEqual({ ok: false, reason: 'invalid', invalidPath: '/ws/unknown' })
  })
})

describe('multi-repository task-folder worktrees', () => {
  const exec = createExec(() => ({ ...process.env, ...ENV })).exec
  let dir: string
  let worktrees: WorktreeGit

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-task-folder-')))
    worktrees = createWorktreeGit({
      exec,
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      random: () => '11223344',
    })
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('keeps single-root projects on the existing single-worktree flow', async () => {
    const solo = await initRepo(path.join(dir, 'solo'), 'main')
    const record = await worktrees.create({
      projectPath: solo,
      projectRoot: solo,
      projectRepositories: [solo],
      root: null,
      base: 'main',
      template: 'kettu/{slug}',
      text: 'solo work',
    })
    expect(record.repositories).toBeUndefined()
    expect(record.cwd).toBeUndefined()
    expect(git(record.path, 'branch', '--show-current').trim()).toBe('kettu/solo-work')
  })

  it('creates a task folder with deduplicated branch names, per-repo base fallback, and plain-folder symlinks', async () => {
    const ws = path.join(dir, 'plain-ws')
    await mkdir(ws, { recursive: true })
    await writeFile(path.join(ws, 'README.md'), 'workspace readme\n')
    await mkdir(path.join(ws, 'docs'), { recursive: true })
    await writeFile(path.join(ws, 'docs', 'guide.md'), 'shared guide\n')

    const repoA = await initRepo(path.join(ws, 'repo-a'), 'main')
    const repoB = await initRepo(path.join(ws, 'repo-b'), 'master')
    // Unborn repository with no commits must be excluded automatically.
    const unborn = path.join(ws, 'unborn')
    await mkdir(unborn, { recursive: true })
    git(unborn, 'init', '-q', '-b', 'main')

    // Pre-create `kettu/shared-fix` in repoB so both repos advance together to `-2`.
    git(repoB, 'branch', 'kettu/shared-fix', 'master')

    const wsReal = await realpath(ws)
    const record = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB, unborn],
      root: null,
      base: 'main',
      template: 'kettu/{slug}',
      text: 'shared fix',
    })

    expect(record.branch).toBe('kettu/shared-fix-2')
    expect(record.cwd).toBeUndefined()
    expect(record.repositories).toHaveLength(2)
    const [entryA, entryB] = record.repositories!
    expect(entryA!.repo).toBe(repoA)
    expect(entryA!.base).toBe('main')
    expect(entryA!.path).toBe(path.join(record.path, 'repo-a'))
    expect(entryB!.repo).toBe(repoB)
    expect(entryB!.base).toBe('master')
    expect(entryB!.path).toBe(path.join(record.path, 'repo-b'))
    expect(git(entryA!.path, 'branch', '--show-current').trim()).toBe('kettu/shared-fix-2')
    expect(git(entryB!.path, 'branch', '--show-current').trim()).toBe('kettu/shared-fix-2')

    // Non-repo top-level entries are shared; the unborn repo is NOT linked.
    expect(await readFile(path.join(record.path, 'README.md'), 'utf8')).toBe('workspace readme\n')
    expect(await readFile(path.join(record.path, 'docs', 'guide.md'), 'utf8')).toBe(
      'shared guide\n',
    )
    if (PLATFORM !== 'win32') {
      expect((await lstat(path.join(record.path, 'README.md'))).isSymbolicLink()).toBe(true)
      expect((await lstat(path.join(record.path, 'docs'))).isSymbolicLink()).toBe(true)
    }
    expect(await exists(path.join(record.path, 'unborn'))).toBe(false)

    // Removing cleanly removes the container and symlinks without touching source files.
    const inspected = await worktrees.inspect(wsReal, record)
    expect(inspected.exists).toBe(true)
    expect(inspected.uncommitted).toBe(0)
    expect(inspected.merged).toBe(true)
    const removed = await worktrees.remove(wsReal, record, {
      branch: 'delete',
      expected: inspected,
    })
    expect(removed).toEqual({ branchDeleted: true })
    expect(await exists(record.path)).toBe(false)
    expect(await readFile(path.join(wsReal, 'README.md'), 'utf8')).toBe('workspace readme\n')
    expect(await readFile(path.join(wsReal, 'docs', 'guide.md'), 'utf8')).toBe('shared guide\n')
  })

  it('rolls back all created worktrees and the container when any repository fails', async () => {
    const ws = path.join(dir, 'rollback-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const rootDir = path.join(dir, 'rollback-root')
    const wsReal = await realpath(ws)

    // Corrupt repoB's git worktree creation by injecting a failing exec for repoB's worktree add.
    const flakyGit = createWorktreeGit({
      exec: async (file, args, options) => {
        if (
          file === 'git' &&
          options.cwd === repoB &&
          args.includes('worktree') &&
          args.includes('add')
        ) {
          return {
            code: 128,
            signal: null,
            stdout: '',
            stderr: 'simulated worktree add failure',
            failure: null,
            message: '',
          }
        }
        return exec(file, args, options)
      },
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
    })

    await expect(
      flakyGit.create({
        projectPath: wsReal,
        projectRoot: wsReal,
        projectRepositories: [repoA, repoB],
        root: rootDir,
        base: 'main',
        template: 'kettu/{slug}',
        text: 'will rollback',
      }),
    ).rejects.toMatchObject({ code: 'git_error' })

    // Repo A must have neither the new branch nor any lingering linked worktree, and rootDir is clean.
    expect(git(repoA, 'branch', '--list', 'kettu/will-rollback').trim()).toBe('')
    expect(git(repoA, 'worktree', 'list', '--porcelain')).not.toContain('will-rollback')
    const leftover = await exists(rootDir)
    if (leftover) {
      const { readdir } = await import('node:fs/promises')
      expect(await readdir(rootDir)).toEqual([])
    }
  })

  it('renames all repositories together only when every repository is untouched', async () => {
    const ws = path.join(dir, 'rename-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const wsReal = await realpath(ws)

    const record = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB],
      root: null,
      base: 'main',
      template: 'kettu/{slug}',
      text: '中文标题',
    })
    expect(record.branch).toBe('kettu/session-112233')

    // Pre-take `kettu/renamed-task` in repoB so both repos move to `-2`.
    git(repoB, 'branch', 'kettu/renamed-task', 'main')
    const next = await worktrees.renameBranch({
      projectPath: wsReal,
      record,
      template: 'kettu/{slug}',
      slug: 'renamed task',
    })
    expect(next).toBe('kettu/renamed-task-2')
    record.branch = next!
    expect(git(record.repositories![0]!.path, 'branch', '--show-current').trim()).toBe(
      'kettu/renamed-task-2',
    )
    expect(git(record.repositories![1]!.path, 'branch', '--show-current').trim()).toBe(
      'kettu/renamed-task-2',
    )

    // Once one repo gains a commit, renaming is refused for ALL repos.
    await commit(record.repositories![1]!.path, 'change.txt', 'hello\n')
    const blocked = await worktrees.renameBranch({
      projectPath: wsReal,
      record,
      template: 'kettu/{slug}',
      slug: 'should not rename',
    })
    expect(blocked).toBeNull()
    expect(git(record.repositories![0]!.path, 'branch', '--show-current').trim()).toBe(
      'kettu/renamed-task-2',
    )
    expect(git(record.repositories![1]!.path, 'branch', '--show-current').trim()).toBe(
      'kettu/renamed-task-2',
    )
  })

  it('keeps dirty repositories with reasons on remove and removes clean ones, then removes container once clean', async () => {
    const ws = path.join(dir, 'partial-remove-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const wsReal = await realpath(ws)

    const record = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB],
      root: null,
      base: 'main',
      template: 'kettu/{slug}',
      text: 'partial cleanup',
    })
    const [wtA, wtB] = record.repositories!
    await writeFile(path.join(wtB!.path, 'dirty.txt'), 'uncommitted work\n')

    const dirtyState = await worktrees.inspect(wsReal, record)
    expect(dirtyState.uncommitted).toBe(1)
    expect(dirtyState.repositories).toHaveLength(2)

    const partial = await worktrees.remove(wsReal, record, {
      branch: 'delete',
      expected: dirtyState,
    })
    expect(partial.branchDeleted).toBe(false)
    expect(partial.kept).toHaveLength(1)
    expect(partial.kept![0]!.repo).toBe(repoB)
    expect(partial.kept![0]!.reason).toContain('b')
    // Clean repo A was removed; dirty repo B and the container stay intact.
    expect(await exists(wtA!.path)).toBe(false)
    expect(await exists(wtB!.path)).toBe(true)
    expect(await exists(record.path)).toBe(true)

    // Clean repo B and remove the remaining record: container is now removed completely.
    await rm(path.join(wtB!.path, 'dirty.txt'))
    const remaining: WorktreeRecord = { ...record, repositories: [wtB!] }
    const cleanState = await worktrees.inspect(wsReal, remaining)
    expect(cleanState.uncommitted).toBe(0)
    const final = await worktrees.remove(wsReal, remaining, {
      branch: 'delete',
      expected: cleanState,
    })
    expect(final).toEqual({ branchDeleted: true })
    expect(await exists(record.path)).toBe(false)
  })

  it('adds another repository at runtime on the same branch and runs per-repo copy + root setup env', async () => {
    const ws = path.join(dir, 'add-repo-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const repoC = await initRepo(path.join(ws, 'c'), 'develop')
    await writeFile(path.join(repoA, '.worktreeinclude'), '.env.local\n')
    await writeFile(path.join(repoA, '.env.local'), 'A=1\n')
    await writeFile(path.join(repoC, '.worktreeinclude'), '.env.local\n')
    await writeFile(path.join(repoC, '.env.local'), 'C=3\n')
    const wsReal = await realpath(ws)

    const envOutputFile = path.join(dir, 'setup-env.txt')
    const manager = new WorktreeManager({
      git: worktrees,
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup:
          PLATFORM === 'win32'
            ? null
            : `printf '%s\\n---\\n%s\\n---\\n%s\\n' "$KETTU_WORKTREE_ROOT" "$KETTU_WORKTREE_BRANCH" "$KETTU_WORKTREE_REPOSITORIES" > "${envOutputFile}"`,
        waitForSetup: true,
      }),
      root: () => null,
      projectRepositories: async () => ({
        projectRoot: wsReal,
        repositories: [repoA, repoB, repoC],
      }),
      env: async () => ({ PATH: process.env.PATH, SHELL: '/bin/sh' }),
      log: () => {},
    })

    const record = await manager.create(wsReal, {
      base: 'main',
      repositories: [repoA, repoB],
      text: 'runtime add',
    })
    expect(record.repositories).toHaveLength(2)

    const prepared = await manager.prepare(wsReal, record, () => {})
    expect(prepared).toEqual({ state: 'ready' })
    expect(await readFile(path.join(record.repositories![0]!.path, '.env.local'), 'utf8')).toBe(
      'A=1\n',
    )
    if (PLATFORM !== 'win32') {
      const captured = await readFile(envOutputFile, 'utf8')
      const [wtRoot, wtBranch, wtRepos] = captured.split('\n---\n')
      expect(wtRoot).toBe(record.path)
      expect(wtBranch).toBe(record.branch)
      expect(wtRepos?.trim().split('\n')).toEqual(record.repositories!.map((r) => r.path))
    }

    // Add repo C at runtime on the same branch; base falls back to `develop` and `.env.local` is copied.
    const added = await manager.addRepository(wsReal, wsReal, record, repoC)
    expect(added.repo).toBe(repoC)
    expect(added.base).toBe('develop')
    expect(added.path).toBe(path.join(record.path, 'c'))
    expect(git(added.path, 'branch', '--show-current').trim()).toBe(record.branch)
    expect(await readFile(path.join(added.path, '.env.local'), 'utf8')).toBe('C=3\n')
  })

  it('parses both legacy single-repo and task-folder WorktreeRecord in sessions.json', () => {
    const oid = 'a'.repeat(40)
    const baseSession = {
      id: 's1',
      agentId: 'codex',
      acpSessionId: 'acp-1',
      projectPath: '/work/ws',
      title: null,
      createdAt: 1,
      updatedAt: 1,
      lastViewedAt: null,
      parentId: null,
      origin: 'user',
      description: null,
      branch: 'kettu/test',
    }
    const legacy = {
      path: '/work/ws-worktrees/kettu-test',
      branch: 'kettu/test',
      base: 'main',
      baseOid: oid,
    }
    const multi = {
      path: '/work/ws-worktrees/ws-kettu-test',
      cwd: '/work/ws-worktrees/ws-kettu-test/app',
      branch: 'kettu/test',
      base: 'main',
      baseOid: oid,
      repositories: [
        {
          repo: '/work/app',
          path: '/work/ws-worktrees/ws-kettu-test/app',
          base: 'main',
          baseOid: oid,
        },
        {
          repo: '/work/lib',
          path: '/work/ws-worktrees/ws-kettu-test/lib',
          base: 'master',
          baseOid: oid,
        },
      ],
    }

    expect(parseSessionsFile({ sessions: [{ ...baseSession, worktree: legacy }] })).toEqual({
      version: 1,
      sessions: [{ ...baseSession, worktree: legacy }],
    })
    expect(parseSessionsFile({ sessions: [{ ...baseSession, worktree: multi }] })).toEqual({
      version: 1,
      sessions: [{ ...baseSession, worktree: multi }],
    })
    // Malformed repositories array falls back safely to UNREADABLE_WORKTREE (never projectPath).
    expect(
      parseSessionsFile({
        sessions: [{ ...baseSession, worktree: { ...multi, repositories: [{ repo: '' }] } }],
      }),
    ).toEqual({
      version: 1,
      sessions: [
        {
          ...baseSession,
          worktree: { path: '', branch: '', base: '', baseOid: '', removed: 'branch' },
        },
      ],
    })

    // Project worktree.repositories persists `'all'` or explicit path lists cleanly.
    const baseProject = { path: '/work/ws', name: 'ws', addedAt: 1, lastOpenedAt: 1 }
    expect(
      parseProjectsFile({
        projects: [{ ...baseProject, worktree: { repositories: 'all' } }],
      }),
    ).toEqual({
      version: 1,
      projects: [{ ...baseProject, worktree: { repositories: 'all' } }],
    })
    expect(
      parseProjectsFile({
        projects: [
          { ...baseProject, worktree: { repositories: ['/work/ws/a', '', 42, '/work/ws/a'] } },
        ],
      }),
    ).toEqual({
      version: 1,
      projects: [{ ...baseProject, worktree: { repositories: ['/work/ws/a'] } }],
    })
  })

  it('resolves workDir and restricts isWorktreeFolderAllowed to task-folder container and repo trees', () => {
    const oid = 'b'.repeat(40)
    const singleRecord = {
      projectPath: '/work/solo',
      worktree: {
        path: '/work/solo-worktrees/feat',
        branch: 'kettu/feat',
        base: 'main',
        baseOid: oid,
      },
    }
    expect(workDir(singleRecord)).toBe('/work/solo-worktrees/feat')
    expect(isWorktreeFolderAllowed(singleRecord, '/work/solo-worktrees/feat', 'darwin')).toBe(true)
    expect(isWorktreeFolderAllowed(singleRecord, '/work/solo-worktrees', 'darwin')).toBe(false)
    expect(isWorktreeFolderAllowed(singleRecord, '/work/solo-worktrees/feat-other', 'darwin')).toBe(
      false,
    )

    const taskRecord = {
      projectPath: '/work/app',
      worktree: {
        path: '/work/ws-worktrees/app-feat',
        cwd: '/work/ws-worktrees/app-feat/app',
        branch: 'kettu/feat',
        base: 'main',
        baseOid: oid,
        repositories: [
          {
            repo: '/work/app',
            path: '/work/ws-worktrees/app-feat/app',
            base: 'main',
            baseOid: oid,
          },
          {
            repo: '/work/sibling',
            path: '/work/ws-worktrees/app-feat/sibling',
            base: 'main',
            baseOid: oid,
          },
        ],
      },
    }
    expect(workDir(taskRecord)).toBe('/work/ws-worktrees/app-feat/app')
    expect(isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees/app-feat', 'darwin')).toBe(true)
    expect(isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees/app-feat/app', 'darwin')).toBe(
      true,
    )
    expect(
      isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees/app-feat/sibling', 'darwin'),
    ).toBe(true)
    expect(
      isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees/app-feat/sibling/src', 'darwin'),
    ).toBe(true)
    // Sibling folders outside the container and parent root must be rejected.
    expect(isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees', 'darwin')).toBe(false)
    expect(
      isWorktreeFolderAllowed(taskRecord, '/work/ws-worktrees/app-feat-evil/app', 'darwin'),
    ).toBe(false)
    expect(isWorktreeFolderAllowed(taskRecord, '/etc', 'darwin')).toBe(false)
  })

  it('removeContainerSafely 遇到短暂 EBUSY 时按退避重试并在保留外部符号链接目标前提下删除容器 (#4066)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kettu-container-retry-'))
    const outside = path.join(root, 'outside-secret.txt')
    const container = path.join(root, 'task-container')
    await writeFile(outside, 'must-keep', 'utf8')
    await mkdir(container, { recursive: true })
    await writeFile(path.join(container, 'inside.txt'), 'temp', 'utf8')
    await symlink(outside, path.join(container, 'shared-link.txt'))

    let attempts = 0
    await removeContainerSafely(container, process.platform as Platform, {
      retryDelaysMs: [1, 1, 1],
      removeDir: async (target) => {
        attempts += 1
        if (attempts < 3) {
          const err = new Error(
            `EBUSY: resource busy or locked, rmdir '${target}'`,
          ) as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        }
        await rm(target, { recursive: true, force: true })
      },
    })

    expect(attempts).toBe(3)
    await expect(stat(container)).rejects.toThrow()
    expect(await readFile(outside, 'utf8')).toBe('must-keep')

    // 重试耗尽后应原样抛出 EBUSY，便于调用方保留可重试状态。
    const locked = path.join(root, 'still-busy')
    await mkdir(locked, { recursive: true })
    let exhausted = 0
    await expect(
      removeContainerSafely(locked, process.platform as Platform, {
        retryDelaysMs: [1, 1],
        removeDir: async (target) => {
          exhausted += 1
          const err = new Error(
            `EBUSY: resource busy or locked, rmdir '${target}'`,
          ) as NodeJS.ErrnoException
          err.code = 'EBUSY'
          throw err
        },
      }),
    ).rejects.toMatchObject({ code: 'EBUSY' })
    expect(exhausted).toBe(3)
    await rm(root, { recursive: true, force: true })
  })

  it('resolveRequestedRepositories 支持绝对路径、相对路径与唯一目录名，并拦截重名歧义 (#4476)', () => {
    const projectRoot = '/work/Projects'
    const available = [
      '/work/Projects/kettu',
      '/work/Projects/services/api',
      '/work/Projects/packages/web',
      '/work/Projects/legacy/web',
    ]

    expect(
      resolveRequestedRepositories({
        available,
        requested: ['kettu', 'api', '/work/Projects/packages/web'],
        projectRoot,
        platform: 'darwin',
      }),
    ).toEqual({
      ok: true,
      resolved: [
        '/work/Projects/kettu',
        '/work/Projects/services/api',
        '/work/Projects/packages/web',
      ],
    })

    expect(
      resolveRequestedRepositories({
        available,
        requested: ['web'],
        projectRoot,
        platform: 'darwin',
      }),
    ).toEqual({
      ok: false,
      reason: 'ambiguous',
      input: 'web',
      candidates: ['legacy/web', 'packages/web'],
    })

    expect(
      resolveRequestedRepositories({
        available,
        requested: ['missing'],
        projectRoot,
        platform: 'darwin',
      }),
    ).toEqual({
      ok: false,
      reason: 'invalid',
      input: 'missing',
    })
  })

  it('WorktreeManager.createDefault 在 >8 个子仓库时前置短路并给出可选列表与指引，传 repositories 时直达目标子仓库 (#4476)', async () => {
    const projectRoot = '/work/Projects'
    const repos = Array.from(
      { length: 12 },
      (_, i) => `${projectRoot}/repo-${String(i + 1).padStart(2, '0')}`,
    )
    const probed: string[] = []
    let createCalls = 0
    const createdRecords: string[][] = []

    const fakeGit = {
      defaultBase: async (repoPath: string) => {
        probed.push(repoPath)
        return { base: 'main', baseOid: '1'.repeat(40) }
      },
      create: async (request: { repositories?: string[] }) => {
        createCalls += 1
        createdRecords.push(request.repositories ?? [])
        return {
          path: '/tmp/wt/Projects-fix',
          branch: 'kettu/fix',
          base: 'main',
          baseOid: '1'.repeat(40),
        } as WorktreeRecord
      },
    } as unknown as WorktreeGit

    const manager = new WorktreeManager({
      git: fakeGit,
      platform: 'darwin',
      root: () => null,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      env: async () => ({}),
      projectRepositories: async () => ({ projectRoot, repositories: repos }),
      log: () => {},
    })

    // 1. 未指定 repositories 且无项目默认列表：前置短路报错，不进入 create()，并列出可选子仓库与传参指引。
    let errMsg = ''
    try {
      await manager.createDefault(projectRoot, { text: 'Fix repo-01' })
    } catch (error) {
      errMsg = error instanceof Error ? error.message : String(error)
    }
    expect(errMsg).toContain('repositories')
    expect(errMsg).toContain('start_session')
    expect(errMsg).toContain('repo-01')
    expect(errMsg).toContain('repo-12')
    expect(createCalls).toBe(0)
    // 12 个仓库中只需分批探测确认 > 8 即可短路（4 * 3 = 12，不重复进 create）。
    expect(probed.length).toBeLessThanOrEqual(12)

    // 2. 显式传入 repositories 时跳过全量 defaultBase 探测，直接交由 create() 处理。
    probed.length = 0
    const record = await manager.createDefault(projectRoot, {
      text: 'Fix repo-01',
      repositories: ['repo-01', 'repo-02'],
    })
    expect(record?.branch).toBe('kettu/fix')
    expect(probed).toEqual([])
    expect(createCalls).toBe(1)
    expect(createdRecords).toEqual([['repo-01', 'repo-02']])

    // 3. 格式化截断验证（超过 25 个时显示 +N more）。
    const msg = formatTooManyReposMessage({
      baseMessage: 'Select which repositories to include in this worktree',
      available: Array.from(
        { length: 30 },
        (_, i) => `${projectRoot}/r-${String(i + 1).padStart(2, '0')}`,
      ),
      projectRoot,
      platform: 'darwin',
    })
    expect(msg).toContain('30 Git repositories found')
    expect(msg).toContain('+5 more')
  })

  it('WorktreeManager.create 重建已删工作树时，多仓按各自最新默认分支创建，单仓 singleRepository 不卷入工作区其他子仓 (#4503)', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-wt-4503-'))
    try {
      const ws = path.join(tmp, 'ws')
      const repoA = await initRepo(path.join(ws, 'repo-a'), 'main')
      const repoB = await initRepo(path.join(ws, 'repo-b'), 'develop')
      const repoC = await initRepo(path.join(ws, 'repo-c'), 'main')
      // 在两个默认分支上推进新提交，验证重建时拉取最新基线提交而非旧基线。
      const latestA = await commit(repoA, 'latest-a.txt', 'v2-a\n')
      const latestB = await commit(repoB, 'latest-b.txt', 'v2-b\n')
      await writeFile(path.join(repoA, '.env.local'), 'SECRET=1\n')

      const wtRoot = path.join(tmp, 'wt-root')
      const manager = new WorktreeManager({
        git: createWorktreeGit({
          exec: createExec(() => ({ ...process.env, ...ENV })).exec,
          platform: PLATFORM,
          homeDir: tmp,
        }),
        platform: PLATFORM,
        root: () => wtRoot,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: ['.env.local'],
          setup: null,
          waitForSetup: false,
        }),
        env: async () => ({}),
        projectRepositories: async () => ({
          projectRoot: ws,
          repositories: [repoA, repoB, repoC],
        }),
        log: () => {},
      })

      // 1. 多仓任务目录重建：传原 repositories 且省略 base，每个子仓基于各自最新默认分支（main / develop）切出新工作树。
      const multi = await manager.create(ws, {
        repositories: [repoA, repoB],
        projectRoot: ws,
        text: 'Continue multi task',
      })
      expect(multi.repositories).toHaveLength(2)
      const entryA = multi.repositories!.find((item) => item.repo === repoA)!
      const entryB = multi.repositories!.find((item) => item.repo === repoB)!
      expect(entryA.base).toBe('main')
      expect(entryA.baseOid).toBe(latestA)
      expect(entryB.base).toBe('develop')
      expect(entryB.baseOid).toBe(latestB)
      await manager.copyLocalFiles(ws, multi)
      expect(await readFile(path.join(entryA.path, '.env.local'), 'utf8')).toBe('SECRET=1\n')

      // 2. 多仓工作区下的单仓子目录工作树重建：传 singleRepository: true，严格走单仓工作树，不卷入 repoB / repoC。
      const single = await manager.create(repoA, {
        singleRepository: true,
        text: 'Continue single repo',
      })
      expect(single.repositories).toBeUndefined()
      expect(single.base).toBe('main')
      expect(single.baseOid).toBe(latestA)
      expect(await exists(path.join(single.path, 'latest-a.txt'))).toBe(true)
      await manager.copyLocalFiles(repoA, single)
      expect(await readFile(path.join(single.path, '.env.local'), 'utf8')).toBe('SECRET=1\n')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
