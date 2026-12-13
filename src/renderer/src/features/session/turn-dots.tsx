import { useMemo, useRef } from 'react'
import { cn } from 'cn'
import { useDotLoops, useStatusGlint } from './dot-loops'
import { BY_PHASE, CELLS, type DotPattern, type RunningPhase } from './turn-dot-patterns'

/**
 * 运行中回合的九点状态指示器：九个圆点由共享低频限帧时钟同步驱动透明度变化；
 * 减弱动效时停留在起始帧；外层网格通过 `contain: strict` 与独立合成层隔离重绘边界。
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
  /** 为真时停止动画并让所有圆点保持静止态。 */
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
 * 回合结束后的后台运行指示器：沿外圈半速行进，使用次级文本色以区分主回合。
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
  const spec = useMemo(() => (still ? null : { pattern, slower }), [pattern, slower, still])
  useDotLoops(cells, spec)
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

/** Status label glint driven on the shared 60 ms dot-loop beat. */
export function StatusGlint({ text }: { text: string }) {
  const glintRef = useRef<HTMLSpanElement | null>(null)
  useStatusGlint(glintRef)
  return <span ref={glintRef} className="ks-status__glint" aria-hidden="true" data-text={text} />
}
