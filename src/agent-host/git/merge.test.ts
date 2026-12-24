import { afterEach, describe, expect, it } from 'vitest'
import type { MergeMethod, PullRequest } from '@shared/git'
import type { GitServiceApi } from './api'
import type { Exec, ExecResult } from './exec'
import { createGitService } from './service'

const ROOT = '/fake-merge-repo'
const HEAD = 'a'.repeat(40)
const PUSHED = 'b'.repeat(40)

function result(code: number, stdout: string, stderr = ''): ExecResult {
  return { code, stdout, stderr, failure: null, message: stderr }
}
const lost: ExecResult = {
  code: null,
  stdout: '',
  stderr: '',
  failure: 'timeout',
  message: 'timed out',
}
const http = (status: number, message: string): ExecResult =>
  result(1, JSON.stringify({ message }), `gh: ${message} (HTTP ${status})`)

const services: GitServiceApi[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.dispose()))
})

function service(
  remote: string,
  cli: (file: string, args: readonly string[], env?: NodeJS.ProcessEnv) => ExecResult,
) {
  const exec: Exec = async (file, args, options) => {
    if (file !== 'git') return cli(file, args, options.env)
    if (args[0] === '--version') return result(0, 'git version 2.47.0\n')
    if (args[0] === 'rev-parse') return result(0, `${ROOT}\n${ROOT}/.git\n${ROOT}/.git\n`)
    if (args[0] === 'status') {
      const lines = [
        `# branch.oid ${HEAD}`,
        '# branch.head work',
        '# branch.upstream origin/work',
        '# branch.ab +0 -0',
        '',
      ]
      return result(0, lines.join('\0'))
    }
    if (args[0] === 'config') {
      return result(
        0,
        [
          ['remote.origin.url', remote],
          ['branch.work.remote', 'origin'],
          ['branch.work.merge', 'refs/heads/work'],
        ]
          .map(([key, value]) => `${key}\n${value}\0`)
          .join(''),
      )
    }
    if (args[0] === 'rev-list') return result(0, '0\t1\n')
    return result(0, '')
  }
  const git = createGitService(
    { env: {}, log: () => {} },
    { exec, watch: () => ({ on: () => {}, close: () => {} }) as never, mergeRecheckMs: 0 },
  )
  services.push(git)
  return git
}

interface GithubState {
  state: string
  draft: boolean
  head: string
  headBranch: string
  crossRepository: boolean
  base: string
  defaultBranch: string | null
  headProtected: boolean
  headRules: unknown[]
  status: string
  review: string | null
  checks: unknown[]
  permission: string
  allowed: { squash: boolean; merge: boolean; rebase: boolean }
  viewerDefault: string
  rules: unknown[]
  inQueue: boolean
  queue: boolean
}

function github(change: Partial<GithubState> = {}) {
  const pr: GithubState = {
    state: 'OPEN',
    draft: false,
    head: HEAD,
    headBranch: 'work',
    crossRepository: false,
    base: 'main',
    defaultBranch: 'main',
    headProtected: false,
    headRules: [],
    status: 'CLEAN',
    review: null,
    checks: [],
    permission: 'WRITE',
    allowed: { squash: true, merge: true, rebase: true },
    viewerDefault: 'SQUASH',
    rules: [],
    inQueue: false,
    queue: false,
    ...change,
  }
  const url = 'https://github.com/me/app/pull/39'
  const merges: (readonly string[])[] = []
  const deletes: (readonly string[])[] = []
  const all: (readonly string[])[] = []
  const answer = {
    merge: (): ExecResult => {
      pr.state = 'MERGED'
      return result(0, JSON.stringify({ sha: PUSHED, merged: true }))
    },
    deleteRef: (): ExecResult => result(0, ''),
  }
  const git = service('https://github.com/me/app.git', (file, args) => {
    if (file !== 'gh') return { ...result(1, ''), code: null, failure: 'not-found' }
    all.push(args)
    if (args[0] === '--version') return result(0, 'gh version 2.107.0\n')
    if (args[0] === 'auth') {
      const hosts = { 'github.com': [{ active: true, state: 'success', login: 'me' }] }
      return result(0, JSON.stringify({ hosts }))
    }
    if (args[0] === 'pr' && args[1] === 'list') return result(0, '[]')
    if (args[0] === 'pr' && args[1] === 'view') {
      return result(
        0,
        JSON.stringify({
          number: 39,
          title: 'Work',
          state: pr.state,
          isDraft: pr.draft,
          isCrossRepository: pr.crossRepository,
          url,
          headRefName: pr.headBranch,
          baseRefName: pr.base,
          headRefOid: pr.head,
          reviewDecision: pr.review,
          mergeStateStatus: pr.status,
          statusCheckRollup: pr.checks,
          mergedAt: pr.state === 'MERGED' ? '2026-12-20T02:00:00Z' : null,
        }),
      )
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      return result(
        0,
        JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: pr.defaultBranch ? { name: pr.defaultBranch } : null,
              squashMergeAllowed: pr.allowed.squash,
              mergeCommitAllowed: pr.allowed.merge,
              rebaseMergeAllowed: pr.allowed.rebase,
              viewerPermission: pr.permission,
              viewerDefaultMergeMethod: pr.viewerDefault,
              pullRequest: {
                headRefOid: pr.head,
                mergeStateStatus: pr.status,
                isInMergeQueue: pr.inQueue,
                isMergeQueueEnabled: pr.queue,
                headRef: {
                  branchProtectionRule: pr.headProtected ? { id: 'bpr_1' } : null,
                  rules: { nodes: pr.headRules },
                },
                baseRef: { rules: { nodes: pr.rules }, branchProtectionRule: null },
              },
            },
          },
        }),
      )
    }
    if (args.includes('PUT')) {
      merges.push(args)
      return answer.merge()
    }
    if (args.includes('DELETE')) {
      deletes.push(args)
      return answer.deleteRef()
    }
    return result(1, '', 'unexpected')
  })
  const merge = (
    seen: { headOid?: string; base?: string; method?: MergeMethod; deleteBranch?: boolean } = {},
  ): Promise<PullRequest> =>
    git.mergePullRequest(ROOT, { url, headOid: HEAD, base: 'main', method: 'squash', ...seen })
  return { git, pr, url, merges, deletes, all, answer, merge }
}

describe('merging a pull request on GitHub', () => {
  it('sends the commit the user saw and the method they chose, and no bypass', async () => {
    const { git, merges, all, merge } = github()
    expect(await merge({ method: 'rebase' })).toMatchObject({ number: 39, state: 'merged' })
    expect(merges).toEqual([
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'PUT',
        'repos/me/app/pulls/39/merge',
        '-f',
        'merge_method=rebase',
        '-f',
        `sha=${HEAD}`,
      ],
    ])
    expect(all.flat().filter((arg) => /admin|bypass/i.test(arg))).toEqual([])
    expect(await git.currentPullRequest(ROOT)).toMatchObject({ state: 'merged' })
  })

  it('merges once for two clicks', async () => {
    const { merges, merge } = github()
    const [first, second] = await Promise.all([merge(), merge()])
    expect(first).toEqual(second)
    expect(merges).toHaveLength(1)
  })

  it('refuses another choice while one is under way', async () => {
    const { merges, merge } = github()
    const first = merge()
    await expect(merge({ method: 'rebase' })).rejects.toMatchObject({ code: 'busy' })
    await first
    expect(merges).toHaveLength(1)
  })

  it.each([
    ['a new commit', { head: PUSHED }],
    ['another target branch', { base: 'release' }],
  ])('does not merge after %s, and shows what is there now', async (_name, change) => {
    const { git, pr, merges, merge } = github()
    await git.currentPullRequest(ROOT)
    Object.assign(pr, change)
    await expect(merge()).rejects.toMatchObject({ code: 'conflict', data: { reason: 'stale' } })
    expect(merges).toEqual([])
    expect(await git.currentPullRequest(ROOT)).toMatchObject({ headOid: pr.head, base: pr.base })
  })

  it('asks again when GitHub finds the head moved during the merge', async () => {
    const { answer, merge } = github()
    answer.merge = () => http(409, 'Head branch was modified. Review and try the merge again.')
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'stale' } })
  })

  const check = (state: string) => [{ __typename: 'StatusContext', context: 'ci', state }]
  const blocked: [string, Partial<GithubState>, string][] = [
    ['a failed check', { checks: check('FAILURE'), status: 'UNSTABLE' }, 'checksFailed'],
    ['a running check', { checks: check('PENDING'), status: 'BLOCKED' }, 'checksPending'],
    ['a conflict', { status: 'DIRTY' }, 'conflicts'],
    ['a missing approval', { review: 'REVIEW_REQUIRED', status: 'BLOCKED' }, 'reviewRequired'],
    ['requested changes', { review: 'CHANGES_REQUESTED', status: 'BLOCKED' }, 'changesRequested'],
    ['a draft', { draft: true, status: 'DRAFT' }, 'draft'],
    ['a closed pull request', { state: 'CLOSED' }, 'notOpen'],
    ['a branch behind its base', { status: 'BEHIND' }, 'behind'],
    ['another protection rule', { status: 'BLOCKED' }, 'blocked'],
    ['a rule an administrator could bypass', { status: 'BLOCKED', permission: 'ADMIN' }, 'blocked'],
    ['a state GitHub has not worked out', { status: 'UNKNOWN' }, 'unknown'],
    ['read access only', { permission: 'READ' }, 'permission'],
    ['a merge queue', { queue: true }, 'queue'],
    ['a place in the merge queue', { queue: true, inQueue: true }, 'queued'],
    ['a queued one to a reader', { queue: true, inQueue: true, permission: 'READ' }, 'queued'],
    ['no allowed method', { allowed: { squash: false, merge: false, rebase: false } }, 'methods'],
  ]
  it.each(blocked)('names %s and does not merge past it', async (_name, change, blocker) => {
    const { git, url, merges, merge } = github(change)
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({ blocker })
    await expect(merge()).rejects.toMatchObject({
      code: 'conflict',
      data: { reason: 'blocked', blocker },
    })
    expect(merges).toEqual([])
  })

  it('offers what both the repository and its rules allow', async () => {
    const { git, pr, url, merges, merge } = github({ viewerDefault: 'MERGE' })
    expect(await git.mergeOptions(ROOT, url)).toEqual({
      url,
      headOid: HEAD,
      base: 'main',
      methods: ['squash', 'merge', 'rebase'],
      defaultMethod: 'merge',
      blocker: null,
    })
    pr.rules = [
      { type: 'PULL_REQUEST', parameters: { allowedMergeMethods: ['MERGE', 'REBASE'] } },
      { type: 'REQUIRED_LINEAR_HISTORY', parameters: null },
    ]
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({
      methods: ['rebase'],
      defaultMethod: 'rebase',
    })
    await expect(merge({ method: 'squash' })).rejects.toMatchObject({ data: { reason: 'method' } })
    expect(merges).toEqual([])
  })

  it('takes one already merged as merged without asking again', async () => {
    const { merges, merge } = github({ state: 'MERGED' })
    expect(await merge()).toMatchObject({ state: 'merged' })
    expect(merges).toEqual([])
  })

  it('reads the state after a lost answer instead of merging again', async () => {
    const { pr, merges, answer, merge } = github()
    answer.merge = () => {
      pr.state = 'MERGED'
      return lost
    }
    expect(await merge()).toMatchObject({ state: 'merged' })
    expect(merges).toHaveLength(1)
  })

  it('says a lost answer is unconfirmed while the pull request is still open', async () => {
    const { merges, answer, merge } = github()
    answer.merge = () => lost
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'unconfirmed' } })
    expect(merges).toHaveLength(1)
  })

  it("passes on GitHub's own reason", async () => {
    const { answer, merge } = github()
    answer.merge = () => http(405, 'Repository rule violations found')
    await expect(merge()).rejects.toMatchObject({
      code: 'git_error',
      message: expect.stringContaining('Repository rule violations found') as string,
      data: { reason: 'rejected' },
    })
    answer.merge = () => http(403, 'Resource not accessible by personal access token')
    await expect(merge()).rejects.toMatchObject({
      message: expect.stringContaining('Resource not accessible') as string,
      data: { reason: 'permission' },
    })
  })

  it('merges only the pull request of the checked out branch', async () => {
    const { git, merges } = github()
    const other = 'https://github.com/me/app/pull/40'
    await expect(git.mergeOptions(ROOT, other)).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      git.mergePullRequest(ROOT, { url: other, headOid: HEAD, base: 'main', method: 'squash' }),
    ).rejects.toMatchObject({ data: { reason: 'stale' } })
    expect(merges).toEqual([])
  })
})

function gitlab(
  remote: string,
  origin: string,
  change: {
    mr?: Record<string, unknown>
    project?: Record<string, unknown>
    train?: ExecResult
    sourceBranch?: ExecResult | { protected: boolean; default?: boolean }
  } = {},
) {
  const url = `${origin}/acme/sub/app/-/merge_requests/5`
  const mr: Record<string, unknown> = {
    iid: 5,
    title: 'Work',
    state: 'opened',
    web_url: url,
    source_branch: 'work',
    target_branch: 'main',
    sha: HEAD,
    detailed_merge_status: 'mergeable',
    head_pipeline: { status: 'success' },
    user: { can_merge: true },
    squash: false,
    ...change.mr,
  }
  const project = {
    default_branch: 'main',
    merge_method: 'merge',
    squash_option: 'default_off',
    ...change.project,
  }
  const merges: (readonly string[])[] = []
  const answer = {
    merge: (): ExecResult => {
      mr.state = 'merged'
      return result(0, JSON.stringify(mr))
    },
  }
  const servers = new Set<string | undefined>()
  const git = service(remote, (file, args, env) => {
    if (args[0] === '--version') return result(0, `${file} version 1.141.0\n`)
    if (file !== 'glab') return result(1, '', 'not signed in')
    if (args[0] === 'mr') return result(0, JSON.stringify(args[1] === 'list' ? [mr] : mr))
    if (args[0] !== 'api') return result(1, '', 'unexpected')
    servers.add(env?.GITLAB_HOST)
    if (args.includes('PUT')) {
      merges.push(args)
      return answer.merge()
    }
    const endpoint = args.at(-1)!
    if (endpoint.includes('/merge_trains/')) {
      return change.train ?? http(404, '404 Not found')
    }
    if (endpoint.includes('/repository/branches/')) {
      if (change.sourceBranch && 'code' in change.sourceBranch) return change.sourceBranch
      const info = change.sourceBranch ?? {
        protected: false,
        default: mr.source_branch === project.default_branch,
      }
      return result(0, JSON.stringify({ name: mr.source_branch, ...info }))
    }
    return result(0, JSON.stringify(endpoint.includes('merge_requests') ? mr : project))
  })
  const merge = (method: MergeMethod = 'merge', deleteBranch?: boolean, base?: string) =>
    git.mergePullRequest(ROOT, {
      url,
      headOid: HEAD,
      base: base ?? String(mr.target_branch),
      method,
      ...(deleteBranch !== undefined ? { deleteBranch } : {}),
    })
  return { git, url, mr, merges, servers, answer, merge }
}

describe('merging a merge request on GitLab', () => {
  it.each([
    ['gitlab.com', 'git@gitlab.com:acme/sub/app.git', 'https://gitlab.com', 'gitlab.com'],
    [
      'a self-hosted server on its own port',
      'https://gitlab.acme.test:8443/acme/sub/app.git',
      'https://gitlab.acme.test:8443',
      'https://gitlab.acme.test:8443',
    ],
  ])('sends the commit and the method on %s', async (_name, remote, origin, server) => {
    const { git, merges, servers, merge } = gitlab(remote, origin)
    expect(await merge('squash')).toMatchObject({ number: 5, state: 'merged' })
    // Neither the source branch's removal nor the merge train is decided here.
    expect(merges).toEqual([
      [
        'api',
        '--method',
        'PUT',
        'projects/acme%2Fsub%2Fapp/merge_requests/5/merge',
        '-f',
        `sha=${HEAD}`,
        '-F',
        'squash=true',
      ],
    ])
    expect([...servers]).toEqual([server])
    expect(await git.currentPullRequest(ROOT)).toMatchObject({ state: 'merged' })
  })

  const COM = ['git@gitlab.com:acme/sub/app.git', 'https://gitlab.com'] as const

  it.each([
    [{ merge_method: 'merge', squash_option: 'never' }, {}, ['merge'], 'merge'],
    [{ merge_method: 'rebase_merge', squash_option: 'always' }, {}, ['squash'], 'squash'],
    [{ merge_method: 'ff', squash_option: 'default_on' }, {}, ['squash', 'rebase'], 'squash'],
    [
      { merge_method: 'ff', squash_option: 'default_off' },
      { squash: false },
      ['squash', 'rebase'],
      'rebase',
    ],
    [{ squash_option: 'default_off' }, { squash: true }, ['squash', 'merge'], 'squash'],
  ])('offers the methods of %j', async (project, mr, methods, defaultMethod) => {
    const { git, url } = gitlab(...COM, {
      project,
      mr: { ...(project.squash_option === 'default_on' ? { squash: true } : {}), ...mr },
    })
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({
      methods,
      defaultMethod,
      blocker: null,
    })
  })

  it.each([
    ['not_approved', {}, {}, 'reviewRequired'],
    ['discussions_not_resolved', {}, {}, 'discussions'],
    ['need_rebase', {}, {}, 'behind'],
    ['conflict', {}, {}, 'conflicts'],
    ['checking', {}, {}, 'unknown'],
    ['mergeable', { user: { can_merge: false } }, {}, 'permission'],
    ['mergeable', {}, { merge_trains_enabled: true }, 'queue'],
    ['ci_must_pass', { head_pipeline: { status: 'failed' } }, {}, 'checksFailed'],
  ])('names %s and does not merge past it', async (status, change, project, blocker) => {
    const { git, url, merges, merge } = gitlab(...COM, {
      mr: { detailed_merge_status: status, ...change },
      project,
    })
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({ blocker })
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'blocked', blocker } })
    expect(merges).toEqual([])
  })

  it.each([
    ['on the merge train', result(0, JSON.stringify({ id: 1, status: 'fresh' })), 'queued'],
    ['that left the merge train', result(0, JSON.stringify({ id: 1, status: 'merged' })), 'queue'],
    ['whose merge train cannot be read', http(403, '403 Forbidden'), 'queue'],
  ])('does not merge one %s', async (_name, train, blocker) => {
    const { git, url, merges, merge } = gitlab(...COM, {
      project: { merge_trains_enabled: true },
      train,
    })
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({ blocker })
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'blocked', blocker } })
    expect(merges).toEqual([])
  })

  it('does not merge a head other than the one the user saw', async () => {
    const { git, mr, merges, answer, merge } = gitlab(...COM)
    answer.merge = () => http(409, 'SHA does not match HEAD of source branch: b')
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'stale' } })
    expect(merges).toHaveLength(1)
    await git.currentPullRequest(ROOT)
    mr.sha = PUSHED
    await expect(merge()).rejects.toMatchObject({ data: { reason: 'stale' } })
    expect(merges).toHaveLength(1)
  })

  it('reads the state after a lost answer', async () => {
    const { mr, merges, answer, merge } = gitlab(...COM)
    answer.merge = () => {
      mr.state = 'merged'
      return lost
    }
    expect(await merge()).toMatchObject({ state: 'merged' })
    expect(merges).toHaveLength(1)
  })
})

// The branch's remote is one project and its merge request belongs to another, which each hold a
// number 5. Every project answers for itself, as GitLab does.
function twoProjects(
  options: { remote?: string; web?: string; own?: string; other?: string; trains?: boolean } = {},
) {
  const own = options.own ?? 'upstream/app'
  const other = options.other ?? 'fork/app'
  const web = options.web ?? 'https://gitlab.acme.test'
  const request = (project: string, title: string) => ({
    iid: 5,
    title,
    state: 'opened',
    web_url: `${web}/${project}/-/merge_requests/5`,
    references: { full: `${project}!5` },
    source_branch: 'work',
    target_branch: 'main',
    sha: HEAD,
    detailed_merge_status: 'mergeable',
    head_pipeline: { status: 'success' },
    user: { can_merge: true },
  })
  const requests: Record<string, Record<string, unknown>> = {
    [own]: request(own, 'Mine'),
    [other]: request(other, 'Not mine'),
  }
  const calls: string[] = []
  const putArgs: (readonly string[])[] = []
  const hooks = { beforeMerge: (): void => {} }
  const git = service(options.remote ?? `https://gitlab.acme.test/${other}.git`, (file, args) => {
    if (args[0] === '--version') return result(0, `${file} version 1.141.0\n`)
    if (file !== 'glab') return result(1, '', 'not signed in')
    if (args[0] === 'mr') {
      return result(0, JSON.stringify(args[1] === 'list' ? [requests[own]] : requests[own]))
    }
    if (args[0] !== 'api') return result(1, '', 'unexpected')
    const put = args.includes('PUT')
    const path = args.find((arg) => arg.startsWith('projects/'))!
    calls.push(`${put ? 'PUT' : 'GET'} ${path}`)
    const [, id = '', rest = ''] = /^projects\/([^/]+)(.*)$/.exec(path) ?? []
    const mr = requests[decodeURIComponent(id)]
    if (!mr) return http(404, '404 Project Not Found')
    if (put) {
      putArgs.push(args)
      hooks.beforeMerge()
      if (!args.includes(`sha=${String(mr.sha)}`)) {
        return http(409, 'SHA does not match HEAD of source branch')
      }
      mr.state = 'merged'
      return result(0, JSON.stringify(mr))
    }
    if (rest.startsWith('/merge_trains/')) return http(404, '404 Not found')
    if (rest.startsWith('/merge_requests/')) return result(0, JSON.stringify(mr))
    return result(
      0,
      JSON.stringify({
        default_branch: 'main',
        merge_method: 'merge',
        merge_trains_enabled: options.trains,
      }),
    )
  })
  const url = String(requests[own]!.web_url)
  const merge = (deleteBranch?: boolean) =>
    git.mergePullRequest(ROOT, {
      url,
      headOid: HEAD,
      base: 'main',
      method: 'merge',
      ...(deleteBranch !== undefined ? { deleteBranch } : {}),
    })
  return { git, url, requests, own, other, calls, putArgs, hooks, merge }
}

describe('merging a merge request of another project than the remote', () => {
  it.each([
    ['a fork', {}],
    ['nested subgroups', { own: 'upstream/team/core/app', other: 'fork/team/app' }],
    [
      'a server on its own port',
      {
        remote: 'https://gitlab.acme.test:8443/fork/app.git',
        web: 'https://gitlab.acme.test:8443',
      },
    ],
    [
      'a server below a path',
      { remote: 'git@gitlab.acme.test:fork/app.git', web: 'https://gitlab.acme.test/git' },
    ],
  ])('asks and merges only its own project: %s', async (_name, options) => {
    const { git, url, requests, own, other, calls, merge } = twoProjects(options)
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({ url, blocker: null })
    expect(await merge()).toMatchObject({ url, title: 'Mine', state: 'merged' })
    const project = `projects/${encodeURIComponent(own)}`
    expect(new Set(calls)).toEqual(
      new Set([
        `GET ${project}`,
        `GET ${project}/merge_requests/5`,
        `PUT ${project}/merge_requests/5/merge`,
      ]),
    )
    expect(requests[other]!.state).toBe('opened')
  })

  it('merges below a path also where the remote is the same project', async () => {
    const { calls, merge } = twoProjects({
      remote: 'git@gitlab.acme.test:upstream/app.git',
      web: 'https://gitlab.acme.test/git',
    })
    expect(await merge()).toMatchObject({ state: 'merged' })
    expect(calls.at(-1)).toBe('PUT projects/upstream%2Fapp/merge_requests/5/merge')
  })

  it('looks for the merge train in its own project', async () => {
    const { git, url, calls } = twoProjects({ trains: true })
    expect(await git.mergeOptions(ROOT, url)).toMatchObject({ blocker: 'queue' })
    expect(calls).toContain('GET projects/upstream%2Fapp/merge_trains/merge_requests/5')
  })

  it.each([
    ['project', { web_url: 'https://gitlab.acme.test/fork/app/-/merge_requests/5' }, 'fork/app!5'],
    ['server', { web_url: 'https://gitlab.acme.test:81/upstream/app/-/merge_requests/5' }, ':81/'],
    ['number', { iid: 6 }, 'upstream/app!6'],
  ])('refuses when the answer is of another %s, and says so', async (_name, change, found) => {
    const { git, url, requests, own, calls, merge } = twoProjects()
    await git.currentPullRequest(ROOT)
    Object.assign(requests[own]!, change)
    const refusal = {
      code: 'conflict',
      message: expect.stringContaining(found) as string,
      data: { reason: 'stale' },
    }
    await expect(git.mergeOptions(ROOT, url)).rejects.toMatchObject(refusal)
    await expect(merge()).rejects.toMatchObject(refusal)
    expect(calls.filter((call) => call.startsWith('PUT'))).toEqual([])
    expect(await git.currentPullRequest(ROOT)).toMatchObject({ url, number: 5 })
  })

  it('refuses commits pushed before and after the last check, and says so', async () => {
    const { git, requests, own, calls, hooks, merge } = twoProjects()
    await git.currentPullRequest(ROOT)
    const refusal = {
      message: expect.stringContaining('New commits') as string,
      data: { reason: 'stale' },
    }
    hooks.beforeMerge = () => {
      requests[own]!.sha = PUSHED
    }
    await expect(merge()).rejects.toMatchObject(refusal)
    expect(calls.filter((call) => call.startsWith('PUT'))).toHaveLength(1)
    await expect(merge()).rejects.toMatchObject(refusal)
    expect(calls.filter((call) => call.startsWith('PUT'))).toHaveLength(1)
    expect(requests[own]!.state).toBe('opened')
  })
})

describe('deleting the branch after merging', () => {
  it('deletes only this PR head branch on GitHub when deleteBranch is true, tolerating 422', async () => {
    const { deletes, answer, merge } = github({ headBranch: 'feat/refund' })
    answer.deleteRef = () => http(422, 'Reference does not exist')
    expect(await merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(deletes).toEqual([
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'DELETE',
        'repos/me/app/git/refs/heads/feat/refund',
      ],
    ])
  })

  it('deletes on GitHub after a lost response only once re-check confirms the PR merged', async () => {
    const { pr, deletes, answer, merge } = github({ headBranch: 'feat/timeout' })
    answer.merge = () => {
      pr.state = 'MERGED'
      return lost
    }
    expect(await merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(deletes).toEqual([
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'DELETE',
        'repos/me/app/git/refs/heads/feat/timeout',
      ],
    ])
  })

  it('never deletes the GitHub head branch when the merge fails, is blocked, or is unconfirmed', async () => {
    const rejected = github({ headBranch: 'feat/rejected' })
    rejected.answer.merge = () => http(405, 'Repository rule violations found')
    await expect(rejected.merge({ deleteBranch: true })).rejects.toMatchObject({
      data: { reason: 'rejected' },
    })
    expect(rejected.deletes).toEqual([])

    const unconfirmed = github({ headBranch: 'feat/unconfirmed' })
    unconfirmed.answer.merge = () => lost
    await expect(unconfirmed.merge({ deleteBranch: true })).rejects.toMatchObject({
      data: { reason: 'unconfirmed' },
    })
    expect(unconfirmed.deletes).toEqual([])

    const blocked = github({ headBranch: 'feat/blocked', status: 'DIRTY' })
    await expect(blocked.merge({ deleteBranch: true })).rejects.toMatchObject({
      data: { reason: 'blocked', blocker: 'conflicts' },
    })
    expect(blocked.deletes).toEqual([])
  })

  it('never deletes default, protected, ruleset-protected, base, fork, or unknown-default branches on GitHub', async () => {
    const defaultHead = github({ headBranch: 'main', base: 'release', defaultBranch: 'main' })
    expect(await defaultHead.merge({ base: 'release', deleteBranch: true })).toMatchObject({
      state: 'merged',
    })
    expect(defaultHead.deletes).toEqual([])

    const protectedHead = github({ headBranch: 'release/1.0', headProtected: true })
    expect(await protectedHead.merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(protectedHead.deletes).toEqual([])

    const rulesetHead = github({
      headBranch: 'release/2.0',
      headRules: [{ type: 'DELETION' }],
    })
    expect(await rulesetHead.merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(rulesetHead.deletes).toEqual([])

    const unknownDefault = github({ headBranch: 'feat/unknown-default', defaultBranch: null })
    expect(await unknownDefault.merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(unknownDefault.deletes).toEqual([])

    const fork = github({ crossRepository: true })
    expect(await fork.merge({ deleteBranch: true })).toMatchObject({ state: 'merged' })
    expect(fork.deletes).toEqual([])

    const keep = github()
    expect(await keep.merge({ deleteBranch: false })).toMatchObject({ state: 'merged' })
    expect(keep.deletes).toEqual([])
  })

  it('passes should_remove_source_branch=true on GitLab only for unprotected non-default own branches', async () => {
    const del = gitlab('git@gitlab.com:acme/sub/app.git', 'https://gitlab.com')
    expect(await del.merge('squash', true)).toMatchObject({ state: 'merged' })
    expect(del.merges[0]).toContain('should_remove_source_branch=true')

    const keep = gitlab('git@gitlab.com:acme/sub/app.git', 'https://gitlab.com')
    expect(await keep.merge('merge', false)).toMatchObject({ state: 'merged' })
    expect(keep.merges[0]).toContain('should_remove_source_branch=false')

    const defaultHead = gitlab('git@gitlab.com:acme/sub/app.git', 'https://gitlab.com', {
      mr: { source_branch: 'work', target_branch: 'release' },
      project: { default_branch: 'work' },
    })
    expect(await defaultHead.merge('merge', true, 'release')).toMatchObject({ state: 'merged' })
    expect(defaultHead.merges[0]).toContain('should_remove_source_branch=false')

    const protectedHead = gitlab('git@gitlab.com:acme/sub/app.git', 'https://gitlab.com', {
      sourceBranch: { protected: true, default: false },
    })
    expect(await protectedHead.merge('merge', true)).toMatchObject({ state: 'merged' })
    expect(protectedHead.merges[0]).toContain('should_remove_source_branch=false')

    const unverifiableHead = gitlab('git@gitlab.com:acme/sub/app.git', 'https://gitlab.com', {
      sourceBranch: http(500, 'Internal Server Error'),
    })
    expect(await unverifiableHead.merge('merge', true)).toMatchObject({ state: 'merged' })
    expect(unverifiableHead.merges[0]).toContain('should_remove_source_branch=false')

    const forkHead = twoProjects()
    expect(await forkHead.merge(true)).toMatchObject({ state: 'merged' })
    expect(forkHead.calls.some((call) => call.includes('/repository/branches/'))).toBe(false)
    expect(forkHead.putArgs[0]).toContain('should_remove_source_branch=false')
  })
})
