import type { ComponentProps, ReactNode } from 'react'
import type { IconSvgElement } from '@hugeicons/react'
import { Button } from '@renderer/components/ui/button'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { gitButtonClass } from './button-class'

/** Holds a tooltip for a button that may be disabled, which gets no pointer events of its own. */
function Told({ tip, children }: { tip: ReactNode; children: ReactNode }) {
  if (!tip) return children
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>{children}</TooltipTrigger>
      <TooltipContent>{tip}</TooltipContent>
    </Tooltip>
  )
}

/**
 * A Git button. It stays where it is when it cannot run, gray with the reason in its tooltip, and
 * keeps its width while it runs: the spinner takes the icon's place, or the label's without one.
 */
export function GitButton({
  icon,
  label,
  primary = false,
  inRow = false,
  busy = false,
  disabled = false,
  reason,
  tip,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'variant' | 'size' | 'children' | 'className'> & {
  icon?: IconSvgElement
  label: ReactNode
  /** The one light-blue button of its place. */
  primary?: boolean
  inRow?: boolean
  /** Its own write is running. */
  busy?: boolean
  /** Why it cannot run, shown on hover while it is disabled. */
  reason?: string | null
  /** What it does, when the label does not say it all. */
  tip?: ReactNode
  className?: string
}) {
  return (
    <Told tip={disabled && !busy && reason ? reason : tip}>
      <Button
        variant={primary ? 'default' : 'outline'}
        size="sm"
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        className={cn(
          gitButtonClass(primary, inRow),
          'relative',
          busy && 'disabled:opacity-100',
          className,
        )}
        {...props}
      >
        {icon && (busy ? <Spinner className="size-3.5" /> : <Glyph icon={icon} size={14} />)}
        <span className={cn('truncate', busy && !icon && 'invisible')}>{label}</span>
        {busy && !icon && (
          <span className="absolute inset-0 grid place-items-center">
            <Spinner className="size-3.5" />
          </span>
        )}
      </Button>
    </Told>
  )
}

/** An icon alone, named by its tooltip: 28 px in a toolbar, 24 px in a row. */
export function GitIconButton({
  icon,
  label,
  inRow = false,
  busy = false,
  disabled = false,
  reason,
  className,
  ...props
}: Omit<ComponentProps<typeof Button>, 'variant' | 'size' | 'children' | 'className'> & {
  icon: IconSvgElement
  label: string
  inRow?: boolean
  busy?: boolean
  reason?: string | null
  className?: string
}) {
  const size = inRow ? 13 : 15
  return (
    <Told tip={disabled && !busy && reason ? reason : label}>
      <Button
        variant="quiet"
        size={inRow ? 'icon-xs' : 'icon-sm'}
        aria-label={label}
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        className={cn(
          'rounded-(--git-button-radius) text-tertiary',
          busy && 'disabled:opacity-100',
          className,
        )}
        {...props}
      >
        {busy ? (
          <Spinner className={inRow ? 'size-3.25' : 'size-3.75'} />
        ) : (
          <Glyph icon={icon} size={size} />
        )}
      </Button>
    </Told>
  )
}
