import { cn } from '@renderer/lib/utils'

/** The icon a plugin gave its agent: in the text color where it draws in `currentColor`. */
export function PluginAgentIcon({
  src,
  size,
  mono,
  className,
}: {
  src: string
  size: number
  mono: boolean
  className?: string
}) {
  if (mono || src.includes('currentColor')) {
    const mask = `url("${src}") center / contain no-repeat`
    return (
      <span
        aria-hidden
        style={{ width: size, height: size, mask, WebkitMask: mask }}
        className={cn('block shrink-0 bg-current', className)}
      />
    )
  }
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      draggable={false}
      className={cn('block shrink-0 object-contain', className)}
    />
  )
}
