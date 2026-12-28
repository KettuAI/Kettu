import { resolveThemeWindow, type Theme, type ThemeMode } from '@shared/themes'
import {
  GRADIENT_TARGET_SELECTORS,
  themeCss,
  themeFontAttributes,
  themeReplacesPalette,
} from '@shared/theme-style'
import { invalidateThemeNoMotion } from '@renderer/lib/theme-no-motion'

export { GRADIENT_TARGET_SELECTORS, themeCss, themeFontAttributes }

// Reasserts accessibility guards after any theme.css so reduced motion and transparency always win.
const THEME_GUARD_CSS = `
@media (prefers-reduced-motion: reduce) {
  :root,
  [data-theme],
  [data-installed-theme] {
    --motion-scale: 0 !important;
    --motion-none: on !important;
  }
  *,
  ::before,
  ::after {
    animation-duration: 0.001ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.001ms !important;
  }
}
:root[data-reduce-motion='always'],
:root[data-reduce-motion='always'] [data-theme] {
  --motion-scale: 0 !important;
  --motion-none: on !important;
}
@media (prefers-reduced-transparency: reduce) {
  :root,
  [data-theme],
  [data-installed-theme] {
    --blur-surface: 0px !important;
    --blur-sidebar: 0px !important;
    --blur-overlay: 0px !important;
    --blur-subtle: 0px !important;
    --blur-medium: 0px !important;
    --blur-strong: 0px !important;
  }
  html[data-window-translucent] {
    background-color: var(--bg-desk) !important;
  }
  *,
  ::before,
  ::after {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
  }
}
`

let tokenElement: HTMLStyleElement | null = null
let fontElement: HTMLStyleElement | null = null
let customElement: HTMLStyleElement | null = null
let componentElement: HTMLStyleElement | null = null
let guardElement: HTMLStyleElement | null = null
const styleListeners = new Set<() => void>()

function ensureStyleOrder(): void {
  if (typeof document === 'undefined' || !document.head) return
  if (!tokenElement) {
    tokenElement = document.createElement('style')
    tokenElement.setAttribute('data-kettu-theme-style', 'tokens')
    document.head.append(tokenElement)
  }
  if (!fontElement) {
    fontElement = document.createElement('style')
    fontElement.setAttribute('data-kettu-theme-style', 'fonts')
    document.head.append(fontElement)
  }
  if (!customElement) {
    customElement = document.createElement('style')
    customElement.setAttribute('data-kettu-theme-style', 'custom')
    document.head.append(customElement)
  }
  if (!guardElement) {
    guardElement = document.createElement('style')
    guardElement.setAttribute('data-kettu-sheet', 'theme-guard')
    guardElement.textContent = THEME_GUARD_CSS
  }
  const rmGuard = document.head.querySelector('style[data-kettu-sheet="theme-guard-reduce-motion"]')
  const guardAtEnd = rmGuard
    ? guardElement.parentNode === document.head &&
      guardElement.nextElementSibling === rmGuard &&
      document.head.lastElementChild === rmGuard
    : guardElement.parentNode === document.head && document.head.lastElementChild === guardElement
  if (!guardAtEnd) {
    document.head.append(guardElement)
    if (rmGuard) document.head.append(rmGuard)
  }
}

/** Subscribes to theme stylesheet updates (used by reduced-motion hooks to re-read tokens). */
export function onThemeStyleChange(listener: () => void): () => void {
  styleListeners.add(listener)
  return () => {
    styleListeners.delete(listener)
  }
}

function notifyStyleChange(): void {
  invalidateThemeNoMotion()
  for (const listener of styleListeners) listener()
}

export function currentDocumentThemeMode(): ThemeMode {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

function supportsWindowTranslucency(): boolean {
  const kettu = typeof window !== 'undefined' ? window.kettu : undefined
  return kettu?.client !== 'web' && (kettu?.platform === 'darwin' || kettu?.platform === 'win32')
}

export function syncWindowTranslucencyAttr(theme: Theme | null): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  const had = root.getAttribute('data-window-translucent') !== null
  if (!theme || !supportsWindowTranslucency()) {
    if (!had) return false
    root.removeAttribute('data-window-translucent')
    return true
  }
  const win = resolveThemeWindow(theme, currentDocumentThemeMode())
  const translucent = win?.material !== undefined && win.material !== 'none'
  if (translucent === had) return false
  root.toggleAttribute('data-window-translucent', translucent)
  return true
}

/**
 * Writes the theme into its marked style element in <head> and <html>; the built-in theme clears both.
 * `data-installed-theme` tells tokens.css and affect.css to draw what the built-in theme keeps in
 * its own values from the theme's tokens instead, so the built-in theme's tweaks set it only when
 * they change the palette, and so does an installed theme without colors or CSS.
 */
export function applyThemeStyle(themeId: string | null, theme: Theme | null, hasCss = false): void {
  ensureStyleOrder()
  let changed = false
  const nextCss = themeCss(theme)
  if (tokenElement && tokenElement.textContent !== nextCss) {
    tokenElement.textContent = nextCss
    changed = true
  }
  const root = document.documentElement
  const nextInstalled = themeReplacesPalette(themeId, theme, hasCss)
  if ((root.getAttribute('data-installed-theme') !== null) !== nextInstalled) {
    root.toggleAttribute('data-installed-theme', nextInstalled)
    changed = true
  }
  for (const [name, face] of themeFontAttributes(theme)) {
    const prev = root.getAttribute(name)
    if (face) {
      if (prev !== face) {
        root.setAttribute(name, face)
        changed = true
      }
    } else if (prev !== null) {
      root.removeAttribute(name)
      changed = true
    }
  }
  if (syncWindowTranslucencyAttr(theme)) changed = true
  if (changed) notifyStyleChange()
}

/** Writes scoped font-role CSS variables for loaded package fonts. */
export function applyThemeFontStyle(css: string): void {
  ensureStyleOrder()
  if (fontElement) {
    if (fontElement.textContent === css) return
    fontElement.textContent = css
  }
  notifyStyleChange()
}

/**
 * Writes validated, URL-rewritten package `theme.css` below Kettu's guard and protected layers, and
 * says whether that is another one than before.
 */
export function applyCustomThemeStyle(css: string): boolean {
  ensureStyleOrder()
  if (!customElement || customElement.textContent === css) return false
  customElement.textContent = css
  notifyStyleChange()
  return true
}

/** Writes the style sheets of the parts the theme draws itself, each kept to its own part. */
export function applyComponentStyle(css: string): void {
  ensureStyleOrder()
  if (!componentElement) {
    if (!css) return
    componentElement = document.createElement('style')
    componentElement.setAttribute('data-kettu-theme-style', 'components')
    customElement?.after(componentElement)
  }
  if (componentElement.textContent === css) return
  componentElement.textContent = css
  notifyStyleChange()
}
