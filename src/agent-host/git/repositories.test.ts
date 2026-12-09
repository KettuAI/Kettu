import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitStatus } from '@shared/git'
import { createExec, type Exec } from './exec'
import { createRepositorySummaries, readRepositorySummary } from './repositories'
import { createGitService, projectKey } from './service'
import { createGitDirWatchPool, type GitDirWatch, type WatchFn } from './watch'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, env: ENV, stdio: 'ignore' })
}

const cleanup: string[] = []
afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  cleanup.push(dir)
  return dir
}

describe('readRepositorySummary and createRepositorySummaries', () => {
  it('reads branch, changed count and github identity, and reports failed for non-repos', async () => {
    const base = await makeTempDir('kettu-repo-summary-')
    const repo = path.join(base, 'app')
    const plain = path.join(base, 'plain')
    await mkdir(repo, { recursive: true })
    await mkdir(plain, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
    await writeFile(path.join(repo, 'a.txt'), 'one\n')
    git(repo, 'add', 'a.txt')
    git(repo, 'commit', '-q', '-m', 'init')
    await writeFile(path.join(repo, 'a.txt'), 'two\n')
    await writeFile(path.join(repo, 'u.txt'), 'untracked\n')

    const exec = createExec(() => ENV).exec
    const summary = await readRepositorySummary(exec, repo)
    expect(summary).toEqual({
      branch: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
      changed: 2,
      github: { owner: 'acme', repo: 'widgets' },
    })

    const failed = await readRepositorySummary(exec, plain)
    expect(failed.failed).toBe(true)
    expect(failed.branch).toBeNull()
  })

  it('caps concurrency at 4 and caches summaries briefly without starting watchers', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let statusCalls = 0
    const exec: Exec = async (_file, args) => {
      if (args[0] === 'status') {
        statusCalls++
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 15))
        inFlight--
        return {
          code: 0,
          stdout:
            '# branch.oid 1111111\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0',
          stderr: '',
          failure: null,
          message: '',
        }
      }
      return {
        code: 0,
        stdout: 'remote.origin.url\ngit@github.com:acme/demo.git\0',
        stderr: '',
        failure: null,
        message: '',
      }
    }

    let time = 1_000
    const summarize = createRepositorySummaries(
      exec,
      () => time,
      (root) => projectKey(root),
    )
    const targets = Array.from({ length: 8 }, (_, i) => ({
      root: `/repos/r${i}`,
      name: `r${i}`,
      source: 'discovered' as const,
    }))

    const first = await summarize(targets)
    expect(first).toHaveLength(8)
    expect(first[0]).toEqual({
      root: '/repos/r0',
      name: 'r0',
      source: 'discovered',
      branch: 'main',
      upstream: 'origin/main',
      ahead: 2,
      behind: 1,
      changed: 0,
      github: { owner: 'acme', repo: 'demo' },
    })
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(statusCalls).toBe(8)

    // Within 5s cache window: no extra git calls.
    time += 2_000
    await summarize(targets)
    expect(statusCalls).toBe(8)

    // Invalidating a single repository refreshes only that repository within the cache window.
    summarize.invalidate('/repos/r0')
    await summarize(targets)
    expect(statusCalls).toBe(9)

    // After 5s from initial read: r1..r7 expire (+7), while r0 refreshed at t=3000 stays cached.
    time += 4_000
    await summarize(targets)
    expect(statusCalls).toBe(16)

    // Once 5s pass since r0's invalidation refresh, r0 refreshes again (+1).
    time += 1_000
    await summarize(targets)
    expect(statusCalls).toBe(17)
  })
})

describe('createGitDirWatchPool', () => {
  it('shares one underlying watch per gitDir/commonDir pair and closes when the last owner leaves', async () => {
    let starts = 0
    let closes = 0
    const triggers: (() => void)[] = []
    const pool = createGitDirWatchPool(async (options): Promise<GitDirWatch> => {
      starts++
      let alive = true
      triggers.push(options.onChange)
      return {
        mode: 'recursive',
        get alive() {
          return alive
        },
        close() {
          if (!alive) return
          alive = false
          closes++
        },
      }
    })

    let aChanges = 0
    let bChanges = 0
    const [w1, w2] = await Promise.all([
      pool.acquire({
        gitDir: '/repo/.git',
        commonDir: '/repo/.git',
        onChange: () => aChanges++,
        onError: () => {},
      }),
      pool.acquire({
        gitDir: '/repo/.git',
        commonDir: '/repo/.git',
        onChange: () => bChanges++,
        onError: () => {},
      }),
    ])
    expect(starts).toBe(1)
    expect(pool.size()).toBe(1)
    for (const fire of triggers) fire()
    expect(aChanges).toBe(1)
    expect(bChanges).toBe(1)

    w1.close()
    expect(closes).toBe(0)
    expect(pool.size()).toBe(1)
    w2.close()
    expect(closes).toBe(1)
    expect(pool.size()).toBe(0)
  })
})

describe('createGitService repository-root deduplication', () => {
  it('shares state, branch and a single watcher across subfolders of the same repository', async () => {
    const repo = await makeTempDir('kettu-git-dedupe-')
    const sub = path.join(repo, 'packages', 'web')
    await mkdir(sub, { recursive: true })
    git(repo, 'init', '-q', '-b', 'main')
    await writeFile(path.join(repo, 'README.md'), 'hello\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    let watchStarts = 0
    let watchCloses = 0
    const fakeWatch: WatchFn = () => {
      watchStarts++
      return {
        close() {
          watchCloses++
        },
        on() {
          return this
        },
      } as unknown as ReturnType<WatchFn>
    }

    let clock = 1_000
    const service = createGitService(
      { env: ENV, log: () => {} },
      { watch: fakeWatch, now: () => clock },
    )
    const emitted: GitStatus[] = []
    service.onChanged((status) => emitted.push(status))

    // Retain both the repository root and a subfolder concurrently.
    service.retain(repo, 'port-1')
    service.retain(sub, 'port-2')
    const [rootStatus, subStatus] = await Promise.all([service.status(repo), service.status(sub)])

    expect(rootStatus.projectPath).toBe(repo)
    expect(subStatus.projectPath).toBe(sub)
    expect(rootStatus.repo?.root).toBe(repo)
    expect(subStatus.repo?.root).toBe(repo)
    expect(service.currentBranch(repo)).toBe('main')
    expect(service.currentBranch(sub)).toBe('main')

    // Only one underlying watcher is opened for both folders of the same repository.
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(watchStarts).toBe(1)

    // A change refreshed via the root emits updates for both caller paths.
    emitted.length = 0
    await writeFile(path.join(repo, 'README.md'), 'updated\n')
    // 推进时钟越过 status 短时新鲜度复用窗口，确保本次显式刷新执行 git status。
    clock += 1_000
    await service.status(repo)
    expect(new Set(emitted.map((s) => s.projectPath))).toEqual(new Set([repo, sub]))

    // Releasing one path keeps the shared watcher alive until the last retainer releases.
    service.release(sub, 'port-2')
    expect(watchCloses).toBe(0)
    service.release(repo, 'port-1')
    expect(watchCloses).toBe(1)

    await service.dispose()
  })
})
