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
import type { Platform } from '@shared/platform'
import { HostError } from '../errors'
import type { Exec } from '../git/exec'
import type { GitServiceApi } from '../git/api'
import { pathKey } from '../paths'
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
import { buildFeedbackDigest, buildTriggerDigest, synthesizeAutoFixPrompt } from './prompt'

const IDLE_RETENTION_MS = 24 * 60 * 60_000
const SHUTDOWN_DRAIN_MS = 3_000
// Room for the path of a worktree after what happened.
const KEPT_SUMMARY_CHARS = 1_000
const DEFAULT_AUTOFIX_MAX_CONCURRENT = 3

function prStableTriggerKey(pr: PullRequest): string {
  const failedRuns = pr.checks.runs
    .filter((run) => run.outcome === 'failed')
    .map((run) => `${run.name}:${run.url ?? ''}`)
    .join(',')
  return [
    pr.url,
    pr.state,
    pr.crossRepository ? '1' : '0',
    pr.mergeable ?? '',
    pr.head,
    pr.base,
    pr.headOid ?? '',
    pr.checks.state,
    String(pr.checks.passed),
    String(pr.checks.failed),
    String(pr.checks.pending),
    failedRuns,
    pr.review ?? '',
  ].join('\0')
}

function prSnapshotKey(pr: PullRequest): string {
  return `${prStableTriggerKey(pr)}\0${pr.updatedAt}`
}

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
    signal?: AbortSignal
  }) => Promise<AutoFixRunResult>
  maxConcurrent?: number
  /** Returns consecutive failure threshold before halting; defaults to `AUTOFIX_MAX_FAILURES`. */
  maxFailures?: () => number
  platform?: Platform
  now?: () => number
  log?: LogFn
  events: {
    changed: (watch: AutoFixWatch) => void
  }
}

export class AutoFixService {
  private readonly watches = new Map<string, AutoFixWatch>()
  private readonly inFlight = new Set<string>()
  private readonly deferred = new Map<string, { pr: PullRequest; key: string }>()
  private readonly runningTasks = new Set<Promise<void>>()
  private readonly epochs = new Map<string, number>()
  private readonly activeAborts = new Map<string, AbortController>()
  private readonly evaluatingUrls = new Set<string>()
  private readonly activeSnapshotKey = new Map<string, string>()
  private readonly queuedEvaluates = new Map<string, { pr: PullRequest; key: string }>()
  private readonly maxConcurrent: number
  private readonly platform: Platform
  private readonly now: () => number
  private disposed = false
  private loaded = false
  private loadPromise: Promise<void> | null = null

  constructor(private readonly deps: AutoFixServiceDeps) {
    this.maxConcurrent = deps.maxConcurrent ?? DEFAULT_AUTOFIX_MAX_CONCURRENT
    this.platform = deps.platform ?? process.platform
    this.now = deps.now ?? Date.now
  }

  load(): Promise<void> {
    if (this.loaded || !this.deps.threads || this.disposed) return Promise.resolve()
    if (this.loadPromise) return this.loadPromise
    const running = this.loadInternal().finally(() => {
      if (this.loadPromise === running) this.loadPromise = null
    })
    this.loadPromise = running
    return running
  }

  private async loadInternal(): Promise<void> {
    if (this.loaded || !this.deps.threads || this.disposed) return
    const loaded = await this.deps.threads.autofix('all', undefined)
    if (this.disposed) return
    const now = this.now()
    for (const row of loaded) {
      if (row.phase === 'idle' && now - row.updatedAt > IDLE_RETENTION_MS) {
        await this.deps.threads.autofix('remove', { prUrl: row.prUrl })
        continue
      }
      const normalized: AutoFixWatch =
        row.phase === 'fixing'
          ? {
              ...row,
              phase: 'watching',
              lastTriggerDigest: null,
              summary: sanitizeAutoFixSummary('Resumed watch after restart'),
              updatedAt: now,
            }
          : row
      this.watches.set(normalized.prUrl, normalized)
      if (row.phase === 'fixing') {
        await this.persist(normalized)
      }
    }
    this.loaded = true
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
      this.bumpEpoch(pr.url)
      this.activeAborts.get(pr.url)?.abort()
      this.deferred.delete(pr.url)
      this.queuedEvaluates.delete(pr.url)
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

    const startEpoch = this.bumpEpoch(pr.url)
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
      lastTriggerDigest: null,
      pushedSha: null,
      failCount: 0,
      attemptCount: existing?.attemptCount ?? 0,
      haltReason: null,
      summary: sanitizeAutoFixSummary('Watching PR checks and review'),
      sessionId: existing?.sessionId ?? null,
      worktreeIsolated: false,
      updatedAt: this.now(),
    }

    await this.saveAndNotify(next)
    if (this.disposed || this.epochOf(pr.url) !== startEpoch) {
      return this.watches.get(pr.url) ?? next
    }
    this.deps.git()?.watchAutoFixPullRequest(pr.url, projectPath)
    this.trackBackground(this.evaluate(pr))
    return next
  }

  async retry({ prUrl }: AutoFixRetryParams): Promise<AutoFixWatch> {
    const existing = this.watches.get(prUrl)
    if (!existing) {
      throw new HostError('not_found', `AutoFix watch not found for ${prUrl}`)
    }
    if (existing.phase === 'idle') {
      throw new HostError(
        'invalid_params',
        'AutoFix is disabled for this pull request; enable it before retrying',
      )
    }
    if (this.inFlight.has(prUrl)) {
      throw new HostError('conflict', 'AutoFix run is already in progress for this pull request')
    }
    const startEpoch = this.bumpEpoch(prUrl)
    const next: AutoFixWatch = {
      ...existing,
      phase: 'watching',
      failCount: 0,
      haltReason: null,
      lastTriggerDigest: null,
      lastReviewId: null,
      pushedSha: null,
      summary: sanitizeAutoFixSummary('Retrying AutoFix watch'),
      updatedAt: this.now(),
    }
    await this.saveAndNotify(next)
    if (this.disposed || this.epochOf(prUrl) !== startEpoch) {
      return this.watches.get(prUrl) ?? next
    }
    const git = this.deps.git()
    git?.watchAutoFixPullRequest(prUrl, next.projectPath)
    if (git) {
      this.trackBackground(git.pullRequest(prUrl, true).then((pr) => this.evaluate(pr)))
    }
    return next
  }

  /** Queues PR evaluation in background so fire-and-forget callers stay tracked until shutdown drains. */
  enqueueEvaluate(pr: PullRequest): void {
    if (this.disposed) return
    this.trackBackground(this.evaluate(pr))
  }

  /** Stops and removes AutoFix watches associated with a removed project or its worktree folders. */
  async removeProject(projectPath: string, extraFolders: readonly string[] = []): Promise<void> {
    const keys = new Set([
      pathKey(projectPath, this.platform),
      ...extraFolders.map((folder) => pathKey(folder, this.platform)),
    ])
    for (const watch of [...this.watches.values()]) {
      if (!keys.has(pathKey(watch.projectPath, this.platform))) continue
      this.bumpEpoch(watch.prUrl)
      this.activeAborts.get(watch.prUrl)?.abort()
      this.deferred.delete(watch.prUrl)
      this.queuedEvaluates.delete(watch.prUrl)
      this.deps.git()?.unwatchAutoFixPullRequest(watch.prUrl)
      this.watches.delete(watch.prUrl)
      if (this.deps.threads) {
        await this.deps.threads.autofix('remove', { prUrl: watch.prUrl })
      }
      this.deps.events.changed({
        ...watch,
        phase: 'idle',
        haltReason: null,
        summary: null,
        updatedAt: this.now(),
      })
    }
  }

  async evaluate(pr: PullRequest): Promise<void> {
    if (this.disposed) return
    const task = this.executeEvaluate(pr)
    this.runningTasks.add(task)
    try {
      await task
    } finally {
      this.runningTasks.delete(task)
    }
  }

  private async executeEvaluate(pr: PullRequest): Promise<void> {
    if (this.disposed) return
    const existing = this.watches.get(pr.url)
    if (!existing || existing.phase === 'idle') return

    // Abort in-flight work immediately when PR stops being open, rather than queuing behind it.
    if (pr.state !== 'open') {
      this.bumpEpoch(pr.url)
      this.activeAborts.get(pr.url)?.abort()
      this.deferred.delete(pr.url)
      this.queuedEvaluates.delete(pr.url)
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

    const key = prSnapshotKey(pr)
    if (this.evaluatingUrls.has(pr.url)) {
      if (this.activeSnapshotKey.get(pr.url) === key) return
      if (this.queuedEvaluates.get(pr.url)?.key === key) return
      this.queuedEvaluates.set(pr.url, { pr, key })
      return
    }

    this.evaluatingUrls.add(pr.url)
    this.activeSnapshotKey.set(pr.url, key)
    try {
      await this.evaluateOnce(pr, key)
      while (!this.disposed && this.queuedEvaluates.has(pr.url)) {
        const queued = this.queuedEvaluates.get(pr.url)!
        this.queuedEvaluates.delete(pr.url)
        this.activeSnapshotKey.set(pr.url, queued.key)
        await this.evaluateOnce(queued.pr, queued.key)
      }
    } finally {
      this.evaluatingUrls.delete(pr.url)
      this.activeSnapshotKey.delete(pr.url)
    }
  }

  private async evaluateOnce(pr: PullRequest, key: string): Promise<void> {
    if (this.disposed) return
    const existing = this.watches.get(pr.url)
    if (!existing || existing.phase === 'idle') return

    if (pr.state !== 'open') {
      this.bumpEpoch(pr.url)
      this.activeAborts.get(pr.url)?.abort()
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

    if (existing.phase === 'halted') {
      this.deferred.delete(pr.url)
      return
    }

    if (pr.crossRepository === true) {
      this.deferred.delete(pr.url)
      this.queuedEvaluates.delete(pr.url)
      this.deps.git()?.unwatchAutoFixPullRequest(pr.url)
      await this.saveAndNotify({
        ...existing,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'halted',
        haltReason: 'Cross-repository (fork) pull requests are not supported by AutoFix',
        summary: sanitizeAutoFixSummary('Halted: fork pull request'),
        updatedAt: this.now(),
      })
      return
    }

    if (pr.mergeable === 'conflicting') {
      this.deferred.delete(pr.url)
      this.deps.git()?.unwatchAutoFixPullRequest(pr.url)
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
      this.deferred.delete(pr.url)
      if (
        existing.phase === 'pushed' &&
        pr.checks.state === 'passing' &&
        (!existing.pushedSha || !pr.headOid || pr.headOid === existing.pushedSha)
      ) {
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
      if (this.deferred.get(pr.url)?.key !== key) {
        this.deferred.set(pr.url, { pr, key })
      }
      return
    }

    await this.runSingleFix(existing, pr, key)
  }

  async waitIdle(): Promise<void> {
    while (this.runningTasks.size > 0) {
      await Promise.allSettled([...this.runningTasks])
    }
  }

  /** Marks the service stopping and cancels active fix turns immediately before host shutdown tears down sessions. */
  beginShutdown(): void {
    this.disposed = true
    this.deferred.clear()
    this.queuedEvaluates.clear()
    for (const controller of this.activeAborts.values()) {
      controller.abort()
    }
  }

  async dispose(): Promise<void> {
    this.beginShutdown()
    let timer: ReturnType<typeof setTimeout> | null = null
    await Promise.race([
      this.waitIdle(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SHUTDOWN_DRAIN_MS)
        timer.unref?.()
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  private epochOf(prUrl: string): number {
    return this.epochs.get(prUrl) ?? 0
  }

  private bumpEpoch(prUrl: string): number {
    const next = this.epochOf(prUrl) + 1
    this.epochs.set(prUrl, next)
    this.activeSnapshotKey.delete(prUrl)
    return next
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
      .filter(
        (watch) =>
          watch.phase === 'watching' || watch.phase === 'fixing' || watch.phase === 'pushed',
      )
      .map((watch) => ({ url: watch.prUrl, projectPath: watch.projectPath }))
    git.setAutoFixWatches(active)
  }

  private async runSingleFix(
    initialWatch: AutoFixWatch,
    pr: PullRequest,
    startKey: string,
  ): Promise<void> {
    const git = this.deps.git()
    if (!git) return
    const startEpoch = this.epochOf(pr.url)
    const preRunHeadSha = pr.headOid ?? initialWatch.lastHeadSha
    const startStableKey = prStableTriggerKey(pr)
    const abortController = new AbortController()
    this.activeAborts.set(pr.url, abortController)
    this.inFlight.add(pr.url)
    let workspace: PreparedAutoFixWorkspace | null = null

    const dropStaleQueued = (pushedSha: string | null): void => {
      const isStalePr = (candidate: { pr: PullRequest; key: string }): boolean => {
        if (candidate.key === startKey) return true
        if (
          pushedSha === null &&
          preRunHeadSha !== null &&
          candidate.pr.state === 'open' &&
          candidate.pr.mergeable !== 'conflicting' &&
          candidate.pr.crossRepository !== true &&
          candidate.pr.headOid === preRunHeadSha &&
          prStableTriggerKey(candidate.pr) === startStableKey
        ) {
          return true
        }
        if (
          pushedSha !== null &&
          preRunHeadSha !== null &&
          candidate.pr.state === 'open' &&
          candidate.pr.mergeable !== 'conflicting' &&
          candidate.pr.crossRepository !== true &&
          candidate.pr.headOid === preRunHeadSha
        ) {
          return true
        }
        return false
      }
      const queued = this.queuedEvaluates.get(pr.url)
      if (queued && isStalePr(queued)) this.queuedEvaluates.delete(pr.url)
      const deferred = this.deferred.get(pr.url)
      if (deferred && isStalePr(deferred)) this.deferred.delete(pr.url)
    }

    const isStaleRun = (allowHalted = false): AutoFixWatch | null => {
      if (this.disposed || abortController.signal.aborted) return null
      if (this.epochOf(pr.url) !== startEpoch) return null
      const latest = this.watches.get(pr.url)
      if (!latest || latest.phase === 'idle') return null
      if (!allowHalted && latest.phase === 'halted') return null
      return latest
    }

    try {
      const context = await git.fetchAutoFixContext(initialWatch.projectPath, pr)
      const current = isStaleRun()
      if (!current) return

      if (pr.crossRepository === true || context.isCrossRepository === true) {
        throw new Error('Cross-repository (fork) pull requests are not supported by AutoFix')
      }
      if (context.reviewContextLoaded === false) {
        if (pr.crossRepository === undefined) {
          throw new Error('Could not verify PR fork status (GitHub GraphQL unavailable)')
        }
        if (pr.review === 'changes_requested') {
          throw new Error('Could not load PR review feedback (GitHub GraphQL unavailable)')
        }
      }

      const headSha = context.headOid ?? pr.headOid ?? current.lastHeadSha
      const digest = buildTriggerDigest(pr, context)
      const feedbackDigest = buildFeedbackDigest(pr.review, context)
      const hasFailingChecks = pr.checks.state === 'failing' || context.failedCheckLogs.length > 0
      const hasActionableContext =
        hasFailingChecks || pr.review === 'changes_requested' || context.reviewThreads.length > 0
      if (!hasActionableContext) return

      // Pushing a commit on GitHub does not automatically clear CHANGES_REQUESTED; wait for
      // a new failure, external commit, or fresh review/thread feedback instead of looping.
      if (
        !hasFailingChecks &&
        pr.review === 'changes_requested' &&
        current.pushedSha !== null &&
        headSha === current.pushedSha &&
        current.lastReviewId === feedbackDigest
      ) {
        if (current.phase === 'pushed' && pr.checks.state === 'passing') {
          await this.saveAndNotify({
            ...current,
            headBranch: pr.head,
            baseBranch: pr.base,
            phase: 'watching',
            failCount: 0,
            summary: sanitizeAutoFixSummary('Checks passed; waiting for reviewer feedback'),
            updatedAt: this.now(),
          })
        }
        return
      }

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
        platform: this.platform,
      })

      const preFix = isStaleRun()
      if (!preFix) return

      const fixingWatch: AutoFixWatch = {
        ...preFix,
        headBranch: pr.head,
        baseBranch: pr.base,
        phase: 'fixing',
        lastHeadSha: headSha,
        lastReviewId: feedbackDigest,
        lastTriggerDigest: digest,
        attemptCount: preFix.attemptCount + 1,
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
        projectPath: preFix.projectPath,
        workPath: workspace.workPath,
        prompt,
        title: `AutoFix #${pr.number}: ${pr.title}`,
        signal: abortController.signal,
      })

      const postTurn = isStaleRun()
      if (!postTurn) return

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

      const postPush = isStaleRun()
      if (!postPush) return

      await this.saveAndNotify({
        ...postPush,
        phase: 'pushed',
        pushedSha: pushResult.sha,
        lastHeadSha: pushResult.sha,
        lastReviewId: feedbackDigest,
        failCount: 0,
        haltReason: null,
        sessionId: turnResult.sessionId ?? postPush.sessionId,
        worktreeIsolated: workspace.isolated,
        summary: sanitizeAutoFixSummary(`Pushed ${pushResult.sha.slice(0, 7)} to ${pr.head}`),
        updatedAt: this.now(),
      })
      if (!isStaleRun()) return
      dropStaleQueued(pushResult.sha)
      // Reset any slow poll timer so CI status refreshes promptly after pushing a fix commit.
      git.watchAutoFixPullRequest(pr.url, postPush.projectPath, { resetDelay: true })
    } catch (error) {
      const latest = isStaleRun()
      if (!latest) return
      dropStaleQueued(null)
      const message = error instanceof Error ? error.message : String(error)
      const nextFailCount = latest.failCount + 1
      const maxFailures = this.currentMaxFailures()
      const permanentReason = classifyPermanentHaltReason(message)
      const halted = permanentReason !== null || nextFailCount >= maxFailures

      if (halted) {
        this.deps.git()?.unwatchAutoFixPullRequest(pr.url)
      }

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
      // The next answer starts the retry, which must not wait as long as a quiet pull request's.
      if (!halted && isStaleRun()) git.watchAutoFixPullRequest(pr.url, latest.projectPath)
    } finally {
      this.activeAborts.delete(pr.url)
      const left = await cleanupAutoFixWorkspace(this.deps.worktrees, workspace)
      if (left) await this.tellKept(pr.url, left)
      this.inFlight.delete(pr.url)
      this.drainDeferred()
    }
  }

  /** Says where the work of an attempt stays, since its worktree still holds some. */
  private async tellKept(url: string, folder: string): Promise<void> {
    this.deps.log?.('info', `AutoFix kept unfinished work in ${folder}`)
    const watch = this.watches.get(url)
    if (!watch || this.disposed) return
    const summary = `${watch.summary ?? ''} Unfinished work is kept in ${folder}`
    await this.saveAndNotify({
      ...watch,
      summary: sanitizeAutoFixSummary(summary, KEPT_SUMMARY_CHARS),
      updatedAt: this.now(),
    })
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
    for (const [url, entry] of [...this.deferred.entries()]) {
      if (this.inFlight.size >= this.maxConcurrent) break
      if (this.inFlight.has(url)) continue
      this.deferred.delete(url)
      this.trackBackground(this.evaluate(entry.pr))
    }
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
