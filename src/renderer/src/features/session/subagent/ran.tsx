import { OriginWords } from '@renderer/features/agents/model-words'
import { cn } from '@renderer/lib/utils'
import type { SubagentNames } from './model'

/** What a sub-agent ran on: the model, its effort in a quieter ink, then where the model comes from. */
export function SubagentRanText({
  names,
  className,
}: {
  names: SubagentNames
  className?: string
}) {
  if (!names.model) return null
  return (
    <span
      title={(names.origin && names.label) || undefined}
      className={cn('ks-ran', className)}
      data-origin={names.origin ? '' : undefined}
    >
      <span className="ks-ran__model">{names.model}</span>
      {names.effort && <span className="ks-ran__effort">{names.effort}</span>}
      {names.origin && <OriginWords origin={names.origin} />}
    </span>
  )
}
