import { describe, expect, it } from 'vitest'
import { requestsSummaryMetric, type RequestTokens } from './model-requests'

function makeTokens(overrides: Partial<RequestTokens> = {}): RequestTokens {
  return {
    input: 1_000,
    cacheRead: 5_000,
    cacheWrite: null,
    cacheWrite1h: null,
    output: 600,
    reasoning: null,
    ...overrides,
  }
}

describe('requestsSummaryMetric', () => {
  it('shows reasoning totals for antigravity when costUsd is null and reasoning tokens exist', () => {
    expect(
      requestsSummaryMetric({
        source: 'antigravity',
        costUsd: null,
        tokens: makeTokens({ reasoning: 4_200 }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: 4_200 })

    expect(
      requestsSummaryMetric({
        source: 'antigravity',
        costUsd: null,
        tokens: makeTokens({ reasoning: 0 }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: 0 })
  })

  it('falls back to empty cost cell for antigravity when both costUsd and reasoning are null', () => {
    expect(
      requestsSummaryMetric({
        source: 'antigravity',
        costUsd: null,
        tokens: makeTokens({ reasoning: null }),
      }),
    ).toEqual({ kind: 'cost', costUsd: null })

    expect(
      requestsSummaryMetric({
        source: 'antigravity',
        costUsd: null,
        tokens: null,
      }),
    ).toEqual({ kind: 'cost', costUsd: null })
  })

  it('always renders reasoning for codex regardless of reasoning or cost availability', () => {
    expect(
      requestsSummaryMetric({
        source: 'codex',
        costUsd: null,
        tokens: makeTokens({ reasoning: 1_500 }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: 1_500 })

    expect(
      requestsSummaryMetric({
        source: 'codex',
        costUsd: null,
        tokens: makeTokens({ reasoning: null }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: null })

    expect(
      requestsSummaryMetric({
        source: 'codex',
        costUsd: 1.25,
        tokens: makeTokens({ reasoning: 900 }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: 900 })
  })

  it('preserves reported costUsd when present even if reasoning tokens are also recorded', () => {
    for (const source of ['claude', 'pi', 'opencode', 'cline'] as const) {
      expect(
        requestsSummaryMetric({
          source,
          costUsd: 0.42,
          tokens: makeTokens({ reasoning: 1_200 }),
        }),
      ).toEqual({ kind: 'cost', costUsd: 0.42 })
    }

    expect(
      requestsSummaryMetric({
        source: 'claude',
        costUsd: 0,
        tokens: makeTokens({ reasoning: 300 }),
      }),
    ).toEqual({ kind: 'cost', costUsd: 0 })
  })

  it('shows reasoning for non-codex sources when costUsd is null and reasoning is present', () => {
    expect(
      requestsSummaryMetric({
        source: 'pi',
        costUsd: null,
        tokens: makeTokens({ reasoning: 850 }),
      }),
    ).toEqual({ kind: 'reasoning', tokens: 850 })
  })
})
