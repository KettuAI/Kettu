import type { TurnPhase } from './turn-phase'

export type RunningPhase = Exclude<TurnPhase['phase'], 'approval' | 'question'>

// Each dot's loop as [offset, opacity] keyframes. A dot rests at 0.22.
const KEYFRAMES = {
  'turn-dot-trail': [
    [0, 1],
    [0.4, 0.22],
    [1, 0.22],
  ],
  'turn-dot-twinkle': [
    [0, 0.22],
    [0.15, 1],
    [0.3, 0.22],
    [1, 0.22],
  ],
  'turn-dot-swap': [
    [0, 0.22],
    [0.5, 1],
    [1, 0.22],
  ],
  // A soft bar sweeping across the columns and back: the edge columns light once a loop, the
  // middle one on the way over and on the way back.
  'turn-dot-sweep-edge': [
    [0, 1],
    [0.125, 0.74],
    [0.25, 0.22],
    [0.75, 0.22],
    [0.875, 0.74],
    [1, 1],
  ],
  'turn-dot-sweep-mid': [
    [0, 0.22],
    [0.125, 0.36],
    [0.25, 1],
    [0.375, 0.36],
    [0.5, 0.22],
    [0.625, 0.36],
    [0.75, 1],
    [0.875, 0.36],
    [1, 0.22],
  ],
  // Lit for most of the loop, so dots lit one after another fill the grid before it clears.
  'turn-dot-fill': [
    [0, 1],
    [0.55, 1],
    [0.62, 0.22],
    [1, 0.22],
  ],
} satisfies Record<string, [offset: number, opacity: number][]>

/** A dot's keyframes, and where in the loop it starts, from 0 to 1. */
interface Dot {
  name: keyof typeof KEYFRAMES | null
  at: number
}

interface Pattern {
  ms: number
  easing: string
  dot: (x: number, y: number) => Dot
}

const STILL: Dot = { name: null, at: 0 }

// Each dot's place on the edge, clockwise from the top left, by row; the centre is not on it.
const RING = [0, 1, 2, 7, -1, 3, 6, 5, 4]
// When in the loop each dot twinkles, scattered so no order shows.
const TWINKLE = [0, 0.53, 0.21, 0.78, 0.37, 0.91, 0.12, 0.66, 0.45]

const trail = (at: number): Dot => ({ name: 'turn-dot-trail', at })
const fromCentre = (x: number, y: number) => Math.hypot(x - 1, y - 1)

const PATTERNS = {
  chase: {
    ms: 960,
    easing: 'linear',
    dot: (x, y) => {
      const place = RING[y * 3 + x]!
      return place < 0 ? STILL : trail(place / 8)
    },
  },
  think: {
    ms: 2000,
    easing: 'ease-in-out',
    dot: (x, y) => ({ name: 'turn-dot-twinkle', at: (1 - TWINKLE[y * 3 + x]!) % 1 }),
  },
  read: { ms: 1500, easing: 'linear', dot: (x, y) => trail((y * 1.2 + x * 0.3) / 3.6) },
  search: {
    ms: 1600,
    easing: 'linear',
    dot: (x) =>
      x === 1 ? { name: 'turn-dot-sweep-mid', at: 0 } : { name: 'turn-dot-sweep-edge', at: x / 4 },
  },
  edit: {
    ms: 1400,
    easing: 'ease-in-out',
    dot: (x, y) => ({ name: 'turn-dot-swap', at: (x + y) % 2 ? 0.5 : 0 }),
  },
  fetch: { ms: 1200, easing: 'linear', dot: (x, y) => trail(fromCentre(x, y) / 2.6) },
  compact: {
    ms: 1200,
    easing: 'linear',
    dot: (x, y) => trail((Math.SQRT2 - fromCentre(x, y)) / 2.6),
  },
  write: {
    ms: 1800,
    easing: 'linear',
    dot: (x, y) => ({ name: 'turn-dot-fill', at: (y * 3 + x) * 0.05 }),
  },
} satisfies Record<string, Pattern>

export type DotPattern = keyof typeof PATTERNS

export const BY_PHASE: Record<RunningPhase, DotPattern> = {
  thinking: 'think',
  execute: 'chase',
  read: 'read',
  search: 'search',
  fetch: 'fetch',
  edit: 'edit',
  writing: 'write',
  compacting: 'compact',
  waiting_background: 'think',
  working: 'chase',
}

/** The grid's cells by row, as [x, y]. */
export const CELLS = [0, 1, 2].flatMap((y) => [0, 1, 2].map((x) => [x, y] as const))

export interface DotAnimation {
  keyframes: Keyframe[]
  timing: KeyframeAnimationOptions
}

/**
 * Each cell's animation in the pattern, in CELLS order, or null for a still dot. `slower` stretches
 * the loop by that factor. The easing applies to each step between keyframes, as a CSS animation's
 * timing function does.
 */
export function turnDotAnimations(name: DotPattern, slower = 1): (DotAnimation | null)[] {
  const pattern: Pattern = PATTERNS[name]
  const ms = pattern.ms * slower
  return CELLS.map(([x, y]) => {
    const dot = pattern.dot(x, y)
    if (!dot.name) return null
    return {
      keyframes: KEYFRAMES[dot.name].map(([offset, opacity]) => ({
        offset,
        opacity,
        easing: pattern.easing,
      })),
      // A negative delay starts the dot partway into the loop, so every dot is in step at once.
      timing: { duration: ms, delay: Math.round((dot.at - 1) * ms), iterations: Infinity },
    }
  })
}
