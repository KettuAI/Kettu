import { OriginWords } from '@renderer/features/agents/model-words'
import { cn } from '@renderer/lib/utils'
import type { SubagentNames } from './model'

/** What a sub-agent ran on: where the model comes from, its name, then its effort in a quieter ink. */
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
      {names.origin && <OriginWords origin={names.origin} />}
      <span className="ks-ran__model">{names.model}</span>
      {names.effort && <span className="ks-ran__effort">{names.effort}</span>}
    </span>
  )
}
