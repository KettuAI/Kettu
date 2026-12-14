import { describe, expect, it } from 'vitest'
import {
  isReferenceCacheStale,
  REFERENCE_NETWORK_ERROR_RETRY_MS,
  type ReferenceCacheStalenessInput,
} from './git'

function baseInput(
  overrides: Partial<ReferenceCacheStalenessInput> = {},
): ReferenceCacheStalenessInput {
  return {
    now: 100_000,
    staleMs: 15_000,
    inFlight: false,
    ghReady: true,
    loadedAt: undefined,
    failedAt: undefined,
    pullRequestState: undefined,
    issueState: undefined,
    stackState: undefined,
    stackUnavailable: undefined,
    errorKind: undefined,
    ...overrides,
  }
}

describe('isReferenceCacheStale', () => {
  it('reloads a failed network reference after the short cooldown even when never loaded before', () => {
    const failedAt = 100_000
    expect(
      isReferenceCacheStale(
        baseInput({
          now: failedAt + REFERENCE_NETWORK_ERROR_RETRY_MS - 1,
          failedAt,
          errorKind: 'network',
        }),
      ),
    ).toBe(false)

    expect(
      isReferenceCacheStale(
        baseInput({
          now: failedAt + REFERENCE_NETWORK_ERROR_RETRY_MS,
          failedAt,
          errorKind: 'network',
        }),
      ),
    ).toBe(true)

    // Fallback when errorKind is network without a recorded failure timestamp.
    expect(
      isReferenceCacheStale(
        baseInput({
          now: failedAt + 1_000,
          failedAt: undefined,
          errorKind: 'network',
        }),
      ),
    ).toBe(true)
  })

  it('never starts a duplicate reload while a request is already in flight', () => {
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 200_000,
          failedAt: 100_000,
          errorKind: 'network',
          inFlight: true,
        }),
      ),
    ).toBe(false)
  })

  it('keeps permanent not-found and unreadable errors non-stale on hover', () => {
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 500_000,
          failedAt: 100_000,
          errorKind: 'not-found',
        }),
      ),
    ).toBe(false)

    expect(
      isReferenceCacheStale(
        baseInput({
          now: 500_000,
          failedAt: 100_000,
          errorKind: 'unreadable',
        }),
      ),
    ).toBe(false)
  })

  it('reloads gh-missing and gh-signed-out errors once gh becomes ready', () => {
    expect(isReferenceCacheStale(baseInput({ errorKind: 'gh-signed-out', ghReady: false }))).toBe(
      false,
    )
    expect(isReferenceCacheStale(baseInput({ errorKind: 'gh-signed-out', ghReady: true }))).toBe(
      true,
    )
    expect(isReferenceCacheStale(baseInput({ errorKind: 'gh-missing', ghReady: true }))).toBe(true)
  })

  it('preserves staleness rules for open vs closed PRs, issues, and stacks', () => {
    // Open PR refreshes after staleMs, but respects network failure cooldown right after a failed refresh.
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 120_000,
          loadedAt: 100_000,
          pullRequestState: 'open',
        }),
      ),
    ).toBe(true)
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 122_000,
          loadedAt: 100_000,
          failedAt: 120_000,
          pullRequestState: 'open',
          errorKind: 'network',
        }),
      ),
    ).toBe(false)
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 125_000,
          loadedAt: 100_000,
          failedAt: 120_000,
          pullRequestState: 'open',
          errorKind: 'network',
        }),
      ),
    ).toBe(true)

    // Merged/closed PRs and closed issues never become stale.
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 500_000,
          loadedAt: 100_000,
          pullRequestState: 'merged',
          errorKind: 'network',
        }),
      ),
    ).toBe(false)
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 500_000,
          loadedAt: 100_000,
          issueState: 'completed',
          errorKind: 'network',
        }),
      ),
    ).toBe(false)

    // Open issue and timeout-unavailable stack reload after staleMs.
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 115_000,
          loadedAt: 100_000,
          issueState: 'open',
        }),
      ),
    ).toBe(true)
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 115_000,
          loadedAt: 100_000,
          stackUnavailable: 'timeout',
        }),
      ),
    ).toBe(true)
    expect(
      isReferenceCacheStale(
        baseInput({
          now: 500_000,
          loadedAt: 100_000,
          stackUnavailable: 'not-found',
        }),
      ),
    ).toBe(false)
  })
})
