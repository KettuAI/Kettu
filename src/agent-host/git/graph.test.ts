import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec, type Exec } from './exec'
import { normalizeBranchGraphOptions, readBranchGraph, readBranchGraphRefs } from './graph'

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

let commitClock = 1_735_000_000

async function commitFile(
  repo: string,
  rel: string,
  content: string,
  message: string,
): Promise<string> {
  commitClock += 60
  const full = path.join(repo, ...rel.split('/'))
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, content)
  gitSync(repo, 'add', rel)
  const date = `${commitClock} +0000`
  execFileSync('git', ['commit', '-q', '-m', message], {
    cwd: repo,
    env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    encoding: 'utf8',
  })
  return gitSync(repo, 'rev-parse', 'HEAD')
}

interface Fixture {
  root: string
  repo: string
  exec: Exec
  cleanup(): Promise<void>
}

async function createFixture(): Promise<Fixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-graph-')))
  const repo = path.join(root, 'repo')
  gitSync(root, 'init', '-q', '-b', 'main', repo)
  gitSync(repo, 'config', 'core.autocrlf', 'false')
  const runner = createExec(() => ENV)
  return {
    root,
    repo,
    exec: runner.exec,
    async cleanup() {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe('readBranchGraph', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('normalizes pagination and scope options', () => {
    expect(normalizeBranchGraphOptions()).toEqual({
      limit: 80,
      skip: 0,
      head: false,
      ref: null,
      stats: false,
    })
    expect(normalizeBranchGraphOptions({ limit: 0, skip: -5, head: true })).toEqual({
      limit: 1,
      skip: 0,
      head: true,
      ref: null,
      stats: false,
    })
    expect(normalizeBranchGraphOptions({ limit: 999, skip: 200_000 })).toEqual({
      limit: 200,
      skip: 100_000,
      head: false,
      ref: null,
      stats: false,
    })
    expect(
      normalizeBranchGraphOptions({ ref: 'refs/heads/main', head: true, stats: true }),
    ).toEqual({
      limit: 80,
      skip: 0,
      head: false,
      ref: 'refs/heads/main',
      stats: true,
    })
    expect(() => normalizeBranchGraphOptions({ ref: '--all' })).toThrow()
    expect(() => normalizeBranchGraphOptions({ ref: 'HEAD..main' })).toThrow()
    expect(() => normalizeBranchGraphOptions({ ref: 'refs/stash' })).toThrow()
    expect(() => normalizeBranchGraphOptions({ ref: 'refs/remotes/origin' })).toThrow()
  })

  it('returns an empty page without errors on an unborn repository in both scopes', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const branchPage = await readBranchGraph(fixture.exec, fixture.repo, { head: true })
    const allPage = await readBranchGraph(fixture.exec, fixture.repo, { head: false })

    expect(branchPage).toEqual({
      commits: [],
      headOid: null,
      currentBranch: 'main',
      detached: false,
      hasMore: false,
      nextSkip: 0,
      remotes: [],
    })
    expect(allPage).toEqual(branchPage)
  })

  it('marks every commit as local-only when the repository has no remotes', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const c1 = await commitFile(fixture.repo, 'a.txt', '1\n', 'first')
    const c2 = await commitFile(fixture.repo, 'a.txt', '2\n', 'second')

    const page = await readBranchGraph(fixture.exec, fixture.repo, { head: true })
    expect(page.remotes).toEqual([])
    expect(page.headOid).toBe(c2)
    expect(page.currentBranch).toBe('main')
    expect(page.commits.map((c) => ({ oid: c.oid, onRemote: c.onRemote }))).toEqual([
      { oid: c2, onRemote: false },
      { oid: c1, onRemote: false },
    ])
  })

  it('reports remote presence, multiple remotes, tags, merges, and covered remote refs accurately', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const originBare = path.join(fixture.root, 'origin.git')
    const upstreamBare = path.join(fixture.root, 'upstream.git')
    gitSync(fixture.root, 'init', '-q', '--bare', originBare)
    gitSync(fixture.root, 'init', '-q', '--bare', upstreamBare)

    gitSync(fixture.repo, 'remote', 'add', 'origin', originBare)
    gitSync(fixture.repo, 'remote', 'add', 'upstream', upstreamBare)

    // Base commit pushed to both remotes, with an annotated tag and a lightweight tag.
    const base = await commitFile(fixture.repo, 'base.txt', 'v1\n', 'base commit')
    gitSync(fixture.repo, 'tag', '-a', 'v1.0.0', '-m', 'Release 1.0.0')
    gitSync(fixture.repo, 'tag', 'v1.0.0-light')
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')
    gitSync(fixture.repo, 'push', '-q', 'upstream', 'main')

    // Create a remote-only branch on origin (then delete the local branch).
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat/remote-only', base)
    const remoteOnlyOid = await commitFile(fixture.repo, 'search.txt', 's\n', 'remote-only work')
    gitSync(fixture.repo, 'push', '-q', 'origin', 'feat/remote-only')
    gitSync(fixture.repo, 'checkout', '-q', 'main')
    gitSync(fixture.repo, 'branch', '-q', '-D', 'feat/remote-only')

    // Create a branch pushed only to upstream (so upstream/hotfix differs from origin).
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'hotfix', base)
    const upstreamOnlyOid = await commitFile(fixture.repo, 'hotfix.txt', 'h\n', 'upstream hotfix')
    gitSync(fixture.repo, 'push', '-q', 'upstream', 'hotfix')
    gitSync(fixture.repo, 'checkout', '-q', 'main')
    gitSync(fixture.repo, 'branch', '-q', '-D', 'hotfix')

    // Create a merged feature branch on main (with a merge commit).
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat/merged', base)
    const mergedSideOid = await commitFile(fixture.repo, 'merged.txt', 'm\n', 'side branch work')
    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const mainWorkOid = await commitFile(fixture.repo, 'main.txt', 'm2\n', 'main work')
    gitSync(fixture.repo, 'merge', '-q', '--no-ff', 'feat/merged', '-m', 'Merge feat/merged')
    const mergeOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    gitSync(fixture.repo, 'push', '-q', 'origin', 'main')

    // Add two unpushed commits on main so main is strictly ahead of origin/main.
    const local1 = await commitFile(fixture.repo, 'local1.txt', 'l1\n', 'local commit 1')
    const local2 = await commitFile(fixture.repo, 'local2.txt', 'l2\n', 'local commit 2')

    const snapshot = await readBranchGraphRefs(fixture.exec, fixture.repo)
    expect([...snapshot.remotes].sort()).toEqual(['origin', 'upstream'])

    // Scope: "This branch" (head: true) follows --first-parent (skips mergedSideOid, keeps mergeOid).
    const branchPage = await readBranchGraph(
      fixture.exec,
      fixture.repo,
      { head: true, limit: 20, skip: 0 },
      snapshot,
    )
    expect(branchPage.commits.map((c) => c.oid)).toEqual([
      local2,
      local1,
      mergeOid,
      mainWorkOid,
      base,
    ])
    expect(branchPage.commits.find((c) => c.oid === mergeOid)?.parents).toEqual([
      mainWorkOid,
      mergedSideOid,
    ])
    expect(branchPage.commits.map((c) => ({ oid: c.oid, onRemote: c.onRemote }))).toEqual([
      { oid: local2, onRemote: false },
      { oid: local1, onRemote: false },
      { oid: mergeOid, onRemote: true },
      { oid: mainWorkOid, onRemote: true },
      { oid: base, onRemote: true },
    ])

    // Annotated and lightweight tags both peel to the commit OID.
    const baseRefs = branchPage.commits.find((c) => c.oid === base)?.refs ?? []
    expect(baseRefs.filter((r) => r.kind === 'tag').map((r) => r.name)).toEqual([
      'v1.0.0',
      'v1.0.0-light',
    ])

    // origin/main is covered by local `main` (strictly ahead); upstream/main is not main's upstream.
    const mergeRefs = branchPage.commits.find((c) => c.oid === mergeOid)?.refs ?? []
    expect(mergeRefs.find((r) => r.name === 'origin/main')).toEqual({
      name: 'origin/main',
      kind: 'remote',
      current: false,
      remote: 'origin',
      coveredByLocal: true,
    })

    // Scope: "All branches" (head: false) includes side branch, origin remote-only, and upstream-only.
    const allPage = await readBranchGraph(
      fixture.exec,
      fixture.repo,
      { head: false, limit: 20, skip: 0 },
      snapshot,
    )
    const byOid = new Map(allPage.commits.map((c) => [c.oid, c]))
    expect(byOid.get(mergedSideOid)?.onRemote).toBe(true)
    expect(byOid.get(remoteOnlyOid)?.onRemote).toBe(true)
    expect(byOid.get(upstreamOnlyOid)?.onRemote).toBe(true)
    expect(byOid.get(local1)?.onRemote).toBe(false)
    expect(byOid.get(local2)?.onRemote).toBe(false)

    // Remote-only branches carry their remote name and are NOT coveredByLocal.
    expect(byOid.get(remoteOnlyOid)?.refs).toEqual([
      { name: 'origin/feat/remote-only', kind: 'remote', current: false, remote: 'origin' },
    ])
    expect(byOid.get(upstreamOnlyOid)?.refs).toEqual([
      { name: 'upstream/hotfix', kind: 'remote', current: false, remote: 'upstream' },
    ])

    // After pushing main, re-reading shows local1 and local2 are now onRemote: true.
    gitSync(fixture.repo, 'push', '-q', 'origin', 'main')
    const afterPush = await readBranchGraph(fixture.exec, fixture.repo, { head: true })
    expect(afterPush.commits.every((c) => c.onRemote === true)).toBe(true)
  })

  it('paginates cleanly in both scopes without duplicates or gaps', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const oids: string[] = []
    for (let i = 1; i <= 7; i++) {
      oids.push(await commitFile(fixture.repo, `f${i}.txt`, `${i}\n`, `commit ${i}`))
    }
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'side', oids[3]!)
    const side1 = await commitFile(fixture.repo, 's1.txt', 's1\n', 'side 1')
    const side2 = await commitFile(fixture.repo, 's2.txt', 's2\n', 'side 2')
    gitSync(fixture.repo, 'checkout', '-q', 'main')

    const snapshot = await readBranchGraphRefs(fixture.exec, fixture.repo)

    const collect = async (head: boolean): Promise<string[]> => {
      const seen: string[] = []
      let skip = 0
      for (;;) {
        const page = await readBranchGraph(
          fixture.exec,
          fixture.repo,
          { head, limit: 3, skip },
          snapshot,
        )
        for (const commit of page.commits) seen.push(commit.oid)
        if (!page.hasMore) break
        skip = page.nextSkip
      }
      return seen
    }

    const headOids = await collect(true)
    expect(headOids).toEqual([...oids].reverse())

    const allOids = await collect(false)
    expect(new Set(allOids).size).toBe(allOids.length)
    expect(allOids.length).toBe(9)
    expect(allOids).toContain(side1)
    expect(allOids).toContain(side2)
  })

  it('handles detached HEAD with local commits above a pushed commit', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const originBare = path.join(fixture.root, 'origin.git')
    gitSync(fixture.root, 'init', '-q', '--bare', originBare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', originBare)

    const pushedOid = await commitFile(fixture.repo, 'a.txt', '1\n', 'pushed base')
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    gitSync(fixture.repo, 'checkout', '-q', '--detach', pushedOid)
    const detachedLocalOid = await commitFile(fixture.repo, 'b.txt', '2\n', 'detached local')

    for (const head of [true, false]) {
      const page = await readBranchGraph(fixture.exec, fixture.repo, { head })
      expect(page.detached).toBe(true)
      expect(page.currentBranch).toBeNull()
      expect(page.headOid).toBe(detachedLocalOid)
      const headCommit = page.commits.find((c) => c.oid === detachedLocalOid)
      const baseCommit = page.commits.find((c) => c.oid === pushedOid)
      expect(headCommit?.onRemote).toBe(false)
      expect(headCommit?.refs).toContainEqual({ name: 'HEAD', kind: 'head', current: true })
      expect(baseCommit?.onRemote).toBe(true)
    }
  })

  it('does not mark a remote ref coveredByLocal when the remote branch is ahead of local', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const originBare = path.join(fixture.root, 'origin.git')
    gitSync(fixture.root, 'init', '-q', '--bare', originBare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', originBare)

    const c1 = await commitFile(fixture.repo, 'a.txt', '1\n', 'c1')
    const c2 = await commitFile(fixture.repo, 'a.txt', '2\n', 'c2')
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')
    gitSync(fixture.repo, 'reset', '-q', '--hard', c1)

    const page = await readBranchGraph(fixture.exec, fixture.repo, { head: false })
    const remoteTip = page.commits.find((c) => c.oid === c2)
    expect(remoteTip?.onRemote).toBe(true)
    expect(remoteTip?.refs).toContainEqual({
      name: 'origin/main',
      kind: 'remote',
      current: false,
      remote: 'origin',
    })
  })

  it('extracts deduplicated Co-authored-by trailers in commit graph pages', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const oid = await commitFile(
      fixture.repo,
      'co.txt',
      'hello\n',
      [
        'feat(refund): lock order',
        '',
        'Lock the row inside a transaction.',
        '',
        'Co-authored-by: Mia Zhou <mia@example.com>',
        'Co-authored-by: Test Author <TEST@EXAMPLE.COM>',
        'Co-authored-by: Sam Park <sam@example.com>',
        'Co-authored-by: Mia Again <MIA@example.com>',
      ].join('\n'),
    )

    const page = await readBranchGraph(fixture.exec, fixture.repo, { head: true })
    const entry = page.commits.find((c) => c.oid === oid)
    expect(entry?.coAuthors).toEqual([
      { name: 'Mia Zhou', email: 'mia@example.com' },
      { name: 'Sam Park', email: 'sam@example.com' },
    ])
  })

  it('filters by canonical branch, remote, and tag refs and optionally reports line stats', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const originBare = path.join(fixture.root, 'origin.git')
    gitSync(fixture.root, 'init', '-q', '--bare', originBare)
    gitSync(fixture.repo, 'remote', 'add', 'origin', originBare)

    const c1 = await commitFile(fixture.repo, 'a.txt', 'line1\nline2\nline3\n', 'base')
    gitSync(fixture.repo, 'tag', '-a', 'v1.0.0', '-m', 'Release 1.0')
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat/side', c1)
    const side = await commitFile(
      fixture.repo,
      'a.txt',
      'line1\nchanged\nline3\nadded\n',
      'side work',
    )
    gitSync(fixture.repo, 'push', '-q', 'origin', 'feat/side')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const c2 = await commitFile(fixture.repo, 'b.txt', 'one\ntwo\n', 'main work')

    const sideBranchPage = await readBranchGraph(fixture.exec, fixture.repo, {
      ref: 'refs/heads/feat/side',
      stats: true,
    })
    expect(sideBranchPage.commits.map((c) => c.oid)).toEqual([side, c1])
    expect(sideBranchPage.commits[0]?.insertions).toBe(2)
    expect(sideBranchPage.commits[0]?.deletions).toBe(1)
    expect(sideBranchPage.commits[1]?.insertions).toBe(3)
    expect(sideBranchPage.commits[1]?.deletions).toBe(0)

    const remotePage = await readBranchGraph(fixture.exec, fixture.repo, {
      ref: 'refs/remotes/origin/feat/side',
    })
    expect(remotePage.commits.map((c) => c.oid)).toEqual([side, c1])
    expect(remotePage.commits[0]?.insertions).toBeUndefined()

    const tagPage = await readBranchGraph(fixture.exec, fixture.repo, {
      ref: 'refs/tags/v1.0.0',
    })
    expect(tagPage.commits.map((c) => c.oid)).toEqual([c1])

    const missingRefPage = await readBranchGraph(fixture.exec, fixture.repo, {
      ref: 'refs/heads/does-not-exist',
    })
    expect(missingRefPage.commits).toEqual([])
    expect(c2).toBeTruthy()
  })
})
