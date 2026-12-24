import { cn } from '@renderer/lib/utils'
import type { SubagentNames } from './model'

/** What a sub-agent ran on: the model, then its effort in a quieter ink. */
export function SubagentRanText({
  names,
  className,
}: {
  names: SubagentNames
  className?: string
}) {
  if (!names.model) return null
  return (
    <span className={cn('ks-ran', className)}>
      <span className="ks-ran__model">{names.model}</span>
      {names.effort && <span className="ks-ran__effort">{names.effort}</span>}
    </span>
  )
}
