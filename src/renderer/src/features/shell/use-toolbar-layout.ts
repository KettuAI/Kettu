import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { ToolbarItem } from '@shared/settings'
import { isWeb } from '@renderer/lib/platform'
import {
  computeToolbarFold,
  SIDEBAR_WIDTH_MIN,
  type ToolbarFoldItem,
} from '@renderer/lib/toolbar-fold'
import { useWindowFullScreen } from '@renderer/lib/window-fullscreen'
import { useDebugStore } from '@renderer/stores/debug'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'
import { useNarrowWindow } from './narrow'
import { useToolbarStore, visibleToolbarItems } from './toolbar-model'

function outerWidth(el: HTMLElement): number {
  const style = getComputedStyle(el)
  const left = parseFloat(style.marginLeft) || 0
  const right = parseFloat(style.marginRight) || 0
  return el.getBoundingClientRect().width + left + right
}

function sameItems(a: readonly ToolbarItem[], b: readonly ToolbarItem[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i])
}

/**
 * Measures the title bar toolbar row with ResizeObserver and keeps it on one row:
 * - While the sidebar is visible (expanded, peeking or open drawer), folds overflowing optional
 *   buttons into the More button with 6 px drag room and 4 px unfold hysteresis.
 * - While the sidebar is collapsed, never folds the left group and tracks its real width for the
 *   main area's top bar inset.
 */
export function useToolbarLayout(frame: RefObject<HTMLDivElement | null>): void {
  const collapsed = useViewStore((s) => s.sidebarCollapsed)
  const drawer = useViewStore((s) => s.sidebarDrawer)
  const peek = useViewStore((s) => s.sidebarPeek !== null)
  const narrow = useNarrowWindow()
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)
  const toolbarLeft = useSettingsStore((s) => s.settings.appearance.toolbarLeft)
  const toolbarRight = useSettingsStore((s) => s.settings.appearance.toolbarRight)
  const toolbarHidden = useSettingsStore((s) => s.settings.appearance.toolbarHidden)
  const foldedLength = useToolbarStore((s) => s.folded.length)
  const debug = useDebugStore((s) => s.status.on)
  const fullScreen = useWindowFullScreen()

  const { left, right, showHistory } = visibleToolbarItems({
    toolbarLeft,
    toolbarRight,
    toolbarHidden,
  })
  const leftKey = left.join(',')
  const rightKey = right.join(',')

  // Fold only while the sidebar head is shown beside the left group.
  const active = narrow ? drawer : !collapsed || peek

  const widthCacheRef = useRef(new Map<string, number>())
  const moreWidthRef = useRef<number>(0)
  const previousFoldedRef = useRef<number | null>(null)
  const lastZoomRef = useRef(zoom)
  const lastConfigKeyRef = useRef(`${leftKey}|${rightKey}|${showHistory ? 1 : 0}`)
  const unfoldedForKeyRef = useRef<string | null>(null)

  useLayoutEffect(() => {
    if (lastZoomRef.current !== zoom) {
      lastZoomRef.current = zoom
      widthCacheRef.current.clear()
      moreWidthRef.current = 0
      previousFoldedRef.current = null
      unfoldedForKeyRef.current = null
    }
    const configKey = `${leftKey}|${rightKey}|${showHistory ? 1 : 0}`
    if (lastConfigKeyRef.current !== configKey) {
      lastConfigKeyRef.current = configKey
      previousFoldedRef.current = null
      unfoldedForKeyRef.current = null
    }
  }, [zoom, leftKey, rightKey, showHistory])

  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const app = root.querySelector<HTMLElement>('.ui-as-app')
    const side = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    if (!app || !side || !tools) return

    const leftIds = leftKey ? (leftKey.split(',') as ToolbarItem[]) : []
    const rightIds = rightKey ? (rightKey.split(',') as ToolbarItem[]) : []
    let disposed = false

    const measure = (sideInlineSize?: number): void => {
      if (disposed) return
      const head = side.querySelector<HTMLElement>(':scope > .ui-as-side__head')
      const acts = head?.querySelector<HTMLElement>('.kettu-side-head-actions') ?? null
      const cache = widthCacheRef.current

      // Measure every currently visible button so widths always come from live layout.
      let fixedLeftWidth = 0
      for (const child of Array.from(tools.children)) {
        if (!(child instanceof HTMLElement)) continue
        const itemId = child.dataset.toolbarItem
        const w = outerWidth(child)
        if (w <= 0) continue
        if (itemId) cache.set(`left:${itemId}`, w)
        else fixedLeftWidth += w
      }

      if (acts) {
        for (const child of Array.from(acts.children)) {
          if (!(child instanceof HTMLElement)) continue
          const w = child.getBoundingClientRect().width
          if (w <= 0) continue
          if (child.hasAttribute('data-toolbar-more')) {
            moreWidthRef.current = w
          } else if (child.dataset.toolbarItem) {
            cache.set(`right:${child.dataset.toolbarItem}`, w)
          }
        }
      }

      if (moreWidthRef.current <= 0) {
        const toggle = tools.querySelector<HTMLElement>('[data-sidebar-toggle]')
        const fallback = toggle?.getBoundingClientRect().width ?? 0
        if (fallback > 0) moreWidthRef.current = fallback
      }

      const store = useToolbarStore.getState()

      // Track the expanded/peeking sidebar width for the Settings live preview.
      const measuredSideWidth = sideInlineSize ?? side.offsetWidth
      if (active && measuredSideWidth >= SIDEBAR_WIDTH_MIN) {
        const rounded = Math.round(measuredSideWidth)
        if (store.sidebarWidth !== rounded) {
          useToolbarStore.setState({ sidebarWidth: rounded })
        }
      }

      // While collapsed, never fold and keep cornerControlsWidth synced to the real left group.
      if (!active) {
        previousFoldedRef.current = 0
        if (store.folded.length > 0) {
          useToolbarStore.setState({ folded: [] })
          return
        }
        const toolsWidth = tools.getBoundingClientRect().width
        if (toolsWidth > 0) {
          const trailing = isWeb && window.innerWidth < 720 ? 10 : 16
          const nextWidth = Math.ceil(toolsWidth) + trailing
          if (store.cornerControlsWidth !== nextWidth) {
            useToolbarStore.setState({ cornerControlsWidth: nextWidth })
          }
        }
        return
      }

      // If a newly enabled or moved button has never been measured on its current side, briefly
      // unfold once for this configuration so this layout pass reads its true width before paint.
      const configKey = `${leftKey}|${rightKey}|${showHistory ? 1 : 0}|${zoom}`
      const missingMeasured =
        leftIds.some((id) => !cache.has(`left:${id}`)) ||
        rightIds.some((id) => !cache.has(`right:${id}`))
      if (missingMeasured && store.folded.length > 0 && unfoldedForKeyRef.current !== configKey) {
        unfoldedForKeyRef.current = configKey
        previousFoldedRef.current = null
        useToolbarStore.setState({ folded: [] })
        return
      }

      const moreWidth = moreWidthRef.current
      if (moreWidth <= 0 || measuredSideWidth <= 0) return

      const sideStyle = getComputedStyle(side)
      const sidePadRight = parseFloat(sideStyle.paddingRight) || 0
      const headPadRight = head ? parseFloat(getComputedStyle(head).paddingRight) || 0 : 0
      const rightGap = acts ? parseFloat(getComputedStyle(acts).columnGap) || 0 : 0
      const toolsLeft = tools.getBoundingClientRect().left - app.getBoundingClientRect().left
      const availableWidth = measuredSideWidth - sidePadRight - headPadRight - toolsLeft

      const leftItems: ToolbarFoldItem[] = leftIds.map((id) => ({
        id,
        width: cache.get(`left:${id}`) ?? moreWidth,
      }))
      const rightItems: ToolbarFoldItem[] = rightIds.map((id) => ({
        id,
        width: cache.get(`right:${id}`) ?? moreWidth,
      }))

      const result = computeToolbarFold({
        availableWidth,
        fixedLeftWidth,
        leftItems,
        rightItems,
        moreWidth,
        rightGap,
        previousFolded: previousFoldedRef.current,
        active: true,
      })

      previousFoldedRef.current = result.foldedCount
      const nextState: Partial<{ folded: readonly ToolbarItem[]; cornerControlsWidth: number }> = {}
      if (!sameItems(store.folded, result.folded)) {
        nextState.folded = result.folded
      }
      // Keep cornerControlsWidth warm while unfolded so collapsing starts with zero shift.
      if (result.foldedCount === 0) {
        const toolsWidth = tools.getBoundingClientRect().width
        if (toolsWidth > 0) {
          const trailing = isWeb && window.innerWidth < 720 ? 10 : 16
          const nextWidth = Math.ceil(toolsWidth) + trailing
          if (store.cornerControlsWidth !== nextWidth) {
            nextState.cornerControlsWidth = nextWidth
          }
        }
      }
      if (Object.keys(nextState).length > 0) {
        useToolbarStore.setState(nextState)
      }
    }

    measure()

    const sideObserver = new ResizeObserver(([entry]) => {
      const size = entry?.borderBoxSize?.[0]?.inlineSize
      measure(size)
    })
    const toolsObserver = new ResizeObserver(() => {
      measure()
    })
    sideObserver.observe(side)
    toolsObserver.observe(tools)
    const onResize = (): void => measure()
    window.addEventListener('resize', onResize)

    return () => {
      disposed = true
      sideObserver.disconnect()
      toolsObserver.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [frame, active, zoom, debug, fullScreen, leftKey, rightKey, showHistory, foldedLength])
}
