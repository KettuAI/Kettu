import { homedir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PullRequest } from '@shared/git'
import type { Exec } from './exec'
import {
  classifyCheckFailure,
  extractRunIdFromUrl,
  logFailedArgs,
  mapBranchPullRequests,
  mapPullRequest,
  mapPullRequestReviewContext,
  parseFailedRunLog,
  redactSensitiveLog,
  reviewContextArgs,
} from './github'
import { createGitService } from './service'

describe('AutoFix GitHub parsing and sanitization', () => {
  it('extracts run IDs only from valid GitHub Actions run URLs', () => {
    expect(
      extractRunIdFromUrl('https://github.com/acme/repo/actions/runs/987654321/job/12345'),
    ).toBe('987654321')
    expect(extractRunIdFromUrl('https://github.com/acme/repo/actions/runs/42')).toBe('42')
    expect(extractRunIdFromUrl('https://vercel.com/acme/deploy/123')).toBeNull()
    expect(extractRunIdFromUrl(null)).toBeNull()
  })

  it('builds safe gh arguments for failed run logs and GraphQL review context', () => {
    expect(logFailedArgs('acme', 'kettu', '123456')).toEqual([
      'run',
      'view',
      '123456',
      '--repo',
      'acme/kettu',
      '--log-failed',
    ])
    expect(() => logFailedArgs('acme', 'kettu', 'not-a-number')).toThrow()
    expect(reviewContextArgs('acme', 'kettu', 42)).toContain('number=42')
    expect(() => reviewContextArgs('acme', 'kettu', 0)).toThrow()
  })

  it('redacts tokens, bearer headers, AWS keys, and env secrets from logs', () => {
    const raw = [
      'Authorization: Bearer super-secret-jwt-token',
      'TOKEN=ghp_1234567890abcdef123456',
      'OPENAI_API_KEY="sk-abcdef1234567890abcdef"',
      'AWS_KEY=AKIAIOSFODNN7EXAMPLE',
      'github_pat_1234567890abcdefghij',
      'error TS2322: Type string is not assignable to type number.',
    ].join('\n')

    const redacted = redactSensitiveLog(raw)
    expect(redacted).not.toContain('super-secret-jwt-token')
    expect(redacted).not.toContain('ghp_1234567890abcdef123456')
    expect(redacted).not.toContain('sk-abcdef1234567890abcdef')
    expect(redacted).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(redacted).not.toContain('github_pat_1234567890abcdefghij')
    expect(redacted).toContain('error TS2322')
  })

  it('classifies CI check failure kinds and summarizes parsed run logs', () => {
    expect(classifyCheckFailure('Typecheck', 'error TS2304: Cannot find name Foo')).toBe(
      'typecheck',
    )
    expect(classifyCheckFailure('Lint', 'eslint failed with 2 errors')).toBe('lint')
    expect(classifyCheckFailure('Unit Tests', 'FAIL src/shared/autofix.test.ts')).toBe('test')
    expect(classifyCheckFailure('Build', 'vite build failed during rollup bundle')).toBe('build')
    expect(classifyCheckFailure('Misc', 'process exited with code 1')).toBe('unknown')

    const parsed = parseFailedRunLog(
      'CI / typecheck',
      'https://github.com/acme/repo/actions/runs/555',
      '555',
      '\u001b[31mTOKEN=ghp_secret1234567890\nerror TS2345: Bad arg\u001b[0m',
    )
    expect(parsed.kind).toBe('typecheck')
    expect(parsed.runId).toBe('555')
    expect(parsed.summary).toContain('error TS2345: Bad arg')
    expect(parsed.logExcerpt).not.toContain('ghp_secret1234567890')
  })

  it('parses headRefOid in mapPullRequest and never marks draft PRs as failing in branch mapping', () => {
    const openPr = mapPullRequest({
      url: 'https://github.com/acme/repo/pull/10',
      title: 'Fix bug',
      state: 'OPEN',
      isDraft: false,
      headRefName: 'fix/bug',
      baseRefName: 'main',
      headRefOid: 'deadbeef1234',
      statusCheckRollup: [],
      reviewDecision: null,
      mergeStateStatus: 'CLEAN',
      updatedAt: '2026-01-01T00:00:00Z',
    })
    expect(openPr.headOid).toBe('deadbeef1234')

    const branches = mapBranchPullRequests([
      {
        number: 11,
        title: 'Draft PR',
        state: 'OPEN',
        isDraft: true,
        url: 'https://github.com/acme/repo/pull/11',
        headRefName: 'feat/wip',
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
      },
      {
        number: 12,
        title: 'Open PR',
        state: 'OPEN',
        isDraft: false,
        url: 'https://github.com/acme/repo/pull/12',
        headRefName: 'feat/ready',
        statusCheckRollup: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }],
      },
    ])
    expect(branches.get('feat/wip')?.failing).toBe(false)
    expect(branches.get('feat/ready')?.failing).toBe(true)
  })

  it('filters resolved review threads and preserves unresolved threads, reviews, and comments', () => {
    const context = mapPullRequestReviewContext({
      data: {
        repository: {
          pullRequest: {
            headRefOid: 'cafebabe',
            reviews: {
              nodes: [
                {
                  id: 'REV_1',
                  state: 'CHANGES_REQUESTED',
                  body: 'Please handle empty state.',
                  submittedAt: '2026-01-02T00:00:00Z',
                  author: { login: 'reviewer1' },
                },
              ],
            },
            reviewThreads: {
              nodes: [
                {
                  id: 'TH_RESOLVED',
                  isResolved: true,
                  isOutdated: false,
                  path: 'src/a.ts',
                  line: 10,
                  startLine: null,
                  comments: {
                    nodes: [{ id: 'C1', body: 'Already fixed', author: { login: 'reviewer1' } }],
                  },
                },
                {
                  id: 'TH_OPEN',
                  isResolved: false,
                  isOutdated: false,
                  path: 'src/b.ts',
                  line: 25,
                  startLine: 20,
                  comments: {
                    nodes: [
                      { id: 'C2', body: 'Null guard missing here', author: { login: 'reviewer1' } },
                    ],
                  },
                },
              ],
            },
            comments: {
              nodes: [
                {
                  id: 'IC_1',
                  body: 'Also rerun pnpm test please.',
                  createdAt: '2026-01-03T00:00:00Z',
                  author: { login: 'reviewer2' },
                },
              ],
            },
          },
        },
      },
    })

    expect(context.headOid).toBe('cafebabe')
    expect(context.latestReviews).toHaveLength(1)
    expect(context.reviewThreads).toHaveLength(1)
    expect(context.reviewThreads[0]?.id).toBe('TH_OPEN')
    expect(context.reviewThreads[0]?.path).toBe('src/b.ts')
    expect(context.issueComments).toHaveLength(1)
  })
})

describe('GitService independent AutoFix PR watch poll pool', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('polls watched PR URL with url first and homedir cwd, and stops when non-open', async () => {
    vi.useFakeTimers()
    const url = 'https://github.com/acme/repo/pull/77'
    const calls: Array<{ args: readonly string[]; cwd: string | undefined }> = []
    let pollCount = 0

    const exec: Exec = async (_cmd, args, opts) => {
      calls.push({ args, cwd: opts?.cwd })
      pollCount += 1
      return {
        code: 0,
        stdout: JSON.stringify({
          url,
          number: 77,
          title: 'Watch poll regression test',
          state: pollCount === 1 ? 'OPEN' : 'MERGED',
          isDraft: false,
          headRefName: 'feat/77',
          baseRefName: 'main',
          headRefOid: 'abc123',
          statusCheckRollup: [],
          reviewDecision: 'CHANGES_REQUESTED',
          mergeStateStatus: 'CLEAN',
          updatedAt: '2026-11-30T00:00:00Z',
        }),
        stderr: '',
        failure: null,
        message: '',
      }
    }

    const service = createGitService({ env: process.env, log: () => {} }, { exec })
    const emitted: PullRequest[] = []
    service.onAutoFixPullRequest((pr) => emitted.push(pr))

    service.watchAutoFixPullRequest(url, '/tmp/demo-repo')

    await vi.advanceTimersByTimeAsync(15_100)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toContain(url)
    expect(calls[0]!.cwd).toBe(homedir())
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.state).toBe('open')

    await vi.advanceTimersByTimeAsync(45_100)
    expect(calls).toHaveLength(2)
    expect(emitted).toHaveLength(2)
    expect(emitted[1]!.state).toBe('merged')

    // Non-open PR must stop the poll pool automatically
    await vi.advanceTimersByTimeAsync(60_000)
    expect(calls).toHaveLength(2)

    await service.dispose()
  })
})
