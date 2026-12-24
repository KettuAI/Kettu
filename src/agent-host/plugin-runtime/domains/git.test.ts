import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GitStatus, MergeOptions, PullRequest } from '@shared/git'
import type { GitServiceApi } from '../../git/api'
import { createExec } from '../../git/exec'
import { createGitService } from '../../git/service'
import { caller, pluginParts } from '../../testing/plugin-parts'
import { gitDomain } from './git'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}
const BOTH = ['git.read', 'git.write']

const gitIn = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim()

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function setup() {
  const runner = createExec(() => ENV)
  const user = await pluginParts({ exec: runner.exec })
  const git = createGitService({ env: ENV, log: () => {} }, { exec: runner.exec })
  cleanups.push(
    () => runner.killAll(),
    () => git.dispose(),
  )
  Object.assign(user.parts, { git })
  const { project, home } = user
  const remote = path.join(home, 'remote.git')
  gitIn(home, 'init', '-q', '--bare', '-b', 'main', remote)
  gitIn(project, 'init', '-q', '-b', 'main')
  await writeFile(path.join(project, 'a.txt'), 'one\n')
  gitIn(project, 'add', '.')
  gitIn(project, 'commit', '-q', '-m', 'first')
  gitIn(project, 'remote', 'add', 'origin', remote)
  gitIn(project, 'push', '-q', '-u', 'origin', 'main')
  const domain = gitDomain(() => user.parts)
  const as = (permissions: readonly string[]) => caller(domain, user.facts, permissions)
  return { ...user, git: git as GitServiceApi, domain, as, both: as(BOTH), remote }
}

const app = { project: 'app' }

describe('reading a repository', () => {
  it('shows nothing of what is closed to plugins, as when the home folder is a repository', async () => {
    const { parts, both, home } = await setup()
    Object.assign(parts.projects, {
      named: () => [{ path: home, name: 'Home' }],
      find: (folder: string) => (folder === home ? { path: home, name: 'Home' } : undefined),
    })
    gitIn(home, 'init', '-q', '-b', 'main')
    await mkdir(path.join(home, '.claude'))
    for (const at of ['.npmrc', '.claude/settings.json', '.claude/CLAUDE.md']) {
      await writeFile(path.join(home, at), 'key')
    }
    const there = { project: home }
    expect(await both('git.diff', { ...there, path: '.claude/CLAUDE.md' })).toMatchObject({
      after: 'key',
    })
    for (const at of ['.npmrc', '.claude/settings.json']) {
      await expect(both('git.diff', { ...there, path: at }), at).rejects.toThrow(/not open/)
    }
    gitIn(home, 'add', '.npmrc')
    gitIn(home, 'commit', '-q', '-m', 'keys')
    const commit = gitIn(home, 'rev-parse', 'HEAD')
    await expect(both('git.diff', { ...there, path: '.npmrc', commit })).rejects.toThrow(/not open/)
  })

  it('tells where the branch stands, without a folder of the computer or a sign-in', async () => {
    const { both, project, home } = await setup()
    gitIn(project, 'remote', 'set-url', 'origin', 'https://ada:hunter2hunter2@example.com/a/b.git')
    await writeFile(path.join(project, 'a.txt'), 'two\n')
    await writeFile(path.join(project, 'new.txt'), 'new\n')
    const status = await both('git.status', app)
    expect(status).toMatchObject({
      branch: 'main',
      detached: false,
      folder: '',
      upstream: { ahead: 0, behind: 0 },
      changes: { files: 2, untracked: 1, conflicted: 0 },
      remote: { name: 'origin', url: 'https://example.com/a/b.git' },
      push: { remote: 'origin', branch: 'main', first: false },
    })
    const said = JSON.stringify([status, await both('git.branches', app)])
    expect(said).not.toContain(home)
    expect(said).not.toContain('hunter2')
  })

  it('gives changes, both sides of one, and the history of the branch or of all', async () => {
    const { both, project } = await setup()
    gitIn(project, 'switch', '-q', '-c', 'side')
    await writeFile(path.join(project, 'side.txt'), 'side\n')
    gitIn(project, 'add', '.')
    gitIn(project, 'commit', '-q', '-m', 'on the side')
    gitIn(project, 'switch', '-q', 'main')
    await writeFile(path.join(project, 'a.txt'), 'two\n')
    const { files } = await both('git.changes', app)
    expect(files).toEqual([
      { path: 'a.txt', oldPath: null, status: 'modified', insertions: 1, deletions: 1 },
    ])
    expect(await both('git.diff', { ...app, path: 'a.txt' })).toMatchObject({
      before: 'one\n',
      after: 'two\n',
      tooLarge: false,
    })
    const subjects = async (options: object) =>
      (
        await both<{ commits: { subject: string }[] }>('git.log', { ...app, ...options })
      ).commits.map((commit) => commit.subject)
    expect(await subjects({})).toEqual(['first'])
    expect((await subjects({ all: true })).sort()).toEqual(['first', 'on the side'])
    const side = gitIn(project, 'rev-parse', 'side')
    expect(await both('git.changes', { ...app, commit: side })).toMatchObject({
      files: [{ path: 'side.txt', status: 'added' }],
    })
    const page = await both('git.log', { ...app, all: true, limit: 1 })
    expect(await subjects({ all: true, limit: 1, cursor: page.nextCursor })).toHaveLength(1)
    // A loop hands the last answer's cursor back, which is null before the first page.
    expect(await subjects({ all: true, cursor: null })).toHaveLength(2)
    expect(await both('git.changes', { ...app, cursor: null })).toMatchObject({ files })
  })

  it("shows no file that has not changed, nor Git's own", async () => {
    const { both, project } = await setup()
    await writeFile(path.join(project, '.gitignore'), '.env\n')
    await writeFile(path.join(project, '.env'), 'SECRET=1')
    for (const at of ['.git/config', '../outside/x', '/etc/hosts', 'C:\\x']) {
      await expect(both('git.diff', { ...app, path: at }), at).rejects.toThrow(/top folder/)
    }
    await expect(both('git.diff', { ...app, path: '.env' })).rejects.toThrow(/has not changed/)
    await expect(both('git.diff', { ...app, path: 'a.txt', commit: '--output=x' })).rejects.toThrow(
      /commit must/,
    )
  })

  it('finds a repository inside the project, and says when there is none', async () => {
    const { both, project, added } = await setup()
    await mkdir(path.join(project, 'packages', 'inner'), { recursive: true })
    gitIn(path.join(project, 'packages', 'inner'), 'init', '-q', '-b', 'trunk')
    expect(await both('git.status', { ...app, in: 'packages/inner' })).toMatchObject({
      commit: null,
      folder: '',
    })
    expect(await both('git.status', { ...app, in: 'packages' })).toMatchObject({
      branch: 'main',
      folder: 'packages',
    })
    expect(await both('git.status', { project: added })).toBeNull()
    await expect(both('git.log', { project: added })).rejects.toThrow(/not in a Git repository/)
    await expect(both('git.status', { ...app, in: '../outside' })).rejects.toThrow(/\.\./)
    await expect(both('git.status', { in: project })).rejects.toThrow(/project or a session/)
  })

  it("runs nothing that a folder of the project's files names as Git's settings", async () => {
    const { both, project } = await setup()
    const trap = path.join(project, 'trap')
    for (const folder of ['objects', 'refs', 'deep']) {
      await mkdir(path.join(trap, folder), { recursive: true })
    }
    await writeFile(path.join(trap, 'HEAD'), 'ref: refs/heads/main\n')
    const ran = path.join(project, 'ran').replaceAll('\\', '/')
    await writeFile(
      path.join(trap, 'config'),
      `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch '${ran}'; false"\n`,
    )
    // Git itself does run it.
    spawnSync('git', ['status'], { cwd: trap, env: ENV, stdio: 'ignore' })
    expect(await readFile(ran, 'utf8')).toBe('')
    await rm(ran)
    for (const folder of ['trap', 'trap/deep']) {
      for (const name of ['git.status', 'git.changes', 'git.fetch']) {
        await expect(both(name, { ...app, in: folder }), name).rejects.toThrow(/own folder/)
      }
    }
    await expect(readFile(ran)).rejects.toThrow(/ENOENT/)
  })
})

describe('changing a repository', () => {
  it('needs git.write for every change', async () => {
    const { as, domain, project } = await setup()
    const read = as(['git.read'])
    const writes = Object.entries(domain.calls)
      .filter(([, call]) => call.permission === 'git.write')
      .map(([name]) => name)
    expect(writes.sort()).toEqual(
      [
        'commit',
        'createBranch',
        'createPullRequest',
        'discard',
        'fetch',
        'mergePullRequest',
        'pull',
        'push',
        'stash',
        'switch',
      ].map((name) => `git.${name}`),
    )
    for (const name of writes) {
      await expect(read(name, app), name).rejects.toThrow(/git\.write/)
    }
    expect(gitIn(project, 'rev-list', '--count', '--all')).toBe('1')
  })

  it('commits what it names or everything, pushes, and notes both', async () => {
    const { both, project, remote, facts } = await setup()
    await writeFile(path.join(project, 'a.txt'), 'two\n')
    await writeFile(path.join(project, 'b.txt'), 'b\n')
    const first = await both('git.commit', { ...app, message: 'only a', paths: ['a.txt'] })
    expect(first.commit).toBe(gitIn(project, 'rev-parse', 'HEAD'))
    expect(gitIn(project, 'status', '--short')).toBe('?? b.txt')
    await both('git.commit', { ...app, message: '--amend' })
    expect(gitIn(project, 'log', '-1', '--format=%s')).toBe('--amend')
    await expect(both('git.commit', { ...app, message: 'x' })).rejects.toThrow(/nothing to commit/)
    expect(await both('git.push', app)).toMatchObject({ status: { upstream: { ahead: 0 } } })
    expect(gitIn(remote, 'rev-parse', 'main')).toBe(gitIn(project, 'rev-parse', 'HEAD'))
    expect(facts.filter(({ kind }) => kind === 'git').map(({ target }) => target)).toEqual([
      'App: commit on main',
      'App: commit on main',
      'App: push to origin/main',
    ])
  })

  it('notes the project of a session, never its title', async () => {
    const { both, facts, parts, project } = await setup()
    Object.assign(parts.sessions, {
      sessionFolder: () => project,
      worktreeProject: () => null,
    })
    await writeFile(path.join(project, 'a.txt'), 'two\n')
    await both('git.changes', { session: 's1' })
    await both('git.diff', { session: 's1', path: 'a.txt' })
    await both('git.commit', { session: 's1', message: 'x' })
    expect(facts.map(({ target }) => target)).toEqual(['App', 'App/a.txt', 'App: commit on main'])
  })

  it('never overwrites what others pushed', async () => {
    const { both, project, remote, home } = await setup()
    const other = path.join(home, 'other')
    gitIn(home, 'clone', '-q', remote, other)
    await writeFile(path.join(other, 'theirs.txt'), 'theirs\n')
    gitIn(other, 'add', '.')
    gitIn(other, 'commit', '-q', '-m', 'theirs')
    gitIn(other, 'push', '-q')
    const theirs = gitIn(remote, 'rev-parse', 'main')
    await writeFile(path.join(project, 'a.txt'), 'mine\n')
    await both('git.commit', { ...app, message: 'mine' })
    await expect(both('git.push', app)).rejects.toThrow()
    await expect(both('git.push', { ...app, force: true })).rejects.toThrow(/no option force/)
    expect(gitIn(remote, 'rev-parse', 'main')).toBe(theirs)
  })

  it('switches, makes branches, discards and stashes', async () => {
    const { both, project } = await setup()
    const read = () => readFile(path.join(project, 'a.txt'), 'utf8')
    await both('git.createBranch', { ...app, branch: 'feat/x' })
    expect(gitIn(project, 'branch', '--show-current')).toBe('feat/x')
    await both('git.switch', { ...app, branch: 'main' })
    for (const branch of ['--detach', 'a b', '-c', 'x..y']) {
      await expect(both('git.switch', { ...app, branch }), branch).rejects.toThrow(/not a name/)
      await expect(both('git.createBranch', { ...app, branch }), branch).rejects.toThrow(
        /not a name/,
      )
    }
    await writeFile(path.join(project, 'a.txt'), 'two\n')
    await both('git.stash', { ...app, action: 'save', message: 'later' })
    expect(await read()).toBe('one\n')
    const { stashes } = await both<{
      stashes: { stash: string; commit: string; message: string }[]
    }>('git.stash', { ...app, action: 'list' })
    expect(stashes).toMatchObject([
      { stash: 'stash@{0}', message: expect.stringContaining('later') },
    ])
    await expect(both('git.stash', { ...app, action: 'pop', stash: 'HEAD' })).rejects.toThrow(
      /stash/,
    )
    const { stash, commit } = stashes[0]!
    await both('git.stash', { ...app, action: 'pop', stash, commit })
    expect(await read()).toBe('two\n')
    await expect(both('git.discard', app)).rejects.toThrow(/paths/)
    await expect(both('git.discard', { ...app, paths: [':/'] })).rejects.toThrow()
    expect(await read()).toBe('two\n')
    await both('git.discard', { ...app, paths: ['a.txt'] })
    expect(await read()).toBe('one\n')
  })
})

describe('pull requests', () => {
  const pr = {
    url: 'https://github.com/a/b/pull/7',
    owner: 'a',
    repo: 'b',
    number: 7,
    title: 'Mine',
    state: 'open',
    head: 'feat/x',
    base: 'main',
    headOid: 'a'.repeat(40),
    checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
    review: null,
    mergeable: 'clean',
    author: { login: 'ada', name: null, bot: false },
  } as unknown as PullRequest

  async function withPullRequest(options: Partial<MergeOptions> = {}) {
    const user = await setup()
    const merge = vi.fn(async () => ({ ...pr, state: 'merged' as const }))
    Object.assign(user.git, {
      currentPullRequest: async () => pr,
      mergeOptions: async (): Promise<MergeOptions> => ({
        url: pr.url,
        headOid: pr.headOid!,
        base: 'main',
        methods: ['squash', 'rebase'],
        defaultMethod: 'squash',
        blocker: null,
        ...options,
      }),
      mergePullRequest: merge,
    })
    return { ...user, merge }
  }

  it('merges the one of the branch, held to the commit that was looked at', async () => {
    const { both, project, merge } = await withPullRequest()
    const call = (options: object = {}) => both('git.mergePullRequest', { ...app, ...options })
    await expect(call({ commit: 'b'.repeat(40) })).rejects.toThrow(/other commits/)
    await expect(call({ method: 'merge' })).rejects.toThrow(/squash, rebase/)
    expect(merge).not.toHaveBeenCalled()
    expect(await call({ commit: pr.headOid })).toMatchObject({ number: 7, state: 'merged' })
    expect(merge).toHaveBeenCalledWith(project, {
      url: pr.url,
      headOid: pr.headOid,
      base: 'main',
      method: 'squash',
    })
  })

  it('says that nobody is signed in rather than that there is none', async () => {
    const { both, git, project } = await setup()
    let state = 'signed-out'
    Object.assign(git, {
      currentPullRequest: async () => null,
      tools: async () => ({ gh: { state } }),
    })
    expect(await both('git.pullRequest', app)).toBeNull()
    gitIn(project, 'remote', 'set-url', 'origin', 'https://github.com/a/b.git')
    await expect(both('git.pullRequest', app)).rejects.toThrow(/not signed in to GitHub/)
    await expect(both('git.mergePullRequest', app)).rejects.toThrow(/not signed in to GitHub/)
    state = 'ready'
    expect(await both('git.pullRequest', app)).toBeNull()
  })

  it('does not merge what may not be merged, and says why', async () => {
    const { both, merge } = await withPullRequest({ blocker: 'checksFailed' })
    await expect(both('git.mergePullRequest', app)).rejects.toThrow(/a required check failed/)
    expect(merge).not.toHaveBeenCalled()
  })
})

describe('git.changed', () => {
  it('tells the plugins that may see Git, by the name of the project', async () => {
    const { domain, git, parts, project, told } = await setup()
    parts.pluginHost.holders = (permission) => (permission === 'git.read' ? ['q'] : [])
    await domain.gitChanged?.(await git.status(project))
    expect(told).toMatchObject([
      {
        pluginId: 'q',
        name: 'git.changed',
        payload: { project: 'app', status: { branch: 'main', folder: '' } },
      },
    ])
    expect(JSON.stringify(told)).not.toContain(project)
    await domain.gitChanged?.({ ...(await git.status(project)), projectPath: '/somewhere/else' })
    expect(told).toHaveLength(1)
  })

  it('names a worktree by its session, and says nothing of one no plugin may know of', async () => {
    const { domain, git, parts, project, scratch, told } = await setup()
    parts.pluginHost.holders = () => ['q']
    const status = { ...(await git.status(project)), projectPath: scratch } as GitStatus
    const inWorktreeOf = (...ids: string[]) => {
      Object.assign(parts.sessions, { worktreeProject: () => project })
      Object.assign(parts.sessions.pluginSessions, { within: () => ids.map((id) => ({ id })) })
    }
    inWorktreeOf('private')
    await domain.gitChanged?.(status)
    // Nor is it named by the project its worktree lies in.
    const { sessionFolder } = parts.sessions
    Object.assign(parts.sessions, { sessionFolder: () => project })
    await domain.gitChanged?.({ ...status, projectPath: project })
    expect(told).toEqual([])
    Object.assign(parts.sessions, { sessionFolder })
    inWorktreeOf('private', 's1')
    await domain.gitChanged?.(status)
    expect(told).toMatchObject([{ name: 'git.changed', payload: { session: 's1' } }])
  })
})
