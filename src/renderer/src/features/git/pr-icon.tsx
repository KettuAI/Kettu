import {
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  UserCheck01Icon,
  UserIcon,
  UserRemove01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { PullRequest, PullRequestState } from '@shared/git'
import { Spinner } from '@renderer/components/ui/spinner'
import { cn } from '@renderer/lib/utils'

/** The steps of the icon scale these icons are drawn at. */
export type IconSize = 12 | 13 | 14 | 16

const ICON_SIZE = { 12: 'size-3', 13: 'size-3.25', 14: 'size-3.5', 16: 'size-4' } as const
const STROKE = 1.9

const STATE = {
  open: {
    Icon: GitPullRequestIcon,
    color: 'text-success',
    prLabel: 'pr.icon.open',
    mrLabel: 'mr.icon.open',
  },
  draft: {
    Icon: GitPullRequestDraftIcon,
    color: 'text-icon',
    prLabel: 'pr.icon.draft',
    mrLabel: 'mr.icon.draft',
  },
  merged: {
    Icon: GitMergeIcon,
    color: 'text-merged',
    prLabel: 'pr.icon.merged',
    mrLabel: 'mr.icon.merged',
  },
  closed: {
    Icon: GitPullRequestClosedIcon,
    color: 'text-danger',
    prLabel: 'pr.icon.closed',
    mrLabel: 'mr.icon.closed',
  },
} as const

/** A pull/merge request's state icon in its state's color; `null` is the neutral icon without CLI. */
export function PrIcon({
  state,
  kind = 'pr',
  size = 14,
  className,
}: {
  state: PullRequestState | null
  kind?: 'pr' | 'mr'
  size?: IconSize
  className?: string
}) {
  const { t } = useTranslation('git')
  if (!state) {
    return (
      <HugeiconsIcon
        icon={GitPullRequestIcon}
        size={size}
        strokeWidth={STROKE}
        role="img"
        aria-label={t(kind === 'mr' ? 'mr.icon.none' : 'pr.icon.none')}
        className={cn('shrink-0 text-icon', ICON_SIZE[size], className)}
      />
    )
  }
  const { Icon, color, prLabel, mrLabel } = STATE[state]
  return (
    <HugeiconsIcon
      icon={Icon}
      size={size}
      strokeWidth={STROKE}
      role="img"
      aria-label={t(kind === 'mr' ? mrLabel : prLabel)}
      className={cn('shrink-0', ICON_SIZE[size], color, className)}
    />
  )
}

const REVIEW = {
  approved: { Icon: UserCheck01Icon, color: 'text-success' },
  changes_requested: { Icon: UserRemove01Icon, color: 'text-danger' },
  review_required: { Icon: UserIcon, color: 'text-icon' },
} as const

/** A review decision's icon in its color, beside the words that name it. */
export function ReviewIcon({
  review,
  size = 12,
}: {
  review: NonNullable<PullRequest['review']>
  size?: IconSize
}) {
  const { Icon, color } = REVIEW[review]
  return (
    <HugeiconsIcon
      icon={Icon}
      size={size}
      strokeWidth={STROKE}
      aria-hidden
      className={cn('shrink-0', ICON_SIZE[size], color)}
    />
  )
}

const CHECKS = {
  passing: { Icon: CheckmarkCircle02Icon, color: 'text-success', label: 'pr.checks.passing' },
  failing: { Icon: CancelCircleIcon, color: 'text-danger', label: 'pr.checks.failing' },
} as const

/** The checks' worst state; checks still running turn, as running work does. */
export function ChecksIcon({
  state,
  size = 12,
}: {
  state: PullRequest['checks']['state']
  size?: IconSize
}) {
  const { t } = useTranslation('git')
  if (state === 'none') return null
  if (state === 'pending') {
    return (
      <Spinner
        role="img"
        aria-label={t('pr.checks.pending')}
        className={cn('shrink-0 text-info', ICON_SIZE[size])}
      />
    )
  }
  const { Icon, color, label } = CHECKS[state]
  return (
    <HugeiconsIcon
      icon={Icon}
      size={size}
      strokeWidth={STROKE}
      role="img"
      aria-label={t(label)}
      className={cn('shrink-0', ICON_SIZE[size], color)}
    />
  )
}
