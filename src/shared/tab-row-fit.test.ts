import { describe, expect, it } from 'vitest'
import {
  MIN_TAB_PX,
  computeTabRowFit,
  createTabRowFitController,
  measureTabRowMetrics,
  type TabElementLike,
  type TabHeadChildLike,
  type TabHeadElementLike,
  type TabRowElementLike,
} from './tab-row-fit'

interface MockTabConfig {
  naturalWidth: number
  shrunkWidth?: number
  selected?: boolean
}

function createFakeHeadAndRow(options: {
  headClientWidth: number
  tabs: MockTabConfig[]
  others?: { width: number; isTabCount?: boolean }[]
}) {
  const dataset: Record<string, string | undefined> = {}
  const styleProps = new Map<string, string>()
  let measureCount = 0
  let tabConfigs = options.tabs

  const row: TabRowElementLike & TabHeadChildLike = {
    dataset,
    classList: { contains: () => false },
    style: {
      setProperty(name: string, value: string) {
        styleProps.set(name, value)
      },
      removeProperty(name: string) {
        styleProps.delete(name)
      },
    },
    querySelectorAll(selector: string): TabElementLike[] {
      expect(selector).toBe(':scope > .kp-stab')
      const measuring = dataset.measuring !== undefined
      if (measuring) measureCount += 1
      return tabConfigs.map((tab) => ({
        // Simulates `.kp-stabs[data-measuring] .kp-stab { flex: none }`: tabs report natural widths
        // only while `[data-measuring]` is active, and shrunk flex widths otherwise.
        offsetWidth: measuring ? tab.naturalWidth : (tab.shrunkWidth ?? tab.naturalWidth),
        dataset: tab.selected ? { selected: '' } : {},
      }))
    },
  }

  let headClientWidth = options.headClientWidth
  const buildChildren = (items: { width: number; isTabCount?: boolean }[]): TabHeadChildLike[] => [
    row,
    ...items.map((item) => ({
      offsetWidth: item.width,
      classList: { contains: (token: string) => token === 'kp-tabcount' && !!item.isTabCount },
    })),
  ]

  let children = buildChildren(options.others ?? [])
  const head: TabHeadElementLike = {
    get clientWidth() {
      return headClientWidth
    },
    get children() {
      return children
    },
  }

  return {
    row,
    head,
    styleProps,
    getMeasureCount: () => measureCount,
    setHeadWidth: (width: number) => {
      headClientWidth = width
    },
    setTabs: (next: MockTabConfig[]) => {
      tabConfigs = next
    },
    setOthers: (next: { width: number; isTabCount?: boolean }[]) => {
      children = buildChildren(next)
    },
  }
}

describe('computeTabRowFit', () => {
  it('returns uncapped non-tight fit when all tabs fit naturally', () => {
    const result = computeTabRowFit(
      {
        widths: [140, 110, 90],
        selected: 0,
        othersWidth: 60,
        othersCount: 2,
        headGap: 4,
        rowGap: 3,
        rowPadding: 8,
      },
      500,
    )
    expect(result).toEqual({ capPx: null, tight: false })
  })

  it('caps long unselected tabs first while preserving short tab widths and flooring fractional caps', () => {
    // Overhead: 0, selected: 100 -> room = 341 - 100 = 241 for rest [60, 150, 160].
    // Short tab (60) fits naturally (60 * 3 = 180 <= 241), leaving 181 for two long tabs -> 90.5 -> 90.
    const result = computeTabRowFit(
      {
        widths: [100, 160, 60, 150],
        selected: 0,
        othersWidth: 0,
        othersCount: 0,
        headGap: 0,
        rowGap: 0,
        rowPadding: 0,
      },
      341,
    )
    expect(result).toEqual({ capPx: 90, tight: false })
  })

  it('stays out of tight mode at the exact MIN_TAB_PX boundary and triggers below it', () => {
    const metrics = {
      widths: [100, 140, 140],
      selected: 0,
      othersWidth: 0,
      othersCount: 0,
      headGap: 0,
      rowGap: 0,
      rowPadding: 0,
    }
    expect(computeTabRowFit(metrics, 100 + MIN_TAB_PX * 2)).toEqual({
      capPx: MIN_TAB_PX,
      tight: false,
    })
    expect(computeTabRowFit(metrics, 100 + MIN_TAB_PX * 2 - 1)).toEqual({
      capPx: null,
      tight: true,
    })
  })

  it('triggers tight mode reliably for crowded terminal strips even when room goes negative', () => {
    // 11 terminals with natural widths in a narrow 420px panel (repro setup for #4010).
    const result = computeTabRowFit(
      {
        widths: [150, 120, 110, 130, 100, 125, 115, 105, 140, 120, 110],
        selected: 0,
        othersWidth: 64,
        othersCount: 2,
        headGap: 4,
        rowGap: 3,
        rowPadding: 8,
      },
      420,
    )
    expect(result).toEqual({ capPx: null, tight: true })
  })

  it('handles single selected tab, unselected rows, empty rows, and custom minTabPx', () => {
    const base = {
      othersWidth: 0,
      othersCount: 0,
      headGap: 0,
      rowGap: 0,
      rowPadding: 0,
    }
    expect(computeTabRowFit({ ...base, widths: [180], selected: 0 }, 120)).toEqual({
      capPx: null,
      tight: false,
    })
    expect(computeTabRowFit({ ...base, widths: [], selected: -1 }, 300)).toEqual({
      capPx: null,
      tight: false,
    })
    expect(computeTabRowFit({ ...base, widths: [120, 120], selected: -1 }, 170, 90)).toEqual({
      capPx: null,
      tight: true,
    })
    expect(computeTabRowFit({ ...base, widths: [120, 120], selected: -1 }, 180, 90)).toEqual({
      capPx: 90,
      tight: false,
    })
  })
})

describe('measureTabRowMetrics', () => {
  it('toggles data-measuring to read unshrunk natural widths, excludes strip and kp-tabcount, and cleans up', () => {
    const harness = createFakeHeadAndRow({
      headClientWidth: 400,
      tabs: [
        { naturalWidth: 140, shrunkWidth: 36 },
        { naturalWidth: 120, shrunkWidth: 32, selected: true },
        { naturalWidth: 110, shrunkWidth: 30 },
      ],
      others: [{ width: 28 }, { width: 42, isTabCount: true }, { width: 24 }],
    })

    const metrics = measureTabRowMetrics(
      harness.row,
      harness.head,
      (el) => (el === harness.head ? 6 : 3),
      () => 8,
    )

    expect(harness.row.dataset.measuring).toBeUndefined()
    expect(metrics).toEqual({
      widths: [140, 120, 110],
      selected: 1,
      othersWidth: 52,
      othersCount: 2,
      headGap: 6,
      rowGap: 3,
      rowPadding: 8,
    })
  })

  it('returns null when tabs exist but layout has not painted yet (all zero widths)', () => {
    const harness = createFakeHeadAndRow({
      headClientWidth: 400,
      tabs: [{ naturalWidth: 0 }, { naturalWidth: 0, selected: true }],
    })

    expect(measureTabRowMetrics(harness.row, harness.head)).toBeNull()
    expect(harness.row.dataset.measuring).toBeUndefined()
  })
})

describe('createTabRowFitController', () => {
  it('caches natural widths across resizes and transitions cleanly between full, capped, and tight modes', () => {
    const harness = createFakeHeadAndRow({
      headClientWidth: 500,
      tabs: [
        { naturalWidth: 140, shrunkWidth: 40, selected: true },
        { naturalWidth: 130, shrunkWidth: 35 },
        { naturalWidth: 130, shrunkWidth: 35 },
      ],
      others: [{ width: 28 }],
    })
    const tightEvents: boolean[] = []
    const controller = createTabRowFitController(
      harness.row,
      harness.head,
      (tight) => tightEvents.push(tight),
      {
        readColumnGap: (el) => (el === harness.head ? 4 : 3),
        readHorizontalPadding: () => 8,
      },
    )

    // Initial wide layout: overhead = 28 + 4 + 6 + 8 = 46, selected = 140, room = 314 >= 260.
    controller.updateSignature('sig-1')
    expect(harness.getMeasureCount()).toBe(1)
    expect(tightEvents).toEqual([false])
    expect(harness.styleProps.has('--stab-cap')).toBe(false)

    // Same signature does not re-measure.
    controller.updateSignature('sig-1')
    expect(harness.getMeasureCount()).toBe(1)

    // Narrow into capped range: headWidth = 366 -> room = 366 - 46 - 140 = 180 -> cap = 90px.
    harness.setHeadWidth(366)
    controller.resize()
    expect(harness.getMeasureCount()).toBe(1)
    expect(harness.styleProps.get('--stab-cap')).toBe('90px')
    expect(tightEvents).toEqual([false])

    // Narrow into tight mode: headWidth = 300 -> room = 114 -> cap = 57 < 72 -> tight.
    harness.setHeadWidth(300)
    controller.resize()
    expect(harness.getMeasureCount()).toBe(1)
    expect(harness.styleProps.has('--stab-cap')).toBe(false)
    expect(tightEvents).toEqual([false, true])

    // Widen back out of tight mode.
    harness.setHeadWidth(500)
    controller.resize()
    expect(harness.getMeasureCount()).toBe(1)
    expect(harness.styleProps.has('--stab-cap')).toBe(false)
    expect(tightEvents).toEqual([false, true, false])
  })

  it('retries measurement after initial zero layout and re-measures when signature, siblings, or fonts invalidate', () => {
    const harness = createFakeHeadAndRow({
      headClientWidth: 0,
      tabs: [{ naturalWidth: 0, selected: true }, { naturalWidth: 0 }],
      others: [{ width: 28 }],
    })
    const tightEvents: boolean[] = []
    const controller = createTabRowFitController(harness.row, harness.head, (tight) =>
      tightEvents.push(tight),
    )

    // Hidden container at width 0 skips measurement and does not cache.
    controller.updateSignature('sig-1')
    expect(harness.getMeasureCount()).toBe(0)
    expect(tightEvents).toEqual([])

    // Container becomes visible, but tabs still report 0 widths -> returns null, retries on next resize.
    harness.setHeadWidth(300)
    controller.resize()
    expect(harness.getMeasureCount()).toBe(1)
    expect(tightEvents).toEqual([])

    // Layout paints real widths.
    harness.setTabs([{ naturalWidth: 140, selected: true }, { naturalWidth: 140 }])
    controller.resize()
    expect(harness.getMeasureCount()).toBe(2)
    expect(tightEvents).toEqual([false])
    expect(harness.styleProps.get('--stab-cap')).toBe('132px')

    // Sibling count changes (e.g. split button added) triggers re-measure on resize.
    harness.setOthers([{ width: 28 }, { width: 80 }])
    controller.resize()
    expect(harness.getMeasureCount()).toBe(3)
    expect(harness.styleProps.has('--stab-cap')).toBe(false)
    expect(tightEvents).toEqual([false, true])

    // Explicit invalidate() (e.g. document.fonts.ready) forces re-measure.
    controller.invalidate()
    expect(harness.getMeasureCount()).toBe(4)

    // New signature forces re-measure.
    controller.updateSignature('sig-2')
    expect(harness.getMeasureCount()).toBe(5)
  })
})
