// Finding the project and the existing worktree of a folder.

import { invalidParams } from '../errors'
import { pathKey, isInside, samePath } from '../paths'
import type { SessionRecord, WorktreeRecord } from '../storage'
import type { SessionManagerDeps } from './deps'
import { cloneWorktreeRecord, WORKTREE_COMMIT_OID_RE } from './worktree-records'

/** What it needs of the session manager. */
export interface WorktreeLookupHost {
  readonly deps: SessionManagerDeps
  allRecords(): IterableIterator<SessionRecord>
}

/** Resolves which project a worktree belongs to. */
export class WorktreeLookup {
  constructor(private readonly host: WorktreeLookupHost) {}

  /** Finds a session's active task-folder worktree containing `canonical`, or null. */
  worktreeByFolder(canonical: string): { record: SessionRecord; worktree: WorktreeRecord } | null {
    const { platform } = this.host.deps
    const key = pathKey(canonical, platform)
    for (const record of this.host.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      if (!worktree.repositories || worktree.repositories.length === 0) continue
      if (
        pathKey(worktree.path, platform) === key ||
        (worktree.cwd !== undefined && pathKey(worktree.cwd, platform) === key) ||
        worktree.repositories.some((repo) => pathKey(repo.path, platform) === key) ||
        isInside(canonical, worktree.path, platform)
      ) {
        return { record, worktree }
      }
    }
    return null
  }

  /** 收集本机所有尚未移除且匹配 `canonicalTarget` 的会话 worktree 记录（按会话 ID 去重）。 */
  private findActiveWorktreeMatches(
    canonicalTarget: string,
  ): { record: SessionRecord; worktree: WorktreeRecord }[] {
    const { platform } = this.host.deps
    const key = pathKey(canonicalTarget, platform)
    const seen = new Set<string>()
    const matches: { record: SessionRecord; worktree: WorktreeRecord }[] = []
    for (const record of this.host.allRecords()) {
      if (seen.has(record.id)) continue
      seen.add(record.id)
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      const isTaskFolder = Boolean(worktree.repositories && worktree.repositories.length > 0)
      const matched =
        pathKey(worktree.path, platform) === key ||
        (worktree.cwd !== undefined && pathKey(worktree.cwd, platform) === key) ||
        isInside(canonicalTarget, worktree.path, platform) ||
        (isTaskFolder &&
          worktree.repositories!.some(
            (repo) =>
              pathKey(repo.path, platform) === key ||
              isInside(canonicalTarget, repo.path, platform),
          ))
      if (matched) matches.push({ record, worktree })
    }
    return matches
  }

  /** 校验已有项目目录是否已被用户显式注册为独立项目（主目录或附加目录）。 */
  private isExplicitlyRegisteredProject(canonicalTarget: string): boolean {
    const { projects, platform } = this.host.deps
    if (typeof projects.find === 'function') {
      return projects.find(canonicalTarget) !== undefined
    }
    return projects
      .list()
      .some(
        (item) =>
          samePath(item.path, canonicalTarget, platform) ||
          (item.folders?.some((folder) => samePath(folder, canonicalTarget, platform)) ?? false),
      )
  }

  /** 根据真实 Git 主仓路径查找其归属的逻辑项目，并检测多项目归属冲突。 */
  private async resolveOwnerProjectForRepo(
    mainRepoPath: string,
    caller?: SessionRecord,
  ): Promise<{ projectPath: string; viaParentProject: boolean } | null> {
    const { projects, platform } = this.host.deps
    const directMatches = projects
      .list()
      .filter(
        (item) =>
          samePath(item.path, mainRepoPath, platform) ||
          (item.folders?.some((folder) => samePath(folder, mainRepoPath, platform)) ?? false),
      )
    if (directMatches.length === 0 && typeof projects.find === 'function') {
      const found = projects.find(mainRepoPath)
      if (found) {
        directMatches.push({
          path: found.path,
          name: found.name,
          ...(found.folders && found.folders.length > 0
            ? { folders: [found.path, ...found.folders] }
            : {}),
          missing: false,
          lastOpenedAt: found.lastOpenedAt,
          pinnedAt: found.pinnedAt ?? null,
          archivedAt: found.archivedAt ?? null,
          order: found.order ?? null,
          sessionSort: found.sessionSort ?? 'activity',
        })
      }
    }
    if (directMatches.length > 0) {
      const uniqueDirect = [
        ...new Map(directMatches.map((item) => [pathKey(item.path, platform), item])).values(),
      ]
      if (uniqueDirect.length > 1) {
        const callerDirect = caller
          ? uniqueDirect.find(
              (item) =>
                samePath(item.path, caller.projectPath, platform) ||
                (caller.projectOwner !== undefined &&
                  samePath(item.path, caller.projectOwner, platform)),
            )
          : undefined
        if (!callerDirect) {
          throw invalidParams(
            `Repository "${mainRepoPath}" belongs to multiple registered projects (${uniqueDirect.map((item) => item.path).join(', ')}). Pass the intended project path explicitly.`,
          )
        }
        return samePath(callerDirect.path, mainRepoPath, platform)
          ? { projectPath: callerDirect.path, viaParentProject: false }
          : caller && samePath(caller.projectPath, callerDirect.path, platform)
            ? { projectPath: callerDirect.path, viaParentProject: true }
            : { projectPath: mainRepoPath, viaParentProject: false }
      }
      const owner = uniqueDirect[0]!
      if (samePath(owner.path, mainRepoPath, platform)) {
        return { projectPath: owner.path, viaParentProject: false }
      }
      // 主仓是已注册项目的附加目录：若父会话位于项目主目录则归回主目录以维持同项目父子关系，否则保持附加目录路径（不会新增项目）。
      if (caller && samePath(caller.projectPath, owner.path, platform)) {
        return { projectPath: owner.path, viaParentProject: true }
      }
      return { projectPath: mainRepoPath, viaParentProject: false }
    }

    let nestedMatches: { path: string }[] = []
    if (typeof projects.matchRepositories === 'function') {
      nestedMatches = await projects.matchRepositories(mainRepoPath)
    } else if (typeof projects.matchRepository === 'function') {
      const matched = await projects.matchRepository(mainRepoPath)
      if (matched) nestedMatches = [matched]
    }
    const uniqueNested = [
      ...new Map(nestedMatches.map((item) => [pathKey(item.path, platform), item])).values(),
    ]
    if (uniqueNested.length > 1) {
      const callerNested = caller
        ? uniqueNested.find(
            (item) =>
              samePath(item.path, caller.projectPath, platform) ||
              (caller.projectOwner !== undefined &&
                samePath(item.path, caller.projectOwner, platform)),
          )
        : undefined
      if (!callerNested) {
        throw invalidParams(
          `Repository "${mainRepoPath}" matches multiple registered projects (${uniqueNested.map((item) => item.path).join(', ')}). Pass the intended project path explicitly.`,
        )
      }
      return { projectPath: callerNested.path, viaParentProject: true }
    }
    if (uniqueNested.length === 1) {
      return { projectPath: uniqueNested[0]!.path, viaParentProject: true }
    }

    if (caller && samePath(caller.projectPath, mainRepoPath, platform)) {
      return { projectPath: caller.projectPath, viaParentProject: false }
    }
    return null
  }

  /**
   * 解析 `start_session` / 跨机委派传入的目标目录：
   * - 若已由用户显式注册为独立项目或就是父会话逻辑项目，原样保留，绝不强行重映射；
   * - 若经真实 Git 元数据校验为有效 linked worktree（或已验证的多仓 task-folder worktree），解析回其所属逻辑项目并绑定已有 worktree；
   * - 对 worktree 失效/损坏、与 `worktree: true` 语义冲突、归属冲突或无归属主仓，抛出清晰可恢复的参数错误。
   */
  async resolveExistingWorktreeTarget(
    canonicalTarget: string,
    options: { caller?: SessionRecord; requestedNewWorktree: boolean },
  ): Promise<
    | { kind: 'project'; projectPath: string }
    | { kind: 'existing_worktree'; projectPath: string; worktree: WorktreeRecord }
  > {
    const { platform, worktrees: manager } = this.host.deps
    const { caller, requestedNewWorktree } = options

    // 1. 用户已显式注册为独立项目（含附加目录）时，绝对尊重用户项目，不重映射。
    if (this.isExplicitlyRegisteredProject(canonicalTarget)) {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    // 2. 与父会话逻辑项目路径一致时直接视为同项目目标。
    if (caller && samePath(canonicalTarget, caller.projectPath, platform)) {
      return { kind: 'project', projectPath: canonicalTarget }
    }

    // 3. 优先检查多仓 task-folder worktree 的已有活动会话记录，并用真实 Git 元数据校验其子仓仍有效。
    const knownMatches = this.findActiveWorktreeMatches(canonicalTarget)
    const knownTaskFolders = knownMatches.filter(
      ({ worktree }) => worktree.repositories !== undefined && worktree.repositories.length > 0,
    )
    if (knownTaskFolders.length > 0) {
      const distinctProjects = [
        ...new Map(
          knownTaskFolders.map((item) => [
            pathKey(item.record.projectPath, platform),
            item.record.projectPath,
          ]),
        ).values(),
      ]
      let chosen =
        (caller
          ? (knownTaskFolders.find((item) => item.record.id === caller.id) ??
            knownTaskFolders.find((item) =>
              samePath(item.record.projectPath, caller.projectPath, platform),
            ))
          : undefined) ?? knownTaskFolders[0]!
      if (distinctProjects.length > 1) {
        const callerMatched = caller
          ? knownTaskFolders.find((item) =>
              samePath(item.record.projectPath, caller.projectPath, platform),
            )
          : undefined
        if (!callerMatched) {
          throw invalidParams(
            `Worktree folder "${canonicalTarget}" matches multiple projects (${distinctProjects.join(', ')}). Pass the owning project path explicitly.`,
          )
        }
        chosen = callerMatched
      }
      const baseRecord = cloneWorktreeRecord(chosen.worktree)
      if (manager && typeof manager.resolveLinkedWorktree === 'function') {
        const liveBranches = new Set<string>()
        for (const repoEntry of baseRecord.repositories ?? []) {
          const check = await manager.resolveLinkedWorktree(repoEntry.path)
          if (
            check.kind !== 'linked_worktree' ||
            !samePath(check.mainRepoPath, repoEntry.repo, platform) ||
            !samePath(check.worktreePath, repoEntry.path, platform)
          ) {
            const detail =
              check.kind === 'invalid'
                ? check.reason
                : 'One or more linked repositories in this task folder are no longer active Git worktrees.'
            throw invalidParams(
              `Target path "${canonicalTarget}" points to an invalid or stale worktree (${detail}). Check or recreate the worktree, or pass project "${chosen.record.projectPath}" instead.`,
            )
          }
          if (check.branch) liveBranches.add(check.branch)
        }
        if (liveBranches.size === 1) {
          baseRecord.branch = [...liveBranches][0]!
        }
      }
      if (requestedNewWorktree) {
        throw invalidParams(
          `"${canonicalTarget}" is already an existing Git worktree of project "${chosen.record.projectPath}". Omit worktree: true to continue in this existing worktree, or pass project "${chosen.record.projectPath}" with worktree: true to create a new isolated worktree.`,
        )
      }
      delete baseRecord.pending
      delete baseRecord.removed
      if (!samePath(canonicalTarget, baseRecord.path, platform)) {
        baseRecord.cwd = canonicalTarget
      }
      return {
        kind: 'existing_worktree',
        projectPath: chosen.record.projectPath,
        worktree: baseRecord,
      }
    }

    // 4. 经真实 Git 元数据校验单仓 linked worktree 及其所属主仓。
    if (!manager || typeof manager.resolveLinkedWorktree !== 'function') {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    const resolution = await manager.resolveLinkedWorktree(canonicalTarget)
    if (resolution.kind === 'not_linked_worktree') {
      return { kind: 'project', projectPath: canonicalTarget }
    }
    if (resolution.kind === 'invalid') {
      throw invalidParams(
        `Target path "${canonicalTarget}" points to an invalid or unregistered Git worktree (${resolution.reason}). Check or recreate the worktree, or pass the owning project path instead.`,
      )
    }

    const owner = await this.resolveOwnerProjectForRepo(resolution.mainRepoPath, caller)
    if (owner === null) {
      throw invalidParams(
        `"${canonicalTarget}" is a linked Git worktree of "${resolution.mainRepoPath}", which is not a registered project in Kettu. Register "${resolution.mainRepoPath}" as a project first, pass a registered project path, or open "${canonicalTarget}" explicitly as its own project.`,
      )
    }
    if (requestedNewWorktree) {
      throw invalidParams(
        `"${canonicalTarget}" is already an existing Git worktree of project "${owner.projectPath}". Omit worktree: true to continue in this existing worktree, or pass project "${owner.projectPath}" with worktree: true to create a new isolated worktree.`,
      )
    }

    const knownSingle = knownMatches.find(
      ({ record, worktree }) =>
        (!worktree.repositories || worktree.repositories.length === 0) &&
        samePath(worktree.path, resolution.worktreePath, platform) &&
        samePath(record.projectPath, owner.projectPath, platform) &&
        WORKTREE_COMMIT_OID_RE.test(worktree.baseOid),
    )?.worktree

    const base = knownSingle?.base ?? resolution.base
    const baseOid = knownSingle?.baseOid ?? resolution.baseOid ?? resolution.headOid ?? ''
    const branch = resolution.branch ?? (resolution.headOid ? resolution.headOid.slice(0, 8) : '')
    if (branch === '' || !WORKTREE_COMMIT_OID_RE.test(baseOid)) {
      throw invalidParams(
        `Existing Git worktree "${canonicalTarget}" does not have a committed HEAD or branch that Kettu can bind safely. Commit or check out a branch there first, or pass project "${owner.projectPath}".`,
      )
    }

    const hasSubdirCwd = !samePath(resolution.requestedPath, resolution.worktreePath, platform)
    const worktree: WorktreeRecord = {
      path: resolution.worktreePath,
      ...(hasSubdirCwd ? { cwd: resolution.requestedPath } : {}),
      branch,
      base,
      baseOid,
      ...(owner.viaParentProject
        ? {
            repositories: [
              {
                repo: resolution.mainRepoPath,
                path: resolution.worktreePath,
                base,
                baseOid,
              },
            ],
          }
        : {}),
    }
    return {
      kind: 'existing_worktree',
      projectPath: owner.projectPath,
      worktree,
    }
  }
}
