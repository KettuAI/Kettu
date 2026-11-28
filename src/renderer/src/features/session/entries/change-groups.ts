// Pure grouping helper that assigns a turn's changed files to their owning repositories
// by longest path prefix and computes repository-relative display paths.

import type { ProjectRepository } from '@shared/agent-host'
import type { GitStatus, RepositorySummary } from '@shared/git'
import {
  hostFilePath,
  isAbsolutePath,
  relativeToRoot,
} from '@renderer/features/files/file-location'
import { relativePath } from '@renderer/lib/format'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import {
  isPathWithinRepo,
  normalizeRepoPathKey,
  repoPathBasename,
} from '@renderer/stores/project-repos'
import type { TurnChange } from '../turn-work'

export interface GitStatusHint {
  root?: string | null
  branch?: string | null
}

export interface GroupTurnChangesInput {
  changes: readonly TurnChange[]
  projectPath: string
  sessionFolders?: readonly string[] | null
  repositories?: readonly ProjectRepository[] | null
  repositorySummaries?: readonly RepositorySummary[] | null
  /** Lightweight status hints (or full `GitStatus` records) keyed by path. */
  gitStatuses?: Readonly<Record<string, GitStatus | GitStatusHint | undefined>> | null
}

export interface GroupedTurnChange {
  change: TurnChange
  /** Display path relative to the matched repository root, or relative to `projectPath` for Other. */
  displayPath: string
  /** Path relative to the matched Git repository root, or null for non-Git/Other groups. */
  repoRelativePath: string | null
}

export interface TurnChangeRepoGroup {
  /** Normalized root path key, or `'other'` for files outside every known directory/repository. */
  key: string
  /** Host-qualified root path for matched groups, or null for Other. */
  repoRoot: string | null
  /** Display name for matched groups, or null for Other (rendered via i18n). */
  name: string | null
  /** Branch name when known from live status or repository summary, else null. */
  branch: string | null
  /** True when the group is a Git repository and supports Review/Commit actions. */
  git: boolean
  items: GroupedTurnChange[]
}

export interface TurnChangeGrouping {
  /** True when files span at least two distinct groups (multi-repo card layout). */
  grouped: boolean
  /** Number of distinct matched groups (excluding Other). */
  repositoryCount: number
  groups: TurnChangeRepoGroup[]
}

interface CandidateRoot {
  key: string
  root: string
  name: string
  branch: string | null
  git: boolean
}

function toQualifiedTarget(rawPath: string, projectPath: string): string {
  if (hostOfPath(rawPath) !== null) return rawPath
  const hostId = hostOfPath(projectPath)
  if (isAbsolutePath(rawPath)) {
    return hostId === null ? rawPath : onHost(hostId, rawPath)
  }
  const joined = hostFilePath(projectPath, rawPath)
  return hostId === null ? joined : onHost(hostId, joined)
}

function statusBranch(entry: GitStatus | GitStatusHint | undefined): string | null {
  if (!entry) return null
  if ('head' in entry) return entry.head?.branch ?? null
  return entry.branch ?? null
}

function statusRoot(entry: GitStatus | GitStatusHint | undefined): string | null {
  if (!entry) return null
  if ('repo' in entry) return entry.repo?.root ?? null
  return entry.root ?? null
}

/**
 * Groups `changes` by longest matching repository/folder prefix within the session workspace.
 * Unmatched paths are collected in a trailing `Other` group (`repoRoot: null`).
 */
export function groupTurnChanges({
  changes,
  projectPath,
  sessionFolders,
  repositories,
  repositorySummaries,
  gitStatuses,
}: GroupTurnChangesInput): TurnChangeGrouping {
  if (changes.length === 0) {
    return { grouped: false, repositoryCount: 0, groups: [] }
  }

  const hostId = hostOfPath(projectPath)
  const qualify = (raw: string): string =>
    hostId !== null && hostOfPath(raw) === null ? onHost(hostId, raw) : raw

  const candidates = new Map<string, CandidateRoot>()
  const upsert = (
    rawRoot: string,
    info: { name?: string; branch?: string | null; git?: boolean },
  ): void => {
    if (!rawRoot) return
    const root = qualify(rawRoot)
    const key = normalizeRepoPathKey(root)
    const existing = candidates.get(key)
    if (existing) {
      if (info.git) existing.git = true
      if (info.branch) existing.branch = info.branch
      if (info.name && !existing.name) existing.name = info.name
      return
    }
    candidates.set(key, {
      key,
      root,
      name: info.name || repoPathBasename(root),
      branch: info.branch ?? null,
      git: info.git ?? false,
    })
  }

  for (const repo of repositories ?? []) {
    if (repo.missing) continue
    upsert(repo.path, { name: repo.name, git: repo.git })
  }
  for (const summary of repositorySummaries ?? []) {
    if (summary.failed) continue
    upsert(summary.root, { name: summary.name, branch: summary.branch, git: true })
  }
  for (const folder of sessionFolders ?? []) {
    upsert(folder, {})
  }

  if (gitStatuses) {
    const statusByKey = new Map<string, GitStatus | GitStatusHint>()
    for (const [path, status] of Object.entries(gitStatuses)) {
      if (!status) continue
      statusByKey.set(normalizeRepoPathKey(path), status)
      const root = statusRoot(status)
      if (root) statusByKey.set(normalizeRepoPathKey(qualify(root)), status)
    }

    const projectStatus = statusByKey.get(normalizeRepoPathKey(projectPath))
    const projectRepoRoot = statusRoot(projectStatus)
    if (projectRepoRoot) {
      upsert(projectRepoRoot, { branch: statusBranch(projectStatus), git: true })
    }

    for (const candidate of candidates.values()) {
      const matched = statusByKey.get(candidate.key)
      if (!matched) continue
      const branch = statusBranch(matched)
      if (branch) candidate.branch = branch
      if (statusRoot(matched)) candidate.git = true
    }
  }

  // Longest normalized path key wins so nested sub-repositories win over their parent folder.
  const orderedCandidates = [...candidates.values()].sort((a, b) => b.key.length - a.key.length)

  const groupsByKey = new Map<string, TurnChangeRepoGroup>()
  let otherGroup: TurnChangeRepoGroup | null = null

  for (const change of changes) {
    const target = toQualifiedTarget(change.path, projectPath)
    const rawTarget = hostPath(target)
    let matched: CandidateRoot | null = null
    let rel: string | null = null
    for (const candidate of orderedCandidates) {
      if (!isPathWithinRepo(target, candidate.root)) continue
      const candidateRel = relativeToRoot(rawTarget, candidate.root)
      if (candidateRel === null) continue
      matched = candidate
      rel = candidateRel
      break
    }

    if (matched && rel !== null) {
      let group = groupsByKey.get(matched.key)
      if (!group) {
        group = {
          key: matched.key,
          repoRoot: matched.root,
          name: matched.name,
          branch: matched.branch,
          git: matched.git,
          items: [],
        }
        groupsByKey.set(matched.key, group)
      }
      group.items.push({
        change,
        displayPath: rel,
        repoRelativePath: matched.git ? rel : null,
      })
    } else {
      otherGroup ??= {
        key: 'other',
        repoRoot: null,
        name: null,
        branch: null,
        git: false,
        items: [],
      }
      otherGroup.items.push({
        change,
        displayPath: relativePath(change.path, projectPath),
        repoRelativePath: null,
      })
    }
  }

  const groups = [...groupsByKey.values()]
  if (otherGroup) groups.push(otherGroup)

  return {
    grouped: groups.length >= 2,
    repositoryCount: groupsByKey.size,
    groups,
  }
}
