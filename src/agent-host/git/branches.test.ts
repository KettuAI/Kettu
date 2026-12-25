import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec } from './exec'
import {
  parseRecentBranchUsage,
  readBranches,
  readMergedBranches,
  readRemoteBranches,
  readTags,
} from './branches'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()
}

describe('parseRecentBranchUsage', () => {
  it('orders back-to-back checkouts within the same second by exact recency', () => {
    const out = [
      'HEAD@{1700000000}\0checkout: moving from feat/cart to main',
      'HEAD@{1700000000}\0commit: WIP',
      'HEAD@{1700000000}\0checkout: moving from feat/refund to feat/cart',
      'HEAD@{1699999000}\0checkout: moving from main to feat/refund',
    ].join('\n')

    const usage = parseRecentBranchUsage(out)
    expect(usage.get('main')!).toBeGreaterThan(usage.get('feat/cart')!)
    expect(usage.get('feat/cart')!).toBeGreaterThan(usage.get('feat/refund')!)
  })
})

describe('readBranches and readRemoteBranches', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('reports merged branches, worktree checkouts in both directions, and recent checkout usage', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-branches-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const repo = path.join(root, 'repo')
    const wtDir = path.join(root, 'wt-money')

    gitSync(root, 'init', '-q', '-b', 'main', repo)
    await writeFile(path.join(repo, 'README.md'), 'init\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Initial')

    // Merged branch (merged into main).
    gitSync(repo, 'switch', '-q', '-c', 'feat/cart')
    await writeFile(path.join(repo, 'cart.ts'), 'export const cart = 1\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Add cart')
    gitSync(repo, 'switch', '-q', 'main')
    gitSync(repo, 'merge', '-q', '--no-ff', 'feat/cart', '-m', 'Merge cart')

    // Unmerged branch checked out in a linked worktree.
    gitSync(repo, 'switch', '-q', '-c', 'fix/money')
    await writeFile(path.join(repo, 'money.ts'), 'export const money = 1\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Fix money')

    // Active unmerged branch.
    gitSync(repo, 'switch', '-q', 'main')
    gitSync(repo, 'switch', '-q', '-c', 'feat/refund')
    await writeFile(path.join(repo, 'refund.ts'), 'export const refund = 1\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Start refund')

    gitSync(repo, 'worktree', 'add', '-q', wtDir, 'fix/money')
    const canonicalRepo = await realpath(repo)
    const canonicalWt = await realpath(wtDir)

    const runner = createExec(() => ENV)
    cleanups.push(() => runner.killAll())

    const fromMain = await readBranches(runner.exec, canonicalRepo, { defaultBranch: 'main' })
    const byName = new Map(fromMain.map((b) => [b.name, b]))

    expect(byName.get('feat/refund')?.current).toBe(true)
    expect(byName.get('feat/refund')?.merged).toBeUndefined()
    expect(byName.get('feat/refund')?.worktree).toBeNull()

    expect(byName.get('main')?.merged).toBeUndefined()
    expect(byName.get('feat/cart')?.merged).toBe(true)
    expect(byName.get('fix/money')?.merged).toBeUndefined()
    expect(byName.get('fix/money')?.worktree).toBe(canonicalWt)

    // Reflog records feat/refund as the latest checkout, then main, then fix/money, then feat/cart.
    expect(byName.get('feat/refund')?.lastUsedAt).toBeDefined()
    expect(byName.get('main')?.lastUsedAt).toBeDefined()
    expect(byName.get('feat/refund')!.lastUsedAt!).toBeGreaterThan(byName.get('main')!.lastUsedAt!)

    // From inside the linked worktree, feat/refund is reported as checked out in the main repo.
    const fromWt = await readBranches(runner.exec, canonicalWt, { defaultBranch: 'main' })
    const wtByName = new Map(fromWt.map((b) => [b.name, b]))
    expect(wtByName.get('fix/money')?.current).toBe(true)
    expect(wtByName.get('fix/money')?.worktree).toBeNull()
    expect(wtByName.get('feat/refund')?.worktree).toBe(canonicalRepo)
    expect(wtByName.get('feat/cart')?.merged).toBe(true)

    // Safety: readMergedBranches ignores option-like refs without spawning an option injection.
    expect([...(await readMergedBranches(runner.exec, canonicalRepo, '--all'))]).toEqual([])
  })

  it('handles unborn repositories and lists remote-only tracking branches without HEAD', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-branches-remote-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const unborn = path.join(root, 'unborn')
    const remoteBare = path.join(root, 'remote.git')
    const repo = path.join(root, 'repo')

    gitSync(root, 'init', '-q', '-b', 'main', unborn)
    const runner = createExec(() => ENV)
    cleanups.push(() => runner.killAll())

    const unbornBranches = await readBranches(runner.exec, unborn)
    expect(unbornBranches).toEqual([
      { name: 'main', oid: null, committedAt: null, current: true, worktree: null },
    ])

    gitSync(root, 'init', '-q', '--bare', remoteBare)
    gitSync(root, 'init', '-q', '-b', 'main', repo)
    await writeFile(path.join(repo, 'a.txt'), 'a\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'init')
    gitSync(repo, 'remote', 'add', 'origin', remoteBare)
    gitSync(repo, 'push', '-q', '-u', 'origin', 'main')
    gitSync(repo, 'switch', '-q', '-c', 'feat/search')
    await writeFile(path.join(repo, 's.txt'), 's\n')
    gitSync(repo, 'add', '.')
    gitSync(repo, 'commit', '-q', '-m', 'search')
    gitSync(repo, 'push', '-q', 'origin', 'feat/search')
    gitSync(repo, 'switch', '-q', 'main')
    gitSync(repo, 'branch', '-q', '-D', 'feat/search')
    gitSync(repo, 'remote', 'set-head', 'origin', 'main')

    const remotes = await readRemoteBranches(runner.exec, repo)
    expect(remotes.map((r) => r.name).sort()).toEqual(['origin/feat/search', 'origin/main'])
  })

  it('orders recent branch usage by reflog checkout time even when switching to an older commit', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-branches-mru-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const repo = path.join(root, 'repo')

    gitSync(root, 'init', '-q', '-b', 'main', repo)
    await writeFile(path.join(repo, 'a.txt'), 'v1\n')
    gitSync(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', 'old base'], {
      cwd: repo,
      env: {
        ...ENV,
        GIT_AUTHOR_DATE: '2025-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2025-01-01T00:00:00Z',
      },
    })
    const oldBase = gitSync(repo, 'rev-parse', 'HEAD')

    gitSync(repo, 'switch', '-q', '-c', 'feat/cart')
    await writeFile(path.join(repo, 'cart.txt'), 'cart\n')
    gitSync(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', 'newer cart'], {
      cwd: repo,
      env: {
        ...ENV,
        GIT_AUTHOR_DATE: '2026-06-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-06-01T00:00:00Z',
      },
    })

    gitSync(repo, 'switch', '-q', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'v2\n')
    gitSync(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', 'newest main'], {
      cwd: repo,
      env: {
        ...ENV,
        GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
      },
    })

    // Switch feat/cart -> main -> feat/refund (pointing at the old 2025 commit).
    gitSync(repo, 'switch', '-q', 'feat/cart')
    gitSync(repo, 'switch', '-q', 'main')
    gitSync(repo, 'switch', '-q', '-c', 'feat/refund', oldBase)

    const runner = createExec(() => ENV)
    cleanups.push(() => runner.killAll())
    const branches = await readBranches(runner.exec, repo, { defaultBranch: 'main' })
    const byName = new Map(branches.map((b) => [b.name, b]))

    expect(byName.get('feat/refund')!.lastUsedAt!).toBeGreaterThan(byName.get('main')!.lastUsedAt!)
    expect(byName.get('main')!.lastUsedAt!).toBeGreaterThan(byName.get('feat/cart')!.lastUsedAt!)
  })

  it('lists lightweight and annotated tags newest-first with peeled commit OIDs', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-tags-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const repo = path.join(root, 'repo')

    gitSync(root, 'init', '-q', '-b', 'main', repo)
    await writeFile(path.join(repo, 'a.txt'), 'v1\n')
    gitSync(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', 'first'], {
      cwd: repo,
      env: {
        ...ENV,
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
    })
    const c1 = gitSync(repo, 'rev-parse', 'HEAD')
    gitSync(repo, 'tag', 'v1.0.0')

    await writeFile(path.join(repo, 'a.txt'), 'v2\n')
    gitSync(repo, 'add', '.')
    execFileSync('git', ['commit', '-q', '-m', 'second'], {
      cwd: repo,
      env: {
        ...ENV,
        GIT_AUTHOR_DATE: '2026-06-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-06-01T00:00:00Z',
      },
    })
    const c2 = gitSync(repo, 'rev-parse', 'HEAD')
    execFileSync('git', ['tag', '-a', 'v1.1.0', '-m', 'Release 1.1'], {
      cwd: repo,
      env: { ...ENV, GIT_COMMITTER_DATE: '2026-06-02T00:00:00Z' },
    })

    const runner = createExec(() => ENV)
    cleanups.push(() => runner.killAll())
    const tags = await readTags(runner.exec, repo)
    expect(tags.map((tag) => ({ name: tag.name, oid: tag.oid }))).toEqual([
      { name: 'v1.1.0', oid: c2 },
      { name: 'v1.0.0', oid: c1 },
    ])
  })
})
