import { describe, expect, it, vi } from 'vitest'
import type { AutoFixContext, AutoFixWatch } from '@shared/autofix'
import type { PullRequest } from '@shared/git'
import type { Exec, ExecResult } from '../git/exec'
import type { GitServiceApi } from '../git/api'
import { assertSafePushTarget, buildNonForcePushArgs, type AutoFixWorktrees } from './git-ops'
import { buildTriggerDigest, synthesizeAutoFixPrompt } from './prompt'
import { AutoFixService } from './service'

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: 'https://github.com/acme/kettu/pull/42',
    owner: 'acme',
    repo: 'kettu',
    number: 42,
    title: 'Fix flaky tests',
    state: 'open',
    head: 'fix/42-flaky',
    base: 'main',
    headOid: 'head-sha-1',
    checks: {
      state: 'failing',
      passed: 1,
      failed: 1,
      pending: 0,
      runs: [
        {
          name: 'unit',
          outcome: 'failed',
          url: 'https://github.com/acme/kettu/actions/runs/9001',
          startedAt: null,
          completedAt: null,
        },
      ],
    },
    review: null,
    mergeable: 'clean',
    updatedAt: 100,
    author: { login: 'octocat', name: 'Octocat', bot: false },
    createdAt: 50,
    mergedAt: null,
    closedAt: null,
    additions: 10,
    deletions: 4,
    changedFiles: 2,
    ...overrides,
  }
}

function makeContext(pr: PullRequest, overrides: Partial<AutoFixContext> = {}): AutoFixContext {
  return {
    prUrl: pr.url,
    headOid: pr.headOid ?? 'head-sha-1',
    latestReviews: [],
    reviewThreads: [],
    issueComments: [],
    failedCheckLogs: [
      {
        name: 'unit',
        url: pr.checks.runs[0]?.url ?? null,
        runId: '9001',
        kind: 'test',
        summary: 'FAIL src/a.test.ts',
        logExcerpt: 'AssertionError: expected 1 to be 2',
      },
    ],
    collectedAt: 1000,
    ...overrides,
  }
}

function okExec(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function createFakeExec(
  options: {
    dirtyMain?: boolean
    mainBranch?: string
    dirtyAfterTurn?: boolean
    headAfterCommit?: string
    pushError?: string
  } = {},
): { exec: Exec; commands: (readonly string[])[]; markEdited: (cwd: string) => void } {
  const commands: (readonly string[])[] = []
  const dirtyPaths = new Set<string>(options.dirtyMain ? ['/repo'] : [])
  const committedPaths = new Set<string>()
  let seq = 0

  const markEdited = (cwd: string): void => {
    dirtyPaths.add(cwd)
  }

  const exec: Exec = async (_cmd, args, opts) => {
    commands.push(args)
    const cwd = opts?.cwd ?? '/repo'
    const key = args.slice(0, 3).join(' ')
    if (args[0] === 'fetch' || args[0] === 'merge') return okExec('')
    if (args[0] === 'rev-parse') {
      if (args.includes('HEAD') && committedPaths.has(cwd)) {
        return okExec(options.headAfterCommit ?? `new-pushed-sha-${seq}`)
      }
      return okExec('head-sha-1')
    }
    if (key === 'status --porcelain=v1 -z') {
      return okExec(dirtyPaths.has(cwd) ? ' M changed.ts\0' : '')
    }
    if (args[0] === 'branch' && args[1] === '--show-current') {
      return okExec(options.mainBranch ?? 'fix/42-flaky')
    }
    if (args[0] === 'add') return okExec('')
    if (args[0] === 'commit') {
      seq += 1
      dirtyPaths.delete(cwd)
      committedPaths.add(cwd)
      return okExec(`[branch ${options.headAfterCommit ?? `new-pushed-sha-${seq}`}] fix`)
    }
    if (args[0] === 'push') {
      if (options.pushError) {
        return {
          code: 1,
          stdout: '',
          stderr: options.pushError,
          failure: null,
          message: options.pushError,
        }
      }
      return okExec('')
    }
    return okExec('')
  }

  return { exec, commands, markEdited }
}

function makeFakeGit(
  contextFactory: (pr: PullRequest) => Promise<AutoFixContext> | AutoFixContext,
) {
  const watched = new Map<string, string>()
  return {
    watched,
    git: {
      fetchAutoFixContext: async (_projectPath: string, pr: PullRequest) => contextFactory(pr),
      watchAutoFixPullRequest: (url: string, projectPath: string) => {
        watched.set(url, projectPath)
      },
      unwatchAutoFixPullRequest: (url: string) => {
        watched.delete(url)
      },
      setAutoFixWatches: (items: ReadonlyArray<{ url: string; projectPath: string }>) => {
        watched.clear()
        for (const item of items) watched.set(item.url, item.projectPath)
      },
      pullRequest: async () => makePr(),
    } as unknown as GitServiceApi,
  }
}

function makeWorktrees() {
  const created: string[] = []
  const removed: string[] = []
  let idx = 0
  const worktrees: AutoFixWorktrees = {
    create: async (_projectPath, req) => {
      idx += 1
      created.push(req.base)
      return {
        path: `/tmp/wt-autofix-${idx}`,
        branch: `autofix/pr-${idx}`,
        base: req.base,
        baseOid: 'head-sha-1',
      }
    },
    inspect: async () => ({
      exists: true,
      branchExists: true,
      head: 'head-sha-1',
      uncommitted: 0,
      unpushed: 0,
      merged: false,
    }),
    remove: async (_projectPath, record) => {
      removed.push(record.path)
      return { ok: true }
    },
  }
  return { worktrees, created, removed }
}

describe('AutoFix prompt & push safety guards', () => {
  it('forbids pushing to protected base branches and never emits --force flags', () => {
    expect(() => assertSafePushTarget('main', 'develop')).toThrow()
    expect(() => assertSafePushTarget('master', 'develop')).toThrow()
    expect(() => assertSafePushTarget('release', 'release')).toThrow()
    expect(() => assertSafePushTarget('--force', 'main')).toThrow()

    const args = buildNonForcePushArgs('feat/3063', 'main')
    expect(args).toEqual(['push', 'origin', 'HEAD:refs/heads/feat/3063'])
    expect(args).not.toContain('--force')
    expect(args).not.toContain('-f')
    expect(args).not.toContain('--force-with-lease')
  })

  it('builds stable trigger digest and structured prompt with logs and unresolved review comments', () => {
    const pr = makePr({ review: 'changes_requested' })
    const ctx = makeContext(pr, {
      latestReviews: [
        {
          id: 'REV1',
          author: 'alice',
          state: 'CHANGES_REQUESTED',
          body: 'Handle null',
          submittedAt: 1,
        },
      ],
      reviewThreads: [
        {
          id: 'TH1',
          path: 'src/app.ts',
          line: 12,
          startLine: 10,
          isOutdated: false,
          comments: [{ id: 'C1', author: 'alice', body: 'Add guard clause', createdAt: 2 }],
        },
      ],
    })
    expect(buildTriggerDigest(pr, ctx)).toBe(buildTriggerDigest(pr, ctx))
    const prompt = synthesizeAutoFixPrompt(pr, ctx, {
      worktreePath: '/tmp/wt',
      headBranch: pr.head,
      baseBranch: pr.base,
      isolated: true,
    })
    expect(prompt).toContain('acme/kettu#42')
    expect(prompt).toContain('AssertionError: expected 1 to be 2')
    expect(prompt).toContain('src/app.ts:12')
    expect(prompt).toContain('git push --force')
  })
})

describe('AutoFixService orchestration', () => {
  it('enforces eligibility gate on toggle and persists active watches', async () => {
    const events: AutoFixWatch[] = []
    const { exec, markEdited } = createFakeExec()
    const { git, watched } = makeFakeGit((pr) => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      runFixTurn: async ({ workPath }) => {
        markEdited(workPath)
        return { ok: true, sessionId: 's1', error: null }
      },
      events: { changed: (w) => events.push(w) },
    })

    await expect(
      service.toggle({
        projectPath: '/repo',
        pr: makePr({ state: 'draft' }),
      }),
    ).rejects.toThrow()

    await expect(
      service.toggle({
        projectPath: '/repo',
        pr: makePr({
          state: 'open',
          checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
          review: null,
        }),
      }),
    ).rejects.toThrow()

    const enabled = await service.toggle({
      projectPath: '/repo',
      pr: makePr(),
    })
    expect(enabled.phase).toBe('watching')
    expect(watched.has('https://github.com/acme/kettu/pull/42')).toBe(true)
    await service.waitIdle()
    expect(events.some((w) => w.phase === 'pushed')).toBe(true)
  })

  it('isolates dirty workspaces in a temporary worktree, pushes non-force, and cleans up', async () => {
    const events: AutoFixWatch[] = []
    const { exec, commands, markEdited } = createFakeExec({
      dirtyMain: true,
      headAfterCommit: 'new-pushed-sha',
    })
    const { worktrees, created, removed } = makeWorktrees()
    const pr = makePr()
    const { git } = makeFakeGit(() => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees,
      runFixTurn: async ({ workPath }) => {
        expect(workPath).toBe('/tmp/wt-autofix-1')
        markEdited(workPath)
        return { ok: true, sessionId: 'sess-iso', error: null }
      },
      events: { changed: (w) => events.push(w) },
    })

    await service.toggle({ projectPath: '/repo', pr })
    await service.waitIdle()

    expect(created.length).toBe(1)
    expect(removed).toEqual(['/tmp/wt-autofix-1'])
    const finalWatch = service.get(pr.url)!
    expect(finalWatch.phase).toBe('pushed')
    expect(finalWatch.worktreeIsolated).toBe(true)
    expect(finalWatch.pushedSha).toBe('new-pushed-sha')
    const pushCmd = commands.find((args) => args[0] === 'push')
    expect(pushCmd).toEqual(['push', 'origin', 'HEAD:refs/heads/fix/42-flaky'])
  })

  it('deduplicates repeated polls on the same head commit and failure digest', async () => {
    let turns = 0
    const { exec, markEdited } = createFakeExec({
      dirtyMain: false,
      headAfterCommit: 'new-pushed-sha',
    })
    const pr = makePr()
    const { git } = makeFakeGit(() => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      runFixTurn: async ({ workPath }) => {
        turns += 1
        markEdited(workPath)
        return { ok: true, sessionId: `s-${turns}`, error: null }
      },
      events: { changed: () => {} },
    })

    await service.toggle({ projectPath: '/repo', pr })
    await service.waitIdle()
    expect(turns).toBe(1)

    // Repeated/stale poll on the same PR head commit and same failure digest must be deduplicated.
    await service.evaluate(pr)
    await service.waitIdle()
    expect(turns).toBe(1)
  })

  it('enforces max concurrency limit across multiple PRs', async () => {
    let active = 0
    let peak = 0
    const gates: Array<() => void> = []
    const { exec, markEdited } = createFakeExec({ dirtyMain: true })
    const { git } = makeFakeGit((pr) => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      maxConcurrent: 2,
      runFixTurn: async ({ workPath }) => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => gates.push(resolve))
        markEdited(workPath)
        active -= 1
        return { ok: true, sessionId: 's', error: null }
      },
      events: { changed: () => {} },
    })

    const pr1 = makePr({ url: 'https://github.com/acme/kettu/pull/1', number: 1, head: 'f/1' })
    const pr2 = makePr({ url: 'https://github.com/acme/kettu/pull/2', number: 2, head: 'f/2' })
    const pr3 = makePr({ url: 'https://github.com/acme/kettu/pull/3', number: 3, head: 'f/3' })

    await service.toggle({ projectPath: '/repo', pr: pr1 })
    await service.toggle({ projectPath: '/repo', pr: pr2 })
    await service.toggle({ projectPath: '/repo', pr: pr3 })

    // Wait for both slots to fill before releasing
    await vi.waitFor(() => expect(gates.length).toBe(2))
    expect(peak).toBe(2)

    gates.shift()!()
    gates.shift()!()
    await vi.waitFor(() => expect(gates.length).toBe(1))
    gates.shift()!()

    await service.waitIdle()
    expect(service.get(pr3.url)?.phase).toBe('pushed')
  })

  it('halts after 3 failed attempts and recovers via retry', async () => {
    let shouldFail = true
    const { exec, markEdited } = createFakeExec({ dirtyMain: true })
    const pr = makePr()
    const { git } = makeFakeGit(() => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      runFixTurn: async ({ workPath }) => {
        if (shouldFail) return { ok: false, sessionId: 's-fail', error: 'Test failure persisted' }
        markEdited(workPath)
        return { ok: true, sessionId: 's-ok', error: null }
      },
      events: { changed: () => {} },
    })

    await service.toggle({ projectPath: '/repo', pr })
    await service.waitIdle()
    expect(service.get(pr.url)?.failCount).toBe(1)
    expect(service.get(pr.url)?.phase).toBe('watching')

    await service.evaluate(pr)
    expect(service.get(pr.url)?.failCount).toBe(2)
    expect(service.get(pr.url)?.phase).toBe('watching')

    await service.evaluate(pr)
    expect(service.get(pr.url)?.failCount).toBe(3)
    expect(service.get(pr.url)?.phase).toBe('halted')

    // Halted PR does not auto-run until user retries.
    shouldFail = false
    await service.evaluate(pr)
    expect(service.get(pr.url)?.phase).toBe('halted')

    await service.retry({ prUrl: pr.url })
    await service.waitIdle()
    expect(service.get(pr.url)?.phase).toBe('pushed')
    expect(service.get(pr.url)?.failCount).toBe(0)
  })

  it('respects dynamic maxFailures threshold from Git settings', async () => {
    let limit = 2
    const { exec } = createFakeExec({ dirtyMain: true })
    const pr = makePr()
    const { git } = makeFakeGit(() => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      maxFailures: () => limit,
      runFixTurn: async () => ({ ok: false, sessionId: 's-fail', error: 'Lint error persisted' }),
      events: { changed: () => {} },
    })

    await service.toggle({ projectPath: '/repo', pr })
    await service.waitIdle()
    expect(service.get(pr.url)?.failCount).toBe(1)
    expect(service.get(pr.url)?.phase).toBe('watching')

    await service.evaluate(pr)
    expect(service.get(pr.url)?.failCount).toBe(2)
    expect(service.get(pr.url)?.phase).toBe('halted')

    await service.retry({ prUrl: pr.url })
    await service.waitIdle()
    expect(service.get(pr.url)?.failCount).toBe(1)
    expect(service.get(pr.url)?.phase).toBe('watching')

    limit = 4
    await service.evaluate(pr)
    await service.waitIdle()
    expect(service.get(pr.url)?.failCount).toBe(2)
    expect(service.get(pr.url)?.phase).toBe('watching')
  })

  it('auto-cleans active watches when PR becomes draft, closed, or merged', async () => {
    const { exec } = createFakeExec()
    const pr = makePr({ checks: { state: 'pending', passed: 0, failed: 0, pending: 1, runs: [] } })
    const { git, watched } = makeFakeGit(() => makeContext(pr))
    const service = new AutoFixService({
      threads: null,
      git: () => git,
      exec,
      worktrees: makeWorktrees().worktrees,
      runFixTurn: async () => ({ ok: true, sessionId: 's', error: null }),
      events: { changed: () => {} },
    })

    await service.toggle({ projectPath: '/repo', pr })
    expect(watched.has(pr.url)).toBe(true)

    await service.evaluate({ ...pr, state: 'draft' })
    expect(service.get(pr.url)?.phase).toBe('idle')
    expect(watched.has(pr.url)).toBe(false)
  })
})
