import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  computeTabRowFit,
  createTabRowFitController,
  MIN_TAB_PX,
  type TabElementLike,
  type TabHeadChildLike,
  type TabHeadElementLike,
  type TabRowElementLike,
} from './tab-row-fit'

const RENDERER_ROOT = path.resolve(import.meta.dirname, '../../..')
const readRenderer = (rel: string): string => readFileSync(path.join(RENDERER_ROOT, rel), 'utf8')

interface FakeTab {
  width: number
  selected: boolean
}

function makeTabRowFixture(options: {
  headWidth: number
  tabs: FakeTab[]
  othersWidths: number[]
  headGap?: number
  rowGap?: number
}) {
  let headWidth = options.headWidth
  let tabs = options.tabs
  let othersWidths = options.othersWidths
  const headGap = options.headGap ?? 2
  const rowGap = options.rowGap ?? 2

  let measuringWrites = 0
  let tabOffsetReads = 0
  let otherOffsetReads = 0
  let gapReads = 0
  let styleWrites = 0
  let styleRemovals = 0
  const styles = new Map<string, string>()

  const datasetTarget: Record<string, string | undefined> = {}
  const dataset = new Proxy(datasetTarget, {
    set(target, prop, value) {
      if (prop === 'measuring') measuringWrites += 1
      target[String(prop)] = value
      return true
    },
    deleteProperty(target, prop) {
      delete target[String(prop)]
      return true
    },
  })

  const row: TabRowElementLike = {
    dataset,
    style: {
      setProperty(name: string, value: string) {
        styleWrites += 1
        styles.set(name, value)
      },
      removeProperty(name: string) {
        styleRemovals += 1
        styles.delete(name)
      },
    },
    querySelectorAll(): Iterable<TabElementLike> {
      return tabs.map((tab) => ({
        get offsetWidth() {
          tabOffsetReads += 1
          return tab.width
        },
        dataset: tab.selected ? { selected: '' } : {},
      }))
    },
  }

  const head: TabHeadElementLike = {
    get clientWidth() {
      return headWidth
    },
    get children(): Iterable<TabHeadChildLike> {
      const list: TabHeadChildLike[] = [
        row as unknown as TabHeadChildLike,
        ...othersWidths.map((width) => ({
          get offsetWidth() {
            otherOffsetReads += 1
            return width
          },
          classList: { contains: () => false },
        })),
      ]
      return list
    },
  }

  const readColumnGap = (el: unknown): number => {
    gapReads += 1
    return el === head ? headGap : rowGap
  }

  return {
    row,
    head,
    readColumnGap,
    styles,
    setHeadWidth(next: number) {
      headWidth = next
    },
    setTabs(next: FakeTab[]) {
      tabs = next
    },
    setOthersWidths(next: number[]) {
      othersWidths = next
    },
    counts: () => ({
      measuringWrites,
      tabOffsetReads,
      otherOffsetReads,
      gapReads,
      styleWrites,
      styleRemovals,
    }),
  }
}

describe('computeTabRowFit', () => {
  it('leaves tabs uncapped when every tab fits at its natural width', () => {
    const result = computeTabRowFit(
      {
        widths: [110, 120, 100],
        selected: 0,
        othersWidth: 28,
        othersCount: 1,
        headGap: 2,
        rowGap: 2,
      },
      400,
    )
    expect(result).toEqual({ capPx: null, tight: false })
  })

  it('caps only the longest unselected tabs while short tabs keep their natural width', () => {
    // Available for unselected: 340 - 28 - 2 - 4 - 110 = 196.
    // Unselected sorted: [60, 160]. 60*2 <= 196 so 60 stays intact, leaving 136 for the 160px tab.
    const result = computeTabRowFit(
      {
        widths: [110, 60, 160],
        selected: 0,
        othersWidth: 28,
        othersCount: 1,
        headGap: 2,
        rowGap: 2,
      },
      340,
    )
    expect(result).toEqual({ capPx: 136, tight: false })
  })

  it('switches to tight icon-only mode below MIN_TAB_PX and clears cap', () => {
    const result = computeTabRowFit(
      {
        widths: [120, 110, 110],
        selected: 0,
        othersWidth: 28,
        othersCount: 1,
        headGap: 2,
        rowGap: 2,
      },
      260,
      MIN_TAB_PX,
    )
    // Room for 2 unselected tabs: 260 - 28 - 2 - 4 - 120 = 106 -> cap = 53 < 72
    expect(result).toEqual({ capPx: null, tight: true })
  })

  it('accounts for horizontal strip padding reserved for inverted tab fillets', () => {
    // Available for unselected: 340 - 28 - 0 - 0 - 18 - 110 = 184 -> 184 / 2 = 92px cap
    const result = computeTabRowFit(
      {
        widths: [110, 140, 140],
        selected: 0,
        othersWidth: 28,
        othersCount: 1,
        headGap: 0,
        rowGap: 0,
        rowPadding: 18,
      },
      340,
    )
    expect(result).toEqual({ capPx: 92, tight: false })
  })
})

describe('createTabRowFitController caching and re-measurement', () => {
  it('measures natural widths once per signature and avoids forced reflow across repeated resizes', () => {
    const fixture = makeTabRowFixture({
      headWidth: 460,
      tabs: [
        { width: 120, selected: true },
        { width: 140, selected: false },
        { width: 150, selected: false },
      ],
      othersWidths: [28],
    })
    const onTight = vi.fn()
    const controller = createTabRowFitController(fixture.row, fixture.head, onTight, {
      readColumnGap: fixture.readColumnGap,
    })

    controller.updateSignature('sig-1')
    expect(fixture.counts()).toMatchObject({
      measuringWrites: 1,
      tabOffsetReads: 3,
      otherOffsetReads: 1,
      gapReads: 2,
    })
    expect(onTight).toHaveBeenLastCalledWith(false)
    expect(fixture.styles.get('--stab-cap')).toBeUndefined()

    // Simulate 25 frames of resizing from 460px down to 220px and back up to 460px.
    for (const width of [420, 380, 340, 300, 260, 220, 280, 340, 400, 460]) {
      fixture.setHeadWidth(width)
      controller.resize()
    }

    // Zero additional measuring toggles, offsetWidth reads, or getComputedStyle reads.
    expect(fixture.counts()).toMatchObject({
      measuringWrites: 1,
      tabOffsetReads: 3,
      otherOffsetReads: 1,
      gapReads: 2,
    })
    expect(onTight).toHaveBeenCalledWith(true)
    expect(onTight).toHaveBeenLastCalledWith(false)
    expect(fixture.styles.get('--stab-cap')).toBeUndefined()
  })

  it('re-measures natural widths when signature changes (tab title, count, font/locale)', () => {
    const fixture = makeTabRowFixture({
      headWidth: 360,
      tabs: [
        { width: 100, selected: true },
        { width: 110, selected: false },
      ],
      othersWidths: [28],
    })
    const onTight = vi.fn()
    const controller = createTabRowFitController(fixture.row, fixture.head, onTight, {
      readColumnGap: fixture.readColumnGap,
    })

    controller.updateSignature('tab-a|short|en|14')
    expect(fixture.counts().measuringWrites).toBe(1)
    expect(fixture.styles.get('--stab-cap')).toBeUndefined()

    // Same signature does not re-measure.
    controller.updateSignature('tab-a|short|en|14')
    expect(fixture.counts().measuringWrites).toBe(1)

    // Renamed / larger font / locale switch updates signature -> triggers re-measure.
    fixture.setTabs([
      { width: 140, selected: true },
      { width: 170, selected: false },
      { width: 170, selected: false },
    ])
    controller.updateSignature('tab-a|much-longer-name|zh|16')
    expect(fixture.counts().measuringWrites).toBe(2)
    // Room: 360 - 28 - 2 - 4 - 140 = 186 -> 186 / 2 = 93px cap
    expect(fixture.styles.get('--stab-cap')).toBe('93px')
    expect(onTight).toHaveBeenLastCalledWith(false)
  })

  it('re-measures when sibling controls change or when invalidated after font load', () => {
    const fixture = makeTabRowFixture({
      headWidth: 320,
      tabs: [
        { width: 120, selected: true },
        { width: 120, selected: false },
      ],
      othersWidths: [28],
    })
    const onTight = vi.fn()
    const controller = createTabRowFitController(fixture.row, fixture.head, onTight, {
      readColumnGap: fixture.readColumnGap,
    })

    controller.updateSignature('sig-1')
    expect(fixture.counts().measuringWrites).toBe(1)

    // Adding a folder picker button next to the strip invalidates othersCount on resize.
    fixture.setOthersWidths([28, 28])
    controller.resize()
    expect(fixture.counts().measuringWrites).toBe(2)

    // Web font load invalidates cached widths.
    fixture.setTabs([
      { width: 135, selected: true },
      { width: 135, selected: false },
    ])
    controller.invalidate()
    expect(fixture.counts().measuringWrites).toBe(3)
  })

  it('defers caching when initially hidden at 0px width and measures once visible', () => {
    const fixture = makeTabRowFixture({
      headWidth: 0,
      tabs: [
        { width: 0, selected: true },
        { width: 0, selected: false },
      ],
      othersWidths: [28],
    })
    const onTight = vi.fn()
    const controller = createTabRowFitController(fixture.row, fixture.head, onTight, {
      readColumnGap: fixture.readColumnGap,
    })

    controller.updateSignature('sig-hidden')
    expect(fixture.counts().measuringWrites).toBe(0)
    expect(onTight).not.toHaveBeenCalled()

    fixture.setHeadWidth(300)
    fixture.setTabs([
      { width: 110, selected: true },
      { width: 180, selected: false },
    ])
    controller.resize()
    expect(fixture.counts().measuringWrites).toBe(1)
    expect(fixture.styles.get('--stab-cap')).toBe('158px')
    expect(onTight).toHaveBeenCalledWith(false)
  })

  it('shares useTabRowFit across SurfaceTabs and TerminalBottomDock with no inline data-measuring loops', () => {
    const surfaceTabs = readRenderer('src/features/shell/surface-tabs.tsx')
    const bottomDock = readRenderer('src/features/terminal/terminal-bottom-dock.tsx')

    expect(surfaceTabs).toContain('useTabRowFit(')
    expect(surfaceTabs).not.toContain('dataset.measuring')
    expect(bottomDock).toContain('useTabRowFit(')
    expect(bottomDock).not.toContain('dataset.measuring')
  })
})
