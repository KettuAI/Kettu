import { use, type ComponentProps, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { LinkSquare02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react'
import { ThemedEmpty } from '@renderer/components/ui/empty'
import { Kbd } from '@renderer/components/ui/kbd'
import { RingSpinner } from '@renderer/components/ui/spinner'
import { FILL, Turning } from '@renderer/components/ui/turning'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useUiPart } from '@renderer/components/ui/ui-part'
import { cn } from '@renderer/lib/utils'
import { PaneTitleContext } from './pane-title'

/** A hugeicons glyph at the shell's stroke. */
export function PaneIcon({
  icon,
  size = 15,
  className,
  spin,
}: {
  icon: IconSvgElement
  size?: number
  className?: string
  /** A class whose animation turns the glyph. */
  spin?: string
}) {
  if (spin) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden
        className={cn('shrink-0', className)}
      >
        <Turning spin={spin}>
          <HugeiconsIcon icon={icon} strokeWidth={1.9} style={FILL} />
        </Turning>
      </svg>
    )
  }
  return (
    <HugeiconsIcon
      icon={icon}
      size={size}
      strokeWidth={1.9}
      aria-hidden
      className={cn('shrink-0', className)}
    />
  )
}

/** An icon button in a side pane: 28 px, its glyph muted until hovered or pressed. */
export function PanelButton({
  label,
  shortcut,
  pressed,
  busy,
  disabled,
  unavailable,
  skipAutoSave,
  size = 'icon-sm',
  className,
  onClick,
  onMouseDown,
  children,
}: {
  label: string
  shortcut?: string
  pressed?: boolean
  busy?: boolean
  disabled?: boolean
  /** Dimmed and without effect, yet still focusable, so the keyboard's focus stays on it. */
  unavailable?: boolean
  /** Prevents editor blur auto-save when clicking this toolbar button (e.g. Revert). */
  skipAutoSave?: boolean
  /** 28 px, or 24 px where a row is short. */
  size?: 'icon-xs' | 'icon-sm'
  className?: string
  onClick: () => void
  onMouseDown?: ComponentProps<'button'>['onMouseDown']
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            aria-pressed={pressed}
            aria-busy={busy || undefined}
            disabled={disabled}
            aria-disabled={unavailable || undefined}
            data-skip-autosave={skipAutoSave || undefined}
            onMouseDown={onMouseDown}
            onClick={unavailable ? undefined : onClick}
            className={cn(
              'kp-tool app-region-no-drag',
              size === 'icon-xs' && 'kp-tool--sm',
              className,
            )}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {shortcut && <Kbd>{shortcut}</Kbd>}
      </TooltipContent>
    </Tooltip>
  )
}

/** What a tab of the side panel shows, under the row of tabs: its context bar, then its content. */
export function PaneBody({ className, children, ...props }: ComponentProps<'div'>) {
  return (
    <div className={cn('kp-tabpane', className)} {...props}>
      {children}
    </div>
  )
}

/** At a button's corner: what it opens is in a window of its own. */
export function AwayCorner() {
  return (
    <span aria-hidden className="kp-bar-away">
      <PaneIcon icon={LinkSquare02Icon} size={9} />
    </span>
  )
}

/**
 * The context bar under the row of tabs: where the selected tab is on the left, its own tools on
 * the right. In a window of the pane's own, both stand in the title row.
 */
export function PaneContext({
  tools,
  className,
  children,
}: {
  tools?: ReactNode
  className?: string
  children?: ReactNode
}) {
  const title = use(PaneTitleContext)
  if (title) {
    return (
      <>
        {title.place && createPortal(children, title.place)}
        {title.tools && createPortal(tools, title.tools)}
      </>
    )
  }
  return (
    <div className={cn('kp-ctx', className)}>
      <div className="kp-ctx__main">{children}</div>
      {tools && <div className="kp-ctx__tools">{tools}</div>}
    </div>
  )
}

/** A pane's empty or waiting state, in its middle. */
export function PaneEmpty({
  icon,
  title,
  text,
  className,
  children,
}: {
  icon?: ReactNode
  title: ReactNode
  text?: ReactNode
  className?: string
  children?: ReactNode
}) {
  const themed = useUiPart('ui.empty')
  const drawn = (
    <div data-kettu-slot="empty" className={cn('kp-empty', className)}>
      {icon && <span className="kp-empty__icon">{icon}</span>}
      <b>{title}</b>
      {text && <p>{text}</p>}
      {children}
    </div>
  )
  if (!themed) return drawn
  return (
    <ThemedEmpty
      of={themed}
      icon={icon}
      title={title}
      text={text}
      actions={children}
      className={className}
      fallback={drawn}
    />
  )
}

/** The spinner a pane shows while something starts. */
export function PaneSpinner({ className }: { className?: string }) {
  return (
    <RingSpinner
      aria-hidden
      className={cn('border-(--border-default) border-t-(--text-tertiary)', className)}
    />
  )
}
