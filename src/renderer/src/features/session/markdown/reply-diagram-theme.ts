// Lightweight DOM theme reader for reply diagrams (shared by SvgBlock and mermaid-render without
// pulling the Mermaid bundle into the main markdown chunk).

import {
  resolveReplyDiagramTheme,
  type ReplyDiagramBase,
  type ReplyDiagramTheme,
} from '@shared/diagram/reply-palette'
import { luminance } from '@shared/themes'
import { createCssColorResolver, parseCssColor } from '@renderer/lib/css-color'

// WCAG relative-luminance midpoint where black and white text have equal contrast.
const DARK_LUMINANCE_THRESHOLD = 0.179

export function isDarkColorValue(value: string): boolean | null {
  const parsed = parseCssColor(value)
  if (!parsed || parsed.a < 0.5) return null
  return luminance(parsed) < DARK_LUMINANCE_THRESHOLD
}

/** Reports whether the host document is currently in dark mode via `data-theme` or media query. */
export function isDocumentDarkMode(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  const attr =
    typeof root?.getAttribute === 'function'
      ? root.getAttribute('data-theme')
      : root?.dataset?.theme
  if (attr === 'dark') return true
  if (attr === 'light') return false
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  return false
}

/**
 * Resolves the shared 8-hue `ReplyDiagramTheme` from computed CSS tokens (or falls back to the
 * built-in light/dark defaults when tokens are unavailable).
 */
export function readReplyDiagramTheme(darkOverride?: boolean): ReplyDiagramTheme {
  const documentDark = darkOverride ?? isDocumentDarkMode()
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return resolveReplyDiagramTheme(documentDark)
  }
  const style = getComputedStyle(document.documentElement)
  const resolver = createCssColorResolver({
    root: document.documentElement,
    resolveVar: (name) => style.getPropertyValue(name).trim(),
  })
  try {
    const token = (name: string) => {
      const raw = style.getPropertyValue(name).trim()
      return raw ? (resolver.resolve(raw) ?? '') : ''
    }
    const bg = token('--diagram-label-bg') || token('--bg-app') || token('--bg-surface')
    const dark = (bg ? isDarkColorValue(bg) : null) ?? documentDark
    const overrides: Partial<ReplyDiagramBase> = {
      bg: bg || undefined,
      text: token('--text-primary') || undefined,
      text2: token('--text-secondary') || undefined,
      edge: token('--diagram-edge') || token('--border-strong') || undefined,
      rule: token('--diagram-node-border') || token('--border-default') || undefined,
    }
    return resolveReplyDiagramTheme(dark, overrides)
  } finally {
    resolver.dispose()
  }
}
