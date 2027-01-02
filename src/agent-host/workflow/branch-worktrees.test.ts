import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import type { TaskLeftWorktree } from '@shared/workflow'
import { createExec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import { createWorktreeGit } from '../worktrees/git'
import { BranchWorktrees, keptWorktrees, taskWorktreeRemoval } from './branch-worktrees'
import { createTaskGit } from './git'
import type { LaneRecord, TaskRecord } from './model'
import { abortWorktreeMerge, mergeWorktreeBranch, worktreeMergeState } from './worktree-git'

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
  let closed: string[]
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
    closed = []
    const worktrees = taskWorktreeRemoval(
      createWorktreeGit({
        exec: createExec(() => ({ ...process.env, ...ENV })).exec,
        platform: process.platform as Platform,
        homeDir: path.join(dir, 'home'),
      }),
      {
        worktreeUsers: (folder) => (others.has(folder) ? [{}] : []),
        usersBesideTask: (folder) => (others.has(folder) ? ['s-other'] : []),
        closeUsers: async (folder) => void closed.push(folder),
      },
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

    // Agreed to, the clean repository goes and the other still stays on disk; where the commits of
    // the one that went are kept is told all the same (#10532).
    git(entries[0]!.path, 'checkout', '-q', '--detach')
    await commit(entries[0]!.path, 'loose.txt')
    const shown = await branches.inspect(record, 'l1')
    expect(await branches.removeKept(record, 'l1', shown!)).toMatchObject({
      removed: false,
      kept: holds,
      saved: [{ repo, count: 1 }],
    })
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

  it('skips removing an abandoned lane that is restored to open before cleanup acquires the lock (#14761)', async () => {
    const restored = worktree('restored')
    const record = task(lane('l1', restored, 'abandoned'))
    let releaseLock!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const gated = new BranchWorktrees({
      worktrees: () => ({
        remove: async () => {
          throw new Error('remove must not run for a restored lane')
        },
        inspect: async () => {
          throw new Error('Not inspected')
        },
      }),
      tasks,
      locked: async (run) => {
        await gate
        return run()
      },
      save: () => {
        saves += 1
      },
      log: () => {},
    })

    const cleaning = gated.clean(record)
    record.status = 'running'
    record.lanes[0]!.state = 'open'
    releaseLock()
    await cleaning

    expect(record.lanes[0]!.state).toBe('open')
    expect(await isThere(restored.path)).toBe(true)
    expect(saves).toBe(0)
  })

  it('passes stillWanted to remove() so reopening a lane mid-removal aborts deletion (#14761)', async () => {
    const reopened = worktree('reopened')
    const record = task(lane('l1', reopened, 'abandoned'))
    const tasks = new Map([[record.id, record]])
    let sawStillWanted = false
    let stillWantedResult: boolean | undefined
    const gated = new BranchWorktrees({
      worktrees: () => ({
        remove: async (_target, _branch, _expected, stillWanted) => {
          sawStillWanted = Boolean(stillWanted)
          // Simulate changeOutcome() reopening the task and lane while remove() is running.
          record.status = 'running'
          record.lanes[0]!.state = 'open'
          stillWantedResult = stillWanted?.()
          if (stillWanted && !stillWanted()) {
            return {
              removed: false,
              kept: [{ repo, path: reopened.path, why: 'failed', message: 'cancelled' }],
            }
          }
          return { removed: true }
        },
        inspect: async () => {
          throw new Error('Not inspected')
        },
      }),
      tasks,
      locked: async (run) => run(),
      save: () => {
        saves += 1
      },
      log: () => {},
    })

    await gated.clean(record)

    expect(sawStillWanted).toBe(true)
    expect(stillWantedResult).toBe(false)
    expect(record.lanes[0]!.state).toBe('open')
    expect(await isThere(reopened.path)).toBe(true)
    expect(saves).toBe(0)
  })

  it('returns false from stillWanted when a merged lane changes to abandoned mid-removal (#14761)', async () => {
    const merged = worktree('merged-to-abandoned')
    const record = task(lane('l1', merged, 'merged'))
    const tasks = new Map([[record.id, record]])
    let stillWantedResult: boolean | undefined
    const gated = new BranchWorktrees({
      worktrees: () => ({
        remove: async (_target, branch, _expected, stillWanted) => {
          expect(branch).toBe('delete')
          record.lanes[0]!.state = 'abandoned'
          stillWantedResult = stillWanted?.()
          return {
            removed: false,
            kept: [{ repo, path: merged.path, why: 'failed', message: 'cancelled' }],
          }
        },
        inspect: async () => {
          throw new Error('Not inspected')
        },
      }),
      tasks,
      locked: async (run) => run(),
      save: () => {
        saves += 1
      },
      log: () => {},
    })

    await gated.clean(record)

    expect(stillWantedResult).toBe(false)
    expect(record.lanes[0]!.state).toBe('abandoned')
    expect(saves).toBe(0)
  })

  it('settles lane 1 in memory before lane 2 finishes removal while saving once (#14761)', async () => {
    const first = worktree('first')
    const second = worktree('second')
    const record = task(lane('l1', first, 'abandoned'), lane('l2', second, 'abandoned'))
    const tasks = new Map([[record.id, record]])
    let lane1StateDuringLane2: string | undefined
    const gated = new BranchWorktrees({
      worktrees: () => ({
        remove: async (target) => {
          if (target.record.path === second.path) {
            lane1StateDuringLane2 = record.lanes[0]!.state
          }
          return { removed: true }
        },
        inspect: async () => {
          throw new Error('Not inspected')
        },
      }),
      tasks,
      locked: async (run) => run(),
      save: () => {
        saves += 1
      },
      log: () => {},
    })

    await gated.clean(record)

    expect(lane1StateDuringLane2).toBe('removed')
    expect(record.lanes.map((l) => l.state)).toEqual(['removed', 'removed'])
    expect(saves).toBe(1)
  })

  describe('left when the task is deleted (#10204)', () => {
    const stay = (list: TaskLeftWorktree[]) =>
      list.map((entry) => ({
        lane: entry.lane,
        path: entry.path,
        why: entry.holds.map((hold) => hold.why),
        removable: entry.state !== undefined,
      }))

    it('lists every worktree on disk with why it is there, and none that is gone', async () => {
      const main = worktree('task')
      const dirty = worktree('dirty', 'task')
      const clean = worktree('clean', 'task')
      const gone = worktree('gone', 'task')
      await writeFile(path.join(dirty.path, 'draft.txt'), 'draft\n')
      await rm(gone.path, { recursive: true })
      const record = task(
        lane('main', main, 'open'),
        lane('l1', dirty, 'abandoned'),
        lane('l2', clean, 'abandoned'),
        lane('l3', gone, 'abandoned'),
        lane('l4', worktree('earlier'), 'removed'),
      )
      const left = await branches.left(record)
      expect(stay(left)).toEqual([
        { lane: 'l1', path: dirty.path, why: ['uncommitted'], removable: true },
        { lane: 'l2', path: clean.path, why: [], removable: true },
        { lane: 'main', path: main.path, why: [], removable: true },
      ])
      expect(left.map((entry) => entry.own)).toEqual([undefined, undefined, true])
      expect(left[0]!.state).toMatchObject({ uncommitted: 1 })

      record.status = 'running'
      expect(await branches.left(record)).toEqual([])
    })

    it('keeps in the list what is on a drive that is away', async () => {
      const main = worktree('task')
      const record = task(lane('main', main, 'open'))
      await rename(path.join(dir, 'drive'), path.join(dir, 'away'))
      expect(stay(await branches.left(record))).toEqual([
        { lane: 'main', path: main.path, why: ['unknown'], removable: false },
      ])
    })

    it('keeps in the list what cannot be checked, with the reason', async () => {
      const main = worktree('task')
      const record = task(lane('main', main, 'open'))
      await writeFile(path.join(repo, '.git', 'config'), '[broken\n')
      const [entry] = await branches.left(record)
      expect(entry).toMatchObject({ lane: 'main', path: main.path, holds: [] })
      expect(entry!.unchecked).toMatch(/config/)
      expect(entry!.state).toBeUndefined()
    })

    it('leaves alone what a session outside the task works in', async () => {
      const main = worktree('task')
      const record = task(lane('main', main, 'open'))
      const [before] = await branches.left(record)
      others.add(main.path)
      const [entry] = await branches.left(record)
      expect(entry).toMatchObject({ others: 1 })
      expect(entry!.state).toBeUndefined()
      await expect(branches.removeKept(record, 'main', before!.state!)).rejects.toMatchObject({
        code: 'conflict',
      })
      expect(await isThere(main.path)).toBe(true)
      expect(closed).toEqual([])
    })

    it('removes the task’s own as it was shown, and leaves its branch', async () => {
      const main = worktree('task')
      await commit(main.path, 'work.txt')
      const oid = git(main.path, 'rev-parse', 'HEAD')
      const record = task(lane('main', main, 'open'))
      const [shown] = await branches.left(record)
      expect(shown!.holds).toMatchObject([{ why: 'unpushed', count: 1 }])

      await writeFile(path.join(main.path, 'later.txt'), 'later\n')
      await expect(branches.removeKept(record, 'main', shown!.state!)).rejects.toMatchObject({
        code: 'conflict',
      })
      expect(await isThere(path.join(main.path, 'later.txt'))).toBe(true)

      const [again] = await branches.left(record)
      expect(await branches.removeKept(record, 'main', again!.state!)).toEqual({ removed: true })
      expect(closed).toContain(main.path)
      expect(await isThere(main.path)).toBe(false)
      expect(git(repo, 'rev-parse', 'task')).toBe(oid)
      expect(await branches.left(record)).toEqual([])
    })

    it('does not call the task’s own work safe because a parallel branch has it', async () => {
      const main = worktree('task')
      await commit(main.path, 'work.txt')
      const other = worktree('other', 'task')
      const record = task(lane('main', main, 'open'), lane('l1', other, 'abandoned'))
      const own = (await branches.left(record)).find((entry) => entry.own)
      expect(own!.state).toMatchObject({ unpushed: 1, merged: false })
    })
  })

  it('gives up a merge that conflicts, which leaves the folder as it was', async () => {
    const taskGit = createTaskGit(createExec(() => ({ ...process.env, ...ENV })).exec)
    const main = worktree('task')
    const front = worktree('task-front')
    for (const [at, text] of [
      [main.path, 'main'],
      [front.path, 'front'],
    ] as const) {
      await writeFile(path.join(at, 'a.txt'), text)
      git(at, 'commit', '-q', '-am', text)
    }
    await writeFile(path.join(main.path, 'draft.txt'), 'not committed')
    const head = git(main.path, 'rev-parse', 'HEAD')

    const result = await mergeWorktreeBranch(taskGit, main, front, 'Merge task-front')
    expect(result).toEqual({ merged: false, conflicts: ['a.txt'], error: null })
    await abortWorktreeMerge(taskGit, main)

    expect(await worktreeMergeState(taskGit, main)).toEqual({ merging: false, conflicts: [] })
    expect(git(main.path, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(main.path, 'status', '--porcelain')).toBe('?? draft.txt')
    expect(git(main.path, 'show', 'HEAD:a.txt')).toBe('main')
    // Without one, it does nothing.
    await abortWorktreeMerge(taskGit, main)
  })
})
