import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import {
  MIN_TAB_PX,
  computeTabRowFit,
  createTabRowFitController as createSharedTabRowFitController,
  measureTabRowMetrics as measureSharedTabRowMetrics,
  type TabElementLike,
  type TabHeadChildLike,
  type TabHeadElementLike,
  type TabRowElementLike,
  type TabRowFitController,
  type TabRowFitControllerOptions,
  type TabRowFitResult,
  type TabRowMetrics,
} from '@shared/tab-row-fit'
import { useSettingsStore } from '@renderer/stores/settings'
import { createShellResizeDeferrer } from './shell-resize'

export {
  MIN_TAB_PX,
  computeTabRowFit,
  type TabElementLike,
  type TabHeadChildLike,
  type TabHeadElementLike,
  type TabRowElementLike,
  type TabRowFitController,
  type TabRowFitControllerOptions,
  type TabRowFitResult,
  type TabRowMetrics,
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
  return measureSharedTabRowMetrics(row, head, readColumnGap, readHorizontalPadding)
}

/**
 * Caches tab natural widths by signature so `ResizeObserver` callbacks only read
 * `head.clientWidth` without toggling `data-measuring` or forcing synchronous reflows.
 */
export function createTabRowFitController(
  row: TabRowElementLike,
  head: TabHeadElementLike,
  onTightChange: (tight: boolean) => void,
  options?: TabRowFitControllerOptions,
): TabRowFitController {
  return createSharedTabRowFitController(row, head, onTightChange, {
    ...options,
    readColumnGap: options?.readColumnGap ?? defaultReadColumnGap,
    readHorizontalPadding: options?.readHorizontalPadding ?? defaultReadHorizontalPadding,
  })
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
  const uiSize = useSettingsStore((s) => s.settings.appearance.uiSize)
  const textSize = useSettingsStore((s) => s.settings.appearance.textSize)
  const uiFont = useSettingsStore((s) => s.settings.appearance.fonts.ui)
  const uiCjkFont = useSettingsStore((s) => s.settings.appearance.fonts.uiCjk)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const fullSignature = `${signature}\0${uiSize}|${textSize}|${uiFont ?? ''}|${uiCjkFont ?? ''}|${zoom}|${i18n.language}`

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
