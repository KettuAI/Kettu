import { useTranslation } from 'react-i18next'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { cn } from '@renderer/lib/utils'

const SKEL_SHAPES = {
  line: 'h-3',
  field: 'h-8 rounded-(--radius-segments)',
  mark: 'size-6 rounded-lg',
  check: 'size-4 rounded-sm',
  switch: 'h-5 w-8 rounded-lg',
} as const

export type SkelShape = keyof typeof SKEL_SHAPES

/**
 * Unified settings skeleton built on the shared Skeleton primitive (`animate-pulse`, `bg-muted`,
 * `rounded-md`), keeping radius, surface color, pulse rhythm, and reduced-motion / hidden-page
 * handling identical across every settings screen.
 */
export function Skel({
  width,
  shape = 'line',
  className,
}: {
  width?: number | string
  shape?: SkelShape
  className?: string
}) {
  return (
    <Skeleton
      render={<span />}
      aria-hidden
      className={cn('block', SKEL_SHAPES[shape], className)}
      style={width === undefined ? undefined : { width }}
    />
  )
}

/**
 * Kettu's native 3x3 activity indicator for inline settings checks and in-progress operations.
 * Pass `decorative` when visible status text sits right beside it; omit for standalone indicators
 * that need an accessible status name.
 */
export function LoadingDots({
  label,
  decorative = false,
  className,
}: {
  label?: string
  decorative?: boolean
  className?: string
}) {
  const { t } = useTranslation('common')
  const dots = <TurnDots phase="working" className={className} />
  if (decorative) return dots
  return (
    <span
      role="status"
      aria-label={label ?? t('loading')}
      className="inline-flex shrink-0 items-center justify-center"
    >
      {dots}
    </span>
  )
}
