import type { SVGProps } from 'react'

const share = (value: number): number => Math.min(1, Math.max(0, value))

/**
 * How much of a whole is used, as a ring filled clockwise from the top. Its colors are
 * `--ring-fill`, the text's own unless set, and `--ring-track`. `look="pie"` fills a wedge on a
 * tinted disc, which a short arc cannot be taken for a spinner by; `look="arc"` is the upper half.
 */
export function Ring({
  value,
  size = 14,
  width = 2,
  open = 0,
  look = 'ring',
  className,
  ...props
}: Omit<SVGProps<SVGSVGElement>, 'width' | 'height' | 'viewBox' | 'open'> & {
  /** 0 to 1. */
  value: number
  /** Its width in pixels. */
  size?: number
  /** The width of its stroke. */
  width?: number
  /** The share of the turn left open at the bottom, as on a gauge. */
  open?: number
  look?: 'ring' | 'pie' | 'arc'
}) {
  const filled = share(value)
  const pie = look === 'pie'
  const gap = look === 'arc' ? 0.5 : open
  const stroke = pie ? size * 0.47 : width
  const r = pie ? stroke / 2 : (size - stroke) / 2
  const around = 2 * Math.PI * r
  const room = around * (1 - gap)
  const middle = size / 2
  const at = {
    cx: middle,
    cy: middle,
    r,
    fill: 'none',
    strokeWidth: stroke,
    transform: `rotate(${gap > 0 ? 90 + gap * 180 : -90} ${middle} ${middle})`,
  }
  const height = look === 'arc' ? middle + stroke / 2 : size
  return (
    <svg
      aria-hidden
      data-slot="ring"
      viewBox={`0 0 ${size} ${height}`}
      width={size}
      height={height}
      className={`shrink-0 ${className ?? ''}`}
      {...props}
    >
      {pie ? (
        <circle
          cx={middle}
          cy={middle}
          r={size * 0.47}
          className="fill-current opacity-(--ring-tint)"
        />
      ) : (
        <circle
          {...at}
          strokeLinecap="round"
          strokeDasharray={gap > 0 ? `${room} ${around}` : undefined}
          className="stroke-[var(--ring-track,color-mix(in_srgb,currentColor_15%,transparent))]"
        />
      )}
      {filled > 0 && (
        <circle
          {...at}
          strokeLinecap={pie || (filled === 1 && gap === 0) ? 'butt' : 'round'}
          strokeDasharray={`${room * filled} ${around}`}
          className="stroke-[var(--ring-fill,currentColor)] transition-[stroke-dasharray] duration-(--duration-slow) ease-out-quint motion-reduce:transition-none"
        />
      )}
    </svg>
  )
}

/**
 * A ring with a piece for each step, clockwise from the top, each in the color its class gives.
 * Past twelve steps the pieces join.
 */
export function StepRing({
  steps,
  size = 14,
  className,
}: {
  /** The class of each step's stroke, in order. */
  steps: readonly string[]
  size?: number
  className?: string
}) {
  const count = steps.length
  const gap = count > 12 ? 0 : 0.2
  const point = (angle: number): string =>
    `${(8 + 6 * Math.cos(angle)).toFixed(2)} ${(8 + 6 * Math.sin(angle)).toFixed(2)}`
  return (
    <svg
      aria-hidden
      data-slot="step-ring"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      className={`shrink-0 fill-none ${className ?? ''}`}
    >
      {steps.map((step, i) => {
        const look = `[stroke-linecap:round] [stroke-width:2.4] ${step}`
        if (count === 1) return <circle key={i} cx="8" cy="8" r="6" className={look} />
        const from = (i / count) * 2 * Math.PI - Math.PI / 2 + gap
        const to = ((i + 1) / count) * 2 * Math.PI - Math.PI / 2 - gap
        return (
          <path
            key={i}
            d={`M${point(from)} A6 6 0 ${to - from > Math.PI ? 1 : 0} 1 ${point(to)}`}
            className={look}
          />
        )
      })}
    </svg>
  )
}
