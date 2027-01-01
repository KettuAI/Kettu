import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitServiceApi } from './api'
import type { Exec, ExecResult } from './exec'
import { viewCurrentMergeRequest } from './glab'
import { parseConfigEntries, parseGitlabRemote, pickRemote, resolvePushTarget } from './parse'
import { mergeRequestLookup } from './pull-request-target'
import { createGitService } from './service'
import { emptyStatus, GIT_CONFIG_PATTERN } from './status'

const ROOT = '/fake-pull-request-repo'
const OID = 'a'.repeat(40)

interface FakePullRequest {
  repository: string // owner/repo on github.com
  number: number
  headOwner: string
  head: string
  base?: string
  state?: string
}

function result(code: number, stdout: string, stderr = ''): ExecResult {
  return { code, stdout, stderr, failure: null, message: stderr }
}

function payload(pr: FakePullRequest): Record<string, unknown> {
  return {
    number: pr.number,
    title: `Pull request ${pr.number}`,
    state: pr.state ?? 'OPEN',
    isDraft: false,
    isCrossRepository: pr.headOwner !== pr.repository.split('/')[0],
    url: `https://github.com/${pr.repository}/pull/${pr.number}`,
    headRefName: pr.head,
    headRepositoryOwner: { login: pr.headOwner },
    baseRefName: pr.base ?? 'main',
    headRefOid: OID,
    reviewDecision: null,
    mergeStateStatus: 'CLEAN',
    statusCheckRollup: [],
    updatedAt: '2026-12-20T01:00:00Z',
    author: null,
    createdAt: '2026-12-20T01:00:00Z',
    mergedAt: null,
    closedAt: null,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
  }
}

/** A repository with `config` and `branch` checked out, and a gh that knows `pullRequests`. */
function fake(options: {
  branch: string
  config: Record<string, string>
  upstream?: string
  pullRequests?: FakePullRequest[]
  create?: () => ExecResult
}) {
  const pullRequests = options.pullRequests ?? []
  const calls: { args: readonly string[]; env?: NodeJS.ProcessEnv }[] = []
  const hidden = { value: false }
  const flag = (args: readonly string[], name: string): string | undefined =>
    args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)

  const gh = (args: readonly string[], env?: NodeJS.ProcessEnv): ExecResult => {
    if (args[0] === '--version') return result(0, 'gh version 2.107.0\n')
    if (args[0] === 'auth') {
      const hosts = { 'github.com': [{ active: true, state: 'success', login: 'me' }] }
      return result(0, JSON.stringify({ hosts }))
    }
    calls.push({ args, env })
    const repository = (flag(args, 'repo') ?? env?.GH_REPO)?.replace(/^github\.com\//, '')
    const inRepository = pullRequests.filter(
      (pr) => pr.repository.toLowerCase() === repository?.toLowerCase(),
    )
    if (args[1] === 'create') return options.create?.() ?? result(1, '', 'no create')
    if (args[1] === 'list') return result(0, JSON.stringify(inRepository.map(payload)))
    const last = args.at(-1)!
    if (args.includes('--') || env?.GH_REPO) {
      const selector = args.includes('--') ? last : options.branch
      const found = inRepository.find((pr) => {
        if (args.includes('--') && /^\d+$/.test(selector)) return pr.number === Number(selector)
        const own = pr.headOwner.toLowerCase() === pr.repository.split('/')[0]!.toLowerCase()
        return selector === (own ? pr.head : `${pr.headOwner}:${pr.head}`)
      })
      return found && !hidden.value
        ? result(0, JSON.stringify(payload(found)))
        : result(1, '', `no pull requests found for branch "${selector}"`)
    }
    const byUrl = pullRequests.find((pr) => args.includes(String(payload(pr).url)))
    return byUrl
      ? result(0, JSON.stringify(payload(byUrl)))
      : result(1, '', 'no pull requests found')
  }

  const exec: Exec = async (file, args, opts) => {
    if (file === 'gh') return gh(args, opts.env)
    if (file !== 'git') return { ...result(1, ''), code: null, failure: 'not-found' }
    if (args[0] === '--version') return result(0, 'git version 2.47.0\n')
    if (args[0] === 'rev-parse') return result(0, `${ROOT}\n${ROOT}/.git\n${ROOT}/.git\n`)
    if (args[0] === 'status') {
      const upstream = options.upstream
        ? [`# branch.upstream ${options.upstream}`, '# branch.ab +0 -0']
        : []
      return result(
        0,
        [`# branch.oid ${OID}`, `# branch.head ${options.branch}`, ...upstream, ''].join('\0'),
      )
    }
    if (args[0] === 'config') {
      const entries = Object.entries(options.config).map(([key, value]) => `${key}\n${value}\0`)
      return result(0, entries.join(''))
    }
    if (args[0] === 'rev-list') return result(0, '0\t1\n')
    return result(0, '')
  }
  return { exec, calls, hidden, pullRequests }
}

describe('the repository pull requests are looked for and created in', () => {
  const services: GitServiceApi[] = []
  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.dispose()))
  })

  const start = (exec: Exec): GitServiceApi => {
    const service = createGitService(
      { env: {}, log: () => {} },
      { exec, watch: () => ({ on: () => {}, close: () => {} }) as never },
    )
    services.push(service)
    return service
  }

  const mine = 'https://github.com/me/app.git'
  const upstream = 'https://github.com/acme/app.git'
  const tracks = (branch: string, remote: string, name = branch): Record<string, string> => ({
    [`branch.${branch}.remote`]: remote,
    [`branch.${branch}.merge`]: `refs/heads/${name}`,
  })
  const own: FakePullRequest = { repository: 'me/app', number: 39, headOwner: 'me', head: 'work' }
  const toUpstream: FakePullRequest = { ...own, repository: 'acme/app', number: 7 }
  const sameName: FakePullRequest = { ...toUpstream, number: 8, headOwner: 'acme' }

  const cases: {
    name: string
    branch?: string
    config: Record<string, string>
    upstream?: string
    pullRequests: FakePullRequest[]
    expected: string | null
  }[] = [
    {
      name: 'only origin',
      config: { 'remote.origin.url': mine, ...tracks('work', 'origin') },
      upstream: 'origin/work',
      pullRequests: [own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'origin is the upstream and the branch is pushed to a remote of its own',
      config: {
        'remote.origin.url': upstream,
        'remote.mine.url': mine,
        ...tracks('work', 'mine'),
      },
      upstream: 'mine/work',
      pullRequests: [own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'both repositories have a pull request from a branch of this name',
      config: {
        'remote.origin.url': upstream,
        'remote.mine.url': mine,
        ...tracks('work', 'mine'),
      },
      upstream: 'mine/work',
      pullRequests: [sameName, toUpstream, own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'a fork whose pull request goes upstream',
      config: {
        'remote.origin.url': mine,
        'remote.upstream.url': upstream,
        'remote.upstream.gh-resolved': 'base',
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [sameName, toUpstream],
      expected: 'acme/app/pull/7',
    },
    {
      name: 'a branch that tracks upstream and is pushed to the fork',
      config: {
        'remote.origin.url': upstream,
        'remote.fork.url': mine,
        'remote.pushdefault': 'fork',
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [sameName, toUpstream],
      expected: 'acme/app/pull/7',
    },
    {
      name: 'someone else upstream has a branch of the same name',
      config: {
        'remote.origin.url': mine,
        'remote.upstream.url': upstream,
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [sameName],
      expected: null,
    },
    {
      name: 'a branch without an upstream',
      config: { 'remote.origin.url': mine },
      pullRequests: [own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'SSH and HTTPS addresses of one repository in different case',
      config: {
        'remote.origin.url': 'https://github.com/Me/App.git',
        'remote.push.url': 'git@github.com:me/app.git',
        'remote.pushdefault': 'push',
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'an SSH fork beside an HTTPS upstream',
      config: {
        'remote.origin.url': 'ssh://git@github.com/me/app.git',
        'remote.upstream.url': upstream,
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [toUpstream],
      expected: 'acme/app/pull/7',
    },
    {
      name: 'a GitHub Enterprise remote beside one on github.com',
      config: {
        'remote.origin.url': 'https://github.acme-corp.com/acme/app.git',
        'remote.mine.url': mine,
        ...tracks('work', 'mine'),
      },
      upstream: 'mine/work',
      pullRequests: [toUpstream, own],
      expected: 'me/app/pull/39',
    },
    {
      name: 'a branch named after an issue number',
      branch: '39',
      config: { 'remote.origin.url': mine, ...tracks('39', 'origin') },
      upstream: 'origin/39',
      pullRequests: [own, { ...own, number: 41, head: '39' }],
      expected: 'me/app/pull/41',
    },
    {
      name: 'a pull request checked out by its own ref',
      branch: 'their-work',
      config: {
        'remote.origin.url': mine,
        'branch.their-work.remote': 'origin',
        'branch.their-work.merge': 'refs/pull/12/head',
      },
      pullRequests: [{ ...own, number: 12, headOwner: 'someone', head: 'their-work' }],
      expected: 'me/app/pull/12',
    },
    {
      name: 'one remote fetched from upstream and pushed to the fork',
      branch: 'main',
      config: {
        'remote.origin.url': upstream,
        'remote.origin.pushurl': mine,
        ...tracks('main', 'origin'),
      },
      upstream: 'origin/main',
      pullRequests: [
        { ...sameName, head: 'main', base: 'release' },
        { ...toUpstream, head: 'main' },
      ],
      expected: 'acme/app/pull/7',
    },
  ]

  it.each(cases)('finds the pull request: $name', async (scenario) => {
    const { exec, calls } = fake({ branch: 'work', ...scenario })
    const found = await start(exec).currentPullRequest(ROOT)
    expect(found?.url ?? null).toBe(scenario.expected && `https://github.com/${scenario.expected}`)
    expect(calls.length).toBeGreaterThan(0)
    for (const { args, env } of calls) {
      expect(args.find((arg) => arg.startsWith('--repo='))?.slice(7) ?? env?.GH_REPO).toMatch(
        /^github\.com\/(?:me|acme)\/app$/i,
      )
    }
  })

  it('never asks github.com about a repository that is only on GitHub Enterprise', async () => {
    const { exec, calls } = fake({
      branch: 'work',
      config: {
        'remote.origin.url': 'git@github.acme-corp.com:acme/app.git',
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [sameName],
    })
    expect(await start(exec).currentPullRequest(ROOT)).toBeNull()
    expect(calls).toEqual([])
  })

  it('matches branches with the push repository first and only own branches upstream', async () => {
    const { exec } = fake({
      branch: 'work',
      config: {
        'remote.origin.url': mine,
        'remote.upstream.url': upstream,
        ...tracks('work', 'origin'),
      },
      upstream: 'origin/work',
      pullRequests: [
        own,
        toUpstream,
        { ...toUpstream, number: 9, head: 'other' },
        { ...sameName, number: 10, head: 'theirs' },
      ],
    })
    const service = start(exec)
    await service.currentPullRequest(ROOT)
    const numbers = [...service.branchPullRequests(ROOT)].map(([name, pr]) => [name, pr.number])
    expect(numbers).toEqual([
      ['work', 39],
      ['other', 9],
    ])
  })

  const listed: {
    name: string
    branch: string
    config: Record<string, string>
    pullRequests: FakePullRequest[]
    expected: [branch: string, number: number][]
  }[] = [
    {
      name: "skips a fork's branch that only shares its name",
      branch: 'main',
      config: { 'remote.origin.url': upstream, ...tracks('main', 'origin') },
      pullRequests: [
        { ...toUpstream, number: 3, headOwner: 'someone', head: 'main', state: 'MERGED' },
        { ...sameName, number: 4 },
      ],
      expected: [['work', 4]],
    },
    {
      name: 'keeps the fork a branch tracks, before an own branch of the name',
      branch: 'main',
      config: {
        'remote.origin.url': upstream,
        'remote.someone.url': 'git@github.com:Someone/app.git',
        ...tracks('work', 'someone'),
      },
      pullRequests: [
        sameName,
        { ...toUpstream, number: 5, headOwner: 'someone' },
        { ...toUpstream, number: 6, headOwner: 'other' },
      ],
      expected: [['work', 5]],
    },
    {
      // gh pr checkout writes the fork's address, and puts the owner before a default branch.
      name: 'keeps pull requests gh checked out from their fork',
      branch: 'main',
      config: {
        'remote.origin.url': upstream,
        ...tracks('main', 'origin'),
        ...tracks('theirs', 'https://github.com/someone/app.git'),
        ...tracks('someone/main', 'https://github.com/someone/app.git', 'main'),
      },
      pullRequests: [
        { ...toUpstream, number: 5, headOwner: 'someone', head: 'theirs' },
        { ...toUpstream, number: 6, headOwner: 'someone', head: 'main' },
      ],
      expected: [
        ['theirs', 5],
        ['someone/main', 6],
      ],
    },
    {
      name: 'keeps a pull request checked out by its own ref, by its number',
      branch: 'review',
      config: {
        'remote.origin.url': upstream,
        'branch.review.remote': 'origin',
        'branch.review.merge': 'refs/pull/5/head',
      },
      pullRequests: [
        { ...toUpstream, number: 5, headOwner: 'someone', head: 'main' },
        { ...toUpstream, number: 6, headOwner: 'other', head: 'review' },
      ],
      expected: [['review', 5]],
    },
    {
      name: 'does not take a branch started from a fork for the pull request of its base',
      branch: 'work',
      config: {
        'remote.origin.url': upstream,
        'remote.someone.url': 'https://github.com/someone/app.git',
        ...tracks('work', 'someone', 'main'),
      },
      pullRequests: [{ ...toUpstream, number: 5, headOwner: 'someone', head: 'main' }],
      expected: [],
    },
    {
      name: 'matches main with the fork it is pushed to, not with other forks',
      branch: 'main',
      config: {
        'remote.origin.url': upstream,
        'remote.origin.pushurl': mine,
        ...tracks('main', 'origin'),
      },
      pullRequests: [
        { ...toUpstream, number: 5, headOwner: 'someone', head: 'main' },
        { ...toUpstream, number: 7, head: 'main' },
        { ...sameName, number: 8, head: 'main', base: 'release' },
      ],
      expected: [['main', 7]],
    },
  ]

  it.each(listed)('lists by local branch: $name', async ({ expected, ...scenario }) => {
    const service = start(fake(scenario).exec)
    await service.currentPullRequest(ROOT)
    const numbers = [...service.branchPullRequests(ROOT)].map(([name, pr]) => [name, pr.number])
    expect(numbers).toEqual(expected)
  })

  const draft = { title: 'Work', body: '', base: 'main', draft: false }
  const twoRemotes = {
    branch: 'work',
    config: { 'remote.origin.url': upstream, 'remote.mine.url': mine, ...tracks('work', 'mine') },
    upstream: 'mine/work',
  }

  it('creates in the repository it looks in, and keeps the result when a poll misses it', async () => {
    const pullRequests: FakePullRequest[] = []
    const { exec, calls, hidden } = fake({
      ...twoRemotes,
      pullRequests,
      create: () => {
        pullRequests.push(own)
        return result(0, 'https://github.com/me/app/pull/39\n')
      },
    })
    const service = start(exec)
    expect(await service.currentPullRequest(ROOT)).toBeNull()
    hidden.value = true
    const created = await service.createPullRequest(ROOT, draft)
    expect(created).toMatchObject({ number: 39 })
    expect(created.existing).toBeUndefined()
    const create = calls.find(({ args }) => args[1] === 'create')!
    expect(create.args).toContain('--repo=github.com/me/app')
    expect(create.args).toContain('--head=work')

    service.retain(ROOT, 'test')
    const views = (): number => calls.filter(({ args }) => args.includes('--')).length
    const before = views()
    await service.reloadTools()
    await vi.waitFor(() => expect(views()).toBeGreaterThan(before))
    // Asked after the poll's own answer has been applied.
    await vi.waitFor(() =>
      expect(calls.at(-1)!.args).toContain('https://github.com/me/app/pull/39'),
    )
    expect(await service.currentPullRequest(ROOT)).toMatchObject({ number: 39 })
  })

  it.each([
    [
      'with its link',
      'a pull request for branch "work" into branch "main" already exists:\nhttps://github.com/me/app/pull/39',
    ],
    ['in words of another language', 'Fehler: Pull-Request existiert schon'],
  ])('takes the open pull request gh refuses to repeat, %s', async (_name, stderr) => {
    const pullRequests: FakePullRequest[] = []
    const { exec } = fake({
      ...twoRemotes,
      pullRequests,
      create: () => {
        pullRequests.push(own)
        return result(1, '', stderr)
      },
    })
    const service = start(exec)
    expect(await service.currentPullRequest(ROOT)).toBeNull()
    const found = await service.createPullRequest(ROOT, draft)
    expect(found).toMatchObject({ number: 39, existing: true })
    expect(await service.currentPullRequest(ROOT)).toMatchObject({ number: 39 })
  })

  it('reports any other failure with all of its output', async () => {
    const output = 'pull request create failed: No commits between main and work\nmore detail'
    const { exec } = fake({
      ...twoRemotes,
      // Open into another base, so it is not what stands in the way.
      pullRequests: [{ ...own, base: 'release' }],
      create: () => result(1, '', output),
    })
    await expect(start(exec).createPullRequest(ROOT, draft)).rejects.toThrow(output)
  })

  it("looks for a fork's merge request by the branch it is pushed as", async () => {
    const entries: [string, string][] = [
      ['remote.origin.url', 'https://gitlab.com/acme/app.git'],
      ['remote.fork.url', 'git@gitlab.com:me/app.git'],
      ['remote.pushdefault', 'fork'],
      ['branch.work.remote', 'origin'],
      ['branch.work.merge', 'refs/heads/main'],
    ]
    const project = parseGitlabRemote(entries[0]![1])!
    const lookup = mergeRequestLookup(
      {
        ...emptyStatus(ROOT, 0),
        head: { branch: 'work', oid: OID, detached: false },
        remote: { name: 'origin', url: entries[0]![1], github: null, gitlab: project },
        push: resolvePushTarget(entries, 'work'),
      },
      entries,
    )
    expect(lookup).toEqual({ project, branch: 'work', crossProject: true })

    const request = (iid: number, source: number): Record<string, unknown> => ({
      iid,
      title: `Merge request ${iid}`,
      state: 'opened',
      web_url: `https://gitlab.com/acme/app/-/merge_requests/${iid}`,
      source_branch: 'work',
      target_branch: 'main',
      source_project_id: source,
      target_project_id: 1,
    })
    const exec: Exec = async (_file, args) =>
      args[1] === 'list'
        ? result(0, JSON.stringify([request(9, 1), request(5, 2)]))
        : result(1, '', 'unavailable')
    const view = (crossProject: boolean) =>
      viewCurrentMergeRequest(exec, ROOT, project, 'work', {}, crossProject)
    expect(await view(true)).toMatchObject({ ok: true, value: { number: 5 } })
    expect(await view(false)).toMatchObject({ ok: true, value: { number: 9 } })
  })
})

describe('GitHub, asked for the windows that show a project', () => {
  const url = 'https://github.com/me/app/pull/39'
  let service: GitServiceApi
  let calls: ReturnType<typeof fake>['calls']
  let followed = false
  const polls = (): number => calls.filter(({ args }) => args[1] === 'list').length
  const reads = (): number => calls.filter(({ args }) => args.includes(url)).length

  /** Passes the minutes, each with time for the files that are read before a question. */
  async function pass(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      await vi.advanceTimersByTimeAsync(60_000)
      for (let turn = 0; turn < 5; turn++) await stat(tmpdir())
    }
  }

  /** Passes the minutes, in each of which GitHub is asked once. */
  async function askedFor(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) {
      const before = polls()
      await pass(1)
      await vi.waitFor(() => expect(polls()).toBe(before + 1))
    }
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    followed = false
    const github = fake({
      branch: 'work',
      config: {
        'remote.origin.url': 'https://github.com/me/app.git',
        'branch.work.remote': 'origin',
        'branch.work.merge': 'refs/heads/work',
      },
      upstream: 'origin/work',
      pullRequests: [{ repository: 'me/app', number: 39, headOwner: 'me', head: 'work' }],
    })
    calls = github.calls
    service = createGitService(
      { env: {}, log: () => {}, followsPullRequests: () => followed },
      { exec: github.exec, watch: () => ({ on: () => {}, close: () => {} }) as never },
    )
    service.setHidden('window', false)
    service.retain(ROOT, 'window')
    await vi.waitFor(() => expect(polls()).toBe(1))
    await askedFor(2)
  })

  afterEach(async () => {
    await service.dispose()
    vi.useRealTimers()
  })

  it('is left alone while they are hidden, and asked at once when one shows', async () => {
    service.setHidden('window', true)
    await pass(10)
    await service.status(ROOT)
    expect(service.knownPullRequest(url)).toEqual({ state: 'open', failing: false })
    await pass(1)
    expect([polls(), reads()]).toEqual([3, 0])
    // What the rows of sessions say still has a bound to how old it grows.
    await pass(5)
    service.knownPullRequest(url)
    await vi.waitFor(() => expect([polls(), reads()]).toEqual([3, 1]))

    service.setHidden('window', false)
    await vi.waitFor(() => expect(polls()).toBe(4))
    await askedFor(1)
  })

  it.each([
    [
      'another window that shows the project',
      () => {
        service.setHidden('other', false)
        service.retain(ROOT, 'other')
      },
    ],
    ['a plugin that hears of pull requests', () => (followed = true)],
  ])('goes on being asked for %s', async (_name, follow) => {
    follow()
    service.setHidden('window', true)
    await askedFor(10)
  })
})

describe('the push address of a remote', () => {
  const run = promisify(execFile)
  const folders: string[] = []
  afterEach(async () => {
    await Promise.all(
      folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
    )
  })

  const acme = 'https://github.com/acme/app.git'
  const fork = 'https://github.com/me/app.git'

  /** The entries Kettu reads from a real repository, and where git itself says a push goes. */
  async function configured(
    config: [string, string][],
    remote = 'origin',
  ): Promise<{ entries: [string, string][]; git: string[] }> {
    const cwd = await mkdtemp(join(tmpdir(), 'kettu-pushurl-'))
    folders.push(cwd)
    const env = { ...process.env, GIT_CONFIG_GLOBAL: join(cwd, 'none'), GIT_CONFIG_NOSYSTEM: '1' }
    const git = async (...args: string[]): Promise<string> =>
      (await run('git', args, { cwd, env })).stdout
    await git('init', '-q')
    for (const [key, value] of config) await git('config', '--add', key, value)
    return {
      entries: parseConfigEntries(await git('config', '-z', '--get-regexp', GIT_CONFIG_PATTERN)),
      git: (await git('remote', 'get-url', '--push', '--all', remote)).trim().split('\n'),
    }
  }

  const cases: {
    name: string
    config: [string, string][]
    remote?: string
    git: string[]
    owner: string | null
  }[] = [
    {
      name: 'pushurl beside url',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', fork],
      ],
      git: [fork],
      owner: 'me',
    },
    {
      name: 'pushurl without url',
      config: [['remote.origin.pushurl', fork]],
      git: [fork],
      owner: 'me',
    },
    {
      name: 'several pushurls, one of them the fetched repository',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', 'https://gitlab.com/acme/mirror.git'],
        ['remote.origin.pushurl', acme],
      ],
      git: ['https://gitlab.com/acme/mirror.git', acme],
      owner: 'acme',
    },
    {
      name: 'several pushurls elsewhere, the first counting',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', fork],
        ['remote.origin.pushurl', 'https://github.com/other/app.git'],
      ],
      git: [fork, 'https://github.com/other/app.git'],
      owner: 'me',
    },
    {
      name: 'pushInsteadOf for a remote without pushurl',
      config: [
        ['remote.origin.url', acme],
        ['url.git@github.com:me/.pushInsteadOf', 'https://github.com/acme/'],
        ['url.git@github.com:.pushInsteadOf', 'https://github.com/'],
      ],
      git: ['git@github.com:me/app.git'],
      owner: 'me',
    },
    {
      name: 'an explicit pushurl, which pushInsteadOf leaves alone',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', fork],
        ['url.git@github.com:other/.pushInsteadOf', 'https://github.com/me/'],
      ],
      git: [fork],
      owner: 'me',
    },
    {
      name: 'insteadOf in a pushurl',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', 'gh:me/app.git'],
        ['url.https://github.com/.insteadOf', 'gh:'],
      ],
      git: [fork],
      owner: 'me',
    },
    {
      name: 'insteadOf through a proxy, which is still the repository',
      config: [
        ['remote.origin.url', acme],
        ['url.https://proxy.example/https://github.com/.insteadOf', 'https://github.com/'],
      ],
      git: [`https://proxy.example/${acme}`],
      owner: 'acme',
    },
    {
      name: 'an SSH alias of the fetched repository',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', 'git@github-work:acme/app.git'],
      ],
      git: ['git@github-work:acme/app.git'],
      owner: 'acme',
    },
    {
      name: 'a pushurl that turns pushing off',
      config: [
        ['remote.origin.url', acme],
        ['remote.origin.pushurl', 'DISABLED'],
      ],
      git: ['DISABLED'],
      owner: null,
    },
    {
      name: 'remote.pushDefault to a remote with a pushurl',
      config: [
        ['remote.origin.url', acme],
        ['remote.fork.url', acme],
        ['remote.fork.pushurl', fork],
        ['remote.pushDefault', 'fork'],
      ],
      remote: 'fork',
      git: [fork],
      owner: 'me',
    },
    {
      name: 'branch.pushRemote before remote.pushDefault',
      config: [
        ['remote.origin.url', acme],
        ['remote.fork.url', acme],
        ['remote.fork.pushurl', fork],
        ['remote.pushDefault', 'origin'],
        ['branch.work.pushRemote', 'fork'],
      ],
      remote: 'fork',
      git: [fork],
      owner: 'me',
    },
  ]

  it.each(cases)(
    'follows git: $name',
    async ({ config, remote = 'origin', git, owner }) => {
      const read = await configured(config, remote)
      expect(read.git).toEqual(git)
      const push = resolvePushTarget(read.entries, 'work')
      expect(push).toMatchObject({ kind: 'remote', remote, branch: 'work' })
      expect(push.kind === 'remote' ? (push.github?.owner ?? null) : undefined).toBe(owner)
      const url = config.find(([key]) => key === 'remote.origin.url')?.[1]
      expect(pickRemote(read.entries, 'work')?.url).toBe(url)
    },
    30_000,
  )
})
