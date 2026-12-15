import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createExec } from './exec'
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

describe('GitService nested repository rebinding (#6010)', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('rebinds a cached subfolder alias to a newly initialized nested repo before committing', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-nested-')))
    const runner = createExec(() => ENV)
    cleanups.push(async () => {
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    })

    const outer = path.join(root, 'outer')
    const sub = path.join(outer, 'sub')
    await mkdir(sub, { recursive: true })
    gitSync(outer, 'init', '-q', '-b', 'main')
    await writeFile(path.join(outer, 'a.txt'), 'outer base\n')
    await writeFile(path.join(sub, 'a.txt'), 'nested base\n')
    gitSync(outer, 'add', '.')
    gitSync(outer, 'commit', '-q', '-m', 'initial outer')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: runner.exec })
    cleanups.push(() => service.dispose())

    // Prime the alias cache while `sub` is still a plain subfolder of `outer`.
    const initial = await service.status(sub)
    expect(initial.repo?.root).toBe(outer)

    // Initialize `sub` as an independent nested repository.
    gitSync(sub, 'init', '-q', '-b', 'main')
    gitSync(sub, 'add', '.')
    gitSync(sub, 'commit', '-q', '-m', 'nested initial')

    // Modify identically named files in both repositories.
    await writeFile(path.join(outer, 'a.txt'), 'outer pending\n')
    await writeFile(path.join(sub, 'a.txt'), 'nested pending\n')

    const outerHeadBefore = gitSync(outer, 'rev-parse', 'HEAD')
    const subHeadBefore = gitSync(sub, 'rev-parse', 'HEAD')

    const result = await service.commitChanges(sub, 'commit nested change', ['a.txt'])
    const outerHeadAfter = gitSync(outer, 'rev-parse', 'HEAD')
    const subHeadAfter = gitSync(sub, 'rev-parse', 'HEAD')

    expect(result.status.repo?.root).toBe(sub)
    expect(outerHeadAfter).toBe(outerHeadBefore)
    expect(subHeadAfter).not.toBe(subHeadBefore)
    expect(gitSync(sub, 'log', '-1', '--format=%s')).toBe('commit nested change')
    expect(gitSync(sub, 'show', 'HEAD:a.txt')).toBe('nested pending')
    // Parent repository still has its own pending edit untouched.
    expect(await readFile(path.join(outer, 'a.txt'), 'utf8')).toBe('outer pending\n')
    expect(gitSync(outer, 'status', '--short', 'a.txt')).toBe('M a.txt')
  })

  it('keeps parent and nested repositories isolated on status, changes, and retainers after rebinding', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-nested-iso-')))
    const runner = createExec(() => ENV)
    cleanups.push(async () => {
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    })

    const outer = path.join(root, 'outer')
    const sub = path.join(outer, 'sub')
    await mkdir(sub, { recursive: true })
    gitSync(outer, 'init', '-q', '-b', 'main')
    await writeFile(path.join(outer, 'outer.txt'), 'outer\n')
    await writeFile(path.join(sub, 'sub.txt'), 'sub\n')
    gitSync(outer, 'add', '.')
    gitSync(outer, 'commit', '-q', '-m', 'init')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: runner.exec })
    cleanups.push(() => service.dispose())

    // Both parent and subfolder are cached and retained against `outer`.
    service.retain(outer, 'port-1')
    service.retain(sub, 'port-2')
    expect((await service.status(outer)).repo?.root).toBe(outer)
    expect((await service.status(sub)).repo?.root).toBe(outer)

    // Turn `sub` into a nested repository and modify only `sub/sub.txt`.
    gitSync(sub, 'init', '-q', '-b', 'main')
    gitSync(sub, 'add', '.')
    gitSync(sub, 'commit', '-q', '-m', 'nested init')
    await writeFile(path.join(sub, 'sub.txt'), 'sub edited\n')

    const subStatus = await service.status(sub)
    const outerStatus = await service.status(outer)
    expect(subStatus.repo?.root).toBe(sub)
    expect(outerStatus.repo?.root).toBe(outer)

    const subChanges = await service.changes(sub)
    expect(subChanges.map((entry) => entry.path)).toEqual(['sub.txt'])

    service.release(sub, 'port-2')
    service.release(outer, 'port-1')
  })
})
