import { describe, expect, it } from 'vitest'
import { HostError } from '../errors'
import type { Exec, ExecResult } from './exec'
import { classifyReferenceFailure, viewIssueByUrl, viewPullRequestByUrl } from './gh'
import { createGitService } from './service'

const ISSUE_URL = 'https://github.com/acme/private-repo/issues/123'
const PR_URL = 'https://github.com/acme/private-repo/pull/123'

function ok(stdout: string): ExecResult {
  return { code: 0, stdout, stderr: '', failure: null, message: '' }
}

function fail(partial: Partial<ExecResult>): ExecResult {
  return {
    code: 1,
    stdout: '',
    stderr: '',
    failure: null,
    message: '',
    ...partial,
  }
}

describe('classifyReferenceFailure 与 gh 引用查询错误分类 (#4366)', () => {
  it('区分结构化 GraphQL NOT_FOUND（编号不存在 vs 仓库不可见）、认证失败、未安装与网络错误', () => {
    // 仓库已解析有权限，仅编号不存在。
    const missingIssueResult = fail({
      stdout: JSON.stringify({
        data: { repository: { issueOrPullRequest: null } },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository', 'issueOrPullRequest'],
            message: 'Could not resolve to an issue or pull request with the number of 123.',
          },
        ],
      }),
      stderr: 'gh: Could not resolve to an issue or pull request with the number of 123.',
    })
    expect(classifyReferenceFailure(missingIssueResult)).toBe('not-found')

    // 仓库本身不可见（私有仓库无权访问或仓库不存在）归为 unreadable，而非编号不存在。
    const missingRepoResult = fail({
      stdout: JSON.stringify({
        data: { repository: null },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository'],
            message: "Could not resolve to a Repository with the name 'acme/private-repo'.",
          },
        ],
      }),
      stderr: "gh: Could not resolve to a Repository with the name 'acme/private-repo'.",
    })
    expect(classifyReferenceFailure(missingRepoResult)).toBe('unreadable')

    // 各类 PR/Issue 不存在文本均归为 not-found。
    expect(
      classifyReferenceFailure(
        fail({
          stderr:
            'GraphQL: Could not resolve to a PullRequest with the number of 123. (repository.pullRequest)',
        }),
      ),
    ).toBe('not-found')
    expect(classifyReferenceFailure(fail({ stderr: 'no pull requests found' }))).toBe('not-found')
    expect(classifyReferenceFailure(fail({ stderr: 'gh: Not Found (HTTP 404)' }))).toBe('not-found')
    expect(classifyReferenceFailure(fail({ stderr: 'issue not found' }))).toBe('not-found')

    // 未登录 / Token 失效归为 gh-signed-out。
    expect(classifyReferenceFailure(fail({ stderr: 'gh: Bad credentials (HTTP 401)' }))).toBe(
      'gh-signed-out',
    )
    expect(
      classifyReferenceFailure(
        fail({
          stdout: JSON.stringify({
            errors: [{ type: 'UNAUTHORIZED', message: 'Bad credentials' }],
          }),
        }),
      ),
    ).toBe('gh-signed-out')
    expect(
      classifyReferenceFailure(
        fail({ stderr: 'To get started with GitHub CLI, please run: gh auth login' }),
      ),
    ).toBe('gh-signed-out')

    // gh 未安装归为 gh-missing。
    expect(
      classifyReferenceFailure(fail({ code: null, failure: 'not-found', message: 'ENOENT' })),
    ).toBe('gh-missing')

    // 网络与超时归为 network。
    expect(
      classifyReferenceFailure(
        fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' }),
      ),
    ).toBe('network')
    expect(
      classifyReferenceFailure(fail({ stderr: 'Post "https://api.github.com/graphql": EOF' })),
    ).toBe('network')
  })

  it('viewIssueByUrl 与 viewPullRequestByUrl 准确传播 not-found、unreadable 与认证错误', async () => {
    // 退出码为 0 但仓库存在且 issueOrPullRequest 为 null 时也视为 not-found。
    const nullNodeExec: Exec = async () =>
      ok(JSON.stringify({ data: { repository: { issueOrPullRequest: null } } }))
    expect(await viewIssueByUrl(nullNodeExec, ISSUE_URL, '/tmp')).toMatchObject({
      ok: false,
      kind: 'not-found',
    })

    // 退出码为 0 且 repository 为 null 时视为 unreadable。
    const nullRepoExec: Exec = async () => ok(JSON.stringify({ data: { repository: null } }))
    expect(await viewIssueByUrl(nullRepoExec, ISSUE_URL, '/tmp')).toMatchObject({
      ok: false,
      kind: 'unreadable',
    })

    // gh pr view 返回 PullRequest NOT_FOUND。
    const missingPrExec: Exec = async () =>
      fail({
        stderr:
          'GraphQL: Could not resolve to a PullRequest with the number of 123. (repository.pullRequest)',
      })
    expect(await viewPullRequestByUrl(missingPrExec, PR_URL, '/tmp')).toMatchObject({
      ok: false,
      kind: 'not-found',
    })

    // gh pr view 返回 401。
    const authPrExec: Exec = async () => fail({ stderr: 'gh: Bad credentials (HTTP 401)' })
    expect(await viewPullRequestByUrl(authPrExec, PR_URL, '/tmp')).toMatchObject({
      ok: false,
      kind: 'gh-signed-out',
    })
  })
})

describe('GitService issue/pullRequest 结构化错误码与 gh 状态联动 (#4366)', () => {
  function makeExec(
    onLookup: (args: readonly string[]) => ExecResult,
    ghState: () => 'ready' | 'signed-out' | 'not-installed' = () => 'ready',
  ): Exec {
    return async (file, args) => {
      if (file === 'git' && args[0] === '--version') return ok('git version 2.50.0\n')
      if (file === 'gh' && args[0] === '--version') {
        return ghState() === 'not-installed'
          ? fail({ code: null, failure: 'not-found', message: 'ENOENT' })
          : ok('gh version 2.105.0\n')
      }
      if (file === 'gh' && args[0] === 'auth') {
        return ghState() === 'ready'
          ? ok('github.com\n  Logged in to github.com account octocat\n')
          : fail({ stderr: 'You are not logged into any GitHub hosts.' })
      }
      if (file === 'gh' && (args[0] === 'api' || args[0] === 'pr')) {
        return onLookup(args)
      }
      return fail({ stderr: `unexpected command: ${file} ${args.join(' ')}` })
    }
  }

  it('仓库有权限但编号不存在时抛出 not_found HostError，绝不误导为未登录', async () => {
    const service = createGitService(
      { env: {}, log: () => {} },
      {
        exec: makeExec((args) => {
          if (args[0] === 'api') {
            return fail({
              stdout: JSON.stringify({
                data: { repository: { issueOrPullRequest: null } },
                errors: [
                  {
                    type: 'NOT_FOUND',
                    path: ['repository', 'issueOrPullRequest'],
                    message:
                      'Could not resolve to an issue or pull request with the number of 123.',
                  },
                ],
              }),
              stderr: 'gh: Could not resolve to an issue or pull request with the number of 123.',
            })
          }
          return fail({
            stderr:
              'GraphQL: Could not resolve to a PullRequest with the number of 123. (repository.pullRequest)',
          })
        }),
      },
    )

    try {
      const issueErr = await service.issue(ISSUE_URL).catch((error: unknown) => error)
      expect(issueErr).toBeInstanceOf(HostError)
      expect(issueErr).toMatchObject({
        code: 'not_found',
        data: { reason: 'not-found' },
      })
      expect((issueErr as Error).message).toContain('#123')
      expect((issueErr as Error).message).not.toMatch(/sign in|logged in|未登录/i)

      const prErr = await service.pullRequest(PR_URL).catch((error: unknown) => error)
      expect(prErr).toBeInstanceOf(HostError)
      expect(prErr).toMatchObject({
        code: 'not_found',
        data: { reason: 'not-found' },
      })
      expect((prErr as Error).message).toContain('#123')
    } finally {
      await service.dispose()
    }
  })

  it('真正未安装、未登录、运行时 Token 失效与网络错误均返回对应结构化 HostError', async () => {
    let state: 'ready' | 'signed-out' | 'not-installed' = 'not-installed'
    let lookupResult: ExecResult = fail({ stderr: 'gh: Bad credentials (HTTP 401)' })
    const service = createGitService(
      { env: {}, log: () => {} },
      {
        exec: makeExec(
          () => lookupResult,
          () => state,
        ),
      },
    )

    try {
      // 未安装 gh
      await expect(service.issue(ISSUE_URL)).rejects.toMatchObject({
        code: 'unavailable',
        data: { reason: 'gh-missing' },
      })

      // 未登录 gh
      state = 'signed-out'
      await service.reloadTools()
      await expect(service.issue(ISSUE_URL)).rejects.toMatchObject({
        code: 'auth_required',
        data: { reason: 'gh-signed-out' },
      })

      // 初始已登录，但运行时请求返回 401 -> 抛出 auth_required 并失效工具缓存
      state = 'ready'
      await service.reloadTools()
      state = 'signed-out'
      lookupResult = fail({ stderr: 'gh: Bad credentials (HTTP 401)' })
      await expect(service.issue(ISSUE_URL)).rejects.toMatchObject({
        code: 'auth_required',
        data: { reason: 'gh-signed-out' },
      })
      expect((await service.tools()).gh.state).toBe('signed-out')

      // 网络故障 -> unavailable + network
      state = 'ready'
      await service.reloadTools()
      lookupResult = fail({ code: null, failure: 'timeout', message: 'timed out after 10000 ms' })
      await expect(service.issue(ISSUE_URL)).rejects.toMatchObject({
        code: 'unavailable',
        data: { reason: 'network' },
      })

      // 仓库本身无权限 -> git_error + unreadable
      lookupResult = fail({
        stderr: "gh: Could not resolve to a Repository with the name 'acme/private-repo'.",
      })
      await expect(service.issue(ISSUE_URL)).rejects.toMatchObject({
        code: 'git_error',
        data: { reason: 'unreadable' },
      })
    } finally {
      await service.dispose()
    }
  })
})
