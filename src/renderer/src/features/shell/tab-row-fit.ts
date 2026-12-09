import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@renderer/stores/settings'
import { createShellResizeDeferrer } from './shell-resize'

/** Below this width unselected tabs collapse to icon-only mode. */
export const MIN_TAB_PX = 72

export interface TabRowMetrics {
  /** Natural full width (`offsetWidth`) of each tab while `[data-measuring]` is active. */
  widths: readonly number[]
  /** Index of the selected tab, or -1 if none is selected. */
  selected: number
  /** Combined `offsetWidth` of sibling controls in `head` (excluding the strip and `.kp-tabcount`). */
  othersWidth: number
  /** Count of sibling controls included in `othersWidth`. */
  othersCount: number
  /** Computed `columnGap` of `head`. */
  headGap: number
  /** Computed `columnGap` of `row`. */
  rowGap: number
  /** Combined horizontal padding (`paddingLeft + paddingRight`) of `row`. */
  rowPadding?: number
}

export interface TabRowFitResult {
  /** Floored `--stab-cap` pixel limit, or `null` when uncapped or in tight icon-only mode. */
  capPx: number | null
  /** Whether unselected tabs should collapse to icon-only mode. */
  tight: boolean
}

export interface TabElementLike {
  offsetWidth: number
  dataset: Record<string, string | undefined>
}

export interface TabRowElementLike {
  dataset: Record<string, string | undefined>
  style: {
    setProperty(name: string, value: string): void
    removeProperty(name: string): void
  }
  querySelectorAll(selector: string): Iterable<TabElementLike>
}

export interface TabHeadChildLike {
  offsetWidth?: number
  classList: { contains(token: string): boolean }
}

export interface TabHeadElementLike {
  clientWidth: number
  children: Iterable<TabHeadChildLike>
}

export interface TabRowFitController {
  /** Re-measures natural widths when `signature` changes, then applies the fit for current width. */
  updateSignature(signature: string): void
  /** Recomputes `--stab-cap` and `tight` from cached natural widths and `head.clientWidth`. */
  resize(): void
  /** Drops cached natural widths (e.g. after web fonts finish loading) and re-measures. */
  invalidate(): void
}

/** Pure fit calculation: long names yield first so unselected tabs share the remaining room. */
export function computeTabRowFit(
  metrics: TabRowMetrics,
  headClientWidth: number,
  minTabPx = MIN_TAB_PX,
): TabRowFitResult {
  const selectedWidth =
    metrics.selected >= 0 && metrics.selected < metrics.widths.length
      ? metrics.widths[metrics.selected]!
      : 0
  const room =
    headClientWidth -
    metrics.othersWidth -
    metrics.headGap * metrics.othersCount -
    metrics.rowGap * Math.max(0, metrics.widths.length - 1) -
    (metrics.rowPadding ?? 0) -
    selectedWidth
  const rest = metrics.widths.filter((_, index) => index !== metrics.selected).sort((a, b) => a - b)
  let left = room
  let cap = Number.POSITIVE_INFINITY
  for (let index = 0; index < rest.length; index++) {
    const count = rest.length - index
    if (rest[index]! * count <= left) left -= rest[index]!
    else {
      cap = left / count
      break
    }
  }
  const tight = cap < minTabPx
  const capPx = tight || cap === Number.POSITIVE_INFINITY ? null : Math.floor(cap)
  return { capPx, tight }
}

function getOtherChildren(head: TabHeadElementLike, row: TabRowElementLike): TabHeadChildLike[] {
  const others: TabHeadChildLike[] = []
  for (const child of head.children) {
    if ((child as unknown) !== (row as unknown) && !child.classList.contains('kp-tabcount')) {
      others.push(child)
    }
  }
  return others
}

/**
 * Measures each tab's natural width and the strip's static sibling overhead once.
 * Returns `null` when tabs exist but layout has not painted yet (all zero widths), so the caller
 * retries on the first non-zero resize instead of caching zeros.
 */
export function measureTabRowMetrics(
  row: TabRowElementLike,
  head: TabHeadElementLike,
  readColumnGap: (el: unknown) => number = defaultReadColumnGap,
  readHorizontalPadding: (el: unknown) => number = defaultReadHorizontalPadding,
): TabRowMetrics | null {
  row.dataset.measuring = ''
  const tabs = [...row.querySelectorAll(':scope > .kp-stab')]
  const widths = tabs.map((tab) => tab.offsetWidth)
  delete row.dataset.measuring
  if (tabs.length > 0 && widths.every((width) => width === 0)) return null
  const selected = tabs.findIndex((tab) => tab.dataset.selected !== undefined)
  const others = getOtherChildren(head, row)
  const othersWidth = others.reduce((sum, child) => sum + (child.offsetWidth ?? 0), 0)
  const headGap = readColumnGap(head)
  const rowGap = readColumnGap(row)
  const rowPadding = readHorizontalPadding(row)
  return {
    widths,
    selected,
    othersWidth,
    othersCount: others.length,
    headGap,
    rowGap,
    rowPadding,
  }
}

function defaultReadColumnGap(el: unknown): number {
  if (typeof getComputedStyle !== 'function') return 0
  return Number.parseFloat(getComputedStyle(el as Element).columnGap) || 0
}

function defaultReadHorizontalPadding(el: unknown): number {
  if (typeof getComputedStyle !== 'function') return 0
  const style = getComputedStyle(el as Element)
  return (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
}

/**
 * Caches tab natural widths by signature so `ResizeObserver` callbacks only read
 * `head.clientWidth` without toggling `data-measuring` or forcing synchronous reflows.
 */
export function createTabRowFitController(
  row: TabRowElementLike,
  head: TabHeadElementLike,
  onTightChange: (tight: boolean) => void,
  options?: {
    minTabPx?: number
    readColumnGap?: (el: unknown) => number
    readHorizontalPadding?: (el: unknown) => number
  },
): TabRowFitController {
  const minTabPx = options?.minTabPx ?? MIN_TAB_PX
  const readColumnGap = options?.readColumnGap ?? defaultReadColumnGap
  const readHorizontalPadding = options?.readHorizontalPadding ?? defaultReadHorizontalPadding
  let cachedSignature: string | null = null
  let cachedMetrics: TabRowMetrics | null = null
  let lastCapPx: number | null | undefined = undefined
  let lastTight: boolean | undefined = undefined

  const apply = (headWidth: number): void => {
    if (!cachedMetrics || headWidth <= 0) return
    const { capPx, tight } = computeTabRowFit(cachedMetrics, headWidth, minTabPx)
    if (capPx !== lastCapPx) {
      lastCapPx = capPx
      if (capPx === null) row.style.removeProperty('--stab-cap')
      else row.style.setProperty('--stab-cap', `${capPx}px`)
    }
    if (tight !== lastTight) {
      lastTight = tight
      onTightChange(tight)
    }
  }

  const measureAndApply = (signature: string): void => {
    cachedSignature = signature
    const headWidth = head.clientWidth
    if (headWidth <= 0) {
      cachedMetrics = null
      return
    }
    cachedMetrics = measureTabRowMetrics(row, head, readColumnGap, readHorizontalPadding)
    apply(headWidth)
  }

  return {
    updateSignature(signature: string): void {
      if (signature !== cachedSignature || cachedMetrics === null) {
        measureAndApply(signature)
        return
      }
      apply(head.clientWidth)
    },
    resize(): void {
      const headWidth = head.clientWidth
      if (headWidth <= 0) return
      const othersCount = getOtherChildren(head, row).length
      if (cachedMetrics === null || othersCount !== cachedMetrics.othersCount) {
        cachedMetrics = measureTabRowMetrics(row, head, readColumnGap, readHorizontalPadding)
      }
      apply(headWidth)
    },
    invalidate(): void {
      cachedMetrics = null
      if (cachedSignature !== null) measureAndApply(cachedSignature)
    },
  }
}

/**
 * Shared tab-row fit hook used by both the side panel tab bar and the bottom terminal dock.
 * Re-measures natural widths only when the tab signature, typography, zoom, or locale changes.
 */
export function useTabRowFit(signature: string): {
  stripRef: RefObject<HTMLDivElement | null>
  tight: boolean
} {
  const stripRef = useRef<HTMLDivElement>(null)
  const controllerRef = useRef<TabRowFitController | null>(null)
  const [tight, setTight] = useState(false)
  const { i18n } = useTranslation()
  const textSize = useSettingsStore((s) => s.settings.appearance.textSize)
  const uiFont = useSettingsStore((s) => s.settings.appearance.fonts.ui)
  const uiCjkFont = useSettingsStore((s) => s.settings.appearance.fonts.uiCjk)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const fullSignature = `${signature}\0${textSize}|${uiFont ?? ''}|${uiCjkFont ?? ''}|${zoom}|${i18n.language}`

  useLayoutEffect(() => {
    const row = stripRef.current
    const head = row?.parentElement
    if (!row || !head) return
    const controller = createTabRowFitController(row, head, setTight)
    controllerRef.current = controller
    const resizeDefer = createShellResizeDeferrer(head, () => controller.resize())
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      controller.resize()
    })
    observer.observe(head)
    let cancelled = false
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    if (fonts && fonts.status !== 'loaded') {
      void fonts.ready.then(() => {
        if (!cancelled) controller.invalidate()
      })
    }
    return () => {
      cancelled = true
      resizeDefer.dispose()
      observer.disconnect()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    controllerRef.current?.updateSignature(fullSignature)
  }, [fullSignature])

  return { stripRef, tight }
}
