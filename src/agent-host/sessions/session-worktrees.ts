import { lstat, mkdir, realpath as fsRealpath, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SessionSummary } from '@shared/agent-host'
import {
  harnessOf,
  type AgentId,
  type SessionView,
  type SessionProviderView,
  type UserContent,
} from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { HostError, invalidParams, isHostError, notFound } from '../errors'
import { t } from '../i18n'
import { logText } from '../localized-error'
import {
  SAVED_COMMITS_DAYS,
  isWorktreeUnreadable,
  type SessionWorktree,
  type WorktreeKeptRepository,
  type WorktreeSavedCommits,
} from '@shared/git'
import { isInside, pathKey, samePath } from '../paths'
import type { HiddenRuntime } from '../reports'
import type {
  RemoveWorktreeResult,
  WorktreeBranchRemoval,
  WorktreeInspection,
} from '../worktrees/api'
import { isWorktreeExternallyGone, worktreeHeld } from '../worktrees/held-work'
import type { PrepareState, WorktreeManager } from '../worktrees/manager'
import { BranchNaming } from '../worktrees/naming'
import type { JsonFileSaveOptions, SessionRecord, WorktreeRecord } from '../storage'
import {
  HiddenLightExecutionError,
  HiddenLightTargetError,
  type inspectLightAgent,
  type LightTarget,
  type RunHiddenLightTaskResult,
} from '../light-model'
import { titleMessageText, writeBranchSlug } from '../session-titles'
import { newTurnScope } from '../session-updates'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import {
  cloneWorktreeRecord,
  isFolder,
  isExternalWorktreeRecord,
  workDir,
} from './worktree-records'
import { RECOVERED_CARRY_ID } from './fork'
import { WorktreeWentOnError } from './turn-errors'
import { canSend } from './agent-tasks'
import { removedWhileStarting } from './start-cancelled'

const LINKED_WORKTREE_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

/** What it needs of the session manager. */
export interface SessionWorktreesHost {
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly live: Map<string, Live>
  readonly preparing: Map<string, Exclude<PrepareState, { state: 'ready' }>>
  readonly missingWorktrees: Set<string>
  readonly worktreeRemovals: Map<string, Promise<void>>
  readonly partlyRemovedWorktrees: Set<string>
  readonly keptWorktrees: Map<string, WorktreeKeptRepository[]>
  readonly savedCommits: Map<string, WorktreeSavedCommits[]>
  notice(
    sessionId: string,
    notice: { severity: 'info' | 'warning'; title: string; description: string },
    options?: { once?: true },
  ): Promise<void>
  recordOf(sessionId: string): SessionRecord
  has(sessionId: string): boolean
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  title(sessionId: string): string | null | undefined
  summary(sessionId: string): SessionSummary
  projectOwnerOf(projectPath: string): string | undefined
  allRecords(): IterableIterator<SessionRecord>
  touch(sessionId: string): void
  recheckFolderQuestions?(sessionIds: readonly string[]): readonly string[]
  update(live: Live, changes: Partial<SessionView>): void
  resolveInitialProvider(
    agentId: AgentId,
    explicit: SessionProviderView | null | undefined,
    options?: Record<string, string | boolean>,
  ): {
    provider: SessionProviderView | null
    explicitOfficial: boolean
    options: Record<string, string | boolean>
  }
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  persist(live: Live): void
  save(live: Live): void
  dropPrepared(live: Live, params?: { agentGone?: boolean }): Promise<void>
  holdPendingFirst(live: Live, first: NonNullable<Live['first']>): void
  refreshRelease(from: Live): void
  clearPromptPrefix(record: SessionRecord, scheduleSweep?: boolean): boolean
  startFirst(live: Live, first: NonNullable<Live['first']>): void
  letGo(live: Live, restarting?: boolean): Promise<void>
  drainQueue(live: Live, chosen?: boolean): void
  runLightTask<T>(options: {
    preferredAgentId: AgentId | null
    preferredModel?: string | null
    preferredProvider?: SessionProviderView | null
    ensureReady?: (agentId: AgentId) => Promise<HiddenRuntime>
    inspect?: (agentId: AgentId) => ReturnType<typeof inspectLightAgent>
    run(
      runtime: HiddenRuntime,
      target: LightTarget,
      providerLaunch?: SessionProviderLaunchSpec,
    ): Promise<T>
  }): Promise<RunHiddenLightTaskResult<T>>
  isArchived(record: SessionRecord): boolean
  worktreeSummary(worktree: NonNullable<SessionRecord['worktree']>): SessionWorktree
  closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean },
  ): Promise<void>
}

/** The worktrees sessions work in: making, naming, checking and removing them. */
export class SessionWorktrees {
  /**
   * New worktrees whose branch name their agent is writing, by path key, until it is settled, with
   * the template's other values they were made with.
   */
  private readonly branchNames = new Map<
    string,
    { naming: BranchNaming; values: { type?: string; issue?: string } }
  >()

  constructor(private readonly host: SessionWorktreesHost) {}

  /**
   * 为工作树与分支均已删除的会话基于最新默认分支自动新建工作树，并重置底层会话 ID、
   * 通过 `RECOVERED_CARRY_ID` 携带既有历史上下文，避免原分支清理后会话永久锁死。
   */
  async recoverGoneWorktree(live: Live, hintText?: string): Promise<WorktreeRecord> {
    const { record } = live
    const previous = record.worktree
    if (!previous || isWorktreeUnreadable(previous) || isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const manager = this.host.deps.worktrees
    if (!manager) {
      throw new HostError('restricted', t('session.worktreeGone'), { worktreeGone: true })
    }
    const text =
      (hintText && hintText.trim() !== '' ? hintText : null) ?? this.host.title(record.id) ?? ''
    const isTaskFolder = Boolean(previous.repositories && previous.repositories.length > 0)
    // 省略 base，让 Git 层为单仓或多仓中的每个子仓解析各自的最新默认分支基线。
    const request: Parameters<WorktreeManager['create']>[1] = isTaskFolder
      ? {
          repositories: previous.repositories!.map((entry) => entry.repo),
          ...(record.projectOwner ? { projectRoot: record.projectOwner } : {}),
          text,
        }
      : {
          singleRepository: true,
          text,
        }
    const fresh = await manager.create(record.projectPath, request)
    if (live.closing || this.host.live.get(live.id) !== live) {
      if (!this.host.has(live.id)) {
        void this.discardWorktree(record.projectPath, fresh)
      }
      throw removedWhileStarting()
    }
    if (typeof manager.copyLocalFiles === 'function') {
      await manager.copyLocalFiles(record.projectPath, fresh)
    }
    if (live.closing || this.host.live.get(live.id) !== live) {
      if (!this.host.has(live.id)) {
        void this.discardWorktree(record.projectPath, fresh)
      }
      throw removedWhileStarting()
    }

    if (live.connection) {
      await this.host.letGo(live)
    }
    const oldPath = previous.path
    const oldKey = pathKey(oldPath, this.host.deps.platform)

    record.worktree = fresh
    record.branch = fresh.branch
    record.acpSessionId = ''
    delete record.noForkRewind
    live.scope = newTurnScope()
    this.host.clearPromptPrefix(record)
    delete record.systemPromptSentTo
    delete record.memorySentTo
    delete record.memorySentAt
    delete record.branchLeafId
    delete record.outside
    delete record.outsideTail

    // 仅当旧路径已无其他会话引用时再清理其缓存状态，避免影响曾共享该工作树的其他会话。
    if (this.worktreeUsers(oldPath).length === 0) {
      this.host.missingWorktrees.delete(oldKey)
      this.host.keptWorktrees.delete(oldKey)
      this.host.preparing.delete(oldKey)
    }

    const currentEntryId = live.turn?.entryId ?? null
    const hasPriorHistory =
      live.windowFrom > 0 ||
      live.thread.order.some((id) => {
        if (id === currentEntryId) return false
        const entry = live.thread.byId[id]
        return entry?.kind === 'user' || entry?.kind === 'agent'
      })
    if (record.carry) {
      record.carry = { ...record.carry, fromTurn: 1 }
    } else if (hasPriorHistory) {
      record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
    }

    this.host.update(live, {
      acpSessionId: null,
      ...(live.thread.session.noForkRewind ? { noForkRewind: false } : {}),
    })
    this.host.save(live)
    this.host.touch(live.id)
    this.host.deps.diagnostics.log(
      'info',
      `Recreated gone worktree for session ${live.id} on latest default base (branch=${fresh.branch}, base=${fresh.base}, path=${fresh.path})`,
    )
    return fresh
  }

  /** A new worktree for a fork of a session in one, cut from the source's branch; null to share. */
  async forkWorktree(source: SessionRecord, mode: 'new' | 'same'): Promise<WorktreeRecord | null> {
    const { worktree } = source
    if (!worktree || mode === 'same') return null
    if (worktree.removed === 'branch') throw new HostError('restricted', t('session.worktreeGone'))
    const manager = this.host.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    const isTaskFolder = Boolean(worktree.repositories && worktree.repositories.length > 0)
    return manager.create(source.projectPath, {
      base: `refs/heads/${worktree.branch}`,
      ...(isTaskFolder
        ? {
            repositories: worktree.repositories!.map((entry) => entry.repo),
            ...(source.projectOwner ? { projectRoot: source.projectOwner } : {}),
          }
        : { singleRepository: true }),
      text: source.customTitle ?? this.host.effectiveRecordTitle(source) ?? '',
    })
  }

  /** Removes a worktree made for a session that never came to be, when nothing is in it yet. */
  async discardWorktree(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    if (worktree.externalWorktree === true) return
    const manager = this.host.deps.worktrees
    if (!manager) return
    try {
      const state = await manager.inspect(projectPath, worktree)
      // The removal checks again, and refuses anything that would be lost.
      if (worktreeHeld(state) !== null) return
      if (worktree.repositories && worktree.repositories.length > 0) {
        const byPath = new Map(
          (state.repositories ?? []).map((entry) => [
            pathKey(entry.path, this.host.deps.platform),
            entry,
          ]),
        )
        const untouched = worktree.repositories.every((entry) => {
          const item = byPath.get(pathKey(entry.path, this.host.deps.platform))
          return item !== undefined && item.uncommitted === 0 && item.head === entry.baseOid
        })
        if (!untouched) return
      } else if (state.head !== worktree.baseOid) {
        return
      }
      await manager.remove(projectPath, worktree, { branch: 'delete', expected: state })
      this.host.deps.diagnostics.log(
        'info',
        `Removed unused worktree (branch=${worktree.branch}, path=${worktree.path}, reason=discard-unused)`,
      )
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not remove the unused worktree ${worktree.path}: ${(error as Error).message}`,
      )
    }
  }

  /** Changes every session record that names the worktree, then saves and announces them. */
  markWorktree(
    path: string,
    change: (worktree: NonNullable<SessionRecord['worktree']>) => void,
  ): void {
    const key = pathKey(path, this.host.deps.platform)
    const changed = new Set<string>()
    for (const record of this.host.allRecords()) {
      if (record.worktree && pathKey(record.worktree.path, this.host.deps.platform) === key) {
        change(record.worktree)
        changed.add(record.id)
      }
    }
    for (const id of changed) {
      const live = this.host.live.get(id)
      if (live) this.host.persist(live)
      else this.host.saveIndex(id)
    }
    const touched =
      changed.size > 0 ? new Set(this.host.recheckFolderQuestions?.([...changed]) ?? []) : new Set()
    for (const id of changed) if (!touched.has(id)) this.host.touch(id)
  }

  /** The sessions working in a worktree, by path, live or indexed. */
  worktreeUsers(path: string): SessionRecord[] {
    const key = pathKey(path, this.host.deps.platform)
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of this.host.allRecords()) {
      if (seen.has(record.id) || !record.worktree) continue
      seen.add(record.id)
      if (pathKey(record.worktree.path, this.host.deps.platform) === key) out.push(record)
    }
    return out
  }

  /**
   * Validates an explicit `sessions.create({ worktree: { path } })` request against existing
   * Kettu-managed worktree users, or falls back to a mutually verified linked Git worktree of the
   * same project when `allowExternal` permits it.
   */
  async resolveRequestedExistingWorktree(
    projectPath: string,
    rawPath: string,
    options?: { allowExternal?: boolean; externalDeniedReason?: string },
  ): Promise<WorktreeRecord> {
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawPath)) {
      throw invalidParams('worktree.path must not contain ".." traversal segments')
    }
    const { platform } = this.host.deps
    let users = this.worktreeUsers(rawPath).filter((user) => !this.host.live.get(user.id)?.prepared)
    if (users.length === 0) {
      const canonical = await this.host.deps.projects.resolveDirectory(rawPath).catch(() => null)
      if (canonical && canonical !== rawPath) {
        users = this.worktreeUsers(canonical).filter(
          (user) => !this.host.live.get(user.id)?.prepared,
        )
      }
    }
    if (users.length === 0) {
      if (options?.allowExternal === false) {
        throw new HostError('forbidden', options.externalDeniedReason ?? t('worktree.notOfProject'))
      }
      const linked = await this.resolveExternalLinkedWorktree(projectPath, rawPath)
      if (linked) return linked
      throw notFound(t('session.worktreeNotFound'))
    }
    const targetOwner = this.host.projectOwnerOf(projectPath) ?? projectPath
    const matchingProject = users.filter((user) => {
      if (samePath(user.projectPath, projectPath, platform)) return true
      const userOwner =
        user.projectOwner ?? this.host.projectOwnerOf(user.projectPath) ?? user.projectPath
      return samePath(userOwner, targetOwner, platform)
    })
    if (matchingProject.length === 0) {
      throw invalidParams(t('worktree.notOfProject'))
    }
    const chosen =
      matchingProject.find(
        (user) => !this.host.isArchived(user) && samePath(user.projectPath, projectPath, platform),
      ) ??
      matchingProject.find((user) => !this.host.isArchived(user)) ??
      matchingProject.find((user) => samePath(user.projectPath, projectPath, platform)) ??
      matchingProject[0]!
    const source = chosen.worktree!
    const summary = this.host.worktreeSummary(source)
    if (summary.state === 'removed' || summary.state === 'gone') {
      throw new HostError('restricted', t('session.worktreeRemoved'))
    }
    if (summary.state === 'setup-failed') {
      throw new HostError('conflict', t('session.worktreeSetupFailed'))
    }
    if (summary.state === 'missing') {
      throw notFound(t('session.worktreeMissing'))
    }
    const targetCwd = source.cwd ?? source.path
    const foldersExist =
      (await isFolder(source.path)) && (targetCwd === source.path || (await isFolder(targetCwd)))
    const intact =
      foldersExist &&
      (this.host.deps.worktrees?.isIntact ? await this.host.deps.worktrees.isIntact(source) : true)
    if (!intact) {
      const key = pathKey(source.path, platform)
      this.host.missingWorktrees.add(key)
      for (const user of this.worktreeUsers(source.path)) this.host.touch(user.id)
      throw notFound(t('session.worktreeMissing'))
    }
    return cloneWorktreeRecord(source)
  }

  /**
   * Resolves a linked Git worktree that has no Kettu session yet after verifying:
   * - no `..` traversal or symlink (leaf or ancestor),
   * - directory exists and is registered with mutual `.git` <-> `gitdir` pointers in Git metadata,
   * - the owning main repository is `projectPath` (or strictly inside it, never another repo or
   *   parent monorepo above `projectPath`).
   */
  private async resolveExternalLinkedWorktree(
    projectPath: string,
    rawPath: string,
  ): Promise<WorktreeRecord | null> {
    const manager = this.host.deps.worktrees
    if (!manager || typeof manager.resolveLinkedWorktree !== 'function') return null
    if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawPath)) {
      throw invalidParams('worktree.path must not contain ".." traversal segments')
    }
    const { platform } = this.host.deps
    const p = platform === 'win32' ? path.win32 : path.posix
    let info
    try {
      info = await lstat(rawPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return null
      throw invalidParams('Worktree folder cannot be inspected')
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw invalidParams('External worktree path must be a real directory, not a symbolic link')
    }
    const normalizedRaw = p.resolve(rawPath)
    const real = await fsRealpath(rawPath).catch(() => null)
    if (!real) return null
    if (!samePath(real, normalizedRaw, platform)) {
      throw invalidParams('External worktree path must not pass through a symbolic link')
    }
    const resolution = await manager.resolveLinkedWorktree(real)
    if (resolution.kind === 'not_linked_worktree') return null
    if (resolution.kind === 'invalid') {
      throw invalidParams(resolution.reason)
    }
    if (resolution.bareMain) {
      throw invalidParams(t('worktree.notOfProject'))
    }
    if (!samePath(real, resolution.worktreePath, platform)) {
      throw invalidParams(t('worktree.notOfProject'))
    }
    const canonicalProject = await fsRealpath(projectPath).catch(async () =>
      this.host.deps.projects.resolveDirectory(projectPath).catch(() => projectPath),
    )
    const belongsToProject =
      samePath(resolution.mainRepoPath, canonicalProject, platform) ||
      isInside(resolution.mainRepoPath, canonicalProject, platform)
    if (!belongsToProject) {
      throw invalidParams(t('worktree.notOfProject'))
    }
    const baseOid = resolution.baseOid ?? resolution.headOid ?? ''
    const branch = resolution.branch ?? (resolution.headOid ? resolution.headOid.slice(0, 8) : '')
    if (branch === '' || !LINKED_WORKTREE_OID_RE.test(baseOid)) {
      throw invalidParams(t('worktree.repoUnborn', { path: resolution.worktreePath }))
    }
    return {
      path: resolution.worktreePath,
      branch,
      base: resolution.base,
      baseOid,
      externalWorktree: true,
      ...(samePath(resolution.mainRepoPath, canonicalProject, platform)
        ? {}
        : { repo: resolution.mainRepoPath }),
    }
  }

  /**
   * Copies the project's local files into the worktree and runs its setup command, then sends the
   * first messages that waited for it. Failure leaves them waiting for a retry or a skip.
   */
  prepareWorktree(projectPath: string, worktree: NonNullable<SessionRecord['worktree']>): void {
    const manager = this.host.deps.worktrees
    if (!manager) return
    const key = pathKey(worktree.path, this.host.deps.platform)
    // 在异步回调触发前先同步标记 setup 状态，消除建树到首条消息挂起之间的竞态窗口。
    this.host.preparing.set(key, { state: 'setup' })
    this.markWorktree(worktree.path, (record) => {
      record.pending = true
    })
    const handleSetupFailed = (state: Extract<PrepareState, { state: 'setup-failed' }>): void => {
      this.host.preparing.set(key, state)
      for (const record of this.worktreeUsers(worktree.path)) {
        const live = this.host.live.get(record.id)
        if (live) {
          // 工作树初始化失败后清理 heldFirst 占位并刷新空闲释放，避免内存高压下永久滞留。
          live.heldFirst = null
          this.host.refreshRelease(live)
        }
        this.host.touch(record.id)
      }
    }
    void Promise.resolve(
      manager.prepare(projectPath, worktree, (next) => {
        if (next.state === 'ready') {
          this.afterBranchName(projectPath, worktree.path, () => {
            this.host.preparing.delete(key)
            this.markWorktree(worktree.path, (record) => {
              delete record.pending
            })
            this.releaseWorktreeWaiters(worktree.path)
          })
          return
        }
        if (next.state === 'setup-failed') {
          handleSetupFailed(next)
          return
        }
        this.host.preparing.set(key, next)
        for (const record of this.worktreeUsers(worktree.path)) this.host.touch(record.id)
      }),
    ).catch((error: unknown) => {
      if (this.host.preparing.get(key)?.state !== 'setup') return
      handleSetupFailed({
        state: 'setup-failed',
        failure: {
          stage: 'setup',
          exitCode: null,
          message: error instanceof Error ? error.message : String(error),
        },
      })
    })
  }

  /**
   * Allocates an isolated worktree cut from `base` (when specified) or the repository's currently
   * checked-out branch (falling back to its default branch if detached) for a write-capable Bot
   * work session or Bot routine run; returns undefined when worktrees are unavailable or the
   * folder has no committed Git repository (unless an explicit `base` was requested).
   */
  async createBotWorktree(
    projectPath: string,
    text: string,
    repositories?: string[],
    base?: string,
  ): Promise<WorktreeRecord | undefined> {
    const manager = this.host.deps.worktrees
    if (!manager || this.host.deps.scratch.contains(projectPath)) return undefined
    const request = {
      text,
      ...(base !== undefined ? { base } : {}),
      ...(repositories && repositories.length > 0 ? { repositories } : {}),
    }
    const worktree =
      typeof manager.createDefault === 'function'
        ? await manager.createDefault(projectPath, request)
        : await manager.create(projectPath, request)
    return worktree ?? undefined
  }

  /** Whether the project's owner lets Bots change files on its current branch. */
  botsOnCurrentBranch(projectPath: string): boolean {
    return this.host.deps.worktrees?.settings(projectPath).botsOnCurrentBranch === true
  }

  /** Whether `projectPath` has a Git repository that a worktree could be created from. */
  async hasRepository(projectPath: string): Promise<boolean> {
    const manager = this.host.deps.worktrees
    if (!manager || typeof manager.hasRepository !== 'function') return true
    return manager.hasRepository(projectPath)
  }

  /** Creates a worktree and starts writing its branch name while the caller gets it ready. */
  async createWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: {
      agentId: AgentId
      options?: Record<string, string | boolean>
      provider?: SessionProviderView | null
    },
    message: UserContent[] | null,
  ): Promise<WorktreeRecord> {
    const manager = this.host.deps.worktrees
    if (!manager) throw invalidParams(t('session.worktreeNeedsRepo'))
    const worktree = await manager.create(projectPath, request)
    if (
      message &&
      !request.branch?.trim() &&
      this.host.deps.settings().sessionTitles &&
      manager.settings(projectPath).waitForSetup &&
      titleMessageText(message).trim() !== ''
    ) {
      const resolvedProvider = this.host.resolveInitialProvider(
        first.agentId,
        first.provider,
        first.options,
      )
      const naming = new BranchNaming(
        this.writeBranchSlug(
          first.agentId,
          this.startModel(first.agentId, first.options ?? {}),
          message,
          resolvedProvider.provider,
        ),
      )
      const { type, issue } = request
      this.branchNames.set(pathKey(worktree.path, this.host.deps.platform), {
        naming,
        values: {
          ...(type === undefined ? {} : { type }),
          ...(issue === undefined ? {} : { issue }),
        },
      })
    }
    return worktree
  }

  /** The slug the lightweight model's hidden session writes for a branch, or null when it writes none. */
  private async writeBranchSlug(
    preferredAgentId: AgentId,
    preferredModel: string | null,
    message: UserContent[],
    preferredProvider?: SessionProviderView | null,
  ): Promise<string | null> {
    try {
      const { value } = await this.host.runLightTask({
        preferredAgentId,
        preferredModel,
        preferredProvider: preferredProvider ?? null,
        run: async (runtime, target, providerLaunch) => {
          await mkdir(this.host.deps.reportsDir, { recursive: true })
          return writeBranchSlug(runtime, {
            dir: this.host.deps.reportsDir,
            model: target.model,
            message,
            log: (line) => this.host.deps.diagnostics.log('warn', line),
            ...(providerLaunch ? { providerLaunch } : {}),
          })
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        this.host.deps.diagnostics.log('warn', `Could not name a branch: ${error.kind}`)
        return null
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : preferredAgentId
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      this.host.deps.diagnostics.log(
        'warn',
        `${this.host.deps.agents.name(failedId)}: could not name a branch: ${logText(cause)}`,
      )
      return null
    }
  }

  /** The model a new session of the agent starts on with New session's picks, as cached. */
  private startModel(agentId: AgentId, picks: Record<string, string | boolean>): string | null {
    const cached = this.host.deps.options?.get(agentId)
    const option = cached?.config.find((o) => o.category === 'model' && o.type === 'select')
    if (!cached || !option) return null
    const value = picks[option.id] ?? cached.remembered[option.id] ?? option.value
    return typeof value === 'string' ? value : null
  }

  /**
   * Runs `release`, which sends what waited for the worktree, once its branch has the name its
   * agent wrote or keeps its own: at once when no name is being written.
   */
  afterBranchName(projectPath: string, path: string, release: () => void): void {
    const worktree = this.branchNames.has(pathKey(path, this.host.deps.platform))
      ? this.worktreeUsers(path)[0]?.worktree
      : undefined
    if (!worktree) {
      release()
      return
    }
    void this.finishBranchName(projectPath, worktree).then(release)
  }

  async finishBranchName(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    const key = pathKey(worktree.path, this.host.deps.platform)
    const entry = this.branchNames.get(key)
    if (!entry) return
    await entry.naming.settle((slug) =>
      this.renameBranch(projectPath, worktree, { ...entry.values, slug }),
    )
    if (this.branchNames.get(key) === entry) this.branchNames.delete(key)
  }

  /** Names the worktree's branch from the slug, for every session in it; never rejects. */
  private async renameBranch(
    projectPath: string,
    worktree: WorktreeRecord,
    values: { slug: string; type?: string; issue?: string },
  ): Promise<void> {
    const manager = this.host.deps.worktrees
    if (!manager || worktree.removed !== undefined) return
    const { path } = worktree
    try {
      const branch = await manager.renameBranch(projectPath, { ...worktree }, values)
      if (branch === null) return
      worktree.branch = branch
      this.markWorktree(path, (record) => {
        record.branch = branch
      })
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not rename the branch of the worktree ${path}: ${(error as Error).message}`,
      )
    }
  }

  dropBranchName(path: string): void {
    const key = pathKey(path, this.host.deps.platform)
    this.branchNames.get(key)?.naming.drop()
    this.branchNames.delete(key)
  }

  /** Sends what waited for the worktree: each session's first message, then its queue. */
  releaseWorktreeWaiters(path: string): void {
    for (const record of this.worktreeUsers(path)) {
      const live = this.host.live.get(record.id)
      if (!live) continue
      const first = live.heldFirst
      live.heldFirst = null
      if (first && !live.startSignal?.aborted && canSend(live.thread.session.status)) {
        this.host.startFirst(live, first)
      } else {
        if (first && !live.startSignal?.aborted) this.host.holdPendingFirst(live, first)
        this.host.drainQueue(live)
        this.host.refreshRelease(live)
      }
      this.host.touch(live.id)
    }
  }

  /**
   * What removing the session's worktree would lose, and the other sessions that work in it and
   * are not archived, which keep it in use.
   */
  async inspectWorktree(sessionId: string): Promise<WorktreeInspection & { others: string[] }> {
    const record = this.host.recordOf(sessionId)
    const { worktree } = record
    const manager = this.host.deps.worktrees
    if (!worktree || worktree.path === '' || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    const state = await manager.inspect(record.projectPath, worktree)
    const others = this.worktreeUsers(worktree.path)
      .filter(
        (user) =>
          user.id !== sessionId &&
          user.origin !== 'subagent' &&
          !this.host.live.get(user.id)?.prepared &&
          !this.host.isArchived(user),
      )
      .filter((user) => this.topOf(user).id !== this.topOf(record).id)
      .map((user) => user.id)
    return { ...state, others }
  }

  /** The sessions outside the task that work in the folder. */
  usersBesideTask(folder: string, taskId: string): string[] {
    return this.worktreeUsers(folder)
      .filter(
        (user) =>
          user.origin !== 'subagent' &&
          !this.host.live.get(user.id)?.prepared &&
          !this.host.isArchived(user) &&
          this.topOf(user).task?.taskId !== taskId,
      )
      .map((user) => user.id)
  }

  /** Ends what the folder's sessions run, so that nothing holds the folder when it is removed. */
  async closeUsers(folder: string): Promise<void> {
    const users = this.worktreeUsers(folder)
    const live = users.flatMap((user) => this.host.live.get(user.id) ?? [])
    await Promise.all(
      live.filter((user) => user.prepared).map((user) => this.host.dropPrepared(user)),
    )
    await this.host.closeAll(
      live.filter((user) => !user.prepared).map((user) => user.record),
      true,
    )
  }

  /** Throws `restricted` if `sessionId` is an imported external worktree (never eligible for cleanup). */
  assertNotExternalWorktree(sessionId: string): void {
    const record = this.host.recordOf(sessionId)
    if (isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
  }

  /**
   * Removes the session's worktree, and its branch when asked and safe, once its sessions' agents
   * have stopped. `expected` is what the user was shown: anything changed since stops it. With
   * `settled`, for a cleanup nobody was asked about, it goes only while that holds and git finds
   * nothing in it that would be lost, both asked again as the last thing before deleting. With
   * `idle`, for one the user asked for, it goes only while that holds, asked before anything stops.
   */
  async removeWorktree(
    sessionId: string,
    branch: WorktreeBranchRemoval,
    expected: WorktreeInspection,
    reason = 'manual',
    settled?: () => boolean,
    idle?: () => boolean,
  ): Promise<SessionSummary> {
    const goesOn = () => settled?.() === false || idle?.() === false
    const record = this.host.recordOf(sessionId)
    if (isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    const { worktree } = record
    const manager = this.host.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktreeToRemove'))
    }
    const users = this.worktreeUsers(worktree.path)
    const preparedUsers: Live[] = []
    const liveUsers: SessionRecord[] = []
    const closedUsers: SessionRecord[] = []
    for (const user of users) {
      const live = this.host.live.get(user.id)
      if (!live) {
        if (user.origin !== 'subagent' && user.acpSessionId) closedUsers.push(user)
        continue
      }
      if (live.prepared) preparedUsers.push(live)
      else liveUsers.push(user)
    }
    await Promise.all(preparedUsers.map((live) => this.host.dropPrepared(live)))
    if (goesOn()) throw new WorktreeWentOnError()
    await this.host.closeAll(liveUsers, true)
    // 先前已关闭的会话（或此前 closeSession 失败的会话）仍可能在共享后台进程持有工作树目录句柄；
    // 定向补发 closeSession 释放资源，绝不停止共享后台进程或影响其他项目会话。
    await this.releaseClosedWorktreeSessions(closedUsers)
    const key = pathKey(worktree.path, this.host.deps.platform)
    let result: RemoveWorktreeResult
    let release!: () => void
    const removal = new Promise<void>((resolve) => {
      release = resolve
    })
    const earlier = this.host.worktreeRemovals.get(key)
    if (earlier) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    // From here a turn that needs the folder waits in `cwdOf`; one that got past it shows in the
    // check that follows, with nothing awaited between the two.
    this.host.worktreeRemovals.set(key, removal)
    try {
      if (goesOn()) throw new WorktreeWentOnError()
      manager.stop(worktree.path)
      this.dropBranchName(worktree.path)
      const finishLeftover = this.host.partlyRemovedWorktrees.has(key)
      if (settled) this.host.partlyRemovedWorktrees.add(key)
      let wentOn = false
      try {
        result = await manager.remove(record.projectPath, worktree, {
          branch,
          expected,
          ...(settled ? { onlySettled: true as const } : { confirmed: true as const }),
          ...(settled && finishLeftover ? { finishLeftover: true as const } : {}),
          ...(settled
            ? {
                stillWanted: () => {
                  wentOn = !settled()
                  return !wentOn
                },
              }
            : {}),
        })
        this.host.partlyRemovedWorktrees.delete(key)
      } catch (error) {
        if (isHostError(error) && error.code === 'conflict' && !finishLeftover) {
          this.host.partlyRemovedWorktrees.delete(key)
        }
        if (wentOn) throw new WorktreeWentOnError()
        throw error
      }
      this.settleRemovedWorktree(worktree, result)
      this.tellSaved(sessionId, worktree.path, result.saved ?? [])
    } finally {
      this.host.worktreeRemovals.delete(key)
      release()
    }
    this.host.deps.diagnostics.log(
      'info',
      `Removed worktree for session ${sessionId} (branch=${worktree.branch}, path=${worktree.path}, mode=${branch}, branchDeleted=${result.branchDeleted}, reason=${reason})`,
    )
    return this.host.summary(sessionId)
  }

  /** Says in the session where the commits a removal left no branch for can be found. */
  private tellSaved(sessionId: string, path: string, saved: WorktreeSavedCommits[]): void {
    const key = pathKey(path, this.host.deps.platform)
    if (saved.length > 0) this.host.savedCommits.set(key, saved)
    else this.host.savedCommits.delete(key)
    for (const { repo, ref, count } of saved) {
      this.host.deps.diagnostics.log('info', `Kept ${count} commits of ${path} as ${ref} (${repo})`)
      void this.host
        .notice(sessionId, {
          severity: 'info',
          title: t('notice.commitsSaved.title', { count }),
          description: t('notice.commitsSaved.description', {
            repo,
            ref,
            days: SAVED_COMMITS_DAYS,
          }),
        })
        .catch(() => {})
    }
  }

  /**
   * Says once in an Antigravity session that it reads nothing of the project's `.agents` in this
   * worktree, where it is a link: too large to copy, leading out of the project, or from before
   * Kettu copied it.
   */
  async tellLinkedAgents(record: SessionRecord): Promise<void> {
    const { worktree, agentId, origin } = record
    if (harnessOf(agentId) !== 'antigravity' || origin === 'subagent') return
    if (!worktree?.repositories?.length || worktree.removed !== undefined) return
    const agents = await lstat(path.join(workDir(record), '.agents')).catch(() => null)
    if (!agents?.isSymbolicLink()) return
    const agent = this.host.deps.agents.name(agentId)
    const notice = {
      severity: 'warning' as const,
      title: t('antigravity.agentsLinked.title', { agent }),
      description: t('antigravity.agentsLinked.description', { agent }),
    }
    await this.host.notice(record.id, notice, { once: true }).catch(() => {})
  }

  /** Marks what a removal took, before a turn that waited for it looks at the worktree again. */
  private settleRemovedWorktree(worktree: WorktreeRecord, result: RemoveWorktreeResult): void {
    const key = pathKey(worktree.path, this.host.deps.platform)
    this.host.preparing.delete(key)
    this.host.missingWorktrees.delete(key)
    if (result.kept && result.kept.length > 0) {
      const keptKeys = new Set(
        result.kept.map((entry) => pathKey(entry.path, this.host.deps.platform)),
      )
      this.host.keptWorktrees.set(key, result.kept)
      this.markWorktree(worktree.path, (item) => {
        if (item.repositories) {
          item.repositories = item.repositories.filter((entry) =>
            keptKeys.has(pathKey(entry.path, this.host.deps.platform)),
          )
        }
        delete item.pending
      })
    } else {
      this.host.keptWorktrees.delete(key)
      this.markWorktree(worktree.path, (item) => {
        item.removed = result.branchDeleted ? 'branch' : 'worktree'
        delete item.pending
      })
    }
  }

  /**
   * 对工作树下已处于 closed 状态的关联会话定向补发一次 `closeSession`（仅当对应 Agent 的
   * 共享连接仍在运行且支持 `closeSession` 时），释放可能遗留的目录句柄且不影响其他会话。
   */
  private async releaseClosedWorktreeSessions(
    closedUsers: readonly SessionRecord[],
  ): Promise<void> {
    if (closedUsers.length === 0) return
    const seen = new Set<string>()
    const tasks: Promise<void>[] = []
    for (const user of closedUsers) {
      if (!user.acpSessionId) continue
      const dedupeKey = `${user.agentId}\0${user.acpSessionId}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const runtime = this.host.deps.agents.runtime(user.agentId)
      if (!runtime?.init.capabilities.closeSession) continue
      tasks.push(
        runtime.connection.closeSession(user.acpSessionId).catch((error: unknown) => {
          this.host.deps.diagnostics.log(
            'warn',
            `worktree closeSession retry failed for ${user.id}: ${(error as Error).message}`,
          )
        }),
      )
    }
    if (tasks.length > 0) await Promise.all(tasks)
  }

  /**
   * Adds another project repository to a running session's task-folder worktree on the same branch,
   * updates all sessions sharing that worktree, and returns the refreshed summary.
   */
  async addWorktreeRepository(
    sessionId: string,
    repositoryPath: string,
    base?: string,
  ): Promise<SessionWorktree> {
    const record = this.host.recordOf(sessionId)
    const { worktree } = record
    const manager = this.host.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    if (isExternalWorktreeRecord(record)) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    if (!worktree.repositories || worktree.repositories.length === 0) {
      throw invalidParams(t('worktree.notTaskFolder'))
    }
    const repoCanonical = await this.host.deps.projects.resolveDirectory(repositoryPath)
    const existing = worktree.repositories.find((entry) =>
      samePath(entry.repo, repoCanonical, this.host.deps.platform),
    )
    if (existing) return this.host.worktreeSummary(worktree)

    const owner =
      this.host.deps.projects.find(record.projectOwner ?? record.projectPath) ??
      (await this.host.deps.projects.matchRepository(record.projectPath))
    if (!owner) throw notFound(t('project.noProject', { path: record.projectPath }))
    const projectRepos = await this.host.deps.projects.repositoriesOf(owner)
    const allowed = projectRepos.some(
      (entry) =>
        entry.git &&
        entry.missing !== true &&
        samePath(entry.path, repoCanonical, this.host.deps.platform),
    )
    if (!allowed) {
      throw invalidParams(t('worktree.repoNotInProject', { path: repositoryPath }))
    }

    const added = await manager.addRepository(
      owner.path,
      record.projectPath,
      cloneWorktreeRecord(worktree),
      repoCanonical,
      base,
    )
    this.host.keptWorktrees.delete(pathKey(worktree.path, this.host.deps.platform))
    this.markWorktree(worktree.path, (item) => {
      const list = item.repositories ?? []
      if (!list.some((entry) => samePath(entry.repo, added.repo, this.host.deps.platform))) {
        item.repositories = [...list, { ...added }]
      }
    })
    return this.host.worktreeSummary(this.host.recordOf(sessionId).worktree!)
  }

  /**
   * Non-destructively verifies whether a worktree's folder(s) are already absent from disk and,
   * only after confirming absence (while the repository root remains reachable), optionally runs
   * `beforeInspect` (e.g. `git fetch`) and checks `isWorktreeExternallyGone`.
   */
  async checkExternallyRemoved(
    sessionId: string,
    record: SessionRecord,
    worktree: WorktreeRecord,
    beforeInspect?: () => Promise<void>,
  ): Promise<{ gone: true; branchExists: boolean } | { gone: false }> {
    if (!(await pathConfirmedMissing(worktree.path))) return { gone: false }
    if (worktree.repositories?.length) {
      for (const entry of worktree.repositories) {
        if (!(await pathConfirmedMissing(entry.path))) return { gone: false }
      }
      for (const entry of worktree.repositories) {
        if (await pathConfirmedMissing(entry.repo)) return { gone: false }
      }
    } else if (await pathConfirmedMissing(record.projectPath)) {
      return { gone: false }
    }
    if (beforeInspect) {
      await beforeInspect().catch(() => {})
    }
    let state: WorktreeInspection & { others: string[] }
    try {
      state = await this.inspectWorktree(sessionId)
    } catch {
      return { gone: false }
    }
    if (state.others.length > 0 || !isWorktreeExternallyGone(state)) return { gone: false }
    return { gone: true, branchExists: state.branchExists }
  }

  /** The top-level session of a sub-session's tree. */
  private topOf(record: SessionRecord): SessionRecord {
    let top = record
    while (top.parentId !== null) {
      const parent = this.host.live.get(top.parentId)?.record ?? this.host.records.get(top.parentId)
      if (!parent) break
      top = parent
    }
    return top
  }
}

async function pathConfirmedMissing(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}
