import { useRef, useState, type ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'

/**
 * Single-line file or folder name that shows its full text in a tooltip only when truncated.
 */
export function TruncatedName({
  text,
  children,
  className,
}: {
  text: string
  children?: ReactNode
  className?: string
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const el = ref.current
        setOpen(next && !!el && el.scrollWidth > el.clientWidth + 1)
      }}
    >
      <TooltipTrigger render={<span ref={ref} className={className} />}>
        {children ?? text}
      </TooltipTrigger>
      <TooltipContent side="top" className="break-all">
        <span>{text}</span>
      </TooltipContent>
    </Tooltip>
  )
}
