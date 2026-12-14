import { describe, expect, it } from 'vitest'
import {
  decideForkSuggestion,
  FORK_SUGGESTION_CONTEXT_LIMIT,
  shouldShowSuggestionContextSkipNote,
} from './prompt-suggestions'

describe('decideForkSuggestion', () => {
  it('runs fork suggestions strictly below the 80k context limit when plan quota allows', () => {
    expect(
      decideForkSuggestion({
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT - 1,
        nearPlanLimit: false,
      }),
    ).toBe('run')
  })

  it('skips with context_limit at and above the 80k threshold', () => {
    expect(
      decideForkSuggestion({
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT,
        nearPlanLimit: false,
      }),
    ).toBe('context_limit')
    expect(
      decideForkSuggestion({
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT + 14_000,
        nearPlanLimit: false,
      }),
    ).toBe('context_limit')
    expect(
      decideForkSuggestion({
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT,
        nearPlanLimit: true,
      }),
    ).toBe('context_limit')
  })

  it('skips with plan_limit below 80k when near the plan limit', () => {
    expect(
      decideForkSuggestion({
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT - 1,
        nearPlanLimit: true,
      }),
    ).toBe('plan_limit')
  })
})

describe('shouldShowSuggestionContextSkipNote', () => {
  it('shows when enabled, host reported context_limit, and context is at or above threshold', () => {
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: 'context_limit',
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT,
        usagePending: false,
      }),
    ).toBe(true)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: 'context_limit',
        contextUsed: 94_000,
      }),
    ).toBe(true)
  })

  it('hides when disabled, below threshold, pending compaction, or no context_limit reason', () => {
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: false,
        skippedReason: 'context_limit',
        contextUsed: 94_000,
      }),
    ).toBe(false)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: 'context_limit',
        contextUsed: FORK_SUGGESTION_CONTEXT_LIMIT - 1,
      }),
    ).toBe(false)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: 'context_limit',
        contextUsed: 94_000,
        usagePending: true,
      }),
    ).toBe(false)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: null,
        contextUsed: 94_000,
      }),
    ).toBe(false)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: undefined,
        contextUsed: 94_000,
      }),
    ).toBe(false)
    expect(
      shouldShowSuggestionContextSkipNote({
        promptSuggestionsEnabled: true,
        skippedReason: 'plan_limit',
        contextUsed: 94_000,
      }),
    ).toBe(false)
  })
})
