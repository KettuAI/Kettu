import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { BranchWorktrees, keptWorktrees, taskWorktreeRemoval } from './branch-worktrees'
import type { LaneRecord, TaskRecord } from './model'

const ENV = {
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env, ...ENV }
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
}

async function commit(cwd: string, file: string): Promise<void> {
  await writeFile(path.join(cwd, file), `${file}\n`)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `add ${file}`)
}

const isThere = (target: string): Promise<boolean> =>
  stat(target).then(
    () => true,
    () => false,
  )

describe('the worktrees of parallel branches', { timeout: 60_000 }, () => {
  let dir: string
  let repo: string
  let tasks: Map<string, TaskRecord>
  let saves: number
  let others: Set<string>
  let branches: BranchWorktrees

  async function repository(at: string): Promise<string> {
    await mkdir(at, { recursive: true })
    git(at, 'init', '-q', '-b', 'main')
    await commit(at, 'a.txt')
    return at
  }

  function worktree(branch: string, from = 'main'): WorktreeRecord {
    const at = path.join(dir, 'drive', branch)
    git(repo, 'worktree', 'add', '-q', '-b', branch, at, from)
    const baseOid = git(at, 'rev-parse', 'HEAD')
    return { path: at, branch, base: baseOid, baseOid }
  }

  const lane = (id: string, record: WorktreeRecord, state: LaneRecord['state']): LaneRecord => ({
    id,
    parent: id === 'main' ? null : 'main',
    worktree: record,
    base: null,
    state,
    createdAt: 0,
  })

  function task(...lanes: LaneRecord[]): TaskRecord {
    const record = { id: 't-1', status: 'done', projectPath: repo, lanes } as unknown as TaskRecord
    tasks.set(record.id, record)
    return record
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-branches-')))
    repo = await repository(path.join(dir, 'project'))
    tasks = new Map()
    saves = 0
    others = new Set()
    const worktrees = taskWorktreeRemoval(
      createWorktreeGit({
        exec: createExec(() => ({ ...process.env, ...ENV })).exec,
        platform: process.platform as Platform,
        homeDir: path.join(dir, 'home'),
      }),
      (folder) => (others.has(folder) ? [{}] : []),
    )
    branches = new BranchWorktrees({
      worktrees: () => worktrees,
      tasks,
      locked: async (run) => run(),
      save: () => {
        saves += 1
      },
      log: () => {},
    })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('removes a branch merged into the task and keeps one that holds work, saying why', async () => {
    const main = worktree('task')
    const merged = worktree('merged', 'task')
    const dirty = worktree('dirty', 'task')
    const ahead = worktree('ahead', 'task')
    await commit(merged.path, 'b.txt')
    git(main.path, 'merge', '-q', '--no-ff', '-m', 'merge', 'merged')
    await writeFile(path.join(dirty.path, 'draft.txt'), 'draft\n')
    await commit(ahead.path, 'c.txt')
    const record = task(
      lane('main', main, 'open'),
      lane('l1', merged, 'merged'),
      lane('l2', dirty, 'abandoned'),
      lane('l3', ahead, 'abandoned'),
    )

    await branches.clean(record)

    expect(record.lanes.map((entry) => entry.state)).toEqual([
      'open',
      'removed',
      'abandoned',
      'abandoned',
    ])
    expect(await isThere(merged.path)).toBe(false)
    expect(await isThere(path.join(dirty.path, 'draft.txt'))).toBe(true)
    expect(keptWorktrees(record)).toEqual([
      {
        lane: 'l2',
        path: dirty.path,
        branch: 'dirty',
        holds: [{ repo, path: dirty.path, why: 'uncommitted', count: 1 }],
      },
      {
        lane: 'l3',
        path: ahead.path,
        branch: 'ahead',
        holds: [{ repo, path: ahead.path, why: 'unpushed', count: 1 }],
      },
    ])
    expect(saves).toBe(1)
  })

  it('removes a kept worktree only as the user was shown it', async () => {
    const dirty = worktree('dirty')
    await writeFile(path.join(dirty.path, 'draft.txt'), 'draft\n')
    const record = task(lane('l1', dirty, 'abandoned'))
    await branches.clean(record)

    const shown = await branches.inspect(record, 'l1')
    await writeFile(path.join(dirty.path, 'more.txt'), 'more\n')
    await expect(branches.removeKept(record, 'l1', shown!)).rejects.toMatchObject({
      code: 'conflict',
    })
    expect(await isThere(dirty.path)).toBe(true)

    const again = await branches.inspect(record, 'l1')
    expect(await branches.removeKept(record, 'l1', again!)).toEqual({ removed: true })
    expect(await isThere(dirty.path)).toBe(false)
    expect(keptWorktrees(record)).toEqual([])
  })

  it('does not call a worktree removed while one of its repositories stays', async () => {
    const second = await repository(path.join(dir, 'second'))
    const folder = path.join(dir, 'drive', 'both')
    const entries = [repo, second].map((from) => {
      const at = path.join(folder, path.basename(from))
      git(from, 'worktree', 'add', '-q', '-b', 'both', at, 'main')
      return { repo: from, path: at, base: 'main', baseOid: git(from, 'rev-parse', 'main') }
    })
    await writeFile(path.join(entries[1]!.path, 'draft.txt'), 'draft\n')
    const { baseOid } = entries[0]!
    const both = { path: folder, branch: 'both', base: 'main', baseOid, repositories: entries }
    const record = task(lane('l1', both, 'abandoned'))

    await branches.clean(record)
    expect(record.lanes[0]!.state).toBe('abandoned')
    const holds = [{ repo: second, path: entries[1]!.path, why: 'uncommitted', count: 1 }]
    expect(keptWorktrees(record)[0]!.holds).toEqual(holds)

    // Agreed to, the clean repository goes and the other still stays on disk.
    const shown = await branches.inspect(record, 'l1')
    expect(await branches.removeKept(record, 'l1', shown!)).toEqual({ removed: false, kept: holds })
    expect(record.lanes[0]!.state).toBe('abandoned')
    expect(await isThere(path.join(entries[1]!.path, 'draft.txt'))).toBe(true)
  })

  it('takes back "removed" at a start only from folders that are certainly there', async () => {
    const dirty = worktree('dirty')
    await writeFile(path.join(dirty.path, 'draft.txt'), 'draft\n')
    const taken = worktree('taken')
    others.add(taken.path)
    const gone = worktree('gone')
    git(repo, 'worktree', 'remove', gone.path)
    const record = task(
      lane('l1', dirty, 'removed'),
      lane('l2', taken, 'removed'),
      lane('l3', gone, 'removed'),
    )
    const states = (): string[] => record.lanes.map((entry) => entry.state)

    // The drive they are on is not connected.
    await rename(path.join(dir, 'drive'), path.join(dir, 'away'))
    await branches.reconcile()
    expect(states()).toEqual(['removed', 'removed', 'removed'])
    expect(saves).toBe(0)

    await rename(path.join(dir, 'away'), path.join(dir, 'drive'))
    await branches.reconcile()
    expect(states()).toEqual(['abandoned', 'removed', 'removed'])
    expect(keptWorktrees(record).map((entry) => entry.lane)).toEqual(['l1'])
  })

  it('keeps an unfinished removal while the drive is away', async () => {
    const clean = worktree('clean')
    const record = task(lane('l1', clean, 'abandoned'))
    await rename(path.join(dir, 'drive'), path.join(dir, 'away'))
    await branches.reconcile()
    expect(record.lanes[0]!.state).toBe('abandoned')
    expect(keptWorktrees(record)[0]!.holds[0]!.why).toBe('unknown')

    await rename(path.join(dir, 'away'), path.join(dir, 'drive'))
    await branches.reconcile()
    expect(record.lanes[0]!.state).toBe('removed')
    expect(await isThere(clean.path)).toBe(false)
  })
})
