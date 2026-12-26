import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit, parseDotGitPointer, resolveGitPath, verifyWorktreeDotGit } from './git'
import { WorktreeManager } from './manager'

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

async function commit(cwd: string, file: string, text: string): Promise<void> {
  await writeFile(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `edit ${file}`)
}

async function isThere(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  )
}

describe('createWorktreeGit', () => {
  const exec = createExec(() => ({ ...process.env, ...ENV })).exec
  let dir: string
  let project: string
  let worktrees: WorktreeGit
  const base = { root: null, base: 'main', template: 'kettu/{slug}' }

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-worktrees-')))
    project = path.join(dir, 'project')
    await mkdir(project)
    git(project, 'init', '-q', '-b', 'main')
    await commit(project, 'a.txt', 'a\n')
    git(dir, 'init', '-q', '--bare', 'origin.git')
    git(project, 'remote', 'add', 'origin', path.join(dir, 'origin.git'))
    git(project, 'push', '-q', '-u', 'origin', 'main')
    git(project, 'remote', 'set-head', 'origin', 'main')
    git(project, 'push', '-q', 'origin', 'main:refs/heads/kettu/taken-remote')
    git(project, 'fetch', '-q', 'origin')
    worktrees = createWorktreeGit({
      exec,
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      random: () => 'abcdef0123',
    })
  })

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const create = (text: string, extra: Partial<Parameters<WorktreeGit['create']>[0]> = {}) =>
    worktrees.create({ projectPath: project, text, ...base, ...extra })

  it('creates branches and folders, moving past taken names', async () => {
    const first = await create('Fix the login button')
    expect(first.branch).toBe('kettu/fix-the-login-button')
    expect(path.dirname(first.path)).toBe(path.join(dir, 'project-worktrees'))
    expect(first.baseOid).toBe(git(project, 'rev-parse', 'main').trim())
    expect(git(first.path, 'branch', '--show-current').trim()).toBe(first.branch)

    const second = await create('Fix the login button', {
      takenByPullRequest: (name) => name === 'kettu/fix-the-login-button-2',
    })
    expect(second.branch).toBe('kettu/fix-the-login-button-3')
    expect((await create('taken remote')).branch).toBe('kettu/taken-remote-2')
    expect((await create('修复登录')).branch).toBe('kettu/session-abcdef')
    expect((await create('D:\\workspace\\sample-repo')).branch).toBe('kettu/session-abcdef-2')
    expect((await create('/Users/dev/sample-repo')).branch).toBe('kettu/session-abcdef-3')
    expect((await create('Fix db-gov timeout')).branch).toBe('kettu/fix-db-gov-timeout')
    expect((await create('x', { branch: 'mine/feature' })).branch).toBe('mine/feature')
  })

  it('rejects bad names and bases', async () => {
    await expect(create('x', { base: 'nope' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { base: '--all' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { branch: '-f' })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(create('x', { template: '{who}' })).rejects.toMatchObject({
      code: 'invalid_params',
    })
  })

  it('inspects and removes a clean worktree with its branch', async () => {
    const record = await create('clean one')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: true, branchExists: true, uncommitted: 0, unpushed: 0 })
    expect(state.merged).toBe(true)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: state })).toEqual({
      branchDeleted: true,
    })
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
  })

  it('removes changed files only as they were shown, and never a locked worktree', async () => {
    const record = await create('dirty one')
    const clean = await worktrees.inspect(project, record)
    await writeFile(path.join(record.path, 'new.txt'), 'x')
    await writeFile(path.join(record.path, 'a.txt'), 'changed')
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: clean }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(record.path, 'new.txt'))).toBe(true)
    const dirty = await worktrees.inspect(project, record)
    expect(dirty.uncommitted).toBe(2)
    git(project, 'worktree', 'lock', record.path)
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: dirty, confirmed: true }),
    ).rejects.toMatchObject({ code: 'git_error' })
    expect(await isThere(path.join(record.path, 'new.txt'))).toBe(true)
    git(project, 'worktree', 'unlock', record.path)
    expect(
      await worktrees.remove(project, record, { branch: 'keep', expected: dirty, confirmed: true }),
    ).toEqual({
      branchDeleted: false,
    })
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'branch', '--list', record.branch)).not.toBe('')
  })

  it('counts unpushed commits and keeps an unmerged branch', async () => {
    const record = await create('unpushed one')
    await commit(record.path, 'b.txt', 'b\n')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ unpushed: 1, merged: false, uncommitted: 0 })
    git(record.path, 'push', '-q', 'origin', `${record.branch}:refs/heads/${record.branch}`)
    const pushed = await worktrees.inspect(project, record)
    expect(pushed.unpushed).toBe(0)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: pushed })).toEqual(
      { branchDeleted: false },
    )
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'rev-parse', `refs/heads/${record.branch}`).trim()).toBe(pushed.head)

    await worktrees.recreate(project, record)
    expect(git(record.path, 'branch', '--show-current').trim()).toBe(record.branch)
    expect(await isThere(path.join(record.path, 'b.txt'))).toBe(true)
  })

  it('discards an unmerged branch with its worktree, only while it is where it was shown', async () => {
    const record = await create('thrown away')
    await commit(record.path, 'd.txt', 'd\n')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ merged: false, unpushed: 1 })
    expect(
      await worktrees.remove(project, record, {
        branch: 'discard',
        expected: state,
        confirmed: true,
      }),
    ).toMatchObject({ branchDeleted: true, saved: [{ count: 1 }] })
    expect(await isThere(record.path)).toBe(false)
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
  })

  it('deletes a squash-merged branch', async () => {
    const record = await create('squashed one')
    await commit(record.path, 'c.txt', 'c\n')
    expect((await worktrees.inspect(project, record)).merged).toBe(false)
    git(project, 'merge', '--squash', '-q', record.branch)
    git(project, 'commit', '-q', '-m', 'squash')
    const state = await worktrees.inspect(project, record)
    expect(state.merged).toBe(true)
    // The squash made a new commit; the branch's own one is still on no remote.
    expect(state.unpushed).toBe(1)
    expect(await worktrees.remove(project, record, { branch: 'delete', expected: state })).toEqual({
      branchDeleted: true,
    })
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
  })

  it('detects a cherry-picked branch as merged even after main modifies overlapping lines (#5613)', async () => {
    const record = await create('cherry-picked one')
    await commit(record.path, 'a.txt', 'from-branch\n')
    const branchCommit = git(record.path, 'rev-parse', 'HEAD').trim()
    expect((await worktrees.inspect(project, record)).merged).toBe(false)

    // Cherry-pick onto main, then advance main with an overlapping edit so merge-tree conflicts.
    git(project, 'cherry-pick', branchCommit)
    await commit(project, 'a.txt', 'from-branch-then-main\n')

    const mergedState = await worktrees.inspect(project, record)
    expect(mergedState.merged).toBe(true)

    // A branch with an additional un-cherry-picked commit must still be reported unmerged.
    await commit(record.path, 'extra.txt', 'not-picked\n')
    const unmergedState = await worktrees.inspect(project, record)
    expect(unmergedState.merged).toBe(false)
  })

  it('does not mark a branch merged when cherry-picked commits sit beside a merge commit with unique changes (#5738)', async () => {
    const record = await create('merge-with-unique-fix')
    await commit(record.path, 'topic.txt', 'topic\n')
    const topicCommit = git(record.path, 'rev-parse', 'HEAD').trim()

    await commit(project, 'upstream.txt', 'upstream\n')
    git(record.path, 'merge', '--no-ff', '--no-commit', 'main')
    await writeFile(path.join(record.path, 'fix.txt'), 'unique merge fix\n')
    git(record.path, 'add', 'fix.txt')
    git(record.path, 'commit', '-q', '-m', 'merge main with unique fix')

    // Cherry-pick only the non-merge commit onto main; fix.txt exists only on the branch merge commit.
    git(project, 'cherry-pick', topicCommit)
    expect(await isThere(path.join(project, 'fix.txt'))).toBe(false)

    const unmerged = await worktrees.inspect(project, record)
    expect(unmerged.merged).toBe(false)
    expect(unmerged.uncommitted).toBe(0)

    // Cleanup with branch: 'delete' must preserve the branch ref while unique merge changes remain unmerged.
    expect(
      await worktrees.remove(project, record, {
        branch: 'delete',
        expected: unmerged,
        confirmed: true,
      }),
    ).toEqual({ branchDeleted: false })
    expect(git(project, 'branch', '--list', record.branch).trim()).not.toBe('')
    expect(await isThere(path.join(project, 'fix.txt'))).toBe(false)

    // Once main actually incorporates the branch's merge changes, inspect reports merged: true.
    git(project, 'merge', '--squash', '-q', record.branch)
    git(project, 'commit', '-q', '-m', 'squash merge including fix')
    expect(await isThere(path.join(project, 'fix.txt'))).toBe(true)
    expect((await worktrees.inspect(project, record)).merged).toBe(true)
  })

  describe('remembering merge checks', () => {
    let calls: string[][]
    let fail: string | null
    let counted: WorktreeGit

    beforeEach(() => {
      calls = []
      fail = null
      counted = createWorktreeGit({
        exec: async (file, args, options) => {
          calls.push([...args])
          if (args[0] === fail) {
            return { code: null, stdout: '', stderr: '', failure: 'timeout', message: 'timed out' }
          }
          return exec(file, args, options)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      })
    })

    const expensive = (): string[] =>
      calls
        .filter(([command]) => command === 'merge-tree' || command === 'cherry')
        .map((args) => args.join(' '))

    it('computes a pair of commits once, and again after a new commit', async () => {
      const record = await create('checked once')
      await commit(record.path, 'once.txt', 'once\n')
      // Two inspections at the same time share the checks as well.
      const [first, second] = await Promise.all([
        counted.inspect(project, record),
        counted.inspect(project, record),
      ])
      expect(first.merged).toBe(false)
      expect(second.merged).toBe(false)
      const pass = expensive()
      expect(pass.some((call) => call.startsWith('merge-tree'))).toBe(true)
      expect(pass.some((call) => call.startsWith('cherry'))).toBe(true)
      expect(new Set(pass).size).toBe(pass.length)

      expect((await counted.inspect(project, record)).merged).toBe(false)
      expect(expensive()).toEqual(pass)

      await commit(record.path, 'once.txt', 'twice\n')
      const head = git(record.path, 'rev-parse', 'HEAD').trim()
      expect((await counted.inspect(project, record)).merged).toBe(false)
      const added = expensive().slice(pass.length)
      expect(added.length).toBeGreaterThan(0)
      expect(added.every((call) => call.endsWith(head))).toBe(true)
    })

    it('recognizes a squash merge after remembering the branch as unmerged', async () => {
      const record = await create('squashed later')
      await commit(record.path, 'later.txt', 'later\n')
      expect((await counted.inspect(project, record)).merged).toBe(false)
      git(project, 'merge', '--squash', '-q', record.branch)
      git(project, 'commit', '-q', '-m', 'squash later')
      expect((await counted.inspect(project, record)).merged).toBe(true)
      const pass = expensive()
      expect((await counted.inspect(project, record)).merged).toBe(true)
      expect(expensive()).toEqual(pass)
    })

    it.each(['merge-tree', 'cherry'])('does not remember a %s that failed to run', async (name) => {
      const record = await create(`failed ${name}`)
      await commit(record.path, 'a.txt', `from ${name}\n`)
      const picked = git(record.path, 'rev-parse', 'HEAD').trim()
      // On the same parent the pick could be the very same commit, an ancestor.
      await commit(project, `beside-${name}.txt`, 'beside\n')
      git(project, 'cherry-pick', picked)
      if (name === 'cherry') await commit(project, 'a.txt', 'changed after the pick\n')
      fail = name
      const ran = (): number => calls.filter(([command]) => command === name).length
      await counted.inspect(project, record)
      const failed = ran()
      expect(failed).toBeGreaterThan(0)
      fail = null
      expect((await counted.inspect(project, record)).merged).toBe(true)
      expect(ran()).toBeGreaterThan(failed)
    })

    it('asks every target for the ancestor before any expensive check', async () => {
      const record = await create('ancestor first')
      await commit(record.path, 'ancestor.txt', 'ancestor\n')
      // Merged on the remote only: the local base, looked at first, is behind.
      git(project, 'push', '-q', 'origin', `${record.branch}:refs/heads/ahead`)
      const before = git(project, 'rev-parse', 'refs/remotes/origin/main').trim()
      git(project, 'update-ref', 'refs/remotes/origin/main', record.branch)
      try {
        expect((await counted.inspect(project, record)).merged).toBe(true)
        expect(expensive()).toEqual([])
      } finally {
        git(project, 'update-ref', 'refs/remotes/origin/main', before)
      }
    })
  })

  it('handles a folder deleted outside Kettu and a branch that is gone', async () => {
    const record: WorktreeRecord = await create('gone one')
    await rm(record.path, { recursive: true, force: true })
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: false, branchExists: true, uncommitted: 0 })
    expect(await worktrees.remove(project, record, { branch: 'keep', expected: state })).toEqual({
      branchDeleted: false,
    })
    git(project, 'branch', '-q', '-D', record.branch)
    await expect(worktrees.recreate(project, record)).rejects.toMatchObject({ code: 'not_found' })
  })

  describe('renaming a new branch', () => {
    const rename = (
      record: WorktreeRecord,
      slug: string,
      extra: Partial<Parameters<WorktreeGit['renameBranch']>[0]> = {},
    ) =>
      worktrees.renameBranch({
        projectPath: project,
        record,
        template: 'kettu/{slug}',
        slug,
        ...extra,
      })
    const current = (record: WorktreeRecord): string =>
      git(record.path, 'branch', '--show-current').trim()

    it('renames it with its worktree, keeping the folder', async () => {
      const record = await create('修复订阅里其他时区文章的日期')
      expect(record.branch).toMatch(/^kettu\/session-abcdef/)
      expect(await rename(record, 'Fix RSS feed timezones')).toBe('kettu/fix-rss-feed-timezones')
      expect(current(record)).toBe('kettu/fix-rss-feed-timezones')
      expect(git(project, 'branch', '--list', record.branch)).toBe('')
      expect(await isThere(record.path)).toBe(true)
      expect(git(project, 'worktree', 'list', '--porcelain')).toContain(
        'branch refs/heads/kettu/fix-rss-feed-timezones',
      )
    })

    it("fills the project's template", async () => {
      const record = await create('template one')
      const name = await rename(record, 'templated name', {
        template: '{type}/{issue}-{slug}',
        type: 'fix',
        issue: '12',
      })
      expect(name).toBe('fix/12-templated-name')
      expect(current(record)).toBe(name)
    })

    it('keeps only a slug of what the model wrote', async () => {
      const record = await create('hostile one')
      expect(await rename(record, '--force ../HEAD@{1} refs/heads/main')).toBe(
        'kettu/force-head-1-refs-heads-main',
      )
      expect(current(record)).toBe('kettu/force-head-1-refs-heads-main')
      const other = await create('nothing usable')
      for (const slug of ['', '修复登录', '---']) {
        expect(await rename(other, slug)).toBeNull()
        expect(current(other)).toBe(other.branch)
      }
    })

    it('moves past names taken locally, on a remote or by a pull request', async () => {
      git(project, 'branch', 'kettu/taken-local', 'main')
      const local = await create('local one')
      expect(await rename(local, 'taken local')).toBe('kettu/taken-local-2')
      git(project, 'push', '-q', 'origin', 'main:refs/heads/kettu/remote-only')
      git(project, 'fetch', '-q', 'origin')
      const remote = await create('remote one')
      expect(await rename(remote, 'remote only')).toBe('kettu/remote-only-2')
      const proposed = await create('proposed one')
      expect(
        await rename(proposed, 'proposed name', {
          takenByPullRequest: (name) => name === 'kettu/proposed-name',
        }),
      ).toBe('kettu/proposed-name-2')
    })

    it('keeps a name the model repeats, with or without a suffix', async () => {
      const record = await create('Repeat me')
      expect(await rename(record, 'repeat me')).toBeNull()
      const second = await create('Repeat me')
      expect(second.branch).toBe('kettu/repeat-me-2')
      expect(await rename(second, 'repeat me')).toBeNull()
      expect(current(second)).toBe('kettu/repeat-me-2')
    })

    it('never touches a branch that moved, was pushed or is proposed', async () => {
      const moved = await create('moved one')
      await commit(moved.path, 'moved.txt', 'x\n')
      expect(await rename(moved, 'new name')).toBeNull()
      expect(current(moved)).toBe(moved.branch)

      const upstream = await create('upstream one')
      git(upstream.path, 'push', '-q', '-u', 'origin', upstream.branch)
      git(project, 'update-ref', '-d', `refs/remotes/origin/${upstream.branch}`)
      expect(await rename(upstream, 'new name')).toBeNull()
      expect(current(upstream)).toBe(upstream.branch)

      const pushed = await create('pushed one')
      git(pushed.path, 'push', '-q', 'origin', pushed.branch)
      expect(await rename(pushed, 'new name')).toBeNull()
      expect(current(pushed)).toBe(pushed.branch)

      const proposed = await create('pull request one')
      expect(
        await rename(proposed, 'new name', {
          takenByPullRequest: (name) => name === proposed.branch,
        }),
      ).toBeNull()
      expect(current(proposed)).toBe(proposed.branch)

      expect(git(project, 'branch', '--list', 'kettu/new-name*')).toBe('')
    })

    it('never touches a branch its worktree left', async () => {
      const record = await create('switched one')
      git(record.path, 'switch', '-q', '-c', 'kettu/elsewhere')
      expect(await rename(record, 'new name')).toBeNull()
      expect(git(project, 'branch', '--list', record.branch)).not.toBe('')
      expect(current(record)).toBe('kettu/elsewhere')
    })
  })

  it('puts worktrees under the given root', async () => {
    const root = path.join(dir, 'chosen', 'root')
    const record = await create('rooted one', { root })
    expect(path.dirname(record.path)).toBe(root)
  })

  it.skipIf(PLATFORM === 'win32' || process.getuid?.() === 0)(
    'falls back to the home folder beside a read-only parent',
    async () => {
      const locked = path.join(dir, 'locked')
      await mkdir(path.join(locked, 'inner'), { recursive: true })
      await chmod(locked, 0o555)
      try {
        const root = await worktrees.rootFor(path.join(locked, 'inner'), null)
        expect(root).toMatch(
          new RegExp(`^${path.join(dir, 'home', '.kettu', 'worktrees', 'inner-')}[0-9a-f]{8}$`),
        )
      } finally {
        await chmod(locked, 0o755)
      }
    },
  )

  describe('default branch resolution and WorktreeManager.createDefault (#3902, #7492)', () => {
    it('follows checked-out branch on create while defaultBase resolves origin/HEAD default branch, falling back cleanly on detached HEAD', async () => {
      const repoDir = path.join(dir, 'default-branch-dev')
      const remoteDir = path.join(dir, 'default-branch-dev-origin.git')
      const peerDir = path.join(dir, 'default-branch-dev-peer')
      await mkdir(repoDir, { recursive: true })
      git(repoDir, 'init', '-q', '-b', 'dev')
      await commit(repoDir, 'base.txt', 'v1\n')
      const devV1 = git(repoDir, 'rev-parse', 'dev').trim()

      git(dir, 'init', '-q', '--bare', remoteDir)
      git(repoDir, 'remote', 'add', 'origin', remoteDir)
      git(repoDir, 'push', '-q', '-u', 'origin', 'dev')
      git(repoDir, 'remote', 'set-head', 'origin', 'dev')

      // Switch checkout to a feature branch with its own commit so HEAD != dev.
      git(repoDir, 'switch', '-q', '-c', 'feat/user-wip')
      await commit(repoDir, 'wip.txt', 'wip\n')
      const wipOid = git(repoDir, 'rev-parse', 'HEAD').trim()
      expect(wipOid).not.toBe(devV1)

      // 1. defaultBase resolves origin/HEAD ('dev'), while create without base follows checked-out branch ('feat/user-wip').
      expect(await worktrees.defaultBase(repoDir)).toBe('dev')
      const fromCheckedOut = await worktrees.create({
        projectPath: repoDir,
        root: null,
        template: 'kettu/{slug}',
        text: 'from checked out branch',
      })
      expect(fromCheckedOut.base).toBe('feat/user-wip')
      expect(fromCheckedOut.baseOid).toBe(wipOid)
      expect(git(fromCheckedOut.path, 'rev-parse', 'HEAD').trim()).toBe(wipOid)

      // 2. When HEAD is detached, create without base falls back cleanly to default branch.
      git(repoDir, 'checkout', '-q', '--detach', wipOid)
      const fromDetached = await worktrees.create({
        projectPath: repoDir,
        root: null,
        template: 'kettu/{slug}',
        text: 'from detached fallback',
      })
      expect(fromDetached.base).toBe('dev')
      expect(fromDetached.baseOid).toBe(devV1)
      expect(git(fromDetached.path, 'rev-parse', 'HEAD').trim()).toBe(devV1)

      // 3. Remote origin/dev moves ahead while local dev stays stale: detached fallback picks origin/dev.
      git(dir, 'clone', '-q', '-b', 'dev', remoteDir, peerDir)
      await commit(peerDir, 'base.txt', 'v2-from-remote\n')
      git(peerDir, 'push', '-q', 'origin', 'dev')
      git(repoDir, 'fetch', '-q', 'origin')
      const originDevV2 = git(repoDir, 'rev-parse', 'refs/remotes/origin/dev').trim()
      expect(originDevV2).not.toBe(devV1)

      expect(await worktrees.defaultBase(repoDir)).toBe('origin/dev')
      const fromRemote = await worktrees.create({
        projectPath: repoDir,
        root: null,
        template: 'kettu/{slug}',
        text: 'from remote dev',
      })
      expect(fromRemote.base).toBe('origin/dev')
      expect(fromRemote.baseOid).toBe(originDevV2)
      expect(git(fromRemote.path, 'rev-parse', 'HEAD').trim()).toBe(originDevV2)

      // 4. Local dev advances ahead of origin/dev (unpushed commit): defaultBase and detached fallback pick local dev.
      git(repoDir, 'switch', '-q', 'dev')
      git(repoDir, 'merge', '-q', '--ff-only', 'origin/dev')
      await commit(repoDir, 'local.txt', 'v3-local\n')
      const localDevV3 = git(repoDir, 'rev-parse', 'dev').trim()
      git(repoDir, 'checkout', '-q', '--detach', wipOid)

      expect(await worktrees.defaultBase(repoDir)).toBe('dev')
      const fromAheadLocal = await worktrees.create({
        projectPath: repoDir,
        root: null,
        template: 'kettu/{slug}',
        text: 'from ahead local dev',
      })
      expect(fromAheadLocal.base).toBe('dev')
      expect(fromAheadLocal.baseOid).toBe(localDevV3)
    })

    it('falls back to main, master, sole remote HEAD, or current branch, and returns null outside committed repos', async () => {
      // Local-only repo with main while checked out to dev branch: defaultBase stays main, create follows dev.
      const localMain = path.join(dir, 'local-main-only')
      await mkdir(localMain, { recursive: true })
      git(localMain, 'init', '-q', '-b', 'main')
      await commit(localMain, 'a.txt', 'main\n')
      const mainOid = git(localMain, 'rev-parse', 'main').trim()
      git(localMain, 'switch', '-q', '-c', 'dev')
      await commit(localMain, 'b.txt', 'dev\n')
      const devOid = git(localMain, 'rev-parse', 'dev').trim()
      expect(await worktrees.defaultBase(localMain)).toBe('main')
      const devWt = await worktrees.create({
        projectPath: localMain,
        root: null,
        template: 'kettu/{slug}',
        text: 'local dev wt',
      })
      expect(devWt.base).toBe('dev')
      expect(devWt.baseOid).toBe(devOid)
      // Detached HEAD falls back to main.
      git(localMain, 'checkout', '-q', '--detach', devOid)
      const mainWt = await worktrees.create({
        projectPath: localMain,
        root: null,
        template: 'kettu/{slug}',
        text: 'local main detached wt',
      })
      expect(mainWt.base).toBe('main')
      expect(mainWt.baseOid).toBe(mainOid)

      // Local-only repo with master while checked out to feature branch.
      const localMaster = path.join(dir, 'local-master-only')
      await mkdir(localMaster, { recursive: true })
      git(localMaster, 'init', '-q', '-b', 'master')
      await commit(localMaster, 'a.txt', 'master\n')
      git(localMaster, 'switch', '-q', '-c', 'feat/branch')
      await commit(localMaster, 'b.txt', 'feat\n')
      expect(await worktrees.defaultBase(localMaster)).toBe('master')

      // Sole non-origin remote with upstream/HEAD -> upstream/trunk.
      const soleRemote = path.join(dir, 'sole-remote-repo')
      const upstreamBare = path.join(dir, 'sole-remote-upstream.git')
      await mkdir(soleRemote, { recursive: true })
      git(soleRemote, 'init', '-q', '-b', 'trunk')
      await commit(soleRemote, 'a.txt', 'trunk\n')
      git(dir, 'init', '-q', '--bare', upstreamBare)
      git(soleRemote, 'remote', 'add', 'upstream', upstreamBare)
      git(soleRemote, 'push', '-q', '-u', 'upstream', 'trunk')
      git(soleRemote, 'remote', 'set-head', 'upstream', 'trunk')
      git(soleRemote, 'switch', '-q', '-c', 'feat/wip')
      await commit(soleRemote, 'b.txt', 'wip\n')
      expect(await worktrees.defaultBase(soleRemote)).toBe('trunk')

      // Local-only repo with a custom sole branch (no main/master).
      const customOnly = path.join(dir, 'custom-branch-only')
      await mkdir(customOnly, { recursive: true })
      git(customOnly, 'init', '-q', '-b', 'develop')
      await commit(customOnly, 'a.txt', 'dev\n')
      expect(await worktrees.defaultBase(customOnly)).toBe('develop')

      // Unborn repository (no commits) and plain non-Git directory both return null.
      const unborn = path.join(dir, 'unborn-repo')
      await mkdir(unborn, { recursive: true })
      git(unborn, 'init', '-q', '-b', 'main')
      expect(await worktrees.defaultBase(unborn)).toBeNull()

      const plain = path.join(dir, 'plain-dir')
      await mkdir(plain, { recursive: true })
      expect(await worktrees.defaultBase(plain)).toBeNull()
    })

    it('WorktreeManager.createDefault returns null for plain/unborn folders, follows checked-out branch per repo, supports explicit base, and falls back on detached HEAD', async () => {
      const plain = path.join(dir, 'mgr-plain')
      const unborn = path.join(dir, 'mgr-unborn')
      const ws = path.join(dir, 'mgr-multi')
      const repoA = path.join(ws, 'api')
      const repoB = path.join(ws, 'web')
      await mkdir(plain, { recursive: true })
      await mkdir(unborn, { recursive: true })
      await mkdir(repoA, { recursive: true })
      await mkdir(repoB, { recursive: true })
      git(unborn, 'init', '-q', '-b', 'main')

      git(repoA, 'init', '-q', '-b', 'main')
      await commit(repoA, 'a.txt', 'main\n')
      const mainOidA = git(repoA, 'rev-parse', 'main').trim()
      git(repoA, 'switch', '-q', '-c', 'dev')
      await commit(repoA, 'dev-a.txt', 'dev\n')
      const devOidA = git(repoA, 'rev-parse', 'dev').trim()

      git(repoB, 'init', '-q', '-b', 'main')
      await commit(repoB, 'b.txt', 'main\n')
      const mainOidB = git(repoB, 'rev-parse', 'main').trim()
      const bareB = path.join(dir, 'mgr-multi-web.git')
      git(dir, 'init', '-q', '--bare', bareB)
      git(repoB, 'remote', 'add', 'origin', bareB)
      git(repoB, 'push', '-q', '-u', 'origin', 'main')
      git(repoB, 'remote', 'set-head', 'origin', 'main')
      git(repoB, 'switch', '-q', '-c', 'release/v2')
      await commit(repoB, 'rel-b.txt', 'rel\n')
      const relOidB = git(repoB, 'rev-parse', 'release/v2').trim()
      // Detach HEAD on repoB so it must fall back to repoB's default branch (`main`).
      git(repoB, 'checkout', '-q', '--detach', relOidB)

      const wsReal = await realpath(ws)
      const repoAReal = await realpath(repoA)
      const repoBReal = await realpath(repoB)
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
        projectRepositories: async (target) => {
          if (target === plain) return { projectRoot: plain, repositories: [] }
          if (target === unborn) return { projectRoot: unborn, repositories: [unborn] }
          if (target === wsReal) {
            return { projectRoot: wsReal, repositories: [repoAReal, repoBReal] }
          }
          return null
        },
        env: async () => ({ ...process.env, ...ENV }),
        log: () => {},
      })

      expect(await manager.createDefault(plain, { text: 'plain' })).toBeNull()
      expect(await manager.createDefault(unborn, { text: 'unborn' })).toBeNull()

      // Default: repoA follows checked-out `dev`, repoB (detached HEAD) falls back to `main`.
      const multi = await manager.createDefault(wsReal, { text: 'bot multi fix' })
      expect(multi).not.toBeNull()
      expect(multi!.repositories).toHaveLength(2)
      const entryA = multi!.repositories!.find((r) => r.repo === repoAReal)
      const entryB = multi!.repositories!.find((r) => r.repo === repoBReal)
      expect(entryA?.base).toBe('dev')
      expect(entryA?.baseOid).toBe(devOidA)
      expect(entryB?.base).toBe('main')
      expect(entryB?.baseOid).toBe(mainOidB)

      // Explicit base overrides checked-out branch (`main` on repoA, `release/v2` on repoB).
      const explicitMain = await manager.createDefault(wsReal, {
        text: 'explicit main override',
        base: 'main',
        repositories: [repoAReal],
      })
      expect(explicitMain?.repositories?.[0]).toMatchObject({
        repo: repoAReal,
        base: 'main',
        baseOid: mainOidA,
      })

      // Nonexistent or unsafe explicit base is rejected cleanly instead of silently falling back.
      await expect(
        manager.createDefault(wsReal, {
          text: 'bad explicit base',
          base: 'does-not-exist',
          repositories: [repoAReal],
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        manager.createDefault(wsReal, {
          text: 'unsafe explicit base',
          base: '--all',
          repositories: [repoAReal],
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
      await expect(
        manager.createDefault(wsReal, {
          text: 'range explicit base',
          base: 'main..dev',
          repositories: [repoAReal],
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' })
    })

    it('treats missing repository + worktree directories as gone on inspect and remove (#7492)', async () => {
      const ephemeral = path.join(dir, 'ephemeral-repo')
      await mkdir(ephemeral, { recursive: true })
      git(ephemeral, 'init', '-q', '-b', 'dev')
      await commit(ephemeral, 'x.txt', 'v1\n')
      const record = await worktrees.create({
        projectPath: ephemeral,
        root: null,
        template: 'kettu/{slug}',
        text: 'ephemeral task',
      })
      expect(record.base).toBe('dev')

      // Externally remove both the worktree folder and rename/delete the repo folder.
      await rm(record.path, { recursive: true, force: true })
      await rm(ephemeral, { recursive: true, force: true })

      const state = await worktrees.inspect(ephemeral, record)
      expect(state).toEqual({
        exists: false,
        branchExists: false,
        head: null,
        uncommitted: 0,
        unpushed: 0,
        merged: false,
        unreachable: true,
      })
      const removed = await worktrees.remove(ephemeral, record, {
        branch: 'discard',
        expected: state,
        confirmed: true,
      })
      expect(removed).toEqual({ branchDeleted: true })
    })
  })

  it('Git 登记和分支已移除但 Kettu 托管目录仍残留时，inspect 报告存在且 remove 可安全重试清理，同时保护外部无关目录 (#4066)', async () => {
    const record = await create('leftover recovery')
    // 模拟 Windows EBUSY 半完成态：Git 已注销登记并删掉分支，但磁盘上工作树目录与文件仍残留。
    const savedPath = record.path
    git(project, 'worktree', 'remove', '--force', savedPath)
    git(project, 'branch', '-D', record.branch)
    await mkdir(path.join(savedPath, 'node_modules'), { recursive: true })
    await writeFile(path.join(savedPath, 'node_modules', 'pkg.json'), '{}')

    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: true, branchExists: false, uncommitted: 0 })

    const removed = await worktrees.remove(project, record, {
      branch: 'delete',
      expected: state,
      confirmed: true,
    })
    expect(removed).toEqual({ branchDeleted: true })
    expect(await isThere(savedPath)).toBe(false)

    // 指向非 Kettu 托管目录的外部目录仍必须拒绝删除，防止误删。
    const outside = path.join(dir, 'unrelated-outside-folder')
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, 'keep.txt'), 'safe')
    const forged: WorktreeRecord = { ...record, path: outside }
    const forgedState = await worktrees.inspect(project, forged)
    expect(forgedState.exists).toBe(false)
    await expect(
      worktrees.remove(project, forged, {
        branch: 'keep',
        expected: { ...forgedState, exists: true },
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(outside, 'keep.txt'))).toBe(true)
  })

  it('git worktree remove 遇到短暂 EBUSY 后自动退避重试成功 (#4066)', async () => {
    const record = await create('retry busy')
    const state = await worktrees.inspect(project, record)
    let removeAttempts = 0
    const retryableWorktrees = createWorktreeGit({
      exec: async (cmd, args, opts) => {
        if (cmd === 'git' && args.includes('worktree') && args.includes('remove')) {
          removeAttempts += 1
          if (removeAttempts < 3) {
            return {
              stdout: '',
              stderr: "error: failed to delete '" + record.path + "': Permission denied",
              code: 128,
              signal: null,
              failure: null,
              message: '',
            }
          }
        }
        return exec(cmd, args, opts)
      },
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      removeRetryDelaysMs: [1, 1, 1],
    })

    const result = await retryableWorktrees.remove(project, record, {
      branch: 'delete',
      expected: state,
    })
    expect(removeAttempts).toBe(3)
    expect(result).toEqual({ branchDeleted: true })
    expect(await isThere(record.path)).toBe(false)
  })

  describe('resolveLinkedWorktree', () => {
    it('resolves a real linked worktree, its subdir, and detached HEAD via Git metadata', async () => {
      const wtDir = path.join(dir, 'external-wt')
      git(project, 'worktree', 'add', '-b', 'feat/handover', wtDir)
      const canonicalWt = await realpath(wtDir)
      const subDir = path.join(canonicalWt, 'nested', 'sub')
      await mkdir(subDir, { recursive: true })
      await writeFile(path.join(canonicalWt, 'uncommitted.txt'), 'keep me\n')

      const resolved = await worktrees.resolveLinkedWorktree(wtDir)
      expect(resolved.kind).toBe('linked_worktree')
      if (resolved.kind !== 'linked_worktree') throw new Error('expected linked_worktree')
      expect(resolved.mainRepoPath).toBe(project)
      expect(resolved.worktreePath).toBe(canonicalWt)
      expect(resolved.requestedPath).toBe(canonicalWt)
      expect(resolved.branch).toBe('feat/handover')
      expect(resolved.headOid).toMatch(/^[0-9a-f]{40}$/)
      expect(resolved.baseOid).toMatch(/^[0-9a-f]{40}$/)
      expect(resolved.bareMain).toBe(false)

      const subResolved = await worktrees.resolveLinkedWorktree(subDir)
      expect(subResolved.kind).toBe('linked_worktree')
      if (subResolved.kind !== 'linked_worktree') throw new Error('expected linked_worktree')
      expect(subResolved.mainRepoPath).toBe(project)
      expect(subResolved.worktreePath).toBe(canonicalWt)
      expect(subResolved.requestedPath).toBe(await realpath(subDir))
      expect(subResolved.branch).toBe('feat/handover')

      // Detached HEAD worktree 也应被识别为有效 linked worktree（branch 为 null，headOid/baseOid 有效）。
      const detachedDir = path.join(dir, 'detached-wt')
      git(project, 'worktree', 'add', '--detach', detachedDir, 'HEAD')
      const detachedResolved = await worktrees.resolveLinkedWorktree(detachedDir)
      expect(detachedResolved.kind).toBe('linked_worktree')
      if (detachedResolved.kind !== 'linked_worktree') throw new Error('expected linked_worktree')
      expect(detachedResolved.mainRepoPath).toBe(project)
      expect(detachedResolved.worktreePath).toBe(await realpath(detachedDir))
      expect(detachedResolved.branch).toBeNull()
      expect(detachedResolved.headOid).toMatch(/^[0-9a-f]{40}$/)
      expect(detachedResolved.baseOid).toMatch(/^[0-9a-f]{40}$/)
    })

    it('returns not_linked_worktree for main repos, plain folders, independent clones, and submodules', async () => {
      // 主仓自身不是 linked worktree。
      expect(await worktrees.resolveLinkedWorktree(project)).toEqual({
        kind: 'not_linked_worktree',
      })

      // 即使路径命名类似 `<project>-worktrees/kettu-fake`，无真实 Git 元数据时绝不猜测改绑。
      const lookalikeDir = path.join(dir, 'app-worktrees', 'kettu-fake')
      await mkdir(lookalikeDir, { recursive: true })
      expect(await worktrees.resolveLinkedWorktree(lookalikeDir)).toEqual({
        kind: 'not_linked_worktree',
      })

      // 即使把独立 Git 仓库放在 `app-worktrees/` 下，它仍是主仓而非 linked worktree。
      const independentClone = path.join(dir, 'app-worktrees', 'independent-repo')
      await mkdir(independentClone, { recursive: true })
      git(independentClone, 'init', '-q', '-b', 'main')
      await commit(independentClone, 'file.txt', 'independent\n')
      expect(await worktrees.resolveLinkedWorktree(independentClone)).toEqual({
        kind: 'not_linked_worktree',
      })

      // Git submodule 的 `.git` 文件指向 `.git/modules/...`（gitDir === commonDir），绝不误判为 linked worktree。
      const subOrigin = path.join(dir, 'sub-origin')
      await mkdir(subOrigin, { recursive: true })
      git(subOrigin, 'init', '-q', '-b', 'main')
      await commit(subOrigin, 'lib.txt', 'lib\n')
      git(project, '-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'vendor')
      expect(await worktrees.resolveLinkedWorktree(path.join(project, 'vendor'))).toEqual({
        kind: 'not_linked_worktree',
      })
    })

    it('returns invalid for broken .git worktree pointers and unregistered moved worktrees', async () => {
      // 断裂的 `.git` worktree 指针文件。
      const brokenDir = path.join(dir, 'app-worktrees', 'broken-wt')
      await mkdir(brokenDir, { recursive: true })
      await writeFile(
        path.join(brokenDir, '.git'),
        `gitdir: ${path.join(project, '.git', 'worktrees', 'does-not-exist')}\n`,
      )
      const broken = await worktrees.resolveLinkedWorktree(brokenDir)
      expect(broken.kind).toBe('invalid')

      // Broken linked worktree of a submodule (`.../.git/modules/vendor/worktrees/...`) must be invalid.
      const brokenSubWt = path.join(dir, 'app-worktrees', 'broken-sub-wt')
      await mkdir(brokenSubWt, { recursive: true })
      await writeFile(
        path.join(brokenSubWt, '.git'),
        `gitdir: ${path.join(project, '.git', 'modules', 'vendor', 'worktrees', 'does-not-exist')}\n`,
      )
      expect((await worktrees.resolveLinkedWorktree(brokenSubWt)).kind).toBe('invalid')

      // Broken submodule inside a linked worktree (`.../.git/worktrees/wt/modules/vendor`) is not a linked worktree.
      const brokenSubInWt = path.join(dir, 'app-worktrees', 'broken-sub-in-wt')
      await mkdir(brokenSubInWt, { recursive: true })
      await writeFile(
        path.join(brokenSubInWt, '.git'),
        `gitdir: ${path.join(project, '.git', 'worktrees', 'wt-1', 'modules', 'does-not-exist')}\n`,
      )
      expect(await worktrees.resolveLinkedWorktree(brokenSubInWt)).toEqual({
        kind: 'not_linked_worktree',
      })

      // 被手动移动脱离主仓 `git worktree list` 登记的目录。
      const origWt = path.join(dir, 'orig-wt')
      const movedWt = path.join(dir, 'moved-wt')
      git(project, 'worktree', 'add', '-b', 'feat/moved', origWt)
      await mkdir(movedWt, { recursive: true })
      await writeFile(path.join(movedWt, '.git'), await readFile(path.join(origWt, '.git'), 'utf8'))
      const moved = await worktrees.resolveLinkedWorktree(movedWt)
      expect(moved.kind).toBe('invalid')
    })

    it('normalizes Windows drive-letter casing, separators, and trailing slashes', async () => {
      const headSha = '1'.repeat(40)
      const baseSha = '2'.repeat(40)
      const winWorktrees = createWorktreeGit({
        platform: 'win32',
        homeDir: 'C:\\Users\\dev',
        realpath: async (value) => value,
        readDotGitPointer: async () => null,
        exec: async (_cmd, args) => {
          if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
            return {
              stdout: [
                'D:/work/sample-worktrees/kettu-task',
                'D:/work/sample/.git/worktrees/kettu-task',
                'D:/work/sample/.git',
              ].join('\n'),
              stderr: '',
              code: 0,
              signal: null,
              failure: null,
              message: '',
            }
          }
          if (args[0] === 'worktree' && args[1] === 'list') {
            return {
              stdout: [
                'worktree D:/work/sample',
                `HEAD ${baseSha}`,
                'branch refs/heads/main',
                '',
                'worktree D:/work/sample-worktrees/kettu-task',
                `HEAD ${headSha}`,
                'branch refs/heads/kettu/task',
                '',
              ].join('\0'),
              stderr: '',
              code: 0,
              signal: null,
              failure: null,
              message: '',
            }
          }
          if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') {
            return {
              stdout: 'true\n',
              stderr: '',
              code: 0,
              signal: null,
              failure: null,
              message: '',
            }
          }
          if (args[0] === 'remote') {
            return { stdout: '', stderr: '', code: 0, signal: null, failure: null, message: '' }
          }
          if (args[0] === 'rev-parse' && args.includes('refs/heads/main^{commit}')) {
            return {
              stdout: `${baseSha}\n`,
              stderr: '',
              code: 0,
              signal: null,
              failure: null,
              message: '',
            }
          }
          if (args[0] === 'merge-base') {
            return {
              stdout: `${baseSha}\n`,
              stderr: '',
              code: 0,
              signal: null,
              failure: null,
              message: '',
            }
          }
          return { stdout: '', stderr: '', code: 1, signal: null, failure: null, message: '' }
        },
      })

      const resolved = await winWorktrees.resolveLinkedWorktree(
        'd:/Work/Sample-Worktrees/Kettu-Task/',
      )
      expect(resolved).toEqual({
        kind: 'linked_worktree',
        mainRepoPath: 'D:\\work\\sample',
        worktreePath: 'D:\\work\\sample-worktrees\\kettu-task',
        requestedPath: 'd:\\Work\\Sample-Worktrees\\Kettu-Task',
        branch: 'kettu/task',
        headOid: headSha,
        base: 'main',
        baseOid: baseSha,
        bareMain: false,
      })
    })
  })

  describe('worktree .git integrity and Windows path handling (#6237)', () => {
    it('parses gitdir pointers with BOM/CRLF and normalizes Windows, relative, and MSYS paths', () => {
      expect(
        parseDotGitPointer('\uFEFFgitdir: C:\\Users\\dev\\repo\\.git\\worktrees\\step-3\r\n'),
      ).toBe('C:\\Users\\dev\\repo\\.git\\worktrees\\step-3')
      expect(parseDotGitPointer('not a gitdir file\n')).toBeNull()

      expect(
        resolveGitPath(
          'C:\\Users\\dev\\repo-worktrees\\step-3',
          'C:/Users/dev/repo/.git/worktrees/step-3',
          'win32',
        ),
      ).toBe('C:\\Users\\dev\\repo\\.git\\worktrees\\step-3')
      expect(
        resolveGitPath(
          'C:\\Users\\dev\\repo-worktrees\\step-3',
          '/c/Users/dev/repo/.git/worktrees/step-3',
          'win32',
        ),
      ).toBe('C:\\Users\\dev\\repo\\.git\\worktrees\\step-3')
      expect(
        resolveGitPath(
          'C:\\Users\\dev\\repo-worktrees\\step-3',
          '../../repo/.git/worktrees/step-3',
          'win32',
        ),
      ).toBe('C:\\Users\\dev\\repo\\.git\\worktrees\\step-3')
    })

    it('places subdirectory single-repo worktrees beside the repo root with valid .git and mapped cwd', async () => {
      const subDir = path.join(project, 'packages', 'web')
      await mkdir(subDir, { recursive: true })
      await commit(project, path.join('packages', 'web', 'index.ts'), 'export const ok = true\n')

      const record = await worktrees.create({
        projectPath: subDir,
        text: 'Subdir workflow step',
        ...base,
      })
      expect(path.dirname(record.path)).toBe(path.join(dir, 'project-worktrees'))
      expect(record.cwd).toBe(path.join(record.path, 'packages', 'web'))
      expect(await worktrees.isIntact!(record)).toBe(true)
      expect((await verifyWorktreeDotGit(record.path, PLATFORM)).ok).toBe(true)
      expect(git(record.cwd!, 'rev-parse', '--is-inside-work-tree').trim()).toBe('true')
    })

    it('detects missing .git metadata via isIntact and cleans broken leftover dirs on recreate', async () => {
      const record = await create('Missing dotgit recovery')
      expect(await worktrees.isIntact!(record)).toBe(true)

      // Simulate a corrupted Windows worktree where the directory remains on disk without .git.
      await rm(path.join(record.path, '.git'), { force: true })
      expect(await isThere(record.path)).toBe(true)
      expect(await worktrees.isIntact!(record)).toBe(false)

      await worktrees.recreate(project, record)
      expect(await worktrees.isIntact!(record)).toBe(true)
      expect(git(record.path, 'branch', '--show-current').trim()).toBe(record.branch)
    })

    it('rejects and rolls back when git worktree add leaves a folder missing .git metadata', async () => {
      const brokenGit = createWorktreeGit({
        exec: async (cmd, args, opts) => {
          if (cmd === 'git' && args.includes('worktree') && args.includes('add')) {
            const sep = args.indexOf('--')
            const folder = sep >= 0 ? args[sep + 1] : undefined
            if (folder) await mkdir(folder, { recursive: true })
            return { stdout: '', stderr: '', code: 0, signal: null, failure: null, message: '' }
          }
          return exec(cmd, args, opts)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
        removeRetryDelaysMs: [1],
      })

      await expect(
        brokenGit.create({
          projectPath: project,
          text: 'Broken dotgit checkout',
          ...base,
        }),
      ).rejects.toMatchObject({ code: 'git_error' })

      const entries = git(project, 'worktree', 'list', '--porcelain')
      expect(entries).not.toContain('broken-dotgit-checkout')
    })

    it('copies local files and runs setup in record.cwd for subdirectory single-repo worktrees (#7676)', async () => {
      const monoRoot = path.join(dir, 'subdir-mono-setup')
      const subDir = path.join(monoRoot, 'packages', 'web')
      await mkdir(path.join(subDir, 'scripts'), { recursive: true })
      git(monoRoot, 'init', '-q', '-b', 'main')
      await commit(monoRoot, 'root.txt', 'root\n')
      await commit(
        monoRoot,
        path.join('packages', 'web', 'scripts', 'setup.mjs'),
        [
          "import { readFileSync, realpathSync, writeFileSync } from 'node:fs'",
          'writeFileSync(',
          "  'setup-result.json',",
          '  JSON.stringify({',
          '    cwd: realpathSync(process.cwd()),',
          "    envFile: readFileSync('.env', 'utf8'),",
          '    wtPath: process.env.KETTU_WORKTREE_PATH,',
          '    wtRoot: process.env.KETTU_WORKTREE_ROOT,',
          '    projectPath: process.env.KETTU_PROJECT_PATH,',
          '    repos: process.env.KETTU_WORKTREE_REPOSITORIES,',
          '  }),',
          ')',
          '',
        ].join('\n'),
      )
      await writeFile(path.join(subDir, '.worktreeinclude'), '.env\n')
      await writeFile(path.join(subDir, '.env'), 'WEB_ENV=1\n')

      const subReal = await realpath(subDir)
      const manager = new WorktreeManager({
        git: worktrees,
        platform: PLATFORM,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: `"${process.execPath}" scripts/setup.mjs`,
          waitForSetup: true,
        }),
        root: () => null,
        env: async () => ({
          ...process.env,
          ...ENV,
          ...(PLATFORM === 'win32' ? {} : { SHELL: '/bin/sh' }),
        }),
        log: () => {},
      })

      const record = await manager.create(subReal, { base: 'main', text: 'subdir setup' })
      expect(path.dirname(record.path)).toBe(path.join(dir, 'subdir-mono-setup-worktrees'))
      expect(record.cwd).toBe(path.join(record.path, 'packages', 'web'))

      const prepared = await manager.prepare(subReal, record, () => {})
      expect(prepared).toEqual({ state: 'ready' })
      expect(await readFile(path.join(record.cwd!, '.env'), 'utf8')).toBe('WEB_ENV=1\n')
      expect(await isThere(path.join(record.path, '.env'))).toBe(false)

      const setupResult = JSON.parse(
        await readFile(path.join(record.cwd!, 'setup-result.json'), 'utf8'),
      ) as {
        cwd: string
        envFile: string
        wtPath: string
        wtRoot: string
        projectPath: string
        repos: string
      }
      expect(setupResult).toEqual({
        cwd: record.cwd,
        envFile: 'WEB_ENV=1\n',
        wtPath: record.cwd,
        wtRoot: record.cwd,
        projectPath: subReal,
        repos: record.path,
      })
      expect(await isThere(path.join(record.path, 'setup-result.json'))).toBe(false)

      // Recreating after removing the folder (keeping branch) also copies .env into record.cwd.
      const inspected = await manager.inspect(subReal, record)
      await manager.remove(subReal, record, {
        branch: 'keep',
        expected: inspected,
        confirmed: true,
      })
      expect(await isThere(record.path)).toBe(false)
      await manager.recreate(subReal, record)
      expect(await readFile(path.join(record.cwd!, '.env'), 'utf8')).toBe('WEB_ENV=1\n')
      expect(await isThere(path.join(record.path, '.env'))).toBe(false)
    }, 15_000)

    it('cleans leftover subdirectory single-repo worktrees when .git is gone and rejects mismatched paths (#7676)', async () => {
      const monoRoot = path.join(dir, 'subdir-mono-leftover')
      const subDir = path.join(monoRoot, 'packages', 'web')
      await mkdir(subDir, { recursive: true })
      git(monoRoot, 'init', '-q', '-b', 'main')
      await commit(monoRoot, path.join('packages', 'web', 'index.ts'), 'export const v = 1\n')
      const monoReal = await realpath(monoRoot)
      const subReal = await realpath(subDir)

      // 1. Half-deleted leftover recovery via inspect + remove when .git pointer is gone.
      const record = await worktrees.create({
        projectPath: subReal,
        text: 'subdir leftover',
        ...base,
      })
      expect(path.dirname(record.path)).toBe(path.join(dir, 'subdir-mono-leftover-worktrees'))
      git(monoReal, 'worktree', 'remove', '--force', record.path)
      git(monoReal, 'branch', '-D', record.branch)
      await mkdir(path.join(record.path, 'node_modules'), { recursive: true })
      await writeFile(path.join(record.path, 'node_modules', 'pkg.json'), '{}')

      const leftoverState = await worktrees.inspect(subReal, record)
      expect(leftoverState).toMatchObject({ exists: true, branchExists: false, uncommitted: 0 })
      expect(
        await worktrees.remove(subReal, record, {
          branch: 'delete',
          expected: leftoverState,
          confirmed: true,
        }),
      ).toEqual({ branchDeleted: true })
      expect(await isThere(record.path)).toBe(false)

      // 2. Mid-remove Windows EBUSY partial deletion: git unregisters worktree, removes .git, then fails rmdir.
      const ebusyRecord = await worktrees.create({
        projectPath: subReal,
        text: 'subdir ebusy partial',
        ...base,
      })
      const ebusyState = await worktrees.inspect(subReal, ebusyRecord)
      let injectedPartial = false
      const ebusyWorktrees = createWorktreeGit({
        exec: async (cmd, args, opts) => {
          if (
            !injectedPartial &&
            cmd === 'git' &&
            args.includes('worktree') &&
            args.includes('remove')
          ) {
            injectedPartial = true
            git(monoReal, 'worktree', 'remove', '--force', ebusyRecord.path)
            await mkdir(path.join(ebusyRecord.path, 'node_modules'), { recursive: true })
            await writeFile(path.join(ebusyRecord.path, 'node_modules', 'locked.txt'), 'busy')
            return {
              stdout: '',
              stderr: `error: failed to delete '${ebusyRecord.path}': Resource busy`,
              code: 128,
              signal: null,
              failure: null,
              message: '',
            }
          }
          return exec(cmd, args, opts)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
        removeRetryDelaysMs: [1],
      })
      expect(
        await ebusyWorktrees.remove(subReal, ebusyRecord, {
          branch: 'delete',
          expected: ebusyState,
        }),
      ).toEqual({ branchDeleted: true })
      expect(await isThere(ebusyRecord.path)).toBe(false)

      // 3. Corrupted leftover (missing .git) is cleaned and recreated for a subdirectory project.
      const recreateRecord = await worktrees.create({
        projectPath: subReal,
        text: 'subdir recreate missing dotgit',
        ...base,
      })
      await rm(path.join(recreateRecord.path, '.git'), { force: true })
      expect(await worktrees.isIntact!(recreateRecord)).toBe(false)
      await worktrees.recreate(subReal, recreateRecord)
      expect(await worktrees.isIntact!(recreateRecord)).toBe(true)
      expect(await isThere(recreateRecord.cwd!)).toBe(true)

      // 4. Safety: old mismatched `<subdir>-worktrees` path and repo root itself are never treated as safe leftovers.
      const fakeSubBeside = path.join(monoReal, 'packages', 'web-worktrees', 'unrelated')
      await mkdir(fakeSubBeside, { recursive: true })
      await writeFile(path.join(fakeSubBeside, 'keep.txt'), 'safe')
      for (const unsafePath of [fakeSubBeside, monoReal]) {
        const forged: WorktreeRecord = { ...record, path: unsafePath }
        const forgedState = await worktrees.inspect(subReal, forged)
        expect(forgedState.exists).toBe(false)
        await expect(
          worktrees.remove(subReal, forged, {
            branch: 'keep',
            expected: { ...forgedState, exists: true },
          }),
        ).rejects.toMatchObject({ code: 'conflict' })
      }
      expect(await isThere(path.join(fakeSubBeside, 'keep.txt'))).toBe(true)
      expect(await isThere(path.join(monoReal, '.git'))).toBe(true)
    }, 15_000)
  })

  describe('post-checkout hook failure rollback and branch ownership (#7475)', () => {
    async function writePostCheckoutHook(repoDir: string, script: string): Promise<string> {
      const hooksDir = path.join(repoDir, '.git', 'hooks')
      await mkdir(hooksDir, { recursive: true })
      const hookPath = path.join(hooksDir, 'post-checkout')
      await writeFile(hookPath, script, 'utf8')
      await chmod(hookPath, 0o755)
      return hookPath
    }

    it('rolls back worktree registration and new branch when post-checkout fails in single-repo create, then retries with the original branch name', async () => {
      const repoDir = path.join(dir, 'hook-single-repo')
      const customRoot = path.join(dir, 'hook-single-root')
      await mkdir(repoDir, { recursive: true })
      git(repoDir, 'init', '-q', '-b', 'main')
      await commit(repoDir, 'a.txt', 'v1\n')
      const repoReal = await realpath(repoDir)

      // Keep an unrelated prunable worktree to ensure rollback is scoped and does not prune it.
      const unrelatedWt = path.join(dir, 'hook-single-unrelated-wt')
      git(repoReal, 'worktree', 'add', '-q', '-b', 'unrelated-keep', unrelatedWt, 'main')
      await rm(unrelatedWt, { recursive: true, force: true })

      await writePostCheckoutHook(repoReal, '#!/bin/sh\necho checkout-error >&2\nexit 1\n')

      await expect(
        worktrees.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'kettu/{slug}',
          text: 'single hook',
          branch: 'single-demo',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })

      const listedAfterFail = git(repoReal, 'worktree', 'list', '--porcelain')
      expect(listedAfterFail).not.toContain('single-demo')
      expect(listedAfterFail).toContain('unrelated-keep')
      expect(git(repoReal, 'branch', '--list', 'single-demo').trim()).toBe('')
      expect(await readdir(customRoot)).toEqual([])

      // Also verify rollback when a failing hook deletes the checked-out directory (prunable entry).
      await writePostCheckoutHook(repoReal, '#!/bin/sh\nrm -rf "$PWD"\necho gone-dir >&2\nexit 1\n')
      await expect(
        worktrees.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'kettu/{slug}',
          text: 'single hook prunable',
          branch: 'single-demo',
        }),
      ).rejects.toMatchObject({ code: 'git_error' })
      expect(git(repoReal, 'worktree', 'list', '--porcelain')).not.toContain('single-demo')
      expect(git(repoReal, 'branch', '--list', 'single-demo').trim()).toBe('')

      // Fix the hook and retry: the original branch name must be reused without a `-2` suffix.
      await writePostCheckoutHook(repoReal, '#!/bin/sh\nexit 0\n')
      const retried = await worktrees.create({
        projectPath: repoReal,
        root: customRoot,
        base: 'main',
        template: 'kettu/{slug}',
        text: 'single hook',
        branch: 'single-demo',
      })
      expect(retried.branch).toBe('single-demo')
      expect(git(retried.path, 'branch', '--show-current').trim()).toBe('single-demo')
      expect(await worktrees.isIntact!(retried)).toBe(true)
    })

    it('moves on from a branch created right before git worktree add, and never deletes it', async () => {
      const repoDir = path.join(dir, 'hook-single-race-repo')
      const customRoot = path.join(dir, 'hook-single-race-root')
      await mkdir(repoDir, { recursive: true })
      git(repoDir, 'init', '-q', '-b', 'main')
      await commit(repoDir, 'a.txt', 'v1\n')
      const v1Oid = git(repoDir, 'rev-parse', 'HEAD').trim()
      await commit(repoDir, 'a.txt', 'v2\n')
      const repoReal = await realpath(repoDir)

      // 1. Branch appears standalone right before `git worktree add -b` runs.
      let raced = false
      const standaloneRaceGit = createWorktreeGit({
        exec: async (file, args, options) => {
          if (!raced && args.includes('worktree') && args.includes('add')) {
            raced = true
            git(repoReal, 'branch', 'race-existing', v1Oid)
          }
          return exec(file, args, options)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      })

      await expect(
        standaloneRaceGit.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'kettu/{slug}',
          text: 'race standalone',
          branch: 'race-existing',
        }),
      ).resolves.toMatchObject({ branch: 'race-existing-2' })
      expect(git(repoReal, 'rev-parse', '--verify', 'refs/heads/race-existing').trim()).toBe(v1Oid)

      // 2. Branch appears checked out in another worktree right before `git worktree add -b` runs.
      const otherWt = path.join(dir, 'hook-single-race-other-wt')
      raced = false
      const checkedOutRaceGit = createWorktreeGit({
        exec: async (file, args, options) => {
          if (!raced && args.includes('worktree') && args.includes('add')) {
            raced = true
            git(repoReal, 'worktree', 'add', '-q', '-b', 'race-elsewhere', otherWt, v1Oid)
          }
          return exec(file, args, options)
        },
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
      })

      await expect(
        checkedOutRaceGit.create({
          projectPath: repoReal,
          root: customRoot,
          base: 'main',
          template: 'kettu/{slug}',
          text: 'race elsewhere',
          branch: 'race-elsewhere',
        }),
      ).resolves.toMatchObject({ branch: 'race-elsewhere-2' })
      expect(git(repoReal, 'rev-parse', '--verify', 'refs/heads/race-elsewhere').trim()).toBe(v1Oid)
      expect(await isThere(otherWt)).toBe(true)
      expect(git(otherWt, 'branch', '--show-current').trim()).toBe('race-elsewhere')
    })
  })

  describe('names wanted more than once (#9281)', () => {
    let repo: string
    let root: string
    let seq = 0

    beforeEach(async () => {
      repo = path.join(dir, `names-repo-${++seq}`)
      root = path.join(dir, `names-root-${seq}`)
      await mkdir(repo)
      git(repo, 'init', '-q', '-b', 'main')
      await commit(repo, 'a.txt', 'a\n')
    })

    const make = (text: string, extra: Partial<Parameters<WorktreeGit['create']>[0]> = {}) =>
      worktrees.create({ ...base, projectPath: repo, root, text, ...extra })

    it('gives calls that arrive together a worktree each', async () => {
      const records = await Promise.all(Array.from({ length: 5 }, () => make('GitHub issues')))
      expect(records.map((record) => record.branch).sort()).toEqual([
        'kettu/github-issues',
        'kettu/github-issues-2',
        'kettu/github-issues-3',
        'kettu/github-issues-4',
        'kettu/github-issues-5',
      ])
      expect(new Set(records.map((record) => record.path)).size).toBe(5)
      for (const record of records) {
        expect(git(record.path, 'branch', '--show-current').trim()).toBe(record.branch)
        expect(git(record.path, 'status', '--porcelain')).toBe('')
      }
    })

    it('gives task folders that are made together a branch each', async () => {
      const other = path.join(dir, `names-other-${seq}`)
      await mkdir(other)
      git(other, 'init', '-q', '-b', 'main')
      await commit(other, 'b.txt', 'b\n')
      const together = { projectRoot: dir, projectRepositories: [repo, other] }
      const records = await Promise.all(
        Array.from({ length: 3 }, () =>
          make('GitHub issues', { ...together, repositories: [repo, other] }),
        ),
      )
      expect(new Set(records.map((record) => record.branch)).size).toBe(3)
      for (const record of records) {
        expect(record.repositories).toHaveLength(2)
        for (const entry of record.repositories!) {
          expect(git(entry.path, 'branch', '--show-current').trim()).toBe(record.branch)
        }
      }
    })

    it('moves past a leftover branch, a leftover folder and a folder Git still lists', async () => {
      const first = await make('12 issues')
      await worktrees.remove(repo, first, {
        branch: 'keep',
        expected: await worktrees.inspect(repo, first),
      })
      const second = await make('12 issues')
      expect(second.branch).toBe('kettu/12-issues-2')

      await worktrees.remove(repo, second, {
        branch: 'delete',
        expected: await worktrees.inspect(repo, second),
      })
      await mkdir(second.path)
      await writeFile(path.join(second.path, 'left.txt'), 'mine\n')
      const third = await make('12 issues')
      expect(third.branch).toBe('kettu/12-issues-3')
      expect(await readdir(second.path)).toEqual(['left.txt'])

      git(third.path, 'branch', '-m', 'renamed')
      await rm(third.path, { recursive: true })
      expect((await make('12 issues')).branch).toBe('kettu/12-issues-4')
    })

    it('still finds a name after a hundred, and when the name has no room for a suffix', async () => {
      const head = git(repo, 'rev-parse', 'HEAD').trim()
      const refs = Array.from({ length: 100 }, (_, i) =>
        i === 0 ? 'kettu/busy' : `kettu/busy-${i + 1}`,
      )
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: repo,
        input: refs.map((ref) => `create refs/heads/${ref} ${head}\n`).join(''),
      })
      expect((await make('busy')).branch).toBe('kettu/busy-abcdef')

      const long = 'b'.repeat(100)
      expect((await make('x', { branch: long })).branch).toBe(long)
      expect((await make('x', { branch: long })).branch).toBe(`${'b'.repeat(98)}-2`)
    })
  })

  describe('legacy git worktree list without -z', () => {
    it('falls back to line-based --porcelain when git rejects -z, caches per executable, and recovers after upgrade', async () => {
      const repo = path.join(dir, 'legacy-list-repo')
      const wtRoot = path.join(dir, 'legacy-list-root')
      await mkdir(repo)
      git(repo, 'init', '-q', '-b', 'main')
      await commit(repo, 'a.txt', 'a\n')

      let supportsZ = false
      const listCalls: string[][] = []
      let fakeNow = 1_000_000
      const legacyExec: typeof exec = async (file, args, options) => {
        if (file === 'git' && args[0] === 'worktree' && args[1] === 'list') {
          listCalls.push([...args])
          if (!supportsZ && args.includes('-z')) {
            return {
              code: 129,
              stdout: '',
              stderr: "error: unknown switch `z'\nusage: git worktree list [<options>]\n",
              failure: null,
              message: 'Command failed: git worktree list --porcelain -z',
            }
          }
        }
        return exec(file, args, options)
      }

      const legacyWorktrees = createWorktreeGit({
        exec: legacyExec,
        platform: PLATFORM,
        homeDir: path.join(dir, 'home'),
        now: () => fakeNow,
      })

      const record = await legacyWorktrees.create({
        projectPath: repo,
        root: wtRoot,
        base: 'main',
        template: 'kettu/{slug}',
        text: 'legacy git test',
      })
      const inspected = await legacyWorktrees.inspect(repo, record)
      expect(inspected).toMatchObject({ exists: true, branchExists: true, uncommitted: 0 })

      const resolved = await legacyWorktrees.resolveLinkedWorktree(record.path)
      expect(resolved).toMatchObject({
        kind: 'linked_worktree',
        worktreePath: record.path,
        branch: record.branch,
      })

      // -z was probed once, then cached so subsequent list calls went straight to --porcelain.
      const zCallsBefore = listCalls.filter((args) => args.includes('-z'))
      const plainCallsBefore = listCalls.filter((args) => !args.includes('-z'))
      expect(zCallsBefore).toHaveLength(1)
      expect(plainCallsBefore.length).toBeGreaterThanOrEqual(2)

      // Upgrading git in-place (or once cache TTL passes) switches back to -z.
      supportsZ = true
      fakeNow += 10 * 60_000
      const afterUpgrade = await legacyWorktrees.inspect(repo, record)
      expect(afterUpgrade).toMatchObject({ exists: true, branchExists: true })
      expect(listCalls.filter((args) => args.includes('-z')).length).toBeGreaterThanOrEqual(2)

      await legacyWorktrees.remove(repo, record, {
        branch: 'delete',
        expected: afterUpgrade,
      })
    })

    it('detects an in-place upgraded git binary on PATH immediately and rejects newline worktree paths without -z', async () => {
      if (PLATFORM === 'win32') return
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
      const binDir = path.join(dir, 'fake-git-bin')
      const logFile = path.join(dir, 'fake-git-calls.log')
      const repo = path.join(dir, 'legacy-bin-repo')
      const wtRoot = path.join(dir, 'legacy-bin-root')
      await mkdir(binDir)
      await mkdir(repo)
      git(repo, 'init', '-q', '-b', 'main')
      await commit(repo, 'a.txt', 'a\n')

      const fakeGit = path.join(binDir, 'git')
      const oldScript = [
        '#!/bin/sh',
        `if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then`,
        `  echo "$*" >> ${JSON.stringify(logFile)}`,
        '  for arg in "$@"; do',
        '    if [ "$arg" = "-z" ]; then',
        '      printf "error: unknown switch \\140z\x27\\nusage: git worktree list [<options>]\\n" >&2',
        '      exit 129',
        '    fi',
        '  done',
        'fi',
        `exec ${JSON.stringify(realGit)} "$@"`,
        '',
      ].join('\n')
      await writeFile(fakeGit, oldScript, { mode: 0o755 })

      const envWithFakeGit = () => ({
        ...process.env,
        ...ENV,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      })
      const runner = createExec(envWithFakeGit)
      try {
        const worktreesWithFake = createWorktreeGit({
          exec: runner.exec,
          platform: PLATFORM,
          homeDir: path.join(dir, 'home'),
        })

        const record = await worktreesWithFake.create({
          projectPath: repo,
          root: wtRoot,
          base: 'main',
          template: 'kettu/{slug}',
          text: 'bin upgrade test',
        })
        const firstInspect = await worktreesWithFake.inspect(repo, record)
        expect(firstInspect).toMatchObject({ exists: true, branchExists: true })

        const callsBeforeUpgrade = (await readFile(logFile, 'utf8')).trim().split('\n')
        expect(callsBeforeUpgrade.filter((line) => line.includes('-z'))).toHaveLength(1)
        expect(
          callsBeforeUpgrade.filter((line) => !line.includes('-z')).length,
        ).toBeGreaterThanOrEqual(2)

        // Adding a worktree whose path contains a newline must fail safely without -z rather than
        // returning a truncated path.
        const newlineWt = path.join(dir, 'wt\nwith-newline')
        git(repo, 'worktree', 'add', '-q', '-b', 'feat/newline-path', newlineWt)
        try {
          await expect(worktreesWithFake.inspect(repo, record)).rejects.toMatchObject({
            code: 'git_error',
          })

          // Upgrade the git binary in place (supporting -z): next call immediately returns to -z
          // and safely parses the newline worktree path too.
          const newScript = [
            '#!/bin/sh',
            `if [ "$1" = "worktree" ] && [ "$2" = "list" ]; then`,
            `  echo "$*" >> ${JSON.stringify(logFile)}`,
            'fi',
            `exec ${JSON.stringify(realGit)} "$@"`,
            '',
          ].join('\n')
          await writeFile(fakeGit, newScript, { mode: 0o755 })

          const afterUpgrade = await worktreesWithFake.inspect(repo, record)
          expect(afterUpgrade).toMatchObject({ exists: true, branchExists: true })
          const callsAfterUpgrade = (await readFile(logFile, 'utf8')).trim().split('\n')
          expect(callsAfterUpgrade[callsAfterUpgrade.length - 1]).toContain('-z')
        } finally {
          git(repo, 'worktree', 'remove', '--force', newlineWt)
          git(repo, 'branch', '-D', 'feat/newline-path')
        }
      } finally {
        await runner.killAll()
      }
    })
  })
})
