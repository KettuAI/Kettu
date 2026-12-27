import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isValidTagName } from '@shared/git'
import { createExec, type Exec } from './exec'
import { push } from './operations'
import { readUnpushedTags } from './push-tags'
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
  bare: string
  local: string
  calls: { file: string; args: readonly string[] }[]
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(options: { initialPush?: boolean } = {}): Promise<RepoFixture> {
  const { initialPush = true } = options
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-atomic-push-')))
  const bare = path.join(root, 'remote.git')
  const local = path.join(root, 'local')

  gitSync(root, 'init', '--bare', '-q', '-b', 'main', bare)
  gitSync(root, 'init', '-q', '-b', 'main', local)
  gitSync(local, 'remote', 'add', 'origin', bare)

  await writeFile(path.join(local, 'README.md'), 'init\n')
  gitSync(local, 'add', '.')
  gitSync(local, 'commit', '-q', '-m', 'Initial commit')

  if (initialPush) {
    gitSync(local, 'push', '-q', '-u', 'origin', 'main')
  }

  const calls: { file: string; args: readonly string[] }[] = []
  const runner = createExec(() => ENV)
  const exec: Exec = (file, args, opts) => {
    calls.push({ file, args: [...args] })
    return runner.exec(file, args, opts)
  }

  return {
    root,
    bare,
    local,
    calls,
    exec,
    async cleanup() {
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

function bareRefs(bare: string): Map<string, string> {
  const out = gitSync(bare, 'for-each-ref', '--format=%(refname) %(objectname)')
  const map = new Map<string, string>()
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    const [ref, oid] = line.split(' ')
    if (ref && oid) map.set(ref, oid)
  }
  return map
}

describe('tag name validation', () => {
  it('accepts valid semver and hierarchical tag names', () => {
    expect(isValidTagName('v1.0.0')).toBe(true)
    expect(isValidTagName('v0.0.10+23')).toBe(true)
    expect(isValidTagName('release/v1.2.3-rc.1')).toBe(true)
    expect(isValidTagName('2026.12.01')).toBe(true)
  })

  it('rejects option-like, refspec-injecting, and malformed tag names', () => {
    expect(isValidTagName('')).toBe(false)
    expect(isValidTagName('-v1.0.0')).toBe(false)
    expect(isValidTagName('--delete')).toBe(false)
    expect(isValidTagName('v1:refs/heads/main')).toBe(false)
    expect(isValidTagName('v1..v2')).toBe(false)
    expect(isValidTagName('v1@{0}')).toBe(false)
    expect(isValidTagName('v1 with space')).toBe(false)
    expect(isValidTagName('v1\nline')).toBe(false)
    expect(isValidTagName('release/.hidden')).toBe(false)
    expect(isValidTagName('release/v1.lock')).toBe(false)
    expect(isValidTagName('/leading')).toBe(false)
    expect(isValidTagName('trailing/')).toBe(false)
    expect(isValidTagName('trailing.')).toBe(false)
    expect(isValidTagName('@')).toBe(false)
    expect(isValidTagName('HEAD')).toBe(false)
  })
})

describe('unpushed tag detection and atomic push against real git repositories', () => {
  const cleanups: (() => Promise<void>)[] = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('never runs tag or ls-remote queries during routine git status polling', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.local, 'a.txt'), 'one\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Add a')
    gitSync(fixture.local, 'tag', 'v1.0.0')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    fixture.calls.length = 0
    await service.status(fixture.local)

    expect(fixture.calls.some((call) => call.args.includes('ls-remote'))).toBe(false)
    expect(fixture.calls.some((call) => call.args.includes('refs/tags'))).toBe(false)
  })

  it('skips ls-remote completely when unpushed commits have no local tags', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    // Old tag on an already pushed commit.
    gitSync(fixture.local, 'tag', 'v0.1.0-old')
    await writeFile(path.join(fixture.local, 'a.txt'), 'next\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Untagged commit')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    fixture.calls.length = 0
    const tags = await service.pushTags(fixture.local, 'origin', 'main')

    expect(tags).toEqual([])
    expect(fixture.calls.some((call) => call.args.includes('ls-remote'))).toBe(false)
  })

  it('detects both lightweight and annotated tags on unpushed commits and filters tags already on remote', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.local, 'a.txt'), 'c1\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'First unpushed')
    const oid1 = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v1.0.0-rc.1+build.2')

    await writeFile(path.join(fixture.local, 'a.txt'), 'c2\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Second unpushed')
    const oid2 = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v1.0.0-light')
    gitSync(fixture.local, 'tag', '-a', 'v1.0.0-ann', '-m', 'Release v1.0.0')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    fixture.calls.length = 0
    const detected = await service.pushTags(fixture.local, 'origin', 'main')

    expect(detected.map((t) => t.name)).toEqual(
      expect.arrayContaining(['v1.0.0-light', 'v1.0.0-ann', 'v1.0.0-rc.1+build.2']),
    )
    expect(detected).toHaveLength(3)
    // Tags on the newer commit come first.
    expect(detected[0]!.oid).toBe(oid2)
    expect(detected[1]!.oid).toBe(oid2)
    expect(detected[2]).toEqual({ name: 'v1.0.0-rc.1+build.2', oid: oid1, annotated: false })
    expect(detected.find((t) => t.name === 'v1.0.0-light')).toEqual({
      name: 'v1.0.0-light',
      oid: oid2,
      annotated: false,
    })
    expect(detected.find((t) => t.name === 'v1.0.0-ann')).toEqual({
      name: 'v1.0.0-ann',
      oid: oid2,
      annotated: true,
    })
    expect(fixture.calls.some((call) => call.args.includes('ls-remote'))).toBe(true)

    // Push one tag manually to the remote; subsequent detection skips it.
    gitSync(fixture.local, 'push', '-q', 'origin', 'refs/tags/v1.0.0-light')
    const remaining = await service.pushTags(fixture.local, 'origin', 'main')
    expect(remaining.map((t) => t.name)).toEqual(['v1.0.0-ann', 'v1.0.0-rc.1+build.2'])
  })

  it('detects tags on new publish branches without pulling in old history tags', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    // Local-only tag on an already-pushed base commit should not be included for a new branch.
    gitSync(fixture.local, 'tag', 'v0.1.0-base-local')
    gitSync(fixture.local, 'checkout', '-q', '-b', 'release/v2')
    await writeFile(path.join(fixture.local, 'release.txt'), 'v2\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Prepare v2')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v2.0.0-light')
    gitSync(fixture.local, 'tag', '-a', 'v2.0.0-ann', '-m', 'v2 release')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const tags = await service.pushTags(fixture.local, 'origin')
    expect(tags.map((t) => t.name).sort()).toEqual(['v2.0.0-ann', 'v2.0.0-light'])
    expect(tags.every((t) => t.oid === headOid)).toBe(true)
  })

  it('detects tags when publishing to a brand-new empty remote with no remote-tracking refs', async () => {
    const fixture = await createRepoFixture({ initialPush: false })
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.local, 'tag', 'v0.0.1')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const tags = await service.pushTags(fixture.local, 'origin')
    expect(tags).toEqual([{ name: 'v0.0.1', oid: headOid, annotated: false }])
  })

  it('atomically pushes branch and explicit lightweight + annotated tags without --follow-tags', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.local, 'a.txt'), 'release\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Release commit')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v1.0.0-light')
    gitSync(fixture.local, 'tag', '-a', 'v1.0.0-ann', '-m', 'Annotated release')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    fixture.calls.length = 0
    await service.push(fixture.local, {
      remote: 'origin',
      branch: 'main',
      tags: ['v1.0.0-light', 'v1.0.0-ann'],
    })

    const pushCall = fixture.calls.find((call) => call.args[0] === 'push')
    expect(pushCall).toBeDefined()
    expect(pushCall!.args).toContain('--atomic')
    expect(pushCall!.args).not.toContain('--follow-tags')
    expect(pushCall!.args).toContain('refs/heads/main:refs/heads/main')
    expect(pushCall!.args).toContain('refs/tags/v1.0.0-light')
    expect(pushCall!.args).toContain('refs/tags/v1.0.0-ann')

    const refs = bareRefs(fixture.bare)
    expect(refs.get('refs/heads/main')).toBe(headOid)
    expect(refs.get('refs/tags/v1.0.0-light')).toBe(headOid)
    expect(refs.has('refs/tags/v1.0.0-ann')).toBe(true)
    expect(gitSync(fixture.bare, 'rev-parse', 'refs/tags/v1.0.0-ann^{commit}')).toBe(headOid)
  })

  it('atomically publishes a new branch together with selected tags and sets upstream', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat/tagged')
    await writeFile(path.join(fixture.local, 'feat.txt'), 'feat\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Tagged feature')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v2.0.0-light')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    const op = await service.publishBranch(fixture.local, 'origin', ['v2.0.0-light'])
    expect(op.status.upstream?.name).toBe('origin/feat/tagged')

    const refs = bareRefs(fixture.bare)
    expect(refs.get('refs/heads/feat/tagged')).toBe(headOid)
    expect(refs.get('refs/tags/v2.0.0-light')).toBe(headOid)
  })

  it('leaves local tags unpushed on branch-only push', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.local, 'a.txt'), 'branch-only\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Branch only commit')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v1.2.3')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    fixture.calls.length = 0
    await service.push(fixture.local, { remote: 'origin', branch: 'main' })

    const pushCall = fixture.calls.find((call) => call.args[0] === 'push')
    expect(pushCall!.args).toContain('--no-follow-tags')
    expect(pushCall!.args).not.toContain('--atomic')

    const refs = bareRefs(fixture.bare)
    expect(refs.get('refs/heads/main')).toBe(headOid)
    expect(refs.has('refs/tags/v1.2.3')).toBe(false)
  })

  it('does not implicitly push annotated tags when push.followTags is enabled (#13007)', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    gitSync(fixture.local, 'config', 'push.followTags', 'true')
    await writeFile(path.join(fixture.local, 'a.txt'), 'follow-tags\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Commit with annotated tag')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', '-a', 'rc1', '-m', 'Candidate')
    gitSync(fixture.local, 'tag', 'light')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    // 1. Explicit branch-only push updates the branch and leaves both local tags unpushed.
    fixture.calls.length = 0
    await service.push(fixture.local, { remote: 'origin', branch: 'main' })

    const pushCall = fixture.calls.find((call) => call.args[0] === 'push')
    expect(pushCall).toBeDefined()
    expect(pushCall!.args).toContain('--no-follow-tags')
    expect(pushCall!.args).not.toContain('--atomic')

    const refsAfterBranchOnly = bareRefs(fixture.bare)
    expect(refsAfterBranchOnly.get('refs/heads/main')).toBe(headOid)
    expect(refsAfterBranchOnly.has('refs/tags/rc1')).toBe(false)
    expect(refsAfterBranchOnly.has('refs/tags/light')).toBe(false)

    // 2. Pushing a selected tag pushes only that tag, not other local annotated tags.
    gitSync(fixture.local, 'tag', '-a', 'rc2', '-m', 'Second candidate')
    await service.push(fixture.local, { remote: 'origin', branch: 'main', tags: ['light'] })
    const refsAfterSelected = bareRefs(fixture.bare)
    expect(refsAfterSelected.get('refs/tags/light')).toBe(headOid)
    expect(refsAfterSelected.has('refs/tags/rc1')).toBe(false)
    expect(refsAfterSelected.has('refs/tags/rc2')).toBe(false)

    // 3. Publishing a new branch without tags also keeps annotated tags local.
    gitSync(fixture.local, 'checkout', '-q', '-b', 'feat/no-follow')
    await writeFile(path.join(fixture.local, 'feat.txt'), 'feat\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Feature commit')
    const featOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', '-a', 'feat-rc1', '-m', 'Feature candidate')

    await service.publishBranch(fixture.local, 'origin')
    const refsAfterPublish = bareRefs(fixture.bare)
    expect(refsAfterPublish.get('refs/heads/feat/no-follow')).toBe(featOid)
    expect(refsAfterPublish.has('refs/tags/feat-rc1')).toBe(false)
  })

  it('rolls back branch update atomically when a tag ref fails on the remote', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const initialOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v3.0.0')
    gitSync(fixture.local, 'push', '-q', 'origin', 'refs/tags/v3.0.0')

    await writeFile(path.join(fixture.local, 'a.txt'), 'conflict\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Conflicting tag commit')
    gitSync(fixture.local, 'tag', '-f', 'v3.0.0')
    gitSync(fixture.local, 'tag', 'v3.0.1')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(
      service.push(fixture.local, {
        remote: 'origin',
        branch: 'main',
        tags: ['v3.0.0', 'v3.0.1'],
      }),
    ).rejects.toThrow(/atomic push failed|already exists/i)

    const refs = bareRefs(fixture.bare)
    expect(refs.get('refs/heads/main')).toBe(initialOid)
    expect(refs.has('refs/tags/v3.0.1')).toBe(false)
  })

  it('surfaces a clear error when remote does not support --atomic and allows branch-only fallback', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    const initialOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.bare, 'config', 'receive.advertiseAtomic', 'false')

    await writeFile(path.join(fixture.local, 'a.txt'), 'no-atomic\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Commit for non-atomic server')
    const headOid = gitSync(fixture.local, 'rev-parse', 'HEAD')
    gitSync(fixture.local, 'tag', 'v4.0.0')

    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => service.dispose())

    await expect(
      service.push(fixture.local, {
        remote: 'origin',
        branch: 'main',
        tags: ['v4.0.0'],
      }),
    ).rejects.toThrow(/does not support --atomic/i)

    expect(bareRefs(fixture.bare).get('refs/heads/main')).toBe(initialOid)
    expect(bareRefs(fixture.bare).has('refs/tags/v4.0.0')).toBe(false)

    // Branch-only push succeeds as fallback.
    await service.push(fixture.local, { remote: 'origin', branch: 'main' })
    expect(bareRefs(fixture.bare).get('refs/heads/main')).toBe(headOid)
    expect(bareRefs(fixture.bare).has('refs/tags/v4.0.0')).toBe(false)
  })

  it('rejects flag-injecting or invalid tag names in push operation', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await expect(
      push(fixture.exec, fixture.local, 'main', {
        remote: 'origin',
        branch: 'main',
        setUpstream: false,
        tags: ['--force'],
      }),
    ).rejects.toThrow()

    await expect(
      push(fixture.exec, fixture.local, 'main', {
        remote: 'origin',
        branch: 'main',
        setUpstream: false,
        tags: ['v1:refs/heads/main'],
      }),
    ).rejects.toThrow()
  })

  it('degrades cleanly to an empty tag list when ls-remote fails', async () => {
    const fixture = await createRepoFixture()
    cleanups.push(() => fixture.cleanup())

    await writeFile(path.join(fixture.local, 'a.txt'), 'offline\n')
    gitSync(fixture.local, 'add', '.')
    gitSync(fixture.local, 'commit', '-q', '-m', 'Offline tagged commit')
    gitSync(fixture.local, 'tag', 'v5.0.0')

    const brokenExec: Exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'ls-remote') {
        return {
          code: 128,
          stdout: '',
          stderr: 'fatal: unable to access remote',
          failure: null,
          message: 'exit 128',
        }
      }
      return fixture.exec(file, args, opts)
    }

    const tags = await readUnpushedTags(brokenExec, fixture.local, {
      branch: 'main',
      remote: 'origin',
      remoteBranch: 'main',
    })
    expect(tags).toEqual([])
  })
})
