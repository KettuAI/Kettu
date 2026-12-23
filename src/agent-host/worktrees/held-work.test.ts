import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { worktreeHolds } from './held-work'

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
    worktrees = createWorktreeGit({
      exec: createExec(() => ({ ...process.env, ...ENV })).exec,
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
