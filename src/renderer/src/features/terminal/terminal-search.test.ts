import { describe, expect, it, vi } from 'vitest'
import type {
  IBufferCell,
  IBufferLine,
  IDecoration,
  IDecorationOptions,
  IMarker,
  Terminal,
} from '@xterm/xterm'
import { TerminalSearchController, findMatchesInTerminal } from './terminal-search'

interface FakeCellData {
  chars: string
  width: number
  code: number
}

interface FakeRowSpec {
  cells: FakeCellData[]
  isWrapped?: boolean
}

function cell(chars: string, width = 1): FakeCellData {
  return {
    chars,
    width,
    code: chars.length > 0 ? (chars.codePointAt(0) ?? 0) : 0,
  }
}

function emptyCell(): FakeCellData {
  return { chars: '', width: 1, code: 0 }
}

function padRow(cells: FakeCellData[], cols: number): FakeCellData[] {
  const out: FakeCellData[] = []
  for (const item of cells) {
    out.push(item)
    if (item.width === 2) {
      out.push({ chars: '', width: 0, code: 0 })
    }
  }
  while (out.length < cols) out.push(emptyCell())
  return out.slice(0, cols)
}

function cellsFromText(text: string): FakeCellData[] {
  const out: FakeCellData[] = []
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    const wide =
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3000 && cp <= 0x30ff) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      cp >= 0x1f300
    out.push(cell(ch, wide ? 2 : 1))
  }
  return out
}

function makeLine(spec: FakeRowSpec, cols: number): IBufferLine {
  const padded = padRow(spec.cells, cols)
  return {
    isWrapped: Boolean(spec.isWrapped),
    length: padded.length,
    getCell(x: number, scratch?: IBufferCell): IBufferCell | undefined {
      const data = padded[x]
      if (!data) return undefined
      const target = (scratch ?? {}) as IBufferCell & { _data?: FakeCellData }
      target._data = data
      target.getChars = () => target._data!.chars
      target.getWidth = () => target._data!.width
      target.getCode = () => target._data!.code
      return target
    },
    translateToString(trimRight = false): string {
      let end = padded.length
      if (trimRight) {
        while (end > 0 && padded[end - 1]!.code === 0 && padded[end - 1]!.chars === '') end--
      }
      let s = ''
      for (let i = 0; i < end; i++) {
        if (padded[i]!.width === 0) continue
        s += padded[i]!.chars || ' '
      }
      return s
    },
  }
}

function makeFakeTerminal(options: {
  cols?: number
  rows?: number
  viewportY?: number
  baseY?: number
  cursorY?: number
  lines: FakeRowSpec[]
}) {
  const cols = options.cols ?? 40
  const rows = options.rows ?? 10
  let rowSpecs = [...options.lines]
  let viewportY = options.viewportY ?? 0
  let baseY = options.baseY ?? Math.max(0, rowSpecs.length - rows)
  let cursorY = options.cursorY ?? Math.min(rows - 1, Math.max(0, rowSpecs.length - 1 - baseY))

  const markers: (IMarker & { _line: number; disposed: boolean })[] = []
  const decorations: { options: IDecorationOptions; disposed: boolean }[] = []
  const scrollToLine = vi.fn((target: number) => {
    viewportY = target
  })

  const term = {
    cols,
    rows,
    buffer: {
      active: {
        get length() {
          return rowSpecs.length
        },
        get viewportY() {
          return viewportY
        },
        get baseY() {
          return baseY
        },
        get cursorY() {
          return cursorY
        },
        getLine(y: number) {
          const spec = rowSpecs[y]
          return spec ? makeLine(spec, cols) : undefined
        },
        getNullCell() {
          return {
            getChars: () => '',
            getWidth: () => 1,
            getCode: () => 0,
          } as unknown as IBufferCell
        },
      },
    },
    registerMarker(cursorYOffset = 0): IMarker {
      const marker = {
        id: markers.length + 1,
        isDisposed: false,
        disposed: false,
        _line: baseY + cursorY + cursorYOffset,
        get line() {
          return this._line
        },
        onDispose: vi.fn(),
        dispose() {
          this.disposed = true
          this.isDisposed = true
        },
      }
      markers.push(marker)
      return marker as unknown as IMarker
    },
    registerDecoration(opts: IDecorationOptions): IDecoration {
      const record = { options: opts, disposed: false }
      decorations.push(record)
      return {
        marker: opts.marker,
        options: opts,
        isDisposed: false,
        onRender: vi.fn(),
        onDispose: vi.fn(),
        dispose() {
          record.disposed = true
        },
      } as unknown as IDecoration
    },
    scrollToLine,
  } as unknown as Terminal

  return {
    term,
    markers,
    decorations,
    scrollToLine,
    appendLines(next: FakeRowSpec[], evictTop = 0) {
      if (evictTop > 0) {
        rowSpecs = rowSpecs.slice(evictTop)
        for (const m of markers) {
          if (m.disposed) continue
          m._line = m._line - evictTop
          if (m._line < 0) m._line = -1
        }
      }
      rowSpecs.push(...next)
      baseY = Math.max(0, rowSpecs.length - rows)
      cursorY = Math.min(rows - 1, Math.max(0, rowSpecs.length - 1 - baseY))
    },
    setViewportY(y: number) {
      viewportY = y
    },
  }
}

describe('findMatchesInTerminal', () => {
  it('computes exact cell columns and widths for CJK and emoji glyphs', () => {
    const { term } = makeFakeTerminal({
      cols: 40,
      lines: [
        { cells: cellsFromText('编译错误: failed') },
        { cells: cellsFromText('🔥ERR 报错信息') },
      ],
    })

    const asciiAfterCjk = findMatchesInTerminal(term, 'failed', {
      caseSensitive: false,
      regex: false,
    })
    expect(asciiAfterCjk.invalidRegex).toBe(false)
    // 4 wide CJK glyphs (8 cols) + ": " (2 cols) = col 10.
    expect(asciiAfterCjk.matches).toEqual([
      { line: 0, col: 10, length: 6, spans: [{ line: 0, col: 10, length: 6 }] },
    ])

    const cjkKeyword = findMatchesInTerminal(term, '错误', {
      caseSensitive: false,
      regex: false,
    })
    // First two wide glyphs occupy cols 0..3; the next two occupy cols 4..7 (width 4).
    expect(cjkKeyword.matches).toEqual([
      { line: 0, col: 4, length: 4, spans: [{ line: 0, col: 4, length: 4 }] },
    ])

    const afterEmoji = findMatchesInTerminal(term, 'ERR', {
      caseSensitive: true,
      regex: false,
    })
    // Surrogate-pair emoji occupies cols 0..1; "ERR" starts at col 2.
    expect(afterEmoji.matches).toEqual([
      { line: 1, col: 2, length: 3, spans: [{ line: 1, col: 2, length: 3 }] },
    ])

    const emojiMatch = findMatchesInTerminal(term, '🔥', {
      caseSensitive: false,
      regex: false,
    })
    expect(emojiMatch.matches).toEqual([
      { line: 1, col: 0, length: 2, spans: [{ line: 1, col: 0, length: 2 }] },
    ])
  })

  it('produces multi-row spans for wrapped matches and skips implicit wide-glyph wrap padding', () => {
    const { term } = makeFakeTerminal({
      cols: 5,
      lines: [
        // 4 ASCII chars + 1 implicit null padding cell before a wrapped double-width glyph.
        { cells: [...cellsFromText('abcd'), emptyCell()], isWrapped: false },
        { cells: cellsFromText('中ok'), isWrapped: true },
      ],
    })

    const acrossWrap = findMatchesInTerminal(term, 'cd中o', {
      caseSensitive: true,
      regex: false,
    })
    expect(acrossWrap.matches).toEqual([
      {
        line: 0,
        col: 2,
        length: 2,
        spans: [
          { line: 0, col: 2, length: 2 },
          { line: 1, col: 0, length: 3 },
        ],
      },
    ])
  })

  it('supports case sensitivity, regex matching, invalid regex errors, and zero-width patterns', () => {
    const { term } = makeFakeTerminal({
      cols: 40,
      lines: [{ cells: cellsFromText('Error: err-42 and ERR-7') }],
    })

    const insensitive = findMatchesInTerminal(term, 'err', {
      caseSensitive: false,
      regex: false,
    })
    expect(insensitive.matches.map((m) => m.col)).toEqual([0, 7, 18])

    const sensitive = findMatchesInTerminal(term, 'ERR', {
      caseSensitive: true,
      regex: false,
    })
    expect(sensitive.matches.map((m) => m.col)).toEqual([18])

    const regex = findMatchesInTerminal(term, 'err-\\d+', {
      caseSensitive: false,
      regex: true,
    })
    expect(regex.matches).toEqual([
      { line: 0, col: 7, length: 6, spans: [{ line: 0, col: 7, length: 6 }] },
      { line: 0, col: 18, length: 5, spans: [{ line: 0, col: 18, length: 5 }] },
    ])

    const invalid = findMatchesInTerminal(term, '[unclosed', {
      caseSensitive: false,
      regex: true,
    })
    expect(invalid).toEqual({ matches: [], invalidRegex: true })

    // Zero-width regex patterns must terminate cleanly without hanging.
    const zeroWidth = findMatchesInTerminal(term, '^', {
      caseSensitive: false,
      regex: true,
    })
    expect(zeroWidth).toEqual({ matches: [], invalidRegex: false })
  })
})

describe('TerminalSearchController', () => {
  it('navigates across matches, highlights all wrapped spans, and disposes decorations on clear', () => {
    const fake = makeFakeTerminal({
      cols: 6,
      rows: 2,
      viewportY: 0,
      lines: [
        { cells: cellsFromText('xxFOOB'), isWrapped: false },
        { cells: cellsFromText('ARyy'), isWrapped: true },
        { cells: cellsFromText('plain'), isWrapped: false },
        { cells: cellsFromText('FOOBAR'), isWrapped: false },
      ],
    })

    const ctrl = new TerminalSearchController(fake.term)
    const initial = ctrl.search('FOOBAR', { caseSensitive: true, regex: false })
    expect(initial).toEqual({ total: 2, current: 1, invalidRegex: false })
    // Wrapped match #1 produces 2 base spans + 2 active spans; match #2 produces 1 base span.
    const live = fake.decorations.filter((d) => !d.disposed)
    expect(live).toHaveLength(5)
    expect(live.map((d) => [d.options.marker.line, d.options.x, d.options.width])).toEqual([
      [0, 2, 4],
      [1, 0, 2],
      [3, 0, 6],
      [0, 2, 4],
      [1, 0, 2],
    ])

    const next = ctrl.step(1)
    expect(next).toEqual({ total: 2, current: 2, invalidRegex: false })
    expect(fake.scrollToLine).toHaveBeenCalledTimes(1)

    const wrapped = ctrl.step(1)
    expect(wrapped).toEqual({ total: 2, current: 1, invalidRegex: false })

    ctrl.clear()
    expect(fake.decorations.every((d) => d.disposed)).toBe(true)
    expect(fake.markers.every((m) => m.disposed)).toBe(true)
  })

  it('preserves the user active match and viewport scroll on live output and scrollback eviction', () => {
    const fake = makeFakeTerminal({
      cols: 30,
      rows: 3,
      viewportY: 0,
      lines: [
        { cells: cellsFromText('line 0') },
        { cells: cellsFromText('ERR first') },
        { cells: cellsFromText('ERR second') },
        { cells: cellsFromText('line 3') },
        { cells: cellsFromText('ERR third') },
      ],
    })

    const ctrl = new TerminalSearchController(fake.term)
    // Viewport shows lines 0..2, so initial active match is line 2 ("ERR second", 2/3).
    expect(ctrl.search('ERR', { caseSensitive: true, regex: false })).toEqual({
      total: 3,
      current: 2,
      invalidRegex: false,
    })
    // User steps up to line 1 ("ERR first", 1/3).
    expect(ctrl.step(-1)).toEqual({ total: 3, current: 1, invalidRegex: false })
    fake.scrollToLine.mockClear()

    // New log output arrives and evicts line 0 from scrollback: "ERR first" shifts from line 1 -> 0.
    fake.appendLines([{ cells: cellsFromText('ERR fourth') }], 1)
    const refreshed = ctrl.search(
      'ERR',
      { caseSensitive: true, regex: false },
      { preserveCurrent: true },
    )
    // Active match stays anchored on "ERR first" (now 1/4) and viewport is never forcefully scrolled.
    expect(refreshed).toEqual({ total: 4, current: 1, invalidRegex: false })
    expect(fake.scrollToLine).not.toHaveBeenCalled()
  })
})
