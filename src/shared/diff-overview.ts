import type { SplitDiffLayout } from './split-diff'

/** Percentages of the laid-out scroll surface, not of the original file. */
export interface OverviewBand {
  index: number
  tone: 'added' | 'removed' | 'mod' | 'gone'
  top: number
  height: number
}

export interface OverviewGeometry {
  bands: OverviewBand[]
  threads: Map<string, number>
}

/** Map the split layout to its spacer, which can be taller than the content. */
export function splitOverviewGeometry(layout: SplitDiffLayout, height: number): OverviewGeometry {
  const threads = new Map<string, number>()
  if (height <= 0) return { bands: [], threads }
  const scale = 100 / height
  const bands = layout.changes.map<OverviewBand>(({ changeIndex, changeKind, u, hu }) => ({
    index: changeIndex,
    tone: changeKind === 'add' ? 'added' : changeKind,
    top: u * scale,
    height: hu * scale,
  }))
  for (const segment of layout.segments) {
    if (segment.kind === 'note') threads.set(segment.key, segment.u * scale)
    if (segment.kind !== 'change' || !segment.notes) continue
    for (const note of segment.notes) {
      // The two sides may start at different offsets after an asymmetric change.
      const sideTop = note.side === 'left' ? segment.yl : segment.yr
      const offset = Math.max(0, Math.min(segment.hu, note.y - sideTop))
      threads.set(note.key, (segment.u + offset) * scale)
    }
  }
  return { bands, threads }
}

// Merge close marks for painting only. Navigation still needs the original change indices.
const MERGE_PERCENT = 0.15

/** Merge nearby bands of the same tone in layout order without shrinking nested ranges. */
export function mergeOverviewBands(bands: readonly OverviewBand[]): OverviewBand[] {
  const result: OverviewBand[] = []
  const last: Partial<Record<OverviewBand['tone'], OverviewBand>> = {}
  for (const band of bands) {
    const before = last[band.tone]
    if (before && band.top - (before.top + before.height) < MERGE_PERCENT) {
      before.height = Math.max(before.height, band.top + band.height - before.top)
    } else {
      const mark = { ...band }
      last[band.tone] = mark
      result.push(mark)
    }
  }
  return result
}

/** Return the nearest change to a pixel offset in the overview, or null for an empty track. */
export function nearestOverviewChange(
  bands: readonly OverviewBand[],
  offset: number,
  height: number,
): number | null {
  if (height <= 0) return null
  const target = (offset / height) * 100
  let nearest: number | null = null
  let distance = Infinity
  for (const band of bands) {
    const away = Math.max(band.top - target, target - (band.top + band.height), 0)
    if (away < distance) {
      nearest = band.index
      distance = away
    }
  }
  return nearest
}
