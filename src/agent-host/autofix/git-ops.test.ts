import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AutoFixContext, AutoFixWatch } from '@shared/autofix'
import type { PullRequest } from '@shared/git'
import type { Platform } from '@shared/platform'
import type { GitServiceApi } from '../git/api'
import { createExec } from '../git/exec'
import { createWorktreeGit } from '../worktrees/git'
import { WorktreeManager } from '../worktrees/manager'
import {
  cleanupAutoFixWorkspace,
  commitAndPushAutoFix,
  prepareAutoFixWorkspace,
  resolveWorktreeTargetPath,
  type AutoFixWorktrees,
} from './git-ops'
import { AutoFixService } from './service'

const PLATFORM = process.platform as Platform
const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: 'utf8',
  }).trim()
}

async function initCommittedRepo(dir: string, branch = 'main'): Promise<string> {
  await mkdir(dir, { recursive: true })
  runGit(dir, 'init', '-q', '-b', branch)
  await writeFile(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`)
  runGit(dir, 'add', 'README.md')
  runGit(dir, 'commit', '-q', '-m', 'init')
  return realpath(dir)
}

async function setupBareOriginWithFeature(
  baseDir: string,
  repoDir: string,
  featureBranch = 'feature',
): Promise<{ bareDir: string; featureSha: string }> {
  const bareDir = path.join(baseDir, `${path.basename(repoDir)}-origin.git`)
  await mkdir(bareDir, { recursive: true })
  runGit(bareDir, 'init', '-q', '--bare', '-b', 'main')
  const canonicalBare = await realpath(bareDir)

  runGit(repoDir, 'remote', 'add', 'origin', canonicalBare)
  runGit(repoDir, 'push', '-q', '-u', 'origin', 'main')
  runGit(repoDir, 'checkout', '-q', '-b', featureBranch)
  await writeFile(path.join(repoDir, 'feature.txt'), 'initial feature work\n')
  runGit(repoDir, 'add', 'feature.txt')
  runGit(repoDir, 'commit', '-q', '-m', 'feat: initial commit')
  const featureSha = runGit(repoDir, 'rev-parse', 'HEAD')
  runGit(repoDir, 'push', '-q', '-u', 'origin', featureBranch)
  runGit(repoDir, 'checkout', '-q', 'main')
  return { bareDir: canonicalBare, featureSha }
}

function makePr(headOid: string, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: 'https://github.com/acme/api/pull/5',
    owner: 'acme',
    repo: 'api',
    number: 5,
    title: 'Fix api check',
    state: 'open',
    head: 'feature',
    base: 'main',
    headOid,
    crossRepository: false,
    checks: {
      state: 'failing',
      passed: 0,
      failed: 1,
      pending: 0,
      runs: [
        {
          name: 'unit',
          outcome: 'failed',
          url: 'https://github.com/acme/api/actions/runs/5001',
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
    additions: 5,
    deletions: 1,
    changedFiles: 1,
    ...overrides,
  }
}

function makeContext(pr: PullRequest): AutoFixContext {
  return {
    prUrl: pr.url,
    headOid: pr.headOid ?? null,
    isCrossRepository: false,
    reviewContextLoaded: true,
    latestReviews: [],
    reviewThreads: [],
    issueComments: [],
    failedCheckLogs: [
      {
        name: 'unit',
        url: pr.checks.runs[0]?.url ?? null,
        runId: '5001',
        kind: 'test',
        summary: 'FAIL api.test.ts',
        logExcerpt: 'Expected fix.txt to exist',
      },
    ],
    collectedAt: 1000,
  }
}

function makeFakeGitService(pr: PullRequest): GitServiceApi {
  return {
    fetchAutoFixContext: async (_projectPath: string, target: PullRequest) => makeContext(target),
    watchAutoFixPullRequest: () => {},
    unwatchAutoFixPullRequest: () => {},
    setAutoFixWatches: () => {},
    pullRequest: async () => pr,
  } as unknown as GitServiceApi
}

function listLocalBranches(repoDir: string): string[] {
  const out = runGit(repoDir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/')
  return out ? out.split(/\r?\n/).filter(Boolean) : []
}

async function listWorktreePaths(repoDir: string): Promise<string[]> {
  const out = runGit(repoDir, 'worktree', 'list', '--porcelain')
  const paths = out
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length).trim())
    .filter(Boolean)
  return Promise.all(paths.map((entry) => realpath(entry).catch(() => path.resolve(entry))))
}

async function resolveCommonGitDir(workDir: string): Promise<string> {
  const raw = runGit(workDir, 'rev-parse', '--git-common-dir')
  return realpath(path.resolve(workDir, raw))
}

describe('AutoFix multi-repo worktree path resolution and diagnostics (#7476, #7596)', () => {
  it('creates a single-repo worktree for the target sub-repo in a multi-repo project without touching sibling repos', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7476-multi-'))
    try {
      const groupDir = path.join(tmp, 'group')
      const apiRepo = await initCommittedRepo(path.join(groupDir, 'api'))
      const webRepo = await initCommittedRepo(path.join(groupDir, 'web'))
      const canonicalGroup = await realpath(groupDir)
      const { bareDir, featureSha } = await setupBareOriginWithFeature(tmp, apiRepo, 'feature')
      const wtRoot = path.join(tmp, 'wt-root')
      await mkdir(wtRoot, { recursive: true })

      let projectReposLookups = 0
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const worktrees = new WorktreeManager({
        git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: tmp }),
        platform: PLATFORM,
        root: () => wtRoot,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
        }),
        env: async () => ({ ...process.env, ...GIT_ENV }),
        // Place web before api to verify singleRepository skips multi-repo discovery completely.
        projectRepositories: async () => {
          projectReposLookups += 1
          return {
            projectRoot: canonicalGroup,
            repositories: [webRepo, apiRepo],
          }
        },
        log: () => {},
      })

      // 1. Direct prepareAutoFixWorkspace check: creates a single linked worktree for api only.
      const prepared = await prepareAutoFixWorkspace({
        exec,
        worktrees,
        projectPath: apiRepo,
        prNumber: 5,
        headBranch: 'feature',
        baseBranch: 'main',
        hasActiveSiblingWrites: false,
        platform: PLATFORM,
      })
      expect(projectReposLookups).toBe(0)
      expect(prepared.isolated).toBe(true)
      expect(prepared.worktreeRecord).not.toBeNull()
      expect(prepared.worktreeRecord!.repositories).toBeUndefined()
      expect(prepared.workPath).toBe(prepared.worktreeRecord!.path)
      expect(await resolveCommonGitDir(prepared.workPath)).toBe(path.join(apiRepo, '.git'))
      expect(prepared.baseSha).toBe(featureSha)
      expect(runGit(prepared.workPath, 'branch', '--show-current')).toBe(
        prepared.worktreeRecord!.branch,
      )
      // Sibling web repo must never receive a temporary worktree or branch.
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(webRepo)).toEqual([webRepo])

      await cleanupAutoFixWorkspace(worktrees, prepared, exec, PLATFORM)
      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(apiRepo)).toEqual(['feature', 'main'])
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(apiRepo)).toEqual([apiRepo])

      // 2. End-to-end AutoFixService toggle + repeated evaluate flow.
      const pr = makePr(featureSha)
      const events: AutoFixWatch[] = []
      const observedWorkPaths: string[] = []
      const observedCommonDirs: string[] = []
      const service = new AutoFixService({
        threads: null,
        git: () => makeFakeGitService(pr),
        exec,
        worktrees,
        platform: PLATFORM,
        runFixTurn: async ({ workPath }) => {
          observedWorkPaths.push(workPath)
          observedCommonDirs.push(await resolveCommonGitDir(workPath))
          expect(listLocalBranches(webRepo)).toEqual(['main'])
          expect(await listWorktreePaths(webRepo)).toEqual([webRepo])
          await writeFile(path.join(workPath, 'fix.txt'), 'resolved ci failure\n')
          return { ok: true, sessionId: 'sess-multi', error: null }
        },
        events: { changed: (watch) => events.push(watch) },
      })

      await service.toggle({ projectPath: apiRepo, pr, enabled: true })
      await service.waitIdle()

      // Follow-up polls with the same snapshot must stay deduplicated and never halt.
      await service.evaluate(pr)
      await service.waitIdle()

      expect(projectReposLookups).toBe(0)
      expect(observedWorkPaths).toHaveLength(1)
      expect(observedCommonDirs).toEqual([path.join(apiRepo, '.git')])
      const finalWatch = service.get(pr.url)!
      expect(finalWatch.phase).toBe('pushed')
      expect(finalWatch.failCount).toBe(0)
      expect(finalWatch.haltReason).toBeNull()
      expect(finalWatch.worktreeIsolated).toBe(true)
      expect(finalWatch.pushedSha).not.toBeNull()
      expect(finalWatch.pushedSha).not.toBe(featureSha)
      expect(events.some((item) => item.summary?.toLowerCase().includes('detached head'))).toBe(
        false,
      )

      // Bare origin must reflect the pushed fix commit and fix.txt.
      const remoteFeatureSha = runGit(bareDir, 'rev-parse', 'refs/heads/feature')
      expect(remoteFeatureSha).toBe(finalWatch.pushedSha)
      expect(runGit(bareDir, 'show', 'refs/heads/feature:fix.txt')).toBe('resolved ci failure')

      // Temporary worktree and ephemeral branch must be cleaned up, leaving sibling web untouched.
      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(apiRepo)).toEqual(['feature', 'main'])
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(apiRepo)).toEqual([apiRepo])
      expect(await listWorktreePaths(webRepo)).toEqual([webRepo])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('succeeds and cleans up in a multi-repo project exceeding the 8-repository default limit (#7596)', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7596-over8-'))
    try {
      const groupDir = path.join(tmp, 'group')
      const repos: string[] = []
      for (let i = 1; i <= 9; i++) {
        repos.push(await initCommittedRepo(path.join(groupDir, `repo-${i}`)))
      }
      const targetRepo = repos[8]!
      const canonicalGroup = await realpath(groupDir)
      const { bareDir, featureSha } = await setupBareOriginWithFeature(tmp, targetRepo, 'feature')
      const wtRoot = path.join(tmp, 'wt-root')
      await mkdir(wtRoot, { recursive: true })

      let projectReposLookups = 0
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const worktrees = new WorktreeManager({
        git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: tmp }),
        platform: PLATFORM,
        root: () => wtRoot,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
        }),
        env: async () => ({ ...process.env, ...GIT_ENV }),
        projectRepositories: async () => {
          projectReposLookups += 1
          return {
            projectRoot: canonicalGroup,
            repositories: repos,
          }
        },
        log: () => {},
      })

      // Direct prepareAutoFixWorkspace must bypass the 8-repo multi-repo cap via singleRepository.
      const prepared = await prepareAutoFixWorkspace({
        exec,
        worktrees,
        projectPath: targetRepo,
        prNumber: 9,
        headBranch: 'feature',
        baseBranch: 'main',
        hasActiveSiblingWrites: false,
        platform: PLATFORM,
      })
      expect(projectReposLookups).toBe(0)
      expect(prepared.isolated).toBe(true)
      expect(prepared.worktreeRecord?.repositories).toBeUndefined()
      expect(prepared.workPath).toBe(prepared.worktreeRecord?.path)
      expect(await resolveCommonGitDir(prepared.workPath)).toBe(path.join(targetRepo, '.git'))
      expect(prepared.baseSha).toBe(featureSha)
      await cleanupAutoFixWorkspace(worktrees, prepared, exec, PLATFORM)
      expect(await readdir(wtRoot)).toEqual([])

      // End-to-end AutoFixService push and cleanup in the 9-repo project.
      const pr = makePr(featureSha, {
        url: 'https://github.com/acme/repo-9/pull/9',
        repo: 'repo-9',
        number: 9,
      })
      const service = new AutoFixService({
        threads: null,
        git: () => makeFakeGitService(pr),
        exec,
        worktrees,
        platform: PLATFORM,
        runFixTurn: async ({ workPath }) => {
          await writeFile(path.join(workPath, 'fix.txt'), 'resolved over-8-repo ci failure\n')
          return { ok: true, sessionId: 'sess-over8', error: null }
        },
        events: { changed: () => {} },
      })

      await service.toggle({ projectPath: targetRepo, pr, enabled: true })
      await service.waitIdle()

      const finalWatch = service.get(pr.url)!
      expect(projectReposLookups).toBe(0)
      expect(finalWatch.phase).toBe('pushed')
      expect(finalWatch.failCount).toBe(0)
      expect(finalWatch.haltReason).toBeNull()
      expect(finalWatch.worktreeIsolated).toBe(true)
      expect(runGit(bareDir, 'rev-parse', 'refs/heads/feature')).toBe(finalWatch.pushedSha)
      expect(runGit(bareDir, 'show', 'refs/heads/feature:fix.txt')).toBe(
        'resolved over-8-repo ci failure',
      )

      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(targetRepo)).toEqual(['feature', 'main'])
      expect(await listWorktreePaths(targetRepo)).toEqual([targetRepo])
      for (const sibling of repos.slice(0, 8)) {
        expect(listLocalBranches(sibling)).toEqual(['main'])
        expect(await listWorktreePaths(sibling)).toEqual([sibling])
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 30_000)

  it('succeeds and cleans up when project worktree subset excludes the target PR repository (#7596)', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7596-subset-'))
    try {
      const groupDir = path.join(tmp, 'group')
      const webRepo = await initCommittedRepo(path.join(groupDir, 'web'))
      const docsRepo = await initCommittedRepo(path.join(groupDir, 'docs'))
      const apiRepo = await initCommittedRepo(path.join(groupDir, 'api'))
      const canonicalGroup = await realpath(groupDir)
      const { bareDir, featureSha } = await setupBareOriginWithFeature(tmp, apiRepo, 'feature')
      const wtRoot = path.join(tmp, 'wt-root')
      await mkdir(wtRoot, { recursive: true })

      let projectReposLookups = 0
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const worktrees = new WorktreeManager({
        git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: tmp }),
        platform: PLATFORM,
        root: () => wtRoot,
        // Custom worktree subset only includes web, explicitly excluding the PR target repo api.
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
          repositories: [webRepo],
        }),
        env: async () => ({ ...process.env, ...GIT_ENV }),
        projectRepositories: async () => {
          projectReposLookups += 1
          return {
            projectRoot: canonicalGroup,
            repositories: [webRepo, docsRepo, apiRepo],
          }
        },
        log: () => {},
      })

      const prepared = await prepareAutoFixWorkspace({
        exec,
        worktrees,
        projectPath: apiRepo,
        prNumber: 7,
        headBranch: 'feature',
        baseBranch: 'main',
        hasActiveSiblingWrites: false,
        platform: PLATFORM,
      })
      expect(projectReposLookups).toBe(0)
      expect(prepared.isolated).toBe(true)
      expect(prepared.worktreeRecord?.repositories).toBeUndefined()
      expect(prepared.workPath).toBe(prepared.worktreeRecord?.path)
      expect(await resolveCommonGitDir(prepared.workPath)).toBe(path.join(apiRepo, '.git'))
      expect(prepared.baseSha).toBe(featureSha)
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(webRepo)).toEqual([webRepo])
      await cleanupAutoFixWorkspace(worktrees, prepared, exec, PLATFORM)
      expect(await readdir(wtRoot)).toEqual([])

      const pr = makePr(featureSha, { number: 7, url: 'https://github.com/acme/api/pull/7' })
      const service = new AutoFixService({
        threads: null,
        git: () => makeFakeGitService(pr),
        exec,
        worktrees,
        platform: PLATFORM,
        runFixTurn: async ({ workPath }) => {
          await writeFile(path.join(workPath, 'fix.txt'), 'resolved custom-subset ci failure\n')
          return { ok: true, sessionId: 'sess-subset', error: null }
        },
        events: { changed: () => {} },
      })

      await service.toggle({ projectPath: apiRepo, pr, enabled: true })
      await service.waitIdle()

      const finalWatch = service.get(pr.url)!
      expect(projectReposLookups).toBe(0)
      expect(finalWatch.phase).toBe('pushed')
      expect(finalWatch.failCount).toBe(0)
      expect(finalWatch.haltReason).toBeNull()
      expect(finalWatch.worktreeIsolated).toBe(true)
      expect(runGit(bareDir, 'rev-parse', 'refs/heads/feature')).toBe(finalWatch.pushedSha)
      expect(runGit(bareDir, 'show', 'refs/heads/feature:fix.txt')).toBe(
        'resolved custom-subset ci failure',
      )

      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(apiRepo)).toEqual(['feature', 'main'])
      expect(await listWorktreePaths(apiRepo)).toEqual([apiRepo])
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(webRepo)).toEqual([webRepo])
      expect(listLocalBranches(docsRepo)).toEqual(['main'])
      expect(await listWorktreePaths(docsRepo)).toEqual([docsRepo])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 20_000)

  it('cleans up dirty temporary worktree and ephemeral branch after a failed fix turn in a multi-repo project', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7476-dirty-cleanup-'))
    try {
      const groupDir = path.join(tmp, 'group')
      const apiRepo = await initCommittedRepo(path.join(groupDir, 'api'))
      const webRepo = await initCommittedRepo(path.join(groupDir, 'web'))
      const canonicalGroup = await realpath(groupDir)
      const { featureSha } = await setupBareOriginWithFeature(tmp, apiRepo, 'feature')
      const wtRoot = path.join(tmp, 'wt-root')
      await mkdir(wtRoot, { recursive: true })

      let projectReposLookups = 0
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const worktrees = new WorktreeManager({
        git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: tmp }),
        platform: PLATFORM,
        root: () => wtRoot,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
        }),
        env: async () => ({ ...process.env, ...GIT_ENV }),
        projectRepositories: async () => {
          projectReposLookups += 1
          return {
            projectRoot: canonicalGroup,
            repositories: [apiRepo, webRepo],
          }
        },
        log: () => {},
      })

      const pr = makePr(featureSha)
      const service = new AutoFixService({
        threads: null,
        git: () => makeFakeGitService(pr),
        exec,
        worktrees,
        platform: PLATFORM,
        runFixTurn: async ({ workPath }) => {
          expect(listLocalBranches(webRepo)).toEqual(['main'])
          expect(await listWorktreePaths(webRepo)).toEqual([webRepo])
          await writeFile(path.join(workPath, 'uncommitted-temp.txt'), 'partial attempt\n')
          return { ok: false, sessionId: 'sess-fail', error: 'Tests still failing' }
        },
        events: { changed: () => {} },
      })

      await service.toggle({ projectPath: apiRepo, pr, enabled: true })
      await service.waitIdle()

      expect(projectReposLookups).toBe(0)
      expect(service.get(pr.url)?.failCount).toBe(1)
      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(apiRepo)).toEqual(['feature', 'main'])
      expect(listLocalBranches(webRepo)).toEqual(['main'])
      expect(await listWorktreePaths(apiRepo)).toEqual([apiRepo])
      expect(await listWorktreePaths(webRepo)).toEqual([webRepo])

      // Also keep fallback cleanup coverage when a custom worktree manager returns a multi-repo container.
      const containerRecord = await worktrees.create(apiRepo, {
        base: 'origin/feature',
        text: 'autofix pr-5 feature',
      })
      expect(containerRecord.repositories).toHaveLength(2)
      const resolvedApi = await resolveWorktreeTargetPath({
        exec,
        projectPath: apiRepo,
        record: containerRecord,
        platform: PLATFORM,
      })
      await writeFile(path.join(resolvedApi, 'uncommitted-container.txt'), 'dirty container\n')
      await cleanupAutoFixWorkspace(
        worktrees,
        {
          workPath: resolvedApi,
          projectPath: apiRepo,
          isolated: true,
          worktreeRecord: containerRecord,
          headBranch: 'feature',
          baseBranch: 'main',
          baseSha: featureSha,
        },
        exec,
        PLATFORM,
      )
      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(apiRepo)).toEqual(['feature', 'main'])
      expect(listLocalBranches(webRepo)).toEqual(['main'])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  }, 15_000)

  it('keeps single-repo AutoFix working cleanly with real git and worktrees', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7476-single-'))
    try {
      const repoDir = await initCommittedRepo(path.join(tmp, 'single'))
      const { bareDir, featureSha } = await setupBareOriginWithFeature(tmp, repoDir, 'feature')
      const wtRoot = path.join(tmp, 'wt-root')
      await mkdir(wtRoot, { recursive: true })

      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const worktrees = new WorktreeManager({
        git: createWorktreeGit({ exec, platform: PLATFORM, homeDir: tmp }),
        platform: PLATFORM,
        root: () => wtRoot,
        settings: () => ({
          branchTemplate: 'kettu/{slug}',
          copy: [],
          setup: null,
          waitForSetup: false,
        }),
        env: async () => ({ ...process.env, ...GIT_ENV }),
        log: () => {},
      })

      const pr = makePr(featureSha)
      const service = new AutoFixService({
        threads: null,
        git: () => makeFakeGitService(pr),
        exec,
        worktrees,
        platform: PLATFORM,
        runFixTurn: async ({ workPath }) => {
          await writeFile(path.join(workPath, 'fix.txt'), 'single repo fix\n')
          return { ok: true, sessionId: 'sess-single', error: null }
        },
        events: { changed: () => {} },
      })

      await service.toggle({ projectPath: repoDir, pr, enabled: true })
      await service.waitIdle()

      const finalWatch = service.get(pr.url)!
      expect(finalWatch.phase).toBe('pushed')
      expect(finalWatch.worktreeIsolated).toBe(true)
      expect(runGit(bareDir, 'rev-parse', 'refs/heads/feature')).toBe(finalWatch.pushedSha)
      expect(runGit(bareDir, 'show', 'refs/heads/feature:fix.txt')).toBe('single repo fix')
      expect(await readdir(wtRoot)).toEqual([])
      expect(listLocalBranches(repoDir)).toEqual(['feature', 'main'])
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('distinguishes genuine detached HEAD from non-git directories in git-ops diagnostics', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7476-errors-'))
    try {
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec

      // 1. Non-git directory passed to commitAndPushAutoFix must NOT report detached HEAD.
      const nonGitDir = path.join(tmp, 'plain-container')
      await mkdir(nonGitDir, { recursive: true })
      const nonGitError = await commitAndPushAutoFix({
        exec,
        workspace: {
          workPath: nonGitDir,
          projectPath: nonGitDir,
          isolated: true,
          worktreeRecord: {
            path: nonGitDir,
            branch: 'kettu/autofix-pr-5-feature',
            base: 'origin/feature',
            baseOid: 'deadbeef',
          },
          headBranch: 'feature',
          baseBranch: 'main',
          baseSha: null,
        },
        prNumber: 5,
      }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      expect(nonGitError).toMatch(/not a git repository/i)
      expect(nonGitError).not.toMatch(/detached HEAD/i)

      // 2. Non-git directory returned by a misbehaving worktree manager fails fast in
      //    prepareAutoFixWorkspace and cleans up the record without leaving baseSha null.
      const repoDir = await initCommittedRepo(path.join(tmp, 'repo'))
      const { featureSha } = await setupBareOriginWithFeature(tmp, repoDir, 'feature')
      let cleanedUp = false
      const brokenWorktrees: AutoFixWorktrees = {
        create: async () => ({
          path: nonGitDir,
          branch: 'kettu/autofix-pr-5-feature',
          base: 'origin/feature',
          baseOid: featureSha,
        }),
        inspect: async () => ({
          exists: true,
          branchExists: false,
          head: null,
          uncommitted: 0,
          unpushed: 0,
          merged: false,
        }),
        remove: async () => {
          cleanedUp = true
          return { branchDeleted: true }
        },
      }
      const prepareError = await prepareAutoFixWorkspace({
        exec,
        worktrees: brokenWorktrees,
        projectPath: repoDir,
        prNumber: 5,
        headBranch: 'feature',
        baseBranch: 'main',
        hasActiveSiblingWrites: false,
        platform: PLATFORM,
      }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      expect(prepareError).toMatch(/not a git repository/i)
      expect(prepareError).not.toMatch(/detached HEAD/i)
      expect(cleanedUp).toBe(true)

      // 3. Genuine detached HEAD still reports the exact detached HEAD error.
      runGit(repoDir, 'checkout', '-q', '--detach', 'HEAD')
      const detachedError = await commitAndPushAutoFix({
        exec,
        workspace: {
          workPath: repoDir,
          projectPath: repoDir,
          isolated: true,
          worktreeRecord: {
            path: repoDir,
            branch: 'kettu/autofix-pr-5-feature',
            base: 'origin/feature',
            baseOid: featureSha,
          },
          headBranch: 'feature',
          baseBranch: 'main',
          baseSha: featureSha,
        },
        prNumber: 5,
      }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)))
      expect(detachedError).toBe('AutoFix workspace is on a detached HEAD')
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('handles nested repos, sub-repo subdirectories, missing target repo, and cwd-only container fallback', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'kettu-autofix-7476-resolve-'))
    try {
      const exec = createExec(() => ({ ...process.env, ...GIT_ENV })).exec
      const groupDir = path.join(tmp, 'group')
      const outerRepo = await initCommittedRepo(path.join(groupDir, 'outer'))
      const innerRepo = await initCommittedRepo(path.join(outerRepo, 'inner'))
      const innerSubdir = path.join(innerRepo, 'src')
      await mkdir(innerSubdir, { recursive: true })

      const containerDir = path.join(tmp, 'container')
      const outerWt = await initCommittedRepo(path.join(containerDir, 'outer'))
      const innerWt = await initCommittedRepo(path.join(outerWt, 'inner'))

      // Deepest nested repository wins for a subdirectory inside a nested repo.
      const resolvedNested = await resolveWorktreeTargetPath({
        exec,
        projectPath: innerSubdir,
        record: {
          path: containerDir,
          cwd: path.join(innerWt, 'src'),
          branch: 'kettu/autofix-pr-9-feat',
          base: 'origin/feat',
          baseOid: 'abc',
          repositories: [
            { repo: outerRepo, path: outerWt, base: 'main', baseOid: '111' },
            { repo: innerRepo, path: innerWt, base: 'origin/feat', baseOid: '222' },
          ],
        },
        platform: PLATFORM,
      })
      expect(resolvedNested).toBe(innerWt)

      // Refuses to silently pick an unrelated repository when target repo is absent from container.
      const otherRepo = await initCommittedRepo(path.join(groupDir, 'other'))
      await expect(
        resolveWorktreeTargetPath({
          exec,
          projectPath: otherRepo,
          record: {
            path: containerDir,
            cwd: path.join(containerDir, 'other'),
            branch: 'kettu/autofix-pr-9-feat',
            base: 'origin/feat',
            baseOid: 'abc',
            repositories: [{ repo: outerRepo, path: outerWt, base: 'main', baseOid: '111' }],
          },
          platform: PLATFORM,
        }),
      ).rejects.toThrow(/does not include target repository/i)

      // Falls back to record.cwd when a container record omits `repositories`.
      const cwdOnlyContainer = path.join(tmp, 'cwd-only-container')
      const cwdRepoWt = await initCommittedRepo(path.join(cwdOnlyContainer, 'api'))
      const resolvedCwdOnly = await resolveWorktreeTargetPath({
        exec,
        projectPath: outerRepo,
        record: {
          path: cwdOnlyContainer,
          cwd: cwdRepoWt,
          branch: 'kettu/autofix-pr-9-feat',
          base: 'origin/feat',
          baseOid: 'abc',
        },
        platform: PLATFORM,
      })
      expect(resolvedCwdOnly).toBe(cwdRepoWt)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
