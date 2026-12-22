import type { TurnPhase } from './turn-phase'

export type RunningPhase = Exclude<TurnPhase['phase'], 'approval' | 'question'>

/** Whether the agent works, rather than waits for the user. */
export const isRunningPhase = (phase: TurnPhase['phase']): phase is RunningPhase =>
  phase !== 'approval' && phase !== 'question'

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
  waiting_model: 'think',
  working: 'chase',
}

/** The grid's cells by row, as [x, y]. */
export const CELLS = [0, 1, 2].flatMap((y) => [0, 1, 2].map((x) => [x, y] as const))

export interface DotAnimation {
  keyframes: Keyframe[]
  timing: KeyframeAnimationOptions
}

/** 静止状态下圆点的默认透明度，与 globals.css 中 [data-turn-dots] > span 保持一致。 */
export const DOT_REST_OPACITY = 0.22

/**
 * 九点状态动画的共享限帧采样周期（60ms ≈ 16.67fps）：
 * 处于 15–20fps 顺滑区间且整除 chase(120/960ms)、fetch/compact(1200ms)、read(1500ms)、write(1800ms)，
 * 在 macOS 100Hz/120Hz 高刷屏上可大幅降低帧提交频率与 GPU/WindowServer 合成负载。
 */
export const DOT_FRAME_INTERVAL_MS = 60

type DotEasing = 'linear' | 'ease-in-out'

interface CompiledDotCell {
  stops: readonly [offset: number, opacity: number][] | null
  at: number
}

interface CompiledPattern {
  ms: number
  easing: DotEasing
  cells: readonly CompiledDotCell[]
}

function compilePattern(pattern: Pattern): CompiledPattern {
  return {
    ms: pattern.ms,
    easing: pattern.easing === 'ease-in-out' ? 'ease-in-out' : 'linear',
    cells: CELLS.map(([x, y]) => {
      const dot = pattern.dot(x, y)
      return {
        stops: dot.name ? KEYFRAMES[dot.name] : null,
        at: dot.at,
      }
    }),
  }
}

const COMPILED_PATTERNS: Record<DotPattern, CompiledPattern> = {
  chase: compilePattern(PATTERNS.chase),
  think: compilePattern(PATTERNS.think),
  read: compilePattern(PATTERNS.read),
  search: compilePattern(PATTERNS.search),
  edit: compilePattern(PATTERNS.edit),
  fetch: compilePattern(PATTERNS.fetch),
  compact: compilePattern(PATTERNS.compact),
  write: compilePattern(PATTERNS.write),
}

/**
 * 计算标准 CSS `ease-in-out`（cubic-bezier(0.42, 0, 0.58, 1)）在进度 t ∈ [0, 1] 处的缓动值。
 * 使用牛顿迭代快速求解参数 u 对应的纵坐标 y(u) = u^2 * (3 - 2u)。
 */
export function easeInOut(t: number): number {
  if (t <= 0) return 0
  if (t >= 1) return 1
  const x1 = 0.42
  const x2 = 0.58
  // x(u) = ((a*u + b)*u + c)*u，其中 c = 3*x1, b = 3*(x2 - x1) - c, a = 1 - c - b
  const c = 3 * x1
  const b = 3 * (x2 - x1) - c
  const a = 1 - c - b
  let u = t
  for (let i = 0; i < 6; i++) {
    const x = ((a * u + b) * u + c) * u - t
    if (Math.abs(x) < 1e-6) break
    const dx = (3 * a * u + 2 * b) * u + c
    if (Math.abs(dx) < 1e-6) break
    u = Math.min(1, Math.max(0, u - x / dx))
  }
  return u * u * (3 - 2 * u)
}

function normalizeSlower(slower: number): number {
  return Number.isFinite(slower) && slower > 0 ? slower : 1
}

function sampleStops(
  stops: readonly [offset: number, opacity: number][],
  progress: number,
  easing: DotEasing,
): number {
  const first = stops[0]!
  if (progress <= first[0]) return first[1]
  for (let i = 1; i < stops.length; i++) {
    const [nextOffset, nextOpacity] = stops[i]!
    if (progress <= nextOffset) {
      const [prevOffset, prevOpacity] = stops[i - 1]!
      const span = nextOffset - prevOffset
      const rawT = span > 0 ? (progress - prevOffset) / span : 0
      const easedT = easing === 'ease-in-out' ? easeInOut(rawT) : rawT
      const opacity = prevOpacity + (nextOpacity - prevOpacity) * easedT
      // 量化到两位小数，避免极微弱浮点变化触发无效的 DOM 样式写入。
      return Math.round(opacity * 100) / 100
    }
  }
  return stops[stops.length - 1]![1]
}

/** 返回指定模式在 `slower` 倍速下的单周期时长（毫秒）。 */
export function dotPatternDurationMs(name: DotPattern, slower = 1): number {
  return COMPILED_PATTERNS[name].ms * normalizeSlower(slower)
}

/** 判断指定模式下某个网格单元是否为静止点（不参与动画，由组件自身 CSS 决定样式）。 */
export function isDotCellStill(name: DotPattern, cellIndex: number): boolean {
  return COMPILED_PATTERNS[name].cells[cellIndex]?.stops === null
}

/**
 * 按指定已运行时间 `elapsedMs` 采样九个圆点（按 CELLS 行优先顺序）的当前透明度；
 * 静止格返回 `null`（交由 CSS 保持默认或 `[data-still]` 样式），
 * 相位公式与原先 WAAPI 的 `delay = (dot.at - 1) * ms` 严格等价，保证视觉节奏与起始帧完全一致。
 */
export function sampleDotOpacities(
  name: DotPattern,
  elapsedMs: number,
  slower = 1,
): (number | null)[] {
  const compiled = COMPILED_PATTERNS[name]
  const ms = compiled.ms * normalizeSlower(slower)
  const phase = elapsedMs / ms
  return compiled.cells.map((cell) => {
    if (!cell.stops) return null
    const progress = (((phase + (1 - cell.at)) % 1) + 1) % 1
    return sampleStops(cell.stops, progress, compiled.easing)
  })
}

/**
 * Each cell's animation in the pattern, in CELLS order, or null for a still dot. `slower` stretches
 * the loop by that factor. The easing applies to each step between keyframes, as a CSS animation's
 * timing function does.
 */
export function turnDotAnimations(name: DotPattern, slower = 1): (DotAnimation | null)[] {
  const pattern: Pattern = PATTERNS[name]
  const ms = pattern.ms * normalizeSlower(slower)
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
