// What a plugin sees of a repository: the facts of the Git panel, by names that do not change with
// it, without a folder on this computer or a sign-in that an address holds.

import path from 'node:path'
import type {
  BranchGraphCommit,
  BranchList,
  ChangedFile,
  GitStatus,
  PullRequest,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { isInside, samePath } from '../paths'

/** Takes the sign-in out of every address in `text`. */
export function withoutSignIns(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi, '$1')
}

export function statusShape(status: GitStatus, folder: string, platform: Platform) {
  const { repo, head, remote, push, changes, operation } = status
  if (!repo) return null
  const hosted = remote?.github ?? null
  return {
    branch: head.branch,
    commit: head.oid,
    detached: head.detached,
    folder: below(repo.root, folder, platform),
    upstream: status.upstream,
    base: status.base,
    defaultBranch: status.defaultBranch,
    changes: {
      files: changes.changed ?? changes.staged + changes.unstaged + changes.untracked,
      staged: changes.staged,
      unstaged: changes.unstaged,
      untracked: changes.untracked,
      conflicted: changes.conflicted,
      insertions: changes.insertions,
      deletions: changes.deletions,
    },
    operation: operation?.kind ?? null,
    remote: remote && {
      name: remote.name,
      url: withoutSignIns(remote.url),
      owner: hosted?.owner ?? null,
      repo: hosted?.repo ?? null,
    },
    push:
      push?.kind === 'remote'
        ? { remote: push.remote, branch: push.branch, first: push.setUpstream }
        : null,
    fetchedAt: status.lastFetchedAt,
  }
}

/** The path from a repository's top folder to a folder in it, '' when it is that folder. */
function below(root: string, folder: string, platform: Platform): string {
  if (samePath(root, folder, platform) || !isInside(folder, root, platform)) return ''
  const p = platform === 'win32' ? path.win32 : path.posix
  return p.relative(root, folder).split(p.sep).join('/')
}

export function branchesShape({ branches, remoteBranches, remotes }: BranchList) {
  return {
    branches: branches.map(({ name, oid, committedAt, current, worktree }) => ({
      name,
      commit: oid,
      committedAt,
      current,
      inWorktree: worktree !== null,
    })),
    remoteBranches: remoteBranches.map(({ name, oid, committedAt }) => ({
      name,
      commit: oid,
      committedAt,
    })),
    remotes: remotes.map(({ name, url, github }) => ({
      name,
      url: withoutSignIns(url),
      owner: github?.owner ?? null,
      repo: github?.repo ?? null,
    })),
  }
}

export function changeShape({ path, oldPath, status, insertions, deletions }: ChangedFile) {
  return { path, oldPath, status, insertions, deletions }
}

export function commitShape(commit: BranchGraphCommit) {
  return {
    commit: commit.oid,
    parents: commit.parents,
    subject: commit.subject,
    author: commit.authorName,
    authorEmail: commit.authorEmail,
    authoredAt: commit.authoredAt,
    refs: commit.refs.map(({ name, kind }) => ({ name, kind })),
  }
}

export function pullRequestShape(pr: PullRequest) {
  return {
    url: pr.url,
    owner: pr.owner,
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    head: pr.head,
    base: pr.base,
    commit: pr.headOid ?? null,
    author: pr.author?.login ?? null,
    checks: {
      state: pr.checks.unknown ? ('unknown' as const) : pr.checks.state,
      passed: pr.checks.passed,
      failed: pr.checks.failed,
      pending: pr.checks.pending,
      runs: pr.checks.runs.map(({ name, outcome, url }) => ({ name, outcome, url })),
    },
    review: pr.review,
    mergeable: pr.mergeable,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
  }
}
