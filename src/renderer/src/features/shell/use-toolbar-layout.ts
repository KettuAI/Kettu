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
import { useNarrowWindow, usePhoneWindow } from './narrow'
import {
  createShellResizeDeferrer,
  isShellResizing,
  type ShellResizeDeferrer,
} from './shell-resize'
import { useToolbarStore, visibleToolbarItems } from './toolbar-model'

type MeasureSource = 'layout' | 'side' | 'tools'

interface ToolbarChromeMetrics {
  fixedLeftWidth: number
  sidePadRight: number
  headPadRight: number
  rightGap: number
  toolsLeft: number
  toolsWidth: number
}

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
  const phone = usePhoneWindow()
  const sizeKey = useSettingsStore(
    ({ settings: { appearance } }) => `${appearance.zoom}|${appearance.uiSize}`,
  )
  const sidebarStyle = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const toolbarLeft = useSettingsStore((s) => s.settings.appearance.toolbarLeft)
  const toolbarRight = useSettingsStore((s) => s.settings.appearance.toolbarRight)
  const toolbarHidden = useSettingsStore((s) => s.settings.appearance.toolbarHidden)
  const hasFolded = useToolbarStore((s) => s.folded.length > 0)
  const debug = useDebugStore((s) => s.status.on)
  const fullScreen = useWindowFullScreen()

  const { left, right, showHistory } = visibleToolbarItems({
    toolbarLeft,
    toolbarRight,
    toolbarHidden,
  })
  const leftKey = left.join(',')
  const rightKey = right.join(',')

  // Fold only while the sidebar head is shown beside the left group; the activity bar's panel
  // floats without one.
  const active = narrow ? drawer : !collapsed || (peek && sidebarStyle !== 'activity')
  const chromeConfigKey = `${sizeKey}|${sidebarStyle}|${debug ? 1 : 0}|${fullScreen ? 1 : 0}|${narrow ? 1 : 0}|${phone ? 1 : 0}|${leftKey}|${rightKey}|${showHistory ? 1 : 0}`

  const widthCacheRef = useRef(new Map<string, number>())
  const chromeRef = useRef<ToolbarChromeMetrics | null>(null)
  const moreWidthRef = useRef<number>(0)
  const previousFoldedRef = useRef<number | null>(null)
  const lastSizeKeyRef = useRef(sizeKey)
  const lastNarrowRef = useRef(narrow)
  const lastConfigKeyRef = useRef(`${leftKey}|${rightKey}|${showHistory ? 1 : 0}`)
  const lastChromeConfigKeyRef = useRef(chromeConfigKey)
  const lastSideInlineSizeRef = useRef<number>(0)
  const unfoldedToolsWidthRef = useRef<number>(0)
  const unfoldedForKeyRef = useRef<string | null>(null)
  const measureRef = useRef<(source: MeasureSource, sideInlineSize?: number) => void>(() => {})
  const resizeDeferRef = useRef<ShellResizeDeferrer | null>(null)
  const deferredFoldFrameRef = useRef(0)

  useLayoutEffect(() => {
    if (lastSizeKeyRef.current !== sizeKey) {
      lastSizeKeyRef.current = sizeKey
      widthCacheRef.current.clear()
      chromeRef.current = null
      moreWidthRef.current = 0
      previousFoldedRef.current = null
      lastSideInlineSizeRef.current = 0
      unfoldedToolsWidthRef.current = 0
      unfoldedForKeyRef.current = null
    }
    if (lastNarrowRef.current !== narrow) {
      lastNarrowRef.current = narrow
      lastSideInlineSizeRef.current = 0
    }
    const configKey = `${leftKey}|${rightKey}|${showHistory ? 1 : 0}`
    if (lastConfigKeyRef.current !== configKey) {
      lastConfigKeyRef.current = configKey
      chromeRef.current = null
      previousFoldedRef.current = null
      unfoldedToolsWidthRef.current = 0
      unfoldedForKeyRef.current = null
    }
    if (lastChromeConfigKeyRef.current !== chromeConfigKey) {
      lastChromeConfigKeyRef.current = chromeConfigKey
      chromeRef.current = null
      lastSideInlineSizeRef.current = 0
      unfoldedToolsWidthRef.current = 0
    }
  }, [sizeKey, narrow, leftKey, rightKey, showHistory, chromeConfigKey])

  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const app = root.querySelector<HTMLElement>('.ui-as-app')
    const side = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    if (!app || !side || !tools) return

    const leftIds = leftKey ? (leftKey.split(',') as ToolbarItem[]) : []
    const rightIds = rightKey ? (rightKey.split(',') as ToolbarItem[]) : []

    const cancelDeferredFold = (): void => {
      if (deferredFoldFrameRef.current !== 0) {
        cancelAnimationFrame(deferredFoldFrameRef.current)
        deferredFoldFrameRef.current = 0
      }
    }

    const scheduleDeferredFold = (): void => {
      if (deferredFoldFrameRef.current !== 0) return
      deferredFoldFrameRef.current = requestAnimationFrame(() => {
        deferredFoldFrameRef.current = 0
        measureRef.current('layout')
      })
    }

    const measure = (source: MeasureSource, sideInlineSize?: number): void => {
      if (source !== 'tools') cancelDeferredFold()
      const resizing = isShellResizing(app)
      if (resizing && source !== 'side') {
        resizeDeferRef.current?.defer()
      }
      const cache = widthCacheRef.current
      const store = useToolbarStore.getState()

      // While collapsed, never fold and skip reading sidebar/head/item geometry; reuse the cached
      // unfolded corner-tools width whenever chrome config is warm.
      if (!active) {
        if (store.folded.length > 0) {
          if (source === 'tools') {
            scheduleDeferredFold()
            return
          }
          previousFoldedRef.current = 0
          useToolbarStore.setState({ folded: [] })
          return
        }
        previousFoldedRef.current = 0
        if (!resizing) {
          const cachedToolsWidth =
            source !== 'tools'
              ? chromeRef.current && chromeRef.current.toolsWidth > 0
                ? chromeRef.current.toolsWidth
                : unfoldedToolsWidthRef.current
              : 0
          const toolsWidth =
            cachedToolsWidth > 0 ? cachedToolsWidth : tools.getBoundingClientRect().width
          if (toolsWidth > 0) {
            unfoldedToolsWidthRef.current = toolsWidth
            if (chromeRef.current && chromeRef.current.toolsWidth !== toolsWidth) {
              chromeRef.current = { ...chromeRef.current, toolsWidth }
            }
            const trailing = isWeb && window.innerWidth < 720 ? 10 : 16
            const nextWidth = Math.ceil(toolsWidth) + trailing
            if (store.cornerControlsWidth !== nextWidth) {
              useToolbarStore.setState({ cornerControlsWidth: nextWidth })
            }
          }
        }
        return
      }

      if (source === 'side' && sideInlineSize !== undefined && sideInlineSize > 0) {
        lastSideInlineSizeRef.current = sideInlineSize
      }

      const missingMeasured =
        leftIds.some((id) => !cache.has(`left:${id}`)) ||
        rightIds.some((id) => !cache.has(`right:${id}`))

      // Reuse cached button/style measurements when chrome config is unchanged (sidebar edge drags
      // and collapse/expand toggles).
      const canReuseChrome =
        (source === 'side' || source === 'layout') &&
        chromeRef.current !== null &&
        !missingMeasured &&
        moreWidthRef.current > 0

      let measuredSideWidth: number
      if (sideInlineSize !== undefined) {
        measuredSideWidth = sideInlineSize
      } else if (source === 'layout' && canReuseChrome && lastSideInlineSizeRef.current > 0) {
        measuredSideWidth = lastSideInlineSizeRef.current
      } else {
        measuredSideWidth = side.getBoundingClientRect().width
        if (measuredSideWidth > 0) {
          lastSideInlineSizeRef.current = measuredSideWidth
        }
      }

      // Track the expanded/peeking sidebar width for the Settings live preview; defer store writes
      // during active edge drags so non-threshold frames avoid layout reads and Zustand updates.
      if (!resizing) {
        const roundedSideWidth = Math.round(measuredSideWidth)
        if (roundedSideWidth >= SIDEBAR_WIDTH_MIN) {
          if (store.sidebarWidth !== roundedSideWidth) {
            useToolbarStore.setState({ sidebarWidth: roundedSideWidth })
          }
        }
      }

      let chrome = canReuseChrome ? chromeRef.current : null

      if (!chrome) {
        const head = side.querySelector<HTMLElement>(':scope > .ui-as-side__head')
        const acts = head?.querySelector<HTMLElement>('.kettu-side-head-actions') ?? null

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

        const toolsRect = tools.getBoundingClientRect()

        // If a newly enabled or moved button has never been measured on its current side, briefly
        // unfold once for this configuration so this layout pass reads its true width before paint.
        const configKey = `${leftKey}|${rightKey}|${showHistory ? 1 : 0}|${sizeKey}`
        const stillMissing =
          leftIds.some((id) => !cache.has(`left:${id}`)) ||
          rightIds.some((id) => !cache.has(`right:${id}`))
        if (stillMissing && store.folded.length > 0 && unfoldedForKeyRef.current !== configKey) {
          if (source === 'tools') {
            scheduleDeferredFold()
            return
          }
          unfoldedForKeyRef.current = configKey
          previousFoldedRef.current = null
          useToolbarStore.setState({ folded: [] })
          return
        }

        if (moreWidthRef.current <= 0 || measuredSideWidth <= 0) return

        const sideStyle = getComputedStyle(side)
        const sidePadRight = parseFloat(sideStyle.paddingRight) || 0
        const headPadRight = head ? parseFloat(getComputedStyle(head).paddingRight) || 0 : 0
        const rightGap = acts ? parseFloat(getComputedStyle(acts).columnGap) || 0 : 0
        const toolsLeft = toolsRect.left - app.getBoundingClientRect().left
        const hasFoldedLeft = leftIds.some((id) => store.folded.includes(id))
        const unfoldedToolsWidth = hasFoldedLeft ? unfoldedToolsWidthRef.current : toolsRect.width
        if (!hasFoldedLeft && toolsRect.width > 0) {
          unfoldedToolsWidthRef.current = toolsRect.width
        }

        chrome = {
          fixedLeftWidth,
          sidePadRight,
          headPadRight,
          rightGap,
          toolsLeft,
          toolsWidth: unfoldedToolsWidth,
        }
        chromeRef.current = chrome
      }

      const moreWidth = moreWidthRef.current
      if (moreWidth <= 0 || measuredSideWidth <= 0) return

      const availableWidth =
        measuredSideWidth - chrome.sidePadRight - chrome.headPadRight - chrome.toolsLeft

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
        fixedLeftWidth: chrome.fixedLeftWidth,
        leftItems,
        rightItems,
        moreWidth,
        rightGap: chrome.rightGap,
        previousFolded: previousFoldedRef.current,
        active: true,
      })

      const foldChanged = !sameItems(store.folded, result.folded)
      // Changing folded buttons inside toolsObserver's own callback resizes .ui-as-corner__tools at
      // the current broadcast depth and triggers a ResizeObserver loop error; defer only that rare
      // path while sideObserver (shallower depth) and layout effects still fold before paint.
      if (source === 'tools' && foldChanged) {
        scheduleDeferredFold()
        return
      }

      previousFoldedRef.current = result.foldedCount
      const nextState: Partial<{ folded: readonly ToolbarItem[]; cornerControlsWidth: number }> = {}
      if (foldChanged) {
        nextState.folded = result.folded
      }
      // Keep cornerControlsWidth warm while unfolded so collapsing starts with zero shift.
      if (!resizing && result.foldedCount === 0 && store.folded.length === 0) {
        if (chrome.toolsWidth > 0) {
          const trailing = isWeb && window.innerWidth < 720 ? 10 : 16
          const nextWidth = Math.ceil(chrome.toolsWidth) + trailing
          if (store.cornerControlsWidth !== nextWidth) {
            nextState.cornerControlsWidth = nextWidth
          }
        }
      }
      if (Object.keys(nextState).length > 0) {
        useToolbarStore.setState(nextState)
      }
    }

    measureRef.current = measure
    measure('layout')
  }, [frame, active, chromeConfigKey, sizeKey, leftKey, rightKey, showHistory, hasFolded])

  // Keep observers alive across fold and config updates: re-observing .ui-as-side during its own
  // ResizeObserver callback queues an initial notification at the same depth, tripping a loop error.
  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const app = root.querySelector<HTMLElement>('.ui-as-app')
    const side = root.querySelector<HTMLElement>('.ui-as-app > .ui-as-side')
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    if (!app || !side || !tools) return

    const resizeDefer = createShellResizeDeferrer(app, () => {
      measureRef.current('layout')
    })
    resizeDeferRef.current = resizeDefer
    // Keep sidebar width changes live while dragging so buttons fold before colliding with the
    // fixed left corner group; defer() still arms the settle pass once data-resizing clears.
    const sideObserver = new ResizeObserver(([entry]) => {
      resizeDefer.defer()
      const size = entry?.borderBoxSize?.[0]?.inlineSize
      measureRef.current('side', size)
    })
    const toolsObserver = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measureRef.current('tools')
    })
    sideObserver.observe(side)
    toolsObserver.observe(tools)
    const onResize = (): void => {
      if (resizeDefer.defer()) return
      measureRef.current('layout')
    }
    window.addEventListener('resize', onResize)

    return () => {
      if (deferredFoldFrameRef.current !== 0) {
        cancelAnimationFrame(deferredFoldFrameRef.current)
        deferredFoldFrameRef.current = 0
      }
      if (resizeDeferRef.current === resizeDefer) {
        resizeDeferRef.current = null
      }
      resizeDefer.dispose()
      sideObserver.disconnect()
      toolsObserver.disconnect()
      window.removeEventListener('resize', onResize)
    }
  }, [frame])
}
