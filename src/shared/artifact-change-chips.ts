/** Minimum width left for a single ellipsized chip before dropping chips altogether. */
export const MIN_SHRUNK_CHIP_WIDTH = 64

export interface ChipRowMetrics {
  labelWidth: number
  chipWidths: readonly number[]
  moreWidth: number
  gap: number
}

export interface ChipFit {
  /** Number of leading candidate chips to render visibly. */
  count: number
  /** Whether the sole visible chip may shrink below its natural width with text ellipsis. */
  shrink: boolean
}

/**
 * Computes how many candidate change chips fit cleanly in a single row alongside the leading label
 * and trailing `+N` overflow badge (when `totalCount > count`), without clipping any chip or `+N`.
 */
export function fitChangedChips(
  availableWidth: number,
  metrics: ChipRowMetrics,
  totalCount: number,
): ChipFit {
  const candidateCount = Math.min(metrics.chipWidths.length, totalCount)
  if (candidateCount <= 0) return { count: 0, shrink: false }
  if (availableWidth <= 0) return { count: candidateCount, shrink: false }

  for (let count = candidateCount; count >= 1; count--) {
    let width = metrics.labelWidth
    for (let i = 0; i < count; i++) {
      width += metrics.gap + metrics.chipWidths[i]!
    }
    if (totalCount > count) {
      width += metrics.gap + metrics.moreWidth
    }
    if (width <= availableWidth) {
      return { count, shrink: false }
    }
  }

  // No full-width chip fits: let the first chip shrink with ellipsis if enough room stays for a
  // readable prefix alongside the label and (when needed) the unclipped +N badge.
  const hasMore = totalCount > 1
  const reserved =
    metrics.labelWidth + metrics.gap + (hasMore ? metrics.gap + metrics.moreWidth : 0)
  if (availableWidth - reserved >= MIN_SHRUNK_CHIP_WIDTH) {
    return { count: 1, shrink: true }
  }
  return { count: 0, shrink: false }
}
