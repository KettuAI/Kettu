// Shared threshold and policy helpers for next-message (Tab) suggestion generation so Agent Host
// gating and the renderer's context usage popover never drift.

/**
 * Context token threshold at or above which fork-based next-message suggestions are skipped to
 * avoid disproportionate token spend on long-context sessions.
 */
export const FORK_SUGGESTION_CONTEXT_LIMIT = 80_000

/** Why next-message suggestion generation was skipped after an eligible turn. */
export type SuggestionSkippedReason = 'context_limit' | 'plan_limit'

export type ForkSuggestionDecision = 'run' | SuggestionSkippedReason

/**
 * Decides whether a fork-route next-message suggestion should run or be skipped for an eligible
 * visible turn. Context strictly below `FORK_SUGGESTION_CONTEXT_LIMIT` (e.g. 79,999) still runs;
 * at or above the limit (e.g. 80,000) skips with `'context_limit'`.
 */
export function decideForkSuggestion(input: {
  contextUsed: number
  nearPlanLimit: boolean
}): ForkSuggestionDecision {
  if (input.contextUsed >= FORK_SUGGESTION_CONTEXT_LIMIT) return 'context_limit'
  if (input.nearPlanLimit) return 'plan_limit'
  return 'run'
}

/**
 * Whether the context usage popover should display the long-context Tab-suggestion skip note.
 * Keeps older hosts (without `skippedReason`), disabled settings, post-compaction states, and
 * non-fork routes free of false positives.
 */
export function shouldShowSuggestionContextSkipNote(input: {
  promptSuggestionsEnabled: boolean
  skippedReason: SuggestionSkippedReason | null | undefined
  contextUsed: number | null | undefined
  usagePending?: boolean
}): boolean {
  if (!input.promptSuggestionsEnabled) return false
  if (input.skippedReason !== 'context_limit') return false
  if (input.usagePending) return false
  return typeof input.contextUsed === 'number' && input.contextUsed >= FORK_SUGGESTION_CONTEXT_LIMIT
}
