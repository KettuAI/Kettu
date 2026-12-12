// The small mark a run shows before its time, plus the live running elapsed badge.

import { Cancel01Icon, CheckmarkCircle02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RunStatus } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { useSeconds } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { runningFor } from './model'

/** The dot that says work is going on; never the only sign of it. */
export function RunningDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('relative grid size-3.5 shrink-0 place-items-center', className)}
    >
      <span className="absolute inset-0 rounded-full bg-info/25 motion-safe:animate-ping" />
      <span className="size-1.5 rounded-full bg-info" />
    </span>
  )
}

/**
 * Live running indicator using Kettu's native 3x3 TurnDots (--attention) and a second-accurate
 * elapsed duration pill (e.g. "Running · 1m 18s").
 */
export function RunningBadge({
  status,
  since,
}: {
  status: 'starting' | 'running'
  since: number | null
}) {
  const { t } = useTranslation('routines')
  const now = useSeconds()
  const label =
    status === 'starting'
      ? t('state.starting')
      : since === null
        ? t('state.running')
        : t('row.running', { duration: runningFor(since, now) })
  return (
    <span className="k-run-badge">
      <TurnDots
        phase={status === 'starting' ? 'thinking' : 'working'}
        className="text-(--attention)"
      />
      <span className="k-run-badge__text k-num">{label}</span>
    </span>
  )
}

export function RunMark({ status }: { status: RunStatus }) {
  switch (status) {
    case 'succeeded':
      return <Icon icon={CheckmarkCircle02Icon} size={14} />
    case 'failed':
    case 'timed_out':
      return <Icon icon={Cancel01Icon} size={14} />
    case 'waiting':
      return <span aria-hidden data-kettu-slot="status-dot" className="k-rs__dot" />
    case 'running':
      // A turn's 3x3 dot matrix, as the session's own status line shows its agent at work.
      return <TurnDots phase="working" className="text-(--attention)" />
    case 'starting':
      // Native 3x3 TurnDots while the session initializes instead of a circular spinner.
      return <TurnDots phase="thinking" className="text-(--attention)" />
    case 'cancelled':
    case 'interrupted':
    case 'skipped':
      return <span aria-hidden className="k-run__skip" />
    case 'queued':
      return null
  }
}
