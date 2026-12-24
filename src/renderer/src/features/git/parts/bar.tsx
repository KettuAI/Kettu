import type { ComponentProps, ReactNode } from 'react'
import { Alert02Icon, CancelCircleIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'

/** A strip of window gray along an edge of the page, with a line where the page begins. */
export function GitBar({
  dock,
  className,
  ...props
}: ComponentProps<'div'> & { dock: 'top' | 'bottom' }) {
  return <div data-dock={dock} className={cn('kg-bar', className)} {...props} />
}

const TONE = {
  bad: { ink: 'text-danger', icon: CancelCircleIcon },
  warn: { ink: 'text-warning', icon: Alert02Icon },
} as const

/** One line under the header: what stopped, and at most one button that gets past it. */
export function GitNotice({
  icon,
  tone,
  action,
  children,
}: {
  icon?: IconSvgElement
  tone: keyof typeof TONE
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <GitBar dock="top" role="status" className="kg-notice">
      <Glyph icon={icon ?? TONE[tone].icon} size={14} className={cn('shrink-0', TONE[tone].ink)} />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
      {action}
    </GitBar>
  )
}

/** A section's name over its rows, with its action at the end. */
export function GitSection({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('kg-section', className)} {...props} />
}
