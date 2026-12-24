import { execFileSync } from 'node:child_process'
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec, type Exec } from '../git/exec'
import type { WorktreeRepositoryRecord } from '@shared/git'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { sameWorktreeState, worktreeHolds } from './held-work'

const PLATFORM = process.platform as Platform
const ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}
const DAY = 24 * 60 * 60_000

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...ENV },
    encoding: 'utf8',
  }).trim()
}

async function commit(cwd: string, file: string): Promise<string> {
  await writeFile(path.join(cwd, file), `${file}\n`)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `add ${file}`)
  return git(cwd, 'rev-parse', 'HEAD')
}

const isThere = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false,
  )

const saved = (repo: string): string[] =>
  git(repo, 'for-each-ref', '--format=%(objectname)', 'refs/kettu/')
    .split('\n')
    .filter((line) => line !== '')

describe('work a worktree holds', { timeout: 60_000 }, () => {
  let dir: string
  let project: string
  let at: number
  let worktrees: WorktreeGit
  let logs: string[]
  /** Answers a git command in place of git; undefined runs it. */
  let answer: (args: readonly string[]) => { code: number; stderr: string } | undefined

  async function repository(name: string): Promise<string> {
    const repo = path.join(dir, name)
    await mkdir(repo, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    await commit(repo, 'a.txt')
    git(dir, 'init', '-q', '--bare', `${path.basename(name)}.git`)
    git(repo, 'remote', 'add', 'origin', path.join(dir, `${path.basename(name)}.git`))
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    return repo
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-held-')))
    project = await repository('project')
    at = Date.UTC(2026, 11, 23, 10, 0, 0)
    logs = []
    answer = () => undefined
    const { exec } = createExec(() => ({ ...process.env, ...ENV }))
    const wrapped: Exec = async (file, args, options) => {
      const faked = answer(args)
      if (!faked) return exec(file, args, options)
      return { ...(await exec(file, ['--version'], options)), stdout: '', ...faked }
    }
    worktrees = createWorktreeGit({
      exec: wrapped,
      log: (_level, message) => logs.push(message),
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      now: () => at,
    })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const create = (text: string, root: string | null = null): Promise<WorktreeRecord> =>
    worktrees.create({ projectPath: project, text, root, base: 'main', template: 'kettu/{slug}' })

  it('refuses to take a detached commit, and one the user was not shown', async () => {
    const record = await create('detached')
    const before = await worktrees.inspect(project, record)
    git(record.path, 'checkout', '-q', '--detach')
    const oid = await commit(record.path, 'lost.txt')
    const now = await worktrees.inspect(project, record)
    expect(now).toMatchObject({
      uncommitted: 0,
      unpushed: 0,
      unsavedHead: true,
      unsaved: { branch: null, count: 1, commits: [{ oid, subject: 'add lost.txt' }] },
    })

    for (const branch of ['keep', 'delete', 'discard'] as const) {
      await expect(
        worktrees.remove(project, record, { branch, expected: now }),
      ).rejects.toMatchObject({ code: 'conflict' })
      await expect(
        worktrees.remove(project, record, { branch, expected: before, confirmed: true }),
      ).rejects.toMatchObject({ code: 'conflict' })
    }
    expect(await isThere(path.join(record.path, 'lost.txt'))).toBe(true)
    expect(saved(project)).toEqual([])

    const removed = await worktrees.remove(project, record, {
      branch: 'delete',
      expected: now,
      confirmed: true,
    })
    expect(removed).toMatchObject({ branchDeleted: true, saved: [{ repo: project, count: 1 }] })
    expect(await isThere(record.path)).toBe(false)
    const { ref, until } = removed.saved![0]!
    expect(until).toBe(at + 30 * DAY)
    expect(git(project, 'rev-parse', ref)).toBe(oid)
    expect(git(project, 'branch', '--all', '--list', '*detached*')).toBe('')
    git(project, 'push', '-q', '--all', 'origin')
    git(project, 'push', '-q', '--tags', 'origin')
    expect(git(project, 'ls-remote', 'origin')).not.toContain('refs/kettu')
    git(project, 'branch', 'found-again', ref)
    expect(git(project, 'show', 'found-again:lost.txt')).toBe('lost.txt')
  })

  it('tells commits that stay on a branch from those that would be on none', async () => {
    const record = await create('both')
    await commit(record.path, 'on-branch.txt')
    git(record.path, 'checkout', '-q', '--detach')
    const oid = await commit(record.path, 'loose.txt')
    const lost = { branch: null, count: 1, commits: [{ oid, subject: 'add loose.txt' }] }
    expect(await worktrees.inspect(project, record)).toMatchObject({ unpushed: 1, unsaved: lost })

    git(project, 'branch', 'found', oid)
    expect(await worktrees.inspect(project, record)).toMatchObject({
      unsavedHead: true,
      unsaved: { branch: 'found', count: 1 },
    })
  })

  it('refuses a commit on another branch, which stays when the user agrees', async () => {
    const record = await create('switched')
    git(record.path, 'checkout', '-q', '-b', 'side')
    const oid = await commit(record.path, 'side.txt')
    const now = await worktrees.inspect(project, record)
    expect(now).toMatchObject({ unsavedHead: true, unsaved: { branch: 'side', count: 1 } })
    expect(worktreeHolds(project, record, now)).toEqual([
      { repo: project, path: record.path, why: 'unpushed', count: 1 },
    ])
    await expect(
      worktrees.remove(project, record, { branch: 'delete', expected: now }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await worktrees.remove(project, record, { branch: 'delete', expected: now, confirmed: true })
    expect(git(project, 'rev-parse', 'side')).toBe(oid)
    expect(saved(project)).toEqual([])
  })

  it('refuses the branch’s own commits, and gives a discarded branch a ref', async () => {
    const record = await create('own commits')
    const oid = await commit(record.path, 'own.txt')
    const now = await worktrees.inspect(project, record)
    expect(now.commits).toEqual([{ oid, subject: 'add own.txt' }])
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: now }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await worktrees.remove(project, record, { branch: 'discard', expected: now, confirmed: true })
    expect(git(project, 'branch', '--list', record.branch)).toBe('')
    expect(saved(project)).toEqual([oid])
  })

  it('refuses a commit made after the user looked', async () => {
    const record = await create('raced')
    git(record.path, 'checkout', '-q', '--detach')
    await commit(record.path, 'one.txt')
    const shown = await worktrees.inspect(project, record)
    git(record.path, 'commit', '-q', '--amend', '-m', 'another')
    await expect(
      worktrees.remove(project, record, { branch: 'delete', expected: shown, confirmed: true }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(record.path)).toBe(true)
  })

  it('still removes what is pushed or merged without asking', async () => {
    const pushed = await create('pushed')
    await commit(pushed.path, 'pushed.txt')
    git(pushed.path, 'push', '-q', 'origin', 'HEAD:refs/heads/pushed')
    git(pushed.path, 'checkout', '-q', '--detach')

    const merged = await create('merged')
    git(merged.path, 'checkout', '-q', '--detach')
    const oid = await commit(merged.path, 'merged.txt')
    git(project, 'merge', '-q', '--no-edit', '--no-ff', oid)

    const clean = await create('clean')
    for (const record of [pushed, merged, clean]) {
      const expected = await worktrees.inspect(project, record)
      await worktrees.remove(project, record, { branch: 'delete', expected })
      expect(await isThere(record.path)).toBe(false)
    }
    expect(saved(project)).toEqual([])
  })

  it('keeps a whole task folder for the one repository that holds a commit', async () => {
    const group = path.join(dir, 'group')
    const api = await repository('group/api')
    const web = await repository('group/web')
    const record = await worktrees.create({
      projectPath: group,
      repositories: [api, web],
      projectRepositories: [api, web],
      text: 'both',
      root: null,
      template: 'kettu/{slug}',
    })
    const own = record.repositories!.find((entry) => entry.repo === web)!
    const other = record.repositories!.find((entry) => entry.repo === api)!
    git(own.path, 'checkout', '-q', '--detach')
    const oid = await commit(own.path, 'web.txt')

    const now = await worktrees.inspect(group, record)
    expect(worktreeHolds(group, record, now)).toEqual([
      { repo: web, path: own.path, why: 'unpushed', count: 1 },
    ])
    await expect(
      worktrees.remove(group, record, { branch: 'delete', expected: now }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(own.path, 'web.txt'))).toBe(true)
    expect(await isThere(other.path)).toBe(true)

    const removed = await worktrees.remove(group, record, {
      branch: 'delete',
      expected: now,
      confirmed: true,
    })
    expect(removed.saved).toMatchObject([{ repo: web, count: 1 }])
    expect(saved(web)).toEqual([oid])
    expect(saved(api)).toEqual([])
    expect(await isThere(record.path)).toBe(false)
  })

  async function group(...names: string[]): Promise<{ root: string; record: WorktreeRecord }> {
    const root = path.join(dir, 'group')
    const repositories: string[] = []
    for (const name of names) repositories.push(await repository(`group/${name}`))
    const record = await worktrees.create({
      projectPath: root,
      repositories,
      projectRepositories: repositories,
      text: 'both',
      root: null,
      template: 'kettu/{slug}',
    })
    return { root, record }
  }

  it('asks again when a repository was added after the user looked (#10519)', async () => {
    const { root, record } = await group('api')
    const web = await repository('group/web')
    const shown = await worktrees.inspect(root, record)
    const added = await worktrees.addRepository({
      projectRoot: root,
      sessionCwd: record.path,
      record,
      repositoryPath: web,
    })
    const both = { ...record, repositories: [...record.repositories!, added] }
    const options = { branch: 'keep', confirmed: true } as const
    await expect(
      worktrees.remove(root, both, { ...options, expected: shown }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(added.path)).toBe(true)
    const now = await worktrees.inspect(root, both)
    await expect(
      worktrees.remove(root, record, { ...options, expected: now }),
    ).rejects.toMatchObject({ code: 'conflict' })

    // A client from before the repositories were sent.
    const older = { ...now }
    delete older.repositories
    await worktrees.remove(root, both, { ...options, expected: older })
    expect(await isThere(record.path)).toBe(false)
  })

  it('asks again once a branch without a commit has one (#10519)', () => {
    const state = {
      exists: true,
      branchExists: true,
      head: 'a'.repeat(40),
      uncommitted: 0,
      unpushed: 0,
      merged: true,
    }
    const unborn = { ...state, unsavedHead: true as const }
    const born = { ...unborn, checkout: 'b'.repeat(40) }
    const keyOf = (at: string): string => at
    expect(sameWorktreeState(unborn, unborn, keyOf)).toBe(true)
    expect(sameWorktreeState(born, unborn, keyOf)).toBe(false)
    expect(sameWorktreeState(born, born, keyOf)).toBe(true)
    // A client from before what is checked out was sent.
    expect(sameWorktreeState({ ...state, checkout: 'b'.repeat(40) }, state, keyOf)).toBe(true)
  })

  it('saves commits only of the repositories that go (#10532)', async () => {
    const { root, record } = await group('outer', 'outer/inner', 'web')
    const [outer, inner, web] = ['outer', 'inner', 'web'].map((name) =>
      record.repositories!.find((entry) => path.basename(entry.repo) === name)!,
    ) as [WorktreeRepositoryRecord, WorktreeRepositoryRecord, WorktreeRepositoryRecord]
    await writeFile(path.join(outer.repo, '.git', 'info', 'exclude'), 'inner\n')
    for (const entry of [outer, web]) {
      git(entry.path, 'checkout', '-q', '--detach')
      await commit(entry.path, 'loose.txt')
    }
    await writeFile(path.join(inner.path, 'draft.txt'), 'draft\n')
    const expected = await worktrees.inspect(root, record)
    const removed = await worktrees.remove(root, record, {
      branch: 'delete',
      expected,
      confirmed: true,
    })
    expect(removed.kept?.map((entry) => entry.path)).toEqual([inner.path, outer.path])
    expect(removed.saved).toMatchObject([{ repo: web.repo, count: 1 }])
    expect(saved(outer.repo)).toEqual([])
    expect(await isThere(path.join(outer.path, 'loose.txt'))).toBe(true)
    expect(await isThere(web.path)).toBe(false)
  })

  it('fails only for a stale entry it was asked about, with what git says (#10533)', async () => {
    const drive = path.join(dir, 'drive')
    await mkdir(drive)
    const own = await create('own')
    const other = await create('other')
    await rm(own.path, { recursive: true })
    await rm(other.path, { recursive: true })
    const stuck = (target: string) => (args: readonly string[]) =>
      args.includes('remove') && args.at(-1) === target
        ? { code: 128, stderr: 'fatal: failed to delete: Permission denied' }
        : undefined
    const prunes = (args: readonly string[]) =>
      args.includes('prune')
        ? { code: 0, stderr: 'error: failed to delete: Permission denied' }
        : undefined

    answer = prunes
    await expect(worktrees.recreate(project, own)).rejects.toThrow(/Permission denied/)
    expect(logs.join()).toContain(other.path)

    // With another one on a drive that is not there, each entry is dropped by itself.
    await create('away', path.join(drive, 'worktrees'))
    await rename(drive, path.join(dir, 'unplugged'))
    answer = stuck(own.path)
    await expect(worktrees.recreate(project, own)).rejects.toThrow(/Permission denied/)
    git(project, 'worktree', 'add', '-q', other.path, other.branch)
    await rm(other.path, { recursive: true })
    logs = []
    answer = stuck(other.path)
    await worktrees.recreate(project, own)
    expect(await isThere(path.join(own.path, 'a.txt'))).toBe(true)
    expect(logs).toEqual([expect.stringMatching(/other.*Permission denied/s)])
  })

  it('leaves a worktree on a drive that is not there alone', async () => {
    const drive = path.join(dir, 'drive')
    await mkdir(drive)
    const record = await create('away', path.join(drive, 'worktrees'))
    git(record.path, 'checkout', '-q', '--detach')
    const oid = await commit(record.path, 'away.txt')
    const nearby = await create('deleted by hand')
    git(nearby.path, 'checkout', '-q', '--detach')
    const other = await commit(nearby.path, 'hand.txt')
    await rm(nearby.path, { recursive: true })

    await rename(drive, path.join(dir, 'unplugged'))
    const away = await worktrees.inspect(project, record)
    expect(away).toMatchObject({ exists: false, unreachable: true, unsavedHead: true })
    await expect(
      worktrees.remove(project, record, { branch: 'delete', expected: away }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await worktrees.prune(project)
    expect(saved(project)).toEqual([other])

    await rename(path.join(dir, 'unplugged'), drive)
    expect(await worktrees.inspect(project, record)).toMatchObject({ exists: true, checkout: oid })
    expect(git(record.path, 'status', '--porcelain')).toBe('')
  })

  it('checks a worktree recorded through a link as any other (#10650)', async () => {
    const root = path.join(dir, 'worktrees')
    const made = await create('linked', root)
    await symlink(root, path.join(dir, 'link'), 'junction')
    const record = { ...made, path: path.join(dir, 'link', path.basename(made.path)) }
    await writeFile(path.join(made.path, 'draft.txt'), 'draft\n')
    const state = await worktrees.inspect(project, record)
    expect(state).toEqual(await worktrees.inspect(project, made))
    expect(state).toMatchObject({ exists: true, uncommitted: 1 })
    expect(state.unlisted).toBeUndefined()
    await expect(
      worktrees.remove(project, record, { branch: 'keep', expected: state }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(made.path, 'draft.txt'))).toBe(true)

    await worktrees.remove(project, record, { branch: 'keep', expected: state, confirmed: true })
    expect(await isThere(made.path)).toBe(false)
    expect(git(project, 'worktree', 'list', '--porcelain')).not.toContain(made.branch)
  })

  it('checks and removes a worktree that was moved, with a link in its place (#10650)', async () => {
    const record = await create('moved')
    const moved = path.join(dir, 'elsewhere')
    await rename(record.path, moved)
    await symlink(moved, record.path, 'junction')
    await writeFile(path.join(moved, 'draft.txt'), 'draft\n')
    const state = await worktrees.inspect(project, record)
    expect(state).toMatchObject({ exists: true, uncommitted: 1 })
    expect(state.unlisted).toBeUndefined()

    await worktrees.remove(project, record, { branch: 'keep', expected: state, confirmed: true })
    expect(await isThere(moved)).toBe(false)
    await expect(lstat(record.path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('never removes the project through a link to it (#10650)', async () => {
    const own = await create('project itself')
    const link = path.join(dir, 'link')
    await symlink(own.path, link, 'junction')
    const expected = await worktrees.inspect(own.path, { ...own, path: link })
    await expect(
      worktrees.remove(
        own.path,
        { ...own, path: link },
        { branch: 'keep', expected, confirmed: true },
      ),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await isThere(path.join(own.path, 'a.txt'))).toBe(true)
  })

  it('drops the refs after their 30 days, and no ref of anyone else', async () => {
    const record = await create('expiring')
    git(record.path, 'checkout', '-q', '--detach')
    const oid = await commit(record.path, 'old.txt')
    const expected = await worktrees.inspect(project, record)
    await worktrees.remove(project, record, { branch: 'delete', expected, confirmed: true })
    git(project, 'update-ref', 'refs/kettu/removed/mine', oid)
    at += 29 * DAY
    await worktrees.sweepSaved!(project)
    expect(saved(project)).toHaveLength(2)
    at += 2 * DAY
    await worktrees.sweepSaved!(project)
    expect(git(project, 'for-each-ref', '--format=%(refname)', 'refs/kettu/')).toBe(
      'refs/kettu/removed/mine',
    )
  })
})
