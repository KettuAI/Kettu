import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_WORKTREE_SETTINGS } from '@shared/git'
import type { Platform } from '@shared/platform'
import { createExec, type Exec, type ExecResult } from '../git/exec'
import type { WorktreeGit } from './api'
import { createWorktreeGit } from './git'
import { WorktreeManager } from './manager'
import { worktreeTurns } from './turns'

const PLATFORM = process.platform as Platform
const ENV = {
  LC_ALL: 'C',
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), 'kettu-no-gitconfig'),
  GIT_CONFIG_SYSTEM: path.join(tmpdir(), 'kettu-no-gitconfig'),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}
/** Each test runs dozens of git commands, which takes a while on a busy computer. */
const LONG = 60_000

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...ENV },
    encoding: 'utf8',
    stdio: 'pipe',
  })
}

function gate(): { opened: Promise<void>; open(): void } {
  let open!: () => void
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open }
}

const isAdd = (args: readonly string[]): boolean =>
  args.includes('worktree') && args.includes('add')

describe('changes to the worktrees of one repository', () => {
  const real = createExec(() => ({ ...process.env, ...ENV })).exec
  let dir: string
  let repoA: string
  let repoB: string

  async function repository(name: string): Promise<string> {
    const repo = path.join(dir, name)
    await mkdir(repo)
    git(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'first')
    return repo
  }

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-turns-')))
    repoA = await repository('repo-a')
    repoB = await repository('repo-b')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  /** A service over real git, whose commands `around` may hold back, answer or look at. */
  function service(
    around: (
      args: readonly string[],
      cwd: string,
      run: () => Promise<ExecResult>,
    ) => Promise<ExecResult>,
  ): WorktreeGit {
    const exec: Exec = (file, args, options) =>
      around(args, options.cwd ?? '', () => real(file, args, options))
    return createWorktreeGit({
      exec,
      platform: PLATFORM,
      homeDir: path.join(dir, 'home'),
      addRetryDelaysMs: [5, 5, 5],
    })
  }

  /** The most changes under way at once, over everything the service runs. */
  function counted(): { worktrees: WorktreeGit; most(): number; adds(): number } {
    let running = 0
    let most = 0
    let adds = 0
    const worktrees = service(async (args, _cwd, run) => {
      const at = args.indexOf('worktree')
      if (at < 0 || !['add', 'remove', 'prune'].includes(args[at + 1]!)) return run()
      if (isAdd(args)) adds++
      most = Math.max(most, ++running)
      try {
        return await run()
      } finally {
        running--
      }
    })
    return { worktrees, most: () => most, adds: () => adds }
  }

  const request = (projectPath: string, text: string) => ({
    projectPath,
    text,
    root: null,
    base: 'main',
    template: 'kettu/{slug}',
  })

  it(
    'adds several at once and removes one in between, one after another',
    async () => {
      const { worktrees, most } = counted()
      const old = await worktrees.create(request(repoA, 'old one'))
      const expected = await worktrees.inspect(repoA, old)
      const adds = [1, 2, 3].map((n) => worktrees.create(request(repoA, `task ${n}`)))
      const removal = worktrees.remove(repoA, old, { branch: 'delete', expected })
      const same = [1, 2, 3].map(() => worktrees.create(request(repoA, 'same name')))
      const records = await Promise.all([...adds, ...same])

      expect(await removal).toEqual({ branchDeleted: true })
      expect(most()).toBe(1)
      expect(records.map((record) => record.branch).sort()).toEqual([
        'kettu/same-name',
        'kettu/same-name-2',
        'kettu/same-name-3',
        'kettu/task-1',
        'kettu/task-2',
        'kettu/task-3',
      ])
      expect(git(repoA, 'worktree', 'list').trim().split('\n')).toHaveLength(7)
      for (const record of records) expect(git(record.path, 'status', '--porcelain')).toBe('')
    },
    LONG,
  )

  it(
    'shares one line between two worktrees, single and multi-repository ones alike',
    async () => {
      const { worktrees, most } = counted()
      const one = await worktrees.create(request(repoA, 'one'))
      const two = await worktrees.create(request(repoA, 'two'))
      const folder = {
        ...request(dir, 'folder'),
        projectRoot: dir,
        projectRepositories: [repoA],
        repositories: [repoA],
      }
      const records = await Promise.all([
        worktrees.create(request(one.path, 'from one')),
        worktrees.create(request(two.path, 'from two')),
        worktrees.create(folder),
        worktrees.create(request(repoA, 'from main')),
        worktrees.prune(one.path),
      ])
      expect(most()).toBe(1)
      expect(records[2]!.repositories).toHaveLength(1)
      expect(git(repoA, 'worktree', 'list').trim().split('\n')).toHaveLength(7)
    },
    LONG,
  )

  it(
    'does not hold up another repository, and goes on after a failure',
    async () => {
      const held = gate()
      const started = gate()
      let first = true
      const worktrees = service(async (args, cwd, run) => {
        if (!first || cwd !== repoA || !isAdd(args)) return run()
        first = false
        started.open()
        await held.opened
        return { code: null, stdout: '', stderr: '', failure: 'timeout', message: 'timed out' }
      })
      const failing = worktrees.create(request(repoA, 'slow'))
      const outcome = failing.catch((error: unknown) => error)
      await started.opened
      let nextDone = false
      const next = worktrees.create(request(repoA, 'next')).then((record) => {
        nextDone = true
        return record
      })
      expect((await worktrees.create(request(repoB, 'other'))).branch).toBe('kettu/other')
      expect(nextDone).toBe(false)
      held.open()
      expect(await outcome).toMatchObject({ code: 'git_error' })
      expect((await next).branch).toBe('kettu/next')
    },
    LONG,
  )

  it(
    'does not wait for the copy or the setup command of an earlier one',
    async () => {
      const held = gate()
      const settingUp = gate()
      const plain = service((_args, _cwd, run) => run())
      const manager = new WorktreeManager({
        git: {
          ...plain,
          runSetup: async () => {
            settingUp.open()
            await held.opened
            return { exitCode: 0, timedOut: false, tail: '' }
          },
        },
        platform: PLATFORM,
        settings: () => ({ ...DEFAULT_WORKTREE_SETTINGS, setup: 'slow' }),
        root: () => null,
        env: async () => process.env,
        log: () => {},
      })
      const first = await manager.create(repoA, { base: 'main', text: 'first' })
      let ready = false
      const preparing = manager.prepare(repoA, first, () => {}).then(() => (ready = true))
      await settingUp.opened
      await manager.create(repoA, { base: 'main', text: 'second' })
      expect(ready).toBe(false)
      held.open()
      await preparing
    },
    LONG,
  )

  it(
    'checks a worktree once its turn to be removed has come',
    async () => {
      let held: ReturnType<typeof gate> | null = null
      const worktrees = service(async (args, _cwd, run) => {
        if (isAdd(args)) await held?.opened
        return run()
      })
      const record = await worktrees.create(request(repoA, 'kept'))
      const expected = await worktrees.inspect(repoA, record)

      held = gate()
      const adding = worktrees.create(request(repoA, 'another'))
      const removal = worktrees
        .remove(repoA, record, { branch: 'delete', expected, onlySettled: true })
        .catch((error: unknown) => error)
      await writeFile(path.join(record.path, 'late.txt'), 'late\n')
      held.open()
      await adding
      expect(await removal).toMatchObject({ code: 'conflict' })
      expect(existsSync(path.join(record.path, 'late.txt'))).toBe(true)
      await rm(path.join(record.path, 'late.txt'))

      // The same for a session that went on: asked last, and nothing is deleted.
      let asked = 0
      await expect(
        worktrees.remove(repoA, record, {
          branch: 'delete',
          expected,
          onlySettled: true,
          stillWanted: () => ++asked === 0,
        }),
      ).rejects.toMatchObject({ code: 'conflict' })
      expect(asked).toBe(1)
      expect(existsSync(record.path)).toBe(true)
      expect(git(repoA, 'branch', '--list', record.branch)).toContain(record.branch)
    },
    LONG,
  )

  describe('beside another program', () => {
    let record: string
    let content: string

    /** Leaves the record of a worktree as `git worktree add` has it for a moment: still empty. */
    beforeEach(() => {
      git(repoA, 'worktree', 'add', '-q', '-b', 'theirs', path.join(dir, 'theirs'))
      record = path.join(repoA, '.git', 'worktrees', 'theirs', 'commondir')
      content = readFileSync(record, 'utf8')
      writeFileSync(record, '')
    })

    it(
      'tries an add again once the other worktree can be read',
      async () => {
        let adds = 0
        const worktrees = service(async (args, _cwd, run) => {
          const result = await run()
          if (isAdd(args) && ++adds === 1) {
            expect(result.stderr).toContain('commondir')
            writeFileSync(record, content)
          }
          return result
        })
        const created = await worktrees.create(request(repoA, 'mine'))
        expect(adds).toBe(2)
        // The branch the first attempt made is gone, so its name is free again.
        expect(created.branch).toBe('kettu/mine')
        expect(git(repoA, 'branch', '--list', 'kettu/*').trim().split('\n')).toHaveLength(1)
        expect(git(path.join(dir, 'theirs'), 'status', '--porcelain')).toBe('')
      },
      LONG,
    )

    it(
      'makes a worktree again from its branch the same way',
      async () => {
        writeFileSync(record, content)
        let adds = 0
        let breakAt = 0
        const worktrees = service(async (args, _cwd, run) => {
          if (!isAdd(args)) return run()
          if (++adds === breakAt) writeFileSync(record, '')
          const result = await run()
          writeFileSync(record, content)
          return result
        })
        const created = await worktrees.create(request(repoA, 'again'))
        await rm(created.path, { recursive: true })
        breakAt = adds + 1
        await worktrees.recreate(repoA, created)
        expect(adds).toBe(3)
        expect(git(created.path, 'branch', '--show-current').trim()).toBe(created.branch)
      },
      LONG,
    )

    it(
      'reports the error once the tries are used up, and lets the next one go on',
      async () => {
        let adds = 0
        const worktrees = service((args, _cwd, run) => {
          if (isAdd(args)) adds++
          return run()
        })
        const failed = await worktrees.create(request(repoA, 'mine')).catch((e: unknown) => e)
        expect(failed).toMatchObject({
          code: 'git_error',
          message: expect.stringMatching(/git worktree add: .*failed to read .*commondir/s),
        })
        expect(adds).toBe(1)
        expect(existsSync(path.join(dir, 'theirs', 'a.txt'))).toBe(true)
        expect(existsSync(path.join(dir, 'repo-a-worktrees', 'kettu-mine'))).toBe(false)
        writeFileSync(record, content)
        expect((await worktrees.create(request(repoA, 'next'))).branch).toBe('kettu/next')
      },
      LONG,
    )

    it(
      'uses up its tries, and clears its branch after the last, when records keep getting in the way',
      async () => {
        let adds = 0
        const worktrees = service(async (args, _cwd, run) => {
          if (!isAdd(args)) return run()
          adds++
          writeFileSync(record, '')
          const result = await run()
          writeFileSync(record, content)
          return result
        })
        await expect(worktrees.create(request(repoA, 'mine'))).rejects.toMatchObject({
          code: 'git_error',
        })
        expect(adds).toBe(4)
        expect(git(repoA, 'branch', '--list', 'kettu/*')).toBe('')
        expect(git(repoA, 'worktree', 'list')).toContain('theirs')
      },
      LONG,
    )

    it(
      'never deletes a branch that someone worked on meanwhile',
      async () => {
        const worktrees = service(async (args, _cwd, run) => {
          const result = await run()
          if (isAdd(args)) {
            writeFileSync(record, content)
            const tree = git(repoA, 'rev-parse', 'main^{tree}').trim()
            const work = git(repoA, 'commit-tree', '-p', 'main', '-m', 'work', tree).trim()
            git(repoA, 'update-ref', 'refs/heads/kettu/mine', work)
          }
          return result
        })
        await expect(worktrees.create(request(repoA, 'mine'))).rejects.toMatchObject({
          code: 'git_error',
        })
        expect(git(repoA, 'log', '-1', '--format=%s', 'kettu/mine').trim()).toBe('work')
      },
      LONG,
    )

    it(
      'does not try again after any other failure',
      async () => {
        writeFileSync(record, content)
        let adds = 0
        const worktrees = service(async (args, _cwd, run) => {
          if (!isAdd(args)) return run()
          adds++
          const stderr = 'fatal: could not create leading directories: No space left on device\n'
          return { code: 128, stdout: '', stderr, failure: null, message: '' }
        })
        await expect(worktrees.create(request(repoA, 'mine'))).rejects.toMatchObject({
          code: 'git_error',
        })
        expect(adds).toBe(1)
      },
      LONG,
    )
  })
})

describe('worktreeTurns', () => {
  it('runs a change within a turn that holds its repository, and never deadlocks', async () => {
    const inTurn = worktreeTurns(async (repo) => `turns-test:${repo}`)
    const order: string[] = []
    const both = (name: string, repos: string[]) =>
      inTurn(repos, async () => {
        order.push(`${name} starts`)
        await inTurn([repos[1]!], async () => {
          await new Promise((resolve) => setTimeout(resolve, 5))
        })
        order.push(`${name} ends`)
      })
    await Promise.all([both('first', ['a', 'b']), both('second', ['b', 'a'])])
    expect(order).toEqual(['first starts', 'first ends', 'second starts', 'second ends'])

    await expect(inTurn(['a'], () => inTurn(['b'], async () => {}))).rejects.toThrow()
    expect(await inTurn(['a', 'b'], async () => 'free')).toBe('free')
  })
})
