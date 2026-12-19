// Which computers a picker or a sheet has picked.

import { useCallback, useMemo, useState } from 'react'
import { defaultPickedIds, type ComputerChoice } from '@shared/marketplace-computers'

/**
 * Which computers are picked: those given, or else the ones that can take the item. A computer
 * that cannot take it is never counted, whatever was asked for.
 */
export function usePickedComputers(
  choices: readonly ComputerChoice[],
  initial?: readonly (string | null)[],
  single = false,
) {
  const [picked, setPicked] = useState<ReadonlySet<string | null>>(
    () => new Set(initial ?? defaultPickedIds(choices)),
  )
  // Only a computer that can take the item counts: one that went offline since drops out.
  const pickable = useMemo(
    () => new Set(choices.filter((choice) => choice.why.length === 0).map((choice) => choice.id)),
    [choices],
  )
  const effective = useMemo(
    () => new Set([...picked].filter((id) => pickable.has(id))),
    [picked, pickable],
  )
  const toggle = useCallback(
    (id: string | null) => {
      setPicked((current) => {
        if (single) return new Set([id])
        const next = new Set(current)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [single],
  )
  const pickAll = useCallback(() => setPicked(new Set(pickable)), [pickable])
  return { picked: effective, toggle, pickAll, pickableCount: single ? 1 : pickable.size }
}
