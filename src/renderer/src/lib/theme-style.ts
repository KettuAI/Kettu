import {
  gradientFallbackColor,
  isThemeBackgroundToken,
  isThemeFont,
  isThemeToken,
  parseColor,
  parseGradient,
  parseThemeShadow,
  resolveThemeWindow,
  THEME_FONT_ROLES,
  THEME_MODES,
  themeFallbacks,
  themeVariant,
  toHex,
  type Theme,
  type ThemeMode,
  type ThemeValueTokens,
} from '@shared/themes'
import { THEME_VALUE_TOKENS } from '@shared/theme-tokens'
import { invalidateThemeNoMotion } from '@renderer/lib/theme-no-motion'

function formatValueToken(token: string, raw: number | string): string | null {
  const spec = THEME_VALUE_TOKENS[token]
  if (!spec) return null
  if (spec.kind === 'length' || spec.kind === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
    const clamped = Math.min(spec.max, Math.max(spec.min, raw))
    return spec.kind === 'length' ? `${clamped}px` : `${clamped}`
  }
  if (spec.kind === 'enum') {
    return typeof raw === 'string' && spec.values.includes(raw) ? raw : null
  }
  return parseThemeShadow(raw)
}

function valueTokenLines(
  shared: ThemeValueTokens | undefined,
  variant: ThemeValueTokens | undefined,
): string[] {
  if (!shared && !variant) return []
  const merged = { ...shared, ...variant }
  return Object.entries(merged).flatMap(([token, raw]) => {
    const formatted = formatValueToken(token, raw)
    return formatted === null ? [] : [`  --${token}: ${formatted};`]
  })
}

const GRADIENT_TARGET_SELECTORS: Readonly<Record<string, string>> = {
  'bg-app': "[data-kettu-region='main'], [data-kettu-region='sheet'], .ks-thread",
  'bg-sidebar': "[data-kettu-region='sidebar'], .ui-as-side",
  'bg-surface': "[data-kettu-slot='popover'], [data-kettu-slot='dialog']",
  'bg-code-block': "[data-kettu-slot='code-block']",
}

/**
 * A theme's tokens as one rule per variant. The first selector outranks tokens.css on <html>, its
 * prefers-color-scheme block included, and the second its [data-theme] blocks on any subtree with
 * a mode of its own, whatever the order of the style sheets. Only listed tokens with values that
 * pass the color, gradient, or token-spec check are written, so nothing can end the rule or add a
 * declaration; a token the theme leaves out that takes another of its own follows it.
 */
export function themeCss(theme: Theme | null): string {
  if (!theme) return ''
  return THEME_MODES.flatMap((mode) => {
    const variant = themeVariant(theme, mode)
    const colors = variant?.colors
    const colorLines: string[] = []
    const gradientRules: string[] = []
    if (colors) {
      for (const [token, value] of Object.entries(colors)) {
        if (!isThemeToken(token) || typeof value !== 'string') continue
        if (parseColor(value)) {
          colorLines.push(`  --${token}: ${value.trim()};`)
          continue
        }
        if (isThemeBackgroundToken(token)) {
          const gradient = parseGradient(value)
          const fallback = gradient ? gradientFallbackColor(gradient) : null
          if (gradient && fallback) {
            // Keep `--<token>` a concrete CSS color so `color-mix()` and `rgb(from ...)` stay valid.
            colorLines.push(`  --${token}: ${toHex(fallback)};`)
            const targets = GRADIENT_TARGET_SELECTORS[token]
            if (targets) {
              gradientRules.push(
                `html:root[data-theme='${mode}'] :is(${targets}) {\n  background-image: ${gradient};\n}\n`,
              )
            }
          }
        }
      }
      for (const [token, from] of themeFallbacks(colors)) {
        colorLines.push(`  --${token}: var(--${from});`)
      }
    }
    const win = resolveThemeWindow(theme, mode)
    const opacityLine =
      win && win.material && win.material !== 'none'
        ? [`  --theme-window-opacity: ${win.opacity ?? 0.78};`]
        : []
    const lines = [...colorLines, ...valueTokenLines(theme.tokens, variant?.tokens), ...opacityLine]
    if (lines.length === 0 && gradientRules.length === 0) return []
    const blocks: string[] = []
    if (lines.length > 0) {
      blocks.push(
        `html:root[data-theme='${mode}'],\n[data-theme='${mode}'][data-theme] {\n${lines.join('\n')}\n}\n`,
      )
    }
    blocks.push(...gradientRules)
    return blocks
  }).join('\n')
}

/**
 * The faces a theme chooses, as the attributes on <html> that globals.css maps to font stacks;
 * every role is listed, without a face where the theme keeps the built-in one.
 */
export function themeFontAttributes(theme: Theme | null): [string, string | null][] {
  return THEME_FONT_ROLES.map((role) => {
    const face = theme?.fonts?.[role]
    return [`data-font-${role}`, isThemeFont(role, face) ? (face as string) : null]
  })
}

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

export function syncWindowTranslucencyAttr(theme: Theme | null): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (!theme || !supportsWindowTranslucency()) {
    root.removeAttribute('data-window-translucent')
    return
  }
  const win = resolveThemeWindow(theme, currentDocumentThemeMode())
  const translucent = win?.material !== undefined && win.material !== 'none'
  root.toggleAttribute('data-window-translucent', translucent)
}

/**
 * Writes the theme into its marked style element in <head> and <html>; the built-in theme clears both.
 * `data-installed-theme` tells tokens.css and affect.css to draw what the built-in theme keeps in
 * its own values from the theme's tokens instead.
 */
export function applyThemeStyle(theme: Theme | null): void {
  ensureStyleOrder()
  if (tokenElement) tokenElement.textContent = themeCss(theme)
  const root = document.documentElement
  root.toggleAttribute('data-installed-theme', theme !== null)
  for (const [name, face] of themeFontAttributes(theme)) {
    if (face) root.setAttribute(name, face)
    else root.removeAttribute(name)
  }
  syncWindowTranslucencyAttr(theme)
  notifyStyleChange()
}

/** Writes scoped font-role CSS variables for loaded package fonts. */
export function applyThemeFontStyle(css: string): void {
  ensureStyleOrder()
  if (fontElement) fontElement.textContent = css
  notifyStyleChange()
}

/** Writes validated, URL-rewritten package `theme.css` below Kettu's guard and protected layers. */
export function applyCustomThemeStyle(css: string): void {
  ensureStyleOrder()
  if (customElement) customElement.textContent = css
  notifyStyleChange()
}
