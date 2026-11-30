import { describe, expect, it } from 'vitest'
import { isAutoFixEligible, sanitizeAutoFixSummary } from './autofix'
import type { PullRequest } from './git'

function makePr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    url: 'https://github.com/acme/repo/pull/42',
    owner: 'acme',
    repo: 'repo',
    number: 42,
    title: 'Fix test',
    state: 'open',
    head: 'feat/fix',
    base: 'main',
    headOid: 'abc1234',
    checks: {
      state: 'none',
      passed: 0,
      failed: 0,
      pending: 0,
      runs: [],
    },
    review: null,
    mergeable: 'clean',
    updatedAt: 1,
    author: null,
    createdAt: 1,
    mergedAt: null,
    closedAt: null,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    ...overrides,
  }
}

describe('isAutoFixEligible', () => {
  it('rejects null and non-open pull requests', () => {
    expect(isAutoFixEligible(null)).toBe(false)
    expect(isAutoFixEligible(undefined)).toBe(false)
    for (const state of ['draft', 'closed', 'merged'] as const) {
      expect(
        isAutoFixEligible(
          makePr({
            state,
            checks: { state: 'failing', passed: 0, failed: 1, pending: 0, runs: [] },
            review: 'changes_requested',
          }),
        ),
      ).toBe(false)
    }
  })

  it('rejects open pull requests with zero CI runs and no requested changes', () => {
    expect(isAutoFixEligible(makePr())).toBe(false)
    expect(isAutoFixEligible(makePr({ review: 'approved' }))).toBe(false)
    expect(isAutoFixEligible(makePr({ review: 'review_required' }))).toBe(false)
  })

  it('rejects open pull requests whose checks pass without requested changes', () => {
    const passingRun = {
      name: 'ci',
      outcome: 'passed' as const,
      url: null,
      startedAt: null,
      completedAt: null,
    }
    expect(
      isAutoFixEligible(
        makePr({
          checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [passingRun] },
          review: 'approved',
        }),
      ),
    ).toBe(false)
    expect(
      isAutoFixEligible(
        makePr({
          checks: { state: 'passing', passed: 1, failed: 0, pending: 0, runs: [passingRun] },
          review: null,
        }),
      ),
    ).toBe(false)
  })

  it('allows open pull requests that have pending/failing CI, requested changes, or active CI under review', () => {
    expect(
      isAutoFixEligible(
        makePr({ checks: { state: 'pending', passed: 0, failed: 0, pending: 1, runs: [] } }),
      ),
    ).toBe(true)
    expect(
      isAutoFixEligible(
        makePr({ checks: { state: 'failing', passed: 0, failed: 1, pending: 0, runs: [] } }),
      ),
    ).toBe(true)
    expect(isAutoFixEligible(makePr({ review: 'changes_requested' }))).toBe(true)
    expect(
      isAutoFixEligible(
        makePr({
          checks: {
            state: 'passing',
            passed: 1,
            failed: 0,
            pending: 0,
            runs: [
              {
                name: 'ci',
                outcome: 'passed',
                url: null,
                startedAt: null,
                completedAt: null,
              },
            ],
          },
          review: 'review_required',
        }),
      ),
    ).toBe(true)
  })
})

describe('sanitizeAutoFixSummary', () => {
  it('normalizes whitespace and truncates safely', () => {
    expect(sanitizeAutoFixSummary('   ')).toBeNull()
    expect(sanitizeAutoFixSummary('line 1\n  line\t2')).toBe('line 1 line 2')
    expect(sanitizeAutoFixSummary('abcdef', 5)).toBe('ab...')
  })
})
