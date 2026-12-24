import { useLayoutEffect, useRef, type RefObject } from 'react'
import { isWeb } from '@renderer/lib/platform'

/**
 * What the title row gives up until its tabs and buttons fit side by side, in this order: the
 * words of Archive notices, those of Context, then the page's name as in a narrow window. On the
 * desktop, where the row keeps room to drag the window by, the tabs' names are cut short last.
 */
const FOLD_STEPS = isWeb
  ? (['archive', 'context', 'name'] as const)
  : (['archive', 'context', 'name', 'tabs'] as const)

/** Whether a row's parts, which never shrink, are wider together than the row. */
function overflows(row: HTMLElement): boolean {
  const parts = Array.from(row.children, (part) => (part as HTMLElement).offsetWidth)
  const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0
  const needed = parts.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, parts.length - 1)
  return needed > row.clientWidth
}

/**
 * Folds Overview's title row to the width it really has, in `data-fold`. `buttons` names the
 * buttons shown, so new ones are measured too.
 */
export function useTopbarFit(buttons: string): RefObject<HTMLElement | null> {
  const ref = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const bar = ref.current
    const tabs = bar?.querySelector<HTMLElement>('.k-ov-topbar__center')
    const tools = bar?.querySelector<HTMLElement>('.k-ov-topbar__right')
    if (!bar || !tabs || !tools) return
    const fit = (): void => {
      // Always judged from the full row, so a width has one result and nothing flickers.
      for (let count = 0; count <= FOLD_STEPS.length; count++) {
        bar.dataset.fold = FOLD_STEPS.slice(0, count).join(' ')
        if (!overflows(tabs) && !overflows(tools)) break
      }
    }
    fit()
    const observer = new ResizeObserver(fit)
    for (const el of [bar, ...tabs.children, ...tools.children]) observer.observe(el)
    return () => observer.disconnect()
  }, [buttons])
  return ref
}
