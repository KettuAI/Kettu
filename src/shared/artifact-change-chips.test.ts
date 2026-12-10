import { describe, expect, it } from 'vitest'
import {
  fitChangedChips,
  MIN_SHRUNK_CHIP_WIDTH,
  type ChipRowMetrics,
} from './artifact-change-chips'

describe('fitChangedChips', () => {
  const fourFiles: ChipRowMetrics = {
    labelWidth: 96,
    chipWidths: [84, 84, 84, 84],
    moreWidth: 38,
    gap: 8,
  }

  it('shows all candidate chips when container fits them with +N', () => {
    // 96 + 4 * (8 + 84) + (8 + 38) = 510
    expect(fitChangedChips(510, fourFiles, 12)).toEqual({ count: 4, shrink: false })
    expect(fitChangedChips(620, fourFiles, 12)).toEqual({ count: 4, shrink: false })
  })

  it('steps down chip count so remaining items roll cleanly into +N without clipping', () => {
    // 3 chips + +9 needs 96 + 3 * 92 + 46 = 418
    expect(fitChangedChips(509, fourFiles, 12)).toEqual({ count: 3, shrink: false })
    expect(fitChangedChips(418, fourFiles, 12)).toEqual({ count: 3, shrink: false })
    // 2 chips + +10 needs 96 + 2 * 92 + 46 = 326
    expect(fitChangedChips(417, fourFiles, 12)).toEqual({ count: 2, shrink: false })
    expect(fitChangedChips(326, fourFiles, 12)).toEqual({ count: 2, shrink: false })
    // 1 chip + +11 needs 96 + 92 + 46 = 234
    expect(fitChangedChips(325, fourFiles, 12)).toEqual({ count: 1, shrink: false })
    expect(fitChangedChips(234, fourFiles, 12)).toEqual({ count: 1, shrink: false })
  })

  it('omits +N width when all total items fit, and reserves it once truncated', () => {
    const threeFiles: ChipRowMetrics = {
      labelWidth: 90,
      chipWidths: [84, 84, 84],
      moreWidth: 34,
      gap: 8,
    }
    // 3 chips with no +N: 90 + 3 * 92 = 366
    expect(fitChangedChips(366, threeFiles, 3)).toEqual({ count: 3, shrink: false })
    // 1px narrower: drops to 2 chips + +1 (needs 90 + 2 * 92 + 42 = 316)
    expect(fitChangedChips(365, threeFiles, 3)).toEqual({ count: 2, shrink: false })
    expect(fitChangedChips(315, threeFiles, 3)).toEqual({ count: 1, shrink: false })
  })

  it('allows the first chip to shrink with ellipsis when even one full chip overflows', () => {
    const longFirst: ChipRowMetrics = {
      labelWidth: 90,
      chipWidths: [220, 80, 80],
      moreWidth: 34,
      gap: 8,
    }
    // Reserved for label + gaps + +N = 90 + 8 + 8 + 34 = 140
    const reserved = 140
    expect(fitChangedChips(reserved + MIN_SHRUNK_CHIP_WIDTH, longFirst, 3)).toEqual({
      count: 1,
      shrink: true,
    })
    expect(fitChangedChips(reserved + MIN_SHRUNK_CHIP_WIDTH - 1, longFirst, 3)).toEqual({
      count: 0,
      shrink: false,
    })
  })

  it('handles single-item rows without reserving +N space', () => {
    const singleLong: ChipRowMetrics = {
      labelWidth: 88,
      chipWidths: [220],
      moreWidth: 0,
      gap: 8,
    }
    // Full fit: 88 + 8 + 220 = 316
    expect(fitChangedChips(316, singleLong, 1)).toEqual({ count: 1, shrink: false })
    // Shrunk fit: reserved = 88 + 8 = 96
    expect(fitChangedChips(96 + MIN_SHRUNK_CHIP_WIDTH, singleLong, 1)).toEqual({
      count: 1,
      shrink: true,
    })
    expect(fitChangedChips(96 + MIN_SHRUNK_CHIP_WIDTH - 1, singleLong, 1)).toEqual({
      count: 0,
      shrink: false,
    })
  })

  it('handles empty lists and unmeasured widths safely', () => {
    expect(
      fitChangedChips(400, { labelWidth: 90, chipWidths: [], moreWidth: 0, gap: 8 }, 0),
    ).toEqual({ count: 0, shrink: false })
    expect(fitChangedChips(0, fourFiles, 12)).toEqual({ count: 4, shrink: false })
  })
})
