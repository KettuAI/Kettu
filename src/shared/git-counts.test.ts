import { describe, expect, it } from 'vitest'
import {
  GIT_CHANGES_LIMIT,
  GIT_STATUS_COMMIT_LIMIT,
  type ChangedFile,
  type CommitSummary,
  type GitStatus,
} from './git'
import { resolveCommitListSummary, resolveStashUntracked } from './git-counts'
import enGit from './locales/en/git.json'
import zhGit from './locales/zh-CN/git.json'

function untrackedFile(path: string): ChangedFile {
  return { path, oldPath: null, status: 'untracked', insertions: null, deletions: null }
}

function modifiedFile(path: string): ChangedFile {
  return { path, oldPath: null, status: 'modified', insertions: 1, deletions: 0 }
}

function makeCommits(count: number, pushed = false, prefix = 'commit'): CommitSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    oid: String(index + 1).padStart(40, 'a'),
    subject: `${prefix} ${index + 1}`,
    authoredAt: 1_700_000_000_000 - index * 1_000,
    pushed,
  }))
}

function makeStatus(
  overrides: Partial<Pick<GitStatus, 'commits' | 'upstream' | 'base' | 'push'>> = {},
): Pick<GitStatus, 'commits' | 'upstream' | 'base' | 'push'> {
  return {
    commits: [],
    upstream: { name: 'origin/main', ahead: 0, behind: 0 },
    base: null,
    push: {
      kind: 'remote',
      remote: 'origin',
      github: null,
      branch: 'main',
      setUpstream: false,
    },
    ...overrides,
  }
}

describe('resolveStashUntracked (#7096)', () => {
  it('counts individual untracked files inside a new directory even when summary collapsed it to 1', () => {
    const files = [
      untrackedFile('new/a.txt'),
      untrackedFile('new/b.txt'),
      untrackedFile('new/c.txt'),
    ]
    // Simulates an older host or directory-collapsed summary where status.changes.untracked is 1.
    expect(resolveStashUntracked({ untracked: 1 }, files, null)).toEqual({
      hasUntracked: true,
      exactCount: 3,
    })
    // Same 3 files placed at the repository root produce the identical exact count.
    expect(
      resolveStashUntracked(
        { untracked: 3, untrackedExact: true },
        [untrackedFile('a.txt'), untrackedFile('b.txt'), untrackedFile('c.txt')],
        null,
      ),
    ).toEqual({
      hasUntracked: true,
      exactCount: 3,
    })
  })

  it('omits exact count when only directory entries are known or the file list is truncated/unavailable', () => {
    // Older host summary with no file list loaded yet: avoid displaying collapsed directory count.
    expect(resolveStashUntracked({ untracked: 1 }, null, null)).toEqual({
      hasUntracked: true,
      exactCount: null,
    })
    // Host explicitly marked untrackedExact: false (e.g. ls-files exceeded maxBuffer).
    expect(resolveStashUntracked({ untracked: 1, untrackedExact: false }, null, null)).toEqual({
      hasUntracked: true,
      exactCount: null,
    })
    // File list truncated at GIT_CHANGES_LIMIT without exact host confirmation.
    const truncatedFiles = Array.from({ length: GIT_CHANGES_LIMIT }, (_, i) =>
      untrackedFile(`dir/f${i}.txt`),
    )
    expect(resolveStashUntracked({ untracked: 1 }, truncatedFiles, null)).toEqual({
      hasUntracked: true,
      exactCount: null,
    })
    // File list includes an untracked nested repository directory entry (`nested/`).
    expect(
      resolveStashUntracked(
        { untracked: 3, untrackedExact: false },
        [untrackedFile('nested/'), untrackedFile('new/a.txt'), untrackedFile('new/b.txt')],
        null,
      ),
    ).toEqual({
      hasUntracked: true,
      exactCount: null,
    })
    // File list failed to refresh (stale) and host did not confirm exact count.
    expect(
      resolveStashUntracked({ untracked: 1 }, [untrackedFile('new/a.txt')], 'git status failed'),
    ).toEqual({
      hasUntracked: true,
      exactCount: null,
    })
  })

  it('uses exact host count when untrackedExact is true even before files load or past changes limit', () => {
    expect(resolveStashUntracked({ untracked: 3, untrackedExact: true }, null, null)).toEqual({
      hasUntracked: true,
      exactCount: 3,
    })
    const truncatedFiles = Array.from({ length: GIT_CHANGES_LIMIT }, (_, i) =>
      untrackedFile(`dir/f${i}.txt`),
    )
    expect(
      resolveStashUntracked({ untracked: 512, untrackedExact: true }, truncatedFiles, null),
    ).toEqual({
      hasUntracked: true,
      exactCount: 512,
    })
  })

  it('handles zero untracked files and mixed tracked + untracked working trees', () => {
    expect(resolveStashUntracked({ untracked: 0, untrackedExact: true }, [], null)).toEqual({
      hasUntracked: false,
      exactCount: 0,
    })
    expect(
      resolveStashUntracked(
        { untracked: 2, untrackedExact: true },
        [modifiedFile('README.md'), untrackedFile('new/a.txt'), untrackedFile('new/b.txt')],
        null,
      ),
    ).toEqual({
      hasUntracked: true,
      exactCount: 2,
    })
    // Brief race while files list still lags behind status.changes.untracked > 0.
    expect(
      resolveStashUntracked({ untracked: 3, untrackedExact: true }, [modifiedFile('a.ts')], null),
    ).toEqual({
      hasUntracked: true,
      exactCount: 3,
    })
  })
})

describe('resolveCommitListSummary (#7095)', () => {
  it('uses full upstream.ahead (25) for push and badge counts while flagging the 20-commit cap', () => {
    const summary = resolveCommitListSummary(
      makeStatus({
        commits: makeCommits(GIT_STATUS_COMMIT_LIMIT, false),
        upstream: { name: 'origin/main', ahead: 25, behind: 0 },
      }),
    )

    expect(summary.local).toHaveLength(20)
    expect(summary.pushed).toHaveLength(0)
    expect(summary.unpushedCount).toBe(25)
    expect(summary.pushCount).toBe(25)
    expect(summary.hiddenLocalCount).toBe(5)
    expect(summary.hiddenPushedCount).toBe(0)
    expect(summary.recentLimitReached).toBe(true)
    expect(summary.totalBranchCommits).toBe(25)
  })

  it('matches list length with no truncation notice when ahead <= 20', () => {
    const ahead15 = resolveCommitListSummary(
      makeStatus({
        commits: makeCommits(15, false),
        upstream: { name: 'origin/main', ahead: 15, behind: 0 },
      }),
    )
    expect(ahead15.unpushedCount).toBe(15)
    expect(ahead15.pushCount).toBe(15)
    expect(ahead15.hiddenLocalCount).toBe(0)
    expect(ahead15.recentLimitReached).toBe(false)

    // Exact boundary of 20 commits is not truncated.
    const ahead20 = resolveCommitListSummary(
      makeStatus({
        commits: makeCommits(20, false),
        upstream: { name: 'origin/main', ahead: 20, behind: 0 },
      }),
    )
    expect(ahead20.unpushedCount).toBe(20)
    expect(ahead20.pushCount).toBe(20)
    expect(ahead20.hiddenLocalCount).toBe(0)
    expect(ahead20.recentLimitReached).toBe(false)
  })

  it('omits pushCount when pushing to a remote other than upstream (triangular workflow)', () => {
    const summary = resolveCommitListSummary(
      makeStatus({
        commits: makeCommits(20, false),
        upstream: { name: 'upstream/main', ahead: 25, behind: 0 },
        push: {
          kind: 'remote',
          remote: 'fork',
          github: null,
          branch: 'feat',
          setUpstream: false,
        },
      }),
    )

    expect(summary.pushCount).toBeNull()
    expect(summary.unpushedCount).toBe(25)
    expect(summary.hiddenLocalCount).toBe(5)
    expect(summary.recentLimitReached).toBe(true)
  })

  it('tracks hidden pushed commits on feature branches when base.ahead exceeds the 20-commit cap', () => {
    const summary = resolveCommitListSummary(
      makeStatus({
        commits: [...makeCommits(3, false, 'local'), ...makeCommits(17, true, 'pushed')],
        upstream: { name: 'origin/feat', ahead: 3, behind: 0 },
        base: { name: 'origin/main', ahead: 25, behind: 0 },
        push: {
          kind: 'remote',
          remote: 'origin',
          github: null,
          branch: 'feat',
          setUpstream: false,
        },
      }),
    )

    expect(summary.unpushedCount).toBe(3)
    expect(summary.pushCount).toBe(3)
    expect(summary.hiddenLocalCount).toBe(0)
    expect(summary.hiddenPushedCount).toBe(5)
    expect(summary.recentLimitReached).toBe(true)
    expect(summary.totalBranchCommits).toBe(25)
  })

  it('uses base.ahead for unpublished feature branches exceeding 20 commits', () => {
    const summary = resolveCommitListSummary(
      makeStatus({
        commits: makeCommits(20, false),
        upstream: null,
        base: { name: 'origin/main', ahead: 25, behind: 0 },
        push: {
          kind: 'remote',
          remote: 'origin',
          github: null,
          branch: 'feat',
          setUpstream: true,
        },
      }),
    )

    expect(summary.unpushedCount).toBe(25)
    expect(summary.pushCount).toBeNull()
    expect(summary.hiddenLocalCount).toBe(5)
    expect(summary.recentLimitReached).toBe(true)
    expect(summary.totalBranchCommits).toBe(25)
  })

  it('defines en and zh-CN copy for the recent-history limit annotation', () => {
    expect(enGit.pane.commits.recentLimit).toContain('{{count}}')
    expect(zhGit.pane.commits.recentLimit).toContain('{{count}}')
  })
})
