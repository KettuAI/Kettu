import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GitStatus, PullRequest } from '@shared/git'
import type { GitServiceApi } from '../git/api'
import { startTestHost, type InProcessLauncher, type TestHost } from '../testing/harness'
import { tempFolder } from '../testing/temp'

const execFileAsync = promisify(execFile)

vi.setConfig({ testTimeout: 30_000 })

const hosts: TestHost[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop()
})

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: 'https://github.com/acme/kettu/pull/42',
    owner: 'acme',
    repo: 'kettu',
    number: 42,
    title: 'Fix failing test',
    state: 'open',
    head: 'fix/42-bug',
    base: 'main',
    headOid: 'head-1',
    checks: {
      state: 'failing',
      passed: 0,
      failed: 1,
      pending: 0,
      runs: [
        {
          name: 'unit',
          outcome: 'failed',
          url: null,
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
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    ...overrides,
  }
}

function makeFakeGit(): GitServiceApi {
  const noop = () => () => {}
  const statusOf = (projectPath: string): GitStatus => ({
    projectPath,
    repo: { root: projectPath, gitDir: path.join(projectPath, '.git') },
    head: { branch: 'fix/42-bug', oid: 'head-1', detached: false },
    upstream: null,
    base: null,
    changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
    operation: null,
    commits: [],
    remote: {
      name: 'origin',
      url: 'https://github.com/acme/kettu.git',
      github: { owner: 'acme', repo: 'kettu' },
    },
    defaultBranch: 'main',
    push: null,
    lastFetchedAt: 0,
    updatedAt: 0,
    stale: false,
  })
  return {
    status: async (projectPath: string) => statusOf(projectPath),
    retain: () => {},
    release: () => {},
    releaseAll: () => {},
    fetchAutoFixContext: async (_p: string, pr: PullRequest) => ({
      prUrl: pr.url,
      headOid: pr.headOid,
      latestReviews: [],
      reviewThreads: [],
      issueComments: [],
      failedCheckLogs: [],
      collectedAt: Date.now(),
    }),
    watchAutoFixPullRequest: () => {},
    unwatchAutoFixPullRequest: () => {},
    setAutoFixWatches: () => {},
    onAutoFixPullRequest: noop,
    onChanged: noop,
    onPullRequest: noop,
    onBranchPullRequests: noop,
    onReferenceChanged: noop,
    onSessionEvents: noop,
    onTools: noop,
    setBackgroundFetch: () => {},
    setEnvironment: () => {},
    branchPullRequests: () => new Map(),
    knownPullRequest: () => null,
    cachedPullRequest: () => null,
    toolCallStarted: () => {},
    toolCallEnded: () => {},
    turnEnded: () => {},
    referenceWatchers: () => [],
    currentBranch: () => 'fix/42-bug',
    dispose: async () => {},
  } as unknown as GitServiceApi
}

describe('Headless AutoFix session lifecycle & host boundaries', () => {
  it('auto-allows workspace-scoped permissions and cleans up ephemeral session', async () => {
    const testHost = await startTestHost({
      git: makeFakeGit(),
      agentEnv: { FAKE_AGENT_DELAY_SCALE: '0' },
    })
    hosts.push(testHost)

    const result = await testHost.host.sessions.runAutoFixTurn({
      agentId: 'fake-agent',
      projectPath: testHost.project,
      title: 'AutoFix #42',
      prompt: '/permission',
      timeoutMs: 4_000,
    })
    expect(result.error).toBeNull()
    expect(result.ok).toBe(true)
    expect(result.sessionId).toBeTruthy()
    expect(testHost.host.sessions.has(result.sessionId!)).toBe(false)
  })

  it('rejects cleanly on timeout instead of hanging', async () => {
    const testHost = await startTestHost({ git: makeFakeGit() })
    hosts.push(testHost)

    const timedOut = await testHost.host.sessions.runAutoFixTurn({
      agentId: 'fake-agent',
      projectPath: testHost.project,
      title: 'AutoFix timeout',
      prompt: '/long-turn',
      timeoutMs: 120,
    })
    expect(timedOut.ok).toBe(false)
    expect(timedOut.sessionId).toBeTruthy()
    expect(testHost.host.sessions.has(timedOut.sessionId!)).toBe(false)
  })

  it('shuts down AgentHost cleanly without deadlocking while an AutoFix turn is active', async () => {
    const testHost = await startTestHost({ git: makeFakeGit() })
    hosts.push(testHost)

    const running = testHost.host.sessions.runAutoFixTurn({
      agentId: 'fake-agent',
      projectPath: testHost.project,
      title: 'AutoFix shutdown',
      prompt: '/long-turn',
    })

    await vi.waitFor(() => {
      expect((testHost.launcher as InProcessLauncher).launches).toBeGreaterThanOrEqual(1)
    })
    await testHost.stop()
    const outcome = await running
    expect(outcome.ok).toBe(false)
  })

  it('enforces open-folder and repository-origin boundaries on autofix.toggle', async () => {
    const testHost = await startTestHost({ git: makeFakeGit() })
    hosts.push(testHost)
    const window = testHost.connect()
    await window.request('projects.add', { path: testHost.project })

    const outsideDir = await tempFolder('kettu-autofix-outside-')
    await expect(
      window.request('autofix.toggle', {
        projectPath: outsideDir,
        pr: makePr(),
        enabled: true,
      }),
    ).rejects.toThrow()

    await expect(
      window.request('autofix.toggle', {
        projectPath: testHost.project,
        pr: makePr({
          url: 'https://github.com/other/repo/pull/42',
          owner: 'other',
          repo: 'repo',
        }),
        enabled: true,
      }),
    ).rejects.toThrow()

    await expect(
      window.request('autofix.toggle', {
        projectPath: testHost.project,
        pr: makePr({ crossRepository: true }),
        enabled: true,
      }),
    ).rejects.toThrow(/Cross-repository/i)

    await expect(
      window.request('autofix.retry', {
        prUrl: 'https://github.com/acme/kettu/pull/42',
      }),
    ).rejects.toThrow()
  })

  it('aborts startup wait cleanly when AbortSignal fires before startNew completes', async () => {
    let releaseLaunch!: () => void
    const launchEntered = new Promise<void>((resolve) => {
      releaseLaunch = resolve
    })
    const testHost = await startTestHost({
      git: makeFakeGit(),
      launcher: {
        launch: () => {
          releaseLaunch()
          let resolveExit!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void
          let done = false
          const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
            (resolve) => {
              resolveExit = resolve
            },
          )
          const finish = (info: { code: number | null; signal: NodeJS.Signals | null }): void => {
            if (done) return
            done = true
            resolveExit(info)
          }
          return {
            pid: null,
            startedAt: Date.now(),
            transport: {
              readable: new ReadableStream(),
              writable: new WritableStream(),
            },
            exited,
            get hasExited() {
              return done
            },
            stop: async () => {
              finish({ code: 0, signal: null })
              return exited
            },
            kill: async () => {
              finish({ code: null, signal: 'SIGKILL' })
            },
          }
        },
      } as never,
    })
    hosts.push(testHost)

    const controller = new AbortController()
    const runPromise = testHost.host.sessions.runAutoFixTurn({
      agentId: 'fake-agent',
      projectPath: testHost.project,
      title: 'AutoFix hung startup',
      prompt: 'Fix checks',
      signal: controller.signal,
    })

    await launchEntered
    controller.abort()
    const outcome = await runPromise
    expect(outcome.ok).toBe(false)
    expect(outcome.error).toBe('AutoFix run cancelled')
    expect(testHost.host.sessions.has(outcome.sessionId!)).toBe(false)
  })

  it('forwards AbortSignal end-to-end when autofix.toggle disables an active run', async () => {
    const bare = await tempFolder('kettu-autofix-bare-')
    const repo = await tempFolder('kettu-autofix-repo-')
    const git = (cwd: string, args: string[]) =>
      execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd,
      })

    await git(bare, ['init', '--bare', '--initial-branch=main'])
    await git(repo, ['init', '--initial-branch=main'])
    await git(repo, ['remote', 'add', 'origin', bare])
    await writeFile(path.join(repo, 'README.md'), 'init\n')
    await git(repo, ['add', 'README.md'])
    await git(repo, ['commit', '-m', 'init'])
    await git(repo, ['push', '-u', 'origin', 'main'])
    await git(repo, ['checkout', '-b', 'fix/42-bug'])
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'src', 'index.ts'), 'export const ok = false\n')
    await git(repo, ['add', 'src/index.ts'])
    await git(repo, ['commit', '-m', 'wip'])
    await git(repo, ['push', '-u', 'origin', 'fix/42-bug'])

    const testHost = await startTestHost({
      projectDir: repo,
      git: makeFakeGit(),
    })
    hosts.push(testHost)
    const window = testHost.connect()
    await window.request('projects.add', { path: repo })

    let capturedSignal: AbortSignal | undefined
    const origRunAutoFixTurn = testHost.host.sessions.runAutoFixTurn.bind(testHost.host.sessions)
    const spy = vi.spyOn(testHost.host.sessions, 'runAutoFixTurn').mockImplementation((params) => {
      capturedSignal = params.signal
      return origRunAutoFixTurn({ ...params, prompt: '/long-turn' })
    })

    const pr = makePr({ head: 'fix/42-bug', base: 'main' })
    await window.request('autofix.toggle', { projectPath: repo, pr, enabled: true })

    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1)
      expect((testHost.launcher as InProcessLauncher).launches).toBeGreaterThanOrEqual(1)
    })
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(false)

    await window.request('autofix.toggle', { projectPath: repo, pr, enabled: false })
    expect(capturedSignal?.aborted).toBe(true)

    await testHost.host.autofix.waitIdle()
    expect(testHost.host.autofix.get(pr.url)?.phase).toBe('idle')
    await expect(window.request('autofix.retry', { prUrl: pr.url })).rejects.toThrow(/disabled/i)
  })

  it('cleans up AutoFix watches on projects.remove and allows disabling orphaned watches (L-3)', async () => {
    const testHost = await startTestHost({ git: makeFakeGit() })
    hosts.push(testHost)
    const window = testHost.connect()
    await window.request('projects.add', { path: testHost.project })

    const failingPr = makePr({
      checks: { state: 'failing', passed: 0, failed: 1, pending: 0, runs: [] },
    })
    await window.request('autofix.toggle', {
      projectPath: testHost.project,
      pr: failingPr,
      enabled: true,
    })
    expect(testHost.host.autofix.hasActiveWatch(failingPr.url)).toBe(true)

    await window.request('projects.remove', { path: testHost.project })
    await testHost.host.autofix.waitIdle()
    expect(testHost.host.autofix.get(failingPr.url)).toBeNull()

    // Also verify manually calling autofix.toggle(..., false) on a lingering orphaned watch still succeeds.
    await testHost.host.autofix.toggle({
      projectPath: testHost.project,
      pr: failingPr,
      enabled: true,
    })
    expect(testHost.host.autofix.hasActiveWatch(failingPr.url)).toBe(true)
    const disabled = await window.request('autofix.toggle', {
      projectPath: testHost.project,
      pr: failingPr,
      enabled: false,
    })
    expect(disabled.phase).toBe('idle')
    await testHost.host.autofix.waitIdle()

    // Concurrent flip to idle while toggled without explicit `enabled` must NOT invert wantEnable=false to true (F-1).
    await testHost.host.autofix.toggle({
      projectPath: testHost.project,
      pr: failingPr,
      enabled: true,
    })
    const origToggle = testHost.host.autofix.toggle.bind(testHost.host.autofix)
    const toggleSpy = vi
      .spyOn(testHost.host.autofix, 'toggle')
      .mockImplementationOnce(async (params) => {
        expect(params.enabled).toBe(false)
        await origToggle({ ...params, enabled: false })
        return origToggle(params)
      })
    const res = await window.request('autofix.toggle', {
      projectPath: testHost.project,
      pr: failingPr,
    })
    expect(toggleSpy).toHaveBeenCalledTimes(1)
    expect(res.phase).toBe('idle')
    await testHost.host.autofix.waitIdle()
  })
})
