import { describe, expect, it, vi } from 'vitest'
import type { GitTools } from '@shared/git'
import type { ReferenceCheckPhase } from '@shared/git-thread'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { Exec, ExecResult } from './exec'
import {
  checksStateOf,
  mapPullChecks,
  readPullChecks,
  mapPullFiles,
  pullChecksArgs,
  pullFilesArgs,
  replyOnlyThreads,
  withWorkflowRuns,
  workflowRunsArgs,
} from './reference-pull'
import { createReferenceThreads, mapThread, threadTargetOf } from './reference-thread'

const PULL = 'https://github.com/KettuAI/Kettu/pull/14627'
const TARGET = { owner: 'KettuAI', repo: 'Kettu', number: 14627 }

const READY: GitTools = {
  git: { found: true, version: '2.50.0' },
  gh: { state: 'ready', version: '2.80.0', account: 'me' },
}

function ok(value: unknown): ExecResult {
  return { code: 0, stdout: JSON.stringify(value), stderr: '', failure: null, message: '' }
}

function deps(exec: Exec) {
  return {
    exec,
    now: () => 1_000,
    getTools: async () => READY,
    markGhMissing: vi.fn(),
    markGhSignedOut: vi.fn(),
    confirmTools: vi.fn(async () => ({ tools: READY, confirmed: true })),
    toolsConfirmed: () => true,
    envTokens: () => [],
    logsChildren: () => false,
    onCommented: vi.fn(),
  }
}

function file(name: string, extra: Record<string, unknown> = {}) {
  return {
    filename: name,
    status: 'modified',
    additions: 1,
    deletions: 2,
    patch: '@@ -1 +1 @@',
    ...extra,
  }
}

const THREADS = {
  data: {
    repository: {
      pullRequest: {
        url: PULL,
        reviewThreads: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              id: 'PRRT_1',
              isResolved: false,
              isOutdated: false,
              path: 'src/a.ts',
              line: 3,
              diffSide: 'RIGHT',
              viewerCanReply: true,
              viewerCanResolve: true,
              viewerCanUnresolve: true,
              comments: { nodes: [{ id: 'C1', body: 'Why?', createdAt: '2026-01-01T00:00:00Z' }] },
            },
          ],
        },
      },
    },
  },
}

describe('pull request reads', () => {
  it('passes the address only as checked variables and path parts', () => {
    const args = pullChecksArgs(TARGET)
    expect(args.slice(0, 4)).toEqual(['api', 'graphql', '--hostname', 'github.com'])
    expect(args).toContain('owner=KettuAI')
    expect(args).toContain('number=14627')
    expect(pullFilesArgs(TARGET, 2).at(-1)).toBe(
      'repos/KettuAI/Kettu/pulls/14627/files?per_page=100&page=2',
    )
    for (const bad of [
      { ...TARGET, owner: '-R' },
      { ...TARGET, repo: '../x' },
      { ...TARGET, repo: 'a?b' },
      { ...TARGET, number: 0 },
      { ...TARGET, number: 2_147_483_648 },
    ]) {
      expect(() => pullChecksArgs(bad)).toThrow()
      expect(() => pullFilesArgs(bad, 1)).toThrow()
    }
    expect(() => pullFilesArgs(TARGET, 0)).toThrow()
  })

  it('asks for workflow runs of a checked commit alone', () => {
    const sha = 'a'.repeat(40)
    expect(workflowRunsArgs(TARGET, sha)).toEqual([
      'api',
      '--hostname',
      'github.com',
      `repos/KettuAI/Kettu/actions/runs?head_sha=${sha}&per_page=100`,
    ])
    expect(workflowRunsArgs(TARGET, 'b'.repeat(64)).at(-1)).toContain('b'.repeat(64))
    for (const bad of [
      'abc',
      'A'.repeat(40),
      `${'a'.repeat(40)}&per_page=1`,
      `${'a'.repeat(39)}/`,
      'a'.repeat(41),
      '',
    ]) {
      expect(() => workflowRunsArgs(TARGET, bad)).toThrow()
    }
    expect(() => workflowRunsArgs({ ...TARGET, owner: '--jq' }, sha)).toThrow()
    expect(() => workflowRunsArgs({ ...TARGET, repo: 'x/../y' }, sha)).toThrow()
  })

  it('keeps only relative paths and leaves out patches too long to show', () => {
    const files = mapPullFiles([
      file('src/a.ts'),
      file('img.png', { patch: undefined, status: 'added' }),
      file('big.txt', { patch: 'x'.repeat(200_001) }),
      file('/etc/passwd'),
      file('a/../../b'),
      file('bad\u0000name'),
      file('new.ts', { status: 'renamed', previous_filename: 'old.ts' }),
      file('gone.ts', { status: 'removed', sha: 'c'.repeat(40) }),
      'nope',
    ])
    expect(files.map((f) => [f.path, f.status, f.patch === null])).toEqual([
      ['src/a.ts', 'modified', false],
      ['img.png', 'added', true],
      ['big.txt', 'modified', true],
      ['new.ts', 'renamed', false],
      ['gone.ts', 'deleted', false],
    ])
    expect(files[3]!.oldPath).toBe('old.ts')
    expect(files.map((f) => f.sha)).toEqual([null, null, null, null, 'c'.repeat(40)])
    expect(mapPullFiles([file('x.ts', { sha: 'not-a-blob' })])[0]!.sha).toBeNull()
    expect(() => mapPullFiles({ message: 'Not Found' })).toThrow()
  })

  it('offers a reply where GitHub does, and never to resolve or reopen a thread from the tab', () => {
    const thread = (canReply: boolean) =>
      ({ id: 'T', canReply, canResolve: true, canUnresolve: true }) as PullRequestDiscussionThread
    expect(replyOnlyThreads([thread(true), thread(false)])).toMatchObject([
      { canReply: true, canResolve: false, canUnresolve: false },
      { canReply: false, canResolve: false, canUnresolve: false },
    ])
  })

  it('sums the latest commit checks and names a run by its workflow', () => {
    const result = mapPullChecks({
      data: {
        repository: {
          pullRequest: {
            headRefOid: 'a'.repeat(40),
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true },
                        nodes: [
                          {
                            __typename: 'CheckRun',
                            name: 'lint',
                            status: 'COMPLETED',
                            conclusion: 'FAILURE',
                            detailsUrl: 'https://github.com/x',
                            checkSuite: { workflowRun: { workflow: { name: 'CI' } } },
                          },
                          {
                            __typename: 'StatusContext',
                            context: 'deploy',
                            state: 'PENDING',
                            targetUrl: 'javascript:alert(1)',
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    })
    expect(result.headOid).toBe('a'.repeat(40))
    expect(result.truncated).toBe(true)
    expect(result.state).toBe('failing')
    expect(result.runs.map((run) => [run.name, run.workflow, run.phase, run.url])).toEqual([
      ['lint', 'CI', 'failed', 'https://github.com/x'],
      ['deploy', null, 'running', null],
    ])
    expect(
      mapPullChecks({ data: { repository: { pullRequest: { commits: { nodes: [] } } } } }),
    ).toMatchObject({ headOid: null, state: 'none', runs: [] })
    expect(() => mapPullChecks({ errors: [{ message: 'boom' }] })).toThrow('boom')
    expect([checksStateOf('SUCCESS'), checksStateOf('ERROR'), checksStateOf(null)]).toEqual([
      'passing',
      'failing',
      'none',
    ])
  })

  it('sorts each check by where it stands, with a run awaiting approval before a running one', () => {
    const node = (name: string, status: string, conclusion: string | null) => ({
      __typename: 'CheckRun',
      name,
      status,
      conclusion,
      detailsUrl: 'https://github.com/run',
    })
    const result = mapPullChecks({
      data: {
        repository: {
          pullRequest: {
            headRefOid: 'b'.repeat(40),
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          node('ok', 'COMPLETED', 'SUCCESS'),
                          node('skip', 'COMPLETED', 'SKIPPED'),
                          node('wait', 'QUEUED', null),
                          node('gate', 'COMPLETED', 'ACTION_REQUIRED'),
                          node('build', 'IN_PROGRESS', null),
                          node('slow', 'COMPLETED', 'TIMED_OUT'),
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    })
    expect(result.runs.map((run) => [run.name, run.phase])).toEqual([
      ['slow', 'failed'],
      ['gate', 'approval'],
      ['build', 'running'],
      ['wait', 'queued'],
      ['ok', 'passed'],
      ['skip', 'skipped'],
    ])
    expect(result.state).toBe('failing')
  })

  it('trusts GitHub\u2019s sum over a list cut short, and names the runs the jobs belong to', () => {
    const job = (name: string, runId: number) => ({
      __typename: 'CheckRun',
      name,
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      checkSuite: { workflowRun: { databaseId: runId, workflow: { name: 'CI' } } },
    })
    const answer = (state: string) => ({
      data: {
        repository: {
          pullRequest: {
            headRefOid: 'c'.repeat(40),
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state,
                      contexts: {
                        pageInfo: { hasNextPage: true },
                        nodes: [
                          job('a', 30),
                          job('b', 31),
                          {
                            __typename: 'CheckRun',
                            name: 'c',
                            status: 'COMPLETED',
                            conclusion: 'SUCCESS',
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    })
    const read = readPullChecks(answer('FAILURE'))
    expect(read.checks.state).toBe('failing')
    expect(read.checks.truncated).toBe(true)
    expect([...read.runIds]).toEqual([
      [30, 'passed'],
      [31, 'passed'],
    ])
    expect(readPullChecks(answer('PENDING')).checks.state).toBe('pending')
    expect(readPullChecks(answer('SUCCESS')).checks.state).toBe('passing')
  })

  it('adds the workflow runs whose jobs the checks do not show', () => {
    const sha = 'a'.repeat(40)
    const checks = {
      headOid: sha,
      state: 'passing' as const,
      truncated: false,
      runs: [
        {
          name: 'lint',
          phase: 'passed' as const,
          workflow: 'CI',
          url: null,
          startedAt: null,
          completedAt: null,
        },
        {
          name: 'gate',
          phase: 'approval' as const,
          workflow: 'Gate',
          url: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    }
    const read = {
      checks,
      runIds: new Map<number, ReferenceCheckPhase>([
        [30, 'passed'],
        [50, 'approval'],
        [90, 'passed'],
      ]),
    }
    const run = (extra: Record<string, unknown>) => ({
      status: 'completed',
      conclusion: 'action_required',
      event: 'pull_request',
      html_url: 'https://github.com/KettuAI/Kettu/actions/runs/1',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:05:00Z',
      ...extra,
    })
    const result = withWorkflowRuns(read, {
      total_count: 11,
      workflow_runs: [
        run({ id: 10, name: 'Smoke', workflow_id: 1 }),
        run({ id: 11, name: 'Smoke', workflow_id: 1, conclusion: 'success' }),
        // A newer run of a workflow whose older run's jobs passed.
        run({ id: 32, name: 'CI', workflow_id: 3, status: 'queued', conclusion: null }),
        run({ id: 30, name: 'CI', workflow_id: 3, conclusion: 'success' }),
        // A run that failed before any job started.
        run({ id: 20, name: 'Docs', workflow_id: 2, conclusion: 'failure' }),
        run({ id: 40, name: 'Release', workflow_id: 4, conclusion: 'success' }),
        // Still running, though the one job of it listed passed: more of its jobs are to come.
        run({ id: 90, name: 'Build', workflow_id: 10, status: 'in_progress', conclusion: null }),
        run({ id: 50, name: 'Gate', workflow_id: 5 }),
        run({ id: 60, name: 'Evil', workflow_id: 6, html_url: 'javascript:alert(1)' }),
        run({ id: 61, name: 'Creds', workflow_id: 9, html_url: 'https://u:p@github.com/x' }),
        'nope',
        run({ id: 70, name: '', workflow_id: 7 }),
        run({ name: 'NoId', workflow_id: 8 }),
      ],
    })
    expect(result.runs.map((each) => [each.name, each.phase, each.run ?? false])).toEqual([
      ['Docs', 'failed', true],
      ['Creds', 'approval', true],
      ['Evil', 'approval', true],
      ['gate', 'approval', false],
      ['Smoke', 'approval', true],
      ['Build', 'running', true],
      ['CI', 'queued', true],
      ['lint', 'passed', false],
    ])
    expect(result.runs[0]!.completedAt).toBe(Date.parse('2026-01-01T00:05:00Z'))
    expect(result.runs[1]!.url).toBeNull()
    expect(result.runs[2]!.url).toBeNull()
    expect(result.runs[4]!.url).toBe('https://github.com/KettuAI/Kettu/actions/runs/1')
    expect(result.state).toBe('failing')
    expect(result.workflowsUnread).toBeUndefined()
    expect(withWorkflowRuns(read, undefined)).toEqual({ ...checks, workflowsUnread: true })
    expect(withWorkflowRuns(read, { message: 'Not Found' }).workflowsUnread).toBe(true)
    expect(withWorkflowRuns(read, { workflow_runs: [] })).toBe(checks)
    const queued = withWorkflowRuns(read, {
      workflow_runs: [run({ id: 80, name: 'Docs', workflow_id: 2, status: 'queued' })],
    })
    expect(queued.state).toBe('pending')
    expect(queued.workflowsTruncated).toBeUndefined()
    // More runs than one page are some left unread.
    const many = withWorkflowRuns(read, { total_count: 150, workflow_runs: [] })
    expect(many).toEqual({ ...checks, workflowsTruncated: true })
  })

  it('tells the jobs of two runs of one workflow apart by event and number', () => {
    const job = (runId: number) => ({
      name: 'guard',
      phase: 'passed' as const,
      workflow: 'PR Guard',
      url: null,
      startedAt: null,
      completedAt: null,
      runId,
    })
    const checks = {
      headOid: 'a'.repeat(40),
      state: 'passing' as const,
      truncated: false,
      runs: [
        job(232),
        job(233),
        {
          name: 'status',
          phase: 'passed' as const,
          workflow: null,
          url: null,
          startedAt: null,
          completedAt: null,
        },
      ],
    }
    const read = {
      checks,
      runIds: new Map<number, ReferenceCheckPhase>([
        [232, 'passed'],
        [233, 'passed'],
      ]),
    }
    const run = (id: number, event: unknown, number: unknown, extra = {}) => ({
      id,
      name: 'PR Guard',
      workflow_id: 1,
      status: 'completed',
      conclusion: 'success',
      event,
      run_number: number,
      ...extra,
    })
    // Every run passed, so none is added, yet each job still learns its run's event and number.
    const result = withWorkflowRuns(read, {
      workflow_runs: [run(233, 'pull_request', 233), run(232, 'push', 232)],
    })
    expect(result.runs.map(({ runId, event, runNumber }) => [runId, event, runNumber])).toEqual([
      [232, 'push', 232],
      [233, 'pull_request', 233],
      [undefined, undefined, undefined],
    ])
    // A run added for itself carries them as well; odd values are left out.
    const added = withWorkflowRuns(read, {
      workflow_runs: [
        run(300, 'pull_request', 7, { workflow_id: 2, conclusion: 'action_required' }),
        run(232, 'not an event!', -1),
      ],
    })
    expect(added.runs.find((each) => each.run)).toMatchObject({
      runId: 300,
      event: 'pull_request',
      runNumber: 7,
    })
    expect(added.runs.find((each) => each.runId === 232)).not.toHaveProperty('event')
    expect(added.runs.find((each) => each.runId === 232)).not.toHaveProperty('runNumber')
    // Nothing to tell leaves the checks as they were.
    expect(withWorkflowRuns(read, { workflow_runs: [run(999, 'push', 1)] })).toBe(checks)
  })

  it('reads what a pull request changes with its conversation', () => {
    const thread = mapThread(
      {
        data: {
          repository: {
            issueOrPullRequest: {
              __typename: 'PullRequest',
              url: PULL,
              title: 'T',
              pullState: 'OPEN',
              additions: 12,
              deletions: 3,
              changedFiles: 4,
              baseRefName: 'main',
              headRefName: 'feat/x',
              commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] },
            },
          },
        },
      },
      threadTargetOf(PULL)!,
    )
    expect(thread.pull).toEqual({
      base: 'main',
      head: 'feat/x',
      headOwner: null,
      additions: 12,
      deletions: 3,
      changedFiles: 4,
      checks: 'failing',
      reviewers: [],
    })
  })

  it('names who reviews a pull request and how, leaving out its author', () => {
    const avatar = 'https://avatars.githubusercontent.com/u/1?v=4'
    const thread = mapThread(
      {
        data: {
          repository: {
            issueOrPullRequest: {
              __typename: 'PullRequest',
              url: PULL,
              title: 'T',
              pullState: 'OPEN',
              author: { login: 'me' },
              isCrossRepository: true,
              headRepositoryOwner: { login: 'fork-owner' },
              baseRefName: 'main',
              headRefName: 'feat/x',
              reviewRequests: {
                nodes: [
                  { requestedReviewer: { __typename: 'User', login: 'ann', avatarUrl: avatar } },
                  { requestedReviewer: { __typename: 'Team', slug: 'core', teamName: 'Core' } },
                  { requestedReviewer: { __typename: 'Team', slug: '../x' } },
                  { requestedReviewer: { __typename: 'User', login: 'me' } },
                ],
              },
              latestReviews: {
                nodes: [
                  { state: 'APPROVED', author: { login: 'bob' } },
                  { state: 'CHANGES_REQUESTED', author: { login: 'cat' } },
                  { state: 'COMMENTED', author: { login: 'dan' } },
                  { state: 'APPROVED', author: { login: 'ann' } },
                  { state: 'DISMISSED', author: { login: 'eve' } },
                  { state: 'APPROVED', author: { login: '-bad' } },
                ],
              },
            },
          },
        },
      },
      threadTargetOf(PULL)!,
    )
    expect(thread.pull?.headOwner).toBe('fork-owner')
    expect(thread.pull?.reviewers.map((r) => [r.login, r.verdict, r.team ?? false])).toEqual([
      ['cat', 'changes_requested', false],
      ['ann', 'pending', false],
      ['core', 'pending', true],
      ['bob', 'approved', false],
      ['dan', 'commented', false],
    ])
    expect(thread.pull?.reviewers[1]!.avatarUrl).toBe(avatar)
  })

  it('reads files page by page, and only for a pull request', async () => {
    const pages = [Array.from({ length: 100 }, (_, i) => file(`f${i}.ts`)), [file('last.ts')]]
    const exec = vi.fn<Exec>(async (_file, args) => {
      const page = Number(/page=(\d+)$/.exec(args.at(-1)!)![1])
      return ok(pages[page - 1] ?? [])
    })
    const threads = createReferenceThreads(deps(exec))
    const read = await threads.pullFiles(PULL)
    expect(read.files).toHaveLength(101)
    expect(read.truncated).toBe(false)
    expect(read).not.toHaveProperty('threads')
    await threads.pullFiles(PULL)
    expect(exec).toHaveBeenCalledTimes(2)
    await threads.pullFiles(PULL, true)
    expect(exec).toHaveBeenCalledTimes(4)
    await expect(
      threads.pullFiles('https://github.com/KettuAI/Kettu/issues/14627'),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('keeps only the newest read of a part, and none begun before a clear', async () => {
    const answers: ((result: ExecResult) => void)[] = []
    const exec = vi.fn<Exec>(() => new Promise<ExecResult>((resolve) => answers.push(resolve)))
    const threads = createReferenceThreads(deps(exec))
    const older = threads.pullFiles(PULL)
    const newer = threads.pullFiles(PULL, true)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(2))
    answers[1]!(ok([file('new.ts')]))
    await newer
    answers[0]!(ok([file('old.ts')]))
    expect((await older).files[0]!.path).toBe('old.ts')
    expect((await threads.pullFiles(PULL)).files[0]!.path).toBe('new.ts')
    expect(exec).toHaveBeenCalledTimes(2)

    // A read begun before a clear, as for another account, is neither kept nor given.
    const before = threads.pullFiles(PULL, true)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(3))
    threads.clear()
    const after = threads.pullFiles(PULL)
    await vi.waitFor(() => expect(exec).toHaveBeenCalledTimes(4))
    answers[2]!(ok([file('other-account.ts')]))
    answers[3]!(ok([file('this-account.ts')]))
    await expect(before).rejects.toMatchObject({ data: { reason: 'account-changed' } })
    expect((await after).files[0]!.path).toBe('this-account.ts')
    expect((await threads.pullFiles(PULL)).files[0]!.path).toBe('this-account.ts')
    expect(exec).toHaveBeenCalledTimes(4)
  })

  it('reads the review threads apart from the files, never to resolve them', async () => {
    const exec = vi.fn<Exec>(async () => ok(THREADS))
    const threads = createReferenceThreads(deps(exec))
    const read = await threads.pullThreads(PULL)
    expect(read.truncated).toBe(false)
    expect(read.threads[0]).toMatchObject({
      path: 'src/a.ts',
      line: 3,
      canResolve: false,
      canUnresolve: false,
    })
    expect(exec.mock.calls[0]![1]).toContain('graphql')
    await threads.pullThreads(PULL)
    expect(exec).toHaveBeenCalledTimes(1)
    await expect(
      threads.pullThreads('https://github.com/KettuAI/Kettu/issues/14627'),
    ).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('adds the head commit workflow runs to the checks, and keeps the checks without them', async () => {
    const sha = 'd'.repeat(40)
    const checks = {
      data: {
        repository: {
          pullRequest: {
            headRefOid: sha,
            commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [] } } } }] },
          },
        },
      },
    }
    const runs = {
      workflow_runs: [
        {
          id: 9,
          name: 'CI',
          workflow_id: 1,
          status: 'completed',
          conclusion: 'action_required',
          html_url: 'https://github.com/KettuAI/Kettu/actions/runs/9',
        },
      ],
    }
    let restFails = false
    const exec = vi.fn<Exec>(async (_file, args) => {
      if (args.includes('graphql')) return ok(checks)
      if (restFails) {
        return {
          code: 1,
          stdout: '',
          stderr: 'HTTP 403: Resource not accessible',
          failure: null,
          message: '',
        }
      }
      return ok(runs)
    })
    const d = deps(exec)
    const threads = createReferenceThreads(d)
    const read = await threads.pullChecks(PULL)
    expect(exec.mock.calls[1]![1].at(-1)).toBe(
      `repos/KettuAI/Kettu/actions/runs?head_sha=${sha}&per_page=100`,
    )
    expect(read.state).toBe('pending')
    expect(read.runs).toMatchObject([{ name: 'CI', phase: 'approval', run: true }])
    restFails = true
    const again = await threads.pullChecks(PULL, true)
    expect(again).toMatchObject({ state: 'none', runs: [], workflowsUnread: true })
    expect(d.markGhSignedOut).not.toHaveBeenCalled()
  })
})
