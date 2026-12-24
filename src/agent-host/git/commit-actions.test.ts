import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_METHODS } from '@shared/agent-host'
import {
  GIT_COMMIT_ACTION_METHODS,
  MAX_TAG_MESSAGE_LENGTH,
  type GitCommitActionFailure,
} from '@shared/git'
import { HOST_REQUEST_LIMITS } from '@shared/host-request-limits'
import { isDirectRemoteMethod, isOtherHostMethod } from '@shared/host-sessions'
import { HOST_METHODS_OPEN } from '@shared/plugin-exposure'
import type { PortChannel } from '@shared/port-channel'
import { forbiddenToDevices } from '@shared/remote/allow-list'
import type { PortDevice } from '@shared/remote/device'
import { HostError } from '../errors'
import { PortHub, type Handlers } from '../rpc'
import { createValidators } from '../validate'
import {
  checkCommitOid,
  checkNewBranchName,
  checkNewTagName,
  checkTagMessage,
  parseOverwrittenFiles,
} from './commit-actions'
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

async function exists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

interface RepoFixture {
  root: string
  repo: string
  calls: { file: string; args: readonly string[] }[]
  exec: Exec
  cleanup(): Promise<void>
}

async function createRepoFixture(options: { initialCommit?: boolean } = {}): Promise<RepoFixture> {
  const { initialCommit = true } = options
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-commit-actions-')))
  const repo = path.join(root, 'repo')

  gitSync(root, 'init', '-q', '-b', 'main', repo)
  gitSync(repo, 'config', 'user.name', 'Test Author')
  gitSync(repo, 'config', 'user.email', 'test@example.com')
  gitSync(repo, 'config', 'commit.gpgsign', 'false')

  if (initialCommit) {
    await writeFile(path.join(repo, 'a.txt'), 'init-a\n')
    await writeFile(path.join(repo, 'b.txt'), 'init-b\n')
    gitSync(repo, 'add', '.')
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
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    },
  }
}

async function expectHostError(
  promise: Promise<unknown>,
  code: HostError['code'],
  expectedData?: Partial<GitCommitActionFailure>,
): Promise<HostError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(HostError)
    const hostError = error as HostError
    expect(hostError.code).toBe(code)
    if (expectedData !== undefined) {
      expect(hostError.data).toMatchObject(expectedData)
    }
    return hostError
  }
  throw new Error(`Expected HostError(${code}) but promise resolved`)
}

describe('commit action validation and stderr parsing', () => {
  it('validates commit OIDs and rejects options, refs, ranges, and non-hex input', () => {
    expect(checkCommitOid('abcd')).toBe('abcd')
    expect(checkCommitOid('0123456789abcdef0123456789abcdef01234567')).toBe(
      '0123456789abcdef0123456789abcdef01234567',
    )
    expect(checkCommitOid('A'.repeat(64))).toBe('A'.repeat(64))

    for (const bad of [
      '',
      'abc',
      'a'.repeat(65),
      '--all',
      '-n',
      'HEAD',
      'main',
      'abcd..ef01',
      'abcd^{commit}',
      'abcd ef01',
      'abcd\0ef01',
      'zzzzzzzz',
    ]) {
      expect(() => checkCommitOid(bad)).toThrow(HostError)
    }
  })

  it('validates branch names, tag names, and optional tag messages', () => {
    expect(checkNewBranchName('feat/refund')).toBe('feat/refund')
    expect(checkNewTagName('v1.2.3')).toBe('v1.2.3')
    expect(checkNewTagName('release/2026.1')).toBe('release/2026.1')

    for (const bad of [
      '',
      '-b',
      '--create',
      'HEAD',
      '@',
      'a..b',
      'a@{0}',
      '/lead',
      'trail/',
      'a//b',
      'end.',
      '.hidden',
      'dir/.hidden',
      'foo.lock',
      'has space',
      'has\nline',
      'has\0nul',
      'bad~1',
      'bad^1',
      'bad:ref',
      'bad*glob',
      'x'.repeat(251),
    ]) {
      expect(() => checkNewBranchName(bad)).toThrow(HostError)
      expect(() => checkNewTagName(bad)).toThrow(HostError)
    }

    expect(checkTagMessage(undefined)).toBeUndefined()
    expect(checkTagMessage('')).toBeUndefined()
    expect(checkTagMessage('   \n\t  ')).toBeUndefined()
    expect(checkTagMessage('#123 release\n- item')).toBe('#123 release\n- item')
    expect(() => checkTagMessage('bad\0msg')).toThrow(HostError)
    expect(() => checkTagMessage('x'.repeat(MAX_TAG_MESSAGE_LENGTH + 1))).toThrow(HostError)
  })

  it('parses overwritten files across checkout, merge, untracked, and abort stderr blocks', () => {
    const stderr = [
      'error: Your local changes to the following files would be overwritten by merge:',
      '\tsrc/a.ts',
      '\t说明 file.txt',
      'Please commit your changes or stash them before you merge.',
      'error: The following untracked working tree files would be overwritten by merge:',
      '\tnew-file.ts',
      '\tsrc/a.ts',
      'Please move or remove them before you merge.',
      "error: Entry 'added.txt' not uptodate. Cannot merge.",
      "error: Untracked working tree file 'legacy.txt' would be overwritten by merge.",
      'Aborting',
    ].join('\n')
    expect(parseOverwrittenFiles(stderr)).toEqual([
      'src/a.ts',
      '说明 file.txt',
      'new-file.ts',
      'added.txt',
      'legacy.txt',
    ])
  })

  it('grants paired computers and plugins the same access tier as git.commitChanges', () => {
    const hostMethodSet = new Set<string>(HOST_METHODS)
    const gitWriteOpen = new Set<string>(HOST_METHODS_OPEN['git.write'])
    const gitReadOpen = new Set<string>(HOST_METHODS_OPEN['git.read'])

    expect(forbiddenToDevices('git.commitChanges', { projectPath: '/repo' })).toBe(false)
    for (const method of GIT_COMMIT_ACTION_METHODS) {
      expect(hostMethodSet.has(method)).toBe(true)
      expect(forbiddenToDevices(method, { projectPath: '/repo' })).toBe(false)
      expect(isOtherHostMethod(method)).toBe(true)
      expect(isDirectRemoteMethod(method)).toBe(true)
      expect(
        method === 'git.compareWorkingTree' || method === 'git.compareCommits'
          ? gitReadOpen.has(method)
          : gitWriteOpen.has(method),
      ).toBe(true)
      expect(method in HOST_REQUEST_LIMITS).toBe(true)
    }
  })

  it('dispatches valid commit actions from a paired device and rejects invalid params before handlers run', async () => {
    const dispatched: { method: string; params: unknown }[] = []
    const handlers = new Proxy({} as Handlers, {
      get: (_, method: string) => (params: unknown) => {
        dispatched.push({ method, params })
        return Promise.resolve({ ok: true })
      },
    })
    const hub = new PortHub({
      handlers,
      validators: createValidators('darwin'),
      closed: () => {},
      log: () => {},
    })

    const sent: { type: string; id: number; error?: { code: string } }[] = []
    const waiters = new Map<number, () => void>()
    let onMessage: ((data: unknown) => void) | null = null
    const port: PortChannel<unknown> = {
      send: (message) => {
        const msg = message as { type: string; id: number; error?: { code: string } }
        sent.push(msg)
        waiters.get(msg.id)?.()
      },
      onMessage: (listener) => {
        onMessage = listener
      },
      onClose: () => {},
      close: () => {},
    }
    const device: PortDevice = { id: 'a'.repeat(32), name: 'Paired Mac' }
    hub.add(port, device)

    const request = (id: number, method: string, params: unknown): Promise<void> =>
      new Promise((resolve) => {
        waiters.set(id, resolve)
        onMessage?.({ type: 'request', id, method, params })
      })
    const oid = 'a'.repeat(40)

    // Invalid params are blocked by host validation before reaching any handler.
    await Promise.all([
      request(1, 'git.createBranch', { projectPath: '/repo', branch: '-bad', from: oid }),
      request(2, 'git.createTag', { projectPath: '/repo', name: 'v1.0', oid: '--all' }),
      request(3, 'git.cherryPick', { projectPath: '/repo', oid: 'HEAD' }),
      request(4, 'git.continueOperation', { projectPath: '/repo', kind: 'rebase' }),
    ])
    expect(dispatched).toEqual([])
    for (const id of [1, 2, 3, 4]) {
      expect(sent.find((msg) => msg.id === id)).toMatchObject({
        type: 'error',
        error: { code: 'invalid_params' },
      })
    }

    // Valid calls from the paired device pass through with the same rights as git.commitChanges.
    await Promise.all([
      request(10, 'git.createBranch', { projectPath: '/repo', branch: 'feat/x', from: oid }),
      request(11, 'git.createTag', { projectPath: '/repo', name: 'v1.0.0', oid, message: 'note' }),
      request(12, 'git.cherryPick', { projectPath: '/repo', oid }),
      request(13, 'git.revert', { projectPath: '/repo', oid }),
      request(14, 'git.continueOperation', { projectPath: '/repo', kind: 'cherry-pick' }),
      request(15, 'git.abortOperation', { projectPath: '/repo', kind: 'revert' }),
      request(16, 'git.compareWorkingTree', { projectPath: '/repo', oid }),
      request(17, 'git.compareCommits', { projectPath: '/repo', base: oid, head: oid }),
    ])
    expect(dispatched.map((call) => call.method).sort()).toEqual(
      [...GIT_COMMIT_ACTION_METHODS].sort(),
    )
    for (const id of [10, 11, 12, 13, 14, 15, 16, 17]) {
      expect(sent.find((msg) => msg.id === id)).toMatchObject({ type: 'response' })
    }
  })
})

describe('commit actions on a git repository', () => {
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function setup(options?: { initialCommit?: boolean }) {
    const fixture = await createRepoFixture(options)
    const service = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(async () => {
      await service.dispose()
      await fixture.cleanup()
    })
    return { fixture, service }
  }

  it('creates lightweight and annotated local tags without touching remotes', async () => {
    const { fixture, service } = await setup()
    const remote = path.join(fixture.root, 'origin.git')
    gitSync(fixture.root, 'init', '--bare', '-q', remote)
    gitSync(fixture.repo, 'remote', 'add', 'origin', remote)
    gitSync(fixture.repo, 'push', '-q', '-u', 'origin', 'main')

    const firstOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'second-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Second commit')

    // Lightweight tag on an older commit using an abbreviated OID.
    const light = await service.createTag(fixture.repo, 'v0.1.0', firstOid.slice(0, 7))
    expect(light.status.repo).not.toBeNull()
    expect(gitSync(fixture.repo, 'rev-parse', 'v0.1.0^{commit}')).toBe(firstOid)
    expect(gitSync(fixture.repo, 'cat-file', '-t', 'refs/tags/v0.1.0')).toBe('commit')

    // Blank message also creates a lightweight tag.
    await service.createTag(fixture.repo, 'v0.1.1', firstOid, '   \n  ')
    expect(gitSync(fixture.repo, 'cat-file', '-t', 'refs/tags/v0.1.1')).toBe('commit')

    // Annotated tag preserves leading '#' and '-' lines.
    await service.createTag(
      fixture.repo,
      'release/v1.0.0',
      firstOid,
      '#123 Release notes\n- keep dash line',
    )
    expect(gitSync(fixture.repo, 'cat-file', '-t', 'refs/tags/release/v1.0.0')).toBe('tag')
    expect(
      gitSync(fixture.repo, 'for-each-ref', '--format=%(contents)', 'refs/tags/release/v1.0.0'),
    ).toBe('#123 Release notes\n- keep dash line')

    // Tags remain strictly local.
    expect(gitSync(fixture.repo, 'ls-remote', '--tags', 'origin')).toBe('')

    // Duplicate tag name is refused without overwriting.
    await expectHostError(
      service.createTag(fixture.repo, 'v0.1.0', gitSync(fixture.repo, 'rev-parse', 'HEAD')),
      'conflict',
      { reason: 'tag-exists', tag: 'v0.1.0' },
    )
    expect(gitSync(fixture.repo, 'rev-parse', 'v0.1.0^{commit}')).toBe(firstOid)

    // Unknown or non-commit OIDs (such as a tree OID) are refused.
    await expectHostError(service.createTag(fixture.repo, 'v0.2.0', 'deadbeef'), 'not_found', {
      reason: 'commit-not-found',
    })
    const treeOid = gitSync(fixture.repo, 'rev-parse', 'HEAD^{tree}')
    await expectHostError(service.createTag(fixture.repo, 'v0.2.0', treeOid), 'not_found', {
      reason: 'commit-not-found',
    })
  })

  it('creates a branch from an older commit, optionally without checkout, and lists overwritten files', async () => {
    const { fixture, service } = await setup()
    const firstOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, '说明 file.txt'), 'v1\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add utf8 file')
    const secondOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Create without switching keeps HEAD on main.
    const noCheckout = await service.createBranch(fixture.repo, 'from-init-stay', firstOid, false)
    expect(noCheckout.status.head.branch).toBe('main')
    expect(noCheckout.status.head.oid).toBe(secondOid)
    expect(gitSync(fixture.repo, 'rev-parse', 'refs/heads/from-init-stay')).toBe(firstOid)

    // Duplicate branch name is refused.
    await expectHostError(
      service.createBranch(fixture.repo, 'from-init-stay', secondOid, true),
      'conflict',
      { reason: 'branch-exists', branch: 'from-init-stay' },
    )

    // Uncommitted change that would be overwritten lists the exact file and creates no branch.
    await writeFile(path.join(fixture.repo, '说明 file.txt'), 'dirty\n')
    await expectHostError(
      service.createBranch(fixture.repo, 'blocked-branch', firstOid, true),
      'conflict',
      { reason: 'would-overwrite', files: ['说明 file.txt'] },
    )
    expect(gitSync(fixture.repo, 'branch', '--list', 'blocked-branch')).toBe('')
    expect(gitSync(fixture.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')

    // Clean working tree creates the branch at firstOid and switches to it.
    gitSync(fixture.repo, 'checkout', '--', '说明 file.txt')
    const switched = await service.createBranch(fixture.repo, 'feat/from-init', firstOid)
    expect(switched.status.head.branch).toBe('feat/from-init')
    expect(switched.status.head.oid).toBe(firstOid)
    expect(await exists(path.join(fixture.repo, '说明 file.txt'))).toBe(false)
  })

  it('cherry-picks as a new commit and refuses merge commits, existing branch commits, and empty picks', async () => {
    const { fixture, service } = await setup()

    // Create feature branch with a non-merge commit and a merge commit.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'feat.txt'), 'from-feat\n')
    gitSync(fixture.repo, 'add', 'feat.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add feat file')
    const featOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'main.txt'), 'from-main\n')
    gitSync(fixture.repo, 'add', 'main.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add main file')
    const mainBeforeOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Create a branch with a 2-parent merge commit.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'merge-src', featOid)
    gitSync(fixture.repo, 'merge', '-q', '--no-ff', 'main', '-m', 'Merge main into merge-src')
    const mergeOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')

    // Refuses merge commits.
    await expectHostError(service.cherryPick(fixture.repo, mergeOid), 'conflict', {
      reason: 'merge-commit',
      oid: mergeOid,
    })

    // Refuses commits already on the current branch (both HEAD and an ancestor).
    await expectHostError(service.cherryPick(fixture.repo, mainBeforeOid), 'conflict', {
      reason: 'already-on-branch',
      oid: mainBeforeOid,
    })
    const initOid = gitSync(fixture.repo, 'rev-list', '--max-parents=0', 'HEAD')
    await expectHostError(service.cherryPick(fixture.repo, initOid), 'conflict', {
      reason: 'already-on-branch',
      oid: initOid,
    })

    // Clean cherry-pick makes a new commit without rewriting mainBeforeOid or featOid.
    const picked = await service.cherryPick(fixture.repo, featOid.slice(0, 7))
    expect(picked.conflicted).toBe(false)
    expect(picked.conflicts).toEqual([])
    expect(picked.status.operation).toBeNull()
    expect(picked.status.head.oid).not.toBe(featOid)
    expect(picked.status.head.oid).not.toBe(mainBeforeOid)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(mainBeforeOid)
    expect(gitSync(fixture.repo, 'rev-parse', 'refs/heads/feat')).toBe(featOid)
    expect(await readFile(path.join(fixture.repo, 'feat.txt'), 'utf8')).toBe('from-feat\n')

    // Re-picking an equivalent patch from another OID refuses cleanly without leaving CHERRY_PICK_HEAD.
    await expectHostError(service.cherryPick(fixture.repo, featOid), 'conflict', {
      reason: 'empty',
      oid: featOid,
    })
    expect(await exists(path.join(fixture.repo, '.git', 'CHERRY_PICK_HEAD'))).toBe(false)
    expect((await service.status(fixture.repo)).operation).toBeNull()
  })

  it('lists exact files when cherry-pick or revert would overwrite unstaged, untracked, or staged changes', async () => {
    const { fixture, service } = await setup()
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'feat-a\n')
    await writeFile(path.join(fixture.repo, 'added.txt'), 'new\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat modify a and add file')
    const featOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main modify a')
    const mainOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // 1. Unstaged modification that would be overwritten by cherry-pick.
    await writeFile(path.join(fixture.repo, 'a.txt'), 'dirty-a\n')
    await expectHostError(service.cherryPick(fixture.repo, featOid), 'conflict', {
      reason: 'would-overwrite',
      files: ['a.txt'],
    })

    // 2. Unstaged modification that would be overwritten by revert.
    await expectHostError(service.revert(fixture.repo, mainOid), 'conflict', {
      reason: 'would-overwrite',
      files: ['a.txt'],
    })
    gitSync(fixture.repo, 'checkout', '--', 'a.txt')

    // 3. Untracked file that would be overwritten by cherry-pick.
    await writeFile(path.join(fixture.repo, 'added.txt'), 'untracked\n')
    await expectHostError(service.cherryPick(fixture.repo, featOid), 'conflict', {
      reason: 'would-overwrite',
      files: ['added.txt'],
    })
    await rm(path.join(fixture.repo, 'added.txt'))

    // 4. Staged unrelated file (where git omits filenames from stderr) still lists the exact file.
    await writeFile(path.join(fixture.repo, 'b.txt'), 'staged-b\n')
    gitSync(fixture.repo, 'add', 'b.txt')
    await expectHostError(service.cherryPick(fixture.repo, featOid), 'conflict', {
      reason: 'would-overwrite',
      files: ['b.txt'],
    })
    await expectHostError(service.revert(fixture.repo, mainOid), 'conflict', {
      reason: 'would-overwrite',
      files: ['b.txt'],
    })
  })

  it('handles cherry-pick conflicts: abort restores pre-op state including uncommitted changes, and continue commits once resolved', async () => {
    const { fixture, service } = await setup()
    await writeFile(path.join(fixture.repo, 'c.txt'), 'init-c\n')
    await writeFile(path.join(fixture.repo, 'e.txt'), 'init-e\n')
    await writeFile(path.join(fixture.repo, 'f.txt'), 'init-f\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add extra files')

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'feat-a\n')
    await writeFile(path.join(fixture.repo, 'f.txt'), 'feat-f\n')
    await writeFile(path.join(fixture.repo, 'd.txt'), 'feat-d\n')
    gitSync(fixture.repo, 'rm', '-q', 'e.txt')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat touches a, f, d, e')
    const featOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main touches a')
    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Pre-existing uncommitted working-tree state on unrelated files.
    await writeFile(path.join(fixture.repo, 'b.txt'), 'dirty-b\n')
    await rm(path.join(fixture.repo, 'c.txt'))
    await writeFile(path.join(fixture.repo, 'untracked.txt'), 'keep-me\n')

    // Conflict stops in cherry-pick state.
    const stopped = await service.cherryPick(fixture.repo, featOid)
    expect(stopped.conflicted).toBe(true)
    expect(stopped.conflicts).toEqual(['a.txt'])
    expect(stopped.status.operation).toEqual({ kind: 'cherry-pick' })
    expect(stopped.status.changes.conflicted).toBe(1)

    // Continue while conflicts remain is refused with remaining conflict paths.
    await expectHostError(service.continueOperation(fixture.repo, 'cherry-pick'), 'conflict', {
      reason: 'conflicts-remaining',
      files: ['a.txt'],
    })

    // Wrong expected operation kind is refused.
    await expectHostError(service.abortOperation(fixture.repo, 'revert'), 'conflict', {
      reason: 'operation-changed',
    })

    // Edit conflicted file then abort: everything returns to pre-op state including dirty files!
    await writeFile(path.join(fixture.repo, 'a.txt'), 'half-resolved\n')
    const aborted = await service.abortOperation(fixture.repo, 'cherry-pick')
    expect(aborted.status.operation).toBeNull()
    expect(aborted.status.head.oid).toBe(headBefore)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('main-a\n')
    expect(await readFile(path.join(fixture.repo, 'f.txt'), 'utf8')).toBe('init-f\n')
    expect(await readFile(path.join(fixture.repo, 'e.txt'), 'utf8')).toBe('init-e\n')
    expect(await exists(path.join(fixture.repo, 'd.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await exists(path.join(fixture.repo, 'c.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'untracked.txt'), 'utf8')).toBe('keep-me\n')

    // Re-run cherry-pick, resolve and stage a.txt, then continue non-interactively.
    const stoppedAgain = await service.cherryPick(fixture.repo, featOid)
    expect(stoppedAgain.conflicted).toBe(true)
    await writeFile(path.join(fixture.repo, 'a.txt'), 'resolved-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')

    const continued = await service.continueOperation(fixture.repo, 'cherry-pick')
    expect(continued.conflicted).toBe(false)
    expect(continued.conflicts).toEqual([])
    expect(continued.status.operation).toBeNull()
    expect(continued.status.head.oid).not.toBe(headBefore)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(headBefore)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('resolved-a\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await exists(path.join(fixture.repo, 'c.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'untracked.txt'), 'utf8')).toBe('keep-me\n')
  })

  it('reverts commits as new commits, refuses merge commits, and supports conflict continue and abort', async () => {
    const { fixture, service } = await setup()
    const initOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'step-1\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Step 1')
    const step1Oid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'step-2\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Step 2')
    const step2Oid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Build a merge commit on a side branch to verify revert refuses merge commits.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'side', initOid)
    await writeFile(path.join(fixture.repo, 'side.txt'), 'side\n')
    gitSync(fixture.repo, 'add', 'side.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Side commit')
    gitSync(fixture.repo, 'merge', '-q', '--no-ff', 'main', '-m', 'Merge main into side')
    const mergeOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')

    // Refuses merge commit.
    await expectHostError(service.revert(fixture.repo, mergeOid), 'conflict', {
      reason: 'merge-commit',
      oid: mergeOid,
    })

    // Reverting step1 conflicts against step2; keep unrelated dirty b.txt + untracked u.txt.
    await writeFile(path.join(fixture.repo, 'b.txt'), 'dirty-b\n')
    await writeFile(path.join(fixture.repo, 'u.txt'), 'untracked\n')

    const stopped = await service.revert(fixture.repo, step1Oid)
    expect(stopped.conflicted).toBe(true)
    expect(stopped.conflicts).toEqual(['a.txt'])
    expect(stopped.status.operation).toEqual({ kind: 'revert' })

    // Abort brings back step-2 and keeps dirty b.txt and untracked u.txt.
    const aborted = await service.abortOperation(fixture.repo, 'revert')
    expect(aborted.status.operation).toBeNull()
    expect(aborted.status.head.oid).toBe(step2Oid)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('step-2\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await readFile(path.join(fixture.repo, 'u.txt'), 'utf8')).toBe('untracked\n')

    // Re-run revert conflict, resolve, and continue.
    const stoppedAgain = await service.revert(fixture.repo, step1Oid)
    expect(stoppedAgain.conflicted).toBe(true)
    await writeFile(path.join(fixture.repo, 'a.txt'), 'reverted-step1\n')
    gitSync(fixture.repo, 'add', 'a.txt')

    const continued = await service.continueOperation(fixture.repo, 'revert')
    expect(continued.conflicted).toBe(false)
    expect(continued.status.operation).toBeNull()
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(step2Oid)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('reverted-step1\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await readFile(path.join(fixture.repo, 'u.txt'), 'utf8')).toBe('untracked\n')

    // Clean revert of the latest commit creates another new commit without rewriting history.
    const beforeCleanRevert = continued.status.head.oid!
    const cleanReverted = await service.revert(fixture.repo, beforeCleanRevert)
    expect(cleanReverted.conflicted).toBe(false)
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(beforeCleanRevert)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('step-2\n')
  })

  it('refuses continue and abort when no cherry-pick/revert is active or during a merge', async () => {
    const { fixture, service } = await setup()
    await expectHostError(service.continueOperation(fixture.repo), 'conflict', {
      reason: 'no-operation',
    })
    await expectHostError(service.abortOperation(fixture.repo), 'conflict', {
      reason: 'no-operation',
    })

    // Start a real merge conflict so status.operation is { kind: 'merge' }.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'other')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'other-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Other a')
    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main a')
    try {
      gitSync(fixture.repo, 'merge', 'other')
    } catch {
      // Expected merge conflict.
    }

    await expectHostError(service.continueOperation(fixture.repo), 'conflict', {
      reason: 'unsupported-operation',
    })
    await expectHostError(service.abortOperation(fixture.repo), 'conflict', {
      reason: 'unsupported-operation',
    })
  })

  it('runs only one operation per repository at a time, including across subdirectories', async () => {
    const fixture = await createRepoFixture()
    const sub = path.join(fixture.repo, 'nested')
    await mkdir(sub, { recursive: true })
    const headOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    let releaseTag: (() => void) | null = null
    let enteredTag!: () => void
    const tagEntered = new Promise<void>((resolve) => {
      enteredTag = resolve
    })

    const gatedExec: Exec = async (file, args, opts) => {
      if (file === 'git' && args[0] === 'tag') {
        enteredTag()
        await new Promise<void>((resolve) => {
          releaseTag = resolve
        })
      }
      return fixture.exec(file, args, opts)
    }

    const service = createGitService({ env: ENV, log: () => {} }, { exec: gatedExec })
    cleanups.push(async () => {
      releaseTag?.()
      await service.dispose()
      await fixture.cleanup()
    })

    // Prime repo root adoption for both repo root and subdirectory.
    await service.status(fixture.repo)
    await service.status(sub)

    const first = service.createTag(fixture.repo, 'v1.0.0', headOid)
    await tagEntered

    await expectHostError(service.createTag(fixture.repo, 'v1.0.1', headOid), 'busy')
    await expectHostError(service.createBranch(sub, 'other-br', headOid, false), 'busy')

    releaseTag!()
    await expect(first).resolves.toMatchObject({ status: { head: { oid: headOid } } })
  })

  it('works in a linked worktree without affecting the main worktree', async () => {
    const { fixture, service } = await setup()
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'feat-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat a')
    const featOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main a')
    const mainOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    const wt = path.join(fixture.root, 'wt')
    gitSync(fixture.repo, 'worktree', 'add', '-q', wt, '-b', 'wt-branch', 'main')

    // Local tag and branch from commit inside the linked worktree.
    await service.createTag(wt, 'wt-tag', mainOid, 'tagged from worktree')
    expect(gitSync(fixture.repo, 'rev-parse', 'wt-tag^{commit}')).toBe(mainOid)

    const branched = await service.createBranch(wt, 'wt-from-main', mainOid, true)
    expect(branched.status.head.branch).toBe('wt-from-main')
    expect(gitSync(fixture.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')

    // Cherry-pick conflict + abort in worktree preserves dirty file and never touches main.
    await writeFile(path.join(wt, 'b.txt'), 'wt-dirty-b\n')
    const stopped = await service.cherryPick(wt, featOid)
    expect(stopped.conflicted).toBe(true)
    expect(stopped.status.operation).toEqual({ kind: 'cherry-pick' })
    expect((await service.status(fixture.repo)).operation).toBeNull()

    const aborted = await service.abortOperation(wt, 'cherry-pick')
    expect(aborted.status.operation).toBeNull()
    expect(await readFile(path.join(wt, 'b.txt'), 'utf8')).toBe('wt-dirty-b\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('init-b\n')
  })

  it('operates independently on each repository in a multi-repository project', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-git-multi-repo-')))
    const repoA = path.join(root, 'repo-a')
    const repoB = path.join(root, 'repo-b')

    for (const dir of [repoA, repoB]) {
      gitSync(root, 'init', '-q', '-b', 'main', dir)
      await writeFile(path.join(dir, 'file.txt'), 'base\n')
      gitSync(dir, 'add', '.')
      gitSync(dir, 'commit', '-q', '-m', 'Init')
    }

    // Create a cherry-pick conflict setup in repoA only.
    gitSync(repoA, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(repoA, 'file.txt'), 'feat\n')
    gitSync(repoA, 'add', 'file.txt')
    gitSync(repoA, 'commit', '-q', '-m', 'Feat A')
    const featAOid = gitSync(repoA, 'rev-parse', 'HEAD')
    gitSync(repoA, 'checkout', '-q', 'main')
    await writeFile(path.join(repoA, 'file.txt'), 'main\n')
    gitSync(repoA, 'add', 'file.txt')
    gitSync(repoA, 'commit', '-q', '-m', 'Main A')

    const repoBOid = gitSync(repoB, 'rev-parse', 'HEAD')

    const runner = createExec(() => ENV)
    const service = createGitService({ env: ENV, log: () => {} }, { exec: runner.exec })
    cleanups.push(async () => {
      await service.dispose()
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    })

    const conflictA = await service.cherryPick(repoA, featAOid)
    expect(conflictA.conflicted).toBe(true)
    expect(conflictA.status.operation).toEqual({ kind: 'cherry-pick' })

    // repoB remains clean and accepts independent branch/tag operations while repoA is stopped.
    await service.createTag(repoB, 'v1.0.0', repoBOid)
    const branchB = await service.createBranch(repoB, 'feat/b', repoBOid)
    expect(branchB.status.head.branch).toBe('feat/b')
    expect(branchB.status.operation).toBeNull()
    expect(gitSync(repoA, 'tag', '-l')).toBe('')

    // Aborting repoA leaves repoB untouched.
    const abortedA = await service.abortOperation(repoA, 'cherry-pick')
    expect(abortedA.status.operation).toBeNull()
    expect((await service.status(repoB)).head.branch).toBe('feat/b')
  })

  it('refuses unborn repositories cleanly, supports root revert, and refuses empty conflict continuation', async () => {
    const unborn = await setup({ initialCommit: false })
    await expectHostError(unborn.service.cherryPick(unborn.fixture.repo, 'deadbeef'), 'conflict', {
      reason: 'no-commits',
    })
    await expectHostError(unborn.service.revert(unborn.fixture.repo, 'deadbeef'), 'conflict', {
      reason: 'no-commits',
    })
    await expectHostError(
      unborn.service.createTag(unborn.fixture.repo, 'v0.1.0', 'deadbeef'),
      'not_found',
      { reason: 'commit-not-found' },
    )

    // Root commit (0 parents) can be reverted cleanly.
    const rootRepo = await setup()
    const rootOid = gitSync(rootRepo.fixture.repo, 'rev-parse', 'HEAD')
    const revertedRoot = await rootRepo.service.revert(rootRepo.fixture.repo, rootOid)
    expect(revertedRoot.conflicted).toBe(false)
    expect(gitSync(rootRepo.fixture.repo, 'rev-parse', 'HEAD^')).toBe(rootOid)
    expect(await exists(path.join(rootRepo.fixture.repo, 'a.txt'))).toBe(false)

    // Conflict resolved to identical "ours" refuses continue with 'empty' and still aborts cleanly.
    const emptyRepo = await setup()
    gitSync(emptyRepo.fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(emptyRepo.fixture.repo, 'a.txt'), 'feat-a\n')
    gitSync(emptyRepo.fixture.repo, 'add', 'a.txt')
    gitSync(emptyRepo.fixture.repo, 'commit', '-q', '-m', 'Feat a')
    const featOid = gitSync(emptyRepo.fixture.repo, 'rev-parse', 'HEAD')

    gitSync(emptyRepo.fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(emptyRepo.fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(emptyRepo.fixture.repo, 'add', 'a.txt')
    gitSync(emptyRepo.fixture.repo, 'commit', '-q', '-m', 'Main a')

    const stopped = await emptyRepo.service.cherryPick(emptyRepo.fixture.repo, featOid)
    expect(stopped.conflicted).toBe(true)
    await writeFile(path.join(emptyRepo.fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(emptyRepo.fixture.repo, 'add', 'a.txt')
    await expectHostError(
      emptyRepo.service.continueOperation(emptyRepo.fixture.repo, 'cherry-pick'),
      'conflict',
      { reason: 'empty' },
    )
    const recovered = await emptyRepo.service.abortOperation(emptyRepo.fixture.repo, 'cherry-pick')
    expect(recovered.status.operation).toBeNull()
  })

  it('compares any commit against the working tree (tracked edits and untracked files)', async () => {
    const { fixture, service } = await setup()
    const baseOid = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'v1\nline2\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Update a')

    // Add both a working-tree edit and an untracked file.
    await writeFile(path.join(fixture.repo, 'a.txt'), 'v2\nline2\nline3\n')
    await writeFile(path.join(fixture.repo, 'untracked.txt'), 'hello\nworld\n')

    const files = await service.compareWorkingTree(fixture.repo, baseOid)
    expect(files.map((file) => ({ path: file.path, status: file.status }))).toEqual([
      { path: 'a.txt', status: 'modified' },
      { path: 'untracked.txt', status: 'untracked' },
    ])
    expect(files.find((file) => file.path === 'untracked.txt')?.insertions).toBe(2)

    const diff = await service.fileDiff(fixture.repo, 'a.txt', null, baseOid, undefined, null, true)
    expect(diff.oldText).toBe('init-a\n')
    expect(diff.newText).toBe('v2\nline2\nline3\n')

    const untrackedDiff = await service.fileDiff(
      fixture.repo,
      'untracked.txt',
      null,
      baseOid,
      undefined,
      null,
      true,
    )
    expect(untrackedDiff.oldText).toBeNull()
    expect(untrackedDiff.newText).toBe('hello\nworld\n')

    // Invalid commit id is rejected before reaching git.
    await expectHostError(service.compareWorkingTree(fixture.repo, '--all'), 'invalid_params')
  })

  it('cherry-picks multiple commits oldest-to-newest and reverts newest-to-oldest regardless of click order', async () => {
    const { fixture, service } = await setup()

    // Create three commits on `feat` that depend on one another in order (same-second timestamps).
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'seq.txt'), 'line1\n')
    gitSync(fixture.repo, 'add', 'seq.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'First feat change')
    const c1 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'seq.txt'), 'line1\nline2\n')
    gitSync(fixture.repo, 'add', 'seq.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Second feat change')
    const c2 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'seq.txt'), 'line1\nline2\nline3\n')
    gitSync(fixture.repo, 'add', 'seq.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Third feat change')
    const c3 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const mainBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Pass commits out of order with a duplicate abbreviated OID: cherry-pick runs oldest -> newest.
    const picked = await service.cherryPick(fixture.repo, [c3, c1.slice(0, 7), c2, c1])
    expect(picked.conflicted).toBe(false)
    expect(picked.status.operation).toBeNull()
    expect(await readFile(path.join(fixture.repo, 'seq.txt'), 'utf8')).toBe('line1\nline2\nline3\n')

    const pickedSubjects = gitSync(fixture.repo, 'log', '--format=%s', `${mainBefore}..HEAD`).split(
      '\n',
    )
    expect(pickedSubjects).toEqual(['Third feat change', 'Second feat change', 'First feat change'])

    const [p3, p2, p1] = gitSync(fixture.repo, 'rev-list', `${mainBefore}..HEAD`).split('\n')
    const headBeforeRevert = p3!

    // Pass commits out of order: revert runs newest -> oldest, creating 3 individual revert commits.
    const reverted = await service.revert(fixture.repo, [p1!, p3!, p2!])
    expect(reverted.conflicted).toBe(false)
    expect(reverted.status.operation).toBeNull()
    expect(await exists(path.join(fixture.repo, 'seq.txt'))).toBe(false)

    const revertSubjects = gitSync(
      fixture.repo,
      'log',
      '--format=%s',
      `${headBeforeRevert}..HEAD`,
    ).split('\n')
    expect(revertSubjects).toEqual([
      'Revert "First feat change"',
      'Revert "Second feat change"',
      'Revert "Third feat change"',
    ])
  })

  it('tracks step progress (2 of 3) across service restart, continues the rest, and aborts back before the first with dirty changes preserved', async () => {
    const { fixture, service } = await setup()
    await writeFile(path.join(fixture.repo, 'c.txt'), 'init-c\n')
    gitSync(fixture.repo, 'add', 'c.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Add c')

    gitSync(fixture.repo, 'checkout', '-q', '-b', 'feat')
    await writeFile(path.join(fixture.repo, 'f1.txt'), 'from-c1\n')
    gitSync(fixture.repo, 'add', 'f1.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat 1')
    const c1 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'feat-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat 2 conflict')
    const c2 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'f3.txt'), 'from-c3\n')
    gitSync(fixture.repo, 'add', 'f3.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Feat 3')
    const c3 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    await writeFile(path.join(fixture.repo, 'a.txt'), 'main-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Main touches a')
    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Uncommitted working-tree changes prior to starting the 3-commit cherry-pick.
    await writeFile(path.join(fixture.repo, 'b.txt'), 'dirty-b\n')
    await rm(path.join(fixture.repo, 'c.txt'))
    await writeFile(path.join(fixture.repo, 'untracked.txt'), 'keep-me\n')

    // 1. Start 3-commit cherry-pick (passed out of order); stops on 2 of 3.
    const stopped = await service.cherryPick(fixture.repo, [c3, c2, c1])
    expect(stopped.conflicted).toBe(true)
    expect(stopped.conflicts).toEqual(['a.txt'])
    expect(stopped.status.operation).toEqual({ kind: 'cherry-pick', step: [2, 3] })
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD^')).toBe(headBefore)

    // 2. Simulate an app restart: a brand-new GitService reads the exact step from `.git/sequencer/`.
    const restartedForAbort = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => restartedForAbort.dispose())
    const statusAfterRestart = await restartedForAbort.status(fixture.repo)
    expect(statusAfterRestart.operation).toEqual({ kind: 'cherry-pick', step: [2, 3] })

    // 3. Abort from the restarted service rolls back commit 1 as well and keeps dirty changes intact.
    const aborted = await restartedForAbort.abortOperation(fixture.repo, 'cherry-pick')
    expect(aborted.status.operation).toBeNull()
    expect(aborted.status.head.oid).toBe(headBefore)
    expect(await exists(path.join(fixture.repo, 'f1.txt'))).toBe(false)
    expect(await exists(path.join(fixture.repo, 'f3.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('main-a\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await exists(path.join(fixture.repo, 'c.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'untracked.txt'), 'utf8')).toBe('keep-me\n')

    // 4. Re-run 3-commit cherry-pick, restart service, resolve commit 2, and continue through commit 3.
    const stoppedAgain = await restartedForAbort.cherryPick(fixture.repo, [c3, c1, c2])
    expect(stoppedAgain.conflicted).toBe(true)
    expect(stoppedAgain.status.operation).toEqual({ kind: 'cherry-pick', step: [2, 3] })

    const restartedForContinue = createGitService(
      { env: ENV, log: () => {} },
      { exec: fixture.exec },
    )
    cleanups.push(() => restartedForContinue.dispose())
    await writeFile(path.join(fixture.repo, 'a.txt'), 'resolved-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')

    const continued = await restartedForContinue.continueOperation(fixture.repo, 'cherry-pick')
    expect(continued.conflicted).toBe(false)
    expect(continued.conflicts).toEqual([])
    expect(continued.status.operation).toBeNull()
    const appliedSubjects = gitSync(
      fixture.repo,
      'log',
      '--format=%s',
      `${headBefore}..HEAD`,
    ).split('\n')
    expect(appliedSubjects).toEqual(['Feat 3', 'Feat 2 conflict', 'Feat 1'])
    expect(await readFile(path.join(fixture.repo, 'f1.txt'), 'utf8')).toBe('from-c1\n')
    expect(await readFile(path.join(fixture.repo, 'a.txt'), 'utf8')).toBe('resolved-a\n')
    expect(await readFile(path.join(fixture.repo, 'f3.txt'), 'utf8')).toBe('from-c3\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
    expect(await exists(path.join(fixture.repo, 'c.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'untracked.txt'), 'utf8')).toBe('keep-me\n')
  })

  it('tracks multi-commit revert conflicts (2 of 3) across restart, supports continue and abort, and rolls back mid-batch overwrites', async () => {
    const { fixture, service } = await setup()

    await writeFile(path.join(fixture.repo, 'r1.txt'), 'r1\n')
    gitSync(fixture.repo, 'add', 'r1.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'R1')
    const r1 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'v1-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'R2 modifies a')
    const r2 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'r3.txt'), 'r3\n')
    gitSync(fixture.repo, 'add', 'r3.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'R3')
    const r3 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    // Later commit on `a.txt` makes reverting R2 conflict, while reverting R3 (step 1) succeeds.
    await writeFile(path.join(fixture.repo, 'a.txt'), 'v2-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Later a change')
    const headBefore = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'b.txt'), 'dirty-b\n')

    const stopped = await service.revert(fixture.repo, [r1, r2, r3])
    expect(stopped.conflicted).toBe(true)
    expect(stopped.conflicts).toEqual(['a.txt'])
    expect(stopped.status.operation).toEqual({ kind: 'revert', step: [2, 3] })

    // Fresh service sees the exact revert step after restart and aborts back to headBefore.
    const fresh = createGitService({ env: ENV, log: () => {} }, { exec: fixture.exec })
    cleanups.push(() => fresh.dispose())
    expect((await fresh.status(fixture.repo)).operation).toEqual({ kind: 'revert', step: [2, 3] })

    const aborted = await fresh.abortOperation(fixture.repo, 'revert')
    expect(aborted.status.operation).toBeNull()
    expect(aborted.status.head.oid).toBe(headBefore)
    expect(await readFile(path.join(fixture.repo, 'r3.txt'), 'utf8')).toBe('r3\n')
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')

    // Re-run and continue through R2 -> R1.
    await fresh.revert(fixture.repo, [r1, r3, r2])
    await writeFile(path.join(fixture.repo, 'a.txt'), 'resolved-revert-a\n')
    gitSync(fixture.repo, 'add', 'a.txt')
    const done = await fresh.continueOperation(fixture.repo, 'revert')
    expect(done.conflicted).toBe(false)
    expect(done.status.operation).toBeNull()
    expect(await exists(path.join(fixture.repo, 'r3.txt'))).toBe(false)
    expect(await exists(path.join(fixture.repo, 'r1.txt'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')

    // Mid-batch would-overwrite rolls back commit 1 and leaves no stray sequencer.
    gitSync(fixture.repo, 'checkout', '-q', '-b', 'ov-src', headBefore)
    await writeFile(path.join(fixture.repo, 'ok.txt'), 'ok\n')
    gitSync(fixture.repo, 'add', 'ok.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Clean first')
    const ov1 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'b.txt'), 'ov-b\n')
    gitSync(fixture.repo, 'add', 'b.txt')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Touches dirty b')
    const ov2 = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    gitSync(fixture.repo, 'checkout', '-q', 'main')
    const mainHead = gitSync(fixture.repo, 'rev-parse', 'HEAD')
    await writeFile(path.join(fixture.repo, 'b.txt'), 'dirty-b\n')
    await expectHostError(fresh.cherryPick(fixture.repo, [ov1, ov2]), 'conflict', {
      reason: 'would-overwrite',
      files: ['b.txt'],
    })
    expect(gitSync(fixture.repo, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(await exists(path.join(fixture.repo, 'ok.txt'))).toBe(false)
    expect(await exists(path.join(fixture.repo, '.git', 'sequencer'))).toBe(false)
    expect(await readFile(path.join(fixture.repo, 'b.txt'), 'utf8')).toBe('dirty-b\n')
  })

  it('compares two commits and rejects invalid OIDs', async () => {
    const { fixture, service } = await setup()
    const first = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    await writeFile(path.join(fixture.repo, 'a.txt'), 'changed-a\nline2\n')
    await writeFile(path.join(fixture.repo, 'added.txt'), 'hello\n')
    gitSync(fixture.repo, 'add', '.')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Second')

    await rm(path.join(fixture.repo, 'b.txt'))
    gitSync(fixture.repo, 'add', '-A')
    gitSync(fixture.repo, 'commit', '-q', '-m', 'Third')
    const third = gitSync(fixture.repo, 'rev-parse', 'HEAD')

    const files = await service.compareCommits(fixture.repo, first.slice(0, 7), third.slice(0, 7))
    expect(files.map((file) => ({ path: file.path, status: file.status }))).toEqual([
      { path: 'a.txt', status: 'modified' },
      { path: 'added.txt', status: 'added' },
      { path: 'b.txt', status: 'deleted' },
    ])
    expect(files.find((file) => file.path === 'a.txt')).toMatchObject({
      insertions: 2,
      deletions: 1,
    })

    await expectHostError(service.compareCommits(fixture.repo, '--all', third), 'invalid_params')
    await expectHostError(service.compareCommits(fixture.repo, first, 'HEAD'), 'invalid_params')
  })
})
