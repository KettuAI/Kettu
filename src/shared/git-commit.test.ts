import { describe, expect, it } from 'vitest'
import type { GitLabRepository, GitStatus, GitTools, PullRequest } from './git'
import {
  isCommitAction,
  isHeadPushed,
  keptCommitBox,
  planCommitActions,
  resolveGlabState,
} from './git-commit'

const HEAD_OID = 'a'.repeat(40)

function makeStatus(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    projectPath: '/repo',
    repo: { root: '/repo', gitDir: '/repo/.git' },
    head: { branch: 'feat/demo', oid: HEAD_OID, detached: false, pushed: false, merge: false },
    upstream: { name: 'origin/feat/demo', ahead: 1, behind: 0 },
    base: { name: 'origin/main', ahead: 1, behind: 0 },
    changes: {
      staged: 0,
      unstaged: 1,
      untracked: 0,
      untrackedExact: true,
      conflicted: 0,
      changed: 1,
      insertions: 3,
      deletions: 1,
    },
    operation: null,
    commits: [{ oid: HEAD_OID, subject: 'wip', authoredAt: 1000, pushed: false }],
    remote: {
      name: 'origin',
      url: 'https://github.com/acme/demo.git',
      github: { owner: 'acme', repo: 'demo' },
    },
    defaultBranch: 'main',
    push: {
      kind: 'remote',
      remote: 'origin',
      github: { owner: 'acme', repo: 'demo' },
      branch: 'feat/demo',
      setUpstream: false,
    },
    lastFetchedAt: 1000,
    updatedAt: 1000,
    stale: false,
    ...overrides,
  }
}

const GITLAB_REPO: GitLabRepository = {
  host: 'gitlab.example.com',
  webOrigin: 'https://gitlab.example.com',
  glabHost: 'gitlab.example.com',
  namespace: 'acme',
  repo: 'demo',
  fullPath: 'acme/demo',
}

const SAMPLE_PR: PullRequest = {
  url: 'https://github.com/acme/demo/pull/42',
  owner: 'acme',
  repo: 'demo',
  number: 42,
  title: 'Demo PR',
  state: 'open',
  head: 'feat/demo',
  base: 'main',
  checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
  review: null,
  mergeable: 'clean',
  updatedAt: 1000,
  author: null,
  createdAt: 1000,
  mergedAt: null,
  closedAt: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
}

describe('isCommitAction', () => {
  it('accepts only the four commit actions', () => {
    expect(isCommitAction('commit')).toBe(true)
    expect(isCommitAction('push')).toBe(true)
    expect(isCommitAction('pr')).toBe(true)
    expect(isCommitAction('amend')).toBe(true)
    expect(isCommitAction('pullRequest')).toBe(false)
    expect(isCommitAction(null)).toBe(false)
    expect(isCommitAction(42)).toBe(false)
  })
})

describe('resolveGlabState', () => {
  it('resolves host-specific auth state and falls back cleanly', () => {
    const tools: GitTools = {
      git: { found: true, version: '2.45.0' },
      gh: { state: 'ready', version: '2.50.0', account: 'alice' },
      glab: {
        state: 'signed-out',
        version: '1.40.0',
        hosts: {
          'gitlab.example.com': { state: 'ready', account: 'alice' },
        },
      },
    }
    expect(resolveGlabState(null, GITLAB_REPO)).toBeNull()
    expect(resolveGlabState(tools, GITLAB_REPO)).toBe('ready')
    expect(
      resolveGlabState(tools, {
        ...GITLAB_REPO,
        host: 'other.example.com',
        glabHost: 'other.example.com',
      }),
    ).toBe('signed-out')
    expect(
      resolveGlabState({ ...tools, glab: { state: 'not-installed', version: null } }, GITLAB_REPO),
    ).toBe('not-installed')
  })
})

describe('isHeadPushed', () => {
  it('prefers host-reported head.pushed over upstream and commits metadata', () => {
    expect(
      isHeadPushed(
        makeStatus({
          head: { branch: 'feat/demo', oid: HEAD_OID, detached: false, pushed: true, merge: false },
          upstream: null,
          commits: [{ oid: HEAD_OID, subject: 'x', authoredAt: 0, pushed: false }],
        }),
      ),
    ).toBe(true)
    expect(
      isHeadPushed(
        makeStatus({
          head: {
            branch: 'feat/demo',
            oid: HEAD_OID,
            detached: false,
            pushed: false,
            merge: false,
          },
          upstream: { name: 'origin/feat/demo', ahead: 0, behind: 0 },
        }),
      ),
    ).toBe(false)
  })

  it('falls back to upstream ahead count and commits when older hosts omit head.pushed', () => {
    expect(
      isHeadPushed(
        makeStatus({
          head: { branch: 'feat/demo', oid: HEAD_OID, detached: false },
          upstream: { name: 'origin/feat/demo', ahead: 0, behind: 0 },
        }),
      ),
    ).toBe(true)
    expect(
      isHeadPushed(
        makeStatus({
          head: { branch: 'feat/demo', oid: HEAD_OID, detached: false },
          upstream: { name: 'origin/feat/demo', ahead: 1, behind: 0 },
          commits: [{ oid: HEAD_OID, subject: 'x', authoredAt: 0, pushed: false }],
        }),
      ),
    ).toBe(false)
    expect(
      isHeadPushed(
        makeStatus({
          head: { branch: 'main', oid: null, detached: false },
          upstream: null,
        }),
      ),
    ).toBe(false)
  })
})

describe('keptCommitBox', () => {
  const kept = { amendHead: null, drafted: false, edited: true }

  it('empties a box left as it was committed, typed or filled for Amend', () => {
    expect(keptCommitBox('fix: retry\n\nbody', 'fix: retry\n\nbody')).toBeNull()
    expect(keptCommitBox('fix: retry', undefined)).toBeNull()
    expect(keptCommitBox(' fix ', ' fix ')).toBeNull()
  })

  it('keeps what was written or emptied while the commit ran', () => {
    expect(keptCommitBox('fix: retry', 'fix: retry, then log')).toEqual(kept)
    expect(keptCommitBox('fix: retry', 'fix: retry ')).toEqual(kept)
    expect(keptCommitBox('fix: retry', '')).toEqual(kept)
    expect(keptCommitBox('fix: retry', '  \n')).toEqual(kept)
  })
})

describe('planCommitActions', () => {
  it('enables all four actions on a feature branch with unpushed non-merge HEAD and ready gh', () => {
    const plan = planCommitActions({
      status: makeStatus(),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'push',
    })
    expect(plan.active).toBe('push')
    expect(plan.prKind).toBe('pr')
    expect(plan.items).toEqual({
      commit: { enabled: true, reason: null },
      push: { enabled: true, reason: null },
      pr: { enabled: true, reason: null },
      amend: { enabled: true, reason: null },
    })
  })

  it('enables push and pr for an unpublished feature branch (setUpstream: true)', () => {
    const plan = planCommitActions({
      status: makeStatus({
        upstream: null,
        push: {
          kind: 'remote',
          remote: 'origin',
          github: { owner: 'acme', repo: 'demo' },
          branch: 'feat/demo',
          setUpstream: true,
        },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'pr',
    })
    expect(plan.active).toBe('pr')
    expect(plan.items.push.enabled).toBe(true)
    expect(plan.items.pr.enabled).toBe(true)
    expect(plan.items.amend.enabled).toBe(true)
  })

  it('falls back active action to commit without mutating remembered when remembered is unavailable', () => {
    const plan = planCommitActions({
      status: makeStatus({
        remote: null,
        upstream: null,
        push: { kind: 'noRemote' },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'push',
    })
    expect(plan.active).toBe('commit')
    expect(plan.items.commit).toEqual({ enabled: true, reason: null })
    expect(plan.items.push).toEqual({ enabled: false, reason: 'noRemote' })
    expect(plan.items.pr).toEqual({ enabled: false, reason: 'noRemote' })
    expect(plan.items.amend).toEqual({ enabled: true, reason: null })
  })

  it('handles unborn repositories with and without a remote', () => {
    const withoutRemote = planCommitActions({
      status: makeStatus({
        head: { branch: 'main', oid: null, detached: false },
        upstream: null,
        remote: null,
        defaultBranch: null,
        push: null,
        commits: [],
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'amend',
    })
    expect(withoutRemote.active).toBe('commit')
    expect(withoutRemote.items.commit.enabled).toBe(true)
    expect(withoutRemote.items.push).toEqual({ enabled: false, reason: 'noRemote' })
    expect(withoutRemote.items.pr).toEqual({ enabled: false, reason: 'noRemote' })
    expect(withoutRemote.items.amend).toEqual({ enabled: false, reason: 'noCommit' })

    const withRemote = planCommitActions({
      status: makeStatus({
        head: { branch: 'main', oid: null, detached: false },
        upstream: null,
        defaultBranch: null,
        push: null,
        commits: [],
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'push',
    })
    expect(withRemote.active).toBe('push')
    expect(withRemote.items.push).toEqual({ enabled: true, reason: null })
    expect(withRemote.items.pr).toEqual({ enabled: false, reason: 'noCommit' })
    expect(withRemote.items.amend).toEqual({ enabled: false, reason: 'noCommit' })
  })

  it('disables amend when HEAD is pushed or is a merge commit', () => {
    const pushed = planCommitActions({
      status: makeStatus({
        head: { branch: 'feat/demo', oid: HEAD_OID, detached: false, pushed: true, merge: false },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'amend',
    })
    expect(pushed.active).toBe('commit')
    expect(pushed.items.amend).toEqual({ enabled: false, reason: 'pushed' })

    const merge = planCommitActions({
      status: makeStatus({
        head: { branch: 'feat/demo', oid: HEAD_OID, detached: false, pushed: false, merge: true },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'amend',
    })
    expect(merge.active).toBe('commit')
    expect(merge.items.amend).toEqual({ enabled: false, reason: 'mergeCommit' })
  })

  it('disables all actions during an in-progress git operation or unresolved conflicts', () => {
    const rebasing = planCommitActions({
      status: makeStatus({ operation: { kind: 'rebase', step: [1, 3] } }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'push',
    })
    expect(rebasing.active).toBe('push')
    expect(rebasing.items.commit).toEqual({ enabled: false, reason: 'operation' })
    expect(rebasing.items.push).toEqual({ enabled: false, reason: 'operation' })
    expect(rebasing.items.pr).toEqual({ enabled: false, reason: 'operation' })
    expect(rebasing.items.amend).toEqual({ enabled: false, reason: 'operation' })

    const conflicted = planCommitActions({
      status: makeStatus({
        changes: {
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 2,
          changed: 2,
          insertions: 0,
          deletions: 0,
        },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'commit',
    })
    expect(conflicted.items.commit).toEqual({ enabled: false, reason: 'operation' })
    expect(conflicted.items.amend).toEqual({ enabled: false, reason: 'operation' })
  })

  it('uses MR wording and checks glab on GitLab remotes', () => {
    const gitlabStatus = makeStatus({
      remote: {
        name: 'origin',
        url: 'https://gitlab.example.com/acme/demo.git',
        github: null,
        gitlab: GITLAB_REPO,
      },
      push: {
        kind: 'remote',
        remote: 'origin',
        github: null,
        gitlab: GITLAB_REPO,
        branch: 'feat/demo',
        setUpstream: false,
      },
    })

    const signedOut = planCommitActions({
      status: gitlabStatus,
      pr: null,
      gh: 'ready',
      glab: 'signed-out',
      remembered: 'pr',
    })
    expect(signedOut.prKind).toBe('mr')
    expect(signedOut.active).toBe('commit')
    expect(signedOut.items.pr).toEqual({ enabled: false, reason: 'glabSignedOut' })

    const missing = planCommitActions({
      status: gitlabStatus,
      pr: null,
      gh: 'ready',
      glab: 'not-installed',
      remembered: 'pr',
    })
    expect(missing.items.pr).toEqual({ enabled: false, reason: 'glabMissing' })

    const existingMr = planCommitActions({
      status: gitlabStatus,
      pr: { ...SAMPLE_PR, provider: 'gitlab' },
      gh: 'ready',
      glab: 'ready',
      remembered: 'pr',
    })
    expect(existingMr.items.pr).toEqual({ enabled: false, reason: 'mrExists' })

    const ready = planCommitActions({
      status: gitlabStatus,
      pr: null,
      gh: 'signed-out',
      glab: 'ready',
      remembered: 'pr',
    })
    expect(ready.prKind).toBe('mr')
    expect(ready.active).toBe('pr')
    expect(ready.items.pr).toEqual({ enabled: true, reason: null })
  })

  it('reports exact reasons for GitHub CLI state, non-PR remote, existing PR, and default branch', () => {
    const nonHosted = planCommitActions({
      status: makeStatus({
        remote: { name: 'origin', url: 'https://git.internal/team/repo.git', github: null },
        push: {
          kind: 'remote',
          remote: 'origin',
          github: null,
          branch: 'feat/demo',
          setUpstream: false,
        },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'pr',
    })
    expect(nonHosted.items.push.enabled).toBe(true)
    expect(nonHosted.items.pr).toEqual({ enabled: false, reason: 'noPrHost' })

    expect(
      planCommitActions({
        status: makeStatus(),
        pr: null,
        gh: 'not-installed',
        glab: null,
        remembered: 'commit',
      }).items.pr,
    ).toEqual({ enabled: false, reason: 'ghMissing' })

    expect(
      planCommitActions({
        status: makeStatus(),
        pr: null,
        gh: 'signed-out',
        glab: null,
        remembered: 'commit',
      }).items.pr,
    ).toEqual({ enabled: false, reason: 'ghSignedOut' })

    expect(
      planCommitActions({
        status: makeStatus(),
        pr: null,
        gh: null,
        glab: null,
        remembered: 'commit',
      }).items.pr,
    ).toEqual({ enabled: false, reason: 'loadingTools' })

    expect(
      planCommitActions({
        status: makeStatus(),
        pr: SAMPLE_PR,
        gh: 'ready',
        glab: null,
        remembered: 'commit',
      }).items.pr,
    ).toEqual({ enabled: false, reason: 'prExists' })

    const onDefault = planCommitActions({
      status: makeStatus({
        head: { branch: 'main', oid: HEAD_OID, detached: false, pushed: false, merge: false },
        push: {
          kind: 'remote',
          remote: 'origin',
          github: { owner: 'acme', repo: 'demo' },
          branch: 'main',
          setUpstream: false,
        },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'pr',
    })
    expect(onDefault.items.push.enabled).toBe(true)
    expect(onDefault.items.pr).toEqual({ enabled: false, reason: 'defaultBranch' })

    const crossForkDefault = planCommitActions({
      status: makeStatus({
        head: { branch: 'main', oid: HEAD_OID, detached: false, pushed: false, merge: false },
        push: {
          kind: 'remote',
          remote: 'fork',
          github: { owner: 'alice', repo: 'demo' },
          branch: 'main',
          setUpstream: false,
        },
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'pr',
    })
    expect(crossForkDefault.items.pr).toEqual({ enabled: true, reason: null })
  })

  it('reports detached HEAD, diverged/behind upstream, and push target blockers', () => {
    const detached = planCommitActions({
      status: makeStatus({
        head: { branch: null, oid: HEAD_OID, detached: true, pushed: false, merge: false },
        push: null,
      }),
      pr: null,
      gh: 'ready',
      glab: null,
      remembered: 'push',
    })
    expect(detached.items.commit.enabled).toBe(true)
    expect(detached.items.push).toEqual({ enabled: false, reason: 'noBranch' })
    expect(detached.items.pr).toEqual({ enabled: false, reason: 'noBranch' })
    expect(detached.items.amend.enabled).toBe(true)

    expect(
      planCommitActions({
        status: makeStatus({ upstream: { name: 'origin/feat/demo', ahead: 1, behind: 2 } }),
        pr: null,
        gh: 'ready',
        glab: null,
        remembered: 'commit',
      }).items.push,
    ).toEqual({ enabled: false, reason: 'diverged' })

    expect(
      planCommitActions({
        status: makeStatus({ upstream: { name: 'origin/feat/demo', ahead: 0, behind: 2 } }),
        pr: null,
        gh: 'ready',
        glab: null,
        remembered: 'commit',
      }).items.push,
    ).toEqual({ enabled: false, reason: 'behind' })

    for (const kind of ['unknownRemote', 'localUpstream'] as const) {
      expect(
        planCommitActions({
          status: makeStatus({ push: { kind } }),
          pr: null,
          gh: 'ready',
          glab: null,
          remembered: 'commit',
        }).items.push,
      ).toEqual({ enabled: false, reason: kind })
    }

    expect(
      planCommitActions({
        status: makeStatus({ push: { kind: 'otherName', upstream: 'origin/other' } }),
        pr: null,
        gh: 'ready',
        glab: null,
        remembered: 'commit',
      }).items.push,
    ).toEqual({ enabled: false, reason: 'otherName' })
  })
})
