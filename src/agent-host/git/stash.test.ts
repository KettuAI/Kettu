import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GIT_STATUS_COMMIT_LIMIT,
  isValidStashOid,
  isValidStashRef,
  MAX_STASH_MESSAGE_LENGTH,
} from '@shared/git'
import { resolveCommitListSummary, resolveStashUntracked } from '@shared/git-counts'
import { createExec, type Exec } from './exec'
import { createGitService } from './service'
import { checkStashMessage, checkStashOid, checkStashRef, parseStashList } from './stash'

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
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-stash-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)

  if (initialCommit) {
    await writeFile(path.join(repo, 'README.md'), 'init\n')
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
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('stash ref and message validation', () => {
  it('accepts canonical stash@{N} refs only', () => {
    expect(isValidStashRef('stash@{0}')).toBe(true)
    expect(isValidStashRef('stash@{1}')).toBe(true)
    expect(isValidStashRef('stash@{42}')).toBe(true)
    expect(isValidStashRef('stash@{999999}')).toBe(true)
    expect(checkStashRef('stash@{0}')).toBe('stash@{0}')
  })

  it('rejects option-like, negative, malformed, and arbitrary git refs', () => {
    const invalid = [
      '',
      '-p',
      '--index',
      '--all',
      'HEAD',
      'refs/stash',
      'stash',
      'stash@{}',
      'stash@{-1}',
      'stash@{01}',
      'stash@{00}',
      'stash@{1000000}',
      'stash@{yesterday}',
      'stash@{0}..HEAD',
      'stash@{0} ',
      ' stash@{0}',
      'stash@{0}\n',
      'stash@{0}\0',
    ]
    for (const ref of invalid) {
      expect(isValidStashRef(ref)).toBe(false)
      expect(() => checkStashRef(ref)).toThrow()
    }
  })

  it('normalizes optional stash messages and rejects control chars or oversized text', () => {
    expect(checkStashMessage(undefined)).toBeUndefined()
    expect(checkStashMessage('')).toBeUndefined()
    expect(checkStashMessage('   ')).toBeUndefined()
    expect(checkStashMessage('  save wip  ')).toBe('save wip')
    expect(checkStashMessage('--leading-dash')).toBe('--leading-dash')
    expect(checkStashMessage('a'.repeat(MAX_STASH_MESSAGE_LENGTH))).toBe(
      'a'.repeat(MAX_STASH_MESSAGE_LENGTH),
    )

    expect(() => checkStashMessage('a'.repeat(MAX_STASH_MESSAGE_LENGTH + 1))).toThrow()
    expect(() => checkStashMessage('line1\nline2')).toThrow()
    expect(() => checkStashMessage('line1\rline2')).toThrow()
    expect(() => checkStashMessage('null\0byte')).toThrow()
  })
})

describe('parseStashList', () => {
  it('parses NUL-delimited stash list entries across branch, detached, and custom formats', () => {
    const raw = [
      `stash@{0}\x1f${'a'.repeat(40)}\x1f1700000100\x1fOn feat/auth: my: custom message`,
      `stash@{1}\x1f${'b'.repeat(40)}\x1f1700000050\x1fWIP on main: 4e421e1 Initial: commit`,
      `stash@{2}\x1f${'c'.repeat(40)}\x1f1700000010\x1fWIP on (no branch): 1234567 Detached change`,
      `stash@{3}\x1f${'d'.repeat(40)}\x1f1700000001\x1fManual stored stash`,
      `invalid-ref\x1f${'e'.repeat(40)}\x1f1700000000\x1fIgnored entry`,
      '',
    ].join('\0')

    expect(parseStashList(raw)).toEqual([
      {
        index: 0,
        ref: 'stash@{0}',
        oid: 'a'.repeat(40),
        branch: 'feat/auth',
        message: 'my: custom message',
        createdAt: 1700000100_000,
      },
      {
        index: 1,
        ref: 'stash@{1}',
        oid: 'b'.repeat(40),
        branch: 'main',
        message: 'WIP: 4e421e1 Initial: commit',
        createdAt: 1700000050_000,
      },
      {
        index: 2,
        ref: 'stash@{2}',
        oid: 'c'.repeat(40),
        branch: null,
        message: 'WIP: 1234567 Detached change',
        createdAt: 1700000010_000,
      },
      {
        index: 3,
        ref: 'stash@{3}',
        oid: 'd'.repeat(40),
        branch: null,
        message: 'Manual stored stash',
        createdAt: 1700000001_000,
      },
    ])
  })
})

describe('GitService stash operations against real git repositories', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('pushes, lists, applies, pops, and drops stashes safely with `--` option termination', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    expect(await service.stashes(fixture.repo)).toEqual([])

    // Push a stash with a dash-prefixed message to ensure `--message=` and `--` avoid injection.
    await writeFile(path.join(fixture.repo, 'README.md'), 'first change\n')
    fixture.calls.length = 0
    const pushed1 = await service.stashPush(fixture.repo, { message: '--all -p' })
    expect(pushed1.status.changes.unstaged).toBe(0)
    expect(
      fixture.calls.some(
        (call) =>
          call.file === 'git' &&
          call.args[0] === 'stash' &&
          call.args[1] === 'push' &&
          call.args.includes('--message=--all -p') &&
          call.args[call.args.length - 1] === '--',
      ),
    ).toBe(true)

    // Push a second stash with untracked file included.
    await writeFile(path.join(fixture.repo, 'notes.txt'), 'untracked body\n')
    const pushed2 = await service.stashPush(fixture.repo, {
      message: 'with untracked',
      includeUntracked: true,
    })
    expect(pushed2.status.changes.untracked).toBe(0)

    const listed = await service.stashes(fixture.repo)
    expect(listed).toHaveLength(2)
    expect(listed[0]).toMatchObject({
      index: 0,
      ref: 'stash@{0}',
      branch: 'main',
      message: 'with untracked',
    })
    expect(listed[1]).toMatchObject({
      index: 1,
      ref: 'stash@{1}',
      branch: 'main',
      message: '--all -p',
    })
    expect(listed[0]!.createdAt).toBeGreaterThan(0)

    // Apply keeps stash@{1} on the stack while restoring README.md.
    fixture.calls.length = 0
    const applied = await service.stashApply(fixture.repo, 'stash@{1}')
    expect(applied.status.changes.unstaged).toBe(1)
    expect(await readFile(path.join(fixture.repo, 'README.md'), 'utf8')).toBe('first change\n')
    expect(
      fixture.calls.some(
        (call) => call.file === 'git' && call.args.join(' ') === 'stash apply -- stash@{1}',
      ),
    ).toBe(true)
    expect(await service.stashes(fixture.repo)).toHaveLength(2)

    // Drop stash@{1} leaves only stash@{0} without disturbing working tree changes.
    fixture.calls.length = 0
    await service.stashDrop(fixture.repo, 'stash@{1}')
    expect(
      fixture.calls.some(
        (call) => call.file === 'git' && call.args.join(' ') === 'stash drop -- stash@{1}',
      ),
    ).toBe(true)
    const afterDrop = await service.stashes(fixture.repo)
    expect(afterDrop).toHaveLength(1)
    expect(afterDrop[0]!.message).toBe('with untracked')

    // Pop stash@{0} restores the untracked file and empties the stash list.
    fixture.calls.length = 0
    const popped = await service.stashPop(fixture.repo, 'stash@{0}')
    expect(popped.status.changes.untracked).toBe(1)
    expect(await readFile(path.join(fixture.repo, 'notes.txt'), 'utf8')).toBe('untracked body\n')
    expect(
      fixture.calls.some(
        (call) => call.file === 'git' && call.args.join(' ') === 'stash pop -- stash@{0}',
      ),
    ).toBe(true)
    expect(await service.stashes(fixture.repo)).toEqual([])
  })

  it('rejects stashPush when nothing eligible exists to stash and supports untracked-only stash', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.stashPush(fixture.repo)).rejects.toThrow(/no local changes/i)

    // Untracked-only file: rejected without includeUntracked, stashed with includeUntracked.
    await writeFile(path.join(fixture.repo, 'new.txt'), 'hello\n')
    await expect(service.stashPush(fixture.repo, { includeUntracked: false })).rejects.toThrow(
      /no local changes/i,
    )
    expect(await service.stashes(fixture.repo)).toEqual([])

    const res = await service.stashPush(fixture.repo, { includeUntracked: true })
    expect(res.status.changes.untracked).toBe(0)
    expect(await service.stashes(fixture.repo)).toHaveLength(1)
  })

  it('recovers from a dirty-working-tree branch switch conflict via stashPush then switchBranch', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feature')
    await writeFile(path.join(fixture.repo, 'README.md'), 'feature version\n')
    gitSync(fixture.repo, 'add', 'README.md')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feature update')
    gitSync(fixture.repo, 'checkout', '-q', 'main')

    // Local dirty edit on main collides with feature's README.md.
    await writeFile(path.join(fixture.repo, 'README.md'), 'local wip edit\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.switchBranch(fixture.repo, 'feature', false)).rejects.toThrow(
      /would be overwritten by checkout/i,
    )

    await service.stashPush(fixture.repo, { message: 'before switching' })
    const switched = await service.switchBranch(fixture.repo, 'feature', false)
    expect(switched.status.head.branch).toBe('feature')
    expect(await readFile(path.join(fixture.repo, 'README.md'), 'utf8')).toBe('feature version\n')

    const stashes = await service.stashes(fixture.repo)
    expect(stashes).toHaveLength(1)
    expect(stashes[0]!.branch).toBe('main')
    expect(stashes[0]!.message).toBe('before switching')
  })

  it('blocks unsafe refs, unborn repositories, and non-repositories before mutating git', async () => {
    const unbornFixture = await createRepoFixture({ initialCommit: false })
    cleanups.push(() => unbornFixture.cleanup())

    const nonRepo = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-non-repo-')))
    cleanups.push(() => rm(nonRepo, { recursive: true, force: true }))

    const service = createGitService({ env: ENV, log: () => {} }, { exec: unbornFixture.exec })
    cleanups.push(() => service.dispose())

    await writeFile(path.join(unbornFixture.repo, 'first.txt'), 'draft\n')
    await expect(service.stashPush(unbornFixture.repo, { includeUntracked: true })).rejects.toThrow(
      /initial commit/i,
    )

    unbornFixture.calls.length = 0
    await expect(service.stashApply(unbornFixture.repo, '--index')).rejects.toThrow()
    await expect(service.stashPop(unbornFixture.repo, 'HEAD')).rejects.toThrow()
    await expect(service.stashDrop(unbornFixture.repo, 'stash@{-1}')).rejects.toThrow()
    expect(
      unbornFixture.calls.some((call) => call.file === 'git' && call.args[0] === 'stash'),
    ).toBe(false)

    expect(await service.stashes(nonRepo)).toEqual([])
    await expect(service.stashPush(nonRepo)).rejects.toThrow(/not a git repository/i)
    await expect(service.stashDrop(nonRepo, 'stash@{0}')).rejects.toThrow(/not a git repository/i)
  })

  it('validates stash OIDs and targets the original stash after stack indices shift (#6009)', async () => {
    const sha1 = 'a'.repeat(40)
    const sha256 = 'B'.repeat(64)
    expect(isValidStashOid(sha1)).toBe(true)
    expect(isValidStashOid(sha256)).toBe(true)
    expect(checkStashOid(sha256)).toBe('b'.repeat(64))
    for (const bad of ['', 'abc', 'a'.repeat(39), 'g'.repeat(40), '--index', 'HEAD']) {
      expect(isValidStashOid(bad)).toBe(false)
      expect(() => checkStashOid(bad)).toThrow()
    }

    for (const operation of ['stashApply', 'stashPop', 'stashDrop'] as const) {
      const fixture = await createRepoFixture()
      cleanups.push(() => fixture.cleanup())

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      // Save stash A and capture its initial ref (`stash@{0}`) and immutable OID.
      await writeFile(path.join(fixture.repo, 'README.md'), 'selected A\n')
      await service.stashPush(fixture.repo, { message: 'A selected' })
      const selectedA = (await service.stashes(fixture.repo))[0]!
      expect(selectedA.ref).toBe('stash@{0}')

      // Push stash B on top so A shifts from `stash@{0}` to `stash@{1}`.
      await writeFile(path.join(fixture.repo, 'README.md'), 'unexpected B\n')
      await service.stashPush(fixture.repo, { message: 'B saved later' })

      // Execute using A's stale ref paired with A's immutable OID.
      await service[operation](fixture.repo, selectedA.ref, selectedA.oid)

      const remaining = await service.stashes(fixture.repo)
      const text = await readFile(path.join(fixture.repo, 'README.md'), 'utf8')
      const hasA = remaining.some((entry) => entry.oid === selectedA.oid)
      const hasB = remaining.some((entry) => entry.message === 'B saved later')

      expect(hasB).toBe(true)
      if (operation === 'stashApply') {
        expect(text).toBe('selected A\n')
        expect(hasA).toBe(true)
        expect(remaining).toHaveLength(2)
      } else if (operation === 'stashPop') {
        expect(text).toBe('selected A\n')
        expect(hasA).toBe(false)
        expect(remaining).toHaveLength(1)
      } else {
        expect(text).toBe('init\n')
        expect(hasA).toBe(false)
        expect(remaining).toHaveLength(1)
      }
    }
  })

  it('rejects stale or missing stash OIDs with conflict without affecting other stashes (#6009)', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await writeFile(path.join(fixture.repo, 'README.md'), 'stash A\n')
    await service.stashPush(fixture.repo, { message: 'A' })
    const entryA = (await service.stashes(fixture.repo))[0]!

    // Drop A externally, then push B so B now occupies `stash@{0}`.
    gitSync(fixture.repo, 'stash', 'drop', 'stash@{0}')
    await writeFile(path.join(fixture.repo, 'README.md'), 'stash B\n')
    await service.stashPush(fixture.repo, { message: 'B' })
    const entryB = (await service.stashes(fixture.repo))[0]!
    expect(entryB.ref).toBe('stash@{0}')

    for (const operation of ['stashApply', 'stashPop', 'stashDrop'] as const) {
      await expect(service[operation](fixture.repo, entryA.ref, entryA.oid)).rejects.toMatchObject({
        code: 'conflict',
      })
    }

    // Stash B and working tree must remain completely untouched.
    expect(await readFile(path.join(fixture.repo, 'README.md'), 'utf8')).toBe('init\n')
    const remaining = await service.stashes(fixture.repo)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]!.oid).toBe(entryB.oid)
  })

  it('counts individual untracked files inside a newly created directory for Stash (#7096)', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await mkdir(path.join(fixture.repo, 'new'), { recursive: true })
    await writeFile(path.join(fixture.repo, 'new', 'a.txt'), 'a\n')
    await writeFile(path.join(fixture.repo, 'new', 'b.txt'), 'b\n')
    await writeFile(path.join(fixture.repo, 'new', 'c.txt'), 'c\n')

    const status = await service.status(fixture.repo)
    const files = await service.changes(fixture.repo)
    expect(files).toHaveLength(3)
    expect(status.changes.untracked).toBe(3)
    expect(status.changes.untrackedExact).toBe(true)
    expect(resolveStashUntracked(status.changes, files, null)).toEqual({
      hasUntracked: true,
      exactCount: 3,
    })

    const stashed = await service.stashPush(fixture.repo, { includeUntracked: true })
    expect(stashed.status.changes.untracked).toBe(0)
    expect(stashed.status.changes.untrackedExact).toBe(true)
  })

  it('reports consistent ahead commit count (25 vs 15) across push summary when ahead > 20 (#7095)', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const bare = path.join(fixture.root, 'origin.git')
    gitSync(fixture.root, 'init', '-q', '--bare', bare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', bare)
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    for (let i = 1; i <= 15; i++) {
      await writeFile(path.join(fixture.repo, 'README.md'), `commit ${i}\n`)
      gitSync(fixture.repo, 'add', 'README.md')
      gitSync(fixture.repo, 'commit', '-q', '-m', `Commit ${i}`)
    }

    const status15 = await service.status(fixture.repo)
    expect(status15.upstream).toEqual({ name: 'origin/main', ahead: 15, behind: 0 })
    expect(status15.commits).toHaveLength(15)
    const summary15 = resolveCommitListSummary(status15)
    expect(summary15.unpushedCount).toBe(15)
    expect(summary15.pushCount).toBe(15)
    expect(summary15.hiddenLocalCount).toBe(0)
    expect(summary15.recentLimitReached).toBe(false)

    for (let i = 16; i <= 25; i++) {
      await writeFile(path.join(fixture.repo, 'README.md'), `commit ${i}\n`)
      gitSync(fixture.repo, 'add', 'README.md')
      gitSync(fixture.repo, 'commit', '-q', '-m', `Commit ${i}`)
    }

    const status25 = await service.status(fixture.repo)
    expect(status25.upstream).toEqual({ name: 'origin/main', ahead: 25, behind: 0 })
    expect(status25.commits).toHaveLength(GIT_STATUS_COMMIT_LIMIT)
    const summary25 = resolveCommitListSummary(status25)
    expect(summary25.unpushedCount).toBe(25)
    expect(summary25.pushCount).toBe(25)
    expect(summary25.hiddenLocalCount).toBe(5)
    expect(summary25.recentLimitReached).toBe(true)
  })

  it('stashes only the selected file paths while leaving other tracked and untracked changes untouched', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await writeFile(path.join(fixture.repo, 'README.md'), 'stash-me\n')
    await writeFile(path.join(fixture.repo, 'keep.txt'), 'base-keep\n')
    gitSync(fixture.repo, 'add', 'keep.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add keep.txt')

    await writeFile(path.join(fixture.repo, 'README.md'), 'stash-me-2\n')
    await writeFile(path.join(fixture.repo, 'keep.txt'), 'still-dirty\n')
    await writeFile(path.join(fixture.repo, 'u-stash.txt'), 'untracked-stash\n')
    await writeFile(path.join(fixture.repo, 'u-keep.txt'), 'untracked-keep\n')

    const pushed = await service.stashPush(fixture.repo, {
      message: 'selected files',
      includeUntracked: true,
      paths: ['README.md', 'u-stash.txt'],
    })
    expect(pushed.status.repo).not.toBeNull()
    expect(await readFile(path.join(fixture.repo, 'README.md'), 'utf8')).toBe('init\n')
    expect(await readFile(path.join(fixture.repo, 'keep.txt'), 'utf8')).toBe('still-dirty\n')
    expect(await readFile(path.join(fixture.repo, 'u-keep.txt'), 'utf8')).toBe('untracked-keep\n')
    await expect(readFile(path.join(fixture.repo, 'u-stash.txt'), 'utf8')).rejects.toThrow()

    const list = await service.stashes(fixture.repo)
    expect(list).toHaveLength(1)
    expect(list[0]!.message).toBe('selected files')

    // Path traversal outside the repository is refused before invoking git.
    await expect(service.stashPush(fixture.repo, { paths: ['../outside.txt'] })).rejects.toThrow(
      /Not a repository path/i,
    )
  })
})
