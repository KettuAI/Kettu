import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Platform } from '@shared/platform'
import { createExec, type Exec } from '../git/exec'
import type { WorktreeRecord } from '../storage'
import { createWorktreeGit } from './git'
import { worktreeHeld, worktreeUnsettled } from './held-work'
import { oldGit } from './old-git-fixture'
import { upstreamRef } from './upstream'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: '1',
}

let dir: string
let project: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: 'pipe' }).trim()
}

async function commit(cwd: string, file: string): Promise<string> {
  await writeFile(path.join(cwd, file), `${file}\n`)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-q', '-m', `add ${file}`)
  return git(cwd, 'rev-parse', 'HEAD')
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-upstream-')))
  project = path.join(dir, 'project')
  git(dir, 'init', '-q', '-b', 'main', 'project')
  await commit(project, 'a.txt')
  await commit(project, 'b.txt')
  git(dir, 'init', '-q', '-b', 'main', '--bare', 'origin.git')
  git(project, 'remote', 'add', 'origin', path.join(dir, 'origin.git'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

const newGit = (exec: Exec): Exec => exec
const real = createExec(() => ENV).exec

/** Puts the worktree in a state. */
type Setup = (record: WorktreeRecord) => Promise<void>
type Held = ReturnType<typeof worktreeHeld>

const STATES: [name: string, setup: Setup, held: Held, unsettled: Held][] = [
  ['untouched', async () => {}, null, null],
  [
    'merged',
    async ({ path: at, branch }) => {
      await commit(at, 'work.txt')
      git(project, 'merge', '-q', '--no-ff', '--no-edit', branch)
    },
    null,
    null,
  ],
  [
    'squash-merged',
    async ({ path: at, branch }) => {
      await commit(at, 'work.txt')
      git(project, 'merge', '-q', '--squash', branch)
      git(project, 'commit', '-q', '-m', 'work (#1)')
    },
    null,
    null,
  ],
  [
    'not merged',
    async ({ path: at }) => {
      await commit(at, 'work.txt')
    },
    'unpushed',
    'unpushed',
  ],
  [
    'uncommitted change',
    async ({ path: at }) => {
      await writeFile(path.join(at, 'a.txt'), 'changed\n')
    },
    'uncommitted',
    'uncommitted',
  ],
  [
    'untracked file',
    async ({ path: at }) => {
      await writeFile(path.join(at, 'new.txt'), 'new\n')
    },
    'uncommitted',
    'uncommitted',
  ],
  [
    'pushed, not merged',
    async ({ path: at, branch }) => {
      await commit(at, 'work.txt')
      git(at, 'push', '-q', '-u', 'origin', branch)
    },
    null,
    'unpushed',
  ],
  [
    'pushed, then deleted on the remote',
    async ({ path: at, branch }) => {
      await commit(at, 'work.txt')
      git(at, 'push', '-q', '-u', 'origin', branch)
      git(at, 'push', '-q', 'origin', '--delete', branch)
    },
    'unpushed',
    'unpushed',
  ],
  [
    'detached with a commit of its own',
    async ({ path: at }) => {
      git(at, 'checkout', '-q', '--detach')
      await commit(at, 'work.txt')
    },
    'unpushed',
    'unpushed',
  ],
]

/** How the project's base tracks a branch. */
const BASES: [name: string, setup: () => void][] = [
  ['no upstream', () => {}],
  ['no upstream, but on the remote', () => void git(project, 'push', '-q', 'origin', 'main')],
  ['an upstream', () => void git(project, 'push', '-q', '-u', 'origin', 'main')],
  [
    'an upstream that is gone',
    () => {
      git(project, 'push', '-q', '-u', 'origin', 'main')
      git(project, 'update-ref', '-d', 'refs/remotes/origin/main')
    },
  ],
]

describe.each([
  ['git that ends with 1', newGit],
  ['git that ends with 128', oldGit],
])('what a worktree holds, %s', { timeout: 60_000 }, (_git, wrap) => {
  const worktrees = () =>
    createWorktreeGit({
      exec: wrap(real),
      platform: process.platform as Platform,
      homeDir: path.join(dir, 'home'),
    })

  async function check(base: string, setup: Setup, held: Held, unsettled: Held): Promise<void> {
    const at = worktrees()
    const record = await at.create({
      projectPath: project,
      text: 'work',
      root: null,
      base,
      template: '{slug}',
    })
    await setup(record)
    const state = await at.inspect(project, record)
    expect([worktreeHeld(state), worktreeUnsettled(state)]).toEqual([held, unsettled])
    // As the automatic cleanup removes it.
    const removal = at.remove(project, record, {
      branch: 'delete',
      expected: state,
      onlySettled: true,
    })
    if (unsettled === null) await removal
    else await expect(removal).rejects.toMatchObject({ code: 'conflict' })
    expect(existsSync(record.path)).toBe(unsettled !== null)
  }

  describe.each(BASES)('base with %s', (_base, track) => {
    it.each(STATES)('%s', async (_state, setup, held, unsettled) => {
      track()
      await check('main', setup, held, unsettled)
    })
  })

  it.each(STATES)('shallow clone, %s', async (_state, setup, held, unsettled) => {
    git(project, 'push', '-q', 'origin', 'main')
    git(
      dir,
      'clone',
      '-q',
      '--depth=1',
      '--no-single-branch',
      pathToFileURL(path.join(dir, 'origin.git')).href,
      'thin',
    )
    project = path.join(dir, 'thin')
    expect(git(project, 'rev-parse', '--is-shallow-repository')).toBe('true')
    git(project, 'branch', '--unset-upstream')
    await check('main', setup, held, unsettled)
  })

  it.each(['HEAD', 'v1'])('base %s, which is no branch', async (base) => {
    git(project, 'tag', 'v1')
    git(project, 'checkout', '-q', '--detach')
    await check(base, async () => {}, null, null)
    const setup: Setup = async ({ path: at }) => void (await commit(at, 'work.txt'))
    await check(base, setup, 'unpushed', 'unpushed')
  })

  it('finds what is squash-merged only in the upstream', async () => {
    git(project, 'push', '-q', 'origin', 'main:next')
    git(project, 'fetch', '-q')
    git(project, 'branch', '-q', '--set-upstream-to', 'origin/next')
    const setup: Setup = async ({ path: at }) => {
      await commit(at, 'work.txt')
      git(at, 'checkout', '-q', '--detach', 'main')
      git(at, 'merge', '-q', '--squash', 'work')
      git(at, 'commit', '-q', '-m', 'work (#1)')
      git(at, 'push', '-q', 'origin', 'HEAD:next')
      git(at, 'checkout', '-q', 'work')
    }
    const at = worktrees()
    const record = await at.create({
      projectPath: project,
      text: 'work',
      root: null,
      base: 'main',
      template: '{slug}',
    })
    await setup(record)
    expect(worktreeUnsettled(await at.inspect(project, record))).toBeNull()
  })

  it('reports a broken repository, and removes nothing', async () => {
    const at = worktrees()
    const record = await at.create({
      projectPath: project,
      text: 'work',
      root: null,
      base: 'main',
      template: '{slug}',
    })
    const expected = await at.inspect(project, record)
    await writeFile(path.join(project, '.git', 'config'), '[broken\n')
    await expect(at.inspect(project, record)).rejects.toThrow()
    await expect(
      at.remove(project, record, { branch: 'delete', expected, onlySettled: true }),
    ).rejects.toThrow()
    expect(existsSync(record.path)).toBe(true)
  })
})

describe('the upstream of a base', { timeout: 60_000 }, () => {
  const upstream = (base: string, exec: Exec = real) =>
    upstreamRef(
      (args) => exec('git', args, { cwd: project, timeoutMs: 30_000 }),
      base,
      (label) => new Error(label),
    )

  it('is that of the very branch, however it is named', async () => {
    git(project, 'push', '-q', 'origin', 'main')
    const track = (branch: string): void => {
      git(project, 'update-ref', `refs/heads/${branch}`, 'main')
      git(project, 'config', `branch.${branch}.remote`, 'origin')
      git(project, 'config', `branch.${branch}.merge`, 'refs/heads/main')
    }
    for (const branch of ['release/next', '-dash', 'a]b', 'x{y}', 'at@home']) {
      track(branch)
      expect(await upstream(branch)).toBe('refs/remotes/origin/main')
    }
    for (const base of ['release', 'release/', 'release/*', 'release/nex[t]', 'dash', '[a]', '*']) {
      expect(await upstream(base)).toBeNull()
    }
    git(project, 'tag', 'plain')
    for (const base of [
      'main',
      'plain',
      'origin/main',
      'nowhere',
      git(project, 'rev-parse', '@'),
    ]) {
      expect(await upstream(base)).toBeNull()
    }
    git(project, 'checkout', '-q', 'release/next')
    expect(await upstream('HEAD')).toBe('refs/remotes/origin/main')
    git(project, 'checkout', '-q', '--detach')
    expect(await upstream('HEAD')).toBeNull()
  })

  it('is an error when git fails', async () => {
    const broken: Exec = async (file, args, options) => ({
      ...(await real(file, args, options)),
      code: 128,
      stdout: '',
    })
    await expect(upstream('main', broken)).rejects.toThrow('git for-each-ref')
    await expect(upstream('HEAD', broken)).rejects.toThrow('git symbolic-ref')
  })
})
