import { execFileSync } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseDiffFromFile } from '@pierre/diffs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractDiffChangeRefs,
  hashDiffChange,
  splitLinesKeepEol,
  type DiffChangeRef,
  type PartialFileCommit,
} from '@shared/diff-change'
import { HostError } from '../errors'
import { encodeAs } from '../testing/encode'
import { DIFF_SIDE_LIMIT, readFileDiff, sha256Hex } from './details'
import { createExec, type Exec } from './exec'
import { createGitService } from './service'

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

function gitShowBytes(cwd: string, spec: string): Buffer {
  return execFileSync('git', ['cat-file', 'blob', spec], { cwd, env: ENV })
}

interface RepoFixture {
  root: string
  repo: string
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(
  files: Record<string, string | Buffer> | null,
): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-partial-commit-')))
  const repo = path.join(root, 'repo')
  await mkdir(repo, { recursive: true })
  gitSync(repo, 'init', '-q', '-b', 'main')
  // Explicitly configure repo-local git identity so CI machines without global git config succeed.
  gitSync(repo, 'config', 'user.name', 'Test Author')
  gitSync(repo, 'config', 'user.email', 'test@example.com')
  gitSync(repo, 'config', 'core.autocrlf', 'false')
  if (files !== null) {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(repo, ...rel.split('/'))
      await mkdir(path.dirname(full), { recursive: true })
      await writeFile(full, content)
    }
    gitSync(repo, 'add', '-A')
    gitSync(repo, 'commit', '-q', '-m', 'Initial commit')
  }
  const runner = createExec(() => ENV)
  return {
    root,
    repo,
    exec: runner.exec,
    async cleanup() {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function diffChangesOf(
  exec: Exec,
  repo: string,
  relPath: string,
  oldPath: string | null = null,
  unborn = false,
): Promise<{
  oldVersion: string | null
  newVersion: string | null
  changes: DiffChangeRef[]
}> {
  const diff = await readFileDiff(exec, repo, relPath, oldPath, null, unborn)
  if (diff.binary || diff.tooLarge) {
    throw new Error(`Expected text diff for ${relPath}`)
  }
  const parsed = parseDiffFromFile(
    diff.oldText === null ? null : { name: oldPath ?? relPath, contents: diff.oldText },
    diff.newText === null ? null : { name: relPath, contents: diff.newText },
  )
  const changes = extractDiffChangeRefs({
    oldLines: parsed.deletionLines,
    newLines: parsed.additionLines,
    hunks: parsed.hunks,
    isPartial: parsed.isPartial,
  })
  return {
    oldVersion: diff.oldVersion ?? null,
    newVersion: diff.newVersion ?? null,
    changes,
  }
}

function joinLines(lines: readonly string[], eol: '\n' | '\r\n', trailingEol: boolean): string {
  return lines.join(eol) + (trailingEol ? eol : '')
}

describe('git partial-file commit, amend, and commit context (#11097)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('commits only the middle of three changes and leaves the other two in the working tree', async () => {
    const oldLines = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9']
    const newLines = ['L1', 'l2', 'l3', 'l4', 'L5-a', 'L5-b', 'l6', 'l7', 'l8', 'L9']
    const fixture = await createRepoFixture({
      'app.ts': joinLines(oldLines, '\n', true),
    })
    cleanups.push(() => fixture.cleanup())

    const workingContent = joinLines(newLines, '\n', true)
    await writeFile(path.join(fixture.repo, 'app.ts'), workingContent)

    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.ts',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const partial: PartialFileCommit = {
      path: 'app.ts',
      oldPath: null,
      oldVersion,
      newVersion,
      changes: [changes[1]!],
    }
    await service.commitChanges(fixture.repo, 'feat: only middle change', ['app.ts'], {
      partialFiles: [partial],
    })

    // Committed blob contains ONLY change #2.
    const expectedCommitted = joinLines(
      ['l1', 'l2', 'l3', 'l4', 'L5-a', 'L5-b', 'l6', 'l7', 'l8', 'l9'],
      '\n',
      true,
    )
    expect(gitShowBytes(fixture.repo, 'HEAD:app.ts').toString('utf8')).toBe(expectedCommitted)

    // Working tree file is untouched byte-for-byte.
    expect(await readFile(path.join(fixture.repo, 'app.ts'), 'utf8')).toBe(workingContent)

    // Remaining changes (#1 and #3) stay listed cleanly as unstaged modifications (no staged revert).
    expect(gitSync(fixture.repo, 'diff', '--cached')).toBe('')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('M app.ts')
    const afterChanges = await service.changes(fixture.repo)
    expect(afterChanges.map((f) => f.path)).toEqual(['app.ts'])
    const remaining = await diffChangesOf(fixture.exec, fixture.repo, 'app.ts')
    expect(remaining.changes).toHaveLength(2)
  })

  const lineEndingCases: Array<{ label: string; eol: '\n' | '\r\n'; trailingEol: boolean }> = [
    { label: 'CRLF with trailing EOL', eol: '\r\n', trailingEol: true },
    { label: 'LF without final EOL', eol: '\n', trailingEol: false },
    { label: 'CRLF without final EOL', eol: '\r\n', trailingEol: false },
  ]

  it.each(lineEndingCases)(
    'preserves CRLF line endings and missing final line endings byte-for-byte ($label)',
    async (c) => {
      const oldLines = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
      const newLines = ['A', 'b', 'c', 'D', 'e', 'f', 'G']
      const fixture = await createRepoFixture({
        'file.txt': joinLines(oldLines, c.eol, c.trailingEol),
      })
      cleanups.push(() => fixture.cleanup())

      const diskText = joinLines(newLines, c.eol, c.trailingEol)
      await writeFile(path.join(fixture.repo, 'file.txt'), diskText)

      const { oldVersion, newVersion, changes } = await diffChangesOf(
        fixture.exec,
        fixture.repo,
        'file.txt',
      )
      expect(changes, c.label).toHaveLength(3)

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      // Commit middle change only.
      await service.commitChanges(fixture.repo, `middle (${c.label})`, ['file.txt'], {
        partialFiles: [
          { path: 'file.txt', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
        ],
      })
      expect(gitShowBytes(fixture.repo, 'HEAD:file.txt').toString('utf8'), c.label).toBe(
        joinLines(['a', 'b', 'c', 'D', 'e', 'f', 'g'], c.eol, c.trailingEol),
      )
      expect(await readFile(path.join(fixture.repo, 'file.txt'), 'utf8'), c.label).toBe(diskText)

      // Now commit the last change (at the line with no trailing newline) and leave the first.
      const step2 = await diffChangesOf(fixture.exec, fixture.repo, 'file.txt')
      expect(step2.changes, c.label).toHaveLength(2)
      await service.commitChanges(fixture.repo, `last (${c.label})`, ['file.txt'], {
        partialFiles: [
          {
            path: 'file.txt',
            oldPath: null,
            oldVersion: step2.oldVersion,
            newVersion: step2.newVersion,
            changes: [step2.changes[1]!],
          },
        ],
      })
      expect(gitShowBytes(fixture.repo, 'HEAD:file.txt').toString('utf8'), c.label).toBe(
        joinLines(['a', 'b', 'c', 'D', 'e', 'f', 'G'], c.eol, c.trailingEol),
      )
      expect(await readFile(path.join(fixture.repo, 'file.txt'), 'utf8'), c.label).toBe(diskText)
      expect(gitSync(fixture.repo, 'diff', '--cached')).toBe('')
    },
  )

  it('commits a new untracked file in part, both with HEAD and in an unborn repository', async () => {
    // 1. Existing repository with commits + new untracked file (missing final newline too).
    const fixture = await createRepoFixture({ 'base.txt': 'base\n' })
    cleanups.push(() => fixture.cleanup())

    const fullNew = 'first\nsecond\nthird\nfourth\nfifth'
    await writeFile(path.join(fixture.repo, 'fresh.ts'), fullNew)
    const lines = splitLinesKeepEol(fullNew)
    const newVersion = sha256Hex(Buffer.from(fullNew, 'utf8'))
    const middleRef: DiffChangeRef = {
      oldStart: 0,
      oldCount: 0,
      newStart: 1,
      newCount: 2,
      contentHash: hashDiffChange([], lines.slice(1, 3)),
    }

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.commitChanges(fixture.repo, 'feat: partial new file', ['fresh.ts'], {
      partialFiles: [
        {
          path: 'fresh.ts',
          oldPath: null,
          oldVersion: null,
          newVersion,
          changes: [middleRef],
        },
      ],
    })

    expect(gitShowBytes(fixture.repo, 'HEAD:fresh.ts').toString('utf8')).toBe('second\nthird\n')
    expect(await readFile(path.join(fixture.repo, 'fresh.ts'), 'utf8')).toBe(fullNew)
    // Index must be synced cleanly: one modified entry, never a staged deletion + untracked split.
    expect(gitSync(fixture.repo, 'diff', '--cached')).toBe('')
    const listed = await service.changes(fixture.repo)
    expect(listed).toMatchObject([{ path: 'fresh.ts', status: 'modified' }])

    // 2. Unborn repository (no commits yet) with another staged file untouched.
    const unborn = await createRepoFixture(null)
    cleanups.push(() => unborn.cleanup())

    await writeFile(path.join(unborn.repo, 'fresh.ts'), fullNew)
    await writeFile(path.join(unborn.repo, 'staged-other.ts'), 'keep-me-staged\n')
    gitSync(unborn.repo, 'add', 'staged-other.ts')

    const unbornService = createGitService({ env: ENV, log: () => {} }, { exec: unborn.exec })
    cleanups.push(() => unbornService.dispose())

    await unbornService.commitChanges(unborn.repo, 'feat: initial partial', ['fresh.ts'], {
      partialFiles: [
        {
          path: 'fresh.ts',
          oldPath: null,
          oldVersion: null,
          newVersion,
          changes: [middleRef],
        },
      ],
    })

    expect(gitShowBytes(unborn.repo, 'HEAD:fresh.ts').toString('utf8')).toBe('second\nthird\n')
    expect(gitSync(unborn.repo, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('fresh.ts')
    expect(await readFile(path.join(unborn.repo, 'fresh.ts'), 'utf8')).toBe(fullNew)
    // User's staged `staged-other.ts` remains staged untouched.
    expect(gitShowBytes(unborn.repo, ':staged-other.ts').toString('utf8')).toBe('keep-me-staged\n')
    expect(gitSync(unborn.repo, 'status', '--short').split('\n').sort()).toEqual([
      'A  staged-other.ts',
      'M fresh.ts',
    ])
  })

  it('preserves user staged changes in other files and handles already-staged hunks in the same file', async () => {
    const fixture = await createRepoFixture({
      'app.ts': 'a1\na2\na3\na4\na5\na6\na7\n',
      'other.ts': 'o1\n',
      'whole.ts': 'w1\n',
    })
    cleanups.push(() => fixture.cleanup())

    // User stages `other.ts` completely, and stages change #1 of `app.ts`, then adds changes #2 & #3.
    const wholePath = path.join(fixture.repo, 'whole.ts')
    const racyTick = Math.floor(Date.now() / 1000) - 2
    gitSync(fixture.repo, 'config', 'core.trustctime', 'false')
    await utimes(wholePath, racyTick, racyTick)
    gitSync(fixture.repo, 'add', 'whole.ts')
    gitSync(fixture.repo, 'commit', '--amend', '--no-edit')

    await writeFile(path.join(fixture.repo, 'other.ts'), 'o1-staged\n')
    gitSync(fixture.repo, 'add', 'other.ts')
    await writeFile(path.join(fixture.repo, 'other.ts'), 'o1-staged-plus-worktree\n')

    await writeFile(path.join(fixture.repo, 'app.ts'), 'A1\na2\na3\na4\na5\na6\na7\n')
    gitSync(fixture.repo, 'add', 'app.ts')
    const appDisk = 'A1\na2\na3\nA4\na5\na6\nA7\n'
    await writeFile(path.join(fixture.repo, 'app.ts'), appDisk)
    await writeFile(wholePath, 'w2\n')
    // Pin both `whole.ts` and `.git/index` to the original tick (same 3-byte size): `.git/index`
    // sees the edit via racy-git checks, while a temporary index copied at the current clock must
    // not inherit stale stat entries and skip re-hashing `whole.ts`.
    await utimes(wholePath, racyTick, racyTick)
    await utimes(path.join(fixture.repo, '.git', 'index'), racyTick, racyTick)

    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.ts',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Commit ONLY change #2 of `app.ts` together with whole `whole.ts` (NOT `other.ts`, NOT change #1 or #3).
    await service.commitChanges(fixture.repo, 'feat: partial plus whole', ['app.ts', 'whole.ts'], {
      partialFiles: [
        { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
      ],
    })

    // HEAD has ONLY change #2 of `app.ts`, whole `whole.ts`, and original `other.ts`.
    expect(gitShowBytes(fixture.repo, 'HEAD:app.ts').toString('utf8')).toBe(
      'a1\na2\na3\nA4\na5\na6\na7\n',
    )
    expect(gitShowBytes(fixture.repo, 'HEAD:whole.ts').toString('utf8')).toBe('w2\n')
    expect(gitShowBytes(fixture.repo, 'HEAD:other.ts').toString('utf8')).toBe('o1\n')

    // User's staged `other.ts` entry in the real index is completely untouched.
    expect(gitShowBytes(fixture.repo, ':other.ts').toString('utf8')).toBe('o1-staged\n')
    expect(await readFile(path.join(fixture.repo, 'other.ts'), 'utf8')).toBe(
      'o1-staged-plus-worktree\n',
    )
    // Unselected staged change #1 (`A1`) in `app.ts` stays staged alongside committed `A4`.
    expect(gitShowBytes(fixture.repo, ':app.ts').toString('utf8')).toBe(
      'A1\na2\na3\nA4\na5\na6\na7\n',
    )
    // Working tree `app.ts` still has all 3 changes, and `whole.ts` is clean.
    expect(await readFile(path.join(fixture.repo, 'app.ts'), 'utf8')).toBe(appDisk)
    expect(gitSync(fixture.repo, 'status', '--short').split('\n').sort()).toEqual([
      'MM app.ts',
      'MM other.ts',
    ])
  })

  it('preserves unselected staged hunks in the same file on partial commit and amend (#11465)', async () => {
    const fixture = await createRepoFixture({
      'app.txt': 'old-a\nold-b\nold-c\n',
    })
    cleanups.push(() => fixture.cleanup())

    const appPath = path.join(fixture.repo, 'app.txt')
    // Stage line 1 (`staged-a`), then edit working tree with a different line 1 + selected line 3.
    await writeFile(appPath, 'staged-a\nold-b\nold-c\n')
    gitSync(fixture.repo, 'add', 'app.txt')
    await writeFile(appPath, 'different-a\nold-b\nselected-c\n')

    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.txt',
    )
    expect(changes).toHaveLength(2)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Commit only line 3 (`selected-c`).
    await service.commitChanges(fixture.repo, 'feat: commit line 3 only', ['app.txt'], {
      partialFiles: [
        { path: 'app.txt', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
      ],
    })

    expect(gitShowBytes(fixture.repo, 'HEAD:app.txt').toString('utf8')).toBe(
      'old-a\nold-b\nselected-c\n',
    )
    expect(gitShowBytes(fixture.repo, ':app.txt').toString('utf8')).toBe(
      'staged-a\nold-b\nselected-c\n',
    )
    expect(await readFile(appPath, 'utf8')).toBe('different-a\nold-b\nselected-c\n')

    // Amend HEAD with another partial change on line 2 while keeping line 1 (`staged-a`) staged.
    const headBeforeAmend = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(appPath, 'different-a\nselected-b\nselected-c\n')
    const amendDiff = await diffChangesOf(fixture.exec, fixture.repo, 'app.txt')
    expect(amendDiff.changes).toHaveLength(1)
    // Line 1 & line 2 are adjacent in working tree, so use a separated line 4 to test partial amend.
    await writeFile(appPath, 'different-a\nold-b\nselected-c\nselected-d\n')
    const amendDiff2 = await diffChangesOf(fixture.exec, fixture.repo, 'app.txt')
    expect(amendDiff2.changes).toHaveLength(2)

    await service.amendCommit(
      fixture.repo,
      'feat: amend line 4 only',
      ['app.txt'],
      headBeforeAmend,
      {
        partialFiles: [
          {
            path: 'app.txt',
            oldPath: null,
            oldVersion: amendDiff2.oldVersion,
            newVersion: amendDiff2.newVersion,
            changes: [amendDiff2.changes[1]!],
          },
        ],
      },
    )

    expect(gitShowBytes(fixture.repo, 'HEAD:app.txt').toString('utf8')).toBe(
      'old-a\nold-b\nselected-c\nselected-d\n',
    )
    expect(gitShowBytes(fixture.repo, ':app.txt').toString('utf8')).toBe(
      'staged-a\nold-b\nselected-c\nselected-d\n',
    )
    expect(await readFile(appPath, 'utf8')).toBe('different-a\nold-b\nselected-c\nselected-d\n')
  })

  it('preserves adjacent and disjoint staged hunks while updating overlapping committed hunks (#11465)', async () => {
    const fixture = await createRepoFixture({
      'two.txt': 'old-a\nold-b\n',
      'overlap.txt': 'old-a\nold-b\nold-c\n',
    })
    cleanups.push(() => fixture.cleanup())

    // 1. Adjacent lines: line 1 staged, line 2 committed.
    const twoPath = path.join(fixture.repo, 'two.txt')
    await writeFile(twoPath, 'staged-a\nold-b\n')
    gitSync(fixture.repo, 'add', 'two.txt')
    await writeFile(twoPath, 'old-a\nselected-b\n')
    const twoDiff = await diffChangesOf(fixture.exec, fixture.repo, 'two.txt')
    expect(twoDiff.changes).toHaveLength(1)

    // 2. Overlapping line 3 (`staged-c` vs committed `selected-c`) + disjoint staged line 1.
    const overlapPath = path.join(fixture.repo, 'overlap.txt')
    await writeFile(overlapPath, 'staged-a\nold-b\nstaged-c\n')
    gitSync(fixture.repo, 'add', 'overlap.txt')
    await writeFile(overlapPath, 'different-a\nold-b\nselected-c\n')
    const overlapDiff = await diffChangesOf(fixture.exec, fixture.repo, 'overlap.txt')
    expect(overlapDiff.changes).toHaveLength(2)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.commitChanges(
      fixture.repo,
      'feat: adjacent and overlap index reconciliation',
      ['two.txt', 'overlap.txt'],
      {
        partialFiles: [
          {
            path: 'two.txt',
            oldPath: null,
            oldVersion: twoDiff.oldVersion,
            newVersion: twoDiff.newVersion,
            changes: [twoDiff.changes[0]!],
          },
          {
            path: 'overlap.txt',
            oldPath: null,
            oldVersion: overlapDiff.oldVersion,
            newVersion: overlapDiff.newVersion,
            changes: [overlapDiff.changes[1]!],
          },
        ],
      },
    )

    expect(gitShowBytes(fixture.repo, 'HEAD:two.txt').toString('utf8')).toBe('old-a\nselected-b\n')
    expect(gitShowBytes(fixture.repo, ':two.txt').toString('utf8')).toBe('staged-a\nselected-b\n')
    expect(await readFile(twoPath, 'utf8')).toBe('old-a\nselected-b\n')

    expect(gitShowBytes(fixture.repo, 'HEAD:overlap.txt').toString('utf8')).toBe(
      'old-a\nold-b\nselected-c\n',
    )
    expect(gitShowBytes(fixture.repo, ':overlap.txt').toString('utf8')).toBe(
      'staged-a\nold-b\nselected-c\n',
    )
    expect(await readFile(overlapPath, 'utf8')).toBe('different-a\nold-b\nselected-c\n')
  })

  it('preserves unselected staged lines when partially committing a staged new file (#11465)', async () => {
    const fixture = await createRepoFixture({ 'base.txt': 'base\n' })
    cleanups.push(() => fixture.cleanup())

    const freshPath = path.join(fixture.repo, 'fresh.txt')
    await writeFile(freshPath, 'staged-1\nsame-2\n')
    gitSync(fixture.repo, 'add', 'fresh.txt')
    const diskText = 'diff-1\nsame-2\nselected-3\n'
    await writeFile(freshPath, diskText)

    const lines = splitLinesKeepEol(diskText)
    const newVersion = sha256Hex(Buffer.from(diskText, 'utf8'))
    const thirdLineOnly: DiffChangeRef = {
      oldStart: 0,
      oldCount: 0,
      newStart: 2,
      newCount: 1,
      contentHash: hashDiffChange([], lines.slice(2, 3)),
    }

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.commitChanges(fixture.repo, 'feat: partial staged new file', ['fresh.txt'], {
      partialFiles: [
        {
          path: 'fresh.txt',
          oldPath: null,
          oldVersion: null,
          newVersion,
          changes: [thirdLineOnly],
        },
      ],
    })

    expect(gitShowBytes(fixture.repo, 'HEAD:fresh.txt').toString('utf8')).toBe('selected-3\n')
    expect(gitShowBytes(fixture.repo, ':fresh.txt').toString('utf8')).toBe(
      'staged-1\nsame-2\nselected-3\n',
    )
    expect(await readFile(freshPath, 'utf8')).toBe(diskText)
  })

  it.skipIf(process.platform === 'win32')(
    'runs commit hooks against the partial index and leaves index and worktree untouched byte-for-byte on failure',
    async () => {
      const fixture = await createRepoFixture({
        'app.ts': 'one\ntwo\nthree\nfour\nfive\n',
        'staged.ts': 'before\n',
      })
      cleanups.push(() => fixture.cleanup())

      await writeFile(path.join(fixture.repo, 'staged.ts'), 'staged-change\n')
      gitSync(fixture.repo, 'add', 'staged.ts')
      const appDisk = 'ONE\ntwo\nTHREE\nfour\nFIVE\n'
      await writeFile(path.join(fixture.repo, 'app.ts'), appDisk)

      const { oldVersion, newVersion, changes } = await diffChangesOf(
        fixture.exec,
        fixture.repo,
        'app.ts',
      )
      expect(changes).toHaveLength(3)

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      // 1. Failing pre-commit hook: neither .git/index nor working tree changes by a single byte.
      const hookPath = path.join(fixture.repo, '.git', 'hooks', 'pre-commit')
      const capturePath = path.join(fixture.root, 'hook-diff.txt')
      await mkdir(path.dirname(hookPath), { recursive: true })
      await writeFile(
        hookPath,
        `#!/bin/sh\ngit diff --cached > "${capturePath}"\necho "blocked by hook" >&2\nexit 1\n`,
      )
      await chmod(hookPath, 0o755)

      const indexPath = path.join(fixture.repo, '.git', 'index')
      const indexBefore = await readFile(indexPath)
      const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

      await expect(
        service.commitChanges(fixture.repo, 'feat: should fail', ['app.ts'], {
          partialFiles: [
            { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
          ],
        }),
      ).rejects.toThrow(/blocked by hook/)

      expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(headBefore)
      expect(await readFile(indexPath)).toEqual(indexBefore)
      expect(await readFile(path.join(fixture.repo, 'app.ts'), 'utf8')).toBe(appDisk)
      // Hook saw ONLY the partial change #2 in its staged diff (not #1, #3, or `staged.ts`).
      const hookDiff = await readFile(capturePath, 'utf8')
      expect(hookDiff).toContain('+THREE')
      expect(hookDiff).not.toContain('+ONE')
      expect(hookDiff).not.toContain('+FIVE')
      expect(hookDiff).not.toContain('staged-change')

      // 2. Passing pre-commit hook succeeds and commits cleanly.
      await writeFile(hookPath, `#!/bin/sh\ngit diff --cached > "${capturePath}"\nexit 0\n`)
      await chmod(hookPath, 0o755)

      await service.commitChanges(fixture.repo, 'feat: passes hook', ['app.ts'], {
        partialFiles: [
          { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
        ],
      })
      expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).not.toBe(headBefore)
      expect(gitShowBytes(fixture.repo, 'HEAD:app.ts').toString('utf8')).toBe(
        'one\ntwo\nTHREE\nfour\nfive\n',
      )
      expect(gitShowBytes(fixture.repo, ':staged.ts').toString('utf8')).toBe('staged-change\n')
    },
  )

  it('refuses stale versions when working tree or HEAD changed without touching index or disk', async () => {
    const fixture = await createRepoFixture({
      'app.ts': 'a\nb\nc\nd\ne\n',
    })
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'app.ts'), 'A\nb\nC\nd\nE\n')
    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.ts',
    )
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Modify working tree after the user viewed the diff.
    await writeFile(path.join(fixture.repo, 'app.ts'), 'A\nb\nC\nd\nE-edited\n')
    const indexBefore = await readFile(path.join(fixture.repo, '.git', 'index'))
    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    let caught: unknown
    try {
      await service.commitChanges(fixture.repo, 'feat: stale', ['app.ts'], {
        partialFiles: [
          { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
        ],
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HostError)
    expect((caught as HostError).code).toBe('conflict')
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(await readFile(path.join(fixture.repo, '.git', 'index'))).toEqual(indexBefore)
  })

  it('supports amendCommit with partial files while preserving checkAmendTarget guards', async () => {
    const fixture = await createRepoFixture({
      'app.ts': 'v0-1\nv0-2\nv0-3\nv0-4\nv0-5\n',
    })
    cleanups.push(() => fixture.cleanup())

    // Make one unpushed local commit on top of a pushed bare remote.
    const bare = path.join(fixture.root, 'remote.git')
    gitSync(fixture.root, 'init', '-q', '--bare', bare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', bare)
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    await writeFile(path.join(fixture.repo, 'app.ts'), 'v1-1\nv0-2\nv0-3\nv0-4\nv0-5\n')
    gitSync(fixture.repo, 'add', 'app.ts')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Local commit to amend')
    const localHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Now make 3 changes on top of localHead and amend ONLY change #2.
    const disk = 'v2-1\nv0-2\nv2-3\nv0-4\nv2-5\n'
    await writeFile(path.join(fixture.repo, 'app.ts'), disk)
    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.ts',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.amendCommit(fixture.repo, 'Amended with middle change', ['app.ts'], localHead, {
      partialFiles: [
        { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
      ],
    })

    const amendedHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    expect(amendedHead).not.toBe(localHead)
    expect(gitSync(fixture.repo, 'rev-list', '--count', 'HEAD')).toBe('2')
    expect(gitShowBytes(fixture.repo, 'HEAD:app.ts').toString('utf8')).toBe(
      'v1-1\nv0-2\nv2-3\nv0-4\nv0-5\n',
    )
    expect(await readFile(path.join(fixture.repo, 'app.ts'), 'utf8')).toBe(disk)

    // Pushing amendedHead makes further amend refuse via checkAmendTarget without touching anything.
    gitSync(fixture.repo, 'push', '-q', 'origin', 'main')
    const afterPush = await diffChangesOf(fixture.exec, fixture.repo, 'app.ts')
    await expect(
      service.amendCommit(fixture.repo, 'Should refuse pushed', ['app.ts'], amendedHead, {
        partialFiles: [
          {
            path: 'app.ts',
            oldPath: null,
            oldVersion: afterPush.oldVersion,
            newVersion: afterPush.newVersion,
            changes: [afterPush.changes[0]!],
          },
        ],
      }),
    ).rejects.toThrow(/pushed/i)
  })

  it('preserves legacy encodings (GB18030, Windows-1252) and UTF-8 BOM', async () => {
    const gbOld = encodeAs('第一行\n第二行\n第三行\n第四行\n第五行\n', 'gb18030')
    const gbNew = encodeAs('第一行改\n第二行\n第三行改\n第四行\n第五行改\n', 'gb18030')
    const fixture = await createRepoFixture({ 'notes.txt': gbOld })
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'notes.txt'), gbNew)
    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'notes.txt',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.commitChanges(fixture.repo, 'feat: gb18030 middle', ['notes.txt'], {
      partialFiles: [
        { path: 'notes.txt', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
      ],
    })
    expect(gitShowBytes(fixture.repo, 'HEAD:notes.txt')).toEqual(
      encodeAs('第一行\n第二行\n第三行改\n第四行\n第五行\n', 'gb18030'),
    )
    expect(await readFile(path.join(fixture.repo, 'notes.txt'))).toEqual(gbNew)
  })

  it('gives commitContext only the ticked changes and counts, hiding unticked changes', async () => {
    const oldLines = ['alpha', 'ctx1', 'ctx2', 'ctx3', 'beta', 'ctx4', 'ctx5', 'ctx6', 'gamma']
    const newLines = [
      'SECRET_UNTICKED_FIRST',
      'ctx1',
      'ctx2',
      'ctx3',
      'TICKED_MIDDLE_VALUE',
      'ctx4',
      'ctx5',
      'ctx6',
      'SECRET_UNTICKED_LAST',
    ]
    const fixture = await createRepoFixture({ 'app.ts': joinLines(oldLines, '\n', true) })
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.repo, 'app.ts'), joinLines(newLines, '\n', true))
    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'app.ts',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const context = await service.commitContext(fixture.repo, ['app.ts'], {
      partialFiles: [
        { path: 'app.ts', oldPath: null, oldVersion, newVersion, changes: [changes[1]!] },
      ],
    })

    expect(context.files).toMatchObject([{ path: 'app.ts', insertions: 1, deletions: 1 }])
    expect(context.diff).toContain('-beta')
    expect(context.diff).toContain('+TICKED_MIDDLE_VALUE')
    expect(context.diff).not.toContain('SECRET_UNTICKED_FIRST')
    expect(context.diff).not.toContain('SECRET_UNTICKED_LAST')
  })

  it('rejects binary files, symlinks, and oversized files for partial commit', async () => {
    const fixture = await createRepoFixture({
      'bin.dat': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      'real.txt': 'a\nb\n',
    })
    cleanups.push(() => fixture.cleanup())

    const binNew = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02])
    await writeFile(path.join(fixture.repo, 'bin.dat'), binNew)
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const fakeChange: DiffChangeRef = {
      oldStart: 0,
      oldCount: 1,
      newStart: 0,
      newCount: 1,
      contentHash: hashDiffChange(['x'], ['y']),
    }
    await expect(
      service.commitChanges(fixture.repo, 'binary partial', ['bin.dat'], {
        partialFiles: [
          {
            path: 'bin.dat',
            oldPath: null,
            oldVersion: sha256Hex(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])),
            newVersion: sha256Hex(binNew),
            changes: [fakeChange],
          },
        ],
      }),
    ).rejects.toThrow(/binary/i)

    // Oversized file rejected.
    const big = Buffer.alloc(DIFF_SIDE_LIMIT + 16, 0x61)
    await writeFile(path.join(fixture.repo, 'big.txt'), big)
    await expect(
      service.commitChanges(fixture.repo, 'big partial', ['big.txt'], {
        partialFiles: [
          {
            path: 'big.txt',
            oldPath: null,
            oldVersion: null,
            newVersion: sha256Hex(big),
            changes: [fakeChange],
          },
        ],
      }),
    ).rejects.toThrow(/too large/i)

    // Symlink rejected on POSIX.
    if (process.platform !== 'win32') {
      await symlink('real.txt', path.join(fixture.repo, 'link.txt'))
      await expect(
        service.commitChanges(fixture.repo, 'symlink partial', ['link.txt'], {
          partialFiles: [
            {
              path: 'link.txt',
              oldPath: null,
              oldVersion: null,
              newVersion: sha256Hex(Buffer.from('real.txt')),
              changes: [fakeChange],
            },
          ],
        }),
      ).rejects.toThrow(/symbolic link/i)
    }
  })

  it('commits a renamed file with content changes partially', async () => {
    const fixture = await createRepoFixture({
      'old.ts': 'a\nb\nc\nd\ne\nf\ng\n',
    })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'old.ts', 'renamed.ts')
    const disk = 'A\nb\nc\nD\ne\nf\nG\n'
    await writeFile(path.join(fixture.repo, 'renamed.ts'), disk)

    const { oldVersion, newVersion, changes } = await diffChangesOf(
      fixture.exec,
      fixture.repo,
      'renamed.ts',
      'old.ts',
    )
    expect(changes).toHaveLength(3)

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.commitChanges(fixture.repo, 'feat: rename with middle edit', ['renamed.ts'], {
      partialFiles: [
        {
          path: 'renamed.ts',
          oldPath: 'old.ts',
          oldVersion,
          newVersion,
          changes: [changes[1]!],
        },
      ],
    })

    expect(gitSync(fixture.repo, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('renamed.ts')
    expect(gitShowBytes(fixture.repo, 'HEAD:renamed.ts').toString('utf8')).toBe(
      'a\nb\nc\nD\ne\nf\ng\n',
    )
    expect(await readFile(path.join(fixture.repo, 'renamed.ts'), 'utf8')).toBe(disk)
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('M renamed.ts')
  })

  const bomEncodings: Array<{
    label: string
    encode: (text: string) => Buffer
    bom: Buffer
  }> = [
    {
      label: 'UTF-16LE with BOM',
      bom: Buffer.from([0xff, 0xfe]),
      encode: (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
    },
    {
      label: 'UTF-16BE with BOM',
      bom: Buffer.from([0xfe, 0xff]),
      encode: (text) => {
        const body = Buffer.from(text, 'utf16le')
        body.swap16()
        return Buffer.concat([Buffer.from([0xfe, 0xff]), body])
      },
    },
    {
      label: 'UTF-8 with BOM',
      bom: Buffer.from([0xef, 0xbb, 0xbf]),
      encode: (text) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
    },
  ]

  it.each(bomEncodings)(
    'removes deleted BOM-encoded file completely from HEAD and index when all lines are selected ($label, #13211)',
    async ({ label, encode }) => {
      const content = encode('first\nsecond\nthird\n')
      const fixture = await createRepoFixture({
        'keep.txt': 'stay\n',
        'bom.txt': content,
      })
      cleanups.push(() => fixture.cleanup())

      await rm(path.join(fixture.repo, 'bom.txt'))
      const { oldVersion, newVersion, changes } = await diffChangesOf(
        fixture.exec,
        fixture.repo,
        'bom.txt',
      )
      expect(newVersion, label).toBeNull()
      expect(changes.length, label).toBeGreaterThan(0)

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      await service.commitChanges(fixture.repo, `delete all lines (${label})`, ['bom.txt'], {
        partialFiles: [
          {
            path: 'bom.txt',
            oldPath: null,
            oldVersion,
            newVersion: null,
            changes,
          },
        ],
      })

      // File must be completely removed from HEAD and index, never left as a 2-byte/3-byte BOM zombie.
      expect(gitSync(fixture.repo, 'ls-tree', '-r', '--name-only', 'HEAD'), label).toBe('keep.txt')
      expect(gitSync(fixture.repo, 'status', '--short'), label).toBe('')
      expect(gitSync(fixture.repo, 'diff', '--cached'), label).toBe('')
    },
  )

  it.each(bomEncodings)(
    'preserves BOM when partially deleting a subset of lines from a deleted BOM-encoded file ($label, #13211)',
    async ({ label, encode, bom }) => {
      const text = 'first\nsecond\nthird\n'
      const content = encode(text)
      const fixture = await createRepoFixture({
        'bom.txt': content,
      })
      cleanups.push(() => fixture.cleanup())

      await rm(path.join(fixture.repo, 'bom.txt'))
      const { oldVersion } = await diffChangesOf(fixture.exec, fixture.repo, 'bom.txt')
      const lines = splitLinesKeepEol(text)
      // Delete only the middle line (`second\n`), keeping `first\n` and `third\n`.
      const deleteMiddle: DiffChangeRef = {
        oldStart: 1,
        oldCount: 1,
        newStart: 0,
        newCount: 0,
        contentHash: hashDiffChange([lines[1]!], []),
      }

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      await service.commitChanges(fixture.repo, `delete middle line (${label})`, ['bom.txt'], {
        partialFiles: [
          {
            path: 'bom.txt',
            oldPath: null,
            oldVersion,
            newVersion: null,
            changes: [deleteMiddle],
          },
        ],
      })

      const committed = gitShowBytes(fixture.repo, 'HEAD:bom.txt')
      expect(committed.subarray(0, bom.length), label).toEqual(bom)
      expect(committed, label).toEqual(encode('first\nthird\n'))
      expect(gitSync(fixture.repo, 'status', '--short'), label).toBe('D bom.txt')
    },
  )
})
