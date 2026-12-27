import { useRef, type ComponentProps } from 'react'
import { GlideHighlight } from '@renderer/components/glide-highlight'
import { useGlideRows } from '@renderer/components/glide-rows'
import { cn } from '@renderer/lib/utils'

/**
 * A list whose rows, matched by the `rows` selector, share one highlight that glides to the row
 * under the pointer or with keyboard focus. The rows must draw no hover fill of their own.
 */
export function GlideList({
  rows,
  glideClassName,
  className,
  children,
  ...props
}: ComponentProps<'div'> & { rows: string; glideClassName?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useGlideRows(ref, rows)
  return (
    <div ref={ref} className={cn('relative isolate', className)} {...props}>
      <GlideHighlight className={cn('-z-1 bg-hover', glideClassName)} />
      {children}
    </div>
  )
}
