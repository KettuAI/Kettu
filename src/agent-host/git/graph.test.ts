import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec, type Exec } from './exec'
import { normalizeBranchGraphOptions, readBranchGraph, readBranchGraphRefs } from './graph'
import {
  buildAuthorQueryClauses,
  buildBranchGraphLogArgs,
  buildPathspecArg,
  normalizeBranchGraphFilter,
} from './graph-filter'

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
  options?: { authorName?: string; authorEmail?: string; timestampSec?: number },
): Promise<string> {
  if (options?.timestampSec !== undefined) {
    commitClock = Math.max(commitClock, options.timestampSec)
  } else {
    commitClock += 60
  }
  const ts = options?.timestampSec ?? commitClock
  const full = path.join(repo, ...rel.split('/'))
  await mkdir(path.dirname(full), { recursive: true })
  await writeFile(full, content)
  gitSync(repo, 'add', '--', rel)
  const date = `${ts} +0000`
  execFileSync('git', ['commit', '-q', '-m', message], {
    cwd: repo,
    env: {
      ...ENV,
      ...(options?.authorName ? { GIT_AUTHOR_NAME: options.authorName } : {}),
      ...(options?.authorEmail ? { GIT_AUTHOR_EMAIL: options.authorEmail } : {}),
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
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
      filter: null,
    })
    expect(normalizeBranchGraphOptions({ limit: 0, skip: -5, head: true })).toEqual({
      limit: 1,
      skip: 0,
      head: true,
      ref: null,
      stats: false,
      filter: null,
    })
    expect(normalizeBranchGraphOptions({ limit: 999, skip: 200_000 })).toEqual({
      limit: 200,
      skip: 100_000,
      head: false,
      ref: null,
      stats: false,
      filter: null,
    })
    expect(
      normalizeBranchGraphOptions({ ref: 'refs/heads/main', head: true, stats: true }),
    ).toEqual({
      limit: 80,
      skip: 0,
      head: false,
      ref: 'refs/heads/main',
      stats: true,
      filter: null,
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

  it('preserves option-like filter values when retrying with --since', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())
    await commitFile(fixture.repo, 'a.txt', 'hello\n', 'initial')

    const date = '2025-01-01T00:00:00.000Z'
    const option = `--since-as-filter=${date}`
    const filter = { since: Date.parse(date), messages: [option], text: '--help', paths: ['--all'] }
    const calls: string[][] = []
    const exec: Exec = async (file, args, options) => {
      if (args.includes('log')) calls.push([...args])
      if (!args.includes(option)) return fixture.exec(file, args, options)
      const stderr = `fatal: unrecognized argument: ${option}\r\n`
      return { code: 128, stdout: '', stderr, failure: null, message: '' }
    }

    await readBranchGraph(exec, fixture.repo, { filter })
    expect(calls).toHaveLength(2)
    const [first, retry] = calls
    expect(first).toContain(option)
    expect(retry).toEqual(first.map((arg) => (arg === option ? `--since=${date}` : arg)))
    expect(retry).toContain(`--grep=${option}`)
    expect(retry).toContain('-S--help')
    expect(retry.slice(-2)).toEqual(['--', ':(icase)*--all*'])
  })

  it('builds option-safe single-argument filter flags and rejects invalid filter bounds', () => {
    // Rejects newlines, carriage returns, NUL bytes, over-length strings, and excessive lists.
    expect(() => normalizeBranchGraphFilter({ messages: ['line1\nline2'] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ messages: ['line1\rline2'] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ messages: ['null\0byte'] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ authors: ['bad\nauthor'] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ paths: ['src/\nfoo'] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ text: 'pick\naxe' })).toThrow()
    expect(() => normalizeBranchGraphFilter({ text: 'pick\0axe' })).toThrow()
    expect(() => normalizeBranchGraphFilter({ messages: ['a'.repeat(257)] })).toThrow()
    expect(() => normalizeBranchGraphFilter({ text: 'x'.repeat(257) })).toThrow()
    expect(() =>
      normalizeBranchGraphFilter({ messages: Array.from({ length: 9 }, (_, i) => `m${i}`) }),
    ).toThrow()
    expect(() => normalizeBranchGraphFilter({ since: -1 })).toThrow()
    expect(() => normalizeBranchGraphFilter({ until: 1.5 })).toThrow()

    // Escapes wildcards and neutralizes pathspec magic and leading dashes.
    expect(buildPathspecArg('-dash-file.txt')).toBe(':(icase)*-dash-file.txt*')
    expect(buildPathspecArg('--all')).toBe(':(icase)*--all*')
    expect(buildPathspecArg('*.ts')).toBe(':(icase)*\\*.ts*')
    expect(buildPathspecArg('src/a[1]/wild*name?.ts')).toBe(
      ':(icase)*src/a\\[1\\]/wild\\*name\\?.ts*',
    )
    expect(buildPathspecArg(':(exclude)src')).toBe(':(icase)*:(exclude)src*')
    expect(buildPathspecArg(':!src')).toBe(':(icase)*:!src*')

    // Every filter value goes to Git embedded in one option-safe argument, never split as a flag.
    const filter = normalizeBranchGraphFilter({
      messages: ['--exec=bad', '-n1'],
      authors: ['--all'],
      paths: ['--not-a-flag/*.ts'],
      text: '--pretty=evil',
      since: 1_735_000_000_000,
      until: 1_736_000_000_000,
    })!
    const clauses = buildAuthorQueryClauses(filter.authors)
    expect(clauses).toHaveLength(2)

    const primaryArgs = buildBranchGraphLogArgs({
      revArgs: ['HEAD'],
      skip: 0,
      maxCount: 81,
      stats: false,
      filter,
      authorClause: clauses[0]!,
    })
    expect(primaryArgs).toContain('--author=--all')
    expect(primaryArgs).toContain('--grep=--exec=bad')
    expect(primaryArgs).toContain('--grep=-n1')
    expect(primaryArgs).toContain('-S--pretty=evil')
    expect(primaryArgs).toContain(`--since-as-filter=${new Date(1_735_000_000_000).toISOString()}`)
    expect(primaryArgs).toContain(`--until=${new Date(1_736_000_000_000).toISOString()}`)
    expect(primaryArgs).not.toContain('--exec=bad')
    expect(primaryArgs).not.toContain('--all')
    expect(primaryArgs).not.toContain('--pretty=evil')
    const sepIndex = primaryArgs.indexOf('--')
    expect(sepIndex).toBeGreaterThan(0)
    expect(primaryArgs.slice(sepIndex + 1)).toEqual([':(icase)*--not-a-flag/\\*.ts*'])

    const coAuthorArgs = buildBranchGraphLogArgs({
      revArgs: ['HEAD'],
      skip: 0,
      maxCount: 81,
      stats: false,
      filter,
      authorClause: clauses[1]!,
    })
    expect(coAuthorArgs).toContain('--extended-regexp')
    expect(coAuthorArgs).toContain('--all-match')
    expect(coAuthorArgs).toContain('--grep=^[[:space:]]*Co-authored-by:.*--all')
    expect(coAuthorArgs).toContain('--grep=--exec=bad')
  })

  it('finds a displayed author when log.mailmap remaps their email', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())
    const { repo, exec } = fixture
    const oid = await commitFile(repo, 'one.txt', 'one', 'one', { authorEmail: 'old@example.com' })
    await writeFile(path.join(repo, '.mailmap'), 'Mapped <new@example.com> <old@example.com>\n')
    gitSync(repo, 'config', 'log.mailmap', 'true')
    expect(gitSync(repo, 'log', '-1', '--format=%aE')).toBe('new@example.com')

    const page = await readBranchGraph(exec, repo, {})
    const email = page.commits[0]!.authorEmail
    expect(email).toBe('old@example.com')
    const filtered = await readBranchGraph(exec, repo, { filter: { authors: [email] } })
    expect(filtered.commits.map((commit) => commit.oid)).toEqual([oid])
  })

  it('filters commits by message, author and co-author, path, -S, dates, and combinations', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const day = 86_400
    const baseSec = 1_735_000_000

    const c1 = await commitFile(
      fixture.repo,
      'src/orders/refund.ts',
      'export function keepRefund() { return "--all" }\n',
      'feat(refund): keep order locked\n\nCo-authored-by: Mia Zhou <mia@example.com>',
      { authorName: 'Lin Chen', authorEmail: 'lin@example.com', timestampSec: baseSec },
    )
    const c2 = await commitFile(
      fixture.repo,
      'src/orders/guard.ts',
      'export const guardFlag = "-weird"\n',
      'fix(orders): handle -weird flag and "quotes"',
      { authorName: 'Mia Zhou', authorEmail: 'mia@example.com', timestampSec: baseSec + day * 2 },
    )
    const c3 = await commitFile(
      fixture.repo,
      'src/a[1]/中文 文件.ts',
      'export const 退款 = "保留"\n',
      'feat: 中文 提交 "引号" 测试\n\nCo-authored-by: Lin Chen <lin@example.com>',
      { authorName: 'Sam Park', authorEmail: 'sam@example.com', timestampSec: baseSec + day * 5 },
    )
    const c4 = await commitFile(
      fixture.repo,
      '-dash-file.txt',
      'dash line\n',
      'chore: add -dash file',
      { authorName: 'Lin Chen', authorEmail: 'lin@example.com', timestampSec: baseSec + day * 8 },
    )
    // Commit that touches two different paths so multi-path AND filtering can be verified.
    await mkdir(path.join(fixture.repo, 'tests'), { recursive: true })
    await writeFile(
      path.join(fixture.repo, 'src/orders/refund.ts'),
      'export function keepRefund() { return "updated" }\n',
    )
    await writeFile(
      path.join(fixture.repo, 'tests/refund.test.ts'),
      'expect(keepRefund()).toBe("updated")\n',
    )
    gitSync(fixture.repo, 'add', '--', 'src/orders/refund.ts', 'tests/refund.test.ts')
    const c5Ts = baseSec + day * 10
    execFileSync('git', ['commit', '-q', '-m', 'test(refund): verify lock and tests'], {
      cwd: fixture.repo,
      env: {
        ...ENV,
        GIT_AUTHOR_NAME: 'Mia Zhou',
        GIT_AUTHOR_EMAIL: 'mia@example.com',
        GIT_AUTHOR_DATE: `${c5Ts} +0000`,
        GIT_COMMITTER_DATE: `${c5Ts} +0000`,
      },
      encoding: 'utf8',
    })
    const c5 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Message filter (single, multiple AND, leading dash, Chinese, quotes).
    const msgPage = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { messages: ['keep', 'locked'] },
    })
    expect(msgPage.commits.map((c) => c.oid)).toEqual([c1])

    const dashMsgPage = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { messages: ['-weird'] },
    })
    expect(dashMsgPage.commits.map((c) => c.oid)).toEqual([c2])

    const cnQuoteMsgPage = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { messages: ['中文 提交 "引号"'] },
    })
    expect(cnQuoteMsgPage.commits.map((c) => c.oid)).toEqual([c3])

    // Author filter matches both primary author and Co-authored-by trailers, with pagination.
    const miaPage1 = await readBranchGraph(fixture.exec, fixture.repo, {
      limit: 2,
      skip: 0,
      filter: { authors: ['Mia Zhou'] },
    })
    expect(miaPage1.commits.map((c) => c.oid)).toEqual([c5, c2])
    expect(miaPage1.hasMore).toBe(true)

    const miaPage2 = await readBranchGraph(fixture.exec, fixture.repo, {
      limit: 2,
      skip: miaPage1.nextSkip,
      filter: { authors: ['Mia Zhou'] },
    })
    expect(miaPage2.commits.map((c) => c.oid)).toEqual([c1])
    expect(miaPage2.hasMore).toBe(false)

    // Two author tokens narrow to commits where BOTH participated (author + co-author).
    const pairPage = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { authors: ['Lin Chen', 'Mia Zhou'] },
    })
    expect(pairPage.commits.map((c) => c.oid)).toEqual([c1])

    // Author (via co-author trailer) combined with message filter.
    const coAuthorAndMsg = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { authors: ['lin@example.com'], messages: ['中文'] },
    })
    expect(coAuthorAndMsg.commits.map((c) => c.oid)).toEqual([c3])

    // Path filters: directory, filename, leading dash, bracket wildcard, Chinese/space, multi-path AND.
    const ordersPath = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { paths: ['src/orders'] },
    })
    expect(ordersPath.commits.map((c) => c.oid)).toEqual([c5, c2, c1])

    const dashPath = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { paths: ['-dash-file'] },
    })
    expect(dashPath.commits.map((c) => c.oid)).toEqual([c4])

    const bracketCnPath = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { paths: ['a[1]/中文 文件'] },
    })
    expect(bracketCnPath.commits.map((c) => c.oid)).toEqual([c3])

    const multiPathAnd = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { paths: ['src/orders', 'tests/refund.test.ts'] },
    })
    expect(multiPathAnd.commits.map((c) => c.oid)).toEqual([c5])

    // Pickaxe `-S` matches added and removed strings, including leading `--` and Chinese/quotes.
    const pickaxeDash = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { text: '--all' },
    })
    // Added in c1 and removed in c5.
    expect(pickaxeDash.commits.map((c) => c.oid)).toEqual([c5, c1])

    const pickaxeCn = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: { text: '退款 = "保留"' },
    })
    expect(pickaxeCn.commits.map((c) => c.oid)).toEqual([c3])

    // Date range filter (`since` and `until`).
    const dateRange = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: {
        since: (baseSec + day * 2) * 1000,
        until: (baseSec + day * 8) * 1000,
      },
    })
    expect(dateRange.commits.map((c) => c.oid)).toEqual([c4, c3, c2])

    // Combined filter: author (co-author!) + path + message + -S + date.
    const combined = await readBranchGraph(fixture.exec, fixture.repo, {
      filter: {
        authors: ['Mia Zhou'],
        paths: ['src/orders/refund.ts'],
        messages: ['keep'],
        text: '--all',
        since: (baseSec - 60) * 1000,
        until: (baseSec + day) * 1000,
      },
    })
    expect(combined.commits.map((c) => c.oid)).toEqual([c1])

    if (process.platform !== 'win32') {
      const wildCommit = await commitFile(
        fixture.repo,
        'src/wild*name?.ts',
        'wild\n',
        'test: wildcard filename',
        { timestampSec: baseSec + day * 12 },
      )
      const magicCommit = await commitFile(
        fixture.repo,
        'src/:(exclude)literal.ts',
        'magic\n',
        'test: pathspec magic filename',
        { timestampSec: baseSec + day * 13 },
      )
      // Literal `*` must match ONLY the file whose name actually contains `*`, not every file.
      const starOnly = await readBranchGraph(fixture.exec, fixture.repo, {
        filter: { paths: ['*'] },
      })
      expect(starOnly.commits.map((c) => c.oid)).toEqual([wildCommit])

      const magicOnly = await readBranchGraph(fixture.exec, fixture.repo, {
        filter: { paths: [':(exclude)literal'] },
      })
      expect(magicOnly.commits.map((c) => c.oid)).toEqual([magicCommit])
    }
  })

  it('cancels an in-flight or pre-aborted filtered read via AbortSignal', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())
    await commitFile(fixture.repo, 'a.txt', 'hello\n', 'initial')
    const snapshot = await readBranchGraphRefs(fixture.exec, fixture.repo)

    // Pre-aborted signal returns cancelled without invoking git.
    let invoked = 0
    const countingExec: Exec = (file, args, options) => {
      invoked++
      return fixture.exec(file, args, options)
    }
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    const preCancelled = await readBranchGraph(
      countingExec,
      fixture.repo,
      { filter: { messages: ['initial'] }, signal: alreadyAborted.signal },
      snapshot,
    )
    expect(preCancelled.cancelled).toBe(true)
    expect(preCancelled.commits).toEqual([])
    expect(invoked).toBe(0)

    // In-flight abort resolves with `cancelled: true` once the command stops.
    const liveController = new AbortController()
    const slowExec: Exec = (_file, _args, options) =>
      new Promise((resolve) => {
        const finish = () =>
          resolve({
            code: null,
            stdout: '',
            stderr: '',
            failure: 'killed',
            message: 'The command was aborted',
          })
        if (options.signal?.aborted) finish()
        else options.signal?.addEventListener('abort', finish, { once: true })
      })
    const pending = readBranchGraph(
      slowExec,
      fixture.repo,
      { filter: { text: 'needle' }, signal: liveController.signal },
      snapshot,
    )
    liveController.abort()
    const inFlightCancelled = await pending
    expect(inFlightCancelled.cancelled).toBe(true)
    expect(inFlightCancelled.commits).toEqual([])
  })

  it('orders All branches by commit time (--date-order) while keeping every child before its parents', async () => {
    const fixture = await createFixture()
    cleanups.push(() => fixture.cleanup())

    const t0 = 1_740_000_000
    const base = await commitFile(fixture.repo, 'base.txt', '0\n', 'base', {
      timestampSec: t0,
    })

    // Interleave commits across main and two side branches so --topo-order would group one whole
    // branch ahead of another, while --date-order interleaves newest-first by commit timestamp.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat/alpha', base)
    const alphaOld = await commitFile(fixture.repo, 'alpha.txt', '1\n', 'alpha old', {
      timestampSec: t0 + 100,
    })

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const mainMid = await commitFile(fixture.repo, 'main.txt', '1\n', 'main mid', {
      timestampSec: t0 + 200,
    })

    gitSync(fixture.repo, 'checkout', '-q', 'feat/alpha')
    const alphaNew = await commitFile(fixture.repo, 'alpha.txt', '2\n', 'alpha new', {
      timestampSec: t0 + 300,
    })

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat/beta', base)
    const betaMid = await commitFile(fixture.repo, 'beta.txt', '1\n', 'beta mid', {
      timestampSec: t0 + 250,
    })

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const mainNewest = await commitFile(fixture.repo, 'main.txt', '2\n', 'main newest', {
      timestampSec: t0 + 400,
    })

    // Also verify clock skew: a child commit whose timestamp is older than its parent still
    // appears strictly before its parent under --date-order.
    gitSync(fixture.repo, 'checkout', '-q', 'feat/beta')
    const betaSkewChild = await commitFile(fixture.repo, 'beta.txt', '2\n', 'beta skew child', {
      timestampSec: t0 + 150,
    })
    gitSync(fixture.repo, 'checkout', '-q', 'main')

    const logArgs = buildBranchGraphLogArgs({
      revArgs: ['--branches', '--remotes', '--tags', 'HEAD'],
      skip: 0,
      maxCount: 20,
      stats: false,
      filter: null,
    })
    expect(logArgs).toContain('--date-order')
    expect(logArgs).not.toContain('--topo-order')

    // Read across multiple small pages to confirm pagination stays duplicate-free and gap-free.
    const snapshot = await readBranchGraphRefs(fixture.exec, fixture.repo)
    const all: Awaited<ReturnType<typeof readBranchGraph>>['commits'] = []
    let skip = 0
    for (;;) {
      const page = await readBranchGraph(
        fixture.exec,
        fixture.repo,
        { head: false, limit: 2, skip },
        snapshot,
      )
      all.push(...page.commits)
      if (!page.hasMore) break
      skip = page.nextSkip
    }

    const oids = all.map((c) => c.oid)
    expect(new Set(oids).size).toBe(oids.length)
    expect(oids).toHaveLength(7)

    // Interleaved chronological order across branches:
    // mainNewest (t+400) > alphaNew (t+300) > mainMid (t+200) > alphaOld (t+100) > base (t+0).
    expect(oids.indexOf(mainNewest)).toBeLessThan(oids.indexOf(alphaNew))
    expect(oids.indexOf(alphaNew)).toBeLessThan(oids.indexOf(mainMid))
    expect(oids.indexOf(mainMid)).toBeLessThan(oids.indexOf(alphaOld))
    expect(oids.indexOf(alphaOld)).toBeLessThan(oids.indexOf(base))

    // Strict topological parent-after-child invariant holds even with clock-skewed betaSkewChild.
    const indexByOid = new Map(oids.map((oid, i) => [oid, i]))
    for (const commit of all) {
      const childIdx = indexByOid.get(commit.oid)!
      for (const parent of commit.parents) {
        expect(indexByOid.get(parent)!).toBeGreaterThan(childIdx)
      }
    }
    expect(indexByOid.get(betaSkewChild)!).toBeLessThan(indexByOid.get(betaMid)!)
  })
})
