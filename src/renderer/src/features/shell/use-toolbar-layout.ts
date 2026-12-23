import { useLayoutEffect, useRef, type RefObject } from 'react'
import type { ToolbarItem } from '@shared/settings'
import { isWeb } from '@renderer/lib/platform'
import {
  computeToolbarFold,
  SIDEBAR_WIDTH_MIN,
  TOOLBAR_CLOSED_GAP,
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
import { useToolbarStore } from './toolbar-model'
import { TOP_BAR_BASE_PAD_LEFT, TOP_BAR_CHROME_GAP } from './top-bar-layout'
import { useToolbarItems } from './window-actions'

const ROW = '.ui-as-app > .ui-as-corner'
const DRAWER = '.ui-as-app > .ui-as-side'

type MeasureSource = 'layout' | 'side' | 'tools'

interface ToolbarChromeMetrics {
  fixedLeftWidth: number
  padRight: number
  rightGap: number
  toolsLeft: number
  toolsWidth: number
}

/** From a head's edge to its title with the sidebar shown, less the head's gap after its corner. */
const TITLE_INSET = TOP_BAR_BASE_PAD_LEFT - TOP_BAR_CHROME_GAP

/** The left group's own room in a head that starts after it. */
function leftRoom(toolsWidth: number): number {
  return Math.ceil(toolsWidth) + (isWeb && window.innerWidth < 720 ? 10 : 16)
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
 * - The row is as wide as the sidebar and folds overflowing optional buttons into the More button
 *   with 6 px drag room and 4 px unfold hysteresis. It keeps that width and what it folds while the
 *   sidebar is collapsed, but its right group closes up to the left one (shell.css), and the main
 *   area's heads start right after it.
 * - In a narrow window the right group is in the drawer, so with the drawer closed the left group
 *   never folds and the heads start right after it.
 */
export function useToolbarLayout(frame: RefObject<HTMLDivElement | null>): void {
  const drawer = useViewStore((s) => s.sidebarDrawer)
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const sizeKey = useSettingsStore(
    ({ settings: { appearance } }) => `${appearance.zoom}|${appearance.uiSize}`,
  )
  const sidebarStyle = useSettingsStore((s) => s.settings.appearance.sidebarStyle)
  const hasFolded = useToolbarStore((s) => s.folded.length > 0)
  const debug = useDebugStore((s) => s.status.on)
  const fullScreen = useWindowFullScreen()

  const { left, right, showHistory } = useToolbarItems()
  const leftKey = left.join(',')
  const rightKey = right.join(',')

  // Fold only while the right group is shown beside the left one.
  const active = !narrow || drawer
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
  const sideRef = useRef<HTMLElement | null>(null)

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
    // The box whose right edge the right group is at.
    const side = root.querySelector<HTMLElement>(narrow ? DRAWER : ROW)
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    if (!app || !side || !tools) return
    sideRef.current = side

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

      // With the drawer closed, never fold and skip reading sidebar/head/item geometry; reuse the
      // cached unfolded corner-tools width whenever chrome config is warm.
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
            const nextWidth = leftRoom(toolsWidth)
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

      // Track the sidebar's width while shown for the Settings live preview; defer store writes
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
        const acts = side.querySelector<HTMLElement>('.kettu-side-head-actions')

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

        const head = side.querySelector<HTMLElement>(':scope > .ui-as-side__head')
        const padRight =
          (parseFloat(getComputedStyle(side).paddingRight) || 0) +
          (head ? parseFloat(getComputedStyle(head).paddingRight) || 0 : 0)
        const rightGap = acts ? parseFloat(getComputedStyle(acts).columnGap) || 0 : 0
        const toolsLeft = toolsRect.left - app.getBoundingClientRect().left
        const hasFoldedLeft = leftIds.some((id) => store.folded.includes(id))
        const unfoldedToolsWidth = hasFoldedLeft ? unfoldedToolsWidthRef.current : toolsRect.width
        if (!hasFoldedLeft && toolsRect.width > 0) {
          unfoldedToolsWidthRef.current = toolsRect.width
        }

        chrome = {
          fixedLeftWidth,
          padRight,
          rightGap,
          toolsLeft,
          toolsWidth: unfoldedToolsWidth,
        }
        chromeRef.current = chrome
      }

      const moreWidth = moreWidthRef.current
      if (moreWidth <= 0 || measuredSideWidth <= 0) return

      const availableWidth = measuredSideWidth - chrome.padRight - chrome.toolsLeft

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
      const nextState: Partial<{
        folded: readonly ToolbarItem[]
        cornerControlsWidth: number
        cornerTravel: number
      }> = {}
      if (foldChanged) {
        nextState.folded = result.folded
      }
      // Keep cornerControlsWidth warm so collapsing starts with zero shift. Without a right group
      // the heads start right after the left one.
      if (!resizing) {
        const right = !narrow && (result.showMore || rightIds.length > 0)
        const unfolded = result.foldedCount === 0 && store.folded.length === 0
        // Where a head's title is beside the sidebar.
        const shownWidth = Math.round(measuredSideWidth - chrome.toolsLeft + TITLE_INSET)
        const nextWidth = right
          ? shownWidth - Math.round(Math.max(0, result.gap - TOOLBAR_CLOSED_GAP))
          : unfolded && chrome.toolsWidth > 0
            ? leftRoom(chrome.toolsWidth)
            : null
        if (nextWidth !== null) {
          const nextTravel = Math.max(0, shownWidth - nextWidth)
          if (store.cornerControlsWidth !== nextWidth) nextState.cornerControlsWidth = nextWidth
          if (store.cornerTravel !== nextTravel) nextState.cornerTravel = nextTravel
        }
      }
      if (Object.keys(nextState).length > 0) {
        useToolbarStore.setState(nextState)
      }
    }

    measureRef.current = measure
    measure('layout')
  }, [frame, active, narrow, chromeConfigKey, sizeKey, leftKey, rightKey, showHistory, hasFolded])

  // Keep observers alive across fold and config updates: re-observing either box during its own
  // ResizeObserver callback queues an initial notification at the same depth, tripping a loop error.
  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    const app = root.querySelector<HTMLElement>('.ui-as-app')
    const drawerBox = root.querySelector<HTMLElement>(DRAWER)
    const row = root.querySelector<HTMLElement>(ROW)
    const tools = root.querySelector<HTMLElement>('.ui-as-corner__tools')
    if (!app || !drawerBox || !row || !tools) return

    const resizeDefer = createShellResizeDeferrer(app, () => {
      measureRef.current('layout')
    })
    resizeDeferRef.current = resizeDefer
    // Keep sidebar width changes live while dragging so buttons fold before colliding with the
    // fixed left corner group; defer() still arms the settle pass once data-resizing clears.
    const sideObserver = new ResizeObserver((entries) => {
      const entry = entries.find(({ target }) => target === sideRef.current)
      if (!entry) return
      resizeDefer.defer()
      const size = entry.borderBoxSize?.[0]?.inlineSize
      measureRef.current('side', size)
    })
    const toolsObserver = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measureRef.current('tools')
    })
    sideObserver.observe(drawerBox)
    sideObserver.observe(row)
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
