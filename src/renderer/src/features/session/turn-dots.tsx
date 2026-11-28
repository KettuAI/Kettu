import { cn } from 'cn'
import { BY_PHASE, CELLS, turnDotStyles, type RunningPhase } from './turn-dot-patterns'

/**
 * The running turn's mark: nine dots in the fox's orange acting out the phase. Each dot only
 * changes its opacity, on its own delay into the phase's loop; reduced motion holds the frame the
 * loop starts on. Rendered as a 3x3 CSS Grid of HTML spans with `contain: strict` so opacity
 * keyframes stay on the compositor thread instead of triggering main-thread SVG repaints.
 */
export function TurnDots({
  phase,
  className,
  slower = 1,
}: {
  phase: RunningPhase
  className?: string
  slower?: number
}) {
  const styles = turnDotStyles(phase, slower)
  return (
    <span
      key={BY_PHASE[phase]}
      data-turn-dots
      aria-hidden
      className={cn(
        'inline-grid size-3 shrink-0 grid-cols-3 grid-rows-3 place-items-center align-middle animate-in text-(--thread-fox) animation-duration-(--duration-base) fade-in',
        className,
      )}
    >
      {CELLS.map(([x, y], i) => (
        <span key={`${x}${y}`} style={styles[i]} />
      ))}
    </span>
  )
}

/**
 * Work that runs on after the turn: the running dots' walk round the edge at half its speed, in the
 * secondary text color, so it never reads as a running turn.
 */
export function BackgroundDots({ className }: { className?: string }) {
  const styles = turnDotStyles('working', 2)
  return (
    <span
      data-turn-dots
      aria-hidden
      className={cn(
        'inline-grid size-3 shrink-0 grid-cols-3 grid-rows-3 place-items-center align-middle animate-in text-secondary animation-duration-(--duration-base) fade-in',
        className,
      )}
    >
      {CELLS.map(([x, y], i) => (
        <span key={`${x}${y}`} style={styles[i]} />
      ))}
    </span>
  )
}
