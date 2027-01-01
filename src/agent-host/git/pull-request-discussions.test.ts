import { describe, expect, it } from 'vitest'
import type { GitLabRepository, GitStatus, PullRequest } from '@shared/git'
import { MAX_DISCUSSION_COMMENT_BODY_CHARS } from '@shared/git-discussions'
import type { Exec, ExecResult } from './exec'
import { createPullRequestActions } from './pull-request-actions'
import { MAX_OUTPUT_CHARS } from './pull-request-details'
import {
  githubDiscussionsArgs,
  githubReplyDiscussionArgs,
  githubResolveDiscussionArgs,
  gitlabDiscussionsArgs,
  gitlabReplyDiscussionArgs,
  gitlabResolveDiscussionArgs,
  mapGithubDiscussions,
  mapGithubReplyResult,
  mapGithubResolveResult,
  mapGitlabDiscussions,
  mapGitlabReplyResult,
  mapGitlabResolveResult,
  readPullRequestDiscussions,
  replyToPullRequestDiscussion,
  resolvePullRequestDiscussion,
} from './pull-request-discussions'

function ok(stdout: string, stderr = ''): ExecResult {
  return { code: 0, stdout, stderr, failure: null, message: stderr }
}

function fail(code = 1, stderr = 'error', stdout = ''): ExecResult {
  return { code, stdout, stderr, failure: null, message: stderr }
}

const GITHUB_PR: PullRequest = {
  url: 'https://github.com/acme/repo/pull/24',
  owner: 'acme',
  repo: 'repo',
  number: 24,
  title: 'feat(refund): lock order',
  state: 'open',
  head: 'feat/refund',
  base: 'main',
  headOid: 'a'.repeat(40),
  checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
  review: null,
  mergeable: 'clean',
  updatedAt: 0,
  author: null,
  createdAt: 0,
  mergedAt: null,
  closedAt: null,
  additions: 10,
  deletions: 2,
  changedFiles: 2,
}

const GITLAB_REPO: GitLabRepository = {
  host: 'gitlab.example.com',
  webOrigin: 'https://gitlab.example.com',
  glabHost: 'gitlab.example.com',
  namespace: 'team/sub',
  repo: 'app',
}

const GITLAB_MR: PullRequest = {
  provider: 'gitlab',
  url: 'https://gitlab.example.com/team/sub/app/-/merge_requests/5',
  owner: 'team/sub',
  repo: 'app',
  number: 5,
  title: 'feat(refund): lock order',
  state: 'open',
  head: 'feat/refund',
  base: 'main',
  headOid: 'b'.repeat(40),
  checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
  review: null,
  mergeable: 'clean',
  updatedAt: 0,
  author: null,
  createdAt: 0,
  mergedAt: null,
  closedAt: null,
  additions: 0,
  deletions: 0,
  changedFiles: 2,
}

const GITHUB_STATUS: GitStatus = {
  projectPath: '/repo',
  repo: { root: '/repo', gitDir: '/repo/.git' },
  head: { branch: 'feat/refund', oid: 'a'.repeat(40), detached: false },
  upstream: null,
  base: null,
  changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
  operation: null,
  commits: [],
  remote: {
    name: 'origin',
    url: 'https://github.com/acme/repo.git',
    github: { owner: 'acme', repo: 'repo' },
  },
  defaultBranch: 'main',
  push: null,
  lastFetchedAt: null,
  updatedAt: 0,
  stale: false,
}

describe('GitHub PR discussion parsing and CLI arguments', () => {
  it('parses active, resolved, outdated, multi-line, and bot threads safely', () => {
    const hugeBody = `${'x'.repeat(MAX_DISCUSSION_COMMENT_BODY_CHARS + 50)}\0tail`
    const parsed = mapGithubDiscussions(
      {
        data: {
          repository: {
            pullRequest: {
              url: 'https://github.com/Acme/Repo/pull/24',
              reviewThreads: {
                pageInfo: { hasNextPage: true },
                nodes: [
                  {
                    id: 'PRRT_kwDO_1',
                    isResolved: false,
                    isOutdated: false,
                    path: 'src\\orders\\refund.ts',
                    line: 18,
                    startLine: 15,
                    originalLine: 18,
                    originalStartLine: 15,
                    diffSide: 'RIGHT',
                    viewerCanReply: true,
                    viewerCanResolve: true,
                    viewerCanUnresolve: false,
                    comments: {
                      nodes: [
                        {
                          id: 'PRRC_1',
                          body: 'Lock the order before creating the refund.',
                          createdAt: '2026-12-24T10:00:00Z',
                          url: 'https://github.com/acme/repo/pull/24#discussion_r1',
                          author: {
                            __typename: 'User',
                            login: 'mia',
                            name: 'Mia Zhou',
                            avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
                          },
                        },
                        {
                          id: 'PRRC_2',
                          body: 'Good catch, moving it into the transaction.',
                          createdAt: '2026-12-24T10:05:00Z',
                          url: 'https://evil.example/redirect',
                          author: {
                            __typename: 'Bot',
                            login: 'review-bot',
                            avatarUrl: 'https://evil.example/avatar.png',
                          },
                        },
                      ],
                    },
                  },
                  {
                    id: 'PRRT_kwDO_2',
                    isResolved: true,
                    isOutdated: true,
                    path: '../outside.ts',
                    line: null,
                    originalLine: 9,
                    diffSide: 'LEFT',
                    comments: {
                      nodes: [
                        {
                          id: 'PRRC_3',
                          body: hugeBody,
                          createdAt: '2026-12-24T09:00:00Z',
                          url: 'https://github.com/acme/repo/pull/24#discussion_r3',
                          author: null,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      GITHUB_PR.url,
    )

    expect(parsed.provider).toBe('github')
    expect(parsed.truncated).toBe(true)
    expect(parsed.threads).toHaveLength(2)

    const [first, second] = parsed.threads
    expect(first).toMatchObject({
      id: 'PRRT_kwDO_1',
      path: 'src/orders/refund.ts',
      line: 18,
      startLine: 15,
      side: 'RIGHT',
      resolved: false,
      outdated: false,
      canReply: true,
      canResolve: true,
      canUnresolve: false,
    })
    expect(first!.comments[0]).toMatchObject({
      id: 'PRRC_1',
      author: {
        login: 'mia',
        name: 'Mia Zhou',
        bot: false,
        avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=4',
      },
      url: 'https://github.com/acme/repo/pull/24#discussion_r1',
    })
    expect(first!.comments[1]).toMatchObject({
      id: 'PRRC_2',
      author: { login: 'review-bot[bot]', name: null, bot: true },
      url: null,
    })
    expect(first!.comments[1]!.author?.avatarUrl).toBeUndefined()

    // Traversal path is rejected; NUL stripped and body length capped.
    expect(second!.path).toBeNull()
    expect(second!.side).toBe('LEFT')
    expect(second!.line).toBeNull()
    expect(second!.originalLine).toBe(9)
    expect(second!.resolved).toBe(true)
    expect(second!.outdated).toBe(true)
    expect(second!.comments[0]!.body.includes('\0')).toBe(false)
    expect(second!.comments[0]!.body.length).toBeLessThanOrEqual(MAX_DISCUSSION_COMMENT_BODY_CHARS)
    expect(second!.comments[0]!.body.endsWith('…')).toBe(true)
  })

  it('says when a thread has more replies than were read', () => {
    const node = (id: string, comments: Record<string, unknown>) => ({
      id,
      path: 'src/a.ts',
      line: 3,
      comments: {
        nodes: [{ id: `${id}-c`, body: 'hi', createdAt: '2026-12-01T00:00:00Z' }],
        ...comments,
      },
    })
    const parsed = mapGithubDiscussions(
      {
        data: {
          repository: {
            pullRequest: {
              url: GITHUB_PR.url,
              reviewThreads: {
                nodes: [
                  node('T1', { pageInfo: { hasNextPage: true } }),
                  node('T2', { pageInfo: { hasNextPage: false } }),
                ],
              },
            },
          },
        },
      },
      GITHUB_PR.url,
    )
    expect(parsed.threads.map((thread) => thread.moreComments ?? false)).toEqual([true, false])
  })

  it('rejects a GitHub GraphQL response whose PR URL does not match the expected PR', () => {
    expect(() =>
      mapGithubDiscussions(
        {
          data: {
            repository: {
              pullRequest: {
                url: 'https://github.com/other/repo/pull/99',
                reviewThreads: { nodes: [] },
              },
            },
          },
        },
        GITHUB_PR.url,
      ),
    ).toThrow(/changed|变化/i)
  })

  it('uses raw -f fields for GitHub reply bodies so @file text is never read from disk', () => {
    const args = githubReplyDiscussionArgs('PRRT_1', '@/etc/passwd')
    expect(args).toContain('-f')
    expect(args).not.toContain('-F')
    expect(args).toContain('body=@/etc/passwd')
    expect(args).toContain('threadId=PRRT_1')

    const resolveArgs = githubResolveDiscussionArgs('PRRT_1', true)
    expect(resolveArgs.join(' ')).toContain('resolveReviewThread')
    const reopenArgs = githubResolveDiscussionArgs('PRRT_1', false)
    expect(reopenArgs.join(' ')).toContain('unresolveReviewThread')

    const readArgs = githubDiscussionsArgs('acme', 'repo', 24)
    expect(readArgs).toContain('owner=acme')
    expect(readArgs).toContain('repo=repo')
    expect(readArgs).toContain('number=24')
  })

  it('parses GitHub reply and resolve results and redacts secrets in GraphQL errors', () => {
    const comment = mapGithubReplyResult({
      data: {
        addPullRequestReviewThreadReply: {
          comment: {
            id: 'PRRC_9',
            body: 'Done.',
            createdAt: '2026-12-24T12:00:00Z',
            url: 'https://github.com/acme/repo/pull/24#discussion_r9',
            author: { __typename: 'User', login: 'lin', name: 'Lin Chen' },
          },
        },
      },
    })
    expect(comment).toMatchObject({ id: 'PRRC_9', body: 'Done.' })

    expect(
      mapGithubResolveResult(
        { data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } } },
        true,
      ),
    ).toEqual({ id: 'PRRT_1', resolved: true })

    expect(() =>
      mapGithubReplyResult({
        errors: [
          {
            message: `Authorization: Bearer secret-bearer-value token ghp_1234567890abcdef1234 ${'a'.repeat(400)}`,
          },
        ],
      }),
    ).toThrow(/\[REDACTED\]/)

    try {
      mapGithubResolveResult(
        {
          errors: [
            {
              message: `Bad token ghp_1234567890abcdef1234 ${'z'.repeat(400)}`,
            },
          ],
        },
        true,
      )
      expect.unreachable('should throw')
    } catch (error) {
      const msg = (error as Error).message
      expect(msg).not.toContain('ghp_1234567890abcdef1234')
      expect(msg.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
    }
  })
})

describe('GitLab MR discussion parsing and CLI arguments', () => {
  it('parses DiffNote and resolvable discussions while skipping system and plain notes', () => {
    const parsed = mapGitlabDiscussions(
      [
        {
          id: 'sys001',
          notes: [
            {
              id: 10,
              system: true,
              body: 'marked as draft',
              resolvable: false,
              created_at: '2026-12-24T09:00:00Z',
            },
          ],
        },
        {
          id: 'plain001',
          individual_note: true,
          notes: [
            {
              id: 11,
              type: null,
              system: false,
              resolvable: false,
              body: 'Just a general comment',
              created_at: '2026-12-24T09:05:00Z',
            },
          ],
        },
        {
          id: '6a9c1750b37d513a43987b574953fceb50b03ce7',
          notes: [
            {
              id: 101,
              type: 'DiffNote',
              system: false,
              resolvable: true,
              resolved: false,
              body: 'Please lock the order before refunding.',
              created_at: '2026-12-24T10:00:00Z',
              author: {
                username: 'mia',
                name: 'Mia Zhou',
                avatar_url: 'https://gitlab.example.com/uploads/mia.png',
                bot: false,
              },
              position: {
                old_path: 'src/orders/refund.ts',
                new_path: 'src/orders/refund.ts',
                old_line: null,
                new_line: 18,
                line_range: {
                  start: { type: 'new', old_line: null, new_line: 16 },
                  end: { type: 'new', old_line: null, new_line: 18 },
                },
              },
            },
            {
              id: 102,
              type: 'DiffNote',
              system: false,
              resolvable: true,
              resolved: false,
              body: 'Will update shortly.',
              created_at: '2026-12-24T10:10:00Z',
              author: { username: 'lin', name: 'Lin Chen' },
            },
          ],
        },
        {
          id: 'resolved002',
          notes: [
            {
              id: 201,
              type: 'DiffNote',
              system: false,
              resolvable: true,
              resolved: true,
              body: 'Old line removed.',
              created_at: '2026-12-24T08:00:00Z',
              author: { username: 'sam', name: 'Sam Park' },
              position: {
                old_path: 'src/orders/legacy.ts',
                new_path: 'src/orders/legacy.ts',
                old_line: 7,
                new_line: null,
              },
            },
          ],
        },
      ],
      GITLAB_MR.url,
    )

    expect(parsed.provider).toBe('gitlab')
    expect(parsed.threads).toHaveLength(2)
    expect(parsed.threads[0]).toMatchObject({
      id: '6a9c1750b37d513a43987b574953fceb50b03ce7',
      path: 'src/orders/refund.ts',
      line: 18,
      startLine: 16,
      side: 'RIGHT',
      resolved: false,
      outdated: false,
      canReply: true,
      canResolve: true,
      canUnresolve: true,
    })
    expect(parsed.threads[0]!.comments).toHaveLength(2)
    expect(parsed.threads[0]!.comments[0]!.url).toBe(
      'https://gitlab.example.com/team/sub/app/-/merge_requests/5#note_101',
    )
    expect(parsed.threads[1]).toMatchObject({
      id: 'resolved002',
      path: 'src/orders/legacy.ts',
      line: 7,
      side: 'LEFT',
      resolved: true,
    })
  })

  it('builds safe glab api arguments and parses reply and resolve payloads', () => {
    expect(gitlabDiscussionsArgs(GITLAB_MR)).toEqual([
      'api',
      'projects/team%2Fsub%2Fapp/merge_requests/5/discussions?per_page=100',
    ])
    expect(gitlabReplyDiscussionArgs(GITLAB_MR, 'abc123', '@/etc/passwd')).toEqual([
      'api',
      '--method',
      'POST',
      'projects/team%2Fsub%2Fapp/merge_requests/5/discussions/abc123/notes',
      '-f',
      'body=@/etc/passwd',
    ])
    expect(gitlabResolveDiscussionArgs(GITLAB_MR, 'abc123', true)).toEqual([
      'api',
      '--method',
      'PUT',
      'projects/team%2Fsub%2Fapp/merge_requests/5/discussions/abc123',
      '-F',
      'resolved=true',
    ])
    expect(() => gitlabReplyDiscussionArgs(GITLAB_MR, '../evil', 'hi')).toThrow()

    expect(
      mapGitlabReplyResult(
        {
          id: 303,
          body: 'Fixed now.',
          created_at: '2026-12-24T11:00:00Z',
          author: { username: 'lin', name: 'Lin Chen' },
        },
        GITLAB_MR.url,
      ),
    ).toMatchObject({
      id: '303',
      body: 'Fixed now.',
      url: 'https://gitlab.example.com/team/sub/app/-/merge_requests/5#note_303',
    })
    expect(
      mapGitlabResolveResult(
        {
          id: 'abc123',
          notes: [{ id: 101, system: false, resolvable: true, resolved: true }],
        },
        'abc123',
        true,
      ),
    ).toEqual({ id: 'abc123', resolved: true })
  })

  it('runs fake glab end to end and redacts leaked GitLab tokens on failure', async () => {
    const calls: Array<{ file: string; args: readonly string[]; host?: string }> = []
    const exec: Exec = async (file, args, options) => {
      calls.push({ file, args, host: options.env?.GITLAB_HOST })
      if (args.includes('--method') && args.includes('POST')) {
        return fail(1, 'HTTP 403 PRIVATE-TOKEN: glpat-secret1234567890 forbidden')
      }
      if (args.includes('--method') && args.includes('PUT')) {
        return ok(
          JSON.stringify({
            id: 'abc123',
            notes: [{ id: 101, system: false, resolvable: true, resolved: true }],
          }),
        )
      }
      return ok(
        JSON.stringify([
          {
            id: 'abc123',
            notes: [
              {
                id: 101,
                type: 'DiffNote',
                system: false,
                resolvable: true,
                resolved: false,
                body: 'Check lock',
                created_at: '2026-12-24T10:00:00Z',
                author: { username: 'mia', name: 'Mia Zhou' },
                position: { new_path: 'src/a.ts', new_line: 10 },
              },
            ],
          },
        ]),
      )
    }

    const list = await readPullRequestDiscussions(exec, '/repo', GITLAB_MR, GITLAB_REPO, {})
    expect(list.threads).toHaveLength(1)
    expect(calls[0]).toMatchObject({ file: 'glab', host: 'gitlab.example.com' })

    const resolved = await resolvePullRequestDiscussion(
      exec,
      '/repo',
      GITLAB_MR,
      GITLAB_REPO,
      {},
      'abc123',
      true,
    )
    expect(resolved).toEqual({ id: 'abc123', resolved: true })

    await expect(
      replyToPullRequestDiscussion(exec, '/repo', GITLAB_MR, GITLAB_REPO, {}, 'abc123', 'Reply'),
    ).rejects.toThrow(/\[REDACTED\]/)
    await expect(
      replyToPullRequestDiscussion(exec, '/repo', GITLAB_MR, GITLAB_REPO, {}, 'abc123', 'Reply'),
    ).rejects.not.toThrow(/glpat-secret1234567890/)
  })
})

describe('pull request actions scoping for discussions', () => {
  it('refuses reads and writes for another PR URL or a thread ID not on this PR', async () => {
    const writes: string[] = []
    const exec: Exec = async (_file, args) => {
      const joined = args.join(' ')
      if (joined.includes('reviewThreads')) {
        return ok(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  url: GITHUB_PR.url,
                  reviewThreads: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        id: 'PRRT_OWN_1',
                        isResolved: false,
                        isOutdated: false,
                        path: 'src/refund.ts',
                        line: 12,
                        diffSide: 'RIGHT',
                        comments: {
                          nodes: [
                            {
                              id: 'PRRC_1',
                              body: 'Please fix.',
                              createdAt: '2026-12-24T10:00:00Z',
                              url: 'https://github.com/acme/repo/pull/24#discussion_r1',
                              author: { __typename: 'User', login: 'mia', name: 'Mia' },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
        )
      }
      writes.push(joined)
      if (joined.includes('addPullRequestReviewThreadReply')) {
        return ok(
          JSON.stringify({
            data: {
              addPullRequestReviewThreadReply: {
                comment: {
                  id: 'PRRC_2',
                  body: 'Fixed',
                  createdAt: '2026-12-24T10:05:00Z',
                  url: 'https://github.com/acme/repo/pull/24#discussion_r2',
                  author: { __typename: 'User', login: 'lin', name: 'Lin' },
                },
              },
            },
          }),
        )
      }
      if (joined.includes('resolveReviewThread')) {
        return ok(
          JSON.stringify({
            data: { resolveReviewThread: { thread: { id: 'PRRT_OWN_1', isResolved: true } } },
          }),
        )
      }
      return fail(1, 'unexpected command')
    }

    const actions = createPullRequestActions({
      exec,
      env: {},
      recheckMs: 0,
      currentPullRequest: async () => GITHUB_PR,
      statusOf: () => GITHUB_STATUS,
      knownStatusOf: async () => GITHUB_STATUS,
      requireGh: async () => {},
      showMergeState: () => {},
      onMerged: () => {},
      track: (p) => p,
    })

    // Different PR URL is rejected.
    await expect(
      actions.pullRequestDiscussions('/repo', 'https://github.com/other/repo/pull/99'),
    ).rejects.toMatchObject({ code: 'conflict' })

    // A global GraphQL threadId from another PR is rejected before any mutation runs.
    await expect(
      actions.replyPullRequestDiscussion('/repo', {
        url: GITHUB_PR.url,
        threadId: 'PRRT_OTHER_PR',
        body: 'hi',
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    await expect(
      actions.resolvePullRequestDiscussion('/repo', {
        url: GITHUB_PR.url,
        threadId: 'PRRT_OTHER_PR',
        resolved: true,
      }),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(writes).toEqual([])

    // Own PR's thread succeeds.
    const reply = await actions.replyPullRequestDiscussion('/repo', {
      url: GITHUB_PR.url,
      threadId: 'PRRT_OWN_1',
      body: 'Fixed',
    })
    expect(reply.id).toBe('PRRC_2')
    const resolved = await actions.resolvePullRequestDiscussion('/repo', {
      url: GITHUB_PR.url,
      threadId: 'PRRT_OWN_1',
      resolved: true,
    })
    expect(resolved).toEqual({ id: 'PRRT_OWN_1', resolved: true })
    expect(writes).toHaveLength(2)
  })
})
