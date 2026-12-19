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
import { commitFiles, discardFiles } from './operations'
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
