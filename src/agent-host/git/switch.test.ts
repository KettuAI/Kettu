import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isSwitchBranchFailure } from '@shared/git-switch'
import { HostError } from '../errors'
import { readChanges } from './details'
import { createExec, type Exec } from './exec'
import { readStashes } from './stash'
import {
  createBranchInWorktree,
  executeSwitchBranch,
  parseSwitchOverwriteError,
  parseWorktreeUsedError,
} from './switch'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
}

interface RepoFixture {
  root: string
  repo: string
  calls: { file: string; args: readonly string[] }[]
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(options: { initialCommit?: boolean } = {}): Promise<RepoFixture> {
  const { initialCommit = true } = options
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-switch-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)
  if (initialCommit) {
    await mkdir(path.join(repo, 'src/orders'), { recursive: true })
    await writeFile(path.join(repo, 'src/orders/refund.ts'), 'export const v = 1\n')
    await writeFile(path.join(repo, 'src/orders/types.ts'), 'export type Id = string\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Initial commit')
  }

  const calls: { file: string; args: readonly string[] }[] = []
  const runner = createExec(() => ENV)
  const exec: Exec = (file, args, opts) => {
    calls.push({ file, args: [...args] })
    return runner.exec(file, args, opts)
  }

  return {
    root,
    repo,
    calls,
    exec,
    async cleanup() {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('parseSwitchOverwriteError and parseWorktreeUsedError', () => {
  it('parses tracked, untracked, mixed, and octal-quoted paths accurately', () => {
    const log = [
      'error: Your local changes to the following files would be overwritten by checkout:',
      '\tsrc/orders/refund.ts',
      '\t"src/orders/\\344\\270\\255\\346\\226\\207.ts"',
      'Please commit your changes or stash them before you switch branches.',
      'error: The following untracked working tree files would be overwritten by checkout:',
      '\tsrc/orders/new.ts',
      'Please move or remove them before you switch branches.',
      'Aborting',
    ].join('\n')

    expect(parseSwitchOverwriteError(log)).toEqual({
      files: [
        { path: 'src/orders/refund.ts', untracked: false },
        { path: 'src/orders/中文.ts', untracked: false },
        { path: 'src/orders/new.ts', untracked: true },
      ],
      hasUntracked: true,
    })
  })

  it('parses worktree checkout conflicts from both modern and legacy git messages', () => {
    expect(
      parseWorktreeUsedError(
        "fatal: 'fix/money' is already used by worktree at '/tmp/wt/atlas-money'",
      ),
    ).toEqual({ branch: 'fix/money', worktree: '/tmp/wt/atlas-money' })
    expect(
      parseWorktreeUsedError("fatal: 'fix/money' is already checked out at '/tmp/wt/atlas-money'"),
    ).toEqual({ branch: 'fix/money', worktree: '/tmp/wt/atlas-money' })
  })
})

describe('executeSwitchBranch', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rejects invalid branch names with specific problem codes before spawning git', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const invalidCases: [string, string][] = [
      ['', 'empty'],
      ['-bad', 'dash'],
      ['HEAD', 'reserved'],
      ['@', 'reserved'],
      ['my branch', 'space'],
      ['feat~1', 'special'],
      ['feat..other', 'dots'],
      ['feat@{0}', 'atBrace'],
      ['feat//bad', 'emptyComponent'],
      ['feat.', 'endsDot'],
      ['feat/.hidden', 'componentDot'],
      ['feat/a.lock', 'componentLock'],
    ]

    for (const [name, expectedProblem] of invalidCases) {
      fixture.calls.length = 0
      let caught: unknown
      try {
        await executeSwitchBranch(fixture.exec, fixture.repo, { branch: name, create: true })
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(HostError)
      const hostErr = caught as HostError
      expect(hostErr.code).toBe('invalid_params')
      expect(isSwitchBranchFailure(hostErr.data)).toBe(true)
      expect(hostErr.data).toEqual({
        reason: 'invalidBranchName',
        branch: name,
        problem: expectedProblem,
      })
      expect(fixture.calls).toEqual([])
    }
  })

  it('reports every tracked, untracked, and Unicode file that switching would overwrite with diff stats', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'switch', '-q', '-c', 'feat/other')
    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'export const v = 2\n')
    await writeFile(path.join(fixture.repo, 'src/orders/说明.ts'), 'export const zh = 2\n')
    await writeFile(path.join(fixture.repo, 'src/orders/fresh.ts'), 'export const fresh = 1\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Other branch changes')

    gitSync(fixture.repo, 'switch', '-q', 'main')
    await writeFile(
      path.join(fixture.repo, 'src/orders/refund.ts'),
      'export const v = 99\nexport const extra = true\n',
    )
    await writeFile(path.join(fixture.repo, 'src/orders/说明.ts'), 'local zh\n')
    await writeFile(path.join(fixture.repo, 'src/orders/fresh.ts'), 'local untracked\n')

    let caught: unknown
    try {
      await executeSwitchBranch(fixture.exec, fixture.repo, {
        branch: 'feat/other',
        create: false,
        readChanges: () => readChanges(fixture.exec, fixture.repo, false).then((r) => r.files),
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(HostError)
    const hostErr = caught as HostError
    expect(hostErr.code).toBe('conflict')
    expect(isSwitchBranchFailure(hostErr.data)).toBe(true)
    if (!isSwitchBranchFailure(hostErr.data) || hostErr.data.reason !== 'localChanges') {
      throw new Error('expected localChanges failure')
    }
    expect(hostErr.data.branch).toBe('feat/other')
    expect(hostErr.data.hasUntracked).toBe(true)
    expect(hostErr.data.files).toEqual([
      {
        path: 'src/orders/refund.ts',
        status: 'modified',
        insertions: 2,
        deletions: 1,
        untracked: false,
      },
      {
        path: 'src/orders/fresh.ts',
        status: 'untracked',
        insertions: null,
        deletions: null,
        untracked: true,
      },
      {
        path: 'src/orders/说明.ts',
        status: 'untracked',
        insertions: null,
        deletions: null,
        untracked: true,
      },
    ])

    // Recover with stash-and-switch (including untracked files).
    const recovered = await executeSwitchBranch(fixture.exec, fixture.repo, {
      branch: 'feat/other',
      create: false,
      stash: true,
      includeUntracked: true,
    })
    expect(recovered.stashed).toBe(true)
    expect(recovered.stashRef).toBe('stash@{0}')
    expect(gitSync(fixture.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/other')
    expect(await readStashes(fixture.exec, fixture.repo)).toHaveLength(1)
  })

  it('says changes are safely in the stash when switching fails after stashing', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    // Dirty the working tree, then try to stash-and-switch to a branch that does not exist.
    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'export const wip = 1\n')

    let caught: unknown
    try {
      await executeSwitchBranch(fixture.exec, fixture.repo, {
        branch: 'does/not-exist',
        create: false,
        stash: true,
      })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(HostError)
    const hostErr = caught as HostError
    expect(hostErr.message).toMatch(/stash/i)
    expect(isSwitchBranchFailure(hostErr.data)).toBe(true)
    if (!isSwitchBranchFailure(hostErr.data) || hostErr.data.reason !== 'stashedThenFailed') {
      throw new Error('expected stashedThenFailed failure')
    }
    expect(hostErr.data.branch).toBe('does/not-exist')
    expect(hostErr.data.stashRef).toBe('stash@{0}')
    expect(hostErr.data.stashOid).toMatch(/^[0-9a-f]{40,}$/i)

    // Working tree was stashed cleanly and the stash holds the user's changes intact.
    const stashes = await readStashes(fixture.exec, fixture.repo)
    expect(stashes).toHaveLength(1)
    expect(stashes[0]!.oid).toBe(hostErr.data.stashOid)
  })

  it('returns structured usedByWorktree with canonical path when branch is open in another worktree', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'branch', 'fix/money')
    const wtDir = path.join(fixture.root, 'wt-money')
    gitSync(fixture.repo, 'worktree', 'add', '-q', wtDir, 'fix/money')
    const canonicalWt = await realpath(wtDir)

    let caught: unknown
    try {
      await executeSwitchBranch(fixture.exec, fixture.repo, { branch: 'fix/money', create: false })
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(HostError)
    const hostErr = caught as HostError
    expect(hostErr.code).toBe('conflict')
    expect(hostErr.data).toEqual({
      reason: 'usedByWorktree',
      branch: 'fix/money',
      worktree: canonicalWt,
    })
  })

  it('checks out remote-only branches with tracking and refuses option injection or missing refs', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const remoteBare = path.join(fixture.root, 'remote.git')
    gitSync(fixture.root, 'init', '-q', '--bare', remoteBare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', remoteBare)
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    gitSync(fixture.repo, 'switch', '-q', '-c', 'feat/search')
    await writeFile(path.join(fixture.repo, 'search.ts'), 'export const s = 1\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add search')
    gitSync(fixture.repo, 'push', '-q', 'origin', 'feat/search')
    gitSync(fixture.repo, 'switch', '-q', 'main')
    gitSync(fixture.repo, 'branch', '-q', '-D', 'feat/search')

    // Reject option-like remote names and missing remote refs before stashing.
    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'dirty\n')
    await expect(
      executeSwitchBranch(fixture.exec, fixture.repo, {
        branch: 'feat/search',
        create: false,
        remote: '--upload-pack=bad',
        stash: true,
      }),
    ).rejects.toThrow()
    await expect(
      executeSwitchBranch(fixture.exec, fixture.repo, {
        branch: 'feat/nope',
        create: false,
        remote: 'origin',
        stash: true,
      }),
    ).rejects.toThrow(/not found/i)
    expect(await readStashes(fixture.exec, fixture.repo)).toEqual([])

    // Clean worktree checkout of remote-only branch sets upstream tracking.
    gitSync(fixture.repo, 'checkout', '--', '.')
    await executeSwitchBranch(fixture.exec, fixture.repo, {
      branch: 'feat/search',
      create: false,
      remote: 'origin',
    })
    expect(gitSync(fixture.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/search')
    expect(gitSync(fixture.repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe(
      'origin/feat/search',
    )
  })

  it('supports creating a branch with bringChanges true or false, and on unborn repositories', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'export const v = 42\n')
    await writeFile(path.join(fixture.repo, 'notes.txt'), 'untracked\n')

    // bringChanges: true keeps both tracked and untracked changes on the new branch.
    await executeSwitchBranch(fixture.exec, fixture.repo, {
      branch: 'feat/keep-changes',
      create: true,
      bringChanges: true,
      hasChanges: true,
      hasUntracked: true,
    })
    expect(gitSync(fixture.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/keep-changes')
    expect(await readFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'utf8')).toBe(
      'export const v = 42\n',
    )
    expect(await readFile(path.join(fixture.repo, 'notes.txt'), 'utf8')).toBe('untracked\n')

    // bringChanges: false stashes uncommitted changes before switching to the new branch.
    const cleanCreate = await executeSwitchBranch(fixture.exec, fixture.repo, {
      branch: 'feat/clean-start',
      create: true,
      bringChanges: false,
      hasChanges: true,
      hasUntracked: true,
    })
    expect(cleanCreate.stashed).toBe(true)
    expect(gitSync(fixture.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/clean-start')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('')
    expect(await readStashes(fixture.exec, fixture.repo)).toHaveLength(1)

    // Unborn repository supports creating/renaming the initial branch.
    const unborn = await createRepoFixture({ initialCommit: false })
    cleanups.push(() => unborn.cleanup())
    await executeSwitchBranch(unborn.exec, unborn.repo, {
      branch: 'feat/first',
      create: true,
      unborn: true,
    })
    expect(gitSync(unborn.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('feat/first')
  })
})

describe('createBranchInWorktree', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('creates a worktree leaving uncommitted changes in place when bringChanges is false, and moves them when true', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'export const wip = 1\n')
    await writeFile(path.join(fixture.repo, 'draft.txt'), 'draft\n')

    // bringChanges: false leaves source working tree untouched.
    const wtCleanPath = path.join(fixture.root, 'wt-clean')
    const cleanOutcome = await createBranchInWorktree(fixture.exec, fixture.repo, {
      branch: 'feat/wt-clean',
      bringChanges: false,
      hasChanges: true,
      hasUntracked: true,
      unborn: false,
      createWorktree: async (branch) => {
        gitSync(fixture.repo, 'worktree', 'add', '-q', '-b', branch, wtCleanPath, 'HEAD')
        return { path: wtCleanPath, branch }
      },
    })
    expect(cleanOutcome.worktree).toEqual({ path: wtCleanPath, branch: 'feat/wt-clean' })
    expect(await readFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'utf8')).toBe(
      'export const wip = 1\n',
    )
    expect(await readFile(path.join(wtCleanPath, 'src/orders/refund.ts'), 'utf8')).toBe(
      'export const v = 1\n',
    )

    // bringChanges: true moves both modified and untracked changes into the new worktree and drops the temp stash.
    const wtBringPath = path.join(fixture.root, 'wt-bring')
    const bringOutcome = await createBranchInWorktree(fixture.exec, fixture.repo, {
      branch: 'feat/wt-bring',
      bringChanges: true,
      hasChanges: true,
      hasUntracked: true,
      unborn: false,
      createWorktree: async (branch) => {
        gitSync(fixture.repo, 'worktree', 'add', '-q', '-b', branch, wtBringPath, 'HEAD')
        return { path: wtBringPath, branch }
      },
    })
    expect(bringOutcome.stashApplyFailed).toBeUndefined()
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('')
    expect(await readFile(path.join(wtBringPath, 'src/orders/refund.ts'), 'utf8')).toBe(
      'export const wip = 1\n',
    )
    expect(await readFile(path.join(wtBringPath, 'draft.txt'), 'utf8')).toBe('draft\n')
    expect(await readStashes(fixture.exec, fixture.repo)).toEqual([])
  })

  it('reports stashedThenFailed when worktree creation fails after stashing, and keeps stash intact on apply failure', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'src/orders/refund.ts'), 'export const wip = 2\n')

    let caught: unknown
    try {
      await createBranchInWorktree(fixture.exec, fixture.repo, {
        branch: 'feat/wt-fail',
        bringChanges: true,
        hasChanges: true,
        hasUntracked: false,
        unborn: false,
        createWorktree: async () => {
          throw new Error('disk full')
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HostError)
    const hostErr = caught as HostError
    expect(isSwitchBranchFailure(hostErr.data)).toBe(true)
    expect(hostErr.data).toMatchObject({
      reason: 'stashedThenFailed',
      branch: 'feat/wt-fail',
      stashRef: 'stash@{0}',
    })
    expect(await readStashes(fixture.exec, fixture.repo)).toHaveLength(1)

    // Pop changes back, then force a stash apply collision in the newly created worktree.
    gitSync(fixture.repo, 'stash', 'pop', '-q')
    const wtConflictPath = path.join(fixture.root, 'wt-conflict')
    const outcome = await createBranchInWorktree(fixture.exec, fixture.repo, {
      branch: 'feat/wt-conflict',
      bringChanges: true,
      hasChanges: true,
      hasUntracked: false,
      unborn: false,
      createWorktree: async (branch) => {
        gitSync(fixture.repo, 'worktree', 'add', '-q', '-b', branch, wtConflictPath, 'HEAD')
        // Introduce an incompatible edit in the new worktree so `stash apply` fails cleanly.
        await writeFile(path.join(wtConflictPath, 'src/orders/refund.ts'), 'conflicting edit\n')
        return { path: wtConflictPath, branch }
      },
    })
    expect(outcome.stashApplyFailed).toBeTruthy()
    expect(outcome.stashRef).toBe('stash@{0}')
    // Stash MUST NOT be dropped when apply fails!
    expect(await readStashes(fixture.exec, fixture.repo)).toHaveLength(1)
  })
})
