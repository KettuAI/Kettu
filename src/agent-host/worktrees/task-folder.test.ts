import { execFileSync } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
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
import { isWorktreeFolderAllowed, workDir } from '../sessions/worktree-records'
import { parseProjectsFile, parseSessionsFile, type WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { WorktreeManager } from './manager'
import {
  computeTaskFolderLayout,
  countContainerExtraFiles,
  formatTooManyReposMessage,
  isLightweightAgentConfigDir,
  lowestCommonAncestor,
  removeContainerSafely,
  resolveAddedRepositoryPath,
  resolveRequestedRepositories,
  selectWorktreeRepositories,
  sharePlainProjectEntries,
  validateTargetWorktreeRepositories,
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
      expect(await readdir(rootDir)).toEqual([])
    }
  })

  it('rolls back the failing sub-repo worktree registration and branch when post-checkout fails, allowing clean retry with the same branch (#7475)', async () => {
    const ws = path.join(dir, 'post-checkout-rollback-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const repoC = await initRepo(path.join(ws, 'c'), 'main')
    const repoD = await initRepo(path.join(ws, 'd'), 'main')
    const rootDir = path.join(dir, 'post-checkout-rollback-root')
    const wsReal = await realpath(ws)

    const writeHook = async (repo: string, script: string): Promise<void> => {
      const hooksDir = path.join(repo, '.git', 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookPath = path.join(hooksDir, 'post-checkout')
      await writeFile(hookPath, script, 'utf8')
      await chmod(hookPath, 0o755)
    }

    await writeHook(repoB, '#!/bin/sh\necho checkout-error >&2\nexit 1\n')

    await expect(
      worktrees.create({
        projectPath: wsReal,
        projectRoot: wsReal,
        projectRepositories: [repoA, repoB],
        root: rootDir,
        base: 'main',
        template: 'kettu/{slug}',
        text: 'hook fail demo',
        branch: 'task-demo',
      }),
    ).rejects.toMatchObject({ code: 'git_error' })

    // Both repo A and failing repo B must have clean worktree lists and no lingering `task-demo`.
    for (const repo of [repoA, repoB]) {
      const list = git(repo, 'worktree', 'list', '--porcelain')
      expect(list).not.toContain('task-demo')
      expect(list).not.toContain('prunable')
      expect(git(repo, 'branch', '--list', 'task-demo').trim()).toBe('')
    }
    expect(await readdir(rootDir)).toEqual([])

    // Fix repo B's hook and retry with the exact same branch name: must get `task-demo`, not `-2`.
    await writeHook(repoB, '#!/bin/sh\nexit 0\n')
    const retried = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB],
      root: rootDir,
      base: 'main',
      template: 'kettu/{slug}',
      text: 'hook fail demo',
      branch: 'task-demo',
    })
    expect(retried.branch).toBe('task-demo')
    expect(retried.repositories).toHaveLength(2)
    expect(git(retried.repositories![0]!.path, 'branch', '--show-current').trim()).toBe('task-demo')
    expect(git(retried.repositories![1]!.path, 'branch', '--show-current').trim()).toBe('task-demo')

    // Runtime addRepository with a failing post-checkout hook also rolls back registration + branch.
    await writeHook(repoC, '#!/bin/sh\necho add-repo-hook-error >&2\nexit 1\n')
    await expect(
      worktrees.addRepository({
        projectRoot: wsReal,
        sessionCwd: wsReal,
        record: retried,
        repositoryPath: repoC,
        base: 'main',
      }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(git(repoC, 'worktree', 'list', '--porcelain')).not.toContain('task-demo')
    expect(git(repoC, 'branch', '--list', 'task-demo').trim()).toBe('')
    expect(await exists(path.join(retried.path, 'c'))).toBe(false)

    await writeHook(repoC, '#!/bin/sh\nexit 0\n')
    const addedC = await worktrees.addRepository({
      projectRoot: wsReal,
      sessionCwd: wsReal,
      record: retried,
      repositoryPath: repoC,
      base: 'main',
    })
    expect(git(addedC.path, 'branch', '--show-current').trim()).toBe('task-demo')

    // Pre-existing branch in repo D must NEVER be deleted when addRepository fails because it exists.
    const existingCommitD = await commit(repoD, 'existing.txt', 'keep me\n')
    git(repoD, 'branch', 'task-demo', existingCommitD)
    await expect(
      worktrees.addRepository({
        projectRoot: wsReal,
        sessionCwd: wsReal,
        record: retried,
        repositoryPath: repoD,
        base: 'main',
      }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(git(repoD, 'rev-parse', '--verify', 'refs/heads/task-demo').trim()).toBe(existingCommitD)
    expect(await exists(path.join(retried.path, 'd'))).toBe(false)
  })

  it('moves every repo on when a branch is created meanwhile in one, and never deletes it (#7475)', async () => {
    const ws = path.join(dir, 'concurrent-branch-rollback-ws')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const preExistingOidB = git(repoB, 'rev-parse', 'main').trim()
    const rootDir = path.join(dir, 'concurrent-branch-rollback-root')
    const wsReal = await realpath(ws)

    let raced = false
    const racingGit = createWorktreeGit({
      exec: async (file, args, options) => {
        if (!raced && options.cwd === repoB && args.includes('worktree') && args.includes('add')) {
          raced = true
          git(repoB, 'branch', 'race-multi', preExistingOidB)
        }
        return exec(file, args, options)
      },
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
    })

    const record = await racingGit.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB],
      root: rootDir,
      base: 'main',
      template: 'kettu/{slug}',
      text: 'race multi',
      branch: 'race-multi',
    })
    expect(record.branch).toBe('race-multi-2')
    for (const entry of record.repositories!) {
      expect(git(entry.path, 'branch', '--show-current').trim()).toBe('race-multi-2')
    }

    // Sibling repo A took the first name before repo B failed, which must be rolled back completely.
    expect(git(repoA, 'branch', '--list', 'race-multi').trim()).toBe('')
    expect(git(repoA, 'worktree', 'list', '--porcelain')).not.toContain(
      'branch refs/heads/race-multi\n',
    )
    // The branch made meanwhile in repo B must remain intact.
    expect(git(repoB, 'rev-parse', '--verify', 'refs/heads/race-multi').trim()).toBe(
      preExistingOidB,
    )
    expect(await readdir(rootDir)).toEqual([path.basename(record.path)])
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
      confirmed: true,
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
    expect(
      parseProjectsFile({
        projects: [{ ...baseProject, worktree: { defaultWorkspace: 'worktree' } }],
      }),
    ).toEqual({
      version: 1,
      projects: [{ ...baseProject, worktree: { defaultWorkspace: 'worktree' } }],
    })
    expect(
      parseProjectsFile({
        projects: [{ ...baseProject, worktree: { defaultWorkspace: 'local' } }],
      }),
    ).toEqual({
      version: 1,
      projects: [{ ...baseProject, worktree: { defaultWorkspace: 'local' } }],
    })
    expect(
      parseProjectsFile({
        projects: [{ ...baseProject, worktree: { defaultWorkspace: 'inherit' } }],
      }),
    ).toEqual({
      version: 1,
      projects: [baseProject],
    })
    expect(
      parseProjectsFile({
        projects: [{ ...baseProject, worktree: { defaultWorkspace: 'remember' } }],
      }),
    ).toEqual({
      version: 1,
      projects: [baseProject],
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

  it('在 Windows 共享策略下实体复制轻量代理配置目录（含项目内合法软链技能），防止 Junction 导致 Skill 漏扫 (#4942)', async () => {
    expect(isLightweightAgentConfigDir('.agents')).toBe(true)
    expect(isLightweightAgentConfigDir('.AGENTS')).toBe(true)
    expect(isLightweightAgentConfigDir('.claude')).toBe(true)
    expect(isLightweightAgentConfigDir('.opencode')).toBe(true)
    expect(isLightweightAgentConfigDir('docs')).toBe(false)
    expect(isLightweightAgentConfigDir('node_modules')).toBe(false)

    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-agent-copy-')))
    try {
      const ws = path.join(tmp, 'workspace')
      const target = path.join(tmp, 'container')
      const repoA = path.join(ws, 'repo-a')
      const sharedSkill = path.join(repoA, 'skills', 'linked-skill')
      const outside = path.join(tmp, 'outside-secret')
      await mkdir(path.join(ws, '.agents', 'skills', 'regular-skill'), { recursive: true })
      await mkdir(path.join(ws, '.agents', 'skills', 'regular-skill', '.git'), { recursive: true })
      await mkdir(path.join(ws, '.claude', 'skills', 'claude-skill'), { recursive: true })
      await mkdir(path.join(ws, '.opencode', 'skills', 'oc-skill'), { recursive: true })
      await mkdir(path.join(ws, 'docs'), { recursive: true })
      await mkdir(path.join(repoA, '.git'), { recursive: true })
      await mkdir(sharedSkill, { recursive: true })
      await mkdir(outside, { recursive: true })

      await writeFile(path.join(ws, 'AGENTS.md'), '# Root agents guide\n')
      await writeFile(path.join(ws, 'docs', 'readme.md'), '# Docs\n')
      await writeFile(
        path.join(ws, '.agents', 'skills', 'regular-skill', 'SKILL.md'),
        '# Regular skill\n',
      )
      await writeFile(
        path.join(ws, '.agents', 'skills', 'regular-skill', '.git', 'HEAD'),
        'ref: refs/heads/main\n',
      )
      await writeFile(path.join(repoA, '.git', 'config'), '[core]\n')
      await writeFile(path.join(sharedSkill, 'SKILL.md'), '# Linked skill\n')
      await writeFile(
        path.join(ws, '.claude', 'skills', 'claude-skill', 'SKILL.md'),
        '# Claude skill\n',
      )
      await writeFile(
        path.join(ws, '.opencode', 'skills', 'oc-skill', 'SKILL.md'),
        '# OpenCode skill\n',
      )
      await writeFile(path.join(outside, 'secret.txt'), 'TOP_SECRET\n')

      // 合法项目内符号链接技能应被安全实体化；环状、越界、指向 .git 及断链均应跳过并记录诊断。
      await symlink(sharedSkill, path.join(ws, '.agents', 'skills', 'linked-skill'))
      await symlink(path.join(ws, '.agents'), path.join(ws, '.agents', 'skills', 'loop'))
      await symlink(outside, path.join(ws, '.agents', 'skills', 'escape'))
      await symlink(path.join(repoA, '.git', 'config'), path.join(ws, '.agents', 'git-leak'))
      await symlink(
        path.join(ws, '.agents', 'skills', 'missing-target'),
        path.join(ws, '.agents', 'skills', 'broken'),
      )

      const warnings: string[] = []
      const res = await sharePlainProjectEntries({
        sourceDir: ws,
        targetDir: target,
        repositoryRoots: [repoA],
        platform: PLATFORM,
        shareMode: 'win32',
        log: (_level, message) => warnings.push(message),
      })

      // 轻量代理配置目录在 Windows 策略下应为真实目录而非 Junction/软链。
      for (const dirName of ['.agents', '.claude', '.opencode']) {
        const dstDir = path.join(target, dirName)
        const info = await lstat(dstDir)
        expect(info.isSymbolicLink()).toBe(false)
        expect(info.isDirectory()).toBe(true)
        expect(res.copied).toContain(dstDir)
        expect(res.linked).not.toContain(dstDir)
      }
      expect(
        await readFile(path.join(target, '.agents', 'skills', 'regular-skill', 'SKILL.md'), 'utf8'),
      ).toBe('# Regular skill\n')
      expect(
        await readFile(path.join(target, '.agents', 'skills', 'linked-skill', 'SKILL.md'), 'utf8'),
      ).toBe('# Linked skill\n')
      expect(
        (await lstat(path.join(target, '.agents', 'skills', 'linked-skill'))).isSymbolicLink(),
      ).toBe(false)
      expect(
        await readFile(path.join(target, '.claude', 'skills', 'claude-skill', 'SKILL.md'), 'utf8'),
      ).toBe('# Claude skill\n')
      expect(
        await readFile(path.join(target, '.opencode', 'skills', 'oc-skill', 'SKILL.md'), 'utf8'),
      ).toBe('# OpenCode skill\n')

      // .git 与环状/越界/断链软链均被拦截，未落入工作树。
      expect(await exists(path.join(target, '.agents', 'skills', 'regular-skill', '.git'))).toBe(
        false,
      )
      expect(await exists(path.join(target, '.agents', 'skills', 'loop'))).toBe(false)
      expect(await exists(path.join(target, '.agents', 'skills', 'escape'))).toBe(false)
      expect(await exists(path.join(target, '.agents', 'git-leak'))).toBe(false)
      expect(await exists(path.join(target, '.agents', 'skills', 'broken'))).toBe(false)
      expect(warnings.some((w) => w.includes('cyclic symlink'))).toBe(true)
      expect(warnings.some((w) => w.includes('resolving outside project root'))).toBe(true)
      expect(warnings.some((w) => w.includes('git metadata'))).toBe(true)
      expect(warnings.some((w) => w.includes('broken symlink'))).toBe(true)

      // 普通非代理目录仍走 Junction/链接，普通文件继续复制，Git 子仓不共享。
      const docsDst = path.join(target, 'docs')
      expect((await lstat(docsDst)).isSymbolicLink()).toBe(true)
      expect(res.linked).toContain(docsDst)
      expect(await readFile(path.join(target, 'AGENTS.md'), 'utf8')).toBe('# Root agents guide\n')
      expect(await exists(path.join(target, 'repo-a'))).toBe(false)

      // 安全清理容器不会改动源项目 `.agents` 或 `docs`。
      await removeContainerSafely(target, PLATFORM)
      expect(await exists(target)).toBe(false)
      expect(
        await readFile(path.join(ws, '.agents', 'skills', 'regular-skill', 'SKILL.md'), 'utf8'),
      ).toBe('# Regular skill\n')
      expect(await readFile(path.join(ws, 'docs', 'readme.md'), 'utf8')).toBe('# Docs\n')

      // On macOS and Linux only `.agents` is copied; every other agent's folder stays a link.
      const posixTarget = path.join(tmp, 'posix-container')
      const posixRes = await sharePlainProjectEntries({
        sourceDir: ws,
        targetDir: posixTarget,
        repositoryRoots: [repoA],
        platform: PLATFORM,
        shareMode: 'posix',
      })
      expect((await lstat(path.join(posixTarget, '.agents'))).isSymbolicLink()).toBe(false)
      expect(posixRes.copied).toEqual([path.join(posixTarget, '.agents')])
      expect((await lstat(path.join(posixTarget, '.claude'))).isSymbolicLink()).toBe(true)
      expect((await lstat(path.join(posixTarget, '.opencode'))).isSymbolicLink()).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('轻量代理配置目录超出体积/文件数/深度护栏或顶层越界软链时优雅回落 Junction 并记录诊断 (#4942)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-agent-limits-')))
    try {
      // 1. 体积超限 -> 回落 Junction 且不留半拷贝目录。
      const wsBytes = path.join(tmp, 'ws-bytes')
      const dstBytes = path.join(tmp, 'dst-bytes')
      await mkdir(path.join(wsBytes, '.agents', 'skills', 'big'), { recursive: true })
      await writeFile(path.join(wsBytes, '.agents', 'skills', 'big', 'blob.bin'), 'x'.repeat(256))
      const byteWarnings: string[] = []
      const byteRes = await sharePlainProjectEntries({
        sourceDir: wsBytes,
        targetDir: dstBytes,
        repositoryRoots: [],
        platform: PLATFORM,
        shareMode: 'win32',
        agentDirCopyLimits: { maxBytes: 128 },
        log: (_level, message) => byteWarnings.push(message),
      })
      const bytesAgentsDst = path.join(dstBytes, '.agents')
      expect((await lstat(bytesAgentsDst)).isSymbolicLink()).toBe(true)
      expect(byteRes.linked).toContain(bytesAgentsDst)
      expect(byteRes.copied).not.toContain(bytesAgentsDst)
      expect(byteWarnings.some((w) => w.includes('max_bytes') && w.includes('falling back'))).toBe(
        true,
      )

      // 2. 文件数超限 -> 回落 Junction。
      const wsFiles = path.join(tmp, 'ws-files')
      const dstFiles = path.join(tmp, 'dst-files')
      await mkdir(path.join(wsFiles, '.claude', 'skills'), { recursive: true })
      await writeFile(path.join(wsFiles, '.claude', 'skills', 'a.md'), 'a')
      await writeFile(path.join(wsFiles, '.claude', 'skills', 'b.md'), 'b')
      await writeFile(path.join(wsFiles, '.claude', 'skills', 'c.md'), 'c')
      const fileWarnings: string[] = []
      const fileRes = await sharePlainProjectEntries({
        sourceDir: wsFiles,
        targetDir: dstFiles,
        repositoryRoots: [],
        platform: PLATFORM,
        shareMode: 'win32',
        agentDirCopyLimits: { maxFiles: 2 },
        log: (_level, message) => fileWarnings.push(message),
      })
      const filesClaudeDst = path.join(dstFiles, '.claude')
      expect((await lstat(filesClaudeDst)).isSymbolicLink()).toBe(true)
      expect(fileRes.linked).toContain(filesClaudeDst)
      expect(fileWarnings.some((w) => w.includes('max_files') && w.includes('falling back'))).toBe(
        true,
      )

      // 3. 嵌套深度超限 -> 回落 Junction。
      const wsDepth = path.join(tmp, 'ws-depth')
      const dstDepth = path.join(tmp, 'dst-depth')
      await mkdir(path.join(wsDepth, '.opencode', 'a', 'b', 'c'), { recursive: true })
      await writeFile(path.join(wsDepth, '.opencode', 'a', 'b', 'c', 'SKILL.md'), '# deep\n')
      const depthWarnings: string[] = []
      const depthRes = await sharePlainProjectEntries({
        sourceDir: wsDepth,
        targetDir: dstDepth,
        repositoryRoots: [],
        platform: PLATFORM,
        shareMode: 'win32',
        agentDirCopyLimits: { maxDepth: 2 },
        log: (_level, message) => depthWarnings.push(message),
      })
      const depthOpencodeDst = path.join(dstDepth, '.opencode')
      expect((await lstat(depthOpencodeDst)).isSymbolicLink()).toBe(true)
      expect(depthRes.linked).toContain(depthOpencodeDst)
      expect(depthWarnings.some((w) => w.includes('max_depth') && w.includes('falling back'))).toBe(
        true,
      )

      // 4. 顶层 `.agents` 软链指向项目外部目录 -> 禁止跨边界实体拷贝，优雅回落 Junction 并记录警告。
      const wsExt = path.join(tmp, 'ws-ext')
      const dstExt = path.join(tmp, 'dst-ext')
      const externalAgents = path.join(tmp, 'shared-external-agents')
      await mkdir(wsExt, { recursive: true })
      await mkdir(path.join(externalAgents, 'skills', 'ext'), { recursive: true })
      await writeFile(path.join(externalAgents, 'skills', 'ext', 'SKILL.md'), '# ext\n')
      await symlink(externalAgents, path.join(wsExt, '.agents'))
      const extWarnings: string[] = []
      const extRes = await sharePlainProjectEntries({
        sourceDir: wsExt,
        targetDir: dstExt,
        repositoryRoots: [],
        platform: PLATFORM,
        shareMode: 'win32',
        log: (_level, message) => extWarnings.push(message),
      })
      const extAgentsDst = path.join(dstExt, '.agents')
      expect((await lstat(extAgentsDst)).isSymbolicLink()).toBe(true)
      expect(extRes.linked).toContain(extAgentsDst)
      expect(extRes.copied).not.toContain(extAgentsDst)
      expect(extWarnings.some((w) => w.includes('outside project root'))).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('restores shared plain-folder root files when recreating a multi-repo worktree (#6011)', async () => {
    const ws = path.join(dir, 'recreate-shared-ws')
    await mkdir(path.join(ws, '.agents'), { recursive: true })
    await writeFile(path.join(ws, 'README.md'), 'project docs\n')
    await writeFile(path.join(ws, '.agents', 'config.md'), 'project config\n')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    // Unborn repository must stay excluded on both initial creation and recreation.
    const unborn = path.join(ws, 'unborn')
    await mkdir(unborn, { recursive: true })
    git(unborn, 'init', '-q', '-b', 'main')

    const wsReal = await realpath(ws)
    const record = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB, unborn],
      root: null,
      template: 'kettu/{slug}',
      text: 'restore shared files',
    })

    expect(await readFile(path.join(record.path, 'README.md'), 'utf8')).toBe('project docs\n')
    expect(await readFile(path.join(record.path, '.agents', 'config.md'), 'utf8')).toBe(
      'project config\n',
    )
    expect(await exists(path.join(record.path, 'unborn'))).toBe(false)

    await worktrees.remove(wsReal, record, {
      branch: 'keep',
      expected: await worktrees.inspect(wsReal, record),
    })
    expect(await exists(record.path)).toBe(false)

    // Recreate through WorktreeManager without a projectRepositories callback (direct fallback).
    const manager = new WorktreeManager({
      git: worktrees,
      platform: PLATFORM,
      settings: () => ({
        branchTemplate: 'kettu/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }),
      root: () => null,
      env: async () => ({ ...process.env, ...ENV }),
      log: () => {},
    })
    await manager.recreate(wsReal, record)

    for (const entry of record.repositories!) {
      expect(await exists(path.join(entry.path, 'init.txt'))).toBe(true)
    }
    expect(await readFile(path.join(record.path, 'README.md'), 'utf8')).toBe('project docs\n')
    expect(await readFile(path.join(record.path, '.agents', 'config.md'), 'utf8')).toBe(
      'project config\n',
    )
    expect(await exists(path.join(record.path, 'unborn'))).toBe(false)
    // Source files in the project root must remain untouched.
    expect(await readFile(path.join(wsReal, 'README.md'), 'utf8')).toBe('project docs\n')
    expect(await readFile(path.join(wsReal, '.agents', 'config.md'), 'utf8')).toBe(
      'project config\n',
    )
  })

  it('counts unique extra files outside sub-repos in multi-repo inspect while ignoring shared root entries (#6008)', async () => {
    const ws = path.join(dir, 'extra-files-ws')
    await mkdir(path.join(ws, '.agents'), { recursive: true })
    await writeFile(path.join(ws, 'shared.txt'), 'source file\n')
    await writeFile(path.join(ws, '.agents', 'config.md'), 'shared config\n')
    const repoA = await initRepo(path.join(ws, 'a'), 'main')
    const repoB = await initRepo(path.join(ws, 'b'), 'main')
    const wsReal = await realpath(ws)

    const record = await worktrees.create({
      projectPath: wsReal,
      projectRoot: wsReal,
      projectRepositories: [repoA, repoB],
      root: null,
      template: 'kettu/{slug}',
      text: 'extra container files',
    })

    // Clean container with shared root entries must report uncommitted === 0.
    const cleanState = await worktrees.inspect(wsReal, record)
    expect(cleanState.exists).toBe(true)
    expect(cleanState.uncommitted).toBe(0)
    expect(cleanState.unpushed).toBe(0)
    expect(cleanState.merged).toBe(true)

    // Write unique extra files in the container outside sub-repos.
    const rootExtra = path.join(record.path, 'task-notes.md')
    const nestedExtraDir = path.join(record.path, 'notes')
    const nestedExtra = path.join(nestedExtraDir, 'scratch.txt')
    await writeFile(rootExtra, 'only copy of these notes\n')
    await mkdir(nestedExtraDir, { recursive: true })
    await writeFile(nestedExtra, 'more unique notes\n')

    const dirtyState = await worktrees.inspect(wsReal, record)
    expect(dirtyState.uncommitted).toBe(2)
    expect(dirtyState.repositories!.every((repo) => repo.uncommitted === 0)).toBe(true)

    // Removing with the stale clean inspection must fail with conflict and preserve extra files.
    await expect(
      worktrees.remove(wsReal, record, { branch: 'keep', expected: cleanState }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await exists(rootExtra)).toBe(true)
    expect(await exists(nestedExtra)).toBe(true)

    // Removing after explicitly confirming the updated dirty inspection succeeds.
    await worktrees.remove(wsReal, record, {
      branch: 'keep',
      expected: dirtyState,
      confirmed: true,
    })
    expect(await exists(record.path)).toBe(false)
    expect(await readFile(path.join(wsReal, 'shared.txt'), 'utf8')).toBe('source file\n')
  })

  it('excludes unmodified Windows shared copies in countContainerExtraFiles but flags new or edited files (#6008)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-win-extra-count-')))
    try {
      const ws = path.join(tmp, 'ws')
      const repoA = path.join(ws, 'repo-a')
      const container = path.join(tmp, 'container')
      const containerRepoA = path.join(container, 'repo-a')
      await mkdir(path.join(ws, '.agents', 'skills'), { recursive: true })
      await mkdir(path.join(ws, 'docs'), { recursive: true })
      await mkdir(repoA, { recursive: true })
      await mkdir(containerRepoA, { recursive: true })
      await writeFile(path.join(ws, 'README.md'), 'shared readme\n')
      await writeFile(path.join(ws, '.agents', 'skills', 'SKILL.md'), '# skill\n')
      await writeFile(path.join(ws, 'docs', 'guide.md'), '# guide\n')
      await writeFile(path.join(containerRepoA, 'dirty-in-repo.txt'), 'repo file\n')

      await sharePlainProjectEntries({
        sourceDir: ws,
        targetDir: container,
        repositoryRoots: [repoA],
        platform: PLATFORM,
        shareMode: 'win32',
      })

      expect(
        await countContainerExtraFiles({
          containerRoot: container,
          repositoryPaths: [containerRepoA],
          platform: PLATFORM,
          sharedRoot: { sourceDir: ws, targetDir: container },
          shareMode: 'win32',
        }),
      ).toBe(0)

      // Adding a container-only file and modifying a copied shared file are both counted.
      await writeFile(path.join(container, 'task-notes.md'), 'unique\n')
      await writeFile(path.join(container, 'README.md'), 'edited copy in container\n')
      expect(
        await countContainerExtraFiles({
          containerRoot: container,
          repositoryPaths: [containerRepoA],
          platform: PLATFORM,
          sharedRoot: { sourceDir: ws, targetDir: container },
          shareMode: 'win32',
        }),
      ).toBe(2)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('creates, inspects, renames, recreates, extends, and removes multi-repo worktrees for a superproject with git submodules (#6393)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-submod-wt-')))
    try {
      const originA = await initRepo(path.join(tmp, 'origin-a'), 'main')
      const originB = await initRepo(path.join(tmp, 'origin-b'), 'main')
      const superRepo = await initRepo(path.join(tmp, 'super'), 'main')

      git(superRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', originA, 'sub-a')
      git(superRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', originB, 'libs/sub-b')
      git(superRepo, 'commit', '-q', '-m', 'add submodules')
      // Ensure submodule.recurse=true does not collide with nested worktree creation.
      git(superRepo, 'config', 'submodule.recurse', 'true')

      const subA = await realpath(path.join(superRepo, 'sub-a'))
      const subB = await realpath(path.join(superRepo, 'libs', 'sub-b'))
      const wtRoot = path.join(tmp, 'worktrees')

      // 1. Create a multi-repo worktree covering superproject + both submodules.
      const record = await worktrees.create({
        projectPath: superRepo,
        projectRoot: superRepo,
        projectRepositories: [superRepo, subA, subB],
        root: wtRoot,
        base: 'main',
        template: 'kettu/{slug}',
        text: 'submodule workflow',
      })
      expect(record.repositories).toHaveLength(3)
      expect(await worktrees.isIntact!(record)).toBe(true)
      const [wtSuper, wtA, wtB] = record.repositories!
      expect(wtSuper!.repo).toBe(superRepo)
      expect(wtSuper!.path).toBe(record.path)
      expect(wtA!.repo).toBe(subA)
      expect(wtA!.path).toBe(path.join(record.path, 'sub-a'))
      expect(wtB!.repo).toBe(subB)
      expect(wtB!.path).toBe(path.join(record.path, 'libs', 'sub-b'))
      for (const entry of record.repositories!) {
        expect(git(entry.path, 'branch', '--show-current').trim()).toBe(record.branch)
      }

      // 2. Rename all 3 repositories atomically.
      const renamed = await worktrees.renameBranch({
        projectPath: superRepo,
        record,
        template: 'kettu/{slug}',
        slug: 'submod rename',
      })
      expect(renamed).toBe('kettu/submod-rename')
      record.branch = renamed!
      for (const entry of record.repositories!) {
        expect(git(entry.path, 'branch', '--show-current').trim()).toBe('kettu/submod-rename')
      }

      // 3. Inspect when clean reports 0 uncommitted across superproject and submodules.
      const cleanState = await worktrees.inspect(superRepo, record)
      expect(cleanState.uncommitted).toBe(0)
      expect(cleanState.merged).toBe(true)

      // 4. Dirty file inside sub-a is counted once (on sub-a, not duplicated on superproject),
      // and partial remove keeps both sub-a and its enclosing superproject while cleanly removing sub-b.
      const dirtyFile = path.join(wtA!.path, 'wip.txt')
      await writeFile(dirtyFile, 'work in progress\n')
      const dirtyState = await worktrees.inspect(superRepo, record)
      expect(dirtyState.uncommitted).toBe(1)
      expect(dirtyState.repositories!.find((r) => r.repo === superRepo)?.uncommitted).toBe(0)
      expect(dirtyState.repositories!.find((r) => r.repo === subA)?.uncommitted).toBe(1)
      expect(dirtyState.repositories!.find((r) => r.repo === subB)?.uncommitted).toBe(0)

      const partial = await worktrees.remove(superRepo, record, {
        branch: 'delete',
        expected: dirtyState,
        confirmed: true,
      })
      expect(partial.branchDeleted).toBe(false)
      expect(partial.kept?.map((k) => k.repo)).toEqual([subA, superRepo])
      expect(await exists(wtA!.path)).toBe(true)
      expect(await exists(wtSuper!.path)).toBe(true)
      // Empty mountpoint for removed sub-b is restored so superproject stays clean of `D libs/sub-b`.
      expect(git(wtSuper!.path, 'status', '--porcelain=v1', '--', 'libs/sub-b').trim()).toBe('')

      // 5. Runtime addRepository refuses a non-empty target directory, then succeeds once empty.
      const remainingTwo: WorktreeRecord = { ...record, repositories: [wtSuper!, wtA!] }
      const blockingFile = path.join(wtB!.path, 'blocking.txt')
      await writeFile(blockingFile, 'do not overwrite\n')
      await expect(
        worktrees.addRepository({
          projectRoot: superRepo,
          sessionCwd: superRepo,
          record: remainingTwo,
          repositoryPath: subB,
          base: 'main',
        }),
      ).rejects.toMatchObject({ code: 'conflict' })
      await rm(blockingFile)

      const readdedB = await worktrees.addRepository({
        projectRoot: superRepo,
        sessionCwd: superRepo,
        record: remainingTwo,
        repositoryPath: subB,
        base: 'main',
      })
      expect(readdedB.repo).toBe(subB)
      expect(readdedB.path).toBe(wtB!.path)
      expect(git(readdedB.path, 'branch', '--show-current').trim()).toBe(record.branch)

      // 6. Clean up dirty file, commit inside sub-a (unstaged in super), verify super still reports
      // uncommitted === 0 while staging `git add sub-a` in super IS counted as uncommitted === 1.
      await rm(dirtyFile)
      const fullRecord: WorktreeRecord = { ...record, repositories: [wtSuper!, wtA!, readdedB] }
      await commit(wtA!.path, 'feature.txt', 'submodule commit\n')
      const afterSubCommit = await worktrees.inspect(superRepo, fullRecord)
      expect(afterSubCommit.uncommitted).toBe(0)
      expect(afterSubCommit.repositories!.find((r) => r.repo === superRepo)?.uncommitted).toBe(0)
      expect(afterSubCommit.repositories!.find((r) => r.repo === subA)?.unpushed).toBe(1)

      git(wtSuper!.path, 'add', 'sub-a')
      const afterStagedPointer = await worktrees.inspect(superRepo, fullRecord)
      expect(afterStagedPointer.repositories!.find((r) => r.repo === superRepo)?.uncommitted).toBe(
        1,
      )
      git(wtSuper!.path, 'reset', 'HEAD', '--', 'sub-a')

      // 7. Remove with branch: 'keep', then recreate all 3 worktrees cleanly.
      const readyToRemove = await worktrees.inspect(superRepo, fullRecord)
      expect(readyToRemove.uncommitted).toBe(0)
      const keptBranches = await worktrees.remove(superRepo, fullRecord, {
        branch: 'keep',
        expected: readyToRemove,
        confirmed: true,
      })
      expect(keptBranches).toEqual({ branchDeleted: false })
      expect(await exists(fullRecord.path)).toBe(false)

      await worktrees.recreate(superRepo, fullRecord, {
        projectRoot: superRepo,
        projectRepositories: [superRepo, subA, subB],
      })
      expect(await worktrees.isIntact!(fullRecord)).toBe(true)
      expect(await exists(path.join(wtA!.path, 'feature.txt'))).toBe(true)

      // 8. Final full removal (discarding the unmerged branch) cleans container and all branches.
      const finalInspect = await worktrees.inspect(superRepo, fullRecord)
      expect(finalInspect.uncommitted).toBe(0)
      const removed = await worktrees.remove(superRepo, fullRecord, {
        branch: 'discard',
        expected: finalInspect,
        confirmed: true,
      })
      expect(removed).toMatchObject({ branchDeleted: true, saved: [{ repo: subA, count: 1 }] })
      expect(await exists(fullRecord.path)).toBe(false)
      expect(git(superRepo, 'branch', '--list', fullRecord.branch).trim()).toBe('')
      expect(git(subA, 'branch', '--list', fullRecord.branch).trim()).toBe('')
      expect(git(subB, 'branch', '--list', fullRecord.branch).trim()).toBe('')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('allows explicit deep sub-repositories (>= depth 3) inside ownerRoot across create and createDefault (#7852)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-deep-repo-7852-')))
    try {
      const ws = path.join(tmp, 'workspace')
      await mkdir(ws, { recursive: true })
      await writeFile(path.join(ws, 'README.md'), '# Workspace root\n')

      const shallowRepo = await initRepo(path.join(ws, 'shallow-repo'), 'main')
      const deep3 = await initRepo(path.join(ws, 'workspaces', 'domain', 'repo-c'), 'main')
      const deep4 = await initRepo(
        path.join(ws, 'workspaces', 'group-a', 'repos', 'repo-a'),
        'develop',
      )
      const wsReal = await realpath(ws)
      const wtRoot = path.join(tmp, 'wt-root')

      const manager = new WorktreeManager({
        git: worktrees,
        platform: PLATFORM,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
        }),
        root: () => wtRoot,
        // Simulate 2-level shallow discovery returning empty for the plain workspace.
        projectRepositories: async () => ({
          projectRoot: wsReal,
          repositories: [],
        }),
        env: async () => ({ ...process.env, ...ENV }),
        log: () => {},
      })

      // 1. Bot start_session path (createDefault) with empty shallow discovery and relative depth-4 repo.
      const botRecord = await manager.createDefault(wsReal, {
        text: 'deep relative task',
        repositories: ['workspaces/group-a/repos/repo-a', deep4],
      })
      expect(botRecord).not.toBeNull()
      expect(botRecord!.repositories).toHaveLength(1)
      expect(botRecord!.repositories![0]!.repo).toBe(deep4)
      expect(botRecord!.repositories![0]!.base).toBe('develop')
      expect(botRecord!.repositories![0]!.path).toBe(
        path.join(botRecord!.path, 'workspaces', 'group-a', 'repos', 'repo-a'),
      )
      expect(await worktrees.isIntact!(botRecord!)).toBe(true)
      expect(await readFile(path.join(botRecord!.path, 'README.md'), 'utf8')).toBe(
        '# Workspace root\n',
      )

      const botState = await worktrees.inspect(wsReal, botRecord!)
      expect(botState.exists).toBe(true)
      expect(botState.uncommitted).toBe(0)
      const botRemoved = await worktrees.remove(wsReal, botRecord!, {
        branch: 'delete',
        expected: botState,
      })
      expect(botRemoved).toEqual({ branchDeleted: true })
      expect(await exists(botRecord!.path)).toBe(false)

      // 2. Standard start_session path (base: 'HEAD') mixing a discovered shallow repo + depth-3 & depth-4 repos.
      const mixed = await worktrees.create({
        projectPath: wsReal,
        projectRoot: wsReal,
        projectRepositories: [shallowRepo],
        repositories: ['shallow-repo', 'workspaces/domain/repo-c', deep4],
        root: wtRoot,
        base: 'HEAD',
        template: 'kettu/{slug}',
        text: 'mixed shallow and deep',
      })
      expect(mixed.repositories?.map((entry) => entry.repo)).toEqual([shallowRepo, deep3, deep4])
      expect(await worktrees.isIntact!(mixed)).toBe(true)
      const mixedRemoved = await worktrees.remove(wsReal, mixed, {
        branch: 'delete',
        expected: await worktrees.inspect(wsReal, mixed),
      })
      expect(mixedRemoved).toEqual({ branchDeleted: true })

      // 3. Deep Git submodule (>= depth 3) inside a superproject at ownerRoot is also admitted.
      const originSub = await initRepo(path.join(tmp, 'origin-deep-sub'), 'main')
      const superRepo = await initRepo(path.join(tmp, 'super-deep'), 'main')
      git(
        superRepo,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        originSub,
        'workspaces/group-a/repos/sub-a',
      )
      git(superRepo, 'commit', '-q', '-m', 'add deep submodule')
      const deepSub = await realpath(
        path.join(superRepo, 'workspaces', 'group-a', 'repos', 'sub-a'),
      )

      const subRecord = await worktrees.create({
        projectPath: superRepo,
        projectRoot: superRepo,
        projectRepositories: [superRepo],
        repositories: ['workspaces/group-a/repos/sub-a'],
        root: wtRoot,
        base: 'HEAD',
        template: 'kettu/{slug}',
        text: 'deep submodule task',
      })
      expect(subRecord.repositories?.map((entry) => entry.repo)).toEqual([deepSub])
      expect(await worktrees.isIntact!(subRecord)).toBe(true)
      await worktrees.remove(superRepo, subRecord, {
        branch: 'delete',
        expected: await worktrees.inspect(superRepo, subRecord),
      })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('rejects escaping paths, symlinks, ignored repos, fake/external gitdirs, subdirs, linked worktrees, and unborn deep repos (#7852)', async () => {
    const tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-deep-guard-7852-')))
    try {
      const ws = path.join(tmp, 'workspace')
      const siblingPrefix = path.join(tmp, 'workspace-evil')
      await mkdir(ws, { recursive: true })
      await mkdir(siblingPrefix, { recursive: true })

      const outsideRepo = await initRepo(path.join(tmp, 'outside-repo'), 'main')
      const siblingRepo = await initRepo(
        path.join(siblingPrefix, 'workspaces', 'group-a', 'repos', 'evil'),
        'main',
      )
      const validDeep = await initRepo(
        path.join(ws, 'workspaces', 'group-a', 'repos', 'valid-repo'),
        'main',
      )
      const ignoredDeep = await initRepo(
        path.join(ws, 'workspaces', 'group-a', 'repos', 'ignored-repo'),
        'main',
      )
      const plainDir = path.join(ws, 'workspaces', 'group-a', 'repos', 'plain-dir')
      await mkdir(plainDir, { recursive: true })

      // Subdirectory inside a valid repo (plain and with a fake empty .git directory).
      const nestedSubdir = path.join(validDeep, 'src', 'nested')
      const fakeGitSubdir = path.join(validDeep, 'src', 'fake-git')
      await mkdir(nestedSubdir, { recursive: true })
      await mkdir(path.join(fakeGitSubdir, '.git'), { recursive: true })

      // Unborn deep repo (no commits).
      const unbornDeep = path.join(ws, 'workspaces', 'group-a', 'repos', 'unborn-repo')
      await mkdir(unbornDeep, { recursive: true })
      git(unbornDeep, 'init', '-q', '-b', 'main')

      // Linked worktree placed inside ownerRoot.
      const linkedWt = path.join(ws, 'workspaces', 'group-a', 'repos', 'linked-wt')
      git(validDeep, 'worktree', 'add', '-q', '-b', 'side-wt', linkedWt)

      // Malicious `.git` file pointing outside ownerRoot.
      const evilGitdirFileRepo = path.join(ws, 'workspaces', 'group-a', 'repos', 'evil-gitdir-file')
      await mkdir(evilGitdirFileRepo, { recursive: true })
      await writeFile(
        path.join(evilGitdirFileRepo, '.git'),
        `gitdir: ${path.join(outsideRepo, '.git')}\n`,
      )

      // Nested repo hidden inside another repo's `.git` metadata directory.
      const insideDotGitRepo = await initRepo(
        path.join(validDeep, '.git', 'hidden-nested-repo'),
        'main',
      )

      // Symlink escapes (direct repo symlink, intermediate parent symlink, and `.git` symlink).
      const linkOutsideRepo = path.join(ws, 'workspaces', 'group-a', 'repos', 'link-outside')
      const outsideParent = path.join(tmp, 'outside-parent')
      await initRepo(path.join(outsideParent, 'repos', 'target'), 'main')
      const linkOutsideParent = path.join(ws, 'workspaces', 'link-parent')
      const evilGitSymlinkRepo = path.join(ws, 'workspaces', 'group-a', 'repos', 'evil-git-link')
      await mkdir(evilGitSymlinkRepo, { recursive: true })
      if (PLATFORM !== 'win32') {
        await symlink(outsideRepo, linkOutsideRepo)
        await symlink(outsideParent, linkOutsideParent)
        await symlink(path.join(outsideRepo, '.git'), path.join(evilGitSymlinkRepo, '.git'))
      }

      const wsReal = await realpath(ws)
      const wtRoot = path.join(tmp, 'wt-root')
      const attempt = (
        repositories: string[],
        overrides: Partial<Parameters<WorktreeGit['create']>[0]> = {},
      ) =>
        worktrees.create({
          projectPath: wsReal,
          projectRoot: wsReal,
          projectRepositories: [],
          ignoreRepositories: ['workspaces/group-a/repos/ignored-repo'],
          repositories,
          root: wtRoot,
          base: 'HEAD',
          template: 'kettu/{slug}',
          text: 'guard test',
          ...overrides,
        })

      // Containment escapes: traversal, absolute external path, sibling-prefix path, and projectRepositories=undefined.
      await expect(attempt(['../outside-repo'])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt(['workspaces/../../../outside-repo'])).rejects.toMatchObject({
        code: 'invalid_params',
      })
      await expect(attempt([outsideRepo])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt([siblingRepo])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        attempt(['../outside-repo'], { projectRepositories: undefined }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        attempt([outsideRepo], { projectRepositories: undefined }),
      ).rejects.toMatchObject({ code: 'invalid_params' })

      // Ignored deep repository (both relative and absolute forms).
      await expect(attempt(['workspaces/group-a/repos/ignored-repo'])).rejects.toMatchObject({
        code: 'invalid_params',
      })
      await expect(attempt([ignoredDeep])).rejects.toMatchObject({ code: 'invalid_params' })

      // Non-Git directory, repo subdirectory, fake empty `.git` subdir, linked worktree, external gitdir, `.git` path.
      await expect(attempt(['workspaces/group-a/repos/plain-dir'])).rejects.toMatchObject({
        code: 'invalid_params',
      })
      await expect(attempt([nestedSubdir])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt([fakeGitSubdir])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt([linkedWt])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt([evilGitdirFileRepo])).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(attempt([insideDotGitRepo])).rejects.toMatchObject({ code: 'invalid_params' })

      if (PLATFORM !== 'win32') {
        await expect(attempt(['workspaces/group-a/repos/link-outside'])).rejects.toMatchObject({
          code: 'invalid_params',
        })
        await expect(attempt(['workspaces/link-parent/repos/target'])).rejects.toMatchObject({
          code: 'invalid_params',
        })
        await expect(attempt([evilGitSymlinkRepo])).rejects.toMatchObject({
          code: 'invalid_params',
        })
      }

      // Unborn deep repository reports repoUnborn (has no commits yet).
      await expect(attempt(['workspaces/group-a/repos/unborn-repo'])).rejects.toMatchObject({
        code: 'invalid_params',
      })
      await expect(attempt(['workspaces/group-a/repos/unborn-repo'])).rejects.toThrow(
        /no commits|commit|unborn|提交/i,
      )

      // Unregistered extra folder (projectRepositories: undefined) still allows valid deep repo inside ownerRoot.
      const extraAllowed = await attempt(['workspaces/group-a/repos/valid-repo'], {
        projectRepositories: undefined,
      })
      expect(extraAllowed.repositories?.map((entry) => entry.repo)).toEqual([validDeep])
      await worktrees.remove(wsReal, extraAllowed, {
        branch: 'delete',
        expected: await worktrees.inspect(wsReal, extraAllowed),
      })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('validates target worktree repository requirements upfront across >8-repo, configured defaults, deep repos, and ambiguous basenames (#7726)', () => {
    const repos64 = Array.from({ length: 64 }, (_, i) => `repo-${String(i + 1).padStart(2, '0')}`)
    const baseMessage = 'Select which repositories to include in this worktree'

    // 1. >8 repos with explicit_required rejects when repositories is omitted.
    const tooMany = validateTargetWorktreeRepositories({
      project: {
        path: '/srv/mono',
        name: 'mono',
        multiRepo: true,
        repositories: repos64,
        defaultWorktreeRepositories: 'explicit_required',
      },
      platform: 'linux',
      baseMessage,
    })
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.message).toContain(
        '64 Git repositories found, exceeding the default limit of 8',
      )
      expect(tooMany.message).toContain('repo-01')
      expect(tooMany.message).toContain('start_session')
    }

    // 2. Passing explicit repositories (including deep sub-repos beyond shallow discovery) succeeds.
    expect(
      validateTargetWorktreeRepositories({
        project: {
          path: '/srv/mono',
          name: 'mono',
          multiRepo: true,
          repositories: repos64,
          defaultWorktreeRepositories: 'explicit_required',
        },
        platform: 'linux',
        requested: ['repo-01', 'packages/deep/level3/service'],
        baseMessage,
      }),
    ).toEqual({ ok: true })

    // 3. Configured project default ('all' or explicit list) allows omitting repositories.
    expect(
      validateTargetWorktreeRepositories({
        project: {
          path: '/srv/mono',
          name: 'mono',
          multiRepo: true,
          repositories: repos64,
          defaultWorktreeRepositories: 'all',
        },
        platform: 'linux',
        baseMessage,
      }),
    ).toEqual({ ok: true })
    expect(
      validateTargetWorktreeRepositories({
        project: {
          path: '/srv/mono',
          name: 'mono',
          multiRepo: true,
          repositories: repos64,
          defaultWorktreeRepositories: ['repo-01'],
        },
        platform: 'linux',
        baseMessage,
      }),
    ).toEqual({ ok: true })

    // 4. <=8 repos with explicitly empty configured defaults (explicit_required) fails cleanly without claiming >8.
    const emptyDefault = validateTargetWorktreeRepositories({
      project: {
        path: '/srv/small',
        name: 'small',
        multiRepo: true,
        repositories: ['api', 'web'],
        defaultWorktreeRepositories: 'explicit_required',
      },
      platform: 'linux',
      baseMessage,
    })
    expect(emptyDefault.ok).toBe(false)
    if (!emptyDefault.ok) {
      expect(emptyDefault.message).toContain('no default worktree repositories are configured')
      expect(emptyDefault.message).not.toContain('exceeding the default limit')
      expect(emptyDefault.message).toContain('api, web')
    }

    // 5. Ambiguous bare basename rejects upfront, while exact top-level match is not ambiguous.
    const ambiguous = validateTargetWorktreeRepositories({
      project: {
        path: '/srv/dup',
        name: 'dup',
        multiRepo: true,
        repositories: ['apps/api', 'services/api', 'web'],
        defaultWorktreeRepositories: 'all',
      },
      platform: 'linux',
      requested: ['api'],
      baseMessage,
    })
    expect(ambiguous.ok).toBe(false)
    if (!ambiguous.ok) {
      expect(ambiguous.message).toContain('matches multiple repositories')
      expect(ambiguous.message).toContain('apps/api, services/api')
    }

    expect(
      validateTargetWorktreeRepositories({
        project: {
          path: '/srv/dup',
          name: 'dup',
          multiRepo: true,
          repositories: ['api', 'services/api', 'web'],
          defaultWorktreeRepositories: 'all',
        },
        platform: 'linux',
        requested: ['api'],
        baseMessage,
      }),
    ).toEqual({ ok: true })
  })
})
