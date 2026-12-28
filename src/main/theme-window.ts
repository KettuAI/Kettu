// Cross-platform window translucency mapping (macOS vibrancy, Windows Mica/Acrylic, opaque fallback).

import { resolveThemeWindow, type Theme, type ThemeMode } from '@shared/themes'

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
