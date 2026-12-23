import type { CSSProperties } from 'react'
import type { PluginViewTone } from '@shared/plugin-views'

/** The badge of each tone. */
export const TONES = {
  neutral: 'neutral',
  info: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'error',
} as const

const FILL: Partial<Record<PluginViewTone, string>> = {
  success: 'var(--success)',
  warning: 'var(--warning)',
  danger: 'var(--danger)',
}

/** A bar in the colour of its tone, which without one worth a colour is the app's own. */
export function toneFill(tone: PluginViewTone | undefined): CSSProperties | undefined {
  const fill = tone && FILL[tone]
  return fill ? ({ '--bar-fill': fill } as CSSProperties) : undefined
}
