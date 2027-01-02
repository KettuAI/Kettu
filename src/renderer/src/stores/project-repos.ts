// Pure helpers for multi-repository project discovery, active repository selection,
// sidebar summaries, session directory tags, and cross-repository GitHub references.

import type { Project, ProjectRepository, SessionSummary } from '@shared/agent-host'
import { compactHomePath } from '@shared/compact-home-path'
import {
  changedFileCount,
  type GitHubRepository,
  type GitStatus,
  type ProjectRepositorySource,
  type RepositorySummary,
} from '@shared/git'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'

/** Normalized comparison key for a host-qualified or local path (case-insensitive on Windows). */
export function normalizeRepoPathKey(value: string): string {
  const hostId = hostOfPath(value)
  const raw = hostPath(value)
  const windows = raw.includes('\\') || /^[A-Za-z]:\//.test(raw)
  let slashed = raw.replace(/\\/g, '/')
  if (slashed.length > 1 && !/^[A-Za-z]:\/$/.test(slashed)) {
    slashed = slashed.replace(/\/+$/, '')
  }
  const normalized = windows ? slashed.toLowerCase() : slashed
  return `${hostId ?? ''}\0${normalized}`
}

/** Whether two host-qualified or local folder paths refer to the same directory. */
export function sameRepoPath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return normalizeRepoPathKey(a) === normalizeRepoPathKey(b)
}

/** Whether `target` is equal to or nested inside `root` on the same host. */
export function isPathWithinRepo(target: string, root: string): boolean {
  const targetKey = normalizeRepoPathKey(target)
  const rootKey = normalizeRepoPathKey(root)
  if (targetKey === rootKey) return true
  if (hostOfPath(target) !== hostOfPath(root)) return false
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`
  return targetKey.startsWith(prefix)
}

/** Last non-empty path segment for display, handling POSIX and Windows separators. */
export function repoPathBasename(value: string): string {
  const raw = hostPath(value)
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (!trimmed) return raw
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Infer standard homes only when the caller omits the home argument entirely. */
export function compactDisplayPath(value: string, home?: string): string {
  const raw = hostPath(value)
  if (arguments.length > 1) {
    if (!home || hostOfPath(value) !== hostOfPath(home)) return raw
    return compactHomePath(raw, hostPath(home))
  }
  const unixHome = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(raw)
  if (unixHome) return `~${unixHome[1] ?? ''}`
  const winHome = /^[A-Za-z]:\\Users\\[^\\]+(\\.*)?$/i.exec(raw)
  if (winHome) return `~${(winHome[1] ?? '').replace(/\\/g, '/')}`
  return raw
}

export type RepoLocationKind = 'root' | 'relative' | 'external'

/** Human-readable secondary location label shown beside a repository name. */
export function formatRepoLocation(
  repoPath: string,
  source: ProjectRepositorySource,
  projectPath: string,
): { kind: RepoLocationKind; text: string } {
  if (source === 'root' || sameRepoPath(repoPath, projectPath)) {
    return { kind: 'root', text: '' }
  }
  if (isPathWithinRepo(repoPath, projectPath)) {
    const rawProject = hostPath(projectPath).replace(/\\/g, '/').replace(/\/+$/, '')
    const rawRepo = hostPath(repoPath).replace(/\\/g, '/').replace(/\/+$/, '')
    const rel = rawRepo.slice(rawProject.length).replace(/^\/+/, '')
    if (rel) return { kind: 'relative', text: rel }
  }
  return { kind: 'external', text: compactDisplayPath(repoPath) }
}

/** 返回 `project.repositories` 中上报的全部 Git 仓库条目（旧版主机为空）。 */
export function projectGitRepositories(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
): ProjectRepository[] {
  if (!project?.repositories) return []
  return project.repositories.filter((repo) => repo.git)
}

/**
 * 判断项目是否包含至少一个 Git 仓库（根目录、自动发现子仓库或关联目录任一为 Git 即为真），
 * 与 iOS / Android 端 `Project.isRepository` 判定保持一致。
 */
export function isProjectRepository(
  project: Pick<Project, 'repositories'> | null | undefined,
): boolean {
  return project?.repositories?.some((repo) => repo.git) ?? false
}

/**
 * Whether `project` behaves as a classic single-repository project (either an older host without
 * `repositories`, or exactly one Git repository at the project root and no other Git repositories).
 * Single-root projects keep zero UI changes and skip extra `git.repositories` calls.
 */
export function isSingleRootRepoProject(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
): boolean {
  if (!project?.repositories) return true
  const gitRepos = project.repositories.filter((repo) => repo.git)
  return gitRepos.length === 1 && gitRepos[0]!.source === 'root' && !gitRepos[0]!.missing
}

/** Whether the host should be queried with `git.repositories` for this project. */
export function needsRepositorySummaries(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
): boolean {
  if (!project?.repositories) return false
  if (isSingleRootRepoProject(project)) return false
  return project.repositories.some((repo) => repo.git && !repo.missing)
}

/** Whether the project has more than one Git repository (triggering sidebar summary & switcher). */
export function isMultiRepoProject(
  project: Pick<Project, 'path' | 'repositories'> | null | undefined,
): boolean {
  return projectGitRepositories(project).length > 1
}

/** Whether `folderPath` is one of the project's folders or a repository found in them. */
function projectHasRepoPath(
  project: Pick<Project, 'path' | 'folders' | 'repositories'>,
  folderPath: string,
): boolean {
  return (
    sameRepoPath(project.path, folderPath) ||
    (project.folders?.some((folder) => sameRepoPath(folder, folderPath)) ?? false) ||
    (project.repositories?.some((repo) => sameRepoPath(repo.path, folderPath)) ?? false)
  )
}

/**
 * Finds the project that owns `folderPath` directly (primary path or added folders) or contains it
 * as one of its discovered repositories. `startedFrom`, the project of the session that works
 * there, is the one when it has the folder too.
 */
export function findProjectForRepoPath(
  projects: readonly Project[],
  folderPath: string | null | undefined,
  startedFrom?: string | null,
): Project | undefined {
  if (!folderPath) return undefined
  if (startedFrom) {
    const project = projects.find((p) => sameRepoPath(p.path, startedFrom))
    if (project && projectHasRepoPath(project, folderPath)) return project
  }
  const direct =
    projects.find((p) => sameRepoPath(p.path, folderPath)) ??
    projects.find((p) => p.folders?.some((f) => sameRepoPath(f, folderPath))) ??
    projects.find((p) => p.repositories?.some((r) => sameRepoPath(r.path, folderPath)))
  if (direct) return direct
  // Fall back to the deepest project folder containing `folderPath` (preferring primary paths on tie).
  let best: Project | undefined
  let bestLen = -1
  let bestIsPrimary = false
  for (const project of projects) {
    const roots: readonly [string, boolean][] = [
      [project.path, true],
      ...(project.folders ?? []).map((folder): [string, boolean] => [folder, false]),
    ]
    for (const [root, isPrimary] of roots) {
      if (isPathWithinRepo(folderPath, root)) {
        const len = normalizeRepoPathKey(root).length
        if (len > bestLen || (len === bestLen && isPrimary && !bestIsPrimary)) {
          best = project
          bestLen = len
          bestIsPrimary = isPrimary
        }
      }
    }
  }
  return best
}

/** Every project that has `folderPath`, the one it is found for first. */
export function projectsWithRepoPath(projects: readonly Project[], folderPath: string): Project[] {
  const found = findProjectForRepoPath(projects, folderPath)
  const others = projects.filter((p) => p !== found && projectHasRepoPath(p, folderPath))
  return found ? [found, ...others] : others
}

/** `held` with the summaries `read` again in place of its own. */
export function withReadSummaries(
  held: readonly RepositorySummary[],
  read: readonly RepositorySummary[],
): RepositorySummary[] {
  const byRoot = new Map(read.map((summary) => [normalizeRepoPathKey(summary.root), summary]))
  return held.map((summary) => byRoot.get(normalizeRepoPathKey(summary.root)) ?? summary)
}

/** Total uncommitted file count from a live `GitStatus`. */
export function statusChangedCount(status: GitStatus | undefined): number {
  if (!status?.repo) return 0
  return changedFileCount(status.changes)
}

/**
 * The branch of a task worktree's repository before its live status is known. A summary git could
 * read is right even without a branch (detached or unborn); the task's branch only stands in for
 * one that is missing or failed.
 */
export function taskRepositoryBranch(
  summary: RepositorySummary | undefined,
  taskBranch: string,
): string | null {
  if (!summary || summary.failed) return taskBranch
  return summary.branch ?? summary.detachedAt?.slice(0, 7) ?? null
}

export interface ResolveActiveRepositoryInput {
  project: Pick<Project, 'path' | 'folders' | 'repositories'> | null | undefined
  summaries?: readonly RepositorySummary[] | null
  sessionFolder?: string | null
  selectedRepo?: string | null
}

/**
 * Resolves the active Git repository root for a project or session:
 * 1. Classic single-root projects (or older hosts without `repositories`): returns
 *    `sessionFolder || project.path` unchanged.
 * 2. Linked worktree sessions (`sessionFolder` outside the project's known folders/repos):
 *    preserves `sessionFolder` directly.
 * 3. Multi-repo or non-repo-root projects:
 *    `selectedRepo` (if still valid) -> repository containing `sessionFolder` (deepest match) ->
 *    first repository with `changed > 0` -> first valid Git repository -> `null` if none exist.
 */
export function resolveActiveRepository({
  project,
  summaries,
  sessionFolder,
  selectedRepo,
}: ResolveActiveRepositoryInput): string | null {
  if (!project) return sessionFolder ?? null
  if (!project.repositories || isSingleRootRepoProject(project)) {
    return sessionFolder || project.path
  }

  // Known project directories: project root, added folders, discovered/listed repos, and summaries.
  const knownRoots: string[] = [project.path, ...(project.folders ?? [])]
  for (const repo of project.repositories) knownRoots.push(repo.path)
  if (summaries) {
    for (const summary of summaries) knownRoots.push(summary.root)
  }

  // Keep linked worktree sessions working against their own worktree folder.
  if (sessionFolder && !knownRoots.some((root) => isPathWithinRepo(sessionFolder, root))) {
    return sessionFolder
  }

  // Build ordered list of valid Git repository roots, respecting `summaries` failure flags.
  const summaryByKey = new Map<string, RepositorySummary>()
  if (summaries) {
    for (const summary of summaries) {
      summaryByKey.set(normalizeRepoPathKey(summary.root), summary)
    }
  }
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const repo of project.repositories) {
    if (!repo.git || repo.missing) continue
    const key = normalizeRepoPathKey(repo.path)
    if (seen.has(key)) continue
    if (summaryByKey.get(key)?.failed) continue
    seen.add(key)
    candidates.push(summaryByKey.get(key)?.root ?? repo.path)
  }
  if (summaries) {
    for (const summary of summaries) {
      if (summary.failed) continue
      const key = normalizeRepoPathKey(summary.root)
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push(summary.root)
    }
  }
  if (candidates.length === 0) return null

  // 1. User's explicit selection for this project (if still in the candidate list).
  if (selectedRepo) {
    const matched = candidates.find((root) => sameRepoPath(root, selectedRepo))
    if (matched) return matched
  }

  // 2. Repository containing the focused session's working folder (deepest prefix wins).
  if (sessionFolder) {
    let best: string | null = null
    let bestLen = -1
    for (const root of candidates) {
      if (isPathWithinRepo(sessionFolder, root)) {
        const len = normalizeRepoPathKey(root).length
        if (len > bestLen) {
          best = root
          bestLen = len
        }
      }
    }
    if (best) return best
  }

  // 3. First repository with uncommitted changes.
  if (summaries) {
    for (const root of candidates) {
      const summary = summaryByKey.get(normalizeRepoPathKey(root))
      if (summary && !summary.failed && summary.changed > 0) return root
    }
  }

  // 4. First valid Git repository.
  return candidates[0] ?? null
}

/** A merged repository row ready to render in the Git switcher popover or sidebar hover card. */
export interface MergedRepositoryItem {
  root: string
  name: string
  source: ProjectRepositorySource
  location: { kind: RepoLocationKind; text: string }
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  changed: number
  github: GitHubRepository | null
  missing: boolean
  failed: boolean
  /** True when the focused session's working folder resides in this repository. */
  isSessionRepo: boolean
}

/**
 * Merges `project.repositories`, lightweight `summaries`, and live `statusMap` into display items.
 * Live `GitStatus` overrides cached summary counts so the currently watched repository stays exact.
 * Missing added folders are included at the end with `missing: true` and are non-selectable.
 */
export function mergeRepositoryItems(
  project: Pick<Project, 'path' | 'repositories'>,
  summaries: readonly RepositorySummary[] | undefined,
  statusMap: Readonly<Record<string, GitStatus>>,
  sessionFolder?: string | null,
): MergedRepositoryItem[] {
  const summaryByKey = new Map<string, RepositorySummary>()
  if (summaries) {
    for (const s of summaries) summaryByKey.set(normalizeRepoPathKey(s.root), s)
  }
  const statusByKey = new Map<string, GitStatus>()
  for (const [path, status] of Object.entries(statusMap)) {
    statusByKey.set(normalizeRepoPathKey(path), status)
  }

  // Find deepest repository root containing `sessionFolder`, if any.
  let sessionRepoKey: string | null = null
  if (sessionFolder && project.repositories) {
    let bestLen = -1
    for (const repo of project.repositories) {
      if (!repo.git || repo.missing) continue
      if (isPathWithinRepo(sessionFolder, repo.path)) {
        const key = normalizeRepoPathKey(repo.path)
        if (key.length > bestLen) {
          bestLen = key.length
          sessionRepoKey = key
        }
      }
    }
  }

  const items: MergedRepositoryItem[] = []
  const seen = new Set<string>()
  const listed = project.repositories ?? []

  for (const repo of listed) {
    const isMissingAdded = repo.source === 'added' && !!repo.missing
    if (!repo.git && !isMissingAdded) continue
    const key = normalizeRepoPathKey(repo.path)
    if (seen.has(key)) continue
    seen.add(key)

    const summary = summaryByKey.get(key)
    const live = statusByKey.get(key)
    const liveReady = !!live?.repo
    const branch = liveReady
      ? (live.head.branch ?? (live.head.detached ? (live.head.oid?.slice(0, 7) ?? null) : null))
      : (summary?.branch ?? summary?.detachedAt?.slice(0, 7) ?? null)
    const upstream = liveReady ? (live.upstream?.name ?? null) : (summary?.upstream ?? null)
    const ahead = liveReady ? (live.upstream?.ahead ?? 0) : (summary?.ahead ?? 0)
    const behind = liveReady ? (live.upstream?.behind ?? 0) : (summary?.behind ?? 0)
    const changed = liveReady ? statusChangedCount(live) : (summary?.changed ?? 0)
    const github = liveReady ? (live.remote?.github ?? null) : (summary?.github ?? null)

    items.push({
      root: summary?.root ?? repo.path,
      name: repo.name || repoPathBasename(repo.path),
      source: repo.source,
      location: formatRepoLocation(repo.path, repo.source, project.path),
      branch,
      upstream,
      ahead,
      behind,
      changed,
      github,
      missing: !!repo.missing,
      failed: !liveReady && !!summary?.failed,
      isSessionRepo: sessionRepoKey !== null && key === sessionRepoKey,
    })
  }

  // Append any summary roots not already present in `project.repositories`.
  if (summaries) {
    for (const summary of summaries) {
      const key = normalizeRepoPathKey(summary.root)
      if (seen.has(key)) continue
      seen.add(key)
      const live = statusByKey.get(key)
      const liveReady = !!live?.repo
      items.push({
        root: summary.root,
        name: summary.name || repoPathBasename(summary.root),
        source: summary.source,
        location: formatRepoLocation(summary.root, summary.source, project.path),
        branch: liveReady ? (live.head.branch ?? null) : summary.branch,
        upstream: liveReady ? (live.upstream?.name ?? null) : summary.upstream,
        ahead: liveReady ? (live.upstream?.ahead ?? 0) : summary.ahead,
        behind: liveReady ? (live.upstream?.behind ?? 0) : summary.behind,
        changed: liveReady ? statusChangedCount(live) : summary.changed,
        github: liveReady ? (live.remote?.github ?? null) : summary.github,
        missing: false,
        failed: !liveReady && !!summary.failed,
        isSessionRepo: sessionRepoKey !== null && key === sessionRepoKey,
      })
    }
  }

  return items
}

export interface GroupedRepositories {
  inProject: MergedRepositoryItem[]
  added: MergedRepositoryItem[]
  /** Flat list of selectable items in visual order (inProject first, then available added). */
  selectable: MergedRepositoryItem[]
  totalCount: number
  matchedCount: number
  hasAddedGroup: boolean
}

/** Filters repository items by query and splits them into "In this project" and "Added folders". */
export function filterAndGroupRepositories(
  items: readonly MergedRepositoryItem[],
  query: string,
): GroupedRepositories {
  const q = query.trim().toLowerCase()
  const filtered = q
    ? items.filter(
        (item) =>
          item.name.toLowerCase().includes(q) ||
          item.location.text.toLowerCase().includes(q) ||
          (item.branch?.toLowerCase().includes(q) ?? false),
      )
    : [...items]

  const sortMissingLast = (a: MergedRepositoryItem, b: MergedRepositoryItem): number =>
    Number(a.missing || a.failed) - Number(b.missing || b.failed)

  const inProject = filtered
    .filter((item) => item.source === 'root' || item.source === 'discovered')
    .sort(sortMissingLast)
  const added = filtered.filter((item) => item.source === 'added').sort(sortMissingLast)

  const selectable = [...inProject, ...added].filter((item) => !item.missing && !item.failed)
  const hasAddedGroup = items.some((item) => item.source === 'added')

  return {
    inProject,
    added,
    selectable,
    totalCount: items.length,
    matchedCount: inProject.length + added.length,
    hasAddedGroup,
  }
}

export interface ProjectReposSummary {
  /** Number of Git repositories in the project (excluding non-git missing folders). */
  repoCount: number
  /** Sum of uncommitted changes across all repositories. */
  totalChanges: number
  /** Whether any repository other than `activeRepoRoot` has uncommitted changes. */
  hasOtherChanges: boolean
}

/** Computes aggregate repository count and change totals for sidebar badges and switcher indicators. */
export function summarizeProjectRepositories(
  items: readonly MergedRepositoryItem[],
  activeRepoRoot?: string | null,
): ProjectReposSummary {
  let repoCount = 0
  let totalChanges = 0
  let hasOtherChanges = false
  for (const item of items) {
    if (item.missing) continue
    repoCount += 1
    totalChanges += item.changed
    if (item.changed > 0 && (!activeRepoRoot || !sameRepoPath(item.root, activeRepoRoot))) {
      hasOtherChanges = true
    }
  }
  return { repoCount, totalChanges, hasOtherChanges }
}

export const HOVER_CARD_REPO_LIMIT = 8

/**
 * Selects up to `limit` repositories for the sidebar hover card. When a project has more than
 * `limit` repositories, dirty or ahead/behind repositories are prioritized and remaining clean
 * ones are collapsed into `hiddenCleanCount`.
 */
export function selectHoverCardRepositories(
  items: readonly MergedRepositoryItem[],
  limit = HOVER_CARD_REPO_LIMIT,
): { shown: MergedRepositoryItem[]; hiddenCleanCount: number } {
  const available = items.filter((item) => !item.missing)
  if (available.length <= limit) {
    return { shown: available, hiddenCleanCount: 0 }
  }
  const active: MergedRepositoryItem[] = []
  const clean: MergedRepositoryItem[] = []
  for (const item of available) {
    if (item.changed > 0 || item.ahead > 0 || item.behind > 0 || item.isSessionRepo) {
      active.push(item)
    } else {
      clean.push(item)
    }
  }
  const shown = [...active, ...clean].slice(0, limit)
  const shownSet = new Set(shown)
  const hiddenCleanCount = available.filter((item) => !shownSet.has(item)).length
  return { shown, hiddenCleanCount }
}

/**
 * Computes the subtle directory tag shown on sidebar session rows when a multi-folder or
 * multi-repository project has a session whose primary `cwd` is not the project's primary folder.
 */
export function sessionDirectoryTag(
  session: Pick<SessionSummary, 'projectPath' | 'projectOwner' | 'scratch'>,
  project: Pick<Project, 'path' | 'folders' | 'repositories'> | undefined,
): { label: string; fullPath: string } | null {
  if (!project || session.scratch) return null
  const folderCount = project.folders && project.folders.length > 0 ? project.folders.length : 1
  const gitRepoCount = projectGitRepositories(project).length
  if (folderCount <= 1 && gitRepoCount <= 1) return null
  if (sameRepoPath(session.projectPath, project.path)) return null
  const label = repoPathBasename(session.projectPath)
  if (!label) return null
  return { label, fullPath: hostPath(session.projectPath) }
}

/** Case-insensitive comparison of two GitHub repositories. */
export function isSameGitHubRepo(
  a: GitHubRepository | null | undefined,
  b: GitHubRepository | null | undefined,
): boolean {
  if (!a || !b) return false
  return (
    a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase()
  )
}

export interface ProjectGitHubReposResult {
  /** Deduplicated GitHub repositories in this project, with `currentRepo` first when known. */
  repos: GitHubRepository[]
  /** The GitHub repository for the current session's working directory, or null if none. */
  currentRepo: GitHubRepository | null
}

/**
 * Collects every GitHub repository linked to the project for cross-repository `#` reference search,
 * identifying which repository belongs to the current session's `cwd` so insertions use `#N` for
 * the current repository and `owner/repo#N` for other repositories.
 */
export function collectProjectGitHubRepos({
  project,
  sessionFolder,
  activeRepoRoot,
  statusMap,
  summaries,
}: {
  project: Pick<Project, 'path' | 'repositories'> | null | undefined
  sessionFolder: string | null
  activeRepoRoot?: string | null
  statusMap: Readonly<Record<string, GitStatus>>
  summaries?: readonly RepositorySummary[]
}): ProjectGitHubReposResult {
  const statusByKey = new Map<string, GitStatus>()
  for (const [path, status] of Object.entries(statusMap)) {
    statusByKey.set(normalizeRepoPathKey(path), status)
  }

  let currentRepo: GitHubRepository | null = null
  if (sessionFolder) {
    const direct = statusByKey.get(normalizeRepoPathKey(sessionFolder))?.remote?.github ?? null
    if (direct) {
      currentRepo = direct
    } else if (summaries) {
      // Find the deepest summary root containing `sessionFolder`.
      let bestLen = -1
      for (const summary of summaries) {
        if (summary.failed || !summary.github) continue
        if (isPathWithinRepo(sessionFolder, summary.root)) {
          const len = normalizeRepoPathKey(summary.root).length
          if (len > bestLen) {
            bestLen = len
            currentRepo = summary.github
          }
        }
      }
    }
  }

  const repos: GitHubRepository[] = []
  const seen = new Set<string>()
  const add = (repo: GitHubRepository | null | undefined) => {
    if (!repo) return
    const key = `${repo.owner.toLowerCase()}/${repo.repo.toLowerCase()}`
    if (seen.has(key)) return
    seen.add(key)
    repos.push(repo)
  }

  add(currentRepo)
  if (activeRepoRoot) add(statusByKey.get(normalizeRepoPathKey(activeRepoRoot))?.remote?.github)
  if (summaries) {
    for (const summary of summaries) {
      if (!summary.failed) add(summary.github)
    }
  }
  if (project?.repositories) {
    for (const entry of project.repositories) {
      if (entry.git && !entry.missing) {
        add(statusByKey.get(normalizeRepoPathKey(entry.path))?.remote?.github)
      }
    }
  }

  return { repos, currentRepo }
}
