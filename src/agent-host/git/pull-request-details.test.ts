import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { GitLabRepository, GitStatus, PullRequest } from '@shared/git'
import { readFileDiff } from './details'
import { createExec, type Exec, type ExecResult } from './exec'
import { extractJobIdFromUrl, mapPullRequest } from './github'
import {
  extractAnnotationOutput,
  extractCheckFailureOutput,
  MAX_OUTPUT_CHARS,
  MAX_OUTPUT_LINE_CHARS,
  MAX_OUTPUT_LINES,
  readCheckFailures,
  readPullRequestFiles,
} from './pull-request-details'

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test Author',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
}

function ok(stdout: string, stderr = ''): ExecResult {
  return { code: 0, stdout, stderr, failure: null, message: stderr }
}

function fail(code = 1, stderr = 'error'): ExecResult {
  return { code, stdout: '', stderr, failure: null, message: stderr }
}

describe('pull request reviewers and check failure output extraction', () => {
  it('maps GitHub reviewers from reviewRequests and latestReviews and redacts StatusContext descriptions', () => {
    const pr = mapPullRequest({
      url: 'https://github.com/acme/repo/pull/24',
      title: 'feat(refund): lock order',
      state: 'OPEN',
      isDraft: false,
      headRefName: 'feat/refund',
      baseRefName: 'main',
      headRefOid: 'a'.repeat(40),
      author: { login: 'lin', name: 'Lin Chen' },
      reviewRequests: [
        { __typename: 'User', login: 'mia', name: 'Mia Zhou' },
        { __typename: 'User', login: 'recheck', name: 'Recheck User' },
        { __typename: 'Team', slug: 'payments', name: 'Payments' },
      ],
      latestReviews: [
        { author: { login: 'sam', name: 'Sam Park' }, state: 'CHANGES_REQUESTED' },
        { author: { login: 'alex', name: 'Alex Wu' }, state: 'APPROVED' },
        { author: { login: 'recheck', name: 'Recheck User' }, state: 'APPROVED' },
        { author: { login: 'lin', name: 'Lin Chen' }, state: 'COMMENTED' },
      ],
      statusCheckRollup: [
        {
          __typename: 'StatusContext',
          context: 'deploy',
          state: 'FAILURE',
          description: 'Failed with token ghp_1234567890abcdef123456',
          targetUrl: 'https://ci.example.com/builds/1',
        },
      ],
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'CHANGES_REQUESTED',
      updatedAt: '2026-12-24T10:00:00Z',
    })

    expect(pr.reviewers).toEqual([
      { login: 'sam', name: 'Sam Park', verdict: 'changes_requested' },
      { login: 'mia', name: 'Mia Zhou', verdict: 'pending' },
      { login: 'payments', name: 'Payments', verdict: 'pending', team: true },
      { login: 'recheck', name: 'Recheck User', verdict: 'pending' },
      { login: 'alex', name: 'Alex Wu', verdict: 'approved' },
    ])
    expect(pr.checks.runs[0]?.summary).toBe('Failed with token [REDACTED_TOKEN]')
  })

  it('extracts job IDs only from valid GitHub Actions job URLs', () => {
    expect(extractJobIdFromUrl('https://github.com/acme/repo/actions/runs/5165/job/15965854')).toBe(
      '15965854',
    )
    expect(extractJobIdFromUrl('https://github.com/acme/repo/runs/998877')).toBe('998877')
    expect(extractJobIdFromUrl('https://github.com/acme/repo/actions/runs/5165')).toBeNull()
    expect(extractJobIdFromUrl('https://example.com/job/123')).toBeNull()
  })

  it('extracts concise redacted error lines from annotations and raw CI logs', () => {
    expect(
      extractAnnotationOutput([
        {
          annotation_level: 'failure',
          path: '.github',
          start_line: 1,
          message: 'Process completed with exit code 1.',
        },
        {
          annotation_level: 'failure',
          path: 'src/orders/refund.test.ts',
          start_line: 18,
          message: 'expected 2 to have a length of 1\nAuthorization: Bearer top-secret-token',
        },
      ]),
    ).toBe('orders/refund.test.ts:18\nexpected 2 to have a length of 1')

    const ghaLog = [
      'unit\tRun tests\t2026-12-24T10:00:01.000Z \u001b[31mFAIL tests/refund.test.ts:18\u001b[0m',
      'unit\tRun tests\t2026-12-24T10:00:01.001Z expected 2 to have a length of 1 TOKEN=ghp_1234567890abcdef',
      'unit\tRun tests\t2026-12-24T10:00:01.002Z ##[error]Process completed with exit code 1.',
    ].join('\n')
    const out = extractCheckFailureOutput(ghaLog)
    expect(out).toBe(
      'FAIL tests/refund.test.ts:18\nexpected 2 to have a length of 1 TOKEN=[REDACTED]',
    )
  })

  it('redacts Authorization headers, GitHub/GitLab tokens, and secrets in check failure output', () => {
    const samples = [
      {
        input: 'Error: request failed with Authorization: Bearer secret-bearer-12345',
        forbidden: ['secret-bearer-12345'],
        expected: '[REDACTED]',
      },
      {
        input: 'Error: Authorization: Basic dXNlcjpwYXNz failed with 401',
        forbidden: ['dXNlcjpwYXNz'],
        expected: '[REDACTED]',
      },
      {
        input: 'Error: PRIVATE-TOKEN: my-gitlab-header-secret rejected',
        forbidden: ['my-gitlab-header-secret'],
        expected: '[REDACTED]',
      },
      {
        input: 'Error: GitHub token ghp_1234567890abcdef1234 and gho_abcdef1234567890 leaked',
        forbidden: ['ghp_1234567890abcdef1234', 'gho_abcdef1234567890'],
        expected: '[REDACTED_TOKEN]',
      },
      {
        input: 'Error: fine-grained github_pat_1234567890abcdef123456 rejected',
        forbidden: ['github_pat_1234567890abcdef123456'],
        expected: '[REDACTED_TOKEN]',
      },
      {
        input: 'Error: GitLab token glpat-abcdef1234567890 and glrt-0987654321fedcba expired',
        forbidden: ['glpat-abcdef1234567890', 'glrt-0987654321fedcba'],
        expected: '[REDACTED_TOKEN]',
      },
      {
        input: 'Error: clone https://ci:super-secret@git.example.com/team/app.git failed',
        forbidden: ['super-secret'],
        expected: '[REDACTED]',
      },
      {
        input: 'Error: API_KEY="my-secret-api-key" failed verification',
        forbidden: ['my-secret-api-key'],
        expected: '[REDACTED]',
      },
    ]

    for (const sample of samples) {
      const fromLog = extractCheckFailureOutput(sample.input)
      expect(fromLog).not.toBeNull()
      expect(fromLog).toContain(sample.expected)
      for (const secret of sample.forbidden) {
        expect(fromLog).not.toContain(secret)
      }

      const fromAnnotation = extractAnnotationOutput([
        { annotation_level: 'failure', path: '.github', start_line: 0, message: sample.input },
      ])
      expect(fromAnnotation).not.toBeNull()
      expect(fromAnnotation).toContain(sample.expected)
      for (const secret of sample.forbidden) {
        expect(fromAnnotation).not.toContain(secret)
      }
    }
  })

  it('caps check failure output to at most two lines and bounded character lengths', () => {
    const longSingle = `Error: ${'x'.repeat(400)}`
    const singleOut = extractCheckFailureOutput(longSingle)!
    expect(singleOut.length).toBeLessThanOrEqual(MAX_OUTPUT_LINE_CHARS)
    expect(singleOut.endsWith('…')).toBe(true)

    const longPaired = [
      `FAIL ${'deep/'.repeat(40)}refund.test.ts:18`,
      `AssertionError: ${'y'.repeat(400)}`,
    ].join('\n')
    const pairedOut = extractCheckFailureOutput(longPaired)!
    const pairedLines = pairedOut.split('\n')
    expect(pairedLines.length).toBeLessThanOrEqual(MAX_OUTPUT_LINES)
    expect(pairedOut.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
    for (const line of pairedLines) {
      expect(line.length).toBeLessThanOrEqual(MAX_OUTPUT_LINE_CHARS)
    }

    const manyAnnotationLines = extractAnnotationOutput([
      {
        annotation_level: 'failure',
        path: '.github',
        start_line: 0,
        message: Array.from({ length: 10 }, (_, i) => `line ${i}: ${'z'.repeat(200)}`).join('\n'),
      },
    ])!
    expect(manyAnnotationLines.split('\n').length).toBeLessThanOrEqual(MAX_OUTPUT_LINES)
    expect(manyAnnotationLines.length).toBeLessThanOrEqual(MAX_OUTPUT_CHARS)
  })

  it('reads GitHub check failure annotations and falls back to job logs', async () => {
    const pr: PullRequest = {
      url: 'https://github.com/acme/repo/pull/24',
      owner: 'acme',
      repo: 'repo',
      number: 24,
      title: 'Test',
      state: 'open',
      head: 'feat/refund',
      base: 'main',
      headOid: 'a'.repeat(40),
      checks: {
        state: 'failing',
        passed: 2,
        failed: 2,
        pending: 0,
        runs: [
          {
            name: 'unit',
            outcome: 'failed',
            url: 'https://github.com/acme/repo/actions/runs/100/job/200',
            startedAt: null,
            completedAt: null,
          },
          {
            name: 'lint',
            outcome: 'failed',
            url: 'https://github.com/acme/repo/actions/runs/100/job/201',
            startedAt: null,
            completedAt: null,
          },
        ],
      },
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
    const exec: Exec = async (_file, args) => {
      if (args.includes('repos/acme/repo/check-runs/200/annotations?per_page=10')) {
        return ok(
          JSON.stringify([
            {
              annotation_level: 'failure',
              path: 'src/refund.test.ts',
              start_line: 18,
              message: 'expected 2 to have a length of 1',
            },
          ]),
        )
      }
      if (args.includes('repos/acme/repo/check-runs/201/annotations?per_page=10')) {
        return ok('[]')
      }
      if (args.includes('--job') && args.includes('201')) {
        return ok('lint\tCheck\t2026-12-24T10:00:00.000Z src/guard.ts:4 error Unexpected any\n')
      }
      return fail()
    }
    const failures = await readCheckFailures(exec, '/tmp', pr, null, {})
    expect(failures).toEqual([
      {
        name: 'unit',
        url: 'https://github.com/acme/repo/actions/runs/100/job/200',
        output: 'src/refund.test.ts:18\nexpected 2 to have a length of 1',
      },
      {
        name: 'lint',
        url: 'https://github.com/acme/repo/actions/runs/100/job/201',
        output: 'src/guard.ts:4 error Unexpected any',
      },
    ])
  })

  it('reads GitLab failed pipeline job traces', async () => {
    const gitlab: GitLabRepository = {
      host: 'gitlab.example.com',
      webOrigin: 'https://gitlab.example.com',
      glabHost: 'gitlab.example.com',
      namespace: 'team',
      repo: 'app',
    }
    const pr: PullRequest = {
      provider: 'gitlab',
      url: 'https://gitlab.example.com/team/app/-/merge_requests/5',
      owner: 'team',
      repo: 'app',
      number: 5,
      title: 'MR',
      state: 'open',
      head: 'feat/refund',
      base: 'main',
      headOid: 'a'.repeat(40),
      pipelineId: 88,
      checks: {
        state: 'failing',
        passed: 0,
        failed: 1,
        pending: 0,
        runs: [
          { name: 'Pipeline', outcome: 'failed', url: null, startedAt: null, completedAt: null },
        ],
      },
      review: null,
      mergeable: 'blocked',
      updatedAt: 0,
      author: null,
      createdAt: 0,
      mergedAt: null,
      closedAt: null,
      additions: 0,
      deletions: 0,
      changedFiles: 1,
    }
    const exec: Exec = async (file, args) => {
      if (file !== 'glab') return fail()
      if (args.at(-1) === 'projects/team%2Fapp/pipelines/88/jobs?scope[]=failed&per_page=10') {
        return ok(
          JSON.stringify([
            { id: 501, name: 'unit', web_url: 'https://gitlab.example.com/team/app/-/jobs/501' },
          ]),
        )
      }
      if (args.at(-1) === 'projects/team%2Fapp/jobs/501/trace') {
        return ok(
          'refund.test.ts:18\nexpected 2 to have a length of 1\nERROR: Job failed: exit code 1\n',
        )
      }
      return fail()
    }
    const failures = await readCheckFailures(exec, '/tmp', pr, gitlab, {})
    expect(failures).toEqual([
      {
        name: 'unit',
        url: 'https://gitlab.example.com/team/app/-/jobs/501',
        output: 'refund.test.ts:18\nexpected 2 to have a length of 1',
      },
    ])
  })
})

describe('readPullRequestFiles and two-ref readFileDiff', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('computes changed files across multiple PR commits and reads two-ref diffs against baseOid', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kettu-pr-files-')))
    const repo = path.join(root, 'repo')
    const runner = createExec(() => ENV)
    cleanups.push(async () => {
      await runner.killAll()
      await rm(root, { recursive: true, force: true })
    })

    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: ENV })
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'src/a.ts'), 'export const a = 1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    const baseOid = git('rev-parse', 'HEAD')

    git('checkout', '-q', '-b', 'feat/multi')
    await writeFile(path.join(repo, 'src/a.ts'), 'export const a = 2\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'first')

    await writeFile(path.join(repo, 'src/a.ts'), 'export const a = 3\n')
    await writeFile(path.join(repo, 'src/b.ts'), 'export const b = 1\n')
    git('add', '-A')
    git('commit', '-q', '-m', 'second')
    const headOid = git('rev-parse', 'HEAD')

    const status: GitStatus = {
      projectPath: repo,
      repo: { root: repo, gitDir: path.join(repo, '.git') },
      head: { branch: 'feat/multi', oid: headOid, detached: false },
      upstream: null,
      base: null,
      changes: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, insertions: 0, deletions: 0 },
      operation: null,
      commits: [],
      remote: null,
      defaultBranch: 'main',
      push: null,
      lastFetchedAt: null,
      updatedAt: 0,
      stale: false,
    }
    const pr: PullRequest = {
      url: 'https://github.com/acme/repo/pull/24',
      owner: 'acme',
      repo: 'repo',
      number: 24,
      title: 'Multi commit',
      state: 'open',
      head: 'feat/multi',
      base: 'main',
      headOid,
      checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [] },
      review: null,
      mergeable: 'clean',
      updatedAt: 0,
      author: null,
      createdAt: 0,
      mergedAt: null,
      closedAt: null,
      additions: 2,
      deletions: 1,
      changedFiles: 2,
    }

    const prFiles = await readPullRequestFiles(runner.exec, repo, pr, status, null, ENV)
    expect(prFiles.baseOid).toBe(baseOid)
    expect(prFiles.headOid).toBe(headOid)
    expect(prFiles.files.map((f) => ({ path: f.path, status: f.status }))).toEqual([
      { path: 'src/a.ts', status: 'modified' },
      { path: 'src/b.ts', status: 'added' },
    ])

    // Two-ref diff compares baseOid (a = 1) against headOid (a = 3), not first parent (a = 2).
    const diff = await readFileDiff(
      runner.exec,
      repo,
      'src/a.ts',
      null,
      headOid,
      false,
      undefined,
      baseOid,
    )
    expect(diff.oldText).toBe('export const a = 1\n')
    expect(diff.newText).toBe('export const a = 3\n')
  })
})
