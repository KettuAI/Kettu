// The theme as a document in a frame of its own gets it: the mode and the values of the tokens it
// may use. A frame shares no style with the window, so it is told of every change.

import { onColorsChange } from '@renderer/stores/themes'

/** Kettu's colors, by what they are for. */
export const THEME_COLOR_TOKENS = [
  '--bg-app',
  '--bg-surface',
  '--bg-subtle',
  '--bg-code-block',
  '--bg-hover',
  '--bg-raised',
  '--border-default',
  '--border-subtle',
  '--border-strong',
  '--text-primary',
  '--text-secondary',
  '--text-tertiary',
  '--focus',
  '--primary-from',
  '--primary-hover-from',
  '--primary-foreground',
  '--success',
  '--success-tint',
  '--warning',
  '--warning-tint',
  '--danger',
  '--danger-tint',
  '--danger-border',
  '--attention',
  '--attention-dot',
  '--merged',
  '--agent-teal',
] as const

export interface FrameThemeValues {
  mode: 'light' | 'dark'
  tokens: Record<string, string>
}

/** The theme now, with the values of `names`. */
export function readFrameTheme(names: readonly string[]): FrameThemeValues {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { mode: 'light', tokens: {} }
  }
  const root = document.documentElement
  const attr = root.getAttribute('data-theme')
  const dark =
    attr === 'dark' ||
    (attr !== 'light' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  const style = window.getComputedStyle(root)
  const tokens: Record<string, string> = {}
  for (const name of names) {
    const value = style.getPropertyValue(name).trim()
    if (value) tokens[name] = value
  }
  return { mode: dark ? 'dark' : 'light', tokens }
}

/** Calls `changed` whenever the window's theme may be another one, until it is taken back. */
export function watchFrameTheme(changed: () => void): () => void {
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return () => {}
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style'],
  })
  const offColors = onColorsChange(changed)
  return () => {
    observer.disconnect()
    offColors()
  }
}
