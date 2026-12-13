import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { prefersReducedMotion } from '@renderer/stores/settings'

/** Taller than any card the water fills can be, px: a plan limit card with its meta row wrapped is about 66. */
const WAVE_CARD_ROWS = 80
/** Extra SVG bleed on the left so shifting past 100% never exposes a gap at the left edge. */
const WAVE_PAD_LEFT = 16
/** Extra SVG room on the right for the front crest and the trailing back wave. */
const WAVE_PAD_RIGHT = 10
/** Wave amplitude and back-wave lead in SVG units. */
const WAVE_AMP = 2.8
const WAVE_BACK_LEAD = 3.6
/** Settle delay after the level's transition ends before pausing hidden edge waves. */
const WAVE_SETTLE_MS = 360

/**
 * A wave layer repeats its edge every `length` px and slides by exactly that far per loop, so
 * the flow never jumps. The layer is taller than the card by one length to stay covered.
 */
interface Wave {
  length: number
  seconds: number
  rows: number
}

const wave = (length: number, seconds: number): Wave => ({
  length,
  seconds,
  rows: WAVE_CARD_ROWS + length,
})

/** The front edge flows up and the back one down, a little longer and slower. */
const FRONT_WAVE = wave(40, 5.4)
const BACK_WAVE = wave(58, 7.2)

/** A cosine edge, one point per pixel row, as the points of an SVG path. */
function waveEdge(x: number, amp: number, layer: Wave, phase: number): string {
  const points: string[] = []
  for (let y = 0; y <= layer.rows; y++) {
    const edge = x + amp * Math.cos((2 * Math.PI * y) / layer.length + phase)
    points.push(`${edge.toFixed(2)} ${y}`)
  }
  return points.join(' L ')
}

/** A fixed phase per card, spread by a multiplicative hash, so cards never move in step. */
function wavePhase(seed: string): number {
  let hash = 0
  for (const char of seed) hash = Math.imul(hash ^ char.charCodeAt(0), 2654435761)
  return ((hash >>> 0) / 2 ** 32) * 2 * Math.PI
}

function waveLayerStyle({ length, seconds, rows }: Wave, width: number): CSSProperties {
  const svgWidth = WAVE_PAD_LEFT + width + WAVE_PAD_RIGHT
  return {
    left: `${(-WAVE_PAD_LEFT / width) * 100}%`,
    width: `${(svgWidth / width) * 100}%`,
    height: rows,
    '--wave-length': `${length}px`,
    '--wave-seconds': `${seconds}s`,
  } as CSSProperties
}

/**
 * Horizontal translateX percentage for the wave level layer so the front crest aligns with
 * `percent`, slides past the left edge at 0%, and clears the right edge cleanly at >= 99%.
 */
function waveShiftPercent(percent: number, width: number): number {
  if (percent <= 0) {
    return -100 - ((WAVE_PAD_RIGHT + 2) / width) * 100
  }
  if (percent >= 99) {
    return ((WAVE_AMP + 2) / width) * 100
  }
  // A very low non-zero value keeps at least 12px of water so a warning never vanishes.
  const x = Math.max(12, Math.min(width - 4, (percent / 100) * width))
  return (x / width) * 100 - 100
}

type WaveState = 'empty' | 'partial' | 'full'

interface WaveFillProps {
  /** How full the card is, 0 to 100. */
  percent: number
  /** The width the waves are drawn for, px; they stretch to the card's own. */
  width: number
  /** How long the edge keeps flowing after the level reaches empty or full, ms. */
  settleMs?: number
  /** Custom properties for the level's motion: `--wave-level-duration`, `--wave-level-ease`. */
  style?: CSSProperties
}

/**
 * Water filling a card from the left, its colors from the card's `--wave-*` properties. The
 * outer level wrapper shifts horizontally via compositor transform/opacity, while each inner
 * wrapper span carries the looping vertical flow so the static SVG never triggers main-thread
 * repainting.
 */
export function WaveFill({ percent, width, settleMs = WAVE_SETTLE_MS, style }: WaveFillProps) {
  const uid = useId()
  const clamped = Math.min(100, Math.max(0, percent))
  const state: WaveState = clamped <= 0 ? 'empty' : clamped >= 99 ? 'full' : 'partial'
  const [settledPercent, setSettledPercent] = useState(clamped)
  const settled = (state === 'empty' || state === 'full') && settledPercent === clamped

  useEffect(() => {
    if (state === 'partial' || settledPercent === clamped) return
    const delay = prefersReducedMotion() ? 0 : settleMs
    const timer = setTimeout(() => setSettledPercent(clamped), delay)
    return () => clearTimeout(timer)
  }, [clamped, settleMs, settledPercent, state])

  const svgWidth = WAVE_PAD_LEFT + width + WAVE_PAD_RIGHT
  const frontX = WAVE_PAD_LEFT + width
  const backX = frontX + WAVE_BACK_LEAD

  const { frontEdge, backEdge } = useMemo(() => {
    const phase = wavePhase(uid)
    return {
      frontEdge: waveEdge(frontX, WAVE_AMP, FRONT_WAVE, phase),
      backEdge: waveEdge(backX, WAVE_AMP * 0.8, BACK_WAVE, phase * 1.7 + 1),
    }
  }, [backX, frontX, uid])

  const shift = waveShiftPercent(clamped, width)
  const frontGradId = `${uid}-f`
  const backGradId = `${uid}-b`

  return (
    <span
      className="kettu-wave"
      data-state={state}
      data-settled={settled ? '' : undefined}
      style={style}
      aria-hidden
    >
      <span
        className="kettu-wave__level"
        style={{ transform: `translate3d(${shift.toFixed(3)}%, 0, 0)` }}
      >
        <span className="kettu-wave__back" style={waveLayerStyle(BACK_WAVE, width)}>
          <svg viewBox={`0 0 ${svgWidth} ${BACK_WAVE.rows}`} preserveAspectRatio="none">
            <defs>
              <linearGradient
                id={backGradId}
                gradientUnits="userSpaceOnUse"
                x1={frontX - 48}
                y1="0"
                x2={backX + WAVE_AMP}
                y2="0"
              >
                <stop offset="0%" style={{ stopColor: 'var(--wave-alt)', stopOpacity: 0 }} />
                <stop offset="72%" style={{ stopColor: 'var(--wave-alt)', stopOpacity: 0.03 }} />
                <stop
                  offset="100%"
                  style={{ stopColor: 'var(--wave-alt)', stopOpacity: 'var(--plan-wave-back)' }}
                />
              </linearGradient>
            </defs>
            <path
              d={`M -4 0 L ${backEdge} L -4 ${BACK_WAVE.rows} Z`}
              fill={`url(#${backGradId})`}
            />
          </svg>
        </span>
        <span className="kettu-wave__front" style={waveLayerStyle(FRONT_WAVE, width)}>
          <svg viewBox={`0 0 ${svgWidth} ${FRONT_WAVE.rows}`} preserveAspectRatio="none">
            <defs>
              <linearGradient
                id={frontGradId}
                gradientUnits="userSpaceOnUse"
                x1={WAVE_PAD_LEFT}
                y1="0"
                x2={frontX}
                y2="0"
              >
                <stop
                  offset="0%"
                  style={{ stopColor: 'var(--wave-color)', stopOpacity: 'var(--plan-wave-a)' }}
                />
                <stop
                  offset="100%"
                  style={{ stopColor: 'var(--wave-color)', stopOpacity: 'var(--wave-fill-b)' }}
                />
              </linearGradient>
            </defs>
            <path
              d={`M -4 0 L ${frontEdge} L -4 ${FRONT_WAVE.rows} Z`}
              fill={`url(#${frontGradId})`}
            />
            <path d={`M ${frontEdge}`} className="kettu-wave__edge" />
          </svg>
        </span>
      </span>
      <span className="kettu-wave__glint" />
    </span>
  )
}
