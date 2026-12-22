// The small bars of the usage tile and of the figures: one amount a period. What holds them reads
// the one under the pointer, in place of a tooltip.

import type { CSSProperties } from 'react'
import type { BarReading } from './bar-reading'

/** The bars, the last period's in the accent color, as is the one being read. */
export function Bars({ values, reading }: { values: readonly number[]; reading: BarReading }) {
  const { at, onPointerMove, onPointerLeave } = reading
  const n = values.length
  const max = Math.max(0, ...values)
  const gap = n > 60 ? 0.5 : n > 31 ? 1 : 2
  return (
    <span
      aria-hidden
      className="k-u-spark"
      data-reading={at !== null || undefined}
      style={{ '--n': n, '--gap': `${gap}px` } as CSSProperties}
      onPointerMove={onPointerMove}
      onPointerLeave={onPointerLeave}
    >
      {values.map((value, i) => (
        <i
          key={i}
          style={value > 0 ? { height: `${Math.max(6, (value / max) * 100).toFixed(1)}%` } : {}}
          data-none={value > 0 ? undefined : ''}
          data-last={i === n - 1 || undefined}
          data-on={i === at || undefined}
        />
      ))}
      {at !== null && (
        <span
          className="k-u-spark__guide"
          style={{ left: `${(at / n) * 100}%`, width: `${100 / n}%` }}
        />
      )}
    </span>
  )
}
