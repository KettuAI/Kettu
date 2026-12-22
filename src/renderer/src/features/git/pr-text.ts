import type { PullRequest, PullRequestState } from '@shared/git'
import { i18n } from '@renderer/lib/i18n'
import type { WaitingVariant } from './next-step'

const STATE_KEY = {
  open: 'git:pr.state.open',
  draft: 'git:pr.state.draft',
  merged: 'git:pr.state.merged',
  closed: 'git:pr.state.closed',
} as const

/** The words for a review decision, in the `git` namespace. */
export const REVIEW_KEY = {
  approved: 'pr.review.approved',
  changes_requested: 'pr.review.changesRequested',
  review_required: 'pr.review.reviewRequired',
} as const

/** A pull request state in the interface language; the caller re-renders through `useTranslation`. */
export function prStateText(state: PullRequestState): string {
  return i18n.t(STATE_KEY[state])
}

/** A card's title and the line under it for a pull request that cannot merge yet. */
export function waitingWords(
  pr: Pick<PullRequest, 'base' | 'number'>,
  variant: WaitingVariant,
): { title: string; note: string } {
  if (variant === 'queue' || variant === 'queued') {
    return {
      title: i18n.t(`git:merge.queueTitle.${variant}`),
      note: i18n.t(`git:merge.blocker.${variant}`),
    }
  }
  return {
    title: i18n.t(`git:next.waiting.${variant}.title`, { base: pr.base, number: pr.number }),
    note: i18n.t(`git:next.waiting.${variant}.note`),
  }
}

/** "7 passed · 1 pending · 2 failed", without the counts that are none. */
export function checkCountText(checks: PullRequest['checks']): string {
  return [
    checks.passed > 0 && i18n.t('git:pr.checkCount.passed', { count: checks.passed }),
    checks.pending > 0 && i18n.t('git:pr.checkCount.pending', { count: checks.pending }),
    checks.failed > 0 && i18n.t('git:pr.checkCount.failed', { count: checks.failed }),
  ]
    .filter(Boolean)
    .join(' · ')
}

/** The tint of a pull request state's pill. */
export const BADGE: Record<PullRequestState, string> = {
  open: 'bg-success/12 text-success',
  draft: 'bg-selected text-secondary',
  merged: 'bg-merged/12 text-merged',
  closed: 'bg-danger/11 text-danger',
}

export const REVIEW_BADGE = {
  approved: 'bg-success/12 text-success',
  changes_requested: 'bg-danger/11 text-danger',
  review_required: 'bg-warning/13 text-warning',
} as const
