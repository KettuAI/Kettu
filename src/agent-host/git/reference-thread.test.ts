import { describe, expect, it, vi } from 'vitest'
import type { GitTools } from '@shared/git'
import type { Exec, ExecOptions, ExecResult } from './exec'
import {
  commentArgs,
  commentInput,
  createReferenceThreads,
  mapThread,
  mapThreadPage,
  threadArgs,
  threadKey,
  threadPageArgs,
  threadTargetOf,
  type ThreadTarget,
} from './reference-thread'

const ISSUE = 'https://github.com/KettuAI/Kettu/issues/11771'
const PULL = 'https://github.com/KettuAI/Kettu/pull/11772'

const READY: GitTools = {
  git: { found: true, version: '2.50.0' },
  gh: { state: 'ready', version: '2.80.0', account: 'me' },
}

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function exited(stderr: string, stdout = ''): ExecResult {
  return { code: 1, stdout, stderr, failure: null, message: stderr }
}

function target(url: string): ThreadTarget {
  const value = threadTargetOf(url)
  if (!value) throw new Error(`not a target: ${url}`)
  return value
}

function comment(id: string, at: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    body: `comment ${id}`,
    createdAt: at,
    updatedAt: at,
    url: `${ISSUE}#issuecomment-${id}`,
    isMinimized: false,
    author: { __typename: 'User', login: 'alice', avatarUrl: null, name: 'Alice' },
    ...extra,
  }
}

function threadJson(item: Record<string, unknown>, errors?: unknown[]): unknown {
  return {
    data: { repository: { issueOrPullRequest: item } },
    ...(errors ? { errors } : {}),
  }
}

function issueItem(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    __typename: 'Issue',
    url: ISSUE,
    title: 'Open issues beside the session',
    body: 'The body',
    issueState: 'OPEN',
    stateReason: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-02T00:00:00Z',
    locked: false,
    author: {
      __typename: 'User',
      login: 'bob',
      avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
      name: 'Bob',
    },
    labels: { nodes: [{ name: 'feature', color: 'a2eeef' }] },
    comments: {
      totalCount: 1,
      pageInfo: { hasPreviousPage: false, startCursor: null },
      nodes: [comment('IC_1', '2026-12-01T01:00:00Z')],
    },
    ...extra,
  }
}

const TOKEN_ARGS = ['auth', 'token', '--hostname', 'github.com', '--no-refresh', '--user', 'me']

// `exec` sees every command but the one printing an account's token, which `tokens` answers.
function deps(exec: Exec, now = () => 1_000, token: ExecResult = ok('gho_mine\n')) {
  const tokens = vi.fn<Exec>(async () => token)
  const run: Exec = (file, args, options) =>
    args[0] === 'auth' && args[1] === 'token'
      ? tokens(file, args, options)
      : exec(file, args, options)
  return {
    exec: run,
    tokens,
    now,
    getTools: async () => READY,
    markGhMissing: vi.fn(),
    markGhSignedOut: vi.fn(),
    confirmTools: vi.fn<(own?: boolean) => Promise<{ tools: GitTools; confirmed: boolean }>>(
      async () => ({ tools: READY, confirmed: true }),
    ),
    toolsConfirmed: vi.fn(() => true),
    envTokens: vi.fn((): string[] => []),
    logsChildren: vi.fn(() => false),
    onCommented: vi.fn(),
  }
}

describe('threadTargetOf', () => {
  it('takes only an issue or pull request address and writes it one way', () => {
    expect(threadTargetOf('https://github.com/KettuAI/Kettu/issues/1')).toEqual({
      kind: 'issue',
      owner: 'KettuAI',
      repo: 'Kettu',
      number: 1,
      url: 'https://github.com/KettuAI/Kettu/issues/1',
    })
    expect(threadTargetOf('https://github.com/KettuAI/Kettu/stacks/1')).toBeNull()
    expect(threadTargetOf('https://github.com/KettuAI/Kettu/pull/1/files')).toBeNull()
    expect(threadTargetOf('https://github.com/KettuAI/Kettu/issues/2147483648')).toBeNull()
    expect(threadTargetOf('https://evil.example/KettuAI/Kettu/issues/1')).toBeNull()
    expect(threadKey(target('https://github.com/KettuAI/Kettu/issues/1'))).toBe(
      threadKey(target('https://github.com/kettuai/kettu/issues/1')),
    )
  })
})

describe('gh arguments', () => {
  it('passes the address as variables and never as part of the query', () => {
    const args = threadArgs(target(ISSUE))
    expect(args.slice(0, 4)).toEqual(['api', 'graphql', '--hostname', 'github.com'])
    expect(args).toContain('owner=KettuAI')
    expect(args).toContain('repo=Kettu')
    expect(args[args.indexOf('number=11771') - 1]).toBe('-F')
    const query = args.find((arg) => arg.startsWith('query='))!
    expect(query).not.toContain('KettuAI')
    expect(threadPageArgs(target(PULL), 'Y3Vyc29yOjE=').slice(-2)).toEqual([
      '-f',
      'before=Y3Vyc29yOjE=',
    ])
  })

  it('refuses a cursor or a target that could change the command', () => {
    expect(() => threadPageArgs(target(PULL), '--jq=.')).toThrow()
    expect(() => threadPageArgs(target(PULL), 'a b')).toThrow()
    const forged = { ...target(PULL), owner: '--repo' }
    expect(() => threadArgs(forged)).toThrow()
    expect(() => commentArgs(forged)).toThrow()
    expect(() => commentArgs({ ...target(PULL), repo: '../x' })).toThrow()
    expect(() => commentArgs({ ...target(PULL), number: 2 ** 31 })).toThrow()
  })

  it('posts a comment to the issue of its number with the body on stdin only', () => {
    const body = '--body-file=/etc/passwd $(rm -rf ~) `x`'
    const args = commentArgs(target(PULL))
    expect(args).toEqual([
      'api',
      '--hostname',
      'github.com',
      '--method',
      'POST',
      'repos/KettuAI/Kettu/issues/11772/comments',
      '--input',
      '-',
    ])
    expect(args.join(' ')).not.toContain('passwd')
    expect(JSON.parse(commentInput(body))).toEqual({ body })
  })
})

describe('mapThread', () => {
  it('maps an issue and keeps only safe avatars and github.com addresses', () => {
    const raw = threadJson(
      issueItem({
        comments: {
          totalCount: 3,
          pageInfo: { hasPreviousPage: true, startCursor: 'Y3Vyc29yOjI=' },
          nodes: [
            comment('IC_2', '2026-12-01T02:00:00Z', {
              url: 'https://evil.example/x',
              author: {
                __typename: 'User',
                login: 'mallory',
                avatarUrl: 'https://evil.example/a.png',
                name: null,
              },
            }),
            comment('IC_3', '2026-12-01T03:00:00Z', { isMinimized: true }),
          ],
        },
      }),
    )
    const thread = mapThread(raw, target(ISSUE))
    expect(thread).toMatchObject({
      url: ISSUE,
      kind: 'issue',
      issueState: 'open',
      title: 'Open issues beside the session',
      locked: false,
      commentCount: 3,
      olderCursor: 'Y3Vyc29yOjI=',
      labels: [{ name: 'feature', color: 'a2eeef' }],
    })
    expect(thread.author?.avatarUrl).toBe('https://avatars.githubusercontent.com/u/1?v=4')
    expect(thread.items[0]).toMatchObject({ id: 'IC_2', url: null })
    expect(thread.items[0]!.author).toEqual({ login: 'mallory', name: null, bot: false })
    expect(thread.items[1]).toMatchObject({ id: 'IC_3', minimized: true })
  })

  it('merges a pull request\u2019s reviews into its comments by time', () => {
    const raw = threadJson(
      issueItem({
        __typename: 'PullRequest',
        url: PULL,
        pullState: 'OPEN',
        isDraft: true,
        reviews: {
          nodes: [
            {
              id: 'PRR_1',
              state: 'APPROVED',
              body: '',
              submittedAt: '2026-12-01T00:30:00Z',
              url: `${PULL}#pullrequestreview-1`,
              author: { __typename: 'User', login: 'carol' },
            },
            {
              id: 'PRR_2',
              state: 'COMMENTED',
              body: '  ',
              submittedAt: '2026-12-01T00:40:00Z',
              url: null,
              author: null,
              comments: { totalCount: 3 },
            },
            {
              id: 'PRR_3',
              state: 'PENDING',
              body: 'draft',
              submittedAt: '2026-12-01T00:50:00Z',
            },
          ],
        },
      }),
    )
    const thread = mapThread(raw, target(PULL))
    expect(thread.pullState).toBe('draft')
    // A review left only as comments on lines is still part of the conversation.
    expect(thread.items.map((item) => item.id)).toEqual(['PRR_1', 'PRR_2', 'IC_1'])
    expect(thread.items[0]).toMatchObject({ kind: 'review', reviewState: 'approved' })
    expect(thread.items[0]).not.toHaveProperty('lineComments')
    expect(thread.items[1]).toMatchObject({ reviewState: 'commented', lineComments: 3 })
  })

  it('follows an issue number that is a pull request, but never to another place', () => {
    const asPull = threadJson(
      issueItem({ __typename: 'PullRequest', url: PULL.replace('11772', '11771') }),
    )
    expect(mapThread(asPull, target(ISSUE))).toMatchObject({
      kind: 'pull',
      url: 'https://github.com/KettuAI/Kettu/pull/11771',
    })
    const elsewhere = threadJson(issueItem({ url: 'https://github.com/other/repo/issues/11771' }))
    expect(mapThread(elsewhere, target(ISSUE)).url).toBe(ISSUE)
  })

  it('refuses an issue for a pull request address, a partial answer and no answer', () => {
    expect(() => mapThread(threadJson(issueItem()), target(PULL))).toThrow()
    const partial = threadJson(issueItem(), [{ message: 'Something went wrong' }])
    expect(() => mapThread(partial, target(ISSUE))).toThrow(
      expect.objectContaining({ data: { reason: 'unreadable' } }),
    )
    expect(() => mapThread({ data: { repository: null } }, target(ISSUE))).toThrow()
    expect(() => mapThreadPage({ errors: [{ message: 'x' }] })).toThrow()
  })

  it('drops a cursor GitHub never could have written', () => {
    const raw = threadJson(
      issueItem({
        comments: {
          totalCount: 9,
          pageInfo: { hasPreviousPage: true, startCursor: '--jq .' },
          nodes: [],
        },
      }),
    )
    expect(mapThread(raw, target(ISSUE)).olderCursor).toBeNull()
  })
})

describe('createReferenceThreads', () => {
  it('reads once within the cache and again when asked fresh', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify(threadJson(issueItem()))))
    const threads = createReferenceThreads(deps(exec))
    await threads.thread(ISSUE)
    await threads.thread('https://github.com/kettuai/kettu/issues/11771')
    expect(exec).toHaveBeenCalledTimes(1)
    await threads.thread(ISSUE, true)
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('never shows a cached issue at a pull request address of its number', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify(threadJson(issueItem()))))
    const threads = createReferenceThreads(deps(exec))
    await threads.thread(ISSUE)
    await expect(threads.thread(ISSUE.replace('/issues/', '/pull/'))).rejects.toMatchObject({
      data: { reason: 'unreadable' },
    })
  })

  it('forgets the old address of a transferred issue once it is commented on', async () => {
    const moved = 'https://github.com/KettuAI/Other/issues/3'
    const exec = vi.fn<Exec>(async (_file, args) => {
      if (args.includes('POST')) return ok(JSON.stringify({ node_id: 'IC_9', body: 'x' }))
      if (args.some((arg) => arg.endsWith('/issues/11771'))) return ok(`${moved}\n`)
      if (args.includes('repo=Kettu')) {
        return ok(JSON.stringify({ data: { repository: { issueOrPullRequest: null } } }))
      }
      return ok(JSON.stringify(threadJson(issueItem({ url: moved }))))
    })
    const threads = createReferenceThreads(deps(exec))
    await expect(threads.thread(ISSUE)).resolves.toMatchObject({ url: moved })
    const reads = exec.mock.calls.length
    await threads.thread(ISSUE)
    expect(exec.mock.calls.length).toBe(reads)
    await threads.comment(moved, 'x', 'me')
    await threads.thread(ISSUE)
    expect(exec.mock.calls.length).toBeGreaterThan(reads + 1)
  })

  it('posts once, with the body on stdin, and says so', async () => {
    const posted = {
      node_id: 'IC_9',
      body: 'Thanks',
      created_at: '2026-12-03T00:00:00Z',
      url: 'https://api.github.com/repos/KettuAI/Kettu/issues/comments/9',
      html_url: `${ISSUE}#issuecomment-9`,
      user: { login: 'me', type: 'User' },
    }
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify(posted)))
    const d = deps(exec)
    const threads = createReferenceThreads(d)
    await expect(threads.comment(ISSUE, 'Thanks', 'me')).resolves.toMatchObject({
      kind: 'comment',
      id: 'IC_9',
      body: 'Thanks',
      url: `${ISSUE}#issuecomment-9`,
    })
    expect(exec).toHaveBeenCalledTimes(1)
    const options = exec.mock.calls[0]![2] as ExecOptions
    expect(options.stdin).toBe(JSON.stringify({ body: 'Thanks' }))
    expect(exec.mock.calls[0]![1]).not.toContain('Thanks')
    expect(d.onCommented).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'a timeout',
      { code: null, stdout: '', stderr: '', failure: 'timeout', message: 't', durationMs: 30_000 },
    ],
    [
      'a killed gh',
      { code: null, stdout: '', stderr: '', failure: 'killed', message: 'k', durationMs: 10 },
    ],
    ['a dropped connection', exited('Post "https://api.github.com/x": connection reset by peer')],
    ['an echo that cannot be read', ok('not json')],
  ] as const)('never retries %s and calls it unconfirmed', async (_name, result) => {
    const exec = vi.fn<Exec>(async () => result as ExecResult)
    const threads = createReferenceThreads(deps(exec))
    await expect(threads.comment(ISSUE, 'Thanks', 'me')).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'unconfirmed' },
    })
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('calls a comment that never left the queue refused, and keeps the wait short', async () => {
    const exec = vi.fn<Exec>(async () => ({
      code: null,
      stdout: '',
      stderr: '',
      failure: 'timeout',
      message: 'timed out after 30000 ms',
    }))
    const d = deps(exec)
    await expect(createReferenceThreads(d).comment(ISSUE, 'Thanks', 'me')).rejects.toMatchObject({
      code: 'git_error',
      data: { reason: 'refused' },
    })
    const token = d.tokens.mock.calls[0]![2] as ExecOptions
    const options = exec.mock.calls[0]![2] as ExecOptions
    // With the token read ahead of it, within the comment's 90 s, itself inside the window's 120 s
    // request timeout, so the window hears how it ended.
    const budget = (each: ExecOptions) => each.timeoutMs + (each.queueTimeoutMs ?? Infinity)
    expect(budget(token) + budget(options)).toBeLessThanOrEqual(90_000)
  })

  it('looks for gh again when the user retries after installing it', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify(threadJson(issueItem()))))
    const missing: GitTools = {
      ...READY,
      gh: { state: 'not-installed', version: null, account: null },
    }
    const d = { ...deps(exec), getTools: async () => missing }
    const threads = createReferenceThreads(d)
    await expect(threads.thread(ISSUE)).rejects.toMatchObject({ data: { reason: 'gh-missing' } })
    expect(d.confirmTools).not.toHaveBeenCalled()
    await expect(threads.thread(ISSUE, true)).resolves.toMatchObject({ url: ISSUE })
    expect(d.confirmTools).toHaveBeenCalledOnce()
  })

  it('says why GitHub refused, without the token gh printed', async () => {
    const exec = vi.fn<Exec>(async () =>
      exited(
        'gh: Unable to create comment because issue is locked (HTTP 403)',
        JSON.stringify({
          message:
            'Unable to create comment because issue is locked. ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        }),
      ),
    )
    const threads = createReferenceThreads(deps(exec))
    const error = await threads.comment(ISSUE, 'Thanks', 'me').catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'git_error', data: { reason: 'refused' } })
    expect(String((error as Error).message)).toContain('locked')
    expect(String((error as Error).message)).not.toContain(
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    )
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('posts nothing when gh is not there', async () => {
    const exec = vi.fn<Exec>(async () => ok('{}'))
    const signedOut: GitTools = { ...READY, gh: { ...READY.gh, state: 'signed-out' } }
    const threads = createReferenceThreads({
      ...deps(exec, undefined, exited('no oauth token found for github.com account me')),
      getTools: async () => signedOut,
      confirmTools: vi.fn(async () => ({ tools: signedOut, confirmed: true })),
    })
    await expect(threads.comment(ISSUE, 'Thanks', 'me')).rejects.toMatchObject({
      code: 'auth_required',
    })
    expect(exec).not.toHaveBeenCalled()
  })

  it('never answers with what another account read', async () => {
    const answers: ((result: ExecResult) => void)[] = []
    const exec = vi.fn<Exec>(() => new Promise<ExecResult>((resolve) => answers.push(resolve)))
    const threads = createReferenceThreads(deps(exec))
    const read = threads.thread(ISSUE)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1))
    threads.clear()
    answers[0]!(ok(JSON.stringify(threadJson(issueItem({ title: 'Theirs' })))))
    await expect(read).rejects.toMatchObject({ data: { reason: 'account-changed' } })
    // Nor is it kept for the account now.
    const again = threads.thread(ISSUE)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2))
    answers[1]!(ok(JSON.stringify(threadJson(issueItem({ title: 'Mine' })))))
    await expect(again).resolves.toMatchObject({ title: 'Mine' })
  })

  it('waits for a look at the account under way before answering from what it read', async () => {
    let reads = 0
    const exec = vi.fn<Exec>(async () => {
      reads++
      return ok(JSON.stringify(threadJson(issueItem({ title: `read ${reads}` }))))
    })
    let probe: Promise<GitTools> | null = null
    const threads = createReferenceThreads({ ...deps(exec), getTools: async () => probe ?? READY })
    await expect(threads.thread(ISSUE)).resolves.toMatchObject({ title: 'read 1' })
    let switched: () => void = () => {}
    probe = new Promise<GitTools>((resolve) => {
      switched = () => {
        threads.clear()
        resolve({ ...READY, gh: { ...READY.gh, account: 'other' } })
      }
    })
    const read = threads.thread(ISSUE)
    switched()
    await expect(read).resolves.toMatchObject({ title: 'read 2' })
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('looks at the account again on a refresh, at most every little while', async () => {
    let now = 1_000
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify(threadJson(issueItem()))))
    const d = deps(exec, () => now)
    const threads = createReferenceThreads(d)
    await threads.thread(ISSUE)
    expect(d.confirmTools).not.toHaveBeenCalled()
    await threads.thread(ISSUE, true)
    await threads.thread(ISSUE, true)
    expect(d.confirmTools).toHaveBeenCalledOnce()
    now += 30_000
    await threads.thread(ISSUE, true)
    expect(d.confirmTools).toHaveBeenCalledTimes(2)
  })

  it('trusts nothing kept for an account a look cut short could not confirm', async () => {
    let reads = 0
    const exec = vi.fn<Exec>(async () => {
      reads++
      return ok(JSON.stringify(threadJson(issueItem({ title: `read ${reads}` }))))
    })
    const d = deps(exec)
    const threads = createReferenceThreads(d)
    await threads.thread(ISSUE)
    await threads.thread(ISSUE)
    expect(exec).toHaveBeenCalledOnce()
    // gh timed out answering, so its account is only the one last known.
    d.toolsConfirmed.mockReturnValue(false)
    d.confirmTools.mockResolvedValue({ tools: READY, confirmed: false })
    await threads.thread(ISSUE)
    expect(exec).toHaveBeenCalledTimes(2)
    // Nor does such a look count as one, so each refresh looks again.
    await threads.thread(ISSUE, true)
    await threads.thread(ISSUE, true)
    expect(d.confirmTools).toHaveBeenCalledTimes(2)
    // What was read meanwhile was never kept: once gh confirms the account, the read made under
    // it before answers.
    d.toolsConfirmed.mockReturnValue(true)
    await expect(threads.thread(ISSUE)).resolves.toMatchObject({ title: 'read 1' })
    expect(exec).toHaveBeenCalledTimes(4)
  })

  it('keeps no part of a pull request read under an unconfirmed account', async () => {
    const exec = vi.fn<Exec>(async () => ok('[]'))
    const d = deps(exec)
    d.toolsConfirmed.mockReturnValue(false)
    const threads = createReferenceThreads(d)
    await threads.pullFiles(PULL)
    d.toolsConfirmed.mockReturnValue(true)
    await threads.pullFiles(PULL)
    await threads.pullFiles(PULL)
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('posts as the active account the window knew, bound by its own token', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec)
    await expect(createReferenceThreads(d).comment(ISSUE, 'x', 'me')).resolves.toMatchObject({
      id: 'IC_9',
    })
    // A look of its own, not one begun before it, said `me` is the account gh has active.
    expect(d.confirmTools).toHaveBeenCalledWith(true)
    expect(d.tokens.mock.calls[0]![1]).toEqual(TOKEN_ARGS)
    expect((exec.mock.calls[0]![2] as ExecOptions).env).toEqual({ GH_TOKEN: 'gho_mine' })
  })

  it('never posts as another account gh only stores, though it has its token', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec)
    d.confirmTools.mockResolvedValue({
      tools: { ...READY, gh: { ...READY.gh, account: 'other' } },
      confirmed: true,
    })
    await expect(createReferenceThreads(d).comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'account-changed' },
    })
    expect(d.tokens).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it('posts nothing when gh cannot confirm its active account', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec)
    d.confirmTools.mockResolvedValue({ tools: READY, confirmed: false })
    await expect(createReferenceThreads(d).comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      code: 'unavailable',
      data: { reason: 'account-unconfirmed' },
    })
    expect(d.tokens).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it('posts nothing that no token holds to the account, unless the environment does', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec, undefined, exited('unknown flag: --user'))
    const threads = createReferenceThreads(d)
    await expect(threads.comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      code: 'git_error',
      data: { reason: 'refused' },
    })
    expect(exec).not.toHaveBeenCalled()
    // A token from the environment is the one gh uses whatever account is switched to.
    d.envTokens.mockReturnValue(['ghp_fromenv'])
    await expect(threads.comment(ISSUE, 'x', 'me')).resolves.toMatchObject({ id: 'IC_9' })
    expect(d.tokens).toHaveBeenCalledOnce()
    expect((exec.mock.calls[0]![2] as ExecOptions).env).toBeUndefined()
  })

  it('hands gh no token while Node logs child processes', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec)
    d.logsChildren.mockReturnValue(true)
    await expect(createReferenceThreads(d).comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      data: { reason: 'refused' },
    })
    expect(d.tokens).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it('never starts a comment the time left no longer fits', async () => {
    let clock = 0
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    const d = deps(exec, () => clock)
    // The look at gh takes most of the comment's 90 s.
    d.confirmTools.mockImplementation(async () => {
      clock += 60_000
      return { tools: READY, confirmed: true }
    })
    const threads = createReferenceThreads(d)
    await expect(threads.comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      code: 'git_error',
      data: { reason: 'refused' },
    })
    expect(d.tokens).not.toHaveBeenCalled()
    // Nor the post itself, once its token took the rest.
    clock = 0
    d.confirmTools.mockResolvedValue({ tools: READY, confirmed: true })
    d.tokens.mockImplementation(async () => {
      clock += 60_000
      return ok('gho_mine\n')
    })
    await expect(threads.comment(ISSUE, 'x', 'me')).rejects.toMatchObject({
      data: { reason: 'refused' },
    })
    expect(exec).not.toHaveBeenCalled()
  })

  it('says why GitHub refused without the token it was given', async () => {
    const exec = vi.fn<Exec>(async () => exited('HTTP 422: token gho_mine was refused'))
    const error = await createReferenceThreads(deps(exec))
      .comment(ISSUE, 'x', 'me')
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ data: { reason: 'refused' } })
    expect(String((error as Error).message)).not.toContain('gho_mine')
  })

  it.each([
    ['its own token', 'gho_mine', [] as string[]],
    ['a token of the environment', 'ghp_fromenv', ['ghp_fromenv']],
  ])(
    'scrubs %s whole from what gh said, even where the message is cut',
    async (_name, token, env) => {
      // The token sits across the point the message is cut at.
      const exec = vi.fn<Exec>(async () => exited(`${'x'.repeat(495)}${token} refused`))
      const d = deps(exec, undefined, env.length > 0 ? exited('no token') : ok(`${token}\n`))
      d.envTokens.mockReturnValue(env)
      const error = await createReferenceThreads(d)
        .comment(ISSUE, 'x', 'me')
        .catch((e: unknown) => e)
      expect(error).toMatchObject({ data: { reason: 'refused' } })
      expect(String((error as Error).message)).toContain('xxxxx')
      expect(String((error as Error).message)).not.toContain(token.slice(0, 5))
    },
  )

  it('posts nothing when the account changes while its token is read', async () => {
    const exec = vi.fn<Exec>(async () => ok(JSON.stringify({ node_id: 'IC_9', body: 'x' })))
    let answer: (result: ExecResult) => void = () => {}
    const d = deps(exec)
    d.tokens.mockImplementation(() => new Promise<ExecResult>((resolve) => (answer = resolve)))
    const threads = createReferenceThreads(d)
    const posting = threads.comment(ISSUE, 'x', 'me')
    await vi.waitFor(() => expect(d.tokens).toHaveBeenCalledOnce())
    threads.clear()
    answer(ok('gho_mine\n'))
    await expect(posting).rejects.toMatchObject({ data: { reason: 'account-changed' } })
    expect(exec).not.toHaveBeenCalled()
  })

  it('stops a comment still waiting its turn when the account changes', async () => {
    const exec = vi.fn<Exec>(
      (_file, _args, options) =>
        new Promise<ExecResult>((resolve) => {
          options.signal?.addEventListener('abort', () =>
            resolve({ code: null, stdout: '', stderr: '', failure: 'killed', message: 'aborted' }),
          )
        }),
    )
    const threads = createReferenceThreads(deps(exec))
    const posting = threads.comment(ISSUE, 'x', 'me')
    await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce())
    threads.clear()
    await expect(posting).rejects.toMatchObject({ data: { reason: 'account-changed' } })
  })

  it('does not let a read that started before a comment fill the cache after it', async () => {
    let release: (value: ExecResult) => void = () => {}
    const exec = vi.fn<Exec>(async (_file, args) => {
      if (args.includes('POST')) return ok(JSON.stringify({ node_id: 'IC_9', body: 'x' }))
      if (exec.mock.calls.length === 1) return new Promise<ExecResult>((r) => (release = r))
      return ok(JSON.stringify(threadJson(issueItem({ title: 'After' }))))
    })
    const threads = createReferenceThreads(deps(exec))
    const before = threads.thread(ISSUE)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(1))
    await threads.comment(ISSUE, 'x', 'me')
    release(ok(JSON.stringify(threadJson(issueItem({ title: 'Before' })))))
    await expect(before).resolves.toMatchObject({ title: 'Before' })
    await expect(threads.thread(ISSUE)).resolves.toMatchObject({ title: 'After' })
  })
})

describe('replying to a review thread', () => {
  const THREAD = 'PRRT_kwDOAbc123'
  const checkAnswer = (extra: Record<string, unknown> = {}, viewer = 'me') =>
    ok(
      JSON.stringify({
        data: {
          viewer: { login: viewer },
          node: {
            __typename: 'PullRequestReviewThread',
            viewerCanReply: true,
            pullRequest: {
              number: 11772,
              repository: { name: 'kettu', owner: { login: 'kettuai' } },
            },
            ...extra,
          },
        },
      }),
    )
  const replyAnswer = ok(
    JSON.stringify({
      data: {
        addPullRequestReviewThreadReply: {
          comment: {
            id: 'PRRC_1',
            body: 'On it',
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
            url: `${PULL}#discussion_r1`,
            author: { __typename: 'User', login: 'me', avatarUrl: null, name: 'Me' },
          },
        },
      },
    }),
  )
  // Answers the thread check with `check`, and the reply with `reply`.
  function gh(check: ExecResult, reply: ExecResult = replyAnswer) {
    return vi.fn<Exec>(async (_file, _args, options) =>
      String(options.stdin).includes('addPullRequestReviewThreadReply') ? reply : check,
    )
  }
  const sentReply = (exec: ReturnType<typeof gh>) =>
    exec.mock.calls.some(([, , options]) =>
      String(options.stdin).includes('addPullRequestReviewThreadReply'),
    )

  it('checks the thread as the bound account, then replies with everything on stdin', async () => {
    const exec = gh(checkAnswer())
    const d = deps(exec)
    await expect(
      createReferenceThreads(d).reply(PULL, THREAD, '--body-file=/etc/passwd', 'me'),
    ).resolves.toMatchObject({ id: 'PRRC_1', body: 'On it' })
    expect(d.confirmTools).toHaveBeenCalledWith(true)
    expect(exec).toHaveBeenCalledTimes(2)
    for (const [file, args, options] of exec.mock.calls) {
      expect(file).toBe('gh')
      expect(args).toEqual([
        'api',
        'graphql',
        '--hostname',
        'github.com',
        '--method',
        'POST',
        '--input',
        '-',
      ])
      expect(args.join(' ')).not.toContain(THREAD)
      expect(args.join(' ')).not.toContain('passwd')
      // Only the child's own environment holds the token.
      expect(options.env).toEqual({ GH_TOKEN: 'gho_mine' })
    }
    const check = JSON.parse(String(exec.mock.calls[0]![2].stdin)) as Record<string, unknown>
    expect(check.variables).toEqual({ id: THREAD })
    const reply = JSON.parse(String(exec.mock.calls[1]![2].stdin)) as Record<string, unknown>
    expect(reply.variables).toEqual({ id: THREAD, body: '--body-file=/etc/passwd' })
    expect(String(reply.query)).not.toMatch(/resolveReviewThread|unresolveReviewThread/)
  })

  it.each([
    [
      'another pull request',
      { pullRequest: { number: 1, repository: { name: 'Kettu', owner: { login: 'KettuAI' } } } },
    ],
    [
      'another repository',
      {
        pullRequest: { number: 11772, repository: { name: 'Other', owner: { login: 'KettuAI' } } },
      },
    ],
    ['no reply allowed', { viewerCanReply: false }],
    ['a reply allowed by no one saying so', { viewerCanReply: undefined }],
    ['not a review thread', { __typename: 'IssueComment' }],
  ])('never replies to a thread on %s', async (_name, extra) => {
    const exec = gh(checkAnswer(extra))
    await expect(
      createReferenceThreads(deps(exec)).reply(PULL, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ code: 'forbidden', data: { reason: 'refused' } })
    expect(sentReply(exec)).toBe(false)
  })

  it('never replies to a thread GitHub cannot find', async () => {
    const missing = exited(
      'gh: Could not resolve to a node with the global id',
      JSON.stringify({ errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node' }] }),
    )
    const exec = gh(missing)
    await expect(
      createReferenceThreads(deps(exec)).reply(PULL, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ data: { reason: 'refused' } })
    expect(sentReply(exec)).toBe(false)
  })

  it('never replies when the token answers for another account', async () => {
    const exec = gh(checkAnswer({}, 'other'))
    await expect(
      createReferenceThreads(deps(exec)).reply(PULL, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ data: { reason: 'account-changed' } })
    expect(sentReply(exec)).toBe(false)
  })

  it('never replies as another account gh has active, nor without a token bound to it', async () => {
    const exec = gh(checkAnswer())
    const d = deps(exec)
    d.confirmTools.mockResolvedValue({
      tools: { ...READY, gh: { ...READY.gh, account: 'other' } },
      confirmed: true,
    })
    await expect(createReferenceThreads(d).reply(PULL, THREAD, 'x', 'me')).rejects.toMatchObject({
      data: { reason: 'account-changed' },
    })
    expect(exec).not.toHaveBeenCalled()
    const old = deps(exec, undefined, exited('unknown flag: --user'))
    await expect(createReferenceThreads(old).reply(PULL, THREAD, 'x', 'me')).rejects.toMatchObject({
      data: { reason: 'refused' },
    })
    expect(exec).not.toHaveBeenCalled()
    const logged = deps(exec)
    logged.logsChildren.mockReturnValue(true)
    await expect(
      createReferenceThreads(logged).reply(PULL, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ data: { reason: 'refused' } })
    expect(logged.tokens).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()
  })

  it('replies to nothing at an issue address', async () => {
    const exec = gh(checkAnswer())
    await expect(
      createReferenceThreads(deps(exec)).reply(ISSUE, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ code: 'invalid_params' })
    expect(exec).not.toHaveBeenCalled()
  })

  it('stops between the check and the reply when the account changes', async () => {
    let answer: (result: ExecResult) => void = () => {}
    const exec = vi.fn<Exec>(async (_file, _args, options) =>
      String(options.stdin).includes('addPullRequestReviewThreadReply')
        ? replyAnswer
        : new Promise<ExecResult>((resolve) => (answer = resolve)),
    )
    const threads = createReferenceThreads(deps(exec))
    const replying = threads.reply(PULL, THREAD, 'x', 'me')
    await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce())
    threads.clear()
    answer(checkAnswer())
    await expect(replying).rejects.toMatchObject({ data: { reason: 'account-changed' } })
    expect(exec).toHaveBeenCalledOnce()
  })

  it('calls a reply cut short after it ran unconfirmed, and scrubs the token from refusals', async () => {
    const cut: ExecResult = {
      code: null,
      stdout: '',
      stderr: '',
      failure: 'timeout',
      message: 'timed out',
      durationMs: 30_000,
    }
    await expect(
      createReferenceThreads(deps(gh(checkAnswer(), cut))).reply(PULL, THREAD, 'x', 'me'),
    ).rejects.toMatchObject({ code: 'unavailable', data: { reason: 'unconfirmed' } })
    const refused = exited(`${'x'.repeat(495)}gho_mine was refused`)
    const error = await createReferenceThreads(deps(gh(checkAnswer(), refused)))
      .reply(PULL, THREAD, 'x', 'me')
      .catch((e: unknown) => e)
    expect(error).toMatchObject({ data: { reason: 'refused' } })
    expect(String((error as Error).message)).not.toContain('gho_m')
  })

  it('reads the threads again after a reply', async () => {
    let replied = false
    const exec = vi.fn<Exec>(async (_file, args, options) => {
      if (String(options.stdin).includes('addPullRequestReviewThreadReply')) {
        replied = true
        return replyAnswer
      }
      if (options.stdin) return checkAnswer()
      expect(args).toContain('graphql')
      return ok(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
                title: replied ? 'after' : 'before',
              },
            },
          },
        }),
      )
    })
    const threads = createReferenceThreads(deps(exec))
    await threads.pullThreads(PULL)
    const reads = () => exec.mock.calls.filter(([, , options]) => !options.stdin).length
    expect(reads()).toBe(1)
    await threads.pullThreads(PULL)
    expect(reads()).toBe(1)
    await threads.reply(PULL, THREAD, 'x', 'me')
    await threads.pullThreads(PULL)
    expect(reads()).toBe(2)
  })
})
