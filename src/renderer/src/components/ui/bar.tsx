import { memo, type ComponentProps, type CSSProperties } from 'react'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'

export type BarLevel = 'ok' | 'warn' | 'bad'

const FILL: Record<BarLevel, string> = {
  ok: 'var(--limit-ok)',
  warn: 'var(--limit-warn)',
  bad: 'var(--limit-bad)',
}

const within = (value: number, most: number): number => Math.min(most, Math.max(0, value))

type BarProps = Omit<ComponentProps<'span'>, 'children' | 'role'> & {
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
}

/**
 * How much of a whole is used or done, as a filled bar. It takes the room it is given; where it
 * stands sets `--bar-height`, `--bar-track` and `--bar-fill` for a look of its own.
 */
export function Bar(props: BarProps) {
  const of = useUiPart('ui.bar')
  return of ? <ThemedBar of={of} {...props} /> : <KettuBar {...props} />
}

const LEVEL = { ok: 'ok', warn: 'high', bad: 'full' } as const

/** What a bar shows, apart from what goes on its element. */
const read = ({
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
}: BarProps) => ({
  percent: value === null ? null : Math.max(least, within(value, 100)),
  className: className ?? '',
  element: {
    'data-slot': 'bar',
    'data-kettu-slot': 'progress',
    ...(label === undefined
      ? { 'aria-hidden': true }
      : {
          role: kind,
          'aria-label': label,
          'aria-valuemin': 0,
          'aria-valuemax': max,
          'aria-valuenow': now === null ? undefined : Math.round(within(now, max)),
        }),
    ...props,
    style: level ? ({ '--bar-fill': FILL[level], ...style } as CSSProperties) : style,
  },
})

const ThemedBar = memo(function ThemedBar({
  of,
  ...bar
}: BarProps & { of: ActiveComponent<'ui.bar'> }) {
  const { percent, className, element } = read(bar)
  return (
    <Themed
      of={of}
      data={{
        value: percent === null ? undefined : percent / 100,
        level: bar.level && LEVEL[bar.level],
        label: bar.label,
      }}
      fallback={<KettuBar {...bar} />}
      root={{ render: <span {...element} className={`block ${className}`} /> }}
    />
  )
})

function KettuBar(bar: BarProps) {
  const { percent, className, element } = read(bar)
  // Joined by hand, so a page without the class merger can use it too.
  return (
    <span
      {...element}
      className={`block h-[var(--bar-height,4px)] overflow-hidden rounded-full bg-[var(--bar-track,var(--bg-subtle))] ${className}`}
    >
      <i
        className={`block h-full rounded-[inherit] bg-[var(--bar-fill,var(--control-on))] transition-[width] duration-(--duration-base) motion-reduce:transition-none ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
        style={percent === null ? undefined : { width: `${percent}%` }}
      />
    </span>
  )
}
