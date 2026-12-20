import { describe, expect, it } from 'vitest'
import {
  defaultBranchPendingWork,
  evaluateBoardPrAction,
  isPullRequestReadyToMerge,
  isSamePullRequestBranch,
  isSameRepoDefaultBranch,
  isValidBranchName,
  planDefaultBranchPrSteps,
  suggestPrBranchName,
  validatePrBranchName,
  type GitStatus,
  type PullRequest,
} from './git'

function makeStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    projectPath: '/workspace/repo',
    repo: { root: '/workspace/repo', gitDir: '/workspace/repo/.git' },
    head: { branch: 'main', oid: 'abc1234', detached: false },
    upstream: { name: 'origin/main', ahead: 0, behind: 0 },
    base: null,
    changes: {
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
      insertions: 0,
      deletions: 0,
    },
    operation: null,
    commits: [],
    remote: {
      name: 'origin',
      url: 'https://github.com/octo/repo.git',
      github: { owner: 'octo', repo: 'repo' },
    },
    defaultBranch: 'main',
    push: {
      kind: 'remote',
      remote: 'origin',
      github: { owner: 'octo', repo: 'repo' },
      branch: 'main',
      setUpstream: false,
    },
    lastFetchedAt: 1000,
    updatedAt: 1000,
    stale: false,
    ...overrides,
  }
}

describe('branch name validation', () => {
  it('accepts valid feature branch names and rejects unsafe git refs', () => {
    expect(isValidBranchName('feat/board-pr-guide')).toBe(true)
    expect(isValidBranchName('fix/issue-5504')).toBe(true)
    expect(isValidBranchName('release/v1.2.3')).toBe(true)

    expect(isValidBranchName('')).toBe(false)
    expect(isValidBranchName('@')).toBe(false)
    expect(isValidBranchName('HEAD')).toBe(false)
    expect(isValidBranchName('-flag')).toBe(false)
    expect(isValidBranchName('--exec=bad')).toBe(false)
    expect(isValidBranchName('/leading')).toBe(false)
    expect(isValidBranchName('trailing/')).toBe(false)
    expect(isValidBranchName('trailing.')).toBe(false)
    expect(isValidBranchName('a..b')).toBe(false)
    expect(isValidBranchName('a@{0}')).toBe(false)
    expect(isValidBranchName('a//b')).toBe(false)
    expect(isValidBranchName('has space')).toBe(false)
    expect(isValidBranchName('bad~name')).toBe(false)
    expect(isValidBranchName('bad:name')).toBe(false)
    expect(isValidBranchName('feat/.hidden')).toBe(false)
    expect(isValidBranchName('feat/branch.lock')).toBe(false)
    expect(isValidBranchName('a'.repeat(251))).toBe(false)
  })

  it('distinguishes empty, invalid, same-as-base, existing, and valid branch candidates', () => {
    expect(validatePrBranchName('   ', ['main', 'feat/a'], 'main')).toBe('empty')
    expect(validatePrBranchName('--bad', ['main', 'feat/a'], 'main')).toBe('invalid')
    expect(validatePrBranchName('main', ['main', 'feat/a'], 'main')).toBe('sameAsBase')
    expect(validatePrBranchName('feat/a', ['main', 'feat/a'], 'main')).toBe('exists')
    expect(validatePrBranchName('  feat/new  ', ['main', 'feat/a'], 'main')).toBe('ok')
  })
})

describe('same-branch detection', () => {
  it('detects same-repo default branch while allowing cross-repo fork pushes', () => {
    expect(isSameRepoDefaultBranch(makeStatus())).toBe(true)
    expect(
      isSameRepoDefaultBranch(
        makeStatus({
          head: { branch: 'feat/new-ui', oid: 'abc1234', detached: false },
          push: {
            kind: 'remote',
            remote: 'origin',
            github: { owner: 'octo', repo: 'repo' },
            branch: 'feat/new-ui',
            setUpstream: true,
          },
        }),
      ),
    ).toBe(false)
    expect(
      isSameRepoDefaultBranch(
        makeStatus({
          head: { branch: null, oid: 'abc1234', detached: true },
          push: null,
        }),
      ),
    ).toBe(false)

    // Fork pushing contributor:main into upstream:main is a valid cross-repo PR.
    const forkStatus = makeStatus({
      push: {
        kind: 'remote',
        remote: 'fork',
        github: { owner: 'contributor', repo: 'repo' },
        branch: 'main',
        setUpstream: false,
      },
    })
    expect(isSameRepoDefaultBranch(forkStatus)).toBe(false)
    expect(isSamePullRequestBranch(forkStatus, 'main', 'main')).toBe(false)
  })

  it('identifies identical base and head branches on the same repository', () => {
    const status = makeStatus()
    expect(isSamePullRequestBranch(status, 'main', 'main')).toBe(true)
    expect(isSamePullRequestBranch(status, 'main', 'feat/x')).toBe(false)
    expect(isSamePullRequestBranch(status, '', 'main')).toBe(false)
  })
})

describe('evaluateBoardPrAction', () => {
  it('State 1: disables Create PR on clean default branch with no ahead commits and no PR', () => {
    const action = evaluateBoardPrAction(makeStatus(), null, false)
    expect(action).toEqual({
      kind: 'disabled',
      enabled: false,
      reason: 'defaultBranchClean',
    })
  })

  it('State 2: enables one-step guide on default branch with uncommitted edits or ahead commits', () => {
    const dirtyOnly = evaluateBoardPrAction(
      makeStatus({
        changes: {
          staged: 1,
          unstaged: 2,
          untracked: 1,
          conflicted: 0,
          insertions: 10,
          deletions: 3,
        },
      }),
      null,
      false,
    )
    expect(dirtyOnly).toEqual({
      kind: 'default-branch-guide',
      enabled: true,
      defaultBranch: 'main',
      dirtyCount: 4,
      aheadCount: 0,
    })

    const aheadOnly = evaluateBoardPrAction(
      makeStatus({
        upstream: { name: 'origin/main', ahead: 2, behind: 0 },
      }),
      null,
      false,
    )
    expect(aheadOnly).toEqual({
      kind: 'default-branch-guide',
      enabled: true,
      defaultBranch: 'main',
      dirtyCount: 0,
      aheadCount: 2,
    })

    const both = evaluateBoardPrAction(
      makeStatus({
        upstream: { name: 'origin/main', ahead: 1, behind: 0 },
        changes: {
          staged: 0,
          unstaged: 3,
          untracked: 0,
          conflicted: 0,
          insertions: 5,
          deletions: 1,
        },
      }),
      null,
      false,
    )
    expect(both).toEqual({
      kind: 'default-branch-guide',
      enabled: true,
      defaultBranch: 'main',
      dirtyCount: 3,
      aheadCount: 1,
    })
  })

  it('disables default branch guide during conflicts, rebase/merge, or non-GitHub remotes', () => {
    expect(
      evaluateBoardPrAction(
        makeStatus({
          changes: {
            staged: 0,
            unstaged: 1,
            untracked: 0,
            conflicted: 1,
            insertions: 0,
            deletions: 0,
          },
        }),
        null,
        false,
      ),
    ).toEqual({ kind: 'disabled', enabled: false, reason: 'operation' })

    expect(
      evaluateBoardPrAction(
        makeStatus({
          operation: { kind: 'rebase' },
          upstream: { name: 'origin/main', ahead: 1, behind: 0 },
        }),
        null,
        false,
      ),
    ).toEqual({ kind: 'disabled', enabled: false, reason: 'operation' })

    expect(
      evaluateBoardPrAction(
        makeStatus({
          remote: {
            name: 'origin',
            url: 'https://gitlab.com/org/repo.git',
            github: null,
            gitlab: {
              host: 'gitlab.com',
              webOrigin: 'https://gitlab.com',
              glabHost: 'gitlab.com',
              namespace: 'org',
              repo: 'repo',
              projectPath: 'org/repo',
            },
          },
          push: {
            kind: 'remote',
            remote: 'origin',
            github: null,
            branch: 'main',
            setUpstream: false,
          },
          changes: {
            staged: 1,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            insertions: 4,
            deletions: 0,
          },
        }),
        null,
        false,
      ),
    ).toEqual({ kind: 'disabled', enabled: false, reason: 'defaultBranch' })
  })

  it('State 3: keeps unpublished feature branches (no upstream) enabled for direct PR creation', () => {
    const unpublishedFeature = makeStatus({
      head: { branch: 'feat/new-ui', oid: 'def5678', detached: false },
      upstream: null,
      base: { name: 'origin/main', ahead: 2, behind: 0 },
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/new-ui',
        setUpstream: true,
      },
    })
    expect(evaluateBoardPrAction(unpublishedFeature, null, false)).toEqual({
      kind: 'open-create',
      enabled: true,
      unpublished: true,
    })

    const publishedFeature = makeStatus({
      head: { branch: 'feat/new-ui', oid: 'def5678', detached: false },
      upstream: { name: 'origin/feat/new-ui', ahead: 0, behind: 0 },
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/new-ui',
        setUpstream: false,
      },
    })
    expect(evaluateBoardPrAction(publishedFeature, null, false)).toEqual({
      kind: 'open-create',
      enabled: true,
      unpublished: false,
    })
  })

  it('always enables opening an existing PR and handles busy/detached/no-remote states', () => {
    expect(evaluateBoardPrAction(makeStatus(), { number: 412 }, true)).toEqual({
      kind: 'open-existing',
      enabled: true,
      prNumber: 412,
    })
    expect(evaluateBoardPrAction(makeStatus(), null, true)).toEqual({
      kind: 'disabled',
      enabled: false,
      reason: 'busy',
    })
    expect(
      evaluateBoardPrAction(
        makeStatus({ head: { branch: null, oid: 'abc1234', detached: true }, push: null }),
        null,
        false,
      ),
    ).toEqual({ kind: 'disabled', enabled: false, reason: 'noBranch' })
    expect(
      evaluateBoardPrAction(makeStatus({ remote: null, push: { kind: 'noRemote' } }), null, false),
    ).toEqual({ kind: 'disabled', enabled: false, reason: 'noRemote' })
  })
})

describe('suggestPrBranchName and planDefaultBranchPrSteps', () => {
  it('derives a safe unique branch suggestion from unpushed commit subjects or fallback', () => {
    const fromCommit = suggestPrBranchName(
      makeStatus({
        commits: [
          {
            oid: '111',
            subject: 'fix(board): disable create PR on default branch',
            authoredAt: 1000,
            pushed: false,
          },
        ],
      }),
      ['main'],
    )
    expect(fromCommit).toBe('fix/disable-create-pr-on-default-branch')
    expect(isValidBranchName(fromCommit)).toBe(true)

    const deduped = suggestPrBranchName(makeStatus({ commits: [] }), ['main', 'feat/changes'])
    expect(deduped).toBe('feat/changes-2')

    const nonAsciiFallback = suggestPrBranchName(
      makeStatus({
        commits: [
          { oid: '222', subject: '修复默认分支表单空白问题', authoredAt: 1000, pushed: false },
        ],
      }),
      ['main'],
    )
    expect(nonAsciiFallback).toBe('feat/changes')
  })

  it('plans full and resumable step sequences across default branch preparation', () => {
    // Full dirty + ahead on default branch.
    expect(
      planDefaultBranchPrSteps(
        makeStatus({
          upstream: { name: 'origin/main', ahead: 1, behind: 0 },
          changes: {
            staged: 1,
            unstaged: 0,
            untracked: 0,
            conflicted: 0,
            insertions: 2,
            deletions: 0,
          },
        }),
      ),
    ).toEqual(['createBranch', 'commit', 'push'])

    // Ahead commits only (clean working tree) on default branch.
    expect(
      planDefaultBranchPrSteps(
        makeStatus({
          upstream: { name: 'origin/main', ahead: 2, behind: 0 },
        }),
      ),
    ).toEqual(['createBranch', 'push'])

    // Resume after branch switch succeeded, commit failed.
    const afterSwitchDirty = makeStatus({
      head: { branch: 'feat/changes', oid: 'abc1234', detached: false },
      upstream: null,
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/changes',
        setUpstream: true,
      },
      changes: {
        staged: 0,
        unstaged: 2,
        untracked: 0,
        conflicted: 0,
        insertions: 5,
        deletions: 1,
      },
    })
    expect(planDefaultBranchPrSteps(afterSwitchDirty)).toEqual(['commit', 'push'])
    expect(defaultBranchPendingWork(afterSwitchDirty).committableCount).toBe(2)

    // Resume after commit succeeded, push failed.
    const afterCommitUnpublished = makeStatus({
      head: { branch: 'feat/changes', oid: 'def5678', detached: false },
      upstream: null,
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/changes',
        setUpstream: true,
      },
    })
    expect(planDefaultBranchPrSteps(afterCommitUnpublished)).toEqual(['push'])

    // All steps complete: pushed feature branch with clean working tree.
    const allDone = makeStatus({
      head: { branch: 'feat/changes', oid: 'def5678', detached: false },
      upstream: { name: 'origin/feat/changes', ahead: 0, behind: 0 },
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/changes',
        setUpstream: false,
      },
    })
    expect(planDefaultBranchPrSteps(allDone)).toEqual([])

    // Branch pushed without -u (upstream inferred from refs/remotes/<remote>/<branch>, setUpstream: false)
    // requires no redundant push when in sync and only a push step when locally ahead.
    const inferredAhead = makeStatus({
      head: { branch: 'feat/no-u', oid: 'def5678', detached: false },
      upstream: { name: 'origin/feat/no-u', ahead: 1, behind: 0 },
      push: {
        kind: 'remote',
        remote: 'origin',
        github: { owner: 'octo', repo: 'repo' },
        branch: 'feat/no-u',
        setUpstream: false,
      },
    })
    expect(planDefaultBranchPrSteps(inferredAhead)).toEqual(['push'])
    expect(evaluateBoardPrAction(inferredAhead, null, false)).toEqual({
      kind: 'open-create',
      enabled: true,
      unpublished: false,
    })
    expect(evaluateBoardPrAction(inferredAhead, { number: 77 }, false)).toEqual({
      kind: 'open-existing',
      enabled: true,
      prNumber: 77,
    })
  })
})

describe('isPullRequestReadyToMerge', () => {
  function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
    return {
      provider: 'gitlab',
      url: 'https://gitlab.example.com/org/repo/-/merge_requests/12',
      owner: 'org',
      repo: 'repo',
      number: 12,
      title: 'Merge request',
      state: 'open',
      head: 'feat/ci',
      base: 'main',
      checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
      review: null,
      mergeable: 'clean',
      updatedAt: 1000,
      author: null,
      createdAt: 1000,
      mergedAt: null,
      closedAt: null,
      additions: 0,
      deletions: 0,
      changedFiles: 1,
      ...overrides,
    }
  }

  it('allows confirmed passing checks or confirmed no-CI, and blocks pending, failing, or unknown CI', () => {
    expect(isPullRequestReadyToMerge(makePr())).toBe(true)
    expect(
      isPullRequestReadyToMerge(
        makePr({ checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] } }),
      ),
    ).toBe(true)

    expect(
      isPullRequestReadyToMerge(
        makePr({
          checks: { state: 'none', unknown: true, passed: 0, failed: 0, pending: 0, runs: [] },
          mergeable: 'clean',
        }),
      ),
    ).toBe(false)
    expect(
      isPullRequestReadyToMerge(
        makePr({ checks: { state: 'pending', passed: 0, failed: 0, pending: 1, runs: [] } }),
      ),
    ).toBe(false)
    expect(
      isPullRequestReadyToMerge(
        makePr({ checks: { state: 'failing', passed: 0, failed: 1, pending: 0, runs: [] } }),
      ),
    ).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ mergeable: 'unknown' }))).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ mergeable: 'blocked' }))).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ mergeable: 'conflicting' }))).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ state: 'draft' }))).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ review: 'review_required' }))).toBe(false)
    expect(isPullRequestReadyToMerge(makePr({ review: 'changes_requested' }))).toBe(false)
  })
})
