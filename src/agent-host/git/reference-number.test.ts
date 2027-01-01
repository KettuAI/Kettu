import { describe, expect, it, vi } from 'vitest'
import type { GitTools } from '@shared/git'
import type { Exec, ExecResult } from './exec'
import { exactReferenceArgs, findReferenceNumber } from './reference-number'
import { createReferenceStore } from './reference-store'

function ok(stdout: unknown): ExecResult {
  return { code: 0, stdout: JSON.stringify(stdout), stderr: '', failure: null, message: '' }
}

function exit(stderr: string, stdout: unknown = ''): ExecResult {
  const body = typeof stdout === 'string' ? stdout : JSON.stringify(stdout)
  return { code: 1, stdout: body, stderr, failure: null, message: stderr }
}

const TIMEOUT: ExecResult = {
  code: null,
  stdout: '',
  stderr: '',
  failure: 'timeout',
  message: 'timed out',
}

function node(owner: string, repo: string, number: number, kind: 'issues' | 'pull' = 'issues') {
  return {
    __typename: kind === 'pull' ? 'PullRequest' : 'Issue',
    number,
    title: `Title of ${number}`,
    url: `https://github.com/${owner}/${repo}/${kind}/${number}`,
    state: 'OPEN',
    updatedAt: '2026-12-01T00:00:00Z',
  }
}

const found = (owner: string, repo: string, number: number, kind?: 'issues' | 'pull') =>
  ok({ data: { repository: { issueOrPullRequest: node(owner, repo, number, kind) } } })

const MISSING_NUMBER = exit(
  'GraphQL: Could not resolve to an issue or pull request with the number of 14841.',
  {
    data: { repository: { issueOrPullRequest: null } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest'] }],
  },
)

const MISSING_REPO = exit("GraphQL: Could not resolve to a Repository with the name 'a/b'.", {
  data: { repository: null },
  errors: [{ type: 'NOT_FOUND', path: ['repository'] }],
})

const run = (result: ExecResult, owner = 'KettuAI', repo = 'Kettu', number = '14841') =>
  findReferenceNumber(
    vi.fn<Exec>(async () => result),
    owner,
    repo,
    number,
    '/home',
  )

describe('exact reference numbers', () => {
  it('asks for one number as an integer of a fixed github.com repository, and nothing else', () => {
    const args = exactReferenceArgs('KettuAI', 'Kettu', '14841')
    expect(args.slice(0, 4)).toEqual(['api', 'graphql', '--hostname', 'github.com'])
    expect(args).toContain('number=14841')
    expect(args[args.indexOf('number=14841') - 1]).toBe('-F')
    expect(args.join(' ')).not.toContain('search(')
    expect(() => exactReferenceArgs('KettuAI', 'Kettu', '0')).toThrow()
    expect(() => exactReferenceArgs('KettuAI', 'Kettu', '2147483648')).toThrow()
    expect(() => exactReferenceArgs('KettuAI', 'Kettu', '12 in:title')).toThrow()
    expect(() => exactReferenceArgs('Kettu AI', 'Kettu', '1')).toThrow()
  })

  it('names the repository as GitHub spells it, but never as another one', async () => {
    const spelled = (name: string, number: unknown) =>
      ok({ data: { repository: { nameWithOwner: name, issueOrPullRequest: number } } })
    const hit = await run(
      spelled('KettuAI/Kettu', node('KettuAI', 'Kettu', 14841)),
      'kettuai',
      'kettu',
    )
    expect(hit).toMatchObject({
      kind: 'ok',
      repository: { owner: 'KettuAI', repo: 'Kettu' },
      items: [{ owner: 'KettuAI', repo: 'Kettu', number: 14841 }],
    })
    expect(await run(spelled('KettuAI/Kettu', null), 'kettuai', 'kettu')).toEqual({
      kind: 'ok',
      items: [],
      repository: { owner: 'KettuAI', repo: 'Kettu' },
    })
    // A renamed repository answers with its new name, which is not the one asked for.
    expect(await run(spelled('KettuAI/Renamed', null), 'kettuai', 'kettu')).toEqual({
      kind: 'ok',
      items: [],
    })
  })

  it('finds a number in the upstream repository that a fork does not have', async () => {
    expect(await run(MISSING_NUMBER, 'SHLE1', 'Kettu')).toEqual({ kind: 'ok', items: [] })
    const upstream = await run(found('KettuAI', 'Kettu', 14841))
    expect(upstream).toMatchObject({
      kind: 'ok',
      items: [{ kind: 'issue', owner: 'KettuAI', repo: 'Kettu', number: 14841 }],
    })
  })

  it('keeps one number of two repositories apart, and drops what names another repository', async () => {
    const mine = await run(found('SHLE1', 'Kettu', 3439, 'pull'), 'SHLE1', 'Kettu', '3439')
    const theirs = await run(found('KettuAI', 'Kettu', 3439), 'KettuAI', 'Kettu', '3439')
    expect(mine).toMatchObject({ kind: 'ok', items: [{ kind: 'pull', owner: 'SHLE1' }] })
    expect(theirs).toMatchObject({ kind: 'ok', items: [{ kind: 'issue', owner: 'KettuAI' }] })
    // An answer about another repository or number is unreadable, never an absence.
    expect(await run(found('Other', 'Kettu', 14841))).toMatchObject({ reason: 'failed' })
    expect(await run(found('KettuAI', 'Kettu', 1))).toMatchObject({ reason: 'failed' })
  })

  it('tells a missing or hidden repository, a refusal and a limit apart from a missing number', async () => {
    expect(await run(MISSING_REPO)).toMatchObject({ kind: 'unavailable', reason: 'repo-not-found' })
    expect(
      await run(exit('GraphQL: Resource not accessible', { errors: [{ type: 'FORBIDDEN' }] })),
    ).toMatchObject({ reason: 'forbidden' })
    expect(
      await run(exit('HTTP 403: Must have admin rights (https://api.github.com/graphql)')),
    ).toMatchObject({
      reason: 'forbidden',
    })
    expect(await run(exit('HTTP 404: Not Found (https://api.github.com/graphql)'))).toMatchObject({
      reason: 'repo-not-found',
    })
    expect(
      await run(exit('GraphQL: API rate limit exceeded', { errors: [{ type: 'RATE_LIMITED' }] })),
    ).toMatchObject({ reason: 'rate-limited' })
    expect(await run(exit('HTTP 403: API rate limit exceeded for user ID 1.'))).toMatchObject({
      reason: 'rate-limited',
    })
    expect(await run(exit('HTTP 401: Bad credentials'))).toMatchObject({ reason: 'gh-signed-out' })
  })

  it('reports a timeout, a lost network and unreadable output as failures to retry', async () => {
    expect(await run(TIMEOUT)).toMatchObject({ reason: 'timeout' })
    expect(
      await run(
        exit('error connecting to api.github.com: dial tcp: lookup api.github.com: no such host'),
      ),
    ).toMatchObject({ reason: 'network' })
    expect(await run(ok({ data: { repository: {} } }))).toMatchObject({ reason: 'failed' })
    expect(
      await run({ code: 0, stdout: '{oops', stderr: '', failure: null, message: '' }),
    ).toMatchObject({ reason: 'failed' })
  })
})

const TOOLS: GitTools = {
  git: { found: true, version: '2.50.0' },
  gh: { state: 'ready', version: '2.80.0', account: 'someone' },
}

function store(exec: Exec) {
  return createReferenceStore({
    exec,
    now: () => 1_000,
    isDisposed: () => false,
    isResting: () => false,
    isUnseen: () => false,
    track: (promise) => promise,
    getTools: async () => TOOLS,
    currentTools: () => TOOLS,
    markGhMissing: () => {},
    markGhSignedOut: () => {},
    invalidateTransientTools: () => {},
    emitReferenceChanged: () => {},
    syncWatchedPullRequestStates: () => {},
    knownProjectPullRequests: () => [],
  })
}

describe('the exact lookup through the reference store', () => {
  it('caches apart from a search, and a retry skips a cached failure', async () => {
    const answers = [TIMEOUT, found('KettuAI', 'Kettu', 14841)]
    const exec = vi.fn<Exec>(async () => answers.shift() ?? ok({ data: {} }))
    const references = store(exec)
    const exact = { exact: true }
    expect(await references.searchReferences('KettuAI', 'Kettu', '14841', exact)).toMatchObject({
      reason: 'timeout',
    })
    // Within the failure cache's time the same question is not asked again...
    expect(await references.searchReferences('KettuAI', 'Kettu', '14841', exact)).toMatchObject({
      reason: 'timeout',
    })
    expect(exec).toHaveBeenCalledTimes(1)
    // ...but a retry is, and its answer replaces the failure.
    expect(
      await references.searchReferences('KettuAI', 'Kettu', '14841', { ...exact, fresh: true }),
    ).toMatchObject({ kind: 'ok', items: [{ number: 14841 }] })
    expect(await references.searchReferences('KettuAI', 'Kettu', '14841', exact)).toMatchObject({
      kind: 'ok',
    })
    expect(exec).toHaveBeenCalledTimes(2)
    // A search of the same text is its own question.
    await references.searchReferences('KettuAI', 'Kettu', '14841')
    expect(exec).toHaveBeenCalledTimes(3)
    expect(exec.mock.calls[2]![1].join(' ')).toContain('search(')
  })

  it('forgets exact answers when the account changes, and refuses a query that is no number', async () => {
    const exec = vi.fn<Exec>(async () => MISSING_NUMBER)
    const references = store(exec)
    await references.searchReferences('SHLE1', 'Kettu', '14841', { exact: true })
    references.clearGhUnavailableCaches()
    await references.searchReferences('SHLE1', 'Kettu', '14841', { exact: true })
    expect(exec).toHaveBeenCalledTimes(2)
    await expect(
      references.searchReferences('SHLE1', 'Kettu', 'fix', { exact: true }),
    ).rejects.toThrow()
  })
})
