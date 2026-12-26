// 对话看板 Git 分区的纯状态解析、有变更/无改动分组与多仓库刷新合并逻辑。

import type { Project, SessionSummary } from '@shared/agent-host'
import type {
  GitStatus,
  ProjectRepositorySource,
  PullRequest,
  RepositorySummary,
} from '@shared/git'
import { sessionFolder } from '@renderer/lib/session-folder'
import type { FailedOperation, RunningOperation } from './git'
import {
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  isSingleRootRepoProject,
  mergeRepositoryItems,
  needsRepositorySummaries,
  normalizeRepoPathKey,
  repoPathBasename,
  resolveActiveRepository,
  sameRepoPath,
  statusChangedCount,
  taskRepositoryBranch,
  type RepoLocationKind,
} from './project-repos'

/** 对话看板中单个仓库的紧凑展示状态。 */
export interface BoardGitRepoItem {
  root: string
  name: string
  source: ProjectRepositorySource
  location: { kind: RepoLocationKind; text: string }
  branch: string | null
  unborn: boolean
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  changed: number
  conflicted: number
  insertions: number
  deletions: number
  unpublished: boolean
  operation: GitStatus['operation']
  running: RunningOperation | null
  failedOperation: FailedOperation | null
  /** 无法通过 git 读取该仓库（例如目录失效或已不再是仓库）。 */
  failed: boolean
  /** 当前会话的工作目录是否落在该仓库内。 */
  isSessionRepo: boolean
  /** 是否与当前独立 Git 侧面板选中的仓库一致。 */
  isSelected: boolean
  /** 是否归类为「有变更/待处理」仓库；false 表示无改动仓库，默认折叠收起。 */
  hasChanges: boolean
}

export type BoardGitContext =
  | { mode: 'none' }
  | {
      mode: 'single'
      repoRoot: string
      status: GitStatus
      branchPr: PullRequest | null
      summaryKey: string | null
      shouldLoadSummaries: boolean
    }
  | {
      mode: 'multi'
      summaryKey: string
      isTaskWorktree: boolean
      shouldLoadSummaries: boolean
      activeRepoRoot: string | null
      /** The pull request of the active repository's branch. */
      branchPr: PullRequest | null
      allRepos: BoardGitRepoItem[]
      changedRepos: BoardGitRepoItem[]
      cleanRepos: BoardGitRepoItem[]
      /** 存在未提交文件改动的仓库数量。 */
      dirtyRepoCount: number
      totalChanges: number
      totalConflicts: number
      totalAhead: number
      totalBehind: number
      hasOperation: boolean
      hasFailure: boolean
      anyRunning: boolean
      /** 至少已有一条仓库摘要或实时状态返回，用于区分首次加载态与全仓无改动。 */
      hasLoadedStatus: boolean
    }

export interface ResolveBoardGitInput {
  summary: SessionSummary | undefined
  /** Fallback working folder when rendering Board on New session before a session exists. */
  projectPath?: string | null
  projects: readonly Project[]
  repositories: Readonly<Record<string, RepositorySummary[]>>
  statusMap: Readonly<Record<string, GitStatus>>
  currentPrMap: Readonly<Record<string, PullRequest | null>>
  selectedRepoMap: Readonly<Record<string, string>>
  runningMap: Readonly<Record<string, RunningOperation>>
  failedMap: Readonly<Record<string, FailedOperation>>
}

/** 判定单个仓库在看板中是否属于「有变更/待处理」分组。 */
export function isBoardGitRepoChanged(
  item: Pick<
    BoardGitRepoItem,
    'changed' | 'conflicted' | 'ahead' | 'behind' | 'operation' | 'failedOperation' | 'failed'
  >,
): boolean {
  return (
    item.changed > 0 ||
    item.conflicted > 0 ||
    item.ahead > 0 ||
    item.behind > 0 ||
    item.operation !== null ||
    item.failedOperation !== null ||
    item.failed
  )
}

function attentionRank(item: BoardGitRepoItem): number {
  if (
    item.conflicted > 0 ||
    item.operation !== null ||
    item.failedOperation !== null ||
    item.failed
  ) {
    return 0
  }
  if (item.changed > 0) return 1
  return 2
}

/**
 * 将多仓库列表拆分为「有变更仓库」与「无改动仓库」两组，并保持稳定易读的排序：
 * - 有变更组：冲突/操作中/失败 > 未提交文件改动 > 仅待同步提交 > 当前会话所在仓库优先 > 原序；
 * - 无改动组：当前会话所在仓库优先 > 原序。
 */
export function partitionBoardGitRepos(items: readonly BoardGitRepoItem[]): {
  changedRepos: BoardGitRepoItem[]
  cleanRepos: BoardGitRepoItem[]
} {
  const changedWithIdx: Array<{ item: BoardGitRepoItem; index: number }> = []
  const cleanWithIdx: Array<{ item: BoardGitRepoItem; index: number }> = []

  items.forEach((item, index) => {
    if (item.hasChanges) changedWithIdx.push({ item, index })
    else cleanWithIdx.push({ item, index })
  })

  changedWithIdx.sort((a, b) => {
    const rankDiff = attentionRank(a.item) - attentionRank(b.item)
    if (rankDiff !== 0) return rankDiff
    const sessionDiff = Number(b.item.isSessionRepo) - Number(a.item.isSessionRepo)
    if (sessionDiff !== 0) return sessionDiff
    return a.index - b.index
  })

  cleanWithIdx.sort((a, b) => {
    const sessionDiff = Number(b.item.isSessionRepo) - Number(a.item.isSessionRepo)
    if (sessionDiff !== 0) return sessionDiff
    return a.index - b.index
  })

  return {
    changedRepos: changedWithIdx.map((entry) => entry.item),
    cleanRepos: cleanWithIdx.map((entry) => entry.item),
  }
}

function buildLookupMap<T>(record: Readonly<Record<string, T>>): Map<string, T> {
  const map = new Map<string, T>()
  for (const [path, value] of Object.entries(record)) {
    map.set(normalizeRepoPathKey(path), value)
  }
  return map
}

function buildMultiContext({
  summaryKey,
  isTaskWorktree,
  shouldLoadSummaries,
  activeRepoRoot,
  branchPr,
  items,
  hasLoadedStatus,
}: {
  summaryKey: string
  isTaskWorktree: boolean
  shouldLoadSummaries: boolean
  activeRepoRoot: string | null
  branchPr: PullRequest | null
  items: readonly BoardGitRepoItem[]
  hasLoadedStatus: boolean
}): Extract<BoardGitContext, { mode: 'multi' }> {
  const { changedRepos, cleanRepos } = partitionBoardGitRepos(items)
  let dirtyRepoCount = 0
  let totalChanges = 0
  let totalConflicts = 0
  let totalAhead = 0
  let totalBehind = 0
  let hasOperation = false
  let hasFailure = false
  let anyRunning = false

  for (const item of items) {
    if (item.changed > 0) dirtyRepoCount += 1
    totalChanges += item.changed
    totalConflicts += item.conflicted
    totalAhead += item.ahead
    totalBehind += item.behind
    if (item.operation) hasOperation = true
    if (item.failed || item.failedOperation) hasFailure = true
    if (item.running) anyRunning = true
  }

  return {
    mode: 'multi',
    summaryKey,
    isTaskWorktree,
    shouldLoadSummaries,
    activeRepoRoot,
    branchPr,
    allRepos: [...items],
    changedRepos,
    cleanRepos,
    dirtyRepoCount,
    totalChanges,
    totalConflicts,
    totalAhead,
    totalBehind,
    hasOperation,
    hasFailure,
    anyRunning,
    hasLoadedStatus,
  }
}

/**
 * 解析当前会话在对话看板 Git 分区中应呈现的模式与数据：
 * - 经典单根项目、单仓 linked worktree 或仅含单个子仓库的项目保持原有单仓形态；
 * - 多仓库项目及多仓库任务工作树进入多仓模式，输出有变更/无改动分组与汇总指标。
 */
export function resolveBoardGitContext({
  summary,
  projectPath,
  projects,
  repositories,
  statusMap,
  currentPrMap,
  selectedRepoMap,
  runningMap,
  failedMap,
}: ResolveBoardGitInput): BoardGitContext {
  const workFolder = summary ? sessionFolder(summary) : (projectPath ?? null)
  if (!workFolder) return { mode: 'none' }

  const baseProjectPath = summary?.projectPath ?? workFolder
  const taskWorktree =
    summary?.worktree &&
    summary.worktree.repositories &&
    summary.worktree.repositories.length > 0 &&
    summary.worktree.state !== 'removed' &&
    summary.worktree.state !== 'gone'
      ? summary.worktree
      : null

  const ownerProject = findProjectForRepoPath(
    projects,
    taskWorktree ? (summary?.projectOwner ?? baseProjectPath) : workFolder,
    summary?.projectOwner,
  )

  const statusByKey = buildLookupMap(statusMap)
  const runningByKey = buildLookupMap(runningMap)
  const failedByKey = buildLookupMap(failedMap)
  const prByKey = buildLookupMap(currentPrMap)

  const findStatus = (path: string | null | undefined): GitStatus | undefined =>
    path ? (statusMap[path] ?? statusByKey.get(normalizeRepoPathKey(path))) : undefined
  // The first folder whose pull request was read decides, also when it has none. Callers pass only
  // folders of the repository on show, never the main project folder behind a worktree.
  const findPr = (...paths: string[]): PullRequest | null => {
    for (const path of paths) {
      const pr = currentPrMap[path] ?? prByKey.get(normalizeRepoPathKey(path))
      if (pr !== undefined) return pr
    }
    return null
  }
  // A session may work in a subfolder of the active repository, whose reads are kept under it.
  const findActivePr = (
    activeRepoRoot: string | null,
    roots: readonly string[],
  ): PullRequest | null => {
    if (activeRepoRoot === null) return null
    const workRoot = roots
      .filter((root) => isPathWithinRepo(workFolder, root))
      .reduce<string | null>(
        (best, root) => (best && best.length >= root.length ? best : root),
        null,
      )
    return workRoot !== null && sameRepoPath(workRoot, activeRepoRoot)
      ? findPr(activeRepoRoot, workFolder)
      : findPr(activeRepoRoot)
  }

  // 1. 多仓库任务工作树（task-folder worktree）
  if (taskWorktree?.repositories) {
    const worktreeRepos = taskWorktree.repositories
    if (worktreeRepos.length === 1) {
      const onlyRoot = worktreeRepos[0]!.path
      const status = findStatus(onlyRoot) ?? findStatus(workFolder) ?? findStatus(baseProjectPath)
      if (!status?.repo) return { mode: 'none' }
      return {
        mode: 'single',
        repoRoot: status.projectPath,
        status,
        branchPr: findPr(onlyRoot, workFolder),
        summaryKey: taskWorktree.path,
        shouldLoadSummaries: false,
      }
    }

    const summaryKey = taskWorktree.path
    const summaries = repositories[summaryKey]
    const summaryByKey = new Map(
      (summaries ?? []).map((item) => [normalizeRepoPathKey(item.root), item]),
    )
    const cwd = taskWorktree.cwd ?? taskWorktree.path
    const selectedRepo = selectedRepoMap[summaryKey]

    const candidateRoots = worktreeRepos.map((entry) => entry.path)
    const activeRepoRoot =
      (selectedRepo && candidateRoots.find((root) => sameRepoPath(root, selectedRepo))) ??
      worktreeRepos.find((entry) => isPathWithinRepo(cwd, entry.path))?.path ??
      worktreeRepos[0]!.path

    const items: BoardGitRepoItem[] = worktreeRepos.map((entry) => {
      const key = normalizeRepoPathKey(entry.path)
      const repoSummary = summaryByKey.get(key)
      const live = statusByKey.get(key)
      const liveReady = !!live?.repo
      const projectMeta = ownerProject?.repositories?.find((item) =>
        sameRepoPath(item.path, entry.repo),
      )
      const source = projectMeta?.source ?? repoSummary?.source ?? 'discovered'
      const unborn = liveReady ? !live.head.oid : !!repoSummary?.unborn
      const detached = liveReady
        ? live.head.detached
        : repoSummary !== undefined && !repoSummary.failed && !unborn && repoSummary.branch === null
      const branch = liveReady
        ? (live.head.branch ?? (live.head.detached ? (live.head.oid?.slice(0, 7) ?? null) : null))
        : taskRepositoryBranch(repoSummary, taskWorktree.branch)
      const upstream = liveReady ? (live.upstream?.name ?? null) : (repoSummary?.upstream ?? null)
      const ahead = liveReady ? (live.upstream?.ahead ?? 0) : (repoSummary?.ahead ?? 0)
      const behind = liveReady ? (live.upstream?.behind ?? 0) : (repoSummary?.behind ?? 0)
      const changed = liveReady ? statusChangedCount(live) : (repoSummary?.changed ?? 0)
      const conflicted = liveReady ? live.changes.conflicted : 0
      const insertions = liveReady ? live.changes.insertions : 0
      const deletions = liveReady ? live.changes.deletions : 0
      const operation = liveReady ? live.operation : null
      const running = runningByKey.get(key) ?? null
      const failedOperation = failedByKey.get(key) ?? null
      const failed = !liveReady && !!repoSummary?.failed
      const unpublished = !upstream && !detached && !unborn && branch !== null

      const base: Omit<BoardGitRepoItem, 'hasChanges'> = {
        root: entry.path,
        name: projectMeta?.name ?? repoSummary?.name ?? repoPathBasename(entry.repo),
        source,
        location: ownerProject
          ? formatRepoLocation(entry.repo, source, ownerProject.path)
          : { kind: 'relative', text: '' },
        branch,
        unborn,
        detached,
        upstream,
        ahead,
        behind,
        changed,
        conflicted,
        insertions,
        deletions,
        unpublished,
        operation,
        running,
        failedOperation,
        failed,
        isSessionRepo: isPathWithinRepo(cwd, entry.path),
        isSelected: activeRepoRoot !== null && sameRepoPath(entry.path, activeRepoRoot),
      }
      return { ...base, hasChanges: isBoardGitRepoChanged(base) }
    })

    const hasLoadedStatus =
      summaries !== undefined || worktreeRepos.some((entry) => !!findStatus(entry.path)?.repo)

    return buildMultiContext({
      summaryKey,
      isTaskWorktree: true,
      shouldLoadSummaries: true,
      activeRepoRoot,
      branchPr: findActivePr(activeRepoRoot, candidateRoots),
      items,
      hasLoadedStatus,
    })
  }

  // 2. 多仓库项目或非仓库根目录项目
  if (ownerProject && !isSingleRootRepoProject(ownerProject)) {
    const summaryKey = ownerProject.path
    const summaries = repositories[summaryKey]
    const selectedRepo = selectedRepoMap[summaryKey]
    const merged = mergeRepositoryItems(ownerProject, summaries, statusMap, workFolder).filter(
      (item) => !item.missing,
    )
    const activeRepoRoot = resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: workFolder,
      selectedRepo,
    })
    const isSingleWorktreeSession =
      activeRepoRoot !== null && !merged.some((item) => sameRepoPath(item.root, activeRepoRoot))

    if (!isSingleWorktreeSession && merged.length > 1) {
      const summaryByKey = new Map(
        (summaries ?? []).map((item) => [normalizeRepoPathKey(item.root), item]),
      )
      const items: BoardGitRepoItem[] = merged.map((item) => {
        const key = normalizeRepoPathKey(item.root)
        const repoSummary = summaryByKey.get(key)
        const live = statusByKey.get(key)
        const liveReady = !!live?.repo
        const unborn = liveReady ? !live.head.oid : !!repoSummary?.unborn
        const detached = liveReady
          ? live.head.detached
          : repoSummary !== undefined &&
            !repoSummary.failed &&
            !unborn &&
            repoSummary.branch === null
        const conflicted = liveReady ? live.changes.conflicted : 0
        const insertions = liveReady ? live.changes.insertions : 0
        const deletions = liveReady ? live.changes.deletions : 0
        const operation = liveReady ? live.operation : null
        const running = runningByKey.get(key) ?? null
        const failedOperation = failedByKey.get(key) ?? null
        const unpublished = !item.upstream && !detached && !unborn && item.branch !== null

        const base: Omit<BoardGitRepoItem, 'hasChanges'> = {
          root: item.root,
          name: item.name,
          source: item.source,
          location: item.location,
          branch: item.branch,
          unborn,
          detached,
          upstream: item.upstream,
          ahead: item.ahead,
          behind: item.behind,
          changed: item.changed,
          conflicted,
          insertions,
          deletions,
          unpublished,
          operation,
          running,
          failedOperation,
          failed: item.failed,
          isSessionRepo: item.isSessionRepo,
          isSelected: activeRepoRoot !== null && sameRepoPath(item.root, activeRepoRoot),
        }
        return { ...base, hasChanges: isBoardGitRepoChanged(base) }
      })

      const hasLoadedStatus =
        summaries !== undefined || merged.some((item) => !!findStatus(item.root)?.repo)

      return buildMultiContext({
        summaryKey,
        isTaskWorktree: false,
        shouldLoadSummaries: needsRepositorySummaries(ownerProject),
        activeRepoRoot,
        branchPr: findActivePr(
          activeRepoRoot,
          merged.map((item) => item.root),
        ),
        items,
        hasLoadedStatus,
      })
    }

    // 单仓 linked worktree 或非根目录下仅包含 1 个有效子仓库：保持单仓紧凑形态
    const singleRoot = isSingleWorktreeSession
      ? workFolder
      : (merged[0]?.root ?? activeRepoRoot ?? workFolder)
    const status = findStatus(singleRoot) ?? findStatus(workFolder) ?? findStatus(baseProjectPath)
    if (!status?.repo) return { mode: 'none' }
    return {
      mode: 'single',
      repoRoot: status.projectPath,
      status,
      branchPr: findPr(singleRoot, workFolder),
      summaryKey: isSingleWorktreeSession ? null : summaryKey,
      shouldLoadSummaries: !isSingleWorktreeSession && needsRepositorySummaries(ownerProject),
    }
  }

  // 3. 经典单根项目或旧主机（无 project.repositories）：100% 沿用原有单仓行为
  const status = findStatus(workFolder) ?? findStatus(baseProjectPath)
  if (!status?.repo) return { mode: 'none' }
  return {
    mode: 'single',
    repoRoot: status.projectPath,
    status,
    branchPr: findPr(workFolder),
    summaryKey: null,
    shouldLoadSummaries: false,
  }
}

/** 将最新抓取得到的 `GitStatus` 转换为摘要覆盖补丁，保持与后端 `readRepositorySummary` 口径一致。 */
export function patchRepositorySummaryFromStatus(
  summary: RepositorySummary,
  status: GitStatus,
): RepositorySummary {
  if (!status.repo) return summary
  const unborn = !status.head.oid
  const branch = status.head.branch
  const next: RepositorySummary = {
    root: summary.root,
    name: summary.name,
    source: summary.source,
    branch,
    upstream: status.upstream?.name ?? null,
    ahead: status.upstream?.ahead ?? 0,
    behind: status.upstream?.behind ?? 0,
    changed: statusChangedCount(status),
    github: status.remote?.github ?? null,
    gitlab: status.remote?.gitlab ?? null,
  }
  if (unborn) next.unborn = true
  if (status.head.detached && status.head.oid) next.detachedAt = status.head.oid
  return next
}

/**
 * 将本轮 `git.fetch` 返回的新鲜 `GitStatus` 合并回 `RepositorySummary[]`，
 * 既能让未 watch 的子仓库立即展示最新计数，也能防止旧版远端主机 5 秒摘要缓存倒覆盖新结果。
 */
export function applyFetchedStatusesToSummaries(
  summaries: readonly RepositorySummary[],
  fetchedStatuses: ReadonlyMap<string, GitStatus>,
): RepositorySummary[] {
  if (fetchedStatuses.size === 0 || summaries.length === 0) return [...summaries]
  let changed = false
  const next = summaries.map((summary) => {
    const status = fetchedStatuses.get(normalizeRepoPathKey(summary.root))
    if (!status?.repo) return summary
    changed = true
    return patchRepositorySummaryFromStatus(summary, status)
  })
  return changed ? next : [...summaries]
}

/** 判定 `git fetch` 报错是否仅因本地仓库尚未配置远程仓库所致。 */
export function isNoRemoteFetchError(message: string): boolean {
  return /\bno remote repository specified\b|\bno configured push destination\b|没有远程仓库/i.test(
    message,
  )
}
