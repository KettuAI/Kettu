// Manages conditional stylesheets containing universal selectors so they enter the cascade only
// while their condition holds, keeping normal style recalculations free of inactive universal rules.

import motionNoneCss from '@renderer/styles/motion-none.css?raw'
import reduceMotionAlwaysCss from '@renderer/styles/reduce-motion-always.css?raw'
import scrollbarsCss from '@renderer/styles/scrollbars.css?raw'
import switchingThemeCss from '@renderer/styles/switching-theme.css?raw'

// Reasserts the universal reduced-motion guard after any custom theme stylesheet.
const THEME_GUARD_REDUCE_MOTION_CSS = `
:root[data-reduce-motion='always'] *,
:root[data-reduce-motion='always'] ::before,
:root[data-reduce-motion='always'] ::after {
  animation-duration: 0.001ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.001ms !important;
}
`

interface SheetEntry {
  element: HTMLStyleElement | null
  active: boolean
}

const sheets: Record<string, SheetEntry> = {}

function findThemeAnchor(head: HTMLHeadElement): Element | null {
  for (const child of head.children) {
    if (
      child.tagName === 'STYLE' &&
      (child.hasAttribute('data-kettu-theme-style') ||
        child.getAttribute('data-kettu-sheet') === 'theme-guard' ||
        child.getAttribute('data-kettu-sheet') === 'theme-guard-reduce-motion')
    ) {
      return child
    }
  }
  return null
}

function toggleConditionalSheet(
  id: string,
  css: string,
  active: boolean,
  options: { mirrorProtected: boolean; atEnd?: boolean },
): void {
  if (typeof document === 'undefined' || !document.head) return
  let entry = sheets[id]
  if (!entry) {
    entry = { element: null, active: false }
    sheets[id] = entry
  }
  if (entry.active === active && (!active || entry.element?.parentNode === document.head)) return
  entry.active = active
  if (!active) {
    entry.element?.remove()
    return
  }
  if (!entry.element) {
    const style = document.createElement('style')
    // Sheets mirrored into protected shadow roots carry data-kettu-sheet; document-only sheets
    // use data-kettu-conditional so toggling them never triggers protected shadow rebuilds.
    style.setAttribute(options.mirrorProtected ? 'data-kettu-sheet' : 'data-kettu-conditional', id)
    style.textContent = css
    entry.element = style
  }
  if (options.atEnd) {
    if (
      entry.element.parentNode !== document.head ||
      document.head.lastElementChild !== entry.element
    ) {
      document.head.append(entry.element)
    }
  } else if (entry.element.parentNode !== document.head) {
    document.head.insertBefore(entry.element, findThemeAnchor(document.head))
  }
}

/** Installs the sheet that draws Kettu's own scrollbars, the same on every platform. */
export function syncScrollbarStyles(): void {
  toggleConditionalSheet('scrollbars', scrollbarsCss, true, { mirrorProtected: true })
}

/**
 * Marks the page, and keeps the universal reduce-motion rules, only while Reduce motion is set to
 * always. Otherwise `<html>` has no such attribute, not one with another value: the browser skips
 * the rules that ask for it by its name alone, and would try each of them on every element.
 */
export function syncReduceMotionStyles(reduceMotion: string): void {
  const active = reduceMotion === 'always'
  if (active) document.documentElement.dataset.reduceMotion = 'always'
  else delete document.documentElement.dataset.reduceMotion
  toggleConditionalSheet('reduce-motion-always', reduceMotionAlwaysCss, active, {
    mirrorProtected: true,
  })
  toggleConditionalSheet('theme-guard-reduce-motion', THEME_GUARD_REDUCE_MOTION_CSS, active, {
    mirrorProtected: true,
    atEnd: true,
  })
}

/** Keeps the theme no-motion universal reset active only while data-motion-none is present. */
export function syncMotionNoneStyles(active: boolean): void {
  toggleConditionalSheet('motion-none', motionNoneCss, active, { mirrorProtected: false })
}

/** Keeps the theme-switch transition freeze active only while data-switching-theme is present. */
export function syncSwitchingThemeStyles(active: boolean): void {
  toggleConditionalSheet('switching-theme', switchingThemeCss, active, { mirrorProtected: false })
}
