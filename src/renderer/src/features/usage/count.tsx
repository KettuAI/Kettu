import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { useTokenUnit } from '@renderer/hooks/use-token-unit'
import { exactCount, tokens } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'

/** A count, compact, with the exact value in its tooltip. */
export function Count({ value, className }: { value: number; className?: string }) {
  const tokenUnit = useTokenUnit()
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={cn('tabular-nums', className)} />}>
        {tokens(value, tokenUnit)}
      </TooltipTrigger>
      <TooltipContent>{exactCount(value)}</TooltipContent>
    </Tooltip>
  )
}
