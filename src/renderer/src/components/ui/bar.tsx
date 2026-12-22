import type { ComponentProps, CSSProperties } from 'react'

export type BarLevel = 'ok' | 'warn' | 'bad'

const FILL: Record<BarLevel, string> = {
  ok: 'var(--limit-ok)',
  warn: 'var(--limit-warn)',
  bad: 'var(--limit-bad)',
}

const within = (value: number, most: number): number => Math.min(most, Math.max(0, value))

/**
 * How much of a whole is used or done, as a filled bar. It takes the room it is given; where it
 * stands sets `--bar-height`, `--bar-track` and `--bar-fill` for a look of its own.
 */
export function Bar({
  value,
  least = 0,
  level,
  label,
  kind = 'progressbar',
  now = value,
  max = 100,
  className,
  style,
  ...props
}: Omit<ComponentProps<'span'>, 'children' | 'role'> & {
  /** The percent filled; null while work runs that says nothing of how far it is. */
  value: number | null
  /** The least that is filled, so work that has just begun shows. */
  least?: number
  /** Colors it as a plan limit at that level. */
  level?: BarLevel
  /** Its name for a screen reader. Without one, what stands beside the bar says the same. */
  label?: string
  kind?: 'progressbar' | 'meter'
  /** What a screen reader hears when it is not the percent, out of `max`. */
  now?: number | null
  max?: number
}) {
  const said =
    label === undefined
      ? { 'aria-hidden': true }
      : {
          role: kind,
          'aria-label': label,
          'aria-valuemin': 0,
          'aria-valuemax': max,
          'aria-valuenow': now === null ? undefined : Math.round(within(now, max)),
        }
  // Joined by hand, so a page without the class merger can use it too.
  return (
    <span
      data-slot="bar"
      data-kettu-slot="progress"
      {...said}
      {...props}
      className={`block h-[var(--bar-height,4px)] overflow-hidden rounded-full bg-[var(--bar-track,var(--bg-subtle))] ${className ?? ''}`}
      style={level ? ({ '--bar-fill': FILL[level], ...style } as CSSProperties) : style}
    >
      <i
        className={`block h-full rounded-[inherit] bg-[var(--bar-fill,var(--control-on))] transition-[width] duration-(--duration-base) motion-reduce:transition-none ${value === null ? 'w-1/3 animate-pulse' : ''}`}
        style={value === null ? undefined : { width: `${Math.max(least, within(value, 100))}%` }}
      />
    </span>
  )
}
