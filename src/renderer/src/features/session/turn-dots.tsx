import { useMemo, useRef } from 'react'
import { cn } from 'cn'
import { useDotLoops } from './dot-loops'
import {
  BY_PHASE,
  CELLS,
  turnDotAnimations,
  type DotPattern,
  type RunningPhase,
} from './turn-dot-patterns'

/**
 * The running turn's mark: nine dots in the fox's orange acting out the phase. Each dot only
 * changes its opacity, on its own delay into the phase's loop; reduced motion holds the frame the
 * loop starts on. Rendered as a 3x3 CSS Grid of HTML spans with `contain: strict`.
 */
export function TurnDots({
  phase,
  className,
  slower = 1,
  still = false,
}: {
  phase: RunningPhase
  className?: string
  slower?: number
  /** Stops the loop and leaves every dot at rest, as for a mark that is no longer shown. */
  still?: boolean
}) {
  const pattern = BY_PHASE[phase]
  return (
    <DotGrid
      key={pattern}
      pattern={pattern}
      slower={slower}
      still={still}
      className={cn('text-(--thread-fox)', className)}
    />
  )
}

/**
 * Work that runs on after the turn: the running dots' walk round the edge at half its speed, in the
 * secondary text color, so it never reads as a running turn.
 */
export function BackgroundDots({ className }: { className?: string }) {
  return (
    <DotGrid
      pattern={BY_PHASE.working}
      slower={2}
      still={false}
      className={cn('text-secondary', className)}
    />
  )
}

function DotGrid({
  pattern,
  slower,
  still,
  className,
}: {
  pattern: DotPattern
  slower: number
  still: boolean
  className: string
}) {
  const cells = useRef<(HTMLSpanElement | null)[]>([])
  const dots = useMemo(
    () => (still ? null : turnDotAnimations(pattern, slower)),
    [pattern, slower, still],
  )
  useDotLoops(cells, dots)
  return (
    <span
      data-turn-dots
      aria-hidden
      className={cn(
        'inline-grid size-3 shrink-0 grid-cols-3 grid-rows-3 place-items-center align-middle animate-in animation-duration-(--duration-base) fade-in',
        className,
      )}
    >
      {CELLS.map(([x, y], i) => (
        <span
          key={`${x}${y}`}
          ref={(cell) => {
            cells.current[i] = cell
          }}
        />
      ))}
    </span>
  )
}
