export interface EffortItem {
  id: string
  label: string
  /** For the styles whose levels share the width evenly, when the label is too long for that. */
  short?: string
  trigger?: false
}

export type EffortRank = 0 | 1 | 2 | 3

/** Normalized effort depth rank (0..3) used by the card's bottom ambient glow. */
export function effortGlowRank(index: number, items: readonly EffortItem[]): EffortRank {
  if (items.length === 0 || index < 0 || index >= items.length) return 0
  const chosen = items[index]
  if (!chosen || chosen.trigger === false) return 0
  const selectable = items.filter((it) => it.trigger !== false)
  if (selectable.length <= 1) return 2
  const realIdx = selectable.findIndex((it) => it.id === chosen.id)
  if (realIdx < 0) return 0
  const ratio = realIdx / (selectable.length - 1)
  if (ratio <= 0.05) return 0
  if (ratio <= 0.45) return 1
  if (ratio <= 0.8) return 2
  return 3
}

/** Normalized visual rank (0..3) for control ornamentation; Default rests at rank 1. */
export function effortVisualRank(index: number, items: readonly EffortItem[]): EffortRank {
  if (items.length === 0 || index < 0 || index >= items.length) return 0
  if (items[index]?.trigger === false) return 1
  return effortGlowRank(index, items)
}
