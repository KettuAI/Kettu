// Makes and prepares sessions' worktrees: the project's settings, the copy and the setup command.

import {
  DEFAULT_SETUP_MINUTES,
  WORKTREE_DEFAULT_REPO_LIMIT,
  withLongPaths,
  type ProjectWorktreeSettings,
  type WorktreeFailure,
  type WorktreeRepositoryRecord,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { pathKey } from '../paths'
import type { WorktreeRecord } from '../storage'
import type {
  LinkedWorktreeResolution,
  RecreateWorktreeOptions,
  RemoveWorktreeOptions,
  RemoveWorktreeResult,
  WorktreeGit,
  WorktreeInspection,
} from './api'
import { formatTooManyReposMessage, TASK_FOLDER_CONCURRENCY } from './task-folder'

const MAX_LOG = 256 * 1024
export const MAX_SETUP_LOG_ENTRIES = 64
const TAIL_LINES = 12

export type PrepareState =
  { state: 'setup' } | { state: 'ready' } | { state: 'setup-failed'; failure: WorktreeFailure }

export interface WorktreeManagerDeps {
  git: WorktreeGit
  platform: Platform
  /** The project's stored worktree settings, with the defaults filled in. */
  settings(projectPath: string): ProjectWorktreeSettings
  /** The host's chosen folder for worktrees, or null for the folder beside each project. */
  root(): string | null
  /** Resolves the project's primary root, available Git repository roots, and ignored repo paths. */
  projectRepositories?(projectPath: string): Promise<{
    projectRoot: string
    repositories: string[]
    ignoreRepositories?: string[]
  } | null>
  /** The environment agents run with, resolved. */
  env(): Promise<NodeJS.ProcessEnv>
  takenByPullRequest?(projectPath: string, branch: string): boolean
  log(level: 'info' | 'warn' | 'error', message: string): void
}

interface Preparation {
  abort: AbortController
  done: Promise<PrepareState>
}

/** Setup output: `log` runs from `start` to `end`, in characters from the run's start. */
export interface SetupLog {
  log: string
  start: number
  end: number
}

/** The last lines of a command's output, for a failure note. */
export function lastLines(text: string, count = TAIL_LINES): string {
  return text.replace(/\s+$/, '').split(/\r?\n/).slice(-count).join('\n')
}

export class WorktreeManager {
  private readonly running = new Map<string, Preparation>()
  private readonly logs = new Map<string, string>()
  /** How much each run wrote in all, of which `logs` keeps the end. */
  private readonly written = new Map<string, number>()

  constructor(private readonly deps: WorktreeManagerDeps) {}

  settings(projectPath: string): ProjectWorktreeSettings {
    return this.deps.settings(projectPath)
  }

  /** Whether `projectPath` currently contains a Git repository that can produce a worktree. */
  async hasRepository(projectPath: string): Promise<boolean> {
    if (this.deps.projectRepositories) {
      const discovered = await this.deps.projectRepositories(projectPath)
      if (discovered && discovered.repositories.length > 0) return true
    }
    return (await this.deps.git.defaultBase(projectPath).catch(() => null)) !== null
  }

  /** Creates the branch and the worktree; rejects as the git side does, before any session. */
  async create(
    projectPath: string,
    request: {
      base?: string
      branch?: string
      repositories?: string[]
      projectRoot?: string
      projectRepositories?: string[]
      ignoreRepositories?: string[]
      /** 强制按单仓工作树创建，跳过所属多仓工作区的子仓自动发现。 */
      singleRepository?: boolean
      text: string
      type?: string
      issue?: string
    },
  ): Promise<WorktreeRecord> {
    const { takenByPullRequest } = this.deps
    const settings = this.settings(projectPath)
    let projectRoot = request.projectRoot
    let projectRepositories = request.projectRepositories
    let ignoreRepositories = request.ignoreRepositories
    if (
      request.singleRepository !== true &&
      projectRepositories === undefined &&
      this.deps.projectRepositories
    ) {
      const discovered = await this.deps.projectRepositories(projectPath)
      if (discovered) {
        projectRoot ??= discovered.projectRoot
        projectRepositories = discovered.repositories
        ignoreRepositories ??= discovered.ignoreRepositories
      }
    }
    return this.deps.git.create({
      projectPath,
      ...(projectRoot === undefined ? {} : { projectRoot }),
      root: this.deps.root(),
      ...(request.base === undefined ? {} : { base: request.base }),
      ...(request.branch === undefined ? {} : { branch: request.branch }),
      ...(request.repositories === undefined ? {} : { repositories: request.repositories }),
      ...(projectRepositories === undefined ? {} : { projectRepositories }),
      ...(ignoreRepositories === undefined ? {} : { ignoreRepositories }),
      ...(settings.repositories === undefined
        ? {}
        : { defaultRepositories: settings.repositories }),
      template: settings.branchTemplate,
      text: request.text,
      ...(request.type === undefined ? {} : { type: request.type }),
      ...(request.issue === undefined ? {} : { issue: request.issue }),
      ...(takenByPullRequest
        ? { takenByPullRequest: (branch: string) => takenByPullRequest(projectPath, branch) }
        : {}),
    })
  }

  /**
   * Creates a worktree cut from `request.base` when supplied, or each repository's currently
   * checked-out branch (falling back to its default branch when detached). Returns `null` for plain
   * non-Git folders and unborn repos when no explicit `base` was requested.
   */
  async createDefault(
    projectPath: string,
    request: {
      base?: string
      branch?: string
      repositories?: string[]
      projectRoot?: string
      projectRepositories?: string[]
      ignoreRepositories?: string[]
      text: string
      type?: string
      issue?: string
    },
  ): Promise<WorktreeRecord | null> {
    let projectRoot = request.projectRoot
    let projectRepositories = request.projectRepositories
    let ignoreRepositories = request.ignoreRepositories
    if (projectRepositories === undefined && this.deps.projectRepositories) {
      const discovered = await this.deps.projectRepositories(projectPath)
      if (discovered) {
        projectRoot ??= discovered.projectRoot
        projectRepositories = discovered.repositories
        ignoreRepositories ??= discovered.ignoreRepositories
      }
    }
    if (projectRepositories !== undefined) {
      // Explicit repositories or base bypass shallow-discovery non-Git short-circuits and are
      // validated directly by create(), allowing valid deep sub-repositories and failing clearly
      // on invalid explicit base branches.
      if (request.repositories === undefined && request.base === undefined) {
        if (projectRepositories.length === 0) return null
        const defaultSetting = this.settings(projectPath).repositories
        const hasDefaultCap =
          defaultSetting === undefined && projectRepositories.length > WORKTREE_DEFAULT_REPO_LIMIT
        const validRepos: string[] = []
        // 分批限流探测：确认有效子仓库超过默认自动全选上限时立即前置短路并给出可选列表。
        for (let i = 0; i < projectRepositories.length; i += TASK_FOLDER_CONCURRENCY) {
          const batch = projectRepositories.slice(i, i + TASK_FOLDER_CONCURRENCY)
          const results = await Promise.all(
            batch.map(async (repo) =>
              (await this.deps.git.defaultBase(repo).catch(() => null)) !== null ? repo : null,
            ),
          )
          for (const repo of results) {
            if (repo !== null) validRepos.push(repo)
          }
          if (hasDefaultCap && validRepos.length > WORKTREE_DEFAULT_REPO_LIMIT) {
            throw invalidParams(
              formatTooManyReposMessage({
                baseMessage: t('worktree.tooManyRepos'),
                available: projectRepositories,
                projectRoot: projectRoot ?? projectPath,
                platform: this.deps.platform,
              }),
            )
          }
          if (!hasDefaultCap && validRepos.length > 0) break
        }
        if (validRepos.length === 0) return null
      }
    } else if (request.repositories === undefined && request.base === undefined) {
      const base = await this.deps.git.defaultBase(projectPath).catch(() => null)
      if (base === null) return null
    }
    return this.create(projectPath, {
      ...request,
      ...(projectRoot === undefined ? {} : { projectRoot }),
      ...(projectRepositories === undefined ? {} : { projectRepositories }),
      ...(ignoreRepositories === undefined ? {} : { ignoreRepositories }),
    })
  }

  /**
   * Names a new worktree's branch again from a slug its agent wrote, with the other values it was
   * made with, while the git side finds it untouched; resolves to the new name or null.
   */
  renameBranch(
    projectPath: string,
    record: WorktreeRecord,
    values: { slug: string; type?: string; issue?: string },
  ): Promise<string | null> {
    const { takenByPullRequest } = this.deps
    return this.deps.git.renameBranch({
      projectPath,
      record,
      template: this.settings(projectPath).branchTemplate,
      slug: values.slug,
      ...(values.type === undefined ? {} : { type: values.type }),
      ...(values.issue === undefined ? {} : { issue: values.issue }),
      ...(takenByPullRequest
        ? { takenByPullRequest: (branch: string) => takenByPullRequest(projectPath, branch) }
        : {}),
    })
  }

  /**
   * Copies the project's local files, then runs its setup command, once per worktree at a time.
   * Never rejects: a failure is a state, with the stage and the end of the output.
   */
  prepare(
    projectPath: string,
    record: WorktreeRecord,
    onState: (state: PrepareState) => void,
  ): Promise<PrepareState> {
    const key = pathKey(record.path, this.deps.platform)
    const running = this.running.get(key)
    if (running) return running.done
    const abort = new AbortController()
    const done = this.run(projectPath, record, abort.signal, onState).finally(() => {
      if (this.running.get(key)?.abort === abort) this.running.delete(key)
    })
    this.running.set(key, { abort, done })
    return done
  }

  /**
   * Ends a running preparation, which then reports no state: whoever stopped it says what comes
   * next, such as going on without it.
   */
  stop(path: string): void {
    this.running.get(pathKey(path, this.deps.platform))?.abort.abort()
  }

  /** Stops any running preparation for `path` and waits for it to settle cleanly. */
  async stopAndWait(path: string): Promise<void> {
    const running = this.running.get(pathKey(path, this.deps.platform))
    if (!running) return
    running.abort.abort()
    await running.done.catch(() => undefined)
  }

  isPreparing(path: string): boolean {
    return this.running.has(pathKey(path, this.deps.platform))
  }

  /**
   * What the setup command wrote last time it ran in this worktree: what is kept of it, or what
   * it wrote after `from` when that is still kept.
   */
  setupLog(path: string, from?: number): SetupLog {
    const key = pathKey(path, this.deps.platform)
    const log = this.logs.get(key) ?? ''
    const end = this.written.get(key) ?? log.length
    const start = end - log.length
    if (from === undefined || from < start || from > end) return { log, start, end }
    return { log: log.slice(from - start), start: from, end }
  }

  inspect(projectPath: string, record: WorktreeRecord): Promise<WorktreeInspection> {
    return this.deps.git.inspect(projectPath, record)
  }

  /** 经真实 Git 元数据校验目标目录是否为有效 linked worktree 及其所属主仓。 */
  resolveLinkedWorktree(targetPath: string): Promise<LinkedWorktreeResolution> {
    return this.deps.git.resolveLinkedWorktree(targetPath)
  }

  async remove(
    projectPath: string,
    record: WorktreeRecord,
    options: RemoveWorktreeOptions,
  ): Promise<RemoveWorktreeResult> {
    if (record.externalWorktree === true) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    await this.stopAndWait(record.path)
    const result = await this.deps.git.remove(projectPath, record, options)
    if (!result.kept || result.kept.length === 0) {
      this.clearSetupLog(pathKey(record.path, this.deps.platform))
    }
    return result
  }

  /**
   * Adds another project repository to a running task-folder worktree on the same branch and
   * copies its local files without blocking on copy warnings.
   */
  async addRepository(
    projectRoot: string,
    sessionCwd: string,
    record: WorktreeRecord,
    repositoryPath: string,
    base?: string,
  ): Promise<WorktreeRepositoryRecord> {
    const added = await this.deps.git.addRepository({
      projectRoot,
      sessionCwd,
      record,
      repositoryPath,
      ...(base === undefined ? {} : { base }),
    })
    const { copy } = this.settings(projectRoot)
    try {
      const copied = await this.deps.git.copyLocalFiles(added.repo, added.path, copy)
      for (const { path, reason } of copied.skipped) {
        this.deps.log('info', `Worktree copy skipped ${path}: ${reason}`)
      }
    } catch (error) {
      this.deps.log('warn', `Worktree copy failed in ${added.path}: ${messageOf(error)}`)
    }
    return added
  }

  /**
   * 将项目 `.worktreeinclude` 与配置中指定的本地忽略文件复制到工作树；失败仅记录警告，不阻塞续聊。
   */
  async copyLocalFiles(projectPath: string, record: WorktreeRecord): Promise<void> {
    const { copy } = this.settings(projectPath)
    const pairs = this.copyTargets(projectPath, record)
    for (const pair of pairs) {
      try {
        await this.deps.git.copyLocalFiles(pair.source, pair.target, copy)
      } catch (error) {
        this.deps.log('warn', `Worktree copy failed in ${pair.target}: ${messageOf(error)}`)
      }
    }
  }

  /**
   * Makes the worktree again from its branch, with the project's local files copied in as at its
   * first start; the setup command is the user's to run again, since it may take long. Notes in the
   * record what it copied.
   */
  async recreate(projectPath: string, record: WorktreeRecord): Promise<void> {
    if (record.externalWorktree === true) {
      throw new HostError('restricted', t('session.externalWorktreeProtected'))
    }
    let options: RecreateWorktreeOptions | undefined
    if (record.repositories && record.repositories.length > 0 && this.deps.projectRepositories) {
      const discovered = await this.deps.projectRepositories(projectPath)
      if (discovered) {
        options = {
          projectRoot: discovered.projectRoot,
          projectRepositories: discovered.repositories,
        }
      }
    }
    const copies = await this.deps.git.recreate(projectPath, record, options)
    if (copies.length > 0) {
      const again = new Set(copies.map((copy) => copy.path))
      const kept = (record.agentCopies ?? []).filter((copy) => !again.has(copy.path))
      record.agentCopies = [...kept, ...copies]
    }
    await this.copyLocalFiles(projectPath, record)
  }

  prune(projectPath: string, record?: WorktreeRecord): Promise<void> {
    if (record?.externalWorktree === true) return Promise.resolve()
    return this.deps.git.prune(projectPath, record)
  }

  /** Drops the refs of removed commits whose time is over, one repository after another. */
  async sweepSaved(repositories: readonly string[]): Promise<void> {
    for (const repo of repositories) await this.deps.git.sweepSaved?.(repo).catch(() => {})
  }

  /** Verifies that every repository root in `record` retains valid `.git` worktree metadata. */
  isIntact(record: WorktreeRecord): Promise<boolean> {
    return this.deps.git.isIntact ? this.deps.git.isIntact(record) : Promise.resolve(true)
  }

  private async run(
    projectPath: string,
    record: WorktreeRecord,
    signal: AbortSignal,
    onState: (state: PrepareState) => void,
  ): Promise<PrepareState> {
    const key = pathKey(record.path, this.deps.platform)
    const settings = this.settings(projectPath)
    onState({ state: 'setup' })
    const fail = (failure: WorktreeFailure): PrepareState => {
      const state: PrepareState = { state: 'setup-failed', failure }
      onState(state)
      return state
    }
    const stopped = (): PrepareState => ({
      state: 'setup-failed',
      failure: { stage: 'setup', exitCode: null, message: t('worktree.setupStopped') },
    })
    const copyTargets = this.copyTargets(projectPath, record)
    try {
      for (const target of copyTargets) {
        if (signal.aborted) return stopped()
        const copy = await this.deps.git.copyLocalFiles(target.source, target.target, settings.copy)
        for (const { path, reason } of copy.skipped) {
          this.deps.log('info', `Worktree copy skipped ${path}: ${reason}`)
        }
      }
    } catch (error) {
      if (signal.aborted) return stopped()
      return fail({ stage: 'copy', exitCode: null, message: messageOf(error) })
    }
    if (signal.aborted) return stopped()
    if (settings.setup === null) {
      onState({ state: 'ready' })
      return { state: 'ready' }
    }
    this.clearSetupLog(key)
    this.logs.set(key, '')
    this.written.set(key, 0)
    this.trimSetupLogs()
    let env: NodeJS.ProcessEnv
    try {
      env = withLongPaths(await this.deps.env(), this.deps.platform)
    } catch (error) {
      if (signal.aborted) return stopped()
      return fail({ stage: 'setup', exitCode: null, message: messageOf(error) })
    }
    if (signal.aborted) return stopped()
    const isTaskFolder = Boolean(record.repositories && record.repositories.length > 0)
    const setupCwd = isTaskFolder ? record.path : (record.cwd ?? record.path)
    const repoPaths = isTaskFolder ? record.repositories!.map((entry) => entry.path) : [record.path]
    const minutes = settings.setupMinutes ?? DEFAULT_SETUP_MINUTES
    const run = await this.deps.git.runSetup(settings.setup, {
      cwd: setupCwd,
      projectPath,
      env,
      branch: record.branch,
      repositories: repoPaths,
      timeoutMs: minutes * 60_000,
      signal,
      onOutput: (chunk) => {
        const log = (this.logs.get(key) ?? '') + chunk
        this.logs.set(key, log.length > MAX_LOG ? log.slice(-MAX_LOG) : log)
        this.written.set(key, (this.written.get(key) ?? 0) + chunk.length)
      },
    })
    if (signal.aborted) {
      this.deps.log('info', `Worktree setup stopped in ${setupCwd}`)
      return stopped()
    }
    if (run.exitCode === 0 && !run.timedOut) {
      onState({ state: 'ready' })
      return { state: 'ready' }
    }
    const reason = run.timedOut ? 'timed out' : 'failed'
    this.deps.log('warn', `Worktree setup ${reason} in ${setupCwd} (${run.exitCode ?? '-'})`)
    return fail({
      stage: 'setup',
      exitCode: run.exitCode,
      message: lastLines(run.tail || this.setupLog(record.path).log),
      ...(run.timedOut ? { timedOut: true as const, minutes } : {}),
    })
  }

  private copyTargets(
    projectPath: string,
    record: WorktreeRecord,
  ): Array<{ source: string; target: string }> {
    if (record.repositories && record.repositories.length > 0) {
      return record.repositories.map((entry) => ({ source: entry.repo, target: entry.path }))
    }
    return [{ source: projectPath, target: record.cwd ?? record.path }]
  }

  private clearSetupLog(key: string): void {
    this.logs.delete(key)
    this.written.delete(key)
  }

  private trimSetupLogs(): void {
    if (this.logs.size <= MAX_SETUP_LOG_ENTRIES) return
    for (const key of this.logs.keys()) {
      if (this.logs.size <= MAX_SETUP_LOG_ENTRIES) break
      if (this.running.has(key)) continue
      this.clearSetupLog(key)
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
