import { describe, expect, it } from 'vitest'
import {
  mergeOverviewBands,
  nearestOverviewChange,
  splitOverviewGeometry,
  type OverviewBand,
} from './diff-overview'
import {
  buildRibbonGeometry,
  buildSplitLayout,
  computeChangeWordHighlights,
  computeScrollOffsets,
  computeUnifiedWordHighlights,
  DEFAULT_SPLIT_METRICS,
  findNextChangeFromScroll,
  lineDisplayWidth,
  mapUnifiedToSide,
  maxDiffLineDisplayWidth,
  scrollLeftForHorizontalSpan,
  scrollTopForChange,
  scrollTopForSegmentLine,
  scrollTopForSideLine,
  scrollTopForUnifiedY,
  searchSplitDiff,
  splitLineSpans,
  visibleRibbonBounds,
  visibleSegmentBounds,
  type SplitDiffInput,
  type SplitDiffInputHunk,
} from './split-diff'

/** Builds a full-file `SplitDiffInput` from explicit unchanged and changed blocks. */
function makeFullDiff(blocks: ({ same: string[] } | { old: string[]; next: string[] })[]): {
  oldLines: string[]
  newLines: string[]
  hunks: SplitDiffInputHunk[]
  isPartial: boolean
} {
  const oldLines: string[] = []
  const newLines: string[] = []
  const hunks: SplitDiffInputHunk[] = []

  for (const block of blocks) {
    if ('same' in block) {
      for (const line of block.same) {
        oldLines.push(line)
        newLines.push(line)
      }
    } else {
      const delIdx = oldLines.length
      const addIdx = newLines.length
      for (const line of block.old) oldLines.push(line)
      for (const line of block.next) newLines.push(line)
      hunks.push({
        collapsedBefore: 0,
        deletionStart: block.old.length === 0 ? delIdx : delIdx + 1,
        deletionCount: block.old.length,
        deletionLineIndex: delIdx,
        additionStart: block.next.length === 0 ? addIdx : addIdx + 1,
        additionCount: block.next.length,
        additionLineIndex: addIdx,
        hunkContent: [
          {
            type: 'change',
            deletions: block.old.length,
            deletionLineIndex: delIdx,
            additions: block.next.length,
            additionLineIndex: addIdx,
          },
        ],
      })
    }
  }
  return { oldLines, newLines, hunks, isPartial: false }
}

const linesOf = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `${prefix}_${i + 1}`)

describe('buildSplitLayout', () => {
  it('folds long unchanged stretches on both sides at once and unfolds them by key', () => {
    const input = makeFullDiff([
      { same: linesOf('top', 20) },
      { old: ['old_a'], next: ['new_a', 'new_b'] },
      { same: linesOf('mid', 30) },
      { old: ['old_c'], next: [] },
      { same: linesOf('bot', 15) },
    ])

    const folded = buildSplitLayout(input, new Set())
    const folds = folded.segments.filter((seg) => seg.kind === 'fold')
    expect(folds).toHaveLength(3)
    // First stretch keeps 0 before + 4 after -> 16 folded.
    expect(folds[0]!.count).toBe(16)
    // Middle stretch keeps 4 before + 4 after -> 22 folded.
    expect(folds[1]!.count).toBe(22)
    // Last stretch keeps 4 before + 0 after -> 11 folded.
    expect(folds[2]!.count).toBe(11)
    expect(
      folds.every(
        (f) =>
          f.expandable &&
          f.hl === DEFAULT_SPLIT_METRICS.foldHeight &&
          f.hr === DEFAULT_SPLIT_METRICS.foldHeight,
      ),
    ).toBe(true)

    // Unfolding the middle stretch replaces it with all 30 unchanged lines on both sides.
    const expanded = buildSplitLayout(input, new Set([folds[1]!.key]))
    expect(expanded.segments.filter((seg) => seg.kind === 'fold')).toHaveLength(2)
    const middleSame = expanded.segments.find((seg) => seg.kind === 'same' && seg.count === 30)
    expect(middleSame).toBeDefined()
    expect(middleSame!.hl).toBe(30 * DEFAULT_SPLIT_METRICS.rowHeight)
    expect(middleSame!.hr).toBe(30 * DEFAULT_SPLIT_METRICS.rowHeight)
  })

  it('assigns mod, add, and gone kinds with zero filler height on the empty side', () => {
    const input = makeFullDiff([
      { same: linesOf('a', 3) },
      { old: ['x1'], next: ['y1', 'y2', 'y3'] },
      { same: linesOf('b', 3) },
      { old: [], next: linesOf('ins', 5) },
      { same: linesOf('c', 3) },
      { old: linesOf('del', 4), next: [] },
      { same: linesOf('d', 3) },
    ])

    const layout = buildSplitLayout(input, new Set())
    expect(layout.changes.map((c) => c.changeKind)).toEqual(['mod', 'add', 'gone'])
    expect(layout.changes[0]!.hl).toBe(20)
    expect(layout.changes[0]!.hr).toBe(60)
    expect(layout.changes[0]!.hu).toBe(60)

    expect(layout.changes[1]!.hl).toBe(0)
    expect(layout.changes[1]!.hr).toBe(100)
    expect(layout.changes[1]!.hu).toBe(100)

    expect(layout.changes[2]!.hl).toBe(80)
    expect(layout.changes[2]!.hr).toBe(0)
    expect(layout.changes[2]!.hu).toBe(80)
  })

  it('builds non-expandable fold gaps for partial patches', () => {
    const input: SplitDiffInput = {
      oldLines: ['ctx1', 'del1', 'ctx2'],
      newLines: ['ctx1', 'add1', 'add2', 'ctx2'],
      isPartial: true,
      hunks: [
        {
          collapsedBefore: 42,
          deletionStart: 43,
          deletionCount: 3,
          deletionLineIndex: 0,
          additionStart: 43,
          additionCount: 4,
          additionLineIndex: 0,
          hunkContent: [
            { type: 'context', lines: 1, deletionLineIndex: 0, additionLineIndex: 0 },
            {
              type: 'change',
              deletions: 1,
              deletionLineIndex: 1,
              additions: 2,
              additionLineIndex: 1,
            },
            { type: 'context', lines: 1, deletionLineIndex: 2, additionLineIndex: 3 },
          ],
        },
      ],
    }

    const layout = buildSplitLayout(input, new Set())
    const folds = layout.segments.filter((s) => s.kind === 'fold')
    expect(folds).toHaveLength(2)
    expect(folds[0]!.count).toBe(42)
    expect(folds[0]!.expandable).toBe(false)
    expect(folds[1]!.count).toBe(0)
    expect(folds[1]!.expandable).toBe(false)
    expect(layout.changes).toHaveLength(1)
    expect(layout.changes[0]!.oldLine).toBe(44)
    expect(layout.changes[0]!.newLine).toBe(44)
  })
})

describe('synchronized scroll alignment', () => {
  it('keeps both sides aligned at every unchanged line across long insertions and deletions', () => {
    const input = makeFullDiff([
      { same: linesOf('head', 40) },
      { old: [], next: linesOf('long_insert', 120) },
      { same: linesOf('middle', 40) },
      { old: linesOf('long_delete', 150), next: [] },
      { same: linesOf('tail', 40) },
    ])
    // Expand all folds so every unchanged line is directly checked.
    const initial = buildSplitLayout(input, new Set())
    const allKeys = new Set(initial.segments.filter((s) => s.kind === 'fold').map((s) => s.key))
    const layout = buildSplitLayout(input, allKeys)
    const viewportHeight = 600

    // Endpoints stay exact (top padding at t=0, bottom padding at t=maxScroll).
    const atTop = computeScrollOffsets(layout, 0, viewportHeight)
    expect(atTop.offsetLeft).toBe(0)
    expect(atTop.offsetRight).toBe(0)

    const maxScroll = layout.totalScroll - viewportHeight
    const atBottom = computeScrollOffsets(layout, maxScroll, viewportHeight)
    expect(atBottom.offsetLeft).toBeCloseTo(layout.totalLeft - viewportHeight, 6)
    expect(atBottom.offsetRight).toBeCloseTo(layout.totalRight - viewportHeight, 6)

    // For every unchanged segment, every single line inside it aligns horizontally at screen Y
    // when scrolled to that line.
    for (const seg of layout.segments) {
      if (seg.kind !== 'same') continue
      for (let k = 0; k < seg.count; k++) {
        const uLine = seg.u + k * layout.rowHeight + layout.rowHeight / 2
        const t = scrollTopForUnifiedY(layout, uLine, viewportHeight)
        const { offsetLeft, offsetRight } = computeScrollOffsets(layout, t, viewportHeight)
        const leftScreenY = seg.yl + k * layout.rowHeight - offsetLeft
        const rightScreenY = seg.yr + k * layout.rowHeight - offsetRight
        expect(Math.abs(leftScreenY - rightScreenY)).toBeLessThan(1e-6)
      }
    }
  })

  it('pauses the empty side while a long insertion passes and exits aligned on the next unchanged line', () => {
    const input = makeFullDiff([
      { same: linesOf('before', 40) },
      { old: [], next: linesOf('ins', 80) },
      { same: linesOf('after', 40) },
    ])
    const initial = buildSplitLayout(input, new Set())
    const layout = buildSplitLayout(
      input,
      new Set(initial.segments.filter((s) => s.kind === 'fold').map((s) => s.key)),
    )
    const ins = layout.changes[0]!
    const afterSeg = layout.segments[2]!

    // Throughout the insertion, left stays pinned at ins.yl while right advances 1:1.
    const startLeft = mapUnifiedToSide(layout, ins.u, 'left')
    const midLeft = mapUnifiedToSide(layout, ins.u + ins.hu / 2, 'left')
    const endLeft = mapUnifiedToSide(layout, ins.u + ins.hu, 'left')
    expect(startLeft).toBe(ins.yl)
    expect(midLeft).toBe(ins.yl)
    expect(endLeft).toBe(afterSeg.yl)

    const midRight = mapUnifiedToSide(layout, ins.u + ins.hu / 2, 'right')
    const endRight = mapUnifiedToSide(layout, ins.u + ins.hu, 'right')
    expect(midRight).toBe(ins.yr + ins.hr / 2)
    expect(endRight).toBe(afterSeg.yr)
  })

  it('frames changes cleanly for F7 stepping and locates next/previous changes from scroll position', () => {
    const input = makeFullDiff([
      { same: linesOf('s0', 30) },
      { old: ['a'], next: ['b', 'c'] },
      { same: linesOf('s1', 30) },
      { old: [], next: linesOf('ins', 20) },
      { same: linesOf('s2', 30) },
      { old: linesOf('del', 15), next: [] },
      { same: linesOf('s3', 10) },
    ])
    const layout = buildSplitLayout(input, new Set())
    const viewportHeight = 400

    for (let i = 0; i < layout.changes.length; i++) {
      const t = scrollTopForChange(layout, i, viewportHeight)
      const { offsetLeft, offsetRight } = computeScrollOffsets(layout, t, viewportHeight)
      const seg = layout.changes[i]!
      const topY = Math.min(seg.yl - offsetLeft, seg.yr - offsetRight)
      expect(topY).toBeGreaterThanOrEqual(-1)
      expect(topY).toBeLessThan(viewportHeight)
    }

    expect(findNextChangeFromScroll(layout, 0, viewportHeight, 1)).toBe(0)
    expect(findNextChangeFromScroll(layout, 0, viewportHeight, -1)).toBe(-1)

    const atSecond = scrollTopForChange(layout, 1, viewportHeight)
    expect(findNextChangeFromScroll(layout, atSecond, viewportHeight, 1)).toBe(2)
    expect(findNextChangeFromScroll(layout, atSecond, viewportHeight, -1)).toBe(0)
  })
})

describe('virtualization bounds and ribbon geometry', () => {
  it('returns only visible segments and ribbons on a 10,000-line / 300-change file', () => {
    const blocks: ({ same: string[] } | { old: string[]; next: string[] })[] = []
    for (let b = 0; b < 300; b++) {
      blocks.push({ same: linesOf(`s_${b}`, 30) })
      if (b % 3 === 0) blocks.push({ old: [`old_${b}`], next: [`new_${b}_1`, `new_${b}_2`] })
      else if (b % 3 === 1) blocks.push({ old: [], next: linesOf(`add_${b}`, 5) })
      else blocks.push({ old: linesOf(`del_${b}`, 5), next: [] })
    }
    const input = makeFullDiff(blocks)
    const layout = buildSplitLayout(input, new Set())
    expect(layout.changes).toHaveLength(300)

    const viewportHeight = 700
    const midScroll = (layout.totalScroll - viewportHeight) / 2
    const { offsetLeft, offsetRight } = computeScrollOffsets(layout, midScroll, viewportHeight)

    const leftBounds = visibleSegmentBounds(layout, 'left', offsetLeft, viewportHeight, 200)
    const rightBounds = visibleSegmentBounds(layout, 'right', offsetRight, viewportHeight, 200)
    const ribbonBounds = visibleRibbonBounds(layout, offsetLeft, offsetRight, viewportHeight, 60)

    expect(leftBounds).not.toBeNull()
    expect(rightBounds).not.toBeNull()
    expect(ribbonBounds).not.toBeNull()
    // Only a tiny window of the ~1,200 segments is in view at any scroll offset.
    expect(leftBounds![1] - leftBounds![0]).toBeLessThan(40)
    expect(rightBounds![1] - rightBounds![0]).toBeLessThan(40)
    expect(ribbonBounds![1] - ribbonBounds![0]).toBeLessThan(30)
  })

  it('draws thin marker caps on the empty side for additions and deletions', () => {
    const input = makeFullDiff([
      { same: ['a'] },
      { old: [], next: ['b', 'c'] },
      { same: ['d'] },
      { old: ['e', 'f'], next: [] },
      { same: ['g'] },
    ])
    const layout = buildSplitLayout(input, new Set())
    const addGeom = buildRibbonGeometry(layout.changes[0]!, 0, 0, 112, 36)
    expect(addGeom.leftCapPath).toBe('M0 28H36')
    expect(addGeom.rightCapPath).toBeNull()
    expect(addGeom.fillPath).toContain('M36 27.25C56 27.25 56 28 76 28V68')

    const goneGeom = buildRibbonGeometry(layout.changes[1]!, 0, 0, 112, 36)
    expect(goneGeom.leftCapPath).toBeNull()
    expect(goneGeom.rightCapPath).toBe('M76 88H112')
  })
})

describe('word diff and token splitting', () => {
  it('highlights changed words inside modified blocks and suppresses full rewrites', () => {
    const modInput = makeFullDiff([
      {
        old: ["import { daysSince } from '../lib/time'"],
        next: ["import { assertRefundable } from './guard'"],
      },
      {
        old: ['if (daysSince(order.paidAt) > 30) {', "  throw new Error('closed')", '}'],
        next: ['assertRefundable(order, amount)'],
      },
    ])
    const layout = buildSplitLayout(modInput, new Set())

    const w0 = computeChangeWordHighlights(modInput.oldLines, modInput.newLines, layout.changes[0]!)
    expect(w0).not.toBeNull()
    expect(w0!.left.get(0)).toBeDefined()
    expect(w0!.right.get(0)).toBeDefined()

    // Complete rewrite (< 34% shared words) returns null to stay calm.
    const w1 = computeChangeWordHighlights(modInput.oldLines, modInput.newLines, layout.changes[1]!)
    expect(w1).toBeNull()
  })

  it('splits syntax tokens cleanly across word-diff and find-in-file boundaries', () => {
    const spans = splitLineSpans(
      [
        { content: 'const ', color: 'var(--syntax-keyword)' },
        { content: 'refundAmount', color: 'var(--text-primary)' },
        { content: ' = 42', color: 'var(--syntax-number)' },
      ],
      [[6, 18]],
      [{ start: 12, end: 18, matchIndex: 0 }],
      0,
    )
    expect(spans).toEqual([
      {
        text: 'const ',
        color: 'var(--syntax-keyword)',
        fontStyle: undefined,
        fontWeight: undefined,
        word: false,
        find: null,
      },
      {
        text: 'refund',
        color: 'var(--text-primary)',
        fontStyle: undefined,
        fontWeight: undefined,
        word: true,
        find: null,
      },
      {
        text: 'Amount',
        color: 'var(--text-primary)',
        fontStyle: undefined,
        fontWeight: undefined,
        word: true,
        find: 'current',
      },
      {
        text: ' = 42',
        color: 'var(--syntax-number)',
        fontStyle: undefined,
        fontWeight: undefined,
        word: false,
        find: null,
      },
    ])
  })
})

describe('searchSplitDiff', () => {
  it('marks hits on both sides, including old-only, new-only, and folded lines', () => {
    const input = makeFullDiff([
      { same: ['const shared = 1'] },
      { old: ['const oldTarget = 2'], next: ['const newTarget = 3'] },
      { same: linesOf('pad', 15) },
      { old: ['const endVal = 4'], next: ['const endVal = 5'] },
    ])
    // Put a searchable token inside the folded middle stretch (line index 8 in old/new).
    input.oldLines[8] = 'const hiddenTarget = 99'
    input.newLines[8] = 'const hiddenTarget = 99'

    const layout = buildSplitLayout(input, new Set())
    const result = searchSplitDiff(layout, input.oldLines, input.newLines, 'target')

    expect(result.matches).toHaveLength(3)
    expect(result.matches[0]!.side).toBe('left')
    expect(result.matches[1]!.side).toBe('right')
    expect(result.matches[2]!.side).toBe('both')
    expect(result.matches[2]!.foldKey).not.toBeNull()

    // Both lookup maps carry the line's spans.
    expect(result.leftByLine.get(1)).toHaveLength(1)
    expect(result.rightByLine.get(1)).toHaveLength(1)
    expect(result.leftByLine.get(8)).toHaveLength(1)
    expect(result.rightByLine.get(8)).toHaveLength(1)

    // Scroll target for any match is finite and within [0, maxScroll].
    const t = scrollTopForSegmentLine(
      layout,
      result.matches[2]!.segIndex,
      result.matches[2]!.lineOffset,
      400,
    )
    expect(t).toBeGreaterThanOrEqual(0)
  })
})

describe('multi-line word diff accuracy', () => {
  it('keeps exact column ranges when a single signature wraps onto indented lines', () => {
    const oldLines = [
      'export async function refundOrder(orderId: string, amount: number): Promise<Refund> {',
    ]
    const newLines = [
      'export async function refundOrder(',
      '  orderId: string,',
      '  amount: number,',
      '  reason: RefundReason,',
      '): Promise<Refund> {',
    ]
    const res = computeChangeWordHighlights(oldLines, newLines, {
      changeKind: 'mod',
      oldIndex: 0,
      oldCount: 1,
      newIndex: 0,
      newCount: 5,
    })
    expect(res).not.toBeNull()
    expect(res!.left.size).toBe(0)
    // Only the newly added parameter on line 3 (and trailing comma on line 2) should highlight,
    // never `orderId: string,` on line 1.
    expect(res!.right.has(1)).toBe(false)
    const line3 = res!.right.get(3)
    expect(line3).toBeDefined()
    expect(newLines[3]!.slice(line3![0]![0], line3![0]![1])).toBe('reason: RefundReason,')
  })

  it('keeps exact column ranges across re-indented transaction wrappers and quoted paths', () => {
    const oldLines = ["import { daysSince } from '../lib/time'"]
    const newLines = ["import { assertRefundable } from './guard'"]
    const res = computeChangeWordHighlights(oldLines, newLines, {
      changeKind: 'mod',
      oldIndex: 0,
      oldCount: 1,
      newIndex: 0,
      newCount: 1,
    })
    expect(res).not.toBeNull()
    expect(res!.left.get(0)!.map(([s, e]) => oldLines[0]!.slice(s, e))).toEqual([
      'daysSince',
      "'../lib/time'",
    ])
    expect(res!.right.get(0)!.map(([s, e]) => newLines[0]!.slice(s, e))).toEqual([
      'assertRefundable',
      "'./guard'",
    ])
  })

  it('maps computeUnifiedWordHighlights to exact 1-based line numbers matching split diff', () => {
    const input = makeFullDiff([
      { same: ['export function checkRefund(order: Order) {'] },
      {
        old: [
          '  if (daysSince(order.paidAt) > 30) {',
          '    return { ok: false, reason: "expired" }',
        ],
        next: [
          '  if (daysSince(order.paidAt) > MAX_REFUND_DAYS) {',
          '    return { ok: false, reason: "window_expired" }',
        ],
      },
      { same: ['  }', '}'] },
    ])
    const unified = computeUnifiedWordHighlights({
      deletionLines: input.oldLines,
      additionLines: input.newLines,
      hunks: input.hunks,
    })
    const change = input.hunks[0]!.hunkContent.find((b) => b.type === 'change')!
    const split = computeChangeWordHighlights(input.oldLines, input.newLines, {
      changeKind: 'mod',
      oldIndex: change.deletionLineIndex,
      oldCount: change.deletions,
      newIndex: change.additionLineIndex,
      newCount: change.additions,
    })

    expect(split).not.toBeNull()
    expect(unified.deletions.get(2)).toEqual(split!.left.get(1))
    expect(unified.additions.get(2)).toEqual(split!.right.get(1))
    expect(unified.deletions.get(3)).toEqual(split!.left.get(2))
    expect(unified.additions.get(3)).toEqual(split!.right.get(2))
    const addLine2 = input.newLines[1]!
    expect(unified.additions.get(2)!.map(([s, e]) => addLine2.slice(s, e))).toEqual([
      'MAX_REFUND_DAYS',
    ])
  })
})

describe('diff overview coordinates', () => {
  it('uses the folded scroll extent and accounts for a viewport taller than its contents', () => {
    const input = makeFullDiff([
      { same: linesOf('head', 100) },
      { old: [], next: ['added'] },
      { same: linesOf('tail', 900) },
    ])
    const folded = buildSplitLayout(input, new Set())
    const first = folded.segments.find((segment) => segment.kind === 'fold')
    if (!first) throw new Error('Expected a leading fold')
    // Padding + a fold + four context rows, then one change and the same space below it.
    const top = 8 + 24 + 4 * 20
    expect(splitOverviewGeometry(folded, 400).bands).toEqual([
      { index: 0, tone: 'added', top: top / 4, height: 5 },
    ])
    const expanded = buildSplitLayout(input, new Set([first.key]))
    const band = splitOverviewGeometry(expanded, expanded.totalScroll).bands[0]!
    expect(band.top).toBeCloseTo((100 * (8 + 100 * 20)) / (8 + 100 * 20 + 20 + top))
    expect(splitOverviewGeometry(folded, 0).bands).toEqual([])
  })

  it('maps standalone and embedded discussion offsets after an asymmetric change', () => {
    const input = makeFullDiff([
      { old: [], next: ['one', 'two'] },
      { same: ['common'] },
      { old: ['before'], next: ['after'] },
    ])
    const layout = buildSplitLayout(input, new Set(), DEFAULT_SPLIT_METRICS, [
      { key: 'common', side: 'right', lineNumber: 3, height: 60 },
      { key: 'old', side: 'left', lineNumber: 2, height: 80 },
      { key: 'new', side: 'right', lineNumber: 4, height: 40 },
    ])
    const { threads } = splitOverviewGeometry(layout, 400)
    expect(threads.get('common')).toBe((8 + 40 + 20) / 4)
    expect(threads.get('old')).toBe((8 + 40 + 20 + 60 + 20) / 4)
    expect(threads.get('new')).toBe(threads.get('old'))
  })

  it('preserves nested ranges and original click targets when painting merged bands', () => {
    const bands: OverviewBand[] = [
      { index: 2, tone: 'added', top: 10, height: 10 },
      { index: 3, tone: 'added', top: 11, height: 2 },
      { index: 4, tone: 'added', top: 20.1, height: 1 },
      { index: 5, tone: 'removed', top: 21.1, height: 2 },
    ]
    const marks = mergeOverviewBands(bands)
    expect(marks).toHaveLength(2)
    expect(marks[0]!.height).toBeCloseTo(11.1)
    expect(bands[0]!.height).toBe(10)
    expect(nearestOverviewChange(bands, 41, 200)).toBe(4)
    expect(nearestOverviewChange(bands, 44, 200)).toBe(5)
    expect(nearestOverviewChange(bands, 100, 200)).toBe(5)
    expect(nearestOverviewChange(bands, 0, 0)).toBeNull()
    expect(nearestOverviewChange([], 0, 100)).toBeNull()
  })
})

describe('split diff inline annotations', () => {
  it('opens a fold containing a note and splits the same segment around it', () => {
    const same = Array.from({ length: 30 }, (_, i) => `same-${i + 1}`)
    const input = makeFullDiff([
      { same: same.slice(0, 20) },
      { old: ['old-a'], next: ['new-a'] },
      { same: same.slice(20) },
    ])
    const layout = buildSplitLayout(input, new Set(), DEFAULT_SPLIT_METRICS, [
      { key: 'thread-1', side: 'right', lineNumber: 10, height: 120 },
    ])
    const noteSeg = layout.segments.find((s) => s.kind === 'note')
    expect(noteSeg).toBeDefined()
    expect(noteSeg?.kind === 'note' ? noteSeg.key : null).toBe('thread-1')
    expect(noteSeg!.hl).toBe(120)
    expect(noteSeg!.hr).toBe(120)
    // No fold should hide line 10 where the note is anchored.
    expect(
      layout.segments.some((s) => s.kind === 'fold' && s.newLine <= 10 && s.newLine + s.count > 10),
    ).toBe(false)
    // scrollTopForSideLine locates line 10 on the right side without returning negative values.
    const y = scrollTopForSideLine(layout, 'right', 10, 300)
    expect(y).toBeGreaterThanOrEqual(0)
    expect(y).toBeLessThanOrEqual(layout.totalScroll)
  })

  it('embeds notes inside a change segment without shifting change indices or ribbon geometry', () => {
    const input = makeFullDiff([
      { same: ['a', 'b'] },
      { old: ['old-1', 'old-2'], next: ['new-1', 'new-2', 'new-3'] },
      { same: ['c', 'd'] },
    ])
    const layout = buildSplitLayout(input, new Set(), DEFAULT_SPLIT_METRICS, [
      { key: 't-right', side: 'right', lineNumber: 4, height: 96 },
      { key: 't-left', side: 'left', lineNumber: 3, height: 64 },
    ])
    const change = layout.segments.find((s) => s.kind === 'change')
    expect(change && change.kind === 'change').toBe(true)
    if (change && change.kind === 'change') {
      expect(change.notes).toHaveLength(2)
      const rightNote = change.notes!.find((n) => n.key === 't-right')!
      const leftNote = change.notes!.find((n) => n.key === 't-left')!
      // Right line 4 is offset 1 inside change (newLine = 3), placed below row 2 (offset 1).
      expect(rightNote.side).toBe('right')
      expect(rightNote.afterOffset).toBe(1)
      expect(change.hr).toBe(3 * DEFAULT_SPLIT_METRICS.rowHeight + 96)
      // Left line 3 is offset 0 inside change (oldLine = 3), placed below row 1 (offset 0).
      expect(leftNote.side).toBe('left')
      expect(leftNote.afterOffset).toBe(0)
      expect(change.hl).toBe(2 * DEFAULT_SPLIT_METRICS.rowHeight + 64)
      expect(rightNote.y).toBe(change.yr + 2 * DEFAULT_SPLIT_METRICS.rowHeight)
      expect(leftNote.y).toBe(change.yl + 1 * DEFAULT_SPLIT_METRICS.rowHeight)
    }
    expect(layout.changes).toHaveLength(1)
    expect(layout.changes[0]!.changeIndex).toBe(0)
    const yLine5 = scrollTopForSideLine(layout, 'right', 5, 200)
    expect(yLine5).toBeGreaterThanOrEqual(0)
  })
})

describe('display width calculation for horizontal scrolling', () => {
  it('counts pure Chinese and fullwidth punctuation as 2 cells each', () => {
    const comment = '// ' + '中'.repeat(200)
    expect(lineDisplayWidth(comment + '\n')).toBe(3 + 400)
    expect(lineDisplayWidth('你好，世界！（测试）\r\n')).toBe(20)
  })

  it('handles mixed CJK, ASCII, and combining marks', () => {
    // e + combining acute accent = 1 cell; CJK chars = 2 cells each; ASCII = 1 cell each.
    expect(lineDisplayWidth('cafe\u0301 中文 abc')).toBe(4 + 1 + 4 + 1 + 3)
    expect(lineDisplayWidth('a\u0300\u0301\u0302b')).toBe(2)
  })

  it('advances tabs to tab stops rather than counting a fixed 1 character', () => {
    expect(lineDisplayWidth('\t')).toBe(8)
    expect(lineDisplayWidth('ab\tc')).toBe(8 + 1)
    expect(lineDisplayWidth('中\tx')).toBe(8 + 1)
    expect(lineDisplayWidth('12345678\tx')).toBe(16 + 1)
    expect(lineDisplayWidth('\t\t', 4)).toBe(8)
  })

  it('counts standalone, ZWJ, flag, skin-tone, and variation-selector emoji as 2 cells', () => {
    expect(lineDisplayWidth('😀')).toBe(2)
    expect(lineDisplayWidth('🚀 ok')).toBe(5)
    expect(lineDisplayWidth('👩‍💻')).toBe(2)
    expect(lineDisplayWidth('👨‍👩‍👧‍👦')).toBe(2)
    expect(lineDisplayWidth('🇨🇳')).toBe(2)
    expect(lineDisplayWidth('👍🏽')).toBe(2)
    expect(lineDisplayWidth('❤️')).toBe(2)
  })

  it('picks the candidate widest line by display width rather than UTF-16 length', () => {
    const ascii = 'a'.repeat(120) // length 120, display width 120
    const chinese = '汉'.repeat(80) // length 80, display width 160
    const widest = maxDiffLineDisplayWidth([ascii + '\n'], [chinese + '\n'])
    expect(widest.width).toBe(160)
    expect(widest.line).toBe(chinese)
    expect(widest.longestCharLine).toBe(ascii)
  })
})

describe('horizontal scrolling for split-diff find matches (#11477)', () => {
  it('scrolls right and back left with breathing margin when matches lie offscreen', () => {
    // Reproduces #11477: right pane width 459, maxScrollX 663, first match at 1001..1092, second at 14..105.
    const scrolledRight = scrollLeftForHorizontalSpan(0, 663, 459, 1001, 1092)
    expect(scrolledRight).toBe(663)
    expect(1001 - scrolledRight).toBeGreaterThanOrEqual(0)
    expect(1092 - scrolledRight).toBeLessThanOrEqual(459)

    // Stepping to the short match on the left scrolls back to the left edge.
    const scrolledLeft = scrollLeftForHorizontalSpan(scrolledRight, 663, 459, 14, 105)
    expect(scrolledLeft).toBe(0)
    expect(14 - scrolledLeft).toBeGreaterThanOrEqual(0)
    expect(105 - scrolledLeft).toBeLessThanOrEqual(459)

    // Leaves breathing margin on the right when room remains before maxScrollX.
    const midRight = scrollLeftForHorizontalSpan(0, 1200, 459, 700, 790)
    expect(midRight).toBe(790 + 32 - 459)

    // Leaves breathing margin on the left when scrolling back to a mid-line match.
    const midLeft = scrollLeftForHorizontalSpan(900, 1200, 459, 400, 490)
    expect(midLeft).toBe(400 - 32)
  })

  it('leaves scrollLeft unchanged when the match is already fully visible or horizontal scroll is off', () => {
    expect(scrollLeftForHorizontalSpan(200, 1000, 459, 250, 340)).toBe(200)
    expect(scrollLeftForHorizontalSpan(200, 1000, 459, 200, 659)).toBe(200)
    expect(scrollLeftForHorizontalSpan(0, 0, 459, 100, 200)).toBe(0)
  })

  it('brings the start of an over-wide match into view without overshooting bounds', () => {
    const scrolled = scrollLeftForHorizontalSpan(0, 1000, 200, 500, 900)
    expect(scrolled).toBe(500 - 32)
    // Already showing the start of an over-wide match: do not move.
    expect(scrollLeftForHorizontalSpan(scrolled, 1000, 200, 500, 900)).toBe(scrolled)
  })
})
