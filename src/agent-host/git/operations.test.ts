import { execFileSync } from 'node:child_process'
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec, type Exec } from './exec'
import { commitFiles, discardFiles, resolveChangeTargets } from './operations'
import { parsePorcelainFiles } from './parse'
import { readRepositorySummary } from './repositories'
import { createGitService } from './service'
import { createRepoCache, readStatus } from './status'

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

function gitShortStatus(cwd: string): string {
  return execFileSync('git', ['status', '--short'], { cwd, env: ENV, encoding: 'utf8' }).trimEnd()
}

function gitShow(cwd: string, spec: string): string | null {
  try {
    return execFileSync('git', ['show', spec], {
      cwd,
      env: ENV,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return null
  }
}

async function isCaseInsensitiveDir(dir: string): Promise<boolean> {
  const probe = path.join(dir, 'case-probe-a')
  await writeFile(probe, 'x')
  try {
    await lstat(path.join(dir, 'CASE-PROBE-A'))
    return true
  } catch {
    return false
  } finally {
    await rm(probe, { force: true })
  }
}

interface RepoFixture {
  root: string
  repo: string
  calls: { file: string; args: readonly string[] }[]
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(
  initialFiles: Record<string, string> = { a: 'original\n' },
): Promise<RepoFixture> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-ops-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = path.join(repo, ...rel.split('/'))
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content)
  }
  gitSync(repo, 'add', '-f', '.')
  gitSync(repo, 'commit', '-q', '-m', 'Initial commit')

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

describe('rename operations with oldPath occupancy (#7528)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('refuses to discard only the renamed path when an unselected untracked file occupies oldPath', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'unselected\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.discardChanges(fixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )

    // No write commands ran; both the renamed file and the unselected file at oldPath stay intact.
    const writeCalls = fixture.calls.filter(
      (call) =>
        call.file === 'git' &&
        call.args.some((arg) => arg === 'rm' || arg === 'restore' || arg === 'clean'),
    )
    expect(writeCalls).toEqual([])
    expect(await readFile(path.join(fixture.repo, 'b'), 'utf8')).toBe('original\n')
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('unselected\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('R  a -> b\n?? a')
  })

  it('refuses to commit or build commit context for only the renamed path when oldPath is occupied', async () => {
    const fixture = await createRepoFixture({ a: 'original\n', keep: 'k0\n' })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'unselected\n')
    await writeFile(path.join(fixture.repo, 'other'), 'other-untracked\n')
    await writeFile(path.join(fixture.repo, 'keep'), 'k1\n')
    gitSync(fixture.repo, 'add', 'keep')

    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.commitContext(fixture.repo, ['b'])).rejects.toThrow(
      /Cannot commit b alone.*a/i,
    )

    fixture.calls.length = 0
    await expect(
      service.commitChanges(fixture.repo, 'rename only', ['b', 'other']),
    ).rejects.toThrow(/Cannot commit b alone.*a/i)

    // Neither `git add` (even for `other`) nor `git commit` ran.
    const writeCalls = fixture.calls.filter(
      (call) => call.file === 'git' && call.args.some((arg) => arg === 'add' || arg === 'commit'),
    )
    expect(writeCalls).toEqual([])
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(gitShow(fixture.repo, 'HEAD:a')).toBe('original')
    expect(gitShow(fixture.repo, 'HEAD:b')).toBeNull()
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('unselected\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('R  a -> b\nM  keep\n?? a\n?? other')
  })

  it('protects direct commitFiles and discardFiles callers against occupied oldPath', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'unselected\n')

    const renamedOnly = [
      { path: 'b', oldPath: 'a', status: 'renamed' as const, insertions: null, deletions: null },
    ]
    await expect(commitFiles(fixture.exec, fixture.repo, 'msg', renamedOnly)).rejects.toThrow(
      /Cannot commit b alone.*a/i,
    )
    await expect(discardFiles(fixture.exec, fixture.repo, renamedOnly)).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    expect(fixture.calls).toEqual([])
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('unselected\n')
    expect(await readFile(path.join(fixture.repo, 'b'), 'utf8')).toBe('original\n')
  })

  it('commits both the rename and the new file at oldPath when both are selected', async () => {
    const fixture = await createRepoFixture({ a: 'original\n', staged: 's0\n' })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'replacement\n')
    await writeFile(path.join(fixture.repo, 'staged'), 's1\n')
    gitSync(fixture.repo, 'add', 'staged')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const context = await service.commitContext(fixture.repo, ['b', 'a'])
    expect(context.files.map((file) => file.path)).toEqual(['b', 'a'])

    await service.commitChanges(fixture.repo, 'rename a to b and add new a', ['b', 'a'])

    expect(gitShow(fixture.repo, 'HEAD:b')).toBe('original')
    expect(gitShow(fixture.repo, 'HEAD:a')).toBe('replacement')
    expect(gitShow(fixture.repo, 'HEAD:staged')).toBe('s0')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('M  staged')
  })

  it('rolls back staged oldPath untracked file when committing both fails in a hook', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'replacement\n')

    const hook = path.join(fixture.repo, '.git', 'hooks', 'pre-commit')
    await writeFile(hook, '#!/bin/sh\necho blocked >&2\nexit 1\n')
    await chmod(hook, 0o755)
    gitSync(fixture.repo, 'config', 'core.hooksPath', '.git/hooks')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.commitChanges(fixture.repo, 'should fail', ['b', 'a'])).rejects.toThrow(
      /blocked/i,
    )

    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('replacement\n')
    expect(await readFile(path.join(fixture.repo, 'b'), 'utf8')).toBe('original\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('R  a -> b\n?? a')
  })

  it('discards both the rename and the new file at oldPath when both are selected', async () => {
    const fixture = await createRepoFixture({ a: 'original\n', staged: 's0\n' })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(fixture.repo, 'a'), 'replacement\n')
    await writeFile(path.join(fixture.repo, 'staged'), 's1\n')
    gitSync(fixture.repo, 'add', 'staged')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.discardChanges(fixture.repo, ['b', 'a'])

    await expect(lstat(path.join(fixture.repo, 'b'))).rejects.toThrow()
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('M  staged')
  })

  it('commits or discards only the untracked file at oldPath when only oldPath is selected', async () => {
    const commitFixture = await createRepoFixture()
    cleanups.push(() => commitFixture.cleanup())
    gitSync(commitFixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(commitFixture.repo, 'a'), 'new-a\n')

    const commitService = createGitService(
      { env: ENV, log: () => {} },
      { exec: commitFixture.exec },
    )
    cleanups.push(() => commitService.dispose())

    await commitService.commitChanges(commitFixture.repo, 'only a', ['a'])
    expect(gitShow(commitFixture.repo, 'HEAD:a')).toBe('new-a')
    expect(gitShow(commitFixture.repo, 'HEAD:b')).toBeNull()
    expect(gitSync(commitFixture.repo, 'status', '--short')).toBe('A  b')

    const discardFixture = await createRepoFixture()
    cleanups.push(() => discardFixture.cleanup())
    gitSync(discardFixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(discardFixture.repo, 'a'), 'new-a\n')

    const discardService = createGitService(
      { env: ENV, log: () => {} },
      { exec: discardFixture.exec },
    )
    cleanups.push(() => discardService.dispose())

    await discardService.discardChanges(discardFixture.repo, ['a'])
    await expect(lstat(path.join(discardFixture.repo, 'a'))).rejects.toThrow()
    expect(await readFile(path.join(discardFixture.repo, 'b'), 'utf8')).toBe('original\n')
    expect(gitSync(discardFixture.repo, 'status', '--short')).toBe('R  a -> b')
  })

  it('handles normal renames when oldPath is unoccupied', async () => {
    const commitFixture = await createRepoFixture()
    cleanups.push(() => commitFixture.cleanup())
    gitSync(commitFixture.repo, 'mv', 'a', 'b')

    const commitService = createGitService(
      { env: ENV, log: () => {} },
      { exec: commitFixture.exec },
    )
    cleanups.push(() => commitService.dispose())

    await commitService.commitChanges(commitFixture.repo, 'rename a to b', ['b'])
    expect(gitShow(commitFixture.repo, 'HEAD:a')).toBeNull()
    expect(gitShow(commitFixture.repo, 'HEAD:b')).toBe('original')
    expect(gitSync(commitFixture.repo, 'status', '--short')).toBe('')

    const discardFixture = await createRepoFixture()
    cleanups.push(() => discardFixture.cleanup())
    gitSync(discardFixture.repo, 'mv', 'a', 'b')

    const discardService = createGitService(
      { env: ENV, log: () => {} },
      { exec: discardFixture.exec },
    )
    cleanups.push(() => discardService.dispose())

    await discardService.discardChanges(discardFixture.repo, ['b'])
    await expect(lstat(path.join(discardFixture.repo, 'b'))).rejects.toThrow()
    expect(await readFile(path.join(discardFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(discardFixture.repo, 'status', '--short')).toBe('')
  })

  it('blocks intent-to-add and ignored files occupying oldPath unless explicitly selected', async () => {
    // Intent-to-add (`git add -N a`) shows up as `1 .A` alongside `2 R. b\0a\0`.
    const itaFixture = await createRepoFixture()
    cleanups.push(() => itaFixture.cleanup())
    gitSync(itaFixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(itaFixture.repo, 'a'), 'intent-to-add\n')
    gitSync(itaFixture.repo, 'add', '-N', 'a')

    const itaService = createGitService({ env: ENV, log: () => {} }, { exec: itaFixture.exec })
    cleanups.push(() => itaService.dispose())

    await expect(itaService.commitChanges(itaFixture.repo, 'only b', ['b'])).rejects.toThrow(
      /Cannot commit b alone.*a/i,
    )
    await expect(itaService.discardChanges(itaFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    expect(await readFile(path.join(itaFixture.repo, 'a'), 'utf8')).toBe('intent-to-add\n')

    await itaService.commitChanges(itaFixture.repo, 'both', ['b', 'a'])
    expect(gitShow(itaFixture.repo, 'HEAD:a')).toBe('intent-to-add')
    expect(gitShow(itaFixture.repo, 'HEAD:b')).toBe('original')

    // Ignored file at oldPath is hidden from `git status` but still on disk.
    const ignoredFixture = await createRepoFixture({ '.gitignore': 'a\n', a: 'original\n' })
    cleanups.push(() => ignoredFixture.cleanup())
    gitSync(ignoredFixture.repo, 'mv', 'a', 'b')
    await writeFile(path.join(ignoredFixture.repo, 'a'), 'ignored-local\n')

    const ignoredService = createGitService(
      { env: ENV, log: () => {} },
      { exec: ignoredFixture.exec },
    )
    cleanups.push(() => ignoredService.dispose())

    await expect(
      ignoredService.commitChanges(ignoredFixture.repo, 'only b', ['b']),
    ).rejects.toThrow(/Cannot commit b alone.*a/i)
    await expect(ignoredService.discardChanges(ignoredFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    expect(await readFile(path.join(ignoredFixture.repo, 'a'), 'utf8')).toBe('ignored-local\n')
    expect(gitShow(ignoredFixture.repo, 'HEAD:a')).toBe('original')
  })

  it('guards directories occupying oldPath unless every descendant file is selected', async () => {
    const commitFixture = await createRepoFixture()
    cleanups.push(() => commitFixture.cleanup())
    gitSync(commitFixture.repo, 'mv', 'a', 'b')
    await mkdir(path.join(commitFixture.repo, 'a'))
    await writeFile(path.join(commitFixture.repo, 'a', 'sub1'), 's1\n')
    await writeFile(path.join(commitFixture.repo, 'a', 'sub2'), 's2\n')

    const commitService = createGitService(
      { env: ENV, log: () => {} },
      { exec: commitFixture.exec },
    )
    cleanups.push(() => commitService.dispose())

    await expect(commitService.commitChanges(commitFixture.repo, 'only b', ['b'])).rejects.toThrow(
      /Cannot commit b alone.*a/i,
    )
    await expect(
      commitService.commitChanges(commitFixture.repo, 'partial dir', ['b', 'a/sub1']),
    ).rejects.toThrow(/Cannot commit b alone.*a/i)
    await expect(commitService.discardChanges(commitFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    await expect(commitService.discardChanges(commitFixture.repo, ['b', 'a/sub1'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    expect(await readFile(path.join(commitFixture.repo, 'a', 'sub2'), 'utf8')).toBe('s2\n')

    // Selecting all descendants inside `a/` allows committing cleanly.
    await commitService.commitChanges(commitFixture.repo, 'all', ['b', 'a/sub1', 'a/sub2'])
    expect(gitShow(commitFixture.repo, 'HEAD:b')).toBe('original')
    expect(gitShow(commitFixture.repo, 'HEAD:a/sub1')).toBe('s1')
    expect(gitShow(commitFixture.repo, 'HEAD:a/sub2')).toBe('s2')
    expect(gitSync(commitFixture.repo, 'status', '--short')).toBe('')

    // Selecting all descendants inside `a/` allows discarding cleanly too.
    const discardFixture = await createRepoFixture()
    cleanups.push(() => discardFixture.cleanup())
    gitSync(discardFixture.repo, 'mv', 'a', 'b')
    await mkdir(path.join(discardFixture.repo, 'a'))
    await writeFile(path.join(discardFixture.repo, 'a', 'sub1'), 's1\n')
    await writeFile(path.join(discardFixture.repo, 'a', 'sub2'), 's2\n')

    const discardService = createGitService(
      { env: ENV, log: () => {} },
      { exec: discardFixture.exec },
    )
    cleanups.push(() => discardService.dispose())

    await discardService.discardChanges(discardFixture.repo, ['b', 'a/sub1', 'a/sub2'])
    expect(await readFile(path.join(discardFixture.repo, 'a'), 'utf8')).toBe('original\n')
    await expect(lstat(path.join(discardFixture.repo, 'b'))).rejects.toThrow()
    expect(gitSync(discardFixture.repo, 'status', '--short')).toBe('')
  })

  it('guards an unselected file blocking an ancestor of oldPath', async () => {
    const commitFixture = await createRepoFixture({ 'dir/a': 'original\n' })
    cleanups.push(() => commitFixture.cleanup())
    gitSync(commitFixture.repo, 'mv', 'dir/a', 'b')
    await rm(path.join(commitFixture.repo, 'dir'), { recursive: true, force: true })
    await writeFile(path.join(commitFixture.repo, 'dir'), 'blocker\n')

    const commitService = createGitService(
      { env: ENV, log: () => {} },
      { exec: commitFixture.exec },
    )
    cleanups.push(() => commitService.dispose())

    await expect(commitService.commitChanges(commitFixture.repo, 'only b', ['b'])).rejects.toThrow(
      /Cannot commit b alone.*dir.*dir\/a/i,
    )
    await expect(commitService.discardChanges(commitFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*dir\/a.*dir/i,
    )
    expect(await readFile(path.join(commitFixture.repo, 'dir'), 'utf8')).toBe('blocker\n')

    await commitService.commitChanges(commitFixture.repo, 'both', ['b', 'dir'])
    expect(gitShow(commitFixture.repo, 'HEAD:b')).toBe('original')
    expect(gitShow(commitFixture.repo, 'HEAD:dir')).toBe('blocker')
    expect(gitShow(commitFixture.repo, 'HEAD:dir/a')).toBeNull()

    const discardFixture = await createRepoFixture({ 'dir/a': 'original\n' })
    cleanups.push(() => discardFixture.cleanup())
    gitSync(discardFixture.repo, 'mv', 'dir/a', 'b')
    await rm(path.join(discardFixture.repo, 'dir'), { recursive: true, force: true })
    await writeFile(path.join(discardFixture.repo, 'dir'), 'blocker\n')

    const discardService = createGitService(
      { env: ENV, log: () => {} },
      { exec: discardFixture.exec },
    )
    cleanups.push(() => discardService.dispose())

    await discardService.discardChanges(discardFixture.repo, ['b', 'dir'])
    expect(await readFile(path.join(discardFixture.repo, 'dir', 'a'), 'utf8')).toBe('original\n')
    await expect(lstat(path.join(discardFixture.repo, 'b'))).rejects.toThrow()
    expect(gitSync(discardFixture.repo, 'status', '--short')).toBe('')
  })

  it('rejects hard links and dangling symlinks occupying oldPath when unselected', async () => {
    const hardlinkFixture = await createRepoFixture()
    cleanups.push(() => hardlinkFixture.cleanup())
    gitSync(hardlinkFixture.repo, 'mv', 'a', 'b')
    await link(path.join(hardlinkFixture.repo, 'b'), path.join(hardlinkFixture.repo, 'a'))

    const hardlinkService = createGitService(
      { env: ENV, log: () => {} },
      { exec: hardlinkFixture.exec },
    )
    cleanups.push(() => hardlinkService.dispose())

    await expect(
      hardlinkService.commitChanges(hardlinkFixture.repo, 'only b', ['b']),
    ).rejects.toThrow(/Cannot commit b alone.*a/i)
    await expect(hardlinkService.discardChanges(hardlinkFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )

    const symlinkFixture = await createRepoFixture()
    cleanups.push(() => symlinkFixture.cleanup())
    gitSync(symlinkFixture.repo, 'mv', 'a', 'b')
    await symlink('/nonexistent-kettu-7528-target', path.join(symlinkFixture.repo, 'a'))

    const symlinkService = createGitService(
      { env: ENV, log: () => {} },
      { exec: symlinkFixture.exec },
    )
    cleanups.push(() => symlinkService.dispose())

    await expect(
      symlinkService.commitChanges(symlinkFixture.repo, 'only b', ['b']),
    ).rejects.toThrow(/Cannot commit b alone.*a/i)
    await expect(symlinkService.discardChanges(symlinkFixture.repo, ['b'])).rejects.toThrow(
      /Cannot discard b alone.*a/i,
    )
    expect(await readlink(path.join(symlinkFixture.repo, 'a'))).toBe(
      '/nonexistent-kettu-7528-target',
    )
  })

  it('allows self-nested renames (a -> a/sub and a/sub -> a) while guarding extra unselected siblings', async () => {
    const intoDir = await createRepoFixture()
    cleanups.push(() => intoDir.cleanup())
    gitSync(intoDir.repo, 'rm', '-q', 'a')
    await mkdir(path.join(intoDir.repo, 'a'))
    await writeFile(path.join(intoDir.repo, 'a', 'sub'), 'original\n')
    gitSync(intoDir.repo, 'add', 'a/sub')

    const intoDirService = createGitService({ env: ENV, log: () => {} }, { exec: intoDir.exec })
    cleanups.push(() => intoDirService.dispose())

    // With an unselected sibling inside `a/`, both commit and discard refuse.
    await writeFile(path.join(intoDir.repo, 'a', 'extra'), 'unselected\n')
    await expect(intoDirService.commitChanges(intoDir.repo, 'only sub', ['a/sub'])).rejects.toThrow(
      /Cannot commit a\/sub alone.*a/i,
    )
    await expect(intoDirService.discardChanges(intoDir.repo, ['a/sub'])).rejects.toThrow(
      /Cannot discard a\/sub alone.*a/i,
    )
    expect(await readFile(path.join(intoDir.repo, 'a', 'extra'), 'utf8')).toBe('unselected\n')

    // Once the unselected sibling is removed, committing `a/sub` succeeds cleanly.
    await rm(path.join(intoDir.repo, 'a', 'extra'))
    await intoDirService.commitChanges(intoDir.repo, 'move into dir', ['a/sub'])
    expect(gitShow(intoDir.repo, 'HEAD:a/sub')).toBe('original')
    expect(gitSync(intoDir.repo, 'status', '--short')).toBe('')

    // Reverse: `a/sub -> a` (file replacing its parent directory).
    const outOfDir = await createRepoFixture({ 'a/sub': 'original\n' })
    cleanups.push(() => outOfDir.cleanup())
    gitSync(outOfDir.repo, 'rm', '-q', 'a/sub')
    await rm(path.join(outOfDir.repo, 'a'), { recursive: true, force: true })
    await writeFile(path.join(outOfDir.repo, 'a'), 'original\n')
    gitSync(outOfDir.repo, 'add', 'a')

    const outOfDirService = createGitService({ env: ENV, log: () => {} }, { exec: outOfDir.exec })
    cleanups.push(() => outOfDirService.dispose())

    await outOfDirService.discardChanges(outOfDir.repo, ['a'])
    expect(await readFile(path.join(outOfDir.repo, 'a', 'sub'), 'utf8')).toBe('original\n')
    expect(gitSync(outOfDir.repo, 'status', '--short')).toBe('')
  })

  it('handles case-only renames and case-folded oldPath collisions on case-insensitive filesystems', async () => {
    const fixture = await createRepoFixture({ 'foo.txt': 'original\n' })
    cleanups.push(() => fixture.cleanup())

    if (!(await isCaseInsensitiveDir(fixture.repo))) return

    // Case-only rename `foo.txt -> Foo.txt` is allowed to discard cleanly.
    gitSync(fixture.repo, 'mv', 'foo.txt', 'Foo.txt')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.discardChanges(fixture.repo, ['Foo.txt'])
    expect((await readdir(fixture.repo)).filter((entry) => entry !== '.git')).toEqual(['foo.txt'])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('original\n')

    // Distinct new file with different casing (`FOO.txt`) occupying `foo.txt` is blocked when unselected.
    gitSync(fixture.repo, 'mv', 'foo.txt', 'bar.txt')
    await writeFile(path.join(fixture.repo, 'FOO.txt'), 'unselected-case\n')

    await expect(service.commitChanges(fixture.repo, 'only bar', ['bar.txt'])).rejects.toThrow(
      /Cannot commit bar\.txt alone.*foo\.txt/i,
    )
    await expect(service.discardChanges(fixture.repo, ['bar.txt'])).rejects.toThrow(
      /Cannot discard bar\.txt alone.*foo\.txt/i,
    )
    expect(await readFile(path.join(fixture.repo, 'FOO.txt'), 'utf8')).toBe('unselected-case\n')

    // Selecting both `bar.txt` and `FOO.txt` allows discarding cleanly.
    await service.discardChanges(fixture.repo, ['bar.txt', 'FOO.txt'])
    expect((await readdir(fixture.repo)).filter((entry) => entry !== '.git')).toEqual(['foo.txt'])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('original\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('')
  })
})

// On a case-sensitive disk these are ordinary renames, which have to end the same.
describe('committing a rename that only changes the case (#10632)', { timeout: 30_000 }, () => {
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  async function recased() {
    const fixture = await createRepoFixture({
      'readme.md': 'sample\n',
      'docs/other': 'other\n',
      'docs/staged': 'staged\n',
      gone: 'gone\n',
    })
    cleanups.push(() => fixture.cleanup())
    const { repo } = fixture
    gitSync(repo, 'mv', 'readme.md', 'README.md')
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())
    return { repo, service }
  }
  const tree = (repo: string): string[] =>
    gitSync(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')

  it('leaves only the new name in the commit', async () => {
    const { repo, service } = await recased()
    await service.commitChanges(repo, 'Rename', ['README.md'])
    expect(tree(repo)).toEqual(['README.md', 'docs/other', 'docs/staged', 'gone'])
    expect(gitShow(repo, 'HEAD:README.md')).toBe('sample')
    expect(gitShortStatus(repo)).toBe('')
  })

  it('takes the other selected files along and leaves the rest as it was', async () => {
    const { repo, service } = await recased()
    await writeFile(path.join(repo, 'README.md'), 'sample\nmore\n')
    gitSync(repo, 'update-index', '--chmod=+x', 'README.md')
    await chmod(path.join(repo, 'README.md'), 0o755)
    await writeFile(path.join(repo, 'docs/staged'), 'staged\nindex\n')
    gitSync(repo, 'add', 'docs/staged')
    await writeFile(path.join(repo, 'docs/staged'), 'staged\nindex\ndisk\n')
    await writeFile(path.join(repo, 'docs/other'), 'other\nmore\n')
    await writeFile(path.join(repo, 'new'), 'new\n')
    await writeFile(path.join(repo, 'left'), 'left\n')
    gitSync(repo, 'add', 'left')
    await rm(path.join(repo, 'gone'))

    await service.commitChanges(repo, 'Rename', ['README.md', 'new', 'gone', 'docs/other'])
    expect(tree(repo)).toEqual(['README.md', 'docs/other', 'docs/staged', 'new'])
    expect(gitShow(repo, 'HEAD:README.md')).toBe('sample\nmore')
    expect(gitSync(repo, 'ls-tree', 'HEAD', 'README.md')).toMatch(/^100755 /)
    expect(gitShow(repo, 'HEAD:docs/other')).toBe('other\nmore')
    expect(gitShow(repo, 'HEAD:docs/staged')).toBe('staged')
    expect(gitShow(repo, ':docs/staged')).toBe('staged\nindex')
    expect(gitShortStatus(repo)).toBe('MM docs/staged\nA  left')
  })

  it('changes nothing when a hook refuses the commit', async () => {
    const { repo, service } = await recased()
    await writeFile(path.join(repo, 'new'), 'new\n')
    await writeFile(path.join(repo, 'left'), 'left\n')
    gitSync(repo, 'add', 'left')
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    await mkdir(path.dirname(hook), { recursive: true })
    await writeFile(hook, '#!/bin/sh\necho refused >&2\nexit 1\n')
    await chmod(hook, 0o755)
    const before = gitShortStatus(repo)

    await expect(service.commitChanges(repo, 'Rename', ['README.md', 'new'])).rejects.toThrow(
      /refused/,
    )
    expect(gitShortStatus(repo)).toBe(before)
    expect(tree(repo)).toContain('readme.md')
  })

  it('commits it when git lists it as a deleted and an added file', async () => {
    const { repo, service } = await recased()
    await writeFile(path.join(repo, 'README.md'), 'nothing like it was before\n'.repeat(20))
    gitSync(repo, 'add', 'README.md')
    await service.commitChanges(repo, 'Rename', ['readme.md', 'README.md'])
    expect(tree(repo)).toEqual(['README.md', 'docs/other', 'docs/staged', 'gone'])
    expect(gitShortStatus(repo)).toBe('')
  })

  it('leaves the refusal of a partial commit during a merge to git', async () => {
    const { repo, service } = await recased()
    await writeFile(
      path.join(repo, '.git', 'MERGE_HEAD'),
      `${gitSync(repo, 'rev-parse', 'HEAD')}\n`,
    )
    await expect(service.commitChanges(repo, 'Rename', ['README.md'])).rejects.toThrow(/merge/)
    expect(gitShortStatus(repo)).toBe('R  readme.md -> README.md')
  })
})

describe('discarding deleted files with path occupancy conflicts (#7529)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('refuses to discard a deleted file when a same-name directory holds unselected untracked files', async () => {
    const fixture = await createRepoFixture({ a: 'original\n', keep: 'k0\n' })
    cleanups.push(() => fixture.cleanup())

    await rm(path.join(fixture.repo, 'a'))
    await mkdir(path.join(fixture.repo, 'a'))
    await writeFile(path.join(fixture.repo, 'a', 'local'), 'unselected\n')
    await writeFile(path.join(fixture.repo, 'other'), 'other-untracked\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.discardChanges(fixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    // Atomically refuses multi-file discard before any write runs on `other`.
    await expect(service.discardChanges(fixture.repo, ['other', 'a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )

    const writeCalls = fixture.calls.filter(
      (call) =>
        call.file === 'git' &&
        call.args.some((arg) => arg === 'rm' || arg === 'restore' || arg === 'clean'),
    )
    expect(writeCalls).toEqual([])
    expect(await readFile(path.join(fixture.repo, 'a', 'local'), 'utf8')).toBe('unselected\n')
    expect(await readFile(path.join(fixture.repo, 'other'), 'utf8')).toBe('other-untracked\n')
    expect(gitSync(fixture.repo, 'status', '--short', '--untracked-files=all')).toBe(
      'D a\n?? a/local\n?? other',
    )

    // Staged deletion replaced by a same-name directory is blocked too.
    const stagedFixture = await createRepoFixture()
    cleanups.push(() => stagedFixture.cleanup())
    gitSync(stagedFixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(stagedFixture.repo, 'a'))
    await writeFile(path.join(stagedFixture.repo, 'a', 'local'), 'unselected\n')

    const stagedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: stagedFixture.exec },
    )
    cleanups.push(() => stagedService.dispose())

    await expect(stagedService.discardChanges(stagedFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(await readFile(path.join(stagedFixture.repo, 'a', 'local'), 'utf8')).toBe('unselected\n')

    // Direct `discardFiles` callers are guarded before any git command runs.
    const directCalls: { file: string; args: readonly string[] }[] = []
    const directExec: Exec = (file, args, opts) => {
      directCalls.push({ file, args: [...args] })
      return stagedFixture.exec(file, args, opts)
    }
    await expect(
      discardFiles(directExec, stagedFixture.repo, [
        { path: 'a', oldPath: null, status: 'deleted', insertions: null, deletions: null },
      ]),
    ).rejects.toThrow(/Cannot discard a alone.*a/i)
    expect(directCalls).toEqual([])
    expect(await readFile(path.join(stagedFixture.repo, 'a', 'local'), 'utf8')).toBe('unselected\n')
  })

  it('requires every descendant file (and no empty folders) inside the same-name directory to be selected', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await rm(path.join(fixture.repo, 'a'))
    await mkdir(path.join(fixture.repo, 'a', 'nested'), { recursive: true })
    await mkdir(path.join(fixture.repo, 'a', 'empty'))
    await writeFile(path.join(fixture.repo, 'a', 'sub1'), 's1\n')
    await writeFile(path.join(fixture.repo, 'a', 'nested', 'sub2'), 's2\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(service.discardChanges(fixture.repo, ['a', 'a/sub1'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    // Even with both files selected, the empty subdirectory cannot be covered by git status.
    await expect(
      service.discardChanges(fixture.repo, ['a', 'a/sub1', 'a/nested/sub2']),
    ).rejects.toThrow(/Cannot discard a alone.*a/i)
    expect(await readFile(path.join(fixture.repo, 'a', 'nested', 'sub2'), 'utf8')).toBe('s2\n')

    // Once the empty directory is removed and all descendants are selected, discard succeeds.
    await rm(path.join(fixture.repo, 'a', 'empty'), { recursive: true })
    await service.discardChanges(fixture.repo, ['a', 'a/sub1', 'a/nested/sub2'])
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('')

    // A standalone empty directory replacing a deleted file is also blocked.
    const emptyDirFixture = await createRepoFixture()
    cleanups.push(() => emptyDirFixture.cleanup())
    await rm(path.join(emptyDirFixture.repo, 'a'))
    await mkdir(path.join(emptyDirFixture.repo, 'a'))

    const emptyDirService = createGitService(
      { env: ENV, log: () => {} },
      { exec: emptyDirFixture.exec },
    )
    cleanups.push(() => emptyDirService.dispose())

    await expect(emptyDirService.discardChanges(emptyDirFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect((await lstat(path.join(emptyDirFixture.repo, 'a'))).isDirectory()).toBe(true)
  })

  it('guards staged, intent-to-add, ignored, and index-only files in a same-name directory', async () => {
    // Staged file (`1 A.`) inside same-name directory `a/`.
    const stagedFixture = await createRepoFixture()
    cleanups.push(() => stagedFixture.cleanup())
    gitSync(stagedFixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(stagedFixture.repo, 'a'))
    await writeFile(path.join(stagedFixture.repo, 'a', 'staged'), 'staged-content\n')
    gitSync(stagedFixture.repo, 'add', 'a/staged')

    const stagedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: stagedFixture.exec },
    )
    cleanups.push(() => stagedService.dispose())

    await expect(stagedService.discardChanges(stagedFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(await readFile(path.join(stagedFixture.repo, 'a', 'staged'), 'utf8')).toBe(
      'staged-content\n',
    )
    expect(gitSync(stagedFixture.repo, 'status', '--short')).toBe('D  a\nA  a/staged')

    await stagedService.discardChanges(stagedFixture.repo, ['a', 'a/staged'])
    expect(await readFile(path.join(stagedFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(stagedFixture.repo, 'status', '--short')).toBe('')

    // Intent-to-add (`git add -N`, `1 .A`) inside same-name directory `a/`.
    const itaFixture = await createRepoFixture()
    cleanups.push(() => itaFixture.cleanup())
    gitSync(itaFixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(itaFixture.repo, 'a'))
    await writeFile(path.join(itaFixture.repo, 'a', 'ita'), 'intent-to-add\n')
    gitSync(itaFixture.repo, 'add', '-N', 'a/ita')

    const itaService = createGitService({ env: ENV, log: () => {} }, { exec: itaFixture.exec })
    cleanups.push(() => itaService.dispose())

    await expect(itaService.discardChanges(itaFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(await readFile(path.join(itaFixture.repo, 'a', 'ita'), 'utf8')).toBe('intent-to-add\n')

    await itaService.discardChanges(itaFixture.repo, ['a', 'a/ita'])
    expect(await readFile(path.join(itaFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(itaFixture.repo, 'status', '--short')).toBe('')

    // Ignored file inside same-name directory `a/` is hidden from `git status` but kept safe.
    const ignoredFixture = await createRepoFixture({
      '.gitignore': '*.log\nign\n',
      a: 'original\n',
      ign: 'tracked-ign\n',
    })
    cleanups.push(() => ignoredFixture.cleanup())
    await rm(path.join(ignoredFixture.repo, 'a'))
    await mkdir(path.join(ignoredFixture.repo, 'a'))
    await writeFile(path.join(ignoredFixture.repo, 'a', 'visible'), 'vis\n')
    await writeFile(path.join(ignoredFixture.repo, 'a', 'secret.log'), 'ignored-secret\n')
    gitSync(ignoredFixture.repo, 'rm', '--cached', '-q', 'ign')
    await writeFile(path.join(ignoredFixture.repo, 'ign'), 'local-ignored\n')

    const ignoredService = createGitService(
      { env: ENV, log: () => {} },
      { exec: ignoredFixture.exec },
    )
    cleanups.push(() => ignoredService.dispose())

    await expect(ignoredService.discardChanges(ignoredFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    await expect(
      ignoredService.discardChanges(ignoredFixture.repo, ['a', 'a/visible']),
    ).rejects.toThrow(/Cannot discard a alone.*a/i)
    expect(await readFile(path.join(ignoredFixture.repo, 'a', 'secret.log'), 'utf8')).toBe(
      'ignored-secret\n',
    )

    // Ignored file still on disk at the deleted path itself (`git rm --cached ign`) is also guarded.
    await expect(ignoredService.discardChanges(ignoredFixture.repo, ['ign'])).rejects.toThrow(
      /Cannot discard ign alone.*ign/i,
    )
    expect(await readFile(path.join(ignoredFixture.repo, 'ign'), 'utf8')).toBe('local-ignored\n')

    // Index-only staged descendant (`1 AD a/staged`, removed from worktree) is protected too.
    const indexOnlyFixture = await createRepoFixture()
    cleanups.push(() => indexOnlyFixture.cleanup())
    gitSync(indexOnlyFixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(indexOnlyFixture.repo, 'a'))
    await writeFile(path.join(indexOnlyFixture.repo, 'a', 'staged'), 'index-only\n')
    gitSync(indexOnlyFixture.repo, 'add', 'a/staged')
    await rm(path.join(indexOnlyFixture.repo, 'a'), { recursive: true })

    const indexOnlyService = createGitService(
      { env: ENV, log: () => {} },
      { exec: indexOnlyFixture.exec },
    )
    cleanups.push(() => indexOnlyService.dispose())

    await expect(indexOnlyService.discardChanges(indexOnlyFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(gitShow(indexOnlyFixture.repo, ':a/staged')).toBe('index-only')

    await indexOnlyService.discardChanges(indexOnlyFixture.repo, ['a', 'a/staged'])
    expect(await readFile(path.join(indexOnlyFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(indexOnlyFixture.repo, 'status', '--short')).toBe('')
  })

  it('guards symlinks inside same-name directories, deleted symlinks, and symlink ancestors without following them', async () => {
    const extRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-ext-')))
    cleanups.push(() => rm(extRoot, { recursive: true, force: true }))
    await writeFile(path.join(extRoot, 'keep'), 'external-data\n')

    // Dangling symlink and directory symlink inside same-name directory `a/`.
    const insideFixture = await createRepoFixture()
    cleanups.push(() => insideFixture.cleanup())
    await rm(path.join(insideFixture.repo, 'a'))
    await mkdir(path.join(insideFixture.repo, 'a'))
    await symlink('/nonexistent-kettu-7529-target', path.join(insideFixture.repo, 'a', 'broken'))
    await symlink(extRoot, path.join(insideFixture.repo, 'a', 'dirlink'))

    const insideService = createGitService(
      { env: ENV, log: () => {} },
      { exec: insideFixture.exec },
    )
    cleanups.push(() => insideService.dispose())

    await expect(insideService.discardChanges(insideFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    await expect(
      insideService.discardChanges(insideFixture.repo, ['a', 'a/broken']),
    ).rejects.toThrow(/Cannot discard a alone.*a/i)
    expect(await readlink(path.join(insideFixture.repo, 'a', 'broken'))).toBe(
      '/nonexistent-kettu-7529-target',
    )
    expect(await readlink(path.join(insideFixture.repo, 'a', 'dirlink'))).toBe(extRoot)
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')

    await insideService.discardChanges(insideFixture.repo, ['a', 'a/broken', 'a/dirlink'])
    expect(await readFile(path.join(insideFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')
    expect(gitSync(insideFixture.repo, 'status', '--short')).toBe('')

    // Tracked symlink in HEAD deleted and replaced by same-name directory `a/local`.
    const headLinkFixture = await createRepoFixture({ target: 'tgt\n' })
    cleanups.push(() => headLinkFixture.cleanup())
    await symlink('target', path.join(headLinkFixture.repo, 'a'))
    gitSync(headLinkFixture.repo, 'add', 'a')
    gitSync(headLinkFixture.repo, 'commit', '-q', '-m', 'Add symlink')
    await rm(path.join(headLinkFixture.repo, 'a'))
    await mkdir(path.join(headLinkFixture.repo, 'a'))
    await writeFile(path.join(headLinkFixture.repo, 'a', 'local'), 'keep-me\n')

    const headLinkService = createGitService(
      { env: ENV, log: () => {} },
      { exec: headLinkFixture.exec },
    )
    cleanups.push(() => headLinkService.dispose())

    await expect(headLinkService.discardChanges(headLinkFixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(await readFile(path.join(headLinkFixture.repo, 'a', 'local'), 'utf8')).toBe('keep-me\n')

    await headLinkService.discardChanges(headLinkFixture.repo, ['a', 'a/local'])
    expect((await lstat(path.join(headLinkFixture.repo, 'a'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(headLinkFixture.repo, 'a'))).toBe('target')

    // Symlink to external directory replacing ancestor `dir` of deleted `dir/a`.
    const ancestorLinkFixture = await createRepoFixture({ 'dir/a': 'original\n' })
    cleanups.push(() => ancestorLinkFixture.cleanup())
    await rm(path.join(ancestorLinkFixture.repo, 'dir'), { recursive: true })
    await symlink(extRoot, path.join(ancestorLinkFixture.repo, 'dir'))

    const ancestorLinkService = createGitService(
      { env: ENV, log: () => {} },
      { exec: ancestorLinkFixture.exec },
    )
    cleanups.push(() => ancestorLinkService.dispose())

    await expect(
      ancestorLinkService.discardChanges(ancestorLinkFixture.repo, ['dir/a']),
    ).rejects.toThrow(/Cannot discard dir\/a alone.*dir/i)
    expect((await lstat(path.join(ancestorLinkFixture.repo, 'dir'))).isSymbolicLink()).toBe(true)
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')

    await ancestorLinkService.discardChanges(ancestorLinkFixture.repo, ['dir/a', 'dir'])
    expect(await readFile(path.join(ancestorLinkFixture.repo, 'dir', 'a'), 'utf8')).toBe(
      'original\n',
    )
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')
    expect(gitSync(ancestorLinkFixture.repo, 'status', '--short')).toBe('')
  })

  it('guards files (untracked, staged, ignored, and index-only) blocking an ancestor of a deleted file', async () => {
    const untrackedFixture = await createRepoFixture({ 'dir/sub/a': 'original\n' })
    cleanups.push(() => untrackedFixture.cleanup())
    await rm(path.join(untrackedFixture.repo, 'dir'), { recursive: true })
    await writeFile(path.join(untrackedFixture.repo, 'dir'), 'blocker\n')

    const untrackedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: untrackedFixture.exec },
    )
    cleanups.push(() => untrackedService.dispose())

    await expect(
      untrackedService.discardChanges(untrackedFixture.repo, ['dir/sub/a']),
    ).rejects.toThrow(/Cannot discard dir\/sub\/a alone.*dir/i)
    expect(await readFile(path.join(untrackedFixture.repo, 'dir'), 'utf8')).toBe('blocker\n')

    await untrackedService.discardChanges(untrackedFixture.repo, ['dir/sub/a', 'dir'])
    expect(await readFile(path.join(untrackedFixture.repo, 'dir', 'sub', 'a'), 'utf8')).toBe(
      'original\n',
    )
    expect(gitSync(untrackedFixture.repo, 'status', '--short')).toBe('')

    // Staged ancestor file (`1 A.` and index-only `1 AD`) blocking `dir/a`.
    const stagedFixture = await createRepoFixture({ 'dir/a': 'original\n' })
    cleanups.push(() => stagedFixture.cleanup())
    gitSync(stagedFixture.repo, 'rm', '-q', 'dir/a')
    await rm(path.join(stagedFixture.repo, 'dir'), { recursive: true, force: true })
    await writeFile(path.join(stagedFixture.repo, 'dir'), 'staged-blocker\n')
    gitSync(stagedFixture.repo, 'add', 'dir')

    const stagedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: stagedFixture.exec },
    )
    cleanups.push(() => stagedService.dispose())

    await expect(stagedService.discardChanges(stagedFixture.repo, ['dir/a'])).rejects.toThrow(
      /Cannot discard dir\/a alone.*dir/i,
    )
    // Remove `dir` from worktree so it exists only in the index (`1 AD`).
    await rm(path.join(stagedFixture.repo, 'dir'))
    await expect(stagedService.discardChanges(stagedFixture.repo, ['dir/a'])).rejects.toThrow(
      /Cannot discard dir\/a alone.*dir/i,
    )
    expect(gitShow(stagedFixture.repo, ':dir')).toBe('staged-blocker')

    await stagedService.discardChanges(stagedFixture.repo, ['dir/a', 'dir'])
    expect(await readFile(path.join(stagedFixture.repo, 'dir', 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(stagedFixture.repo, 'status', '--short')).toBe('')

    // Ignored ancestor file blocking `dir/a`.
    const ignoredFixture = await createRepoFixture({ '.gitignore': 'dir\n', 'dir/a': 'original\n' })
    cleanups.push(() => ignoredFixture.cleanup())
    await rm(path.join(ignoredFixture.repo, 'dir'), { recursive: true })
    await writeFile(path.join(ignoredFixture.repo, 'dir'), 'ignored-blocker\n')

    const ignoredService = createGitService(
      { env: ENV, log: () => {} },
      { exec: ignoredFixture.exec },
    )
    cleanups.push(() => ignoredService.dispose())

    await expect(ignoredService.discardChanges(ignoredFixture.repo, ['dir/a'])).rejects.toThrow(
      /Cannot discard dir\/a alone.*dir/i,
    )
    expect(await readFile(path.join(ignoredFixture.repo, 'dir'), 'utf8')).toBe('ignored-blocker\n')
  })

  it('guards case-folded directory, file, and ancestor collisions on case-insensitive filesystems', async () => {
    const fixture = await createRepoFixture({
      '.gitignore': 'ign.txt\n',
      a: 'orig-a\n',
      'foo.txt': 'orig-foo\n',
      'ign.txt': 'orig-ign\n',
      'dir/item': 'orig-item\n',
    })
    cleanups.push(() => fixture.cleanup())

    if (!(await isCaseInsensitiveDir(fixture.repo))) return

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Deleted `a` replaced by uppercase directory `A/local` (untracked) and `A/sub` (staged).
    gitSync(fixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(fixture.repo, 'A'))
    await writeFile(path.join(fixture.repo, 'A', 'local'), 'upper-untracked\n')
    await writeFile(path.join(fixture.repo, 'A', 'sub'), 'upper-staged\n')
    gitSync(fixture.repo, 'add', 'A/sub')

    await expect(service.discardChanges(fixture.repo, ['a'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    await expect(service.discardChanges(fixture.repo, ['a', 'A/local'])).rejects.toThrow(
      /Cannot discard a alone.*a/i,
    )
    expect(await readFile(path.join(fixture.repo, 'A', 'local'), 'utf8')).toBe('upper-untracked\n')
    expect(await readFile(path.join(fixture.repo, 'A', 'sub'), 'utf8')).toBe('upper-staged\n')

    await service.discardChanges(fixture.repo, ['a', 'A/local', 'A/sub'])
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('orig-a\n')

    // Deleted `foo.txt` replaced by uppercase untracked file `FOO.txt`: discarding only `foo.txt`
    // restores the index entry while preserving `FOO.txt`, and discarding both restores HEAD.
    gitSync(fixture.repo, 'rm', '-q', 'foo.txt')
    await writeFile(path.join(fixture.repo, 'FOO.txt'), 'upper-file\n')

    await service.discardChanges(fixture.repo, ['foo.txt'])
    expect(await readFile(path.join(fixture.repo, 'FOO.txt'), 'utf8')).toBe('upper-file\n')
    expect(gitShow(fixture.repo, ':foo.txt')).toBe('orig-foo')
    expect(gitShortStatus(fixture.repo)).toBe(' M foo.txt')

    gitSync(fixture.repo, 'rm', '-q', '-f', 'foo.txt')
    await writeFile(path.join(fixture.repo, 'FOO.txt'), 'upper-file\n')
    await service.discardChanges(fixture.repo, ['foo.txt', 'FOO.txt'])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('orig-foo\n')

    // Deleted `ign.txt` replaced by uppercase ignored file `IGN.txt` is still blocked.
    gitSync(fixture.repo, 'rm', '-q', 'ign.txt')
    await writeFile(path.join(fixture.repo, 'IGN.txt'), 'upper-ignored\n')

    await expect(service.discardChanges(fixture.repo, ['ign.txt'])).rejects.toThrow(
      /Cannot discard ign\.txt alone.*ign\.txt/i,
    )
    expect(await readFile(path.join(fixture.repo, 'IGN.txt'), 'utf8')).toBe('upper-ignored\n')
    await rm(path.join(fixture.repo, 'IGN.txt'))
    await service.discardChanges(fixture.repo, ['ign.txt'])
    expect(await readFile(path.join(fixture.repo, 'ign.txt'), 'utf8')).toBe('orig-ign\n')

    // Deleted `foo.txt` replaced by uppercase staged file `FOO.txt`.
    gitSync(fixture.repo, 'rm', '-q', 'foo.txt')
    await writeFile(path.join(fixture.repo, 'FOO.txt'), 'upper-staged-file\n')
    gitSync(fixture.repo, 'add', 'FOO.txt')

    await expect(service.discardChanges(fixture.repo, ['foo.txt'])).rejects.toThrow(
      /Cannot discard foo\.txt alone.*foo\.txt/i,
    )
    expect(await readFile(path.join(fixture.repo, 'FOO.txt'), 'utf8')).toBe('upper-staged-file\n')

    await service.discardChanges(fixture.repo, ['foo.txt', 'FOO.txt'])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('orig-foo\n')

    // Deleted `dir/item` blocked by uppercase ancestor file `DIR`.
    await rm(path.join(fixture.repo, 'dir'), { recursive: true })
    await writeFile(path.join(fixture.repo, 'DIR'), 'upper-ancestor\n')

    await expect(service.discardChanges(fixture.repo, ['dir/item'])).rejects.toThrow(
      /Cannot discard dir\/item alone.*dir/i,
    )
    expect(await readFile(path.join(fixture.repo, 'DIR'), 'utf8')).toBe('upper-ancestor\n')

    await service.discardChanges(fixture.repo, ['dir/item', 'DIR'])
    expect(await readFile(path.join(fixture.repo, 'dir', 'item'), 'utf8')).toBe('orig-item\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('')
  })

  it('still blocks when unselected children are truncated past the 500-entry status limit and allows normal sibling deletes', async () => {
    const fixture = await createRepoFixture({
      z: 'orig-z\n',
      'folder/a': 'orig-a\n',
      'folder/keep': 'keep\n',
    })
    cleanups.push(() => fixture.cleanup())

    // Create 505 untracked files sorting before `z/local` so `readChanges` truncates `z/local`.
    await mkdir(path.join(fixture.repo, 'bulk'))
    await Promise.all(
      Array.from({ length: 505 }, (_, i) =>
        writeFile(path.join(fixture.repo, 'bulk', `f-${String(i).padStart(3, '0')}`), 'x\n'),
      ),
    )
    await rm(path.join(fixture.repo, 'z'))
    await mkdir(path.join(fixture.repo, 'z'))
    await writeFile(path.join(fixture.repo, 'z', 'local'), 'beyond-limit\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const listed = await service.changes(fixture.repo)
    expect(listed.some((file) => file.path === 'z')).toBe(true)
    expect(listed.some((file) => file.path === 'z/local')).toBe(false)

    await expect(service.discardChanges(fixture.repo, ['z'])).rejects.toThrow(
      /Cannot discard z alone.*z/i,
    )
    expect(await readFile(path.join(fixture.repo, 'z', 'local'), 'utf8')).toBe('beyond-limit\n')

    // Normal delete inside an existing folder with unselected siblings still discards cleanly.
    await rm(path.join(fixture.repo, 'folder', 'a'))
    await writeFile(path.join(fixture.repo, 'folder', 'extra'), 'unselected-sibling\n')
    await service.discardChanges(fixture.repo, ['folder/a'])
    expect(await readFile(path.join(fixture.repo, 'folder', 'a'), 'utf8')).toBe('orig-a\n')
    expect(await readFile(path.join(fixture.repo, 'folder', 'keep'), 'utf8')).toBe('keep\n')
    expect(await readFile(path.join(fixture.repo, 'folder', 'extra'), 'utf8')).toBe(
      'unselected-sibling\n',
    )

    // Normal typechange (regular file replaced by a symlink to a directory) still discards cleanly.
    const extTarget = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-tc-')))
    cleanups.push(() => rm(extTarget, { recursive: true, force: true }))
    await writeFile(path.join(extTarget, 'stay'), 'stay\n')
    await rm(path.join(fixture.repo, 'folder', 'a'))
    await symlink(extTarget, path.join(fixture.repo, 'folder', 'a'))
    await service.discardChanges(fixture.repo, ['folder/a'])
    expect((await lstat(path.join(fixture.repo, 'folder', 'a'))).isFile()).toBe(true)
    expect(await readFile(path.join(fixture.repo, 'folder', 'a'), 'utf8')).toBe('orig-a\n')
    expect(await readFile(path.join(extTarget, 'stay'), 'utf8')).toBe('stay\n')
  })
})

describe('staged deletion with coexisting same-name untracked file (#7530)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it.each(['a', 'b', 'c d/e f'])('counts distinct paths after recreating %s', async (created) => {
    const deleted = created === 'b' ? 'a' : created
    const count = created === deleted ? 1 : 2
    const { repo, exec, cleanup } = await createRepoFixture({ [deleted]: 'original\n' })
    cleanups.push(cleanup)
    await mkdir(path.join(repo, 'nested'))
    gitSync(repo, 'rm', '--', deleted)
    await mkdir(path.dirname(path.join(repo, created)), { recursive: true })
    await writeFile(path.join(repo, created), 'replacement\n')
    const ctx = { projectPath: repo, exec, cache: createRepoCache(), now: Date.now }
    const { status, changedCount } = await readStatus(ctx)
    const counts = { staged: 1, unstaged: 0, untracked: 1, conflicted: 0, untrackedExact: true }
    expect(status.changes).toMatchObject({ ...counts, changed: count })
    expect(changedCount).toBe(count)
    expect((await readRepositorySummary(exec, repo)).changed).toBe(count)
    expect((await readRepositorySummary(exec, path.join(repo, 'nested'))).changed).toBe(count)
    await writeFile(path.join(repo, created + '.sibling'), 'sibling\n')
    expect((await readStatus(ctx)).changedCount).toBe(count + 1)
    expect((await readRepositorySummary(exec, repo)).changed).toBe(count + 1)
    expect((await readRepositorySummary(exec, path.join(repo, 'nested'))).changed).toBe(count + 1)
  })

  it('refuses ambiguous path-only actions and preserves the working-tree file when discarding only the staged deletion', async () => {
    const fixture = await createRepoFixture({ a: 'original\n', other: 'other-orig\n' })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'rm', '--cached', '-q', 'a')
    await writeFile(path.join(fixture.repo, 'a'), 'new\n')
    await writeFile(path.join(fixture.repo, 'other'), 'other-mod\n')

    expect(gitSync(fixture.repo, 'status', '--short')).toBe('D  a\n M other\n?? a')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // `changes()` reports both records with accurate line counts (not leaking deletion counts onto untracked).
    const listed = await service.changes(fixture.repo)
    const aEntries = listed.filter((file) => file.path === 'a')
    expect(aEntries).toEqual([
      expect.objectContaining({ path: 'a', status: 'deleted', insertions: 0, deletions: 1 }),
      expect.objectContaining({
        path: 'a',
        status: 'untracked',
        insertions: 1,
        deletions: 0,
      }),
    ])

    fixture.calls.length = 0

    // Path-only discard, multi-file discard, commit, and commitContext all refuse ambiguous `'a'`.
    await expect(service.discardChanges(fixture.repo, ['a'])).rejects.toThrow(
      /matches multiple change entries/i,
    )
    await expect(service.discardChanges(fixture.repo, ['other', 'a'])).rejects.toThrow(
      /matches multiple change entries/i,
    )
    await expect(service.commitChanges(fixture.repo, 'ambiguous', ['a'])).rejects.toThrow(
      /matches multiple change entries/i,
    )
    await expect(service.commitContext(fixture.repo, ['a'])).rejects.toThrow(
      /matches multiple change entries/i,
    )

    // Wrong status also fails closed without touching disk or index.
    await expect(
      service.discardChanges(fixture.repo, [{ path: 'a', status: 'modified' }]),
    ).rejects.toThrow(/changed state/i)

    const blockedWrites = fixture.calls.filter(
      (call) =>
        call.file === 'git' &&
        call.args.some(
          (arg) =>
            arg === 'rm' ||
            arg === 'restore' ||
            arg === 'clean' ||
            arg === 'add' ||
            arg === 'commit',
        ),
    )
    expect(blockedWrites).toEqual([])
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('new\n')
    expect(await readFile(path.join(fixture.repo, 'other'), 'utf8')).toBe('other-mod\n')
    expect(gitSync(fixture.repo, 'status', '--short')).toBe('D  a\n M other\n?? a')

    // Discarding only `{ path: 'a', status: 'deleted' }` restores the index entry without touching worktree `a`.
    fixture.calls.length = 0
    await service.discardChanges(fixture.repo, [{ path: 'a', status: 'deleted' }])

    const writeCalls = fixture.calls.filter(
      (call) =>
        call.file === 'git' &&
        call.args.some((arg) => arg === 'rm' || arg === 'restore' || arg === 'clean'),
    )
    expect(writeCalls).toEqual([
      {
        file: 'git',
        args: ['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--', 'a'],
      },
    ])
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('new\n')
    expect(gitShow(fixture.repo, ':a')).toBe('original')
    expect(gitShortStatus(fixture.repo)).toBe(' M a\n M other')

    // Replaying the stale `{ path: 'a', status: 'deleted' }` selection refuses instead of discarding ` M a`.
    await expect(
      service.discardChanges(fixture.repo, [{ path: 'a', status: 'deleted' }]),
    ).rejects.toThrow(/changed state/i)
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('new\n')
  })

  it('handles unchanged staged deletion, untracked-only discard, and combined both-record discard cleanly', async () => {
    // 1. Unchanged file after `git rm --cached a`: discarding staged deletion leaves repo clean and file intact.
    const unchangedFixture = await createRepoFixture({ a: 'original\n' })
    cleanups.push(() => unchangedFixture.cleanup())
    gitSync(unchangedFixture.repo, 'rm', '--cached', '-q', 'a')
    expect(gitSync(unchangedFixture.repo, 'status', '--short')).toBe('D  a\n?? a')

    const unchangedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: unchangedFixture.exec },
    )
    cleanups.push(() => unchangedService.dispose())

    await unchangedService.discardChanges(unchangedFixture.repo, [{ path: 'a', status: 'deleted' }])
    expect(await readFile(path.join(unchangedFixture.repo, 'a'), 'utf8')).toBe('original\n')
    expect(gitSync(unchangedFixture.repo, 'status', '--short')).toBe('')

    // 2. Discarding only `{ path: 'a', status: 'untracked' }` deletes the working-tree file and keeps `D  a`.
    const untrackedOnlyFixture = await createRepoFixture({ a: 'original\n' })
    cleanups.push(() => untrackedOnlyFixture.cleanup())
    gitSync(untrackedOnlyFixture.repo, 'rm', '--cached', '-q', 'a')
    await writeFile(path.join(untrackedOnlyFixture.repo, 'a'), 'new\n')

    const untrackedOnlyService = createGitService(
      { env: ENV, log: () => {} },
      { exec: untrackedOnlyFixture.exec },
    )
    cleanups.push(() => untrackedOnlyService.dispose())

    await untrackedOnlyService.discardChanges(untrackedOnlyFixture.repo, [
      { path: 'a', status: 'untracked' },
    ])
    await expect(lstat(path.join(untrackedOnlyFixture.repo, 'a'))).rejects.toThrow()
    expect(gitSync(untrackedOnlyFixture.repo, 'status', '--short')).toBe('D  a')
    // Stale untracked selection now refuses without undoing `D  a`.
    await expect(
      untrackedOnlyService.discardChanges(untrackedOnlyFixture.repo, [
        { path: 'a', status: 'untracked' },
      ]),
    ).rejects.toThrow(/changed state/i)
    expect(gitSync(untrackedOnlyFixture.repo, 'status', '--short')).toBe('D  a')

    // 3. Selecting both `{ path: 'a', status: 'deleted' }` and `{ path: 'a', status: 'untracked' }`
    // restores `a` back to HEAD in both index and working tree (in either selection order).
    for (const order of [
      [
        { path: 'a', status: 'deleted' as const },
        { path: 'a', status: 'untracked' as const },
      ],
      [
        { path: 'a', status: 'untracked' as const },
        { path: 'a', status: 'deleted' as const },
      ],
    ]) {
      const bothFixture = await createRepoFixture({ a: 'original\n' })
      cleanups.push(() => bothFixture.cleanup())
      gitSync(bothFixture.repo, 'rm', '--cached', '-q', 'a')
      await writeFile(path.join(bothFixture.repo, 'a'), 'new\n')

      const bothService = createGitService({ env: ENV, log: () => {} }, { exec: bothFixture.exec })
      cleanups.push(() => bothService.dispose())

      await bothService.discardChanges(bothFixture.repo, order)
      expect(await readFile(path.join(bothFixture.repo, 'a'), 'utf8')).toBe('original\n')
      expect(gitSync(bothFixture.repo, 'status', '--short')).toBe('')
    }
  })

  it('protects direct discardFiles callers and supports mixed batches with staged-only and full restores', async () => {
    const fixture = await createRepoFixture({ a: 'original-a\n', b: 'original-b\n' })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.repo, 'rm', '--cached', '-q', 'a')
    await writeFile(path.join(fixture.repo, 'a'), 'new-a\n')
    await writeFile(path.join(fixture.repo, 'b'), 'modified-b\n')

    await discardFiles(fixture.exec, fixture.repo, [
      { path: 'a', oldPath: null, status: 'deleted', insertions: null, deletions: null },
      { path: 'b', oldPath: null, status: 'modified', insertions: null, deletions: null },
    ])

    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('new-a\n')
    expect(await readFile(path.join(fixture.repo, 'b'), 'utf8')).toBe('original-b\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M a')
  })

  it('handles nested glob-like paths, symlinks, index-only D/F conflicts, and >500-entry status lists safely', async () => {
    // 1. Nested path with spaces and glob metacharacters.
    const specialPath = 'dir/a [1]*?.txt'
    const specialFixture = await createRepoFixture({ [specialPath]: 'orig\n' })
    cleanups.push(() => specialFixture.cleanup())
    gitSync(specialFixture.repo, 'rm', '--cached', '-q', '--', specialPath)
    await writeFile(path.join(specialFixture.repo, ...specialPath.split('/')), 'new-special\n')

    const specialService = createGitService(
      { env: ENV, log: () => {} },
      { exec: specialFixture.exec },
    )
    cleanups.push(() => specialService.dispose())

    await expect(specialService.discardChanges(specialFixture.repo, [specialPath])).rejects.toThrow(
      /matches multiple change entries/i,
    )
    await specialService.discardChanges(specialFixture.repo, [
      { path: specialPath, status: 'deleted' },
    ])
    expect(await readFile(path.join(specialFixture.repo, ...specialPath.split('/')), 'utf8')).toBe(
      'new-special\n',
    )
    expect(gitShow(specialFixture.repo, `:${specialPath}`)).toBe('orig')

    // 2. Symlink to external directory replacing `a` after `git rm --cached a`.
    const extRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-7530-ext-')))
    cleanups.push(() => rm(extRoot, { recursive: true, force: true }))
    await writeFile(path.join(extRoot, 'keep'), 'external-data\n')

    const linkFixture = await createRepoFixture({ a: 'original\n' })
    cleanups.push(() => linkFixture.cleanup())
    gitSync(linkFixture.repo, 'rm', '--cached', '-q', 'a')
    await rm(path.join(linkFixture.repo, 'a'))
    await symlink(extRoot, path.join(linkFixture.repo, 'a'))

    const linkService = createGitService({ env: ENV, log: () => {} }, { exec: linkFixture.exec })
    cleanups.push(() => linkService.dispose())

    await linkService.discardChanges(linkFixture.repo, [{ path: 'a', status: 'deleted' }])
    expect((await lstat(path.join(linkFixture.repo, 'a'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(linkFixture.repo, 'a'))).toBe(extRoot)
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')
    expect(gitShortStatus(linkFixture.repo)).toBe(' T a')

    // 3. Index-only D/F conflict (`1 AD a/staged`) still blocks staged-only restore of `a`.
    const dfFixture = await createRepoFixture({ a: 'original\n' })
    cleanups.push(() => dfFixture.cleanup())
    gitSync(dfFixture.repo, 'rm', '-q', 'a')
    await mkdir(path.join(dfFixture.repo, 'a'))
    await writeFile(path.join(dfFixture.repo, 'a', 'staged'), 'index-only\n')
    gitSync(dfFixture.repo, 'add', 'a/staged')
    await rm(path.join(dfFixture.repo, 'a'), { recursive: true })
    await writeFile(path.join(dfFixture.repo, 'a'), 'new-file\n')

    const dfService = createGitService({ env: ENV, log: () => {} }, { exec: dfFixture.exec })
    cleanups.push(() => dfService.dispose())

    await expect(
      dfService.discardChanges(dfFixture.repo, [{ path: 'a', status: 'deleted' }]),
    ).rejects.toThrow(/Cannot discard a alone.*a/i)
    expect(await readFile(path.join(dfFixture.repo, 'a'), 'utf8')).toBe('new-file\n')
    expect(gitShow(dfFixture.repo, ':a/staged')).toBe('index-only')

    // 4. Past the 500-entry UI `changes()` limit, `selectChanges` still sees untracked `z` so
    // ambiguity rejection and staged-only restore work without truncation.
    const bulkFixture = await createRepoFixture({ z: 'original-z\n' })
    cleanups.push(() => bulkFixture.cleanup())
    await mkdir(path.join(bulkFixture.repo, 'bulk'))
    await Promise.all(
      Array.from({ length: 505 }, (_, i) =>
        writeFile(path.join(bulkFixture.repo, 'bulk', `f-${String(i).padStart(3, '0')}`), 'x\n'),
      ),
    )
    gitSync(bulkFixture.repo, 'rm', '--cached', '-q', 'z')
    await writeFile(path.join(bulkFixture.repo, 'z'), 'new-z\n')

    const bulkService = createGitService({ env: ENV, log: () => {} }, { exec: bulkFixture.exec })
    cleanups.push(() => bulkService.dispose())

    await expect(bulkService.discardChanges(bulkFixture.repo, ['z'])).rejects.toThrow(
      /matches multiple change entries/i,
    )
    await bulkService.discardChanges(bulkFixture.repo, [{ path: 'z', status: 'deleted' }])
    expect(await readFile(path.join(bulkFixture.repo, 'z'), 'utf8')).toBe('new-z\n')
    expect(gitShow(bulkFixture.repo, ':z')).toBe('original-z')

    // 5. Pure `resolveChangeTargets` disambiguates records and refuses mismatched/ambiguous inputs.
    const sampleChanges = [
      { path: 'a', oldPath: null, status: 'deleted' as const, insertions: 0, deletions: 1 },
      { path: 'a', oldPath: null, status: 'untracked' as const, insertions: null, deletions: null },
    ]
    expect(() => resolveChangeTargets(sampleChanges, new Set(), ['a'])).toThrow(
      /matches multiple change entries/i,
    )
    expect(
      resolveChangeTargets(sampleChanges, new Set(), [{ path: 'a', status: 'deleted' }]),
    ).toEqual([sampleChanges[0]])
    expect(
      resolveChangeTargets(sampleChanges, new Set(), [{ path: 'a', status: 'untracked' }]),
    ).toEqual([sampleChanges[1]])
    expect(
      resolveChangeTargets(sampleChanges, new Set(), [
        { path: 'a', status: 'deleted' },
        { path: 'a', status: 'untracked' },
      ]),
    ).toEqual(sampleChanges)
  })
})

describe('staged deletion with case-only untracked replacement (#8106)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('indexes exact and case/Unicode-folded untracked candidates in parsePorcelainFiles', () => {
    const hash = '1111111111111111111111111111111111111111'
    const zero = '0000000000000000000000000000000000000000'
    const output = [
      `1 D. N... 100644 000000 000000 ${hash} ${zero} Exact.txt`,
      `1 D. N... 100644 000000 000000 ${hash} ${zero} Foo.txt`,
      `1 D. N... 100644 000000 000000 ${hash} ${zero} Dir/Sub/Bar.txt`,
      `1 D. N... 100644 000000 000000 ${hash} ${zero} \u00c4.txt`,
      `1 D. N... 100644 000000 000000 ${hash} ${zero} caf\u00e9.txt`,
      `1 D. S... 160000 000000 000000 ${hash} ${zero} SubMod`,
      `1 .D N... 100644 100644 000000 ${hash} ${hash} Unstaged.txt`,
      `1 D. N... 100644 000000 000000 ${hash} ${zero} NestedRepo`,
      '? Exact.txt',
      '? exact.txt',
      '? foo.txt',
      '? dir/sub/bar.txt',
      '? \u00e4.txt',
      '? cafe\u0301.txt',
      '? submod',
      '? unstaged.txt',
      '? nestedrepo/',
      '',
    ].join('\0')

    const parsed = parsePorcelainFiles(output)
    expect([...parsed.stagedDeletedWithUntracked]).toEqual(['Exact.txt'])
    expect(parsed.stagedDeletedUntrackedCandidates).toEqual(
      new Map([
        ['Exact.txt', ['Exact.txt', 'exact.txt']],
        ['Foo.txt', ['foo.txt']],
        ['Dir/Sub/Bar.txt', ['dir/sub/bar.txt']],
        ['\u00c4.txt', ['\u00e4.txt']],
        ['caf\u00e9.txt', ['cafe\u0301.txt']],
      ]),
    )
    expect(parsed.stagedDeletedUntrackedCandidates.has('SubMod')).toBe(false)
    expect(parsed.stagedDeletedUntrackedCandidates.has('Unstaged.txt')).toBe(false)
    expect(parsed.stagedDeletedUntrackedCandidates.has('NestedRepo')).toBe(false)
  })

  it('restores only the index when discarding a staged deletion paired with a case-only untracked file on case-insensitive filesystems', async () => {
    const fixture = await createRepoFixture({
      'Foo.txt': 'original\n',
      'other.txt': 'other-orig\n',
    })
    cleanups.push(() => fixture.cleanup())

    if (!(await isCaseInsensitiveDir(fixture.repo))) return

    gitSync(fixture.repo, 'rm', '-q', 'Foo.txt')
    await writeFile(path.join(fixture.repo, 'foo.txt'), 'new-lower\n')
    await writeFile(path.join(fixture.repo, 'other.txt'), 'other-mod\n')

    expect(gitShortStatus(fixture.repo)).toBe('D  Foo.txt\n M other.txt\n?? foo.txt')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Single-row discard of `{ path: 'Foo.txt', status: 'deleted' }` unstages the deletion and
    // preserves `foo.txt` (both content and disk spelling) untouched.
    fixture.calls.length = 0
    await service.discardChanges(fixture.repo, [{ path: 'Foo.txt', status: 'deleted' }])

    const writeCalls = fixture.calls.filter(
      (call) =>
        call.file === 'git' &&
        call.args.some((arg) => arg === 'rm' || arg === 'restore' || arg === 'clean'),
    )
    expect(writeCalls).toEqual([
      {
        file: 'git',
        args: ['--literal-pathspecs', 'restore', '--source=HEAD', '--staged', '--', 'Foo.txt'],
      },
    ])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('new-lower\n')
    expect(await readdir(fixture.repo)).toContain('foo.txt')
    expect(gitShow(fixture.repo, ':Foo.txt')).toBe('original')
    expect(gitShortStatus(fixture.repo)).toBe(' M Foo.txt\n M other.txt')

    // Replaying the stale `{ path: 'Foo.txt', status: 'deleted' }` selection refuses cleanly.
    await expect(
      service.discardChanges(fixture.repo, [{ path: 'Foo.txt', status: 'deleted' }]),
    ).rejects.toThrow(/changed state/i)
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('new-lower\n')

    // Direct `discardFiles` callers (probing git status without pre-read options) and mixed
    // batches with full restores also preserve `foo.txt` while restoring `other.txt`.
    gitSync(fixture.repo, 'rm', '-q', '-f', 'Foo.txt')
    await writeFile(path.join(fixture.repo, 'foo.txt'), 'direct-lower\n')

    await discardFiles(fixture.exec, fixture.repo, [
      { path: 'Foo.txt', oldPath: null, status: 'deleted', insertions: null, deletions: null },
      { path: 'other.txt', oldPath: null, status: 'modified', insertions: null, deletions: null },
    ])
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('direct-lower\n')
    expect(await readdir(fixture.repo)).toContain('foo.txt')
    expect(gitShow(fixture.repo, ':Foo.txt')).toBe('original')
    expect(await readFile(path.join(fixture.repo, 'other.txt'), 'utf8')).toBe('other-orig\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M Foo.txt')

    // Discarding only `{ path: 'foo.txt', status: 'untracked' }` deletes `foo.txt` and keeps `D  Foo.txt`.
    gitSync(fixture.repo, 'rm', '-q', '-f', 'Foo.txt')
    await writeFile(path.join(fixture.repo, 'foo.txt'), 'drop-me\n')
    await service.discardChanges(fixture.repo, [{ path: 'foo.txt', status: 'untracked' }])
    await expect(lstat(path.join(fixture.repo, 'foo.txt'))).rejects.toThrow()
    expect(gitShortStatus(fixture.repo)).toBe('D  Foo.txt')

    // Selecting both `{ path: 'Foo.txt', status: 'deleted' }` and `{ path: 'foo.txt', status: 'untracked' }`
    // in either order restores `Foo.txt` from HEAD in both index and working tree.
    for (const order of [
      [
        { path: 'Foo.txt', status: 'deleted' as const },
        { path: 'foo.txt', status: 'untracked' as const },
      ],
      [
        { path: 'foo.txt', status: 'untracked' as const },
        { path: 'Foo.txt', status: 'deleted' as const },
      ],
    ]) {
      gitSync(fixture.repo, 'rm', '-q', '-f', '--ignore-unmatch', 'Foo.txt')
      await writeFile(path.join(fixture.repo, 'foo.txt'), 'replace-both\n')
      await service.discardChanges(fixture.repo, order)
      expect(await readFile(path.join(fixture.repo, 'Foo.txt'), 'utf8')).toBe('original\n')
      expect(gitShortStatus(fixture.repo)).toBe('')
    }
  })

  it('handles nested glob-like paths, non-ASCII case, symlinks, >500-entry status lists, and index collisions on case-insensitive filesystems', async () => {
    const probeFixture = await createRepoFixture({ 'Foo.txt': 'orig\n' })
    cleanups.push(() => probeFixture.cleanup())
    if (!(await isCaseInsensitiveDir(probeFixture.repo))) return

    // 1. Nested directory case change with glob metacharacters and non-ASCII case difference,
    // exercised through both `service.discardChanges` and direct `discardFiles`.
    const nestedOrig = 'Dir/Sub/a [1]*?.txt'
    const nestedLower = 'dir/sub/A [1]*?.txt'
    const nonAsciiOrig = '\u00c4.txt'
    const nonAsciiLower = '\u00e4.txt'
    const nestedFixture = await createRepoFixture({
      [nestedOrig]: 'nested-orig\n',
      [nonAsciiOrig]: 'umlaut-orig\n',
    })
    cleanups.push(() => nestedFixture.cleanup())

    gitSync(nestedFixture.repo, 'rm', '-q', '--', nestedOrig, nonAsciiOrig)
    await mkdir(path.join(nestedFixture.repo, 'dir', 'sub'), { recursive: true })
    await writeFile(path.join(nestedFixture.repo, ...nestedLower.split('/')), 'nested-new\n')
    await writeFile(path.join(nestedFixture.repo, nonAsciiLower), 'umlaut-new\n')

    const nestedService = createGitService(
      { env: ENV, log: () => {} },
      { exec: nestedFixture.exec },
    )
    cleanups.push(() => nestedService.dispose())

    await nestedService.discardChanges(nestedFixture.repo, [
      { path: nestedOrig, status: 'deleted' },
    ])
    expect(await readFile(path.join(nestedFixture.repo, ...nestedLower.split('/')), 'utf8')).toBe(
      'nested-new\n',
    )
    expect(gitShow(nestedFixture.repo, `:${nestedOrig}`)).toBe('nested-orig')

    // Direct `discardFiles` without pre-read options resolves actual disk spelling for non-ASCII case.
    await discardFiles(nestedFixture.exec, nestedFixture.repo, [
      { path: nonAsciiOrig, oldPath: null, status: 'deleted', insertions: null, deletions: null },
    ])
    expect(await readFile(path.join(nestedFixture.repo, nonAsciiLower), 'utf8')).toBe(
      'umlaut-new\n',
    )
    expect(gitShow(nestedFixture.repo, `:${nonAsciiOrig}`)).toBe('umlaut-orig')

    // 2. Case-only symlink replacement pointing to an external directory is preserved untouched.
    const extRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-8106-ext-')))
    cleanups.push(() => rm(extRoot, { recursive: true, force: true }))
    await writeFile(path.join(extRoot, 'keep'), 'external-data\n')

    const linkFixture = await createRepoFixture({ 'Link.txt': 'orig-link\n' })
    cleanups.push(() => linkFixture.cleanup())
    gitSync(linkFixture.repo, 'rm', '-q', 'Link.txt')
    await symlink(extRoot, path.join(linkFixture.repo, 'link.txt'))

    const linkService = createGitService({ env: ENV, log: () => {} }, { exec: linkFixture.exec })
    cleanups.push(() => linkService.dispose())

    await linkService.discardChanges(linkFixture.repo, [{ path: 'Link.txt', status: 'deleted' }])
    expect((await lstat(path.join(linkFixture.repo, 'link.txt'))).isSymbolicLink()).toBe(true)
    expect(await readlink(path.join(linkFixture.repo, 'link.txt'))).toBe(extRoot)
    expect(await readFile(path.join(extRoot, 'keep'), 'utf8')).toBe('external-data\n')
    expect(gitShow(linkFixture.repo, ':Link.txt')).toBe('orig-link')
    expect(gitShortStatus(linkFixture.repo)).toBe(' T Link.txt')

    // 3. Index-only D/F conflict (`1 AD Foo/staged`) still blocks staged-only restore of `Foo`
    // even when disk holds case-only untracked `foo`.
    const dfFixture = await createRepoFixture({ Foo: 'original\n' })
    cleanups.push(() => dfFixture.cleanup())
    gitSync(dfFixture.repo, 'rm', '-q', 'Foo')
    await mkdir(path.join(dfFixture.repo, 'Foo'))
    await writeFile(path.join(dfFixture.repo, 'Foo', 'staged'), 'index-only\n')
    gitSync(dfFixture.repo, 'add', 'Foo/staged')
    await rm(path.join(dfFixture.repo, 'Foo'), { recursive: true })
    await writeFile(path.join(dfFixture.repo, 'foo'), 'lower-file\n')

    const dfService = createGitService({ env: ENV, log: () => {} }, { exec: dfFixture.exec })
    cleanups.push(() => dfService.dispose())

    await expect(
      dfService.discardChanges(dfFixture.repo, [{ path: 'Foo', status: 'deleted' }]),
    ).rejects.toThrow(/Cannot discard Foo alone.*Foo/i)
    expect(await readFile(path.join(dfFixture.repo, 'foo'), 'utf8')).toBe('lower-file\n')
    expect(gitShow(dfFixture.repo, ':Foo/staged')).toBe('index-only')

    // 4. With `core.ignorecase=false`, an unselected staged alias (`1 A. FOO.txt`) alongside an
    // untracked alias (`? foo.txt`) is still blocked so the index never ends up with dual cases.
    const dualCaseFixture = await createRepoFixture({ 'Foo.txt': 'original\n' })
    cleanups.push(() => dualCaseFixture.cleanup())
    gitSync(dualCaseFixture.repo, 'config', 'core.ignorecase', 'false')
    gitSync(dualCaseFixture.repo, 'rm', '-q', 'Foo.txt')
    await writeFile(path.join(dualCaseFixture.repo, 'FOO.txt'), 'staged-upper\n')
    gitSync(dualCaseFixture.repo, 'add', 'FOO.txt')
    await rm(path.join(dualCaseFixture.repo, 'FOO.txt'))
    await writeFile(path.join(dualCaseFixture.repo, 'foo.txt'), 'untracked-lower\n')

    const dualCaseService = createGitService(
      { env: ENV, log: () => {} },
      { exec: dualCaseFixture.exec },
    )
    cleanups.push(() => dualCaseService.dispose())

    await expect(
      dualCaseService.discardChanges(dualCaseFixture.repo, [
        { path: 'Foo.txt', status: 'deleted' },
      ]),
    ).rejects.toThrow(/Cannot discard Foo\.txt alone.*Foo\.txt/i)
    expect(await readFile(path.join(dualCaseFixture.repo, 'foo.txt'), 'utf8')).toBe(
      'untracked-lower\n',
    )
    expect(gitShow(dualCaseFixture.repo, ':FOO.txt')).toBe('staged-upper')
    expect(gitShow(dualCaseFixture.repo, ':Foo.txt')).toBeNull()

    // 5. Past the 500-entry UI `changes()` limit, `Z.txt` (staged deleted) + `z.txt` (untracked)
    // still pairs and restores only the index entry.
    const bulkFixture = await createRepoFixture({ 'Z.txt': 'original-z\n' })
    cleanups.push(() => bulkFixture.cleanup())
    await mkdir(path.join(bulkFixture.repo, 'bulk'))
    await Promise.all(
      Array.from({ length: 505 }, (_, i) =>
        writeFile(path.join(bulkFixture.repo, 'bulk', `f-${String(i).padStart(3, '0')}`), 'x\n'),
      ),
    )
    gitSync(bulkFixture.repo, 'rm', '-q', 'Z.txt')
    await writeFile(path.join(bulkFixture.repo, 'z.txt'), 'new-lower-z\n')

    const bulkService = createGitService({ env: ENV, log: () => {} }, { exec: bulkFixture.exec })
    cleanups.push(() => bulkService.dispose())

    await bulkService.discardChanges(bulkFixture.repo, [{ path: 'Z.txt', status: 'deleted' }])
    expect(await readFile(path.join(bulkFixture.repo, 'z.txt'), 'utf8')).toBe('new-lower-z\n')
    expect(gitShow(bulkFixture.repo, ':Z.txt')).toBe('original-z')
  })

  it('preserves exact-case restore and occupancy protection on case-sensitive filesystems', async () => {
    const fixture = await createRepoFixture({ 'Foo.txt': 'original\n' })
    cleanups.push(() => fixture.cleanup())

    if (await isCaseInsensitiveDir(fixture.repo)) return

    // 1. On case-sensitive FS, `Foo.txt` (staged deleted, absent on disk) + `foo.txt` (untracked)
    // are distinct files: discarding `Foo.txt` restores `Foo.txt` in index and worktree while
    // leaving `foo.txt` untouched.
    gitSync(fixture.repo, 'rm', '-q', 'Foo.txt')
    await writeFile(path.join(fixture.repo, 'foo.txt'), 'separate-lower\n')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await service.discardChanges(fixture.repo, [{ path: 'Foo.txt', status: 'deleted' }])
    expect(await readFile(path.join(fixture.repo, 'Foo.txt'), 'utf8')).toBe('original\n')
    expect(await readFile(path.join(fixture.repo, 'foo.txt'), 'utf8')).toBe('separate-lower\n')
    expect(gitShortStatus(fixture.repo)).toBe('?? foo.txt')

    // 2. When `Foo.txt` is ignored on disk after `git rm --cached Foo.txt` and an unrelated
    // untracked `foo.txt` exists (even hard-linked to the same inode), `Foo.txt` must NOT pair
    // with `foo.txt` and must still be blocked as occupied.
    const ignoredFixture = await createRepoFixture({
      '.gitignore': 'Foo.txt\n',
      'Foo.txt': 'original\n',
    })
    cleanups.push(() => ignoredFixture.cleanup())
    gitSync(ignoredFixture.repo, 'rm', '--cached', '-q', 'Foo.txt')
    await writeFile(path.join(ignoredFixture.repo, 'Foo.txt'), 'ignored-upper\n')
    await link(path.join(ignoredFixture.repo, 'Foo.txt'), path.join(ignoredFixture.repo, 'foo.txt'))

    const ignoredService = createGitService(
      { env: ENV, log: () => {} },
      { exec: ignoredFixture.exec },
    )
    cleanups.push(() => ignoredService.dispose())

    await expect(
      ignoredService.discardChanges(ignoredFixture.repo, [{ path: 'Foo.txt', status: 'deleted' }]),
    ).rejects.toThrow(/Cannot discard Foo\.txt alone.*Foo\.txt/i)
    expect(await readFile(path.join(ignoredFixture.repo, 'Foo.txt'), 'utf8')).toBe(
      'ignored-upper\n',
    )
    expect(await readFile(path.join(ignoredFixture.repo, 'foo.txt'), 'utf8')).toBe(
      'ignored-upper\n',
    )
    expect(gitShow(ignoredFixture.repo, ':Foo.txt')).toBeNull()
  })
})

describe('pushed branch without upstream tracking (#7707)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function createRemoteFixture(): Promise<{
    root: string
    bare: string
    local: string
    peer: string
    exec: Exec
    cleanup(): Promise<void>
  }> {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-no-u-')))
    const bare = path.join(root, 'origin.git')
    const local = path.join(root, 'local')
    const peer = path.join(root, 'peer')

    gitSync(root, 'init', '-q', '--bare', bare)
    gitSync(root, 'clone', '-q', bare, local)
    gitSync(local, 'checkout', '-q', '-b', 'main')
    await writeFile(path.join(local, 'README.md'), 'init\n')
    gitSync(local, 'add', 'README.md')
    gitSync(local, 'commit', '-q', '-m', 'Initial commit')
    gitSync(local, 'push', '-q', '-u', 'origin', 'main')
    gitSync(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main')
    gitSync(local, 'remote', 'set-head', 'origin', 'main')

    gitSync(root, 'clone', '-q', bare, peer)

    const runner = createExec(() => ENV)
    return {
      root,
      bare,
      local,
      peer,
      exec: runner.exec,
      async cleanup() {
        runner.killAll()
        await rm(root, { recursive: true, force: true })
      },
    }
  }

  it('detects pushed branches without -u across status, repositories, push, pull, incoming, and packed-refs', async () => {
    const fixture = await createRemoteFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // 1. Local-only branch (not yet on origin): upstream is null, setUpstream is true.
    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat/no-u')
    await writeFile(path.join(fixture.local, 'feat.txt'), 'v1\n')
    gitSync(fixture.local, 'add', 'feat.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'feat: first commit')
    const firstOid = gitSync(fixture.local, 'rev-parse', 'HEAD')

    const unpublished = await service.status(fixture.local)
    expect(unpublished.upstream).toBeNull()
    expect(unpublished.push).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/no-u',
      setUpstream: true,
    })
    expect(unpublished.commits).toEqual([expect.objectContaining({ oid: firstOid, pushed: false })])

    // 2. Push WITHOUT -u: no branch.<name>.remote config, yet refs/remotes/origin/feat/no-u exists.
    gitSync(fixture.local, 'push', '-q', 'origin', 'feat/no-u')
    expect(() => gitSync(fixture.local, 'config', '--get', 'branch.feat/no-u.remote')).toThrow()

    const pushed = await service.status(fixture.local)
    expect(pushed.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 0, behind: 0 })
    expect(pushed.push).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/no-u',
      setUpstream: false,
    })
    expect(pushed.commits).toEqual([expect.objectContaining({ oid: firstOid, pushed: true })])

    // Also works when refs are packed into packed-refs (no loose ref file) and in repository summaries.
    gitSync(fixture.local, 'pack-refs', '--all')
    const packedService = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => packedService.dispose())
    const [summary] = await packedService.repositories([
      { root: fixture.local, name: 'local', source: 'root' },
    ])
    expect(summary).toMatchObject({
      branch: 'feat/no-u',
      upstream: 'origin/feat/no-u',
      ahead: 0,
      behind: 0,
    })

    // 3. New local commit -> ahead: 1, setUpstream stays false, push updates remote cleanly.
    await writeFile(path.join(fixture.local, 'feat.txt'), 'v2\n')
    gitSync(fixture.local, 'add', 'feat.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'feat: second commit')
    const secondOid = gitSync(fixture.local, 'rev-parse', 'HEAD')

    const aheadStatus = await service.status(fixture.local)
    expect(aheadStatus.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 1, behind: 0 })
    expect(aheadStatus.push).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/no-u',
      setUpstream: false,
    })
    expect(aheadStatus.commits.map((c) => ({ oid: c.oid, pushed: c.pushed }))).toEqual([
      { oid: secondOid, pushed: false },
      { oid: firstOid, pushed: true },
    ])

    const pushOp = await service.push(fixture.local, { remote: 'origin', branch: 'feat/no-u' })
    expect(pushOp.status.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 0, behind: 0 })
    expect(pushOp.status.commits.every((c) => c.pushed)).toBe(true)

    // 4. Remote advances from peer -> fetch shows behind: 1, incoming lists commit, pull fast-forwards without tracking config.
    gitSync(fixture.peer, 'fetch', '-q', 'origin')
    gitSync(fixture.peer, 'checkout', '-q', 'feat/no-u')
    await writeFile(path.join(fixture.peer, 'peer.txt'), 'from peer\n')
    gitSync(fixture.peer, 'add', 'peer.txt')
    gitSync(fixture.peer, 'commit', '-q', '-m', 'feat: peer commit')
    gitSync(fixture.peer, 'push', '-q', 'origin', 'feat/no-u')
    const peerOid = gitSync(fixture.peer, 'rev-parse', 'HEAD')

    await service.fetch(fixture.local)
    const behindStatus = await service.status(fixture.local)
    expect(behindStatus.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 0, behind: 1 })
    expect(behindStatus.push).toMatchObject({ setUpstream: false })

    const incoming = await service.incoming(fixture.local, 'upstream')
    expect(incoming).toEqual([
      expect.objectContaining({ oid: peerOid, subject: 'feat: peer commit' }),
    ])

    await expect(
      service.push(fixture.local, { remote: 'origin', branch: 'feat/no-u' }),
    ).rejects.toThrow()

    const pullOp = await service.pull(fixture.local)
    expect(pullOp.status.head.oid).toBe(peerOid)
    expect(pullOp.status.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 0, behind: 0 })

    // 5. Diverged branch without -u: both pull and push refuse safely.
    await writeFile(path.join(fixture.local, 'local-div.txt'), 'local\n')
    gitSync(fixture.local, 'add', 'local-div.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'local diverge')

    await writeFile(path.join(fixture.peer, 'peer-div.txt'), 'peer\n')
    gitSync(fixture.peer, 'add', 'peer-div.txt')
    gitSync(fixture.peer, 'commit', '-q', '-m', 'peer diverge')
    gitSync(fixture.peer, 'push', '-q', 'origin', 'feat/no-u')

    await service.fetch(fixture.local)
    const diverged = await service.status(fixture.local)
    expect(diverged.upstream).toEqual({ name: 'origin/feat/no-u', ahead: 1, behind: 1 })
    await expect(service.pull(fixture.local)).rejects.toThrow()
    await expect(
      service.push(fixture.local, { remote: 'origin', branch: 'feat/no-u' }),
    ).rejects.toThrow()
  })

  it('guards against prefix collisions, case-only ref collisions, and pruned gone upstreams', async () => {
    const fixture = await createRemoteFixture()
    cleanups.push(() => fixture.cleanup())

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // Push `feat/sub` without -u, remove the local ref so only `refs/remotes/origin/feat/sub` exists,
    // then create unpushed local `feat`: prefix match must NOT treat `feat` as published.
    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat/sub')
    await writeFile(path.join(fixture.local, 'sub.txt'), 'sub\n')
    gitSync(fixture.local, 'add', 'sub.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'sub')
    gitSync(fixture.local, 'push', '-q', 'origin', 'feat/sub')
    gitSync(fixture.local, 'checkout', '-q', 'main')
    gitSync(fixture.local, 'branch', '-D', 'feat/sub')
    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat')

    const prefixStatus = await service.status(fixture.local)
    expect(prefixStatus.upstream).toBeNull()
    expect(prefixStatus.push).toMatchObject({ setUpstream: true })

    // Push `CaseBranch` (uppercase) without -u, remove local `CaseBranch` so `refs/remotes/origin/CaseBranch`
    // stays as a loose ref, then create unpushed lowercase `casebranch`: must NOT match on case-insensitive FS.
    gitSync(fixture.local, 'checkout', '-q', '-b', 'CaseBranch', 'main')
    await writeFile(path.join(fixture.local, 'case.txt'), 'case\n')
    gitSync(fixture.local, 'add', 'case.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'case')
    gitSync(fixture.local, 'push', '-q', 'origin', 'CaseBranch')
    gitSync(fixture.local, 'checkout', '-q', 'main')
    gitSync(fixture.local, 'branch', '-D', 'CaseBranch')

    gitSync(fixture.local, 'checkout', '-q', '-b', 'casebranch', 'main')
    const lowerStatus = await service.status(fixture.local)
    expect(lowerStatus.upstream).toBeNull()
    expect(lowerStatus.push).toMatchObject({ setUpstream: true })

    // Local unpushed branch `gone-branch` whose configured upstream was pruned stays upstream: null, setUpstream: false.
    gitSync(fixture.local, 'checkout', '-q', '-b', 'gone-branch', 'main')
    await writeFile(path.join(fixture.local, 'gone.txt'), 'gone\n')
    gitSync(fixture.local, 'add', 'gone.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'gone')
    gitSync(fixture.local, 'push', '-q', '-u', 'origin', 'gone-branch')
    gitSync(fixture.peer, 'push', '-q', 'origin', ':gone-branch')
    gitSync(fixture.local, 'fetch', '-q', '--prune', 'origin')

    const goneStatus = await service.status(fixture.local)
    expect(goneStatus.upstream).toBeNull()
    expect(goneStatus.push).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'gone-branch',
      setUpstream: false,
    })
  })

  it('allows GitHub createPullRequest directly when a branch was pushed without -u (#7707)', async () => {
    const fixture = await createRemoteFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat/gh-no-u')
    await writeFile(path.join(fixture.local, 'gh.txt'), 'gh\n')
    gitSync(fixture.local, 'add', 'gh.txt')
    gitSync(fixture.local, 'commit', '-q', '-m', 'feat: github pr without -u')
    gitSync(fixture.local, 'push', '-q', 'origin', 'feat/gh-no-u')
    // Point origin URL to a GitHub remote after pushing to the local bare repo so gh PR creation runs.
    gitSync(fixture.local, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git')

    const ghCalls: string[][] = []
    const prUrl = 'https://github.com/octo/repo/pull/99'
    const exec: Exec = async (file, args, opts) => {
      if (file === 'gh') {
        ghCalls.push([...args])
        if (args[0] === '--version') {
          return { code: 0, stdout: 'gh version 2.80.0\n', stderr: '', failure: null, message: '' }
        }
        if (args[0] === 'auth') {
          return {
            code: 0,
            stdout: 'Logged in to github.com account octo (keyring)\nActive account: true\n',
            stderr: '',
            failure: null,
            message: '',
          }
        }
        if (args[0] === 'pr' && args[1] === 'create') {
          return { code: 0, stdout: `${prUrl}\n`, stderr: '', failure: null, message: '' }
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          return {
            code: 0,
            stdout: JSON.stringify({
              number: 99,
              title: 'Add feature',
              state: 'OPEN',
              isDraft: false,
              isCrossRepository: false,
              url: prUrl,
              headRefName: 'feat/gh-no-u',
              baseRefName: 'main',
              headRefOid: gitSync(fixture.local, 'rev-parse', 'HEAD'),
              reviewDecision: null,
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
              updatedAt: '2026-12-20T01:00:00Z',
              author: { login: 'octo', name: 'Octo', __typename: 'User' },
              createdAt: '2026-12-20T01:00:00Z',
              mergedAt: null,
              closedAt: null,
              additions: 1,
              deletions: 0,
              changedFiles: 1,
            }),
            stderr: '',
            failure: null,
            message: '',
          }
        }
        if (args[0] === 'pr' && args[1] === 'list') {
          return { code: 0, stdout: '[]', stderr: '', failure: null, message: '' }
        }
      }
      return fixture.exec(file, args, opts)
    }

    const service = createGitService({ env: ENV, log: () => {} }, { exec })
    cleanups.push(() => service.dispose())

    const status = await service.status(fixture.local)
    expect(status.upstream).toEqual({ name: 'origin/feat/gh-no-u', ahead: 0, behind: 0 })
    expect(status.push).toMatchObject({
      kind: 'remote',
      remote: 'origin',
      branch: 'feat/gh-no-u',
      setUpstream: false,
    })

    const created = await service.createPullRequest(fixture.local, {
      title: 'Add feature',
      body: 'Body',
      base: 'main',
      draft: false,
    })
    expect(created.number).toBe(99)
    expect(created.head).toBe('feat/gh-no-u')
    expect(
      ghCalls.some(
        (args) =>
          args[0] === 'pr' &&
          args[1] === 'create' &&
          args.includes('--repo=github.com/octo/repo') &&
          args.includes('--head=feat/gh-no-u'),
      ),
    ).toBe(true)
  })
})

describe('amendCommit and unborn branch status', () => {
  const amendCleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    while (amendCleanups.length > 0) await amendCleanups.pop()!()
  })

  async function makeService(exec?: Exec) {
    const service = createGitService({ env: ENV, log: () => {} }, exec ? { exec } : undefined)
    amendCleanups.push(() => service.dispose())
    return service
  }

  it('amends only selected files into an unpushed commit and leaves other changes untouched', async () => {
    const fixture = await createRepoFixture({ a: 'v1\n', keep: 'stay\n' })
    amendCleanups.push(fixture.cleanup)
    await writeFile(path.join(fixture.repo, 'a'), 'v2\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'second commit')

    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    const parentBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD^')

    // Selected modified file, selected untracked file, unselected staged file, unselected unstaged file.
    await writeFile(path.join(fixture.repo, 'a'), 'v3\n')
    await writeFile(path.join(fixture.repo, 'added.txt'), 'new file\n')
    await writeFile(path.join(fixture.repo, 'staged-other.txt'), 'staged\n')
    gitSync(fixture.repo, 'add', 'staged-other.txt')
    await writeFile(path.join(fixture.repo, 'keep'), 'dirty-unselected\n')

    const service = await makeService(fixture.exec)
    const beforeStatus = await service.status(fixture.repo)
    expect(beforeStatus.head.pushed).toBe(false)
    expect(beforeStatus.head.merge).toBe(false)

    const op = await service.amendCommit(
      fixture.repo,
      'second commit amended',
      ['a', 'added.txt'],
      headBefore,
    )
    expect(op.status.head.oid).not.toBe(headBefore)
    expect(op.status.head.pushed).toBe(false)
    expect(op.status.head.merge).toBe(false)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(parentBefore)
    expect(gitSync(fixture.repo, 'log', '-1', '--format=%s')).toBe('second commit amended')
    expect(gitShow(fixture.repo, 'HEAD:a')).toBe('v3')
    expect(gitShow(fixture.repo, 'HEAD:added.txt')).toBe('new file')
    expect(gitShow(fixture.repo, 'HEAD:keep')).toBe('stay')
    expect(gitShow(fixture.repo, 'HEAD:staged-other.txt')).toBeNull()
    expect(gitShortStatus(fixture.repo)).toBe(' M keep\nA  staged-other.txt')
  })

  it('refuses amending when HEAD is already pushed to upstream or any other remote', async () => {
    const fixture = await createRepoFixture({ a: 'v1\n' })
    amendCleanups.push(fixture.cleanup)
    const originBare = path.join(fixture.root, 'origin.git')
    const backupBare = path.join(fixture.root, 'backup.git')
    await mkdir(originBare)
    await mkdir(backupBare)
    gitSync(originBare, 'init', '--bare', '-q')
    gitSync(backupBare, 'init', '--bare', '-q')
    gitSync(fixture.repo, 'remote', 'add', 'origin', originBare)
    gitSync(fixture.repo, 'remote', 'add', 'backup', backupBare)

    // 1. Pushed to upstream origin/main.
    const branch = gitSync(fixture.repo, 'branch', '--show-current')
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', branch)
    const pushedHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, 'a'), 'edited-after-origin-push\n')

    const service = await makeService(fixture.exec)
    const originStatus = await service.status(fixture.repo)
    expect(originStatus.head.pushed).toBe(true)

    await expect(
      service.amendCommit(fixture.repo, 'should fail', ['a'], pushedHead),
    ).rejects.toThrow(/already pushed/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(pushedHead)
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('edited-after-origin-push\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M a')

    // 2. Branch with NO configured upstream, but commit was pushed to secondary remote `backup`.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'local-only')
    await writeFile(path.join(fixture.repo, 'a'), 'local-commit\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'local commit')
    const secondHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    gitSync(fixture.repo, 'push', '-q', 'backup', 'HEAD:refs/heads/archived-copy')

    await writeFile(path.join(fixture.repo, 'a'), 'edited-after-backup-push\n')
    const service2 = await makeService(fixture.exec)
    const backupStatus = await service2.status(fixture.repo)
    expect(backupStatus.head.branch).toBe('local-only')
    expect(backupStatus.upstream).toBeNull()
    expect(backupStatus.head.pushed).toBe(true)

    await expect(
      service2.amendCommit(fixture.repo, 'should also fail', ['a'], secondHead),
    ).rejects.toThrow(/already pushed/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(secondHead)
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('edited-after-backup-push\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M a')
  })

  it('refuses amending a merge commit and leaves working tree untouched', async () => {
    const fixture = await createRepoFixture({ a: 'base\n' })
    amendCleanups.push(fixture.cleanup)
    const defaultBranch = gitSync(fixture.repo, 'branch', '--show-current')

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'side')
    await writeFile(path.join(fixture.repo, 'side.txt'), 'side\n')
    gitSync(fixture.repo, 'add', 'side.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'side commit')

    gitSync(fixture.repo, 'checkout', '-q', defaultBranch)
    await writeFile(path.join(fixture.repo, 'main.txt'), 'main\n')
    gitSync(fixture.repo, 'add', 'main.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'main commit')

    gitSync(fixture.repo, 'merge', '--no-ff', '-q', '-m', 'merge side', 'side')
    const mergeHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, 'a'), 'after-merge\n')

    const service = await makeService(fixture.exec)
    const status = await service.status(fixture.repo)
    expect(status.head.merge).toBe(true)
    expect(status.head.pushed).toBe(false)

    await expect(
      service.amendCommit(fixture.repo, 'should fail merge', ['a'], mergeHead),
    ).rejects.toThrow(/merge commit/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(mergeHead)
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('after-merge\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M a')
  })

  it('refuses amending during an in-progress rebase or merge and leaves files untouched', async () => {
    const fixture = await createRepoFixture({ a: 'base\n' })
    amendCleanups.push(fixture.cleanup)
    const defaultBranch = gitSync(fixture.repo, 'branch', '--show-current')

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feature')
    await writeFile(path.join(fixture.repo, 'a'), 'feature-change\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'feature commit')

    gitSync(fixture.repo, 'checkout', '-q', defaultBranch)
    await writeFile(path.join(fixture.repo, 'a'), 'main-change\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'main commit')

    gitSync(fixture.repo, 'checkout', '-q', 'feature')
    // Start a rebase that pauses on conflict.
    expect(() => gitSync(fixture.repo, 'rebase', defaultBranch)).toThrow()
    const rebaseHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, 'extra.txt'), 'untouched\n')

    const service = await makeService(fixture.exec)
    await expect(
      service.amendCommit(fixture.repo, 'should fail rebase', ['extra.txt'], rebaseHead),
    ).rejects.toThrow(/merge or rebase/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(rebaseHead)
    expect(await readFile(path.join(fixture.repo, 'extra.txt'), 'utf8')).toBe('untouched\n')
    gitSync(fixture.repo, 'rebase', '--abort')

    // Start a merge that pauses with --no-commit (MERGE_HEAD present, no conflicts).
    gitSync(fixture.repo, 'checkout', '-q', defaultBranch)
    await writeFile(path.join(fixture.repo, 'other.txt'), 'other\n')
    gitSync(fixture.repo, 'add', 'other.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'other commit')
    gitSync(fixture.repo, 'checkout', '-q', 'feature')
    await writeFile(path.join(fixture.repo, 'a'), 'main-change\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'align a')
    gitSync(fixture.repo, 'merge', '--no-commit', '--no-ff', defaultBranch)
    const mergingHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await expect(
      service.amendCommit(fixture.repo, 'should fail merge op', ['extra.txt'], mergingHead),
    ).rejects.toThrow(/merge or rebase/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(mergingHead)
    expect(await readFile(path.join(fixture.repo, 'extra.txt'), 'utf8')).toBe('untouched\n')
    gitSync(fixture.repo, 'merge', '--abort')
  })

  it('refuses amending when HEAD changed since expectedHead was read', async () => {
    const fixture = await createRepoFixture({ a: 'v1\n' })
    amendCleanups.push(fixture.cleanup)
    const staleHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a'), 'v2\n')
    gitSync(fixture.repo, 'add', 'a')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'newer commit')
    const currentHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a'), 'v3\n')
    const service = await makeService(fixture.exec)
    await expect(
      service.amendCommit(fixture.repo, 'stale amend', ['a'], staleHead),
    ).rejects.toThrow(/HEAD changed/i)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(currentHead)
    expect(await readFile(path.join(fixture.repo, 'a'), 'utf8')).toBe('v3\n')
    expect(gitShortStatus(fixture.repo)).toBe(' M a')
  })

  it('preserves real branch name on an unborn git init repo while refusing amend and branch writes', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-unborn-')))
    amendCleanups.push(() => rm(root, { recursive: true, force: true }))
    gitSync(root, 'init', '-q', '-b', 'main')
    await writeFile(path.join(root, 'readme.md'), 'hello\n')

    const service = await makeService()
    const status = await service.status(root)
    expect(status.repo?.root).toBe(root)
    expect(status.head.branch).toBe('main')
    expect(status.head.oid).toBeNull()
    expect(status.head.detached).toBe(false)
    expect(status.head.pushed).toBeUndefined()
    expect(status.head.merge).toBeUndefined()
    expect(status.push).toBeNull()

    const [summary] = await service.repositories([{ root, name: 'unborn', source: 'root' }])
    expect(summary).toMatchObject({ branch: 'main', unborn: true, changed: 1 })

    await expect(
      service.amendCommit(root, 'cannot amend unborn', ['readme.md'], 'a'.repeat(40)),
    ).rejects.toThrow(/no commit to amend/i)
    await expect(service.pull(root)).rejects.toThrow(/detached or has no commits/i)
    await expect(service.publishBranch(root, 'origin')).rejects.toThrow(
      /detached or has no commits/i,
    )
    expect(await readFile(path.join(root, 'readme.md'), 'utf8')).toBe('hello\n')
  })
})

describe('tracked file-to-directory replacements in commitFiles (#13008)', () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function replaceFileWithDir(repo: string, stageBoth = false): Promise<void> {
    await rm(path.join(repo, 'config'))
    await mkdir(path.join(repo, 'config'))
    await writeFile(path.join(repo, 'config', 'draft.txt'), 'new draft\n')
    if (stageBoth) {
      gitSync(repo, 'add', '-A', 'config')
    }
  }

  it('commits unstaged and pre-staged file-to-directory replacements atomically without disturbing unrelated staged files', async () => {
    for (const staged of [false, true]) {
      const fixture = await createRepoFixture({
        config: 'old content\n',
        'base.txt': 'base\n',
      })
      cleanups.push(fixture.cleanup)
      await replaceFileWithDir(fixture.repo, staged)

      // Keep both an unrelated staged file and an unselected staged sibling inside `config/`.
      await writeFile(path.join(fixture.repo, 'other-staged.txt'), 'keep\n')
      gitSync(fixture.repo, 'add', 'other-staged.txt')
      if (staged) {
        await writeFile(path.join(fixture.repo, 'config', 'unselected.txt'), 'stay-staged\n')
        gitSync(fixture.repo, 'add', 'config/unselected.txt')
      }

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      await service.commitChanges(fixture.repo, 'Replace config file with directory', [
        'config',
        'config/draft.txt',
      ])

      expect(gitSync(fixture.repo, 'cat-file', '-t', 'HEAD:config')).toBe('tree')
      expect(gitSync(fixture.repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual([
        'base.txt',
        'config/draft.txt',
      ])
      expect(gitShow(fixture.repo, 'HEAD:config/draft.txt')).toBe('new draft')
      expect(gitShow(fixture.repo, 'HEAD:base.txt')).toBe('base')
      expect(gitShow(fixture.repo, 'HEAD:other-staged.txt')).toBeNull()
      expect(gitShow(fixture.repo, ':other-staged.txt')).toBe('keep')
      if (staged) {
        expect(gitShow(fixture.repo, 'HEAD:config/unselected.txt')).toBeNull()
        expect(gitShow(fixture.repo, ':config/unselected.txt')).toBe('stay-staged')
      } else {
        expect(gitShortStatus(fixture.repo)).toBe('A  other-staged.txt')
      }
    }
  })

  it('amends unstaged and pre-staged file-to-directory replacements atomically', async () => {
    for (const staged of [false, true]) {
      const fixture = await createRepoFixture({
        config: 'old content\n',
        'base.txt': 'base\n',
      })
      cleanups.push(fixture.cleanup)
      const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')
      await replaceFileWithDir(fixture.repo, staged)

      const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
      cleanups.push(() => service.dispose())

      await service.amendCommit(
        fixture.repo,
        'Amended with config directory',
        ['config', 'config/draft.txt'],
        headBefore,
      )

      expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).not.toBe(headBefore)
      expect(gitSync(fixture.repo, 'rev-list', '--count', 'HEAD')).toBe('1')
      expect(gitSync(fixture.repo, 'cat-file', '-t', 'HEAD:config')).toBe('tree')
      expect(gitSync(fixture.repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual([
        'base.txt',
        'config/draft.txt',
      ])
      expect(gitShow(fixture.repo, 'HEAD:config/draft.txt')).toBe('new draft')
      expect(gitShow(fixture.repo, 'HEAD:base.txt')).toBe('base')
      expect(gitShortStatus(fixture.repo)).toBe('')
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves the real index intact when a hook rejects file-to-directory commit or amend',
    async () => {
      for (const amend of [false, true]) {
        for (const staged of [false, true]) {
          const fixture = await createRepoFixture({
            config: 'old content\n',
            'base.txt': 'base\n',
          })
          cleanups.push(fixture.cleanup)
          const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')
          await replaceFileWithDir(fixture.repo, staged)

          const hook = path.join(fixture.repo, '.git', 'hooks', 'pre-commit')
          await mkdir(path.dirname(hook), { recursive: true })
          await writeFile(hook, '#!/bin/sh\necho "hook refused" >&2\nexit 1\n')
          await chmod(hook, 0o755)

          const cachedBefore = gitSync(fixture.repo, 'diff', '--cached', '--name-status')
          const statusBefore = gitShortStatus(fixture.repo)

          const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
          cleanups.push(() => service.dispose())

          await expect(
            amend
              ? service.amendCommit(
                  fixture.repo,
                  'Should fail',
                  ['config', 'config/draft.txt'],
                  headBefore,
                )
              : service.commitChanges(fixture.repo, 'Should fail', ['config', 'config/draft.txt']),
          ).rejects.toThrow(/hook refused/)

          expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(headBefore)
          expect(gitSync(fixture.repo, 'diff', '--cached', '--name-status')).toBe(cachedBefore)
          expect(gitShortStatus(fixture.repo)).toBe(statusBefore)
        }
      }
    },
  )

  it('commits deletion-only file-to-directory and reverse directory-to-file replacements cleanly', async () => {
    // 1. Deletion-only commit while `config/` holds an unselected untracked child.
    const delFixture = await createRepoFixture({
      config: 'old content\n',
      'base.txt': 'base\n',
    })
    cleanups.push(delFixture.cleanup)
    await replaceFileWithDir(delFixture.repo, false)

    const delService = createGitService({ env: ENV, log: () => {} }, { exec: delFixture.exec })
    cleanups.push(() => delService.dispose())

    await delService.commitChanges(delFixture.repo, 'Delete config file only', ['config'])
    expect(gitShow(delFixture.repo, 'HEAD:config')).toBeNull()
    expect(gitShow(delFixture.repo, 'HEAD:config/draft.txt')).toBeNull()
    expect(gitShortStatus(delFixture.repo)).toBe('?? config/')
    expect(await readFile(path.join(delFixture.repo, 'config', 'draft.txt'), 'utf8')).toBe(
      'new draft\n',
    )

    // 2. Reverse: tracked directory child `dir/old.txt` replaced by regular file `dir`.
    const revFixture = await createRepoFixture({
      'dir/old.txt': 'nested\n',
      'base.txt': 'base\n',
    })
    cleanups.push(revFixture.cleanup)
    await rm(path.join(revFixture.repo, 'dir'), { recursive: true, force: true })
    await writeFile(path.join(revFixture.repo, 'dir'), 'now a file\n')

    const revService = createGitService({ env: ENV, log: () => {} }, { exec: revFixture.exec })
    cleanups.push(() => revService.dispose())

    await revService.commitChanges(revFixture.repo, 'Replace dir with file', ['dir/old.txt', 'dir'])
    expect(gitShow(revFixture.repo, 'HEAD:dir/old.txt')).toBeNull()
    expect(gitShow(revFixture.repo, 'HEAD:dir')).toBe('now a file')
    expect(gitShortStatus(revFixture.repo)).toBe('')
  })
})
