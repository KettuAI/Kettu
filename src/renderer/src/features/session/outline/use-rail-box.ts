import { useEffect, useState, type RefObject } from 'react'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { railDensity, type RailDensity } from './rail'

export interface RailBox {
  height: number
  density: RailDensity
}

const lastPaneRailBox = new WeakMap<Element, RailBox>()
const railPaddingCache = new Map<string, number>()
let railThemeVersion = 0
let railThemeSubscribed = false

function roundedDiff(a: number, b: number): number {
  return Math.round((a - b) * 10) / 10
}

function railEnvKey(): string {
  if (typeof document === 'undefined') return ''
  const root = document.documentElement
  return [
    root.dataset.uiSize ?? '',
    root.dataset.textSize ?? '',
    root.style.getPropertyValue('--zoom'),
    root.hasAttribute('data-installed-theme') ? '1' : '0',
    root.getAttribute('data-theme') ?? '',
    String(railThemeVersion),
  ].join('|')
}

function cachedRailPadding(
  slotName: 'col-left' | 'slot-left' | 'view-y',
  diff: number | null,
  read: () => number,
): number {
  if (diff === 0) return 0
  if (!railThemeSubscribed) {
    railThemeSubscribed = true
    onThemeStyleChange(() => {
      railThemeVersion += 1
      railPaddingCache.clear()
    })
  }
  if (diff !== null) {
    const key = `${railEnvKey()}|${slotName}|${diff}`
    const cached = railPaddingCache.get(key)
    if (cached !== undefined) return cached
    const value = read()
    if (railPaddingCache.size > 32) railPaddingCache.clear()
    railPaddingCache.set(key, value)
    return value
  }
  return read()
}

/**
 * Measures the viewport's height and the outline rail's density for the thread column's left
 * gutter, re-measuring whenever the viewport, its slot or the content column resizes.
 */
export function useRailBox(
  viewport: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
): RailBox {
  const [box, setBox] = useState<RailBox>({ height: 0, density: 'compact' })
  useEffect(() => {
    const view = viewport.current
    const column = content.current
    if (!view || !column) return
    const pane = view.closest('[data-split-pane]')
    const cachedPaneBox = pane ? lastPaneRailBox.get(pane) : undefined
    if (cachedPaneBox) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- seed from pane cache before RO confirms
      setBox((current) =>
        current.height === cachedPaneBox.height && current.density === cachedPaneBox.density
          ? current
          : cachedPaneBox,
      )
    }
    const slot = column.parentElement
    const hasSlot = Boolean(slot && slot !== view)

    let viewContentH: number | null = null
    let viewBorderW: number | null = null
    let viewPadDiffY: number | null = null
    let cachedViewPadY: number | null = null

    let columnBorderW: number | null = null
    let columnContentW: number | null = null
    let columnPadDiffX: number | null = null
    let cachedInset: number | null = null

    let slotBorderW: number | null = null
    let slotContentW: number | null = null
    let slotPadDiffX: number | null = null
    let cachedSlotPadLeft: number | null = null

    const measure = (forceDomRead: boolean): void => {
      if (
        !forceDomRead &&
        (viewContentH === null || columnBorderW === null || (hasSlot && slotContentW === null))
      ) {
        return
      }
      let inset = !forceDomRead ? cachedInset : null
      if (inset === null) {
        inset = forceDomRead
          ? Number.parseFloat(getComputedStyle(column).paddingLeft) || 0
          : cachedRailPadding(
              'col-left',
              columnPadDiffX,
              () => Number.parseFloat(getComputedStyle(column).paddingLeft) || 0,
            )
        cachedInset = inset
      }

      // Compute layout left from the slot's un-transformed width so floating board glides do not
      // skew the reading, and observe the slot so padding-right changes trigger re-measurement.
      let columnLeft: number
      if (slot && hasSlot) {
        let padLeft = !forceDomRead ? cachedSlotPadLeft : null
        let available: number
        if (padLeft !== null && slotContentW !== null) {
          available = Math.max(0, slotContentW)
        } else if (!forceDomRead && slotContentW !== null) {
          padLeft = cachedRailPadding(
            'slot-left',
            slotPadDiffX,
            () => Number.parseFloat(getComputedStyle(slot).paddingLeft) || 0,
          )
          cachedSlotPadLeft = padLeft
          available = Math.max(0, slotContentW)
        } else {
          const slotStyle = getComputedStyle(slot)
          padLeft = Number.parseFloat(slotStyle.paddingLeft) || 0
          cachedSlotPadLeft = padLeft
          const padRight = Number.parseFloat(slotStyle.paddingRight) || 0
          available = Math.max(0, slot.clientWidth - padLeft - padRight)
        }
        const colWidth =
          !forceDomRead && columnBorderW !== null ? columnBorderW : column.offsetWidth
        columnLeft = padLeft + Math.max(0, (available - colWidth) / 2)
      } else {
        columnLeft = column.getBoundingClientRect().left - view.getBoundingClientRect().left
      }

      let height: number
      if (!forceDomRead && viewContentH !== null && cachedViewPadY !== null) {
        height = Math.round(viewContentH + cachedViewPadY)
      } else if (!forceDomRead && viewContentH !== null) {
        cachedViewPadY = cachedRailPadding('view-y', viewPadDiffY, () => {
          const viewStyle = getComputedStyle(view)
          return (
            (Number.parseFloat(viewStyle.paddingTop) || 0) +
            (Number.parseFloat(viewStyle.paddingBottom) || 0)
          )
        })
        height = Math.round(viewContentH + cachedViewPadY)
      } else {
        const viewStyle = getComputedStyle(view)
        cachedViewPadY =
          (Number.parseFloat(viewStyle.paddingTop) || 0) +
          (Number.parseFloat(viewStyle.paddingBottom) || 0)
        height = view.clientHeight
      }

      const next: RailBox = {
        height,
        density: railDensity(columnLeft, inset),
      }
      if (pane && next.height > 0) lastPaneRailBox.set(pane, next)
      setBox((current) =>
        current.height === next.height && current.density === next.density ? current : next,
      )
    }

    if (typeof ResizeObserver === 'undefined') {
      measure(true)
      return
    }
    const resizeDefer = createShellResizeDeferrer(view, () => measure(false))
    const observer = new ResizeObserver((entries) => {
      // Streaming only grows column/slot height; only viewport height or horizontal geometry
      // changes affect rail height and density.
      let relevant = false
      for (const entry of entries) {
        if (entry.target === view) {
          const borderH = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
          const contentH = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height
          const diffY = roundedDiff(borderH, contentH)
          if (diffY !== viewPadDiffY) {
            viewPadDiffY = diffY
            cachedViewPadY = null
            relevant = true
          }
          if (contentH !== viewContentH) {
            viewContentH = contentH
            relevant = true
          }
          if (!hasSlot) {
            const borderW = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
            if (borderW !== viewBorderW) {
              viewBorderW = borderW
              relevant = true
            }
          }
        } else if (entry.target === column) {
          const borderW = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          const contentW = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          const diffX = roundedDiff(borderW, contentW)
          if (diffX !== columnPadDiffX) {
            columnPadDiffX = diffX
            cachedInset = null
            relevant = true
          }
          if (borderW !== columnBorderW || contentW !== columnContentW) {
            columnBorderW = borderW
            columnContentW = contentW
            relevant = true
          }
        } else if (entry.target === slot) {
          const borderW = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          const contentW = entry.contentBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
          const diffX = roundedDiff(borderW, contentW)
          if (diffX !== slotPadDiffX) {
            slotPadDiffX = diffX
            cachedSlotPadLeft = null
            relevant = true
          }
          if (borderW !== slotBorderW || contentW !== slotContentW) {
            slotBorderW = borderW
            slotContentW = contentW
            relevant = true
          }
        }
      }
      if (!relevant) return
      if (resizeDefer.defer()) return
      measure(false)
    })
    observer.observe(view)
    observer.observe(column)
    if (slot && hasSlot) observer.observe(slot)
    const unsubTheme = onThemeStyleChange(() => {
      cachedInset = null
      cachedSlotPadLeft = null
      cachedViewPadY = null
      measure(true)
    })
    return () => {
      unsubTheme()
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [viewport, content])
  return box
}
