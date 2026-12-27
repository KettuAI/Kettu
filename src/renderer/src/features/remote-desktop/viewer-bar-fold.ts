import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useSettingsStore } from '@renderer/stores/settings'

/**
 * What the viewer's bar gives up as it narrows, in this order:
 * 1. Route text inside the stats trigger (keeping latency and fps)
 * 2. Quality picker into More
 * 3. Capture shortcuts toggle into More
 * 4. Display picker into More
 * 5. Read-only toggle into More
 * 6. Back label and stats text (keeping the icon/dot)
 */
const FOLD_STEPS = ['route', 'quality', 'shortcuts', 'display', 'readOnly', 'status'] as const
export type ViewerBarFoldStep = (typeof FOLD_STEPS)[number]

/** The computer's name is cut before anything folds, but not below this width. */
const NAME_RESERVE = 72
/** Room to spare before something comes back, so the changing latency never makes it flicker. */
const UNFOLD_SLACK = 24

function outerSum(el: HTMLElement, widthOf: (child: HTMLElement) => number): number {
  const style = getComputedStyle(el)
  const widths = Array.from(el.children, (child) =>
    getComputedStyle(child).position === 'absolute' ? 0 : widthOf(child as HTMLElement),
  ).filter((width) => width > 0)
  return (
    (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.paddingRight) || 0) +
    (Number.parseFloat(style.columnGap) || 0) * Math.max(0, widths.length - 1) +
    widths.reduce((sum, width) => sum + width, 0)
  )
}

function spareWidth(bar: HTMLElement): number {
  const needed = outerSum(bar, (part) =>
    part.classList.contains('k-rd-header__left')
      ? outerSum(part, (child) =>
          child.classList.contains('k-rd-host-name')
            ? Math.min(child.scrollWidth, NAME_RESERVE)
            : child.offsetWidth,
        )
      : part.offsetWidth,
  )
  return bar.clientWidth - needed
}

/**
 * Folds the viewer's bar to the width it really has. `content` names what changes the width of its
 * parts; the interface's language, fonts and text size are followed here.
 */
export function useViewerBarFold(content: string): {
  barRef: RefObject<HTMLElement | null>
  folded: readonly ViewerBarFoldStep[]
} {
  const barRef = useRef<HTMLElement>(null)
  const countRef = useRef(0)
  const [count, setCount] = useState(0)
  const { i18n } = useTranslation()
  const uiSize = useSettingsStore((s) => s.settings.appearance.uiSize)
  const textSize = useSettingsStore((s) => s.settings.appearance.textSize)
  const uiFont = useSettingsStore((s) => s.settings.appearance.fonts.ui)
  const uiCjkFont = useSettingsStore((s) => s.settings.appearance.fonts.uiCjk)
  const zoom = useSettingsStore((s) => s.settings.appearance.zoom)

  useLayoutEffect(() => {
    const bar = barRef.current
    if (!bar) return
    const fit = (): void => {
      if (bar.clientWidth === 0) return
      let next = 0
      for (; next <= FOLD_STEPS.length; next++) {
        bar.dataset.fold = FOLD_STEPS.slice(0, next).join(' ')
        if (spareWidth(bar) >= (next < countRef.current ? UNFOLD_SLACK : 0)) break
      }
      countRef.current = Math.min(next, FOLD_STEPS.length)
      setCount(countRef.current)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(bar)
    for (const part of bar.querySelectorAll('[data-corner-space], [data-caption-space]')) {
      observer.observe(part)
    }
    let cancelled = false
    if (document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (!cancelled) fit()
      })
    }
    return () => {
      cancelled = true
      observer.disconnect()
    }
  }, [content, i18n.language, uiSize, textSize, uiFont, uiCjkFont, zoom])

  return { barRef, folded: FOLD_STEPS.slice(0, count) }
}
