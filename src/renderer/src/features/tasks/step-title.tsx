// Shared adaptive step title badge: immutable system prefix (`shrink-0`, never clipped first)
// paired with truncating Agent-generated or user-renamed dynamic suffix (`min-w-0 truncate`), or
// "Left out" in its place.

import { useTranslation } from 'react-i18next'
import { cn } from '@renderer/lib/utils'
import type { StepTitleParts } from './use-step-title'

export function StepTitleDisplay({
  parts,
  className,
  badgeClassName,
  suffixClassName,
}: {
  parts: StepTitleParts
  className?: string
  badgeClassName?: string
  suffixClassName?: string
}) {
  const { t } = useTranslation('tasks')
  return (
    <span
      className={cn('inline-flex min-w-0 max-w-full items-center gap-1.5', className)}
      title={parts.full}
    >
      {parts.badge && (
        <span
          data-step-prefix=""
          className={cn(
            'inline-flex h-4.5 shrink-0 items-center whitespace-nowrap rounded bg-subtle px-1.25 text-[calc(11px*var(--ui-scale))] font-medium text-secondary tabular-nums',
            parts.skipped && 'text-tertiary',
            badgeClassName,
          )}
        >
          {parts.badge}
        </span>
      )}
      {parts.skipped ? (
        <span className="min-w-0 flex-1 truncate text-small text-tertiary">
          {t('state.skipped')}
        </span>
      ) : parts.suffix ? (
        <span
          dir="auto"
          className={cn(
            'min-w-0 flex-1 truncate',
            !parts.hasDynamicTitle && 'text-tertiary',
            suffixClassName,
          )}
        >
          {parts.suffix}
        </span>
      ) : null}
    </span>
  )
}
