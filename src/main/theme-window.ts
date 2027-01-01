// What a theme makes of the window itself: its colors, and its translucency on each platform (macOS
// vibrancy, Windows Mica/Acrylic, opaque fallback).

import {
  gradientFallbackColor,
  parseColor,
  resolveThemeWindow,
  toHex,
  type Rgba,
  type Theme,
  type ThemeColors,
  type ThemeMode,
} from '@shared/themes'

export type MacVibrancyType = 'sidebar' | 'under-window' | 'hud'
export type WindowsBackgroundMaterial = 'mica' | 'acrylic'

export type ResolvedWindowMaterial =
  | { kind: 'opaque' }
  | { kind: 'vibrancy'; vibrancy: MacVibrancyType }
  | { kind: 'material'; material: WindowsBackgroundMaterial }

/**
 * Resolves a theme's window material for `platform` and `mode`. System reduce-transparency always
 * wins and forces an opaque window; Windows with hardware acceleration disabled also forces an
 * opaque window so software compositing never draws transparent Mica/Acrylic black screens (#13483).
 */
export function resolveWindowMaterial(
  theme: Theme | null,
  mode: ThemeMode,
  platform: NodeJS.Platform,
  prefersReducedTransparency: boolean,
  hardwareAccelerationActive = true,
): ResolvedWindowMaterial {
  if (!theme || prefersReducedTransparency) return { kind: 'opaque' }
  const style = resolveThemeWindow(theme, mode)
  const material = style?.material
  if (!material || material === 'none') return { kind: 'opaque' }

  if (platform === 'darwin') {
    if (material === 'sidebar') return { kind: 'vibrancy', vibrancy: 'sidebar' }
    if (material === 'hud') return { kind: 'vibrancy', vibrancy: 'hud' }
    return { kind: 'vibrancy', vibrancy: 'under-window' }
  }

  if (platform === 'win32') {
    if (!hardwareAccelerationActive) return { kind: 'opaque' }
    if (material === 'acrylic' || material === 'hud') {
      return { kind: 'material', material: 'acrylic' }
    }
    return { kind: 'material', material: 'mica' }
  }

  return { kind: 'opaque' }
}

export interface WindowColors {
  background: string
  symbol: string
}

const WHITE: Rgba = { r: 1, g: 1, b: 1, a: 1 }
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 }

/**
 * A variant's window colors in hex, which Electron takes: its desk, `bg-sidebar`, laid over white
 * in light and black in dark, and its `text-primary` over that; `fallback` for what it leaves out.
 */
export function windowColors(
  colors: ThemeColors,
  mode: ThemeMode,
  fallback: WindowColors,
): WindowColors {
  const color = (token: 'bg-sidebar' | 'text-primary') => {
    const value = colors[token]
    if (value === undefined) return null
    return parseColor(value) ?? (token === 'bg-sidebar' ? gradientFallbackColor(value) : null)
  }
  const bg = color('bg-sidebar')
  const background = bg ? toHex(bg, mode === 'light' ? WHITE : BLACK) : fallback.background
  const fg = color('text-primary')
  return { background, symbol: fg ? toHex(fg, parseColor(background)!) : fallback.symbol }
}
