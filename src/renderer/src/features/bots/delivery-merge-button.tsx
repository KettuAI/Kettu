import { useRef, type ComponentProps, type ReactNode } from 'react'
import { Button } from '@renderer/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { cn } from '@renderer/lib/utils'
import { deliveryBaseName } from './bot-tasks'

/** A delivery's merge button: a long label is cut, and a tooltip then has the base in full. */
export function DeliveryMergeButton({
  base,
  label,
  icon,
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof Button>, 'className'> & {
  base: string | null
  label: string
  icon?: ReactNode
  className?: string
}) {
  const text = useRef<HTMLSpanElement>(null)
  const shownInFull = (): boolean => {
    if (!base) return true
    const el = text.current
    return deliveryBaseName(base) === base && (!el || el.scrollWidth <= el.clientWidth)
  }
  return (
    <Tooltip
      onOpenChange={(open, details) => {
        if (open && shownInFull()) details.cancel()
      }}
    >
      <TooltipTrigger
        render={<Button className={cn('max-w-[min(100%,20rem)]', className)} {...props} />}
      >
        {icon}
        <span ref={text} className="min-w-0 truncate">
          {label}
        </span>
        {children}
      </TooltipTrigger>
      <TooltipContent>
        <span className="font-mono break-all">{base}</span>
      </TooltipContent>
    </Tooltip>
  )
}
