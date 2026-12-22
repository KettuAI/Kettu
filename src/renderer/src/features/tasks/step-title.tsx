// Shared adaptive step title badge: immutable system prefix (`shrink-0`, never clipped first)
// paired with truncating Agent-generated or user-renamed dynamic suffix (`min-w-0 truncate`).

import { cn } from '@renderer/lib/utils'
import type { ResolvedStepTitle } from '@shared/workflow-step-title'

export function StepTitleDisplay({
  parts,
  className,
  badgeClassName,
  suffixClassName,
}: {
  parts: ResolvedStepTitle
  className?: string
  badgeClassName?: string
  suffixClassName?: string
}) {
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
            badgeClassName,
          )}
        >
          {parts.badge}
        </span>
      )}
      {parts.suffix && (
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
      )}
    </span>
  )
}
