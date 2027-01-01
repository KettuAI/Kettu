import { memo, type CSSProperties, type SVGProps } from 'react'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import type { ActiveComponent } from '@renderer/features/theme-components/active'
import { Themed } from '@renderer/features/theme-components/themed'
import { useUiPart } from './ui-part'

const share = (value: number): number => Math.min(1, Math.max(0, value))

type RingProps = Omit<SVGProps<SVGSVGElement>, 'ref' | 'width' | 'height' | 'viewBox' | 'open'> & {
  /** 0 to 1. */
  value: number
  /** Its width in pixels. */
  size?: number
  /** The width of its stroke. */
  width?: number
  /** The share of the turn left open at the bottom, as on a gauge. */
  open?: number
  look?: 'ring' | 'pie' | 'arc'
}

/**
 * How much of a whole is used, as a ring filled clockwise from the top. Its colors are
 * `--ring-fill`, the text's own unless set, and `--ring-track`. `look="pie"` fills a wedge on a
 * tinted disc, which a short arc cannot be taken for a spinner by; `look="arc"` is the upper half.
 */
export function Ring(props: RingProps) {
  const of = useUiPart('ui.ring')
  return of ? <ThemedRing of={of} {...props} /> : <KettuRing {...props} />
}

const ThemedRing = memo(function ThemedRing({
  of,
  ...ring
}: RingProps & { of: ActiveComponent<'ui.ring'> }) {
  const { value, size = 14, width = 2, open = 0, look = 'ring', className, style } = ring
  return (
    <Themed
      of={of}
      data={{ value: share(value), size, width, gap: look === 'arc' ? 0.5 : open, look }}
      fallback={<KettuRing {...ring} />}
      root={{
        render: (
          <span
            aria-hidden
            data-slot="ring"
            className={`inline-flex shrink-0 ${className ?? ''}`}
            style={style}
          />
        ),
      }}
    />
  )
})

function KettuRing({
  value,
  size = 14,
  width = 2,
  open = 0,
  look = 'ring',
  className,
  ...props
}: RingProps) {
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

export interface RingStep {
  state: 'done' | 'running' | 'needs_you' | 'error' | 'waiting' | 'off'
  /** The class of its stroke. */
  look: string
}
interface StepRingProps {
  /** In order. */
  steps: readonly RingStep[]
  /** `segments` draws one separated arc per step; `track` draws one continuous ring with a done tick. */
  look?: 'segments' | 'track'
  size?: number
  /** Half the space between two segments, in radians. */
  gap?: number
  className?: string
}

/**
 * A ring with a piece for each step, clockwise from the top, each in the color its class gives.
 * Past twelve steps the pieces join. With `look="track"`, it draws one continuous ring without gaps
 * and swaps to a green tick once every step is done; themes replacing `ui.steps` still get the same data.
 */
export function StepRing(props: StepRingProps) {
  const of = useUiPart('ui.steps')
  const fallback =
    props.look === 'track' ? <KettuTrackStepRing {...props} /> : <KettuStepRing {...props} />
  if (!of) return fallback
  const { steps, size = 14, className } = props
  return (
    <Themed
      of={of}
      data={{
        size,
        count: steps.length,
        done: steps.filter((step) => step.state === 'done').length,
        steps: steps.map(({ state }) => ({ state })),
      }}
      fallback={fallback}
      root={{
        render: (
          <span
            aria-hidden
            data-slot="step-ring"
            className={`inline-flex shrink-0 ${className ?? ''}`}
          />
        ),
      }}
    />
  )
}

const TRACK_RING_CIRCUMFERENCE = 2 * Math.PI * 6

function trackRingDash(shareValue: number): string {
  return `${(TRACK_RING_CIRCUMFERENCE * shareValue).toFixed(2)} ${shareValue >= 1 ? 0 : 60}`
}

function KettuTrackStepRing({ steps, size = 14, className }: StepRingProps) {
  const count = steps.length
  const done = steps.filter((step) => step.state === 'done').length
  const active = steps.filter(
    (step) => step.state === 'running' || step.state === 'needs_you' || step.state === 'off',
  ).length
  const allDone = count > 0 && done === count
  const tone = allDone
    ? 'done'
    : steps.some((step) => step.state === 'needs_you')
      ? 'waiting'
      : steps.some((step) => step.state === 'running')
        ? 'running'
        : steps.some((step) => step.state === 'off')
          ? 'ended'
          : 'running'
  const doneShare = count > 0 ? done / count : 0
  const activeShare = count > 0 && active > 0 ? Math.min((done + active) / count, 1) : 0
  const style = size === 14 ? undefined : ({ '--ks-plan-ring-size': `${size}px` } as CSSProperties)

  return (
    <span
      aria-hidden
      data-slot="step-ring"
      data-tone={tone}
      style={style}
      className={`ks-plan-ring ${className ?? ''}`}
    >
      <svg className="ks-plan-ring__arc" viewBox="0 0 16 16">
        <circle className="ks-plan-ring__track" cx="8" cy="8" r="6" />
        <circle
          className="ks-plan-ring__on"
          cx="8"
          cy="8"
          r="6"
          transform="rotate(-90 8 8)"
          strokeDasharray={trackRingDash(activeShare)}
          opacity={activeShare > 0 ? undefined : 0}
        />
        <circle
          className="ks-plan-ring__done"
          cx="8"
          cy="8"
          r="6"
          transform="rotate(-90 8 8)"
          strokeDasharray={trackRingDash(doneShare)}
          opacity={doneShare > 0 ? undefined : 0}
        />
      </svg>
      <HugeiconsIcon
        icon={Tick02Icon}
        strokeWidth={2.6}
        className="ks-plan-ring__end"
        aria-hidden
      />
    </span>
  )
}

function KettuStepRing({
  steps,
  size = 14,
  gap = steps.length > 12 ? 0 : 0.2,
  className,
}: StepRingProps) {
  const count = steps.length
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
        const look = `[stroke-linecap:round] [stroke-width:2.4] ${step.look}`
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
