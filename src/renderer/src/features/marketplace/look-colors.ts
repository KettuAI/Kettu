// The colors a theme and a pack of avatars are shown with.

import type { CSSProperties } from 'react'
import type { ThemeColors, ThemeMode } from '@shared/themes'
import { BUILTIN_COLORS, previewColors } from '@renderer/features/settings/theme-colors'

/** The color a theme sends with, which its picture and its tile show as its accent. */
export function themeAccent(colors: ThemeColors | undefined, mode: ThemeMode): string {
  if (!colors) return BUILTIN_COLORS[mode].send
  return colors.send ?? colors['control-on'] ?? previewColors(colors, mode)['primary-from']
}

const PACK_HUES = ['amber', 'violet', 'emerald', 'pink', 'sky', 'teal'] as const

/** The ground the characters of a pack stand on: a tint of its own for each pack. */
export function packStage(key: string): CSSProperties {
  let hash = 7
  for (const char of key) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0
  const hue = PACK_HUES[hash % PACK_HUES.length]!
  return {
    '--pack-stage': `color-mix(in srgb, var(--tile-${hue}) 8%, var(--bg-app))`,
  } as CSSProperties
}
