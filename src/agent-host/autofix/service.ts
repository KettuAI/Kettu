import {
  AUTOFIX_FAILURES_MAX,
  AUTOFIX_FAILURES_MIN,
  AUTOFIX_MAX_FAILURES,
  isAutoFixActivePhase,
  isAutoFixEligible,
  sanitizeAutoFixSummary,
  type AutoFixWatch,
  type AutoFixToggleParams,
  type AutoFixRetryParams,
} from '@shared/autofix'
import type { PullRequest } from '@shared/git'
import { DEFAULT_STARTED_LIMITS } from '@shared/started-sessions'
import { HostError } from '../errors'
import type { Exec } from '../git/exec'
import type { GitServiceApi } from '../git/api'
import type { LogFn } from '../storage'
import type { ThreadStore } from '../threads/store'
import {
  cleanupAutoFixWorkspace,
  classifyPermanentHaltReason,
  commitAndPushAutoFix,
  prepareAutoFixWorkspace,
  type AutoFixWorktrees,
  type PreparedAutoFixWorkspace,
} from './git-ops'
import { buildTriggerDigest, latestReviewId, synthesizeAutoFixPrompt } from './prompt'

export interface AutoFixRunResult {
  ok: boolean
  sessionId: string | null
  error: string | null
}

export interface AutoFixServiceDeps {
  threads: ThreadStore | null
  git: () => GitServiceApi | null
  exec: Exec
  worktrees: AutoFixWorktrees | null
  hasActiveSiblingWrites?: (projectPath: string) => boolean
  runFixTurn: (params: {
    projectPath: string
    workPath: string
    prompt: string
    title: string
  }) => Promise<AutoFixRunResult>
  maxConcurrent?: number
  /** Returns consecutive failure threshold before halting; defaults to `AUTOFIX_MAX_FAILURES`. */
  maxFailures?: () => number
  now?: () => number
  log?: LogFn
  events: {
    changed: (watch: AutoFixWatch) => void
  }
}

export class AutoFixService {
  private readonly watches = new Map<string, AutoFixWatch>()
  private readonly inFlight = new Set<string>()
  private readonly deferred = new Map<string, PullRequest>()
  private readonly runningTasks = new Set<Promise<void>>()
  private readonly maxConcurrent: number
  private readonly now: () => number
  private disposed = false

  constructor(private readonly deps: AutoFixServiceDeps) {
    this.maxConcurrent = deps.maxConcurrent ?? DEFAULT_STARTED_LIMITS.working
    this.now = deps.now ?? Date.now
  }

  async load(): Promise<void> {
    if (!this.deps.threads || this.disposed) return
    const loaded = await this.deps.threads.autofix('all', undefined)
    for (const row of loaded) {
      const normalized: AutoFixWatch =
        row.phase === 'fixing'
          ? {
              ...row,
              phase: 'watching',
              lastTriggerDigest: null,
              summary: sanitizeAutoFixSummary('Resumed watch after restart'),
              updatedAt: this.now(),
            }
          : row
      this.watches.set(normalized.prUrl, normalized)
      if (row.phase === 'fixing') {
        await this.persist(normalized)
      }
    }
    this.syncGitWatches()
  }

  snapshot(projectPath?: string): AutoFixWatch[] {
    const items = [...this.watches.values()].filter(
      (watch) => !projectPath || watch.projectPath === projectPath,
    )
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(prUrl: string): AutoFixWatch | null {
    return this.watches.get(prUrl) ?? null
  }

  hasActiveWatch(prUrl: string): boolean {
    const existing = this.watches.get(prUrl)
    return existing != null && existing.phase !== 'idle'
  }

  async toggle(params: AutoFixToggleParams): Promise<AutoFixWatch> {
    const { projectPath, pr, enabled } = params
    const existing = this.watches.get(pr.url)
    const wantEnable = enabled ?? !isAutoFixActivePhase(existing?.phase)

    if (!wantEnable) {
      this.deferred.delete(pr.url)
      this.deps.git()?.unwatchAutoFixPullRequest(pr.url)
      const next: AutoFixWatch = {
        prUrl: pr.url,
        projectPath: existing?.projectPath ?? projectPath,
        owner: pr.owner,
        repo: pr.repo,
        number: pr.number,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'idle',
        lastHeadSha: pr.headOid ?? existing?.lastHeadSha ?? null,
        lastReviewId: existing?.lastReviewId ?? null,
        lastTriggerDigest: null,
        pushedSha: existing?.pushedSha ?? null,
        failCount: 0,
        attemptCount: existing?.attemptCount ?? 0,
        haltReason: null,
        summary: null,
        sessionId: existing?.sessionId ?? null,
        worktreeIsolated: existing?.worktreeIsolated ?? false,
        updatedAt: this.now(),
      }
      await this.saveAndNotify(next)
      return next
    }

    if (!isAutoFixEligible(pr)) {
      throw new HostError(
        'invalid_params',
        `Pull request #${pr.number} (${pr.state}) is not eligible for AutoFix`,
      )
    }

    const next: AutoFixWatch = {
      prUrl: pr.url,
      projectPath,
      owner: pr.owner,
      repo: pr.repo,
      number: pr.number,
      headBranch: pr.head,
      baseBranch: pr.base,
      phase: 'watching',
      lastHeadSha: pr.headOid ?? existing?.lastHeadSha ?? null,
      lastReviewId: existing?.lastReviewId ?? null,
      lastTriggerDigest: existing?.lastTriggerDigest ?? null,
      pushedSha: existing?.pushedSha ?? null,
      failCount: 0,
      attemptCount: existing?.attemptCount ?? 0,
      haltReason: null,
      summary: sanitizeAutoFixSummary('Watching PR checks and review'),
      sessionId: existing?.sessionId ?? null,
      worktreeIsolated: false,
      updatedAt: this.now(),
    }

    await this.saveAndNotify(next)
    this.deps.git()?.watchAutoFixPullRequest(pr.url, projectPath)
    this.trackBackground(this.evaluate(pr))
    return next
  }

  async retry({ prUrl }: AutoFixRetryParams): Promise<AutoFixWatch> {
    const existing = this.watches.get(prUrl)
    if (!existing) {
      throw new HostError('not_found', `AutoFix watch not found for ${prUrl}`)
    }
    const next: AutoFixWatch = {
      ...existing,
      phase: 'watching',
      failCount: 0,
      haltReason: null,
      lastTriggerDigest: null,
      summary: sanitizeAutoFixSummary('Retrying AutoFix watch'),
      updatedAt: this.now(),
    }
    await this.saveAndNotify(next)
    const git = this.deps.git()
    git?.watchAutoFixPullRequest(prUrl, next.projectPath)
    if (git) {
      this.trackBackground(git.pullRequest(prUrl).then((pr) => this.evaluate(pr)))
    }
    return next
  }

  async evaluate(pr: PullRequest): Promise<void> {
    if (this.disposed) return
    const existing = this.watches.get(pr.url)
    if (!existing || existing.phase === 'idle') return

    // Non-open PRs (draft / closed / merged) are cleared out of watching immediately.
    if (pr.state !== 'open') {
      this.deferred.delete(pr.url)
      this.deps.git()?.unwatchAutoFixPullRequest(pr.url)
      await this.saveAndNotify({
        ...existing,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'idle',
        haltReason: null,
        summary: null,
        updatedAt: this.now(),
      })
      return
    }

    if (existing.phase === 'halted') return

    if (pr.mergeable === 'conflicting') {
      await this.saveAndNotify({
        ...existing,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'halted',
        haltReason: 'Merge conflict on PR branch',
        summary: 'Halted: merge conflict',
        updatedAt: this.now(),
      })
      return
    }

    const needsFix = pr.checks.state === 'failing' || pr.review === 'changes_requested'
    if (!needsFix) {
      if (existing.phase === 'pushed' && pr.checks.state === 'passing') {
        await this.saveAndNotify({
          ...existing,
          headBranch: pr.head,
          baseBranch: pr.base,
          phase: 'watching',
          failCount: 0,
          summary: sanitizeAutoFixSummary('Checks passed after AutoFix push'),
          updatedAt: this.now(),
        })
      }
      return
    }

    if (this.inFlight.has(pr.url) || this.inFlight.size >= this.maxConcurrent) {
      this.deferred.set(pr.url, pr)
      return
    }

    await this.runSingleFix(existing, pr)
  }

  async waitIdle(): Promise<void> {
    while (this.runningTasks.size > 0) {
      await Promise.allSettled([...this.runningTasks])
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.deferred.clear()
    await this.waitIdle()
  }

  private trackBackground(promise: Promise<unknown>): void {
    const done = promise.then(
      () => undefined,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.deps.log?.('warn', `AutoFix background evaluation failed: ${message}`)
      },
    )
    this.runningTasks.add(done)
    void done.finally(() => this.runningTasks.delete(done))
  }

  private syncGitWatches(): void {
    const git = this.deps.git()
    if (!git) return
    const active = [...this.watches.values()]
      .filter((watch) => watch.phase !== 'idle')
      .map((watch) => ({ url: watch.prUrl, projectPath: watch.projectPath }))
    git.setAutoFixWatches(active)
  }

  private async runSingleFix(initialWatch: AutoFixWatch, pr: PullRequest): Promise<void> {
    const git = this.deps.git()
    if (!git) return
    this.inFlight.add(pr.url)
    let workspace: PreparedAutoFixWorkspace | null = null

    try {
      const context = await git.fetchAutoFixContext(initialWatch.projectPath, pr)
      if (this.disposed) return
      const current = this.watches.get(pr.url)
      if (!current || current.phase === 'idle' || current.phase === 'halted') return

      const headSha = context.headOid ?? pr.headOid ?? current.lastHeadSha
      const digest = buildTriggerDigest(pr, context)
      const hasActionableContext =
        context.failedCheckLogs.length > 0 ||
        pr.checks.state === 'failing' ||
        pr.review === 'changes_requested' ||
        context.reviewThreads.length > 0
      if (!hasActionableContext) return

      if (current.attemptCount > 0 && current.lastTriggerDigest === digest) {
        return
      }

      workspace = await prepareAutoFixWorkspace({
        exec: this.deps.exec,
        worktrees: this.deps.worktrees,
        projectPath: current.projectPath,
        prNumber: pr.number,
        headBranch: pr.head,
        baseBranch: pr.base,
        hasActiveSiblingWrites: this.deps.hasActiveSiblingWrites?.(current.projectPath) ?? false,
      })

      if (this.disposed) return
      const fixingWatch: AutoFixWatch = {
        ...current,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'fixing',
        lastHeadSha: headSha,
        lastReviewId: latestReviewId(context, pr),
        lastTriggerDigest: digest,
        attemptCount: current.attemptCount + 1,
        worktreeIsolated: workspace.isolated,
        haltReason: null,
        summary: sanitizeAutoFixSummary(
          workspace.isolated
            ? `Fixing PR #${pr.number} in isolated worktree...`
            : `Fixing PR #${pr.number}...`,
        ),
        updatedAt: this.now(),
      }
      await this.saveAndNotify(fixingWatch)

      const prompt = synthesizeAutoFixPrompt(pr, context, {
        worktreePath: workspace.workPath,
        headBranch: pr.head,
        baseBranch: pr.base,
        isolated: workspace.isolated,
      })

      const turnResult = await this.deps.runFixTurn({
        projectPath: current.projectPath,
        workPath: workspace.workPath,
        prompt,
        title: `AutoFix #${pr.number}: ${pr.title}`,
      })

      if (this.disposed) return
      const latest = this.watches.get(pr.url)
      if (!latest || latest.phase === 'idle') return

      if (!turnResult.ok) {
        throw new Error(turnResult.error ?? 'AutoFix agent turn failed')
      }

      const pushResult = await commitAndPushAutoFix({
        exec: this.deps.exec,
        workspace,
        prNumber: pr.number,
      })
      if (!pushResult.pushed || !pushResult.sha) {
        throw new Error('Agent turn finished without any committable changes')
      }

      await this.saveAndNotify({
        ...latest,
        phase: 'pushed',
        pushedSha: pushResult.sha,
        lastHeadSha: pushResult.sha,
        failCount: 0,
        haltReason: null,
        sessionId: turnResult.sessionId ?? latest.sessionId,
        worktreeIsolated: workspace.isolated,
        summary: sanitizeAutoFixSummary(`Pushed ${pushResult.sha.slice(0, 7)} to ${pr.head}`),
        updatedAt: this.now(),
      })
    } catch (error) {
      if (this.disposed) return
      const latest = this.watches.get(pr.url)
      if (!latest || latest.phase === 'idle') return
      const message = error instanceof Error ? error.message : String(error)
      const nextFailCount = latest.failCount + 1
      const maxFailures = this.currentMaxFailures()
      const permanentReason = classifyPermanentHaltReason(message)
      const halted = permanentReason !== null || nextFailCount >= maxFailures

      await this.saveAndNotify({
        ...latest,
        phase: halted ? 'halted' : 'watching',
        failCount: nextFailCount,
        // Clear trigger digest on transient failure so subsequent retries can proceed up to the circuit breaker.
        lastTriggerDigest: halted ? latest.lastTriggerDigest : null,
        haltReason: halted ? (permanentReason ?? message) : null,
        summary: sanitizeAutoFixSummary(
          halted
            ? `Halted: ${permanentReason ?? message}`
            : `Retry queued (${nextFailCount}/${maxFailures}): ${message}`,
        ),
        updatedAt: this.now(),
      })
    } finally {
      await cleanupAutoFixWorkspace(this.deps.worktrees, workspace)
      this.inFlight.delete(pr.url)
      this.drainDeferred()
    }
  }

  private currentMaxFailures(): number {
    const raw = this.deps.maxFailures?.() ?? AUTOFIX_MAX_FAILURES
    return Number.isInteger(raw) && raw >= AUTOFIX_FAILURES_MIN && raw <= AUTOFIX_FAILURES_MAX
      ? raw
      : AUTOFIX_MAX_FAILURES
  }

  private drainDeferred(): void {
    if (this.disposed || this.deferred.size === 0 || this.inFlight.size >= this.maxConcurrent) {
      return
    }
    const nextEntry = this.deferred.entries().next().value
    if (!nextEntry) return
    const [url, pr] = nextEntry
    this.deferred.delete(url)
    this.trackBackground(this.evaluate(pr))
  }

  private async saveAndNotify(watch: AutoFixWatch): Promise<void> {
    this.watches.set(watch.prUrl, watch)
    await this.persist(watch)
    this.deps.events.changed(watch)
  }

  private async persist(watch: AutoFixWatch): Promise<void> {
    if (!this.deps.threads) return
    await this.deps.threads.autofix('put', { watch })
  }
}
