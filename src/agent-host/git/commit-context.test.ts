import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readCommitContext } from './commit-context'
import { createExec, type Exec } from './exec'
import { createGitService } from './service'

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

interface RepoFixture {
  root: string
  repo: string
  calls: { file: string; args: readonly string[] }[]
  exec: Exec
  cleanup(): Promise<void>
}

async function writeRepoFiles(repo: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, ...rel.split('/'))
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }
}

async function createRepoFixture(
  initialFiles: Record<string, string> | null = {
    '[id].ts': 'export const route = "v1"\n',
    'i.ts': 'export const iVal = "v1"\n',
    'd.ts': 'export const dVal = "v1"\n',
  },
): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-commit-context-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)
  if (initialFiles !== null) {
    await writeRepoFiles(repo, initialFiles)
    gitSync(repo, 'add', '-f', '.')
    gitSync(repo, 'commit', '-q', '-m', 'Initial commit')
  }

  const calls: { file: string; args: readonly string[] }[] = []
  const runner = createExec(() => ENV)
  const exec: Exec = (file, args, opts) => {
    calls.push({ file, args: [...args] })
    return runner.exec(file, args, opts)
  }

  return {
    root,
    repo,
    calls,
    exec,
    async cleanup() {
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

function diffHeaders(diff: string): string[] {
  return diff.split('\n').filter((line) => line.startsWith('diff --git '))
}

describe('readCommitContext literal pathspecs (#7531)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('diffs only [id].ts and excludes unselected i.ts and d.ts for unstaged and staged edits', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeRepoFiles(fixture.repo, {
      '[id].ts': 'export const route = "v2-bracketed"\n',
      'i.ts': 'export const iVal = "v2-unselected-i"\n',
      'd.ts': 'export const dVal = "v2-unselected-d"\n',
    })

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Unstaged modification
    const unstaged = await service.commitContext(fixture.repo, ['[id].ts'])
    expect(unstaged.files.map((file) => file.path)).toEqual(['[id].ts'])
    expect(diffHeaders(unstaged.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(unstaged.diff).toContain('v2-bracketed')
    expect(unstaged.diff).not.toContain('v2-unselected-i')
    expect(unstaged.diff).not.toContain('v2-unselected-d')

    const diffCalls = fixture.calls.filter(
      (call) => call.file === 'git' && call.args.includes('diff') && call.args.includes('[id].ts'),
    )
    expect(diffCalls.length).toBeGreaterThan(0)
    expect(diffCalls.every((call) => call.args[0] === '--literal-pathspecs')).toBe(true)

    // Direct readCommitContext call
    const direct = await readCommitContext(fixture.exec, fixture.repo, unstaged.files, false)
    expect(diffHeaders(direct.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(direct.diff).toContain('v2-bracketed')
    expect(direct.diff).not.toContain('v2-unselected-i')
    expect(direct.diff).not.toContain('v2-unselected-d')

    // Staged modification (with staged i.ts and unstaged d.ts)
    gitSync(fixture.repo, '--literal-pathspecs', 'add', '--', '[id].ts', 'i.ts')
    const staged = await service.commitContext(fixture.repo, ['[id].ts'])
    expect(staged.files.map((file) => file.path)).toEqual(['[id].ts'])
    expect(diffHeaders(staged.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(staged.diff).toContain('v2-bracketed')
    expect(staged.diff).not.toContain('v2-unselected-i')
    expect(staged.diff).not.toContain('v2-unselected-d')
  })

  it('diffs only [id].ts for staged additions, staged deletions, and nested dynamic routes', async () => {
    const fixture = await createRepoFixture({
      'app/users/[id]/route.ts': 'export const dynamicRoute = "v1"\n',
      'app/users/i/route.ts': 'export const staticI = "v1"\n',
      'app/users/d/route.ts': 'export const staticD = "v1"\n',
      'i.ts': 'export const rootI = "v1"\n',
      'd.ts': 'export const rootD = "v1"\n',
    })
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Nested dynamic route path
    await writeRepoFiles(fixture.repo, {
      'app/users/[id]/route.ts': 'export const dynamicRoute = "v2-nested"\n',
      'app/users/i/route.ts': 'export const staticI = "v2-unselected-nested-i"\n',
      'app/users/d/route.ts': 'export const staticD = "v2-unselected-nested-d"\n',
    })
    const nested = await service.commitContext(fixture.repo, ['app/users/[id]/route.ts'])
    expect(diffHeaders(nested.diff)).toEqual([
      'diff --git a/app/users/[id]/route.ts b/app/users/[id]/route.ts',
    ])
    expect(nested.diff).toContain('v2-nested')
    expect(nested.diff).not.toContain('v2-unselected-nested-i')
    expect(nested.diff).not.toContain('v2-unselected-nested-d')

    // Staged new file `[id].ts` on a repo with HEAD (`status: 'added'`, `unborn: false`)
    await writeRepoFiles(fixture.repo, {
      '[id].ts': 'export const stagedAdded = "brand-new"\n',
      'i.ts': 'export const rootI = "v2-root-i"\n',
      'd.ts': 'export const rootD = "v2-root-d"\n',
    })
    gitSync(fixture.repo, '--literal-pathspecs', 'add', '--', '[id].ts')
    const stagedAdded = await service.commitContext(fixture.repo, ['[id].ts'])
    expect(stagedAdded.files).toMatchObject([{ path: '[id].ts', status: 'added' }])
    expect(diffHeaders(stagedAdded.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(stagedAdded.diff).toContain('brand-new')
    expect(stagedAdded.diff).not.toContain('v2-root-i')
    expect(stagedAdded.diff).not.toContain('v2-root-d')

    // Staged deletion of tracked `app/users/[id]/route.ts`
    gitSync(fixture.repo, '--literal-pathspecs', 'rm', '-q', '-f', '--', 'app/users/[id]/route.ts')
    const stagedDeleted = await service.commitContext(fixture.repo, ['app/users/[id]/route.ts'])
    expect(stagedDeleted.files).toMatchObject([
      { path: 'app/users/[id]/route.ts', status: 'deleted' },
    ])
    expect(diffHeaders(stagedDeleted.diff)).toEqual([
      'diff --git a/app/users/[id]/route.ts b/app/users/[id]/route.ts',
    ])
    expect(stagedDeleted.diff).toContain('-export const dynamicRoute = "v1"')
    expect(stagedDeleted.diff).not.toContain('v2-unselected-nested-i')
    expect(stagedDeleted.diff).not.toContain('v2-unselected-nested-d')
  })

  it('uses literal pathspecs for renames involving bracketed oldPath or newPath', async () => {
    const fixture = await createRepoFixture({
      '[id].ts': 'export const body = "shared-rename-content"\n',
      '[ab].ts': 'export const oldOnly = "old-only-rename-content"\n',
      'plain.ts': 'export const plain = "plain-rename-content"\n',
      'a.ts': 'export const aVal = "v1"\n',
      'b.ts': 'export const bVal = "v1"\n',
      'i.ts': 'export const iVal = "v1"\n',
      'd.ts': 'export const dVal = "v1"\n',
      's.ts': 'export const sVal = "v1"\n',
      'l.ts': 'export const lVal = "v1"\n',
    })
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await writeRepoFiles(fixture.repo, {
      'a.ts': 'export const aVal = "v2-unselected-a"\n',
      'b.ts': 'export const bVal = "v2-unselected-b"\n',
      'i.ts': 'export const iVal = "v2-unselected-i"\n',
      'd.ts': 'export const dVal = "v2-unselected-d"\n',
      's.ts': 'export const sVal = "v2-unselected-s"\n',
      'l.ts': 'export const lVal = "v2-unselected-l"\n',
    })

    // Bracketed oldPath -> bracketed newPath (`[id].ts` -> `[slug].ts`)
    gitSync(fixture.repo, '--literal-pathspecs', 'mv', '--', '[id].ts', '[slug].ts')
    const bothBracketed = await service.commitContext(fixture.repo, ['[slug].ts'])
    expect(bothBracketed.files).toMatchObject([
      { path: '[slug].ts', oldPath: '[id].ts', status: 'renamed' },
    ])
    expect(diffHeaders(bothBracketed.diff)).toEqual(['diff --git a/[id].ts b/[slug].ts'])
    expect(bothBracketed.diff).not.toContain('v2-unselected-i')
    expect(bothBracketed.diff).not.toContain('v2-unselected-d')
    expect(bothBracketed.diff).not.toContain('v2-unselected-s')
    expect(bothBracketed.diff).not.toContain('v2-unselected-l')

    // Bracketed oldPath -> plain newPath (`[ab].ts` -> `moved.ts`)
    gitSync(fixture.repo, '--literal-pathspecs', 'mv', '--', '[ab].ts', 'moved.ts')
    const bracketedOldOnly = await service.commitContext(fixture.repo, ['moved.ts'])
    expect(bracketedOldOnly.files).toMatchObject([
      { path: 'moved.ts', oldPath: '[ab].ts', status: 'renamed' },
    ])
    expect(diffHeaders(bracketedOldOnly.diff)).toEqual(['diff --git a/[ab].ts b/moved.ts'])
    expect(bracketedOldOnly.diff).not.toContain('v2-unselected-a')
    expect(bracketedOldOnly.diff).not.toContain('v2-unselected-b')

    // Plain oldPath -> bracketed newPath (`plain.ts` -> `[sl].ts`)
    gitSync(fixture.repo, '--literal-pathspecs', 'mv', '--', 'plain.ts', '[sl].ts')
    const bracketedTarget = await service.commitContext(fixture.repo, ['[sl].ts'])
    expect(bracketedTarget.files).toMatchObject([
      { path: '[sl].ts', oldPath: 'plain.ts', status: 'renamed' },
    ])
    expect(diffHeaders(bracketedTarget.diff)).toEqual(['diff --git a/plain.ts b/[sl].ts'])
    expect(bracketedTarget.diff).not.toContain('v2-unselected-s')
    expect(bracketedTarget.diff).not.toContain('v2-unselected-l')
  })

  it('diffs only [id].ts for untracked files (with HEAD) and in unborn repositories', async () => {
    // Untracked `[id].ts` in a repo with HEAD alongside modified `i.ts` and untracked `d.ts`
    const withHead = await createRepoFixture({
      'i.ts': 'export const iVal = "v1"\n',
    })
    cleanups.push(() => withHead.cleanup())

    await writeRepoFiles(withHead.repo, {
      '[id].ts': 'export const freshRoute = "only-untracked-id"\n',
      'i.ts': 'export const iVal = "v2-unselected-i"\n',
      'd.ts': 'export const dVal = "untracked-unselected-d"\n',
    })

    const headService = createGitService({ env: ENV, log: () => {} }, { exec: withHead.exec })
    cleanups.push(() => headService.dispose())

    const untracked = await headService.commitContext(withHead.repo, ['[id].ts'])
    expect(untracked.files).toMatchObject([{ path: '[id].ts', status: 'untracked' }])
    expect(diffHeaders(untracked.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(untracked.diff).toContain('only-untracked-id')
    expect(untracked.diff).not.toContain('v2-unselected-i')
    expect(untracked.diff).not.toContain('untracked-unselected-d')

    // Unborn repository (no commits yet): both staged `[id].ts` and untracked `[slug].ts`
    const unborn = await createRepoFixture(null)
    cleanups.push(() => unborn.cleanup())

    await writeRepoFiles(unborn.repo, {
      '[id].ts': 'export const unbornStaged = "only-unborn-id"\n',
      '[slug].ts': 'export const unbornUntracked = "only-unborn-slug"\n',
      'i.ts': 'export const unbornI = "unselected-unborn-i"\n',
      'd.ts': 'export const unbornD = "unselected-unborn-d"\n',
      's.ts': 'export const unbornS = "unselected-unborn-s"\n',
    })
    gitSync(unborn.repo, '--literal-pathspecs', 'add', '--', '[id].ts', 'i.ts')

    const unbornService = createGitService({ env: ENV, log: () => {} }, { exec: unborn.exec })
    cleanups.push(() => unbornService.dispose())

    const unbornStaged = await unbornService.commitContext(unborn.repo, ['[id].ts'])
    expect(unbornStaged.files).toMatchObject([{ path: '[id].ts', status: 'added' }])
    expect(diffHeaders(unbornStaged.diff)).toEqual(['diff --git a/[id].ts b/[id].ts'])
    expect(unbornStaged.diff).toContain('only-unborn-id')
    expect(unbornStaged.diff).not.toContain('unselected-unborn-i')
    expect(unbornStaged.diff).not.toContain('unselected-unborn-d')

    const unbornUntracked = await unbornService.commitContext(unborn.repo, ['[slug].ts'])
    expect(unbornUntracked.files).toMatchObject([{ path: '[slug].ts', status: 'untracked' }])
    expect(diffHeaders(unbornUntracked.diff)).toEqual(['diff --git a/[slug].ts b/[slug].ts'])
    expect(unbornUntracked.diff).toContain('only-unborn-slug')
    expect(unbornUntracked.diff).not.toContain('unselected-unborn-s')
    expect(unbornUntracked.diff).not.toContain('unselected-unborn-i')
  })

  it.skipIf(process.platform === 'win32')(
    'handles wildcard and pathspec-magic filenames (*, ?, :foo, :(exclude)bar) literally',
    async () => {
      const fixture = await createRepoFixture({
        'a*b.ts': 'v1-star\n',
        'axxb.ts': 'v1-axxb\n',
        'a?b.ts': 'v1-qmark\n',
        'axb.ts': 'v1-axb\n',
        ':foo.ts': 'v1-colon-foo\n',
        'foo.ts': 'v1-plain-foo\n',
        ':(exclude)bar.ts': 'v1-exclude-bar\n',
        'bar.ts': 'v1-plain-bar\n',
      })
      cleanups.push(() => fixture.cleanup())

      await writeRepoFiles(fixture.repo, {
        'a*b.ts': 'v2-star-only\n',
        'axxb.ts': 'v2-unselected-axxb\n',
        'a?b.ts': 'v2-qmark-only\n',
        'axb.ts': 'v2-unselected-axb\n',
        ':foo.ts': 'v2-colon-foo-only\n',
        'foo.ts': 'v2-unselected-plain-foo\n',
        ':(exclude)bar.ts': 'v2-exclude-bar-only\n',
        'bar.ts': 'v2-unselected-plain-bar\n',
      })

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      const star = await service.commitContext(fixture.repo, ['a*b.ts'])
      expect(diffHeaders(star.diff)).toEqual(['diff --git a/a*b.ts b/a*b.ts'])
      expect(star.diff).toContain('v2-star-only')
      expect(star.diff).not.toContain('v2-unselected-axxb')
      expect(star.diff).not.toContain('v2-unselected-axb')

      const qmark = await service.commitContext(fixture.repo, ['a?b.ts'])
      expect(diffHeaders(qmark.diff)).toEqual(['diff --git a/a?b.ts b/a?b.ts'])
      expect(qmark.diff).toContain('v2-qmark-only')
      expect(qmark.diff).not.toContain('v2-unselected-axb')

      const colon = await service.commitContext(fixture.repo, [':foo.ts'])
      expect(diffHeaders(colon.diff)).toEqual(['diff --git a/:foo.ts b/:foo.ts'])
      expect(colon.diff).toContain('v2-colon-foo-only')
      expect(colon.diff).not.toContain('v2-unselected-plain-foo')

      const excludeMagic = await service.commitContext(fixture.repo, [':(exclude)bar.ts'])
      expect(diffHeaders(excludeMagic.diff)).toEqual([
        'diff --git a/:(exclude)bar.ts b/:(exclude)bar.ts',
      ])
      expect(excludeMagic.diff).toContain('v2-exclude-bar-only')
      expect(excludeMagic.diff).not.toContain('v2-unselected-plain-bar')
    },
  )
})
