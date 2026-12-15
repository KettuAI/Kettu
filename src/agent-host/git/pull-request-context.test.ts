import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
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

describe('pullRequestContext local vs remote base resolution (#6052)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) {
      await cleanup()
    }
  })

  async function setupAheadMainWithWorktree() {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-pr-context-')))
    const bare = path.join(root, 'remote.git')
    const local = path.join(root, 'local')
    const worktree = path.join(root, 'wt')
    const runner = createExec(() => ENV)
    const gitService = createGitService({ env: ENV, log: () => {} }, { exec: runner.exec })
    cleanups.push(async () => {
      await gitService.dispose()
      runner.killAll()
      await rm(root, { recursive: true, force: true })
    })

    gitSync(root, 'init', '--bare', '-q', '-b', 'main', bare)
    gitSync(root, 'init', '-q', '-b', 'main', local)
    gitSync(local, 'remote', 'add', 'origin', bare)

    await writeFile(path.join(local, 'README.md'), 'initial\n')
    gitSync(local, 'add', '.')
    gitSync(local, 'commit', '-q', '-m', 'Initial commit')
    gitSync(local, 'push', '-q', '-u', 'origin', 'main')
    gitSync(local, 'remote', 'set-head', 'origin', 'main')

    // Local main advances ahead of origin/main without pushing.
    await writeFile(path.join(local, 'unpushed-1.txt'), 'a\nb\nc\n')
    await writeFile(path.join(local, 'unpushed-2.txt'), 'x\ny\nz\n')
    gitSync(local, 'add', '.')
    gitSync(local, 'commit', '-q', '-m', 'Unpushed local main work')
    const localMainOid = gitSync(local, 'rev-parse', 'refs/heads/main')

    // Create a worktree branched from local main with 1 small commit.
    gitSync(local, 'worktree', 'add', '-q', '-b', 'bot/small-fix', worktree, localMainOid)
    await writeFile(path.join(worktree, 'bot-change.txt'), 'line 1\nline 2\n')
    gitSync(worktree, 'add', '.')
    gitSync(worktree, 'commit', '-q', '-m', 'Small bot change')

    return { root, bare, local, worktree, localMainOid, gitService }
  }

  it('keeps remote origin/main default for PR context while preferLocalBase diffs only the worktree commit', async () => {
    const { local, worktree, localMainOid, gitService } = await setupAheadMainWithWorktree()

    // Default pullRequestContext targets remote origin/main for actual PR generation.
    const defaultCtx = await gitService.pullRequestContext(worktree, 'main')
    expect(defaultCtx.files.map((f) => f.path).sort()).toEqual([
      'bot-change.txt',
      'unpushed-1.txt',
      'unpushed-2.txt',
    ])

    // Local delivery diff compares against local refs/heads/main (3-dot merge-base), excluding unpushed main history.
    const localCtx = await gitService.pullRequestContext(worktree, 'main', {
      preferLocalBase: true,
      baseOid: localMainOid,
    })
    expect(localCtx.files).toHaveLength(1)
    expect(localCtx.files[0]).toMatchObject({
      path: 'bot-change.txt',
      insertions: 2,
      deletions: 0,
    })

    // Adding newer unrelated commits to local main after branching must not pollute the worktree diff either.
    await writeFile(path.join(local, 'later-on-main.txt'), 'unrelated\n')
    gitSync(local, 'add', '.')
    gitSync(local, 'commit', '-q', '-m', 'Later commit on local main')

    const afterMainAdvance = await gitService.pullRequestContext(worktree, 'main', {
      preferLocalBase: true,
      baseOid: localMainOid,
    })
    expect(afterMainAdvance.files).toHaveLength(1)
    expect(afterMainAdvance.files[0]).toMatchObject({
      path: 'bot-change.txt',
      insertions: 2,
      deletions: 0,
    })
  })

  it('respects explicit remote base refs and falls back to baseOid for detached HEAD or deleted local base', async () => {
    const { worktree, localMainOid, gitService } = await setupAheadMainWithWorktree()

    // Explicit remote ref still compares against refs/remotes/origin/main.
    const explicitRemote = await gitService.pullRequestContext(worktree, 'origin/main', {
      preferLocalBase: true,
      baseOid: localMainOid,
    })
    expect(explicitRemote.files.map((f) => f.path).sort()).toEqual([
      'bot-change.txt',
      'unpushed-1.txt',
      'unpushed-2.txt',
    ])

    // Detached HEAD base falls back to baseOid instead of comparing HEAD...HEAD.
    const detachedBase = await gitService.pullRequestContext(worktree, 'HEAD', {
      preferLocalBase: true,
      baseOid: localMainOid,
    })
    expect(detachedBase.files).toHaveLength(1)
    expect(detachedBase.files[0]?.path).toBe('bot-change.txt')

    // Missing local branch falls back to baseOid.
    const deletedLocal = await gitService.pullRequestContext(worktree, 'deleted-base-branch', {
      preferLocalBase: true,
      baseOid: localMainOid,
    })
    expect(deletedLocal.files).toHaveLength(1)
    expect(deletedLocal.files[0]?.path).toBe('bot-change.txt')
  })
})
